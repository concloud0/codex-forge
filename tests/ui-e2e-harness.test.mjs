import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { Script } from "node:vm";
import { mount } from "./ui-harness.mjs";
import { readFileSync } from "node:fs";
import {
  advanceStream, callTool, createScenario, evaluateOverflow, evaluateSanitization, evaluateXss,
  hostHtml, pollPaintUs, routeMessage, snapshot, toolNotifications, unsafeMarkup, updateSettings,
} from "../scripts/e2e-ui-browser.mjs";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const init = {
  protocolVersion: "2026-01-26", appCapabilities: {},
  appInfo: { name: "codex-forge-monitor", version },
};
const notification = (method, params = {}) => ({ jsonrpc: "2.0", method, params });
const request = (method, params, id = 0) => ({ ...notification(method, params), id });
const initialized = notification("ui/notifications/initialized");

function assertHistory(history, counts) {
  const { clearSignature, ...actual } = history;
  assert.match(clearSignature, /^mock-[0-9a-f]+$/);
  assert.deepEqual(actual, counts);
}

test("JSON-RPC requires initialize followed by initialized before routing tools", () => {
  const host = { state: createScenario(), log: [], ready: false };
  const post = request("tools/call", { name: "app_board_post", arguments: { session_id: "B", body: "note" } });
  assert.equal(routeMessage(host, null), undefined);
  assert.equal(routeMessage(host, { ...post, jsonrpc: "1.0" }), undefined);
  assert.equal(routeMessage(host, { jsonrpc: "2.0", id: 1, result: {} }), undefined);
  assert.equal(host.log.length, 0);
  assert.equal(routeMessage(host, initialized), undefined);
  assert.equal(host.ready, false);
  assert.equal(routeMessage(host, post).error.code, -32002);
  const hello = routeMessage(host, request("ui/initialize", init, "init"));
  assert.equal(hello.jsonrpc, "2.0");
  assert.equal(hello.id, "init");
  assert.equal(hello.result.protocolVersion, init.protocolVersion);
  assert.equal(host.version, init.protocolVersion);
  assert.deepEqual(hello.result.hostContext, { theme: "light", displayMode: "inline" });
  assert.deepEqual(hello.result.hostCapabilities, {
    serverTools: {}, message: { text: {} }, updateModelContext: { text: {} }, openLinks: {},
  });
  assert.equal(host.ready, false);
  assert.equal(routeMessage(host, post).error.code, -32002);
  assert.equal(routeMessage(host, initialized), undefined);
  assert.equal(host.ready, true);
  // A notification with no request id must never perform a tool mutation.
  assert.equal(routeMessage(host, notification(post.method, post.params)), undefined);
  assert.equal(host.state.boards[1].messages.length, 1);
  const result = routeMessage(host, post);
  assert.equal(result.id, 0);
  assert.equal(result.result.isError, false);
  assert.equal(host.state.boards[1].messages.length, 2);
  assert.equal(host.state.boards[1].messages.at(-1).body, "note");
});

test("malformed RPC params, unknown methods and unknown tools have distinct results", () => {
  const host = { state: createScenario(), log: [], ready: false };
  for (const params of [null, {}, { ...init, appInfo: {} }, { ...init, appInfo: { name: 3 } },
    { ...init, appCapabilities: [] }, { ...init, protocolVersion: 1 }, { ...init, protocolVersion: "" }]) {
    assert.equal(routeMessage(host, request("ui/initialize", params)).error.code, -32602);
  }
  assert.equal(host.version, undefined);
  routeMessage(host, request("ui/initialize", init));
  routeMessage(host, initialized);
  for (const params of [null, {}, { name: 5 }, { name: "" },
    ...[null, false, "args", []].map(args => ({ name: "app_get_snapshot", arguments: args }))]) {
    const failure = routeMessage(host, request("tools/call", params, "bad"));
    assert.equal(failure.id, "bad");
    assert.equal(failure.error.code, -32602);
  }
  assert.equal(routeMessage(host, request("ui/unknown")).error.code, -32601);
  const unknown = routeMessage(host, request("tools/call", { name: "app_unknown" }));
  assert.equal(unknown.result.isError, true);
  assert.match(unknown.result.content[0].text, /Unknown tool/);
  const read = routeMessage(host, request("tools/call", { name: "app_get_snapshot" }));
  assert.equal(read.result.structuredContent.activeSessionId, "A");
  for (const method of ["ui/message", "ui/open-link", "ui/update-model-context", "com.google.antigravity/toggle-aux-pane"]) {
    const params = { content: [{ type: "text", text: "layout" }] };
    assert.deepEqual(routeMessage(host, request(method, params)).result, { isError: false });
    assert.deepEqual(host.log.at(-1), { method, params });
  }
});

