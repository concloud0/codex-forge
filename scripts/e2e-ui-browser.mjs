// node scripts/e2e-ui-browser.mjs [--html path/to/monitor.html] [--strict-overflow]
// BROWSER_PATH overrides discovery. All tools below operate on in-memory fixtures only.
// Frame samples run from the mock's snapshot request to two successive animation frames.
// CDP script/layout/style totals cover the polling loop. Paint covers the marked intervals.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// These helpers also run in the host page. Keep them free of Node-specific APIs.
// Inert literal text for HTML escaping, Markdown and URI allowlist checks.
export function corpus() {
  const probes = [
    '<script type="text/plain">UI-LITERAL</script>',
    '<svg onload="" aria-label="icon"></svg>',
    '<img alt="image" onerror="">',
    '"><iframe srcdoc="&lt;p&gt;literal&lt;/p&gt;"></iframe>',
    '" onclick="" data-extra="',
    "' onmouseover='' title='",
    '<code><img alt="inline" onerror=""></code>',
    '</textarea><details open ontoggle="">详情</details>',
  ];
  const urls = [
    "javascript:", "data:text/plain,example", "vbscript:", "FILE:///tmp/upper",
    "JaVaScRiPt:", "java&#x73;cript:", "java\tscript:", " javascript:",
    "//example.invalid/path", "/relative", "#anchor", "blob:local", "ftp://example.invalid/",
  ];
  const markdown = [
    "**MD-CANARY** [safe](https://example.invalid/ok)", ...probes,
    ...urls.map((url, i) => `[blocked-${i}](<${url}>)`),
    "![image](data:text/plain,example)", "```html\n" + probes[0] + "\n```",
  ].join("\n\n");
  return { probes, urls, markdown };
}

