import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  buildSandboxPolicy, CodexAppServerClient, effectiveExecutionCwd, getMemoriesPolicy, gitEnvironment, prepareWorktree,
} from "../src/codex-runtime.mjs";
import { createJobStore, summarizeJob } from "../src/job-store.mjs";
import { formatJobWorkspace } from "../src/workspace.mjs";
import { createWorktreeCleanup } from "../src/worktree-cleanup.mjs";

const sessionId = "subdir-test";
const linkType = process.platform === "win32" ? "junction" : "dir";

function git(cwd, args, input) {
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd, input, encoding: "utf8", env: gitEnvironment(), windowsHide: true,
  }).trim();
}

function fixture(t, { unborn = false, sha256 = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "forge subdir-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const instanceId = `inst_${process.pid}_subdir`;
  const store = createJobStore({ dataDir: path.join(root, "control"), instanceId });
  const { cleanupJobWorktree } = createWorktreeCleanup({ store, instanceId });
  const origin = path.join(root, "repo");
  const app = path.join(origin, "packages", "app");
  git(root, ["init", "-q", "-b", "main", ...(sha256 ? ["--object-format=sha256"] : []), origin]);
  if (!unborn) {
    // Import a deterministic two-revision monorepo entirely inside the temporary fixture.
    git(origin, ["fast-import", "--quiet"], `commit refs/heads/main
mark :1
committer Test <test@example.org> 1700000000 +0000
data 4
base
M 100644 inline root.txt
data 4
root

commit refs/heads/main
committer Test <test@example.org> 1700000001 +0000
data 3
app
from :1
M 100644 inline packages/app/index.txt
data 3
app

`);
    git(origin, ["restore", "--source=HEAD", "--staged", "--worktree", "--", "."]);
  }
  const job = { jobId: "job", status: "running", cwd: unborn ? origin : app, sandbox: "workspace-write" };
  const prepare = (options) => prepareWorktree(job, { worktreesDir: store.WORKTREES_DIR, ...options });
  const cleanup = (jobId) => cleanupJobWorktree({ source: "model", jobId, sessionId });
  return { root, origin, app, store, job, prepare, cleanup };
}

// Run the actual MCP server and detached runner. Replace only the Codex connection and RPC transport.
async function withServer(store, run, useMemories) {
  const log = path.join(store.DATA_DIR, "rpc.jsonl");
  const preload = path.join(store.DATA_DIR, "mock-app-server.mjs");
  const runtime = new URL("../src/codex-runtime.mjs", import.meta.url);
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    import { CodexAppServerClient } from ${JSON.stringify(runtime.href)};
    const record = (data) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(data) + "\\n");
    CodexAppServerClient.prototype.ensureConnected = async function () {
      record({ method: "launch", args: (await this.resolveLaunchSpec()).args });
      return { resumedThreads: new Set(), startingTurns: new Map() };
    };
    CodexAppServerClient.prototype.sendRequestOn = async (_, method, params) => {
      record({ method, params });
      if (method === "config/read") return { config: {} };
      if (method === "thread/start" || method === "thread/resume") return { thread: { id: "test-thread" } };
      if (method === "turn/start") return { promise: Promise.resolve({ turn: { status: "completed" } }) };
      throw new Error("Unexpected RPC " + method);
    };
  `);
  store.saveCachedModels(store.loadCachedModels());
  store.recordRateLimitsFailure({ cooldownMs: 60_000 });
  const client = new Client({ name: "subdir-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("../src/server.mjs", import.meta.url)), "--data-dir", store.DATA_DIR],
      env: {
        NODE_OPTIONS: "--import=" + pathToFileURL(preload).href,
        CODEX_BINARY_PATH: process.execPath,
        CODEX_FORGE_DISABLE_UPDATE_CHECK: "1",
        ...(useMemories ? { CODEX_FORGE_USE_MEMORIES: "1" } : {}),
      },
    }));
    const call = (name, args = {}) => client.callTool({ name, arguments: { session_id: sessionId, ...args } });
    const requests = () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse) : [];
    await run(call, requests);
  } finally {
    await client.close();
  }
}

test("dispatch and whip keep checkout identity, scope RPCs to the subdir and allow normal cleanup", async (t) => {
  const { origin, app, store, cleanup } = fixture(t);
  const head = git(origin, ["rev-parse", "HEAD"]);
  store.updateSettingsLocked((next) => { next.sandbox = "danger-full-access"; });
  fs.writeFileSync(path.join(origin, "root.txt"), "uncommitted");
  await withServer(store, async (call, requests) => {
    const dispatched = await call("codex_dispatch", {
      prompt: "check app", cwd: app, worktree: true, preserve_subdir: true, sandbox: "danger-full-access",
      expected_base_commit: " " + head.slice(0, 7).toUpperCase() + " ",
    });
    const reply = dispatched.content[0].text;
    assert.match(reply, /status: completed/);
    assert.match(reply, /origin_repo_dirty: true/);
    assert.match(reply, /worktree_subdir: packages\/app/);
    const [job] = store.loadJobsStrict();
    const tree = job.worktreePath;
    const execution = path.join(tree, "packages", "app");
    assert.equal(job.cwd, tree);
    assert.equal(job.worktreeBase, head);
    assert.equal(git(tree, ["branch", "--show-current"]), "");
    assert.equal(fs.readFileSync(path.join(tree, "root.txt"), "utf8"), "root");
    assert.equal(job.originRepoDirty, true);
    assert.ok(job.events.some(({ type, text }) => type === "worktree" && /原仓库存在未提交改动.*仅包含已提交 HEAD/.test(text)));
    assert.equal(job.worktreeSubdir, "packages/app");
    assert.equal(job.executionCwd, execution);
    assert.equal(effectiveExecutionCwd(job), execution);
    assert.equal(job.sandbox, "workspace-write");
    assert.deepEqual(buildSandboxPolicy(job, { dataDir: store.DATA_DIR }).writableRoots, [execution]);
    assert.equal(summarizeJob(job).executionCwd, execution);
    const workspace = formatJobWorkspace(job);
    assert.equal(workspace.kind, "worktree");
    assert.equal(workspace.copyPath, tree);
    assert.equal(workspace.subdir, "packages/app");
    assert.equal(workspace.executionPath, execution);
    assert.deepEqual(formatJobWorkspace(job, { includePaths: false }), { kind: "worktree" });

    const snapshot = (await call("app_get_snapshot")).structuredContent;
    assert.deepEqual(snapshot.selectedJob.workspace, workspace);
    assert.equal(snapshot.selectedJob.originRepoDirty, true);
    assert.deepEqual(snapshot.memoriesPolicy, { disabled: true, source: "default" });
    const monitor = await call("open_codex_monitor");
    assert.match(monitor.content[0].text, /^Codex Forge 面板已刷新 \|/);
    assert.match(monitor.content[0].text, /Memories: 已禁用/);
    const otherSession = (await call("app_get_snapshot", { session_id: "other", scope: "all" })).structuredContent;
    assert.deepEqual(otherSession.jobs[0].workspace, { kind: "worktree" });
    for (const key of ["worktreePath", "cwd", "executionCwd", "worktreeSubdir"]) {
      assert.ok(!Object.hasOwn(otherSession.jobs[0], key));
    }

    fs.writeFileSync(path.join(tree, "root.txt"), "outside app");
    const whip = () => call("codex_whip", { job_id: job.jobId, prompt: "review" });
    const continued = await whip();
    assert.match(continued.content[0].text, /status: completed/);
    const [resumed] = store.loadJobsStrict();
    assert.equal(resumed.cwd, tree);
    assert.equal(resumed.executionCwd, execution);
    assert.ok(resumed.changedFiles.some((file) => file.path === "root.txt"));
    assert.match(resumed.diffText, /outside app/);
    fs.writeFileSync(path.join(tree, "root.txt"), "root");

    const calls = requests();
    assert.deepEqual(calls.map((entry) => entry.method), [
      "launch", "thread/start", "turn/start", "launch", "config/read", "thread/resume", "turn/start",
    ]);
    for (const { method, args, params } of calls) {
      if (method === "launch") {
        assert.deepEqual(args, ["app-server", "--stdio", "--disable", "memories"]);
        continue;
      }
      assert.equal(params.cwd, execution, method);
      if (method === "turn/start") assert.deepEqual(params.sandboxPolicy.writableRoots, [execution]);
      if (method.startsWith("thread/")) {
        assert.equal(params.sandbox, "workspace-write");
        assert.deepEqual(params.config.memories, { use_memories: false, generate_memories: false });
      }
    }

    assert.equal((await cleanup(job.jobId)).code, "REMOVED");
    assert.ok(!fs.existsSync(tree));
    const [cleaned] = store.loadJobsStrict();
    assert.equal(formatJobWorkspace(cleaned).kind, "cleaned");
    assert.equal(cleaned.executionCwd, undefined);
    assert.equal(cleaned.worktreeSubdir, undefined);
  });
});

test("whip refuses a missing or redirected subdir without changing the previous turn", async (t) => {
  const { app, job, prepare, store } = fixture(t);
  await prepare({ preserveSubdir: true });
  store.updateJobs((jobs) => {
    jobs.push({ ...job, sessionId, status: "completed", threadId: "test-thread", whipCount: 1 });
    return [];
  });
  await withServer(store, async (call, requests) => {
    const whip = () => call("codex_whip", { job_id: job.jobId, prompt: "review" });
    const saved = job.executionCwd + "-saved";
    fs.renameSync(job.executionCwd, saved);
    assert.equal((await whip()).isError, true);
    for (const target of [app, saved]) {
      fs.symlinkSync(target, job.executionCwd, linkType);
      assert.throws(() => buildSandboxPolicy(job, { dataDir: store.DATA_DIR }), /worktree 子目录/);
      assert.equal((await whip()).isError, true);
      fs.unlinkSync(job.executionCwd);
    }
    assert.deepEqual(requests(), []);
    assert.equal(store.loadJobsStrict()[0].whipCount, 1);
  });
});

test("preserve_subdir defaults to the checkout root and has no effect at the origin root", async (t) => {
  const { origin, app, job, prepare, store } = fixture(t);
  for (const [jobId, cwd, preserveSubdir] of [
    ["omitted", app, undefined], ["off", app, false], ["root", origin, true],
  ]) {
    Object.assign(job, { jobId, cwd });
    await prepare({ preserveSubdir });
    assert.equal(job.cwd, job.worktreePath);
    assert.equal(job.executionCwd, undefined);
    assert.equal(job.worktreeSubdir, undefined);
    assert.equal(job.originRepoDirty, undefined);
    assert.equal(effectiveExecutionCwd(job), job.worktreePath);
    assert.deepEqual(buildSandboxPolicy(job, { dataDir: store.DATA_DIR }).writableRoots, [job.worktreePath]);
    assert.ok(!Object.hasOwn(formatJobWorkspace(job), "subdir"));
  }
});

test("an uncommitted-only subdir fails before any RPC and leaves a cleanable checkout", async (t) => {
  const { origin, store, cleanup } = fixture(t);
  const cwd = path.join(origin, "local");
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, "untracked"), "local only");
  await withServer(store, async (call, requests) => {
    const result = await call("codex_dispatch", { prompt: "check", cwd, worktree: true, preserve_subdir: true });
    assert.match(result.content[0].text, /status: failed/);
    const [job] = store.loadJobsStrict();
    assert.match(job.error, /worktree 子目录/);
    assert.equal(job.cwd, job.worktreePath);
    assert.notEqual(job.cwd, origin);
    assert.equal(job.worktreePreparing, false);
    assert.equal(job.executionCwd, undefined);
    assert.deepEqual(requests(), []);
    assert.equal((await cleanup(job.jobId)).code, "REMOVED");
    assert.equal(fs.readFileSync(path.join(cwd, "untracked"), "utf8"), "local only");
  });
});

test("dispatch rejects a checkout link to a sibling with the same path prefix", async (t) => {
  const { origin, job, prepare, store } = fixture(t);
  job.cwd = path.join(origin, "local");
  fs.mkdirSync(job.cwd);
  fs.mkdirSync(path.join(store.WORKTREES_DIR, "job-other"), { recursive: true });
  // Host isolation disables checkout hooks. Insert the junction exactly when the
  // real checkout's subdirectory is first resolved, before any RPC can run.
  const candidate = path.join(store.WORKTREES_DIR, job.jobId, "local");
  const native = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, "native", (dir, ...args) => {
    if (dir === candidate && !fs.existsSync(dir)) fs.symlinkSync(path.resolve(dir, "../../job-other"), dir, linkType);
    return native(dir, ...args);
  });
  await assert.rejects(prepare({ preserveSubdir: true }), /超出仓库范围/);
  assert.equal(job.cwd, job.worktreePath);
  assert.equal(job.executionCwd, undefined);
  assert.equal(job.worktreePreparing, false);
  fs.unlinkSync(path.join(job.worktreePath, "local"));
});

test("runtime revalidates after thread/resume, including links back to the checkout root", async (t) => {
  const { store, job, prepare } = fixture(t);
  if (process.platform === "win32") job.cwd = job.cwd.toUpperCase().replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
  await prepare({ preserveSubdir: true });
  assert.equal(job.worktreeSubdir, "packages/app");
  const client = new CodexAppServerClient({ dataDir: store.DATA_DIR });
  job.threadId = "test-thread";
  job.whipCount = 1;
  job.serviceTier = "default";
  client.ensureConnected = async () => ({ resumedThreads: new Set(), startingTurns: new Map() });
  const methods = [];
  client.sendRequestOn = async (_, method) => {
    methods.push(method);
    fs.renameSync(job.executionCwd, job.executionCwd + "-saved");
    fs.symlinkSync(job.worktreePath, job.executionCwd, linkType);
    return {};
  };
  await assert.rejects(client.executeTurn(job, "follow up"), /不能指向根目录/);
  assert.deepEqual(methods, ["thread/resume"]);
  fs.unlinkSync(job.executionCwd);
});

test("a matching full expected SHA stays pinned if HEAD changes during preparation", async (t) => {
  const { origin, job, prepare } = fixture(t);
  const head = git(origin, ["rev-parse", "HEAD"]);
  await prepare({
    expectedBaseCommit: head.toUpperCase(), preserveSubdir: true,
    onPersist(record) {
      if (record.worktreePreparing) git(origin, ["switch", "-q", "--detach", "HEAD~1"]);
    },
  });
  assert.notEqual(git(origin, ["rev-parse", "HEAD"]), head);
  assert.equal(git(job.worktreePath, ["rev-parse", "HEAD"]), head);
  assert.equal(job.worktreeBase, head);
});

test("dispatch accepts a full SHA-256 base and rejects a 41-hex prefix before creating a job", async (t) => {
  const { origin, store } = fixture(t, { sha256: true });
  const head = git(origin, ["rev-parse", "HEAD"]);
  assert.match(head, /^[0-9a-f]{64}$/);
  await withServer(store, async (call) => {
    const dispatch = (sha) => call("codex_dispatch", {
      prompt: "check", cwd: origin, worktree: true, expected_base_commit: sha,
    });
    assert.equal((await dispatch(head.slice(0, 41))).isError, true);
    assert.deepEqual(store.loadJobsStrict(), []);
    const result = await dispatch(head);
    assert.match(result.content[0].text, /status: completed/);
    assert.equal(store.loadJobsStrict()[0].worktreeBase, head);
  });
});

test("invalid SHA input and a mismatched prefix never create a checkout", async (t) => {
  const { origin, store } = fixture(t);
  await withServer(store, async (call, requests) => {
    const dispatch = (sha) => call("codex_dispatch", {
      prompt: "check", cwd: origin, worktree: true, expected_base_commit: sha,
    });
    for (const sha of ["abcd12", "abc123g", "a".repeat(41)]) assert.equal((await dispatch(sha)).isError, true);
    const direct = await call("codex_dispatch", { prompt: "check", cwd: origin, expected_base_commit: "1234567" });
    assert.equal(direct.isError, true);
    assert.deepEqual(store.loadJobsStrict(), []);
    const result = await dispatch("0000000");
    assert.match(result.content[0].text, /status: failed/);
    assert.match(store.loadJobsStrict()[0].error, /^BASE_COMMIT_MISMATCH:/);
    assert.ok(!fs.existsSync(store.WORKTREES_DIR));
    assert.deepEqual(requests(), []);
  });
});

test("a read-only ceiling cannot silently turn a guarded checkout into a direct run", async (t) => {
  const { job, prepare } = fixture(t);
  job.sandbox = "read-only";
  await assert.rejects(prepare({ preserveSubdir: true }), /只读沙箱/);
  await assert.rejects(prepare({ expectedBaseCommit: "1234567" }), /只读沙箱/);
  await prepare();
  assert.equal(job.worktreePath, undefined);
  assert.match(job.events.at(-1).text, /已跳过/);
});

test("a guarded unborn origin fails before persistence", async (t) => {
  const { store, prepare } = fixture(t, { unborn: true });
  await assert.rejects(prepare({ expectedBaseCommit: "1234567", onPersist: assert.fail }), {
    message: /^BASE_COMMIT_MISMATCH:/,
  });
  assert.ok(!fs.existsSync(store.WORKTREES_DIR));
});

test("only the exact memories opt-in removes both overrides and is visible in read-only snapshots", async (t) => {
  assert.deepEqual(getMemoriesPolicy({}), { disabled: true, source: "default" });
  assert.equal(getMemoriesPolicy({ CODEX_FORGE_USE_MEMORIES: "true" }).disabled, true);
  const enabled = { disabled: false, source: "env" };
  assert.deepEqual(getMemoriesPolicy({ CODEX_FORGE_USE_MEMORIES: "1" }), enabled);
  const { store, app } = fixture(t);
  await withServer(store, async (call, requests) => {
    const result = await call("codex_dispatch", { prompt: "direct", cwd: app });
    assert.match(result.content[0].text, /status: completed/);
    const [launch, thread, turn] = requests();
    assert.deepEqual(launch.args, ["app-server", "--stdio"]);
    assert.ok(!Object.hasOwn(thread.params.config, "memories"));
    assert.equal(thread.params.config.mcp_servers.forge_board.enabled, true);
    assert.match(thread.params.developerInstructions, /Use forge_board MCP tools/);
    assert.equal(thread.params.cwd, app);
    assert.deepEqual(turn.params.sandboxPolicy.writableRoots, [app]);
    const monitor = await call("open_codex_monitor");
    assert.match(monitor.content[0].text, /Memories: 允许使用/);
    assert.deepEqual(monitor.structuredContent.memoriesPolicy, enabled);
    const snap = (await call("app_get_snapshot")).structuredContent;
    assert.deepEqual(snap.memoriesPolicy, enabled);
    assert.ok(!Object.hasOwn(snap.settings, "memoriesPolicy"));
  }, true);
});

test("PATH launch fallback uses the same memories flags, including cmd.exe on Windows", () => {
  const runtime = new URL("../src/codex-runtime.mjs", import.meta.url);
  const code = `
    import { resolveCodexLaunchSpec } from ${JSON.stringify(runtime.href)};
    // Let Node initialize with the real SystemRoot, then hide AppX, npm and explicit binary paths.
    process.env = {};
    const disabled = await resolveCodexLaunchSpec();
    process.env.CODEX_FORGE_USE_MEMORIES = "1";
    console.log(JSON.stringify([disabled, await resolveCodexLaunchSpec()]));
  `;
  const specs = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", code], {
    windowsHide: true, encoding: "utf8",
  }));
  for (const [index, { command, args }] of specs.entries()) {
    const expected = ["app-server", "--stdio"];
    if (index === 0) expected.push("--disable", "memories");
    if (process.platform === "win32") {
      assert.equal(command, "cmd.exe");
      assert.deepEqual(args, ["/d", "/s", "/c", "codex " + expected.join(" ")]);
    } else {
      assert.equal(command, "codex");
      assert.deepEqual(args, expected);
    }
  }
});
