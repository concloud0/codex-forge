import { execGit } from "./git-exec.mjs";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MAX_DIFF_CHARS, truncateDiffText } from "./job-store.mjs";

export { gitEnvironment } from "./git-exec.mjs";

// Snapshot queries are best effort. Checkout and cleanup use the throwing Git helpers directly.
export async function runGit(cwd, args) {
  try {
    return await execGit(cwd, args, { timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
  } catch {
    return null;
  }
}

export function parsePorcelainZ(raw, repoRoot) {
  const changedFiles = [];
  const untrackedPreview = [];
  let trackedChanged = 0;
  let untracked = 0;
  const tokens = (raw ?? "").split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2).trim() || "M";
    const relPath = entry.slice(3);
    // Porcelain v1 -z puts the original path after a rename/copy destination.
    if (status.includes("R") || status.includes("C")) i++;
    if (status === "??") {
      untracked++;
      if (untrackedPreview.length < 10) untrackedPreview.push(relPath);
    } else {
      trackedChanged++;
    }
    if (changedFiles.length < 80) {
      changedFiles.push({ status, path: relPath, fileUri: pathToFileURL(path.resolve(repoRoot, relPath)).href });
    }
  }
  return {
    changedFiles, trackedChanged, untracked, untrackedPreview,
    filesTruncated: trackedChanged + untracked > changedFiles.length,
  };
}

export function readOnlyGitSnapshot() {
  return {
    diffStat: "", diffText: "", changedFiles: [],
    gitSummary: {
      workspaceKind: "read_only", baseCommit: null, currentHead: null,
      trackedChanged: 0, untracked: 0, untrackedPreview: [],
      filesTruncated: false, diffTruncated: false, snapshotStatus: "skipped_read_only",
    },
  };
}

export async function collectGitInfo(cwd, base, { workspaceKind = "direct" } = {}) {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const top = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top) return null;
  const repoRoot = top.replace(/\r?\n$/, "");
  const currentHead = (await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]))?.trim() || null;
  const baseCommit = base || currentHead || null;
  const diff = ["diff", "--no-color"];
  const revisions = baseCommit ? ["--end-of-options", baseCommit, "--"] : ["--"];
  const [statusOut, statOut, diffOut] = await Promise.all([
    runGit(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
    runGit(repoRoot, [...diff, "--stat", ...revisions]),
    runGit(repoRoot, [...diff, ...revisions]),
  ]);

  // Empty output is a successful query on a clean checkout.
  const failures = [statusOut, statOut, diffOut].filter((out) => out === null).length;
  const { changedFiles, ...counts } = parsePorcelainZ(statusOut, repoRoot);
  return {
    diffStat: (statOut ?? "").trim(),
    diffText: truncateDiffText(diffOut ?? ""),
    changedFiles,
    gitSummary: {
      workspaceKind, baseCommit, currentHead, ...counts,
      diffTruncated: (diffOut?.length ?? 0) > MAX_DIFF_CHARS,
      snapshotStatus: failures === 3 ? "unavailable" : failures ? "partial" : "complete",
    },
  };
}