test("All History copies a foreign rework prompt as plain text without sendMessage", async t => {
  const state = createScenario({ protocol: true });
  const { $, calls } = await mount(t, { toolHandler: (name, args) => callTool(state, name, args) });
  $("[data-scope=all]").click();
  await flush();
  $("[data-job-id=job-2]").click();
  await flush();
  $("#btn-toggle-whip").click();
  const draft = "检查 <b>原文</b>";
  $("#whip-note").input(draft);
  for (let i = 1; i <= 2; i++) {
    $("#btn-send-whip").click();
    await flush();
    assert.equal(calls("sendMessage").length, 0);
    assert.equal(calls("writeText").length, i);
    assert.match(calls("writeText").at(-1), /job_id=job-2 .*expected_whip_count=0.*检查 <b>原文<\/b>$/);
    assert.equal($("#whip-note").value, draft);
    assert.equal($("#whip-box").querySelector("b"), null);
  }
});

test("tool-input precedes a detached tool-result with session summaries and on-demand turns", () => {
  const state = createScenario();
  const [input, output] = toolNotifications(state);
  assert.deepEqual(input, notification("ui/notifications/tool-input", { arguments: { session_id: "A" } }));
  assert.equal(output.jsonrpc, "2.0");
  assert.equal(output.method, "ui/notifications/tool-result");
  assert.equal(output.params.isError, false);
  const initial = output.params.structuredContent;
  assert.deepEqual(initial.counts, { session: 10, all: 40, running: 2, needsCleanup: 0, failed: 0 });
  assertHistory(initial.history, { running: 2, clearable: 8, blockedByWorktree: 0 });
  assert.equal(initial.jobs.length, 10);
  assert.ok(initial.jobs.every(job => job.sessionId === "A"));
  assert.equal(initial.board.messages.length, 300);
  assert.equal(initial.sessions[0].pinCount, 20);
  assert.equal(initial.selectedJob.events.length, 200);
  assert.ok(!("prompts" in initial.selectedJob) && !("responses" in initial.selectedJob));
  const all = snapshot(state, { scope: "all", include_prompts: true, job_id: "job-1" });
  assertHistory(all.history, { running: 0, clearable: 0, blockedByWorktree: 0 });
  assert.equal(all.jobs.length, 40);
  for (const key of ["events", "prompts", "responses", "diffText", "changedFiles"]) {
    assert.ok(all.jobs.every(job => !(key in job)), key);
  }
  // All History lists B, but the detail still belongs to A until the sidebar rebinds.
  assert.equal(all.selectedJob.jobId, "job-0");
  assert.equal(all.selectedJob.prompts.length, 20);
  assert.ok(!("responses" in all.selectedJob));
  const other = snapshot(state, { scope: "all", session_id: "B", job_id: "job-1" });
  assert.equal(other.selectedJob.jobId, "job-1");
  assert.equal(other.board.sessionId, "B");
  assert.equal(snapshot(state, { session_id: "missing" }).selectedJob, null);
  state.settings.revision++;
  state.jobs[0].events[0].text = "later";
  assert.equal(initial.settings.revision, 1);
  assert.equal(initial.selectedJob.events[0].text, "事件 0/0");
});

test("CDP filters the full authorized scope before slicing and leaves signed history independent of filters", () => {
  const state = createScenario();
  const original = state.jobs[0];
  state.jobs.push({ ...state.jobs[4], jobId: "off-window", worktreePath: "/tmp/wt", status: "aborted" });
  const request = filter => callTool(state, "app_get_snapshot", { scope: "all", session_id: "A", filter }).structuredContent;
  const all = request("all");
  assert.equal(all.jobs.length, 40);
  assert.equal(all.filteredTotal, 41);
  assert.deepEqual(all.counts, { session: 11, all: 41, running: 8, needsCleanup: 1, failed: 1 });
  assert.equal(all.selectedJob.livePreview.text, original.livePreview.text);
  assert.equal(all.selectedJob.tokenUsage.cacheHitRate, 0.8);
  assert.deepEqual(all.memoriesPolicy, { disabled: true, source: "default" });
  for (const filter of ["needs_cleanup", "failed"]) {
    const snap = request(filter);
    assert.equal(snap.filter, filter);
    assert.equal(snap.filteredTotal, 1);
    assert.deepEqual(snap.counts, all.counts);
    assert.deepEqual(snap.history, all.history);
    assert.equal(snap.selectedJob.jobId, "off-window");
    assert.deepEqual(snap.jobs.map(j => j.jobId), ["off-window"]);
  }
  assert.equal(request("running").filteredTotal, 8);
});

