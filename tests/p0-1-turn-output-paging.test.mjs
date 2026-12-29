import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CodexAppServerClient } from "../src/codex-runtime.mjs";
import { createJobStore, sanitizeJob, summarizeJob } from "../src/job-store.mjs";
import {
  createTurnOutputCollector, finalizeTurnOutput, formatModelResponseSlice, recordAgentMessageItem,
} from "../src/turn-output.mjs";

function message(id, phase, text) {
  return { type: "agentMessage", id, phase, text };
}

async function runTurn(live, items, delta = "") {
  const client = new CodexAppServerClient();
  const job = sanitizeJob({ jobId: "job", threadId: "thread", status: "running", sandbox: "read-only", serviceTier: "priority" });
  const conn = { resumedThreads: new Set(["thread"]), startingTurns: new Map(), turnWaiters: new Map() };
  client.ensureConnected = async () => conn;
  client.applySandboxCeiling = async () => {};
  let beforeCompletion;
  client.sendRequestOn = async (_, method, params, timeout, onResult) => {
    assert.equal(method, "turn/start");
    const pending = onResult({ turn: { id: "turn" } });
    const ids = { threadId: params.threadId, turnId: "turn" };
    for (const item of live) client.handleNotification(conn, "item/completed", { ...ids, item });
    if (delta) client.handleNotification(conn, "item/agentMessage/delta", { ...ids, delta });
    beforeCompletion = [job.lastResponse, job.responseKind];
    client.handleNotification(conn, "turn/completed", { ...ids, turn: { id: "turn", status: "completed", items } });
    return pending;
  };
  await client.runSingleTurn(job, "prompt");
  assert.equal(job.status, "completed", job.error);
  return { job, beforeCompletion };
}

test("live and completed turn messages share a final-only selection even after late deltas", async () => {
  const commentary = message("log", "commentary", "x".repeat(16_001));
  const final = message("answer", "final_answer", "conclusion");
  const items = [commentary, message("legacy", null, "legacy"), final];
  const { job, beforeCompletion } = await runTurn(items, items, "late delta");
  assert.deepEqual(beforeCompletion, ["conclusion", "final_answer"]);
  assert.equal(job.lastResponse, "conclusion");
  assert.equal(job.responseKind, "final_answer");
  assert.equal(job.responses[0].text, "conclusion");
  assert.equal(job.responses[0].responseKind, "final_answer");
  assert.equal(summarizeJob(sanitizeJob(job)).responseKind, "final_answer");
  assert.equal(sanitizeJob(job).responses[0].responseKind, "final_answer");
  assert.equal((await runTurn([final], [commentary])).job.lastResponse, "conclusion");
  assert.equal((await runTurn([commentary], [final])).job.lastResponse, "conclusion");
});

test("duplicate IDs keep the latest non-empty text in original order across deliveries", () => {
  const output = createTurnOutputCollector();
  for (const item of [
    message("a", "final_answer", "draft"), message("b", "final_answer", "second"),
    message("a", "final_answer", "edited"), message(undefined, "final_answer", "third"),
  ]) recordAgentMessageItem(output, item);
  assert.deepEqual(finalizeTurnOutput(output, [
    message("b", "final_answer", "  "), message("a", "final_answer", "first"),
    message(undefined, "final_answer", "third"), message(undefined, "final_answer", "fourth"),
  ]), { text: "first\n\nsecond\n\nthird\n\nfourth", responseKind: "final_answer" });
});

test("legacy, partial, streamed and empty replies have distinct fallbacks", async () => {
  const comment = message("log", "commentary", "progress");
  const partial = message("p", "partial_answer", "draft");
  const legacy = [message("1", null, "old"), { type: "agentMessage", id: "2", text: "model" }];
  for (const [items, delta, text, kind] of [
    [[comment, ...legacy, partial], "", "old\n\nmodel", "unphased"],
    [[comment], "", "progress", "partial"],
    [[comment, partial], "delta", "progress\n\ndraft", "partial"],
    [[], "delta", "delta", "partial"],
    [[], "", "", undefined],
  ]) {
    const { job } = await runTurn(items, [], delta);
    assert.equal(job.lastResponse, text);
    assert.equal(job.responseKind, kind);
    assert.equal(job.responses[0].responseKind, kind);
  }
  assert.equal(finalizeTurnOutput(createTurnOutputCollector()).responseKind, "empty");
  assert.ok(!Object.hasOwn(sanitizeJob({ jobId: "old", responseKind: "invalid" }), "responseKind"));
});

test("the default preview preserves both ends and counts only omitted source characters", () => {
  const full = "a".repeat(16_000);
  assert.equal(formatModelResponseSlice(full).text, full);
  assert.equal(formatModelResponseSlice(full).truncated, false);
  const text = "a".repeat(9_999) + "😀" + "x".repeat(4_000) + "🌍" + "z".repeat(4_997) + "结论";
  const page = formatModelResponseSlice(text);
  assert.ok(page.text.startsWith("a".repeat(9_999)));
  assert.ok(page.text.endsWith("z".repeat(4_997) + "结论"));
  assert.doesNotMatch(page.text, /x|[\uD800-\uDFFF]/u);
  assert.equal(page.returnedLength, 14_998);
  assert.equal(page.omittedChars, 4_004);
  assert.equal(page.storedLength, text.length);
  assert.equal(page.nextOffset, 10_000);
  assert.ok(formatModelResponseSlice(text, { offset: page.nextOffset }).text.startsWith("😀"));
});

