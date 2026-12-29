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
import { createJobStore, sanitizeJob, summarizeJob } from "../src/job-store.mjs";
import {
  computeKeepaliveUntil, formatBatchWaitCommand, formatSingleWaitCommand, quoteWaitArg,
} from "../src/wait-command.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const scriptPath = path.join(root, "scripts", "wait-job.mjs");
const paths = { scriptPath: "a b/wait-job.mjs", dataDir: "data dir" };
const prefix = "node 'a b/wait-job.mjs' --data-dir 'data dir'";

test("single waits quote shell arguments and extend only max, ultra and persistent", () => {
  assert.equal(quoteWaitArg("a'b", "win32"), "'a''b'");
  assert.equal(quoteWaitArg("a'b", "linux"), "'a'\\''b'");
  for (const reasoningEffort of ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]) {
    const job = { jobId: "id", whipCount: 2, reasoningEffort };
    const timeout = ["max", "ultra", "persistent"].includes(reasoningEffort) ? " --timeout 3600" : "";
    assert.equal(formatSingleWaitCommand({ ...paths, job }), prefix + " --job 'id' --whip 2" + timeout);
  }
});

test("batch waits extend for any long turn and use the earliest still usable keepalive deadline", () => {
  const nowMs = 1_800_000_000_000;
  const options = { ...paths, cacheKeepAlive: true, nowMs };
  const ago = (seconds) => new Date(nowMs - seconds * 1000).toISOString();
  const jobs = [
    { jobId: "a", whipCount: 0, startedAt: ago(1_981) },
    { jobId: "b", whipCount: 1, startedAt: ago(9_000), turnStartedAt: ago(10), reasoningEffort: "max" },
    { jobId: "c", whipCount: 2, prompts: [{ whipCount: 2, ts: ago(1_980) }] },
  ];
  assert.equal(computeKeepaliveUntil(jobs[0], true, nowMs), null);
  assert.equal(computeKeepaliveUntil(jobs[2], false, nowMs), null);
  assert.equal(formatSingleWaitCommand({ ...options, job: jobs[1] }),
    prefix + " --job 'b' --whip 1 --timeout 3600 --keepalive-until 1800002210");
  assert.equal(formatBatchWaitCommand({ ...options, jobs }),
    prefix + " --jobs 'a:0,b:1,c:2' --mode all --timeout 3600 --keepalive-until 1800000240");
  assert.equal(formatBatchWaitCommand({ ...options, jobs: [jobs[0]], mode: "any" }),
    prefix + " --jobs 'a:0' --mode any");
});

async function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "turn contract-"));
  const dataDir = path.join(temp, "control");
  const cwd = path.join(temp, "workspace");
  fs.mkdirSync(cwd);
  const store = createJobStore({ dataDir, instanceId: "inst_" + process.pid + "_abcd" });
  const client = new Client({ name: "turn-test", version: "1" });
  t.after(async () => {
    await client.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  });
  // Leave each turn staged until the test runs the runner explicitly.
  const server = `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    childProcess.spawn = () => ({ once() {}, unref() {} });
    syncBuiltinESMExports();
    await import("./src/server.mjs");
  `;
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["--input-type=module", "-e", server], cwd: root,
    env: { PLUGIN_DATA: dataDir, CODEX_FORGE_DISABLE_UPDATE_CHECK: "1" },
  }));
  async function call(name, args = {}, expectError = false) {
    const result = await client.callTool({ name, arguments: { session_id: "here", ...args } });
    const text = result.content[0].text;
    assert.equal(!!result.isError, expectError, text);
    return text;
  }
  return { call, store, dataDir, cwd };
}

