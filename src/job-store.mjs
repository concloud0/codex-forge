import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import {
  TRANSIENT_FILE_ERRORS, atomicWriteFileSync, isJsonObject, parseStoreJson, removeFileWithRetry, retryFileOperation,
} from "./atomic-file.mjs";
import { DEFAULT_DRAGON_SPEAK_LEVEL, normalizeDragonSpeakLevel } from "./dragon-speak.mjs";
import { sanitizePromptImages } from "./image-input.mjs";
import { sanitizeRateLimitsRecord } from "./rate-limits.mjs";
import { MAX_MODEL_RESPONSE_CHARS, sliceResponseText, sliceTailSurrogateSafe } from "./turn-output.mjs";
import { parseSemver } from "./update-check.mjs";

const MAX_HISTORY_JOBS = 50;
const MAX_EVENTS_PER_JOB = 200;
const MAX_PROMPTS_PER_JOB = 20;
const MAX_STORED_PROMPT_CHARS = 32_000;
const MAX_RESPONSES_PER_JOB = 20;
const MAX_EXTENSION_DEPTH = 6;
const MAX_EXTENSION_KEYS = 32;
const MAX_EXTENSION_BYTES = 16 * 1024;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
// Known fields that may be absent from the sanitized record, including runner-only state.
const RESERVED_JOB_KEYS = new Set([
  "launchNonce", "launchDeadlineAt", "runnerPid", "heartbeatAt", "abortRequestedAt",
  "serviceTier", "turnServiceTier", "resolvedServiceTier",
  "heartbeatSuspicion", "worktreeLeaseKeys", "worktreeTerminationError", "worktreeCleanupRemoving",
  "cancelRequested", "cancelReason", "_turnStreamText", "_finalAgentMessages", "_turnOutput", "_turnError",
  "responseKind", "tokenUsage", "reroutedModel", "compactionCount", "errorDiagnostics",
]);
const RESERVED_EVENT_KEYS = new Set(["itemId", "whipCount"]);
const RESERVED_PROMPT_KEYS = new Set(["images"]);
const RESERVED_RESPONSE_KEYS = new Set(["status", "error", "errorDiagnostics", "responseKind", "durationMs", "tokenUsage"]);
const MAX_STORED_TURN_RESPONSE_CHARS = 32_000;
const MAX_LATEST_RESPONSE_CHARS = 60_000;
const MAX_SNAPSHOT_RESPONSES_BYTES = 240_000;
const MAX_STORED_RESPONSE_CHARS = 120_000;
const MAX_DIFF_CHARS = 40_000;
const DIFF_TRUNCATION_MARKER = "\n\n... [diff 已截断，超过 40000 字符]";
const HISTORY_RESPONSE_TRUNCATION = "\n\n…（该轮历史回复已截断）";
const LATEST_RESPONSE_TRUNCATION = "\n\n…（该轮回复已截断）";
const SNAPSHOT_RESPONSE_TRUNCATION = "\n\n…（超出侧边栏快照体积上限，已截断）";
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const DEFAULT_SETTINGS = {
  model: "gpt-6.2-sol",
  reasoningEffort: "high",
  serviceTier: "",
  sandbox: "workspace-write",
  approvalPolicy: "never",
  maxWaitSeconds: 25,
  dragonSpeakLevel: DEFAULT_DRAGON_SPEAK_LEVEL,
  renderMarkdown: true,
  cacheKeepAlive: false,
  dismissedUpdateVersion: "",
  revision: 0,
};

const DEFAULT_SPEED_TIERS = [
  { id: "priority", name: "Fast", description: "2x speed, increased usage" },
  { id: "ultrafast", name: "Ultrafast", description: "The fastest available responses for latency-sensitive work." },
];

const DEFAULT_MODEL_PRESETS = [
  {
    id: "gpt-6.3-astra",
    displayName: "GPT-6.3-Astra",
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
    serviceTiers: DEFAULT_SPEED_TIERS,
  },
  {
    id: "gpt-6.2-sol",
    displayName: "GPT-6.2-Sol",
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    serviceTiers: DEFAULT_SPEED_TIERS,
  },
  {
    id: "gpt-6.2-astra",
    displayName: "GPT-6.2-Astra",
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    serviceTiers: DEFAULT_SPEED_TIERS,
  },
  {
    id: "gpt-6.1-sol",
    displayName: "GPT-6.1-Sol",
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    serviceTiers: DEFAULT_SPEED_TIERS,
  },
  {
    id: "gpt-5.6-sol",
    displayName: "GPT-5.6-Sol",
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    serviceTiers: [{ id: "priority", name: "Fast", description: "1.5x speed, increased usage" }],
  },
];

const EFFORT_SCHEMA = z.string().trim().regex(/^[a-z0-9_-]{1,32}$/);
const SERVICE_TIER_SLUG_RE = /^[a-z0-9_-]{1,32}$/;
const SERVICE_TIER_SCHEMA = z.string().trim().toLowerCase().regex(SERVICE_TIER_SLUG_RE);
const SERVICE_TIER_INPUT_SCHEMA = z
  .string()
  .trim()
  .toLowerCase()
  .refine((value) => value === "" || SERVICE_TIER_SLUG_RE.test(value), "Invalid service_tier");
const MODEL_SERVICE_TIER_SCHEMA = z.object({
  id: SERVICE_TIER_SCHEMA,
  name: z.string().trim().min(1).max(64),
  description: z.string().trim().max(240).optional().default(""),
});

function normalizeServiceTier(value) {
  if (typeof value !== "string") return "";
  const cleaned = value.trim().toLowerCase();
  if (!cleaned || cleaned === "auto" || cleaned === "inherit") return "";
  if (cleaned === "standard") return "default";
  return SERVICE_TIER_SLUG_RE.test(cleaned) ? cleaned : "";
}

function canonicalServiceTierAlias(tier) {
  return tier === "fast" ? "priority" : tier;
}

function dedupeModelServiceTiers(tiers) {
  const seen = new Set();
  const result = [];
  for (const item of tiers) {
    const normalized = normalizeServiceTier(item?.id);
    if (!normalized || normalized === "default") continue;
    const canonical = canonicalServiceTierAlias(normalized);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    result.push({
      id: normalized,
      name: item.name,
      description: item.description ?? "",
    });
  }
  return result;
}

function isSameServiceTier(a, b) {
  const normA = normalizeServiceTier(a);
  const normB = normalizeServiceTier(b);
  if (!normA || !normB) return normA === normB;
  return canonicalServiceTierAlias(normA) === canonicalServiceTierAlias(normB);
}

function resolveModelReasoningEffort(effort, modelPreset) {
  const supported = modelPreset?.efforts;
  if (!supported?.length || supported.includes(effort)) return effort;
  return supported.includes("high") ? "high" : supported[0];
}

function resolveModelServiceTier(value, modelPreset) {
  const tier = normalizeServiceTier(value);
  if (!tier || tier === "default") return tier;
  const tiers = modelPreset?.serviceTiers;
  if (Array.isArray(tiers)) {
    const exact = tiers.find((item) => item.id === tier);
    if (exact) return exact.id;
    const alias = tiers.find((item) => isSameServiceTier(item.id, tier));
    if (alias) return alias.id;
  }
  return tier;
}

function formatServiceTierLabel(tier, modelPreset) {
  const norm = normalizeServiceTier(tier);
  if (!norm) return "跟随配置";
  if (norm === "default") return "标准";
  const matched = modelPreset?.serviceTiers?.find((item) => item.id === norm || isSameServiceTier(item.id, norm));
  if (matched?.name) return matched.name;
  if (norm === "priority" || norm === "fast") return "Fast";
  if (norm === "ultrafast") return "Ultrafast";
  if (norm === "flex") return "Flex";
  return norm;
}

function effectiveJobServiceTier(job) {
  if (!job) return "";
  if (job.resolvedServiceTier) return normalizeServiceTier(job.resolvedServiceTier);
  if (job.turnServiceTier !== undefined) return normalizeServiceTier(job.turnServiceTier);
  return normalizeServiceTier(job.serviceTier);
}
const REQUIRED_SESSION_ID = z.string().refine((value) => Boolean(value.trim()), "session_id is required");
const SESSION_ID_SCHEMA = REQUIRED_SESSION_ID.optional();
const AGENT_NAME = z.string().trim().min(1).max(64).regex(/^[^\u0000-\u001f\u007f]+$/);
const SANDBOX_ENUM = z.enum(["read-only", "workspace-write", "danger-full-access"]);
const VALID_STATUSES = new Set(["running", "completed", "failed", "aborted"]);
const ACTIVE_PHASES = new Set(["launch", "checkout", "connect", "running", "snapshot"]);
const SANDBOX_RANK = {
  "read-only": 0,
  "workspace-write": 1,
  "danger-full-access": 2,
};
const LAUNCH_CLAIM_DEADLINE_MS = 30_000;
const RUNNER_HEARTBEAT_STALE_MS = 120_000;
const RUNNER_HEARTBEAT_GRACE_MS = 15_000;
const HEARTBEAT_LOCK_STALE_MS = 30_000;
const JOB_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const NONCE_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const TURN_INPUT_PATTERN = /^[a-zA-Z0-9_-]+\.w\d+\.[a-zA-Z0-9_-]{1,64}\.json(?:\.[a-zA-Z0-9_-]+\.[a-f0-9]+\.tmp)?$/;
const TRANSIENT_SIGNAL_ERRORS = new Set(["ENOENT", ...TRANSIENT_FILE_ERRORS]);
const SIGNAL_WRITE_RETRY_ERRORS = new Set([...TRANSIENT_FILE_ERRORS, "EINTR", "EAGAIN", "EMFILE", "ENFILE"]);
const FILE_WAIT = new Int32Array(new SharedArrayBuffer(4));
const activeLocks = new Set();
const pendingReleases = new Map();
const RATE_LIMITS_FIELDS = ["primary", "secondary", "credits"];
const RATE_LIMITS_LOCK_WAIT_MS = 500;

function loadJson(filePath, fallback) {
  try {
    return loadJsonStrict(filePath, fallback);
  } catch {
    return fallback;
  }
}

function loadJsonStrict(filePath, fallbackOnEnoent) {
  try {
    return JSON.parse(retryFileOperation(() => fs.readFileSync(filePath, "utf8"), 300));
  } catch (error) {
    if (error.code === "ENOENT" && arguments.length > 1) return fallbackOnEnoent;
    throw error;
  }
}

function loadStoreJson(filePath, validate, fallbackOnEnoent) {
  let buf;
  try {
    buf = retryFileOperation(() => fs.readFileSync(filePath), 300);
  } catch (error) {
    if (error.code === "ENOENT" && fallbackOnEnoent !== undefined) return fallbackOnEnoent;
    throw error;
  }
  return parseStoreJson(buf, path.basename(filePath), validate);
}

function saveJson(filePath, value, instanceId, { compact = false, ...options } = {}) {
  const text = compact ? JSON.stringify(value) : JSON.stringify(value, null, 2);
  atomicWriteFileSync(filePath, text, { instanceId, ...options });
}