test("stream markers accumulate in responses and replace the event, diff and board tails", () => {
  const state = createScenario();
  const before = snapshot(state);
  const first = advanceStream(state);
  const last = advanceStream(state);
  const { board, selectedJob } = snapshot(state, { include_responses: true });
  assert.deepEqual([first, last, state.tick], ["delta-1#", "delta-2#", 2]);
  assert.equal(selectedJob.responses.length, 20);
  assert.ok(!("prompts" in selectedJob));
  assert.ok(selectedJob.responses.at(-1).text.endsWith(first + "\n\n" + last));
  assert.equal(selectedJob.events.at(-1).text, last);
  assert.equal(selectedJob.diffText, before.selectedJob.diffText + " " + last);
  assert.equal(board.messages.length, 300);
  assert.equal(board.messages.at(-1).body, "中文增量 " + last);
  assert.equal(board.seq, before.board.seq + 2);
  assert.equal(state.boards[1].seq, before.board.seq);
});

test("board tools return text, advance seq and confine posts and pin replacements to one session", () => {
  const state = createScenario();
  const [a, b] = state.boards;
  const before = structuredClone(a);
  function write(name, args = {}) {
    const seq = b.seq;
    assert.equal(callTool(state, name, { ...args, session_id: "missing" }).isError, true);
    const reply = callTool(state, name, { ...args, session_id: "B" });
    assert.equal(reply.isError, false);
    assert.equal(reply.content[0].type, "text");
    assert.ok(reply.content[0].text);
    assert.equal(reply.structuredContent, undefined);
    assert.equal(b.seq, seq + 1);
  }
  write("app_board_post", { body: "默认" });
  assert.equal(b.messages.at(-1).to, "all");
  assert.equal(b.messages.at(-1).type, "note");
  write("app_board_post", { body: "布局", type: "question", to: "reviewer" });
  const post = b.messages.at(-1);
  assert.deepEqual([post.body, post.type, post.to, post.from], ["布局", "question", "reviewer", "user"]);
  assert.notEqual(b.messages.at(-2).id, post.id);
  const pin = { key: "layout", title: "width", content: "320px" };
  write("app_board_pin", pin);
  write("app_board_pin", { ...pin, content: "420px" });
  assert.deepEqual(b.pins, [{ ...pin, content: "420px", updatedBy: "user" }]);
  write("app_board_pin", { ...pin, key: "other" });
  write("app_board_unpin", { key: pin.key });
  assert.deepEqual(b.pins.map(p => p.key), ["other"]);
  write("app_board_clear");
  assert.deepEqual([b.messages, b.pins], [[], []]);
  assert.deepEqual(a, before);
});

test("settings revisions control dragon context and stale acknowledgements", () => {
  const state = createScenario();
  const initial = { ...state.settings };
  const updated = callTool(state, "app_update_settings", {
    expected_revision: initial.revision, expected_write_id: initial.writeId,
    model: "small", service_tier: "fast", reasoning_effort: "low", dragon_speak_level: "L2",
    cache_keep_alive: true, render_markdown: false, revision: 900, unrelated: "ignore",
  }).structuredContent;
  assert.deepEqual(updated.settings, {
    ...initial, model: "small", serviceTier: "fast", reasoningEffort: "low", dragonSpeakLevel: "L2",
    cacheKeepAlive: true, renderMarkdown: false, revision: initial.revision + 1, writeId: "write-1",
  });
  assert.equal(updated.dragonSpeakContextText, "Level L2");
  for (const [level, revision, stale] of [["L1", 2, true], ["L2", 1, true], ["L2", 2, false], ["L2", undefined, false]]) {
    const ack = callTool(state, "app_ack_dragon_context", { level, revision, write_id: "write-1" });
    assert.equal(ack.content[0].text, stale ? "stale" : "ok");
    assert.deepEqual(ack.structuredContent, {
      level: "L2", revision: 2, writeId: "write-1", stale, synced: !stale, ...(stale ? { contextText: "Level L2" } : {}),
    });
  }
  assert.equal(callTool(state, "app_ack_dragon_context", { level: "L2", revision: 2, write_id: initial.writeId }).structuredContent.stale, true);
  const next = callTool(state, "app_update_settings", { max_wait_seconds: 30, expected_revision: 2, expected_write_id: "write-1" }).structuredContent;
  assert.equal(next.settings.revision, 3);
  assert.equal(next.settings.maxWaitSeconds, 30);
  assert.equal(next.dragonSpeakContextText, undefined);
  assert.equal(updated.settings.revision, 2);
});

