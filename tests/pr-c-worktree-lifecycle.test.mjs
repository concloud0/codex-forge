import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CodexAppServerClient, gitEnvironment, prepareWorktree } from "../src/codex-runtime.mjs";
import { acquireFileLock, createJobStore, hasWorktreeUsage, isPidAlive, RUNNER_HEARTBEAT_STALE_MS } from "../src/job-store.mjs";
import { resolveGitExecutable } from "../src/git-exec.mjs";
import { createJobPoller } from "../src/server-polling.mjs";
import { createWorktreeCleanup } from "../src/worktree-cleanup.mjs";

const runtime = new URL("../src/codex-runtime.mjs", import.meta.url);
const instanceId = "inst_" + process.pid + "_abc";
const runnerId = "inst_" + process.pid + "_def";

async function withChildMethod(key, replacement, action) {
  const original = childProcess[key];
  try {
    childProcess[key] = replacement;
    syncBuiltinESMExports();
    return await action();
  } finally {
    childProcess[key] = original;
    syncBuiltinESMExports();
  }
}

function fixture(t, options = {}) {
  const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pr-c-")));
  const rm = fsp.rm;
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5 }));
  const store = createJobStore({ dataDir, instanceId, ...options });
  const update = (mutate) => store.updateJobs((jobs) => {
    mutate(jobs);
    return [];
  });
  return { dataDir, store, update };
}

function git(cwd, ...args) {
  return execFileSync(resolveGitExecutable(cwd), ["-c", "user.name=Test", "-c", "user.email=test@example.org",
    "-c", "core.autocrlf=false", ...args], {
    cwd, env: gitEnvironment(), windowsHide: true, encoding: "utf8",
  }).trim();
}

// Build the graph with plumbing. All objects are created in the temporary origin.
function initRepo(dataDir) {
  const origin = path.join(dataDir, "origin");
  git(dataDir, "init", "-q", "-b", "main", origin);
  fs.writeFileSync(path.join(origin, ".gitignore"), "weights/\n*.private\n");
  git(origin, "update-index", "--add", ".gitignore");
  const base = git(origin, "commit-tree", git(origin, "write-tree"), "-m", "base");
  git(origin, "update-ref", "refs/heads/main", base);
  return { origin, base };
}

function checkout(t) {
  const { dataDir, store, update } = fixture(t);
  const { origin, base } = initRepo(dataDir);
  const tree = path.join(store.WORKTREES_DIR, "job");
  git(origin, "worktree", "add", "-q", "--detach", tree);
  update((jobs) => jobs.push({
    jobId: "job", status: "completed", whipCount: 0, cwd: tree, worktreePath: tree,
    originRepoRoot: origin, worktreeBase: base,
  }));
  const { cleanupJobWorktree } = createWorktreeCleanup({ store, instanceId });
  const cleanup = (args) => cleanupJobWorktree({ source: "model", jobId: "job", ...args });
  function advance() {
    const parent = git(tree, "rev-parse", "HEAD");
    const head = git(origin, "commit-tree", "HEAD^{tree}", "-p", parent, "-m", "unpublished");
    git(tree, "update-ref", "HEAD", head, parent);
    return head;
  }
  return { dataDir, store, update, origin, tree, cleanup, advance };
}

test("BE-H02: only read-only and a definite non-repository skip isolation", async (t) => {
  const { dataDir: cwd, store } = fixture(t);
  const options = { worktreesDir: store.WORKTREES_DIR };
  const job = { jobId: "job", status: "running", cwd, events: [] };
  await prepareWorktree(job, options);
  assert.match(job.events.at(-1).text, /不是 Git/);
  fs.mkdirSync(path.join(cwd, ".git")); // broken repo also yields exit 128
  await assert.rejects(prepareWorktree(job, options), /Git 工作区/);
  await prepareWorktree({ ...job, sandbox: "read-only" }, options);
  assert.match(job.events.at(-1).text, /只读/);
  assert.equal(fs.existsSync(store.WORKTREES_DIR), false);
});

test("M1: both logical and physical ancestors must be free of .git, including junctions", async (t) => {
  const { dataDir, store } = fixture(t);
  const real = path.join(dataDir, "physical", "subdir");
  const link = path.join(dataDir, "logical", "link");
  fs.mkdirSync(real, { recursive: true });
  fs.mkdirSync(path.dirname(link));
  fs.symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
  const job = { jobId: "job", status: "running", cwd: link, events: [] };
  const prepare = () => prepareWorktree(job, { worktreesDir: store.WORKTREES_DIR });
  for (const parent of [path.dirname(real), path.dirname(link)]) {
    const marker = path.join(parent, ".git");
    fs.mkdirSync(marker);
    await assert.rejects(prepare(), /Git 工作区/);
    fs.rmdirSync(marker);
  }
  const native = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, "native", (file, ...args) => {
    if (file === link) throw Object.assign(new Error("realpath denied"), { code: "EACCES" });
    return native(file, ...args);
  });
  await assert.rejects(prepare(), /realpath|Git 工作区/);
  assert.deepEqual(job.events, []);
  assert.equal(fs.existsSync(store.WORKTREES_DIR), false);
});

test("BE-H02: launch, timeout, permission and ambiguous Git errors stop before persistence", async (t) => {
  const { dataDir: cwd, store } = fixture(t);
  let failure;
  let failCommon;
  // The shared Git executor is already imported. Intercept the actual probe
  // while it runs, retaining the real host config and other test processes.
  function execFile() { assert.fail("unexpected Git process"); }
  execFile[promisify.custom] = async (git, args, options) => {
    assert.ok(path.isAbsolute(git));
    assert.match(path.basename(git), /^git(?:\.exe)?$/i);
    assert.equal(options.env.LC_ALL, "C");
    assert.equal(options.timeout, 5000);
    if (failCommon && args.includes("--show-toplevel")) return { stdout: cwd + "\n" };
    throw failure;
  };
  const notRepo = "fatal: not a git repository (or any of the parent directories): .git\n";
  for (const fault of [
    { code: "ENOENT" }, { code: "EACCES" }, { code: 128, stderr: notRepo, killed: true },
    { code: 128, stderr: "fatal: detected dubious ownership" },
    { code: 1, stderr: notRepo }, { code: 128, stderr: notRepo, common: true },
  ]) {
    failure = Object.assign(new Error("probe"), fault);
    failCommon = fault.common;
    const job = { jobId: "job", status: "running", sandbox: "workspace-write", cwd, events: [] };
    let persists = 0;
    await assert.rejects(withChildMethod("execFile", execFile, () => prepareWorktree(job, {
      worktreesDir: store.WORKTREES_DIR, onPersist: () => { persists++; },
    })), (error) => error.cause === failure && /已停止任务/.test(error.message));
    assert.equal(persists, 0);
    assert.equal(job.cwd, cwd);
    assert.equal(job.worktreePath, undefined);
    assert.deepEqual(job.events, []);
    assert.equal(fs.existsSync(store.WORKTREES_DIR), false);
  }
});

test("BE-H07: a child holds the common repo across cleanup instances, processes and data dirs", async (t) => {
  const { store, dataDir, tree, cleanup, update } = checkout(t);
  const child = { jobId: "child", cwd: tree, status: "running", events: [] };
  await prepareWorktree(child, { worktreesDir: store.WORKTREES_DIR });
  update((jobs) => jobs.push({ ...child, status: "completed" }));
  const independent = fixture(t);
  const sibling = { jobId: "job", cwd: tree, status: "running", events: [] };
  await prepareWorktree(sibling, { worktreesDir: independent.store.WORKTREES_DIR });
  if (process.platform === "win32") sibling.originGitCommonDir = sibling.originGitCommonDir.toUpperCase();
  independent.update((jobs) => jobs.push({ ...sibling, status: "completed" }));
  const second = createWorktreeCleanup({ store: createJobStore({ dataDir, instanceId: runnerId }), instanceId: runnerId });
  const parent = { source: "model", jobId: "job" };
  const pending = cleanup({ jobId: "child" });
  try {
    // The first await yields only after the durable claim. The synchronous
    // subprocess also prevents the first cleanup from finishing during this check.
    const childCode = [
      "import { createJobStore } from " + JSON.stringify(new URL("./job-store.mjs", runtime).href),
      "import { createWorktreeCleanup } from " + JSON.stringify(new URL("./worktree-cleanup.mjs", runtime).href),
      "const instanceId = 'inst_' + process.pid + '_abc'",
      "const store = createJobStore({ instanceId, dataDir: process.argv[1] })",
      "const c = createWorktreeCleanup({store, instanceId})",
      "console.log((await c.cleanupJobWorktree({source:'model', jobId:'job'})).code)",
    ].join(";\n");
    const compete = (dir) => execFileSync(process.execPath, ["--input-type=module", "-e", childCode, dir],
      { encoding: "utf8", windowsHide: true }).trim();
    assert.equal(compete(dataDir), "BUSY");
    assert.equal(compete(independent.dataDir), "BUSY");
    independent.update(([job]) => { delete job.originGitCommonDir; });
    assert.equal(compete(independent.dataDir), "BUSY", "legacy linked origin");
    assert.equal((await second.cleanupJobWorktree(parent)).code, "BUSY");
    assert.equal((await cleanup({ jobId: "child" })).code, "BUSY");
  } finally {
    assert.equal((await pending).code, "REMOVED");
  }
  const other = createWorktreeCleanup({ store: independent.store, instanceId });
  assert.equal((await other.cleanupJobWorktree(parent)).code, "REMOVED");
  assert.equal((await second.cleanupJobWorktree(parent)).code, "REMOVED");
});