test("list wait commands pin all scoped running turns, including those past the display limit", async (t) => {
  const { call, store, dataDir } = await fixture(t);
  const opts = { include_wait_command: true };
  assert.doesNotMatch(await call("codex_status", opts), /--jobs/);
  const active = { sessionId: "here", status: "running", ownerInstanceId: "inst_" + process.pid + "_abcd" };
  const running = [
    { ...active, jobId: "first", whipCount: 0 },
    { ...active, jobId: "second", whipCount: 3, reasoningEffort: "persistent" },
  ];
  store.updateJobs((jobs) => {
    jobs.push(running[0], { ...active, jobId: "other", sessionId: "elsewhere" });
    for (let i = 0; i < 15; i++) jobs.push({ jobId: "done" + i, sessionId: "here", status: "completed" });
    jobs.push(running[1]);
    return [];
  });
  assert.doesNotMatch(await call("codex_status"), /--jobs/);
  for (const mode of ["any", "all", undefined]) {
    const text = await call("codex_status", { ...opts, wait_mode: mode });
    const expected = formatBatchWaitCommand({ scriptPath, dataDir, jobs: running, mode });
    assert.deepEqual(text.split("\n").filter((line) => line.startsWith("node ")), [expected]);
    assert.doesNotMatch(text, /--session|other/);
  }
  store.updateJobs((jobs) => {
    for (const job of jobs) if (job.sessionId === "here") job.status = "completed";
    return [];
  });
  assert.doesNotMatch(await call("codex_status", opts), /--jobs/);
});

test("a pinned status wait still reads the exact archive if the job advances before wakeup", async (t) => {
  const { call, store } = await fixture(t);
  const job = {
    jobId: "race", sessionId: "here", status: "running", whipCount: 0,
    ownerInstanceId: "inst_" + process.pid + "_abcd",
  };
  store.updateJobs((jobs) => { jobs.push(job); return []; });
  const request = { job_id: job.jobId, whip_count: 0 };
  const pending = call("codex_status", { ...request, wait_seconds: 5 });
  // A second request on the same transport lets the first enter its wait without a timer.
  assert.match(await call("codex_status", request), /status: running/);
  const ts = new Date().toISOString();
  const previous = { whipCount: 0, ts, status: "failed", error: "old error", text: "old partial", durationMs: 42 };
  store.updateJobs(([target]) => {
    Object.assign(target, {
      whipCount: 1, status: "completed", responses: [previous], lastResponse: "new reply", diffStat: "new diff",
    });
    return [{ ...job, status: previous.status, finishedAt: ts }];
  });
  const result = await pending;
  assert.match(result, /status: failed[\s\S]*turn_duration_ms: 42[\s\S]*old error[\s\S]*old partial/);
  assert.doesNotMatch(result, /new reply|new diff|running/);
  assert.match(await call("codex_status", { job_id: job.jobId }), /new diff[\s\S]*new reply/);
});

// Exercise runner claim, runtime completion and final persistence without launching Codex.
function runStagedTurn(store, durationMs) {
  const [job] = store.loadJobsStrict();
  const runner = `
    import { CodexAppServerClient } from "./src/codex-runtime.mjs";
    CodexAppServerClient.prototype.executeTurn = async (job, prompt) => {
      job.threadId = "test-thread";
      return { status: "completed", durationMs: ${durationMs}, items: [{ type: "agentMessage", text: "reply " + prompt }] };
    };
    await import("./scripts/job-runner.mjs");
  `;
  execFileSync(process.execPath, [
    "--input-type=module", "-e", runner, "--", "--data-dir", store.DATA_DIR, "--job", job.jobId,
    "--whip", String(job.whipCount), "--nonce", job.launchNonce,
  ], { cwd: root, timeout: 15_000, windowsHide: true });
  const [finished] = store.loadJobsStrict();
  assert.equal(finished.status, "completed", finished.error);
  return finished;
}

