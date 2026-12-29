import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  CodexAppServerClient, buildSandboxPolicy, collectGitInfo, gitEnvironment, killProcessTree,
  killProcessTreeSync, prepareWorktree,
  resolveJobWorkspace, runGit, worktreeGit,
} from "../src/codex-runtime.mjs";
import { resolveGitExecutable, taskkillExecutable } from "../src/git-exec.mjs";
import { formatJobWorkspace } from "../src/workspace.mjs";
import { createJobStore } from "../src/job-store.mjs";
import { createWorktreeCleanup, probeOrigin } from "../src/worktree-cleanup.mjs";

const windows = process.platform === "win32";
const plugin = fileURLToPath(new URL("..", import.meta.url));
const rootsKey = "CODEX_FORGE_ALLOWED_ROOTS";

function setEnv(t, name, value) {
  const old = process.env[name];
  const set = (v) => v === undefined ? delete process.env[name] : (process.env[name] = v);
  set(value);
  t.after(() => set(old));
}

function fixture(t) {
  setEnv(t, rootsKey, undefined);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "boundary-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const pluginRoot = path.join(root, "plugin");
  const dataDir = path.join(root, "data");
  const repo = path.join(root, "repo");
  const home = path.join(root, "home");
  for (const dir of [pluginRoot, dataDir, repo, home]) fs.mkdirSync(dir);
  setEnv(t, "HOME", home);
  setEnv(t, "XDG_CONFIG_HOME", home);
  fs.writeFileSync(path.join(home, ".gitconfig"), "[safe]\n\tdirectory =\n[core]\n\tautocrlf = false\n");
  return { root, pluginRoot, dataDir, repo, home, worktreesDir: path.join(dataDir, "worktrees") };
}

function link(target, alias) {
  fs.symlinkSync(target, alias, windows ? "junction" : "dir");
}

function git(cwd, args, input) {
  return execFileSync(resolveGitExecutable(cwd), [
    "-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.org", ...args,
  ], { input, encoding: "utf8", windowsHide: true, env: gitEnvironment(), stdio: "pipe" }).trim();
}

// Seed HEAD from blobs so fixture creation never checks out files or runs a filter.
function initRepo(repo, files = {}) {
  git(repo, ["init", "-q", "-b", "main"]);
  const entries = Object.entries(files).map(([name, text]) => {
    const blob = git(repo, ["hash-object", "-w", "--stdin"], text);
    return "100644 blob " + blob + "\t" + name + "\n";
  });
  const tree = git(repo, ["mktree"], entries.join(""));
  const head = git(repo, ["commit-tree", tree, "-m", "fixture"]);
  git(repo, ["update-ref", "HEAD", head]);
  return head;
}

// Model a plugin installation separate from the workspace, even when TMP is
// inside the source checkout.
function pluginFixture(t) {
  const ctx = fixture(t);
  const { pluginRoot, dataDir } = ctx;
  const src = path.join(pluginRoot, "src");
  fs.mkdirSync(src);
  for (const name of fs.readdirSync(path.join(plugin, "src")).filter((name) => name.endsWith(".mjs"))) {
    fs.copyFileSync(path.join(plugin, "src", name), path.join(src, name));
  }
  fs.copyFileSync(path.join(plugin, "package.json"), path.join(pluginRoot, "package.json"));
  link(path.join(plugin, "node_modules"), path.join(pluginRoot, "node_modules"));
  fs.mkdirSync(path.join(pluginRoot, "scripts"));
  const store = createJobStore({ dataDir, instanceId: "inst_" + process.pid + "_test" });
  return { ...ctx, store, src };
}

// Run the real MCP server with a recording stub for the detached runner.
function serverFixture(t) {
  const ctx = pluginFixture(t);
  const { pluginRoot, dataDir, repo, store, src } = ctx;
  const log = path.join(dataDir, "launches.jsonl");
  fs.writeFileSync(path.join(pluginRoot, "scripts", "job-runner.mjs"), [
    'import fs from "node:fs";',
    'const arg = (key) => process.argv[process.argv.indexOf(key) + 1];',
    'const record = { jobId: arg("--job"), nonce: arg("--nonce"), root: process.env.CODEX_FORGE_ALLOWED_ROOTS };',
    'fs.appendFileSync(' + JSON.stringify(log) + ', JSON.stringify(record) + "\\n");',
  ].join("\n"));
  const transport = () => new StdioClientTransport({
    command: process.execPath, args: [path.join(src, "server.mjs"), "--data-dir", dataDir],
    env: { ...process.env, CODEX_FORGE_DISABLE_UPDATE_CHECK: "1" },
  });
  async function connect(roots, stdio = transport()) {
    const client = new Client({ name: "recovery-test", version: "1" }, { capabilities: roots ? { roots: {} } : {} });
    if (roots) client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: (await roots()).map((dir) => ({ uri: pathToFileURL(dir).href })),
    }));
    t.after(() => client.close());
    await client.connect(stdio);
    return client;
  }
  function pending(jobId, overrides = {}) {
    return { jobId, cwd: repo, status: "running", sandbox: "workspace-write", whipCount: 0,
      launchNonce: jobId, launchDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
      ownerInstanceId: "inst_2147483647_gone", ...overrides };
  }
  async function launches(count) {
    const deadline = Date.now() + 5_000;
    do {
      const entries = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
      if (entries.length >= count) return entries.map((line) => JSON.parse(line));
      await delay(20);
    } while (Date.now() < deadline);
    assert.fail("Missing runner launches: " + JSON.stringify(store.loadJobs().map(({ jobId, error }) => [jobId, error])));
  }
  return { ...ctx, connect, transport, pending, launches };
}

test("BE-C01: skip relative, empty, non-file and repo-local PATH entries including aliases", (t) => {
  const { root, repo } = fixture(t);
  const trusted = resolveGitExecutable(repo);
  const alias = path.join(root, "alias");
  const bin = path.join(root, "bin");
  const name = windows ? "git.exe" : "git";
  fs.mkdirSync(path.join(bin, name), { recursive: true });
  fs.writeFileSync(path.join(repo, name), "", { mode: 0o755 });
  link(repo, alias);
  const unsafe = ["", ".", "bin", repo, alias, bin, ""].join(path.delimiter);
  assert.throws(() => resolveGitExecutable(repo, unsafe), /PATH/);
  assert.equal(resolveGitExecutable(repo, unsafe + path.delimiter + process.env.PATH), trusted);
  assert.ok(path.isAbsolute(trusted) && fs.statSync(trusted).isFile());
});