test("BE-H07: a nonblocking lock reclaims a dead owner and excludes live contenders", (t) => {
  const { dataDir } = fixture(t);
  const file = path.join(dataDir, "test.lock");
  fs.writeFileSync(file, "inst_0_dead");
  const release = acquireFileLock(file, instanceId);
  assert.equal(typeof release, "function");
  try {
    assert.equal(acquireFileLock(file, runnerId), undefined);
    assert.equal(fs.readFileSync(file, "utf8"), instanceId);
  } finally {
    release();
  }
  assert.equal(fs.existsSync(file), false);
});

test("M2: failed Windows repo unlocks are retried only for the exact abandoned token", async (t) => {
  const { tree, cleanup } = checkout(t);
  fs.writeFileSync(path.join(tree, "dirty"), "keep");
  const remove = fs.rmSync;
  let lock, token, fault = "EBUSY";
  const warnings = [];
  t.mock.method(process, "emitWarning", (warning) => warnings.push(String(warning)));
  t.mock.method(fs, "rmSync", (file, ...args) => {
    if (fault && /^codex-forge-worktree-[a-f0-9]+\.lock$/.test(path.basename(file))) {
      lock = file;
      token = fs.readFileSync(file, "utf8");
      throw Object.assign(new Error("Windows sharing violation"), { code: fault });
    }
    return remove(file, ...args);
  });
  t.after(() => {
    if (lock && fs.existsSync(lock) && [token, runnerId].includes(fs.readFileSync(lock, "utf8"))) remove(lock);
  });
  assert.equal((await cleanup()).code, "DIRTY");
  assert.ok(warnings.some((text) => text.includes("EBUSY")));
  assert.equal(fs.readFileSync(lock, "utf8"), token);
  fault = null;
  assert.equal((await cleanup()).code, "DIRTY");
  assert.equal(fs.existsSync(lock), false);
  fault = "EPERM";
  assert.equal((await cleanup()).code, "DIRTY");
  assert.ok(warnings.some((text) => text.includes("EPERM")));
  fault = null;
  fs.writeFileSync(lock, runnerId);
  assert.equal((await cleanup()).code, "BUSY");
  assert.equal(fs.readFileSync(lock, "utf8"), runnerId);
});

// Inject a writer exactly after a successful jobs.json transaction releases its lock.
function afterSave(t, store, predicate, action) {
  const update = store.updateJobs;
  const hook = t.mock.method(store, "updateJobs", (...args) => {
    update(...args);
    if (predicate(store.loadJobsStrict()[0])) {
      hook.mock.restore();
      action();
    }
  });
}

const savedFingerprint = (job) => Boolean(job.worktreeCleanupVerifiedFingerprint);

test("H1: a detached commit during the last jobs.lock acquisition survives removal", async (t) => {
  const { tree, store, cleanup, advance } = checkout(t);
  const update = store.updateJobs;
  let head;
  t.mock.method(store, "updateJobs", (change, options) => update((jobs) => {
    if (!head && jobs[0].worktreeCleanupRemoving) {
      assert.ok(fs.existsSync(store.JOBS_LOCK));
      head = advance();
    }
    return change(jobs);
  }, options));
  const check = await cleanup();
  assert.ok(head);
  assert.equal(check.code, "DIRTY");
  assert.match(check.message, /未合并提交/);
  assert.equal(git(tree, "rev-parse", "HEAD"), head);
});

for (const phase of ["reachability", "locked gate"]) {
  test("Fusion H2: a clean checkout retains a detached commit during " + phase, async (t) => {
    const { tree, store, cleanup, advance } = checkout(t);
    const { spawn } = childProcess.ChildProcess.prototype;
    let head;
    let checked = false;
    let removed = false;
    t.mock.method(childProcess.ChildProcess.prototype, "spawn", function (options) {
      if (options.args.includes("remove")) removed = true;
      if (!checked && options.args.includes("for-each-ref") && store.loadJobs()[0].worktreeCleanupRemoving) {
        checked = true;
        if (phase === "reachability") head = advance();
      }
      return spawn.call(this, options);
    });
    const read = store.loadJobsStrict;
    t.mock.method(store, "loadJobsStrict", (options) => {
      const records = read(options);
      if (!head && checked && phase === "locked gate" && fs.existsSync(store.JOBS_LOCK)) head = advance();
      return records;
    });
    const outcome = await cleanup();
    assert.ok(head, phase);
    assert.equal(removed, false);
    assert.ok(["STALE_CONFIRMATION", "DIRTY", "UNSAFE_PATH"].includes(outcome.code), outcome.code);
    assert.equal(git(tree, "rev-parse", "HEAD"), head);
    assert.equal(store.loadJobs()[0].worktreeCleanupRemoving, undefined);
    const next = await cleanup();
    assert.equal(next.code, "DIRTY");
    assert.equal(next.risk, "unmerged");
    assert.ok(next.confirmation);
  });
}

test("M3: a recorded base lost by the origin needs confirmation until reachable again", async (t) => {
  const { tree, origin, cleanup } = checkout(t);
  const head = git(tree, "rev-parse", "HEAD");
  git(origin, "update-ref", "-d", "refs/heads/main", head);
  const check = await cleanup();
  assert.equal(check.code, "DIRTY");
  assert.match(check.message, /未合并提交/);
  git(origin, "update-ref", "refs/heads/rescued", head);
  assert.equal((await cleanup()).code, "REMOVED");
});

test("M4: a completed child retains its parent until the child has been cleaned up", async (t) => {
  const { tree, store, cleanup, update } = checkout(t);
  const child = { jobId: "child", cwd: tree, status: "running", events: [] };
  await prepareWorktree(child, { worktreesDir: store.WORKTREES_DIR });
  update((jobs) => jobs.push({ ...child, status: "completed" }));
  assert.equal((await cleanup({ force: true })).code, "BUSY");
  assert.ok(fs.existsSync(tree));
  assert.equal((await cleanup({ jobId: "child" })).code, "REMOVED");
  assert.equal((await cleanup()).code, "REMOVED");
});

test("M4: a child in another store remains verifiable after its linked origin is gone", async (t) => {
  const { tree, cleanup, origin } = checkout(t);
  const { store, update } = fixture(t);
  const child = { jobId: "child", cwd: tree, status: "running", events: [] };
  await prepareWorktree(child, { worktreesDir: store.WORKTREES_DIR });
  update((jobs) => jobs.push({ ...child, status: "completed" }));
  assert.equal((await cleanup()).code, "REMOVED");
  const { cleanupJobWorktree } = createWorktreeCleanup({ store, instanceId });
  const request = { source: "model", jobId: "child" };
  const ignored = path.join(child.worktreePath, "local.private");
  fs.writeFileSync(ignored, "keep");
  assert.equal((await cleanupJobWorktree(request)).code, "DIRTY");
  fs.unlinkSync(ignored);
  assert.equal((await cleanupJobWorktree(request)).code, "REMOVED");
  assert.doesNotMatch(git(origin, "worktree", "list", "--porcelain"), /worktrees\/child/);
});

test("BE-H07: adding ignored files invalidates uncommitted and mixed confirmations", async (t) => {
  const { tree, cleanup, advance } = checkout(t);
  const app = { source: "app", scope: "all", whipCount: 0 };
  const local = path.join(tree, "data.private");
  fs.writeFileSync(path.join(tree, "new"), "untracked");
  for (const unmerged of [false, true]) {
    if (unmerged) advance();
    const first = await cleanup(app);
    assert.equal(first.code, "DIRTY");
    fs.writeFileSync(local, "ignored");
    assert.equal((await cleanup({ ...app, force: true, confirmation: first.confirmation })).code, "STALE_CONFIRMATION");
    assert.equal(fs.readFileSync(local, "utf8"), "ignored");
    fs.unlinkSync(local);
  }
});

test("H2: restoring the registered worktree during an orphan retry invalidates force", async (t) => {
  const { tree, origin, cleanup } = checkout(t);
  const app = { source: "app", scope: "all", whipCount: 0 };
  fs.renameSync(origin, origin + "-away");
  const first = await cleanup(app);
  assert.equal(first.code, "ORPHAN");
  const rm = t.mock.method(fsp, "rm", async (file) => {
    assert.equal(file, tree);
    fs.renameSync(origin + "-away", origin);
    throw Object.assign(new Error("transient sharing violation"), { code: "EBUSY" });
  });
  assert.equal((await cleanup({ ...app, force: true, confirmation: first.confirmation })).code, "STALE_CONFIRMATION");
  assert.equal(rm.mock.callCount(), 1);
  assert.ok(fs.existsSync(path.join(tree, ".git")));
  assert.equal((await cleanup()).code, "REMOVED");
});

