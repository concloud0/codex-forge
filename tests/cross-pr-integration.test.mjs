import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { StoreCorruptError } from "../src/atomic-file.mjs";
import { boardKey, readBoard } from "../src/board-store.mjs";
import { buildSandboxPolicy, CodexAppServerClient, collectGitInfo, prepareWorktree } from "../src/codex-runtime.mjs";
import { execGit, gitEnvironment, resolveGitExecutable, streamGit, taskkillExecutable, worktreeGit } from "../src/git-exec.mjs";
import {
  createJobStore, hasWorktreeUsage, isPidAlive, sharedWorktreeLock, summarizeJob,
} from "../src/job-store.mjs";
import { createJobPoller } from "../src/server-polling.mjs";
import { createWorktreeCleanup } from "../src/worktree-cleanup.mjs";

const serverPath = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
const runnerPath = fileURLToPath(new URL("../scripts/job-runner.mjs", import.meta.url));
const waiterPath = fileURLToPath(new URL("../scripts/wait-job.mjs", import.meta.url));
const windows = process.platform === "win32";
const instanceId = "inst_" + process.pid + "_cab";
const foreign = "inst_" + process.pid + "_daf";
const dead = "inst_2147483647_dead";

function git(cwd, args, input) {
  return execFileSync(resolveGitExecutable(cwd), [
    "-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "core.autocrlf=false", ...args,
  ], { input, env: gitEnvironment(), encoding: "utf8", windowsHide: true, stdio: "pipe" }).trim();
}

function update(store, change, options) {
  store.updateJobs((jobs) => { change(jobs); return []; }, options);
}

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fusion-")));
  const repo = path.join(root, "repo");
  const dataDir = path.join(root, "control");
  fs.mkdirSync(repo);
  const store = createJobStore({ instanceId, dataDir });
  const clients = [];
  const oldRoots = process.env.CODEX_FORGE_ALLOWED_ROOTS;
  delete process.env.CODEX_FORGE_ALLOWED_ROOTS;
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (oldRoots !== undefined) process.env.CODEX_FORGE_ALLOWED_ROOTS = oldRoots;
    await Promise.all(clients.map((client) => client.close()));
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  // Exercise the real SDK transport, tool schemas and persistent store. Only
  // detach-launch is recorded instead of starting a local Codex process.
  const log = path.join(root, "launches.jsonl");
  const recorder = `import cp from "node:child_process";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const spawn = cp.spawn;
    cp.spawn = (cmd, args, options) => {
      if (!args.includes("--detach-launch")) return spawn(cmd, args, options);
      const arg = (name) => args[args.indexOf(name) + 1];
      const launch = { jobId: arg("--job"), nonce: arg("--nonce"), args,
        root: options.env.CODEX_FORGE_ALLOWED_ROOTS,
        locked: fs.existsSync(${JSON.stringify(store.JOBS_LOCK)}) };
      fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(launch) + "\\n");
      return { once() {}, unref() {} };
    };
    syncBuiltinESMExports();`;
  function launches() {
    return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse) : [];
  }
  async function connect(roots, beforeInitialized) {
    store.saveCachedModels([{ id: "test", displayName: "Test", efforts: ["high"] }], "test");
    store.recordRateLimitsFailure({ cooldownMs: 3_600_000 });
    const client = new Client({ name: "fusion", version: "1" }, { capabilities: roots ? { roots: {} } : {} });
    clients.push(client);
    if (roots) client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: (await roots()).map((dir) => ({ uri: pathToFileURL(dir).href })),
    }));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "data:text/javascript," + encodeURIComponent(recorder), serverPath, "--data-dir", dataDir],
      env: { ...process.env, CODEX_HOME: dataDir, CODEX_FORGE_DISABLE_UPDATE_CHECK: "1" },
    });
    if (beforeInitialized) {
      const send = transport.send.bind(transport);
      transport.send = async (message) => {
        if (message.method === "notifications/initialized") beforeInitialized();
        return send(message);
      };
    }
    await client.connect(transport);
    await client.listTools();
    return (name, args, meta) => client.callTool({ name, arguments: args, _meta: meta });
  }
  return { root, repo, dataDir, store, connect, launches };
}

function initRepo(repo) {
  git(repo, ["init", "-q", "-b", "main"]);
  const entries = [["tracked", "base\n"], [".gitignore", "*.private\ncache/\n"],
    [".gitattributes", "tracked filter=guard\n"]].map(([name, text]) => {
    const blob = git(repo, ["hash-object", "-w", "--stdin"], text);
    return "100644 blob " + blob + "\t" + name + "\n";
  });
  const head = git(repo, ["commit-tree", git(repo, ["mktree"], entries.join("")), "-m", "base"]);
  git(repo, ["update-ref", "HEAD", head]);
  return head;
}

function checkout(t) {
  const ctx = fixture(t);
  const { repo, store } = ctx;
  const head = initRepo(repo);
  const tree = path.join(store.WORKTREES_DIR, "job");
  git(repo, ["worktree", "add", "-q", "--detach", tree]);
  update(store, (jobs) => jobs.push({
    jobId: "job", status: "completed", sessionId: "s", threadId: "thread", whipCount: 1, cwd: tree,
    originRepoRoot: repo, originGitCommonDir: path.join(repo, ".git"), worktreeBase: head, worktreePath: tree,
  }));
  const { cleanupJobWorktree } = createWorktreeCleanup({ store, instanceId, requireModelConfirmation: true });
  const cleanup = (confirmation, source = "app") => cleanupJobWorktree({
    source, jobId: "job", sessionId: "s", scope: "session", whipCount: 1,
    force: confirmation !== undefined, confirmation,
  });
  return { ...ctx, head, tree, cleanup };
}

function success(result) {
  assert.ok(!result.isError, result.content[0].text);
  return result.structuredContent;
}

function rejected(result, code) {
  assert.equal(result.isError, true, result.content[0].text);
  if (code) assert.equal(result.structuredContent?.code, code);
  return result.structuredContent;
}

function assertReleased(store) {
  assert.equal(fs.existsSync(store.JOBS_LOCK), false);
  assert.equal(fs.existsSync(store.SETTINGS_LOCK), false);
  const job = store.loadJobs().find((candidate) => candidate.jobId === "job");
  assert.equal(job.worktreeCleanupOwner, undefined);
  assert.equal(job.worktreeCleanupRemoving, undefined);
}

test("X01 A×B×C: both the stage digest and filter discovery stream an index larger than 64 MiB", async (t) => {
  const { repo, tree, head, cleanup } = checkout(t);
  // Reuse a single tree object. Sparse checkout leaves only the small base files
  // on disk, while ls-files still enumerates 400,000 stage records.
  const blob = git(repo, ["rev-parse", "HEAD:tracked"]);
  const subtree = git(repo, ["mktree"], Array.from({ length: 1000 }, (_, i) =>
    "100644 blob " + blob + "\t" + "x".repeat(115) + i + "\n").join(""));
  git(repo, ["fast-import", "--quiet"], [
    "commit refs/heads/large", "committer Test <test@example.org> 1700000000 +0000",
    "data 5", "large", "from " + head,
    ...Array.from({ length: 400 }, (_, i) => "M 040000 " + subtree + " unpopulated/" + i), "", "done", "",
  ].join("\n"));
  git(tree, ["sparse-checkout", "set", "--no-cone", "/tracked", "/.gitignore", "/.gitattributes"]);
  git(tree, ["update-ref", "HEAD", "refs/heads/large"]);
  git(tree, ["read-tree", "-mu", "HEAD"]);
  let bytes = 0;
  for await (const chunk of streamGit(tree, ["ls-files", "--stage", "-z"])) {
    assert.ok(Buffer.isBuffer(chunk));
    bytes += chunk.length;
  }
  assert.ok(bytes > 64 * 1024 * 1024, "stage byte length " + bytes);
  const status = await execGit(tree, ["status", "--porcelain=v1", "-z"], { encoding: "buffer" });
  assert.deepEqual(status, Buffer.alloc(0));
  await assert.rejects(execGit(tree, ["rev-parse", "--verify", "refs/heads/absent"], { encoding: "buffer" }), (error) => {
    assert.equal(error.code, 128);
    assert.equal(error.killed, false);
    assert.equal(error.signal, null);
    assert.ok(Buffer.isBuffer(error.stdout) && Buffer.isBuffer(error.stderr));
    assert.ok(error.stderr.length);
    return true;
  });
  assert.equal((await cleanup()).code, "REMOVED");
});

test("X02 A×B×C: mixed risks bind ignored files and each populated submodule once, with filters disabled", async (t) => {
  const { repo, tree, head, cleanup, root } = checkout(t);
  const moduleDir = path.join(tree, "module");
  git(tree, ["clone", "-q", "--no-local", repo, moduleDir]);
  git(tree, ["update-index", "--add", "--cacheinfo", "160000", head, "module"]);
  const marker = path.join(root, "filter-ran");
  git(moduleDir, ["config", "filter.guard.clean", 'echo called > "' + marker.replaceAll("\\", "/") + '"; cat']);
  fs.writeFileSync(path.join(moduleDir, "tracked"), "dirty\n");
  fs.mkdirSync(path.join(tree, "cache"));
  const ignored = path.join(tree, "cache", "private");
  fs.writeFileSync(ignored, "one");
  git(repo, ["update-ref", "-d", "refs/heads/main", head]); // HEAD still equals worktreeBase.
  const open = fsp.open;
  let visits = 0;
  t.mock.method(fsp, "open", (file, ...args) => {
    if (file === path.join(moduleDir, "tracked")) visits++;
    return open(file, ...args);
  });
  const first = await cleanup();
  assert.equal(first.risk, "unmerged+uncommitted+ignored+submodule");
  assert.equal(visits, 1);
  assert.ok(first.confirmation);
  fs.writeFileSync(ignored, "two");
  assert.equal((await cleanup(first.confirmation)).code, "STALE_CONFIRMATION");
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.readFileSync(ignored, "utf8"), "two");
});