test("BE-C01: a cached Git under a later cwd is replaced, and child PATH excludes aliases", async (t) => {
  const { root, repo, dataDir } = fixture(t);
  const real = resolveGitExecutable(repo);
  const decoy = path.join(repo, windows ? "git.exe" : "git");
  fs.writeFileSync(decoy, "", { mode: 0o755 });
  const alias = path.join(root, "alias");
  link(repo, alias);
  const bin = path.dirname(real);
  const quote = (dir) => windows ? '"' + path.toNamespacedPath(dir) + '"' : dir;
  setEnv(t, "PATH", [quote(repo), alias, ".", "", quote(bin)].join(path.delimiter));
  const isolated = await import("../src/git-exec.mjs?later-cwd");
  assert.equal(isolated.gitExecutable(dataDir), decoy);
  assert.equal(isolated.gitExecutable(repo), real);
  const env = gitEnvironment(repo);
  assert.equal(env[Object.keys(env).find((key) => /^path$/i.test(key))], bin);
  assert.match(await isolated.execGit(repo, ["--version"]), /^git version /);
});

if (windows) {
  test("BE-C01: System32 remains trusted when it is the process cwd", async (t) => {
    const system = fs.realpathSync.native(path.join(process.env.SystemRoot, "System32", "taskkill.exe"));
    const isolated = await import("../src/git-exec.mjs?system32");
    t.mock.method(process, "cwd", () => path.dirname(system));
    assert.equal(isolated.taskkillExecutable(), system);
  });

  test("BE-C01: sync and async termination both use the verified System32 executable", async (t) => {
    const system = fs.realpathSync.native(path.join(process.env.SystemRoot, "System32", "taskkill.exe"));
    assert.equal(taskkillExecutable(), system);
    const commands = [];
    t.mock.method(childProcess, "execFileSync", (cmd) => commands.push(cmd));
    t.mock.method(childProcess, "execFile", (cmd, args, options, done) => {
      commands.push(cmd);
      done(null);
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const child = { pid: -1 };
    killProcessTreeSync(child);
    await new Promise((resolve) => killProcessTree(child, resolve));
    assert.deepEqual(commands, [system, system]);
  });
}

test("BE-C01: bare Git selects the cwd decoy, host read/worktree/cleanup use real Git", async (t) => {
  const { repo } = fixture(t);
  initRepo(repo);
  if (windows) {
    fs.copyFileSync(process.execPath, path.join(repo, "git.exe"));
    fs.writeFileSync(path.join(repo, "git.cmd"), "@echo decoy\r\n");
    setEnv(t, "NoDefaultCurrentDirectoryInExePath", undefined);
  } else {
    fs.writeFileSync(path.join(repo, "git"), "#!/bin/sh\necho decoy\n", { mode: 0o755 });
  }
  setEnv(t, "PATH", [".", "", process.env.PATH].join(path.delimiter));
  const old = execFileSync("git", ["--version"], { cwd: repo, encoding: "utf8", windowsHide: true });
  assert.equal(old.trim(), windows ? process.version : "decoy");
  assert.match(await runGit(repo, ["--version"]), /^git version /);
  assert.equal(path.resolve((await worktreeGit(repo, ["rev-parse", "--show-toplevel"])).trim()), repo);
  assert.equal(await probeOrigin(repo), "valid");
});

// Force Git's ownership check only in the control process. The production
// environment must never forward GIT_TEST_* or other unrelated overrides.
function checkOwner(repo, flags = []) {
  return childProcess.spawnSync(resolveGitExecutable(repo), ["-C", repo, ...flags, "rev-parse", "--show-toplevel"], {
    env: { ...gitEnvironment(), GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", LC_ALL: "C" },
    encoding: "utf8", windowsHide: true,
  });
}

test("M2: only explicit host safe.directory and EOL policy survive Git isolation", async (t) => {
  const ctx = fixture(t);
  const { home, repo, dataDir } = ctx;
  const hostPath = repo.replaceAll("\\", "/");
  const untrusted = dataDir.replaceAll("\\", "/");
  const config = path.join(home, ".gitconfig");
  fs.writeFileSync(config, [
    "[safe]", "directory = " + untrusted, "directory =", "directory = *", "directory = " + hostPath,
    "[core]", "autocrlf = true", "eol = crlf", "safecrlf = warn", "fsmonitor = untrusted",
    "[filter \"host\"]", "smudge = untrusted", "[alias]", "fromhost = untrusted", "",
  ].join("\n"));
  const injected = path.join(repo, "untrusted.config");
  fs.writeFileSync(injected, "[safe]\ndirectory = " + untrusted + "\n[core]\nautocrlf = false\n");
  setEnv(t, "GIT_CONFIG_GLOBAL", injected);
  setEnv(t, "GIT_CONFIG_SYSTEM", injected);
  setEnv(t, "GIT_CONFIG_PARAMETERS", undefined);
  setEnv(t, "GIT_CONFIG_COUNT", "1");
  setEnv(t, "GIT_CONFIG_KEY_0", "safe.directory");
  setEnv(t, "GIT_CONFIG_VALUE_0", "*");
  initRepo(repo, { "file.txt": "one\ntwo\nthree\n" });
  git(repo, ["config", "safe.directory", untrusted]);
  const safe = await runGit(repo, ["config", "--show-scope", "--null", "--get-all", "safe.directory"]);
  assert.equal(safe, "local\0" + untrusted + "\0command\0" + hostPath + "\0");
  assert.match(checkOwner(repo).stderr, /dubious ownership/);
  const trusted = checkOwner(repo, ["-c", "safe.directory=" + safe.split("\0")[3]]);
  assert.equal(trusted.status, 0);
  assert.equal(path.resolve(trusted.stdout.trim()), repo);
  assert.equal(await probeOrigin(repo), "valid");
  assert.equal(await runGit(repo, ["config", "--get", "core.fsmonitor"]), "false\n");
  assert.equal(await runGit(repo, ["config", "--get", "alias.fromhost"]), null);
  assert.equal(await runGit(repo, ["config", "--get", "filter.host.smudge"]), null);
  assert.equal(await runGit(repo, ["config", "--get", "core.eol"]), "crlf\n");
  assert.equal(await runGit(repo, ["config", "--get", "core.safecrlf"]), "warn\n");

  git(repo, ["read-tree", "-m", "-u", "HEAD"]);
  fs.writeFileSync(path.join(repo, "file.txt"), "one\r\nedited\r\nthree\r\n");
  assert.equal(git(repo, ["diff", "--numstat", "HEAD"]), "3\t3\tfile.txt");
  const info = await collectGitInfo(repo);
  assert.match(info.diffStat, /1 insertion\(\+\), 1 deletion\(-\)/);
  assert.match(info.diffText, /-two\n\+edited/);
  const job = { jobId: "eol", status: "running", sandbox: "workspace-write", cwd: repo, events: [] };
  await prepareWorktree(job, ctx);
  assert.equal(fs.readFileSync(path.join(job.cwd, "file.txt"), "utf8"), "one\r\ntwo\r\nthree\r\n");
  assert.equal(await runGit(job.cwd, ["status", "--porcelain"]), "");
  git(repo, ["config", "core.autocrlf", "false"]);
  assert.equal(await runGit(repo, ["diff", "--numstat", "HEAD"]), "3\t3\tfile.txt\n");
});

function quote(text) {
  return "'" + text.replace(/['!]/g, (ch) => "'\\" + ch + "'") + "'";
}

for (const format of ["GIT_CONFIG_COUNT", "'key=value'", "'key'='value'"]) {
  test("M2: empty safe.directory in " + format + " clears file and earlier command entries", async (t) => {
    const { home, repo, dataDir, root } = fixture(t);
    git(repo, ["init", "-q"]);
    fs.appendFileSync(path.join(home, ".gitconfig"), "[safe]\n\tdirectory = " + JSON.stringify(repo) + "\n");
    const values = [home, "", "*", ".", dataDir];
    if (format === "GIT_CONFIG_COUNT") {
      setEnv(t, "GIT_CONFIG_PARAMETERS", undefined);
      setEnv(t, "GIT_CONFIG_COUNT", String(values.length));
      for (const [i, value] of values.entries()) {
        setEnv(t, "GIT_CONFIG_KEY_" + i, "safe.directory");
        setEnv(t, "GIT_CONFIG_VALUE_" + i, value);
      }
    } else {
      setEnv(t, "GIT_CONFIG_COUNT", "1");
      setEnv(t, "GIT_CONFIG_KEY_0", "safe.directory");
      setEnv(t, "GIT_CONFIG_VALUE_0", root);
      setEnv(t, "GIT_CONFIG_PARAMETERS", values.map((value) =>
        format === "'key=value'" ? quote("safe.directory=" + value) : "'safe.directory'=" + quote(value)
      ).join(" "));
    }
    const safe = await runGit(repo, ["config", "--null", "--get-all", "safe.directory"]);
    assert.equal(safe, dataDir + "\0");
    assert.match(checkOwner(repo, ["-c", "safe.directory=" + safe.slice(0, -1)]).stderr, /dubious ownership/);
  });
}

test("M2: command scope forwards only exact safe.directory entries from counted and quoted settings", async (t) => {
  const { root, repo } = fixture(t);
  const quoted = path.join(root, "owner's project = test!");
  const legacy = path.join(root, "older Git");
  const denied = path.join(root, "untrusted");
  for (const dir of [repo, quoted, legacy, denied]) {
    fs.mkdirSync(dir, { recursive: true });
    git(dir, ["init", "-q"]);
  }
  const pairs = [
    ["Safe.Directory", repo], ["safe.directory", "*"], ["safe.directory", "."],
    ["core.fsmonitor", "unexpected"], ["filter.injected.clean", "unexpected"], ["core.autocrlf", "true"],
  ];
  setEnv(t, "GIT_CONFIG_COUNT", String(pairs.length));
  for (const [i, [key, value]] of [...pairs, ["safe.directory", denied]].entries()) {
    setEnv(t, "GIT_CONFIG_KEY_" + i, key);
    setEnv(t, "GIT_CONFIG_VALUE_" + i, value);
  }
  setEnv(t, "GIT_CONFIG_PARAMETERS", [
    "'safe.directory'=" + quote(quoted), quote("safe.directory=" + legacy),
    "'safe.directory'='*'", quote("safe.directory=" + root + "/*"), "'safe.directory'='relative'",
    "'filter.injected.smudge'='unexpected'", "'core.fsmonitor'='unexpected'",
    "'alias.hidden'=" + quote("'safe.directory'='" + denied + "'"),
  ].join(" "));
  const readSafe = () => runGit(repo, ["config", "--null", "--get-all", "safe.directory"]);
  const safe = await readSafe();
  assert.equal(safe, [repo, quoted, legacy, ""].join("\0"));
  const flags = safe.split("\0").filter(Boolean).flatMap((dir) => ["-c", "safe.directory=" + dir]);
  assert.match(checkOwner(repo).stderr, /dubious ownership/);
  for (const dir of [repo, quoted, legacy]) {
    const result = checkOwner(dir, flags);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(path.resolve(result.stdout.trim()), dir);
  }
  assert.match(checkOwner(denied, flags).stderr, /dubious ownership/);
  assert.equal(await runGit(repo, ["config", "--get-all", "core.fsmonitor"]), "false\n");
  assert.equal(await runGit(repo, ["config", "--get-all", "core.autocrlf"]), "false\n");
  assert.doesNotMatch(await runGit(repo, ["config", "--list"]), /filter\.injected|alias\.hidden|unexpected/);
  process.env.GIT_CONFIG_PARAMETERS += " 'safe.directory'=''";
  assert.equal(await readSafe(), null);
  process.env.GIT_CONFIG_PARAMETERS = "malformed 'safe.directory'=" + quote(denied);
  assert.equal(await readSafe(), null);
});

test("BE-H01: writable roots cannot overlap the installation or control data, even through aliases", (t) => {
  const ctx = fixture(t);
  const { root, pluginRoot, dataDir, repo, worktreesDir } = ctx;
  link(dataDir, path.join(repo, "control"));
  link(pluginRoot, path.join(repo, "install"));
  link(repo, path.join(dataDir, "out"));
  const paths = [root, pluginRoot, path.join(pluginRoot, "src"), dataDir, path.join(worktreesDir, "job"),
    path.join(repo, "control", "missing", "leaf"), path.join(repo, "install"), path.join(dataDir, "out")];
  if (windows) paths.push(dataDir.toUpperCase());
  for (const sandbox of ["workspace-write", "danger-full-access"]) {
    for (const cwd of paths) {
      assert.throws(() => buildSandboxPolicy({ cwd, sandbox }, ctx), /插件/);
    }
    assert.throws(() => buildSandboxPolicy({ cwd: plugin, sandbox }), /插件/);
    if (windows) {
      for (const cwd of [dataDir + ".", path.join(dataDir + " ", "new")]) {
        assert.throws(() => buildSandboxPolicy({ cwd, sandbox }, ctx), /Windows/);
      }
    }
  }
  assert.deepEqual(buildSandboxPolicy({ cwd: dataDir, sandbox: "read-only" }, ctx),
    { type: "readOnly", networkAccess: false });
  assert.deepEqual(buildSandboxPolicy({ cwd: repo, sandbox: "workspace-write" }, ctx).writableRoots, [repo]);
});

test("BE-H01: canonical allowlists intersect, reject sibling prefixes, broken links and invalid settings", (t) => {
  const ctx = fixture(t);
  const { repo, root } = ctx;
  const other = path.join(root, "repo-extra");
  const alias = path.join(root, "alias");
  const inside = path.join(repo, "src");
  fs.mkdirSync(other);
  fs.mkdirSync(inside);
  link(repo, alias);
  link(other, path.join(repo, "escape"));
  link(path.join(root, "missing"), path.join(repo, "dangling"));
  const workspace = (cwd, clientRoots) => resolveJobWorkspace({ cwd, sandbox: "workspace-write" }, { ...ctx, clientRoots });
  const escape = path.resolve(repo, "escape", "new");
  assert.equal(path.dirname(escape), path.join(repo, "escape"));
  assert.equal(workspace(escape).cwd, path.join(other, "new"));
  process.env[rootsKey] = [path.join(root, "another"), alias].join(path.delimiter);
  assert.equal(workspace(repo).cwd, repo);
  assert.deepEqual(workspace(path.join(alias, "src", "new"), [inside]),
    { cwd: path.join(inside, "new"), allowedRoot: inside });
  for (const cwd of [other, path.join(repo, "escape", "new"), path.join(repo, "..", "repo-extra")]) {
    assert.throws(() => workspace(cwd), /CODEX_FORGE_ALLOWED_ROOTS/);
  }
  assert.throws(() => workspace(path.join(repo, "dangling", "new")));
  assert.throws(() => workspace(repo, [other]), /MCP roots/);
  assert.throws(() => workspace(other, [other]), /CODEX_FORGE_ALLOWED_ROOTS/);
  assert.throws(() => workspace(repo, []), /MCP roots/);
  for (const invalid of ["", ".", repo + path.delimiter + "relative"]) {
    process.env[rootsKey] = invalid;
    assert.throws(() => workspace(repo), /绝对/);
    assert.equal(buildSandboxPolicy({ cwd: other, sandbox: "read-only" }, ctx).type, "readOnly");
  }
});

test("BE-H01: dispatch rejects protected paths and unavailable MCP roots before persisting a job", async (t) => {
  const { dataDir, repo } = fixture(t);
  let failRoots = false;
  const client = new Client({ name: "boundary-test", version: "1" }, { capabilities: { roots: {} } });
  client.setRequestHandler(ListRootsRequestSchema, () => {
    if (failRoots) throw new Error("unavailable");
    return { roots: [{ uri: pathToFileURL(repo).href }] };
  });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(plugin, "src", "server.mjs"), "--data-dir", dataDir],
    env: { ...process.env, CODEX_FORGE_DISABLE_UPDATE_CHECK: "1", CODEX_BINARY_PATH: process.execPath },
  }));
  const dispatch = (cwd) => client.callTool({
    name: "codex_dispatch", arguments: { cwd, prompt: "test", worktree: true, wait_seconds: 0 },
  });
  for (const cwd of [plugin, path.join(dataDir, "worktrees", "job")]) {
    const result = await dispatch(cwd);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /插件/);
  }
  failRoots = true;
  const result = await dispatch(repo);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /MCP roots/);
  assert.equal(fs.existsSync(path.join(dataDir, "jobs.json")), false);
  assert.equal(fs.existsSync(path.join(dataDir, "turns")), false);
});