function sanitizeSettings(raw) {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const model = typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : DEFAULT_SETTINGS.model;
  const effortRes = EFFORT_SCHEMA.safeParse(obj.reasoningEffort);
  const sandboxRes = SANDBOX_ENUM.safeParse(obj.sandbox);
  const maxWait =
    typeof obj.maxWaitSeconds === "number" && obj.maxWaitSeconds >= 5 && obj.maxWaitSeconds <= 50
      ? obj.maxWaitSeconds
      : DEFAULT_SETTINGS.maxWaitSeconds;
  return {
    model,
    reasoningEffort: effortRes.success ? effortRes.data : DEFAULT_SETTINGS.reasoningEffort,
    serviceTier: normalizeServiceTier(obj.serviceTier),
    sandbox: sandboxRes.success ? sandboxRes.data : DEFAULT_SETTINGS.sandbox,
    approvalPolicy: "never", // Only non-interactive mode supported until approval UI exists
    maxWaitSeconds: maxWait,
    dragonSpeakLevel: normalizeDragonSpeakLevel(obj.dragonSpeakLevel),
    renderMarkdown: typeof obj.renderMarkdown === "boolean" ? obj.renderMarkdown : DEFAULT_SETTINGS.renderMarkdown,
    cacheKeepAlive: typeof obj.cacheKeepAlive === "boolean" ? obj.cacheKeepAlive : DEFAULT_SETTINGS.cacheKeepAlive,
    dismissedUpdateVersion: parseSemver(obj.dismissedUpdateVersion)?.canonical || "",
    revision: Number.isSafeInteger(obj.revision) && obj.revision >= 0 ? obj.revision : 0,
    ...(typeof obj.writeId === "string" && obj.writeId.length <= 128 ? { writeId: obj.writeId } : {}),
  };
}

function truncateDiffText(raw) {
  const text = raw.trim();
  return text.length > MAX_DIFF_CHARS ? sliceResponseText(text, MAX_DIFF_CHARS) + DIFF_TRUNCATION_MARKER : text;
}

function truncateResponseText(text, limit, marker) {
  return text.length > limit ? sliceResponseText(text, limit - marker.length) + marker : text;
}

function archiveResponseText(text) {
  return truncateResponseText(text, MAX_STORED_TURN_RESPONSE_CHARS, HISTORY_RESPONSE_TRUNCATION);
}

function validTimestamp(value) {
  if (typeof value !== "string" || value.length > 32 || !Number.isFinite(Date.parse(value))) return false;
  const match = /^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.exec(value);
  if (!match) return false;
  const [, year, month, day] = match.map(Number);
  const calendarDate = new Date(0);
  calendarDate.setUTCFullYear(year, month - 1, day);
  return calendarDate.getUTCDate() === day;
}

function defaultAgentName(jobId) {
  return `codex-${jobId.slice(-4)}`;
}

function validJobRecords(jobs) {
  return Array.isArray(jobs) && jobs.every((job) =>
    isJsonObject(job) && typeof job.jobId === "string" && job.jobId.trim().length > 0 &&
    VALID_STATUSES.has(job.status) &&
    (job.changedFiles === undefined || (Array.isArray(job.changedFiles) &&
      job.changedFiles.every((file) => isJsonObject(file) && typeof file.path === "string" &&
        typeof file.status === "string" && (file.fileUri === undefined || typeof file.fileUri === "string"))))
  );
}

function extensionValue(object, key) {
  const property = Object.getOwnPropertyDescriptor(object, key);
  if (!property?.enumerable) return;
  const value = property.value;
  if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) return value;
  if (typeof value === "object") return value;
}

// Measure compact JSON as we clone. Never stringify an unbounded tree or invoke its toJSON.
function cloneExtension(value, remaining, depth = 0) {
  if (value === undefined || remaining < 1) return;
  if (value === null || typeof value !== "object") {
    if (typeof value === "string" && value.length > remaining) return;
    const bytes = Buffer.byteLength(JSON.stringify(value));
    if (bytes <= remaining) return { value, bytes };
    return;
  }
  if (depth >= MAX_EXTENSION_DEPTH || remaining < 2) return;
  let bytes = 2;
  if (Array.isArray(value)) {
    if (value.length * 2 + 1 > remaining) return;
    const items = [];
    for (let i = 0; i < value.length; i++) {
      if (i) bytes++;
      const item = cloneExtension(extensionValue(value, i), remaining - bytes, depth + 1);
      if (!item) return;
      items.push(item.value);
      bytes += item.bytes;
    }
    return { value: items, bytes };
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) return;
  const entries = [];
  for (const key of Object.keys(value)) {
    if (UNSAFE_KEYS.has(key)) continue;
    const child = extensionValue(value, key);
    if (child === undefined) continue;
    if (key.length > remaining - bytes) return;
    bytes += Buffer.byteLength(JSON.stringify(key)) + 1 + (entries.length ? 1 : 0);
    const item = cloneExtension(child, remaining - bytes, depth + 1);
    if (!item) return;
    entries.push([key, item.value]);
    bytes += item.bytes;
    if (entries.length === MAX_EXTENSION_KEYS) break;
  }
  return { value: Object.fromEntries(entries), bytes };
}

// Charge only retained fields, including the braces and separators of each nonempty extension object.
function preserveExtensions(raw, clean, budget, reserved) {
  if (!isJsonObject(raw) || !budget.bytes) return clean;
  let count = 0;
  for (const key of Object.keys(raw)) {
    if (Object.hasOwn(clean, key) || reserved?.has(key) || UNSAFE_KEYS.has(key) || key.length > budget.bytes) continue;
    const overhead = Buffer.byteLength(JSON.stringify(key)) + 1 + (count ? 1 : 2);
    const item = cloneExtension(extensionValue(raw, key), budget.bytes - overhead);
    if (!item) continue;
    Object.defineProperty(clean, key, { value: item.value, enumerable: true, configurable: true, writable: true });
    budget.bytes -= overhead + item.bytes;
    if (++count === MAX_EXTENSION_KEYS) break;
  }
  return clean;
}

function responseKindFields({ responseKind }) {
  return ["final_answer", "unphased", "partial"].includes(responseKind) ? { responseKind } : {};
}

function turnStart(job) {
  return job.turnStartedAt || job.prompts?.find((p) => p.whipCount === job.whipCount)?.ts || job.startedAt;
}

function turnDuration(durationMs, start, end) {
  if (Number.isFinite(durationMs) && durationMs >= 0) return Math.round(durationMs);
  const elapsed = Date.parse(end) - Date.parse(start);
  return Number.isFinite(elapsed) ? Math.max(0, elapsed) : undefined;
}

const GIT_COMMIT_SCHEMA = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i).nullable();
const GIT_SUMMARY_SCHEMA = z.object({
  workspaceKind: z.enum(["direct", "worktree", "read_only"]),
  baseCommit: GIT_COMMIT_SCHEMA,
  currentHead: GIT_COMMIT_SCHEMA,
  trackedChanged: z.number().int().nonnegative().safe(),
  untracked: z.number().int().nonnegative().safe(),
  untrackedPreview: z.array(z.string().transform((name) => sliceResponseText(name, 512))),
  filesTruncated: z.boolean(),
  diffTruncated: z.boolean(),
  snapshotStatus: z.enum(["complete", "partial", "unavailable", "skipped_read_only"]),
});

function sanitizeGitSummary(raw) {
  if (!isJsonObject(raw) || !Array.isArray(raw.untrackedPreview)) return;
  return GIT_SUMMARY_SCHEMA.safeParse({ ...raw, untrackedPreview: raw.untrackedPreview.slice(0, 10) }).data;
}

function redactDiagnostics(lines = []) {
  // A trailing newline leaves an empty partial line in the stream buffer.
  const end = lines.at(-1) === "" ? lines.length - 1 : lines.length;
  return stripVTControlCharacters(lines.slice(Math.max(0, end - 15), end).join("\n"))
    .replace(/\t/g, " ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "")
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk-|gh[po]_|AIza)[\w.-]+/g, "[REDACTED]")
    .replace(/((?:api[_-]?key|token|secret|password)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|\S+)/gi, "$1[REDACTED]")
    .trim().slice(0, 2000);
}

function sanitizedDiagnostics({ status, errorDiagnostics }) {
  return (status === "failed" || status === "aborted") && typeof errorDiagnostics === "string"
    ? redactDiagnostics(errorDiagnostics.split("\n")) : "";
}

const TOKEN_FIELDS = [
  "totalTokens", "inputTokens", "cachedInputTokens", "cacheWriteInputTokens", "outputTokens", "reasoningOutputTokens",
];

function sanitizeTokenUsage(raw) {
  if (!isJsonObject(raw?.total) || !isJsonObject(raw.last)) return;
  const count = (n) => Number.isSafeInteger(n) && n >= 0;
  const breakdown = (value) => Object.fromEntries(TOKEN_FIELDS.map((key) => [key, count(value[key]) ? value[key] : 0]));
  const total = breakdown(raw.total);
  const last = breakdown(raw.last);
  const modelContextWindow = count(raw.modelContextWindow) ? raw.modelContextWindow : null;
  return {
    total, last, modelContextWindow,
    cacheHitRate: last.inputTokens > 0 ? Number((last.cachedInputTokens / last.inputTokens).toFixed(4)) : null,
    contextUsageRatio: modelContextWindow > 0 ? Number((last.inputTokens / modelContextWindow).toFixed(4)) : null,
  };
}

function sanitizeReroutedModel(raw) {
  if (!isJsonObject(raw)) return;
  const label = (s) => typeof s === "string" ? s.slice(0, 120) : "";
  return { fromModel: label(raw.fromModel), toModel: label(raw.toModel), reason: label(raw.reason) };
}

