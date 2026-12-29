import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildTurnInputItems } from "./image-input.mjs";
import {
  absoluteDirectory, containsPath, execGit, gitEnvironment, killProcessTree, killProcessTreeSync, prepareGit, worktreeGit,
} from "./git-exec.mjs";
import { collectGitInfo, parsePorcelainZ, readOnlyGitSnapshot, runGit } from "./git-snapshot.mjs";
import { samePath, verifiedWorktreeAdmin, worktreePointer } from "./worktree-identity.mjs";
import {
  DEFAULT_MODEL_PRESETS, EFFORT_SCHEMA, SERVICE_TIER_SCHEMA, MAX_EVENTS_PER_JOB, MAX_LINE_BYTES, MAX_STORED_RESPONSE_CHARS,
  addJobEvent, canonicalServiceTierAlias, createJobStore, finishJobRecord, formatServiceTierLabel, isSameServiceTier,
  normalizeServiceTier, sanitizeReroutedModel, sanitizeTokenUsage, sliceTailSurrogateSafe, truncateDiffText,
} from "./job-store.mjs";
import { createTurnOutputCollector, finalizeTurnOutput, recordAgentMessageItem } from "./turn-output.mjs";

const DEFAULT_PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const JOB_ID = /^[a-zA-Z0-9_-]+$/;

function defaultDataDir(pluginRoot) {
  return process.env.PLUGIN_DATA ||
    path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", path.basename(path.resolve(pluginRoot)));
}

function canonicalDirectory(dir) {
  let current = path.resolve(dir);
  // Win32 tools can strip trailing dots/spaces even when Node reports a missing path.
  if (process.platform === "win32" && /[. ](?:\\|$)/.test(current)) {
    throw new Error("Windows 可写 cwd 的目录名不能以点或空格结尾。");
  }
  const missing = [];
  // A dangling link exists according to lstat. Its realpath must fail closed.
  while (!fs.lstatSync(current, { throwIfNoEntry: false })) {
    const parent = path.dirname(current);
    if (parent === current) throw new Error("无法验证 cwd 所在的文件系统。");
    missing.push(path.basename(current));
    current = parent;
  }
  const real = fs.realpathSync.native(current);
  if (!fs.statSync(real).isDirectory()) throw new Error("cwd 必须是目录。");
  return path.join(real, ...missing.reverse());
}

function allowedWorkspaceRoot(cwd, clientRoots, persistedRoot) {
  const configured = process.env.CODEX_FORGE_ALLOWED_ROOTS;
  let allowedRoot;
  if (persistedRoot !== undefined) {
    if (typeof persistedRoot !== "string" || !absoluteDirectory(persistedRoot) ||
        !samePath(persistedRoot, canonicalDirectory(persistedRoot)) || !containsPath(persistedRoot, cwd)) {
      throw new Error("任务原授权工作区已变化或不包含当前 cwd，请重新派发任务。");
    }
    allowedRoot = persistedRoot;
  }
  // Intersect the turn's original authorization with both current policies.
  for (const roots of [configured?.split(path.delimiter), clientRoots]) {
    if (!roots) continue;
    const matches = roots.map((dir) => {
      if (!absoluteDirectory(dir)) {
        throw new Error("MCP roots 和 CODEX_FORGE_ALLOWED_ROOTS 必须使用绝对目录路径。");
      }
      return canonicalDirectory(dir);
    }).filter((root) => containsPath(root, cwd));
    if (!matches.length) {
      throw new Error("可写 cwd 超出允许的工作区，请检查 MCP roots 和 CODEX_FORGE_ALLOWED_ROOTS。");
    }
    // Forward only a matching root to the detached runner, preserving the intersection.
    const root = matches.sort((a, b) => a.length - b.length)[0];
    if (!allowedRoot || containsPath(allowedRoot, root)) allowedRoot = root;
  }
  if (allowedRoot?.includes(path.delimiter)) throw new Error("工作区根路径不能包含 PATH 分隔符。");
  return allowedRoot;
}

function isJobCheckout(job, cwd, dataDir, realDataDir) {
  if (!job.originRepoRoot || !job.worktreePath || !samePath(job.cwd, job.worktreePath) || job.worktreePreparing ||
      typeof job.jobId !== "string" || !JOB_ID.test(job.jobId) ||
      path.relative(path.join(dataDir, "worktrees", job.jobId), job.cwd) ||
      path.relative(path.join(realDataDir, "worktrees", job.jobId), cwd)) return false;

  const common = job.originGitCommonDir || path.join(job.originRepoRoot, ".git");
  return verifiedWorktreeAdmin(job.jobId, cwd, worktreePointer(cwd), common, true);
}

function assertWorkspaceBoundary(source, origin, pluginRoot, dataDir, managedBase) {
  for (const root of [pluginRoot, dataDir]) {
    const real = canonicalDirectory(root);
    if (containsPath(root, source) || containsPath(source, root) ||
        containsPath(real, origin) || containsPath(origin, real)) {
      if (managedBase?.()) return;
      throw new Error("可写 cwd 不能与插件安装目录或插件数据目录重叠，请指定独立的工作区。");
    }
  }
}

function resolveJobWorkspace(job, {
  pluginRoot = DEFAULT_PLUGIN_ROOT, dataDir = defaultDataDir(pluginRoot), clientRoots, persistedRoot,
} = {}) {
  const requested = path.resolve(job.cwd || process.cwd());
  if (job.sandbox === "read-only" && !job.worktreePath && !job.originRepoRoot) return { cwd: requested };

  const cwd = canonicalDirectory(requested);
  let source = requested;
  if (job.worktreePath || job.originRepoRoot) {
    // Dispatch never accepts worktree metadata. Only resume this job's exact checkout.
    if (containsPath(canonicalDirectory(pluginRoot), cwd) || !isJobCheckout(job, cwd, dataDir, canonicalDirectory(dataDir))) {
      throw new Error("无法验证任务专属 worktree，请重新派发任务。");
    }
    if (job.sandbox === "read-only") return { cwd: effectiveExecutionCwd({ ...job, cwd }) };
    source = job.originRepoRoot;
  }

  const origin = source === requested ? cwd : canonicalDirectory(source);
  assertWorkspaceBoundary(source, origin, pluginRoot, dataDir);
  const allowedRoot = allowedWorkspaceRoot(origin, clientRoots, persistedRoot);
  return { cwd: job.worktreePath ? effectiveExecutionCwd({ ...job, cwd }) : cwd, allowedRoot };
}

const execFileAsync = promisify(execFile);