test("BE-H01: the runner rechecks stored cwd before thread resume and again before turn/start", async (t) => {
  const ctx = fixture(t);
  const client = new CodexAppServerClient(ctx);
  client.ensureConnected = async () => ({ resumedThreads: new Set(), startingTurns: new Map() });
  const sent = [];
  client.sendRequestOn = async (_conn, method) => {
    sent.push(method);
    if (method === "thread/start") {
      fs.renameSync(ctx.repo, ctx.repo + "-old");
      link(ctx.dataDir, ctx.repo);
      return { thread: { id: "test" } };
    }
    throw new Error("unexpected RPC");
  };
  await assert.rejects(client.executeTurn({ cwd: ctx.dataDir, sandbox: "workspace-write", threadId: "old" }, "x"), /插件/);
  assert.deepEqual(sent, []);
  await assert.rejects(client.executeTurn({ cwd: ctx.repo, sandbox: "workspace-write" }, "x"), /插件/);
  assert.deepEqual(sent, ["thread/start"]);
});

test("H2: the real runner enforces the persisted root before connecting, even with a wider environment", (t) => {
  const { pluginRoot, store, root, repo, dataDir } = pluginFixture(t);
  const runner = path.join(pluginRoot, "scripts", "job-runner.mjs");
  fs.copyFileSync(path.join(plugin, "scripts", "job-runner.mjs"), runner);
  const cwd = path.join(repo, "src");
  const other = path.join(root, "other");
  fs.mkdirSync(cwd);
  fs.mkdirSync(other);
  git(other, ["init", "-q"]);
  const turn = { jobId: "pinned", whipCount: 0, launchNonce: "nonce" };
  store.writeTurnInput(turn.jobId, 0, turn.launchNonce, { ...turn, prompt: "test", allowedRoot: repo });
  store.updateJobs((jobs) => {
    jobs.push({ ...turn, cwd, status: "running", sandbox: "workspace-write" });
    return [];
  });
  fs.renameSync(cwd, cwd + "-old");
  link(other, cwd);
  execFileSync(process.execPath, [
    runner, "--data-dir", dataDir, "--job", turn.jobId, "--whip", "0", "--nonce", turn.launchNonce,
  ], {
    cwd: pluginRoot, windowsHide: true, timeout: 15_000,
    env: { ...process.env, [rootsKey]: root, CODEX_BINARY_PATH: process.execPath },
  });
  const [job] = store.loadJobs();
  assert.equal(job.status, "failed");
  assert.match(job.error, /原授权/);
  assert.equal(job.threadId, undefined);
});