test("X03 A×B: unknown-filter confirmation covers all bytes, safe HEAD and staged-only changes", async (t) => {
  const { repo, tree, cleanup, head } = checkout(t);
  git(repo, ["config", "filter.bad=name.smudge", "cat"]);
  const file = path.join(tree, "tracked");
  for (const change of [
    () => fs.writeFileSync(file, "edit\n"),
    () => git(tree, ["update-index", "--cacheinfo", "100644", git(repo, ["hash-object", "-w", "--stdin"], "index"), "tracked"]),
    () => {
      const next = git(repo, ["commit-tree", "HEAD^{tree}", "-p", head, "-m", "reachable"]);
      git(repo, ["update-ref", "refs/heads/main", next]);
      git(tree, ["update-ref", "HEAD", next]);
    },
  ]) {
    const challenge = await cleanup();
    assert.equal(challenge.risk, "unknown-filter");
    assert.ok(challenge.confirmation);
    change();
    assert.equal((await cleanup(challenge.confirmation)).code, "STALE_CONFIRMATION");
    assert.ok(fs.existsSync(file));
  }
  assert.equal((await cleanup((await cleanup()).confirmation)).code, "REMOVED");
});

test("X04 B×C: late CLEAN to ignored-only DIRTY returns a usable, content-bound confirmation", async (t) => {
  const { store, tree, cleanup } = checkout(t);
  const updateJobs = store.updateJobs;
  const hook = t.mock.method(store, "updateJobs", (...args) => {
    updateJobs(...args);
    if (store.loadJobs()[0].worktreeCleanupRemoving) {
      hook.mock.restore();
      fs.writeFileSync(path.join(tree, "late.private"), "keep");
    }
  });
  const first = await cleanup();
  assert.equal(first.code, "DIRTY");
  assert.equal(first.risk, "ignored");
  assert.ok(first.confirmation);
  assertReleased(store);
  assert.equal((await cleanup(first.confirmation)).code, "REMOVED");
  assert.equal(fs.existsSync(tree), false);
});

test("X05 A×B×C: a model force rechecks settings after config, then launches under both nonblocking locks", async (t) => {
  const { store, tree, cleanup, dataDir } = checkout(t);
  const other = createJobStore({ dataDir, instanceId: foreign });
  fs.writeFileSync(path.join(tree, "new"), "keep");
  const model = (token) => cleanup(token, "model");
  const first = await model();
  assert.ok(first.confirmation);
  const link = fs.linkSync;
  let inject = true;
  const hook = t.mock.method(fs, "linkSync", (source, target) => {
    if (target === store.SETTINGS_LOCK && inject && fs.existsSync(store.JOBS_LOCK) &&
        store.loadJobs()[0].worktreeCleanupRemoving) {
      inject = false;
      other.updateSettingsLocked((settings) => { settings.sandbox = "read-only"; });
    }
    return link(source, target);
  });
  const calls = [];
  let editDuringPrep = false;
  let checkedReachability = false;
  // Both the module-bound promisified execFile and streaming spawn ultimately
  // use this method. Replacing the module export alone misses host config.
  const { spawn } = childProcess.ChildProcess.prototype;
  t.mock.method(childProcess.ChildProcess.prototype, "spawn", function (options) {
    const { args } = options;
    const jobs = fs.existsSync(store.JOBS_LOCK);
    const settings = fs.existsSync(store.SETTINGS_LOCK);
    const name = args.includes("remove") ? "remove" : args.includes("--show-scope") ? "host-config"
      : args.includes("ls-files") ? "stream" : "probe";
    calls.push({ name, jobs, settings });
    if (editDuringPrep && args.includes("for-each-ref") && store.loadJobs()[0].worktreeCleanupRemoving) {
      checkedReachability = true;
    }
    if (editDuringPrep && checkedReachability && name === "host-config") {
      editDuringPrep = false;
      fs.writeFileSync(path.join(tree, "new"), "edit");
    }
    return spawn.call(this, options);
  });
  assert.equal((await model(first.confirmation)).code, "SANDBOX_DENIED");
  assert.equal(inject, false);
  hook.mock.restore();
  assert.equal(calls.some((call) => call.name === "remove"), false);
  assertReleased(store);
  assert.ok(fs.existsSync(tree));
  other.updateSettingsLocked((settings) => { settings.sandbox = "workspace-write"; });
  const second = await model();
  editDuringPrep = true;
  assert.equal((await model(second.confirmation)).code, "STALE_CONFIRMATION");
  assert.equal(editDuringPrep, false);
  assert.equal(fs.readFileSync(path.join(tree, "new"), "utf8"), "edit");
  assert.equal((await model((await model()).confirmation)).code, "REMOVED");
  assert.ok(calls.some(({ name }) => name === "host-config"));
  assert.ok(calls.some(({ name }) => name === "stream"));
  assert.deepEqual(calls.filter(({ jobs, settings }) => jobs || settings), [
    { name: "remove", jobs: true, settings: true },
  ]);
  assertReleased(store);
});

test("X06 A×B×C: a partial orphan rm must rediscover a restored lock even when the pointer vanished", async (t) => {
  const { store, tree, repo, cleanup } = checkout(t);
  const backup = repo + ".away";
  git(repo, ["worktree", "lock", tree]);
  fs.renameSync(repo, backup);
  const file = path.join(tree, "keep");
  fs.writeFileSync(file, "retained");
  const challenge = await cleanup(undefined, "model");
  assert.equal(challenge.code, "ORPHAN");
  const remove = t.mock.method(fsp, "rm", async (dir) => {
    assert.equal(dir, tree);
    assert.ok(fs.existsSync(store.JOBS_LOCK) && fs.existsSync(store.SETTINGS_LOCK));
    fs.unlinkSync(path.join(tree, ".git"));
    fs.renameSync(backup, repo);
    throw Object.assign(new Error("partial removal"), { code: "EBUSY" });
  });
  assert.equal((await cleanup(challenge.confirmation, "model")).code, "GIT_LOCKED");
  assert.equal(remove.mock.callCount(), 1);
  assert.equal(fs.readFileSync(file, "utf8"), "retained");
  assertReleased(store);
});

test("X07 B×C×D×E: corruption blocks recovery, locks, leases and FIFO; valid future fields survive repair", (t) => {
  const { store, root } = fixture(t);
  const now = Date.now();
  const beat = now - 200_000;
  const cwd = path.join(root, "worktrees", "preserved");
  fs.mkdirSync(cwd, { recursive: true });
  const suspect = { since: now - 16_000, beat };
  const jobs = [
    { jobId: "same", status: "running", ownerInstanceId: foreign, heartbeatAt: new Date(beat).toISOString(), heartbeatSuspicion: suspect },
    { jobId: "pending", status: "running", launchNonce: "go", launchDeadlineAt: new Date(now + 30000).toISOString() },
    { jobId: "dead", status: "running", ownerInstanceId: dead },
  ];
  const corrupt = [
    { jobId: "same", status: "running", whipCount: null, cwd, ownerInstanceId: foreign, opaque: ["raw"] },
    { jobId: "pending", status: "future", whipCount: 0, worktreeCleanupRemoving: true },
    { jobId: "opaque", status: "completed", responses: [{ text: "no turn" }] },
  ];
  jobs[0].opaque = { future: ["raw"] };
  jobs[2].extension = { version: 2 };
  const damaged = JSON.stringify([...jobs, ...corrupt]);
  fs.writeFileSync(store.JOBS_FILE, damaged);
  store.writeTurnInput("pending", 0, "go", { prompt: "keep" });
  const sidecar = store.heartbeatPath("same", 0);
  fs.writeFileSync(sidecar, JSON.stringify({ ownerInstanceId: foreign, heartbeatAt: new Date(beat).toISOString() }));
  const mkdir = fs.mkdirSync;
  const touched = [];
  t.mock.method(fs, "mkdirSync", (dir, ...args) => {
    if (dir.includes(".hb.lock")) touched.push(path.basename(dir));
    return mkdir(dir, ...args);
  });
  assert.throws(() => store.loadJobsStrict(), StoreCorruptError);
  assert.throws(() => store.reconcileStaleJobs({ now, relaunchUnclaimed: true, pruneHistory: false }), StoreCorruptError);
  assert.throws(() => update(store, (list) => list.push({ jobId: "opaque", status: "running", cwd })), StoreCorruptError);
  assert.throws(() => store.sweepExpiredTurnInputs(0), StoreCorruptError);
  assert.deepEqual(store.readTurnInput("pending", 0, "go"), { prompt: "keep" });
  assert.deepEqual(touched, []);
  assert.equal(fs.readFileSync(store.JOBS_FILE, "utf8"), damaged);
  assert.ok(fs.existsSync(sidecar));
  assert.equal(store.readCompletionSignal("same", 0), undefined);
  assert.equal(store.readCompletionSignal("dead", 0), undefined);
  assert.equal(hasWorktreeUsage(cwd), false);

  // Repair the invalid records explicitly. Keep a fresh heartbeat and exercise normal recovery.
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify(jobs));
  fs.writeFileSync(sidecar, JSON.stringify({ ownerInstanceId: foreign, heartbeatAt: new Date(now).toISOString() }));
  const result = store.reconcileStaleJobs({ now, pruneHistory: false });
  assert.equal(result.recoveredCount, 1);
  assert.equal(result.changed, true);
  assert.equal(store.loadJobsStrict()[0].heartbeatSuspicion, undefined);
  assert.equal(store.readCompletionSignal("dead", 0).status, "aborted");
  update(store, (list) => {
    for (let i = 0; i < 60; i++) list.push({ jobId: "done" + i, status: "completed" });
  });
  const retained = store.loadJobsStrict();
  assert.equal(retained.length, 52);
  assert.deepEqual(retained[0].opaque, jobs[0].opaque);
  assert.deepEqual(retained[2].extension, jobs[2].extension);
  assert.ok(fs.existsSync(sidecar));
  assert.equal(hasWorktreeUsage(cwd), false);
});

