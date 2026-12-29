import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { gitEnvironment } from "../src/codex-runtime.mjs";
import { createJobStore } from "../src/job-store.mjs";
import { resolveGitExecutable } from "../src/git-exec.mjs";
import { createWorktreeCleanup } from "../src/worktree-cleanup.mjs";

const server = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
const conversation = "com.google.antigravity/conversationId";
const owner = `inst_${process.pid}_abcd`;

function job(jobId, sessionId, status = "completed") {
  return { jobId, sessionId, status, ownerInstanceId: status === "running" ? owner : undefined, whipCount: 0, title: jobId,
    lastResponse: `response-${jobId}`, events: [{ type: "done", text: `trace-${jobId}` }] };
}

async function fixture(t, jobs = []) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pr-b-")));
  const store = createJobStore({ dataDir: root, instanceId: owner });
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  // Snapshot polling should never start a Codex probe or an update check in these tests.
  store.saveCachedModels([{ id: "test", displayName: "Test", efforts: ["high"] }], "test");
  store.recordRateLimitsFailure({ cooldownMs: 3_600_000 });
  await fs.writeFile(store.JOBS_FILE, JSON.stringify(jobs));
  async function connect(nodeArgs = []) {
    const client = new Client({ name: "pr-b-test", version: "1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [...nodeArgs, server, "--data-dir", root],
      env: { ...process.env, CODEX_HOME: root, CODEX_FORGE_DISABLE_UPDATE_CHECK: "1" },
    }));
    return (name, args = {}, meta) => client.callTool({ name, arguments: args, _meta: meta });
  }
  return { root, store, connect };
}

// Advance just the server process clock without a production test hook or a real TTL delay.
function testClock(root) {
  const marker = path.join(root, "advance-clock");
  const clock = `import { existsSync } from "node:fs";
    const now = Date.now;
    Date.now = () => now() + (existsSync(${JSON.stringify(marker)}) ? 600000 : 0);`;
  return {
    nodeArgs: ["--import", "data:text/javascript," + encodeURIComponent(clock)],
    advance: () => fs.writeFile(marker, ""),
  };
}

function ok(result) {
  assert.ok(!result.isError, result.content[0].text);
  return result.structuredContent;
}

function denied(result, pattern = /未找到任务/) {
  assert.equal(result.isError, true, result.content[0].text);
  assert.match(result.content[0].text, pattern);
  return result.structuredContent;
}

function history(candidates, running = 0, blockedByWorktree = 0) {
  const clearSignature = createHash("sha256").update(JSON.stringify(candidates.toSorted())).digest("hex");
  return { clearable: candidates.length, running, blockedByWorktree, clearSignature };
}

test("BE-C02 All History lists all jobs but counts and clears only unscoped terminal records", async (t) => {
  const jobs = [job("done"), job("failed", undefined, "failed"), job("live", undefined, "running"),
    { ...job("linked"), worktreePath: "kept" }, job("alice", "a", "aborted"), job("bob", "b"),
    job("active", "a", "running"), { ...job("blocked", "b"), worktreePath: "also-kept" }];
  const { store, connect } = await fixture(t, jobs);
  const call = await connect();
  const args = { scope: "all", session_id: "a" };
  const snap = ok(await call("app_get_snapshot", args));
  assert.equal(snap.jobs.length, jobs.length);
  assert.deepEqual(snap.jobs.filter((j) => j.canDelete).map((j) => j.jobId), ["done", "failed", "alice"]);
  assert.equal(snap.selectedJob.jobId, "alice");
  assert.equal(snap.selectedJob.canDelete, true);
  assert.deepEqual(snap.history, history(["done:0", "failed:0"], 1, 1));
  const cleared = ok(await call("app_clear_history", args));
  assert.deepEqual(cleared.history, history([], 1, 1));
  ok(await call("app_clear_history", { scope: "all" }));
  assert.deepEqual(store.loadJobs().map((j) => j.jobId), jobs.slice(2).map((j) => j.jobId));
});

test("BE-C02 session history requires a binding and never prunes other sessions", async (t) => {
  const foreign = Array.from({ length: 51 }, (_, i) => job(`other-${i}`, "b"));
  const jobs = [job("mine", "a"), job("live", "a", "running"), { ...job("tree", "a"), worktreePath: "kept" },
    job("legacy"), ...foreign];
  const { store, connect } = await fixture(t, jobs);
  const call = await connect();
  const args = { scope: "session" };
  const unbound = ok(await call("app_clear_history", args));
  assert.deepEqual(unbound.history, history([]));
  assert.equal(store.loadJobs().length, jobs.length);
  const meta = { [conversation]: "a", sessionId: "transport" };
  const snap = ok(await call("app_get_snapshot", args, meta));
  assert.deepEqual(snap.history, history(["mine:0"], 1, 1));
  const result = ok(await call("app_clear_history", args, meta));
  assert.deepEqual(result.history, history([], 1, 1));
  assert.deepEqual(store.loadJobs().map((j) => j.jobId), jobs.slice(1).map((j) => j.jobId));
});

test("M1/M2 single delete in All History preserves all 51 foreign terminal jobs", async (t) => {
  const others = Array.from({ length: 51 }, (_, i) => job(`other-${i}`, "b"));
  const { store, connect } = await fixture(t, [job("mine", "a"), ...others]);
  const call = await connect();
  const args = { scope: "all", session_id: "a", job_id: "mine" };
  const snap = ok(await call("app_get_snapshot", args));
  assert.equal(snap.jobs[0].canDelete, snap.selectedJob.canDelete);
  assert.equal(snap.jobs[1].canDelete, false);
  assert.equal(snap.history.clearable, 0);
  const after = ok(await call("app_delete_job", args));
  assert.equal(after.activeSessionId, "a");
  assert.deepEqual(store.loadJobs().map((j) => j.jobId), others.map((j) => j.jobId));
});

for (const action of ["delete", "blocked delete", "clear", "clear conflict"]) {
  test(`M2 ${action} snapshot recovers stale runners without pruning foreign history`, async (t) => {
    const others = Array.from({ length: 51 }, (_, i) => job(`other-${i}`, "b"));
    const mine = job("mine", "a");
    if (action === "blocked delete") mine.worktreePath = "retained";
    const { root, store, connect } = await fixture(t, [mine, ...others]);
    // Make a dead runner visible at lock release. Force reconciliation due
    // in the response, independently of startup recovery and the polling timer.
    const marker = path.join(root, "recover");
    const hook = `import fs from "node:fs";
      const remove = fs.rmSync, now = Date.now;
      fs.rmSync = (file, options) => {
        remove(file, options);
        const marker = ${JSON.stringify(marker)};
        if (file !== ${JSON.stringify(store.JOBS_LOCK)} || !fs.existsSync(marker)) return;
        const jobsFile = ${JSON.stringify(store.JOBS_FILE)};
        const jobs = JSON.parse(fs.readFileSync(jobsFile));
        jobs.push(JSON.parse(fs.readFileSync(marker)));
        remove(marker);
        fs.writeFileSync(jobsFile, JSON.stringify(jobs));
        Date.now = () => now() + 10000;
      };`;
    const call = await connect(["--import", "data:text/javascript," + encodeURIComponent(hook)]);
    await fs.writeFile(marker, JSON.stringify({ ...job("stale", "a", "running"), ownerInstanceId: "inst_0_dead" }));
    const response = action.includes("delete")
      ? await call("app_delete_job", { job_id: "mine", session_id: "a" })
      : await call("app_clear_history", { session_id: "a", expected_signature: action === "clear" ? undefined : "old" });
    const rejected = action === "clear conflict" || action === "blocked delete";
    const snap = rejected ? denied(response, /冲突|worktree/i) : ok(response);
    assert.equal(snap.jobs.find((j) => j.jobId === "stale").status, "aborted");
    const saved = store.loadJobs();
    assert.equal(saved.some((j) => j.jobId === "mine"), rejected);
    assert.deepEqual(saved.filter((j) => j.sessionId === "b").map((j) => j.jobId), others.map((j) => j.jobId));
  });
}