for (const next of ["thread/start", "thread/resume", "turn/start"]) {
  test("H2: redirect during ensureConnected stops before " + next, async (t) => {
    const ctx = fixture(t);
    const other = path.join(ctx.root, "other");
    fs.mkdirSync(other);
    const client = new CodexAppServerClient(ctx);
    const sent = [];
    client.ensureConnected = async () => {
      fs.renameSync(ctx.repo, ctx.repo + "-old");
      link(other, ctx.repo);
      return { resumedThreads: new Set(next === "turn/start" ? ["thread"] : []), startingTurns: new Map() };
    };
    client.sendRequestOn = async (_conn, method) => { sent.push(method); throw new Error("unexpected RPC"); };
    const job = { cwd: ctx.repo, sandbox: "workspace-write", threadId: next === "thread/start" ? undefined : "thread" };
    // Both real paths are in policy. Only a pre-connection snapshot can detect this swap.
    await assert.rejects(client.executeTurn(job, "x", { allowedRoot: ctx.root }), /已变化/);
    assert.deepEqual(sent, []);
  });
}

for (const phase of ["config/read", "thread/start", "thread/resume"]) {
  test("H2: reject an in-policy cwd replacement during " + phase, async (t) => {
    const ctx = fixture(t);
    const { repo, root } = ctx;
    process.env[rootsKey] = root;
    const other = path.join(root, "other");
    fs.mkdirSync(other);
    const client = new CodexAppServerClient(ctx);
    client.ensureConnected = async () => ({ resumedThreads: new Set(), startingTurns: new Map() });
    const sent = [];
    client.sendRequestOn = async (_conn, method) => {
      sent.push(method);
      if (method === phase) {
        fs.renameSync(repo, repo + "-old");
        if (phase === "thread/start") fs.mkdirSync(repo);
        else link(other, repo);
      }
      return { thread: { id: "thread" } };
    };
    const job = { cwd: repo, sandbox: "workspace-write", threadId: phase === "thread/start" ? undefined : "thread" };
    await assert.rejects(client.executeTurn(job, "x"), /已变化/);
    assert.deepEqual(sent, phase === "thread/resume" ? ["config/read", "thread/resume"] : [phase]);
  });
}