test("X08 B×C×D: suspicion alone refreshes the MCP snapshot and respects pruneHistory=false", async (t) => {
  const { store, connect } = fixture(t);
  const call = await connect();
  const now = Date.now();
  const old = new Date(now - 200_000).toISOString();
  const jobs = [{ jobId: "suspect", status: "running", sessionId: "s", ownerInstanceId: foreign, heartbeatAt: old },
    ...Array.from({ length: 51 }, (_, i) => ({ jobId: "foreign" + i, status: "completed", sessionId: "other" }))];
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify(jobs));
  const first = store.reconcileStaleJobs({ now, pruneHistory: false });
  assert.equal(first.changed, true);
  assert.equal(first.recoveredCount, 0);
  assert.equal(store.loadJobs().length, 52);
  assert.equal(store.reconcileStaleJobs({ now: now + 1 }).changed, false);
  assert.equal(store.writeHeartbeat("suspect", 0, foreign, new Date(now).toISOString()), true);
  // Clearing the suspicion commits and evicts one terminal. A snapshot based
  // on recoveredCount would still report 52.
  const snap = success(await call("app_get_snapshot", { scope: "session", session_id: "s" }));
  assert.equal(snap.counts.all, 51);
  assert.equal(snap.selectedJob.status, "running");
  assert.equal(store.loadJobs()[0].heartbeatSuspicion, undefined);
  assert.equal(store.loadJobs().length, 51);
});

function waitFor(store, args, preload) {
  return JSON.parse(execFileSync(process.execPath, [
    ...(preload ? ["--import", "data:text/javascript," + encodeURIComponent(preload)] : []),
    waiterPath, "--data-dir", store.DATA_DIR, "--timeout", "1", ...args,
  ], { windowsHide: true, encoding: "utf8", timeout: 10_000 }));
}

test("X09 B×C×D: live-PID leases survive stale recovery, missing signals and history clear in another store", async (t) => {
  const { tree, cleanup } = checkout(t);
  const { store, connect } = fixture(t);
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
  const exit = once(child, "exit");
  await once(child, "spawn");
  const key = createHash("sha256").update(windows ? tree.toLowerCase() : tree).digest("hex");
  const dir = path.join(os.tmpdir(), "codex-forge-usage-" + key);
  try {
    const now = Date.now();
    update(store, (jobs) => jobs.push({
      jobId: "other", status: "running", sessionId: "b", whipCount: 4, cwd: path.join(tree, "child"),
      ownerInstanceId: "inst_" + child.pid + "_abc", heartbeatAt: new Date(now - 200_000).toISOString(),
    }));
    assert.equal(store.reconcileStaleJobs({ now }).changed, true);
    assert.equal(store.reconcileStaleJobs({ now: now + 14999 }).recoveredCount, 0);
    assert.equal(store.reconcileStaleJobs({ now: now + 15000 }).recoveredCount, 1);
    fs.unlinkSync(path.join(store.SIGNALS_DIR, store.signalName("other", 4)));
    const recovered = waitFor(store, ["--job", "other", "--whip", "4"]);
    assert.equal(recovered.status, "aborted");
    assert.match(recovered.error, /心跳/);
    const call = await connect();
    assert.deepEqual(success(await call("app_clear_history", { session_id: "b" })).clearedJobIds, ["other"]);
    const [lease] = fs.readdirSync(dir);
    const old = new Date(now - 200_000);
    fs.utimesSync(path.join(dir, lease), old, old);
    assert.equal((await cleanup()).code, "BUSY");
  } finally {
    child.stdin.end();
    await exit;
  }
  assert.equal((await cleanup()).code, "REMOVED");
  assert.equal(fs.existsSync(dir), false);
});

// Replay the exact MCP launch arguments in a foreground process so every
// claim, input check, cleanup and completion runs in job-runner.mjs. Only
// the external engine turn is replaced.
function runRecordedRunner(launch, engine) {
  assert.equal(launch.args[0], runnerPath);
  const env = { ...process.env };
  if (launch.root) env.CODEX_FORGE_ALLOWED_ROOTS = launch.root;
  const runtime = new URL("../src/codex-runtime.mjs", import.meta.url).href;
  const store = new URL("../src/job-store.mjs", import.meta.url).href;
  const prelude = `import { CodexAppServerClient } from ${JSON.stringify(runtime)};
    import { createJobStore, hasWorktreeUsage } from ${JSON.stringify(store)};
    import fs from "node:fs";
    import path from "node:path";
    const dataDir = process.argv[process.argv.indexOf("--data-dir") + 1];
    const store = createJobStore({ dataDir, instanceId: "inst_" + process.pid + "_cad" });
    ${engine}`;
  const result = spawnSync(process.execPath, [
    "--import", "data:text/javascript," + encodeURIComponent(prelude),
    ...launch.args.filter((arg) => arg !== "--detach-launch"),
  ], { windowsHide: true, encoding: "utf8", env, timeout: 15_000 });
  assert.ifError(result.error);
  return result;
}

