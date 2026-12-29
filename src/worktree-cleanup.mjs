import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { constants, lstatSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { execGit as git, prepareGit, readGitIndex } from "./git-exec.mjs";
import { samePath, verifiedWorktreeAdmin, worktreePointer } from "./worktree-identity.mjs";
import {
  acquireFileLock, canonicalPath,
  addJobEvent, containsPath, hasWorktreeUsage, isPidAlive, ownerPid, sharedWorktreeLock, worktreeInUse,
} from "./job-store.mjs";

const execFileAsync = promisify(execFile);
const JOB_ID = /^[a-zA-Z0-9_-]+$/;
const CONFIRMATION_TTL = 5 * 60_000;
const MAX_CONFIRMATIONS = 256;
const MAX_MANIFEST_ENTRIES = 50_000;
const MAX_MANIFEST_BYTES = 512n * 1024n * 1024n;
const MAX_MANIFEST_DEPTH = 128;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

const messages = {
  REMOVED: "已清理独立 Worktree",
  ORPHAN_REMOVED: "已清理孤儿 Worktree",
  ALREADY_GONE: "Worktree 目录已不存在，已解除任务关联",
  NO_WORKTREE: "该任务没有待清理的独立 Worktree",
  NOT_FOUND: "未找到任务",
  BUSY: "任务或 Worktree 正忙，请稍后重试",
  SANDBOX_DENIED: "侧边栏沙箱上限为 read-only，禁止模型强制清理 Worktree",
  STALE_CONFIRMATION: "确认已失效或任务已变化，请重新检查 Worktree",
  INVALID_LOCATION: "任务记录中的 Worktree 位置无效",
  UNSAFE_PATH: "Worktree 路径不安全或已变化，已停止清理",
  UNVERIFIED_WORKTREE: "无法验证该目录属于此任务的独立 Worktree，请手动检查",
  DIRTY: "Worktree 有未提交的改动、未跟踪或被忽略的文件，强制清理将永久丢弃这些内容",
  ORPHAN: "原仓库已不存在或不再是原 Git 工作区，强制清理将永久删除孤儿 Worktree 目录及其内容",
  GIT_LOCKED: "Git 已锁定该 Worktree，请检查锁定原因并手动解锁",
  STILL_REGISTERED: "目录已不存在，但 Git 仍保留该 Worktree 的注册信息",
  GIT_FAILED: "Git 检查或移除 Worktree 失败，请检查仓库后重试",
  ORIGIN_UNKNOWN: "无法确定原仓库状态，请检查 Git、仓库和访问权限",
  IO_FAILED: "无法检查或删除 Worktree，请检查文件占用和访问权限后重试",
  MANIFEST_LIMIT: "待确认的文件数量、大小或目录深度超出检查上限，请手动检查并清理 Worktree",
  STORE_FAILED: "任务记录写入失败，Worktree 可能已移除，请重试清理以同步记录",
  OWNER_LOST: "清理期间任务归属已变化，未更新任务记录，请刷新后检查",
};

function result({ jobId, whipCount }, code, extra = {}) {
  return {
    ok: code === "REMOVED" || code === "ORPHAN_REMOVED" || code === "ALREADY_GONE",
    code, message: messages[code], requiresForce: code === "DIRTY" || code === "ORPHAN",
    jobId, ...(whipCount !== undefined ? { whipCount } : {}), ...extra,
  };
}

function samePointer(a, b) {
  return a && b ? samePath(a, b) : a === b;
}

function validLocation(job, worktreesDir) {
  return JOB_ID.test(job.jobId) && samePath(job.worktreePath, path.join(worktreesDir, job.jobId)) &&
    typeof job.originRepoRoot === "string" && Boolean(job.originRepoRoot.trim()) && path.isAbsolute(job.originRepoRoot);
}

// Older jobs may originate in a linked checkout whose .git is a pointer
// into <common>/worktrees/<id>. This lookup only selects the lock key.
function legacyCommonDir(root) {
  const marker = path.join(root, ".git");
  let dir;
  try {
    dir = worktreePointer(root);
  } catch (error) {
    if (error.code === "ENOTDIR") return marker;
    throw error;
  }
  if (!dir) return marker;
  const parent = path.dirname(dir);
  return samePath(path.basename(parent), "worktrees") ? path.dirname(parent) : dir;
}

function lockRepository(job) {
  // Coordinate separate --data-dir instances without writing to the origin.
  const common = job.originGitCommonDir || legacyCommonDir(job.originRepoRoot);
  return sharedWorktreeLock("worktree", common);
}

export function isInWorktree(worktreePath, cwd) {
  return containsPath(worktreePath, cwd) || containsPath(canonicalPath(worktreePath), canonicalPath(cwd));
}

function directoryFingerprint(stat) {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

// Recheck physical identity after asynchronous config preparation, including a
// missing target that might have reappeared since the last registration scan.
function sameLocation(job, worktreesDir, location) {
  const parent = lstatSync(worktreesDir, { throwIfNoEntry: false });
  if (parent && !parent.isDirectory()) return false;
  if (!samePath(canonicalPath(job.worktreePath), location.path)) return false;
  const stat = lstatSync(job.worktreePath, { throwIfNoEntry: false, bigint: true });
  if (location.missing) return !stat;
  if (!stat?.isDirectory() || directoryFingerprint(stat) !== location.fingerprint) return false;
  const pointer = worktreePointer(location.path);
  return samePointer(pointer, location.gitDir) || (location.removalStarted && pointer === undefined);
}

async function lstatIfPresent(file) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  }
}