test("H2: freeze the authorized root and use one canonical path for the RPC and writableRoots", async (t) => {
  const ctx = fixture(t);
  const alias = path.join(ctx.root, "alias");
  link(ctx.repo, alias);
  const client = new CodexAppServerClient(ctx);
  client.ensureConnected = async () => ({ resumedThreads: new Set(), startingTurns: new Map() });
  const calls = [];
  let switchRoot = true;
  client.sendRequestOn = async (_conn, method, params) => {
    calls.push({ method, params });
    if (method === "thread/start") {
      if (switchRoot) process.env[rootsKey] = ctx.repo;
      return { thread: { id: "thread" } };
    }
    throw new Error("turn captured");
  };
  process.env[rootsKey] = ctx.root;
  const job = { cwd: alias, sandbox: "workspace-write" };
  await assert.rejects(client.executeTurn({ ...job }, "x"), /已变化/);
  assert.deepEqual(calls.map(({ method }) => method), ["thread/start"]);
  switchRoot = false;
  await assert.rejects(client.executeTurn({ ...job }, "x"), /turn captured/);
  const { method, params } = calls.at(-1);
  assert.equal(method, "turn/start");
  assert.equal(params.cwd, ctx.repo);
  assert.deepEqual(params.sandboxPolicy.writableRoots, [params.cwd]);
});

test("M5: reject the Git top level enclosing a protected directory before registration", async (t) => {
  const ctx = fixture(t);
  initRepo(ctx.repo);
  const child = path.join(ctx.repo, "src");
  fs.mkdirSync(child);
  for (const key of ["pluginRoot", "dataDir"]) {
    const protectedPath = path.join(ctx.repo, key);
    fs.mkdirSync(protectedPath);
    const options = { ...ctx, [key]: protectedPath };
    if (key === "dataDir") options.worktreesDir = path.join(protectedPath, "worktrees");
    const job = { jobId: "overlap", status: "running", sandbox: "workspace-write", cwd: child, events: [] };
    assert.equal(resolveJobWorkspace(job, options).cwd, child);
    await assert.rejects(prepareWorktree(job, options), /插件/);
    assert.equal(fs.existsSync(options.worktreesDir), false);
    assert.equal(job.worktreePath, undefined);
    assert.equal(git(ctx.repo, ["worktree", "list", "--porcelain"]).match(/^worktree /gm).length, 1);
  }
});

test("BE-H01: restart and whip reject legacy jobs targeting the control directory", async (t) => {
  const { dataDir } = fixture(t);
  const store = createJobStore({ dataDir, instanceId: "inst_" + process.pid + "_restart" });
  const record = { cwd: dataDir, sandbox: "workspace-write", whipCount: 0 };
  store.updateJobs((jobs) => {
    jobs.push({ ...record, jobId: "resume", status: "completed", threadId: "old" },
      { ...record, jobId: "pending", status: "running", launchNonce: "pending",
        launchDeadlineAt: new Date(Date.now() + 30_000).toISOString() });
    return [];
  });
  const client = new Client({ name: "restart-test", version: "1" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(plugin, "src", "server.mjs"), "--data-dir", dataDir],
    env: { ...process.env, CODEX_FORGE_DISABLE_UPDATE_CHECK: "1", CODEX_BINARY_PATH: process.execPath },
  }));
  await store.waitForTurnCompletion("pending", 0, 5);
  const pending = store.loadJobs().find((job) => job.jobId === "pending");
  assert.equal(pending.status, "failed");
  assert.match(pending.error, /插件/);
  const result = await client.callTool({
    name: "codex_whip", arguments: { job_id: "resume", prompt: "test", wait_seconds: 0 },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /插件/);
  assert.equal(store.loadJobs().find((job) => job.jobId === "resume").whipCount, 0);
});

test("H1: dispatch and whip persist canonical roots; recovery without MCP roots cannot widen the turn", async (t) => {
  const { root, repo, store, connect, launches } = serverFixture(t);
  const src = path.join(repo, "src");
  fs.mkdirSync(src);
  const alias = path.join(root, "alias");
  link(repo, alias);
  let roots = [alias];
  const client = await connect(() => roots);
  const result = await client.callTool({ name: "codex_dispatch", arguments: { cwd: src, prompt: "test", wait_seconds: 0 } });
  assert.ok(!result.isError, result.content[0].text);
  const [first] = store.loadJobs();
  assert.equal(store.readTurnInput(first.jobId, 0, first.launchNonce).allowedRoot, repo);
  assert.equal((await launches(1))[0].root, repo);
  store.updateJobs(([job]) => {
    job.status = "completed";
    job.threadId = "thread";
    delete job.launchNonce;
    delete job.launchDeadlineAt;
    return [];
  });
  roots = [path.join(alias, "src")];
  const whip = await client.callTool({
    name: "codex_whip", arguments: { job_id: first.jobId, prompt: "again", wait_seconds: 0 },
  });
  assert.ok(!whip.isError, whip.content[0].text);
  const [next] = store.loadJobs();
  assert.equal(store.readTurnInput(next.jobId, 1, next.launchNonce).allowedRoot, src);
  assert.equal((await launches(2))[1].root, src);
  await client.close();
  process.env[rootsKey] = root;
  await connect();
  const recovered = (await launches(3))[2];
  assert.deepEqual(recovered, { jobId: next.jobId, nonce: next.launchNonce, root: src });
});