test("X10 A×B×C×D: recover bound turns before and after initialize, never stale identities or corrupt collisions", async (t) => {
  const { store, repo, connect, launches } = fixture(t);
  const pending = (jobId, sandbox = "workspace-write") => ({
    jobId, sessionId: "bound", cwd: repo, sandbox, status: "running", whipCount: 2, ownerInstanceId: dead,
    launchNonce: jobId, launchDeadlineAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const collision = { jobId: "collision", status: "unrecognized", opaque: 1 };
  const initial = [pending("early", "read-only"), pending("valid"), pending("session"), pending("deadline"),
    { ...pending("collision"), ownerInstanceId: foreign, opaque: ["bound"] }];
  const damaged = JSON.stringify([...initial, collision]);
  fs.writeFileSync(store.JOBS_FILE, damaged);
  assert.throws(() => store.reconcileStaleJobs({ relaunchUnclaimed: true }), StoreCorruptError);
  assert.equal(fs.readFileSync(store.JOBS_FILE, "utf8"), damaged);
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify(initial));
  for (const jobId of ["early", "valid", "late", "invalid"]) {
    store.writeTurnInput(jobId, 2, jobId, {
      version: 1, jobId, whipCount: 2, launchNonce: jobId === "invalid" ? "wrong" : jobId,
      prompt: "continue " + jobId, ...(jobId === "early" ? {} : { allowedRoot: repo }),
    });
  }
  let requests = 0;
  let release;
  const barrier = new Promise((resolve) => { release = resolve; });
  const call = await connect(async () => {
    if (++requests === 5) {
      assert.equal(fs.existsSync(store.JOBS_LOCK), false);
      update(store, (jobs) => {
        jobs.find((job) => job.jobId === "session").sessionId = "replacement";
        jobs.find((job) => job.jobId === "deadline").launchDeadlineAt = new Date(Date.now() + 120_000).toISOString();
      });
      release();
    }
    await barrier;
    return [repo];
  }, () => {
    assert.deepEqual(launches().map((launch) => launch.jobId), ["early"]);
    update(store, (jobs) => jobs.push(pending("late"), pending("invalid")));
  });
  for (let i = 0; i < 250 && launches().length < 4; i++) await delay(20);
  // A second protocol round trip lets all roots/list responses settle.
  rejected(await call("codex_status", { job_id: "valid" }));
  success(await call("codex_status", { job_id: "valid", session_id: "bound" }));
  assert.equal(requests, 5, JSON.stringify(store.loadJobs()));
  assert.deepEqual(launches().map((launch) => launch.jobId).sort(), ["early", "invalid", "late", "valid"]);
  assert.ok(launches().every((launch) => !launch.locked));
  assert.equal(launches().find((launch) => launch.jobId === "valid").root, repo);
  const live = store.loadJobsStrict().find((job) => job.jobId === "collision");
  assert.equal(live.ownerInstanceId, foreign);
  assert.deepEqual(live.opaque, ["bound"]);
  for (const id of ["session", "deadline"]) {
    assert.equal(store.loadJobs().find((job) => job.jobId === id).ownerInstanceId, dead);
  }
  for (const launch of launches()) {
    const { jobId } = launch;
    const run = runRecordedRunner(launch, `
      CodexAppServerClient.prototype.executeTurn = async (job, prompt, options) => ({
        status: "completed",
        items: [{ type: "agentMessage", text: JSON.stringify({ prompt, root: options.allowedRoot }) }],
      });
    `);
    assert.equal(run.status, 0, run.stderr);
    const claimed = store.loadJobs().find((job) => job.jobId === jobId);
    assert.equal(claimed.sessionId, "bound");
    assert.equal(claimed.launchNonce, undefined);
    assert.ok(claimed.runnerPid);
    assert.equal(fs.existsSync(store.turnInputPath(jobId, 2, launch.nonce)), false);
    const expected = jobId === "invalid" ? "failed" : "completed";
    assert.equal(claimed.status, expected);
    assert.equal(store.readCompletionSignal(jobId, 2).status, expected);
    if (expected === "failed") assert.match(claimed.error, /输入无效/);
    else assert.deepEqual(JSON.parse(claimed.lastResponse), {
      prompt: "continue " + jobId, ...(jobId === "early" ? {} : { root: repo }),
    });
  }
});

test("X11 A×B×C: resolve roots outside jobs.lock, apply a late sandbox downgrade and pin the original logical cwd", async (t) => {
  const { store, repo, root, connect, launches } = fixture(t);
  const alias = path.join(root, "alias");
  fs.symlinkSync(repo, alias, windows ? "junction" : "dir");
  let requests = 0;
  const call = await connect(() => {
    assert.equal(fs.existsSync(store.JOBS_LOCK), false);
    if (++requests === 1) return [repo];
    store.updateSettingsLocked((next) => { next.sandbox = "read-only"; });
    throw new Error("roots temporarily unavailable");
  });
  const args = { session_id: "s", cwd: alias, worktree: true, prompt: "review", wait_seconds: 0 };
  rejected(await call("codex_dispatch", args, { conversationId: "other" }));
  assert.equal(requests, 0);
  success(await call("codex_dispatch", args));
  const [job] = store.loadJobs();
  const input = store.readTurnInput(job.jobId, 0, job.launchNonce);
  assert.equal(job.cwd, repo);
  assert.equal(input.logicalCwd, alias);
  assert.equal(input.allowedRoot, repo);
  assert.equal(launches()[0].root, repo);
  success(await call("codex_dispatch", { ...args, cwd: store.DATA_DIR }));
  assert.equal(store.loadJobs()[0].sandbox, "read-only");
  assert.equal(requests, 2);
  assert.equal(launches().length, 2);
});

test("X12 A×B×C: foreign reservation through a junction rolls back dispatch and whip inputs and leases", async (t) => {
  const { tree, cleanup } = checkout(t);
  const { root, store, connect, launches } = fixture(t);
  const alias = path.join(root, "alias");
  fs.symlinkSync(tree, alias, windows ? "junction" : "dir");
  const cwd = path.join(alias, "future");
  update(store, (jobs) => jobs.push({
    jobId: "again", status: "completed", sessionId: "s", threadId: "thread", cwd, whipCount: 2,
  }));
  const call = await connect(() => [alias]);
  const args = { session_id: "s", prompt: "run", wait_seconds: 0 };
  const release = sharedWorktreeLock("removing", tree);
  assert.ok(release);
  try {
    for (const [tool, fields] of [["codex_dispatch", { cwd }], ["codex_whip", { job_id: "again" }]]) {
      const response = await call(tool, { ...args, ...fields });
      rejected(response);
      assert.match(response.content[0].text, /Worktree.*清理/);
      assert.deepEqual(fs.readdirSync(store.TURNS_DIR), []);
      assert.equal(hasWorktreeUsage(tree), false);
    }
  } finally {
    release();
  }
  assert.equal(store.loadJobs().length, 1);
  assert.equal(store.loadJobs()[0].whipCount, 2);
  assert.equal(launches().length, 0);
  success(await call("codex_whip", { ...args, job_id: "again" }));
  const [active] = store.loadJobs();
  assert.equal(store.readTurnInput("again", 3, active.launchNonce).allowedRoot, tree);
  assert.equal(hasWorktreeUsage(tree), true);
  assert.equal((await cleanup()).code, "BUSY");
  success(await call("app_abort_job", { session_id: "s", job_id: "again", whip_count: 3 }));
  assert.equal(hasWorktreeUsage(tree), false);
  assert.equal((await cleanup()).code, "REMOVED");
});

test("X13 A×B×C: own termination guard is visible and blocks whip, even before an invalid read-only resume", async (t) => {
  const { store, tree, connect, launches } = checkout(t);
  const error = "taskkill /T /F failed";
  update(store, ([job]) => {
    job.worktreeTerminationError = error;
    job.worktreePreparing = true;
    job.worktreeCleanupRemoving = true;
    job.sandbox = "read-only";
  });
  const call = await connect();
  const args = { job_id: "job", session_id: "s" };
  const snap = success(await call("app_get_snapshot", args));
  assert.equal(snap.jobs[0].worktreeTerminationError, error);
  assert.equal(snap.selectedJob.worktreeTerminationError, error);
  assert.equal(snap.selectedJob.canCleanupWorktree, false);
  assert.equal(summarizeJob(store.loadJobs()[0]).worktreeCleanupRemoving, true);
  const other = success(await call("app_get_snapshot", { scope: "all", session_id: "other" }));
  assert.equal(other.jobs[0].worktreeTerminationError, undefined);
  assert.equal(other.selectedJob, null);
  const whip = () => call("codex_whip", { ...args, prompt: "retry", wait_seconds: 0 });
  const blocked = await whip();
  rejected(blocked);
  assert.match(blocked.content[0].text, /taskkill/);
  update(store, ([job]) => {
    delete job.worktreeCleanupRemoving;
    delete job.worktreeTerminationError;
    job.worktreePreparing = false;
  });
  // Even a read-only resume must stay on this exact managed checkout while
  // the engine starts. No RPC may see the replacement pointer.
  const client = new CodexAppServerClient({ dataDir: store.DATA_DIR });
  const sent = [];
  client.ensureConnected = async () => {
    const pointer = path.join(tree, ".git");
    fs.unlinkSync(pointer); // Git for Windows marks this file hidden.
    fs.writeFileSync(pointer, "gitdir: ../foreign\n");
    return { resumedThreads: new Set(), startingTurns: new Map() };
  };
  client.sendRequestOn = async (_conn, method) => { sent.push(method); throw new Error("unexpected RPC"); };
  await assert.rejects(client.executeTurn(store.loadJobs()[0], "resume"), /worktree/i);
  assert.deepEqual(sent, []);
  const invalid = await whip();
  rejected(invalid);
  assert.match(invalid.content[0].text, /worktree/i);
  assert.equal(store.loadJobs()[0].whipCount, 1);
  assert.equal(fs.existsSync(store.TURNS_DIR), false);
  assert.deepEqual(launches(), []);
});

test("X14 A×C: the runner pins the input root, checks logical ancestors and cancels each checkout phase", async (t) => {
  const { repo, root, dataDir, store } = fixture(t);
  initRepo(repo);
  const sub = path.join(repo, "subdir");
  fs.mkdirSync(sub);
  const launch = { jobId: "narrow", whipCount: 0, launchNonce: "nonce" };
  update(store, (jobs) => jobs.push({ ...launch, cwd: sub, sandbox: "workspace-write", status: "running" }));
  store.writeTurnInput(launch.jobId, 0, launch.launchNonce, {
    ...launch, prompt: "test", allowedRoot: sub, worktree: true,
  });
  const result = spawnSync(process.execPath, [
    runnerPath, "--data-dir", dataDir, "--job", "narrow", "--whip", "0", "--nonce", "nonce",
  ], {
    windowsHide: true, timeout: 15_000, encoding: "utf8",
    env: { ...process.env, CODEX_BINARY_PATH: process.execPath, CODEX_FORGE_ALLOWED_ROOTS: root },
  });
  assert.ifError(result.error);
  const [failed] = store.loadJobs();
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /原授权/);
  assert.equal(failed.worktreePath, undefined);
  assert.equal(fs.existsSync(store.WORKTREES_DIR), false);

  const physical = path.join(root, "plain");
  const logical = path.join(root, "logical", "link");
  fs.mkdirSync(physical);
  fs.mkdirSync(path.join(root, "logical", ".git"), { recursive: true });
  fs.symlinkSync(physical, logical, windows ? "junction" : "dir");
  await assert.rejects(prepareWorktree({
    jobId: "alias", status: "running", cwd: physical, events: [], sandbox: "workspace-write",
  }, { worktreesDir: store.WORKTREES_DIR, logicalCwd: logical }), /Git 工作区/);

  // Replace one phase at a time with an owned, single-process child. Its exit
  // event must precede the release of the persisted preparation guard.
  const realSpawn = childProcess.spawn;
  const realExec = childProcess.execFile;
  let phase, controller, worker;
  const killed = [];
  function exec(command, args, options, done) {
    if (!windows || command !== taskkillExecutable()) return realExec(command, args, options, done);
    assert.deepEqual(args, ["/PID", String(worker.pid), "/T", "/F"]);
    worker.once("exit", () => done(null));
    worker.kill();
  }
  exec[promisify.custom] = promisify(realExec);
  childProcess.execFile = exec;
  childProcess.spawn = (command, args, options) => {
    if (!args.includes(phase)) return realSpawn(command, args, options);
    assert.ok(path.isAbsolute(command));
    worker = realSpawn(process.execPath, ["-e", "console.log('ready'); setTimeout(() => process.exit(90), 10000)"], options);
    worker.once("exit", (code) => {
      assert.notEqual(code, 90);
      killed.push(phase);
    });
    if (controller) worker.stdout.once("data", () => controller.abort());
    return worker;
  };
  syncBuiltinESMExports();
  try {
    for (phase of ["add", "--name-only", "read-tree"]) {
      controller = new AbortController();
      const job = { jobId: "phase" + killed.length, status: "running", cwd: repo, events: [], sandbox: "workspace-write" };
      const persisted = [];
      await assert.rejects(prepareWorktree(job, {
        worktreesDir: store.WORKTREES_DIR, allowedRoot: repo, signal: controller.signal,
        onPersist(current) { persisted.push([current.worktreePreparing, killed.includes(phase)]); },
      }), { name: "AbortError" });
      assert.deepEqual(persisted, [[true, false], [false, true]]);
      assert.equal(isPidAlive(worker.pid), false);
      assert.equal(job.worktreeTerminationError, undefined);
      assert.equal(job.cwd, repo);
    }
    assert.deepEqual(killed, ["add", "--name-only", "read-tree"]);

    // A wall-clock timeout must also wait for the child to exit. An
    // AbortSignal is deliberately absent on this path.
    controller = undefined;
    phase = "add";
    await assert.rejects(worktreeGit(repo, [
      "worktree", "add", "--detach", "--no-checkout", path.join(root, "timeout"), "HEAD",
    ], { timeout: 1500 }), { code: "ETIMEDOUT", killed: true });
    assert.deepEqual(killed, ["add", "--name-only", "read-tree", "add"]);
    assert.equal(isPidAlive(worker.pid), false);
  } finally {
    childProcess.spawn = realSpawn;
    childProcess.execFile = realExec;
    syncBuiltinESMExports();
  }
});

test("X15 B×C×D: clearSignature and clearedJobIds cover the full authorized set without incidental FIFO loss", async (t) => {
  const { store, connect } = fixture(t);
  const mine = Array.from({ length: 43 }, (_, i) =>
    ({ jobId: "mine" + i, sessionId: "a", status: "completed", whipCount: i }));
  const theirs = Array.from({ length: 51 }, (_, i) =>
    ({ jobId: "other" + i, sessionId: "b", status: "failed", whipCount: i }));
  const opaque = { jobId: "future", sessionId: "a", status: "queued", opaque: ["keep"] };
  const blocked = { jobId: "tree", sessionId: "a", status: "aborted", worktreePath: "retain" };
  blocked.futureState = opaque;
  const valid = [...mine, ...theirs, blocked, { jobId: "legacy", status: "failed" }];
  const damaged = JSON.stringify([...valid, opaque]);
  fs.writeFileSync(store.JOBS_FILE, damaged);
  assert.throws(() => update(store, () => assert.fail("mutator ran on corrupt store")), StoreCorruptError);
  assert.equal(fs.readFileSync(store.JOBS_FILE, "utf8"), damaged);
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify(valid));
  const call = await connect();
  const sid = { session_id: "a", scope: "session" };
  const snap = success(await call("app_get_snapshot", sid));
  assert.equal(snap.jobs.length, 40);
  assert.equal(snap.history.clearable, mine.length);
  assert.equal(snap.history.blockedByWorktree, 1);
  update(store, (jobs) => { jobs[42].whipCount++; }, { pruneHistory: false });
  const clear = (expected_signature) => call("app_clear_history", { ...sid, expected_signature });
  const conflict = rejected(await clear(snap.history.clearSignature), "HISTORY_CONFLICT");
  assert.equal(conflict.clearedJobIds, undefined);
  assert.equal(store.loadJobs().length, mine.length + theirs.length + 2);
  const result = success(await clear(conflict.history.clearSignature));
  assert.deepEqual(result.clearedJobIds.toSorted(), mine.map((job) => job.jobId).toSorted());
  assert.equal(result.history.clearable, 0);
  assert.deepEqual(success(await clear(result.history.clearSignature)).clearedJobIds, []);
  const all = success(await call("app_clear_history", { session_id: "a", scope: "all" }));
  assert.deepEqual(all.clearedJobIds, ["legacy"]);
  assert.deepEqual(store.loadJobs().map(({ jobId }) => jobId), [...theirs, blocked].map(({ jobId }) => jobId));
  assert.deepEqual(store.loadJobsStrict().at(-1).futureState, opaque);
});