test("dispatch and whips pin reviewed turns, preserve archived replies and reset only turn timing", async (t) => {
  const { call, store, dataDir, cwd } = await fixture(t);
  const first = await call("codex_dispatch", { prompt: "zero", cwd, wait_seconds: 0, reasoning_effort: "max" });
  const [initial] = store.loadJobsStrict();
  const job_id = initial.jobId;
  assert.ok(first.includes(formatSingleWaitCommand({ scriptPath, dataDir, job: initial })));
  assert.equal(initial.turnStartedAt, initial.startedAt);
  const zero = runStagedTurn(store, 1234.6);
  assert.equal(zero.turnDurationMs, 1235);
  assert.equal(zero.responses[0].durationMs, 1235);

  const whip = (expected_whip_count, prompt, error) => call("codex_whip",
    { job_id, expected_whip_count, prompt, wait_seconds: 0 }, error);
  const status = (whip_count, error) => call("codex_status", { job_id, whip_count }, error);
  const before = fs.readFileSync(store.JOBS_FILE);
  assert.match(await whip(1, "stale", true), /^TURN_CHANGED:.*current.*0.*expected.*1/);
  assert.deepEqual(fs.readFileSync(store.JOBS_FILE), before);
  assert.deepEqual(fs.readdirSync(store.TURNS_DIR), []);

  assert.match(await whip(0, "one"), /--whip 1 --timeout 3600/);
  const [one] = store.loadJobsStrict();
  assert.equal(one.startedAt, zero.startedAt);
  assert.notEqual(one.turnStartedAt, zero.turnStartedAt);
  assert.equal(one.turnStartedAt, one.prompts.at(-1).ts);
  assert.equal(one.turnDurationMs, undefined);
  assert.equal(one.lastResponse, "");
  assert.match(await whip(0, "stale", true), /^TURN_CHANGED:/);
  assert.match(await status(1), /status: running/);
  const archived = await status(0);
  assert.match(archived, /status: completed[\s\S]*whip_count: 0[\s\S]*turn_duration_ms: 1235[\s\S]*reply zero/);
  assert.doesNotMatch(archived, /running|wait-job|reply one/);
  assert.match(await status(99, true), /^TURN_UNAVAILABLE:/);

  const finished = runStagedTurn(store, 0);
  assert.equal(finished.turnDurationMs, 0);
  assert.match(await whip(0, "stale", true), /^TURN_CHANGED:.*current.*1.*expected.*0/);
  assert.match(await status(1), /turn_duration_ms: 0[\s\S]*reply one/);
  assert.equal(await status(0), archived);
  assert.match(await whip(1, "two"), /--whip 2/);
  const two = runStagedTurn(store, undefined);
  assert.equal(two.startedAt, zero.startedAt);
  assert.notEqual(two.turnStartedAt, one.turnStartedAt);
  assert.equal(two.turnDurationMs, Date.parse(two.finishedAt) - Date.parse(two.turnStartedAt));
  assert.deepEqual(two.responses.map((r) => r.durationMs), [1235, 0, two.turnDurationMs]);
  assert.equal(await status(0), archived);
});

test("legacy timing matches the turn prompt and excludes review gaps when native duration is invalid", async () => {
  const startedAt = "2020-01-01T00:00:00.000Z";
  const ts = new Date(Date.now() - 5000).toISOString();
  const raw = {
    jobId: "legacy", status: "running", startedAt, whipCount: 1, events: [],
    prompts: [{ whipCount: 1, text: "new", ts }, { whipCount: 0, text: "old", ts: startedAt }],
  };
  assert.equal(summarizeJob(raw).turnStartedAt, ts);
  assert.equal(sanitizeJob({ ...raw, prompts: [] }).turnStartedAt, startedAt);
  for (const durationMs of [-1, NaN, Infinity, null]) {
    const job = sanitizeJob(raw);
    assert.equal(job.turnStartedAt, ts);
    const client = new CodexAppServerClient();
    client.executeTurn = async () => ({ status: "failed", durationMs });
    await client.runSingleTurn(job, "new");
    const elapsed = Date.parse(job.finishedAt) - Date.parse(ts);
    assert.equal(job.turnDurationMs, elapsed);
    assert.equal(job.responses[0].durationMs, elapsed);
    assert.equal(summarizeJob(sanitizeJob(job)).turnDurationMs, elapsed);
  }
});