for (const locked of [false, true]) {
  test("H2: restored registration stops a retry after .git was removed (locked=" + locked + ")", async (t) => {
    const { tree, origin, cleanup } = checkout(t);
    if (locked) git(origin, "worktree", "lock", tree);
    fs.renameSync(origin, origin + "-away");
    const app = { source: "app", scope: "all", whipCount: 0 };
    const keep = path.join(tree, "keep");
    fs.writeFileSync(keep, "remaining files");
    const first = await cleanup(app);
    assert.equal(first.code, "ORPHAN");
    const rm = t.mock.method(fsp, "rm", async (file) => {
      assert.equal(file, tree);
      fs.unlinkSync(path.join(tree, ".git"));
      fs.renameSync(origin + "-away", origin);
      throw Object.assign(new Error("partial removal"), { code: "EPERM" });
    });
    const check = await cleanup({ ...app, force: true, confirmation: first.confirmation });
    assert.equal(check.code, locked ? "GIT_LOCKED" : "STALE_CONFIRMATION");
    assert.equal(rm.mock.callCount(), 1);
    assert.equal(fs.readFileSync(keep, "utf8"), "remaining files");
    assert.match(git(origin, "worktree", "list", "--porcelain"), /worktrees\/job/);
  });
}

test("BE-H07: a job entering after fingerprint persistence wins before removal", async (t) => {
  const { tree, store, update, cleanup } = checkout(t);
  afterSave(t, store, savedFingerprint, () => update((jobs) => {
    jobs.push({ jobId: "other", status: "running", cwd: path.join(tree, "src") });
  }));
  assert.equal((await cleanup()).code, "BUSY");
  assert.ok(fs.existsSync(tree));
  const [job, other] = store.loadJobsStrict();
  assert.equal(other.status, "running");
  assert.equal(job.worktreeCleanupOwner, undefined);
  assert.equal(job.worktreeCleanupVerifiedFingerprint, undefined);
  update((jobs) => { jobs[1].status = "completed"; });
});

test("BE-H07: the last locked read detects a legacy writer that bypassed the reservation", async (t) => {
  const { tree, store, cleanup } = checkout(t);
  afterSave(t, store, (job) => job.worktreeCleanupRemoving, () => {
    const jobs = store.loadJobsStrict();
    jobs.push({ jobId: "legacy", status: "running", cwd: tree });
    fs.writeFileSync(store.JOBS_FILE, JSON.stringify(jobs));
  });
  assert.equal((await cleanup()).code, "BUSY");
  assert.ok(fs.existsSync(tree));
  assert.equal(store.loadJobsStrict()[0].worktreeCleanupRemoving, undefined);
});

test("BE-H07: a reserved tree rejects dispatch through a junction until cleanup finishes", async (t) => {
  const { dataDir, tree, store, cleanup } = checkout(t);
  const alias = path.join(dataDir, "alias");
  fs.symlinkSync(tree, alias, process.platform === "win32" ? "junction" : "dir");
  const other = createJobStore({ dataDir, instanceId: runnerId });
  const start = () => other.updateJobs((jobs) => {
    jobs.push({ jobId: "other", status: "running", cwd: path.join(alias, "new") });
    return [];
  });
  let blocked = false;
  afterSave(t, store, (job) => job.worktreeCleanupRemoving, () => {
    assert.throws(start, { code: "EBUSY" });
    blocked = true;
  });
  assert.equal((await cleanup()).code, "REMOVED");
  assert.ok(blocked);
  assert.equal(other.loadJobsStrict().length, 1);
  assert.equal(other.loadJobsStrict()[0].worktreeCleanupRemoving, undefined);
});

test("H5: a foreign data dir sees the reservation through an alias and can dispatch after release", async (t) => {
  const { tree, store, cleanup } = checkout(t);
  const other = fixture(t, { instanceId: runnerId });
  const alias = path.join(other.dataDir, "alias");
  fs.symlinkSync(tree, alias, process.platform === "win32" ? "junction" : "dir");
  const cwd = path.join(alias, "not-created-yet");
  const dispatch = () => other.update((jobs) => jobs.push({ jobId: "foreign", status: "running", cwd }));
  const code = [
    "import {createJobStore} from " + JSON.stringify(new URL("./job-store.mjs", runtime).href),
    "const store = createJobStore({dataDir:process.argv[1],instanceId:'inst_'+process.pid+'_afe'})",
    "try { store.updateJobs(jobs => { jobs.push({jobId:'remote',status:'running',cwd:process.argv[2]}); return []; }) }",
    "catch (e) { console.log(e.code) }",
  ].join("\n");
  let checked = false;
  afterSave(t, store, (job) => job.worktreeCleanupRemoving, () => {
    assert.throws(dispatch, { code: "EBUSY" });
    assert.equal(execFileSync(process.execPath, ["--input-type=module", "-e", code, other.dataDir, cwd],
      { encoding: "utf8", windowsHide: true }).trim(), "EBUSY");
    other.update((jobs) => jobs.push({ jobId: "elsewhere", status: "running", cwd: other.dataDir }));
    fs.writeFileSync(path.join(tree, "late.private"), "keep");
    checked = true;
  });
  assert.equal((await cleanup()).code, "DIRTY");
  assert.ok(checked);
  assert.equal(other.store.loadJobsStrict().length, 1);
  dispatch();
  assert.equal(other.store.loadJobsStrict().length, 2);
  other.update((jobs) => { jobs[1].status = "completed"; });
});

function usageFiles(tree) {
  const key = createHash("sha256").update(process.platform === "win32" ? tree.toLowerCase() : tree).digest("hex");
  const dir = path.join(os.tmpdir(), "codex-forge-usage-" + key);
  return fs.existsSync(dir) ? fs.readdirSync(dir).map((name) => path.join(dir, name)) : [];
}

test("H5: an earlier foreign dispatch protects the tree across claim, beats and restart", async (t) => {
  const { tree, cleanup, dataDir } = checkout(t);
  const other = fixture(t);
  const alias = path.join(other.dataDir, "alias");
  fs.symlinkSync(tree, alias, process.platform === "win32" ? "junction" : "dir");
  other.update((jobs) => jobs.push({
    jobId: "job", status: "running", cwd: path.join(alias, "new"),
    ownerInstanceId: instanceId, launchNonce: "claim", whipCount: 0,
  }));
  const code = [
    "import {createJobStore} from " + JSON.stringify(new URL("./job-store.mjs", runtime).href),
    "import {createWorktreeCleanup} from " + JSON.stringify(new URL("./worktree-cleanup.mjs", runtime).href),
    "const instanceId='inst_'+process.pid+'_beef'",
    "const store=createJobStore({dataDir:process.argv[1],instanceId})",
    "const api=createWorktreeCleanup({store,instanceId})",
    "console.log((await api.cleanupJobWorktree({source:'model',jobId:'job',force:true})).code)",
  ].join(";\n");
  assert.equal(execFileSync(process.execPath, ["--input-type=module", "-e", code, dataDir],
    { encoding: "utf8", windowsHide: true }).trim(), "BUSY");
  const [launchLease] = usageFiles(tree);
  other.update(([job]) => {
    delete job.launchNonce;
    job.ownerInstanceId = runnerId;
    job.runnerPid = process.pid;
  });
  const files = usageFiles(tree);
  assert.equal(files.length, 1);
  assert.notEqual(files[0], launchLease);
  fs.utimesSync(files[0], 1, 1);
  assert.equal((await cleanup()).code, "BUSY", "sleep alone does not expire a live PID");
  const writer = createJobStore({ dataDir: other.dataDir, instanceId: runnerId });
  assert.equal(writer.writeHeartbeat("job", 0, runnerId, new Date().toISOString()), true);
  assert.ok(fs.statSync(files[0]).mtimeMs > 1000);
  // Retire the original canonical lease even if the junction disappeared.
  fs.unlinkSync(alias);
  assert.equal((await cleanup({ force: true })).code, "BUSY");
  writer.updateJobs(([job]) => {
    job.status = "completed";
    return [job];
  });
  assert.deepEqual(usageFiles(tree), []);
  assert.equal((await cleanup()).code, "REMOVED");
});

test("H5: foreign users with identical job and owner IDs are independent, including a late dispatch", async (t) => {
  const { tree, store, cleanup } = checkout(t);
  const a = fixture(t), b = fixture(t);
  const start = (target) => target.update((jobs) => jobs.push({
    jobId: "same", status: "running", ownerInstanceId: runnerId, cwd: tree,
  }));
  afterSave(t, store, savedFingerprint, () => { start(a); start(b); });
  assert.equal((await cleanup()).code, "BUSY");
  assert.equal(usageFiles(tree).length, 2);
  a.update(([job]) => { job.status = "failed"; });
  assert.equal((await cleanup()).code, "BUSY");
  b.update(([job]) => { job.status = "aborted"; });
  assert.deepEqual(usageFiles(tree), []);
  assert.equal((await cleanup()).code, "REMOVED");
});