test("X16 B×UI: danger is single-use and patch-bound, and Dragon-Speak ACK distinguishes reused revisions", async (t) => {
  const { store, connect } = fixture(t);
  const initial = store.updateSettingsLocked((next) => { next.dragonSpeakLevel = "L1"; });
  const call = await connect();
  const patch = {
    sandbox: "danger-full-access", model: "test", render_markdown: false, max_wait_seconds: 17,
    dragon_speak_level: "L1", session_id: "a",
  };
  const send = (fields) => call("app_update_settings", fields);
  const challenge = async () => {
    const pending = rejected(await send(patch), "DANGER_CONFIRMATION_REQUIRED");
    assert.equal(pending.requiresDangerConfirmation, true);
    assert.deepEqual(pending.settings, initial);
    return {
      expected_revision: initial.revision, expected_write_id: initial.writeId,
      danger_confirmation: pending.dangerConfirmation,
    };
  };
  for (const mutation of [{ model: "different" }, { render_markdown: true }, { cache_keep_alive: false }]) {
    const ticket = await challenge();
    rejected(await send({ ...patch, ...ticket, ...mutation }), "STALE_CONFIRMATION");
    rejected(await send({ ...patch, ...ticket }), "STALE_CONFIRMATION");
    assert.deepEqual(store.loadSettingsStrict(), initial);
  }
  const elevated = success(await send({
    ...await challenge(), ...Object.fromEntries(Object.entries(patch).reverse()), selected_job_id: "selection",
  })).settings;
  assert.equal(elevated.sandbox, "danger-full-access");
  assert.equal(elevated.renderMarkdown, false);
  const ack = (write_id) => call("app_ack_dragon_context", {
    session_id: "a", level: "L1", revision: elevated.revision, write_id,
  });
  assert.equal(success(await ack(elevated.writeId)).synced, true);
  fs.writeFileSync(store.SETTINGS_FILE, JSON.stringify(initial));
  const next = createJobStore({ dataDir: store.DATA_DIR, instanceId: foreign })
    .updateSettingsLocked((settings) => { settings.model = "restored"; });
  assert.equal(next.revision, elevated.revision);
  assert.notEqual(next.writeId, elevated.writeId);
  const stale = success(await ack(elevated.writeId));
  assert.equal(stale.synced, false);
  assert.equal(stale.stale, true);
  assert.equal(stale.writeId, next.writeId);
  assert.equal(success(await ack(next.writeId)).synced, true);
  rejected(await ack(""));
  rejected(await send({ expected_revision: elevated.revision, expected_write_id: elevated.writeId, model: "bad" }),
    "REVISION_CONFLICT");
  assert.deepEqual(store.loadSettingsStrict(), next);
});

test("X17 B×D×UI: request_id deduplicates per conversation and a lost board signal still wakes the waiter", async (t) => {
  const { store, connect } = fixture(t);
  const call = await connect();
  const post = (fields, meta) => call("app_board_post", {
    session_id: "a", body: "check the change", type: "question", request_id: "  shared-key  ", ...fields,
  }, meta);
  success(await post());
  success(await post({ request_id: "shared-key" }));
  rejected(await post({ body: "different" }));
  rejected(await post({ request_id: " " }));
  rejected(await post({ request_id: "x".repeat(129) }));
  rejected(await post({}, { conversationId: "other" }));
  success(await post({ session_id: "b", body: "independent" }));
  const board = readBoard(store.DATA_DIR, "a");
  assert.equal(board.messages.length, 1);
  assert.equal(board.messages[0].requestId, "shared-key");
  assert.equal(board.messages[0].from, "user");
  assert.equal(readBoard(store.DATA_DIR, "b").messages[0].body, "independent");
  fs.unlinkSync(path.join(store.SIGNALS_DIR, "board." + boardKey("a") + ".json"));
  const alert = waitFor(store, ["--job", "pending", "--board-session", "a", "--board-since", "0"]);
  assert.equal(alert.trigger, "board_alert");
  assert.equal(alert.sessionId, "a");
  assert.equal(alert.seq, board.seq);
  assert.equal(alert.lastMessage.requestId, "shared-key");
});

test("X18 A×B×C H2: final pointer validation cannot authorize a freshly detached commit", async (t) => {
  const { store, repo, tree, head, cleanup } = checkout(t);
  const next = git(repo, ["commit-tree", "HEAD^{tree}", "-p", head, "-m", "unpublished"]);
  const admin = git(tree, ["rev-parse", "--absolute-git-dir"]);
  const read = fs.readFileSync;
  let changed = false;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    const result = read(file, ...args);
    if (!changed && file === path.join(tree, ".git") && fs.existsSync(store.JOBS_LOCK)) {
      changed = true;
      fs.writeFileSync(path.join(admin, "HEAD"), next + "\n");
    }
    return result;
  });
  const stopped = await cleanup();
  assert.equal(changed, true);
  assert.equal(stopped.code, "STALE_CONFIRMATION");
  assertReleased(store);
  assert.equal(git(tree, ["rev-parse", "HEAD"]), next);
  const pending = await cleanup();
  assert.equal(pending.risk, "unmerged");
  assert.ok(pending.confirmation);
});

test("X19 A×C H3: a dispatched runner keeps the foreign checkout leased through synchronous disposal", async (t) => {
  const { tree, cleanup } = checkout(t);
  const { store, connect, launches } = fixture(t);
  const call = await connect(() => [tree]);
  success(await call("codex_dispatch", { session_id: "s", prompt: "test", cwd: tree, wait_seconds: 0 }));
  assert.equal(hasWorktreeUsage(tree), true);
  const run = runRecordedRunner(launches()[0], `
    CodexAppServerClient.prototype.executeTurn = function () {
      process.emit("SIGTERM");
      return new Promise(() => {});
    };
    CodexAppServerClient.prototype.dispose = function (_reason, sync) {
      if (sync) {
        const [job] = store.loadJobs();
        console.log(job.status, hasWorktreeUsage(job.cwd), Boolean(store.readCompletionSignal(job.jobId, 0)));
      }
    };
  `);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /running true false/);
  const [job] = store.loadJobs();
  assert.equal(store.readCompletionSignal(job.jobId, 0).status, "aborted");
  assert.equal(hasWorktreeUsage(tree), false);
  assert.equal((await cleanup()).code, "REMOVED");
});

test("X20 A×B×C H4: after stale abort and runner exit, a late Git termination error still blocks App cleanup", async (t) => {
  const { repo, store, connect, launches } = fixture(t);
  initRepo(repo);
  const call = await connect(() => [repo]);
  success(await call("codex_dispatch", {
    session_id: "s", cwd: repo, worktree: true, prompt: "prepare", wait_seconds: 0,
  }));
  // Use real worktree add. At checkout, let the reconciler win before the
  // executor reports an unconfirmed termination. No external engine starts.
  const run = runRecordedRunner(launches()[0], `
    import cp from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const spawn = cp.spawn;
    cp.spawn = (command, args, options) => {
      if (!args.includes("read-tree")) return spawn(command, args, options);
      const now = Date.now() + 300_000;
      store.reconcileStaleJobs({ now });
      const recovery = store.reconcileStaleJobs({ now: now + 15_000 });
      console.log("recovered", recovery.recoveredCount);
      throw Object.assign(new Error("taskkill unconfirmed"), { code: "WORKTREE_TERMINATION_UNCONFIRMED" });
    };
    syncBuiltinESMExports();
    CodexAppServerClient.prototype.executeTurn = () => { throw new Error("unexpected engine"); };
  `);
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /recovered 1/);
  const [job] = store.loadJobs();
  assert.equal(job.status, "aborted");
  assert.equal(isPidAlive(job.runnerPid), false);
  assert.match(store.readCompletionSignal(job.jobId, 0).error, /心跳/);
  const key = createHash("sha256").update(windows ? job.worktreePath.toLowerCase() : job.worktreePath).digest("hex");
  const dir = path.join(os.tmpdir(), "codex-forge-usage-" + key);
  for (const file of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, file), 1, 1);
  assert.equal(hasWorktreeUsage(job.worktreePath, true), false);
  const args = { session_id: "s", job_id: job.jobId };
  const selected = success(await call("app_get_snapshot", args)).selectedJob;
  assert.equal(selected.cleanupBusy, true);
  assert.equal(selected.worktreeTerminationError, "taskkill unconfirmed");
  assert.equal(rejected(await call("app_cleanup_worktree", { ...args, whip_count: 0 })).cleanup.code, "BUSY");
  assert.ok(fs.existsSync(path.join(job.worktreePath, ".git")));
});