test("UTF-16 pages reassemble without gaps, duplicates or broken pairs", () => {
  const text = "a".repeat(99) + "😀中".repeat(6_000) + "🚀" + "z".repeat(99);
  let offset = 0;
  let result = "";
  do {
    const page = formatModelResponseSlice(text, { offset, limit: 100 });
    assert.doesNotMatch(page.text, /[\uD800-\uDFFF]/u);
    assert.equal(page.offset, offset);
    assert.equal(page.returnedLength, page.text.length);
    assert.ok(page.returnedLength > 0 && page.returnedLength <= 100);
    result += page.text;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(result, text);
  assert.equal(formatModelResponseSlice(text, { limit: 1 }).nextOffset, 99);
  assert.ok(formatModelResponseSlice(text, { limit: 20_000 }).returnedLength <= 16_000);
  assert.equal(formatModelResponseSlice(text, { offset: text.length + 10 }).text, "");
  const tail = formatModelResponseSlice(text, { offset: 0, tail: true, limit: 100 });
  assert.equal(tail.text, "z".repeat(99));
  assert.equal(tail.offset, text.length - 99);
  assert.equal(tail.nextOffset, null);
  assert.equal(formatModelResponseSlice("x".repeat(20_000), { tail: true }).offset, 5_000);
});

async function statusFixture(t, jobs) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "turn-output-"));
  const client = new Client({ name: "turn-output-test", version: "1" });
  t.after(async () => {
    await client.close();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });
  const store = createJobStore({ dataDir, instanceId: `inst_${process.pid}_output` });
  store.saveCachedModels(store.loadCachedModels());
  store.recordRateLimitsFailure({ cooldownMs: 60_000 });
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify(jobs));
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../src/server.mjs", import.meta.url)), "--data-dir", dataDir],
    env: { CODEX_FORGE_DISABLE_UPDATE_CHECK: "1" }, stderr: "pipe",
  }));
  return (args) => client.callTool({ name: "codex_status", arguments: { job_id: "job", ...args } });
}

test("codex_status pages the full current text and reads only the requested archive", async (t) => {
  const ts = new Date().toISOString();
  const text = "a".repeat(10_000) + "b".repeat(50_000) + "😀" + "c".repeat(98) + "conclusion";
  const status = await statusFixture(t, [{
    jobId: "job", status: "completed", whipCount: 3, lastResponse: text, responseKind: "final_answer",
    diffStat: "current diff",
    responses: [
      { whipCount: 0, ts, text: "original", responseKind: "unphased", status: "completed" },
      { whipCount: 1, ts, text: "draft", responseKind: "partial", status: "failed", error: "old error" },
      { whipCount: 3, ts, text: "short copy", status: "completed" },
    ],
  }]);
  const reply = async (args) => {
    const result = await status(args);
    assert.ok(!result.isError, result.content[0].text);
    return result.content[0].text;
  };
  const preview = await reply({});
  assert.match(preview, /response_kind: final_answer\nstored_length: 60110\noffset: 0\nreturned_length: 15000/);
  assert.match(preview, /truncated: true\nnext_offset: 10000\nomitted_chars: 45110\npaging_hint: codex_status/);
  assert.ok(preview.endsWith("conclusion"));
  const page = await reply({ whip_count: 3, response_offset: 60_000, response_limit: 100 });
  assert.match(page, /offset: 60000\nreturned_length: 100\ntruncated: true\nnext_offset: 60100/);
  assert.equal(page.split("=== Codex 回复 ===\n")[1], text.slice(60_000, 60_100));
  const tail = await reply({ response_tail: true, response_limit: 100 });
  assert.match(tail, /offset: 60010\nreturned_length: 100\ntruncated: true\nnext_offset: null/);
  assert.equal(tail.split("=== Codex 回复 ===\n")[1], text.slice(-100));

  const first = await reply({ whip_count: 0, response_offset: 2 });
  assert.match(first, /whip_count: 0\nresponse_kind: unphased\nstored_length: 8\noffset: 2\nreturned_length: 6/);
  assert.ok(first.endsWith("iginal"));
  assert.doesNotMatch(first, /current diff|conclusion/);
  const failed = await reply({ whip_count: 1 });
  assert.match(failed, /status: failed\nwhip_count: 1\nresponse_kind: partial/);
  assert.match(failed, /truncated: false\nnext_offset: null/);
  assert.match(failed, /error: old error[\s\S]*draft$/);
  for (const whip_count of [2, 4]) {
    const missing = await status({ whip_count });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /^TURN_UNAVAILABLE: /);
  }
  for (const args of [{ response_limit: 99 }, { response_limit: 16_001 }, { response_offset: -1 }, { whip_count: 0.5 }]) {
    assert.equal((await status(args)).isError, true);
  }
});

test("codex_status distinguishes live output from completed history on a running job", async (t) => {
  const ts = new Date().toISOString();
  const status = await statusFixture(t, [{
    jobId: "job", status: "running", whipCount: 1, ownerInstanceId: `inst_${process.pid}_runner`,
    lastResponse: "live", responseKind: "partial", responses: [{ whipCount: 0, text: "archive", ts }],
  }]);
  const history = await status({ whip_count: 0 });
  assert.ok(history.content[0].text.endsWith("archive"));
  assert.doesNotMatch(history.content[0].text, /wait-job|live/);
  const current = await status({ whip_count: 1 });
  assert.match(current.content[0].text, /status: running[\s\S]*response_kind: partial[\s\S]*部分输出:\nlive/);
});