test("M3 clear signature covers the complete sorted set and compares it under jobs.lock", async (t) => {
  const jobs = Array.from({ length: 43 }, (_, i) => job(`item-${i}`, "a"));
  const other = job("other", "b");
  const { root, store, connect } = await fixture(t, [...jobs, other]);
  // Change an invisible candidate at lock acquisition, after any optimistic pre-read.
  const marker = path.join(root, "swap");
  const swap = `import fs from "node:fs";
    const link = fs.linkSync;
    fs.linkSync = (src, dest) => {
      if (dest === ${JSON.stringify(store.JOBS_LOCK)} && fs.existsSync(${JSON.stringify(marker)})) {
        fs.renameSync(${JSON.stringify(marker)}, ${JSON.stringify(store.JOBS_FILE)});
      }
      return link(src, dest);
    };`;
  const call = await connect(["--import", "data:text/javascript," + encodeURIComponent(swap)]);
  const args = { session_id: "a" };
  const snap = ok(await call("app_get_snapshot", args));
  assert.equal(snap.jobs.length, 40);
  assert.deepEqual(snap.history, history(jobs.map((j) => j.jobId + ":0")));
  const clear = (expected_signature) => call("app_clear_history", { ...args, expected_signature });
  jobs[42].whipCount++;
  await fs.writeFile(marker, JSON.stringify([...jobs, other]));
  const first = denied(await clear(snap.history.clearSignature), /冲突/);
  assert.equal(first.code, "HISTORY_CONFLICT");
  assert.equal(first.history.clearable, 43);
  assert.notEqual(first.history.clearSignature, snap.history.clearSignature);
  assert.equal(store.loadJobs().length, 44);
  jobs[42] = job("replacement", "a");
  await fs.writeFile(store.JOBS_FILE, JSON.stringify([...jobs, other]));
  const second = denied(await clear(first.history.clearSignature), /冲突/);
  assert.notEqual(second.history.clearSignature, first.history.clearSignature);
  other.whipCount++;
  await fs.writeFile(store.JOBS_FILE, JSON.stringify([other, ...jobs.reverse()]));
  assert.deepEqual(ok(await clear(second.history.clearSignature)).history, history([]));
  assert.deepEqual(store.loadJobs().map((j) => j.jobId), ["other"]);
});

test("L2 unbound clear requires explicit All History scope", async (t) => {
  const { store, connect } = await fixture(t, [job("legacy"), job("foreign", "a")]);
  const call = await connect();
  const implicit = ok(await call("app_clear_history"));
  assert.equal(implicit.scope, "session");
  assert.deepEqual(implicit.history, history([]));
  assert.equal(store.loadJobs().length, 2);
  ok(await call("app_clear_history", { scope: "all" }));
  assert.deepEqual(store.loadJobs().map((j) => j.jobId), ["foreign"]);
});

test("L3 unscoped abort and delete snapshots never adopt the transport session", async (t) => {
  const { connect } = await fixture(t, [job("live", undefined, "running"), job("done"), job("bound", "transport")]);
  const call = await connect();
  const action = (tool, job_id) => call(tool, { scope: "all", job_id }, { sessionId: "transport" });
  const aborted = ok(await action("app_abort_job", "live"));
  const blocked = denied(await action("app_delete_job", "live"), /中止/);
  const deleted = ok(await action("app_delete_job", "done"));
  for (const snap of [aborted, blocked, deleted]) {
    assert.equal(snap.activeSessionId, undefined);
    assert.equal(snap.counts.session, 0);
    assert.notEqual(snap.selectedJob?.jobId, "bound");
  }
});

test("BE-H05 missing or wrong session cannot read, rework, abort or clean a bound job", async (t) => {
  const { store, connect } = await fixture(t, [job("private", "a", "running"), job("legacy")]);
  const call = await connect();
  for (const binding of [{}, { session_id: "b" }]) {
    const lookup = { job_id: "private", ...binding };
    for (const tool of ["codex_status", "codex_trace", "codex_abort", "app_abort_job", "codex_worktree_cleanup"]) {
      denied(await call(tool, lookup));
    }
    denied(await call("codex_whip", { ...lookup, prompt: "retry" }));
    denied(await call("app_delete_job", { ...lookup, scope: "all" }));
    denied(await call("app_cleanup_worktree", { ...lookup, scope: "all", whip_count: 0 }));
    const list = await call("codex_status", binding);
    ok(list);
    assert.doesNotMatch(list.content[0].text, /private/);
  }
  assert.equal(store.loadJobs()[0].abortRequestedAt, undefined);
  const mismatch = { job_id: "private", session_id: "a" };
  denied(await call("codex_trace", mismatch, { [conversation]: "b" }), /does not match/);
  denied(await call("app_abort_job", mismatch, { [conversation]: "b" }), /does not match/);
  assert.equal(store.loadJobs()[0].abortRequestedAt, undefined);
  ok(await call("codex_abort", mismatch));
  assert.ok(store.loadJobs()[0].abortRequestedAt);
});

test("BE-H05 unscoped model lookups and abort remain usable without a session", async (t) => {
  const { store, connect } = await fixture(t, [job("legacy"), job("live", undefined, "running"),
    job("other", undefined, "running")]);
  const call = await connect();
  const args = { job_id: "legacy" };
  assert.match((await call("codex_status")).content[0].text, /legacy/);
  assert.match((await call("codex_status", args)).content[0].text, /response-legacy/);
  assert.match((await call("codex_trace", args)).content[0].text, /trace-legacy/);
  denied(await call("codex_whip", { ...args, prompt: "retry" }), /threadId/);
  denied(await call("codex_status", { ...args, session_id: "a" }));
  ok(await call("codex_worktree_cleanup", args));
  ok(await call("app_abort_job", { job_id: "live", scope: "all" }));
  ok(await call("app_abort_job", { job_id: "other", scope: "all" }, { sessionId: "transport" }));
  assert.ok(store.loadJobs()[1].abortRequestedAt);
  assert.ok(store.loadJobs()[2].abortRequestedAt);
});