test("X21 B×C×D M1: a corrupt sidecar alias blocks abort, runner claim and post-claim signal cleanup", async (t) => {
  for (const beforeClaim of [true, false]) {
    const { store, repo, connect, launches } = fixture(t);
    const call = await connect(() => [repo]);
    success(await call("codex_dispatch", { session_id: "s", prompt: "test", cwd: repo, wait_seconds: 0 }));
    const [launch] = launches();
    const { jobId, nonce } = launch;
    const alias = windows ? jobId.toUpperCase() : jobId;
    const reserved = { jobId: alias, status: "future", opaque: [1] };
    const input = store.turnInputPath(jobId, 0, nonce);
    const files = [store.abortSignalPath(alias, 0), store.heartbeatPath(alias, 0), store.launchErrorPath(alias, 0),
      path.join(store.SIGNALS_DIR, store.signalName(alias, 0))];
    const reserve = (store, fs, record, files) => {
      const [active] = store.loadJobs();
      active.futureMetadata = { extra: true };
      fs.writeFileSync(store.JOBS_FILE, JSON.stringify([active, record]));
      fs.copyFileSync(store.JOBS_FILE, store.JOBS_FILE + ".damaged");
      for (const file of files) fs.writeFileSync(file, JSON.stringify({ ownerInstanceId: active.ownerInstanceId, keep: 1 }));
    };
    if (beforeClaim) {
      reserve(store, fs, reserved, files);
      const denied = await call("app_abort_job", { session_id: "s", job_id: jobId });
      rejected(denied);
      assert.match(denied.content[0].text, /STORE_CORRUPT/);
    }
    const run = runRecordedRunner(launch, `
      CodexAppServerClient.prototype.executeTurn = async (job) => {
        if (${beforeClaim}) throw new Error("unexpected claim");
        (${reserve.toString()})(store, fs, ${JSON.stringify(reserved)}, ${JSON.stringify(files)});
        try {
          store.writeHeartbeat(job.jobId, 0, job.ownerInstanceId, new Date().toISOString());
        } catch (error) {
          console.log("heartbeat", error.code);
        }
        return { status: "completed" };
      };
    `);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /STORE_CORRUPT/);
    assert.equal(fs.existsSync(input), beforeClaim);
    assert.throws(() => store.loadJobsStrict(), StoreCorruptError);
    assert.deepEqual(fs.readFileSync(store.JOBS_FILE), fs.readFileSync(store.JOBS_FILE + ".damaged"));
    if (!beforeClaim) assert.match(run.stdout, /heartbeat STORE_CORRUPT/);
    for (const file of files) assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).keep, 1);
    const [active] = JSON.parse(fs.readFileSync(store.JOBS_FILE));
    assert.equal(active.status, "running");
    fs.writeFileSync(store.JOBS_FILE, JSON.stringify([active]));
    update(store, () => {});
    assert.deepEqual(store.loadJobsStrict()[0].futureMetadata, { extra: true });
  }
});

test("X22 B×D M2/M3: waiter gets the real failed whip and retracts an older inference after quarantine", async (t) => {
  const { repo, store, connect } = fixture(t);
  const ts = "2026-01-01T12:00:00Z";
  update(store, (jobs) => jobs.push({
    jobId: "review", sessionId: "s", threadId: "t", cwd: repo, status: "failed", error: "failed current",
    finishedAt: ts, whipCount: 2, responses: [{ whipCount: 1, text: "earlier", ts, status: "completed" }],
  }));
  const call = await connect(() => [repo]);
  success(await call("codex_whip", { job_id: "review", session_id: "s", prompt: "resume", wait_seconds: 0 }));
  assert.equal(store.readCompletionSignal("review", 2), undefined);
  const prelude = `
    import fs from "node:fs";
    import { createJobStore } from ${JSON.stringify(new URL("../src/job-store.mjs", import.meta.url).href)};
    const store = createJobStore({ dataDir: ${JSON.stringify(store.DATA_DIR)}, instanceId: "inst_" + process.pid + "_cf" });
    fs.watch = (dir, notify) => {
      store.updateJobs(([job]) => {
        job.quarantinedResponses = [{ whipCount: 0, status: "malformed" }];
        return [];
      });
      store.writeCompletionSignal({ jobId: "gate", whipCount: 0, status: "completed" });
      setImmediate(() => {
        store.writeCompletionSignal({ jobId: "review", whipCount: 0, status: "aborted" });
        notify("change", "review.w0.json");
      });
      return { close() {}, on() {} };
    };
  `;
  const result = waitFor(store, ["--jobs", "review:0,review:2,gate:0", "--mode", "all"], prelude);
  assert.deepEqual(result.completed.map((turn) => turn.status), ["aborted", "failed", "completed"]);
  assert.equal(result.completed[1].error, "failed current");
  assert.equal(result.completed[1].finishedAt, ts);
  assert.ok(result.completed.every((turn) => !turn.inferred));
});

test("X23 A×B L3: a Windows spelling variant retains the managed workspace and its live Git diff", async (t) => {
  const { store, tree, connect } = checkout(t);
  const cwd = windows ? tree.toUpperCase().replaceAll("\\", "/") : tree;
  update(store, ([job]) => { job.cwd = cwd; });
  fs.writeFileSync(path.join(tree, "tracked"), "live change\n");
  const call = await connect();
  const snapshot = success(await call("app_get_snapshot", { session_id: "s", job_id: "job", refresh_git: true }));
  assert.equal(snapshot.jobs[0].workspace.kind, "worktree");
  assert.equal(snapshot.selectedJob.workspace.kind, "worktree");
  assert.equal(snapshot.selectedJob.workspace.copyPath, tree);
  assert.equal(snapshot.selectedJob.isLiveWorktreeDiff, true);
  assert.match(snapshot.selectedJob.diffText, /live change/);
  assert.deepEqual(snapshot.selectedJob.changedFiles.map((entry) => entry.path), ["tracked"]);
});

test("X24 A×B×C H2-DIRTY: final HEAD validation blocks a late detached commit on a confirmed DIRTY worktree", async (t) => {
  const { store, repo, tree, head, cleanup } = checkout(t);
  fs.writeFileSync(path.join(tree, "untracked.txt"), "dirty\n");
  const pending = await cleanup();
  assert.equal(pending.code, "DIRTY");
  assert.ok(pending.confirmation);
  const next = git(repo, ["commit-tree", "HEAD^{tree}", "-p", head, "-m", "late-dirty-commit"]);
  const admin = git(tree, ["rev-parse", "--absolute-git-dir"]);
  const read = fs.readFileSync;
  let injected = false;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    const result = read(file, ...args);
    if (!injected && file === path.join(tree, ".git") && fs.existsSync(store.JOBS_LOCK)) {
      injected = true;
      fs.writeFileSync(path.join(admin, "HEAD"), next + "\n");
    }
    return result;
  });
  const stopped = await cleanup(pending.confirmation);
  assert.equal(injected, true);
  assert.equal(stopped.code, "STALE_CONFIRMATION");
  assertReleased(store);
  assert.equal(git(tree, ["rev-parse", "HEAD"]), next);
});

test("X25 B×D M2: codex_whip overwrites stale completed archive status with authoritative failed main record", async (t) => {
  const { repo, store, connect } = fixture(t);
  const ts = "2026-01-01T12:00:00Z";
  update(store, (jobs) => jobs.push({
    jobId: "stale-archive", sessionId: "s", threadId: "t", cwd: repo, status: "failed", error: "real failure",
    finishedAt: ts, whipCount: 1, lastResponse: "partial",
    responses: [{ whipCount: 1, text: "partial longer text", ts: "2026-01-01T11:00:00Z", status: "completed" }],
  }));
  const call = await connect(() => [repo]);
  success(await call("codex_whip", { job_id: "stale-archive", session_id: "s", prompt: "retry", wait_seconds: 0 }));
  const [job] = store.loadJobs();
  const archived = job.responses.find((item) => item.whipCount === 1);
  assert.equal(archived.status, "failed");
  assert.equal(archived.error, "real failure");
  assert.equal(archived.ts, "2026-01-01T11:00:00Z");
  assert.equal(archived.text, "partial longer text");
  const waited = waitFor(store, ["--job", "stale-archive", "--whip", "1"]);
  assert.equal(waited.status, "failed");
  assert.equal(waited.error, "real failure");
  assert.ok(!waited.inferred);
});

test("X26 B×D M3: waiter revokes provisional inference when unparseable or non-array responses appear", async (t) => {
  for (const corruptResponses of ["not-an-array", [{ text: "missing whipCount", status: "failed" }]]) {
    const { store } = fixture(t);
    update(store, (jobs) => jobs.push({
      jobId: "j1", sessionId: "s", threadId: "t1", cwd: store.DATA_DIR, status: "running", whipCount: 1, responses: [],
    }));
    const prelude = `
      import fs from "node:fs";
      import { createJobStore } from ${JSON.stringify(new URL("../src/job-store.mjs", import.meta.url).href)};
      const store = createJobStore({ dataDir: ${JSON.stringify(store.DATA_DIR)}, instanceId: "inst_" + process.pid + "_m3" });
      fs.watch = (dir, notify) => {
        const raw = JSON.parse(fs.readFileSync(store.JOBS_FILE, "utf8"));
        raw[0].responses = ${JSON.stringify(corruptResponses)};
        fs.writeFileSync(store.JOBS_FILE, JSON.stringify(raw));
        store.writeCompletionSignal({ jobId: "gate", whipCount: 0, status: "completed" });
        setImmediate(() => {
          store.writeCompletionSignal({ jobId: "j1", whipCount: 0, status: "failed", error: "actual fail" });
          notify("change", "j1.w0.json");
        });
        return { close() {}, on() {} };
      };
    `;
    const result = waitFor(store, ["--jobs", "j1:0,gate:0", "--mode", "all"], prelude);
    assert.equal(result.completed[0].status, "failed");
    assert.equal(result.completed[0].error, "actual fail");
    assert.ok(!result.completed[0].inferred);
    assert.equal(result.completed[1].status, "completed");
  }
});

