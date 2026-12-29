import fs from "node:fs";
import path from "node:path";

function foldCase(value) {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

export function samePath(a, b) {
  return typeof a === "string" && typeof b === "string" && foldCase(path.normalize(a)) === foldCase(path.normalize(b));
}

// Only a missing pointer can be replaced by a previously recorded cleanup fingerprint.
function pointer(dir, name, pattern) {
  const file = path.join(dir, name);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.size > 65536) return null;
  const value = pattern.exec(fs.readFileSync(file, "utf8"))?.[1];
  return value ? path.resolve(dir, value) : null;
}

export function worktreePointer(root) {
  return pointer(root, ".git", /^gitdir: ([^\r\n\0]+)\r?\n?$/);
}

export function verifiedWorktreeAdmin(jobId, root, gitDir, common, registered) {
  if (!gitDir || !samePath(path.dirname(gitDir), path.join(common, "worktrees"))) return false;
  // Git appends a numeric suffix when an administration name is occupied.
  const id = foldCase(path.basename(gitDir));
  if (!id.startsWith(foldCase(jobId)) || !/^\d*$/.test(id.slice(jobId.length))) return false;
  if (!registered) {
    try {
      return !fs.lstatSync(gitDir, { throwIfNoEntry: false });
    } catch (error) {
      if (error.code === "ENOTDIR") return true;
      throw error;
    }
  }
  if (!fs.lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory()) return false;
  const backlink = pointer(gitDir, "gitdir", /^([^\r\n\0]+)\r?\n?$/);
  return samePath(backlink, path.join(root, ".git"));
}