test("BE-H05 Dragon-Speak acknowledgement uses the conversation, never a competing transport ID", async (t) => {
  const { connect, store } = await fixture(t, [job("bound", "a")]);
  const { revision } = store.updateSettingsLocked((next) => { next.dragonSpeakLevel = "L1"; });
  const call = await connect();
  const meta = { [conversation]: "a", sessionId: "transport" };
  const ack = { level: "L1", revision };
  assert.equal(ok(await call("app_ack_dragon_context", ack, meta)).synced, true);
  const read = await call("codex_status", { job_id: "bound", session_id: "a" });
  ok(read);
  assert.match(read.content[0].text, /沿用当前/);
  assert.match((await call("codex_status", {}, { sessionId: "transport" })).content[0].text, /轻度审慎/);
  assert.match((await call("codex_trace", { job_id: "bound" }, meta)).content[0].text, /trace-bound/);
  const explicit = { ...ack, session_id: "explicit" };
  assert.equal(ok(await call("app_ack_dragon_context", explicit, { sessionId: "other" })).synced, true);
  assert.match((await call("codex_status", { session_id: "explicit" })).content[0].text, /沿用当前/);
  denied(await call("app_ack_dragon_context", explicit, meta), /does not match/);
  denied(await call("app_ack_dragon_context", ack, { ...meta, conversationId: "b" }), /does not match/);
  assert.equal(ok(await call("app_ack_dragon_context", { ...ack, revision: 0 }, meta)).synced, false);
});

test("BE-H04 rollback keeps settings paired with their disk revision, including sandbox reads", async (t) => {
  const { store, connect } = await fixture(t);
  const write = (settings) => fs.writeFile(store.SETTINGS_FILE, JSON.stringify(settings));
  await write({ model: "latest", revision: 9, sandbox: "workspace-write" });
  assert.equal(store.refreshSettings().revision, 9);
  const call = await connect();
  await write({ model: "restored", revision: 2, sandbox: "read-only" });
  const restored = store.loadSettingsStrict();
  assert.deepEqual(store.refreshSettings(), restored);
  assert.equal(store.enforceSandbox("workspace-write").sandbox, "read-only");
  await fs.writeFile(store.SETTINGS_FILE, "{");
  assert.deepEqual(store.refreshSettings(), restored);
  await write(restored);
  const conflict = denied(await call("app_update_settings", { expected_revision: 9, model: "stale" }), /revision/i);
  assert.deepEqual(conflict.settings, restored);
  assert.deepEqual(store.loadSettingsStrict(), restored);
  const saved = ok(await call("app_update_settings", { expected_revision: 2, render_markdown: false }));
  assert.equal(saved.settings.revision, 10);
  assert.equal(saved.settings.model, "restored");
  assert.equal(saved.settings.sandbox, "read-only");
});

test("BE-H04 competing servers compare expected_revision inside the write lock without partial writes", async (t) => {
  const { store, connect } = await fixture(t);
  const [a, b] = await Promise.all([connect(), connect()]);
  const initial = store.refreshSettings();
  const changes = [{ model: "winner-a", cache_keep_alive: true }, { model: "winner-b", render_markdown: false }];
  const results = await Promise.all([a, b].map((call, i) =>
    call("app_update_settings", { ...changes[i], expected_revision: 0 })));
  const winner = results.findIndex((r) => !r.isError);
  assert.notEqual(winner, -1);
  const { settings } = ok(results[winner]);
  assert.match(settings.writeId, /^[a-f0-9]{24}$/);
  assert.deepEqual(settings, { ...initial, model: changes[winner].model, revision: 1, writeId: settings.writeId,
    cacheKeepAlive: winner === 0, renderMarkdown: winner === 0 });
  assert.deepEqual(denied(results[1 - winner], /revision/i).settings, settings);
  for (const expected_revision of [-1, 1.5, "1"]) {
    assert.equal((await a("app_update_settings", { expected_revision, model: "bad" })).isError, true);
  }
  assert.deepEqual(store.loadSettingsStrict(), settings);
  const next = ok(await b("app_update_settings", { max_wait_seconds: 12 }));
  assert.match(next.settings.writeId, /^[a-f0-9]{24}$/);
  assert.notEqual(next.settings.writeId, settings.writeId);
  assert.deepEqual(next.settings, { ...settings, maxWaitSeconds: 12, revision: 2, writeId: next.settings.writeId });
});

const danger = { sandbox: "danger-full-access" };

async function challenge(call, args = {}, meta) {
  const snap = denied(await call("app_update_settings", { ...danger, ...args }, meta), /danger-full-access/);
  assert.equal(snap.requiresDangerConfirmation, true);
  assert.ok(snap.dangerConfirmation);
  assert.notEqual(snap.settings.sandbox, danger.sandbox);
  return { ...danger, ...args, danger_confirmation: snap.dangerConfirmation, expected_revision: snap.settings.revision };
}

test("BE-H04 elevation is atomic and requires a single-use token, a matching revision and the same conversation", async (t) => {
  const { store, connect } = await fixture(t);
  const call = await connect();
  const meta = { [conversation]: "a", sessionId: "transport" };
  const initial = store.refreshSettings();
  const pending = await challenge(call, { model: "changed", render_markdown: false }, meta);
  assert.deepEqual(store.loadSettingsStrict(), initial);
  const update = (args) => call("app_update_settings", args, meta);
  denied(await update({ ...pending, danger_confirmation: "forged" }), /确认/);
  denied(await call("app_update_settings", pending, { [conversation]: "b", sessionId: "transport" }), /确认/);
  denied(await update({ ...await challenge(call, {}, meta), expected_revision: undefined }), /确认/);
  assert.deepEqual(store.loadSettingsStrict(), initial);
  const valid = await challenge(call, { model: "changed", render_markdown: false, expected_revision: 0 }, meta);
  const saved = ok(await call("app_update_settings", valid, { [conversation]: "a", sessionId: "new" }));
  assert.deepEqual(saved.settings, { ...initial, model: "changed", renderMarkdown: false, revision: 1,
    writeId: saved.settings.writeId, ...danger });
  denied(await update({ ...valid, expected_revision: 1 }), /确认/);
  assert.deepEqual(store.loadSettingsStrict(), saved.settings);
  assert.equal(ok(await update({ ...danger, max_wait_seconds: 10 })).settings.revision, 2);
  assert.equal(ok(await update({ sandbox: "read-only" })).settings.revision, 3);
  denied(await update({ ...valid, expected_revision: 3 }), /确认/);
  assert.equal(store.loadSettingsStrict().sandbox, "read-only");
});

test("BE-H04 a concurrent update invalidates danger tokens even if the caller supplies the new revision", async (t) => {
  const { store, connect } = await fixture(t);
  const call = await connect();
  const first = await challenge(call);
  const second = await challenge(call);
  const changed = store.updateSettingsLocked((next) => { next.sandbox = "read-only"; });
  assert.deepEqual(denied(await call("app_update_settings", first), /revision/i).settings, changed);
  denied(await call("app_update_settings", { ...second, expected_revision: changed.revision }), /确认/);
  assert.deepEqual(store.loadSettingsStrict(), changed);
});

