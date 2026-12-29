import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { isPidAlive } from "./job-store.mjs";
import { samePath } from "./worktree-identity.mjs";

const execFileAsync = promisify(execFile);
const windows = process.platform === "win32";
let gitPath;
let taskkillPath;

export function containsPath(root, file) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

export function absoluteDirectory(dir) {
  return path.isAbsolute(dir) && (!windows || path.parse(dir).root.length > 1);
}

function* pathDirectories(searchPath, root) {
  for (let dir of searchPath.split(path.delimiter)) {
    if (windows) {
      dir = dir.replace(/^"(.*)"$/, "$1").replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
    }
    if (!absoluteDirectory(dir) || containsPath(root, dir)) continue;
    try {
      const real = fs.realpathSync.native(dir);
      if (!containsPath(root, real) && !real.includes(path.delimiter)) yield real;
    } catch {
      // Never pass an unresolved PATH entry to Git's children.
    }
  }
}

export function resolveGitExecutable(cwd, searchPath = process.env.PATH || "") {
  const root = fs.realpathSync.native(cwd);
  for (const dir of pathDirectories(searchPath, root)) {
    try {
      const file = fs.realpathSync.native(path.join(dir, windows ? "git.exe" : "git"));
      if (containsPath(root, file) || !fs.statSync(file).isFile()) continue;
      if (!windows) fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch {
      // Missing, inaccessible or non-executable PATH entry.
    }
  }
  throw Object.assign(new Error("未找到可信的 Git 可执行文件，请将工作目录之外的 Git 安装目录加入 PATH。"), { code: "ENOENT" });
}

export function gitExecutable(cwd) {
  const root = fs.realpathSync.native(cwd);
  if (gitPath && !containsPath(root, gitPath)) {
    try {
      if (samePath(fs.realpathSync.native(gitPath), gitPath) && fs.statSync(gitPath).isFile()) return gitPath;
    } catch {
      // The installation may have moved since the previous job.
    }
  }
  gitPath = resolveGitExecutable(root);
  return gitPath;
}

export function taskkillExecutable() {
  if (taskkillPath) return taskkillPath;
  const root = process.env.SystemRoot;
  try {
    if (process.platform !== "win32" || !root || !absoluteDirectory(root)) throw new Error("无效的 SystemRoot。");
    const expected = path.join(fs.realpathSync.native(root), "System32", "taskkill.exe");
    const file = fs.realpathSync.native(expected);
    if (!samePath(file, expected) || !fs.statSync(file).isFile()) throw new Error("无法验证 System32 下的 taskkill.exe。");
    taskkillPath = file;
    return file;
  } catch (error) {
    process.emitWarning("无法安全调用 taskkill.exe，只能终止直接子进程。");
    throw error;
  }
}

export function gitEnvironment(cwd) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key)) delete env[key];
    if (cwd && /^PATH$/i.test(key)) {
      env[key] = [...pathDirectories(env[key], fs.realpathSync.native(cwd))].join(path.delimiter);
    }
  }
  return {
    ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1",
    ...(windows && cwd ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}),
  };
}

// Keep explicit empty values in order so they can revoke file-scope grants too.
// Match Git config.c precedence: indexed GIT_CONFIG_COUNT entries precede GIT_CONFIG_PARAMETERS.
function commandSafeDirectoryValues(env) {
  const dirs = [];
  const accept = (key, value) => {
    if (key.toLowerCase() === "safe.directory" && value !== undefined) dirs.push(value);
  };

  const count = env.GIT_CONFIG_COUNT || "0";
  if (!/^\d+$/.test(count) || Number(count) > 0x7fffffff) return [];
  for (let i = 0; i < Number(count); i++) {
    const key = env["GIT_CONFIG_KEY_" + i];
    const value = env["GIT_CONFIG_VALUE_" + i];
    if (key === undefined || value === undefined) return [];
    accept(key, value);
  }

  // Git quotes either 'key=value' or 'key'='value'. Consume whole entries
  // in order so text inside another setting can never become a separate key.
  const text = env.GIT_CONFIG_PARAMETERS || "";
  const quoted = /'((?:[^']|'\\['!]')*)'/.source;
  const pair = new RegExp(quoted + "(?:(=)(?:" + quoted + ")?)?(?:[ \\t\\r\\n]+|$)", "y");
  while (pair.lastIndex < text.length) {
    const match = pair.exec(text);
    if (!match) return [];
    let [, key, equals, value] = match;
    if (!equals) {
      const split = key.indexOf("=");
      if (split < 0) continue;
      value = key.slice(split + 1);
      key = key.slice(0, split);
    }
    accept(key, value?.replace(/'\\(['!])'/g, "$1"));
  }

  return dirs;
}