function runGitDetailed(cwd, args, signal) {
  return execGit(cwd, args, { signal, timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
}

function hasGitAncestor(dir) {
  while (!fs.lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false })) {
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  return true;
}

async function probeGitPath(cwd, option, signal, logicalCwd = cwd) {
  const top = option === "--show-toplevel";
  let launch;
  try {
    if (!cwd) throw new Error("缺少工作目录");
    const args = top ? ["rev-parse", option] : ["rev-parse", "--path-format=absolute", option];
    // Only rev-parse itself can identify a non-repository. Host config or
    // executable resolution failures must never opt a job out of isolation.
    launch = await prepareGit(cwd, args, { signal, timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
    const output = (await launch()).replace(/\r?\n$/, "");
    if (!path.isAbsolute(output) || /[\r\n\0]/.test(output)) throw new Error("无效的 Git 路径");
    return path.resolve(output);
  } catch (error) {
    signal?.throwIfAborted();
    if (top && launch && error.code === 128 && !error.killed && !error.signal && !error.stdout &&
        /^fatal: not a git repository(?: \(or any of the parent directories\): \.git)?\s*$/.test(error.stderr)) {
      // A junction can hide a broken .git above its physical target.
      try {
        const logical = path.resolve(logicalCwd);
        const physical = fs.realpathSync.native(logicalCwd);
        if (!samePath(physical, cwd)) throw new Error("任务 cwd 已变化");
        if (!hasGitAncestor(logical) && (logical === physical || !hasGitAncestor(physical))) return null;
      } catch (cause) {
        throw new Error("无法验证 Git 工作区的目录路径，已停止任务以保护原目录", { cause });
      }
    }
    const reason = error.killed ? "超时" : error.stderr?.trim().split(/\r?\n/)[0] || error.code || error.message;
    throw new Error("无法确认 Git 工作区 (" + option + ", " + reason + ")，已停止任务以保护原目录", { cause: error });
  }
}

function realSubdir(root, directory) {
  let resolved;
  let relative;
  try {
    resolved = fs.realpathSync.native(directory);
    relative = path.relative(fs.realpathSync.native(root), resolved);
    if (!fs.statSync(resolved).isDirectory()) throw new Error("路径不是目录");
  } catch (error) {
    throw new Error(`无法访问 worktree 子目录 ${directory}（${error.code || error.message}）`, { cause: error });
  }
  // On Windows path.relative folds case and returns an absolute path across drives.
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) {
    throw new Error("worktree 子目录超出仓库范围: " + directory);
  }
  return { resolved, relative };
}

function resolveWorktreeDirectory(worktreePath, candidate) {
  const { resolved, relative } = realSubdir(worktreePath, candidate);
  if (!relative || !fs.lstatSync(worktreePath).isDirectory()) {
    throw new Error("worktree 子目录不能指向根目录或已替换的 checkout");
  }
  return resolved;
}

function effectiveExecutionCwd(job) {
  if (!job.worktreePath || (!job.worktreeSubdir && !job.executionCwd)) return job.cwd;
  if (job.worktreeSubdir && (path.parse(job.worktreeSubdir).root ||
      job.worktreeSubdir.split(path.sep === "/" ? "/" : /[\\/]/).some((part) => !part || part === "." || part === ".."))) {
    throw new Error("worktree 子目录必须是有效的仓库相对路径");
  }
  // Resolve the original mapping again. A link may now point elsewhere, even within the checkout.
  const candidate = job.worktreeSubdir ? path.resolve(job.worktreePath, job.worktreeSubdir) : job.executionCwd;
  const resolved = resolveWorktreeDirectory(job.worktreePath, candidate);
  if (!job.executionCwd || !path.isAbsolute(job.executionCwd) || path.relative(job.executionCwd, resolved)) {
    throw new Error("worktree 子目录与记录的执行路径不符，已停止执行");
  }
  return resolved;
}

async function prepareWorktree(job, {
  worktreesDir, pluginRoot = DEFAULT_PLUGIN_ROOT, dataDir = path.dirname(worktreesDir),
  onEvent, onPersist, signal, allowedRoot, logicalCwd = job.cwd, isCancelled = () => job.cancelRequested,
  preserveSubdir = false, expectedBaseCommit,
}) {
  const cancelled = () => signal?.aborted || job.status !== "running" || isCancelled();
  const report = async (text) => {
    addJobEvent(job, "worktree", text);
    await onEvent?.(job, "worktree", text);
  };
  const skip = async (reason) => {
    await report(reason);
    await onPersist?.(job);
  };

  if (cancelled()) return;
  job.phase = "checkout";
  if (job.sandbox === "read-only") {
    if (preserveSubdir || expectedBaseCommit) throw new Error("只读沙箱无法创建所请求的独立 worktree");
    return skip("已跳过独立 worktree（只读沙箱）");
  }
  const cwd = canonicalDirectory(job.cwd);
  allowedWorkspaceRoot(cwd, undefined, allowedRoot);
  const source = await probeGitPath(cwd, "--show-toplevel", signal, logicalCwd);
  if (cancelled()) return;
  if (!samePath(job.cwd, cwd) || !samePath(canonicalDirectory(logicalCwd), cwd)) {
    throw new Error("任务 cwd 已变化，请重新派发任务。");
  }
  if (!source) {
    if (expectedBaseCommit) throw new Error("BASE_COMMIT_MISMATCH: 无法确定原仓库 HEAD");
    if (preserveSubdir) throw new Error("无法确定原仓库，不能映射 worktree 子目录");
    return skip("已跳过独立 worktree（当前目录不是 Git 工作区）");
  }
  if (typeof job.jobId !== "string" || !JOB_ID.test(job.jobId)) throw new Error("Invalid job ID.");

  const originRepoRoot = canonicalDirectory(source);
  if (!containsPath(originRepoRoot, cwd)) throw new Error("Git 工作区与任务 cwd 不匹配。");
  allowedWorkspaceRoot(originRepoRoot, undefined, allowedRoot);
  const commonDir = await probeGitPath(originRepoRoot, "--git-common-dir", signal);
  if (cancelled()) return;
  // Internal worktree maintenance can derive a checkout from a registered
  // parent in the same store. A dispatched job always has an explicit sandbox.
  assertWorkspaceBoundary(source, originRepoRoot, pluginRoot, dataDir, () => {
    const parentId = path.basename(originRepoRoot);
    return job.sandbox === undefined && !job.ownerInstanceId && JOB_ID.test(parentId) &&
      samePath(path.dirname(originRepoRoot), worktreesDir) && samePath(worktreesDir, path.join(dataDir, "worktrees")) &&
      verifiedWorktreeAdmin(parentId, originRepoRoot, worktreePointer(originRepoRoot), commonDir, true);
  });
  const relPath = preserveSubdir ? realSubdir(originRepoRoot, cwd).relative : "";
  // A failed HEAD probe must never turn a guarded checkout into an unpinned one.
  let headSha;
  try {
    headSha = (await runGitDetailed(originRepoRoot, ["rev-parse", "--verify", "HEAD"], signal)).trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(headSha)) throw new Error("无法确定原仓库 HEAD");
  } catch (cause) {
    signal?.throwIfAborted();
    if (expectedBaseCommit) throw new Error("BASE_COMMIT_MISMATCH: 无法确定原仓库 HEAD", { cause });
    throw cause;
  }
  if (cancelled()) return;
  if (expectedBaseCommit && !headSha.toLowerCase().startsWith(expectedBaseCommit.toLowerCase())) {
    throw new Error(`BASE_COMMIT_MISMATCH: 预期 ${expectedBaseCommit}，原仓库 HEAD 为 ${headSha}`);
  }
  // A large status or unsupported filter can prevent this advisory check.
  // The actual checkout still requires successful filter isolation.
  const dirty = await runGitDetailed(originRepoRoot, ["status", "--porcelain=v1"], signal).catch(() => null);
  signal?.throwIfAborted();
  if (cancelled()) return;
  if (dirty?.trim()) {
    job.originRepoDirty = true;
    await report("原仓库存在未提交改动，detached worktree 仅包含已提交 HEAD");
    if (cancelled()) return;
  }
  fs.mkdirSync(worktreesDir, { recursive: true });
  const target = path.join(worktreesDir, job.jobId);
  const available = () => fs.lstatSync(worktreesDir).isDirectory() && !fs.lstatSync(target, { throwIfNoEntry: false });
  if (!available()) throw new Error("任务 worktree 目录已存在或不安全。");
  const previous = {
    originRepoRoot: job.originRepoRoot, originGitCommonDir: job.originGitCommonDir, worktreePath: job.worktreePath,
  };
  job.originRepoRoot = originRepoRoot;
  job.originGitCommonDir = commonDir;
  job.worktreePath = target;
  job.worktreePreparing = true;
  // Record the path before Git runs so a partial checkout can be cleaned up.
  try {
    await onPersist?.(job);
  } catch (error) {
    Object.assign(job, previous, { worktreePreparing: false });
    throw error;
  }
  try {
    if (cancelled()) {
      Object.assign(job, previous);
      return;
    }
    if (path.relative(originRepoRoot, canonicalDirectory(originRepoRoot)) || !available()) {
      throw new Error("创建 worktree 前目录已变化。");
    }
    // The new gitdir may activate a different set of includeIf filter drivers.
    await worktreeGit(originRepoRoot, ["worktree", "add", "--detach", "--no-checkout", target, headSha], { signal });
    if (!fs.lstatSync(worktreesDir).isDirectory() || !fs.lstatSync(target).isDirectory()) {
      throw new Error("检出文件前 worktree 目录已变化。");
    }
    if (cancelled()) return;
    await worktreeGit(target, ["read-tree", "-m", "-u", "HEAD"], { signal });
    job.cwd = target;
    if (cancelled()) return;
    job.worktreeBase = (await runGitDetailed(job.cwd, ["rev-parse", "HEAD"], signal)).trim();
    if (job.worktreeBase !== headSha) throw new Error("BASE_COMMIT_MISMATCH: worktree HEAD 已变化");
    if (relPath && !cancelled()) {
      job.executionCwd = resolveWorktreeDirectory(job.worktreePath, path.resolve(job.worktreePath, relPath));
      job.worktreeSubdir = relPath.split(path.sep).join("/");
      // Full access has no writableRoots, so it cannot enforce the requested subdirectory boundary.
      const sandbox = workspaceSandbox(job);
      if (job.sandbox !== sandbox) {
        job.sandbox = sandbox;
        await report("已将沙箱限制为 workspace-write，仅允许写入映射的 worktree 子目录");
      }
    }
    await report("已创建独立 worktree · " + job.worktreePath);
  } catch (error) {
    if (error.code === "WORKTREE_TERMINATION_UNCONFIRMED") {
      job.worktreeTerminationError = error.message;
      await report(error.message);
    }
    throw error;
  } finally {
    // Retain a checkout created during cancellation so the normal cleanup path can remove it.
    job.worktreePreparing = Boolean(job.worktreeTerminationError);
    await onPersist?.(job);
  }
}

const WINDOWS_APP_CACHE_TTL_MS = 60_000;
let windowsAppCodexCache = { checkedAt: 0, value: null, hasValue: false };
let windowsAppCodexInFlight = null;

function parseAppxVersion(dir) {
  const match = path.basename(dir).match(/^OpenAI\.Codex_(\d+(?:\.\d+){0,3})_/i);
  if (!match) return null;
  const parts = match[1].split(".").map((n) => Number(n));
  return parts.every((n) => Number.isSafeInteger(n)) ? parts : null;
}

function compareAppxVersions(a, b) {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function isRegularFile(filePath) {
  try {
    return (await fs.promises.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function pickNewestCodexBinary(packageDirs) {
  const candidates = [];
  for (const dir of packageDirs) {
    if (!dir) continue;
    const bin = path.join(dir, "app", "resources", "codex.exe");
    try {
      const stat = await fs.promises.stat(bin);
      if (!stat.isFile()) continue;
      candidates.push({ p: bin, version: parseAppxVersion(dir), mtime: stat.mtimeMs });
    } catch {
      // Skip vanished or inaccessible package directories individually.
    }
  }
  candidates.sort((a, b) => compareAppxVersions(b.version, a.version) || b.mtime - a.mtime);
  return candidates[0]?.p || null;
}

async function queryRegisteredWindowsAppCodex() {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !path.isAbsolute(systemRoot)) return null;
  const psExe = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!(await isRegularFile(psExe))) return null;
  try {
    const { stdout } = await execFileAsync(
      psExe,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; (Get-AppxPackage -Name 'OpenAI.Codex').InstallLocation",
      ],
      { windowsHide: true, encoding: "utf8", timeout: 5000 }
    );
    const locations = String(stdout ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return await pickNewestCodexBinary(locations);
  } catch {
    return null;
  }
}

async function scanWindowsAppsDirectoryCodex() {
  const programFiles = process.env.ProgramW6432 || process.env.ProgramFiles;
  if (!programFiles) return null;
  const base = path.join(programFiles, "WindowsApps");
  try {
    const entries = await fs.promises.readdir(base);
    const dirs = entries
      .filter((d) => d.startsWith("OpenAI.Codex_"))
      .map((d) => path.join(base, d));
    return await pickNewestCodexBinary(dirs);
  } catch {
    // Standard Windows users typically lack ListDirectory permission on WindowsApps (EPERM).
    return null;
  }
}

async function findLatestWindowsAppCodex() {
  if (process.platform !== "win32") return null;
  const now = Date.now();
  if (windowsAppCodexCache.hasValue && now - windowsAppCodexCache.checkedAt < WINDOWS_APP_CACHE_TTL_MS) {
    if (!windowsAppCodexCache.value || (await isRegularFile(windowsAppCodexCache.value))) {
      return windowsAppCodexCache.value;
    }
  }
  if (windowsAppCodexInFlight) return windowsAppCodexInFlight;
  const probe = (async () => {
    const found = (await queryRegisteredWindowsAppCodex()) || (await scanWindowsAppsDirectoryCodex());
    windowsAppCodexCache = { checkedAt: Date.now(), value: found, hasValue: true };
    return found;
  })();
  windowsAppCodexInFlight = probe;
  try {
    return await probe;
  } finally {
    if (windowsAppCodexInFlight === probe) windowsAppCodexInFlight = null;
  }
}


async function findPathCodex() {
  const windows = process.platform === "win32";
  const searchPath = process.env.PATH ?? "";
  const dirs = searchPath.split(path.delimiter);
  if (windows) dirs.unshift(process.cwd());
  const extensions = windows ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = path.resolve(dir.replace(/^"(.*)"$/, "$1"), "codex" + extension);
      if (!(await isRegularFile(candidate))) continue;
      if (!windows) {
        try {
          await fs.promises.access(candidate, fs.constants.X_OK);
        } catch {
          continue;
        }
      }
      return candidate;
    }
  }
}

async function launchSpec(command, args, executable, hint) {
  let identity;
  let file;
  if (executable) {
    try {
      const actualPath = await fs.promises.realpath(executable);
      // A symlink or junction must not expand the set of trusted hint paths.
      if (hint && path.relative(executable, actualPath) !== "") return;
      const stat = await fs.promises.stat(actualPath);
      if (hint && (!stat.isFile() || stat.size !== hint.size || stat.mtimeMs !== hint.mtimeMs)) return;
      identity = [actualPath, stat.size, stat.mtimeMs];
      if (stat.isFile()) file = { executable, size: stat.size, mtimeMs: stat.mtimeMs };
    } catch {
      if (hint) return;
      identity = [path.resolve(executable)];
    }
  } else {
    identity = [process.env.PATH, process.env.PATHEXT];
  }
  const sourceKey = crypto.createHash("sha256").update(JSON.stringify([command, args, identity])).digest("hex");
  return { command, args, sourceKey, ...file };
}

function npmCodexPath() {
  const appData = process.env.APPDATA;
  return appData && path.join(appData, "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
}

async function hintedLaunchSpec(hint, args) {
  const file = hint?.executable;
  if (typeof file !== "string" || !path.isAbsolute(file) || path.resolve(file) !== file ||
      !Number.isSafeInteger(hint.size) || hint.size < 0 || !Number.isFinite(hint.mtimeMs)) return;

  // Only admit exact discovery layouts. Never use a command, args or sourceKey from turn input.
  const windows = process.platform === "win32";
  if (windows) {
    if (file === npmCodexPath()) return launchSpec(process.execPath, [file, ...args], file, hint);
    const root = process.env.ProgramW6432 || process.env.ProgramFiles;
    if (root) {
      const relative = path.relative(path.join(root, "WindowsApps"), file);
      if (/^OpenAI\.Codex_[\w.-]+\\app\\resources\\codex\.exe$/i.test(relative)) {
        return launchSpec(file, args, file, hint);
      }
    }
  }
  const name = windows ? "codex.exe" : "codex";
  const onPath = (process.env.PATH ?? "").split(path.delimiter).some((entry) => {
    const dir = entry.replace(/^"(.*)"$/, "$1");
    return path.isAbsolute(dir) && path.relative(path.join(dir, name), file) === "";
  });
  if (!onPath) return;
  if (!windows) await fs.promises.access(file, fs.constants.X_OK);
  return launchSpec(file, args, file, hint);
}

function getMemoriesPolicy(env = process.env) {
  const value = env.CODEX_FORGE_USE_MEMORIES;
  return { disabled: value !== "1", source: value === undefined ? "default" : "env" };
}

async function resolveCodexLaunchSpec({ hint } = {}) {
  const args = ["app-server", "--stdio"];
  if (getMemoriesPolicy().disabled) args.push("--disable", "memories");
  const override = process.env.CODEX_BINARY_PATH;
  if (override) {
    const executable = path.resolve(override);
    return launchSpec(executable, args, executable);
  }
  if (hint) {
    const spec = await hintedLaunchSpec(hint, args).catch(() => undefined);
    if (spec) return spec;
  }
  const winApp = await findLatestWindowsAppCodex();
  if (winApp) return launchSpec(winApp, args, winApp);
  if (process.platform === "win32") {
    const codexJs = npmCodexPath();
    if (codexJs && (await isRegularFile(codexJs))) {
      return launchSpec(process.execPath, [codexJs, ...args], codexJs);
    }
    const file = await findPathCodex();
    if (file && path.extname(file).toLowerCase() === ".exe") return launchSpec(file, args, file);
    return launchSpec("cmd.exe", ["/d", "/s", "/c", "codex " + args.join(" ")], file);
  }
  const file = await findPathCodex();
  return launchSpec(file || "codex", args, file);
}

async function probeCodexLaunchHint() {
  const { executable, size, mtimeMs, sourceKey } = await resolveCodexLaunchSpec();
  if (executable) return { executable, size, mtimeMs, sourceKey, resolvedAt: Date.now() };
}

function waitForChildExit(child) {
  if (!child.pid || child.exitCode != null || child.signalCode != null) return;
  return new Promise((resolve) => {
    const timer = setTimeout(finish, 1000);
    function finish() {
      clearTimeout(timer);
      child.off("exit", finish);
      resolve();
    }
    child.once("exit", finish);
  });
}

function updateTurnResponse(job, items) {
  const { text, responseKind } = finalizeTurnOutput(job._turnOutput, items, job._turnStreamText);
  job.lastResponse = sliceTailSurrogateSafe(text, MAX_STORED_RESPONSE_CHARS);
  if (responseKind === "empty") delete job.responseKind;
  else job.responseKind = responseKind;
}

function describeThreadItem(item, phase) {
  if (!item || typeof item !== "object") return null;
  const t = item.type || "item";
  if (t === "agentMessage") {
    const txt = item.text || "";
    return phase === "completed" && txt ? { type: "agent", text: txt.slice(0, 300) } : null;
  }
  if (t === "reasoning") {
    const summary = Array.isArray(item.summary) ? item.summary.join(" ") : item.summary || "";
    return summary ? { type: "think", text: summary.slice(0, 300) } : null;
  }
  if (t === "commandExecution") {
    const cmd = Array.isArray(item.command) ? item.command.join(" ") : item.command || "";
    const itemId = typeof item.id === "string" ? item.id : undefined;
    if (phase === "started") return { type: "cmd", itemId, text: `$ ${cmd.slice(0, 72)}${cmd.length > 72 ? "…" : ""}` };
    const code = item.exitCode ?? item.exit_code;
    const outcome = code == null ? item.status || phase : `exit=${code}`;
    const dur = Number.isFinite(item.durationMs) ? `, ${item.durationMs} ms` : "";
    return { type: "cmd", itemId, text: `[${outcome}${dur}] $ ${cmd.slice(0, 950)}` };
  }
  if (t === "fileChange") {
    const changes = Array.isArray(item.changes)
      ? item.changes.map((c) => {
          const file = c.path || c.file;
          const kind = c.kind?.type;
          const movePath = c.kind?.movePath;
          return file && `${kind ? `${kind} ` : ""}${file}${movePath ? ` → ${movePath}` : ""}`;
        }).filter(Boolean).join(", ")
      : "";
    return { type: "patch", text: `${item.status || phase}: ${changes || "file changes"}` };
  }
  if (t === "mcpToolCall" || t === "dynamicToolCall" || t === "collabAgentToolCall") {
    const name = [item.server || item.namespace, item.tool].filter(Boolean).join("/") || t;
    const duration = Number.isFinite(item.durationMs) ? ` (${item.durationMs} ms)` : "";
    const keys = item.arguments && typeof item.arguments === "object" && !Array.isArray(item.arguments)
      ? Object.keys(item.arguments).slice(0, 12).join(", ")
      : "";
    const detail = item.error?.message || (item.success === false ? "failed" : "");
    return {
      type: "tool",
      text: `${item.status || phase}: ${name}${duration}${keys ? ` [args: ${keys}]` : ""}${detail ? ` — ${detail}` : ""}`,
    };
  }
  if (t === "webSearch") {
    return { type: "search", text: item.query || "web search" };
  }
  if (t === "plan") {
    return { type: "plan", text: item.text || "updating plan" };
  }
  if (t === "userMessage") return null;
  return { type: t, text: `${phase} ${t}` };
}

function threadConfig(job, { pluginRoot, dataDir }) {
  const board = job.enableBoard && job.sessionId
    ? {
        enabled: true,
        default_tools_approval_mode: "approve",
        tools: {
          board_read: { approval_mode: "approve" },
          board_post: { approval_mode: "approve" },
          board_pin: { approval_mode: "approve" },
        },
        command: process.execPath,
        args: [
          path.join(pluginRoot, "scripts", "board-mcp.mjs"),
          "--data-dir", dataDir, "--session-id", job.sessionId,
          "--agent-name", job.agentName, "--job-id", job.jobId,
        ],
      }
    : { enabled: false, command: process.execPath, args: [] };
  const config = { model_reasoning_effort: job.reasoningEffort, mcp_servers: { forge_board: board } };
  if (getMemoriesPolicy().disabled) config.memories = { use_memories: false, generate_memories: false };
  return config;
}

function threadDeveloperInstructions(job) {
  if (!job.enableBoard || !job.sessionId) return job.developerInstructions;
  const instructions = `Your role in this conversation is ${JSON.stringify(job.agentName)}. Use forge_board MCP tools board_read, board_post, and board_pin to read shared contracts, pin decisions, and post contract, handoff, question, blocker, or review messages. Use role names as targets and address urgent requests to overseer.`;
  return [job.developerInstructions, instructions].filter(Boolean).join("\n\n");
}

function sandboxPolicyFor(sandbox, cwd) {
  if (sandbox === "danger-full-access") return { type: "dangerFullAccess" };
  if (sandbox === "read-only") return { type: "readOnly", networkAccess: false };
  return { type: "workspaceWrite", writableRoots: [cwd], networkAccess: false };
}

// Reapply the subdirectory ceiling on resume, even for records written by older runners.
function workspaceSandbox(job) {
  if (job.worktreePath && (job.worktreeSubdir || job.executionCwd) && job.sandbox === "danger-full-access") {
    return "workspace-write";
  }
  return job.sandbox;
}

function buildSandboxPolicy(job, context) {
  return sandboxPolicyFor(workspaceSandbox(job), resolveJobWorkspace(job, context).cwd);
}

function directoryIdentity(dir) {
  if (!dir) return;
  const stat = fs.statSync(dir, { bigint: true, throwIfNoEntry: false });
  if (stat) return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
}

function authorizeTurn(job, context) {
  const sandbox = job.sandbox;
  const initial = resolveJobWorkspace(job, context);
  // A managed checkout still has to belong to this job after connecting,
  // even when a read-only ceiling removes the need for writable roots.
  if (sandbox === "read-only" && !job.worktreePath) return () => initial.cwd;
  const cwdId = directoryIdentity(initial.cwd);
  const rootId = directoryIdentity(initial.allowedRoot);
  return function verifiedCwd() {
    // A ceiling downgrade can reduce privileges, never change the authorized paths.
    const current = resolveJobWorkspace({ ...job, sandbox }, context);
    if (!samePath(current.cwd, initial.cwd) || directoryIdentity(current.cwd) !== cwdId ||
        (current.allowedRoot !== initial.allowedRoot && !samePath(current.allowedRoot, initial.allowedRoot)) ||
        directoryIdentity(current.allowedRoot) !== rootId) {
      throw new Error("任务 cwd 或授权工作区在执行期间已变化，请重新派发任务。");
    }
    return current.cwd;
  };
}

const TURN_EVENT_METHODS = new Set([
  "thread/tokenUsage/updated", "model/rerouted", "thread/compacted",
  "item/started", "item/completed", "item/agentMessage/delta", "item/reasoning/summaryTextDelta",
  "turn/diff/updated", "turn/completed", "error",
]);

function parseModelServiceTierEntries(entries, { allowObjects = true } = {}) {
  const seen = new Set();
  const tiers = [];
  for (const entry of entries) {
    const rawId = allowObjects && entry && typeof entry === "object" ? entry.id : entry;
    const parsedId = SERVICE_TIER_SCHEMA.safeParse(rawId);
    if (!parsedId.success) continue;
    const normalized = normalizeServiceTier(parsedId.data);
    if (!normalized || normalized === "default") continue;
    const canonical = canonicalServiceTierAlias(normalized);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    const rawName = allowObjects && typeof entry?.name === "string" ? entry.name.trim() : "";
    const rawDescription = allowObjects && typeof entry?.description === "string" ? entry.description.trim() : "";
    tiers.push({
      id: normalized,
      name: (rawName || formatServiceTierLabel(normalized)).slice(0, 64),
      description: rawDescription.slice(0, 240),
    });
  }
  return tiers;
}

function parseModelServiceTiers(model) {
  const rawTiers = model.serviceTiers ?? model.service_tiers;
  const rawSpeedTiers = model.additionalSpeedTiers ?? model.additional_speed_tiers;
  const hasTiers = Array.isArray(rawTiers);
  const hasSpeedTiers = Array.isArray(rawSpeedTiers);
  if (!hasTiers && !hasSpeedTiers) return undefined;
  const primary = hasTiers ? parseModelServiceTierEntries(rawTiers, { allowObjects: true }) : [];
  if (primary.length > 0) return primary;
  if (hasSpeedTiers) {
    const fallback = parseModelServiceTierEntries(rawSpeedTiers, { allowObjects: false });
    if (fallback.length > 0) return fallback;
  }
  return [];
}

function parseListedModels(result) {
  const list = result?.data || result?.models || (Array.isArray(result) ? result : []);
  if (!Array.isArray(list)) return [];
  return list.flatMap((model) => {
    const id = model?.id || model?.slug || model?.model;
    if (typeof id !== "string" || !id.trim()) return [];
    const displayName = model.displayName || model.display_name || id;
    const efforts = model.supportedReasoningEfforts || model.supported_reasoning_levels;
    const serviceTiers = parseModelServiceTiers(model);
    const defaultServiceTier = normalizeServiceTier(model.defaultServiceTier ?? model.default_service_tier) || undefined;
    return [{
      id: id.trim(),
      displayName: (typeof displayName === "string" && displayName.trim()) || id.trim(),
      efforts: Array.isArray(efforts) ? efforts.flatMap((effort) => {
        const parsed = EFFORT_SCHEMA.safeParse(effort?.reasoningEffort ?? effort?.effort ?? effort);
        return parsed.success ? [parsed.data] : [];
      }) : [],
      ...(serviceTiers !== undefined ? { serviceTiers } : {}),
      ...(defaultServiceTier ? { defaultServiceTier } : {}),
    }];
  });
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function rateLimitsUnsupported(error) {
  if (error?.code === -32601) return true;
  const message = errorMessage(error);
  if (/\b(?:method not found|unknown method|unsupported method|unrecognized method|rate limits? (?:is |are )?(?:unsupported|not supported))\b/i.test(message)) return true;
  if (/\b(?:chatgpt auth(?:entication)? required|authentication required to read rate limits?)\b/i.test(message)) return true;
  const accountMode = /\b(?:plan|subscription|api[ -]?key|chatgpt)\b/i;
  const unsupported = /\b(?:unsupported|not supported|only (?:available|supported)|requires? chatgpt)\b/i;
  return accountMode.test(message) && unsupported.test(message);
}

// In Codex app-server protocol (Option<Option<ServiceTier>> across v0.128-v0.174+),
// omitting `serviceTier` inherits the config/thread default, while `serviceTier: null`
// explicitly selects standard speed without breaking older enum parsers that reject "default".
function encodeRpcServiceTier(tier) {
  if (!tier) return undefined;
  return tier === "default" ? null : tier;
}

function readRpcServiceTier(result) {
  if (result == null || !(Object.hasOwn(result, "serviceTier") || Object.hasOwn(result, "service_tier"))) {
    return "";
  }
  const tier = result.serviceTier ?? result.service_tier;
  return tier == null || (typeof tier === "string" && !tier.trim()) ? "default" : normalizeServiceTier(tier);
}

function stripTomlComment(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlStringValue(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : null;
    } catch {
      return null;
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return null;
}

function parseTomlSectionKey(headerBody) {
  const parts = [];
  let i = 0;
  const s = headerBody.trim();
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    if (s[i] === '"' || s[i] === "'") {
      const q = s[i++];
      let token = "";
      let escaped = false;
      let closed = false;
      while (i < s.length) {
        const ch = s[i++];
        if (q === '"' && escaped) {
          token += ch;
          escaped = false;
        } else if (q === '"' && ch === "\\") {
          escaped = true;
        } else if (ch === q) {
          closed = true;
          break;
        } else {
          token += ch;
        }
      }
      if (!closed) return null;
      parts.push(token);
    } else {
      const start = i;
      while (i < s.length && s[i] !== "." && !/\s/.test(s[i])) i++;
      if (i === start) return null;
      parts.push(s.slice(start, i));
    }
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i < s.length) {
      if (s[i] !== ".") return null;
      i++;
    }
  }
  return parts;
}

function parseTomlConfigServiceTier(text) {
  let section = [];
  let topTier;
  let activeProfile = "";
  const profileTiers = new Map();
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith("[")) {
      if (line.startsWith("[[") && line.endsWith("]]")) {
        section = parseTomlSectionKey(line.slice(2, -2)) ?? ["__invalid__"];
      } else if (line.endsWith("]")) {
        section = parseTomlSectionKey(line.slice(1, -1)) ?? ["__invalid__"];
      }
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = parseTomlStringValue(line.slice(eq + 1));
    if (value === null) continue;
    if (section.length === 0) {
      if (key === "service_tier") topTier = value;
      else if (key === "profile") activeProfile = value.trim();
    } else if (section.length === 2 && section[0] === "profiles" && key === "service_tier") {
      profileTiers.set(section[1], value);
    }
  }
  const effective = activeProfile && profileTiers.has(activeProfile) ? profileTiers.get(activeProfile) : topTier;
  return normalizeServiceTier(effective);
}

let localConfigServiceTierCache = null;

function readLocalConfigServiceTier({ codexHome, env = process.env } = {}) {
  const baseDir = codexHome || (typeof env.CODEX_HOME === "string" && env.CODEX_HOME.trim()) || path.join(os.homedir(), ".codex");
  const configPath = path.join(baseDir, "config.toml");
  try {
    const stat = fs.statSync(configPath);
    if (!stat.isFile() || stat.size > 1024 * 1024) return null;
    if (
      localConfigServiceTierCache &&
      localConfigServiceTierCache.configPath === configPath &&
      localConfigServiceTierCache.mtimeMs === stat.mtimeMs &&
      localConfigServiceTierCache.size === stat.size
    ) {
      return localConfigServiceTierCache.tier;
    }
    const tier = parseTomlConfigServiceTier(fs.readFileSync(configPath, "utf8"));
    localConfigServiceTierCache = { configPath, mtimeMs: stat.mtimeMs, size: stat.size, tier };
    return tier;
  } catch (error) {
    if (error?.code === "ENOENT") {
      localConfigServiceTierCache = null;
      return "";
    }
    return null;
  }
}

class CodexAppServerClient {
  constructor({
    version = "0.0.0", pluginRoot = DEFAULT_PLUGIN_ROOT, dataDir,
    onEvent, onProgress, onModelsDiscovered, onRateLimits = null, onFinalize, turnErrorGraceMs = 12_000,
  } = {}) {
    this.version = version;
    this.pluginRoot = pluginRoot;
    this.dataDir = path.resolve(dataDir || defaultDataDir(pluginRoot));
    this.onEvent = onEvent;
    this.onProgress = onProgress;
    this.onModelsDiscovered = onModelsDiscovered;
    this.onRateLimits = onRateLimits;
    this.onFinalize = onFinalize;
    this.turnErrorGraceMs = turnErrorGraceMs;
    this.turnCompleted = false;
    this.conn = null;
    this.generation = 0;
    this.state = "idle";
    this.userAgent = undefined;
    this.sourceKey = undefined;
    this.lastError = undefined;
    this.connectPromise = null;
    this.terminatingChildren = new Map();
    this.activeJob = null;
    this.stderrTail = [];
    this.interrupt = null;
    this.models = structuredClone(DEFAULT_MODEL_PRESETS);
  }

  resolveLaunchSpec(options) {
    return resolveCodexLaunchSpec(options);
  }

  async ensureConnected({ discoverModels = true, launchSpec } = {}) {
    if (this.conn && !this.conn.closed && this.state === "ready") return this.conn;
    if (this.connectPromise) return this.connectPromise;

    const gen = ++this.generation;
    const promise = this.connect(gen, discoverModels, launchSpec);
    this.connectPromise = promise;
    try {
      return await promise;
    } catch (error) {
      if (this.connectPromise === promise && this.generation === gen) {
        if (this.conn?.gen === gen) this.failProcess(this.conn, error);
        this.state = "error";
        this.lastError = errorMessage(error);
      }
      throw error;
    } finally {
      if (this.connectPromise === promise) this.connectPromise = null;
    }
  }

  async connect(gen, discoverModels, launchSpec) {
    this.state = "starting";
    this.lastError = undefined;
    const spec = launchSpec ?? await this.resolveLaunchSpec();
    if (this.generation !== gen) throw new Error("连接在启动期间已被替换或停止");
    const child = spawn(spec.command, spec.args, {
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const conn = {
      gen,
      child,
      sourceKey: spec.sourceKey,
      closed: false,
      nextId: 1,
      pending: new Map(),
      turnWaiters: new Map(),
      startingTurns: new Map(),
      resumedThreads: new Set(),
      stdoutBuf: "",
      stderrTail: [],
    };
    this.conn = conn;
    this.stderrTail = conn.stderrTail;

    // Decode across chunk boundaries, including split CJK characters.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdin.on("error", (err) => {
      if (this.conn !== conn || conn.closed) return;
      this.failProcess(conn, new Error("codex app-server stdin 错误: " + err.message));
    });
    child.stdin.on("close", () => {
      if (this.conn !== conn || conn.closed || child.exitCode !== null || child.signalCode !== null) return;
      this.failProcess(conn, new Error("codex app-server stdin 已关闭"));
    });
    child.stdout.on("error", (err) => {
      if (this.conn === conn && !conn.closed) this.failProcess(conn, err);
    });
    child.stderr.on("error", (err) => {
      if (this.conn === conn && !conn.closed) this.failProcess(conn, err);
    });
    child.stdout.on("data", (chunk) => {
      if (this.conn === conn && !conn.closed) this.handleStdout(conn, chunk);
    });
    const onStdoutEnd = () => {
      if (this.conn !== conn || conn.closed) return;
      // A final JSON object can arrive without its trailing newline.
      if (conn.stdoutBuf) this.handleStdout(conn, "\n");
      if (!conn.closed) this.failProcess(conn, new Error("codex app-server stdout 已关闭 (EOF)"));
    };
    child.stdout.once("end", onStdoutEnd);
    child.stdout.once("close", onStdoutEnd);
    // A credential may straddle stream chunks. Keep the unfinished line intact for redaction.
    child.stderr.on("data", (chunk) => {
      const partial = conn.stderrTail.pop() ?? "";
      const lines = (partial + chunk).split(/\r?\n/);
      conn.stderrTail.push(...lines.slice(-16).map((line) => line.slice(0, 4096)));
      if (conn.stderrTail.length > 16) conn.stderrTail.splice(0, conn.stderrTail.length - 16);
    });
    child.on("error", (err) => {
      if (!conn.closed) this.failProcess(conn, new Error("启动 codex app-server 失败: " + err.message));
    });
    child.on("exit", (code, signal) => {
      if (conn.closed) return;
      const error = new Error("codex app-server 已退出 (code=" + code + ", signal=" + signal + ")");
      // Wait for stdout to drain so a final turn/completed line sent before exit is still handled.
      const finish = () => {
        if (conn.closed) return;
        this.closeConnection(conn, error, code !== 0);
        void this.terminateChild(child);
      };
      const drainDeadline = setTimeout(finish, 250);
      child.once("close", () => {
        clearTimeout(drainDeadline);
        finish();
      });
    });

    const initRes = await this.sendRequestOn(conn, "initialize", {
      clientInfo: { name: "codex-forge", version: this.version },
      capabilities: {},
    }, 15_000);
    if (this.conn !== conn || conn.closed) throw new Error("连接在初始化期间已被替换或停止");
    conn.userAgent = initRes?.userAgent;
    this.userAgent = conn.userAgent;
    this.sourceKey = conn.sourceKey;
    this.sendNotificationOn(conn, "initialized", {});
    this.state = "ready";

    if (discoverModels) this.refreshModelsOn(conn).catch(() => {});
    return conn;
  }

  async refreshModelsOn(conn, timeoutMs = 15_000) {
    const result = await this.sendRequestOn(conn, "model/list", {}, timeoutMs);
    const models = parseListedModels(result);
    if (!models.length) return this.models;
    if (this.conn === conn && !conn.closed) {
      this.models = models;
      await this.onModelsDiscovered?.(models, conn.sourceKey, conn.userAgent);
    }
    return models;
  }

  closeConnection(conn, error, isErrorState) {
    if (conn.closed) return;
    conn.closed = true;
    conn.resumedThreads.clear();
    conn.startingTurns.clear();
    for (const entry of conn.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    conn.pending.clear();
    for (const waiter of conn.turnWaiters.values()) waiter({ error });
    conn.turnWaiters.clear();

    if (this.conn === conn) {
      this.conn = null;
      this.state = isErrorState ? "error" : "idle";
      if (isErrorState) this.lastError = errorMessage(error);
    }
  }

  failProcess(conn, error) {
    this.closeConnection(conn, error, true);
    void this.terminateChild(conn.child);
  }

  terminateChild(child) {
    const existing = this.terminatingChildren.get(child);
    if (existing) return existing.promise;
    let done;
    const promise = new Promise((resolve) => { done = resolve; });
    const termination = { promise };
    this.terminatingChildren.set(child, termination);
    termination.cancelGrace = killProcessTree(child, async () => {
      await waitForChildExit(child);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      this.terminatingChildren.delete(child);
      done();
    }, { detachedGroup: process.platform !== "win32" });
    return promise;
  }

  dispose(reason = "Stopped by user", synchronous = false) {
    const conn = this.conn;
    this.conn = null;
    this.connectPromise = null;
    this.generation += 1;
    this.state = "idle";
    this.lastError = undefined;
    if (conn) this.closeConnection(conn, new Error(reason), false);

    if (synchronous) {
      const children = new Set(this.terminatingChildren.keys());
      if (conn) children.add(conn.child);
      for (const child of children) {
        this.terminatingChildren.get(child)?.cancelGrace?.();
        killProcessTreeSync(child, { detachedGroup: process.platform !== "win32" });
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }
      return;
    }
    if (conn) void this.terminateChild(conn.child);
    return Promise.all([...this.terminatingChildren.values()].map(({ promise }) => promise)).then(() => undefined);
  }

  async probeModels({ timeoutMs = 15_000 } = {}) {
    if (this.activeJob || this.conn || this.connectPromise) throw new Error("Model probing requires an idle client.");
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("Invalid model probe timeout.");
    const { models, modelsError, userAgent, sourceKey } = await this.probeMetadata({ timeoutMs });
    if (modelsError) throw modelsError;
    return { models, userAgent, sourceKey };
  }

  async probeMetadata({ timeoutMs = 15_000, quotaTimeoutMs = 12_000, includeModels = true, includeQuota = true } = {}) {
    if (this.activeJob || this.conn || this.connectPromise) throw new Error("Metadata probing requires an idle client.");
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(quotaTimeoutMs) || quotaTimeoutMs <= 0) {
      throw new RangeError("Invalid metadata probe timeout.");
    }
    let timer;
    try {
      let conn;
      try {
        const connectBudget = includeModels ? timeoutMs : Math.min(timeoutMs, quotaTimeoutMs);
        conn = await Promise.race([
          this.ensureConnected({ discoverModels: false }),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("codex app-server metadata connection timed out")), connectBudget);
          }),
        ]);
      } catch (error) {
        return {
          models: undefined, modelsError: error, rateLimitsRaw: undefined, rateLimitsError: error,
          rateLimitsUnsupported: false, userAgent: undefined, sourceKey: undefined,
        };
      } finally {
        clearTimeout(timer);
      }

      const [models, rateLimits] = await Promise.allSettled([
        includeModels ? this.refreshModelsOn(conn, timeoutMs) : undefined,
        includeQuota
          ? this.sendRequestOn(conn, "account/rateLimits/read", {}, Math.min(timeoutMs, quotaTimeoutMs))
          : undefined,
      ]);
      return {
        models: models.value,
        modelsError: models.reason,
        rateLimitsRaw: rateLimits.value,
        rateLimitsError: rateLimits.reason,
        rateLimitsUnsupported: rateLimits.status === "rejected" && rateLimitsUnsupported(rateLimits.reason),
        userAgent: conn.userAgent,
        sourceKey: conn.sourceKey,
      };
    } finally {
      await this.dispose();
    }
  }

  emitEvent(conn, job, type, text, { immediate = false, preview = false, itemId, completed } = {}) {
    if (preview) {
      const previous = job.livePreview?.type === type ? job.livePreview.text : "";
      job.updatedAt = new Date().toISOString();
      job.livePreview = { type, text: sliceTailSurrogateSafe(previous + text, 1200), ts: job.updatedAt };
    } else {
      addJobEvent(job, type, text, { itemId, completed });
    }
    // Progress writes may be throttled by the runner. Fail the live turn on an actual write error.
    const onFailure = (error) => {
      if (conn && !conn.closed) this.failProcess(conn, error);
    };
    try {
      if (!preview) Promise.resolve(this.onEvent?.(job, type, text)).catch(onFailure);
      Promise.resolve(this.onProgress?.(job, { immediate })).catch(onFailure);
    } catch (error) {
      onFailure(error);
    }
  }

  handleStdout(conn, chunk) {
    conn.stdoutBuf += chunk;
    const lines = conn.stdoutBuf.split(/\r?\n/);
    conn.stdoutBuf = lines.pop() ?? "";
    if (Buffer.byteLength(conn.stdoutBuf, "utf8") > MAX_LINE_BYTES ||
        lines.some((line) => Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES)) {
      this.failProcess(conn, new Error("codex app-server 输出单行超过 4 MiB 上限"));
      return;
    }
    for (const line of lines) {
      if (conn.closed) break;
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        continue;
      }

      if (!msg || typeof msg !== "object") continue;
      if (msg.id !== undefined && !msg.method) {
        const entry = conn.pending.get(msg.id);
        if (entry) {
          clearTimeout(entry.timer);
          conn.pending.delete(msg.id);
          if (msg.error) {
            const error = new Error(msg.error.message || JSON.stringify(msg.error));
            error.code = msg.error.code;
            entry.reject(error);
          } else {
            try {
              entry.resolve(entry.onResult ? entry.onResult(msg.result) : msg.result);
            } catch (err) {
              entry.reject(err);
            }
          }
        }
        continue;
      }

      if (msg.id !== undefined && msg.method) {
        this.handleServerRequest(conn, msg);
        continue;
      }

      if (typeof msg.method === "string") {
        try {
          this.handleNotification(conn, msg.method, msg.params || {}, Buffer.byteLength(line, "utf8"));
        } catch (error) {
          this.failProcess(conn, error);
        }
      }
    }
  }

  handleServerRequest(conn, msg) {
    try {
      if (msg.method === "item/permissions/requestApproval" || msg.method.toLowerCase().includes("permissions")) {
        this.sendRawOn(conn, { jsonrpc: "2.0", id: msg.id, result: { permissions: {} } });
      } else if (msg.method.toLowerCase().includes("approval")) {
        this.sendRawOn(conn, { jsonrpc: "2.0", id: msg.id, result: { decision: "decline" } });
      } else {
        this.sendRawOn(conn, {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
        });
      }
    } catch {
      // Ignore write failures
    }
  }

  handleNotification(conn, method, params, bytes = 0) {
    if (method === "account/rateLimits/updated") {
      try {
        Promise.resolve(this.onRateLimits?.(params)).catch(() => {});
      } catch {
        // Quota telemetry must not affect the connection or a turn.
      }
      return;
    }
    if (!TURN_EVENT_METHODS.has(method)) return;
    const threadId = params.threadId || params.thread?.id;
    const turnId = params.turnId || params.turn?.id;
    const job = this.activeJob;
    const matchesTurn = job?.activeTurnId && (!threadId || job.threadId === threadId) &&
      (turnId ? job.activeTurnId === turnId : Boolean(threadId));
    if (!matchesTurn) {
      const starting = conn.startingTurns.get(threadId);
      if (starting) {
        if (method === "turn/completed") {
          if (turnId && starting.completions.size < 4) starting.completions.set(turnId, params);
        } else if (starting.bytes + bytes <= MAX_LINE_BYTES && starting.events.length < MAX_EVENTS_PER_JOB) {
          starting.events.push({ method, params });
          starting.bytes += bytes;
        }
      }
      return;
    }
    if (job.status !== "running") return;
    const key = JSON.stringify([job.threadId, job.activeTurnId]);
    const waiter = conn.turnWaiters.get(key);
    if (!waiter) return;

    if (method === "thread/tokenUsage/updated") {
      const usage = sanitizeTokenUsage(params.tokenUsage);
      if (usage) {
        job.tokenUsage = usage;
        Promise.resolve(this.onProgress?.(job)).catch((error) => this.failProcess(conn, error));
      }
      return;
    }
    if (method === "model/rerouted") {
      job.reroutedModel = sanitizeReroutedModel(params);
      const { fromModel, toModel, reason } = job.reroutedModel;
      this.emitEvent(conn, job, "reroute", fromModel + " → " + toModel + " · " + reason);
      return;
    }
    if (method === "thread/compacted") {
      job.compactionCount = Math.min(Number.MAX_SAFE_INTEGER, (job.compactionCount ?? 0) + 1);
      this.emitEvent(conn, job, "compact", "上下文已压缩");
      return;
    }
    if (method === "item/agentMessage/delta") {
      const delta = params.delta;
      if (typeof delta === "string" && delta) {
        job._turnStreamText = sliceTailSurrogateSafe((job._turnStreamText || "") + delta, MAX_STORED_RESPONSE_CHARS);
        if (!job._turnOutput?.messages.size) {
          job.lastResponse = job._turnStreamText;
          job.responseKind = "partial";
        }
        this.emitEvent(conn, job, "delta", delta, { preview: true });
      }
      return;
    }
    if (method === "item/reasoning/summaryTextDelta") {
      if (typeof params.delta === "string" && params.delta) {
        this.emitEvent(conn, job, "think", params.delta, { preview: true });
      }
      return;
    }
    if (method === "item/started" || method === "item/completed") {
      const item = params.item;
      const completed = method === "item/completed";
      if (completed && recordAgentMessageItem(job._turnOutput ??= createTurnOutputCollector(), item)) {
        updateTurnResponse(job);
      }
      const desc = describeThreadItem(item, completed ? "completed" : "started");
      if (desc) this.emitEvent(conn, job, desc.type, desc.text, { itemId: desc.itemId, completed });
      return;
    }
    if (method === "turn/diff/updated") {
      if (typeof params.diff === "string") {
        job.diffText = truncateDiffText(params.diff);
        this.emitEvent(conn, job, "patch", "工作区 diff 已更新");
      }
      return;
    }
    if (method === "error") {
      const message = params.error?.message || JSON.stringify(params.error || params);
      if (params.willRetry) {
        this.emitEvent(conn, job, "retry", "重试中: " + message);
      } else {
        // A thread can outlive many turns. Thread-only diagnostics must
        // never start a timer or supply another turn's failure reason.
        if (params.turnId === job.activeTurnId) job._turnError = message;
        if (params.turnId === job.activeTurnId && params.willRetry === false && !waiter.errorTimer) {
          waiter.errorTimer = setTimeout(() => {
            if (conn.turnWaiters.get(key) === waiter) waiter({ error: new Error(message) });
          }, this.turnErrorGraceMs);
        }
        this.emitEvent(conn, job, "error", message);
      }
      return;
    }
    if (method === "turn/completed" && params.turn?.id === job.activeTurnId) {
      this.turnCompleted = true;
      waiter({ turn: params.turn });
    }
  }

  sendRawOn(conn, obj) {
    if (!conn || conn.closed || !conn.child || conn.child.killed || !conn.child.stdin.writable) {
      throw new Error("codex app-server 进程未运行");
    }
    conn.child.stdin.write(`${JSON.stringify(obj)}\n`, (err) => {
      if (err && this.conn === conn && !conn.closed) {
        this.failProcess(conn, new Error(`写入 codex app-server 失败: ${err.message}`));
      }
    });
  }

  sendNotificationOn(conn, method, params) {
    try {
      this.sendRawOn(conn, { jsonrpc: "2.0", method, params });
    } catch {
      // Ignore
    }
  }

  sendRequestOn(conn, method, params, timeoutMs = 30_000, onResult) {
    const id = conn.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (conn.pending.has(id)) {
          conn.pending.delete(id);
          reject(new Error(`RPC ${method} 超时 (${Math.round(timeoutMs / 1000)}s)`));
        }
      }, timeoutMs);

      conn.pending.set(id, { resolve, reject, timer, onResult });
      try {
        this.sendRawOn(conn, { jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        conn.pending.delete(id);
        reject(err);
      }
    });
  }

  async applySandboxCeiling(job) {
    this.store ??= createJobStore({
      dataDir: this.dataDir,
      instanceId: "inst_" + process.pid + "_" + crypto.randomBytes(8).toString("hex"),
    });
    const { sandbox } = this.store.enforceSandbox(workspaceSandbox(job));
    if (sandbox === job.sandbox) return;
    job.sandbox = sandbox;
    const text = "侧边栏安全锁已降级为 " + sandbox;
    addJobEvent(job, "sandbox", text);
    await this.onEvent?.(job, "sandbox", text);
    await this.onProgress?.(job, { immediate: true });
  }

  async readEffectiveConfigServiceTier(conn, cwd) {
    try {
      const res = await this.sendRequestOn(conn, "config/read", cwd ? { cwd } : {}, 5_000);
      const cfg = res?.config;
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return undefined;
      // An empty tier means config loaded without an explicit speed selection.
      return normalizeServiceTier(Object.hasOwn(cfg, "service_tier") ? cfg.service_tier : cfg.serviceTier);
    } catch {
      return undefined;
    }
  }

  recordResolvedServiceTier(conn, job, requestedTier, resolvedTier) {
    const previousTier = job.resolvedServiceTier;
    if (resolvedTier) {
      job.resolvedServiceTier = resolvedTier;
      if (requestedTier && !isSameServiceTier(requestedTier, resolvedTier)) {
        this.emitEvent(
          conn,
          job,
          "tier",
          `请求的 ${formatServiceTierLabel(requestedTier)} 未生效，Codex 实际使用 ${formatServiceTierLabel(resolvedTier)} (${resolvedTier})`
        );
      }
    } else {
      delete job.resolvedServiceTier;
    }
    return job.resolvedServiceTier !== previousTier;
  }

  async executeTurn(job, prompt, turnOptions = {}) {
    if (job.cancelRequested) return;
    // Pin the turn's authorization and directory identities before the first await.
    const verifiedCwd = authorizeTurn(job, {
      pluginRoot: this.pluginRoot, dataDir: this.dataDir, persistedRoot: turnOptions.allowedRoot,
    });
    if (job.phase !== "connect") {
      job.phase = "connect";
      await this.onProgress?.(job, { immediate: true });
    }
    if (job.cancelRequested) return;
    const { discoverModels = true, launchSpec } = turnOptions;
    const conn = await this.ensureConnected({ discoverModels, launchSpec });
    this.stderrTail = conn.stderrTail ?? [];
    if (job.cancelRequested) return;
    await this.applySandboxCeiling(job);
    if (job.cancelRequested) return;

    const hasTurnOverride = turnOptions.hasTurnServiceTierOverride ?? (job.turnServiceTier !== undefined);
    const explicitRequestedTier =
      turnOptions.serviceTierMode === "inherit"
        ? ""
        : normalizeServiceTier(
            turnOptions.serviceTier !== undefined
              ? turnOptions.serviceTier
              : (hasTurnOverride ? job.turnServiceTier : job.serviceTier)
          );
    const explicitBaselineTier = hasTurnOverride ? normalizeServiceTier(job.serviceTier) : explicitRequestedTier;
    let baselineTier = explicitBaselineTier;
    let turnOnlyTier = hasTurnOverride ? explicitRequestedTier : "";
    if (job.threadId && (!baselineTier || (hasTurnOverride && !turnOnlyTier))) {
      const configTier = await this.readEffectiveConfigServiceTier(conn, verifiedCwd());
      if (job.cancelRequested) return;
      if (!baselineTier) {
        baselineTier = configTier ?? "";
      } else if (configTier !== undefined) {
        // A one-off auto/inherit uses standard speed when config has no tier.
        turnOnlyTier = configTier || "default";
      }
    }

    let returnedTier = "";
    const threadRpcTier = encodeRpcServiceTier(baselineTier);
    if (!conn.resumedThreads.has(job.threadId)) {
      const threadId = job.threadId;
      const params = {
        cwd: verifiedCwd(),
        model: job.model,
        ...(threadRpcTier !== undefined ? { serviceTier: threadRpcTier } : {}),
        sandbox: job.sandbox,
        approvalPolicy: "never",
        config: threadConfig(job, this),
        developerInstructions: threadDeveloperInstructions(job),
        ...(threadId ? { threadId } : {}),
      };
      let result;
      if (threadId) {
        try {
          result = await this.sendRequestOn(conn, "thread/resume", { ...params, excludeTurns: true });
        } catch (error) {
          const unsupported = /excludeTurns|unknown field|unrecognized (field|param|argument|option)|invalid params/i;
          if (error.code !== -32602 && !unsupported.test(error.message)) throw error;
          if (job.cancelRequested) return;
          await this.applySandboxCeiling(job);
          if (job.cancelRequested) return;
          result = await this.sendRequestOn(conn, "thread/resume", { ...params, cwd: verifiedCwd(), sandbox: job.sandbox });
        }
      } else {
        result = await this.sendRequestOn(conn, "thread/start", params);
        if (!result?.thread?.id) throw new Error("codex app-server 未返回 thread.id");
        job.threadId = result.thread.id;
      }
      returnedTier = readRpcServiceTier(result);
      const tierChanged = this.recordResolvedServiceTier(
        conn, job, explicitBaselineTier, turnOnlyTier ? "" : returnedTier
      );
      conn.resumedThreads.add(job.threadId);
      if (!threadId || tierChanged) await this.onProgress?.(job, { immediate: true });
    }

    if (job.cancelRequested) return;
    await this.applySandboxCeiling(job);
    if (job.cancelRequested) return;

    const cwd = verifiedCwd();
    const turnRpcTier = encodeRpcServiceTier(baselineTier && (returnedTier || baselineTier));
    job._turnError = undefined;
    const starting = { events: [], bytes: 0, completions: new Map() };
    conn.startingTurns.set(job.threadId, starting);
    try {
      const turnDone = await this.sendRequestOn(conn, "turn/start", {
        threadId: job.threadId,
        input: buildTurnInputItems(prompt, turnOptions.images),
        model: job.model,
        effort: job.reasoningEffort,
        ...(turnRpcTier !== undefined ? { serviceTier: turnRpcTier } : {}),
        ...(turnOnlyTier ? { serviceTierForTurn: canonicalServiceTierAlias(turnOnlyTier) } : {}),
        cwd,
        approvalPolicy: "never",
        sandboxPolicy: sandboxPolicyFor(job.sandbox, cwd),
      }, 30_000, (result) => {
        const turnId = result?.turn?.id;
        if (!turnId) throw new Error("codex app-server 未返回 turn.id");
        if (turnOnlyTier) {
          // The thread reply describes the baseline. A scoped turn may omit its resolved tier.
          const resolvedTier = readRpcServiceTier(result.turn) || readRpcServiceTier(result);
          this.recordResolvedServiceTier(conn, job, turnOnlyTier, resolvedTier);
        }
        job.activeTurnId = turnId;
        job.phase = "running";
        const key = JSON.stringify([job.threadId, turnId]);
        const promise = new Promise((resolve) => {
          const settle = (outcome) => {
            clearTimeout(settle.errorTimer);
            conn.turnWaiters.delete(key);
            resolve(outcome);
          };
          conn.turnWaiters.set(key, settle);
        });
        conn.startingTurns.delete(job.threadId);
        for (const { method, params } of starting.events) this.handleNotification(conn, method, params);
        const completed = starting.completions.get(turnId);
        if (completed) this.handleNotification(conn, "turn/completed", completed);
        return { promise };
      });

      if (job.cancelRequested) void this.sendInterruptOn(conn, job);
      await this.onProgress?.(job, { immediate: true });
      const outcome = await turnDone.promise;
      if (outcome.error) throw outcome.error;
      return outcome.turn;
    } finally {
      if (conn.startingTurns.get(job.threadId) === starting) conn.startingTurns.delete(job.threadId);
      if (job.activeTurnId) {
        const key = JSON.stringify([job.threadId, job.activeTurnId]);
        clearTimeout(conn.turnWaiters.get(key)?.errorTimer);
        conn.turnWaiters.delete(key);
      }
    }
  }

  async runSingleTurn(job, prompt, turnOptions = {}) {
    if (job.status !== "running") return job;
    if (this.activeJob) throw new Error("This Codex app-server client is already running a turn.");
    this.activeJob = job;
    this.turnCompleted = false;
    this.stderrTail.length = 0;
    this.interrupt = null;
    job._turnStreamText = "";
    job._turnOutput = createTurnOutputCollector();
    try {
      let status;
      let error;
      let eventType;
      let eventText;
      let turn;
      try {
        turn = await this.executeTurn(job, prompt, turnOptions);
      } catch (failure) {
        if (this.conn && !this.conn.closed) this.failProcess(this.conn, failure);
        error = errorMessage(failure);
      }

      updateTurnResponse(job, turn?.items);
      // Freeze the Git snapshot before publishing terminal status.
      job.phase = "snapshot";
      await this.onProgress?.(job, { immediate: true });
      const git = job.sandbox === "read-only"
        ? readOnlyGitSnapshot()
        : await collectGitInfo(job.cwd, job.worktreeBase, {
            workspaceKind: job.worktreePath ? "worktree" : "direct",
          }).catch(() => null);
      if (git) Object.assign(job, git);

      if (turn?.status === "completed") {
        if (job.cancelRequested) addJobEvent(job, "abort", "中止请求未能在本轮完成前生效");
        status = "completed";
        eventType = "done";
        eventText = job.whipCount > 0 ? "第 " + job.whipCount + " 鞭返工完成，等待复查" : "任务执行完成，等待验收";
      } else if (turn?.status === "interrupted" || (!turn && job.cancelRequested)) {
        status = "aborted";
        eventType = "abort";
        error = job.cancelReason || turn?.error?.message || (turn ? "任务已被中止" : "任务在启动前已被中止");
      } else {
        status = "failed";
        eventType = "error";
        error ||= turn?.error?.message || (turn?.error && JSON.stringify(turn.error)) ||
          job._turnError || "Turn ended with status=" + turn?.status;
      }

      eventText ??= error;
      finishJobRecord(job, status, error, eventType, eventText, {
        durationMs: turn?.durationMs, stderrTail: this.stderrTail,
      });
      try {
        await this.onEvent?.(job, eventType, eventText);
      } finally {
        await this.onFinalize?.(job, status, error, eventType, eventText);
      }
      return job;
    } finally {
      this.activeJob = null;
      this.turnCompleted = false;
      this.interrupt = null;
    }
  }

  sendInterruptOn(conn, job) {
    const turnId = job.activeTurnId;
    if (!conn || conn.closed || !job.threadId || !turnId ||
        !conn.turnWaiters.has(JSON.stringify([job.threadId, turnId]))) {
      return { ok: true, message: "已标记取消意图 (" + job.jobId + ")，将在启动阶段或拿到 turnId 后立即中止" };
    }
    if (this.interrupt?.turnId === turnId) return this.interrupt.result;
    const entry = { turnId };
    this.interrupt = entry;
    entry.result = this.sendRequestOn(conn, "turn/interrupt", { threadId: job.threadId, turnId }, 10_000)
      .then(() => ({ ok: true, message: "已向 Codex 发送中断指令 (" + job.jobId + ")，等待当前轮次收尾" }))
      .catch((error) => {
        if (this.interrupt === entry) this.interrupt = null;
        const message = "中断请求失败: " + errorMessage(error);
        if (job.status === "running") this.emitEvent(conn, job, "error", message);
        return { ok: false, message };
      });
    return entry.result;
  }

  async requestInterrupt(job, reason = "Cancelled by user") {
    if (!job || job.status !== "running" || (job === this.activeJob && this.turnCompleted)) {
      return { ok: true, message: "任务 " + (job?.jobId || "") + " 当前未在运行" };
    }
    if (this.activeJob && this.activeJob !== job) {
      return { ok: false, message: "任务 " + job.jobId + " 由另一 Codex Runner 运行" };
    }
    if (!job.cancelRequested) {
      job.cancelRequested = true;
      job.cancelReason = reason;
      this.emitEvent(this.conn, job, "abort", "正在请求中止: " + reason, { immediate: true });
    }
    return this.sendInterruptOn(this.conn, job);
  }

  abortActiveJobs(reason) {
    return this.requestInterrupt(this.activeJob, reason);
  }
}

export { redactDiagnostics } from "./job-store.mjs";
export {
  gitEnvironment, runGit, worktreeGit, prepareWorktree, effectiveExecutionCwd, workspaceSandbox, parsePorcelainZ, collectGitInfo, resolveJobWorkspace,
  parseAppxVersion, compareAppxVersions, isRegularFile, pickNewestCodexBinary,
  queryRegisteredWindowsAppCodex, scanWindowsAppsDirectoryCodex, findLatestWindowsAppCodex,
  resolveCodexLaunchSpec, probeCodexLaunchHint, getMemoriesPolicy,
  killProcessTree, killProcessTreeSync, describeThreadItem, threadConfig, threadDeveloperInstructions, buildSandboxPolicy,
  parseListedModels, parseTomlConfigServiceTier, readLocalConfigServiceTier, CodexAppServerClient, truncateDiffText, sliceTailSurrogateSafe,
};