test("BE-H04 expired danger confirmation cannot elevate", async (t) => {
  const { root, store, connect } = await fixture(t);
  const clock = testClock(root);
  const call = await connect(clock.nodeArgs);
  const pending = await challenge(call);
  await clock.advance();
  denied(await call("app_update_settings", pending), /确认/);
  assert.equal(store.loadSettingsStrict().revision, 0);
});

test("BE-H04 confirmation cannot cross server instances or be replayed after a settings restore", async (t) => {
  const { store, connect } = await fixture(t);
  const [a, b] = await Promise.all([connect(), connect()]);
  const current = store.refreshSettings();
  const pending = await challenge(a);
  denied(await b("app_update_settings", pending), /确认/);
  assert.equal(ok(await a("app_update_settings", pending)).settings.sandbox, danger.sandbox);
  await fs.writeFile(store.SETTINGS_FILE, JSON.stringify(current));
  denied(await a("app_update_settings", pending), /确认/);
  assert.deepEqual(store.loadSettingsStrict(), current);
});

test("M4 an unconsumed danger token cannot survive cross-instance revision reuse", async (t) => {
  const { store, connect } = await fixture(t);
  const a = await connect();
  const original = ok(await a("app_update_settings", { model: "first" })).settings;
  const pending = await challenge(a, { session_id: "a" });
  await fs.writeFile(store.SETTINGS_FILE, JSON.stringify({ revision: 0, sandbox: "workspace-write" }));
  const b = await connect();
  const reused = ok(await b("app_update_settings", { model: "second" })).settings;
  assert.equal(reused.revision, original.revision);
  assert.equal(reused.sandbox, original.sandbox);
  assert.notEqual(reused.writeId, original.writeId);
  const rejected = denied(await a("app_update_settings", pending), /确认/);
  assert.equal(rejected.code, "STALE_CONFIRMATION");
  assert.deepEqual(store.loadSettingsStrict(), reused);
});

test("M4 expected_write_id guards ordinary updates across revision reuse, with or without expected_revision", async (t) => {
  const { store, connect } = await fixture(t);
  const a = await connect();
  const first = ok(await a("app_update_settings", { model: "first" })).settings;
  await fs.writeFile(store.SETTINGS_FILE, JSON.stringify({ revision: 0, sandbox: "workspace-write" }));
  const b = await connect();
  const current = ok(await b("app_update_settings", { model: "second" })).settings;
  assert.equal(current.revision, first.revision);
  assert.notEqual(current.writeId, first.writeId);
  for (const expected_revision of [first.revision, undefined]) {
    const conflict = denied(await a("app_update_settings", {
      expected_revision, expected_write_id: first.writeId, model: "stale", sandbox: "read-only",
    }), /expected_write_id/);
    assert.equal(conflict.code, "REVISION_CONFLICT");
    assert.deepEqual(conflict.settings, current);
    assert.deepEqual(store.loadSettingsStrict(), current);
  }
  const updated = ok(await a("app_update_settings", {
    expected_revision: current.revision, expected_write_id: current.writeId, model: "third",
  })).settings;
  assert.equal(updated.model, "third");
  assert.notEqual(updated.writeId, current.writeId);
  assert.equal(ok(await b("app_update_settings", { model: "legacy" })).settings.model, "legacy");
});

test("M5 a settings change between challenge and response yields conflict without a token", async (t) => {
  const { store, connect } = await fixture(t);
  const current = store.updateSettingsLocked((next) => { next.model = "before"; });
  // Simulate another writer at the precise moment settings.lock is released.
  for (const change of [{ revision: current.revision + 1 }, { writeId: "a".repeat(24) }]) {
    await fs.writeFile(store.SETTINGS_FILE, JSON.stringify(current));
    const replacement = { ...current, ...change, model: "after" };
    const race = `import fs from "node:fs";
      const remove = fs.rmSync;
      fs.rmSync = (file, options) => {
        remove(file, options);
        if (file === ${JSON.stringify(store.SETTINGS_LOCK)}) {
          fs.writeFileSync(${JSON.stringify(store.SETTINGS_FILE)}, JSON.stringify(${JSON.stringify(replacement)}));
        }
      };`;
    const call = await connect(["--import", "data:text/javascript," + encodeURIComponent(race)]);
    const snap = denied(await call("app_update_settings", danger), /冲突/);
    assert.equal(snap.code, "REVISION_CONFLICT");
    assert.equal(snap.requiresDangerConfirmation, undefined);
    assert.equal(snap.dangerConfirmation, undefined);
    assert.deepEqual(snap.settings, replacement);
  }
});