test("H1: a foreign live launch survives incompatible roots; stale authorization is never broadened", async (t) => {
  const { repo, store, pending, connect, root } = serverFixture(t);
  const other = path.join(root, "other");
  fs.mkdirSync(other);
  const live = pending("live", { cwd: other, ownerInstanceId: "inst_" + process.pid + "_foreign" });
  const dead = pending("dead");
  const denied = pending("denied", { cwd: other });
  for (const job of [live, dead, denied]) {
    store.writeTurnInput(job.jobId, 0, job.launchNonce, { allowedRoot: other, prompt: "original" });
  }
  store.updateJobs((jobs) => { jobs.push(live, dead, denied); return []; });
  let requests = 0;
  await connect(() => { requests++; return [repo]; });
  await Promise.all([store.waitForTurnCompletion("dead", 0, 5), store.waitForTurnCompletion("denied", 0, 5)]);
  const [original, failed, mismatch] = store.loadJobs();
  assert.equal(requests, 2);
  assert.equal(original.status, "running");
  assert.equal(original.ownerInstanceId, live.ownerInstanceId);
  assert.equal(original.launchNonce, live.launchNonce);
  assert.equal(store.readTurnInput("live", 0, "live").prompt, "original");
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /原授权/);
  assert.equal(mismatch.status, "failed");
  assert.match(mismatch.error, /MCP roots/);
});

test("M3/M4: a read-only ceiling recovers before initialize and whip needs no roots/list", async (t) => {
  const { store, pending, connect, transport, launches } = serverFixture(t);
  store.updateSettingsLocked((settings) => { settings.sandbox = "read-only"; });
  store.updateJobs((jobs) => { jobs.push(pending("early")); return []; });
  const stdio = transport();
  await stdio.start();
  try {
    assert.equal((await launches(1))[0].jobId, "early");
    assert.equal(store.loadJobs()[0].sandbox, "read-only");
  } finally {
    await stdio.close();
  }
  store.updateJobs(([job]) => {
    job.status = "completed";
    job.threadId = "thread";
    job.sandbox = "workspace-write";
    delete job.launchNonce;
    delete job.launchDeadlineAt;
    return [];
  });
  let calls = 0;
  const client = await connect(() => { calls++; throw new Error("unavailable"); });
  const result = await client.callTool({
    name: "codex_whip", arguments: { job_id: "early", prompt: "again", wait_seconds: 0 },
  });
  assert.ok(!result.isError, result.content[0].text);
  assert.equal((await launches(2))[1].jobId, "early");
  assert.equal(store.loadJobs()[0].sandbox, "read-only");
  assert.equal(calls, 0);
});

for (const operation of ["recovery", "whip"]) {
  test("M3: " + operation + " rechecks a read-only downgrade while roots/list is unavailable", async (t) => {
    const { store, pending, connect, launches } = serverFixture(t);
    const job = operation === "recovery" ? pending("lowered") : {
      jobId: "lowered", threadId: "thread", status: "completed", cwd: store.DATA_DIR, sandbox: "workspace-write",
    };
    store.updateJobs((jobs) => { jobs.push(job); return []; });
    let calls = 0;
    const client = await connect(() => {
      calls++;
      store.updateSettingsLocked((settings) => { settings.sandbox = "read-only"; });
      throw new Error("unavailable");
    });
    if (operation === "whip") {
      const result = await client.callTool({
        name: "codex_whip", arguments: { job_id: job.jobId, prompt: "again", wait_seconds: 0 },
      });
      assert.ok(!result.isError, result.content[0].text);
    }
    assert.equal((await launches(1))[0].jobId, job.jobId);
    assert.equal(calls, 1);
    assert.equal(store.loadJobs()[0].sandbox, "read-only");
  });
}

test("M4: initialized rescans after a live owner exits and merges new and deferred launches once", async (t) => {
  const { store, pending, connect, transport, launches, repo } = serverFixture(t);
  const owner = childProcess.spawn(process.execPath, ["-e", "process.stdin.resume()"], {
    windowsHide: true, stdio: ["pipe", "ignore", "ignore"],
  });
  const exited = once(owner, "exit");
  t.after(async () => { owner.stdin.end(); await exited; });
  await once(owner, "spawn");
  const live = pending("exiting", { ownerInstanceId: "inst_" + owner.pid + "_old" });
  store.updateJobs((jobs) => { jobs.push(live, pending("deferred")); return []; });
  const stdio = transport();
  const send = stdio.send.bind(stdio);
  stdio.send = async (message) => {
    // The initialize reply is a barrier after the startup scan and before initialized.
    if (message.method === "notifications/initialized" && owner.exitCode === null) {
      assert.equal(store.loadJobs()[0].ownerInstanceId, live.ownerInstanceId);
      owner.stdin.end();
      assert.equal((await exited)[0], 0);
      store.updateJobs((jobs) => { jobs.push(pending("late")); return []; });
    }
    return send(message);
  };
  let requests = 0;
  const client = await connect(() => { requests++; return [repo]; }, stdio);
  const records = await launches(3);
  assert.deepEqual(records.map((record) => record.jobId).sort(), ["deferred", "exiting", "late"]);
  store.updateJobs((jobs) => { jobs.push(pending("after")); return []; });
  await client.notification({ method: "notifications/initialized" });
  await client.listTools();
  assert.equal(requests, 3);
  assert.equal(store.loadJobs().find((job) => job.jobId === "after").ownerInstanceId, pending("after").ownerInstanceId);
});

test("M4: repeated initialized notifications and changes during roots/list never replay a stale launch", async (t) => {
  const { store, pending, connect, launches, repo } = serverFixture(t);
  store.updateJobs((jobs) => {
    jobs.push(...["nonce", "deadline", "finished", "owner", "valid"].map((id) => pending(id)));
    return [];
  });
  let calls = 0;
  let release;
  const pendingRoots = new Promise((resolve) => { release = resolve; });
  const client = await connect(async () => {
    if (++calls === 5) {
      store.updateJobs(([nonce, deadline, finished, owner]) => {
        nonce.launchNonce = "replacement";
        deadline.launchDeadlineAt = new Date(Date.now() - 5000).toISOString();
        finished.status = "completed";
        owner.ownerInstanceId = "inst_" + process.pid + "_foreign";
        return [];
      });
      release();
    }
    await pendingRoots;
    return [repo];
  });
  await client.notification({ method: "notifications/initialized" });
  await client.listTools();
  assert.deepEqual(await launches(1), [{ jobId: "valid", nonce: "valid", root: repo }]);
  assert.equal(calls, 5);
  const jobs = store.loadJobs();
  assert.equal(jobs.find((j) => j.jobId === "nonce").launchNonce, "replacement");
  assert.equal(jobs.find((j) => j.jobId === "finished").status, "completed");
  assert.equal(jobs.find((j) => j.jobId === "owner").ownerInstanceId, "inst_" + process.pid + "_foreign");
});