// Hold a real PID across recovery. Closing stdin lets the test choose the
// exact point at which the simulated runner exits without racing a timer.
function leaseRunner(t) {
  const child = childProcess.spawn(process.execPath, ["-e", "process.stdin.resume()"], {
    stdio: ["pipe", "ignore", "ignore"], windowsHide: true,
  });
  const closed = once(child, "close");
  const stop = () => {
    if (!child.stdin.writableEnded) child.stdin.end();
    return closed;
  };
  t.after(stop);
  return { ownerInstanceId: "inst_" + child.pid + "_def", runnerPid: child.pid, stop };
}

test("H5: reclaiming a stale live PID blocks foreign cleanup until the runner exits", async (t) => {
  const { tree, cleanup } = checkout(t);
  const { store, update } = fixture(t, { heartbeatGraceMs: 500 });
  const { ownerInstanceId, runnerPid, stop } = leaseRunner(t);
  update((jobs) => jobs.push({
    jobId: "busy", status: "running", ownerInstanceId, runnerPid, cwd: tree, heartbeatAt: stale,
  }));
  const [lease] = usageFiles(tree);
  fs.utimesSync(lease, 1, 1);
  // An unclaimed dispatch in the same recovery batch has a live launcher
  // but no runner. Only the runner's lease should survive the commit.
  update((jobs) => jobs.push({
    jobId: "pending", status: "running", ownerInstanceId: instanceId, cwd: tree,
    launchNonce: "pending", launchDeadlineAt: new Date(now + 500).toISOString(),
  }));
  assert.equal(usageFiles(tree).length, 2);
  assert.equal(store.reconcileStaleJobs({ now }).recoveredCount, 0);
  assert.equal(store.reconcileStaleJobs({ now: now + 501 }).recoveredCount, 2);
  assert.equal(store.loadJobsStrict()[0].status, "aborted");
  assert.equal(store.readCompletionSignal("busy", 0).status, "aborted");
  assert.ok(isPidAlive(runnerPid));
  assert.deepEqual(usageFiles(tree), [lease]);
  assert.equal((await cleanup({ force: true })).code, "BUSY");
  assert.ok(fs.existsSync(tree));
  await stop();
  assert.equal(isPidAlive(runnerPid), false);
  assert.equal((await cleanup()).code, "REMOVED");
  assert.deepEqual(usageFiles(tree), []);
});

test("H5: failed dispatch rolls back its lease, failed terminal commit keeps it until stale recovery", async (t) => {
  const { tree, cleanup } = checkout(t);
  const { store, update } = fixture(t, { heartbeatGraceMs: 500 });
  const { ownerInstanceId, runnerPid, stop } = leaseRunner(t);
  const start = () => update((jobs) => jobs.push({
    jobId: "busy", status: "running", ownerInstanceId, runnerPid, cwd: tree, heartbeatAt: stale,
  }));
  let fail = true;
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (tmp, dest) => {
    if (fail && dest === store.JOBS_FILE) {
      assert.equal(usageFiles(tree).length, 1);
      throw Object.assign(new Error("transaction failed"), { code: "EIO" });
    }
    return rename(tmp, dest);
  });
  assert.throws(start, { code: "EIO" });
  assert.deepEqual(usageFiles(tree), []);
  fail = false;
  start();
  assert.equal(store.reconcileStaleJobs({ now }).recoveredCount, 0);
  fail = true;
  assert.throws(() => store.reconcileStaleJobs({ now: now + 501 }), { code: "EIO" });
  assert.equal((await cleanup()).code, "BUSY");
  await stop();
  assert.equal(isPidAlive(runnerPid), false);
  fail = false;
  assert.equal(store.reconcileStaleJobs({ now: now + 502 }).recoveredCount, 1);
  assert.deepEqual(usageFiles(tree), []);
  assert.equal((await cleanup()).code, "REMOVED");
});

test("H5: a crashed foreign store's lease expires only after its last heartbeat is stale", async (t) => {
  const { tree, cleanup } = checkout(t);
  const other = fixture(t);
  other.update((jobs) => jobs.push({ jobId: "gone", status: "running", cwd: tree, ownerInstanceId: "inst_0_dead" }));
  assert.equal((await cleanup()).code, "BUSY");
  const [lease] = usageFiles(tree);
  fs.utimesSync(lease, 1, 1);
  assert.equal((await cleanup()).code, "REMOVED");
  assert.deepEqual(usageFiles(tree), []);
});

test("H5: missing siblings do not leak leases, pending checkouts are protected before creation", (t) => {
  const { store, update } = fixture(t);
  const tree = path.join(store.WORKTREES_DIR, "future");
  update((jobs) => jobs.push({ jobId: "future", status: "running", cwd: tree }));
  assert.deepEqual(usageFiles(tree), []);
  update(([job]) => { job.ownerInstanceId = runnerId; });
  assert.equal(usageFiles(tree).length, 1);
  update(([job]) => { job.worktreePath = tree; });
  assert.equal(usageFiles(tree).length, 1);
  update(([job]) => { job.status = "failed"; });
  assert.deepEqual(usageFiles(tree), []);
});

test("BE-H07: a junction inserted at reservation cannot escape forced removal", async (t) => {
  const { tree, store, cleanup, dataDir } = checkout(t);
  const external = path.join(dataDir, "external");
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, "keep"), "safe");
  afterSave(t, store, (job) => job.worktreeCleanupRemoving, () => {
    fs.symlinkSync(external, path.join(tree, "link"), process.platform === "win32" ? "junction" : "dir");
  });
  assert.equal((await cleanup({ force: true })).code, "UNSAFE_PATH");
  assert.equal(fs.readFileSync(path.join(external, "keep"), "utf8"), "safe");
  assert.equal(store.loadJobsStrict()[0].worktreeCleanupRemoving, undefined);
  assert.equal(store.loadJobsStrict()[0].worktreeCleanupVerifiedFingerprint, undefined);
});

for (const sameHead of [false, true]) {
  test("BE-H07: protects late " + (sameHead ? "loss of reachability" : "detached HEAD change"), async (t) => {
    const { tree, origin, store, cleanup, advance } = checkout(t);
    let head;
    if (sameHead) {
      head = advance();
      git(origin, "update-ref", "refs/heads/saved", head);
    }
    afterSave(t, store, (job) => job.worktreeCleanupRemoving, () => {
      if (sameHead) git(origin, "update-ref", "-d", "refs/heads/saved", head);
      else head = advance();
    });
    const check = await cleanup();
    assert.equal(check.code, "DIRTY");
    assert.match(check.message, /未合并提交/);
    assert.equal(git(tree, "rev-parse", "HEAD"), head);
  });
}

test("BE-H07: ignored data and config require confirmation, including arrivals during cleanup", async (t) => {
  const { tree, store, cleanup } = checkout(t);
  const weights = path.join(tree, "weights");
  afterSave(t, store, savedFingerprint, () => {
    fs.mkdirSync(weights);
    for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(weights, String(i)), "data");
  });
  const app = { source: "app", scope: "all", whipCount: 0 };
  assert.equal((await cleanup(app)).code, "DIRTY");
  assert.equal(git(tree, "status", "--porcelain"), "");
  assert.equal(git(tree, "status", "--porcelain", "--ignored=matching"), "!! weights/");
  fs.writeFileSync(path.join(tree, "local.private"), "private");
  const dirty = await cleanup(app);
  assert.equal(dirty.code, "DIRTY");
  assert.match(dirty.message, /忽略/);
  assert.ok(dirty.confirmation);
  assert.equal(fs.readFileSync(path.join(weights, "99"), "utf8"), "data");
  assert.equal((await cleanup({ ...app, force: true, confirmation: dirty.confirmation })).code, "REMOVED");
});

const now = Date.parse("2026-01-10T00:00:00Z");
const stale = new Date(now - RUNNER_HEARTBEAT_STALE_MS - 1).toISOString();
function staleRunner(t, heartbeatGraceMs = 500) {
  const setup = fixture(t, { heartbeatGraceMs });
  setup.update((jobs) => jobs.push({
    jobId: "job", whipCount: 0, status: "running", ownerInstanceId: runnerId, runnerPid: process.pid, heartbeatAt: stale,
  }));
  return setup;
}

function turnLock(store) {
  return store.heartbeatPath("job", 0).replace(/\.json$/, ".lock");
}

test("polling refreshes the snapshot when heartbeat suspicion starts or clears without recovery", (t) => {
  const { store } = staleRunner(t, 15_000);
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  const reconcile = t.mock.method(store, "reconcileStaleJobs");
  const poll = createJobPoller(store);
  const initial = store.loadJobsSnapshot();
  const suspect = poll();
  assert.deepEqual(suspect[0].heartbeatSuspicion, { since: now, beat: Date.parse(stale) });
  assert.equal(initial[0].heartbeatSuspicion, undefined);
  clock += 4_000;
  assert.equal(poll({ background: true }), suspect);
  clock += 4_000;
  assert.equal(store.writeHeartbeat("job", 0, runnerId, new Date(clock).toISOString()), true);
  const refreshed = poll({ background: true });
  assert.equal(refreshed[0].status, "running");
  assert.equal(refreshed[0].heartbeatSuspicion, undefined);
  assert.equal(poll(), refreshed);
  assert.deepEqual(reconcile.mock.calls.map(({ result }) => result), [
    { recoveredCount: 0, changed: true, unclaimed: [] },
    { recoveredCount: 0, changed: false, unclaimed: [] },
    { recoveredCount: 0, changed: true, unclaimed: [] },
  ]);
});