async function worktree(t, { sessionId = "a", withClock = false, submodule = false, local = false } = {}) {
  const { root, store, connect } = await fixture(t);
  const origin = path.join(root, "repo");
  const tree = path.join(store.WORKTREES_DIR, "job");
  await fs.mkdir(origin);
  const git = (args, input) => execFileSync(resolveGitExecutable(origin), args, {
    cwd: origin, input, encoding: "utf8", windowsHide: true, env: gitEnvironment(),
  }).trim();
  git(["init", "-q", "-b", "main"]);
  // Seed a standalone repository, with a tracked file and no dependency on the caller's index or identity.
  git(["fast-import", "--quiet"], [
    "commit refs/heads/main", "committer Test <test@example.org> 1700000000 +0000",
    "data 4", "base", "M 100644 inline tracked", "data 4", "base", "", "done", "",
  ].join("\n"));
  if (submodule) {
    const base = git(["rev-parse", "HEAD"]);
    const config = `[submodule "module"]\n\tpath = module\n\turl = ${origin.replaceAll("\\", "/")}\n`;
    git(["fast-import", "--quiet"], [
      "commit refs/heads/main", "committer Test <test@example.org> 1700000001 +0000",
      "data 6", "module", `from ${base}`, `M 160000 ${base} module`, "M 100644 inline .gitmodules",
      `data ${Buffer.byteLength(config)}`, config, "", "done", "",
    ].join("\n"));
  }
  git(["worktree", "add", "-q", "--detach", tree]);
  if (submodule) git(["-C", tree, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q"]);
  store.updateJobs((jobs) => {
    jobs.push({ ...job("job", sessionId), cwd: tree, originRepoRoot: origin, worktreePath: tree,
      worktreeBase: git(["rev-parse", "HEAD"]), whipCount: 3 });
    return [];
  });
  if (local) {
    const { cleanupJobWorktree } = createWorktreeCleanup({ store, instanceId: owner, requireModelConfirmation: true });
    const cleanup = (confirmation) => cleanupJobWorktree({
      source: "model", sessionId, jobId: "job", force: confirmation !== undefined, confirmation, whipCount: 3,
    });
    return { tree, origin, git, store, cleanup, connect };
  }
  const clock = withClock ? testClock(root) : undefined;
  const call = await connect(clock?.nodeArgs);
  const args = { job_id: "job", session_id: sessionId ?? undefined };
  const model = (options) => call("codex_worktree_cleanup", { ...args, ...options });
  const app = (options) => call("app_cleanup_worktree", {
    ...args, scope: sessionId ? "session" : "all", whip_count: 3, ...options,
  });
  return { tree, origin, git, store, model, app, clock };
}

test("large clean worktree streams more than 8 MiB of stage records", async (t) => {
  const { tree, git, cleanup } = await worktree(t, { local: true });
  // Reuse a subtree and check out just "tracked" to keep the real 100k-entry
  // index cheap to construct even on Windows.
  const blob = git(["rev-parse", "HEAD:tracked"]);
  const subtree = git(["mktree"], Array.from({ length: 1000 }, (_, i) =>
    `100644 blob ${blob}\tlong-filename-for-stage-record-${i}\n`).join(""));
  git(["fast-import", "--quiet"], [
    "commit refs/heads/large", "committer Test <test@example.org> 1700000001 +0000",
    "data 5", "large", `from ${git(["rev-parse", "HEAD"])}`,
    ...Array.from({ length: 100 }, (_, i) => `M 040000 ${subtree} unpopulated/${i}`), "", "done", "",
  ].join("\n"));
  git(["-C", tree, "sparse-checkout", "set", "--no-cone", "/tracked"]);
  git(["-C", tree, "update-ref", "HEAD", "refs/heads/large"]);
  git(["-C", tree, "read-tree", "-mu", "HEAD"]);
  assert.equal(git(["-C", tree, "status", "--porcelain=v1", "-z"]), "");
  const ls = spawn(resolveGitExecutable(tree), ["ls-files", "--stage", "-z"], {
    cwd: tree, windowsHide: true, env: gitEnvironment(),
  });
  let bytes = 0;
  ls.stdout.on("data", (chunk) => { bytes += chunk.length; });
  assert.equal((await once(ls, "close"))[0], 0);
  assert.ok(bytes > 8 * 1024 * 1024, `expected a large index, got ${bytes} bytes`);
  assert.equal((await cleanup()).code, "REMOVED");
});

async function cleanupChallenge(cleanup, code = "DIRTY") {
  const check = await cleanup();
  assert.equal(check.isError, true);
  const { cleanup: result } = check.structuredContent;
  assert.equal(result.code, code);
  assert.equal(result.requiresForce, true);
  assert.ok(result.confirmation);
  return { force: true, whip_count: result.whipCount, confirmation: result.confirmation };
}

function cleanupRejected(response, code = "STALE_CONFIRMATION") {
  assert.equal(response.isError, true, response.content[0].text);
  assert.equal(response.structuredContent.cleanup.code, code);
}

test("BE-H06 model force needs a prior token and matching whip, separate from App tokens", async (t) => {
  const { tree, store, model, app } = await worktree(t);
  const file = path.join(tree, "new");
  await fs.writeFile(file, "save");
  cleanupRejected(await model({ force: true }));
  cleanupRejected(await model({ force: true, whip_count: 3, confirmation: "bogus" }));
  cleanupRejected(await model(await cleanupChallenge(app)));
  cleanupRejected(await app(await cleanupChallenge(model)));
  const stale = await cleanupChallenge(model);
  cleanupRejected(await model({ ...stale, whip_count: 2 }));
  cleanupRejected(await model(stale));
  const previous = await cleanupChallenge(model);
  store.updateJobs(([target]) => { target.whipCount++; return []; });
  cleanupRejected(await model({ ...previous, whip_count: 4 }));
  assert.equal(await fs.readFile(file, "utf8"), "save");
  const valid = await cleanupChallenge(model);
  assert.equal(valid.whip_count, 4);
  assert.equal(ok(await model(valid)).cleanup.code, "REMOVED");
  await assert.rejects(fs.lstat(tree), { code: "ENOENT" });
  cleanupRejected(await model(valid));
  assert.equal((await model()).isError, false);
});

test("BE-H06 read-only ceiling blocks model force even with an outstanding confirmation", async (t) => {
  const { tree, store, model } = await worktree(t);
  const file = path.join(tree, "keep");
  await fs.writeFile(file, "data");
  const pending = await cleanupChallenge(model);
  store.updateSettingsLocked((next) => { next.sandbox = "read-only"; });
  for (const args of [{ force: true }, pending]) {
    const blocked = await model(args);
    cleanupRejected(blocked, "SANDBOX_DENIED");
    assert.match(blocked.content[0].text, /read-only/);
  }
  const local = createWorktreeCleanup({ store, instanceId: owner });
  const result = await local.cleanupJobWorktree({ source: "model", jobId: "job", sessionId: "a", force: true });
  assert.equal(result.code, "SANDBOX_DENIED");
  assert.equal(await fs.readFile(file, "utf8"), "data");
  assert.equal(store.loadJobs()[0].worktreeCleanupOwner, undefined);
});

test("BE-H06 rechecks turn and sandbox when they change during asynchronous cleanup", async (t) => {
  const { tree, store } = await worktree(t);
  const { cleanupJobWorktree } = createWorktreeCleanup({ store, instanceId: owner, requireModelConfirmation: true });
  const request = { source: "model", jobId: "job", sessionId: "a" };
  await fs.writeFile(path.join(tree, "keep"), "data");
  for (const expected of ["STALE_CONFIRMATION", "SANDBOX_DENIED"]) {
    const { confirmation, whipCount } = await cleanupJobWorktree(request);
    assert.ok(confirmation);
    const pending = cleanupJobWorktree({ ...request, confirmation, whipCount, force: true });
    // Claiming the job is synchronous. The first filesystem check yields to this writer.
    assert.equal(store.loadJobs()[0].worktreeCleanupOwner, owner);
    if (expected === "STALE_CONFIRMATION") {
      store.updateJobs(([target]) => { target.whipCount++; return []; });
    } else {
      store.updateSettingsLocked((next) => { next.sandbox = "read-only"; });
    }
    assert.equal((await pending).code, expected);
    assert.equal(store.loadJobs()[0].worktreeCleanupOwner, undefined);
    assert.equal(store.loadJobs()[0].worktreeCleanupVerifiedFingerprint, undefined);
    assert.equal(await fs.readFile(path.join(tree, "keep"), "utf8"), "data");
  }
});

test("BE-H06 model force cannot bypass confirmation for clean or orphaned trees", async (t) => {
  const { tree, origin, model } = await worktree(t);
  cleanupRejected(await model({ force: true, whip_count: 3 }));
  await fs.rename(origin, origin + "-moved");
  cleanupRejected(await model({ force: true }));
  const pending = await cleanupChallenge(model, "ORPHAN");
  assert.equal(ok(await model(pending)).cleanup.code, "ORPHAN_REMOVED");
  await assert.rejects(fs.lstat(tree), { code: "ENOENT" });
});

test("BE-H06 App DIRTY confirmation covers nested untracked files and tracked edits at constant risk", async (t) => {
  const { tree, app, model } = await worktree(t);
  const nested = path.join(tree, "folder");
  await fs.mkdir(nested);
  const untracked = path.join(nested, "文件 1");
  const tracked = path.join(tree, "tracked");
  await fs.writeFile(untracked, "first");
  for (const [file, text] of [[path.join(nested, "extra"), "more"], [tracked, "edit"], [tracked, "next"], [untracked, "again"]]) {
    const pending = await cleanupChallenge(app);
    await fs.writeFile(file, text);
    cleanupRejected(await app(pending));
    assert.equal(await fs.readFile(file, "utf8"), text);
  }
  const previous = await cleanupChallenge(model);
  await fs.writeFile(untracked, "final");
  cleanupRejected(await model(previous));
  assert.equal(ok(await app(await cleanupChallenge(app))).cleanup.code, "REMOVED");
  await assert.rejects(fs.lstat(tree), { code: "ENOENT" });
});

test("BE-H06 unscoped model force rejects missing, incomplete or expired credentials", async (t) => {
  const { tree, clock, model } = await worktree(t, { sessionId: null, withClock: true });
  await fs.writeFile(path.join(tree, "new"), "keep");
  cleanupRejected(await model({ force: true }));
  cleanupRejected(await model({ ...await cleanupChallenge(model), whip_count: undefined }));
  const pending = await cleanupChallenge(model);
  await clock.advance();
  cleanupRejected(await model(pending));
  assert.equal(await fs.readFile(path.join(tree, "new"), "utf8"), "keep");
  assert.equal(ok(await model(await cleanupChallenge(model))).cleanup.code, "REMOVED");
});

test("BE-H06 changing only a staged blob invalidates App confirmation at identical porcelain status", async (t) => {
  const { tree, git, app } = await worktree(t);
  const stage = (text) => {
    const blob = git(["hash-object", "-w", "--stdin"], text);
    git(["-C", tree, "update-index", "--cacheinfo", "100644", blob, "tracked"]);
  };
  const status = () => git(["-C", tree, "status", "--porcelain=v1", "-z"]);
  stage("first");
  const before = status();
  const pending = await cleanupChallenge(app);
  stage("second");
  assert.equal(status(), before);
  cleanupRejected(await app(pending));
  assert.equal(git(["-C", tree, "show", ":tracked"]), "second");
  assert.equal(ok(await app(await cleanupChallenge(app))).cleanup.code, "REMOVED");
});

for (const source of ["app", "model"]) {
  test(`M7 ${source} can confirm removal of a clean initialized submodule`, async (t) => {
    const setup = await worktree(t, { submodule: true });
    const { git, tree } = setup;
    assert.equal(git(["-C", tree, "status", "--porcelain"]), "");
    const check = await setup[source]();
    const { cleanup } = check.structuredContent;
    assert.equal(cleanup.code, "DIRTY");
    assert.equal(cleanup.risk, "submodule");
    assert.match(cleanup.message, /子模块/);
    assert.ok(cleanup.confirmation);
    const result = await setup[source]({ force: true, whip_count: cleanup.whipCount, confirmation: cleanup.confirmation });
    assert.equal(ok(result).cleanup.code, "REMOVED");
    await assert.rejects(fs.lstat(tree), { code: "ENOENT" });
  });
}

test("H2 dirty submodule content and staged changes invalidate identical parent status", async (t) => {
  const { app, tree, git } = await worktree(t, { submodule: true });
  const module = path.join(tree, "module");
  const file = path.join(module, "tracked");
  const status = () => git(["-C", tree, "status", "--porcelain=v1", "-z", "--ignore-submodules=none"]);
  await fs.writeFile(file, "aaaa");
  const before = status();
  const first = await cleanupChallenge(app);
  await fs.writeFile(file, "bbbb");
  assert.equal(status(), before);
  cleanupRejected(await app(first));
  const second = await cleanupChallenge(app);
  const blob = git(["-C", module, "hash-object", "-w", "--stdin"], "staged");
  git(["-C", module, "update-index", "--cacheinfo", "100644", blob, "tracked"]);
  assert.equal(status(), before);
  cleanupRejected(await app(second));
  assert.equal(await fs.readFile(file, "utf8"), "bbbb");
  assert.equal(ok(await app(await cleanupChallenge(app))).cleanup.code, "REMOVED");
});

test("H2 a nested repository's contents and HEAD are part of the confirmation", async (t) => {
  const { origin, tree, git, model } = await worktree(t);
  const nested = path.join(tree, "nested");
  git(["clone", "-q", "--no-local", origin, nested]);
  const file = path.join(nested, "tracked");
  const first = await cleanupChallenge(model);
  await fs.writeFile(file, "more");
  cleanupRejected(await model(first));
  const second = await cleanupChallenge(model);
  git(["-C", nested, "fast-import", "--quiet"], [
    "commit refs/heads/main", "committer Test <test@example.org> 1700000002 +0000",
    "data 4", "next", `from ${git(["-C", nested, "rev-parse", "HEAD"])}`, "", "done", "",
  ].join("\n"));
  cleanupRejected(await model(second));
  assert.equal(await fs.readFile(file, "utf8"), "more");
});

test("H2 orphan confirmation covers nested entries and edits, and permits an unchanged tree", async (t) => {
  const { tree, origin, app } = await worktree(t);
  await fs.rename(origin, origin + "-moved");
  const child = path.join(tree, "child");
  const file = path.join(child, "new");
  for (const change of [() => fs.mkdir(child), () => fs.writeFile(file, "keep"), () => fs.writeFile(file, "safe")]) {
    const pending = await cleanupChallenge(app, "ORPHAN");
    await change();
    cleanupRejected(await app(pending));
  }
  assert.equal(await fs.readFile(file, "utf8"), "safe");
  assert.equal(ok(await app(await cleanupChallenge(app, "ORPHAN"))).cleanup.code, "ORPHAN_REMOVED");
});

test("H2 orphan manifest refuses oversized or unreadable entries without issuing a token", async (t) => {
  const { tree, origin, cleanup } = await worktree(t, { local: true });
  await fs.rename(origin, origin + "-moved");
  const file = path.join(tree, "tracked");
  const { lstat, open } = fs;
  const large = t.mock.method(fs, "lstat", async (entry, options) => {
    const stat = await lstat(entry, options);
    if (entry === file) stat.size = 2n ** 40n;
    return stat;
  });
  const oversized = await cleanup();
  assert.equal(oversized.code, "MANIFEST_LIMIT");
  assert.equal(oversized.confirmation, undefined);
  large.mock.restore();
  t.mock.method(fs, "open", async (entry, ...args) => {
    if (entry === file) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return open(entry, ...args);
  });
  const unreadable = await cleanup();
  assert.equal(unreadable.code, "IO_FAILED");
  assert.equal(unreadable.confirmation, undefined);
});

test("H3 descriptor stat changes during a read invalidate confirmation even with identical bytes", async (t) => {
  const { tree, cleanup } = await worktree(t, { local: true });
  const file = path.join(tree, "tracked");
  await fs.writeFile(file, "new data");
  const pending = await cleanup();
  assert.ok(pending.confirmation);
  const { open } = fs;
  let injected = false;
  t.mock.method(fs, "open", async (entry, ...args) => {
    const handle = await open(entry, ...args);
    if (entry === file && !injected) {
      const read = handle.read.bind(handle);
      t.mock.method(handle, "read", async (...params) => {
        const result = await read(...params);
        injected = true;
        await fs.utimes(file, 1000000000, 1000000000);
        return result;
      });
    }
    return handle;
  });
  assert.equal((await cleanup(pending.confirmation)).code, "STALE_CONFIRMATION");
  assert.ok(injected);
  assert.equal(await fs.readFile(file, "utf8"), "new data");
});

test("H3 replacing a file while its descriptor is open invalidates even an identical replacement", async (t) => {
  const { tree, cleanup } = await worktree(t, { local: true });
  const file = path.join(tree, "tracked");
  await fs.writeFile(file, "edited");
  const { confirmation } = await cleanup();
  assert.ok(confirmation);
  const { open } = fs;
  const mock = t.mock.method(fs, "open", async (entry, ...args) => {
    const handle = await open(entry, ...args);
    if (entry === file) {
      mock.mock.restore();
      await fs.rename(file, tree + "-original");
      await fs.writeFile(file, "edited");
    }
    return handle;
  });
  assert.equal((await cleanup(confirmation)).code, "STALE_CONFIRMATION");
  assert.equal(await fs.readFile(file, "utf8"), "edited");
  assert.equal(await fs.readFile(tree + "-original", "utf8"), "edited");
});

test("H3 a path disappearing between lstat and open invalidates confirmation", async (t) => {
  const { tree, cleanup } = await worktree(t, { local: true });
  const file = path.join(tree, "tracked");
  await fs.writeFile(file, "edited");
  const { confirmation } = await cleanup();
  assert.ok(confirmation);
  const { open } = fs;
  t.mock.method(fs, "open", async (entry, ...args) => {
    if (entry === file) await fs.rename(file, path.join(tree, "moved"));
    return open(entry, ...args);
  });
  assert.equal((await cleanup(confirmation)).code, "STALE_CONFIRMATION");
  assert.equal(await fs.readFile(path.join(tree, "moved"), "utf8"), "edited");
});

// The fingerprint persists before the final .git pointer inspection. Interleave
// a writer at that inspection, without sleeping or modifying production code.
function duringFinalPointer(t, { store, tree }, change, enabled = () => true) {
  const { readFileSync } = fsSync;
  let injected = false;
  t.mock.method(fsSync, "readFileSync", (file, ...args) => {
    const data = readFileSync(file, ...args);
    if (!injected && file === path.join(tree, ".git") && enabled() &&
        store.loadJobs()[0].worktreeCleanupVerifiedFingerprint) {
      injected = true;
      change();
    }
    return data;
  });
  return () => assert.ok(injected, "expected to interleave with final pointer check");
}

// The last file opens after the earlier rows were hashed and only the final
// pass has a persisted claim fingerprint. No sleeps or scheduling assumptions.
function duringFinalHash(t, { store, tree }, change) {
  const { open } = fs;
  let injected = false;
  t.mock.method(fs, "open", async (file, ...args) => {
    if (!injected && file === path.join(tree, "zz-later") &&
        store.loadJobs()[0].worktreeCleanupVerifiedFingerprint) {
      injected = true;
      await change();
    }
    return open(file, ...args);
  });
  return () => assert.ok(injected, "expected to interleave with the last file in the final pass");
}

async function checkFinalEdit(t, kind, interleave) {
  const setup = await worktree(t, { local: true });
  const { origin, tree, git, cleanup, store } = setup;
  const file = path.join(tree, "tracked");
  await fs.writeFile(file, "edit");
  await fs.writeFile(path.join(tree, "zz-later"), "last");
  if (kind === "orphan") await fs.rename(origin, origin + "-moved");
  const stage = (text) => {
    const blob = git(["hash-object", "-w", "--stdin"], text);
    git(["-C", tree, "update-index", "--cacheinfo", "100644", blob, "tracked"]);
  };
  if (kind === "index") stage("first");
  if (kind === "HEAD") {
    git(["fast-import", "--quiet"], [
      "commit refs/heads/next", "committer Test <test@example.org> 1700000002 +0000",
      "data 4", "next", `from ${git(["rev-parse", "HEAD"])}`, "", "done", "",
    ].join("\n"));
  }
  const pending = await cleanup();
  assert.ok(pending.confirmation);
  const verify = interleave(t, setup, () => {
    if (kind === "index") stage("second");
    else if (kind === "HEAD") git(["-C", tree, "update-ref", "HEAD", "refs/heads/next"]);
    else fsSync.writeFileSync(kind === "status" ? path.join(tree, "new") : file, "changed");
  });
  assert.equal((await cleanup(pending.confirmation)).code, "STALE_CONFIRMATION");
  verify();
  assert.ok((await fs.lstat(tree)).isDirectory());
  assert.equal(store.loadJobs()[0].worktreeCleanupVerifiedFingerprint, undefined);
}

for (const kind of ["file", "status", "index", "HEAD", "orphan"]) {
  test(`H3 rechecks ${kind} after the initial digest and before removal`,
    (t) => checkFinalEdit(t, kind, duringFinalPointer));
  test(`H3 final hash catches changes to ${kind} while processing a later file`,
    (t) => checkFinalEdit(t, kind, duringFinalHash));
}

test("H3 final hash catches new entries in an already scanned orphan subdirectory", async (t) => {
  const setup = await worktree(t, { local: true });
  const { tree, origin, cleanup } = setup;
  await fs.rename(origin, origin + "-moved");
  await fs.mkdir(path.join(tree, "early"));
  await fs.writeFile(path.join(tree, "zz-later"), "last");
  const pending = await cleanup();
  assert.equal(pending.code, "ORPHAN");
  const added = path.join(tree, "early", "new");
  const verify = duringFinalHash(t, setup, () => fs.writeFile(added, "keep"));
  assert.equal((await cleanup(pending.confirmation)).code, "STALE_CONFIRMATION");
  verify();
  assert.equal(await fs.readFile(added, "utf8"), "keep");
});

function connectWithoutRunner(connect) {
  const stub = `import cp from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const spawn = cp.spawn;
    cp.spawn = (cmd, args, options) => args.includes("--detach-launch")
      ? { once() {}, unref() {} } : spawn(cmd, args, options);
    syncBuiltinESMExports();`;
  return connect(["--import", "data:text/javascript," + encodeURIComponent(stub)]);
}

test("H4 dispatch cannot enter a worktree under another instance's final cleanup scan", async (t) => {
  const setup = await worktree(t, { local: true });
  const { tree, cleanup, store, connect } = setup;
  await fs.writeFile(path.join(tree, "zz-later"), "last");
  await fs.mkdir(path.join(tree, "child"));
  const alias = tree + "-alias";
  await fs.symlink(tree, alias, process.platform === "win32" ? "junction" : "dir");
  const call = await connectWithoutRunner(connect);
  // Writable paths inside the control directory fail the host boundary first.
  // Read-only jobs must still respect the cleanup claim, including aliases.
  const dispatch = (cwd) => call("codex_dispatch", {
    session_id: "b", prompt: "test", cwd, sandbox: "read-only", wait_seconds: 0,
  });
  const pending = await cleanup();
  assert.ok(pending.confirmation);
  const responses = [];
  let sibling;
  const verify = duringFinalHash(t, setup, async () => {
    for (const cwd of [tree, path.join(tree, "child"), path.join(alias, "child"), path.join(alias, "missing")]) {
      responses.push(await dispatch(cwd));
    }
    sibling = await dispatch(tree + "-sibling");
  });
  const result = await cleanup(pending.confirmation);
  verify();
  assert.equal(responses.length, 4);
  for (const response of responses) denied(response, /Worktree 正忙/);
  ok(sibling);
  assert.equal(result.code, "REMOVED");
  const jobs = store.loadJobs();
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].cwd, tree + "-sibling");
  assert.deepEqual(await fs.readdir(store.TURNS_DIR), [path.basename(store.turnInputPath(jobs[0].jobId, 0, jobs[0].launchNonce))]);
});

