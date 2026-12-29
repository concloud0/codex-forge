import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { StoreCorruptError } from "./atomic-file.mjs";
import { IMAGES_INPUT_SCHEMA, resolveTurnImages } from "./image-input.mjs";
import {
  boardClearFields, boardPinFields, boardPostFields, boardReadFields, clearBoard, listBoardSummaries,
  postBoardMessage, readBoard, removeBoardPin, upsertBoardPin,
} from "./board-store.mjs";
import {
  DRAGON_SPEAK_ENUM, createDragonSpeakTracker,
} from "./dragon-speak.mjs";
import {
  AGENT_NAME, DEFAULT_SETTINGS, EFFORT_SCHEMA, SERVICE_TIER_INPUT_SCHEMA, LAUNCH_CLAIM_DEADLINE_MS,
  MAX_PROMPTS_PER_JOB, MAX_STORED_PROMPT_CHARS, REQUIRED_SESSION_ID, SANDBOX_ENUM, SESSION_ID_SCHEMA,
  addJobEvent, archiveTurnResponse, createJobStore, defaultAgentName, effectiveJobServiceTier,
  finishJobRecord, formatServiceTierLabel, resolveModelReasoningEffort, resolveModelServiceTier,
  isTerminalStatus, SANDBOX_RANK, snapshotResponses, summarizeJob,
} from "./job-store.mjs";
import {
  CodexAppServerClient, collectGitInfo, getMemoriesPolicy, probeCodexLaunchHint, readLocalConfigServiceTier, resolveJobWorkspace, workspaceSandbox,
} from "./codex-runtime.mjs";
import { buildQuotaView, normalizeRateLimitsPayload } from "./rate-limits.mjs";
import { createJobPoller, quotaRefreshAllowed } from "./server-polling.mjs";
import { DEFAULT_PAGE_CHARS, MAX_MODEL_RESPONSE_CHARS, formatModelResponseSlice } from "./turn-output.mjs";
import { createUpdateChecker, parseGithubRepoSlug } from "./update-check.mjs";
import { formatBatchWaitCommand, formatSingleWaitCommand } from "./wait-command.mjs";
import { canAccessAppJob, createWorktreeCleanup, isInWorktree } from "./worktree-cleanup.mjs";
import { samePath } from "./worktree-identity.mjs";
import { formatJobWorkspace } from "./workspace.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const dragonSpeakTracker = createDragonSpeakTracker({
  corpusPath: path.join(PLUGIN_ROOT, "skills", "codex-forge", "references", "dragon-speak-corpus.md"),
});

function parseArg(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  const prefix = `${flag}=`;
  const eq = process.argv.find((a) => a.startsWith(prefix));
  return eq ? eq.slice(prefix.length) : undefined;
}

const INSTANCE_ID = `inst_${process.pid}_${crypto.randomBytes(8).toString("hex")}`;
const store = createJobStore({
  dataDir: parseArg("--data-dir") ||
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", path.basename(PLUGIN_ROOT)),
  instanceId: INSTANCE_ID,
});
const { DATA_DIR } = store;
const WAIT_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "wait-job.mjs");
const { cleanupJobWorktree, isWorktreeCleanupBusy } = createWorktreeCleanup({
  store, instanceId: INSTANCE_ID, requireModelConfirmation: true,
});
const APP_URI = "ui://codex-forge/monitor.html";
const PKG_MANIFEST = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
const VERSION = PKG_MANIFEST.version;
const updateChecker = createUpdateChecker({
  dataDir: DATA_DIR,
  instanceId: INSTANCE_ID,
  currentVersion: VERSION,
  repoSlug: parseGithubRepoSlug(PKG_MANIFEST.repository?.url),
});
const QUOTA_REFRESH_INTERVAL_MS = 5 * 60_000;
const QUOTA_UNSUPPORTED_RECHECK_MS = 30 * 60_000;
const QUOTA_RETRY_COOLDOWN_MS = 15_000;
const MODEL_RETRY_COOLDOWN_MS = 10 * 60_000;

const LAUNCH_HINT_TTL_MS = 60_000;
let launchHint;
let launchHintInFlight;

function cachedLaunchHint() {
  if (launchHint && Date.now() - launchHint.resolvedAt < LAUNCH_HINT_TTL_MS) return launchHint;
  // Discovery only benefits a later turn. Never wait for PowerShell on the dispatch path.
  launchHintInFlight ??= probeCodexLaunchHint()
    .then((hint) => { launchHint = hint; })
    .catch(() => {})
    .finally(() => { launchHintInFlight = undefined; });
}

const reconcileIfNeeded = createJobPoller(store, { inspect: true });
let metadataProbeInFlight;
let modelRefreshPending = false;
let nextModelRetryAt = 0;
let lastEngineError;

function findScopedJob(jobs, jobId, sessionId, scope = sessionId ? "session" : "all") {
  return jobs.find((job) => job.jobId === jobId && canAccessAppJob(job, scope, sessionId));
}

function storeReadError(file, error) {
  if (error instanceof StoreCorruptError) return error;
  return new Error(`读取 ${file} 失败（${error.code || error.name}），请重试。`);
}

function checkedJobs({ jobs, error }) {
  if (error) throw storeReadError("jobs.json", error);
  return jobs;
}

function findJob(jobId, sessionId) {
  return findScopedJob(checkedJobs(store.inspectJobsSnapshot()), jobId, sessionId);
}

// Dispatch and whip both hold jobs.lock while checking other jobs' cleanup claims.
function overlapsBusyWorktree(jobs, target) {
  if (!target.cwd) return false;
  return jobs.some((other) => other.jobId !== target.jobId && other.worktreePath &&
    isWorktreeCleanupBusy(other) && [target.cwd, target.executionCwd, target.originRepoRoot, target.worktreePath]
      .some((dir) => dir && isInWorktree(other.worktreePath, dir)));
}

function jobNotFound(jobId) {
  return textResult(`未找到任务 job_id=${jobId}`, true);
}

function cleanupJobSidecar(cleanup) {
  try {
    cleanup();
  } catch (error) {
    process.emitWarning(`Job sidecar cleanup failed (${error.code || error.name}).`);
  }
}

function failRunnerLaunch(launch, error) {
  const { jobId, whipCount, launchNonce } = launch;
  const identity = launchIdentity(launch);
  const message = `启动后台 Codex Runner 失败: ${error.message}`;
  let failed = false;
  store.updateJobs((jobs) => {
    const job = jobs.find((target) => target.jobId === jobId && launchIdentity(target) === identity);
    if (job?.status !== "running" || job.ownerInstanceId !== INSTANCE_ID) return;
    delete job.launchNonce;
    delete job.launchDeadlineAt;
    failed = true;
    return [finishJobRecord(job, "failed", message, "error", message)];
  });
  if (failed) cleanupJobSidecar(() => store.removeTurnInput(jobId, whipCount, launchNonce));
  return failed;
}

function spawnDetachedRunner(job, allowedRoot) {
  const { jobId, whipCount, launchNonce } = job;
  const child = spawn(process.execPath, [
    path.join(PLUGIN_ROOT, "scripts", "job-runner.mjs"),
    "--detach-launch", "--data-dir", DATA_DIR, "--job", jobId, "--whip", String(whipCount), "--nonce", launchNonce,
  ], {
    detached: true, stdio: "ignore", windowsHide: true,
    env: allowedRoot ? { ...process.env, CODEX_FORGE_ALLOWED_ROOTS: allowedRoot } : process.env,
  });
  child.once("error", (error) => {
    try {
      failRunnerLaunch(job, error);
    } catch (failure) {
      process.emitWarning(`Could not record failed runner launch (${failure.code || failure.name}).`);
    }
  });
  child.unref();
}

function launchRunner(job, allowedRoot) {
  try {
    spawnDetachedRunner(job, allowedRoot);
    return false;
  } catch (error) {
    return failRunnerLaunch(job, error);
  }
}

function abortJob(jobId, sessionId, reason, expectedWhipCount, scope) {
  let result;
  let cleanup;
  store.updateJobs((jobs) => {
    const job = findScopedJob(jobs, jobId, sessionId, scope);
    if (!job) return;
    if (job.status !== "running") {
      result = { ok: true, message: `任务 ${jobId} 当前未在运行` };
      return;
    }
    const { whipCount, launchNonce } = job;
    if (expectedWhipCount !== undefined && whipCount !== expectedWhipCount) {
      result = { ok: false, message: `任务 ${jobId} 已进入第 ${whipCount} 鞭，请刷新后再操作` };
      return;
    }
    if (launchNonce) {
      delete job.launchNonce;
      delete job.launchDeadlineAt;
      cleanup = { whipCount, launchNonce };
      result = { ok: true, message: `已中止尚未启动的任务 (${jobId})` };
      return [finishJobRecord(job, "aborted", reason, "abort", reason)];
    }
    if (!store.isJobOwnerAlive(job)) {
      const message = `后台 Runner 已退出，已将任务 (${jobId}) 标记为中止`;
      cleanup = { whipCount };
      result = { ok: true, message };
      return [finishJobRecord(job, "aborted", message, "abort", message)];
    }

    const now = new Date().toISOString();
    store.writeAbortSignal(jobId, whipCount, {
      ownerInstanceId: job.ownerInstanceId, sessionId: job.sessionId, reason, requestedAt: now,
    });
    job.abortRequestedAt = now;
    addJobEvent(job, "abort", `已提交急停请求：${reason}`);
    result = { ok: true, message: `已提交急停请求 (${jobId})，等待后台 Runner 响应` };
    return [];
  }, { beforeRelease() {
    if (!cleanup) return;
    const { whipCount, launchNonce } = cleanup;
    if (launchNonce) cleanupJobSidecar(() => store.removeTurnInput(jobId, whipCount, launchNonce));
    cleanupJobSidecar(() => store.removeAbortSignal(jobId, whipCount));
    cleanupJobSidecar(() => store.removeHeartbeat(jobId, whipCount));
    cleanupJobSidecar(() => store.removeLaunchError(jobId, whipCount));
  } });
  return result;
}

function engineSnapshot(jobs, lastError = lastEngineError) {
  return {
    state: metadataProbeInFlight?.showModelStatus ? "starting" : lastError ? "error" : "idle",
    runningJobs: jobs.filter((job) => job.status === "running").length,
    lastError,
  };
}

function snapshotState(sessionId, { jobs, error }) {
  const warnings = [];
  if (error) warnings.push(storeReadError("jobs.json", error).message);
  const settings = store.refreshSettings((failure) => warnings.push(storeReadError("settings.json", failure).message));
  let board = null;
  try {
    if (sessionId) board = readBoard(DATA_DIR, sessionId);
  } catch (failure) {
    warnings.push(storeReadError("当前会话黑板", failure).message);
  }
  return { engine: engineSnapshot(jobs, warnings.join("\n") || undefined), settings, board };
}

