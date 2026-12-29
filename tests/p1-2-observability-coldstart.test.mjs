import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { probeCodexLaunchHint, redactDiagnostics, resolveCodexLaunchSpec } from "../src/codex-runtime.mjs";
import { createJobStore, sanitizeJob, summarizeJob } from "../src/job-store.mjs";

const root = new URL("../", import.meta.url);

function fixture(t) {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "observability-")));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  return createJobStore({ dataDir, instanceId: "inst_" + process.pid + "_test" });
}

function environment(t, changes) {
  for (const [key, value] of Object.entries(changes)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
}

test("diagnostics bound lines and characters, strip controls and mask credentials", () => {
  const text = redactDiagnostics([
    "\x1b[31merror\x1b[0m\x00 Bearer fake1 sk-proj-fake2 ghp_fake3 gho_fake4 AIzafake5",
    "API_KEY=fake6 token:fake7 Secret = fake8 password: fake9 api-key: fake10",
  ]);
  assert.match(text, /^error .*\[REDACTED\]/);
  assert.doesNotMatch(text, /fake|[\x00\x1b]/);
  assert.equal(redactDiagnostics(["old", ...Array(15).fill("new"), ""]), Array(15).fill("new").join("\n"));
  assert.equal(redactDiagnostics(["x".repeat(3000)]).length, 2000);
});

test("job reads discard invalid counters, unknown fields, derived values and stale diagnostics", () => {
  const job = sanitizeJob({
    jobId: "j", status: "completed", phase: "bogus", errorDiagnostics: "old",
    tokenUsage: {
      total: { totalTokens: Infinity, other: "junk" },
      last: { inputTokens: -1, cachedInputTokens: "42", outputTokens: 0.1, reasoningOutputTokens: NaN },
      modelContextWindow: -1, cacheHitRate: 1, contextUsageRatio: 2,
    },
  });
  assert.equal(job.phase, "terminal");
  assert.ok(!("errorDiagnostics" in job));
  assert.deepEqual(Object.values(job.tokenUsage.total), Array(6).fill(0));
  assert.deepEqual(Object.values(job.tokenUsage.last), Array(6).fill(0));
  assert.equal(job.tokenUsage.cacheHitRate, null);
  assert.equal(job.tokenUsage.contextUsageRatio, null);
  assert.equal(job.tokenUsage.modelContextWindow, null);
});

// Run the actual runner, replacing only the app-server process with in-memory stdio.
async function simulatedRunner() {
  const { default: cp } = await import("node:child_process");
  const { syncBuiltinESMExports } = await import("node:module");
  const { PassThrough } = await import("node:stream");
  const { EventEmitter } = await import("node:events");
  const { default: fs } = await import("node:fs");
  const trace = (value) => fs.appendFileSync(process.env.TRACE, value + "\n");
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (to.endsWith("jobs.json")) trace(JSON.parse(fs.readFileSync(to))[0].phase);
  };
  cp.spawn = () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    const send = (msg) => child.stdout.write(JSON.stringify(msg) + "\n");
    child.stdin.on("data", (line) => {
      const { method, id } = JSON.parse(line);
      trace(method);
      if (id === undefined) return;
      if (method === "model/list") return send({ id, result: [{ id: "updated" }] });
      if (method === "thread/start") return send({ id, result: { thread: { id: "th" } } });
      if (method !== "turn/start") return send({ id, result: {} });
      child.stderr.write("notice Bear");
      child.stderr.write("er fake-secret\n");
      const status = process.env.OUTCOME;
      if (status === "exit") {
        child.emit("exit", 1, null);
        child.emit("close");
        return;
      }
      const notify = (method, params) => send({ method, params: { threadId: "th", ...params } });
      if (status === "legacy") {
        send({ id, result: { turn: { id: "t" } } });
        return notify("turn/completed", { turn: { id: "t", status: "completed", items: [] } });
      }
      // Early notifications must be replayed only for the matching turn.
      notify("thread/compacted", { turnId: "other" });
      notify("model/rerouted", { turnId: "t", fromModel: "a", toModel: "b", reason: "r".repeat(140) });
      send({ id, result: { turn: { id: "t" } } });
      notify("thread/compacted", {});
      notify("thread/compacted", { turnId: "t" });
      notify("thread/tokenUsage/updated", {
        turnId: "t", tokenUsage: {
          total: { totalTokens: 31639 }, last: { inputTokens: 16154, cachedInputTokens: 15460 },
          modelContextWindow: 256000,
        },
      });
      notify("turn/completed", { turn: { id: "t", status, items: [] } });
    });
    return child;
  };
  syncBuiltinESMExports();
  await import("./scripts/job-runner.mjs");
}