// 悬空链接和 junction 也有自己的 lstat，不能按缺失处理。
async function inspectLocation(job, worktreesDir) {
  const parent = await lstatIfPresent(worktreesDir);
  if (parent && (!parent.isDirectory() || parent.isSymbolicLink())) return null;
  const root = parent ? await fs.realpath(worktreesDir)
    : path.join(await fs.realpath(path.dirname(worktreesDir)), path.basename(worktreesDir));
  const expected = path.join(root, job.jobId);
  const stat = await lstatIfPresent(job.worktreePath);
  if (!stat) return { path: expected, fingerprint: "MISSING", missing: true };
  if (!parent || !stat.isDirectory() || stat.isSymbolicLink()) return null;
  const actual = await fs.realpath(job.worktreePath);
  if (!samePath(actual, expected)) return null;
  return { path: actual, fingerprint: directoryFingerprint(stat), missing: false };
}

// Preserve POSIX names byte-for-byte. Decoding invalid UTF-8 could select a
// different file whose name actually contains the replacement character.
function childPath(dir, name) {
  if (!Buffer.isBuffer(dir) && (!Buffer.isBuffer(name) || isUtf8(name))) return path.join(dir, name.toString());
  if (process.platform === "win32") throw new Error("Invalid Windows path");
  return Buffer.concat([Buffer.from(dir), Buffer.from("/"), Buffer.from(name)]);
}

// Git for Windows 可能递归进入 Junction。只检查链接目标，不沿链接遍历。
async function hasUnsafeLink(root, internal = new Set()) {
  const pending = [root];
  const seen = new Set();
  while (pending.length) {
    const dir = pending.pop();
    const stat = await fs.lstat(dir, { bigint: true });
    const id = `${stat.dev}:${stat.ino}`;
    if (stat.isSymbolicLink() || !stat.isDirectory() || seen.has(id)) return true;
    seen.add(id);
    const encoding = process.platform === "win32" ? "utf8" : "buffer";
    for (const entry of await fs.readdir(dir, { withFileTypes: true, encoding })) {
      if (entry.isSymbolicLink()) {
        const link = childPath(dir, entry.name);
        try {
          const target = await fs.readlink(link);
          const stat = await fs.stat(link).catch(async (error) => {
            if (error.code !== "ENOENT" || target.endsWith(path.sep) || target.endsWith("/")) throw error;
            // Windows 的 lstat 不区分悬空的文件链接和目录链接，按文件属性复核。
            if (process.platform === "win32") {
              const { stdout } = await execFileAsync(path.join(process.env.SystemRoot, "System32", "cmd.exe"),
                ["/d", "/u", "/c", "dir /b /a:-d"], { cwd: dir, encoding: "utf16le", windowsHide: true });
              if (!stdout.split("\r\n").includes(entry.name)) throw error;
            }
          });
          if (stat?.isDirectory()) {
            const actual = await fs.realpath(link);
            if (!containsPath(root, actual) || (process.platform === "win32" && containsPath(actual, dir))) return true;
            internal.add(link);
          }
        } catch { return true; }
      }
      if (entry.isDirectory()) pending.push(childPath(dir, entry.name));
    }
  }
  return false;
}

export async function probeOrigin(origin) {
  let linked = false;
  try {
    // 末尾分隔符会让 lstat 跟随软链，仅去掉根路径以外的末尾分隔符。
    const { root: prefix } = path.parse(origin);
    const entry = prefix + origin.slice(prefix.length).replace(process.platform === "win32" ? /[\\/]+$/ : /\/+$/, "");
    const stat = await lstatIfPresent(entry);
    if (!stat) return "orphaned";
    // 原仓只读探测可以跟随软链，但目标失效或无法验证时不能据此判定孤儿。
    linked = stat.isSymbolicLink();
    const target = linked ? await fs.stat(origin) : stat;
    if (!target.isDirectory()) return linked ? "unknown" : "orphaned";
    const mayBeOrphaned = !linked && !(await lstatIfPresent(path.join(origin, ".git")));
    const root = await fs.realpath(origin);
    let probe;
    try {
      probe = await prepareGit(root, ["rev-parse", "--show-toplevel"]);
      const top = (await probe()).replace(/\r?\n$/, "");
      if (!path.isAbsolute(top)) return "unknown";
      if (samePath(top, root)) return "valid";
      // 失去 .git 后，Git 仍可能向上命中父仓库。
      return mayBeOrphaned ? "orphaned" : "unknown";
    } catch (error) {
      // 仍有 .git 时，即使 Git 说不是仓库，也可能是损坏或无权访问。
      if (probe && mayBeOrphaned && error.code === 128 && !error.killed && !error.signal && !error.stdout &&
          /^fatal: not a git repository \(or any of the parent directories\): \.git\s*$/.test(error.stderr)) {
        return "orphaned";
      }
      return "unknown";
    }
  } catch (error) {
    return !linked && error.code === "ENOTDIR" ? "orphaned" : "unknown";
  }
}