test("snapshot, quota, engine and update tools preserve binding and dismiss only the matching version", () => {
  const state = createScenario();
  const args = { session_id: "C", selected_job_id: "job-6" };
  state.update = { status: "update_available", availableUpdate: { version: "2" } };
  for (const name of ["app_get_snapshot", "app_refresh_quota", "app_control_engine"]) {
    const reply = callTool(state, name, args);
    assert.equal(reply.isError, false);
    const snap = reply.structuredContent;
    assert.equal(snap.selectedJob.jobId, "job-6");
    assert.equal(snap.board.sessionId, "C");
    assert.deepEqual(snap.quota, state.quota);
    assert.deepEqual(snap.engine, { state: "ready", runningJobs: 8 });
  }
  const dismiss = version => callTool(state, "app_dismiss_update", { ...args, version }).structuredContent.update;
  assert.equal(dismiss("1").availableUpdate.version, "2");
  assert.equal(dismiss().availableUpdate.version, "2");
  assert.equal(dismiss("2").availableUpdate, null);
  assert.equal(state.update.availableUpdate, null);
});

test("abort rejects stale rounds and only stops the matching running job once", () => {
  const state = createScenario();
  const abort = (whip_count, job_id = "job-0") => callTool(state, "app_abort_job", { job_id, whip_count });
  assert.equal(abort(19, "missing").isError, true);
  assert.equal(abort(18).isError, true);
  assert.equal(state.jobs[0].status, "running");
  const stopped = abort(19).structuredContent;
  assert.equal(stopped.selectedJob.status, "aborted");
  assert.equal(stopped.selectedJob.finishedAt, state.jobs[0].updatedAt);
  assert.equal(stopped.engine.runningJobs, 7);
  assertHistory(stopped.history, { running: 1, blockedByWorktree: 0, clearable: 9 });
  assert.equal(abort(19).isError, true);
});

test("a completed worktree must be cleaned before deletion, running jobs stay intact", () => {
  const state = createScenario();
  const cleanup = job_id => callTool(state, "app_cleanup_worktree", { job_id });
  const remove = job_id => callTool(state, "app_delete_job", { job_id });
  state.jobs[0].workspace.kind = state.jobs[4].workspace.kind = "worktree";
  for (const id of ["missing", "job-0"]) {
    assert.equal(remove(id).isError, true);
    assert.equal(cleanup(id).isError, true);
  }
  assert.equal(cleanup("job-8").isError, true);
  assert.equal(remove("job-4").isError, true);
  assertHistory(snapshot(state).history, { running: 2, blockedByWorktree: 1, clearable: 7 });
  const cleaned = cleanup("job-4").structuredContent;
  assert.deepEqual(cleaned.cleanup, {
    jobId: "job-4", code: "OK", ok: true, message: "Cleaned", requiresForce: false,
  });
  assert.equal(cleaned.selectedJob.workspace.kind, "cleaned");
  assert.equal(cleaned.history.blockedByWorktree, 0);
  assert.equal(cleanup("job-4").isError, true);
  assert.equal(remove("job-4").structuredContent.counts.all, 39);
  assert.equal(remove("job-4").isError, true);
  assert.ok(!state.jobs.some(job => job.jobId === "job-4"));
  assert.equal(state.jobs[0].workspace.kind, "worktree");
});

test("session clear and signed All History retain every protected job and return only cleared IDs", () => {
  const state = createScenario();
  state.jobs[1].workspace.kind = "worktree";
  state.jobs[4].workspace.kind = "worktree";
  const retained = state.jobs.filter(j => j.status === "running" || j.workspace.kind === "worktree");
  const outside = state.jobs.filter(j => j.sessionId !== "B");
  const scope = { scope: "session", session_id: "B" };
  const local = callTool(state, "app_clear_history", {
    ...scope, expected_signature: snapshot(state, scope).history.clearSignature,
  }).structuredContent;
  assert.deepEqual(local.counts, { session: 3, all: 33, running: 2, needsCleanup: 0, failed: 0 });
  assertHistory(local.history, { running: 2, blockedByWorktree: 1, clearable: 0 });
  assert.deepEqual(local.clearedJobIds, ["job-9", "job-13", "job-17", "job-21", "job-29", "job-33", "job-37"]);
  assert.deepEqual(state.jobs.filter(j => j.sessionId !== "B"), outside);
  const bound = state.jobs.slice();
  const all = callTool(state, "app_clear_history", { scope: "all", session_id: "B" }).structuredContent;
  assertHistory(all.history, { running: 0, blockedByWorktree: 0, clearable: 0 });
  assert.deepEqual(all.clearedJobIds, []);
  assert.deepEqual(state.jobs, bound);
  assert.deepEqual(state.jobs.filter(j => j.status === "running" || j.workspace.kind === "worktree"), retained);
  assert.equal(state.jobs.filter(j => j.status === "running").length, 8);
  assert.equal(state.jobs.filter(j => j.workspace.kind === "worktree").length, 2);
  assert.equal(state.boards[0].messages.length, 300);
});