test("H3: a fresh heartbeat lock wins, but a wedged or reused live PID has a bounded lock", (t) => {
  const { store } = staleRunner(t);
  const lock = turnLock(store);
  store.reconcileStaleJobs({ now });
  fs.writeFileSync(lock, runnerId);
  assert.equal(store.reconcileStaleJobs({ now: now + 501 }).recoveredCount, 0);
  assert.equal(fs.readFileSync(lock, "utf8"), runnerId);
  fs.utimesSync(lock, 1, 1);
  assert.equal(store.reconcileStaleJobs({ now: now + 502 }).recoveredCount, 1);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(store.readCompletionSignal("job", 0).status, "aborted");
});

test("H3: a dead heartbeat lock owner is reclaimed without waiting for lock expiry", (t) => {
  const { store } = staleRunner(t);
  store.reconcileStaleJobs({ now });
  fs.writeFileSync(turnLock(store), "inst_0_dead");
  assert.equal(store.reconcileStaleJobs({ now: now + 501 }).recoveredCount, 1);
  assert.equal(fs.existsSync(turnLock(store)), false);
});

test("H3: recovery revalidates a heartbeat lock replaced by a fresh writer", (t) => {
  const { store } = staleRunner(t);
  const lock = turnLock(store);
  store.reconcileStaleJobs({ now });
  fs.writeFileSync(lock, runnerId);
  fs.utimesSync(lock, 1, 1);
  const link = fs.linkSync;
  let replaced = false;
  const other = "inst_" + process.pid + "_cafe";
  t.mock.method(fs, "linkSync", (from, to) => {
    if (to.startsWith(lock + ".") && to.endsWith(".reclaim") && !replaced) {
      replaced = true;
      fs.unlinkSync(lock);
      fs.writeFileSync(lock, other);
    }
    return link(from, to);
  });
  assert.equal(store.reconcileStaleJobs({ now: now + 501 }).recoveredCount, 0);
  assert.ok(replaced);
  assert.equal(fs.readFileSync(lock, "utf8"), other);
  assert.equal(store.loadJobsStrict()[0].status, "running");
});

test("H3: a paused unlock cannot remove a new writer's nonempty claim", (t) => {
  const { store } = staleRunner(t);
  const lock = turnLock(store);
  store.reconcileStaleJobs({ now });
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, runnerId), "old");
  fs.utimesSync(lock, 1, 1);
  const rmdir = fs.rmdirSync;
  const replacement = path.join(lock, "inst_" + process.pid + "_cafe");
  let swapped = false;
  t.mock.method(fs, "rmdirSync", (dir, ...args) => {
    if (dir === lock && !swapped) {
      swapped = true;
      rmdir(dir);
      fs.mkdirSync(dir);
      fs.writeFileSync(replacement, "new");
    }
    return rmdir(dir, ...args);
  });
  assert.equal(store.reconcileStaleJobs({ now: now + 501 }).recoveredCount, 0);
  assert.ok(swapped);
  assert.equal(fs.readFileSync(replacement, "utf8"), "new");
  assert.equal(store.readCompletionSignal("job", 0), undefined);
});

test("H3: a revoked writer cannot publish or unlock a replacement when it resumes", (t) => {
  const { store, dataDir } = staleRunner(t);
  const writer = createJobStore({ dataDir, instanceId: runnerId });
  const lock = turnLock(store);
  store.reconcileStaleJobs({ now });
  const rename = fs.renameSync;
  let recovered;
  t.mock.method(fs, "renameSync", (tmp, dest) => {
    if (dest === store.heartbeatPath("job", 0)) {
      fs.utimesSync(lock, 1, 1);
      recovered = store.reconcileStaleJobs({ now: now + 501 }).recoveredCount;
      fs.writeFileSync(lock, instanceId);
    }
    return rename(tmp, dest);
  });
  assert.equal(writer.writeHeartbeat("job", 0, runnerId, new Date(now + 501).toISOString()), false);
  assert.equal(recovered, 1);
  assert.equal(fs.readFileSync(lock, "utf8"), instanceId);
  assert.equal(store.readHeartbeat("job", 0), undefined);
  assert.equal(store.loadJobsStrict()[0].status, "aborted");
});

test("H3: a runner publishing a heartbeat wins against a simultaneous stale decision", (t) => {
  const { store, dataDir } = staleRunner(t);
  const writer = createJobStore({ dataDir, instanceId: runnerId });
  writer.writeHeartbeat("job", 0, runnerId, stale);
  assert.equal(store.reconcileStaleJobs({ now }).recoveredCount, 0);
  const rename = fs.renameSync;
  let recovered;
  t.mock.method(fs, "renameSync", (tmp, dest) => {
    if (dest === writer.heartbeatPath("job", 0)) {
      assert.equal(fs.existsSync(store.JOBS_LOCK), false);
      recovered = store.reconcileStaleJobs({ now: now + 501 }).recoveredCount;
    }
    return rename(tmp, dest);
  });
  const fresh = new Date(now + 501).toISOString();
  writer.writeHeartbeat("job", 0, runnerId, fresh);
  assert.equal(recovered, 0);
  assert.equal(store.reconcileStaleJobs({ now: now + 502 }).recoveredCount, 0);
  assert.equal(store.loadJobsStrict()[0].heartbeatSuspicion, undefined);
  assert.equal(store.readHeartbeat("job", 0).heartbeatAt, fresh);
  assert.equal(store.readCompletionSignal("job", 0), undefined);
});

test("H3: reclamation excludes heartbeat publication through commit and sidecar cleanup", (t) => {
  const { store, dataDir } = staleRunner(t);
  const writer = createJobStore({ dataDir, instanceId: runnerId });
  writer.writeHeartbeat("job", 0, runnerId, stale);
  store.reconcileStaleJobs({ now });
  const { renameSync, rmSync } = fs;
  const attempts = [];
  const publish = () => attempts.push(writer.writeHeartbeat("job", 0, runnerId, new Date(now + 501).toISOString()));
  t.mock.method(fs, "renameSync", (tmp, dest) => {
    if (dest === store.JOBS_FILE) publish();
    return renameSync(tmp, dest);
  });
  t.mock.method(fs, "rmSync", (file, opts) => {
    if (file === store.heartbeatPath("job", 0)) publish();
    return rmSync(file, opts);
  });
  assert.equal(store.reconcileStaleJobs({ now: now + 501 }).recoveredCount, 1);
  publish();
  assert.deepEqual(attempts, [false, false, false]);
  assert.equal(store.readHeartbeat("job", 0), undefined);
  assert.equal(store.readCompletionSignal("job", 0).status, "aborted");
});

test("H3: a failed recovery commit releases the turn lock and preserves the heartbeat", (t) => {
  const { store } = staleRunner(t);
  store.writeHeartbeat("job", 0, runnerId, stale);
  store.reconcileStaleJobs({ now });
  const rename = fs.renameSync;
  const fail = t.mock.method(fs, "renameSync", (tmp, dest) => {
    if (dest === store.JOBS_FILE) throw Object.assign(new Error("commit failed"), { code: "EIO" });
    return rename(tmp, dest);
  });
  assert.throws(() => store.reconcileStaleJobs({ now: now + 501 }), { code: "EIO" });
  fail.mock.restore();
  assert.equal(store.readHeartbeat("job", 0).heartbeatAt, stale);
  assert.equal(store.writeHeartbeat("job", 0, runnerId, new Date(now + 502).toISOString()), true);
  assert.equal(store.reconcileStaleJobs({ now: now + 503 }).recoveredCount, 0);
});

test("BE-H08: live runner refresh between stale probe and locked decision cancels recovery", (t) => {
  const { store } = staleRunner(t);
  store.writeHeartbeat("job", 0, runnerId, stale);
  assert.equal(store.reconcileStaleJobs({ now }).recoveredCount, 0);
  assert.ok(store.isJobOwnerAlive(store.loadJobsStrict()[0]));
  const beatPath = store.heartbeatPath("job", 0);
  const fresh = new Date(now + 501).toISOString();
  const read = fs.readFileSync;
  let reads = 0;
  const mock = t.mock.method(fs, "readFileSync", (file, ...args) => {
    const value = read(file, ...args);
    if (file === beatPath) {
      assert.ok(fs.existsSync(store.JOBS_LOCK));
      if (++reads === 1) store.writeHeartbeat("job", 0, runnerId, fresh);
    }
    return value;
  });
  assert.equal(store.reconcileStaleJobs({ now: now + 501 }).recoveredCount, 0);
  mock.mock.restore();
  assert.ok(reads >= 2);
  assert.equal(store.loadJobsStrict()[0].heartbeatSuspicion, undefined);
  assert.equal(store.loadJobsStrict()[0].status, "running");
  assert.equal(store.readHeartbeat("job", 0).heartbeatAt, fresh);
  assert.equal(store.readCompletionSignal("job", 0), undefined);
});