// Read system/global files from the trusted executable directory, without
// inherited overrides, includes or any promotion of local configuration.
async function hostGitFlags(git, isolated, { signal, timeout }) {
  const probeTimeout = timeout > 0 ? Math.min(timeout, 5000) : 5000;
  const commandDirs = commandSafeDirectoryValues(process.env);
  const env = { ...isolated };
  delete env.GIT_CONFIG_NOSYSTEM;
  delete env.GIT_CONFIG_GLOBAL;
  const { stdout } = await execFileAsync(git, [
    "--no-pager", "config", "--no-includes", "--show-scope", "--null", "--get-regexp",
    "^(safe\\.directory|core\\.(autocrlf|eol|safecrlf))$",
  ], { cwd: path.dirname(git), env, signal, timeout: probeTimeout, windowsHide: true }).catch((error) => {
    if (error.code === 1 && !error.killed && !error.stderr && !error.stdout) return { stdout: "" };
    throw error;
  });
  const fields = stdout.split("\0");
  const safe = [];
  const addSafeDirectory = (value, fromFile = false) => {
    const interpolated = fromFile && /^(~|%\(prefix\))\//.test(value);
    if (value === "") safe.length = 0;
    else if (!/[*\r\n\uFFFD]/.test(value) && (absoluteDirectory(value) || interpolated)) {
      safe.push("-c", "safe.directory=" + value);
    }
  };
  const eol = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (fields[i] !== "system" && fields[i] !== "global") continue;
    const [key, value = "true", extra] = fields[i + 1].split("\n");
    if (extra !== undefined || /[\r\uFFFD]/.test(value)) throw new Error("无法安全读取宿主 Git 配置。");
    if (key === "safe.directory") {
      addSafeDirectory(value, true);
    } else if (["core.autocrlf", "core.eol", "core.safecrlf"].includes(key)) {
      eol.set(key, value);
    }
  }
  for (const dir of commandDirs) addSafeDirectory(dir);
  return { safe, eol };
}

// core.attributesFile cannot override tracked .gitattributes or info/attributes.
// Mask every configured driver in the actual checkout, including conditional includes.
async function filterOverrides(invoke, cwd, checkSubmodules, eol, options) {
  const keys = new Set();
  const dirs = new Set([cwd]);
  for (const dir of dirs) {
    const stdout = await invoke(dir, ["config", "--includes", "--null", "--name-only", "--list"]);
    for (const key of stdout.split("\0")) {
      if (dir === cwd) eol.delete(key); // Preserve the repository's normal EOL precedence.
      if (/^filter\..*\.(clean|smudge|process|required)$/is.test(key)) keys.add(key);
    }
    if (!checkSubmodules) continue;
    // status/diff invoke status inside populated gitlinks. Their -c overrides
    // are inherited, but their filter names can differ from the superproject's.
    const { gitlinks } = await readGitIndex(dir, options);
    for (const raw of gitlinks) {
      const name = raw.toString("utf8");
      const sub = path.resolve(dir, name);
      if (name.includes("\uFFFD") || !containsPath(dir, sub)) throw new Error("无法验证 Git 子模块路径。");
      if (!fs.lstatSync(path.join(sub, ".git"), { throwIfNoEntry: false })) continue;
      if (path.relative(sub, fs.realpathSync.native(sub))) throw new Error("拒绝跟随 Git 子模块目录链接。");
      dirs.add(sub);
    }
  }
  const flags = [];
  for (const key of keys) {
    // Never reinterpret an unrepresentable config key as part of a -c value.
    if (/[=\r\n\uFFFD]/.test(key)) {
      throw Object.assign(new Error("无法安全禁用 Git filter，请检查仓库配置。"), { code: "UNSAFE_GIT_FILTER" });
    }
    flags.push("-c", key + (key.endsWith(".required") ? "=false" : "="));
  }
  return flags;
}

const KILL_GRACE_MS = 250;
const TASKKILL_TIMEOUT_MS = 5000;

function signalProcessGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    // The whole group has already exited.
    return error.code === "ESRCH" ? false : undefined;
  }
}

function signalChild(child, signal) {
  try {
    child.kill(signal);
  } catch {
    // The child may already have exited.
  }
}