test("CDP X18/X19 rejects both stale CAS fields, binds the complete patch and consumes each challenge once", () => {
  const state = createScenario();
  state.settings.revision = 0;
  const original = structuredClone(state.settings);
  const patch = {
    scope: "session", session_id: "A", expected_revision: 0, expected_write_id: "initial",
    model: "new", sandbox: "danger-full-access", cache_keep_alive: true,
  };
  const save = overrides => callTool(state, "app_update_settings", { ...patch, ...overrides });
  const reject = (args, code) => {
    const reply = save(args);
    assert.equal(reply.isError, true);
    assert.equal(reply.structuredContent.code, code);
    assert.deepEqual(reply.structuredContent.settings, original);
    assert.deepEqual(state.settings, original);
    return reply.structuredContent;
  };
  reject({ expected_revision: 1 }, "REVISION_CONFLICT");
  reject({ expected_write_id: "old" }, "REVISION_CONFLICT");
  for (const change of [{ model: "changed" }, { cache_keep_alive: false }, { session_id: "B" }]) {
    const challenge = reject({}, "DANGER_CONFIRMATION_REQUIRED");
    assert.equal(challenge.requiresDangerConfirmation, true);
    assert.ok(challenge.dangerConfirmation);
    const use = { danger_confirmation: challenge.dangerConfirmation };
    reject({ ...use, ...change }, "STALE_CONFIRMATION");
    reject(use, "STALE_CONFIRMATION");
  }
  const expiring = updateSettings(state, patch, 1000);
  assert.equal(updateSettings(state, { ...patch, danger_confirmation: expiring.dangerConfirmation }, 61_000).code,
    "STALE_CONFIRMATION");
  const ticket = reject({}, "DANGER_CONFIRMATION_REQUIRED");
  const approved = { danger_confirmation: ticket.dangerConfirmation };
  const success = save(approved);
  assert.equal(success.isError, false);
  assert.deepEqual(success.structuredContent.settings, {
    ...original, model: "new", sandbox: "danger-full-access", cacheKeepAlive: true, revision: 1, writeId: "write-1",
  });
  state.settings = structuredClone(original);
  reject(approved, "STALE_CONFIRMATION");
});

test("CDP X19 scope is a view preference outside the server's challenge binding", () => {
  const state = createScenario();
  const patch = {
    session_id: "A", expected_revision: state.settings.revision, expected_write_id: state.settings.writeId,
    sandbox: "danger-full-access", model: "approved",
  };
  const challenge = updateSettings(state, { ...patch, scope: "session" }, 1000);
  assert.equal(challenge.code, "DANGER_CONFIRMATION_REQUIRED");
  const confirmed = { ...patch, scope: "all", danger_confirmation: challenge.dangerConfirmation };
  assert.deepEqual(updateSettings(state, confirmed, 1001), {});
  assert.equal(state.settings.sandbox, patch.sandbox);
  assert.equal(state.settings.model, patch.model);
  assert.equal(state.dangerTickets.size, 0);
});

test("CDP X20 signs the 43rd job, ignores bound job churn, and rejects a hidden swap at equal count", () => {
  const state = createScenario({ protocol: true });
  const scope = { scope: "all", session_id: "B" };
  const before = snapshot(state, scope);
  assert.equal(before.jobs.length, 40);
  assert.equal(before.counts.all, 44);
  assertHistory(before.history, { running: 1, clearable: 2, blockedByWorktree: 1 });
  assert.equal(state.jobs[42].jobId, "loose-hidden");
  state.jobs[1].whipCount++;
  assert.deepEqual(snapshot(state, scope).history, before.history);
  state.jobs[1].whipCount--;
  state.jobs[42].whipCount++;
  assert.notEqual(snapshot(state, scope).history.clearSignature, before.history.clearSignature);
  state.jobs[42].whipCount--;
  state.jobs[42].jobId = "replacement";
  const clear = expected_signature => callTool(state, "app_clear_history", { ...scope, expected_signature });
  const reply = clear(before.history.clearSignature);
  assert.equal(reply.isError, true);
  assert.equal(reply.structuredContent.code, "HISTORY_CONFLICT");
  assert.equal(state.jobs.length, 44);
  assert.deepEqual(reply.structuredContent.jobs, before.jobs);
  assert.equal(reply.structuredContent.history.clearable, 2);
  assert.notEqual(reply.structuredContent.history.clearSignature, before.history.clearSignature);
  const retained = state.jobs.filter(j => j.sessionId || j.worktreePath || j.status === "running");
  const cleared = clear(reply.structuredContent.history.clearSignature);
  assert.equal(cleared.isError, false);
  assert.deepEqual(cleared.structuredContent.clearedJobIds, ["loose-visible", "replacement"]);
  assert.deepEqual(state.jobs, retained);
  assertHistory(cleared.structuredContent.history, { running: 1, clearable: 0, blockedByWorktree: 1 });
});