test("H4 whip cannot restart a regular job inside another job's worktree during cleanup", async (t) => {
  const setup = await worktree(t, { local: true });
  const { tree, cleanup, store, connect } = setup;
  const cwd = path.join(tree, "child");
  await fs.mkdir(cwd);
  await fs.writeFile(path.join(tree, "zz-later"), "last");
  store.updateJobs((jobs) => {
    jobs.push({ ...job("regular", "b"), threadId: "thread-b", sandbox: "read-only", cwd });
    return [];
  });
  const call = await connectWithoutRunner(connect);
  const pending = await cleanup();
  assert.ok(pending.confirmation);
  let response;
  const verify = duringFinalHash(t, setup, async () => {
    response = await call("codex_whip", { job_id: "regular", session_id: "b", prompt: "retry", wait_seconds: 0 });
  });
  const result = await cleanup(pending.confirmation);
  verify();
  denied(response, /Worktree 正忙/);
  const regular = store.loadJobs().find((j) => j.jobId === "regular");
  assert.equal(regular.status, "completed");
  assert.equal(regular.whipCount, 0);
  assert.equal(regular.launchNonce, undefined);
  assert.equal(result.code, "REMOVED");
});

for (const orphan of [false, true]) {
  for (const kind of ["running", "owner"]) {
    test(`H4 rechecks ${kind} after the last file scan (orphan: ${orphan})`, async (t) => {
      const setup = await worktree(t, { local: true });
      const { tree, origin, store, cleanup } = setup;
      await fs.writeFile(path.join(tree, "zz-later"), "keep");
      if (orphan) await fs.rename(origin, origin + "-moved");
      const pending = await cleanup();
      assert.ok(pending.confirmation);
      const verify = duringFinalHash(t, setup, () => {
        // A cooperating writer is already excluded by the reservation. Model a
        // legacy writer here to exercise the independent final ownership gate.
        const jobs = store.loadJobsStrict();
        if (kind === "owner") jobs[0].worktreeCleanupOwner = "inst_999_other";
        else jobs.push({ ...job("late", "b", "running"), cwd: path.join(tree, "child") });
        fsSync.writeFileSync(store.JOBS_FILE, JSON.stringify(jobs));
      });
      const result = await cleanup(pending.confirmation);
      verify();
      assert.equal(result.code, kind === "owner" ? "OWNER_LOST" : "BUSY");
      assert.equal(await fs.readFile(path.join(tree, "zz-later"), "utf8"), "keep");
      assert.equal(store.loadJobs()[0].worktreePath, tree);
    });
  }
}

