import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { transform } from "esbuild";

// Keep the helper tests runnable on Node 20, as in ui-diff.test.mjs.
const source = await readFile(new URL("../src/ui/phase2-helpers.ts", import.meta.url), "utf8");
const { code } = await transform(source, {
  sourcefile: "codex-forge/src/ui/phase2-helpers.ts", loader: "ts", format: "esm",
});
const {
  matchesEventFilter, matchesBoardFilter, summarizeBoardBadge,
  shouldCollapsePin, needsWorktreeCleanupBadge, formatIdleElapsed, turnElapsed, formatTokenUsage,
} = await import("data:text/javascript," + encodeURIComponent(code));

test("event filters group search with tools and abort/retry with errors", () => {
  const types = ["cmd", "tool", "search", "patch", "error", "abort", "retry", "unknown", ""];
  const matching = (filter) => types.filter((type) => matchesEventFilter(type, filter));
  assert.deepEqual(matching("all"), types);
  assert.deepEqual(matching("cmd"), ["cmd"]);
  assert.deepEqual(matching("tool"), ["tool", "search"]);
  assert.deepEqual(matching("patch"), ["patch"]);
  assert.deepEqual(matching("error"), ["error", "abort", "retry"]);
});

test("board filters isolate questions and blockers, contracts, and handoffs", () => {
  const types = ["note", "question", "review", "blocker", "contract", "handoff", "unknown", ""];
  const matching = (filter) => types.filter((type) => matchesBoardFilter(type, filter));
  assert.deepEqual(matching("all"), types);
  assert.deepEqual(matching("alert"), ["question", "blocker"]);
  assert.deepEqual(matching("contract"), ["contract"]);
  assert.deepEqual(matching("handoff"), ["handoff"]);
});

test("board badge omits absent counts for unbound, empty, and single-section boards", () => {
  const empty = { text: "协作黑板", pinCount: 0, messageCount: 0, alertCount: 0 };
  assert.deepEqual(summarizeBoardBadge(null), empty);
  assert.deepEqual(summarizeBoardBadge({ pins: [], messages: [] }), empty);
  assert.deepEqual(summarizeBoardBadge({ pins: [{}], messages: [] }), {
    ...empty, text: "协作黑板 (1 pin)", pinCount: 1,
  });
  assert.deepEqual(summarizeBoardBadge({ pins: [], messages: [{ type: "note" }] }), {
    ...empty, text: "协作黑板 (1)", messageCount: 1,
  });
});

test("board badge counts all messages but only question and blocker alerts", () => {
  const messages = ["question", "contract", "blocker", "question", "unknown"].map((type) => ({ type }));
  assert.deepEqual(summarizeBoardBadge({ pins: [{}, {}], messages }), {
    text: "协作黑板 (2 pin · 5)", pinCount: 2, messageCount: 5, alertCount: 3,
  });
});

test("pins collapse only beyond 260 characters or six lines with LF or CRLF", () => {
  assert.equal(shouldCollapsePin(""), false);
  assert.equal(shouldCollapsePin("契".repeat(260)), false);
  assert.equal(shouldCollapsePin("契".repeat(261)), true);
  for (const newline of ["\n", "\r\n"]) {
    const six = Array(6).fill("a").join(newline);
    assert.equal(shouldCollapsePin(six), false);
    assert.equal(shouldCollapsePin(six + newline + "b"), true);
  }
});

test("worktree warnings respect running status and explicit deletion eligibility", () => {
  const worktree = { worktreePath: "wt", workspace: { kind: "worktree" } };
  assert.equal(needsWorktreeCleanupBadge({ ...worktree, status: "running", canDelete: false }), false);
  assert.equal(needsWorktreeCleanupBadge({ ...worktree, status: "completed", canDelete: true }), false);
  assert.equal(needsWorktreeCleanupBadge({ status: "failed", canDelete: false }), true);
});

test("worktree warnings fall back to path or workspace kind for older jobs", () => {
  assert.equal(needsWorktreeCleanupBadge({ status: "completed", worktreePath: "wt" }), true);
  assert.equal(needsWorktreeCleanupBadge({ status: "aborted", workspace: { kind: "worktree" } }), true);
  assert.equal(needsWorktreeCleanupBadge({ status: "running", worktreePath: "wt" }), false);
  assert.equal(needsWorktreeCleanupBadge({ status: "completed" }), false);
  for (const kind of ["cleaned", "direct"]) {
    assert.equal(needsWorktreeCleanupBadge({ status: "failed", worktreePath: "", workspace: { kind } }), false);
  }
});

test("idle elapsed floors seconds, changes units at a minute and clamps future or invalid times", () => {
  const start = "2026-01-01T00:00:00.000Z";
  const elapsed = (ms) => formatIdleElapsed(start, Date.parse(start) + ms);
  assert.equal(elapsed(-1000), "0s");
  assert.equal(elapsed(999), "0s");
  assert.equal(elapsed(59999), "59s");
  assert.equal(elapsed(60000), "1m 0s");
  assert.equal(elapsed(125999), "2m 5s");
  assert.equal(elapsed(3600000), "60m 0s");
  assert.equal(formatIdleElapsed("invalid", 0), "0s");
  assert.equal(formatIdleElapsed("", 0), "0s");
});

test("turn time accepts a terminal zero, rejects invalid durations and never runs a finished clock", () => {
  const job = {
    status: "completed", whipCount: 1, startedAt: "2026-01-01T01:00:00Z",
    turnStartedAt: "2026-01-01T03:00:00Z", finishedAt: "2026-01-01T03:01:02Z",
  };
  const now = Date.parse(job.turnStartedAt) + 23000;
  const read = patch => turnElapsed({ ...job, ...patch }, now);
  assert.equal(read({ turnDurationMs: 0 }).duration, "0s");
  assert.equal(read({ turnDurationMs: 500 }).duration, "1s");
  for (const value of [-5, NaN, Infinity, null, "7", undefined]) {
    assert.equal(read({ turnDurationMs: value }).duration, "1m2s");
  }
  assert.match(read({}).title, /121m2s/);
  assert.equal(read({ status: "running", turnDurationMs: 999 }).duration, "23s");
  assert.equal(read({ status: "running", turnStartedAt: "2026-01-02T03:00:00Z" }).duration, "0s");
  assert.equal(read({ finishedAt: undefined }).duration, "—");
  assert.deepEqual(read({ whipCount: 0, turnStartedAt: undefined }), { duration: "121m2s", title: "" });
});

test("usage omits missing rates and shows real zero counts without inventing percentages", () => {
  assert.equal(formatTokenUsage(), "");
  assert.equal(formatTokenUsage({ total: { totalTokens: 0 }, last: { totalTokens: 0 },
    cacheHitRate: null, contextUsageRatio: null }), "Token 0 · 最近 0");
  assert.equal(formatTokenUsage({ cacheHitRate: 0.654, contextUsageRatio: 0 }), "缓存 65% · 上下文 0%");
});