test("CDP board deduplicates request_id per session including retries after response loss", () => {
  const state = createScenario();
  const post = (session_id, extra) => callTool(state, "app_board_post", {
    session_id, body: "unchanged", request_id: "request-1", ...extra,
  });
  const seq = state.boards[0].seq;
  assert.equal(post("A").isError, false);
  const after = structuredClone(state.boards[0]);
  assert.equal(after.seq, seq + 1);
  assert.equal(after.messages.length, 300);
  assert.equal(after.messages[0].id, "msg-1");
  assert.equal(after.messages.at(-1).requestId, "request-1");
  // Simulate reopening a retained board in a fresh host process.
  const reopened = createScenario();
  reopened.boards[0] = structuredClone(after);
  assert.equal(callTool(reopened, "app_board_post", {
    session_id: "A", request_id: "request-1", body: "unchanged",
  }).isError, false);
  assert.deepEqual(reopened.boards[0], after);
  assert.equal(post("A").isError, false);
  for (const change of [{ body: "changed" }, { to: "backend" }, { type: "question" }]) {
    assert.equal(post("A", change).isError, true);
  }
  assert.deepEqual(state.boards[0], after);
  assert.equal(post("B").isError, false);
  assert.equal(state.boards[1].messages.length, 2);
  assert.equal(callTool(state, "app_board_clear", { session_id: "B" }).isError, false);
  assert.equal(post("B", { body: "after clear" }).isError, false);
  assert.equal(state.boards[1].messages.length, 1);
  assert.equal(state.boards[1].messages[0].body, "after clear");
  for (let i = 0; i < 300; i++) {
    assert.equal(post("A", { request_id: "extra-" + i }).isError, false);
    assert.equal(state.boards[0].messages.length, 300);
  }
  assert.equal(state.boards[0].messages[0].requestId, "extra-0");
  assert.equal(post("A", { body: "after eviction" }).isError, false);
  assert.equal(state.boards[0].messages.length, 300);
  assert.equal(state.boards[0].messages.at(-1).body, "after eviction");
  assert.equal(state.boards[0].seq, seq + 302);
});

test("CDP worktree termination errors keep cleanup BUSY even for forced requests until resolved", () => {
  const state = createScenario();
  const job = state.jobs[4];
  job.workspace.kind = "worktree";
  job.worktreePath = "/wt";
  job.worktreeTerminationError = "git timeout";
  const args = { session_id: "A", job_id: job.jobId };
  const before = structuredClone(job);
  const assertBusy = snap => {
    for (const item of [snap.selectedJob, snap.jobs.find(j => j.jobId === job.jobId)]) {
      assert.equal(item.worktreeTerminationError, "git timeout");
      assert.equal(item.cleanupBusy, true);
      assert.equal(item.canCleanupWorktree, false);
    }
  };
  assertBusy(snapshot(state, args));
  for (const force of [false, true]) {
    const reply = callTool(state, "app_cleanup_worktree", { ...args, force });
    assert.equal(reply.isError, true);
    assertBusy(reply.structuredContent);
    const cleanup = reply.structuredContent.cleanup;
    assert.equal(cleanup.jobId, job.jobId);
    assert.equal(cleanup.ok, false);
    assert.equal(cleanup.requiresForce, false);
    assert.equal(cleanup.code, "BUSY");
    assert.match(cleanup.message, /git timeout/);
    assert.deepEqual(job, before);
  }
  delete job.worktreeTerminationError;
  const ready = snapshot(state, args).selectedJob;
  assert.equal(ready.cleanupBusy, false);
  assert.equal(ready.canCleanupWorktree, true);
  const done = callTool(state, "app_cleanup_worktree", args);
  assert.equal(done.isError, false);
  assert.equal(done.structuredContent.cleanup.code, "OK");
  assert.equal(done.structuredContent.selectedJob.canCleanupWorktree, false);
  assert.equal(job.workspace.kind, "cleaned");
});

function layouts() {
  return [320, 420].flatMap(width => ["jobs", "events", "settings", "diff", "board", "response", "prompts",
    "running", "needs_cleanup", "failed", "empty", "whip"].map(view => ({
    view, width, innerWidth: width, clientWidth: width - 15,
    scrollWidth: width - 15, bodyScrollWidth: width - 15, offenders: [],
  })));
}