function saveProbedRateLimits(res, order) {
  if (order === undefined) return "刷新 Codex 额度失败";
  const nowMs = Date.now();
  let unsupported = Boolean(res.rateLimitsUnsupported);
  try {
    if (res.rateLimitsRaw != null) {
      const normalized = normalizeRateLimitsPayload(res.rateLimitsRaw, { observedAtMs: nowMs, isPartial: false });
      if (normalized.status === "ok") {
        store.commitRateLimitsObservation({ order, normalized, nowMs });
        return;
      }
      unsupported ||= normalized.status === "unsupported";
    }
  } catch (error) {
    process.emitWarning(`Could not save Codex quota (${error.code || error.name}).`);
  }
  try {
    store.recordRateLimitsFailure({ order, nowMs, unsupported, cooldownMs: QUOTA_RETRY_COOLDOWN_MS });
  } catch (error) {
    process.emitWarning(`Could not record Codex quota failure (${error.code || error.name}).`);
  }
  return unsupported ? "Codex 额度不可用" : "刷新 Codex 额度失败";
}

function runMetadataProbe({ bypassCooldown = false, updateModels = true, silent = false } = {}) {
  if (metadataProbeInFlight) {
    if ((!updateModels || metadataProbeInFlight.includeModels) && (silent || metadataProbeInFlight.includeQuota)) {
      metadataProbeInFlight.showModelStatus ||= updateModels && !silent;
      metadataProbeInFlight.silent &&= silent;
      return metadataProbeInFlight.promise;
    }
    return metadataProbeInFlight.promise.then(() => runMetadataProbe({ bypassCooldown, updateModels, silent }));
  }
  if (!bypassCooldown && !quotaRefreshAllowed(store.loadRateLimits().refresh, Date.now())) {
    return Promise.resolve({ quotaError: "额度刷新暂缓，请稍后重试" });
  }
  const client = new CodexAppServerClient({
    clientVersion: VERSION, version: VERSION, dataDir: DATA_DIR, pluginRoot: PLUGIN_ROOT,
  });
  // An empty model/list falls back to client.models. Never replace a real cache with built-ins.
  if (silent) client.models = [];
  const startedUpdatedAt = updateModels ? (store.loadCachedModels({ withMetadata: true }).updatedAt ?? null) : undefined;
  const flight = {
    client,
    includeModels: updateModels,
    includeQuota: !silent || quotaRefreshAllowed(store.loadRateLimits().refresh, Date.now(), { automatic: true }),
    showModelStatus: updateModels && !silent,
    silent,
    startedUpdatedAt,
  };
  metadataProbeInFlight = flight;
  flight.promise = new Promise((resolve) => setImmediate(resolve)).then(async () => {
    const cancelled = { modelsError: "模型刷新已取消", quotaError: "额度刷新已取消" };
    try {
      if (metadataProbeInFlight !== flight) return cancelled;
      let order;
      try {
        if (flight.includeQuota) order = store.reserveRateLimitsOrder();
      } catch (error) {
        process.emitWarning(`Could not reserve Codex quota order (${error.code || error.name}).`);
      }
      let res;
      try {
        res = await client.probeMetadata({
          timeoutMs: 15_000, quotaTimeoutMs: 12_000, includeModels: flight.includeModels, includeQuota: flight.includeQuota,
        });
      } catch (error) {
        res = { modelsError: error };
      }
      if (metadataProbeInFlight !== flight) return cancelled;
      const quotaError = flight.silent && !res.rateLimitsRaw ? undefined : saveProbedRateLimits(res, order);

      let modelsError;
      if (flight.includeModels) {
        try {
          if (res.modelsError || !res.models?.length) throw res.modelsError || new Error("Codex 未返回可用模型");
          store.saveCachedModels(
            res.models,
            res.sourceKey,
            !flight.showModelStatus ? { expectedUpdatedAt: flight.startedUpdatedAt } : {}
          );
          lastEngineError = undefined;
        } catch (error) {
          modelsError = error?.message || String(error);
          if (flight.showModelStatus) lastEngineError = modelsError;
        }
      }
      return { modelsError, quotaError };
    } finally {
      if (metadataProbeInFlight === flight) metadataProbeInFlight = undefined;
    }
  });
  return flight.promise;
}

async function maybeRefreshStaleModels() {
  if (modelRefreshPending || metadataProbeInFlight?.includeModels || Date.now() < nextModelRetryAt) return;
  modelRefreshPending = true;
  try {
    if (!store.isModelCacheStale()) return;
    const { modelsError } = await runMetadataProbe({ bypassCooldown: true, silent: true });
    if (!modelsError) return;
  } catch {
    // Keep serving the cached catalog if the background probe fails.
  } finally {
    modelRefreshPending = false;
  }
  nextModelRetryAt = Date.now() + MODEL_RETRY_COOLDOWN_MS;
}

function maybeScheduleQuotaRefresh(allJobs, nowMs = Date.now()) {
  if (metadataProbeInFlight || allJobs.some((job) => job.status === "running")) return;
  const record = store.loadRateLimits();
  if (!quotaRefreshAllowed(record.refresh, nowMs, { automatic: true })) return;
  const quota = buildQuotaView(record, nowMs);
  const { lastAttemptAtMs, lastSuccessAtMs } = record.refresh;
  if (quota.status === "unsupported") {
    if (lastAttemptAtMs === null || nowMs - lastAttemptAtMs >= QUOTA_UNSUPPORTED_RECHECK_MS) {
      void runMetadataProbe({ updateModels: false }).catch((error) => {
        process.emitWarning(`Could not refresh Codex quota (${error.code || error.name}).`);
      });
    }
    return;
  }
  if ((!quota.primary && !quota.secondary && !quota.credits) ||
      lastSuccessAtMs === null || nowMs - lastSuccessAtMs > QUOTA_REFRESH_INTERVAL_MS ||
      quota.primary?.resetPassed || quota.secondary?.resetPassed) {
    void runMetadataProbe({ updateModels: false }).catch((error) => {
      process.emitWarning(`Could not refresh Codex quota (${error.code || error.name}).`);
    });
  }
}

function extractSessionId(explicitSessionId, extra) {
  const meta = extra?._meta;
  return [explicitSessionId, meta?.["com.google.antigravity/conversationId"], meta?.conversationId,
    meta?.sessionId, extra?.sessionId].find((id) => typeof id === "string" && id.trim());
}

function appSessionId(args, extra) {
  const sessionId = args.session_id ?? extractSessionId(undefined, extra);
  assertConversationScope(sessionId, extra);
  return sessionId;
}

function assertConversationScope(sessionId, extra) {
  if (sessionId === undefined) return;
  const meta = extra?._meta;
  const conversationIds = [meta?.["com.google.antigravity/conversationId"], meta?.conversationId];
  if (conversationIds.some((id) => typeof id === "string" && id.trim() && id !== sessionId)) {
    throw new Error("session_id does not match the current conversation");
  }
}

// 清理或删除任务时只比对会话 ID。传输层 sessionId 仅在没有会话 ID 时兜底。
function jobMutationSessionId(explicit, extra) {
  const meta = extra?._meta;
  const ids = [explicit, meta?.["com.google.antigravity/conversationId"], meta?.conversationId]
    .filter((id) => typeof id === "string" && id.trim());
  if (new Set(ids).size > 1) return null;
  return ids[0] ?? extractSessionId(undefined, extra);
}

// Compact snapshot for model-facing tools, bounded below Antigravity's 1 MiB limit.
function buildCompactSnapshot(selectedJobId, sessionId) {
  const snapshot = reconcileIfNeeded();
  const { jobs } = snapshot;
  const { engine, settings, board } = snapshotState(sessionId, snapshot);
  const sessionJobs = sessionId ? jobs.filter((job) => job.sessionId === sessionId) : [];
  const target = sessionJobs.find((job) => job.jobId === selectedJobId) ?? sessionJobs[0];
  return {
    engine,
    memoriesPolicy: getMemoriesPolicy(),
    activeSessionId: sessionId,
    scope: "session",
    counts: {
      session: sessionJobs.length,
      all: jobs.length,
    },
    models: store.loadCachedModels(),
    settings,
    jobs: sessionJobs.slice(0, 20).map((job) => summarizeJob(job, false)),
    selectedJob: target ? { ...summarizeJob(target, false), events: [] } : null,
    board: board ? { seq: board.seq, pinCount: board.pins.length, messageCount: board.messages.length } : null,
  };
}

function compareActivity(a, b) {
  return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
}

function buildSessionDirectory(allJobs) {
  const sessions = new Map();
  for (const { sessionId, firstPinTitle, pinCount, messageCount, updatedAt } of
    listBoardSummaries(DATA_DIR, { includePinTitle: true })) {
    sessions.set(sessionId, { sessionId, label: firstPinTitle, jobCount: 0, runningCount: 0, pinCount, messageCount, updatedAt });
  }

  for (const job of [...allJobs].sort(compareActivity)) {
    const { sessionId } = job;
    if (!sessionId) continue;
    let session = sessions.get(sessionId);
    if (!session) {
      session = { sessionId, label: "", jobCount: 0, runningCount: 0, pinCount: 0, messageCount: 0, updatedAt: job.updatedAt };
      sessions.set(sessionId, session);
    }
    if (!session.jobCount && job.title.trim()) session.label = job.title;
    session.jobCount += 1;
    if (job.status === "running") session.runningCount += 1;
    if (compareActivity(session, job) > 0) session.updatedAt = job.updatedAt;
  }

  return [...sessions.values()].sort(compareActivity).slice(0, 30).map((session) => ({
    ...session,
    label: session.label || session.sessionId.slice(0, 12),
  }));
}

function canDeleteJob(job, scope, sid) {
  return canAccessAppJob(job, scope, sid) && isTerminalStatus(job.status) && !job.worktreePath;
}

// All History can show bound jobs, but bulk clearing never uses the current binding there.
// null excludes a job from all three history counters.
function canClearJob(job, scope, sid) {
  if (!canAccessAppJob(job, scope, scope === "session" ? sid : undefined)) return null;
  return isTerminalStatus(job.status) && !job.worktreePath;
}

function historySummary(jobs, scope, sid) {
  const candidates = [];
  let running = 0;
  let blockedByWorktree = 0;
  for (const job of jobs) {
    const clearable = canClearJob(job, scope, sid);
    if (clearable === null) continue;
    if (clearable) candidates.push(`${job.jobId}:${job.whipCount}`);
    else if (job.status === "running") running++;
    else blockedByWorktree++;
  }
  const clearSignature = crypto.createHash("sha256").update(JSON.stringify(candidates.sort())).digest("hex");
  return { clearable: candidates.length, running, blockedByWorktree, clearSignature };
}

const JOB_FILTER_ENUM = z.enum(["all", "running", "needs_cleanup", "failed"]);

function matchesJobFilter(job, filter) {
  switch (filter) {
    case "running": return job.status === "running";
    case "needs_cleanup": return job.status !== "running" && Boolean(job.worktreePath);
    case "failed": return job.status === "failed" || job.status === "aborted";
    case "all": return true;
  }
}