async function registration(job, location) {
  const list = await git(job.originRepoRoot, ["worktree", "list", "--porcelain", "-z"]);
  for (const record of list.split("\0\0")) {
    const [first, ...fields] = record.split("\0");
    if (!first.startsWith("worktree ")) continue;
    const registeredPath = first.slice("worktree ".length);
    if (samePath(registeredPath, location.path) || samePath(registeredPath, job.worktreePath)) {
      const head = fields.find((field) => field.startsWith("HEAD "))?.slice(5) ?? "";
      const locked = fields.some((field) => field === "locked" || field.startsWith("locked "));
      return { path: registeredPath, head: /^0+$/.test(head) ? "" : head, locked, gitRoot: job.originRepoRoot };
    }
  }
  return null;
}

async function verifiedPointer(job, location, origin, entry) {
  const common = origin === "valid"
    ? (await git(job.originRepoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).replace(/\r?\n$/, "")
    : job.originGitCommonDir || path.join(job.originRepoRoot, ".git");
  return verifiedWorktreeAdmin(job.jobId, location.path, location.gitDir, common, Boolean(entry));
}

// The verified linked worktree has its own HEAD, including for an unborn
// branch. Compare bytes at launch without running Git under jobs.lock.
function readAdminHead(gitDir) {
  const file = path.join(gitDir, "HEAD");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size || stat.size > 65536) throw new SnapshotChanged();
  return readFileSync(file);
}

async function resolveHead(cwd) {
  try {
    return (await git(cwd, ["rev-parse", "--verify", "-q", "HEAD"])).trim();
  } catch (error) {
    if (error.code === 1 && !error.killed && !error.stdout && !error.stderr) return "";
    throw error;
  }
}

async function hasUnmergedHead(job, head) {
  // A recorded base can also have lost its last branch after a reset.
  // 只查本地分支，排除 git branch 输出中的 detached HEAD 伪条目。
  if (await git(job.originRepoRoot, ["for-each-ref", "--count=1", "--contains", head, "refs/heads"])) return false;
  const originHead = await resolveHead(job.originRepoRoot);
  if (!originHead) return true;
  try {
    await git(job.originRepoRoot, ["merge-base", "--is-ancestor", head, originHead]);
    return false;
  } catch (error) {
    if (error.code === 1) return true;
    throw error;
  }
}

function* nulRecords(bytes) {
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(0, start);
    if (end < 0) throw new Error("Incomplete Git record");
    yield bytes.subarray(start, end);
    start = end + 1;
  }
}

function gitPath(root, name) {
  if (name.at(-1) === 47) name = name.subarray(0, -1); // Git appends '/' to nested repositories.
  if (name.toString("latin1").split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("Invalid Git path");
  }
  const file = childPath(root, name);
  if (typeof file === "string" && !containsPath(root, file)) throw new Error("Invalid Git path");
  return file;
}

async function gitState(root) {
  const [head, status, { index, gitlinks }] = await Promise.all([
    resolveHead(root),
    git(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all",
      "--ignored=matching", "--ignore-submodules=none"], { encoding: "buffer" }).catch((error) => {
      // A failed --no-checkout may have no index. Never fall back to running
      // filters. HEAD and the stage inventory are still safe to read.
      if (error.code !== "UNSAFE_GIT_FILTER") throw error;
      return null;
    }),
    readGitIndex(root),
  ]);
  return { head, status: status ?? Buffer.alloc(0), index, gitlinks, unknownFilter: status === null };
}

async function initializedSubmodules(root, gitlinks) {
  const modules = [];
  for (const name of gitlinks) {
    const dir = gitPath(root, name);
    if ((await lstatIfPresent(dir))?.isDirectory() && await lstatIfPresent(childPath(dir, ".git"))) {
      modules.push(name);
    }
  }
  return modules;
}

