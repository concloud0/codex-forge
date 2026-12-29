import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CodexAppServerClient, collectGitInfo, gitEnvironment } from "../src/codex-runtime.mjs";
import { parsePorcelainZ } from "../src/git-snapshot.mjs";
import { createJobStore, DIFF_TRUNCATION_MARKER, MAX_DIFF_CHARS, sanitizeJob } from "../src/job-store.mjs";

function tempDir(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-summary-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

function git(cwd, args, input) {
  return execFileSync("git", args, { cwd, input, encoding: "utf8", env: gitEnvironment(), windowsHide: true }).trim();
}

function repository(root) {
  const repo = path.join(root, "repo");
  git(root, ["init", "-q", "-b", "main", repo]);
  // Import a two-revision fixture so the detached checkout can differ from its base.
  git(repo, ["fast-import", "--quiet"], ["tracked", "committed"].map((file) =>
    `commit refs/heads/main\ncommitter Test <test@example.org> 1600000000 +0000\ndata 4\ntest\n` +
    `M 100644 inline ${file}\ndata 4\ntext\n\n`
  ).join(""));
  git(repo, ["read-tree", "-u", "--reset", "HEAD"]);
  return repo;
}

async function runTurn(cwd, overrides = {}) {
  const client = new CodexAppServerClient();
  client.executeTurn = async () => ({ status: "completed", items: [] });
  return client.runSingleTurn({
    jobId: "job", cwd, status: "running", sandbox: "workspace-write", whipCount: 0, ...overrides,
  }, "test");
}

async function withServer(root, jobs, run) {
  const store = createJobStore({ dataDir: path.join(root, "data"), instanceId: `inst_${process.pid}_test` });
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify(jobs));
  store.saveCachedModels(store.loadCachedModels());
  store.recordRateLimitsFailure({ cooldownMs: 60_000 });
  const client = new Client({ name: "git-summary-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, stderr: "pipe", env: { CODEX_FORGE_DISABLE_UPDATE_CHECK: "1" },
      args: [fileURLToPath(new URL("../src/server.mjs", import.meta.url)), "--data-dir", store.DATA_DIR],
    }));
    await run(async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, result.content[0].text);
      return result.structuredContent ?? result.content[0].text;
    });
  } finally {
    await client.close();
  }
}