function sanitizeJob(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.jobId !== "string") return null;
  const budget = { bytes: MAX_EXTENSION_BYTES };
  const status = VALID_STATUSES.has(raw.status) ? raw.status : "failed";
  const retained = Array.isArray(raw.events) ? raw.events.filter(isJsonObject) : [];
  const droppedEventCount = (Number.isSafeInteger(raw.droppedEventCount) && raw.droppedEventCount >= 0
    ? raw.droppedEventCount : 0) + Math.max(0, retained.length - MAX_EVENTS_PER_JOB);
  // Give legacy events stable cursors without guessing which turn produced them.
  let nextEventSeq = droppedEventCount + 1;
  const events = retained.slice(-MAX_EVENTS_PER_JOB).map((e) => {
    const seq = Number.isSafeInteger(e.seq) && e.seq >= nextEventSeq ? e.seq : nextEventSeq;
    nextEventSeq = seq + 1;
    return preserveExtensions(e, {
      seq,
      ...(Number.isSafeInteger(e.whipCount) && e.whipCount >= 0 ? { whipCount: e.whipCount } : {}),
      ts: typeof e.ts === "string" ? e.ts : new Date().toISOString(),
      type: typeof e.type === "string" ? e.type : "log",
      text: typeof e.text === "string" ? sliceResponseText(e.text, 1200) : "",
      ...(typeof e.itemId === "string" && e.itemId ? { itemId: e.itemId } : {}),
    }, budget, RESERVED_EVENT_KEYS);
  });
  if (Number.isSafeInteger(raw.nextEventSeq)) nextEventSeq = Math.max(nextEventSeq, raw.nextEventSeq);
  const preview = raw.livePreview;
  const livePreview = status === "running" && (preview?.type === "delta" || preview?.type === "think") &&
    typeof preview.text === "string" && validTimestamp(preview.ts)
    ? { type: preview.type, text: sliceTailSurrogateSafe(preview.text, 1200), ts: preview.ts }
    : undefined;
  const prompts = Array.isArray(raw.prompts)
    ? raw.prompts
        .filter((prompt) => prompt && Number.isSafeInteger(prompt.whipCount) && prompt.whipCount >= 0 &&
          typeof prompt.text === "string" && typeof prompt.ts === "string" && prompt.ts.length <= 32 &&
          Number.isFinite(Date.parse(prompt.ts)))
        .slice(-MAX_PROMPTS_PER_JOB)
        .map((prompt) => {
          const images = sanitizePromptImages(prompt.images);
          return preserveExtensions(prompt, {
            whipCount: prompt.whipCount, text: prompt.text.slice(0, MAX_STORED_PROMPT_CHARS), ts: prompt.ts,
            ...(images.length ? { images } : {}),
          }, budget, RESERVED_PROMPT_KEYS);
        })
    : [];
  const whipCount = Number.isSafeInteger(raw.whipCount) && raw.whipCount >= 0 ? raw.whipCount : 0;
  const startedAt = typeof raw.startedAt === "string" ? raw.startedAt : new Date().toISOString();
  const turnStartedAt = validTimestamp(raw.turnStartedAt) ? raw.turnStartedAt : turnStart({ prompts, whipCount, startedAt });
  const finishedAt = typeof raw.finishedAt === "string" ? raw.finishedAt : undefined;
  const responses = new Map();
  if (Array.isArray(raw.responses)) {
    for (const response of raw.responses) {
      if (!response || !Number.isSafeInteger(response.whipCount) || response.whipCount < 0 ||
          typeof response.text !== "string" || typeof response.ts !== "string" ||
          response.ts.length > 32 || !Number.isFinite(Date.parse(response.ts))) continue;
      const { whipCount } = response;
      if (!isTerminalStatus(response.status) && isTerminalStatus(responses.get(whipCount)?.status)) continue;
      responses.delete(whipCount);
      responses.set(whipCount, response);
      if (responses.size > MAX_RESPONSES_PER_JOB) responses.delete(responses.keys().next().value);
    }
  }
  const tokenUsage = sanitizeTokenUsage(raw.tokenUsage);
  const reroutedModel = sanitizeReroutedModel(raw.reroutedModel);
  const activePhase = ACTIVE_PHASES.has(raw.phase) ? raw.phase : raw.launchNonce ? "launch" : "running";
  const errorDiagnostics = sanitizedDiagnostics(raw);
  return preserveExtensions(raw, {
    jobId: raw.jobId,
    phase: status === "running" ? activePhase : "terminal",
    ...(tokenUsage ? { tokenUsage } : {}),
    ...(reroutedModel ? { reroutedModel } : {}),
    ...(Number.isSafeInteger(raw.compactionCount) && raw.compactionCount > 0 ? { compactionCount: raw.compactionCount } : {}),
    ...(errorDiagnostics ? { errorDiagnostics } : {}),
    sessionId: typeof raw.sessionId === "string" && raw.sessionId.trim() ? raw.sessionId : undefined,
    agentName: AGENT_NAME.safeParse(raw.agentName).data ?? defaultAgentName(raw.jobId),
    enableBoard: raw.enableBoard === true && typeof raw.sessionId === "string" && Boolean(raw.sessionId.trim()),
    developerInstructions: typeof raw.developerInstructions === "string" ? raw.developerInstructions : undefined,
    worktreePath: typeof raw.worktreePath === "string" ? raw.worktreePath : undefined,
    worktreeSubdir: typeof raw.worktreeSubdir === "string" ? raw.worktreeSubdir : undefined,
    executionCwd: typeof raw.executionCwd === "string" ? raw.executionCwd : undefined,
    ...(status === "running" && Array.isArray(raw.worktreeLeaseKeys)
      ? { worktreeLeaseKeys: raw.worktreeLeaseKeys.filter((key) => typeof key === "string" && /^[a-f0-9]{64}$/.test(key)) }
      : {}),
    originRepoRoot: typeof raw.originRepoRoot === "string" ? raw.originRepoRoot : undefined,
    originRepoDirty: raw.originRepoDirty === true ? true : undefined,
    originGitCommonDir: typeof raw.originGitCommonDir === "string" ? raw.originGitCommonDir : undefined,
    worktreeBase: typeof raw.worktreeBase === "string" ? raw.worktreeBase : undefined,
    worktreePreparing: raw.worktreePreparing === true,
    ...(typeof raw.worktreeTerminationError === "string" && raw.worktreeTerminationError
      ? { worktreeTerminationError: raw.worktreeTerminationError.slice(0, 500) } : {}),
    worktreeCleanupOwner: typeof raw.worktreeCleanupOwner === "string" ? raw.worktreeCleanupOwner : undefined,
    ...(raw.worktreeCleanupRemoving === true ? { worktreeCleanupRemoving: true } : {}),
    worktreeCleanupVerifiedFingerprint: typeof raw.worktreeCleanupVerifiedFingerprint === "string" &&
      raw.worktreeCleanupVerifiedFingerprint.length <= 128 ? raw.worktreeCleanupVerifiedFingerprint : undefined,
    ownerInstanceId: typeof raw.ownerInstanceId === "string" ? raw.ownerInstanceId : undefined,
    threadId: typeof raw.threadId === "string" ? raw.threadId : undefined,
    activeTurnId: undefined,
    ...(typeof raw.launchNonce === "string" && NONCE_PATTERN.test(raw.launchNonce) ? { launchNonce: raw.launchNonce } : {}),
    ...(validTimestamp(raw.launchDeadlineAt) ? { launchDeadlineAt: raw.launchDeadlineAt } : {}),
    ...(Number.isSafeInteger(raw.runnerPid) && raw.runnerPid > 0 ? { runnerPid: raw.runnerPid } : {}),
    ...(validTimestamp(raw.heartbeatAt) ? { heartbeatAt: raw.heartbeatAt } : {}),
    ...(status === "running" && !raw.launchNonce && Number.isFinite(raw.heartbeatSuspicion?.since) &&
      Number.isFinite(raw.heartbeatSuspicion.beat)
      ? { heartbeatSuspicion: { since: raw.heartbeatSuspicion.since, beat: raw.heartbeatSuspicion.beat } } : {}),
    ...(validTimestamp(raw.abortRequestedAt) ? { abortRequestedAt: raw.abortRequestedAt } : {}),
    title: typeof raw.title === "string" ? raw.title.slice(0, 80) : "Codex 任务",
    cwd: typeof raw.cwd === "string" ? raw.cwd : undefined,
    status,
    whipCount,
    model: typeof raw.model === "string" ? raw.model : DEFAULT_SETTINGS.model,
    reasoningEffort: typeof raw.reasoningEffort === "string" ? raw.reasoningEffort : DEFAULT_SETTINGS.reasoningEffort,
    ...(normalizeServiceTier(raw.serviceTier) ? { serviceTier: normalizeServiceTier(raw.serviceTier) } : {}),
    ...(typeof raw.turnServiceTier === "string"
      ? { turnServiceTier: normalizeServiceTier(raw.turnServiceTier) }
      : {}),
    ...(normalizeServiceTier(raw.resolvedServiceTier)
      ? { resolvedServiceTier: normalizeServiceTier(raw.resolvedServiceTier) }
      : {}),
    sandbox: typeof raw.sandbox === "string" && Object.hasOwn(SANDBOX_RANK, raw.sandbox) ? raw.sandbox : "workspace-write",
    startedAt,
    turnStartedAt,
    turnDurationMs: status === "running" ? undefined : turnDuration(raw.turnDurationMs, turnStartedAt, finishedAt),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    finishedAt,
    events,
    nextEventSeq,
    droppedEventCount,
    livePreview,
    prompts,
    responses: Array.from(responses.values(), (response) => {
      const { whipCount, text, ts, status, error } = response;
      const tokenUsage = sanitizeTokenUsage(response.tokenUsage);
      const diagnostics = sanitizedDiagnostics(response);
      const durationMs = turnDuration(response.durationMs, prompts.find((p) => p.whipCount === whipCount)?.ts, ts);
      return preserveExtensions(response, {
        whipCount,
        text: archiveResponseText(text),
        ...responseKindFields(response),
        ...(tokenUsage ? { tokenUsage } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ts,
        ...(isTerminalStatus(status) ? { status } : {}),
        ...(diagnostics ? { errorDiagnostics: diagnostics } : {}),
        ...(typeof error === "string" && error ? { error: error.slice(0, 1200) } : {}),
      }, budget, RESERVED_RESPONSE_KEYS);
    }),
    lastResponse: typeof raw.lastResponse === "string" ? sliceResponseText(raw.lastResponse, MAX_STORED_RESPONSE_CHARS) : "",
    ...responseKindFields(raw),
    error: typeof raw.error === "string" ? raw.error : undefined,
    diffStat: typeof raw.diffStat === "string" ? raw.diffStat : "",
    diffText: typeof raw.diffText === "string" ? raw.diffText : "",
    changedFiles: Array.isArray(raw.changedFiles) ? raw.changedFiles.slice(0, 80) : [],
    gitSummary: sanitizeGitSummary(raw.gitSummary),
  }, budget, RESERVED_JOB_KEYS);
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function ownerPid(instanceId) {
  return typeof instanceId === "string" ? Number(instanceId.match(/^inst_(\d+)_/)?.[1]) || 0 : 0;
}

// The synchronous jobs.lock transaction also covers dispatch and re-dispatch.
// Resolve the existing prefix so a new child under a junction cannot evade a reservation.
function canonicalPath(file) {
  let dir = path.resolve(file);
  while (true) {
    try {
      return path.join(fs.realpathSync.native(dir), path.relative(dir, file));
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      const parent = path.dirname(dir);
      if (parent === dir) return path.resolve(file);
      dir = parent;
    }
  }
}

function containsPath(root, file) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

function worktreeInUse(jobs, target) {
  const root = canonicalPath(target.worktreePath);
  const inside = (file) => file && (containsPath(target.worktreePath, file) || containsPath(root, canonicalPath(file)));
  return jobs.some((job) => {
    if (job.jobId === target.jobId) return job.status === "running";
    // Even a completed child needs its origin to verify its registration.
    if (job.worktreePath && inside(job.originRepoRoot)) return true;
    return job.status === "running" && [job.cwd, job.worktreePath, job.originRepoRoot].some(inside);
  });
}

function releaseLockFile(filePath, token) {
  try {
    removeFileWithRetry(filePath);
  } catch (error) {
    // A cleanup error must not turn a committed update into a failed transaction.
    if (token) pendingReleases.set(filePath, token);
    process.emitWarning(`Could not release ${path.basename(filePath)} (${error.code || error.name}).`);
  }
}

// A live PID cannot be reclaimed by other processes. On the next acquisition
// retry only abandoned claims with our original token, never a replacement.
function retryPendingReleases() {
  for (const [file, token] of pendingReleases) {
    if (activeLocks.has(path.resolve(file))) continue;
    try {
      if (fs.readFileSync(file, "utf8") === token) removeFileWithRetry(file, 0);
      pendingReleases.delete(file);
    } catch (error) {
      if (error.code === "ENOENT") pendingReleases.delete(file);
    }
  }
}

// A caller spanning awaits must release in finally. Non-blocking acquisition
// can retry once after reclaiming a dead owner, without sleeping the event loop.
function acquireFileLock(lockPath, instanceId, waitMs = 0) {
  if (pendingReleases.size) retryPendingReleases();
  const resolvedLockPath = path.resolve(lockPath);
  // Publish the owner and acquire the lock in one filesystem operation.
  const candidate = `${lockPath}.${instanceId}`;
  fs.writeFileSync(candidate, instanceId);
  const deadline = Date.now() + waitMs;
  let reclaimed = false;
  try {
    while (true) {
      try {
        fs.linkSync(candidate, lockPath);
        break;
      } catch (err) {
        // A delete-pending NTFS link can still block publication of the next owner.
        if (err.code !== "EEXIST" && !TRANSIENT_FILE_ERRORS.has(err.code)) throw err;
        const owner = loadLockOwner(lockPath);
        if (owner && (!isPidAlive(ownerPid(owner)) || (owner === instanceId && !activeLocks.has(resolvedLockPath)))) {
          reclaimLock(lockPath, candidate, owner, `${lockPath}.${owner}.reclaim`, instanceId);
          if (!reclaimed && waitMs === 0) {
            reclaimed = true;
            continue;
          }
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) return;
        Atomics.wait(FILE_WAIT, 0, 0, Math.min(15 + Math.random() * 10, remainingMs));
      }
    }
    activeLocks.add(resolvedLockPath);
    return () => {
      activeLocks.delete(resolvedLockPath);
      releaseLockFile(lockPath, instanceId);
    };
  } finally {
    releaseLockFile(candidate);
  }
}

function lockToken() {
  return "inst_" + process.pid + "_" + crypto.randomBytes(12).toString("hex");
}

function worktreeKey(file) {
  const absolute = canonicalPath(file);
  return crypto.createHash("sha256").update(process.platform === "win32" ? absolute.toLowerCase() : absolute).digest("hex");
}

function lockWorktreeKey(kind, key) {
  return acquireFileLock(path.join(os.tmpdir(), "codex-forge-" + kind + "-" + key + ".lock"), lockToken());
}

function sharedWorktreeLock(kind, file) {
  return lockWorktreeKey(kind, worktreeKey(file));
}

function dispatchKey(job) {
  return JSON.stringify([job.jobId, job.whipCount ?? 0, job.ownerInstanceId, job.launchNonce,
    job.cwd, job.worktreePath, job.originRepoRoot]);
}

// Remember the original canonical keys across restarts and junction changes.
// A nested checkout also depends on every managed ancestor of its origin.
function managedWorktrees(job) {
  const roots = new Map();
  for (const file of [job.cwd, job.worktreePath, job.originRepoRoot]) {
    if (!file) continue;
    for (let dir = canonicalPath(file); path.dirname(dir) !== dir; dir = path.dirname(dir)) {
      if (path.basename(path.dirname(dir)).toLowerCase() === "worktrees") roots.set(worktreeKey(dir), dir);
    }
  }
  return roots;
}

function usageDirectory(key) {
  return path.join(os.tmpdir(), "codex-forge-usage-" + key);
}

function usageLeases(job, storeKey) {
  if (!job.worktreeLeaseKeys?.length) return [];
  const id = crypto.createHash("sha256").update(storeKey).update(dispatchKey(job)).digest("hex");
  const name = ownerPid(job.ownerInstanceId) + "-" + id + ".lease";
  return job.worktreeLeaseKeys.map((key) => ({ key, file: path.join(usageDirectory(key), name) }));
}

// Only remove the empty directory under the dispatch marker. Otherwise a
// simultaneous publisher could lose it between mkdir and exclusive create.
function removeEmptyUsageDirectory(key, held) {
  let release;
  try {
    if (!held) {
      release = lockWorktreeKey("removing", key);
      if (!release) return;
    }
    fs.rmdirSync(usageDirectory(key));
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) process.emitWarning("Usage directory cleanup failed: " + error.code);
  } finally {
    release?.();
  }
}