async function checkWorktree(job, location, legacy, prepareClean) {
  const verified = !location.missing && location.fingerprint === job.worktreeCleanupVerifiedFingerprint;
  let origin = await probeOrigin(job.originRepoRoot);
  if (origin === "unknown") return { code: "ORIGIN_UNKNOWN" };
  // A linked parent in a different data store may already have been removed.
  // Only trust the recorded common directory if Git identifies it as such.
  const common = job.originGitCommonDir;
  if (origin === "orphaned" && common && path.isAbsolute(common) &&
      !samePath(common, path.join(job.originRepoRoot, ".git")) && await lstatIfPresent(common)) {
    const actual = (await git(common, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).replace(/\r?\n$/, "");
    if (!samePath(actual, common)) return { code: "ORIGIN_UNKNOWN" };
    job = { ...job, originRepoRoot: common };
    origin = "valid";
  }
  const entry = origin === "valid" ? await registration(job, location) : null;
  if (entry?.locked) return { code: "GIT_LOCKED" };
  if (!location.missing) {
    location.gitDir = worktreePointer(location.path);
    const trusted = location.gitDir === undefined ? verified : await verifiedPointer(job, location, origin, entry);
    if (!trusted) return { code: "UNVERIFIED_WORKTREE" };
    if (verified && (location.gitDir === undefined || (!entry && origin === "valid"))) {
      return { code: "ORPHAN", risk: "partial", entry, message: "上次清理未完成，强制清理将永久删除 Worktree 目录及其剩余内容" };
    }
  }
  if (origin === "orphaned") return { code: "ORPHAN", risk: location.missing ? "missing" : "orphan" };
  if (!entry) return { code: location.missing ? "ALREADY_GONE" : "UNVERIFIED_WORKTREE" };
  // Non-forced removal may enumerate a large submodule index. Prepare it
  // after registration verification but before the final inventory, so edits
  // during config discovery are included in the decision.
  let launch;
  if (prepareClean) {
    try {
      launch = await prepareClean(entry);
    } catch (error) {
      // Report a newly unsafe filter through the full DIRTY challenge below.
      if (error.code !== "UNSAFE_GIT_FILTER") throw error;
    }
  }
  const state = location.missing ? undefined : await gitState(location.path);
  const risks = [];
  if (state) {
    entry.head = state.head;
    state.modules = await initializedSubmodules(location.path, state.gitlinks);
  }
  if (entry.head && await hasUnmergedHead(job, entry.head)) risks.push("unmerged");
  if (state) {
    let uncommitted = false;
    let ignored = false;
    for (const row of nulRecords(state.status)) {
      if (row.length < 4 || row[2] !== 32) throw new Error("Invalid Git status record");
      if (row[0] === 33 && row[1] === 33) ignored = true; // !!
      else uncommitted = true;
    }
    if (uncommitted) risks.push("uncommitted");
    if (ignored) risks.push("ignored");
    if (state.modules.length && !legacy) risks.push("submodule");
    if (state.unknownFilter) risks.push("unknown-filter");
  }
  if (!risks.length) return { code: location.missing ? "REGISTERED_MISSING" : "CLEAN", entry, launch };
  const warnings = [];
  if (risks.includes("unmerged")) warnings.push("Worktree 存在未合并提交，强制清理将永久丢失这些提交");
  if (risks.includes("uncommitted") || risks.includes("ignored")) warnings.push(messages.DIRTY);
  if (risks.includes("submodule")) warnings.push("Worktree 含有已初始化的子模块，强制清理将删除工作树及其子模块内容");
  if (risks.includes("unknown-filter")) warnings.push("Git filter 配置导致无法安全检查改动，强制清理将永久丢弃所有改动及未合并提交");
  return { code: "DIRTY", risk: risks.join("+"), entry, state, message: warnings.join("。") };
}

class SnapshotChanged extends Error {}
class ManifestLimit extends Error {}

function checkStat(before, after) {
  if (!before && !after) return; // Tracked deletion still absent.
  if (!before || !after || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw new SnapshotChanged();
}

async function hashFile(file, stat, buffer) {
  const handle = await fs.open(file, READ_FLAGS);
  try {
    checkStat(stat, await handle.stat({ bigint: true }));
    const hash = crypto.createHash("sha256");
    let remaining = Number(stat.size);
    while (remaining) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, remaining), null);
      if (!bytesRead) throw new SnapshotChanged();
      hash.update(buffer.subarray(0, bytesRead));
      remaining -= bytesRead;
    }
    checkStat(stat, await handle.stat({ bigint: true }));
    return hash.digest();
  } finally {
    await handle.close();
  }
}

async function verifyManifestPath(root, file) {
  if (Buffer.isBuffer(file)) {
    const actual = await fs.realpath(file, { encoding: "buffer" });
    const prefix = Buffer.from(root + path.sep);
    if (!actual.subarray(0, prefix.length).equals(prefix)) throw new SnapshotChanged();
  } else if (!containsPath(root, await fs.realpath(file))) {
    throw new SnapshotChanged();
  }
}

// A directory can be a single porcelain row. Walk its contents without following
// links, including nested repository state. Orphans have no usable Git inventory.
async function dirtyDigest(location, { code, risk, entry, state }, { finalPass = false } = {}) {
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const files = [];
  const repositories = [];
  let remaining = MAX_MANIFEST_BYTES;
  let entries = 0;
  function add(value) {
    hash.update(`${value.length}:`).update(value);
  }
  function addGit(root, { head, status, index, unknownFilter }) {
    if (finalPass) repositories.push({ root, head, status, index, unknownFilter });
    add(unknownFilter ? "unknown-filter" : "status");
    remaining -= BigInt(index.length + status.length);
    if (remaining < 0n) throw new ManifestLimit();
    add(head);
    add(status);
    add(index);
  }
  async function visit(file, name, depth, allowMissing = false) {
    if (++entries > MAX_MANIFEST_ENTRIES || depth > MAX_MANIFEST_DEPTH) throw new ManifestLimit();
    add(name);
    const stat = await lstatIfPresent(file);
    if (finalPass) files.push({ file, stat });
    if (!stat) {
      if (!allowMissing) throw new SnapshotChanged();
      add("missing"); // Tracked deletion.
      return;
    }
    add(String(stat.mode));
    if (!stat.isSymbolicLink()) await verifyManifestPath(location.path, file);
    if (stat.isSymbolicLink()) {
      add(await fs.readlink(file, { encoding: "buffer" }));
    } else if (stat.isFile()) {
      remaining -= stat.size;
      if (remaining < 0n) throw new ManifestLimit();
      add(await hashFile(file, stat, buffer));
    } else if (stat.isDirectory()) {
      const marker = code === "DIRTY" && file !== location.path && await lstatIfPresent(childPath(file, ".git"));
      if (marker) {
        if (marker.isSymbolicLink() || Buffer.isBuffer(file)) throw new Error("Cannot inspect nested repository");
        addGit(file, await gitState(file));
      }
      const names = await fs.readdir(file, { encoding: "buffer" });
      if (names.length + entries > MAX_MANIFEST_ENTRIES) throw new ManifestLimit();
      add(String(names.length));
      for (const child of names.sort(Buffer.compare)) {
        if (!state?.unknownFilter && marker && marker.isDirectory() && child.toString() === ".git") continue;
        await visit(childPath(file, child), child, depth + 1);
      }
    } else {
      throw new Error("Unsupported worktree entry");
    }
    checkStat(stat, await lstatIfPresent(file));
  }

  add(risk);
  if (state) addGit(location.path, state);
  else add(entry?.head ?? "");
  if (code === "ORPHAN" || state?.unknownFilter) {
    // Bind the pointer and every path, even if status cannot be executed safely.
    add(location.gitDir ?? "");
    if (!location.missing) await visit(location.path, "", 0);
  } else if (state) {
    // A submodule or an ignored directory can be named by several porcelain
    // rows. Count and hash the subtree once, retaining raw POSIX path bytes.
    const paths = new Map();
    function include(name) {
      if (name.at(-1) === 47) name = name.subarray(0, -1);
      paths.set(name.toString("latin1"), name);
      if (paths.size > MAX_MANIFEST_ENTRIES) throw new ManifestLimit();
    }
    for (const row of nulRecords(state.status)) include(row.subarray(3));
    for (const name of state.modules) include(name);
    for (const [key, name] of paths) {
      const file = gitPath(location.path, name);
      let parent = key.lastIndexOf("/");
      while (parent > 0 && !paths.has(key.slice(0, parent))) parent = key.lastIndexOf("/", parent - 1);
      // A porcelain row itself can already be deeply nested. Only the
      // top-level inventory may describe a tracked deletion.
      if (parent < 0) await visit(file, name, key.split("/").length, true);
    }
  }
  // A later file can change earlier content, or staged data can change without
  // touching the working copy. Recheck Git first and then the entire manifest.
  for (const { root, head, status, index, unknownFilter } of repositories.reverse()) {
    const latest = await gitState(root);
    if (latest.head !== head || latest.unknownFilter !== unknownFilter ||
        !latest.status.equals(status) || !latest.index.equals(index)) throw new SnapshotChanged();
  }
  for (const { file, stat } of files) checkStat(stat, await lstatIfPresent(file));
  return hash.digest("hex");
}