export function killProcessTree(child, onDone = () => {}, { detachedGroup = false } = {}) {
  if (!child?.pid) {
    onDone();
    return;
  }
  if (process.platform === "win32") {
    try {
      execFile(taskkillExecutable(), ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true, timeout: TASKKILL_TIMEOUT_MS,
      }, (error) => {
        if (error && child.exitCode == null && child.signalCode == null) signalChild(child);
        onDone(error);
      });
    } catch (error) {
      if (child.exitCode == null && child.signalCode == null) signalChild(child);
      onDone(error);
    }
    return;
  }
  if (!detachedGroup) {
    signalChild(child, "SIGTERM");
    onDone();
    return;
  }

  const pid = child.pid;
  const sent = signalProcessGroup(pid, "SIGTERM");
  if (sent !== true) signalChild(child, "SIGTERM");
  if (sent === false && (child.exitCode != null || child.signalCode != null)) {
    onDone();
    return;
  }
  const deadline = Date.now() + KILL_GRACE_MS;
  const timer = setInterval(() => {
    if (signalProcessGroup(pid, 0) === false && (child.exitCode != null || child.signalCode != null)) {
      finish();
    } else if (Date.now() >= deadline) {
      if (!signalProcessGroup(pid, "SIGKILL") && child.exitCode == null && child.signalCode == null) {
        signalChild(child, "SIGKILL");
      }
      finish();
    }
  }, 25);
  function finish() {
    clearInterval(timer);
    onDone();
  }
  return finish;
}

export function killProcessTreeSync(child, { detachedGroup = false } = {}) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    try {
      execFileSync(taskkillExecutable(), ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true, timeout: TASKKILL_TIMEOUT_MS, stdio: "ignore",
      });
    } catch {
      signalChild(child);
    }
    return;
  }
  if (!detachedGroup) {
    signalChild(child, "SIGTERM");
    return;
  }
  const pid = child.pid;
  const sent = signalProcessGroup(pid, "SIGTERM");
  if (sent !== true) signalChild(child, "SIGTERM");
  if (sent === false && (child.exitCode != null || child.signalCode != null)) return;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + KILL_GRACE_MS;
  while (Date.now() < deadline) {
    if (signalProcessGroup(pid, 0) === false && sent === true) return;
    Atomics.wait(wait, 0, 0, 25);
  }
  if (!signalProcessGroup(pid, "SIGKILL")) signalChild(child, "SIGKILL");
}

// The stage output can dwarf the checkout. Keep only gitlinks and the
// unfinished row across reads, preserving the original bytes for the digest.
export async function readGitIndex(root, options = {}) {
  const hash = crypto.createHash("sha256");
  const gitlinks = [];
  const gitlink = Buffer.from("160000 ");
  let tail = Buffer.alloc(0);
  for await (const chunk of streamGit(root, ["ls-files", "--stage", "-z"], options)) {
    hash.update(chunk);
    const bytes = tail.length ? Buffer.concat([tail, chunk]) : chunk;
    let start = 0;
    for (let end; (end = bytes.indexOf(0, start)) >= 0; start = end + 1) {
      const row = bytes.subarray(start, end);
      if (!row.subarray(0, gitlink.length).equals(gitlink)) continue;
      const tab = row.indexOf(9);
      if (tab < 0 || tab === row.length - 1) throw new Error("Invalid gitlink");
      gitlinks.push(Buffer.from(row.subarray(tab + 1)));
    }
    tail = bytes.subarray(start);
  }
  if (tail.length) throw new Error("Incomplete Git stage record");
  return { index: hash.digest(), gitlinks };
}

// Use the same process-tree lifecycle for checkout, its config probes and
// streaming. On Windows 'exit' can precede pipe EOF by an arbitrary interval.
async function* streamCommand({ git, argv, env }, { signal, timeout = 60_000 } = {}) {
  signal?.throwIfAborted();
  const detachedGroup = process.platform !== "win32";
  const child = spawn(git, argv, {
    env, windowsHide: true, detached: detachedGroup, stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-4096); });
  let finishGit, streamError, stopping, terminationError;
  const closed = new Promise((resolve) => {
    finishGit = resolve;
    child.once("error", (error) => {
      streamError ??= error;
      resolve();
    });
    child.once("close", resolve);
  });
  const stop = () => {
    stopping ??= new Promise((done) => {
      const finish = (error) => {
        // EOF alone cannot confirm that the worker tree has been reaped.
        if (error) {
          const detail = error.killed || error.code === "ETIMEDOUT" ? "超时" : error.code || error.message;
          terminationError = Object.assign(new Error(
            "taskkill /T /F 失败 (" + detail + ")，无法确认 Git 子进程树已退出。已暂停清理，请手动核实 Worktree。",
            { cause: error }), { code: "WORKTREE_TERMINATION_UNCONFIRMED" });
          finishGit(null);
        }
        child.stdout.destroy();
        child.stderr.destroy();
        done();
      };
      if (!detachedGroup && (child.exitCode != null || child.signalCode != null) && isPidAlive(child.pid)) {
        finish(new Error("PID 可能已被复用"));
      } else killProcessTree(child, finish, { detachedGroup });
    });
  };
  const onError = (error) => {
    streamError ??= error;
    stop();
  };
  child.stdout.once("error", onError);
  child.stderr.once("error", onError);
  let timedOut = false;
  const timer = timeout > 0 ? setTimeout(() => {
    timedOut = true;
    stop();
  }, timeout) : undefined;
  signal?.addEventListener("abort", stop, { once: true });
  let code;
  let finished = false;
  try {
    if (signal?.aborted) stop();
    yield* child.stdout;
    code = await closed;
    finished = true;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    if (!finished) stop();
    if (stopping) {
      await stopping;
      await closed;
    }
    if (terminationError) throw terminationError;
    signal?.throwIfAborted();
    if (timedOut) throw Object.assign(new Error("Git worktree 操作超时"), {
      killed: true, code: "ETIMEDOUT", signal: child.signalCode, stderr, cmd: git,
    });
    if (streamError) throw streamError;
  }
  if (code !== 0) throw Object.assign(new Error("Git 操作失败: " + (stderr.trim() || code)), {
    code, signal: child.signalCode, killed: child.killed, stderr, cmd: git,
  });
}