async function run(t, outcome, cache = "fresh") {
  const store = fixture(t);
  environment(t, { CODEX_BINARY_PATH: process.execPath });
  const { sourceKey } = await resolveCodexLaunchSpec();
  const entry = store.saveCachedModels(store.loadCachedModels(), cache === "changed" ? "old" : sourceKey);
  if (cache === "stale") {
    fs.writeFileSync(store.MODELS_FILE, JSON.stringify({ ...entry, updatedAt: new Date(0).toISOString() }));
  }
  const input = { jobId: "j", whipCount: 0, launchNonce: "n", worktree: true, prompt: "test" };
  store.writeTurnInput("j", 0, "n", input);
  store.updateJobs((jobs) => {
    jobs.push({ jobId: "j", launchNonce: "n", phase: "launch", status: "running", cwd: store.DATA_DIR, sandbox: "read-only" });
    return [];
  });
  const trace = path.join(store.DATA_DIR, "trace");
  execFileSync(process.execPath, [
    "--input-type=module", "-e", "await (" + simulatedRunner + ")()", "--",
    "--data-dir", store.DATA_DIR, "--job", "j", "--whip", "0", "--nonce", "n",
  ], { cwd: root, windowsHide: true, timeout: 15000, env: { ...process.env, OUTCOME: outcome, TRACE: trace } });
  assert.doesNotMatch(fs.readFileSync(store.JOBS_FILE, "utf8"), /fake-secret/);
  return { store, job: store.loadJobsStrict()[0], trace: fs.readFileSync(trace, "utf8").trim().split("\n"), entry };
}

async function server(t, store, script = "") {
  const client = new Client({ name: "observability-test", version: "1" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root,
    args: ["--input-type=module", "-e", script + '\nawait import("./src/server.mjs");'],
    env: { PLUGIN_DATA: store.DATA_DIR, CODEX_FORGE_DISABLE_UPDATE_CHECK: "1", CODEX_BINARY_PATH: process.execPath },
  }));
  return async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0].text);
    return result.content[0].text;
  };
}

test("runner persists six phases, token usage, reroute and compactions, skips a fresh matching catalog", async (t) => {
  const { store, job, trace, entry } = await run(t, "completed");
  assert.deepEqual([...new Set(trace.filter((v) => !v.includes("/") && !v.startsWith("init")))],
    ["launch", "checkout", "connect", "running", "snapshot", "terminal"]);
  assert.equal(trace.includes("model/list"), false);
  assert.deepEqual(store.loadCachedModels({ withMetadata: true }), entry);
  const summary = summarizeJob(job);
  assert.equal(summary.phase, "terminal");
  assert.equal(summary.status, "completed");
  assert.equal(summary.compactionCount, 2);
  assert.deepEqual(summary.reroutedModel, { fromModel: "a", toModel: "b", reason: "r".repeat(120) });
  assert.deepEqual(job.events.map((e) => e.type).filter((v) => ["reroute", "compact"].includes(v)),
    ["reroute", "compact", "compact"]);
  assert.equal(summary.tokenUsage.cacheHitRate, 0.957);
  assert.equal(summary.tokenUsage.contextUsageRatio, 0.0631);
  assert.deepEqual(job.responses[0].tokenUsage, summary.tokenUsage);
  assert.ok(!("errorDiagnostics" in job));
  const call = await server(t, store);
  const status = await call("codex_status", { job_id: "j" });
  assert.match(status, /tokens: total=31639, last_in=16154 \(cache 95\.7%\), reasoning=0, ctx=6\.3%/);
  assert.doesNotMatch(status, /notice|stderr/);
});

test("older CLIs can complete without telemetry", async (t) => {
  const { job } = await run(t, "legacy");
  assert.equal(job.status, "completed");
  assert.equal(job.phase, "terminal");
  for (const key of ["tokenUsage", "reroutedModel", "compactionCount", "errorDiagnostics"]) {
    assert.ok(!(key in job));
  }
  assert.ok(!("tokenUsage" in job.responses[0]));
});

for (const [outcome, cache] of [["failed", "stale"], ["interrupted", "changed"], ["exit", "changed"]]) {
  test("runner redacts " + outcome + " stderr and refreshes a " + cache + " catalog", async (t) => {
    const { store, job, trace } = await run(t, outcome, cache);
    assert.equal(job.status, outcome === "interrupted" ? "aborted" : "failed");
    assert.deepEqual(trace.filter((v) => v === "model/list"), ["model/list"]);
    assert.equal(store.loadCachedModels()[0].id, "updated");
    assert.equal(summarizeJob(job).errorDiagnostics, "notice Bearer [REDACTED]");
    if (outcome === "failed") {
      const call = await server(t, store);
      assert.match(await call("codex_status", { job_id: "j" }), /stderr: notice Bearer \[REDACTED\]/);
    }
  });
}