function prepareRemoval(entry, force) {
  // Remove just this registration. A single --force still respects Git locks.
  return prepareGit(entry.gitRoot, ["worktree", "remove", ...(force ? ["--force"] : []), entry.path]);
}

async function removeRegistered(job, location, entry, pending, internal, unchanged) {
  // Use the same repository that supplied the final registration.
  job = { ...job, originRepoRoot: entry.gitRoot };
  try {
    await pending;
  } catch (error) {
    if (!location.missing) {
      // Git for Windows 可能先删除目标再留下内部 Junction，此时只移除已检查的链接和空目录。
      if (process.platform !== "win32" || !internal.size || await registration(job, location) || !await unchanged()) throw error;
      const dirs = new Set([location.path]);
      for (const link of internal) {
        const parent = path.dirname(link);
        if (!await lstatIfPresent(parent)) continue;
        if (!samePath(await fs.realpath(parent), parent)) throw error;
        if ((await lstatIfPresent(link))?.isSymbolicLink()) await fs.unlink(link);
        for (let dir = parent; !dirs.has(dir); dir = path.dirname(dir)) dirs.add(dir);
      }
      for (const dir of [...dirs].sort((a, b) => b.length - a.length)) await fs.rmdir(dir);
    }
    // 已缺失的目录以 Git 复查结果为准。
  }
  if (await registration(job, location)) return result(job, "STILL_REGISTERED");
  if (await lstatIfPresent(location.path)) return result(job, "GIT_FAILED");
  return result(job, "REMOVED");
}

function modelForceDenied(store, { source, force }) {
  return source === "model" && force === true && store.enforceSandbox().sandbox === "read-only";
}