// Full snapshot for app-only sidebar polling with on-demand git and turn details.
async function buildAppSnapshot(selectedJobId, refreshGit, scope, sessionId,
  { filter = "all", includePrompts = false, includeResponses = false, snapshot = reconcileIfNeeded() } = {}) {
  const { jobs: allJobs } = snapshot;
  const sessionJobs = sessionId ? allJobs.filter((job) => job.sessionId === sessionId) : [];
  const effectiveScope = scope === "session" ? "session" : "all";
  const scopedJobs = effectiveScope === "session" ? sessionJobs : allJobs;
  const filteredJobs = scopedJobs.filter((job) => matchesJobFilter(job, filter));
  // Counters describe the displayed scope. Bulk deletion uses its own, narrower authorization.
  const history = historySummary(allJobs, effectiveScope, sessionId);
  // All History can list every job, but details for session jobs require that session's binding.
  const target =
    (selectedJobId ? findScopedJob(filteredJobs, selectedJobId, sessionId, effectiveScope) : null) ||
    (filter === "all" ? sessionJobs[0] : filteredJobs.find((j) => canAccessAppJob(j, effectiveScope, sessionId))) ||
    null;
  let selectedJob = null;

  if (target) {
    const targetWorkspace = formatJobWorkspace(target, { includePaths: true });
    let liveWorktreeDiff = null;
    if (refreshGit && (targetWorkspace.kind === "direct" || targetWorkspace.kind === "worktree")) {
      liveWorktreeDiff = await collectGitInfo(targetWorkspace.copyPath, target.worktreeBase, {
        workspaceKind: targetWorkspace.kind,
      });
    }
    const cleanupBusy = Boolean(target.worktreePath && isWorktreeCleanupBusy(target));
    selectedJob = {
      ...summarizeJob(target),
      canDelete: canDeleteJob(target, effectiveScope, sessionId),
      canCleanupWorktree: isTerminalStatus(target.status) && Boolean(target.worktreePath) && !cleanupBusy,
      cleanupBusy,
      workspace: targetWorkspace,
      events: target.events.slice(-150),
      droppedEventCount: target.droppedEventCount,
      promptCount: target.prompts.length,
      ...(includePrompts ? { prompts: target.prompts } : {}),
      ...(includeResponses ? { responses: snapshotResponses(target) } : {}),
      diffStat: liveWorktreeDiff ? liveWorktreeDiff.diffStat : target.diffStat,
      diffText: liveWorktreeDiff ? liveWorktreeDiff.diffText : target.diffText,
      changedFiles: liveWorktreeDiff ? liveWorktreeDiff.changedFiles : target.changedFiles || [],
      gitSummary: liveWorktreeDiff?.gitSummary ?? target.gitSummary,
      isLiveWorktreeDiff: Boolean(liveWorktreeDiff),
      persistedDiffVersion: crypto.createHash("sha1")
        .update(JSON.stringify([target.diffText ?? "", target.diffStat ?? "", target.changedFiles || []]))
        .digest("hex").slice(0, 16),
    };
  }

  const { engine, settings, board } = snapshotState(sessionId, snapshot);
  return {
    version: VERSION,
    quota: buildQuotaView(store.loadRateLimits(), Date.now()),
    update: updateChecker.getUpdateView({ dismissedVersion: settings.dismissedUpdateVersion }),
    configServiceTier: readLocalConfigServiceTier(),
    engine,
    memoriesPolicy: getMemoriesPolicy(),
    activeSessionId: sessionId,
    scope: effectiveScope,
    filter,
    filteredTotal: filteredJobs.length,
    history,
    counts: {
      session: sessionJobs.length,
      all: allJobs.length,
      running: scopedJobs.filter((job) => matchesJobFilter(job, "running")).length,
      needsCleanup: scopedJobs.filter((job) => matchesJobFilter(job, "needs_cleanup")).length,
      failed: scopedJobs.filter((job) => matchesJobFilter(job, "failed")).length,
    },
    sessions: buildSessionDirectory(allJobs),
    models: store.loadCachedModels(),
    settings,
    jobs: filteredJobs.slice(0, 40).map((job) => {
      const isCurrentSession = Boolean(sessionId && job.sessionId === sessionId);
      const includePaths = isCurrentSession || !job.sessionId;
      const workspace = formatJobWorkspace(job, { includePaths });
      const summary = summarizeJob(job, isCurrentSession);
      if (!isCurrentSession) {
        delete summary.error;
        delete summary.errorDiagnostics;
      }
      if (!includePaths) {
        delete summary.cwd;
        delete summary.worktreePath;
        delete summary.worktreeSubdir;
        delete summary.executionCwd;
        delete summary.worktreeBase;
        delete summary.gitSummary;
        delete summary.originRepoDirty;
        delete summary.reroutedModel;
        delete summary.tokenUsage;
        delete summary.originRepoRoot;
        delete summary.worktreeTerminationError;
      }
      const canDelete = canDeleteJob(job, effectiveScope, sessionId);
      return { ...summary, workspace, canDelete };
    }),
    selectedJob,
    board,
    boardAgentNames: [...new Set(sessionJobs.map((j) => j.agentName))],
  };
}

function readMonitorHtml() {
  const custom = process.env.CODEX_FORGE_UI_HTML;
  const htmlPath = custom || path.join(PLUGIN_ROOT, "dist", "monitor.html");
  if (!fs.existsSync(htmlPath)) {
    return "<!doctype html><html><body><h3>Monitor UI not built yet. Run npm run build:ui</h3></body></html>";
  }
  return fs.readFileSync(htmlPath, "utf8");
}

function waitCommandOptions() {
  return { scriptPath: WAIT_SCRIPT, dataDir: DATA_DIR, cacheKeepAlive: store.refreshSettings().cacheKeepAlive };
}

function formatGitSummary(summary) {
  const fields = [
    `workspace_kind=${summary.workspaceKind}`,
    `tracked_changed=${summary.trackedChanged}`,
    `untracked=${summary.untracked}`,
  ];
  if (summary.untracked > 0) fields.push(`untracked_preview=${JSON.stringify(summary.untrackedPreview)}`);
  if (summary.currentHead) fields.push(`current_head=${summary.currentHead}`);
  if (summary.filesTruncated) fields.push("files_truncated=true");
  if (summary.diffTruncated) fields.push("diff_truncated=true");
  if (summary.snapshotStatus !== "complete") fields.push(`snapshot_status=${summary.snapshotStatus}`);
  return `git_summary: ${fields.join(" ")}`;
}

function responseMetadata(jobId, turn, page, limit = DEFAULT_PAGE_CHARS) {
  if (!page.truncated && !page.paged && turn.responseKind !== "partial") return [];
  const lines = [
    `response_kind: ${turn.responseKind ?? (page.storedLength ? "unphased" : "empty")}`,
    `stored_length: ${page.storedLength}`,
    `offset: ${page.offset}`,
    `returned_length: ${page.returnedLength}`,
    `truncated: ${page.truncated}`,
    `next_offset: ${page.nextOffset}`,
  ];
  if (page.omittedChars) lines.push(`omitted_chars: ${page.omittedChars}`);
  const hint = page.nextOffset === null
    ? "已到末尾。可用 response_offset 和 response_limit 读取指定范围。"
    : `codex_status(job_id="${jobId}", whip_count=${turn.whipCount}, response_offset=${page.nextOffset}, ` +
      `response_limit=${limit}) 或使用 response_tail=true 读取末尾。`;
  lines.push(`paging_hint: ${hint}`);
  return lines;
}

function formatJobReplyForModel(job, extraNote = "", { archived, offset, limit, tail, explicitTurn } = {}) {
  const turn = archived ?? job;
  const status = turn.status ?? (turn.error ? "failed" : "archived");
  const effectiveTier = effectiveJobServiceTier(job);
  const lines = [
    `job_id: ${job.jobId}`,
    `agent_name: ${job.agentName}`,
    `status: ${status}`,
  ];
  if (!archived) lines.push(
    `model: ${job.model} (reasoning_effort=${job.reasoningEffort}${effectiveTier ? `, service_tier=${effectiveTier}` : ""})`,
    `sandbox: ${job.sandbox}`,
  );
  lines.push(`whip_count: ${turn.whipCount}`);
  const page = formatModelResponseSlice(archived?.text ?? job.lastResponse, { offset, limit, tail });
  lines.push(...responseMetadata(job.jobId, turn, page, limit));

  const durationMs = archived ? archived.durationMs : job.turnDurationMs;
  if (durationMs !== undefined) lines.push(`turn_duration_ms: ${durationMs}`);
  if (archived) {
    lines.push(`finished_at: ${archived.ts}`);
  } else {
    if (job.threadId) lines.push(`thread_id: ${job.threadId}`);
    if (job.cwd) lines.push(`cwd: ${job.cwd}`);
    if (job.worktreePath) lines.push(`worktree: ${job.worktreePath}`);
    if (job.worktreeBase) lines.push(`worktree_base: ${job.worktreeBase}`);
    if (job.worktreeSubdir) lines.push(`worktree_subdir: ${job.worktreeSubdir}`);
    if (job.executionCwd) lines.push(`execution_cwd: ${job.executionCwd}`);
    if (job.originRepoDirty) lines.push("origin_repo_dirty: true");
    if (job.sandbox !== "read-only" && job.gitSummary) lines.push(formatGitSummary(job.gitSummary));
  }
  if (turn.tokenUsage) {
    const { total, last, cacheHitRate, contextUsageRatio } = turn.tokenUsage;
    const cache = cacheHitRate === null ? "" : ` (cache ${(cacheHitRate * 100).toFixed(1)}%)`;
    const context = contextUsageRatio === null ? "" : `, ctx=${(contextUsageRatio * 100).toFixed(1)}%`;
    lines.push(`tokens: total=${total.totalTokens}, last_in=${last.inputTokens}${cache}, reasoning=${last.reasoningOutputTokens}${context}`);
  }
  if (extraNote) lines.push(`note: ${extraNote}`);

  if (status === "running") {
    const command = formatSingleWaitCommand({ ...waitCommandOptions(), job });
    lines.push(
      "\n任务仍在后台执行。请用 run_command 异步运行以下命令，收到完成通知后用上述 job_id 和 whip_count 调用一次 codex_status。",
      command
    );
    if (/ --keepalive-until \d+$/.test(command)) {
      lines.push('若返回 {"keepalive":1}，严禁输出正文或调用 codex_status，立即原样重跑同一条 wait-job.mjs 命令。');
    }
    if (explicitTurn || page.paged) lines.push(`\n部分输出:\n${page.text}`);
  } else if (status === "completed" || status === "archived") {
    if (!archived && job.diffStat) lines.push(`\ngit diff --stat:\n${job.diffStat.slice(0, 4000)}`);
    lines.push(`\n=== Codex 回复 ===\n${page.text || (page.paged ? "" : "(无文本输出)")}`);
  } else {
    lines.push(`\nerror: ${turn.error?.slice(0, 1200) || "任务未完成"}`);
    if (turn.errorDiagnostics) lines.push(`stderr: ${turn.errorDiagnostics.slice(0, 2000)}`);
    if (page.text || page.paged) lines.push(`\n部分输出:\n${page.text}`);
  }
  return lines.join("\n");
}

// Resolve the exact turn after a synchronous wait, which can span another whip.
function turnResult(job, sid, whipCount, extraNote, isError = false, page = {}) {
  let archived;
  if (whipCount !== undefined && job.whipCount !== whipCount) {
    archived = job.responses.find((response) => response.whipCount === whipCount);
    if (!archived) return textResult(`TURN_UNAVAILABLE: job_id=${job.jobId}, whip_count=${whipCount}`, true);
  }
  const reply = formatJobReplyForModel(job, extraNote, { ...page, archived });
  // Keep the requested slice intact when the conversation has a Dragon-Speak note.
  if (!isError && (page.explicitTurn || page.offset !== undefined || page.limit !== undefined || page.tail)) {
    return withDragonSpeakContent(reply, sid);
  }
  return textResult(appendDragonSpeakNote(reply, sid), isError);
}