test("BE-H08: suspicion survives restart, ignores foreign beats and times out a wedged PID", (t) => {
  const { store, dataDir } = staleRunner(t);
  assert.equal(store.reconcileStaleJobs({ now }).recoveredCount, 0);
  const next = createJobStore({ instanceId, dataDir, heartbeatGraceMs: 500 });
  assert.equal(next.reconcileStaleJobs({ now: now + 499 }).recoveredCount, 0);
  const heartbeatAt = new Date(now + 500).toISOString();
  assert.equal(next.writeHeartbeat("job", 0, instanceId, heartbeatAt), false);
  // A foreign sidecar left by an older runner cannot rescue this turn either.
  fs.writeFileSync(next.heartbeatPath("job", 0), JSON.stringify({ ownerInstanceId: instanceId, heartbeatAt }));
  assert.equal(next.readHeartbeat("job", 0).ownerInstanceId, instanceId);
  assert.deepEqual(next.reconcileStaleJobs({ now: now + 500 }), { recoveredCount: 1, changed: true, unclaimed: [] });
  const [job] = next.loadJobsStrict();
  assert.equal(job.status, "aborted");
  assert.match(job.error, /心跳超时/);
  assert.doesNotMatch(job.error, /进程已退出/);
  assert.equal(job.heartbeatSuspicion, undefined);
  assert.equal(next.readCompletionSignal("job", 0).status, "aborted");
  assert.equal(next.readHeartbeat("job", 0), undefined);
});

test("BE-H08: later inline progress gets a new grace period and dead owners are reclaimed immediately", (t) => {
  const { store, update } = staleRunner(t);
  assert.equal(store.reconcileStaleJobs({ now }).recoveredCount, 0);
  update(([job]) => { job.heartbeatAt = new Date(now + 1).toISOString(); });
  const resumed = now + RUNNER_HEARTBEAT_STALE_MS + 2;
  assert.equal(store.reconcileStaleJobs({ now: resumed }).recoveredCount, 0);
  assert.equal(store.loadJobsStrict()[0].heartbeatSuspicion.since, resumed);
  update(([job]) => { job.ownerInstanceId = "inst_0_dead"; });
  assert.equal(store.reconcileStaleJobs({ now: resumed + 1 }).recoveredCount, 1);
  assert.match(store.loadJobsStrict()[0].error, /进程已退出/);
});

// A stdio peer with no exit event. Exercise the real framing, RPC callbacks,
// notification routing and waiter lifecycle without invoking a local Codex.
function protocolChild(onStart) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const send = (msg) => child.stdout.write(JSON.stringify(msg) + "\n");
  child.notify = (method, data) => send({ method, params: { threadId: "thread", turnId: "turn", ...data } });
  child.complete = () => child.notify("turn/completed", {
    turn: { id: "turn", status: "completed", items: [{ type: "agentMessage", text: "done" }] },
  });
  child.stdin.setEncoding("utf8").on("data", (line) => {
    const { method, id } = JSON.parse(line);
    if (!id || method === "hold") return;
    const result = method === "thread/start" ? { thread: { id: "thread" } }
      : method === "turn/start" ? { turn: { id: "turn" } } : {};
    send({ id, result });
    if (method === "turn/start") onStart?.(child);
  });
  return child;
}

// Loaded only in the runner subprocess. Use handshakes at Git startup and
// snapshot entry so the tests never race a polling interval or a fast machine.
function instrumentRunner(scenario, abortPath, jobsPath, cwd) {
  let poll, escalate;
  const { setInterval, setTimeout } = globalThis;
  globalThis.setInterval = (fn, ms, ...args) => {
    if (ms === 1000) poll = fn;
    return setInterval(fn, ms, ...args);
  };
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 12_000) escalate = fn;
    return setTimeout(fn, ms, ...args);
  };
  function abort() {
    if (scenario.endsWith("signal")) return process.emit("SIGTERM");
    fs.writeFileSync(abortPath, JSON.stringify({ reason: "cancel" }));
    poll();
  }

  const audit = createJobStore({ dataDir: path.dirname(jobsPath), instanceId: "inst_" + process.pid + "_cab" });
  if (scenario.startsWith("dispose-")) {
    const dispose = CodexAppServerClient.prototype.dispose;
    CodexAppServerClient.prototype.dispose = function (reason, sync) {
      const result = dispose.call(this, reason, sync);
      if (sync) {
        console.log("disposed", audit.loadJobs()[0].status, !!audit.readCompletionSignal("job", 0), hasWorktreeUsage(cwd));
        if (scenario === "dispose-throw") throw new Error("dispose fault");
      }
      return result;
    };
  }
  const spawn = childProcess.spawn;
  const execFile = childProcess.execFile;
  const treeKill = () => fs.realpathSync.native(path.join(process.env.SystemRoot, "System32", "taskkill.exe"));
  let checkoutProcess;
  if (scenario.startsWith("git-tree-")) {
    if (process.platform !== "win32") {
      // Give the simulated Windows branch a real, absolute System32 fixture.
      process.env.SystemRoot = cwd;
      fs.mkdirSync(path.join(cwd, "System32"));
      fs.writeFileSync(path.join(cwd, "System32", "taskkill.exe"), "");
    }
    // Exercise the Windows branch in this subprocess only, including on Unix CI.
    Object.defineProperty(process, "platform", { value: "win32" });
    childProcess.execFile = (command, args, options, done) => {
      if (command !== treeKill()) return execFile(command, args, options, done);
      console.log("kill", command, ...args, options.timeout, options.windowsHide);
      if (scenario.startsWith("git-tree-stale")) {
        // The original PID is still live. Reclaim both phases before taskkill returns.
        const now = Date.now() + 300_000;
        audit.reconcileStaleJobs({ now });
        const { recoveredCount } = audit.reconcileStaleJobs({ now: now + 15_000 });
        console.log("stale", recoveredCount, audit.loadJobs()[0].status);
        if (scenario.endsWith("-replaced")) {
          audit.updateJobs(([target]) => { target.ownerInstanceId = "inst_1_other"; return []; });
        } else if (scenario.endsWith("-next")) {
          audit.updateJobs(([target]) => { target.whipCount++; return []; });
        }
        if (scenario !== "git-tree-stale") audit.writeLaunchError("job", 0, "replacement diagnostic");
      }
      const timeout = scenario.endsWith("timeout");
      queueMicrotask(() => done(Object.assign(new Error("taskkill failed"), {
        code: timeout ? "ETIMEDOUT" : 128, killed: timeout,
      })));
    };
  } else if (process.platform === "win32" && ["git-poll", "git-signal"].includes(scenario)) {
    // Some Windows sandboxes deny taskkill. Model a confirmed /T success
    // only after our real, single-process fixture has been reaped.
    childProcess.execFile = (command, args, options, done) => {
      if (command !== treeKill()) return execFile(command, args, options, done);
      if (args.join(" ") !== "/PID " + checkoutProcess.pid + " /T /F") {
        throw new Error("unexpected tree kill");
      }
      checkoutProcess.once("exit", () => done(null));
      checkoutProcess.kill();
    };
  }
  if (childProcess.execFile !== execFile) {
    childProcess.execFile[promisify.custom] = promisify(execFile);
  }
  CodexAppServerClient.prototype.resolveLaunchSpec = () => ({ command: "test-codex" });
  childProcess.spawn = (command, args, opts) => {
    if (path.isAbsolute(command) && /^git(?:\.exe)?$/i.test(path.basename(command)) &&
        args.includes("worktree") && args.includes("add")) {
      if (scenario.startsWith("git-tree-")) {
        const child = Object.assign(new EventEmitter(), {
          pid: 2147483647, stdout: new PassThrough(), stderr: new PassThrough(),
          exitCode: null, signalCode: null, kill() { console.log("direct kill"); },
        });
        child.stdout.once("close", () => child.emit("close", child.exitCode));
        queueMicrotask(() => {
          if (scenario === "git-tree-exited" || scenario.includes("-eof")) {
            child.exitCode = 0;
            child.emit("exit", 0, null); // the grandchild still owns the pipes
          }
          abort();
          if (scenario.includes("-eof")) {
            // The intermediate hook has exited. Its worker owns no pipes.
            child.stdout.end();
            child.stderr.end();
          }
        });
        return child;
      }
      // A real, long-lived OS child replaces Git only for worktree add. The
      // watchdog exit is a test failure, never a successful cancellation.
      const child = spawn(process.execPath, ["-e", "console.log('ready'); setTimeout(() => process.exit(90), 10000)"], opts);
      checkoutProcess = child;
      child.stdout.once("data", () => {
        console.log("started", child.pid);
        abort();
      });
      child.once("exit", (code) => {
        const [job] = JSON.parse(fs.readFileSync(jobsPath, "utf8"));
        console.log("reaped", code, job.status, job.worktreePreparing);
      });
      return child;
    }
    if (command !== "test-codex") throw new Error("unexpected child " + command);
    console.log("started protocol");
    return protocolChild((peer) => {
      if (scenario.startsWith("dispose-")) return process.emit(scenario === "dispose-throw" ? "SIGINT" : "SIGTERM");
      if (scenario === "shutdown-signal") return abort();
      if (scenario.endsWith("escalation")) abort();
      if (scenario.startsWith("failed-turn-")) {
        peer.notify("turn/completed", { turn: { id: "turn", status: "failed", error: { message: "turn failure" } } });
      } else peer.complete();
    });
  };
  syncBuiltinESMExports();

  if (scenario.startsWith("late-") || scenario.startsWith("failed-turn-") || scenario === "escalation") {
    const exists = fs.existsSync;
    fs.existsSync = (file) => {
      if (file === cwd) {
        fs.existsSync = exists;
        if (scenario.endsWith("escalation")) escalate();
        else abort();
        console.log("snapshot");
      }
      return exists(file);
    };
  }
  if (scenario === "failed-save" || scenario === "shutdown-signal") {
    const rename = fs.renameSync;
    fs.renameSync = (tmp, dest) => {
      if (dest === jobsPath && JSON.parse(fs.readFileSync(tmp, "utf8"))[0].status !== "running") {
        if (!fs.existsSync(abortPath)) fs.writeFileSync(abortPath, JSON.stringify({ reason: "late" }));
        if (fs.existsSync(abortPath.replace(/\.abort\.json$/, ".hb.json"))) console.log("heartbeat present");
        console.log("refused terminal write");
        throw Object.assign(new Error("fixture I/O error"), { code: "EIO" });
      }
      return rename(tmp, dest);
    };
  }
}