test("X27 B×P0.2×P0.3: a batch wait covers the entire scoped filter, independent of the display cap and history", async (t) => {
  const { store, connect } = fixture(t);
  const running = Array.from({ length: 17 }, (_, i) => ({
    jobId: "runner" + i, sessionId: "s", status: "running", whipCount: i,
    ownerInstanceId: instanceId, reasoningEffort: i === 16 ? "max" : "high",
  }));
  update(store, (jobs) => jobs.push(
    { jobId: "other", status: "running", sessionId: "other", ownerInstanceId: instanceId },
    { jobId: "free", status: "aborted", sessionId: "s" },
    { jobId: "blocked", status: "failed", sessionId: "s", worktreePath: "checkout" },
    ...running,
  ));
  const call = await connect();
  const args = { session_id: "s", include_wait_command: true };
  const status = async (filter, wait_mode) => {
    const result = await call("codex_status", { ...args, filter, wait_mode });
    success(result);
    return result.content[0].text;
  };
  const targets = running.map((job) => job.jobId + ":" + job.whipCount).join(",");
  for (const mode of ["any", "all"]) {
    const text = await status("running", mode);
    assert.match(text, /17 .*filter=running/);
    assert.equal(text.match(/^- runner/gm).length, 15);
    assert.ok(text.includes("--jobs '" + targets + "' --mode " + mode + " --timeout 3600"));
    assert.doesNotMatch(text, /other|blocked|free/);
  }
  const failed = await status("failed");
  assert.match(failed, /free \[aborted\]/);
  assert.match(failed, /blocked \[failed\]/);
  assert.doesNotMatch(failed, /wait-job|runner|other/);
  const cleanup = await status("needs_cleanup");
  assert.match(cleanup, /blocked \[failed\]/);
  assert.doesNotMatch(cleanup, /wait-job|free|runner|other/);
  const snap = async (filter) => success(await call("app_get_snapshot", { session_id: "s", scope: "session", filter }));
  const view = await snap("needs_cleanup");
  assert.equal(view.filteredTotal, 1);
  assert.deepEqual(view.counts, { session: 19, all: 20, running: 17, needsCleanup: 1, failed: 2 });
  assert.deepEqual(view.history, (await snap("running")).history);
  assert.equal(view.history.clearable, 1);
  assert.equal(view.history.blockedByWorktree, 1);
});

test("X28 B×E×P0×P1: paged details, telemetry and workspace identity stay bound to the reviewed turn across whip", async (t) => {
  const { store, connect, repo, head, tree, launches } = checkout(t);
  const executionCwd = path.join(tree, "packages", "app");
  fs.mkdirSync(executionCwd, { recursive: true });
  const ts = new Date().toISOString();
  const text = "a".repeat(20_000) + "END";
  update(store, ([job]) => Object.assign(job, {
    status: "failed", error: "timeout", finishedAt: ts, errorDiagnostics: "service: token=private-value",
    turnDurationMs: 4321, responseKind: "partial", lastResponse: text, originRepoDirty: true,
    executionCwd, worktreeSubdir: "packages/app", tokenUsage: {
      total: { totalTokens: 80 }, last: { inputTokens: 40, cachedInputTokens: 30 }, modelContextWindow: 400,
    },
    responses: [{ whipCount: 1, ts, text: "draft", future: { score: 5 } }],
    gitSummary: {
      workspaceKind: "worktree", currentHead: head, baseCommit: head, trackedChanged: 2, untracked: 1,
      untrackedPreview: ["note.txt"], filesTruncated: false, diffTruncated: false, snapshotStatus: "complete",
    },
  }));
  const call = await connect(() => [repo]);
  const id = { session_id: "s", job_id: "job" };
  const read = async () => {
    const result = await call("codex_status", { ...id, whip_count: 1, response_limit: 100, response_tail: true });
    success(result);
    const reply = result.content[0].text;
    assert.match(reply, /status: failed/);
    assert.match(reply, /response_kind: partial\nstored_length: 20003\noffset: 19903\nreturned_length: 100/);
    assert.match(reply, /turn_duration_ms: 4321/);
    assert.match(reply, /tokens: total=80, last_in=40 \(cache 75\.0%\).*ctx=10\.0%/);
    assert.ok(reply.endsWith("\n" + text.slice(-100)));
    assert.doesNotMatch(reply, /private-value/);
    return reply;
  };
  const latest = await read();
  assert.ok(latest.includes("worktree_base: " + head));
  assert.ok(latest.includes("execution_cwd: " + executionCwd));
  assert.match(latest, /worktree_subdir: packages\/app/);
  assert.match(latest, /origin_repo_dirty: true/);
  assert.match(latest, /git_summary: workspace_kind=worktree tracked_changed=2 untracked=1/);
  assert.match(latest, /stderr: service: token=\[REDACTED\]/);
  const whip = () => call("codex_whip", { ...id, prompt: "continue", expected_whip_count: 1, wait_seconds: 0 });
  success(await whip());
  const stale = await whip();
  rejected(stale);
  assert.match(stale.content[0].text, /TURN_CHANGED/);
  assert.equal(launches().length, 1);
  const [job] = store.loadJobsStrict();
  assert.equal(job.whipCount, 2);
  assert.equal(job.cwd, tree);
  assert.equal(job.executionCwd, executionCwd);
  assert.equal(job.phase, "launch");
  for (const field of ["responseKind", "gitSummary", "tokenUsage", "turnDurationMs", "errorDiagnostics"]) {
    assert.equal(job[field], undefined, field);
  }
  assert.equal(job.responses.length, 1);
  assert.deepEqual(job.responses[0].future, { score: 5 });
  const archived = await read();
  assert.doesNotMatch(archived, /worktree_base:|execution_cwd:|git_summary:|wait-job/);
});

test("X29 D×E×P0×P1: runner merges a non-tail cmd, concurrent annotations and an external event through terminal retries", async (t) => {
  const { repo, store, connect, launches } = fixture(t);
  const call = await connect(() => [repo]);
  success(await call("codex_dispatch", { session_id: "s", cwd: repo, sandbox: "read-only", prompt: "test", wait_seconds: 0 }));
  const [launch] = launches();
  const result = runRecordedRunner(launch, `
    CodexAppServerClient.prototype.executeTurn = async function(job) {
      this.emitEvent(null, job, "cmd", "starting", { itemId: "run", immediate: true });
      this.emitEvent(null, job, "log", "intervening", { immediate: true });
      this.emitEvent(null, job, "delta", "stream only", { preview: true, immediate: true });
      store.updateJobs(([disk]) => {
        if (disk.livePreview?.text !== "stream only") throw new Error("missing preview");
        disk.future = { code: 42 };
        disk.prompts[0].future = "prompt";
        disk.events.find(e => e.itemId === "run").future = { cmd: 1 };
        disk.events.push({ seq: disk.nextEventSeq++, whipCount: 0, ts: disk.updatedAt, type: "log", text: "external" });
        disk.responses.push({ whipCount: 0, ts: disk.updatedAt, text: "draft", future: ["response"] });
        return [];
      });
      this.emitEvent(null, job, "cmd", "finished", { itemId: "run", completed: true });
      this.emitEvent(null, job, "log", "buffered");
      const rename = fs.renameSync;
      let failJobs = true, failSignal = true;
      fs.renameSync = (from, to) => {
        if (failJobs && to === store.JOBS_FILE && JSON.parse(fs.readFileSync(from, "utf8"))[0].status === "completed") {
          failJobs = false;
          throw Object.assign(new Error("first terminal write"), { code: "EIO" });
        }
        if (failSignal && to === path.join(store.SIGNALS_DIR, job.jobId + ".w0.json")) {
          failSignal = false;
          throw Object.assign(new Error("first completion signal"), { code: "EIO" });
        }
        return rename(from, to);
      };
      process.on("exit", () => { if (failJobs || failSignal) process.exitCode = 2; });
      return { status: "completed", durationMs: 777, items: [
        { type: "agentMessage", id: "comment", phase: "commentary", text: "draft" },
        { type: "agentMessage", id: "answer", phase: "final_answer", text: "only final" },
      ] };
    };
  `);
  assert.equal(result.status, 0, result.stderr);
  const [job] = store.loadJobsStrict();
  assert.equal(job.status, "completed", job.error);
  assert.equal(job.livePreview, undefined);
  assert.equal(job.gitSummary.snapshotStatus, "skipped_read_only");
  assert.deepEqual(job.future, { code: 42 });
  assert.equal(job.prompts[0].future, "prompt");
  assert.equal(job.responses.length, 1);
  assert.deepEqual(job.responses[0].future, ["response"]);
  assert.equal(job.responses[0].durationMs, 777);
  assert.equal(job.responses[0].responseKind, "final_answer");
  assert.equal(job.responses[0].text, "only final");
  const cmds = job.events.filter(e => e.type === "cmd");
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].text, "finished");
  assert.deepEqual(cmds[0].future, { cmd: 1 });
  assert.deepEqual(job.events.slice(-5, -1).map(e => e.text), ["finished", "intervening", "external", "buffered"]);
  assert.equal(job.events.at(-1).type, "done");
  assert.deepEqual(job.events.map(e => e.seq), job.events.map((_, i) => i + 1));
  assert.equal(job.nextEventSeq, job.events.length + 1);
  assert.equal(job.droppedEventCount, 0);
  assert.equal(store.readCompletionSignal(launch.jobId, 0)?.status, "completed", result.stderr);
  const trace = await call("codex_trace", {
    session_id: "s", job_id: launch.jobId, whip_count: 0, after_seq: cmds[0].seq, tail: true, limit: 3,
  });
  success(trace);
  assert.match(trace.content[0].text, /last_seq: \d+[\s\S]*external[\s\S]*buffered[\s\S]*\[done\]/);
  assert.doesNotMatch(trace.content[0].text, /stream only|starting|intervening/);
});