const server = new McpServer({
  name: "codex-forge",
  version: VERSION,
});

async function clientWorkspaceRoots(sandbox) {
  if (sandbox === "read-only" || !server.server.getClientCapabilities()?.roots) return {};
  try {
    const { roots } = await server.server.listRoots({}, { timeout: 5_000 });
    return { clientRoots: roots.map(({ uri }) => fileURLToPath(uri)) };
  } catch (cause) {
    // Defer the error until the locked recheck in case the ceiling was lowered.
    return { error: new Error("无法验证 MCP roots，请确认客户端提供了本地工作区目录。", { cause }) };
  }
}

function authorizeWorkspace(job, { clientRoots, error }, persistedRoot) {
  if (error && job.sandbox !== "read-only") throw error;
  return resolveJobWorkspace(job, { dataDir: DATA_DIR, clientRoots, persistedRoot });
}

// A roots request is asynchronous. Keep a read-only decision even if the
// sidebar ceiling is raised between the preflight and the locked recheck.
function recheckSandbox(job, preflight) {
  const { sandbox } = store.enforceSandbox(workspaceSandbox(job));
  return SANDBOX_RANK[preflight] < SANDBOX_RANK[sandbox] ? preflight : sandbox;
}

server.registerResource(
  "codex-monitor-ui",
  APP_URI,
  {
    title: "Codex Forge 控制台",
    description: "Minimalist light sidebar monitor and settings panel for official Codex app-server",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: "text/html;profile=mcp-app",
        text: readMonitorHtml(),
      },
    ],
  })
);

server.registerTool(
  "open_codex_monitor",
  {
    title: "Codex Forge",
    description:
      "Open or refresh the Codex Forge monitor panel in the Antigravity side pane or sidebar, scoped to the current Antigravity conversation when session_id is provided.",
    inputSchema: {
      session_id: SESSION_ID_SCHEMA
        .describe("Current Antigravity Conversation ID so the side pane displays only this session's jobs by default."),
      job_id: z.string().optional().describe("Optional job_id to focus in the monitor UI"),
      dragon_speak_level: DRAGON_SPEAK_ENUM.optional().describe("Optional one-way Codex Forge Dragon-Speak level (L0-L3) to persist to settings.json and sync to the sidebar monitor."),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Codex Forge" },
          { type: "global", title: "Codex Forge" },
        ],
      },
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    if (args.dragon_speak_level !== undefined) {
      try {
        store.updateSettingsLocked((next) => {
          next.dragonSpeakLevel = args.dragon_speak_level;
        });
      } catch (error) {
        return textResult(`保存设置失败: ${error.message}`, true);
      }
    }
    const snap = buildCompactSnapshot(args.job_id, sid);
    cachedLaunchHint();
    setImmediate(maybeRefreshStaleModels);
    const activeModelPreset = snap.models.find((m) => m.id === snap.settings.model);
    const configTier = snap.settings.serviceTier ? null : readLocalConfigServiceTier();
    const tierPart = snap.settings.serviceTier
      ? `, ${formatServiceTierLabel(snap.settings.serviceTier, activeModelPreset)}`
      : configTier !== null
        ? `, 跟随配置(${configTier ? formatServiceTierLabel(configTier, activeModelPreset) : "标准"})`
        : "";
    const dragonSummary = args.dragon_speak_level !== undefined ? ` | 龙语: ${snap.settings.dragonSpeakLevel}` : "";
    const memories = snap.memoriesPolicy.disabled ? "已禁用" : "允许使用";
    const summary = `Codex Forge 面板已刷新 | 默认配置: ${snap.settings.model} (${snap.settings.reasoningEffort}${tierPart}, ${snap.settings.sandbox}) | Memories: ${memories} | 引擎状态: ${snap.engine.state} | 本会话任务: ${snap.counts.session} / 全部: ${snap.counts.all} (施工中: ${snap.engine.runningJobs})${dragonSummary}`;
    return {
      content: [{ type: "text", text: appendDragonSpeakNote(summary, sid) }],
      structuredContent: snap,
    };
  }
);