// Pruning requires the removal marker. A stale lease still protects a live
// runner, even after its store has marked the turn aborted.
function hasWorktreeUsage(file, prune = false) {
  const key = worktreeKey(file);
  const dir = usageDirectory(key);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory()) return true;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  for (const name of names) {
    const match = /^(\d+)-[a-f0-9]{64}\.lease$/.exec(name);
    if (!match) return true;
    const lease = path.join(dir, name);
    const info = fs.lstatSync(lease, { throwIfNoEntry: false });
    if (!info) continue;
    if (!info.isFile() || Date.now() - info.mtimeMs <= RUNNER_HEARTBEAT_STALE_MS || isPidAlive(Number(match[1]))) return true;
    if (prune) removeFileWithRetry(lease);
  }
  if (prune) removeEmptyUsageDirectory(key, true);
  return false;
}

// Publish leases under the same markers used by cleanup, before committing
// running records. Keep the previous owner's leases through a failed handoff.
function commitWithDispatchGuards(jobs, running, storeKey, commit) {
  const held = new Map();
  const created = [];
  let committed = false;
  try {
    for (const job of jobs) {
      if (job.status !== "running") {
        delete job.worktreeLeaseKeys;
        continue;
      }
      if (running.delete(dispatchKey(job))) continue;
      const keys = [];
      for (const [key, root] of managedWorktrees(job)) {
        if (!held.has(key)) {
          const release = lockWorktreeKey("removing", key);
          if (!release) throw Object.assign(new Error("Worktree 正在清理，无法在该目录启动任务"), { code: "EBUSY" });
          held.set(key, release);
        }
        // Reserve real launches and pending checkouts before creation. For
        // ownerless records, a nonexistent cwd alone identifies no checkout.
        if (job.ownerInstanceId || job.launchNonce || job.worktreePath || fs.lstatSync(root, { throwIfNoEntry: false })) {
          keys.push(key);
        }
      }
      if (keys.length) job.worktreeLeaseKeys = keys;
      else delete job.worktreeLeaseKeys;
      for (const { key, file } of usageLeases(job, storeKey)) {
        const dir = usageDirectory(key);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (!fs.lstatSync(dir).isDirectory()) throw new Error("Invalid worktree lease directory");
        try {
          fs.writeFileSync(file, "", { flag: "wx", mode: 0o600 });
          created.push({ key, file });
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
          const now = new Date();
          fs.lutimesSync(file, now, now);
        }
      }
    }
    commit();
    committed = true;
  } finally {
    // The remaining dispatches were replaced, finalized or reclaimed.
    for (const { key, file } of committed ? [...running.values()].flat() : created) {
      releaseLockFile(file);
      removeEmptyUsageDirectory(key, held.has(key));
    }
    for (const release of held.values()) release();
  }
}

function withFileLock(lockPath, instanceId, update, waitMs = 5000) {
  const release = acquireFileLock(lockPath, instanceId, waitMs);
  if (!release) throw new Error(`Timed out acquiring ${path.basename(lockPath)}`);
  try {
    return update();
  } finally {
    release();
  }
}

function loadLockOwner(lockPath, retryMs = 0) {
  try {
    const owner = retryFileOperation(() => fs.readFileSync(lockPath, "utf8"), retryMs);
    return /^inst_\d+_[a-f0-9]+$/.test(owner) ? owner : undefined;
  } catch (err) {
    if (!TRANSIENT_SIGNAL_ERRORS.has(err.code)) throw err;
    return undefined;
  }
}

function loadStaleReclaimOwner(reclaimPath, instanceId) {
  let owner;
  try {
    owner = loadLockOwner(reclaimPath);
  } catch {
    // Use the age threshold for unreadable claims as well as legacy empty claims.
  }
  if (owner) {
    if (!isPidAlive(ownerPid(owner)) || (owner === instanceId && !activeLocks.has(path.resolve(reclaimPath)))) return owner;
    return;
  }
  let stat;
  try {
    stat = fs.statSync(reclaimPath, { throwIfNoEntry: false });
  } catch (error) {
    if (!TRANSIENT_SIGNAL_ERRORS.has(error.code)) throw error;
    return;
  }
  if (stat && Date.now() - stat.mtimeMs >= 2000) {
    return `unreadable:${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}`;
  }
}

function reclaimLock(lockPath, candidate, owner, reclaimPath, instanceId, readOwner = loadLockOwner) {
  try {
    fs.linkSync(candidate, reclaimPath);
  } catch (error) {
    if (TRANSIENT_FILE_ERRORS.has(error.code)) return;
    if (error.code !== "EEXIST") throw error;
    const staleOwner = loadStaleReclaimOwner(reclaimPath, instanceId);
    if (staleOwner) {
      // Serialize removal of an abandoned claim too, so a contender cannot remove its replacement.
      const key = crypto.createHash("sha256")
        .update(path.basename(reclaimPath)).update("\0").update(staleOwner).digest("hex");
      const recoveryPath = path.join(path.dirname(reclaimPath), `${key}.reclaim`);
      reclaimLock(reclaimPath, candidate, staleOwner, recoveryPath, instanceId, (file) => loadStaleReclaimOwner(file, instanceId));
    }
    return;
  }
  const resolvedReclaimPath = path.resolve(reclaimPath);
  activeLocks.add(resolvedReclaimPath);
  try {
    if (readOwner(lockPath) === owner) releaseLockFile(lockPath);
  } finally {
    activeLocks.delete(resolvedReclaimPath);
    // Unlike contention checks, the release check has no outer retry loop.
    try {
      if (loadLockOwner(reclaimPath, 300) === instanceId) releaseLockFile(reclaimPath);
    } catch (error) {
      process.emitWarning(`Could not release ${path.basename(reclaimPath)} (${error.code || error.name}).`);
    }
  }
}

function addJobEvent(job, type, text, { itemId, completed } = {}) {
  if (!job) return;
  const cleaned = String(text ?? "").trim();
  if (!cleaned) return;
  const now = new Date().toISOString();
  job.events ??= [];
  job.updatedAt = now;
  const whipCount = job.whipCount ?? 0;
  // Older runners can still submit delta/think events directly. New streams use livePreview.
  const previous = job.events.at(-1);
  if ((type === "delta" || type === "think") && previous?.type === type &&
      previous.whipCount === whipCount && previous.text.length < 500) {
    previous.text = sliceResponseText(previous.text + (type === "delta" ? String(text) : cleaned), 1200);
    previous.ts = now;
    return;
  }
  if (type === "cmd" && completed && itemId) {
    const started = job.events.findLast((e) => e.type === "cmd" && e.itemId === itemId && e.whipCount === whipCount);
    if (started) {
      started.text = sliceResponseText(cleaned, 1200);
      started.ts = now;
      return;
    }
  }
  job.droppedEventCount ??= 0;
  job.nextEventSeq ??= (job.events.at(-1)?.seq ?? job.droppedEventCount + job.events.length) + 1;
  job.events.push({
    seq: job.nextEventSeq++, whipCount, ts: now, type, text: sliceResponseText(cleaned, 1200), ...(itemId ? { itemId } : {}),
  });
  if (job.events.length > MAX_EVENTS_PER_JOB) {
    job.droppedEventCount += job.events.length - MAX_EVENTS_PER_JOB;
    job.events = job.events.slice(-MAX_EVENTS_PER_JOB);
  }
}

function buildTurnResponse(job, text) {
  const diagnostics = sanitizedDiagnostics(job);
  return {
    whipCount: job.whipCount,
    text,
    ...responseKindFields(job),
    ...(job.turnDurationMs !== undefined ? { durationMs: job.turnDurationMs } : {}),
    ...(job.tokenUsage ? { tokenUsage: job.tokenUsage } : {}),
    ...(diagnostics ? { errorDiagnostics: diagnostics } : {}),
    ts: job.status === "running" ? job.updatedAt : job.finishedAt || job.updatedAt,
    status: job.status,
    ...(job.status !== "running" && job.error ? { error: String(job.error).slice(0, 1200) } : {}),
  };
}