function runRunner(t, scenario, workingTree) {
  const { dataDir, store, update } = fixture(t);
  const worktree = scenario.startsWith("git-");
  const { dataDir: workspace } = fixture(t); // Keep writable paths outside this runner's control directory.
  const cwd = workingTree ?? (worktree ? initRepo(workspace).origin : workspace);
  const env = gitEnvironment();
  if (scenario === "git-missing") {
    for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
    env.PATH = dataDir;
  }
  const launch = { jobId: "job", whipCount: 0, launchNonce: "test" };
  update((jobs) => jobs.push({ ...launch, cwd, status: "running" }));
  if (workingTree) assert.equal(usageFiles(workingTree).length, 1);
  store.writeTurnInput("job", 0, "test", { ...launch, prompt: "test", worktree });
  const inputs = [scenario, store.abortSignalPath("job", 0), store.JOBS_FILE, cwd];
  const prelude = [
    'import childProcess from "node:child_process"',
    'import { EventEmitter } from "node:events"',
    'import { PassThrough } from "node:stream"',
    'import { syncBuiltinESMExports } from "node:module"',
    'import fs from "node:fs"',
    'import path from "node:path"',
    'import { promisify } from "node:util"',
    // Even a one-hop process snapshot reporting "clear" cannot prove that
    // an indirect worker exited. Intercept the optional probe before import.
    ...(scenario.includes("-eof") ? [
      'const exec = childProcess.execFile, run = promisify(exec)',
      'childProcess.execFile = (...args) => exec(...args)',
      'childProcess.execFile[promisify.custom] = (cmd, ...args) => /powershell/i.test(cmd) ? Promise.resolve({ stdout: "clear" }) : run(cmd, ...args)',
      "syncBuiltinESMExports()",
      'process.env.SystemRoot ||= "C:/Windows"',
    ] : []),
    "const { CodexAppServerClient } = await import(" + JSON.stringify(runtime.href) + ")",
    "const { createJobStore, hasWorktreeUsage } = await import(" + JSON.stringify(new URL("./job-store.mjs", runtime).href) + ")",
    protocolChild.toString(), instrumentRunner.toString(),
    "instrumentRunner(..." + JSON.stringify(inputs) + ")",
  ].join(";\n");
  const runner = fileURLToPath(new URL("../scripts/job-runner.mjs", import.meta.url));
  const result = childProcess.spawnSync(process.execPath, [
    "--import", "data:text/javascript;base64," + Buffer.from(prelude).toString("base64"), runner,
    "--data-dir", dataDir, "--job", "job", "--whip", "0", "--nonce", "test",
  ], { cwd: dataDir, env, windowsHide: true, timeout: 20_000, encoding: "utf8" });
  assert.ifError(result.error);
  return { ...result, store, job: store.loadJobsStrict()[0] };
}

test("H5: a detached Runner releases the dispatch and claimed leases on finalize", async (t) => {
  const { tree, cleanup } = checkout(t);
  const { status, stderr, job } = runRunner(t, "late-poll", tree);
  assert.equal(status, 0, stderr);
  assert.equal(job.status, "completed");
  assert.equal(job.worktreeLeaseKeys, undefined);
  assert.deepEqual(usageFiles(tree), []);
  assert.equal((await cleanup()).code, "REMOVED");
});

test("BE-H02: a runner with no Git fails a writable worktree turn before starting Codex", (t) => {
  const { stdout, store, job } = runRunner(t, "git-missing");
  assert.equal(job.status, "failed");
  assert.match(job.error, /Git 工作区.*ENOENT/);
  assert.doesNotMatch(stdout, /started protocol/);
  assert.equal(fs.existsSync(store.WORKTREES_DIR), false);
  assert.equal(store.readCompletionSignal("job", 0).status, "failed");
});

for (const scenario of ["git-poll", "git-signal"]) {
  test("BE-H09: worktree add cancellation reaps the child before terminal publication (" + scenario + ")", (t) => {
    const { status, stdout, stderr, store, job } = runRunner(t, scenario);
    assert.equal(status, 0, stderr);
    const pid = Number(stdout.match(/started (\d+)/)?.[1]);
    assert.ok(pid, stdout);
    assert.match(stdout, /reaped \S+ running true/);
    assert.doesNotMatch(stdout, /reaped 90/);
    assert.equal(isPidAlive(pid), false);
    assert.equal(job.status, "aborted");
    assert.equal(job.worktreePreparing, false);
    assert.equal(job.worktreePath, path.join(store.WORKTREES_DIR, "job"));
    assert.equal(job.threadId, undefined);
    assert.equal(store.readCompletionSignal("job", 0).status, "aborted");
  });
}

for (const scenario of ["git-tree-exited", "git-tree-timeout", "git-tree-eof", "git-tree-eof-timeout"]) {
  test("H4: unconfirmed Windows tree termination guards the checkout after runner exit (" + scenario + ")", async (t) => {
    const { status, stdout, stderr, store, job } = runRunner(t, scenario);
    assert.match(stdout, /kill .+[\\/]System32[\\/]taskkill\.exe \/PID 2147483647 \/T \/F 5000 true/i);
    assert.equal(status, 1, stderr);
    assert.match(stderr, /taskkill/);
    assert.match(job.error, /taskkill/);
    assert.match(job.error, scenario.endsWith("timeout") ? /超时/ : /128/);
    assert.equal(job.worktreePreparing, true);
    assert.ok(job.events.some((event) => /taskkill/.test(event.text)));
    assert.equal(isPidAlive(job.runnerPid), false);
    const { cleanupJobWorktree } = createWorktreeCleanup({ store, instanceId });
    const result = await cleanupJobWorktree({ source: "model", jobId: "job", force: true });
    assert.equal(result.code, "BUSY");
    assert.match(result.message, /taskkill/);
  });
}

for (const scenario of ["dispose-ok", "dispose-throw"]) {
  test("Fusion H3: sync disposal precedes the abort signal and lease release (" + scenario + ")", (t) => {
    const { tree } = checkout(t);
    const { status, stdout, stderr, store, job } = runRunner(t, scenario, tree);
    assert.equal(status, 0, stderr);
    assert.match(stdout, /disposed running false true/);
    assert.equal(job.status, "aborted");
    assert.equal(store.readCompletionSignal("job", 0).status, "aborted");
    assert.deepEqual(usageFiles(tree), []);
  });
}