test("only verified discovery paths bypass AppX and hint data cannot override launch arguments", async (t) => {
  const { DATA_DIR: dir } = fixture(t);
  const windows = process.platform === "win32";
  const name = windows ? "codex.exe" : "codex";
  function binary(...parts) {
    const executable = path.join(dir, ...parts);
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(executable, "test", { mode: 0o755 });
    const { size, mtimeMs } = fs.statSync(executable);
    return { executable, size, mtimeMs };
  }
  const fallback = windows
    ? binary("WindowsApps", "OpenAI.Codex_1.0_x64", "app", "resources", name)
    : binary("first", name);
  const hint = binary("bin", name);
  const other = binary("untrusted", name);
  environment(t, {
    CODEX_FORGE_USE_MEMORIES: "0", CODEX_BINARY_PATH: "", SystemRoot: dir, ProgramW6432: dir, APPDATA: dir,
    PATH: [path.dirname(fallback.executable), path.dirname(hint.executable)].join(path.delimiter),
  });
  const stat = t.mock.method(fs.promises, "stat");
  const triedPowerShell = () => stat.mock.calls.some((c) => c.arguments[0].endsWith("powershell.exe"));
  const spec = await resolveCodexLaunchSpec({ hint: { ...hint, args: ["extra"], sourceKey: "forged" } });
  assert.equal(spec.command, hint.executable);
  assert.deepEqual(spec.args, ["app-server", "--stdio", "--disable", "memories"]);
  assert.notEqual(spec.sourceKey, "forged");
  if (windows) {
    const js = binary("npm", "node_modules", "@openai", "codex", "bin", "codex.js");
    const npm = await resolveCodexLaunchSpec({ hint: js });
    assert.equal(npm.command, process.execPath);
    assert.deepEqual(npm.args, [js.executable, "app-server", "--stdio", "--disable", "memories"]);
    assert.equal((await resolveCodexLaunchSpec({ hint: fallback })).command, fallback.executable);
    assert.equal(triedPowerShell(), false);
  }
  for (const invalid of [other, { ...hint, size: 99 }, { ...hint, mtimeMs: 1 }, { ...hint, executable: name }]) {
    assert.equal((await resolveCodexLaunchSpec({ hint: invalid })).command, fallback.executable);
  }
  if (windows) assert.equal(triedPowerShell(), true);
  const realpath = fs.promises.realpath;
  t.mock.method(fs.promises, "realpath", (file) => file === hint.executable ? other.executable : realpath(file));
  assert.equal((await resolveCodexLaunchSpec({ hint: { ...other, executable: hint.executable } })).command,
    fallback.executable);
  process.env.CODEX_BINARY_PATH = other.executable;
  assert.equal((await resolveCodexLaunchSpec({ hint })).command, other.executable);
  const probed = await probeCodexLaunchHint();
  assert.deepEqual(probed, { ...other, sourceKey: (await resolveCodexLaunchSpec()).sourceKey, resolvedAt: probed.resolvedAt });
});

test("monitor and dispatch share nonblocking discovery, whip uses the hint, expired hints are omitted", async (t) => {
  const { store } = await run(t, "failed");
  const log = path.join(store.DATA_DIR, "probes");
  // Hold the first probe until dispatch has already staged its cold input.
  const call = await server(t, store, `
    import fs from "node:fs";
    import cp from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const realpath = fs.promises.realpath;
    fs.promises.realpath = async (file) => {
      if (file !== process.execPath) return realpath(file);
      fs.appendFileSync(${JSON.stringify(log)}, "probe\\n");
      await gate;
      return fs.realpathSync(file);
    };
    fs.promises.stat = async file => fs.statSync(file);
    let launches = 0;
    cp.spawn = () => {
      release();
      if (++launches === 2) {
        const now = Date.now();
        Date.now = () => now + 61000;
      }
      return { once() {}, unref() {} };
    };
    syncBuiltinESMExports();
  `);
  const inputFor = (job) => store.readTurnInput(job.jobId, job.whipCount, job.launchNonce);
  const args = { prompt: "test", sandbox: "read-only", wait_seconds: 0 };
  assert.equal(fs.existsSync(log), false);
  await call("open_codex_monitor", {});
  await call("codex_dispatch", args);
  const [cold] = store.loadJobsStrict();
  assert.equal(cold.phase, "launch");
  assert.ok(!inputFor(cold).codexHint);
  await call("codex_whip", { ...args, job_id: "j" });
  const whip = store.loadJobsStrict().find((job) => job.jobId === "j");
  assert.equal(whip.phase, "launch");
  assert.equal(whip.errorDiagnostics, undefined);
  assert.equal(whip.tokenUsage, undefined);
  assert.equal(whip.reroutedModel, undefined);
  assert.equal(whip.responses[0].tokenUsage.total.totalTokens, 31639);
  assert.equal(inputFor(whip).codexHint.sourceKey, (await resolveCodexLaunchSpec()).sourceKey);
  assert.equal(fs.readFileSync(log, "utf8"), "probe\n");
  await call("codex_dispatch", args);
  assert.ok(!inputFor(store.loadJobsStrict()[0]).codexHint);
  assert.equal(fs.readFileSync(log, "utf8"), "probe\nprobe\n");
});