test("BE-H03: real detached checkout blocks post-checkout, smudge, process, clean and external diff drivers", async (t) => {
  const ctx = fixture(t);
  const { root, repo, dataDir, worktreesDir } = ctx;
  const head = initRepo(repo, {
    ".gitattributes": "*.txt filter=demo.v1 diff=sample\n*.bin filter=conditional\n",
    "sample.txt": "original\n", "sample.bin": "raw\n",
  });
  const hooks = path.join(repo, ".git", "hooks");
  fs.mkdirSync(hooks, { recursive: true });
  const marker = (name) => path.join(root, name + ".ran");
  const mark = (name) => "echo ran >> '" + marker(name).replaceAll("\\", "/").replaceAll("'", "'\\''") + "'";
  const config = (name, value) => git(repo, ["config", name, value]);
  fs.writeFileSync(path.join(hooks, "post-checkout"), "#!/bin/sh\n" + mark("hook") + "\n", { mode: 0o755 });
  fs.writeFileSync(path.join(hooks, "post-index-change"), "#!/bin/sh\n" + mark("index") + "\n", { mode: 0o755 });
  config("filter.demo.v1.smudge", mark("smudge") + "; cat");
  config("filter.demo.v1.clean", mark("clean") + "; cat");
  config("filter.demo.v1.required", "true");

  // Positive control: use the old unguarded checkout on the exact same repo.
  git(repo, ["worktree", "add", "--detach", path.join(root, "control"), "HEAD"]);
  for (const name of ["hook", "index", "smudge"]) {
    assert.ok(fs.existsSync(marker(name)), name + " did not run in control checkout");
    fs.unlinkSync(marker(name));
  }
  const include = path.join(repo, ".git", "conditional");
  git(repo, ["config", "--file", include, "filter.conditional.process", mark("process") + "; exit 1"]);
  config("includeIf.gitdir:**/.git/worktrees/job.path", "conditional");
  config("core.fsmonitor", mark("monitor") + "; exit 1");
  config("diff.external", mark("external"));
  config("diff.sample.textconv", mark("textconv") + "; cat");
  config("diff.sample.command", mark("command"));
  assert.equal(git(repo, ["config", "--name-only", "--list"]).includes("filter.conditional.process"), false);
  const job = { jobId: "job", status: "running", sandbox: "workspace-write", cwd: repo, events: [] };
  process.env[rootsKey] = repo;
  await prepareWorktree(job, ctx);
  const tree = job.worktreePath;
  assert.equal(job.cwd, path.join(worktreesDir, job.jobId));
  assert.equal(job.worktreeBase, head);
  assert.equal(git(tree, ["rev-parse", "HEAD"]), head);
  assert.equal(git(tree, ["rev-parse", "--abbrev-ref", "HEAD"]), "HEAD");
  assert.match(git(tree, ["config", "--get", "filter.conditional.process"]), /process\.ran/);
  assert.equal(fs.readFileSync(path.join(tree, "sample.txt"), "utf8"), "original\n");
  assert.equal(fs.readFileSync(path.join(tree, "sample.bin"), "utf8"), "raw\n");
  assert.equal(await runGit(tree, ["status", "--porcelain"]), "");
  assert.deepEqual(buildSandboxPolicy(job, ctx).writableRoots, [tree]);
  if (windows) {
    assert.deepEqual(buildSandboxPolicy({ ...job, cwd: tree.toUpperCase() }, ctx).writableRoots, [tree]);
  }
  assert.throws(() => buildSandboxPolicy({ cwd: tree, sandbox: job.sandbox }, ctx), /插件/);
  assert.throws(() => buildSandboxPolicy({ ...job, jobId: "other" }, ctx), /worktree/);
  assert.throws(() => buildSandboxPolicy({ ...job, originRepoRoot: root }, ctx), /插件/);
  const pointer = path.join(tree, ".git");
  const saved = path.join(root, "saved-pointer");
  fs.renameSync(pointer, saved);
  fs.copyFileSync(path.join(root, "control", ".git"), pointer);
  assert.throws(() => buildSandboxPolicy(job, ctx), /worktree/);
  fs.unlinkSync(pointer);
  fs.renameSync(saved, pointer);

  fs.appendFileSync(path.join(tree, "sample.txt"), "changed\n");
  const info = await collectGitInfo(tree, head);
  assert.match(info.diffText, /\+changed/);
  assert.equal(info.changedFiles[0].path, "sample.txt");
  const instanceId = "inst_" + process.pid + "_boundary";
  const store = createJobStore({ dataDir, instanceId });
  store.updateJobs((jobs) => {
    jobs.push({ ...job, status: "completed", whipCount: 0 });
    return [];
  });
  const { cleanupJobWorktree } = createWorktreeCleanup({ store, instanceId });
  const request = { source: "model", jobId: job.jobId };
  assert.equal((await cleanupJobWorktree(request)).code, "DIRTY");
  assert.equal((await cleanupJobWorktree({ ...request, force: true })).code, "REMOVED");
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.endsWith(".ran")), []);
});

test("Fusion L3: workspace classification uses the requested platform for both managed and direct paths", () => {
  const cwd = "C:/Repo/Worktrees/CaseJob";
  const worktreePath = "c:\\repo\\worktrees\\casejob\\";
  const job = { originRepoRoot: "C:/Repo", cwd, worktreePath };
  const win = { platform: "win32", homeDir: "C:/Repo" };
  assert.equal(formatJobWorkspace(job, win).kind, "worktree");
  assert.equal(formatJobWorkspace(job, win).copyPath, worktreePath);
  assert.equal(formatJobWorkspace({ cwd, worktreePath }, win).kind, "direct");
  assert.equal(formatJobWorkspace({ ...job, cwd: cwd + "-other" }, win).kind, "unavailable");
  assert.deepEqual(formatJobWorkspace(job, { ...win, includePaths: false }), { kind: "worktree" });
  for (const other of ["/repo/Tree", "/repo/tree/", "/repo\\tree"]) {
    const posix = { originRepoRoot: "/repo", cwd: "/repo/tree", worktreePath: other };
    assert.equal(formatJobWorkspace(posix, { platform: "linux" }).kind, "unavailable");
  }
});

test("L1: whip accepts a worktree path differing only in case on Windows", async (t) => {
  const ctx = serverFixture(t);
  initRepo(ctx.repo);
  const job = { jobId: "case", status: "running", sandbox: "workspace-write", cwd: ctx.repo, events: [] };
  await prepareWorktree(job, ctx);
  ctx.store.updateJobs((jobs) => {
    jobs.push({ ...job, cwd: job.cwd.toUpperCase(), threadId: "thread", status: "completed", whipCount: 0 });
    return [];
  });
  const client = await ctx.connect(() => [ctx.repo]);
  const result = await client.callTool({
    name: "codex_whip", arguments: { job_id: job.jobId, prompt: "again", wait_seconds: 0 },
  });
  if (windows) {
    assert.ok(!result.isError, result.content[0].text);
    assert.equal((await ctx.launches(1))[0].root, ctx.repo);
  } else {
    assert.equal(result.isError, true);
    assert.equal(ctx.store.loadJobs()[0].whipCount, 0);
  }
});