test("poll Paint timing uses only the marked renderer thread and counts nested work once", () => {
  const paint = { name: "Paint", pid: 2, tid: 5 };
  const trace = [
    { ...paint, ts: 10, dur: 20 },
    { ...paint, name: "ui-poll-3-start", ts: 100 },
    { ...paint, ts: 110, ph: "B" },
    { ...paint, ts: 120, ph: "X", dur: 25 },
    { ...paint, ts: 150, ph: "E" },
    { ...paint, ts: 160, pid: 3, dur: 100 },
    { ...paint, ts: 180, tid: 6, dur: 90 },
    { ...paint, ts: 230, ph: "X", dur: 35 },
    { ...paint, name: "ui-poll-3-end", ts: 300 },
    { ...paint, ts: 310, dur: 50 },
  ];
  assert.equal(pollPaintUs(trace, 3), 75);
  assert.throws(() => pollPaintUs(trace, 4), /trace marks/);
  assert.throws(() => pollPaintUs(trace.slice(0, -2), 3), /trace marks/);
});

test("overflow evaluation requires both widths, all tabs and all job filters in either mode", () => {
  const rows = layouts();
  for (const strict of [false, true]) {
    const clean = evaluateOverflow(rows, strict);
    assert.equal(clean.strict, strict);
    assert.equal(clean.passed, true);
    assert.equal(clean.cases.length, 24);
    assert.ok(clean.cases.every(row => !row.overflow));
    assert.equal(evaluateOverflow([], strict).passed, false);
    assert.equal(evaluateOverflow(rows.filter(row => row.width === 320), strict).passed, false);
    assert.equal(evaluateOverflow([...rows.slice(1), rows[1]], strict).passed, false);
    for (const invalid of [{ innerWidth: 600 }, { clientWidth: 0 }, { scrollWidth: 1 }, { scrollWidth: NaN }]) {
      assert.equal(evaluateOverflow([{ ...rows[0], ...invalid }, ...rows.slice(1)], strict).passed, false);
    }
  }
});

test("page width, body width and visible offenders independently fail strict overflow", () => {
  for (const issue of [{ scrollWidth: 306 }, { bodyScrollWidth: 306 },
    { offenders: [{ element: ".file-pill", left: -5, right: 305 }] }]) {
    const rows = layouts();
    Object.assign(rows[2], issue);
    const report = evaluateOverflow(rows);
    assert.equal(report.passed, true);
    assert.equal(report.strict, false);
    assert.deepEqual(report.cases.filter(row => row.overflow), [{ ...rows[2], overflow: true }]);
    assert.equal(evaluateOverflow(rows, true).passed, false);
    assert.equal(rows[2].overflow, undefined);
  }
});

test("DOM policy allows existing icons, Markdown links and file buttons in their own URI contexts", () => {
  const icon = [["aria-hidden", "true"], ["viewBox", "0 0 10 10"]];
  assert.deepEqual(unsafeMarkup("svg", icon, true), []);
  assert.deepEqual(unsafeMarkup("svg", icon), ["svg"]);
  assert.deepEqual(unsafeMarkup("svg", [["onload", ""]], true), ["svg[onload]"]);
  for (const tag of ["script", "style"]) assert.deepEqual(unsafeMarkup(tag, [], true), []);
  for (const href of ["https://example.invalid/ok", "HTTP://example.invalid", "mailto:qa@example.invalid"]) {
    assert.deepEqual(unsafeMarkup("a", [["href", href], ["target", "_blank"], ["rel", "noopener noreferrer"]]), []);
  }
  for (const uri of ["file:///project/src/file.ts", ""]) {
    assert.deepEqual(unsafeMarkup("button", [["data-uri", uri]]), []);
  }
  assert.deepEqual(unsafeMarkup("span", [["style", "width:75%"]]), []);
  assert.deepEqual(unsafeMarkup("a", [["href", "file:///project/file"]]), ["a[href]"]);
  for (const uri of ["FILE:///project/file", "https://example.invalid", "data:,", "/relative"]) {
    assert.deepEqual(unsafeMarkup("button", [["data-uri", uri]]), ["button[data-uri]"]);
  }
});

test("DOM policy reports disallowed tags, event attributes, inline URL styles and URI schemes", () => {
  for (const tag of ["SCRIPT", "iframe", "img", "object", "embed", "math", "base", "link", "style"]) {
    assert.deepEqual(unsafeMarkup(tag, []), [tag]);
  }
  for (const [attribute, value] of [
    ["onClick", ""], ["srcdoc", "literal"], ["style", "background:url(data:,)"],
    ["style", "width:expression()"], ["href", "javascript:"], ["xlink:href", "#local"],
    ["src", "data:,"], ["action", "/relative"], ["formaction", "//example.invalid"],
  ]) {
    assert.deepEqual(unsafeMarkup("div", [[attribute, value]]), ["div[" + attribute + "]"]);
  }
});