test("read-only turns skip Git in dirty repos and explicit refresh is non-persistent", async (t) => {
  const root = tempDir(t);
  const repo = repository(root);
  fs.writeFileSync(path.join(repo, "tracked"), "changed");
  const trace = path.join(root, "git.trace");
  const previousTrace = process.env.GIT_TRACE;
  let job;
  try {
    process.env.GIT_TRACE = trace;
    job = await runTurn(repo, { sandbox: "read-only", diffStat: "old", diffText: "old" });
    assert.equal(fs.existsSync(trace), false, "read-only turn launched Git");
  } finally {
    if (previousTrace === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = previousTrace;
  }
  assert.equal(job.diffStat, "");
  assert.equal(job.diffText, "");
  assert.deepEqual(job.changedFiles, []);
  assert.deepEqual(job.gitSummary, {
    workspaceKind: "read_only", baseCommit: null, currentHead: null, trackedChanged: 0, untracked: 0,
    untrackedPreview: [], filesTruncated: false, diffTruncated: false, snapshotStatus: "skipped_read_only",
  });
  await withServer(root, [job], async (call) => {
    const args = { scope: "all", job_id: "job" };
    const live = (await call("app_get_snapshot", { ...args, refresh_git: true })).selectedJob;
    assert.equal(live.isLiveWorktreeDiff, true);
    assert.equal(live.gitSummary.trackedChanged, 1);
    assert.match(live.diffStat, /tracked/);
    assert.deepEqual((await call("app_get_snapshot", args)).selectedJob.gitSummary, job.gitSummary);
    assert.doesNotMatch(await call("codex_status", { job_id: "job" }), /git_summary/);
  });
});

test("untracked-only changes are visible in model replies even without a diff stat", async (t) => {
  const root = tempDir(t);
  const repo = repository(root);
  fs.mkdirSync(path.join(repo, "new"));
  fs.writeFileSync(path.join(repo, "new", "file name.txt"), "new");
  const job = await runTurn(repo);
  assert.equal(job.diffStat, "");
  assert.equal(job.gitSummary.snapshotStatus, "complete");
  assert.equal(job.gitSummary.workspaceKind, "direct");
  assert.equal(job.gitSummary.baseCommit, git(repo, ["rev-parse", "HEAD"]));
  assert.equal(job.gitSummary.untracked, 1);
  assert.deepEqual(job.gitSummary.untrackedPreview, ["new/file name.txt"]);
  await withServer(root, [job], async (call) => {
    const text = await call("codex_status", { job_id: "job" });
    assert.match(text, /git_summary: .*tracked_changed=0 .*untracked=1 .*new\/file name\.txt/);
  });
});

test("detached checkout includes commits in diff and counts beyond both display limits", async (t) => {
  const root = tempDir(t);
  const repo = repository(root);
  const tree = path.join(root, "tree");
  const base = git(repo, ["rev-parse", "HEAD^"]);
  git(repo, ["worktree", "add", "-q", "--detach", tree, "HEAD"]);
  fs.writeFileSync(path.join(tree, "tracked"), "x".repeat(MAX_DIFF_CHARS + 1));
  for (let i = 0; i < 85; i++) fs.writeFileSync(path.join(tree, `extra-${i}`), "");
  const job = await runTurn(tree, { worktreePath: tree, worktreeBase: base, originRepoRoot: repo });
  assert.match(job.diffStat, /committed/);
  assert.ok(job.diffText.endsWith(DIFF_TRUNCATION_MARKER));
  assert.equal(job.changedFiles.length, 80);
  assert.deepEqual(job.gitSummary, {
    workspaceKind: "worktree", baseCommit: base, currentHead: git(tree, ["rev-parse", "HEAD"]),
    trackedChanged: 1, untracked: 85, untrackedPreview: job.changedFiles.slice(1, 11).map((f) => f.path),
    filesTruncated: true, diffTruncated: true, snapshotStatus: "complete",
  });
  await withServer(root, [job], async (call) => {
    const snap = await call("app_get_snapshot", { scope: "all", job_id: "job" });
    assert.equal(snap.jobs[0].worktreeBase, base);
    assert.deepEqual(snap.selectedJob.gitSummary, job.gitSummary);
    const text = await call("codex_status", { job_id: "job" });
    assert.ok(text.includes("worktree_base: " + base));
    assert.match(text, /files_truncated=true diff_truncated=true/);
  });
});

test("porcelain counts rename/copy destinations once and previews paths past entry 80", () => {
  const raw = "R  dest\0original\0C  copy\0source\0" + " M tracked\0".repeat(78);
  assert.equal(parsePorcelainZ(raw, ".").filesTruncated, false);
  const result = parsePorcelainZ(raw + "?? late\0", ".");
  assert.equal(result.trackedChanged, 80);
  assert.equal(result.changedFiles.length, 80);
  assert.equal(result.filesTruncated, true);
  assert.deepEqual(result.untrackedPreview, ["late"]);
});

test("failed diff queries retain status, while three failed queries report unavailable", async (t) => {
  const root = tempDir(t);
  const repo = repository(root);
  fs.writeFileSync(path.join(repo, "extra"), "");
  const missing = "f".repeat(40);
  const partial = await collectGitInfo(repo, missing);
  assert.equal(partial.gitSummary.snapshotStatus, "partial");
  assert.equal(partial.gitSummary.untracked, 1);
  assert.equal(partial.changedFiles[0].path, "extra");
  await withServer(root, [{ jobId: "job", status: "completed", ...partial }], async (call) => {
    assert.match(await call("codex_status", { job_id: "job" }), /snapshot_status=partial/);
  });
  fs.writeFileSync(path.join(repo, ".git", "index"), "bad index");
  const unavailable = await collectGitInfo(repo, missing);
  assert.equal(unavailable.gitSummary.snapshotStatus, "unavailable");
  assert.equal(unavailable.gitSummary.baseCommit, missing);
  assert.deepEqual(unavailable.changedFiles, []);
  assert.equal(unavailable.diffText, "");
  assert.equal(unavailable.diffStat, "");
});

test("stored summaries bound previews, drop extra fields and reject invalid types", () => {
  const sanitize = (fields) => sanitizeJob({
    jobId: "job",
    gitSummary: {
      workspaceKind: "direct", baseCommit: null, currentHead: null, trackedChanged: 0, untracked: 20,
      untrackedPreview: [], filesTruncated: false, diffTruncated: false, snapshotStatus: "complete", ...fields,
    },
  }).gitSummary;
  const clean = sanitize({ untrackedPreview: Array(20).fill("x".repeat(1000)), extra: true });
  assert.equal(clean.untrackedPreview.length, 10);
  assert.equal(clean.untrackedPreview[0].length, 512);
  assert.equal(clean.extra, undefined);
  for (const fields of [{ untracked: -1 }, { currentHead: {} }, { filesTruncated: 1 }, { snapshotStatus: "bad" }]) {
    assert.equal(sanitize(fields), undefined);
  }
});

test("both MCP lists filter all authorized jobs before pagination and preserve session visibility", async (t) => {
  const root = tempDir(t);
  const jobs = Array.from({ length: 55 }, (_, i) => ({
    jobId: `job-${i}`, status: "completed", sessionId: "owner",
  }));
  Object.assign(jobs[0], { status: "running", worktreePath: root, ownerInstanceId: `inst_${process.pid}_test` });
  jobs[1].status = "aborted";
  Object.assign(jobs[2], { status: "failed", sessionId: "other" });
  Object.assign(jobs[53], {
    worktreePath: root, worktreeBase: "a".repeat(40),
    gitSummary: {
      workspaceKind: "worktree", baseCommit: "a".repeat(40), currentHead: "b".repeat(40),
      trackedChanged: 0, untracked: 1, untrackedPreview: ["private.txt"],
      filesTruncated: false, diffTruncated: false, snapshotStatus: "complete",
    },
  });
  await withServer(root, jobs, async (call) => {
    const all = await call("app_get_snapshot", { scope: "all" });
    assert.equal(all.filter, "all");
    assert.equal(all.filteredTotal, 55);
    assert.equal(all.jobs.length, 40);
    assert.doesNotMatch(await call("codex_status", {}), /- job-/);
    const recent = await call("codex_status", { session_id: "owner" });
    assert.match(recent, /匹配 54 条 \(filter=all\)/);
    assert.equal(recent.match(/^- job-/gm).length, 15);
    assert.doesNotMatch(recent, /job-53/);

    const filter = "needs_cleanup";
    const snap = await call("app_get_snapshot", { scope: "all", filter });
    assert.equal(snap.filter, filter);
    assert.equal(snap.filteredTotal, 1);
    assert.deepEqual(snap.counts, { session: 0, all: 55, running: 1, needsCleanup: 1, failed: 2 });
    assert.deepEqual(snap.jobs.map((job) => job.jobId), ["job-53"]);
    assert.equal(snap.selectedJob, null);
    assert.equal(snap.jobs[0].gitSummary, undefined);
    assert.equal(snap.jobs[0].worktreeBase, undefined);
    const text = await call("codex_status", { session_id: "owner", filter });
    assert.match(text, /匹配 1 条 \(filter=needs_cleanup\)/);
    assert.match(text, /- job-53 /);
    assert.doesNotMatch(text, /- job-0 /);

    const scoped = await call("app_get_snapshot", { session_id: "owner", filter: "failed" });
    assert.deepEqual(scoped.counts, { session: 54, all: 55, running: 1, needsCleanup: 1, failed: 1 });
    assert.deepEqual(scoped.jobs.map((job) => job.jobId), ["job-1"]);
    assert.match(await call("codex_status", { session_id: "other", filter }), /匹配 0 条/);
    assert.match(await call("codex_status", { session_id: "owner", filter: "running" }), /匹配 1 条 [^\n]*\n- job-0 /);
  });
});