test("M6: runtime and cleanup require the same job admin name and backlink", async (t) => {
  const ctx = fixture(t);
  initRepo(ctx.repo);
  const job = { jobId: "job", status: "running", sandbox: "workspace-write", cwd: ctx.repo, events: [] };
  await prepareWorktree(job, ctx);
  const nested = { jobId: "child", cwd: job.cwd, sandbox: "workspace-write", status: "running", events: [] };
  await assert.rejects(prepareWorktree(nested, ctx), /插件/);
  assert.equal(fs.existsSync(path.join(ctx.worktreesDir, nested.jobId)), false);
  const instanceId = "inst_" + process.pid + "_pointer";
  const store = createJobStore({ dataDir: ctx.dataDir, instanceId });
  store.updateJobs((jobs) => {
    jobs.push({ ...job, status: "completed", whipCount: 0 });
    return [];
  });
  const { cleanupJobWorktree } = createWorktreeCleanup({ store, instanceId });
  const request = { source: "model", jobId: job.jobId, force: true };
  const pointer = path.join(job.cwd, ".git");
  const admin = path.join(job.originGitCommonDir, "worktrees", job.jobId);
  function renameAdmin(from, to) {
    fs.renameSync(from, to);
    fs.unlinkSync(pointer);
    fs.writeFileSync(pointer, "gitdir: " + to.replaceAll("\\", "/") + "\n");
  }
  renameAdmin(admin, admin + "-other");
  assert.throws(() => resolveJobWorkspace(job, ctx), /worktree/);
  assert.equal((await cleanupJobWorktree(request)).code, "UNVERIFIED_WORKTREE");
  renameAdmin(admin + "-other", admin + "1");
  assert.equal(resolveJobWorkspace(job, ctx).cwd, job.cwd);
  const backlink = path.join(admin + "1", "gitdir");
  const original = fs.readFileSync(backlink);
  fs.writeFileSync(backlink, path.join(ctx.repo, ".git") + "\n");
  assert.throws(() => resolveJobWorkspace(job, ctx), /worktree/);
  assert.equal((await cleanupJobWorktree(request)).code, "UNVERIFIED_WORKTREE");
  fs.writeFileSync(backlink, original);
  assert.equal((await cleanupJobWorktree(request)).code, "REMOVED");
});

test("BE-H03: status detects a dirty submodule without invoking its local clean filter", async (t) => {
  const { repo } = fixture(t);
  initRepo(repo);
  const sub = path.join(repo, "module");
  fs.mkdirSync(sub);
  const head = initRepo(sub, { ".gitattributes": "*.txt filter=nested\n", "file.txt": "first\n" });
  git(sub, ["read-tree", "-m", "-u", "HEAD"]);
  git(sub, ["config", "filter.nested.clean", "echo ran > marker; cat"]);
  git(repo, ["update-index", "--add", "--cacheinfo", "160000," + head + ",module"]);
  const tree = git(repo, ["write-tree"]);
  git(repo, ["update-ref", "HEAD", git(repo, ["commit-tree", tree, "-m", "with module"])]);

  // A size change can short-circuit the comparison and hide the filter call.
  const file = path.join(sub, "file.txt");
  fs.writeFileSync(file, "other\n");
  fs.utimesSync(file, 1000, 1000);
  const args = ["status", "--porcelain", "--ignore-submodules=none"];
  git(repo, args);
  fs.unlinkSync(path.join(sub, "marker"));
  assert.match(await runGit(repo, args), / M module/);
  assert.match((await collectGitInfo(repo)).diffText, /-dirty/);
  assert.equal(fs.existsSync(path.join(sub, "marker")), false);
});

test("BE-H03: inherited Git path/config overrides cannot redirect probes or activate a filter", async (t) => {
  const { repo, dataDir } = fixture(t);
  initRepo(repo);
  setEnv(t, "GIT_DIR", dataDir);
  setEnv(t, "GIT_CONFIG_COUNT", "1");
  setEnv(t, "GIT_CONFIG_KEY_0", "filter.test.clean");
  setEnv(t, "GIT_CONFIG_VALUE_0", "unexpected");
  setEnv(t, "GIT_EXTERNAL_DIFF", "unexpected");
  setEnv(t, "GIT_CONFIG_PARAMETERS", "invalid");
  const env = gitEnvironment();
  assert.equal(env.GIT_CONFIG_COUNT, undefined);
  assert.equal(env.GIT_EXTERNAL_DIFF, undefined);
  assert.equal(env.GIT_CONFIG_PARAMETERS, undefined);
  assert.equal(await probeOrigin(repo), "valid");
  assert.equal(await runGit(repo, ["config", "--get", "filter.test.clean"]), null);
});

test("BE-H03: unsafe filter keys abort checkout, then verified forced cleanup removes the registration", async (t) => {
  const ctx = fixture(t);
  const { repo, worktreesDir, dataDir } = ctx;
  initRepo(repo, { "file.txt": "data\n" });
  git(repo, ["config", "filter.bad=name.smudge", "cat"]);
  const job = { jobId: "job", status: "running", sandbox: "workspace-write", cwd: repo, events: [] };
  await assert.rejects(prepareWorktree(job, ctx), /Git filter/);
  assert.equal(job.worktreePreparing, false);
  assert.equal(job.cwd, repo);
  assert.equal(job.worktreePath, path.join(worktreesDir, "job"));
  assert.equal(fs.existsSync(path.join(job.worktreePath, "file.txt")), false);
  const list = () => git(repo, ["worktree", "list", "--porcelain"]).match(/^worktree /gm).length;
  assert.equal(list(), 2);
  const instanceId = "inst_" + process.pid + "_failed";
  const store = createJobStore({ dataDir, instanceId });
  store.updateJobs((jobs) => {
    jobs.push({ ...job, status: "failed", whipCount: 0 });
    return [];
  });
  const { cleanupJobWorktree } = createWorktreeCleanup({ store, instanceId });
  const request = { source: "app", scope: "all", jobId: job.jobId, whipCount: 0 };
  const check = await cleanupJobWorktree(request);
  assert.equal(check.code, "DIRTY");
  assert.match(check.message, /filter/);
  assert.ok(check.confirmation);
  assert.equal((await cleanupJobWorktree({ ...request, force: true, confirmation: check.confirmation })).code, "REMOVED");
  assert.equal(fs.existsSync(job.worktreePath), false);
  assert.equal(store.loadJobs()[0].worktreePath, undefined);
  assert.equal(list(), 1);
});