for (const retry of [false, true]) {
  for (const reason of retry ? ["sandbox", "expiry", "contents"] : ["sandbox", "expiry"]) {
    test(`H3/H4 checks ${reason} at final asynchronous inspection (orphan retry: ${retry})`, async (t) => {
      const setup = await worktree(t, { local: true });
      const { origin, tree, cleanup, store } = setup;
      if (retry) await fs.rename(origin, origin + "-moved");
      await fs.writeFile(path.join(tree, "tracked"), "keep");
      const pending = await cleanup();
      assert.ok(pending.confirmation);
      let attempts = 0;
      const { rm, readdir } = fs;
      let retryScan = false;
      t.mock.method(fs, "readdir", async (dir, options) => {
        if (attempts && dir === tree && options?.withFileTypes) retryScan = true;
        return readdir(dir, options);
      });
      const removal = t.mock.method(fs, "rm", async (dir, options) => {
        if (dir === tree && attempts++ === 0) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        return rm(dir, options);
      });
      const verify = duringFinalPointer(t, setup, () => {
        if (reason === "sandbox") store.updateSettingsLocked((next) => { next.sandbox = "read-only"; });
        else if (reason === "contents") return fsSync.writeFileSync(path.join(tree, "added"), "new");
        else {
          const time = Date.now() + 600_000;
          t.mock.method(Date, "now", () => time);
        }
      }, () => !retry || retryScan);
      const result = await cleanup(pending.confirmation);
      removal.mock.restore();
      verify();
      assert.equal(result.code, reason === "sandbox" ? "SANDBOX_DENIED" : "STALE_CONFIRMATION");
      assert.equal(attempts, retry ? 1 : 0);
      assert.equal(await fs.readFile(path.join(tree, "tracked"), "utf8"), "keep");
      if (reason === "contents") assert.equal(await fs.readFile(path.join(tree, "added"), "utf8"), "new");
    });
  }
}