async function clean(job, store, request, approved, location, checkOwnership, launchChecked, legacy) {
  const { force } = request;
  const changed = () => result(job, approved ? "STALE_CONFIRMATION" : "UNSAFE_PATH");
  const unsafeLink = () => result(job, "UNSAFE_PATH", {
    message: "Worktree 内包含指向外部目录的符号链接或 Junction，已停止清理以防误删外部文件",
  });
  if (!location || (approved && approved.fingerprint !== location.fingerprint)) return changed();

  async function unchanged() {
    const current = await inspectLocation(job, store.WORKTREES_DIR);
    if (!current || current.fingerprint !== location.fingerprint || !samePath(current.path, location.path)) return false;
    if (current.missing) return true;
    const pointer = worktreePointer(current.path);
    return samePointer(pointer, location.gitDir) || (location.removalStarted && pointer === undefined);
  }

  function matchesApproval(check, current) {
    return approved.code === check.code && approved.head === (check.entry?.head ?? "") &&
      approved.risk === check.risk && samePointer(approved.gitDir, current.gitDir ?? "");
  }

  async function describe(check, current) {
    const { code, entry, risk, message = messages[code] } = check;
    if (!current.missing && await hasUnsafeLink(current.path)) return unsafeLink();
    const digest = await dirtyDigest(current, check);
    if (approved && approved.dirtyDigest !== digest) return changed();
    Object.assign(location, { gitDir: current.gitDir, head: entry?.head ?? "", risk, dirtyDigest: digest });
    if (!force) return result(job, code, {
      risk, message: code === "ORPHAN" && current.missing
        ? "原仓库与 Worktree 目录均已不存在，确认后仅解除任务关联" : message,
      ...(code === "ORPHAN" ? { directoryMissing: current.missing } : {}),
    });
  }

  const check = await checkWorktree(job, location, legacy);
  const { code, entry, risk } = check;
  if (!entry && code !== "ORPHAN" && code !== "ALREADY_GONE") return result(job, code);
  if (approved && !matchesApproval(check, location)) return changed();
  if (code === "ALREADY_GONE") return await unchanged() ? result(job, code) : changed();
  if (code === "DIRTY" || code === "ORPHAN") {
    const challenge = await describe(check, location);
    if (challenge) return challenge;
  }
  if (!location.missing) {
    const failure = checkOwnership(job, { fingerprint: location.fingerprint });
    if (failure) return failure;
  }
  if (!await unchanged()) return changed();
  location.releaseRemoval = sharedWorktreeLock("removing", location.path);
  if (!location.releaseRemoval || hasWorktreeUsage(location.path, true)) return result(job, "BUSY");
  const conflict = checkOwnership(job, { reserve: true });
  if (conflict) return conflict;

  // Keep the removal marker and durable reservation across every asynchronous
  // operation. Finish all potentially blocking lock waits before the last scan.
  const start = (launch) => launchChecked(job, request, approved, location, launch);
  for (let attempt = 0; ; attempt++) {
    if (!await unchanged()) return changed();
    const internal = new Set();
    if (!location.missing && await hasUnsafeLink(location.path, internal)) return unsafeLink();
    const lost = checkOwnership(job);
    if (lost) return lost;
    if (!await unchanged()) return changed();

    // Always re-probe the origin and registration, even after a partial rm
    // removed .git. The saved fingerprint cannot override a restored Git lock.
    const current = { ...location };
    const prepareClean = code === "CLEAN" || code === "REGISTERED_MISSING"
      ? (registered) => prepareRemoval(registered, force) : undefined;
    const latest = await checkWorktree(attempt
      ? { ...job, worktreeCleanupVerifiedFingerprint: location.fingerprint } : job, current, legacy, prepareClean);
    if (latest.code === "GIT_LOCKED") return result(job, "GIT_LOCKED");
    if (attempt && (latest.code !== "ORPHAN" || latest.entry ||
        (current.gitDir !== undefined && !samePointer(current.gitDir, location.gitDir)))) {
      return result(job, "STALE_CONFIRMATION");
    }
    if (approved && !matchesApproval(latest, current)) return changed();
    if (latest.code !== code || latest.entry?.head !== entry?.head ||
        latest.entry?.gitRoot !== entry?.gitRoot || (latest.risk !== risk && !(attempt && !current.gitDir))) {
      // A previously clean checkout may now require confirmation. The ticket
      // must describe the new contents just as thoroughly as an initial check.
      if (!force && latest.code === "DIRTY") return describe(latest, current);
      return changed();
    }
    // Forced removal has no filter probe, but even the trusted host-config
    // read must finish before rehashing the confirmed files and index.
    const launch = code === "DIRTY" ? await prepareRemoval(latest.entry, force) : latest.launch;
    if (code === "DIRTY" || code === "ORPHAN") {
      const digest = await dirtyDigest(current, latest, { finalPass: true });
      if (approved && digest !== approved.dirtyDigest) return changed();
    }
    if ((code === "CLEAN" || code === "DIRTY") && !current.missing && current.gitDir) {
      // Reachability and dirty digest were tested against an earlier Git
      // snapshot. Bind the final raw HEAD to that same revision after all
      // slow probes so the synchronous launch gate rejects late commits.
      location.cleanHead = readAdminHead(current.gitDir);
      const raw = location.cleanHead.toString("utf8").trim();
      const resolved = await resolveHead(current.path);
      if (resolved !== latest.entry.head || (!raw.startsWith("ref:") && raw.toLowerCase() !== resolved)) {
        throw new SnapshotChanged();
      }
    }
    if (!await unchanged()) return changed();
    if (code !== "ORPHAN") {
      if (!launch) return result(job, "GIT_FAILED");
      const started = start(launch);
      if (!started.pending) return started;
      return removeRegistered(job, location, latest.entry, started.pending, internal, unchanged);
    }
    if (location.missing) return start();
    const started = start(() => fs.rm(location.path, { recursive: true, force: true, maxRetries: 0 }));
    if (!started.pending) return started;
    try {
      await started.pending;
      break;
    } catch (error) {
      if (attempt >= 5 || !["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(error.code)) throw error;
      await delay(100 * (attempt + 1));
    }
  }
  if (await lstatIfPresent(location.path)) return changed();
  if (!entry) return result(job, "ORPHAN_REMOVED");

  // A previous partial removal can leave a registered, pointerless remnant.
  const missing = { ...location, missing: true, fingerprint: "MISSING" };
  const latest = await checkWorktree(job, missing, legacy);
  if (latest.code === "GIT_LOCKED") return result(job, "GIT_LOCKED");
  if (!latest.entry || latest.entry.head !== entry.head || latest.entry.gitRoot !== entry.gitRoot) return changed();
  const launch = await prepareRemoval(latest.entry, true);
  const started = launchChecked(job, request, approved, missing, launch);
  if (!started.pending) return started;
  return removeRegistered(job, missing, latest.entry, started.pending);
}

export function canAccessAppJob(job, scope, sessionId) {
  return job.sessionId ? job.sessionId === sessionId : scope === "all";
}

function allowed(job, { source, sessionId, scope }) {
  if (source === "app") return canAccessAppJob(job, scope, sessionId);
  return source === "model" && job.sessionId === sessionId;
}

// 集合和令牌只属于当前 MCP 实例，模块导入不会创建数据目录或启动服务。
export function createWorktreeCleanup({ store, instanceId, requireModelConfirmation = false }) {
  const activeWorktreeCleanups = new Set();
  const confirmations = new Map();

  function isWorktreeCleanupBusy(job) {
    const owner = job.worktreeCleanupOwner;
    return activeWorktreeCleanups.has(job.jobId) ||
      Boolean(job.worktreeTerminationError) ||
      Boolean(job.worktreePreparing && store.isJobOwnerAlive(job)) ||
      (owner !== instanceId && isPidAlive(ownerPid(owner)));
  }

  function issue(job, request, code, { fingerprint, head, risk, gitDir, dirtyDigest }) {
    const now = Date.now();
    for (const [key, ticket] of confirmations) {
      if (ticket.expires > now && confirmations.size < MAX_CONFIRMATIONS) break;
      confirmations.delete(key);
    }
    const token = crypto.randomBytes(24).toString("hex");
    confirmations.set(token, {
      jobId: job.jobId, jobSessionId: job.sessionId, sessionId: job.sessionId ? request.sessionId : "", scope: request.scope,
      source: request.source, whipCount: job.whipCount, origin: job.originRepoRoot,
      code, fingerprint, head, risk, dirtyDigest, gitDir: gitDir ?? "", expires: now + CONFIRMATION_TTL,
    });
    return token;
  }

  function consume(job, request) {
    const ticket = confirmations.get(request.confirmation);
    if (!ticket) return;
    confirmations.delete(request.confirmation);
    if (ticket.source === request.source && ticket.jobId === job.jobId && ticket.jobSessionId === job.sessionId &&
        ticket.origin === job.originRepoRoot && ticket.sessionId === (job.sessionId ? request.sessionId : "") &&
        ticket.scope === request.scope && ticket.whipCount === job.whipCount &&
        ticket.expires > Date.now()) return ticket;
  }

  function claimFailure(job, jobs, target, reserved) {
    if (target?.worktreeCleanupOwner !== instanceId || target.worktreePath !== job.worktreePath ||
        (reserved && !target.worktreeCleanupRemoving)) return result(job, "OWNER_LOST");
    if (target.whipCount !== job.whipCount || target.sessionId !== job.sessionId ||
        target.originRepoRoot !== job.originRepoRoot || target.originGitCommonDir !== job.originGitCommonDir ||
        target.worktreeBase !== job.worktreeBase) return result(job, "STALE_CONFIRMATION");
    if (target.worktreeTerminationError || worktreeInUse(jobs, target)) return result(job, "BUSY");
  }

  function checkOwnership(job, { fingerprint, reserve } = {}) {
    let failure;
    try {
      store.updateJobs((jobs) => {
        const target = jobs.find((j) => j.jobId === job.jobId);
        failure = claimFailure(job, jobs, target, !fingerprint && !reserve);
        if (failure) return;
        if (fingerprint) target.worktreeCleanupVerifiedFingerprint = fingerprint;
        else if (reserve) target.worktreeCleanupRemoving = true;
        else return;
        return [];
      });
    } catch (error) {
      return result(job, error.code === "EBUSY" ? "BUSY" : "STORE_FAILED");
    }
    return failure;
  }

  // This gate must stay synchronous. All Git configuration and slow scans
  // finish first. Never wait for another lock or the process while holding it.
  function launchChecked(job, request, approved, location, launch) {
    let releaseJobs, releaseSettings;
    try {
      try {
        releaseJobs = acquireFileLock(store.JOBS_LOCK, instanceId);
        if (!releaseJobs) return result(job, "BUSY");
        const modelForce = request.source === "model" && request.force === true;
        if (modelForce) {
          releaseSettings = acquireFileLock(store.SETTINGS_LOCK, instanceId);
          if (!releaseSettings) return result(job, "BUSY");
        }
        const jobs = store.loadJobsStrict({ allowMissing: false });
        const target = jobs.find((j) => j.jobId === job.jobId);
        const failure = claimFailure(job, jobs, target, true);
        if (failure) return failure;
        if (modelForce && store.loadSettingsStrict().sandbox === "read-only") return result(job, "SANDBOX_DENIED");
      } catch {
        return result(job, "STORE_FAILED");
      }
      if (!sameLocation(job, store.WORKTREES_DIR, location)) {
        return result(job, approved ? "STALE_CONFIRMATION" : "UNSAFE_PATH");
      }
      if (approved && approved.expires <= Date.now()) return result(job, "STALE_CONFIRMATION");
      if (!launch) return result(job, "ALREADY_GONE");
      if (location.cleanHead) {
        try {
          if (!readAdminHead(location.gitDir).equals(location.cleanHead)) return result(job, "STALE_CONFIRMATION");
        } catch {
          return result(job, "STALE_CONFIRMATION");
        }
      }
      location.removalStarted = !location.missing;
      return { pending: launch() };
    } finally {
      releaseSettings?.();
      releaseJobs?.();
    }
  }

  async function keepFingerprint(job, location, hadFingerprint) {
    if (!location?.removalStarted) return hadFingerprint;
    try {
      const current = await inspectLocation(job, store.WORKTREES_DIR);
      if (!current || current.missing || current.fingerprint !== location.fingerprint) return false;
      const pointer = worktreePointer(current.path);
      if (pointer === undefined) return true;
      // .git 仍在时，只有失去注册的残留需要指纹。完好的工作树和外来指针都不保留。
      if (!pointer || !samePointer(pointer, location.gitDir) || location.risk === "orphan") return false;
      return location.risk === "partial" || !await registration(job, current);
    } catch {
      return true; // 无法确认删除进度，下次仍需重新核对目录及 .git 身份。
    }
  }

  async function finish(job, outcome, location, hadFingerprint) {
    const keep = !outcome.ok && await keepFingerprint(job, location, hadFingerprint);
    for (let attempt = 0; ; attempt++) {
      try {
        let owned = false;
        store.updateJobs((jobs) => {
          const target = jobs.find((j) => j.jobId === job.jobId);
          if (target?.worktreeCleanupOwner !== instanceId) return;
          owned = true;
          delete target.worktreeCleanupOwner;
          delete target.worktreeCleanupRemoving;
          if (!keep) delete target.worktreeCleanupVerifiedFingerprint;
          if (outcome.ok) {
            delete target.worktreePath;
            delete target.worktreeSubdir;
            delete target.executionCwd;
            target.worktreePreparing = false;
            addJobEvent(target, "worktree", outcome.message);
          }
          return [];
        });
        return owned ? outcome : result(job, "OWNER_LOST");
      } catch {
        if (attempt >= 2) return result(job, "STORE_FAILED");
        await delay(50 * (attempt + 1));
      }
    }
  }

  async function cleanupJobWorktree(request) {
    const { jobId, source, force, whipCount } = request;
    if (typeof jobId !== "string" || !JOB_ID.test(jobId)) return result({ jobId }, "INVALID_LOCATION");
    // Only the original in-process API has no confirmation protocol. The MCP
    // server and App always use the confirmable submodule and force paths.
    const legacy = source === "model" && !requireModelConfirmation &&
      whipCount === undefined && request.confirmation === undefined;
    let job;
    let releaseRepo;
    let location;
    let approved;
    let rejection = result({ jobId }, "NOT_FOUND");
    try {
      // 只有当前调用成功认领后，finally 才有权移除进程内标记。
      try {
        store.updateJobs((jobs) => {
          const target = jobs.find((j) => j.jobId === jobId);
          if (!target || !allowed(target, request)) return;
          if (force === true) approved = consume(target, request);
          if (modelForceDenied(store, request)) {
            rejection = result(target, "SANDBOX_DENIED");
            return;
          }
          const needsTicket = force === true && !legacy;
          const checkWhip = source === "app" || needsTicket || whipCount !== undefined;
          if ((checkWhip && whipCount !== target.whipCount) || (needsTicket && !approved)) {
            rejection = result(target, "STALE_CONFIRMATION");
            return;
          }
          if (target.status === "running" || isWorktreeCleanupBusy(target)) {
            rejection = result(target, "BUSY", { message: target.worktreeTerminationError || messages.BUSY });
            return;
          }
          if (!target.worktreePath || !validLocation(target, store.WORKTREES_DIR)) {
            rejection = result(target, !target.worktreePath ? "NO_WORKTREE" : "INVALID_LOCATION");
            return;
          }
          if (worktreeInUse(jobs, target) || hasWorktreeUsage(target.worktreePath)) {
            rejection = result(target, "BUSY", { message: "有运行中任务或尚未清理的子工作树正在使用该目录" });
            return;
          }
          // Never wait for a repo while holding jobs.lock. A concurrent
          // cleanup may need jobs.lock to finish and release that repository.
          releaseRepo = lockRepository(target);
          if (!releaseRepo) {
            rejection = result(target, "BUSY");
            return;
          }
          target.worktreeCleanupOwner = instanceId;
          delete target.worktreeCleanupRemoving;
          job = target;
          activeWorktreeCleanups.add(jobId);
          return [];
        });
      } catch (error) {
        if (error?.code === "STORE_CORRUPT") return result({ jobId }, "STORE_FAILED", { message: error.message });
        return result({ jobId }, "STORE_FAILED");
      }
      if (!job) return rejection;

      const hadFingerprint = Boolean(job.worktreeCleanupVerifiedFingerprint);
      let outcome;
      try {
        location = await inspectLocation(job, store.WORKTREES_DIR);
        outcome = await clean(job, store, request, approved, location, checkOwnership, launchChecked, legacy);
      } catch (error) {
        if (error instanceof SnapshotChanged ||
            (approved && !error.cmd && ["ENOENT", "ENOTDIR", "EISDIR", "ELOOP"].includes(error.code))) {
          outcome = result(job, "STALE_CONFIRMATION");
        } else if (error instanceof ManifestLimit) {
          outcome = result(job, "MANIFEST_LIMIT");
        } else {
          outcome = result(job, error.cmd ? "GIT_FAILED" : "IO_FAILED");
        }
      }
      const saved = await finish(job, outcome, location, hadFingerprint);
      if (saved.requiresForce) {
        if (!location?.dirtyDigest) return result(job, "STALE_CONFIRMATION");
        saved.confirmation = issue(job, request, saved.code, location);
      }
      return saved;
    } finally {
      location?.releaseRemoval?.();
      releaseRepo?.();
      if (job) activeWorktreeCleanups.delete(jobId);
    }
  }

  return { cleanupJobWorktree, isWorktreeCleanupBusy };
}