test("X30 E×P0×P1: validation owns new fields while the extension budget remains available at every record level", (t) => {
  const { store } = fixture(t);
  const ts = new Date().toISOString();
  const preview = Array(10).fill("文".repeat(512));
  const raw = {
    jobId: "schema", status: "running", phase: "not-a-phase", whipCount: 1, nextEventSeq: 10,
    responseKind: "bogus", turnStartedAt: ts, turnDurationMs: 750, compactionCount: -1,
    livePreview: { type: "cmd", text: "bad", ts }, tokenUsage: "invalid", reroutedModel: false,
    errorDiagnostics: "token=discard", worktreeLeaseKeys: "invalid", heartbeatSuspicion: { since: "bad" },
    executionCwd: 10, worktreeSubdir: {}, originRepoDirty: "false", worktreeTerminationError: false,
    gitSummary: {
      workspaceKind: "direct", baseCommit: null, currentHead: null, trackedChanged: 0, untracked: 10,
      untrackedPreview: preview, filesTruncated: false, diffTruncated: false, snapshotStatus: "complete",
    },
    events: [{ seq: 7, type: "cmd", ts, text: "a".repeat(1199) + "🚩", itemId: {}, whipCount: -1, extra: [true] }],
    prompts: [{ whipCount: 1, text: "q", ts, extra: { n: 1 } }],
    responses: [{ whipCount: 0, text: "r", ts, durationMs: -1, tokenUsage: {}, responseKind: "bogus", extra: [3] }],
    _turnOutput: { private: true }, extra: { value: "x".repeat(4096), constructor: "no", nested: { prototype: "no" } },
  };
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify([raw]));
  update(store, () => {});
  const [saved] = JSON.parse(fs.readFileSync(store.JOBS_FILE, "utf8"));
  for (const key of [
    "responseKind", "turnDurationMs", "compactionCount", "livePreview", "tokenUsage", "reroutedModel",
    "errorDiagnostics", "worktreeLeaseKeys", "heartbeatSuspicion", "executionCwd", "worktreeSubdir",
    "originRepoDirty", "worktreeTerminationError", "_turnOutput",
  ]) assert.equal(Object.hasOwn(saved, key), false, key);
  assert.equal(saved.phase, "running");
  assert.equal(saved.turnStartedAt, ts);
  assert.deepEqual(saved.gitSummary.untrackedPreview, preview);
  assert.equal(saved.nextEventSeq, 10);
  assert.deepEqual(saved.events[0], { seq: 7, type: "cmd", ts, text: "a".repeat(1199), extra: [true] });
  assert.deepEqual(saved.prompts, raw.prompts);
  assert.deepEqual(saved.responses, [{ whipCount: 0, text: "r", ts, extra: [3] }]);
  assert.deepEqual(saved.extra, { value: raw.extra.value, nested: {} });
});

test("X31 A×C×P1: subdirectory permissions and identity are rechecked before a legacy resume retry", async (t) => {
  const { repo, tree, store, dataDir } = checkout(t);
  store.updateSettingsLocked((next) => { next.sandbox = "danger-full-access"; });
  const executionCwd = path.join(tree, "module");
  fs.mkdirSync(executionCwd);
  const job = {
    ...store.loadJobsStrict()[0], status: "running", sandbox: "danger-full-access",
    serviceTier: "default", executionCwd, worktreeSubdir: "module",
  };
  const context = { dataDir, clientRoots: [repo] };
  assert.deepEqual(buildSandboxPolicy(job, context), {
    type: "workspaceWrite", writableRoots: [executionCwd], networkAccess: false,
  });
  assert.throws(() => buildSandboxPolicy(job, { dataDir, clientRoots: [tree] }), /工作区/);
  for (const worktreeSubdir of [executionCwd, "other/../module"]) {
    assert.throws(() => buildSandboxPolicy({ ...job, worktreeSubdir }, context), /worktree 子目录/);
  }
  const client = new CodexAppServerClient({ dataDir });
  client.ensureConnected = async () => ({ resumedThreads: new Set() });
  const calls = [];
  client.sendRequestOn = async (_conn, method, params) => {
    calls.push({ method, params });
    if (calls.length !== 1) throw new Error("unexpected second request");
    fs.renameSync(executionCwd, executionCwd + "-old");
    fs.mkdirSync(executionCwd);
    throw Object.assign(new Error("unknown field excludeTurns"), { code: -32602 });
  };
  await assert.rejects(client.executeTurn(job, "continue", { allowedRoot: repo }), /执行期间已变化/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "thread/resume");
  assert.equal(calls[0].params.excludeTurns, true);
  assert.equal(calls[0].params.cwd, executionCwd);
  assert.equal(calls[0].params.sandbox, "workspace-write");
  if (process.env.CODEX_FORGE_USE_MEMORIES !== "1") {
    assert.deepEqual(calls[0].params.config.memories, { use_memories: false, generate_memories: false });
  }
});

test("X32 A×P0.3: snapshot status and diff use the isolated host Git and read-only completion spawns nothing", async (t) => {
  const { repo, dataDir } = fixture(t);
  const head = initRepo(repo);
  git(repo, ["read-tree", "-m", "-u", "HEAD"]);
  fs.appendFileSync(path.join(repo, "tracked"), "edit\n");
  fs.writeFileSync(path.join(repo, "note.txt"), "note");
  const gitFile = resolveGitExecutable(repo);
  const calls = [];
  const { spawn } = childProcess.ChildProcess.prototype;
  t.mock.method(childProcess.ChildProcess.prototype, "spawn", function (options) {
    calls.push(options);
    return spawn.call(this, options);
  });
  const client = new CodexAppServerClient({ dataDir });
  client.executeTurn = async () => ({ status: "completed", items: [] });
  const job = { jobId: "readonly", cwd: repo, status: "running", sandbox: "read-only", whipCount: 0 };
  await client.runSingleTurn(job, "test");
  assert.equal(job.gitSummary.snapshotStatus, "skipped_read_only");
  assert.equal(calls.length, 0);
  const snapshot = await collectGitInfo(repo, head);
  assert.equal(snapshot.gitSummary.snapshotStatus, "complete");
  assert.equal(snapshot.gitSummary.trackedChanged, 1);
  assert.deepEqual(snapshot.gitSummary.untrackedPreview, ["note.txt"]);
  assert.match(snapshot.diffText, /\+edit/);
  assert.ok(calls.every(({ file }) => path.isAbsolute(file) && file === gitFile));
  const commands = calls.filter(({ args }) => args.includes("status") || args.includes("diff"));
  assert.equal(commands.length, 3);
  for (const { args, envPairs } of commands) {
    assert.ok(args.includes("core.hooksPath=" + gitFile));
    assert.ok(args.includes("core.fsmonitor=false"));
    assert.ok(envPairs.includes("GIT_OPTIONAL_LOCKS=0"));
    if (args.includes("diff")) {
      assert.ok(args.includes("--no-ext-diff"));
      assert.ok(args.includes("--no-textconv"));
    }
  }
});

test("X33 B×C×E: polling exposes suspicion-only writes and clears without pruning the authorized history", (t) => {
  const { store } = fixture(t);
  const beat = Date.now() - 180_000;
  const active = {
    jobId: "active", status: "running", ownerInstanceId: foreign,
    heartbeatAt: new Date(beat).toISOString(), future: { revision: 3 },
  };
  const history = Array.from({ length: 55 }, (_, n) => ({ jobId: "old" + n, status: "completed", whipCount: 0 }));
  update(store, (jobs) => jobs.push(active, ...history), { pruneHistory: false });
  const poll = () => createJobPoller(store, { inspect: true })({ pruneHistory: false });
  const first = poll();
  assert.equal(first.jobs.length, 56);
  assert.equal(first.jobs[0].heartbeatSuspicion.beat, beat);
  assert.equal(first.jobs[0].status, "running");
  store.writeHeartbeat("active", 0, foreign, new Date().toISOString());
  const second = poll();
  assert.equal(second.jobs.length, 56);
  assert.equal(second.jobs[0].heartbeatSuspicion, undefined);
  assert.deepEqual(second.jobs[0].future, active.future);
  assert.equal(store.readCompletionSignal("active", 0), undefined);
  assert.equal(store.loadJobsStrict().at(-1).jobId, "old54");
});

test("X34 B×E×P0×P1: snapshots and pinned reads reconcile legacy archives without exposing drafts or raw diagnostics", async (t) => {
  const { store, repo, connect } = fixture(t);
  const ts = "2026-01-02T00:00:00Z";
  const prior = { whipCount: 0, ts, text: "interrupted", status: "failed", errorDiagnostics: "Bearer hidden-value" };
  const job = {
    jobId: "legacy", cwd: repo, sessionId: "s", status: "completed", whipCount: 1,
    threadId: "t", turnDurationMs: 456, lastResponse: "final", responseKind: "final_answer",
    responses: [prior], tokenUsage: { total: { totalTokens: 20 }, last: {} },
  };
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify([job]));
  const before = fs.readFileSync(store.JOBS_FILE, "utf8");
  const call = await connect(() => [repo]);
  const id = { job_id: "legacy", session_id: "s" };
  const read = async () => {
    const snapshot = success(await call("app_get_snapshot", { ...id, include_responses: true }));
    const { responses } = snapshot.selectedJob;
    assert.deepEqual(responses.map((r) => r.whipCount), [0, 1]);
    assert.equal(responses[0].errorDiagnostics, "Bearer [REDACTED]");
    assert.equal(responses[1].text, "final");
    assert.equal(responses[1].status, "completed");
    assert.equal(responses[1].responseKind, "final_answer");
    assert.equal(responses[1].durationMs, 456);
    assert.equal(responses[1].tokenUsage.total.totalTokens, 20);
    assert.equal(responses[1].errorDiagnostics, undefined);
    return responses[1];
  };
  await read();
  assert.equal(fs.readFileSync(store.JOBS_FILE, "utf8"), before);
  const priorReply = await call("codex_status", { ...id, whip_count: 0 });
  success(priorReply);
  assert.match(priorReply.content[0].text, /stderr: Bearer \[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(priorReply), /hidden-value/);
  update(store, ([disk]) => disk.responses.push({
    whipCount: 1, ts, status: "failed", text: "stale commentary and draft", responseKind: "partial",
    error: "stale", errorDiagnostics: "stale", future: { saved: true },
  }));
  const current = await read();
  assert.deepEqual(current.future, { saved: true });
  assert.equal(current.error, undefined);
  success(await call("codex_whip", { ...id, prompt: "next", wait_seconds: 0, expected_whip_count: 1 }));
  const archived = await call("codex_status", { ...id, whip_count: 1, response_offset: 0 });
  success(archived);
  assert.match(archived.content[0].text, /response_kind: final_answer[\s\S]*\nfinal$/);
  assert.doesNotMatch(archived.content[0].text, /stale|draft|stderr/);
  assert.deepEqual(store.loadJobsStrict()[0].responses[1], current);
});
