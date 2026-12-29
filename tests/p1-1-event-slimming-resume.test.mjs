import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CodexAppServerClient } from "../src/codex-runtime.mjs";
import {
  addJobEvent, createJobStore, finishJobRecord, sanitizeJob, summarizeJob,
} from "../src/job-store.mjs";

function activeTurn(options) {
  const client = new CodexAppServerClient(options);
  const job = sanitizeJob({ jobId: "j", status: "running", threadId: "thread", whipCount: 2 });
  job.activeTurnId = "turn";
  client.activeJob = job;
  const key = JSON.stringify([job.threadId, job.activeTurnId]);
  const conn = { turnWaiters: new Map([[key, () => {}]]) };
  const notify = (method, params) => client.handleNotification(conn, method, { turnId: "turn", ...params });
  return { job, notify };
}

test("streaming marks progress dirty without consuming audit slots or splitting surrogate pairs", (t) => {
  const onProgress = t.mock.fn();
  const onEvent = t.mock.fn();
  const { job, notify } = activeTurn({ onProgress, onEvent });
  notify("item/started", { item: { id: "c", type: "commandExecution", command: "echo hi" } });
  notify("turn/diff/updated", { diff: "patch" });
  notify("item/completed", { item: { type: "mcpToolCall", tool: "read" } });
  notify("error", { error: { message: "oops" } });
  const audit = structuredClone(job.events);
  assert.deepEqual(audit.map((e) => e.type), ["cmd", "patch", "tool", "error"]);
  for (let i = 0; i < 500; i++) {
    notify("item/agentMessage/delta", { delta: "hi " });
    assert.equal(job.livePreview.type, "delta");
    notify("item/reasoning/summaryTextDelta", { delta: "thinking " });
  }
  assert.equal(onProgress.mock.callCount(), 1004);
  assert.equal(onEvent.mock.callCount(), 4);
  assert.equal(job.livePreview.type, "think");
  assert.equal(job.lastResponse, "hi ".repeat(500));
  notify("item/agentMessage/delta", { delta: "😀" });
  notify("item/agentMessage/delta", { delta: "a".repeat(1199) });
  assert.equal(job.livePreview.text, "a".repeat(1199));
  assert.equal(job.livePreview.ts, job.updatedAt);
  assert.deepEqual(job.events, audit);
  assert.equal(job.nextEventSeq, 5);
  assert.equal(job.droppedEventCount, 0);
  const loaded = sanitizeJob(JSON.parse(JSON.stringify(job)));
  assert.deepEqual(summarizeJob(loaded).livePreview, job.livePreview);
  assert.equal(summarizeJob(loaded, false).livePreview, undefined);
  finishJobRecord(loaded, "completed", undefined, "done", "ok");
  assert.equal(loaded.livePreview, undefined);
});

test("command completion updates its preview in place and interrupted commands retain theirs", () => {
  const { notify, job } = activeTurn();
  const item = { id: "abc", type: "commandExecution", command: "x".repeat(1000) };
  notify("item/started", { item });
  const started = job.events[0];
  assert.equal(started.itemId, item.id);
  assert.equal(started.text, "$ " + "x".repeat(72) + "…");
  started.ts = "2000-01-01T00:00:00Z";
  notify("item/started", { item: { ...item, id: "other", command: ["sleep", "10"] } });
  notify("item/completed", { item: { ...item, exitCode: 1, durationMs: 123 } });
  assert.equal(job.events.length, 2);
  assert.equal(job.events[0], started);
  assert.equal(started.seq, 1);
  assert.equal(started.whipCount, 2);
  assert.equal(started.text, "[exit=1, 123 ms] $ " + "x".repeat(950));
  assert.equal(started.ts, job.updatedAt);
  assert.notEqual(started.ts, "2000-01-01T00:00:00Z");
  assert.deepEqual(sanitizeJob(job).events, job.events);
  notify("item/completed", { item: { ...item, id: "missing", command: "pwd", exitCode: 0, durationMs: 0 } });
  assert.equal(job.events[2].text, "[exit=0, 0 ms] $ pwd");
  finishJobRecord(job, "aborted", "stop", "abort", "stop");
  assert.equal(job.events[1].text, "$ sleep 10");
  assert.equal(job.events[1].itemId, "other");
  assert.equal(job.nextEventSeq, 5);
});