export function createScenario({ hostile = false, protocol = false } = {}) {
  const ts = "2026-01-01T00:00:00Z";
  const rows = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
  const { probes, urls, markdown } = corpus();
  const tag = hostile ? probes.join(" & ") : "";
  const model = "model-" + "m".repeat(84) + tag;
  const path = "C:/projects/" + "long-directory/".repeat(12) + "src/" + tag;
  const sessionIds = ["A", "B", "C", "D"];
  const jobs = rows(40, i => {
    const running = i % 5 === 0;
    return {
      jobId: `job-${i}${i === 0 ? tag : ""}`, threadId: `thread-${i}`,
      sessionId: sessionIds[i % sessionIds.length],
      title: `任务 ${i} · ${"中文长标题".repeat(11)}${"T".repeat(100)}${tag}`,
      agentName: `agent-${i}-${"x".repeat(80)}${tag}`,
      model, reasoningEffort: "high", sandbox: "workspace-write",
      status: running ? "running" : "completed", startedAt: ts, updatedAt: ts,
      ...(running ? {} : { finishedAt: ts }), whipCount: i === 0 ? 19 : 0,
      workspace: { kind: "direct", label: path, shortPath: path, copyPath: path },
      eventCount: 200,
      events: rows(200, n => ({
        ts, seq: n + 1, type: ["cmd", "tool", "patch", "retry"][n % 4],
        text: `事件 ${i}/${n}${n === 0 ? tag : ""}`,
      })),
    };
  });
  if (protocol) {
    // Keep the benchmark's original 40 jobs intact. For protocol checks one
    // candidate fits on the last card and the other is hidden at position 43.
    const unbound = (id, overrides = {}) => ({
      ...jobs[1], jobId: id, title: id, threadId: id, sessionId: undefined,
      workspace: { kind: "direct" }, events: [], eventCount: 0, ...overrides,
    });
    jobs.splice(39, 0, unbound("loose-visible"));
    jobs.push(unbound("loose-blocked", { worktreePath: path, workspace: { kind: "worktree" } }),
      unbound("loose-hidden"), unbound("loose-running", { status: "running", finishedAt: undefined }));
  }
  const selected = jobs[0];
  Object.assign(selected, {
    turnStartedAt: "2026-01-01T02:00:00Z", phase: "running", droppedEventCount: 17,
    livePreview: { type: "think", text: "正在比对工作区 " + path, ts },
    tokenUsage: {
      total: { totalTokens: 127600 }, last: { totalTokens: 5412, inputTokens: 5000, cachedInputTokens: 4000 },
      modelContextWindow: 20000, cacheHitRate: 0.8, contextUsageRatio: 0.25,
    },
    reroutedModel: { fromModel: "initial" + tag, toModel: model, reason: "模型负载" + tag }, compactionCount: 2,
    worktreeBase: "a".repeat(40), worktreeSubdir: path, originRepoDirty: true,
    gitSummary: {
      workspaceKind: "worktree", baseCommit: "a".repeat(40), currentHead: "b".repeat(40), trackedChanged: 80,
      untracked: 2, untrackedPreview: [path + "new.ts", "docs/说明.md"], filesTruncated: false,
      diffTruncated: false, snapshotStatus: "complete",
    },
  });
  selected.events.at(-1).type = "cmd";
  selected.prompts = rows(20, whipCount => ({
    ts, whipCount, text: `**派活 ${whipCount}**\n\n${tag}`,
  }));
  selected.prompts[0].images = [
    { name: "screenshot-" + "x".repeat(100) + tag + ".png", sizeBytes: 14541, detail: "original" },
    { name: "图.gif", sizeBytes: 99, ...(hostile ? { detail: probes[2] } : {}) },
    { name: "photo.jpg", sizeBytes: 1258291, detail: "low" },
  ];
  selected.responses = rows(20, whipCount => ({
    ts, whipCount, status: whipCount === 19 ? "running" : "completed",
    text: `## 回复 ${whipCount}\n\n- **检查** ` + "`code`\n\n" +
      "|阶段|结果|\n|---|---|\n|回归|通过|\n\n" + (hostile && !whipCount ? markdown : ""),
  }));
  selected.changedFiles = rows(80, i => ({
    status: i % 2 ? "M" : "A", path: `src/file-${i}.ts${!i ? tag : ""}`,
    fileUri: hostile && i < urls.length ? urls[i] : `file:///project/src/file-${i}.ts`,
  }));
  selected.diffText = selected.changedFiles.map(({ path }) => [
    `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1,14 +1,14 @@",
    ...rows(28, n => (n % 2 ? "+" : "-") + `line ${n} ${"x".repeat(96)}${n === 1 ? tag : ""}`),
  ].join("\n")).join("\n");
  const boards = sessionIds.map(sessionId => ({
    sessionId, seq: 320,
    pins: rows(sessionId === "A" ? 20 : 0, i => ({
      key: `pin-${i}${tag}`, title: `约定 ${i}${tag}`, updatedBy: "user" + tag,
      content: i % 3 === 0 ? "固定内容".repeat(75) : i % 3 === 1 ? "多行\n".repeat(7) : "短契约" + tag,
    })),
    messages: rows(sessionId === "A" ? 300 : 1, i => ({
      id: `msg-${i}`, from: "开发" + (!i ? tag : ""), to: "all", ts,
      type: ["question", "blocker", "handoff", "note"][i % 4],
      body: `**协作留言 ${sessionId}-${i}** 请核对合并结果。${hostile && !i ? "\n\n" + markdown : ""}`,
    })),
  }));
  return {
    jobs, boards, sessionIds, tick: 0, memoriesPolicy: { disabled: true, source: "default" },
    settings: {
      model, reasoningEffort: "high", sandbox: "workspace-write", approvalPolicy: "never",
      maxWaitSeconds: 25, dragonSpeakLevel: "L0", renderMarkdown: true, cacheKeepAlive: false, revision: 1, writeId: "initial",
    },
    models: [{ id: model, displayName: model, efforts: ["low", "high"] }],
    quota: {
      status: "available",
      primary: { remainingPercent: 75, windowDurationMins: hostile ? tag : 300, label: tag, resetPassed: false },
      secondary: { remainingPercent: hostile ? "100%;background:url(data:,)" : 52,
        windowDurationMins: 10080, resetPassed: false },
    },
    ...(hostile ? { update: { status: "update_available", latestVersion: "2",
      availableUpdate: { version: "2" + tag, releaseUrl: urls[0] } } } : {}),
  };
}

// null excludes the job from all three counters, even with a bound sidebar.
export function canClearJob(job, scope, sid) {
  if (scope === "all" ? job.sessionId : !sid || job.sessionId !== sid) return null;
  return job.status !== "running" && !job.worktreePath && job.workspace?.kind !== "worktree";
}

export function historySummary(jobs, scope, sid) {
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
  // Deterministic mock digest over the same sorted, full-window candidate keys.
  const canonical = JSON.stringify(candidates.sort());
  let hash = 2166136261;
  for (let i = 0; i < canonical.length; i++) hash = Math.imul(hash ^ canonical.charCodeAt(i), 16777619);
  return { running, blockedByWorktree, clearable: candidates.length, clearSignature: "mock-" + (hash >>> 0).toString(16) };
}

export function clearHistory(state, { scope = "session", session_id: sid, expected_signature }) {
  if (expected_signature !== undefined && expected_signature !== historySummary(state.jobs, scope, sid).clearSignature) {
    return { code: "HISTORY_CONFLICT" };
  }
  const clearedJobIds = [];
  state.jobs = state.jobs.filter(job => {
    if (!canClearJob(job, scope, sid)) return true;
    clearedJobIds.push(job.jobId);
    return false;
  });
  return { clearedJobIds };
}

export function updateSettings(state, args, now = Date.now()) {
  const settings = state.settings;
  const tickets = state.dangerTickets ??= new Map();
  const token = args.danger_confirmation;
  const ticket = tickets.get(token);
  if (ticket) tickets.delete(token);
  if ((args.expected_revision !== undefined && args.expected_revision !== settings.revision) ||
      (args.expected_write_id !== undefined && args.expected_write_id !== settings.writeId)) {
    return { code: "REVISION_CONFLICT" };
  }
  const patch = {};
  for (const key of ["model", "reasoning_effort", "service_tier", "sandbox", "max_wait_seconds",
    "dragon_speak_level", "render_markdown", "cache_keep_alive"]) {
    if (args[key] !== undefined) patch[key.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] = args[key];
  }
  const elevating = patch.sandbox === "danger-full-access" && settings.sandbox !== patch.sandbox;
  const binding = JSON.stringify([args.session_id, settings.revision, settings.writeId, settings.sandbox, patch]);
  if (token !== undefined) {
    if (!elevating || !ticket || ticket.expiresAt <= now || ticket.binding !== binding || args.expected_revision === undefined) {
      return { code: "STALE_CONFIRMATION" };
    }
  } else if (elevating) {
    state.ticketSeq = (state.ticketSeq ?? 0) + 1;
    const dangerConfirmation = "challenge-" + state.ticketSeq;
    tickets.set(dangerConfirmation, { binding, expiresAt: now + 60_000 });
    return { code: "DANGER_CONFIRMATION_REQUIRED", requiresDangerConfirmation: true, dangerConfirmation };
  }
  state.writeSeq = (state.writeSeq ?? 0) + 1;
  Object.assign(settings, patch, { revision: settings.revision + 1, writeId: "write-" + state.writeSeq });
  return args.dragon_speak_level ? { dragonSpeakContextText: `Level ${settings.dragonSpeakLevel}` } : {};
}

export function dragonAck({ dragonSpeakLevel: level, revision, writeId }, args) {
  const stale = args.level !== level || (args.revision !== undefined && args.revision !== revision) ||
    (args.write_id !== undefined && args.write_id !== writeId);
  return { level, revision, writeId, stale, synced: !stale, ...(stale ? { contextText: `Level ${level}` } : {}) };
}

export function postBoardMessage(_state, board, args) {
  const type = args.type ?? "note";
  const to = (args.to ?? "all").trim();
  const body = args.body.trim();
  const requestId = args.request_id?.trim();
  if (requestId) {
    // The retained messages are the deduplication window, including after reload.
    const previous = board.messages.find(m => typeof m.requestId === "string" && m.requestId.trim() === requestId);
    if (previous) return previous.body === body && previous.type === type && previous.to === to;
  }
  board.seq++;
  board.messages.push({
    id: `post-${board.seq}`, seq: board.seq, from: "user", to, type, body,
    ...(requestId ? { requestId } : {}), ts: "2026-01-01T12:00:00Z",
  });
  if (board.messages.length > 300) board.messages.splice(0, board.messages.length - 300);
  return true;
}

function cleanupStatus(job) {
  const cleanupBusy = Boolean(job.worktreeTerminationError || job.cleanupBusy);
  const hasWorktree = Boolean(job.worktreePath || job.workspace?.kind === "worktree");
  return { cleanupBusy, canCleanupWorktree: !cleanupBusy && hasWorktree && job.status !== "running" };
}

// Filter before the 40-card cut. Counts describe the whole scope, unlike
// clearSignature which includes only jobs the bound session can delete.
export function filterJobs(all, local, scope, filter) {
  const scoped = scope === "all" ? all : local;
  const groups = {
    all: scoped,
    running: scoped.filter(job => job.status === "running"),
    needs_cleanup: scoped.filter(job => job.status !== "running" && job.worktreePath),
    failed: scoped.filter(job => job.status === "failed" || job.status === "aborted"),
  };
  return {
    jobs: groups[filter],
    counts: {
      session: local.length, all: all.length, running: groups.running.length,
      needsCleanup: groups.needs_cleanup.length, failed: groups.failed.length,
    },
  };
}

// Keep summaries small and honor the same on-demand turn flags as buildAppSnapshot.
// The selected event tail and diff deliberately exceed production truncation limits.
export function snapshot(state, args = {}) {
  const { scope = "session", session_id: sid = "A", filter = "all" } = args;
  const local = id => state.jobs.filter(j => j.sessionId === id);
  const running = jobs => jobs.filter(j => j.status === "running").length;
  const { jobs, counts } = filterJobs(state.jobs, local(sid), scope, filter);
  const accessible = j => j.sessionId ? j.sessionId === sid : scope === "all";
  const selected = jobs.find(j => j.jobId === (args.job_id ?? args.selected_job_id) && accessible(j)) ??
    (filter === "all" ? local(sid)[0] : jobs.find(accessible));
  const sessions = state.boards.map(({ sessionId, pins, messages }) => ({
    sessionId, label: sessionId, jobCount: local(sessionId).length, runningCount: running(local(sessionId)),
    pinCount: pins.length, messageCount: messages.length,
  }));
  const summaries = jobs.slice(0, 40).map(({ events, prompts, responses, diffText, changedFiles, ...summary }) =>
    summary.worktreeTerminationError ? { ...summary, ...cleanupStatus(summary) } : summary);
  const detail = selected && { ...selected, ...cleanupStatus(selected) };
  if (detail && !args.include_prompts) delete detail.prompts;
  if (detail && !args.include_responses) delete detail.responses;
  return structuredClone({
    scope, activeSessionId: sid, sessions, jobs: summaries, selectedJob: detail ?? null,
    settings: state.settings, models: state.models, quota: state.quota, update: state.update,
    counts, filter, filteredTotal: jobs.length, memoriesPolicy: state.memoriesPolicy,
    history: historySummary(state.jobs, scope, sid),
    engine: { state: "ready", runningJobs: running(state.jobs) },
    board: state.boards.find(b => b.sessionId === sid) ?? null,
    boardAgentNames: local(sid).map(job => job.agentName),
  });
}

export function advanceStream(state) {
  const marker = `delta-${++state.tick}#`;
  const job = state.jobs[0];
  job.responses.at(-1).text += "\n\n" + marker;
  job.events.at(-1).text = marker;
  job.livePreview = { type: "delta", text: marker, ts: job.updatedAt };
  job.diffText = job.diffText.replace(/(?: delta-\d+#)?$/, " " + marker);
  const board = state.boards[0];
  board.messages.at(-1).body = `中文增量 ${marker}`;
  board.seq++;
  return marker;
}

// Match src/server.mjs. Board writes return text only and the app re-fetches.
export function callTool(state, name, args = {}) {
  const text = (text, isError = false) => ({ content: [{ type: "text", text }], isError });
  const board = state.boards.find(b => b.sessionId === args.session_id);
  const job = state.jobs.find(j => j.jobId === args.job_id);
  const settings = state.settings;
  let extra = {};
  if (name.startsWith("app_board_") && !board) return text("Unknown session", true);
  switch (name) {
    case "app_board_post":
      return postBoardMessage(state, board, args) ? text("Posted.") : text("request_id conflict", true);
    case "app_board_pin":
      board.pins = board.pins.filter(p => p.key !== args.key);
      board.pins.push({ key: args.key, title: args.title, content: args.content, updatedBy: "user" });
      board.seq++;
      return text("Pinned.");
    case "app_board_unpin":
      board.pins = board.pins.filter(p => p.key !== args.key);
      board.seq++;
      return text("Unpinned.");
    case "app_board_clear":
      board.messages = [];
      board.pins = [];
      board.seq++;
      return text("Board cleared.");
    case "app_update_settings":
      extra = updateSettings(state, { session_id: "A", ...args });
      break;
    case "app_ack_dragon_context": {
      const ack = dragonAck(settings, args);
      return { ...text(ack.stale ? "stale" : "ok"), structuredContent: ack };
    }
    case "app_dismiss_update":
      if (state.update?.availableUpdate?.version === args.version && args.version) state.update.availableUpdate = null;
      break;
    case "app_abort_job":
      if (job?.status !== "running" || (args.whip_count != null && job.whipCount !== args.whip_count)) {
        return text("Stale abort", true);
      }
      job.status = "aborted";
      job.finishedAt = job.updatedAt;
      break;
    case "app_cleanup_worktree": {
      if (!job) return text("Not removable", true);
      const { cleanupBusy, canCleanupWorktree } = cleanupStatus(job);
      if (cleanupBusy) {
        const message = job.worktreeTerminationError || "Cleanup in progress";
        const cleanup = { jobId: job.jobId, ok: false, code: "BUSY", message, requiresForce: false };
        return { ...text(message, true), structuredContent: { ...snapshot(state, args), cleanup } };
      }
      if (!canCleanupWorktree) return text("Not removable", true);
      job.workspace.kind = "cleaned";
      delete job.worktreePath;
      extra.cleanup = { jobId: job.jobId, ok: true, code: "OK", message: "Cleaned", requiresForce: false };
      break;
    }
    case "app_delete_job":
      if (!job || job.status === "running" || job.workspace.kind === "worktree") return text("Not deletable", true);
      state.jobs.splice(state.jobs.indexOf(job), 1);
      break;
    case "app_clear_history":
      extra = clearHistory(state, { session_id: "A", ...args });
      break;
    case "app_get_snapshot":
    case "app_refresh_quota":
    case "app_control_engine":
      break;
    default:
      return text(`Unknown tool: ${name}`, true);
  }
  return { ...text(extra.code ?? "ok", Boolean(extra.code)), structuredContent: { ...snapshot(state, args), ...extra } };
}

export function routeMessage(host, message) {
  if (message?.jsonrpc !== "2.0" || typeof message.method !== "string") return;
  const { id, method, params = {} } = message;
  const rpc = { jsonrpc: "2.0", id };
  const error = (code, message) => ({ ...rpc, error: { code, message } });
  host.log.push({ method, params });
  if (id === undefined) {
    if (method === "ui/notifications/initialized" && host.version) host.ready = true;
    return;
  }
  const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const nonempty = value => typeof value === "string" && value.trim().length > 0;
  if (method === "ui/initialize") {
    if (!nonempty(params?.appInfo?.name) || !record(params.appCapabilities) || !nonempty(params.protocolVersion)) {
      return error(-32602, "Invalid initialize params");
    }
    host.version = params.protocolVersion;
    host.ready = false;
    return { ...rpc, result: {
      protocolVersion: host.version, hostInfo: { name: "local-ui-test", version: "1.0.0" },
      hostCapabilities: { serverTools: {}, message: { text: {} }, updateModelContext: { text: {} }, openLinks: {} },
      hostContext: { theme: "light", displayMode: "inline" },
    } };
  }
  if (!host.ready) return error(-32002, "Not initialized");
  switch (method) {
    case "tools/call":
      if (!nonempty(params?.name) || (params.arguments !== undefined && !record(params.arguments))) {
        return error(-32602, "Invalid tool params");
      }
      return { ...rpc, result: callTool(host.state, params.name, params.arguments) };
    case "ui/message":
    case "ui/update-model-context":
    case "ui/open-link":
    case "com.google.antigravity/toggle-aux-pane":
      // Record only. Never navigate, open files, or forward to a real conversation.
      return { ...rpc, result: { isError: false } };
    default:
      return error(-32601, "Method not found");
  }
}

export function toolNotifications(state) {
  return [
    { jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { session_id: "A" } } },
    { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: callTool(state, "app_get_snapshot", { session_id: "A" }) },
  ];
}

/** Inspect rendered attributes. Only the original script, stylesheet and SVG icons are trusted. */
export function unsafeMarkup(tag, attributes, trustedNode = false) {
  const issues = [];
  const fromTemplate = trustedNode && /^(script|style|svg)$/i.test(tag);
  if (!fromTemplate && /^(script|iframe|svg|img|object|embed|math|base|link|style)$/i.test(tag)) issues.push(tag);
  for (const [name, value] of attributes) {
    if (/^on|^srcdoc$/i.test(name) ||
        (/^(?:href|xlink:href|src|action|formaction)$/i.test(name) && !/^(https?:|mailto:)/i.test(value)) ||
        (/^data-uri$/i.test(name) && value && !value.startsWith("file:")) ||
        (/^style$/i.test(name) && /url\s*\(|expression\s*\(/i.test(value))) {
      issues.push(`${tag}[${name}]`);
    }
  }
  return issues;
}

/** Summarize inert DOM checks and bound the size of the diagnostic output. */
export function evaluateSanitization({ checked, findings }) {
  const passed = Number.isSafeInteger(checked) && checked > 0 && findings.length === 0;
  return { passed, checked, findings: findings.slice(0, 12) };
}

/** Compatibility with earlier reports that also require an explicit execution flag. */
export function evaluateXss(scan) {
  const result = evaluateSanitization(scan);
  return { ...result, executed: scan.executed, passed: result.passed && scan.executed === false };
}

/** Every requested layout must be measured, even when overflow is only reported. */
export function evaluateOverflow(audits, strict = false) {
  const cases = audits.map(item => ({
    ...item, overflow: item.scrollWidth > item.clientWidth || item.bodyScrollWidth > item.clientWidth ||
      item.offenders.length > 0,
  }));
  const views = ["jobs", "events", "response", "prompts", "settings", "diff", "board",
    "running", "needs_cleanup", "failed", "empty", "whip"];
  const complete = [320, 420].every(width => views.every(view =>
    cases.some(c => c.width === width && c.view === view))) &&
    cases.every(c => c.innerWidth === c.width && c.clientWidth > 0 && c.clientWidth <= c.width &&
      Number.isFinite(c.scrollWidth) && c.scrollWidth >= c.clientWidth);
  return { strict, cases, passed: complete && (!strict || !cases.some(c => c.overflow)) };
}

function installHost() {
  const frame = document.getElementById("app-frame");
  const width = Number(new URLSearchParams(location.search).get("width"));
  frame.width = [320, 420, 600].includes(width) ? width : 600;
  const host = window.mock = {
    state: createScenario(), log: [], ready: false,
    send(message) { frame.contentWindow.postMessage(message, location.origin); },
    publish() { for (const message of toolNotifications(host.state)) host.send(message); },
    theme(theme) { host.send({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme } }); },
    showUntrustedText() { host.state = createScenario({ hostile: true }); host.publish(); },
  };
  window.addEventListener("message", event => {
    if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
    if (event.data?.method === "tools/call" && event.data.params?.name === "app_get_snapshot") {
      host.beforeSnapshot?.(event.data.params.arguments);
    }
    const reply = routeMessage(host, event.data);
    if (reply) host.send(reply);
  });
  frame.src = "/monitor.html";
}

export function hostHtml() {
  const code = [corpus, createScenario, canClearJob, historySummary, clearHistory, updateSettings,
    dragonAck, postBoardMessage, cleanupStatus, filterJobs, snapshot, advanceStream, callTool, routeMessage,
    toolNotifications, installHost].join("\n") + "\ninstallHost();";
  return `<!doctype html><meta charset="UTF-8"><title>Local MCP Apps host</title>
<style>body{margin:0}iframe{border:0;display:block}</style>
<iframe id="app-frame" height="900" title="Monitor"></iframe>
<script>${code.replace(/<\/script/gi, "<\\/script")}</script>`;
}

async function findBrowser() {
  const candidates = process.env.BROWSER_PATH ? [process.env.BROWSER_PATH] : [
    ...["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"].flatMap(key => {
      const dir = process.env[key];
      return dir ? [join(dir, "Microsoft/Edge/Application/msedge.exe"), join(dir, "Google/Chrome/Application/chrome.exe")] : [];
    }),
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium",
    "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable",
    "/snap/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ];
  for (const path of candidates) {
    try { await access(path); return resolve(path); } catch { /* next installation */ }
  }
  throw Error("No browser found. Set BROWSER_PATH to a local Chromium, Edge or Chrome executable.");
}

function serve(html) {
  const host = hostHtml();
  return createServer((req, res) => {
    const path = req.url.split("?")[0];
    if (req.headers.host !== `127.0.0.1:${req.socket.localPort}` || req.method !== "GET" ||
        !["/host.html", "/monitor.html"].includes(path)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(path === "/host.html" ? host : html);
  });
}

async function pageSocket(profile, child, signal) {
  const deadline = Date.now() + 15_000;
  let last;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (child.exitCode !== null || child.signalCode) throw Error(`Browser exited during startup (${child.exitCode})`);
    try {
      const port = Number((await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]);
      if (!port) throw Error("Waiting for DevTools port");
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
      });
      const targets = await response.json();
      const page = targets.find(t => t.type === "page" && t.url === "about:blank") ??
        targets.find(t => t.type === "page");
      if (page?.webSocketDebuggerUrl) return new WebSocket(page.webSocketDebuggerUrl);
    } catch (error) { last = error; }
    await delay(100, null, { signal });
  }
  throw Error(`Timed out waiting for DevTools: ${last?.message ?? "no page target"}`);
}

/** Main-thread Paint time in microseconds between the two user marks of one poll. */
export function pollPaintUs(trace, tick) {
  const mark = phase => trace.find(event => event.name === `ui-poll-${tick}-${phase}`);
  const start = mark("start");
  const end = mark("end");
  if (!start || !end || start.pid !== end.pid || start.tid !== end.tid || end.ts < start.ts) {
    throw Error(`Invalid trace marks for tick ${tick}`);
  }
  // Chromium can encode durations as complete events or begin/end pairs.
  // Count overlapping paint work on this thread only once.
  const spans = [];
  const stack = [];
  for (const event of trace) {
    if (event.name !== "Paint" || event.pid !== start.pid || event.tid !== start.tid ||
        event.ts < start.ts || event.ts > end.ts) continue;
    if (event.ph === "B") stack.push(event.ts);
    else if (event.ph === "E" && stack.length) spans.push([stack.pop(), event.ts]);
    else if (Number.isFinite(event.dur)) spans.push([event.ts, event.ts + event.dur]);
  }
  let cursor = start.ts;
  let total = 0;
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, Math.min(end.ts, to) - Math.max(from, cursor));
    cursor = Math.max(cursor, to);
  }
  return total;
}

function connect(socket, signal, errors) {
  const pending = new Map();
  const trace = [];
  const traced = Promise.withResolvers();
  let seq = 0;
  function fail(error) {
    for (const item of pending.values()) item.reject(error);
    pending.clear();
  }
  socket.addEventListener("close", () => fail(Error("DevTools connection closed")));
  socket.addEventListener("error", event => {
    const methods = [...pending.values()].map(p => p.method).join(", ");
    fail(Error(`DevTools socket error (${methods}): ${event.error?.message || event.message || "connection lost"}`));
  });
  signal.addEventListener("abort", () => fail(signal.reason), { once: true });
  socket.addEventListener("message", ({ data }) => {
    const { id, result, error, method, params } = JSON.parse(data);
    const item = pending.get(id);
    if (item) {
      pending.delete(id);
      if (error) item.reject(Error(`${item.method}: ${error.message}`));
      else item.resolve(result);
    } else if (method === "Runtime.exceptionThrown") {
      const e = params.exceptionDetails;
      errors.push(e.exception?.description ?? e.text);
    } else if (method === "Runtime.consoleAPICalled" && params.type === "error") {
      errors.push(params.args.map(a => a.value ?? a.description).join(" ").slice(0, 1000));
    } else if (method === "Page.javascriptDialogOpening") {
      errors.push(`Unexpected dialog: ${params.message}`);
      void send("Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
    } else if (method === "Tracing.dataCollected") {
      for (const event of params.value) {
        if (event.name === "Paint" || event.name?.startsWith("ui-poll-")) trace.push(event);
      }
    } else if (method === "Tracing.tracingComplete") traced.resolve();
  });

  async function send(method, params = {}, timeout = 10_000) {
    signal.throwIfAborted();
    if (socket.readyState !== WebSocket.OPEN) throw Error("DevTools unavailable");
    const id = ++seq;
    const request = Promise.withResolvers();
    pending.set(id, { ...request, method });
    const timer = setTimeout(() => request.reject(Error(`CDP timeout: ${method}`)), timeout);
    try {
      socket.send(JSON.stringify({ id, method, params }));
      return await request.promise;
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  }

  async function evaluate(expression, timeout) {
    const { result, exceptionDetails } = await send("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    }, timeout);
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  async function metrics() {
    const { metrics } = await send("Performance.getMetrics");
    return Object.fromEntries(metrics.map(m => [m.name, m.value]));
  }

  async function benchmark(run, flushViews) {
    await send("Performance.enable");
    await send("Tracing.start", { categories: "-*,devtools.timeline,blink.user_timing", transferMode: "ReportEvents" });
    const before = await metrics();
    const result = await run();
    const after = await metrics();
    // Keep the demand renders out of the ten-poll counters and don't wait for trace delivery.
    const flushed = await flushViews();
    await send("Tracing.end");
    await Promise.race([traced.promise, delay(5000, null, { ref: false }).then(() => { throw Error("Trace timeout"); })]);
    const elapsed = key => {
      const ms = (after[key] - before[key]) * 1000;
      if (!Number.isFinite(ms) || ms < 0) throw Error("Invalid CDP metric " + key);
      return +ms.toFixed(2);
    };
    // Paint events are main-thread paint work. Frame latency also includes
    // message delivery and waiting for vsync, and is reported separately.
    let paintUs = 0;
    for (const sample of result.samples) {
      const duration = pollPaintUs(trace, sample.tick);
      paintUs += duration;
      sample.paintMs = +(duration / 1000).toFixed(2);
    }
    if (!paintUs) throw Error("No timed Paint events in the response poll trace");
    return { ...result, flushed, scriptMs: elapsed("ScriptDuration"), layoutMs: elapsed("LayoutDuration"),
      styleMs: elapsed("RecalcStyleDuration"), paintMs: +(paintUs / 1000).toFixed(2) };
  }
  return { send, evaluate, benchmark };
}

// Executed by Runtime.evaluate in the same-origin host, never inside app.ts.
async function browserPhase(phase) {
  const frame = document.querySelector("#app-frame");
  const host = window.mock;
  const win = frame.contentWindow;
  const doc = frame.contentDocument;
  const $ = selector => doc.querySelector(selector);
  const count = selector => doc.querySelectorAll(selector).length;
  const assert = (value, label) => { if (!value) throw Error(phase + " / " + label); };
  const raf = () => new Promise(resolve => requestAnimationFrame(resolve));
  async function painted() { await raf(); await raf(); }
  async function until(condition, label, timeout = 5000) {
    const end = performance.now() + timeout;
    while (!condition()) {
      if (performance.now() > end) {
        throw Error(`${phase} / timeout: ${label} (${$("#engine-text")?.textContent}, ${$("#engine-error")?.textContent})`);
      }
      await raf();
    }
  }
  function click(selector) {
    const element = $(selector);
    assert(element && !element.disabled && element.getClientRects().length, "unavailable " + selector);
    element.click();
  }
  const calls = name => host.log.filter(entry => entry.params?.name === name);
  async function refresh(action) {
    const before = calls("app_get_snapshot").length;
    action();
    await until(() => calls("app_get_snapshot").length > before, "app_get_snapshot");
    await painted();
    assert(!/连接断开|拉取失败|连接失败/.test($("#engine-text").textContent), "render error");
  }
  const job = host.state.jobs[0];
  const dropdown = () => $("#board-type .ui-select-trigger");
  switch (phase) {
    case "initialize": {
      await until(() => host.ready && count(".job-item") === 10 && $("#detail-title").textContent === job.title,
        "bound initial snapshot");
      const index = method => host.log.findIndex(m => m.method === method);
      const init = host.log[index("ui/initialize")];
      assert(init?.params.appInfo.name === "codex-forge-monitor", "app identity");
      const ready = index("ui/notifications/initialized");
      assert(index("ui/initialize") < ready && ready < index("tools/call"), "handshake order");
      await refresh(() => host.publish());
      await refresh(() => click("[data-scope=all]"));
      await until(() => count(".job-item") === 40, "all history");
      assert(!$("#jobs-view").hidden && $("#board-view").hidden, "jobs view");
      assert($("#workspace-path").textContent === job.workspace.shortPath, "workspace");
      assert($(".board-alert-badge").textContent === "150", "alert count");
      const hiddenMessages = count("#board-messages .board-entry");
      assert(hiddenMessages === 0 && count("#board-pins .board-entry") === 0 &&
        count("#diff-files .file-pill") === 0 && count(".diff-file") === 0, "hidden content rendered early");
      await refresh(() => {
        click("#view-board");
        assert(!$("#board-view").hidden && count("#board-messages .board-entry") === 300 &&
          count("#board-pins .board-entry") === 20, "board on first switch");
      });
      const messages = count("#board-messages .board-entry");
      click("#view-jobs");
      assert(!$("#jobs-view").hidden && count(".job-item") === 40 && count(".event-line") === 200, "jobs restored");
      return { app: init.params.appInfo, protocolVersion: host.version, initialized: host.ready,
        jobs: count(".job-item"), events: count(".event-line"), hiddenMessages, messages,
        snapshots: calls("app_get_snapshot").length };
    }
    case "overflow": {
      const audits = [];
      async function filterBy(filter, size) {
        await refresh(() => click(`[data-job-filter=${filter}]`));
        await until(() => !$("#jobs-list").inert && count(".job-item") === size, "filter " + filter);
        assert(calls("app_get_snapshot").at(-1).params.arguments.filter === filter &&
          $(`[data-job-filter=${filter}]`).getAttribute("aria-pressed") === "true", "filter receipt " + filter);
      }
      async function audit(view, visibleSelector) {
        await painted();
        assert($(visibleSelector)?.getClientRects().length, `${view} at ${frame.width}px is not visible`);
        const root = doc.documentElement;
        const offenders = [];
        for (const panel of doc.querySelectorAll("#jobs-list, #job-filters, #detail-signals, #diagnostics-text, " +
          "#tab-events, #live-text, #tab-response, #tab-prompts, .prompt-images, .prompt-image-chip, #diff-content, #git-untracked, " +
          "#settings-body, #board-view, #board-messages, #whip-box, #whip-session-warning")) {
          if (panel.clientWidth && panel.scrollWidth > panel.clientWidth) {
            offenders.push({ element: panel.id ? "#" + panel.id : "." + panel.className,
              scrollWidth: panel.scrollWidth, clientWidth: panel.clientWidth });
          }
        }
        for (const el of doc.querySelectorAll("body *")) {
          const rect = el.getBoundingClientRect();
          if (!rect.width || (rect.left >= -0.5 && rect.right <= root.clientWidth + 0.5)) continue;
          // Ignore content clipped by a deliberate local scroller/ellipsis,
          // but still measure that container and the outer page.
          let clipped = false;
          for (let p = el.parentElement; p && p !== doc.body; p = p.parentElement) {
            if (win.getComputedStyle(p).overflowX !== "visible") { clipped = true; break; }
          }
          if (clipped) continue;
          offenders.push({
            element: el.id ? "#" + el.id : el.localName + Array.from(el.classList, c => "." + c).join(""),
            left: Math.floor(rect.left), right: Math.ceil(rect.right),
            scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
          });
          if (offenders.length === 8) break;
        }
        audits.push({ view, width: Number(frame.width), innerWidth: win.innerWidth, clientWidth: root.clientWidth,
          scrollWidth: root.scrollWidth, bodyScrollWidth: doc.body.scrollWidth, offenders });
      }
      for (const width of [320, 420]) {
        frame.width = width;
        const cards = Array.from(doc.querySelectorAll(".job-item"));
        await audit("jobs", "#tab-events .event-line");
        assert($("#detail-status").clientWidth >= $("#detail-status").scrollWidth &&
          $("#detail-meta").title.includes("任务总耗时") && $(".job-elapsed").title.includes("任务总耗时"),
          "visible turn duration and total tooltip");
        assert($("#detail-phase").textContent === "running" && !$("#detail-phase").hidden &&
          /127600.*5412.*80%.*25%/.test($("#detail-tokens").textContent) &&
          !$("#detail-reroute").hidden && $("#detail-compactions").textContent.includes("×2"), "observability");
        assert($("#events-notice").textContent.includes("已丢弃 17") &&
          $("#live-text").textContent === job.livePreview.text, "initial live preview");
        const marker = "命令已完成 " + width;
        job.events.at(-1).text = marker;
        job.livePreview = { ...job.livePreview, type: "delta", text: "增量回复 " + job.workspace.copyPath + width };
        await refresh(() => click("#btn-refresh"));
        await until(() => $("#tab-events .event-line:last-child").textContent.includes(marker) &&
          $("#live-text").textContent === job.livePreview.text, "in-place cmd and live text");
        await audit("events", "#live-preview");
        click("#settings-toggle");
        await audit("settings", "#settings-body .chip");
        assert($("#memories-policy").getClientRects().length && $("#memories-policy").textContent.includes("默认禁用"),
          "memories policy");
        click("#settings-toggle");
        await refresh(() => click("[data-tab=response]"));
        await audit("response", "#tab-response table");
        await refresh(() => click("[data-tab=prompts]"));
        await audit("prompts", "#tab-prompts .prompt-image-chip");
        const filename = $(".prompt-image-name");
        assert(count(".prompt-image-chip") === 3 && filename.scrollWidth > filename.clientWidth &&
          win.getComputedStyle(filename).textOverflow === "ellipsis" &&
          $(".prompt-image-detail").textContent === "original", "compact attachments at " + width);
        click("[data-tab=diff]");
        await audit("diff", "#diff-content details.diff-file");
        const first = $("#diff-content details.diff-file");
        assert(count("details.diff-file[open]") === 80 && first.querySelector("summary").textContent.includes("+14 / -14") &&
          $("#git-untracked").textContent.includes("new.ts"), "per-file diff and untracked paths");
        first.querySelector("summary").click();
        assert(!first.open && count("details.diff-file[open]") === 79, "independent collapse");
        first.querySelector("summary").click();
        click("[data-tab=events]");
        await filterBy("running", 8);
        assert($(".job-item") === cards[0], "running selection reuses key");
        await audit("running", "#detail-phase");
        await filterBy("needs_cleanup", 0);
        await audit("empty", "#jobs-list .empty");
        // The sole matching job is outside the unfiltered 40-card page.
        host.state.jobs.push({
          ...host.state.jobs[4], jobId: "off-window", status: "failed", worktreePath: job.workspace.copyPath,
          workspace: { ...job.workspace, kind: "worktree" }, worktreeSubdir: job.worktreeSubdir,
          worktreeBase: job.worktreeBase, originRepoDirty: true, gitSummary: job.gitSummary,
          worktreeTerminationError: "Git exit not confirmed",
          errorDiagnostics: "stderr\n" + job.model.repeat(4),
        });
        await refresh(() => click("#btn-refresh"));
        await until(() => $("[data-job-id=off-window]") && !$("#error-diagnostics").hidden, "off-window worktree");
        assert($("#btn-cleanup-worktree").disabled && $("#btn-toggle-whip").disabled && $("#btn-send-whip").disabled,
          "worktree termination guard");
        click("[data-tab=diff]");
        await audit("needs_cleanup", "#git-untracked");
        assert($("[data-job-filter=needs_cleanup]").textContent === "待清理 1", "cleanup total");
        await filterBy("failed", 1);
        assert(!$("#error-diagnostics").open, "diagnostics initially collapsed");
        click("#error-diagnostics summary");
        await audit("failed", "#diagnostics-text");
        host.state.jobs.pop();
        await filterBy("all", 40);
        assert(cards.every((button, i) => $("#jobs-list").children[i] === button), "filter round-trip changed keys");
        click("[data-tab=events]");
        await refresh(() => click("#view-board"));
        await audit("board", "#board-messages .board-entry");
        click("#view-jobs");
        await refresh(() => click("[data-job-id=job-1]"));
        click("#btn-toggle-whip");
        await audit("whip", "#whip-session-warning");
        await refresh(() => click("[data-job-id=job-0]"));
      }
      frame.width = 600;
      return audits;
    }
    case "views": {
      const views = {};
      async function measureView(name, action, selector) {
        const start = performance.now();
        await action();
        $(selector).scrollIntoView({ block: "center" });
        await painted();
        views[name] = +(performance.now() - start).toFixed(2);
      }
      await measureView("board", () => refresh(() => click("#view-board")), "#board-messages .board-entry");
      assert(count("#board-messages .board-entry") === 300, "board messages");
      click("#view-jobs");
      await measureView("diff", () => click("[data-tab=diff]"), "#diff-content");
      assert(count("#diff-files .file-pill") === 80 && count(".diff-file") === 80, "large diff");
      await measureView("prompts", () => refresh(() => click("[data-tab=prompts]")), "#tab-prompts");
      assert(count("#tab-prompts .prompt-entry") === 20, "prompts");
      await measureView("response", () => refresh(() => click("[data-tab=response]")), "#tab-response");
      assert(count("#tab-response .prompt-entry") === 20 && count("#tab-response table") === 20, "Markdown responses");
      const response = $("#tab-response");
      response.scrollTop = response.scrollHeight;
      await painted();
      return views;
    }
    case "benchmark": {
      // querySelectorAll gives a static NodeList. Keep the real references in this realm.
      const buttons = Array.from(doc.querySelectorAll(".job-item"));
      assert(buttons.length === 40 && buttons.every((node, i) =>
        node.localName === "button" && node.dataset.jobId === host.state.jobs[i].jobId), "initial job keys");
      const response = $("#tab-response");
      const messages = $("#board-messages");
      const diff = $("#diff-content");
      const previousMessage = messages.lastElementChild;
      const previousDiff = diff.firstElementChild;
      const samples = [];
      let pending, previousStart;
      // No fake clock or manual refresh here. Only advance the fixture when the
      // actual 1.5s polling loop issues another response-tab tools/call.
      host.beforeSnapshot = args => {
        if (pending || !args?.include_responses || args.scope !== "all" ||
            args.session_id !== "A" || args.job_id !== job.jobId) return;
        const marker = advanceStream(host.state);
        const tick = host.state.tick;
        performance.mark(`ui-poll-${tick}-start`);
        pending = { tick, marker, start: performance.now() };
      };
      try {
        while (samples.length < 10) {
          await until(() => pending && response.textContent.includes(pending.marker), "live poll " + (samples.length + 1));
          const { start, marker, tick } = pending;
          const firstFrameMs = +(performance.now() - start).toFixed(2);
          await raf();
          const nextFrameMs = +(performance.now() - start).toFixed(2);
          performance.mark(`ui-poll-${tick}-end`);
          const current = doc.querySelectorAll(".job-item");
          assert(current.length === 40 && buttons.every((node, i) =>
            current[i] === node && node.dataset.jobId === host.state.jobs[i].jobId),
            "job button replaced at " + marker);
          assert(!response.hidden && !$("#jobs-view").hidden && $("#board-view").hidden && $("#tab-diff").hidden &&
            count("#tab-response .prompt-entry") === 20, "response tab at " + marker);
          assert(messages.lastElementChild === previousMessage && diff.firstElementChild === previousDiff &&
            !previousMessage.textContent.includes(marker) && !previousDiff.lastElementChild.textContent.includes(marker),
            "hidden view rendered at " + marker);
          const pollIntervalMs = previousStart === undefined ? null : +(start - previousStart).toFixed(2);
          samples.push({ tick, pollIntervalMs, firstFrameMs, nextFrameMs, reused: current.length });
          previousStart = start;
          pending = null;
        }
      } finally { delete host.beforeSnapshot; }
      return { ticks: samples.length, jobs: buttons.length, messages: count("#board-messages .board-entry"),
        rounds: count("#tab-response .prompt-entry"), diffBytes: new TextEncoder().encode(job.diffText).length, samples };
    }
    case "flush": {
      const marker = job.events.at(-1).text;
      assert(host.state.tick === 10 && $("#tab-response").textContent.includes(marker), "final response marker");
      click("[data-tab=diff]");
      assert(!$("#tab-diff").hidden && count(".diff-file") === 80 && count("#diff-files .file-pill") === 80 &&
        $("#diff-content").textContent.endsWith(marker), "diff did not flush " + marker);
      await refresh(() => {
        click("#view-board");
        assert(!$("#board-view").hidden && count("#board-messages .board-entry") === 300 &&
          $("#board-messages").lastElementChild.textContent.includes(marker), "board did not flush " + marker);
      });
      click("#view-jobs");
      click("[data-tab=events]");
      return { diff: marker, board: marker };
    }
    case "flows": {
      click("#settings-toggle");
      assert($("#settings-toggle").getAttribute("aria-expanded") === "true", "settings open");
      click("[data-sandbox=danger-full-access]");
      const writes = () => calls("app_update_settings").map(entry => entry.params.arguments);
      const initial = JSON.stringify(host.state.settings);
      click("#btn-save-settings");
      await until(() => !$("#danger-confirm").hidden && !$("#btn-save-settings").disabled, "danger prompt");
      const first = writes()[0];
      assert(writes().length === 1 && !("danger_confirmation" in first) &&
        first.expected_revision === host.state.settings.revision && first.expected_write_id === host.state.settings.writeId &&
        JSON.stringify(host.state.settings) === initial && host.state.dangerTickets.size === 1, "challenge wrote settings");
      host.state.settings.revision++;
      host.state.settings.writeId = "other-panel";
      await refresh(() => click("#btn-refresh"));
      await until(() => $("#danger-confirm").hidden, "danger revision invalidation");
      $("#btn-danger-confirm").click();
      await painted();
      assert(writes().length === 1, "stale confirmation sent");
      const baseline = JSON.stringify(host.state.settings);
      const revision = host.state.settings.revision;
      click("#btn-save-settings");
      await until(() => !$("#danger-confirm").hidden && !$("#btn-save-settings").disabled, "new challenge");
      const second = writes()[1];
      const token = Array.from(host.state.dangerTickets.keys()).at(-1);
      assert(writes().length === 2 && second.expected_revision === revision && second.expected_write_id === "other-panel" &&
        !("danger_confirmation" in second) && JSON.stringify(host.state.settings) === baseline, "second challenge wrote settings");
      click("#btn-danger-confirm");
      await until(() => $("#danger-confirm").hidden && $("#save-toast").textContent.includes("已保存"), "danger commit");
      const commit = writes()[2];
      assert(writes().length === 3 && commit.danger_confirmation === token && !host.state.dangerTickets.has(token) &&
        Object.keys(second).every(key => commit[key] === second[key]) && host.state.settings.revision === revision + 1 &&
        host.state.settings.writeId !== "other-panel" && host.state.settings.sandbox === "danger-full-access", "danger receipt");
      click("#settings-toggle");
      assert($("#settings-toggle").getAttribute("aria-expanded") === "false", "settings closed");

      host.state.jobs = createScenario({ protocol: true }).jobs;
      await refresh(() => click("#btn-refresh"));
      await until(() => $("[data-job-id=loose-visible]") && !$("#btn-clear-history").disabled, "mixed history");
      click("#btn-clear-history");
      assert(!$("#clear-history-confirm").hidden && $("#clear-history-warning").textContent.includes("2 条未绑定"), "history prompt");
      const oldCount = $("#clear-history-hint").textContent;
      host.state.jobs[39].jobId = "swapped";
      await refresh(() => click("#btn-refresh"));
      await until(() => $("#clear-history-confirm").hidden && $("[data-job-id=swapped]"), "candidate swap");
      assert($("#clear-history-hint").textContent === oldCount, "clearable count changed");
      click("#btn-clear-history");
      const cards = Array.from(doc.querySelectorAll(".job-item"));
      assert(cards.length === 40 && !$("#clear-history-confirm").hidden, "second history prompt");
      host.state.jobs[42].jobId = "hidden-swap";
      await refresh(() => click("#btn-refresh"));
      await until(() => $("#clear-history-confirm").hidden, "hidden 43rd candidate swap");
      const visible = doc.querySelectorAll(".job-item");
      assert(cards.every((node, i) => visible[i] === node) && $("#clear-history-hint").textContent === oldCount,
        "hidden swap changed cards or count");
      $("#btn-clear-history-confirm").click();
      await painted();
      assert(!calls("app_clear_history").length, "stale history confirmation sent");
      const signature = historySummary(host.state.jobs, "all", "A").clearSignature;
      const retained = host.state.jobs.filter(j => j.sessionId || j.status === "running" || j.worktreePath);
      click("#btn-clear-history");
      click("#btn-clear-history-confirm");
      await until(() => $("#btn-clear-history").disabled &&
        $("#clear-history-hint").textContent.includes("没有可清理的未绑定历史记录"), "signed unscoped clear");
      const clear = calls("app_clear_history")[0].params.arguments;
      assert(clear.scope === "all" && clear.session_id === "A" && clear.expected_signature === signature &&
        host.state.jobs.length === retained.length && retained.every((j, i) => j === host.state.jobs[i]), "retained jobs");

      // UI-M03: changing the sidebar session leaves the mock conversation bound to A.
      const foreign = host.state.jobs[2];
      const warning = $("#whip-session-warning");
      const note = $("#whip-note");
      const sent = () => host.log.filter(entry => entry.method === "ui/message");
      assert(foreign.sessionId !== job.sessionId && warning.hidden && !sent().length, "initial conversation");
      await refresh(() => click(`[data-job-id=${foreign.jobId}]`));
      await until(() => $("#detail-title").textContent === foreign.title && !warning.hidden, "foreign selection");
      assert(calls("app_get_snapshot").at(-1).params.arguments.session_id === foreign.sessionId,
        "foreign detail session");
      click("#btn-toggle-whip");
      assert(warning.getClientRects().length && warning.textContent.includes("已禁止直接跨会话返工") &&
        $("#btn-send-whip").textContent === "复制整改意见", "cross-session copy action");
      const draft = "核对窄屏布局";
      note.value = draft;
      note.dispatchEvent(new win.Event("input", { bubbles: true }));
      const copies = [];
      // Capture the clipboard payload without touching the system clipboard.
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true, value: { async writeText(text) { copies.push(text); } },
      });
      try {
        for (let i = 1; i <= 2; i++) {
          click("#btn-send-whip");
          await painted();
          assert(sent().length === 0 && copies.length === i && note.value === draft &&
            $("#whip-toast").textContent.includes("已复制"), "copy without sending or clearing draft");
          const text = copies.at(-1);
          assert(text.includes(`job_id=${foreign.jobId}`) &&
            text.includes(`expected_whip_count=${foreign.whipCount}`) && text.endsWith(draft), "copied job, turn and note");
        }
      } finally {
        delete win.navigator.clipboard;
      }
      await refresh(() => click("[data-job-id=job-0]"));
      await until(() => $("#detail-title").textContent === job.title && warning.hidden, "local selection restored");
      assert(sent().length === 0, "delayed cross-session message");

      await refresh(() => click("#view-board"));
      assert(!$("#board-view").hidden && $("#jobs-view").hidden, "board view");
      click("#btn-board-clear");
      assert(!$("#board-confirm").hidden, "board prompt");
      host.state.boards[0].seq++;
      await refresh(() => click("#btn-refresh"));
      await until(() => $("#board-confirm").hidden && $("#board-toast").textContent.includes("已失效"), "board sequence");
      assert(writes().length === 3 && calls("app_clear_history").length === 1 && !calls("app_board_clear").length,
        "unexpected extra write");
      for (const theme of ["dark", "light"]) {
        host.theme(theme);
        await until(() => doc.documentElement.dataset.theme === theme && doc.documentElement.style.colorScheme === theme, theme);
      }
      dropdown().focus();
      assert(doc.activeElement === dropdown(), "dropdown focus");
      return { settingsRevision: true, dangerChallenge: true, historySwap: true, hiddenHistorySwap: true,
        signedUnscopedClear: true, boardSeq: true, themes: ["dark", "light"],
        crossSessionWhip: { session: foreign.sessionId, copies: copies.length, sent: sent().length } };
    }
    case "arrow":
      assert(dropdown().getAttribute("aria-expanded") === "true" &&
        doc.getElementById(dropdown().getAttribute("aria-activedescendant"))?.textContent === "contract", "ArrowDown");
      return true;
    case "enter":
      assert(dropdown().getAttribute("aria-expanded") === "false" &&
        dropdown().querySelector(".ui-select-label").textContent === "contract", "Enter");
      return true;
    case "escape":
      assert(dropdown().getAttribute("aria-expanded") === "true", "reopen");
      return true;
    case "draft": {
      assert(dropdown().getAttribute("aria-expanded") === "false" && doc.activeElement === dropdown() &&
        dropdown().querySelector(".ui-select-label").textContent === "contract", "Escape");
      click("#view-jobs"); // Returning to Events uses the cached snapshot.
      assert($("#board-view").hidden && !$("#jobs-view").hidden, "jobs view");
      await refresh(() => click("[data-job-id=job-4]"));
      await until(() => $("#detail-title").textContent === host.state.jobs[4].title, "terminal job");
      click("#btn-toggle-whip");
      const note = $("#whip-note");
      note.value = "保留草稿 / round 2";
      note.dispatchEvent(new win.Event("input", { bubbles: true }));
      await refresh(() => click("[data-job-id=job-8]"));
      await until(() => $("#detail-title").textContent === host.state.jobs[8].title, "other job");
      assert(note.value === "", "draft leaked");
      await refresh(() => click("[data-job-id=job-4]"));
      await until(() => note.value === "保留草稿 / round 2" && $("#whip-box").style.display === "flex", "draft restored");
      return true;
    }
    case "sanitization": {
      await refresh(() => click("[data-job-id=job-0]"));
      await until(() => $("#detail-title").textContent === job.title, "select first job");
      const trusted = new Set(doc.querySelectorAll("script, svg, style"));
      const findings = new Set();
      const { probes, urls } = corpus();
      let checked = 0;
      function scan() {
        for (const node of doc.querySelectorAll("*")) {
          const attrs = Array.from(node.attributes, a => [a.name, a.value]);
          for (const issue of unsafeMarkup(node.localName, attrs, trusted.has(node))) findings.add(issue);
          checked++;
        }
      }
      function checkMarkdown(selector) {
        const rich = $(selector + " .md-body");
        assert(rich?.textContent.includes("MD-CANARY") && rich.querySelector("strong") &&
          rich.querySelector("pre code")?.textContent.trim() === probes[0], "Markdown literals " + selector);
        const links = rich.querySelectorAll("[href]");
        assert(links.length === 1 && links[0].getAttribute("href") === "https://example.invalid/ok" &&
          links[0].target === "_blank" && links[0].rel === "noopener noreferrer", "link policy " + selector);
      }
      await refresh(() => host.showUntrustedText());
      const target = host.state.jobs[0];
      await until(() => $("#detail-title").textContent === target.title, "untrusted text snapshot");
      assert($(".job-item").dataset.jobId === target.jobId && $(".job-title").textContent === target.title &&
        $(".job-item .board-role").textContent === target.agentName && $(".chip").dataset.model === target.model,
        "literal metadata");
      assert($("#quota-strip").querySelectorAll(".quota-fill").length === 1 &&
        $(".quota-fill").style.width === "75%", "numeric quota widths");
      click("#btn-update-open");
      click("[data-tab=events]");
      assert($("#tab-events").textContent.includes(probes[0]) && $("#live-text").textContent.includes(probes[1]) &&
        $("#detail-reroute").textContent.includes(probes[2]), "literal events, live preview and reroute");
      scan();
      await refresh(() => click("[data-tab=prompts]"));
      await until(() => $("#tab-prompts").textContent.includes(probes[1]), "literal prompts");
      assert($(".prompt-image-name").textContent === target.prompts[0].images[0].name &&
        count(".prompt-image-detail") === 2, "literal attachment name and filtered detail");
      scan();
      await refresh(() => click("[data-tab=response]"));
      await until(() => $("#tab-response").textContent.includes("MD-CANARY"), "Markdown responses");
      checkMarkdown("#tab-response");
      scan();
      click("[data-tab=diff]");
      assert($("#diff-content").textContent.includes(probes[0]) &&
        $(".file-pill").textContent.includes(probes[1]) && $("details.diff-file summary").textContent.includes(probes[2]) &&
        $("#git-untracked").textContent.includes(probes[3]) && $("#git-summary").textContent.includes(probes[4]), "literal diff");
      assert(count('.file-pill:disabled[data-uri=""]') === urls.length, "file URI allowlist");
      click(".file-pill:not(:disabled)");
      await until(() => host.log.some(m => m.method === "com.google.antigravity/toggle-aux-pane" &&
        m.params.uri === target.changedFiles[urls.length].fileUri), "allowed file");
      scan();
      target.status = "failed";
      target.errorDiagnostics = probes.join("\n");
      await refresh(() => click("#btn-refresh"));
      await until(() => !$("#error-diagnostics").hidden, "diagnostics visible");
      assert($("#diagnostics-text").textContent === target.errorDiagnostics, "literal diagnostics");
      scan();
      await refresh(() => click("#view-board"));
      assert($("#board-pins [data-pin-key]").dataset.pinKey === host.state.boards[0].pins[0].key, "literal pin key");
      checkMarkdown("#board-messages");
      assert(!host.log.some(m => m.method === "ui/open-link"), "release URL allowlist");
      scan();
      return { checked, findings: [...findings] };
    }
    default: throw Error("Unknown phase " + phase);
  }
}

async function runChecks(cdp, url, report) {
  const { send, evaluate } = cdp;
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.navigate", { url });
  const deadline = Date.now() + 12_000;
  while (true) {
    if (Date.now() > deadline) throw Error("Host or monitor page did not load");
    try {
      if (await evaluate('!!window.mock && document.getElementById("app-frame")?.contentDocument?.getElementById("app") != null')) break;
    } catch (error) {
      if (!/context.*destroyed|Cannot find context/i.test(error.message)) throw error;
    }
    await delay(100);
  }
  async function phase(name) {
    report.phase = name;
    const expression = `(() => { ${unsafeMarkup} \nreturn (${browserPhase})(${JSON.stringify(name)}); })()`;
    return evaluate(expression, name === "benchmark" ? 40_000 : 15_000);
  }
  report.handshake = await phase("initialize");
  report.overflow = evaluateOverflow(await phase("overflow"), report.strictOverflow);
  const viewFrameMs = await phase("views");
  report.benchmark = await cdp.benchmark(() => phase("benchmark"), () => phase("flush"));
  report.benchmark.viewFrameMs = viewFrameMs;
  report.flows = await phase("flows");
  async function key(key, code) {
    for (const type of ["rawKeyDown", "keyUp"]) {
      await send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code });
    }
  }
  await key("ArrowDown", 40);
  await phase("arrow");
  await key("Enter", 13);
  await phase("enter");
  await key("ArrowDown", 40);
  await phase("escape");
  await key("Escape", 27);
  report.flows.whipDraft = await phase("draft");
  report.flows.keyboard = ["ArrowDown", "Enter", "Escape"];
  report.xss = evaluateSanitization(await phase("sanitization"));
  if (!report.overflow.passed) report.errors.push("Viewport audit failed");
  if (!report.xss.passed) report.errors.push("DOM sanitization audit failed");
  report.phase = "complete";
}

async function main() {
  const report = { passed: false, phase: "startup", errors: [] };
  let server, profile, browser, socket, cdp, exited;
  let stderr = "";
  const controller = new AbortController();
  const interrupt = () => controller.abort(Error("Interrupted"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    const { values } = parseArgs({ options: {
      html: { type: "string", default: fileURLToPath(new URL("../dist/monitor.html", import.meta.url)) },
      "strict-overflow": { type: "boolean", default: false },
    } });
    report.strictOverflow = values["strict-overflow"];
    report.html = resolve(values.html);
    const html = await readFile(report.html);
    report.browser = await findBrowser();
    server = serve(html);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${server.address().port}/host.html?width=600`;
    profile = await mkdtemp(join(tmpdir(), "monitor-cdp-"));
    browser = spawn(report.browser, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
      "--disable-background-networking", "--disable-extensions", "--disable-sync",
      "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${profile}`, "about:blank",
    ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    browser.stderr.on("data", data => { stderr = (stderr + data).slice(-2000); });
    browser.on("error", error => controller.abort(error));
    exited = new Promise(resolve => browser.once("close", resolve));
    socket = await pageSocket(profile, browser, controller.signal);
    await once(socket, "open", { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) });
    cdp = connect(socket, controller.signal, report.errors);
    report.version = (await cdp.send("Browser.getVersion")).product;
    await runChecks(cdp, url, report);
  } catch (error) {
    report.errors.push(error.message);
    if (stderr && (!cdp || report.phase === "startup")) report.browserStderr = stderr;
  } finally {
    if (cdp) await cdp.send("Browser.close", {}, 1500).catch(() => {});
    socket?.close();
    if (browser) {
      await Promise.race([exited, delay(1800, null, { ref: false })]);
      if (browser.pid && browser.exitCode === null && !browser.signalCode) {
        browser.kill("SIGKILL");
        await Promise.race([exited, delay(2000, null, { ref: false })]);
      }
    }
    if (server) { server.close(); server.closeAllConnections(); }
    if (profile) {
      try { await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }); }
      catch (error) { report.errors.push(`Profile cleanup failed: ${error.message}`); }
    }
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
  report.passed = report.phase === "complete" && report.errors.length === 0;
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.passed ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