test("sanitization reports reject empty scans and cap reported findings without losing failure status", () => {
  const clean = { checked: 20, findings: [], executed: false };
  assert.deepEqual(evaluateXss(clean), { ...clean, passed: true });
  assert.equal(evaluateSanitization({ checked: 10, findings: [] }).passed, true);
  assert.equal(evaluateXss({ checked: 10, findings: [] }).passed, false);
  assert.equal(evaluateXss({ ...clean, checked: 0 }).passed, false);
  assert.equal(evaluateXss({ ...clean, executed: true }).passed, false);
  const findings = Array.from({ length: 14 }, (_, i) => "entry-" + i);
  const result = evaluateXss({ ...clean, findings });
  assert.equal(result.passed, false);
  assert.deepEqual(result.findings, findings.slice(0, 12));
  assert.equal(findings.length, 14);
});

test("hostHtml escapes embedded closing script tags and installs the local app-frame host offline", () => {
  const html = hostHtml();
  assert.match(html, /<iframe\b[^>]*\bid="app-frame"/);
  assert.equal(html.match(/<\/script/gi)?.length, 1);
  const code = /<script>([\s\S]+)<\/script>/.exec(html)[1];
  assert.ok(code.includes("<\\/script>"));
  assert.doesNotMatch(code, /<\/script/i);

  // Execute only the generated host with an in-memory frame. No HTTP server or browser.
  const sent = [];
  const contentWindow = { postMessage(message, origin) { sent.push({ message, origin }); } };
  const frame = { contentWindow };
  const location = { search: "?width=320", origin: "http://127.0.0.1:1234" };
  const document = { getElementById(id) { assert.equal(id, "app-frame"); return frame; } };
  const window = { addEventListener(type, handler) { assert.equal(type, "message"); this.receive = handler; } };
  const context = { window, document, location, URLSearchParams, structuredClone };
  new Script(code).runInNewContext(context);
  assert.equal(frame.width, 320);
  assert.equal(frame.src, "/monitor.html");
  assert.ok(context.corpus().probes[0].endsWith("</script>"));
  const hello = request("ui/initialize", init);
  window.receive({ data: hello, source: contentWindow, origin: "https://example.invalid" });
  window.receive({ data: hello, source: {}, origin: location.origin });
  assert.equal(sent.length, 0);
  window.receive({ data: hello, source: contentWindow, origin: location.origin });
  assert.equal(sent[0].message.result.protocolVersion, init.protocolVersion);
  window.receive({ data: initialized, source: contentWindow, origin: location.origin });
  assert.equal(window.mock.ready, true);
  window.mock.publish();
  assert.deepEqual(sent.slice(1).map(entry => entry.message.method),
    ["ui/notifications/tool-input", "ui/notifications/tool-result"]);
  assert.ok(sent.every(entry => entry.origin === location.origin));
  window.mock.state = context.createScenario({ protocol: true });
  const call = (name, args) => {
    const data = request("tools/call", { name, arguments: args }, sent.length);
    window.receive({ data, source: contentWindow, origin: location.origin });
    return sent.at(-1).message.result;
  };
  const args = { scope: "all", session_id: "A" };
  const patch = { ...args, sandbox: "danger-full-access", expected_revision: 1, expected_write_id: "initial" };
  const challenge = call("app_update_settings", patch);
  assert.equal(challenge.structuredContent.code, "DANGER_CONFIRMATION_REQUIRED");
  const done = call("app_update_settings", { ...patch, danger_confirmation: challenge.structuredContent.dangerConfirmation });
  assert.equal(done.structuredContent.settings.sandbox, "danger-full-access");
  assert.equal(call("app_ack_dragon_context", { level: "L0", write_id: "initial" }).structuredContent.stale, true);
  const expected_signature = done.structuredContent.history.clearSignature;
  assert.equal(expected_signature, snapshot(createScenario({ protocol: true }), args).history.clearSignature);
  assert.equal(call("app_clear_history", { ...args, expected_signature }).structuredContent.clearedJobIds.length, 2);
  const job = window.mock.state.jobs[4];
  job.workspace.kind = "worktree";
  job.worktreeTerminationError = "git timeout";
  const busy = call("app_cleanup_worktree", { ...args, job_id: job.jobId, force: true });
  assert.equal(busy.isError, true);
  assert.equal(busy.structuredContent.cleanup.code, "BUSY");
  assert.equal(busy.structuredContent.selectedJob.cleanupBusy, true);
  assert.equal(job.workspace.kind, "worktree");
  const post = { session_id: "A", body: "sent", request_id: "dedup" };
  const board = window.mock.state.boards[0];
  const seq = board.seq;
  assert.equal(call("app_board_post", post).isError, false);
  assert.equal(call("app_board_post", post).isError, false);
  assert.equal(board.messages.length, 300);
  assert.equal(board.seq, seq + 1);
  assert.equal(board.messages.filter(m => m.requestId === "dedup").length, 1);
  assert.equal(board.messages.at(-1).body, "sent");
});