test("legacy events keep stable cursors across load, trim and append", () => {
  const legacy = Array.from({ length: 203 }, (_, i) => ({ type: "cmd", text: String(i) }));
  const job = sanitizeJob({ jobId: "j", events: legacy, nextEventSeq: -1, whipCount: 3 });
  assert.equal(job.droppedEventCount, 3);
  assert.equal(job.events[0].seq, 4);
  assert.equal(job.events[0].whipCount, undefined);
  assert.equal(job.events.at(-1).seq, 203);
  addJobEvent(job, "done", "ok");
  const reloaded = sanitizeJob(job);
  assert.equal(reloaded.droppedEventCount, 4);
  assert.equal(reloaded.nextEventSeq, 205);
  assert.equal(reloaded.events.at(-1).whipCount, 3);
  assert.deepEqual(reloaded.events, job.events);
});

function tempStore(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  return createJobStore({ dataDir, instanceId: `inst_${process.pid}_abcd` });
}

test("runner progress preserves a concurrent abort request and assigns fresh cursors after it", (t) => {
  const store = tempStore(t);
  const job = sanitizeJob({ jobId: "j", status: "running", launchNonce: "nonce" });
  for (let i = 0; i < 200; i++) addJobEvent(job, "patch", "patch");
  store.updateJobs((jobs) => {
    jobs.push(job);
    return [];
  });
  store.writeTurnInput("j", 0, "nonce", { jobId: "j", whipCount: 0, launchNonce: "nonce", prompt: "test" });
  const script = `
    import assert from "node:assert/strict";
    import { CodexAppServerClient } from "./src/codex-runtime.mjs";
    import { addJobEvent, createJobStore } from "./src/job-store.mjs";
    CodexAppServerClient.prototype.runSingleTurn = async function(job) {
      const other = createJobStore({ dataDir: this.dataDir, instanceId: "other" });
      this.emitEvent(null, job, "patch", "first", { immediate: true });
      this.emitEvent(null, job, "cmd", "$ sleep 10", { itemId: "c" });
      other.updateJobs(([stored]) => {
        addJobEvent(stored, "abort", "requested");
        return [];
      });
      this.emitEvent(null, job, "delta", "live", { preview: true, immediate: true });
      assert.equal(other.loadJobsStrict()[0].livePreview.text, "live");
      await this.onFinalize(job, "aborted", "stop", "abort", "stop");
    };
    await import("./scripts/job-runner.mjs");
  `;
  execFileSync(process.execPath, [
    "--input-type=module", "-e", script, "--", "--data-dir", store.DATA_DIR, "--job", "j", "--whip", "0", "--nonce", "nonce",
  ], { cwd: new URL("../", import.meta.url) });
  const [saved] = store.loadJobsStrict();
  assert.equal(saved.status, "aborted");
  assert.equal(saved.livePreview, undefined);
  assert.equal(saved.nextEventSeq, 205);
  assert.equal(saved.droppedEventCount, 4);
  assert.deepEqual(saved.events.slice(-4).map(({ seq, text }) => [seq, text]), [
    [201, "first"], [202, "requested"], [203, "$ sleep 10"], [204, "stop"],
  ]);
});

test("codex_trace filters before tail/offset pagination and reports retention and page cursors", async (t) => {
  const store = tempStore(t);
  const job = sanitizeJob({ jobId: "j", sessionId: "session", status: "completed" });
  for (let seq = 1; seq <= 235; seq++) {
    job.whipCount = seq > 100 ? 1 : 0;
    addJobEvent(job, seq % 2 ? "patch" : "cmd", "event-" + seq);
  }
  store.updateJobs((jobs) => {
    jobs.push(job);
    return [];
  });
  store.updateJobs(([record]) => {
    addJobEvent(record, "cmd", "event-236");
    return [];
  });
  const [loaded] = store.loadJobsStrict();
  assert.equal(loaded.droppedEventCount, 36);
  assert.equal(loaded.nextEventSeq, 237);
  assert.deepEqual(loaded.events.map((e) => e.seq), Array.from({ length: 200 }, (_, i) => 37 + i));
  store.saveCachedModels(store.loadCachedModels());
  store.recordRateLimitsFailure({ cooldownMs: 60_000 });
  const client = new Client({ name: "trace-test", version: "1" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../src/server.mjs", import.meta.url)), "--data-dir", store.DATA_DIR],
    env: { CODEX_FORGE_DISABLE_UPDATE_CHECK: "1" },
  }));
  async function trace(args, expected) {
    const result = await client.callTool({ name: "codex_trace", arguments: { job_id: "j", session_id: "session", ...args } });
    const text = result.content[0].text;
    assert.ok(!result.isError, text);
    assert.deepEqual([...text.matchAll(/event-(\d+)/g)].map((m) => Number(m[1])), expected);
    return text;
  }
  const tail = await trace({ tail: true, limit: 3 }, [234, 235, 236]);
  assert.match(tail, /total_matching: 200 .*offset: 197 .*oldest_seq: 37 .*dropped_events: 36 .*last_seq: 236/);
  assert.match(tail, /next_offset: none/);
  const first = await trace({ tail: true, offset: 0, limit: 2 }, [37, 38]);
  assert.match(first, /next_offset: 2/);
  await trace({ types: ["cmd"], offset: 1, limit: 2 }, [40, 42]);
  await trace({ whip_count: 0, types: ["patch"], tail: true, limit: 2 }, [97, 99]);
  await trace({ whip_count: 1, limit: 2 }, [101, 102]);
  await trace({ after_seq: 233 }, [234, 235, 236]);
  await trace({ after_seq: 236 }, []);
  await trace({ after_seq: 98, whip_count: 0, types: ["cmd"] }, [100]);
});