test("L1 a missing status path with ENOTDIR can still be checked and confirmed", async (t) => {
  const { tree, cleanup } = await worktree(t, { local: true });
  const file = path.join(tree, "tracked");
  await fs.unlink(file);
  const { lstat } = fs;
  t.mock.method(fs, "lstat", async (entry, ...args) => {
    if (entry === file) throw Object.assign(new Error("not a directory"), { code: "ENOTDIR" });
    return lstat(entry, ...args);
  });
  const pending = await cleanup();
  assert.equal(pending.code, "DIRTY");
  assert.equal((await cleanup(pending.confirmation)).code, "REMOVED");
});

test("L1 Git status paths preserve raw name bytes including non-UTF8 on POSIX", async (t) => {
  const { tree, cleanup } = await worktree(t, { local: true });
  const file = process.platform === "win32" ? path.join(tree, "file-\uFFFD")
    : Buffer.concat([Buffer.from(tree + "/file-"), Buffer.from([0xff])]);
  await fs.writeFile(file, "first");
  const pending = await cleanup();
  assert.equal(pending.code, "DIRTY");
  await fs.writeFile(file, "other");
  assert.equal((await cleanup(pending.confirmation)).code, "STALE_CONFIRMATION");
  assert.equal((await cleanup((await cleanup()).confirmation)).code, "REMOVED");
});