// Keep annotations on the target record. The caller supplies a copy for a frozen snapshot.
function mergeTurnResponse(job, text, previous, preserveArchive) {
  const response = buildTurnResponse(job, text);
  if (!validTimestamp(response.ts)) response.ts = validTimestamp(job.updatedAt) ? job.updatedAt : new Date().toISOString();
  if (!previous) return response;
  if (preserveArchive) {
    response.ts = previous.ts;
    // Older writers may have saved more text, including an unfiltered draft.
    // Never substitute that draft for a known final answer.
    if (previous.text.length >= text.length && (!text || response.responseKind !== "final_answer")) {
      response.text = previous.text;
    }
  }
  delete previous.error;
  delete previous.errorDiagnostics;
  return Object.assign(previous, response);
}

function archiveTurnResponse(job, { preserveArchive = false } = {}) {
  job.responses ??= [];
  const previous = job.responses.find(({ whipCount }) => whipCount === job.whipCount);
  const response = mergeTurnResponse(job, archiveResponseText(job.lastResponse || ""), previous, preserveArchive);
  if (!previous) job.responses.push(response);
  job.responses = job.responses.slice(-MAX_RESPONSES_PER_JOB);
}

function finishJobRecord(job, status, error, eventType, eventText, { durationMs, stderrTail } = {}) {
  job.status = status;
  job.phase = "terminal";
  const diagnostics = status === "failed" || status === "aborted" ? redactDiagnostics(stderrTail) : "";
  if (diagnostics) job.errorDiagnostics = diagnostics;
  else delete job.errorDiagnostics;
  delete job.heartbeatSuspicion;
  job.error = error;
  job.finishedAt = new Date().toISOString();
  job.turnStartedAt = turnStart(job);
  job.turnDurationMs = turnDuration(durationMs, job.turnStartedAt, job.finishedAt);
  archiveTurnResponse(job);
  job.activeTurnId = undefined;
  job.cancelRequested = false;
  delete job.livePreview;
  delete job._turnOutput;
  delete job._turnStreamText;
  delete job._finalAgentMessages;
  delete job._turnError;
  addJobEvent(job, eventType, eventText);
  return job;
}

function summarizeJob(j, includeProgress = true) {
  const lastEv = j.events[j.events.length - 1];
  return {
    jobId: j.jobId,
    sessionId: j.sessionId,
    agentName: j.agentName,
    worktreePath: j.worktreePath,
    worktreeBase: j.worktreeBase,
    gitSummary: j.gitSummary,
    worktreeSubdir: j.worktreeSubdir,
    executionCwd: j.executionCwd,
    originRepoDirty: j.originRepoDirty,
    ...(j.worktreeTerminationError ? { worktreeTerminationError: j.worktreeTerminationError } : {}),
    ...(j.worktreeCleanupRemoving ? { worktreeCleanupRemoving: true } : {}),
    originRepoRoot: j.originRepoRoot,
    threadId: j.threadId,
    title: j.title,
    cwd: j.cwd,
    status: j.status,
    phase: j.phase,
    ...(j.tokenUsage ? { tokenUsage: j.tokenUsage } : {}),
    ...(j.reroutedModel ? { reroutedModel: j.reroutedModel } : {}),
    ...(j.compactionCount ? { compactionCount: j.compactionCount } : {}),
    ...(j.errorDiagnostics ? { errorDiagnostics: j.errorDiagnostics } : {}),
    ...responseKindFields(j),
    whipCount: j.whipCount,
    model: j.model,
    reasoningEffort: j.reasoningEffort,
    ...(j.serviceTier ? { serviceTier: j.serviceTier } : {}),
    ...(j.turnServiceTier !== undefined ? { turnServiceTier: j.turnServiceTier } : {}),
    ...(j.resolvedServiceTier ? { resolvedServiceTier: j.resolvedServiceTier } : {}),
    sandbox: j.sandbox,
    startedAt: j.startedAt,
    turnStartedAt: turnStart(j),
    turnDurationMs: j.turnDurationMs,
    updatedAt: j.updatedAt,
    finishedAt: j.finishedAt,
    error: j.error,
    eventCount: j.events.length,
    ...(includeProgress && j.livePreview ? { livePreview: j.livePreview } : {}),
    lastEventText: includeProgress && lastEv ? `[${lastEv.type}] ${lastEv.text.slice(0, 140)}` : undefined,
  };
}

function fitLatestSnapshotResponse(response, remainingBytes) {
  const marker = SNAPSHOT_RESPONSE_TRUNCATION;
  const entry = { ...response, text: marker };
  if (Buffer.byteLength(JSON.stringify(entry)) > remainingBytes) return;

  let low = 0;
  let high = Math.min(response.text.length, MAX_LATEST_RESPONSE_CHARS - marker.length);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    entry.text = sliceResponseText(response.text, mid) + marker;
    if (Buffer.byteLength(JSON.stringify(entry)) <= remainingBytes) low = mid;
    else high = mid - 1;
  }
  entry.text = sliceResponseText(response.text, low) + marker;
  return entry;
}

function snapshotResponses(job) {
  const responses = [...(job.responses || [])];
  const lastResponse = job.lastResponse || "";
  const currentIndex = responses.findIndex(({ whipCount }) => whipCount === job.whipCount);
  let current = currentIndex >= 0 ? responses.splice(currentIndex, 1)[0] : undefined;
  if (job.status === "running" || current || lastResponse || job.error) {
    current = mergeTurnResponse(job, lastResponse, current && { ...current }, job.status !== "running");
  }

  responses.sort((a, b) => b.whipCount - a.whipCount);
  if (current) responses.unshift(current);
  const snapshot = [];
  // Charge the serialized UTF-8 size, including JSON escapes, array brackets and commas.
  let remainingBytes = MAX_SNAPSHOT_RESPONSES_BYTES - 2;
  for (const response of responses) {
    const latest = response === current;
    const entry = latest
      ? { ...response, text: truncateResponseText(response.text, MAX_LATEST_RESPONSE_CHARS, LATEST_RESPONSE_TRUNCATION) }
      : response;
    const bytes = Buffer.byteLength(JSON.stringify(entry)) + (snapshot.length ? 1 : 0);
    if (bytes > remainingBytes) {
      if (latest) {
        const trimmed = fitLatestSnapshotResponse(response, remainingBytes);
        if (trimmed) snapshot.push(trimmed);
      }
      break;
    }
    snapshot.push(entry);
    remainingBytes -= bytes;
  }
  return snapshot.sort((a, b) => a.whipCount - b.whipCount);
}


function sidecarKey(id) {
  return process.platform === "win32" && typeof id === "string" ? id.toLowerCase() : id;
}

function signalName(jobId, whipCount) {
  return typeof jobId === "string" && JOB_ID_PATTERN.test(jobId) &&
    Number.isSafeInteger(whipCount) && whipCount >= 0
    ? jobId + ".w" + whipCount + ".json"
    : null;
}

function turnSignalStem(jobId, whipCount) {
  const name = signalName(jobId, whipCount);
  if (!name) throw new Error("Invalid job ID or whip count.");
  return name.slice(0, -5);
}

function isTerminalStatus(status) {
  return status !== "running" && VALID_STATUSES.has(status);
}

function completionSignal(job) {
  return {
    jobId: job.jobId,
    whipCount: job.whipCount,
    status: job.status,
    threadId: typeof job.threadId === "string" ? job.threadId : null,
    finishedAt: typeof job.finishedAt === "string" ? job.finishedAt : undefined,
    error: typeof job.error === "string" ? job.error.slice(0, 1200) : null,
    diffStat: typeof job.diffStat === "string" ? job.diffStat.slice(0, 4000) : "",
    eventCount: Array.isArray(job.events) ? job.events.length : 0,
  };
}

function readSignal(filePath) {
  try {
    if (fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) return loadJsonStrict(filePath);
  } catch (error) {
    if (!(error instanceof SyntaxError) && !TRANSIENT_SIGNAL_ERRORS.has(error.code)) throw error;
  }
}

function sanitizeAbortSignal(raw) {
  if (!raw || typeof raw.ownerInstanceId !== "string" || !raw.ownerInstanceId.trim() ||
      (raw.sessionId != null && !REQUIRED_SESSION_ID.safeParse(raw.sessionId).success) ||
      typeof raw.reason !== "string" || !validTimestamp(raw.requestedAt)) return;
  const { ownerInstanceId, sessionId, reason, requestedAt } = raw;
  return { ownerInstanceId, ...(sessionId !== undefined ? { sessionId } : {}), reason, requestedAt };
}

const MODEL_PRESET_SCHEMA = z.object({
  id: z.string().trim().min(1),
  displayName: z.string().trim().min(1),
  efforts: z.array(EFFORT_SCHEMA),
  serviceTiers: z.array(MODEL_SERVICE_TIER_SCHEMA).transform(dedupeModelServiceTiers).optional(),
  defaultServiceTier: SERVICE_TIER_SCHEMA.nullable().optional(),
});
const MODEL_CATALOG_SCHEMA = z.array(MODEL_PRESET_SCHEMA).min(1);
const MODEL_SOURCE_KEY_SCHEMA = z.string().trim().min(1);