function resumeFixture(errors = [], threadId = "thread") {
  const client = new CodexAppServerClient();
  const job = sanitizeJob({ jobId: "j", threadId, status: "running", sandbox: "read-only", serviceTier: "priority" });
  const conn = {
    nextId: 1, pending: new Map(), stdoutBuf: "", resumedThreads: new Set(),
    turnWaiters: new Map(), startingTurns: new Map(),
  };
  const calls = [];
  client.activeJob = job;
  client.ensureConnected = async () => conn;
  client.applySandboxCeiling = async () => {};
  client.sendRawOn = (_, { id, method, params }) => {
    calls.push({ method, params });
    const respond = (msg) => client.handleStdout(conn, JSON.stringify(msg) + "\n");
    if (method === "turn/start") {
      const turn = { id: "t", status: "completed" };
      respond({ id, result: { turn } });
      respond({ method: "turn/completed", params: { threadId: "thread", turn } });
    } else if (errors.length) {
      respond({ id, error: errors.shift() });
    } else {
      respond({ id, result: { thread: { id: "thread", turns: [] } } });
    }
  };
  return { calls, run: () => client.executeTurn(job, "continue") };
}

test("only thread/resume requests excludeTurns and an empty turns array permits turn/start", async () => {
  const resumed = resumeFixture();
  assert.equal((await resumed.run()).status, "completed");
  assert.deepEqual(resumed.calls.map((c) => c.method), ["thread/resume", "turn/start"]);
  assert.equal(resumed.calls[0].params.excludeTurns, true);
  assert.equal(resumed.calls[1].params.threadId, "thread");
  const fresh = resumeFixture([], null);
  await fresh.run();
  assert.equal(fresh.calls[0].method, "thread/start");
  assert.ok(!Object.hasOwn(fresh.calls[0].params, "excludeTurns"));
});

test("unsupported resume parameters retry exactly once with all other fields preserved", async () => {
  for (const error of [
    { code: -32602, message: "bad request" }, { message: "unknown field" },
    { message: "unrecognized parameter" }, { message: "excludeTurns is not supported" },
  ]) {
    const { calls, run } = resumeFixture([error]);
    await run();
    assert.deepEqual(calls.map((c) => c.method), ["thread/resume", "thread/resume", "turn/start"]);
    assert.equal(calls[0].params.excludeTurns, true);
    assert.ok(!Object.hasOwn(calls[1].params, "excludeTurns"));
    assert.deepEqual(calls[0].params, { ...calls[1].params, excludeTurns: true });
    const failed = resumeFixture([error, error]);
    await assert.rejects(failed.run(), { message: error.message });
    assert.equal(failed.calls.length, 2);
  }
});

test("auth and network errors do not retry resume", async () => {
  for (const message of ["authentication failed", "unrecognized API key", "network disconnected"]) {
    const { calls, run } = resumeFixture([{ message }]);
    await assert.rejects(run(), { message });
    assert.equal(calls.length, 1);
  }
});

test("quick benchmark emits numeric metrics for each writer count and payload", () => {
  const script = fileURLToPath(new URL("../scripts/bench-job-store.mjs", import.meta.url));
  const { results } = JSON.parse(execFileSync(process.execPath, [script, "--quick"], { encoding: "utf8" }));
  assert.equal(results.length, 6);
  for (const writers of [1, 4, 8]) {
    const rows = results.filter((row) => row.writers === writers);
    assert.deepEqual(rows.map((row) => row.payload), ["legacy", "slim"]);
    assert.ok(rows[1].avgFileBytes < rows[0].avgFileBytes);
    for (const row of rows) {
      for (const key of ["lockWaitP95Ms", "writeP95Ms", "avgFileBytes", "writtenBytesPerMin"]) {
        assert.ok(Number.isFinite(row[key]) && row[key] >= 0, key);
      }
    }
  }
});