server.registerTool(
  "codex_dispatch",
  {
    title: "派活给 Codex",
    description:
      "Dispatch a new task to the official native Codex runtime (`codex app-server`). Pass session_id (the current Antigravity Conversation ID) so the task stays scoped to this session in the sidebar monitor.",
    inputSchema: {
      prompt: z.string().min(1).describe("Detailed, structured task specification for Codex."),
      images: IMAGES_INPUT_SCHEMA.describe(
        "Up to 8 local PNG/JPEG/WebP/GIF images (20 MiB each). Use absolute or cwd-relative paths, or { path, detail? }."
      ),
      session_id: SESSION_ID_SCHEMA
        .describe("Current Antigravity Conversation ID to isolate this job to the active session."),
      title: z.string().optional().describe("Short human-readable title shown in the sidebar monitor."),
      agent_name: AGENT_NAME.optional().describe("Role name for this worker in the monitor and blackboard."),
      enable_board: z.boolean().optional().describe("Enable the conversation blackboard. Defaults to true with an explicit session_id."),
      worktree: z.boolean().optional().describe("Run writable jobs in a detached Git worktree created from HEAD."),
      preserve_subdir: z.boolean().optional().describe("Run in the corresponding cwd subdirectory of the detached worktree. Defaults to the checkout root."),
      expected_base_commit: z.string().trim().regex(/^(?:[0-9a-fA-F]{7,40}|[0-9a-fA-F]{64})$/).optional()
        .describe("Require the origin HEAD to match this full or abbreviated commit SHA before creating a worktree."),
      cwd: z.string().optional().describe("Absolute working directory path for Codex."),
      sandbox: SANDBOX_ENUM.optional().describe(
        "Requested sandbox level (capped by the user's sidebar sandbox lock)."
      ),
      model: z
        .string()
        .optional()
        .describe("Optional one-off model override; omit to use the user's saved default model."),
      reasoning_effort: EFFORT_SCHEMA.optional().describe(
        "Optional one-off reasoning effort override; omit to use the user's saved default."
      ),
      service_tier: SERVICE_TIER_INPUT_SCHEMA.optional().describe(
        "Optional one-off speed tier override (e.g. standard/default, fast, priority, ultrafast, or auto/inherit to follow Codex config.toml); omit to use the user's saved default."
      ),
      developer_instructions: z
        .string()
        .optional()
        .describe("Optional developer role instructions passed to Codex."),
      wait_seconds: z
        .number()
        .min(0)
        .max(50)
        .optional()
        .describe("Max seconds to wait synchronously before returning an async running handle (default 25)."),
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    const settings = store.refreshSettings();
    const drift = dragonSpeakTracker.interceptIfDrifted(sid, settings.dragonSpeakLevel);
    if (drift) return formatDispatchSyncGate(drift, "codex_dispatch");
    if (args.expected_base_commit && !args.worktree) {
      return textResult("expected_base_commit 用于校验独立 worktree 的基线，请指定 worktree=true。", true);
    }
    const { sandbox: preflight, downgraded: capped } = store.enforceSandbox(args.sandbox);
    const roots = await clientWorkspaceRoots(preflight);
    const logicalCwd = path.resolve(args.cwd || process.cwd());
    let downgraded = capped;

    const effectiveModel = (args.model || settings.model || DEFAULT_SETTINGS.model).trim();
    const modelPreset = store.loadCachedModels().find((m) => m.id === effectiveModel);
    const effectiveEffort = args.reasoning_effort
      ? args.reasoning_effort
      : resolveModelReasoningEffort(settings.reasoningEffort || DEFAULT_SETTINGS.reasoningEffort, modelPreset);
    const rawServiceTier = args.service_tier !== undefined ? args.service_tier : settings.serviceTier;
    const effectiveServiceTier = resolveModelServiceTier(rawServiceTier, modelPreset);
    const waitSec = args.wait_seconds ?? settings.maxWaitSeconds ?? 25;

    const jobId = `cx_${crypto.randomBytes(12).toString("hex")}`;
    const launchNonce = crypto.randomBytes(12).toString("hex");
    const now = new Date().toISOString();
    const job = {
      jobId,
      sessionId: sid,
      agentName: args.agent_name ?? defaultAgentName(jobId),
      enableBoard: Boolean(args.session_id) && args.enable_board !== false,
      developerInstructions: args.developer_instructions,
      ownerInstanceId: INSTANCE_ID,
      launchNonce,
      title: (args.title || args.prompt.split(/\r?\n/)[0] || "Codex 任务").slice(0, 60),
      cwd: logicalCwd,
      status: "running",
      phase: "launch",
      whipCount: 0,
      model: effectiveModel,
      reasoningEffort: effectiveEffort,
      ...(effectiveServiceTier ? { serviceTier: effectiveServiceTier } : {}),
      sandbox: preflight,
      startedAt: now,
      turnStartedAt: now,
      updatedAt: now,
      finishedAt: undefined,
      events: [],
      prompts: [{ whipCount: 0, text: args.prompt.slice(0, MAX_STORED_PROMPT_CHARS), ts: now }],
      responses: [],
      lastResponse: "",
      error: undefined,
      diffStat: "",
      diffText: "",
      changedFiles: [],
    };
    let rejection;
    let allowedRoot;
    try {
      store.updateJobs((jobs) => {
        job.sandbox = recheckSandbox(job, preflight);
        downgraded ||= job.sandbox !== preflight;
        const workspace = authorizeWorkspace(job, roots);
        job.cwd = workspace.cwd;
        allowedRoot = workspace.allowedRoot;
        if (overlapsBusyWorktree(jobs, job)) {
          rejection = textResult("Worktree 正忙，正在准备或清理该目录，请稍后重试派活。", true);
          return;
        }
        let turnImages, promptImages;
        try {
          ({ turnImages, promptImages } = resolveTurnImages(args.images, { cwd: job.cwd }));
        } catch (error) {
          rejection = textResult(error.message, true);
          return;
        }
        if (promptImages.length) job.prompts[0].images = promptImages;
        addJobEvent(
          job,
          "dispatch",
          `agent=${job.agentName} · model=${effectiveModel} · effort=${effectiveEffort}${
            effectiveServiceTier ? ` · tier=${formatServiceTierLabel(effectiveServiceTier, modelPreset)}` : ""
          } · sandbox=${job.sandbox}${
            downgraded ? " (已按安全锁降级)" : ""
          }${promptImages.length ? ` · ${promptImages.length} 图` : ""}`
        );
        store.writeTurnInput(jobId, 0, launchNonce, {
          version: 1, jobId, whipCount: 0, launchNonce, allowedRoot, logicalCwd, prompt: args.prompt,
          ...(turnImages.length ? { images: turnImages } : {}),
          codexHint: cachedLaunchHint(),
          worktree: Boolean(args.worktree), isWhip: false,
          preserveSubdir: Boolean(args.preserve_subdir), expectedBaseCommit: args.expected_base_commit,
          baseServiceTier: effectiveServiceTier,
          serviceTier: effectiveServiceTier,
          serviceTierMode: effectiveServiceTier ? "override" : "inherit",
          hasTurnServiceTierOverride: false,
        });
        job.launchDeadlineAt = new Date(Date.now() + LAUNCH_CLAIM_DEADLINE_MS).toISOString();
        jobs.unshift(job);
        return [];
      });
    } catch (error) {
      cleanupJobSidecar(() => store.removeTurnInput(jobId, 0, launchNonce));
      throw error;
    }

    if (rejection) return rejection;
    const launchFailed = launchRunner(job, allowedRoot);
    if (!launchFailed && waitSec > 0) await store.waitForTurnCompletion(jobId, 0, waitSec);

    const extraNote = downgraded
      ? `注意：请求的 sandbox=${args.sandbox} 超出侧边栏安全锁上限，已强制降级为 ${job.sandbox}`
      : "";
    const latest = findJob(jobId, sid);
    return turnResult(latest || job, sid, 0, extraNote, launchFailed);
  }
);

server.registerTool(
  "codex_whip",
  {
    title: "抽鞭子返工",
    description:
      "Send follow-up review feedback or rework instructions on an existing Codex thread. Reapplies the current sandbox ceiling, increments the whip counter, and supports async anti-timeout waiting.",
    inputSchema: {
      job_id: z.string().describe("The job_id previously returned by codex_dispatch."),
      expected_whip_count: z.number().int().min(0).optional().describe(
        "Only start rework if the current whip_count matches the turn you reviewed."
      ),
      session_id: SESSION_ID_SCHEMA.describe("Optional Antigravity Conversation ID to scope the job lookup."),
      prompt: z.string().min(1).describe("Specific bugs, failing tests, diff issues, and required fixes."),
      images: IMAGES_INPUT_SCHEMA.describe(
        "Up to 8 local PNG/JPEG/WebP/GIF images (20 MiB each). Paths or { path, detail? } resolve from the original repo root or execution cwd."
      ),
      model: z.string().optional().describe("Optional model override for this rework turn."),
      reasoning_effort: EFFORT_SCHEMA.optional().describe("Optional effort override for this rework turn."),
      service_tier: SERVICE_TIER_INPUT_SCHEMA.optional().describe(
        "Optional one-off speed tier override for this rework turn only (e.g. standard/default, fast, priority, ultrafast, or auto/inherit to follow Codex config.toml). Does not change the job's baseline tier for later turns."
      ),
      wait_seconds: z.number().min(0).max(50).optional().describe("Max seconds to wait synchronously (default 25)."),
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    const settings = store.refreshSettings();
    const drift = dragonSpeakTracker.interceptIfDrifted(sid, settings.dragonSpeakLevel);
    if (drift) return formatDispatchSyncGate(drift, "codex_whip");

    const previousJob = findJob(args.job_id, sid);
    if (!previousJob) return jobNotFound(args.job_id);
    const { sandbox: preflight } = store.enforceSandbox(previousJob.sandbox);
    const roots = await clientWorkspaceRoots(preflight);
    let allowedRoot;
    const launchNonce = crypto.randomBytes(12).toString("hex");
    let job;
    let nextWhip;
    let rejection = jobNotFound(args.job_id);
    let downgraded = false;
    try {
      store.updateJobs((jobs) => {
        const target = findScopedJob(jobs, args.job_id, sid);
        if (!target || (target.enableBoard && target.sessionId !== sid)) return;
        if (args.expected_whip_count !== undefined && target.whipCount !== args.expected_whip_count) {
          rejection = textResult(`TURN_CHANGED: job_id=${target.jobId} current whipCount=${target.whipCount}, ` +
            `expected whipCount=${args.expected_whip_count}`, true);
          return;
        }

        if (target.whipCount !== previousJob.whipCount || target.threadId !== previousJob.threadId) {
          rejection = textResult("任务已变化，请刷新后再返工。", true);
          return;
        }
        const sandbox = recheckSandbox(target, preflight);
        downgraded = sandbox !== target.sandbox;
        // A failed termination can also leave an incomplete checkout. Verify
        // the workspace first, but keep the actionable termination diagnostic.
        let workspace, workspaceError;
        try {
          workspace = authorizeWorkspace({ ...target, sandbox }, roots);
        } catch (error) {
          workspaceError = error;
        }
        if (target.worktreeTerminationError) {
          rejection = textResult("Worktree 进程树退出状态未确认，无法续接返工。" + target.worktreeTerminationError, true);
          return;
        }
        if (!target.threadId || target.status === "running") {
          rejection = textResult(!target.threadId
            ? `任务 ${args.job_id} 尚无 threadId，无法续接返工。`
            : `任务 ${args.job_id} 仍在运行中，请先等待完成或中止后再返工。`, true);
          return;
        }
        if (workspaceError) throw workspaceError;
        if ((target.originRepoRoot || target.worktreePath) && (!target.worktreePath || !target.originRepoRoot ||
            target.worktreeCleanupOwner || target.worktreeCleanupRemoving || target.worktreePreparing ||
            !samePath(target.cwd, target.worktreePath) || !fs.existsSync(target.worktreePath))) {
          rejection = textResult(`任务 ${args.job_id} 的独立 worktree 不可用，无法续接返工。`, true);
          return;
        }
        const cwd = target.worktreePath ? target.cwd : workspace.cwd;
        if (overlapsBusyWorktree(jobs, { ...target, cwd })) {
          rejection = textResult("Worktree 正忙，正在准备或清理该目录，请稍后重试返工。", true);
          return;
        }

        let turnImages, promptImages;
        try {
          ({ turnImages, promptImages } = resolveTurnImages(args.images, {
            cwd: target.originRepoRoot || target.executionCwd || target.cwd,
          }));
        } catch (error) {
          rejection = textResult(error.message, true);
          return;
        }
        target.sandbox = sandbox;
        target.cwd = cwd;
        allowedRoot = workspace.allowedRoot;
        const switchedModel = Boolean(args.model?.trim() && args.model.trim() !== target.model);
        if (args.model?.trim()) target.model = args.model.trim();
        const modelPreset = store.loadCachedModels().find((m) => m.id === target.model);
        if (args.reasoning_effort) {
          target.reasoningEffort = args.reasoning_effort;
        } else if (switchedModel) {
          target.reasoningEffort = resolveModelReasoningEffort(target.reasoningEffort, modelPreset);
        }
        if (args.model?.trim() && target.serviceTier) {
          target.serviceTier = resolveModelServiceTier(target.serviceTier, modelPreset);
        }
        const hasTurnServiceTierOverride = args.service_tier !== undefined;
        let effectiveTurnTier;
        if (hasTurnServiceTierOverride) {
          effectiveTurnTier = resolveModelServiceTier(args.service_tier, modelPreset);
          target.turnServiceTier = effectiveTurnTier;
        } else {
          delete target.turnServiceTier;
          effectiveTurnTier = target.serviceTier ? resolveModelServiceTier(target.serviceTier, modelPreset) : "";
        }
        delete target.resolvedServiceTier;
        // Archive by turn, even if a legacy writer only saved earlier whips.
        archiveTurnResponse(target, { preserveArchive: true });

        const { jobId } = target;
        nextWhip = target.whipCount + 1;
        // Stage the input while the old turn is still the committed record.
        store.writeTurnInput(jobId, nextWhip, launchNonce, {
          version: 1, jobId, whipCount: nextWhip, launchNonce, allowedRoot, prompt: args.prompt,
          ...(turnImages.length ? { images: turnImages } : {}),
          codexHint: cachedLaunchHint(),
          worktree: false, isWhip: true,
          baseServiceTier: target.serviceTier || "",
          serviceTier: effectiveTurnTier,
          serviceTierMode: effectiveTurnTier ? "override" : "inherit",
          hasTurnServiceTierOverride,
        });
        target.whipCount = nextWhip;
        target.status = "running";
        target.phase = "launch";
        delete target.tokenUsage;
        delete target.reroutedModel;
        delete target.errorDiagnostics;
        target.ownerInstanceId = INSTANCE_ID;
        target.launchNonce = launchNonce;
        target.launchDeadlineAt = new Date(Date.now() + LAUNCH_CLAIM_DEADLINE_MS).toISOString();
        delete target.runnerPid;
        delete target.heartbeatAt;
        delete target.abortRequestedAt;
        delete target.error;
        delete target.finishedAt;
        delete target.turnDurationMs;
        delete target.livePreview;
        target.lastResponse = "";
        delete target.responseKind;
        target.diffStat = "";
        target.diffText = "";
        target.changedFiles = [];
        delete target.gitSummary;
        const whipTierNote = hasTurnServiceTierOverride
          ? ` [tier=${formatServiceTierLabel(effectiveTurnTier, modelPreset)}]`
          : "";
        const imageNote = promptImages.length ? ` · ${promptImages.length} 图` : "";
        addJobEvent(target, "whip", `第 ${nextWhip} 鞭返工${whipTierNote}${imageNote}：${args.prompt.slice(0, 220)}`);
        target.turnStartedAt = target.updatedAt;
        target.prompts = [...target.prompts, {
          whipCount: nextWhip,
          text: args.prompt.slice(0, MAX_STORED_PROMPT_CHARS),
          ts: target.updatedAt,
          ...(promptImages.length ? { images: promptImages } : {}),
        }].slice(-MAX_PROMPTS_PER_JOB);
        job = target;
        return [];
      });
    } catch (error) {
      if (nextWhip !== undefined) cleanupJobSidecar(() => store.removeTurnInput(args.job_id, nextWhip, launchNonce));
      throw error;
    }
    if (!job) {
      rejection.content[0].text = appendDragonSpeakNote(rejection.content[0].text, sid);
      return rejection;
    }

    const waitSec = args.wait_seconds ?? settings.maxWaitSeconds ?? 25;
    const launchFailed = launchRunner(job, allowedRoot);
    if (!launchFailed && waitSec > 0) await store.waitForTurnCompletion(job.jobId, nextWhip, waitSec);

    const extraNote = downgraded ? `注意：该任务的沙箱上限已按侧边栏安全锁降级为 ${job.sandbox}` : "";
    const latest = findJob(job.jobId, sid);
    return turnResult(latest || job, sid, nextWhip, extraNote, launchFailed);
  }
);

server.registerTool(
  "codex_status",
  {
    title: "查询 Codex 任务状态",
    description:
      "Check job status and read the final response and git diff summary. Omit job_id to list recent jobs. Use codex_trace to inspect execution events.",
    inputSchema: {
      job_id: z.string().optional().describe("Specific job_id to inspect; omit to list recent jobs."),
      filter: JOB_FILTER_ENUM.optional().describe("Filter authorized jobs before pagination and batch wait selection."),
      include_wait_command: z.boolean().optional().describe("In list mode, include a wait command for all scoped running turns."),
      wait_mode: z.enum(["any", "all"]).optional().describe("Wait for any or all listed running turns (default all)."),
      session_id: SESSION_ID_SCHEMA.describe("Optional Antigravity Conversation ID to scope the lookup or list."),
      whip_count: z.number().int().min(0).optional().describe("Read a specific turn of this job (0 = initial)."),
      response_offset: z.number().int().min(0).optional().describe("Start position in UTF-16 code units."),
      response_limit: z.number().int().min(100).max(MAX_MODEL_RESPONSE_CHARS).optional()
        .describe(`Page size in UTF-16 code units (default ${DEFAULT_PAGE_CHARS} for paged reads).`),
      response_tail: z.boolean().optional().describe("Read the last page, ignoring response_offset."),
      wait_seconds: z
        .number()
        .min(0)
        .max(50)
        .optional()
        .describe("If the job is still running, wait up to this many seconds before returning."),
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    const jobs = checkedJobs(reconcileIfNeeded());
    if (!args.job_id) {
      const scopedJobs = jobs.filter((job) => job.sessionId === sid);
      const filter = args.filter ?? "all";
      const list = scopedJobs.filter((job) => matchesJobFilter(job, filter));
      const lines = [];
      if (filter !== "all" || list.length > 15) {
        lines.push(`匹配 ${list.length} 条 (filter=${filter})${list.length > 15 ? "，仅显示前 15 条" : ""}`);
      } else if (!list.length) {
        lines.push(sid ? "当前会话没有 Codex 任务记录。" : "当前没有 Codex 任务记录。");
      }
      const cachedModels = list.length > 0 ? store.loadCachedModels() : [];
      for (const j of list.slice(0, 15)) {
        const tier = effectiveJobServiceTier(j);
        const preset = cachedModels.find((m) => m.id === j.model);
        const tierPart = tier && tier !== "default" ? `/${formatServiceTierLabel(tier, preset)}` : "";
        lines.push(`- ${j.jobId} [${j.status}] ${j.agentName} · ${j.title} (${j.model}/${j.reasoningEffort}${tierPart}, whip=${j.whipCount})`);
      }
      if (args.include_wait_command) {
        const running = list.filter((job) => job.status === "running");
        if (running.length) {
          lines.push("", formatBatchWaitCommand({ ...waitCommandOptions(), jobs: running, mode: args.wait_mode }));
        }
      }
      return textResult(appendDragonSpeakNote(lines.join("\n"), sid));
    }

    const job = findScopedJob(jobs, args.job_id, sid);
    if (!job) {
      const result = jobNotFound(args.job_id);
      result.content[0].text = appendDragonSpeakNote(result.content[0].text, sid);
      return result;
    }

    let latest = job;
    const currentTurn = args.whip_count === undefined || args.whip_count === job.whipCount;
    if (job.status === "running" && currentTurn && (args.wait_seconds ?? 0) > 0) {
      await store.waitForTurnCompletion(job.jobId, job.whipCount, args.wait_seconds);
      latest = findJob(job.jobId, sid) || job;
    }
    return turnResult(latest, sid, args.whip_count, "", false, {
      explicitTurn: args.whip_count !== undefined,
      offset: args.response_offset, limit: args.response_limit, tail: args.response_tail,
    });
  }
);

server.registerTool(
  "codex_trace",
  {
    title: "查看 Codex 执行轨迹",
    description: "Read retained execution events in append order. Page with next_offset or pass last_seq as after_seq for new events. Command completion updates the original event.",
    inputSchema: {
      job_id: z.string().trim().min(1).describe("The job_id to inspect."),
      session_id: SESSION_ID_SCHEMA.describe("Optional Antigravity Conversation ID to scope the lookup."),
      types: z.array(z.string().trim().min(1)).optional()
        .describe("Include only these types, e.g. cmd, patch, tool, search, think, error, agent, dispatch, whip, done, abort."),
      tail: z.boolean().optional().describe("Return the last matching page in order when offset is omitted."),
      whip_count: z.number().int().min(0).optional().describe("Only events from this turn (0 for the initial dispatch)."),
      after_seq: z.number().int().min(0).optional().describe("Only events with a sequence greater than this cursor."),
      offset: z.number().int().min(0).optional().describe("Number of matching events to skip (default 0)."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum events to return (default 30)."),
    },
  },
  async (args, extra) => {
    const { job_id, types, whip_count, after_seq, limit = 30 } = args;
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    const job = findJob(job_id, sid);
    if (!job) return jobNotFound(job_id);
    const typeFilter = types ? new Set(types) : null;
    const matches = job.events.filter((event) =>
      (!typeFilter || typeFilter.has(event.type)) &&
      (whip_count === undefined || event.whipCount === whip_count) &&
      (after_seq === undefined || event.seq > after_seq));
    const offset = args.offset ?? (args.tail ? Math.max(0, matches.length - limit) : 0);
    const page = matches.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const header = [
      `job_id: ${job_id}`, `total_matching: ${matches.length}`, `offset: ${offset}`, `returned: ${page.length}`,
    ];
    if (job.events.length || job.droppedEventCount) {
      header.push(`oldest_seq: ${job.events[0]?.seq ?? "none"}`, `dropped_events: ${job.droppedEventCount}`);
    }
    if (page.length) header.push(`last_seq: ${page.at(-1).seq}`);
    const lines = [
      header.join(" | "),
      ...page.map((event) => `${event.ts} [${event.type}] ${event.text}`),
      nextOffset < matches.length ? `next_offset: ${nextOffset}` : "next_offset: none",
    ];
    return { content: [{ type: "text", text: lines.join("\n") }] };
  }
);

server.registerTool(
  "codex_abort",
  {
    title: "中止 Codex 任务",
    description: "Request a running Codex task to stop via its detached runner.",
    inputSchema: {
      job_id: z.string().describe("Running job_id to abort."),
      session_id: SESSION_ID_SCHEMA.describe("Optional Antigravity Conversation ID to scope the lookup."),
      reason: z.string().optional().describe("Reason for aborting."),
      whip_count: z.number().int().min(0).optional(),
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    const result = abortJob(args.job_id, sid, args.reason || "Cancelled by Codex Forge", args.whip_count);
    return result ? textResult(result.message, !result.ok) : jobNotFound(args.job_id);
  }
);

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError } : {}) };
}

function formatDispatchSyncGate(drift, toolName) {
  return textResult(
    `${drift.code}: The sidebar Dragon-Speak level changed from ${drift.previousLevel} to ${drift.level}. ` +
    `${toolName} was NOT executed. No job or turn was created. ` +
    `Rewrite the prompt using the directive below and retry once in the same turn.\n\n${drift.note}`
  );
}

function formatBoardSyncGate(drift) {
  const result = textResult(JSON.stringify({
    code: drift.code,
    previous_level: drift.previousLevel,
    level: drift.level,
    posted: false,
  }));
  result.content.push({
    type: "text",
    text: `The sidebar Dragon-Speak level changed from ${drift.previousLevel} to ${drift.level}. ` +
      `The message was NOT posted. Rewrite body using the directive below and retry once in the same turn.\n\n${drift.note}`,
  });
  return result;
}

function appendDragonSpeakNote(text, sessionId) {
  const note = dragonSpeakTracker.formatNote(sessionId, store.refreshSettings().dragonSpeakLevel);
  return note ? `${text}\n\n${note}` : text;
}

function withDragonSpeakContent(text, sessionId) {
  const result = textResult(text);
  const note = dragonSpeakTracker.formatNote(sessionId, store.refreshSettings().dragonSpeakLevel);
  if (note) result.content.push({ type: "text", text: note });
  return result;
}

server.registerTool("codex_worktree_cleanup", {
  description: "Remove an integrated worktree. Call without force first. For DIRTY or ORPHAN, request explicit user approval before retrying with force, whip_count and the single-use confirmation. The read-only sandbox forbids force.",
  inputSchema: {
    job_id: z.string().min(1),
    session_id: SESSION_ID_SCHEMA,
    force: z.boolean().optional().describe("Requires explicit user authorization to discard changes or remove an orphaned worktree."),
    whip_count: z.number().int().min(0).optional().describe("Required for force. Use the whip_count from the preceding check."),
    confirmation: z.string().optional().describe("Required for force. Use the token from the preceding check within five minutes."),
  },
}, async ({ job_id, session_id, force, whip_count, confirmation }, extra) => {
  const sid = jobMutationSessionId(session_id, extra);
  if (sid === null) return jobNotFound(job_id);
  const res = await cleanupJobWorktree({
    source: "model", jobId: job_id, sessionId: sid, force, whipCount: whip_count, confirmation,
  });
  if (res.code === "NOT_FOUND") return jobNotFound(job_id);
  if (res.code === "NO_WORKTREE") return { ...textResult(res.message), isError: false };
  const prompt = res.confirmation
    ? `\n仅在用户明确授权后传入 force=true, whip_count=${res.whipCount}, confirmation=${res.confirmation}` : "";
  return { ...textResult(res.message + prompt, !res.ok), structuredContent: { cleanup: res } };
});

server.registerTool("board_read", {
  description: "Read the explicit conversation's pinned contracts and messages. For incremental reads, advance since_seq using the last returned message.",
  inputSchema: { session_id: REQUIRED_SESSION_ID, ...boardReadFields },
}, ({ session_id, since_seq, limit = 30 }, extra) => {
  assertConversationScope(session_id, extra);
  return withDragonSpeakContent(JSON.stringify(readBoard(DATA_DIR, session_id, { sinceSeq: since_seq, limit })), session_id);
});

server.registerTool("board_post", {
  description: "Post a message to the explicit conversation's blackboard.",
  inputSchema: {
    session_id: REQUIRED_SESSION_ID,
    ...boardPostFields,
    from: z.string().trim().min(1).max(80).optional(),
  },
}, ({ session_id, from = "overseer", ...message }, extra) => {
  assertConversationScope(session_id, extra);
  const { dragonSpeakLevel } = store.refreshSettings();
  const drift = dragonSpeakTracker.interceptIfDrifted(session_id, dragonSpeakLevel);
  if (drift) return formatBoardSyncGate(drift);

  const { seq } = postBoardMessage(DATA_DIR, session_id, { ...message, from });
  return withDragonSpeakContent(JSON.stringify({ seq }), session_id);
});

server.registerTool("board_pin", {
  description: "Pin or update a contract or decision for the explicit conversation.",
  inputSchema: { session_id: REQUIRED_SESSION_ID, ...boardPinFields },
}, ({ session_id, ...pin }, extra) => {
  assertConversationScope(session_id, extra);
  const { key } = upsertBoardPin(DATA_DIR, session_id, { ...pin, updatedBy: "overseer" });
  return textResult(JSON.stringify({ key }));
});

server.registerTool("board_clear", {
  description:
    "Clear or selectively prune pins and messages for the explicit conversation. Omit optional filters to clear everything, pass target ('pins' | 'messages' | 'all') to clear one section, or pass pin_keys / message_seqs / before_seq to remove specific entries.",
  inputSchema: z.object({ session_id: REQUIRED_SESSION_ID, ...boardClearFields }).strict(),
}, ({ session_id, ...options }, extra) => {
  assertConversationScope(session_id, extra);
  try {
    const summary = clearBoard(DATA_DIR, session_id, options);
    return textResult(JSON.stringify(summary));
  } catch (error) {
    if (error instanceof StoreCorruptError) return textResult(error.message, true);
    return textResult(`清理黑板失败: ${error?.message || String(error)}`, true);
  }
});

// ================= App-only hidden tools =================
const APP_ONLY_META = { ui: { visibility: ["app"] } };
const SCOPE_ENUM = z.enum(["session", "all"]);
const APP_SNAPSHOT_SELECTION = {
  selected_job_id: z.string().optional(),
  scope: SCOPE_ENUM.optional(),
  session_id: SESSION_ID_SCHEMA,
};

server.registerTool("app_board_post", {
  description: "Post a user message to the bound conversation.",
  inputSchema: {
    session_id: REQUIRED_SESSION_ID, ...boardPostFields,
    request_id: z.string().trim().min(1).max(128).optional(),
  },
  _meta: APP_ONLY_META,
}, ({ session_id, request_id, ...message }, extra) => {
  assertConversationScope(session_id, extra);
  postBoardMessage(DATA_DIR, session_id, { ...message, requestId: request_id ?? message.requestId, from: "user" });
  return textResult("Posted.");
});

server.registerTool("app_board_pin", {
  description: "Pin a user decision to the bound conversation.",
  inputSchema: { session_id: REQUIRED_SESSION_ID, ...boardPinFields },
  _meta: APP_ONLY_META,
}, ({ session_id, ...pin }, extra) => {
  assertConversationScope(session_id, extra);
  upsertBoardPin(DATA_DIR, session_id, { ...pin, updatedBy: "user" });
  return textResult("Pinned.");
});

server.registerTool("app_board_unpin", {
  description: "Unpin a card from the bound conversation.",
  inputSchema: { session_id: REQUIRED_SESSION_ID, key: boardPinFields.key },
  _meta: APP_ONLY_META,
}, ({ session_id, key }, extra) => {
  assertConversationScope(session_id, extra);
  removeBoardPin(DATA_DIR, session_id, key);
  return textResult("Unpinned.");
});

server.registerTool("app_board_clear", {
  description: "Clear pins and messages from the bound conversation.",
  inputSchema: { session_id: REQUIRED_SESSION_ID },
  _meta: APP_ONLY_META,
}, ({ session_id }, extra) => {
  assertConversationScope(session_id, extra);
  clearBoard(DATA_DIR, session_id);
  return textResult("Board cleared.");
});

server.registerTool(
  "app_get_snapshot",
  {
    title: "App Snapshot",
    description: "Internal UI polling endpoint.",
    inputSchema: {
      job_id: z.string().optional(),
      refresh_git: z.boolean().optional(),
      filter: JOB_FILTER_ENUM.optional(),
      include_prompts: z.boolean().optional(),
      include_responses: z.boolean().optional(),
      scope: SCOPE_ENUM.optional(),
      session_id: SESSION_ID_SCHEMA,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    const snapshot = reconcileIfNeeded();
    const snap = await buildAppSnapshot(
      args?.job_id,
      Boolean(args?.refresh_git),
      args.scope ?? "session",
      sid,
      { snapshot, filter: args.filter, includePrompts: args.include_prompts, includeResponses: args.include_responses }
    );
    setImmediate(() => {
      void maybeRefreshStaleModels();
      if (!snapshot.error) maybeScheduleQuotaRefresh(snapshot.jobs);
    });
    updateChecker.maybeScheduleCheck();
    return { content: [{ type: "text", text: "ok" }], structuredContent: snap };
  }
);

server.registerTool("app_refresh_quota", {
  title: "App Refresh Quota",
  description: "Refresh Codex account quota for the sidebar.",
  inputSchema: APP_SNAPSHOT_SELECTION,
  _meta: APP_ONLY_META,
}, async (args, extra) => {
  const sid = appSessionId(args, extra);
  const { quotaError } = await runMetadataProbe({ updateModels: false });
  const snap = await buildAppSnapshot(args.selected_job_id, false, args.scope ?? (sid ? "session" : "all"), sid);
  return { ...textResult(quotaError || "ok", Boolean(quotaError)), structuredContent: snap };
});

server.registerTool("app_dismiss_update", {
  title: "App Dismiss Update",
  description: "Dismiss the indicated release if it is still available.",
  inputSchema: { version: z.string().min(1), ...APP_SNAPSHOT_SELECTION },
  _meta: APP_ONLY_META,
}, async (args, extra) => {
  const sid = appSessionId(args, extra);
  const matchesAvailableUpdate = ({ dismissedUpdateVersion }) =>
    updateChecker.getUpdateView({ dismissedVersion: dismissedUpdateVersion }).availableUpdate?.version === args.version;
  if (matchesAvailableUpdate(store.refreshSettings())) {
    try {
      store.updateSettingsLocked((next) => {
        if (matchesAvailableUpdate(next)) next.dismissedUpdateVersion = args.version;
      });
    } catch (error) {
      return textResult(`保存更新设置失败: ${error.message}`, true);
    }
  }
  const snap = await buildAppSnapshot(args.selected_job_id, false, args.scope ?? (sid ? "session" : "all"), sid);
  return { ...textResult("ok"), structuredContent: snap };
});

const dangerConfirmations = new Map();
const DANGER_CONFIRMATION_TTL = 60_000;

function sameSettingsWrite(a, b) {
  return a.revision === b.revision && a.writeId === b.writeId && a.sandbox === b.sandbox;
}

// Bind the exact validated settings patch, independent of object key order
// and of UI selection or optimistic-concurrency fields on the retry.
function canonicalPatchDigest({
  expected_revision, expected_write_id, danger_confirmation, session_id, scope, selected_job_id, ...patch
}) {
  const fields = Object.keys(patch).sort().map((key) => [key, patch[key]]);
  return crypto.createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function issueDangerConfirmation(sessionId, { revision, writeId, sandbox }, patchDigest) {
  const now = Date.now();
  for (const [token, ticket] of dangerConfirmations) {
    if (ticket.expires > now && dangerConfirmations.size < 128) break;
    dangerConfirmations.delete(token);
  }
  const token = crypto.randomBytes(24).toString("hex");
  dangerConfirmations.set(token, { sessionId, revision, writeId, sandbox, patchDigest, expires: now + DANGER_CONFIRMATION_TTL });
  return token;
}

class SettingsUpdateRejected extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Run inside settings.lock before applying any part of the patch.
function authorizeSettingsUpdate(args, sessionId, current) {
  const ticket = dangerConfirmations.get(args.danger_confirmation);
  if (ticket) dangerConfirmations.delete(args.danger_confirmation);
  if (args.expected_revision !== undefined && args.expected_revision !== current.revision) {
    throw new SettingsUpdateRejected("REVISION_CONFLICT",
      `设置版本冲突 (expected_revision=${args.expected_revision}, revision=${current.revision})，请刷新后重试`);
  }
  if (args.expected_write_id !== undefined && args.expected_write_id !== current.writeId) {
    throw new SettingsUpdateRejected("REVISION_CONFLICT", "设置版本冲突 (expected_write_id 不匹配)，请刷新后重试");
  }
  const elevating = args.sandbox === "danger-full-access" && current.sandbox !== args.sandbox;
  if (args.danger_confirmation === undefined) {
    if (!elevating) return;
    const { revision, writeId, sandbox } = current;
    throw Object.assign(new SettingsUpdateRejected("DANGER_CONFIRMATION_REQUIRED",
      "启用 danger-full-access 需要用户再次确认"), { revision, writeId, sandbox });
  }
  if (!elevating || !ticket || ticket.sessionId !== sessionId || args.expected_revision === undefined ||
      !sameSettingsWrite(ticket, current) || ticket.patchDigest !== canonicalPatchDigest(args) || ticket.expires <= Date.now()) {
    throw new SettingsUpdateRejected("STALE_CONFIRMATION", "danger-full-access 确认已失效，请重新请求确认");
  }
}

server.registerTool(
  "app_update_settings",
  {
    title: "App Update Settings",
    description: "Persist Codex defaults and sidebar preferences. Escalating to danger-full-access returns requiresDangerConfirmation and dangerConfirmation. After user approval retry with the token and settings.revision within 60 seconds.",
    inputSchema: {
      expected_revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()
        .describe("Reject the entire patch if the persisted settings revision differs. Required with danger_confirmation."),
      expected_write_id: z.string().min(1).optional()
        .describe("Pass settings.writeId to reject a different write even if a settings restore reused the revision."),
      danger_confirmation: z.string().optional().describe("Single-use dangerConfirmation from this session's elevation challenge."),
      model: z.string().min(1).optional(),
      reasoning_effort: EFFORT_SCHEMA.optional(),
      service_tier: SERVICE_TIER_INPUT_SCHEMA.optional(),
      sandbox: SANDBOX_ENUM.optional(),
      dragon_speak_level: DRAGON_SPEAK_ENUM.optional(),
      render_markdown: z.boolean().optional(),
      cache_keep_alive: z.boolean().optional(),
      max_wait_seconds: z.number().min(5).max(50).optional(),
      selected_job_id: z.string().optional(),
      scope: SCOPE_ENUM.optional(),
      session_id: SESSION_ID_SCHEMA,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    const scope = args.scope ?? (sid ? "session" : "all");
    try {
      store.updateSettingsLocked((next) => {
        authorizeSettingsUpdate(args, sid, next);
        const prevModel = next.model;
        if (args.model) next.model = args.model.trim();
        if (args.reasoning_effort) {
          next.reasoningEffort = args.reasoning_effort;
        } else if (args.model && next.model !== prevModel) {
          const modelPreset = store.loadCachedModels().find((m) => m.id === next.model);
          next.reasoningEffort = resolveModelReasoningEffort(next.reasoningEffort, modelPreset);
        }
        if (args.service_tier !== undefined || (args.model && next.serviceTier)) {
          const modelPreset = store.loadCachedModels().find((m) => m.id === next.model);
          next.serviceTier = resolveModelServiceTier(args.service_tier ?? next.serviceTier, modelPreset);
        }
        if (args.sandbox) next.sandbox = args.sandbox;
        if (args.dragon_speak_level !== undefined) next.dragonSpeakLevel = args.dragon_speak_level;
        if (args.render_markdown !== undefined) next.renderMarkdown = args.render_markdown;
        if (args.cache_keep_alive !== undefined) next.cacheKeepAlive = args.cache_keep_alive;
        if (args.max_wait_seconds !== undefined) next.maxWaitSeconds = args.max_wait_seconds;
      });
    } catch (error) {
      if (!(error instanceof SettingsUpdateRejected)) return textResult(`保存设置失败: ${error.message}`, true);
      const snap = await buildAppSnapshot(args.selected_job_id, false, scope, sid, {
        snapshot: reconcileIfNeeded({ pruneHistory: false }),
      });
      if (error.code === "DANGER_CONFIRMATION_REQUIRED") {
        if (!sameSettingsWrite(error, snap.settings)) {
          return { ...textResult("设置版本冲突，请刷新后重新确认", true),
            structuredContent: { ...snap, code: "REVISION_CONFLICT" } };
        }
        snap.requiresDangerConfirmation = true;
        snap.dangerConfirmation = issueDangerConfirmation(sid, error, canonicalPatchDigest(args));
      }
      return { ...textResult(error.message, true), structuredContent: { ...snap, code: error.code } };
    }
    const snap = await buildAppSnapshot(args.selected_job_id, false, scope, sid);
    if (args.dragon_speak_level !== undefined) {
      snap.dragonSpeakContextText = dragonSpeakTracker.getContextText(snap.settings.dragonSpeakLevel);
    }
    return { content: [{ type: "text", text: "saved" }], structuredContent: snap };
  }
);

server.registerTool("app_ack_dragon_context", {
  description: "Acknowledge Dragon-Speak context attached by the app.",
  inputSchema: {
    session_id: SESSION_ID_SCHEMA, level: DRAGON_SPEAK_ENUM, revision: z.number().int().min(0).optional(),
    write_id: z.string().min(1).optional(),
  },
  _meta: APP_ONLY_META,
}, (args, extra) => {
  const targetSid = appSessionId(args, extra);
  const current = store.refreshSettings();
  const isFresh = current.dragonSpeakLevel === args.level &&
    (args.revision === undefined || current.revision === args.revision) &&
    (args.write_id === undefined || current.writeId === args.write_id);
  if (isFresh && targetSid) {
    dragonSpeakTracker.markSynced(targetSid, args.level);
  }
  return {
    content: [{ type: "text", text: isFresh ? "ok" : "stale" }],
    structuredContent: {
      synced: Boolean(isFresh && targetSid),
      stale: !isFresh,
      level: current.dragonSpeakLevel,
      revision: current.revision,
      writeId: current.writeId,
      contextText: !isFresh ? dragonSpeakTracker.getContextText(current.dragonSpeakLevel) : undefined,
    },
  };
});

server.registerTool(
  "app_control_engine",
  {
    title: "App Control Engine",
    description: "Refresh the model catalog and account quota with a one-shot Codex app-server. Legacy start and restart refresh the catalog. Stop cancels an active refresh.",
    inputSchema: {
      action: z.enum(["refresh_models", "start", "stop", "restart"]),
      ...APP_SNAPSHOT_SELECTION,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    let error;
    if (args.action === "stop") {
      metadataProbeInFlight?.client.dispose("已在侧边栏取消刷新", true);
      metadataProbeInFlight = undefined;
      lastEngineError = undefined;
    } else {
      ({ modelsError: error } = await runMetadataProbe({ bypassCooldown: true, updateModels: true }));
    }
    const snap = await buildAppSnapshot(args.selected_job_id, false, args.scope || (sid ? "session" : "all"), sid);
    return { ...textResult(error || "ok", Boolean(error)), structuredContent: snap };
  }
);

// An unscoped action must not bind the UI to a transport session. A deleted
// job is no longer in allJobs, so use the record captured under jobs.lock.
function jobActionSnapshot(selectedJobId, scope, sid, { deletedJob, pruneHistory = true } = {}) {
  const snapshot = reconcileIfNeeded({ pruneHistory });
  const target = deletedJob ?? snapshot.jobs.find((job) => job.jobId === selectedJobId);
  const snapshotSid = scope === "all" && !target?.sessionId ? undefined : sid;
  return buildAppSnapshot(selectedJobId, false, scope, snapshotSid, { snapshot });
}

server.registerTool(
  "app_abort_job",
  {
    title: "App Abort Job",
    description: "Abort a running job from the sidebar UI.",
    inputSchema: {
      job_id: z.string(),
      whip_count: z.number().int().min(0).optional(),
      scope: SCOPE_ENUM.optional(),
      session_id: SESSION_ID_SCHEMA,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    const scope = args.scope || (sid ? "session" : "all");
    if (scope === "session" && !sid) return jobNotFound(args.job_id);
    const result = abortJob(args.job_id, sid, "用户在侧边栏一键急停", args.whip_count, scope);
    if (!result) return jobNotFound(args.job_id);
    const snap = await jobActionSnapshot(args.job_id, scope, sid);
    return { ...textResult(result.message, !result.ok), structuredContent: snap };
  }
);

server.registerTool("app_cleanup_worktree", {
  title: "App Cleanup Worktree",
  description: "Check or clean a terminal job's worktree using the current sidebar selection and confirmation.",
  inputSchema: {
    job_id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    scope: SCOPE_ENUM.optional(),
    session_id: SESSION_ID_SCHEMA,
    force: z.boolean().optional(),
    whip_count: z.number().int().min(0),
    confirmation: z.string().optional(),
  },
  _meta: APP_ONLY_META,
}, async (args, extra) => {
  const sid = jobMutationSessionId(args.session_id, extra);
  if (sid === null) return jobNotFound(args.job_id);
  const scope = args.scope ?? (sid ? "session" : "all");
  const res = await cleanupJobWorktree({
    source: "app", jobId: args.job_id, sessionId: sid, scope,
    whipCount: args.whip_count, force: args.force, confirmation: args.confirmation,
  });
  if (res.code === "NOT_FOUND") return jobNotFound(args.job_id);
  return {
    ...textResult(res.message, !res.ok),
    structuredContent: { ...await jobActionSnapshot(args.job_id, scope, sid), cleanup: res },
  };
});

server.registerTool(
  "app_delete_job",
  {
    title: "App Delete Job",
    description: "Delete a terminal job record from history.",
    inputSchema: {
      job_id: z.string(),
      scope: SCOPE_ENUM.optional(),
      session_id: SESSION_ID_SCHEMA,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = jobMutationSessionId(args.session_id, extra);
    if (sid === null) return jobNotFound(args.job_id);
    const scope = args.scope || (sid ? "session" : "all");
    let job;
    store.updateJobs((jobs) => {
      job = findScopedJob(jobs, args.job_id, sid, scope);
      if (!job || !canDeleteJob(job, scope, sid)) return;
      jobs.splice(jobs.indexOf(job), 1);
      return [];
    }, { pruneHistory: false });
    if (!job) return jobNotFound(args.job_id);
    if (!canDeleteJob(job, scope, sid)) {
      const snap = await jobActionSnapshot(args.job_id, scope, sid, { pruneHistory: false });
      return {
        isError: true,
        content: [{ type: "text", text: job.status === "running"
          ? "请先中止运行中的任务，再删除记录"
          : "请先合并改动并清理独立 worktree，再删除记录" }],
        structuredContent: snap,
      };
    }
    const snap = await jobActionSnapshot(undefined, scope, sid, { deletedJob: job, pruneHistory: false });
    return { content: [{ type: "text", text: "deleted" }], structuredContent: snap };
  }
);

server.registerTool(
  "app_clear_history",
  {
    title: "App Clear History",
    description: "Clear terminal history for the bound session. Explicit scope 'all' clears only unscoped history.",
    inputSchema: {
      scope: SCOPE_ENUM.optional(),
      session_id: SESSION_ID_SCHEMA,
      expected_signature: z.string().optional().describe(
        "Pass history.clearSignature from the confirmation snapshot to reject changes to the full candidate set."),
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    const scope = args.scope ?? "session";
    let conflict = false;
    const clearedJobIds = [];
    store.updateJobs((jobs) => {
      if (args.expected_signature !== undefined &&
          args.expected_signature !== historySummary(jobs, scope, sid).clearSignature) {
        conflict = true;
        return;
      }
      const retained = jobs.filter((job) => {
        if (!canClearJob(job, scope, sid)) return true;
        clearedJobIds.push(job.jobId);
        return false;
      });
      if (retained.length === jobs.length) return;
      jobs.splice(0, jobs.length, ...retained);
      return [];
    }, { pruneHistory: false });
    const snap = await buildAppSnapshot(undefined, false, scope, sid, { snapshot: reconcileIfNeeded({ pruneHistory: false }) });
    if (conflict) {
      return { ...textResult("历史记录冲突，待清理任务已变化，请重新确认", true),
        structuredContent: { ...snap, code: "HISTORY_CONFLICT" } };
    }
    return { ...textResult("cleared"), structuredContent: { ...snap, clearedJobIds } };
  }
);

const shutdown = (reason) => {
  try {
    metadataProbeInFlight?.client.dispose(reason, true);
  } finally {
    process.exit(0);
  }
};
process.on("SIGINT", () => shutdown("Proxy SIGINT"));
process.on("SIGTERM", () => shutdown("Proxy SIGTERM"));
process.stdin.on("end", () => shutdown("MCP stdin EOF"));
process.stdin.on("close", () => shutdown("MCP stdin closed"));

// Recovery is an internal operation. The external session-scoped lookup would
// hide bound launches, while an ID-only lookup could claim a replacement.
function launchIdentity(job) {
  return JSON.stringify([job.jobId, job.sessionId, job.whipCount, job.launchNonce, job.ownerInstanceId, job.launchDeadlineAt]);
}

async function recoverRunner(original, deferred) {
  const { jobId, whipCount, launchNonce } = original;
  const identity = launchIdentity(original);
  function unclaimed(jobs) {
    return jobs.find((candidate) => candidate.jobId === jobId && candidate.status === "running" &&
      launchIdentity(candidate) === identity && Date.parse(candidate.launchDeadlineAt) > Date.now() &&
      !store.isJobOwnerAlive(candidate));
  }
  let current;
  store.updateJobs((jobs) => { current = unclaimed(jobs); });
  if (!current) return;
  const { sandbox: preflight } = store.enforceSandbox(current.sandbox);
  if (deferred && preflight !== "read-only") {
    deferred.push(original);
    return;
  }

  const roots = preflight === "read-only" ? {} : await clientWorkspaceRoots(preflight);
  let job, allowedRoot, failure;
  store.updateJobs((jobs) => {
    const target = unclaimed(jobs);
    if (!target) return;
    target.sandbox = recheckSandbox(target, preflight);
    try {
      const input = store.readTurnInput(jobId, whipCount, launchNonce);
      const workspace = authorizeWorkspace(target, roots, input?.allowedRoot);
      if (!target.worktreePath) target.cwd = workspace.cwd;
      if (target.worktreeTerminationError || overlapsBusyWorktree(jobs, target)) {
        throw new Error(target.worktreeTerminationError || "Worktree 正忙，无法恢复任务。");
      }
      allowedRoot = workspace.allowedRoot;
    } catch (error) {
      failure = error;
    }
    target.ownerInstanceId = INSTANCE_ID;
    job = target;
    return [];
  });
  if (!job) return;
  if (failure) failRunnerLaunch(job, failure);
  else launchRunner(job, allowedRoot);
}

function recoverStartupJobs() {
  const warn = (error) => process.emitWarning("Startup job recovery failed: " + error.message);
  const scan = () => {
    try {
      return store.reconcileStaleJobs({ relaunchUnclaimed: true }).unclaimed;
    } catch (error) {
      // Keep the MCP server available even if jobs.json is corrupt.
      warn(error);
      return [];
    }
  };
  const deferred = [];
  for (const job of scan()) recoverRunner(job, deferred).catch(warn);
  server.server.oninitialized = () => {
    server.server.oninitialized = undefined;
    // A previously live owner may have exited during the MCP handshake.
    const turns = new Map();
    for (const job of [...deferred, ...scan()]) {
      turns.set(launchIdentity(job), job);
    }
    for (const job of turns.values()) recoverRunner(job).catch(warn);
  };
}

recoverStartupJobs();
try {
  store.sweepExpiredTurnInputs();
} catch (error) {
  process.emitWarning(`Startup turn input sweep failed (${error.code || error.name}).`);
}

setInterval(() => reconcileIfNeeded({ background: true }), 1_000).unref();

const transport = new StdioServerTransport();
await server.connect(transport);