function createJobStore({ dataDir, instanceId, heartbeatGraceMs = RUNNER_HEARTBEAT_GRACE_MS }) {
  const DATA_DIR = path.resolve(dataDir);
  const SIGNALS_DIR = path.join(DATA_DIR, "signals");
  const TURNS_DIR = path.join(DATA_DIR, "turns");
  const WORKTREES_DIR = path.join(DATA_DIR, "worktrees");
  const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
  const SETTINGS_LOCK = path.join(DATA_DIR, "settings.lock");
  const JOBS_FILE = path.join(DATA_DIR, "jobs.json");
  const JOBS_LOCK = path.join(DATA_DIR, "jobs.lock");
  const MODELS_FILE = path.join(DATA_DIR, "models.json");
  const MODELS_LOCK = path.join(DATA_DIR, "models.lock");
  const RATE_LIMITS_FILE = path.join(DATA_DIR, "rate-limits.json");
  const RATE_LIMITS_LOCK = path.join(DATA_DIR, "rate-limits.lock");
  fs.mkdirSync(SIGNALS_DIR, { recursive: true });
  const storeKey = worktreeKey(DATA_DIR);

  let settings = { ...DEFAULT_SETTINGS };
  // A restored file is authoritative, including its revision. Only new writes
  // need to advance past revisions this instance has already observed.
  let highestRevision = settings.revision;

  function rememberSettings(current) {
    settings = current;
    highestRevision = Math.max(highestRevision, current.revision);
  }

  refreshSettings();

  function refreshSettings(onError) {
    try {
      rememberSettings(loadSettingsStrict(settings));
    } catch (error) {
      onError?.(error);
    }
    return { ...settings };
  }

  function loadSettingsStrict(fallback = {}) {
    return sanitizeSettings(loadStoreJson(SETTINGS_FILE, (value) =>
      isJsonObject(value) && typeof value.sandbox === "string" && SANDBOX_ENUM.safeParse(value.sandbox).success, fallback));
  }

  function updateSettingsLocked(mutator) {
    return withFileLock(SETTINGS_LOCK, instanceId, () => {
      rememberSettings(loadSettingsStrict());
      const next = { ...settings };
      mutator(next);
      if (highestRevision === Number.MAX_SAFE_INTEGER) throw new Error("Settings revision limit reached");
      // A new instance can reuse a revision after restoring an older settings file.
      const persisted = sanitizeSettings({
        ...next, revision: highestRevision + 1, writeId: crypto.randomBytes(12).toString("hex"),
      });
      saveJson(SETTINGS_FILE, persisted, instanceId, { fsync: true });
      rememberSettings(persisted);
      return { ...settings };
    });
  }

  function enforceSandbox(requested) {
    return withFileLock(SETTINGS_LOCK, instanceId, () => {
      rememberSettings(loadSettingsStrict());
      const maxAllowed = settings.sandbox;
      if (!requested || !Object.hasOwn(SANDBOX_RANK, requested)) {
        return { sandbox: maxAllowed, downgraded: false };
      }
      if (SANDBOX_RANK[requested] > SANDBOX_RANK[maxAllowed]) {
        return { sandbox: maxAllowed, downgraded: true };
      }
      return { sandbox: requested, downgraded: false };
    });
  }

  function loadCachedModels({ withMetadata = false } = {}) {
    const raw = loadJson(MODELS_FILE, null);
    const parsed = MODEL_CATALOG_SCHEMA.safeParse(Array.isArray(raw) ? raw : raw?.models);
    const models = parsed.success ? parsed.data : structuredClone(DEFAULT_MODEL_PRESETS);
    if (!withMetadata) return models;
    const sourceKey = MODEL_SOURCE_KEY_SCHEMA.safeParse(raw?.sourceKey).data;
    return {
      models,
      ...(parsed.success && validTimestamp(raw.updatedAt) ? { updatedAt: raw.updatedAt } : {}),
      ...(parsed.success && sourceKey ? { sourceKey } : {}),
    };
  }

  function isModelCacheStale(maxAgeMs = 24 * 60 * 60 * 1000, { updatedAt } = loadCachedModels({ withMetadata: true })) {
    const parsed = updatedAt ? Date.parse(updatedAt) : NaN;
    return !Number.isFinite(parsed) || Date.now() - parsed > maxAgeMs;
  }

  function saveCachedModels(models, sourceKey, { expectedUpdatedAt } = {}) {
    const parsedModels = MODEL_CATALOG_SCHEMA.parse(models);
    const parsedSourceKey = sourceKey !== undefined ? MODEL_SOURCE_KEY_SCHEMA.parse(sourceKey) : undefined;
    return withFileLock(MODELS_LOCK, instanceId, () => {
      if (expectedUpdatedAt !== undefined) {
        const currentUpdatedAt = loadCachedModels({ withMetadata: true }).updatedAt ?? null;
        if (currentUpdatedAt !== expectedUpdatedAt) return null;
      }
      const entry = {
        models: parsedModels,
        updatedAt: new Date().toISOString(),
        ...(parsedSourceKey !== undefined ? { sourceKey: parsedSourceKey } : {}),
      };
      saveJson(MODELS_FILE, entry, instanceId);
      return entry;
    });
  }

  function loadRateLimitsState() {
    const raw = loadJson(RATE_LIMITS_FILE, null);
    const record = sanitizeRateLimitsRecord(raw);
    const clearedOrders = {};
    // Keep the order of explicit clears so an older response cannot restore a missing field.
    for (const field of RATE_LIMITS_FIELDS) {
      const clearedAtOrder = raw?.clearedOrders?.[field];
      if (record.samples[field] === null && Number.isSafeInteger(clearedAtOrder) && clearedAtOrder >= 0) {
        clearedOrders[field] = clearedAtOrder;
        record.nextOrder = Math.max(record.nextOrder, clearedAtOrder);
      }
    }
    return { record, clearedOrders };
  }

  function loadRateLimits() {
    return loadRateLimitsState().record;
  }

  function saveRateLimits(record, clearedOrders) {
    const sanitized = sanitizeRateLimitsRecord(record);
    saveJson(RATE_LIMITS_FILE, { ...sanitized, clearedOrders }, instanceId);
    return sanitized;
  }

  function withRateLimitsLock(update, waitMs = RATE_LIMITS_LOCK_WAIT_MS) {
    try {
      return withFileLock(RATE_LIMITS_LOCK, instanceId, update, waitMs);
    } catch {
      // Quota telemetry is best effort, including during lock contention or I/O failures.
      return undefined;
    }
  }

  function reserveRateLimitsOrder() {
    return withRateLimitsLock(() => {
      const { record, clearedOrders } = loadRateLimitsState();
      if (record.nextOrder === Number.MAX_SAFE_INTEGER) return undefined;
      record.nextOrder += 1;
      return saveRateLimits(record, clearedOrders).nextOrder;
    });
  }

  function clearRateLimitsSamples(samples, clearedOrders, order) {
    samples.status = "unsupported";
    for (const field of RATE_LIMITS_FIELDS) {
      samples[field] = null;
      clearedOrders[field] = order;
    }
  }

  function commitRateLimitsObservation({ order, normalized, nowMs = Date.now() }, { lockWaitMs } = {}) {
    if (normalized?.status !== "ok" && normalized?.status !== "unsupported") return loadRateLimits();
    return withRateLimitsLock(() => {
      const { record, clearedOrders } = loadRateLimitsState();
      const { samples, refresh } = record;
      if (!Number.isSafeInteger(order) && record.nextOrder === Number.MAX_SAFE_INTEGER) return record;
      const effectiveOrder = Number.isSafeInteger(order) ? order : record.nextOrder + 1;
      record.nextOrder = Math.max(record.nextOrder, effectiveOrder);
      const fieldOrder = (field) => samples[field]?.order ?? clearedOrders[field] ?? 0;

      if (normalized.status === "unsupported") {
        if (RATE_LIMITS_FIELDS.some((field) => fieldOrder(field) > effectiveOrder)) return record;
        clearRateLimitsSamples(samples, clearedOrders, effectiveOrder);
      } else {
        let accepted = false;
        for (const field of RATE_LIMITS_FIELDS) {
          const sample = normalized.bucket[field];
          if (fieldOrder(field) > effectiveOrder || (normalized.partial && sample === undefined)) continue;
          samples[field] = sample == null ? null : { ...sample, order: effectiveOrder };
          if (sample == null) clearedOrders[field] = effectiveOrder;
          else delete clearedOrders[field];
          accepted = true;
        }
        if (!accepted) return record;
        samples.status = "available";
      }

      if (effectiveOrder >= (refresh.order ?? 0)) {
        refresh.order = effectiveOrder;
        refresh.failureCount = 0;
        refresh.lastAttemptAtMs = nowMs;
        refresh.lastSuccessAtMs = nowMs;
        refresh.nextAttemptAtMs = null;
      }
      return saveRateLimits(record, clearedOrders);
    }, lockWaitMs) ?? loadRateLimits();
  }

  function recordRateLimitsFailure({ order, nowMs = Date.now(), unsupported = false, cooldownMs = 60_000 } = {}) {
    return withRateLimitsLock(() => {
      const { record, clearedOrders } = loadRateLimitsState();
      const effectiveOrder = Number.isSafeInteger(order)
        ? order
        : Math.min(Number.MAX_SAFE_INTEGER, record.nextOrder + 1);
      record.nextOrder = Math.max(record.nextOrder, effectiveOrder);
      const { refresh } = record;
      if (effectiveOrder < (refresh.order ?? 0)) return record;
      if (unsupported) {
        const fieldOrder = (field) => record.samples[field]?.order ?? clearedOrders[field] ?? 0;
        if (!RATE_LIMITS_FIELDS.some((field) => fieldOrder(field) > effectiveOrder)) {
          clearRateLimitsSamples(record.samples, clearedOrders, effectiveOrder);
        }
      }
      refresh.order = effectiveOrder;
      refresh.failureCount = Math.min(Number.MAX_SAFE_INTEGER, refresh.failureCount + 1);
      refresh.lastAttemptAtMs = nowMs;
      refresh.nextAttemptAtMs = nowMs + cooldownMs;
      return saveRateLimits(record, clearedOrders);
    }) ?? loadRateLimits();
  }

  function loadJobsStrict({ allowMissing = true } = {}) {
    const records = loadStoreJson(JOBS_FILE, validJobRecords, allowMissing ? [] : undefined);
    return records.map(sanitizeJob).filter(Boolean);
  }

  function loadJobs() {
    const records = loadJson(JOBS_FILE, []);
    return Array.isArray(records) ? records.map(sanitizeJob).filter(Boolean) : [];
  }

  function jobsFileStamp() {
    try {
      const stat = fs.statSync(JOBS_FILE, { bigint: true, throwIfNoEntry: false });
      return stat ? `${stat.ino}:${stat.mtimeNs}:${stat.size}` : "missing";
    } catch {
      return undefined;
    }
  }

  // Snapshots are shared by server readers only. Writers always load fresh, mutable records under lock.
  let jobsSnapshot;

  function inspectJobsSnapshot() {
    const stamp = jobsFileStamp();
    if (stamp !== undefined && stamp === jobsSnapshot?.stamp) return { jobs: jobsSnapshot.jobs };
    jobsSnapshot = undefined;
    let jobs;
    try {
      // Never cache an empty fallback for a transient read error (including ENOENT after a successful stat).
      jobs = loadJobsStrict({ allowMissing: stamp === "missing" });
    } catch (error) {
      return { jobs: [], error };
    }
    if (stamp === undefined || (stamp === "missing" && jobs.length)) return { jobs };
    const pending = [jobs];
    while (pending.length) {
      const value = pending.pop();
      Object.freeze(value);
      for (const child of Object.values(value)) {
        if (child && typeof child === "object") pending.push(child);
      }
    }
    jobsSnapshot = { stamp, jobs };
    return { jobs };
  }

  function loadJobsSnapshot() {
    return inspectJobsSnapshot().jobs;
  }

  function createJobsMonitor(read = loadJobs) {
    let stamp;
    let lastReadAt = -Infinity;

    // Capture our own writes before releasing the lock so a subsequent edit cannot be missed.
    function markWritten() {
      stamp = jobsFileStamp();
      lastReadAt = Date.now();
    }

    function readIfChanged(force = false) {
      if (!force && Date.now() - lastReadAt < 4000) return;
      const next = jobsFileStamp();
      if (!force && (next === undefined || next === stamp)) return;
      const jobs = read({ allowMissing: next === "missing" });
      lastReadAt = Date.now();
      if (next !== undefined) stamp = next;
      return jobs;
    }

    return { markWritten, readIfChanged };
  }

  function isJobOwnerAlive(job) {
    // Only reconciliation may retire a live PID based on its heartbeat.
    return job.ownerInstanceId === instanceId || isPidAlive(ownerPid(job.ownerInstanceId));
  }

  function heartbeatPath(jobId, whipCount) {
    return path.join(SIGNALS_DIR, turnSignalStem(jobId, whipCount) + ".hb.json");
  }

  // A nonempty directory cannot be replaced by rename. Its only entry is a
  // unique token, also the staged heartbeat for a writer. Both a stale
  // reclaimer and the original owner can safely release that exact token:
  // rmdir cannot remove a nonempty successor, even after a long suspension.
  function releaseHeartbeatClaim(dir, token) {
    try {
      if (token) fs.rmSync(path.join(dir, token), { force: true });
      fs.rmdirSync(dir);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "ENOTEMPTY", "EEXIST"].includes(error.code)) {
        process.emitWarning("Heartbeat unlock failed: " + error.code);
      }
    }
  }

  function reclaimHeartbeatClaim(dir, current, candidate, token) {
    if (current.isFile()) {
      // Upgrade an abandoned file lock from a previous runner.
      const expired = (file) => {
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!stat?.isFile()) return;
        const owner = loadLockOwner(file);
        if (owner && !isPidAlive(ownerPid(owner))) return owner;
        if (Date.now() - stat.mtimeMs >= HEARTBEAT_LOCK_STALE_MS) {
          return owner || "invalid-" + stat.ino + "-" + stat.mtimeMs;
        }
      };
      const owner = expired(dir);
      if (owner) reclaimLock(dir, candidate, owner, dir + "." + owner + ".reclaim", token, expired);
      return;
    }
    if (!current.isDirectory()) return;
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    const [owner] = entries;
    if (entries.length > 1 || (owner && !/^inst_\d+_[a-f0-9]+$/.test(owner))) return;
    // Read the age after the token, so a new directory replacing an old one
    // between the two reads cannot inherit the age of the previous claim.
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) return;
    if (owner && isPidAlive(ownerPid(owner)) && Date.now() - stat.mtimeMs < HEARTBEAT_LOCK_STALE_MS) return;
    releaseHeartbeatClaim(dir, owner);
  }

  function lockHeartbeat(jobId, whipCount, { recover = false, beat } = {}) {
    const dir = path.join(SIGNALS_DIR, turnSignalStem(jobId, whipCount) + ".hb.lock");
    const token = lockToken();
    const candidate = dir + "." + token;
    const entry = path.join(candidate, token);
    fs.mkdirSync(candidate, { mode: 0o700 });
    let locked = false;
    try {
      fs.writeFileSync(entry, beat ? JSON.stringify(beat) : token, { flag: "wx", mode: 0o600 });
      // Windows can replace a legacy regular file with a directory. Check
      // explicitly, and allow revocation only under the reconciler's jobs.lock.
      const current = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (current) {
        if (!recover) return;
        reclaimHeartbeatClaim(dir, current, entry, token);
        if (fs.lstatSync(dir, { throwIfNoEntry: false })) return;
      }
      try {
        fs.renameSync(candidate, dir);
        locked = true;
      } catch (error) {
        if (["EEXIST", "ENOTEMPTY", "ENOTDIR"].includes(error.code) || TRANSIENT_FILE_ERRORS.has(error.code)) return;
        throw error;
      }
      return {
        publish() {
          // Rename and revocation compete for the same source. If the rename
          // wins, the locked re-read sees it. Otherwise it cannot be replayed.
          try {
            retryFileOperation(() => fs.renameSync(path.join(dir, token), heartbeatPath(jobId, whipCount)), 100);
            return true;
          } catch (error) {
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
            throw error;
          }
        },
        release() { releaseHeartbeatClaim(dir, token); },
      };
    } finally {
      if (!locked) releaseHeartbeatClaim(candidate, token);
    }
  }

  let lastHeartbeatOwner;
  function writeHeartbeat(jobId, whipCount, ownerInstanceId, heartbeatAt) {
    // Never acquire jobs.lock from inside this lock. A runner waking after
    // reclamation must not republish a sidecar, even if signal publication failed.
    const lock = lockHeartbeat(jobId, whipCount, { beat: { ownerInstanceId, pid: process.pid, heartbeatAt } });
    if (!lock) return false;
    try {
      const stamp = jobsFileStamp();
      if (!stamp || stamp !== lastHeartbeatOwner?.stamp || jobId !== lastHeartbeatOwner.jobId ||
          whipCount !== lastHeartbeatOwner.whipCount || ownerInstanceId !== lastHeartbeatOwner.ownerInstanceId) {
        const owned = loadJobsStrict().find((job) => job.jobId === jobId && job.whipCount === whipCount &&
          job.status === "running" && job.ownerInstanceId === ownerInstanceId && !job.launchNonce);
        if (!owned) return false;
        lastHeartbeatOwner = { stamp, jobId, whipCount, ownerInstanceId, leases: usageLeases(owned, storeKey) };
      }
      if (!lock.publish()) return false;
      // Touch only existing leases. A late beat cannot recreate a retired one.
      const now = new Date();
      for (const { file } of lastHeartbeatOwner.leases) fs.lutimesSync(file, now, now);
      return true;
    } finally {
      lock.release();
    }
  }

  function readHeartbeat(jobId, whipCount) {
    if (!signalName(jobId, whipCount)) return;
    try {
      return loadJsonStrict(heartbeatPath(jobId, whipCount), undefined);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }

  function removeHeartbeat(jobId, whipCount, owner) {
    const lock = owner && lockHeartbeat(jobId, whipCount);
    if (owner && !lock) return;
    try {
      if (owner && readHeartbeat(jobId, whipCount)?.ownerInstanceId !== owner) return;
      removeFileWithRetry(heartbeatPath(jobId, whipCount));
    } finally {
      lock?.release();
    }
  }

  function launchErrorPath(jobId, whipCount) {
    return path.join(SIGNALS_DIR, turnSignalStem(jobId, whipCount) + ".launch-err.txt");
  }

  function writeLaunchError(jobId, whipCount, message) {
    atomicWriteFileSync(launchErrorPath(jobId, whipCount), sliceResponseText(String(message).trim(), 500),
      { instanceId, mode: 0o600 });
  }

  function readLaunchError(jobId, whipCount) {
    if (!signalName(jobId, whipCount)) return;
    try {
      const file = launchErrorPath(jobId, whipCount);
      return retryFileOperation(() => fs.readFileSync(file, "utf8"), 300).trim().slice(0, 500);
    } catch {
      // Launch diagnostics are optional.
    }
  }

  function removeLaunchError(jobId, whipCount) {
    removeFileWithRetry(launchErrorPath(jobId, whipCount));
  }

  // Windows reuses PIDs aggressively. Older runners only refresh the inline timestamp.
  function staleHeartbeatTime(job, now) {
    if (job.status !== "running" || job.launchNonce) return;
    let beat = Date.parse(job.heartbeatAt);
    let hb;
    try {
      hb = readHeartbeat(job.jobId, job.whipCount);
    } catch (error) {
      // A temporarily unreadable heartbeat is not evidence of a dead runner.
      if (TRANSIENT_FILE_ERRORS.has(error.code)) return;
      throw error;
    }
    if (job.ownerInstanceId && hb?.ownerInstanceId === job.ownerInstanceId && validTimestamp(hb.heartbeatAt)) {
      beat = Math.max(Number.isFinite(beat) ? beat : -Infinity, Date.parse(hb.heartbeatAt));
    }
    if (Number.isFinite(beat) && now - beat > RUNNER_HEARTBEAT_STALE_MS) return beat;
  }

  function isRunnerHeartbeatStale(job, now = Date.now()) {
    return staleHeartbeatTime(job, now) !== undefined;
  }

  function isLiveForeignJob(job) {
    return job.ownerInstanceId !== instanceId && isJobOwnerAlive(job);
  }

  function writeCompletionSignal(job, renameBudgetMs = 200) {
    const name = signalName(job.jobId, job.whipCount);
    if (!name || !isTerminalStatus(job.status)) return;
    const signal = completionSignal(job);
    saveJson(path.join(SIGNALS_DIR, name), signal, instanceId, { compact: true, renameBudgetMs });
    return signal;
  }

  function writeCompletionSignalWithRetry(job, deadline) {
    for (let attempt = 1; ; attempt++) {
      try {
        return writeCompletionSignal(job, Math.max(0, deadline - performance.now()));
      } catch (error) {
        const code = error.code ?? error.errors?.[0]?.code;
        if (attempt >= 3 || !SIGNAL_WRITE_RETRY_ERRORS.has(code) || performance.now() + 20 * attempt >= deadline) throw error;
        Atomics.wait(FILE_WAIT, 0, 0, 20 * attempt);
      }
    }
  }

  function readCompletionSignal(jobId, whipCount) {
    const name = signalName(jobId, whipCount);
    if (!name) return;
    const signal = readSignal(path.join(SIGNALS_DIR, name));
    if (signal?.jobId === jobId && signal.whipCount === whipCount && isTerminalStatus(signal.status)) {
      return signal;
    }
  }

  async function waitForTurnCompletion(jobId, whipCount, waitSeconds) {
    const name = signalName(jobId, whipCount);
    if (!name) throw new Error("Invalid job ID or whip count.");
    const timeoutMs = Math.max(0, Math.min(50, Number(waitSeconds) || 0)) * 1000;
    const monitor = createJobsMonitor(loadJobsStrict);
    const readResult = (force = false) => {
      const signal = readCompletionSignal(jobId, whipCount);
      if (signal) return signal;
      let jobs;
      try {
        jobs = monitor.readIfChanged(force);
      } catch {
        return undefined;
      }
      const job = jobs?.find((record) =>
        record.jobId === jobId && record.whipCount === whipCount && isTerminalStatus(record.status));
      if (job) return completionSignal(job);
    };
    const existing = readResult(true);
    if (existing || !timeoutMs) return existing;

    let watcher;
    let fallback;
    let timeout;
    try {
      return await new Promise((resolve, reject) => {
        function check(deadline = false) {
          try {
            const result = readResult(deadline);
            if (result || deadline) resolve(result);
          } catch (error) {
            reject(error);
          }
        }

        try {
          watcher = fs.watch(SIGNALS_DIR, (_event, filename) => {
            if (!filename || filename === name) check();
          });
          watcher.on("error", () => watcher.close());
        } catch {
          // Periodic reads also cover unavailable filesystem notifications.
        }
        fallback = setInterval(check, 500);
        timeout = setTimeout(() => check(true), timeoutMs);
        check();
      });
    } finally {
      watcher?.close();
      clearInterval(fallback);
      clearTimeout(timeout);
    }
  }

  function turnInputPath(jobId, whipCount, nonce) {
    if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)) throw new Error("Invalid launch nonce.");
    return path.join(TURNS_DIR, turnSignalStem(jobId, whipCount) + "." + nonce + ".json");
  }

  function writeTurnInput(jobId, whipCount, nonce, payload) {
    const filename = turnInputPath(jobId, whipCount, nonce);
    fs.mkdirSync(TURNS_DIR, { recursive: true, mode: 0o700 });
    saveJson(filename, payload, instanceId, { mode: 0o600, fsync: true });
  }

  function readTurnInput(jobId, whipCount, nonce) {
    return loadJsonStrict(turnInputPath(jobId, whipCount, nonce), undefined);
  }

  function removeTurnInput(jobId, whipCount, nonce) {
    removeFileWithRetry(turnInputPath(jobId, whipCount, nonce));
  }

  function sweepExpiredTurnInputs(maxAgeMs = 3_600_000) {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) throw new Error("Invalid maximum turn input age.");
    const cutoff = Date.now() - maxAgeMs;
    let entries;
    try {
      entries = fs.readdirSync(TURNS_DIR, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return 0;
      throw error;
    }
    // A corrupt main record cannot authorize deleting any turn's input.
    if (entries.length) loadJobsStrict();
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !TURN_INPUT_PATTERN.test(sidecarKey(entry.name))) continue;
      const file = path.join(TURNS_DIR, entry.name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (stat?.mtimeMs <= cutoff) {
        fs.rmSync(file, { force: true });
        removed += 1;
      }
    }
    return removed;
  }

  function abortSignalPath(jobId, whipCount) {
    return path.join(SIGNALS_DIR, turnSignalStem(jobId, whipCount) + ".abort.json");
  }

  function writeAbortSignal(jobId, whipCount, payload) {
    const signal = sanitizeAbortSignal(payload);
    if (!signal) throw new Error("Invalid abort signal.");
    saveJson(abortSignalPath(jobId, whipCount), signal, instanceId, { compact: true });
    return signal;
  }

  function readAbortSignal(jobId, whipCount) {
    return sanitizeAbortSignal(readSignal(abortSignalPath(jobId, whipCount)));
  }

  function removeAbortSignal(jobId, whipCount, owner) {
    const requestedOwner = owner && readAbortSignal(jobId, whipCount)?.ownerInstanceId;
    if (requestedOwner && requestedOwner !== owner) return;
    removeFileWithRetry(abortSignalPath(jobId, whipCount));
  }

  function afterJobsCommit(action, operation) {
    try {
      action();
    } catch (error) {
      // The disk record is authoritative even if a sidecar cannot be published or removed.
      process.emitWarning("jobs.json committed; " + operation + " failed (" + (error.code || error.name) + ").");
    }
  }

  function updateJobsLocked(change, { beforeRelease, pruneHistory = true, keepUsageLeases } = {}) {
    const evictedIds = withFileLock(JOBS_LOCK, instanceId, () => {
      const jobs = loadJobsStrict();
      const previousIds = new Set(jobs.map((job) => sidecarKey(job.jobId)));
      const running = new Map(jobs.filter((job) => job.status === "running")
        .map((job) => [dispatchKey(job), usageLeases(job, storeKey)]));
      const signals = change(jobs);
      if (signals === undefined) return;
      if (!Array.isArray(signals)) throw new TypeError("A jobs update must return an array of completion records.");
      for (const key of keepUsageLeases ?? []) running.delete(key);
      // A cleanup keeps this reservation across asynchronous Git/fs removal.
      // Checking the candidate records here closes the gap after jobs.lock is released.
      for (const job of jobs) {
        if (!job.worktreeCleanupRemoving || !job.worktreePath) continue;
        const pid = ownerPid(job.worktreeCleanupOwner);
        if ((!pid || isPidAlive(pid)) && worktreeInUse(jobs, job)) {
          throw Object.assign(new Error("Worktree 正在清理，无法在该目录启动任务"), { code: "EBUSY" });
        }
      }
      const finishing = new Map(signals.map((job) => [job.jobId, job.whipCount ?? 0]));
      let terminalCount = 0;
      const retained = jobs.filter((job) => !pruneHistory || job.status === "running" || job.worktreePath || isLiveForeignJob(job) ||
        terminalCount++ < MAX_HISTORY_JOBS || finishing.get(job.jobId) === (job.whipCount ?? 0));
      commitWithDispatchGuards(retained, running, storeKey, () => {
        saveJson(JOBS_FILE, retained, instanceId, { compact: true, fsync: true });
        jobsSnapshot = undefined;
      });
      beforeRelease?.();
      // Serialize publication with deletion, sharing one retry budget across the batch.
      const deadline = performance.now() + 150;
      for (const job of signals) {
        const now = performance.now();
        if (now >= deadline) break;
        afterJobsCommit(() => writeCompletionSignalWithRetry(job, Math.min(deadline, now + 50)), "completion signal write");
      }
      for (const job of retained) previousIds.delete(sidecarKey(job.jobId));
      return previousIds;
    });
    if (evictedIds?.size > 0) {
      afterJobsCommit(() => {
        for (const file of fs.readdirSync(SIGNALS_DIR)) {
          const match = /^([\w-]+)\.w\d+\.(?:(?:abort\.|hb\.)?json|launch-err\.txt)$/.exec(sidecarKey(file));
          if (match && evictedIds.has(match[1])) {
            afterJobsCommit(() => removeFileWithRetry(path.join(SIGNALS_DIR, file)), "evicted signal cleanup");
          }
        }
      }, "signal directory read");
    }
  }

  function reconcileStaleJobs({ now = Date.now(), relaunchUnclaimed, pruneHistory = true } = {}) {
    const unclaimed = [];
    const recovered = [];
    const sidecars = [];
    const releases = [];
    const keepUsageLeases = new Set();
    let suspicionChanged = false;

    function clearSuspicion(job) {
      if (!job.heartbeatSuspicion) return;
      delete job.heartbeatSuspicion;
      suspicionChanged = true;
    }

    function reconcile(jobs) {
      for (const job of jobs) {
        if (job.status !== "running") continue;
        let error;
        let staleBeat;
        if (job.launchNonce) {
          if (Date.parse(job.launchDeadlineAt) > now) {
            if (relaunchUnclaimed) unclaimed.push(job);
            continue;
          }
          // Another detached runner may still claim this nonce until its deadline.
          const detail = readLaunchError(job.jobId, job.whipCount);
          error = detail ? "后台 Codex Runner 启动失败: " + detail : "后台 Codex Runner 未能在期限内启动";
        } else if (!isJobOwnerAlive(job)) {
          error = "后台 Codex Runner 进程已退出，运行中的任务已标记为中断";
        } else {
          if (job.ownerInstanceId === instanceId) continue;
          const suspect = job.heartbeatSuspicion;
          const beat = staleHeartbeatTime(job, now);
          if (beat === undefined) {
            clearSuspicion(job);
            continue;
          }
          // Runner claims persist both PID and inline heartbeat. Preserve legacy
          // expiry for sidecar-only records, still rechecking under the turn lock.
          if (job.runnerPid || job.heartbeatAt || suspect) {
            // Any progress, even between two long sleeps, earns a new grace period.
            if (suspect?.beat !== beat || now < suspect.since) {
              job.heartbeatSuspicion = { since: now, beat };
              suspicionChanged = true;
              continue;
            }
            if (now - suspect.since < heartbeatGraceMs) continue;
          }
          staleBeat = beat;
          error = "后台 Codex Runner 心跳超时，运行中的任务已标记为中断";
        }
        // Lock order: jobs.lock -> try turn lock. A publishing runner wins.
        if (signalName(job.jobId, job.whipCount)) {
          const lock = lockHeartbeat(job.jobId, job.whipCount, { recover: true });
          if (!lock) continue;
          releases.push(lock.release);
        }
        if (staleBeat !== undefined && staleHeartbeatTime(job, now) !== staleBeat) {
          clearSuspicion(job);
          continue;
        }
        // Revoking ownership does not stop the runner synchronously. Leave
        // its PID-bound leases for cleanup to prune once the process exits.
        if (staleBeat !== undefined && isPidAlive(ownerPid(job.ownerInstanceId))) {
          keepUsageLeases.add(dispatchKey(job));
        }
        if (!job.launchNonce) {
          const detail = readLaunchError(job.jobId, job.whipCount);
          if (detail) error += "。Runner 诊断：" + detail;
        }
        sidecars.push({ jobId: job.jobId, whipCount: job.whipCount, nonce: job.launchNonce });
        delete job.launchNonce;
        delete job.launchDeadlineAt;
        recovered.push(finishJobRecord(job, "aborted", error, "abort", error));
      }
      return recovered.length || suspicionChanged ? recovered : undefined;
    }
    try {
      updateJobsLocked(reconcile, { pruneHistory, keepUsageLeases, beforeRelease() {
        // Only delete after jobs.json was durably replaced, still under both locks.
        for (const { jobId, whipCount } of sidecars) {
          if (signalName(jobId, whipCount)) afterJobsCommit(() => removeHeartbeat(jobId, whipCount), "stale heartbeat cleanup");
        }
      } });
    } finally {
      for (const release of releases) release();
    }
    for (const { jobId, whipCount, nonce } of sidecars) {
      if (!signalName(jobId, whipCount)) continue;
      if (nonce) afterJobsCommit(() => removeTurnInput(jobId, whipCount, nonce), "abandoned turn input cleanup");
      afterJobsCommit(() => removeAbortSignal(jobId, whipCount), "stale abort signal cleanup");
      afterJobsCommit(() => removeLaunchError(jobId, whipCount), "launch error cleanup");
    }
    return { recoveredCount: recovered.length, changed: recovered.length > 0 || suspicionChanged, unclaimed };
  }

  return {
    DATA_DIR, SIGNALS_DIR, TURNS_DIR, WORKTREES_DIR, SETTINGS_FILE, SETTINGS_LOCK, JOBS_FILE, JOBS_LOCK, MODELS_FILE,
    RATE_LIMITS_FILE, RATE_LIMITS_LOCK,
    refreshSettings, loadSettingsStrict, updateSettingsLocked, enforceSandbox,
    loadCachedModels, isModelCacheStale, saveCachedModels,
    loadRateLimits, reserveRateLimitsOrder, commitRateLimitsObservation, recordRateLimitsFailure,
    loadJobsStrict, loadJobs, loadJobsSnapshot, inspectJobsSnapshot, createJobsMonitor,
    isLiveForeignJob, isJobOwnerAlive, updateJobs: updateJobsLocked, reconcileStaleJobs,
    signalName, writeCompletionSignal, readCompletionSignal, waitForTurnCompletion,
    turnInputPath, writeTurnInput, readTurnInput, removeTurnInput, sweepExpiredTurnInputs,
    abortSignalPath, writeAbortSignal, readAbortSignal, removeAbortSignal,
    heartbeatPath, writeHeartbeat, readHeartbeat, removeHeartbeat, isRunnerHeartbeatStale,
    launchErrorPath, writeLaunchError, readLaunchError, removeLaunchError,
  };
}