async function captureCommand(command, options) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of streamCommand(command, options)) {
    bytes += chunk.length;
    if (bytes > (options.maxBuffer ?? 8 * 1024 * 1024)) {
      throw Object.assign(new Error("Git output exceeded maxBuffer"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
    }
    chunks.push(chunk);
  }
  const stdout = Buffer.concat(chunks, bytes);
  return options.encoding === "buffer" ? stdout : stdout.toString("utf8");
}

function bufferedCommand({ git, argv, env }, {
  encoding = "utf8", timeout = 60_000, maxBuffer = 8 * 1024 * 1024, signal,
}) {
  signal?.throwIfAborted();
  // Keep execFile's code, signal, killed and both output streams on rejection.
  return promisify(execFile)(git, argv, { env, encoding, signal, timeout, maxBuffer, windowsHide: true })
    .then(({ stdout }) => stdout);
}

async function prepareCommand(cwd, args, options, probe = bufferedCommand) {
  options.signal?.throwIfAborted();
  const root = fs.realpathSync.native(cwd);
  const git = gitExecutable(root);
  const env = { ...gitEnvironment(root), LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_ALLOW_PROTOCOL: "" };
  const { safe, eol } = await hostGitFlags(git, env, options);
  const [command, action] = args;
  const workTree = command === "read-tree" ? ["--work-tree=" + root] : [];
  const spec = (dir, argv) => ({ git, env, argv: [
    "--no-pager", "-C", dir, ...workTree, ...safe,
    // A regular file cannot contain hooks, on Windows or POSIX.
    "-c", "core.hooksPath=" + git, "-c", "core.fsmonitor=false", "-c", "core.attributesFile=/dev/null",
    "-c", "diff.external=", "-c", "submodule.recurse=false", "-c", "diff.submodule=short", ...argv,
  ] });

  // ls-files --stage reads the index only. It must also remain available when
  // no safe filter overrides can be constructed for status.
  const metadata = ["rev-parse", "merge-base", "for-each-ref"].includes(command) ||
    (command === "ls-files" && action === "--stage" && args.length === 3 && args[2] === "-z") ||
    (command === "worktree" && (action === "list" || args.includes("--no-checkout") ||
      (action === "remove" && args.includes("--force"))));
  const removing = command === "worktree" && action === "remove" && !args.includes("--force");
  const filtersAt = removing && fs.lstatSync(args.at(-1), { throwIfNoEntry: false }) ? args.at(-1) : root;
  const invoke = (dir, argv) => probe(spec(dir, argv), { ...options, encoding: "utf8" });
  const flags = metadata ? [] : await filterOverrides(invoke, filtersAt,
    removing || command === "status" || command === "diff", eol, options);
  for (const [key, value] of eol) flags.push("-c", key + "=" + value);
  if (command === "diff") args = ["diff", "--no-ext-diff", "--no-textconv", ...args.slice(1)];
  return spec(root, [...flags, ...args]);
}

// Preparing may await host and checkout config. Invoking the returned function
// launches synchronously so cleanup can authorize and spawn under one lock.
export async function prepareGit(cwd, args, options = {}) {
  const command = await prepareCommand(cwd, args, options);
  return () => bufferedCommand(command, options);
}

export async function execGit(cwd, args, options = {}) {
  const launch = await prepareGit(cwd, args, options);
  return launch();
}

export async function* streamGit(cwd, args, options = {}) {
  yield* streamCommand(await prepareCommand(cwd, args, options), options);
}

export async function worktreeGit(cwd, args, options = {}) {
  return captureCommand(await prepareCommand(cwd, args, options, captureCommand), options);
}