for (const suffix of ["", "-replaced", "-next"]) {
  test("Fusion H4: stale recovery only retains a late termination guard for the original turn" + suffix, async (t) => {
    const { status, stdout, stderr, store, job } = runRunner(t, "git-tree-stale" + suffix);
    const tree = path.join(store.WORKTREES_DIR, "job");
    assert.match(stdout, /stale 1 aborted/);
    assert.equal(status, 1, stderr);
    assert.equal(isPidAlive(job.runnerPid), false);
    for (const file of usageFiles(tree)) fs.utimesSync(file, 1, 1);
    assert.equal(hasWorktreeUsage(tree, true), false);
    assert.equal(job.status, "aborted");
    assert.match(job.error, /心跳/);
    assert.equal(job.responses.length, 1);
    assert.equal(job.responses[0].error, job.error);
    const signal = store.readCompletionSignal("job", 0);
    assert.equal(signal.status, "aborted");
    assert.equal(signal.finishedAt, job.finishedAt);
    assert.equal(signal.error, job.error);
    if (suffix) {
      assert.equal(job.worktreeTerminationError, undefined);
      assert.equal(store.readLaunchError("job", 0), "replacement diagnostic");
      return;
    }
    assert.match(job.worktreeTerminationError, /taskkill/);
    assert.equal(job.worktreePreparing, true);
    assert.equal(job.worktreePath, tree);
    assert.equal(job.originRepoRoot, job.cwd);
    assert.equal(job.originGitCommonDir, path.join(job.cwd, ".git"));
    const cleanup = createWorktreeCleanup({ store, instanceId });
    assert.equal(cleanup.isWorktreeCleanupBusy(job), true);
    assert.equal((await cleanup.cleanupJobWorktree({ jobId: "job", source: "model" })).code, "BUSY");
  });
}

for (const scenario of ["late-poll", "late-signal", "escalation"]) {
  test("BE-H09: snapshot keeps turn/completed despite " + scenario, (t) => {
    const { status, stdout, stderr, store, job } = runRunner(t, scenario);
    assert.equal(status, 0, stderr);
    assert.match(stdout, /snapshot/);
    assert.equal(job.status, "completed");
    assert.equal(job.lastResponse, "done");
    assert.equal(job.responses.length, 1);
    assert.equal(job.responses[0].status, "completed");
    if (scenario !== "escalation") assert.ok(!job.events.some((event) => event.type === "abort"));
    assert.equal(store.readCompletionSignal("job", 0).status, "completed");
    assert.equal(fs.existsSync(store.abortSignalPath("job", 0)), false);
  });
}

for (const kind of ["poll", "signal", "escalation"]) {
  test("BE-H09: a settled failure survives cancellation during the snapshot (" + kind + ")", (t) => {
    const { status, stdout, stderr, job, store } = runRunner(t, "failed-turn-" + kind);
    assert.equal(status, 0, stderr);
    assert.match(stdout, /snapshot/);
    assert.equal(job.status, "failed");
    assert.equal(job.error, "turn failure");
    assert.equal(store.readCompletionSignal("job", 0).status, "failed");
    assert.equal(job.responses.length, 1);
    if (kind !== "escalation") assert.ok(!job.events.some((event) => event.type === "abort"));
  });
}

for (const scenario of ["failed-save", "shutdown-signal"]) {
  test("BE-H09: three failed terminal writes leave diagnostics and fail the runner (" + scenario + ")", (t) => {
    const { status, stdout, stderr, store, job } = runRunner(t, scenario);
    assert.equal(status, 1, stderr);
    assert.equal(stdout.match(/refused terminal write/g)?.length, 3);
    assert.match(stderr, /jobs\.json.*EIO/);
    assert.match(store.readLaunchError("job", 0), /jobs\.json.*EIO/);
    assert.equal(job.status, "running");
    assert.equal(store.readCompletionSignal("job", 0), undefined);
    assert.match(stdout, /heartbeat present/);
    assert.equal(store.readHeartbeat("job", 0), undefined);
    assert.equal(fs.existsSync(store.abortSignalPath("job", 0)), false);
    assert.equal(store.reconcileStaleJobs().recoveredCount, 1);
    assert.match(store.loadJobsStrict()[0].error, /jobs\.json.*EIO/);
    assert.match(store.readCompletionSignal("job", 0).error, /jobs\.json.*EIO/);
  });
}

async function activeTurn(t) {
  const { dataDir } = fixture(t);
  const child = protocolChild();
  let ready;
  const started = new Promise((resolve) => { ready = resolve; });
  const client = new CodexAppServerClient({
    dataDir, turnErrorGraceMs: 100, onProgress(job) { if (job.activeTurnId) ready(); },
  });
  client.resolveLaunchSpec = () => ({ command: "test" });
  t.after(() => client.dispose());
  const { dataDir: cwd } = fixture(t);
  const job = { jobId: "job", cwd, status: "running", events: [], reasoningEffort: "max", sandbox: "workspace-write" };
  let done;
  await withChildMethod("spawn", () => child, async () => {
    done = client.runSingleTurn(job, "test");
    await Promise.race([started, done]);
    assert.equal(job.status, "running", job.error);
  });
  const conn = client.conn;
  assert.equal(conn.turnWaiters.size, 1);
  return { child, client, conn, done, job };
}

for (const event of ["end", "close"]) {
  test("BE-H10: stdout " + event + " settles a turn and pending RPC before process exit", async (t) => {
    const { child, client, conn, done } = await activeTurn(t);
    const pending = assert.rejects(client.sendRequestOn(conn, "hold", {}), /stdout.*EOF/);
    child.stdout.emit(event);
    child.stdout.emit("close");
    assert.equal(conn.closed, true);
    assert.equal(conn.turnWaiters.size, 0);
    assert.equal(conn.pending.size, 0);
    assert.equal(conn.startingTurns.size, 0);
    await pending;
    const job = await done;
    assert.equal(job.status, "failed");
    assert.match(job.error, /stdout.*EOF/);
    assert.equal(job.responses.length, 1);
    assert.equal(client.conn, null);
  });
}

test("BE-H10: a final unterminated completion wins at stdout EOF", async (t) => {
  const { child, done } = await activeTurn(t);
  child.stdout.end(JSON.stringify({
    method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } },
  }));
  assert.equal((await done).status, "completed");
});

test("BE-H10: repeated non-retry errors cannot extend the first deadline", async (t) => {
  const { child, conn, done } = await activeTurn(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  child.notify("error", { willRetry: false, error: { message: "first error" } });
  t.mock.timers.tick(99);
  assert.equal(conn.turnWaiters.size, 1);
  child.notify("error", { willRetry: false, error: { message: "another error" } });
  t.mock.timers.tick(1);
  assert.equal(conn.turnWaiters.size, 0);
  const job = await done;
  assert.equal(job.status, "failed");
  assert.equal(job.error, "first error");
});

test("M7: thread-only errors never arm a deadline even across a day of silent reasoning", async (t) => {
  const { child, conn, done, job } = await activeTurn(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const turn of [undefined, { id: job.activeTurnId }]) {
    child.notify("error", { turnId: undefined, turn, willRetry: false, error: { message: "ambiguous" } });
    t.mock.timers.tick(86_400_000);
    assert.equal(conn.turnWaiters.size, 1);
    assert.equal(job.status, "running");
  }
  child.complete();
  assert.equal((await done).status, "completed");
});

test("M7: thread-only errors cannot time out a turn after progress or retry", async (t) => {
  const { child, conn, done } = await activeTurn(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [method, params] of [
    ["item/agentMessage/delta", { delta: "answer" }],
    ["item/reasoning/summaryTextDelta", { delta: "thinking" }],
    ["item/started", { item: { type: "reasoning" } }],
    ["item/completed", { item: { type: "agentMessage", text: "done" } }],
    ["item/commandExecution/outputDelta", { delta: "command" }],
    ["turn/diff/updated", { diff: "diff" }],
    ["turn/plan/updated", { plan: [] }],
    ["turn/progress", {}],
    ["thread/tokenUsage/updated", {}],
    ["error", { willRetry: true, error: { message: "retry" } }],
  ]) {
    child.notify("error", { turnId: undefined, willRetry: false, error: { message: "possibly an older turn" } });
    t.mock.timers.tick(99);
    child.notify(method, params);
    t.mock.timers.tick(24 * 60 * 60 * 1000);
    assert.equal(conn.turnWaiters.size, 1, method);
  }
  child.complete();
  assert.equal((await done).status, "completed");
});

test("M7: a matching fatal error owns its deadline despite unrelated progress", async (t) => {
  const { child, conn, done } = await activeTurn(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  child.notify("error", { turnId: undefined, willRetry: false, error: { message: "ambiguous" } });
  t.mock.timers.tick(50);
  child.notify("error", { willRetry: false, error: { message: "explicit" } });
  child.notify("item/started", { turnId: "other", item: { type: "reasoning" } });
  t.mock.timers.tick(99);
  assert.equal(conn.turnWaiters.size, 1);
  t.mock.timers.tick(1);
  assert.equal((await done).error, "explicit");
});

test("BE-H10: silent reasoning and retries have no idle deadline, completion wins within grace", async (t) => {
  const { child, conn, done, job } = await activeTurn(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  child.notify("error", { willRetry: false, turnId: "another", error: { message: "unrelated" } });
  child.notify("error", { willRetry: true, error: { message: "retry" } });
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  assert.equal(conn.turnWaiters.size, 1);
  assert.equal(job.status, "running");
  child.notify("error", { willRetry: false, error: { message: "late" } });
  t.mock.timers.tick(99);
  child.complete();
  t.mock.timers.tick(60_000);
  assert.equal((await done).status, "completed");
  assert.equal(job.lastResponse, "done");
  assert.equal(job.error, undefined);
  assert.equal(conn.turnWaiters.size, 0);
});