export {
  MAX_HISTORY_JOBS, MAX_EVENTS_PER_JOB, MAX_PROMPTS_PER_JOB, MAX_STORED_PROMPT_CHARS, MAX_RESPONSES_PER_JOB,
  MAX_STORED_TURN_RESPONSE_CHARS, MAX_LATEST_RESPONSE_CHARS, MAX_SNAPSHOT_RESPONSES_BYTES, MAX_STORED_RESPONSE_CHARS,
  MAX_MODEL_RESPONSE_CHARS, MAX_DIFF_CHARS, DIFF_TRUNCATION_MARKER, HISTORY_RESPONSE_TRUNCATION,
  LATEST_RESPONSE_TRUNCATION, SNAPSHOT_RESPONSE_TRUNCATION, MAX_LINE_BYTES, DEFAULT_SETTINGS, DEFAULT_MODEL_PRESETS,
  EFFORT_SCHEMA, SERVICE_TIER_SCHEMA, SERVICE_TIER_INPUT_SCHEMA, REQUIRED_SESSION_ID, SESSION_ID_SCHEMA, AGENT_NAME,
  SANDBOX_ENUM, VALID_STATUSES, SANDBOX_RANK, LAUNCH_CLAIM_DEADLINE_MS, RUNNER_HEARTBEAT_STALE_MS,
  normalizeServiceTier, canonicalServiceTierAlias, dedupeModelServiceTiers, isSameServiceTier, resolveModelServiceTier,
  resolveModelReasoningEffort, formatServiceTierLabel, effectiveJobServiceTier,
  defaultAgentName, sliceResponseText, sliceTailSurrogateSafe, truncateDiffText, truncateResponseText, archiveResponseText,
  sanitizeSettings, sanitizeJob, isPidAlive, ownerPid, saveJson, loadJson, loadJsonStrict, withFileLock, addJobEvent,
  acquireFileLock, sharedWorktreeLock, hasWorktreeUsage, canonicalPath, containsPath, worktreeInUse,
  sanitizeTokenUsage, sanitizeReroutedModel, redactDiagnostics,
  buildTurnResponse, archiveTurnResponse, finishJobRecord, snapshotResponses, summarizeJob, signalName, isTerminalStatus, completionSignal, validJobRecords, createJobStore,
};
