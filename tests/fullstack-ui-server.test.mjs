import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readBoard } from "../src/board-store.mjs";
import { addJobEvent, createJobStore } from "../src/job-store.mjs";
import { offlineImageRuntime, png } from "./image-fixture.mjs";
import { mount } from "./ui-harness.mjs";

const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const serverPath = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
const instanceId = "inst_" + process.pid + "_fs";

function sidebarJob(jobId, overrides = {}) {
  const ts = "2026-01-01T00:00:00Z";
  return {
    jobId, title: jobId, threadId: "thr-" + jobId, sessionId: "sess-a", agentName: "be",
    status: "completed", whipCount: 0, startedAt: ts, updatedAt: ts, finishedAt: ts,
    model: "gpt-test", reasoningEffort: "high", sandbox: "workspace-write",
    events: [], prompts: [], responses: [], ...overrides,
  };
}

async function mountLiveStack(t, { seedJobs = [], initialSettings, memories, offlineCodex = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fullstack-ui-")));
  const dataDir = path.join(root, "control");
  const store = createJobStore({ instanceId, dataDir });
  store.saveCachedModels([
    { id: "gpt-test", displayName: "GPT Test", efforts: ["low", "high"] },
    { id: "gpt-alt", displayName: "GPT Alt", efforts: ["high"] },
  ], "fullstack");
  store.recordRateLimitsFailure({ cooldownMs: 3_600_000 });
  if (initialSettings) {
    store.updateSettingsLocked((next) => Object.assign(next, initialSettings));
  }
  if (seedJobs.length) {
    fs.writeFileSync(store.JOBS_FILE, JSON.stringify(seedJobs));
  }

  const client = new Client({ name: "fullstack-ui-test", version: "1" }, { capabilities: {} });
  const env = { ...process.env, CODEX_HOME: dataDir, CODEX_FORGE_DISABLE_UPDATE_CHECK: "1" };
  if (offlineCodex) Object.assign(env, offlineImageRuntime(root).env);
  if (memories === undefined) delete env.CODEX_FORGE_USE_MEMORIES;
  else env.CODEX_FORGE_USE_MEMORIES = memories;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, "--data-dir", dataDir],
    env,
  });
  t.after(async () => {
    await client.close();
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await client.connect(transport);
  await client.listTools();
  assert.equal(client.getServerVersion().name, "codex-forge");
  assert.equal(client.getServerVersion().version, version);

  const forwarded = [];
  let interceptTool = null;
  let inFlight = 0;
  let idleWaiters = [];
  const notifyIdle = () => {
    if (inFlight === 0) {
      const list = idleWaiters;
      idleWaiters = [];
      for (const resolve of list) resolve();
    }
  };
  async function drain() {
    for (let i = 0; i < 6; i++) {
      await flush();
      while (inFlight > 0) await new Promise((resolve) => idleWaiters.push(resolve));
      await flush();
    }
  }
  const ui = await mount(t, {
    toolHandler: async (name, args) => {
      if (name === "sendMessage" || name === "updateModelContext") return { isError: false };
      inFlight++;
      try {
        if (interceptTool) {
          const custom = await interceptTool(name, args);
          if (custom !== undefined) return custom;
        }
        forwarded.push({ name, args: structuredClone(args) });
        return await client.callTool({ name, arguments: args });
      } finally {
        inFlight--;
        notifyIdle();
      }
    },
  });
  await drain();

  // Bind UI to session "sess-a" via real open_codex_monitor tool result.
  const monitor = await client.callTool({ name: "open_codex_monitor", arguments: { session_id: "sess-a" } });
  ui.app.ontoolinput({ arguments: { session_id: "sess-a" } });
  ui.app.ontoolresult(monitor);
  await drain();

  return {
    ui, store, client, forwarded, drain, root,
    setInterceptor(fn) { interceptTool = fn; },
  };
}

test("Fullstack UI↔Server: dispatch archives only PNG metadata and renders a literal Prompts chip", async t => {
  const { ui, store, client, drain, root, forwarded } = await mountLiveStack(t, { offlineCodex: true });
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd);
  // Legal on Windows. An HTML parser would decode the entity in this filename.
  const name = "图 &lt;img&gt; 'A&B'.png";
  fs.writeFileSync(path.join(cwd, name), png);
  const result = await client.callTool({ name: "codex_dispatch", arguments: {
    session_id: "sess-a", cwd, prompt: "检查截图", images: [{ path: name, detail: "high" }], wait_seconds: 10,
  } });
  assert.ok(!result.isError, result.content[0].text);
  const [job] = JSON.parse(fs.readFileSync(store.JOBS_FILE, "utf8"));
  assert.equal(job.status, "completed", job.error);
  assert.deepEqual(job.prompts[0].images, [{ name, sizeBytes: png.length, detail: "high" }]);

  await ui.poll();
  await drain();
  ui.$("[data-tab=prompts]").click();
  await drain();
  assert.ok(forwarded.some(c => c.name === "app_get_snapshot" && c.args.include_prompts));
  const chips = ui.$("#tab-prompts").querySelectorAll(".prompt-image-chip");
  assert.equal(chips.length, 1);
  assert.equal(chips[0].querySelector(".prompt-image-name").textContent, name);
  assert.equal(chips[0].querySelector(".prompt-image-detail").textContent, "high");
  assert.ok(chips[0].textContent.includes(`${png.length} B`));
  assert.equal(chips[0].querySelectorAll("img").length, 0);
});

test("Fullstack UI↔Server: danger-full-access 2-step challenge, settings CAS rollback & Dragon ACK", async (t) => {
  const { ui, store, forwarded, drain } = await mountLiveStack(t, {
    initialSettings: { model: "gpt-test", reasoningEffort: "high", sandbox: "workspace-write" },
  });
  const { $ } = ui;

  // 1. Two-step danger-full-access elevation against REAL server.mjs.
  $("#settings-toggle").click();
  $("#input-model").input("gpt-alt");
  $("[data-sandbox=danger-full-access]").click();
  $("#btn-save-settings").click();
  await drain();

  assert.equal($("#danger-confirm").hidden, false, "Step 1 must open server-issued danger confirmation");
  assert.equal(store.loadSettingsStrict().sandbox, "workspace-write", "Step 1 must not elevate on disk");

  $("#btn-danger-confirm").click();
  await drain();

  assert.equal($("#danger-confirm").hidden, true);
  const elevated = store.loadSettingsStrict();
  assert.equal(elevated.sandbox, "danger-full-access");
  assert.equal(elevated.model, "gpt-alt");
  assert.ok(elevated.writeId && elevated.writeId.length > 0);
  const updateCalls = forwarded.filter((c) => c.name === "app_update_settings");
  assert.equal(updateCalls.length, 2);
  assert.ok(typeof updateCalls[1].args.danger_confirmation === "string" && updateCalls[1].args.danger_confirmation.length > 0);
  assert.equal(updateCalls[1].args.expected_write_id, updateCalls[0].args.expected_write_id);

  // 2. Dragon-Speak toggle + real app_ack_dragon_context carrying write_id.
  $("[data-dragon-level=L1]").click();
  await drain();
  const dragonSaved = store.loadSettingsStrict();
  assert.equal(dragonSaved.dragonSpeakLevel, "L1");
  const ackCalls = forwarded.filter((c) => c.name === "app_ack_dragon_context");
  assert.ok(ackCalls.length >= 1);
  assert.equal(ackCalls.at(-1).args.write_id, dragonSaved.writeId);
  assert.equal(ackCalls.at(-1).args.revision, dragonSaved.revision);

  // 3. External disk rollback to revision 0 with a new writeId is picked up cleanly by UI poll.
  fs.writeFileSync(store.SETTINGS_FILE, JSON.stringify({
    ...dragonSaved, revision: 0, writeId: "disk-rollback-0", model: "gpt-test", sandbox: "read-only", dragonSpeakLevel: "L0",
  }));
  await ui.poll();
  await drain();
  assert.equal(ui.bindings.confirmedSettings.revision, 0);
  assert.equal(ui.bindings.confirmedSettings.writeId, "disk-rollback-0");
  assert.equal($("#input-model").value, "gpt-test");
});

test("Fullstack UI↔Server: same-revision conflict and a consumed challenge preserve the settings draft", async t => {
  const { ui, store, client, drain, setInterceptor } = await mountLiveStack(t, {
    initialSettings: { model: "gpt-test", reasoningEffort: "high", sandbox: "workspace-write" },
  });
  const { $ } = ui;
  const initial = store.loadSettingsStrict();
  $("#settings-toggle").click();
  $("#input-model").input("gpt-alt");
  $("[data-sandbox=danger-full-access]").click();
  fs.writeFileSync(store.SETTINGS_FILE, JSON.stringify({ ...initial, writeId: "restored-identity" }));
  $("#btn-save-settings").click();
  await drain();
  assert.match($("#save-toast").textContent, /设置已变化.*保留草稿/);
  assert.equal($("#input-model").value, "gpt-alt");
  assert.equal($("#danger-confirm").hidden, true);
  assert.equal(ui.bindings.confirmedSettings.writeId, "restored-identity");
  assert.equal(ui.bindings.confirmedSettings.revision, initial.revision);
  assert.equal(ui.calls("app_update_settings").length, 1);
  $("#btn-save-settings").click();
  await drain();
  assert.equal($("#danger-confirm").hidden, false);
  let consumed;
  setInterceptor(async (name, args) => {
    if (name !== "app_update_settings" || !args.danger_confirmation) return;
    // A rejected second step consumes the single-use challenge on the real server.
    const { expected_revision, ...incomplete } = args;
    consumed = await client.callTool({ name, arguments: incomplete });
  });
  $("#btn-danger-confirm").click();
  await drain();
  assert.equal(consumed.structuredContent.code, "STALE_CONFIRMATION");
  assert.match($("#save-toast").textContent, /权限确认已失效/);
  assert.equal($("#danger-confirm").hidden, true);
  assert.equal($("#input-model").value, "gpt-alt");
  assert.equal(store.loadSettingsStrict().sandbox, "workspace-write");
  assert.equal(store.loadSettingsStrict().model, "gpt-test");
  assert.equal(ui.calls("app_update_settings").length, 3);
});

test("Fullstack UI↔Server: an orphan cleanup challenge is bound to the reviewed whip and filter", async t => {
  const { ui, store, drain, forwarded } = await mountLiveStack(t);
  const { $ } = ui;
  // Both paths are deliberately absent, entirely within this test's temporary data directory.
  const worktreePath = path.join(store.WORKTREES_DIR, "missing");
  store.updateJobs(jobs => {
    jobs.push(sidebarJob("missing", {
      whipCount: 2, cwd: worktreePath, worktreePath, originRepoRoot: path.join(store.DATA_DIR, "missing-origin"),
    }));
    return [];
  });
  $("[data-job-filter=needs_cleanup]").click();
  await drain();
  const check = $("#btn-cleanup-worktree");
  const confirm = $("#btn-cleanup-confirm");
  check.click();
  await drain();
  assert.equal($("#cleanup-confirm").hidden, false);
  store.updateJobs(([job]) => { job.whipCount++; return []; });
  confirm.click();
  await drain();
  assert.equal($("#cleanup-confirm").hidden, true);
  assert.match($("#markdown-status").textContent, /失效|变化/);
  assert.equal(store.loadJobsStrict()[0].worktreePath, worktreePath);
  assert.equal($(".job-item").dataset.jobId, "missing");
  check.click();
  await drain();
  assert.equal($("#cleanup-confirm").hidden, false);
  confirm.click();
  await drain();
  const calls = forwarded.filter(c => c.name === "app_cleanup_worktree").map(c => c.args);
  assert.deepEqual(calls.map(args => [args.whip_count, Boolean(args.force)]), [[2, false], [2, true], [3, false], [3, true]]);
  assert.ok(calls[1].confirmation && calls[3].confirmation);
  assert.notEqual(calls[1].confirmation, calls[3].confirmation);
  assert.equal(store.loadJobsStrict()[0].worktreePath, undefined);
  assert.equal($("[data-job-filter=needs_cleanup]").textContent, "待清理 0");
  assert.equal($("#jobs-list").querySelector(".job-item"), null);
});

test("Fullstack UI↔Server: 43-job All History clearSignature, HISTORY_CONFLICT & clearedJobIds draft retention", async (t) => {
  const bound41 = Array.from({ length: 41 }, (_, i) => sidebarJob("bound-" + String(i).padStart(2, "0")));
  const unboundOffWindow = [
    sidebarJob("unbound-42", { sessionId: "" }),
    sidebarJob("unbound-43", { sessionId: "" }),
  ];
  const { ui, store, forwarded, drain } = await mountLiveStack(t, {
    seedJobs: [...bound41, ...unboundOffWindow],
  });
  const { $ } = ui;

  // Record a draft on a bound job so we verify clearedJobIds preserves it.
  ui.bindings.whipDraftByJob.set("bound-00", "keep bound draft");
  ui.bindings.whipDraftByJob.set("unbound-42", "clear unbound draft");

  // Switch to All History against real server.mjs.
  $("[data-scope=all]").click();
  await drain();

  assert.equal(ui.bindings.currentSnapshot.jobs.length, 40, "Server returns top 40 cards");
  assert.equal(ui.bindings.currentSnapshot.history.clearable, 2, "Server signs both off-window unbound jobs");
  assert.ok(ui.bindings.currentSnapshot.history.clearSignature);

  // Open clear confirmation, then mutate the 43rd job on disk to force real HISTORY_CONFLICT.
  $("#btn-clear-history").click();
  assert.equal($("#clear-history-confirm").hidden, false);
  store.updateJobs((jobs) => {
    const target = jobs.find((j) => j.jobId === "unbound-43");
    target.whipCount += 1;
    return [];
  }, { pruneHistory: false });

  $("#btn-clear-history-confirm").click();
  await drain();

  assert.equal($("#clear-history-confirm").hidden, true, "Real HISTORY_CONFLICT must close confirmation");
  assert.equal(store.loadJobs().length, 43, "Conflict must delete zero jobs");
  assert.match($("#markdown-status").textContent, /已变化.*重新确认/);

  // Re-open with refreshed server signature and confirm clear.
  $("#btn-clear-history").click();
  $("#btn-clear-history-confirm").click();
  await drain();

  const remaining = store.loadJobs();
  assert.equal(remaining.length, 41, "All 41 bound jobs must remain intact");
  assert.ok(remaining.every((j) => j.sessionId === "sess-a"));
  assert.equal(ui.bindings.whipDraftByJob.get("bound-00"), "keep bound draft");
  assert.equal(ui.bindings.whipDraftByJob.has("unbound-42"), false);
  const clearCalls = forwarded.filter((c) => c.name === "app_clear_history");
  assert.equal(clearCalls.length, 2);
  assert.notEqual(clearCalls[0].args.expected_signature, clearCalls[1].args.expected_signature);
});

test("Fullstack UI↔Server: board request_id deduplication across lost reply & worktreeTerminationError display", async (t) => {
  const ts = "2026-01-01T00:00:00Z";
  const { ui, store, client, setInterceptor, drain } = await mountLiveStack(t, {
    seedJobs: [{
      jobId: "term-err-job", title: "term-err-job", threadId: "thr-term", sessionId: "sess-a", agentName: "be",
      status: "aborted", whipCount: 0, startedAt: ts, updatedAt: ts, finishedAt: ts,
      model: "gpt-test", reasoningEffort: "high", sandbox: "workspace-write",
      worktreePath: path.join(os.tmpdir(), "fake-wt-term"),
      worktreeTerminationError: "taskkill unconfirmed on Windows",
      events: [], prompts: [], responses: [],
    }],
  });
  const { $ } = ui;

  // 1. Real backend exposes worktreeTerminationError + cleanupBusy=true; UI shows manual check & disables cleanup.
  const cleanupBtn = $("#btn-cleanup-worktree");
  assert.equal(cleanupBtn.hidden, false);
  assert.equal(cleanupBtn.disabled, true);
  assert.match(cleanupBtn.textContent, /需人工核实残留 Git 进程/);
  assert.match(cleanupBtn.title, /taskkill unconfirmed on Windows/);
  assert.equal($("#btn-toggle-whip").disabled, true);
  assert.equal($("#btn-send-whip").disabled, true);
  $("#btn-toggle-whip").emit("click");
  $("#btn-send-whip").emit("click");
  $("#btn-cleanup-confirm").emit("click");
  assert.equal(ui.calls("sendMessage").length, 0);
  assert.equal(ui.calls("app_cleanup_worktree").length, 0);

  // 2. Board post with simulated lost reply retries with identical request_id and creates exactly 1 message on disk.
  $("#view-board").click();
  await drain();
  $("#board-body").input("idempotent hello");

  let dropOnce = true;
  setInterceptor(async (name, args) => {
    if (name === "app_board_post" && dropOnce) {
      dropOnce = false;
      // Deliver to real server, then drop reply to simulate transport loss.
      await client.callTool({ name, arguments: args });
      throw new Error("simulated transport drop");
    }
  });

  $("#board-composer").emit("submit");
  await drain();
  assert.equal($("#board-body").value, "idempotent hello", "Draft retained on lost reply");

  // Retry submit — UI reuses request_id, real board-store deduplicates.
  $("#board-composer").emit("submit");
  await drain();
  assert.equal($("#board-body").value, "", "Draft cleared after deduplicated success");

  const board = readBoard(store.DATA_DIR, "sess-a");
  assert.equal(board.messages.length, 1, "Real board-store must persist exactly 1 deduplicated message");
  assert.equal(board.messages[0].body, "idempotent hello");
  assert.ok(board.messages[0].requestId);
});

test("Fullstack UI↔Server: dropped events survive the selected-job snapshot independently of the 150-row window", async t => {
  const { ui, store } = await mountLiveStack(t, {
    seedJobs: [sidebarJob("stream", {
      events: Array.from({ length: 207 }, (_, i) => ({ type: "cmd", text: "cmd-" + i })),
    })],
  });
  const detail = ui.bindings.currentSnapshot.selectedJob;
  assert.equal(store.loadJobsStrict()[0].droppedEventCount, 7);
  assert.equal(detail.events.length, 150);
  assert.equal(detail.eventCount, 200);
  assert.equal(detail.droppedEventCount, 7);
  assert.match(ui.$("#events-notice").textContent, /150.*200.*已丢弃 7/);
});

test("Fullstack UI↔Server: 待清理 finds index #53 before pagination and exposes untracked-only Git data", async t => {
  const seedJobs = Array.from({ length: 55 }, (_, i) => sidebarJob(`job-${i}`));
  const base = "abcdef0123".repeat(4);
  const tree = path.join(os.tmpdir(), "sidebar-index-53");
  Object.assign(seedJobs[53], {
    cwd: tree, worktreePath: tree, originRepoRoot: os.tmpdir(), worktreeBase: base,
    worktreeSubdir: "packages/控制台", originRepoDirty: true, diffText: "", diffStat: "",
    gitSummary: {
      workspaceKind: "worktree", baseCommit: base, currentHead: base,
      trackedChanged: 0, untracked: 2, untrackedPreview: ["new <input>.ts", "src/新增文件.ts"],
      filesTruncated: false, diffTruncated: false, snapshotStatus: "complete",
    },
  });
  seedJobs[3].status = "aborted";
  seedJobs[54].status = "failed";
  const { ui, forwarded, drain } = await mountLiveStack(t, { seedJobs });
  const { $ } = ui;
  const list = $("#jobs-list");
  const firstPage = [...list.children];
  assert.equal(firstPage.length, 40);
  assert.equal(list.querySelector("[data-job-id=job-53]"), null);
  assert.equal($("[data-job-filter=all]").textContent, "全部 55");
  assert.equal($("[data-job-filter=needs_cleanup]").textContent, "待清理 1");
  assert.equal($("[data-job-filter=failed]").textContent, "失败 2");
  $("[data-job-filter=needs_cleanup]").click();
  await drain();
  assert.equal(forwarded.at(-1).name, "app_get_snapshot");
  assert.equal(forwarded.at(-1).args.filter, "needs_cleanup");
  assert.equal(ui.bindings.currentSnapshot.filteredTotal, 1);
  assert.deepEqual(list.children.map(button => button.dataset.jobId), ["job-53"]);
  assert.equal($("#detail-title").textContent, "job-53");
  $("[data-tab=diff]").click();
  assert.match($("#git-summary").textContent, /abcdef0123.*packages\/控制台.*原仓库有未提交改动/);
  assert.equal($("#git-untracked").hidden, false);
  assert.match($("#git-untracked").textContent, /未跟踪文件 2.*new <input>\.ts.*src\/新增文件\.ts/s);
  assert.equal($("#git-untracked").querySelector("input"), null);

  // Mutation receipts carry filter=all. The UI must re-fetch without flashing the default page.
  $("[data-keep-alive=true]").click();
  await drain();
  assert.equal(forwarded.at(-2).name, "app_update_settings");
  assert.equal("filter" in forwarded.at(-2).args, false);
  assert.equal(forwarded.at(-1).args.filter, "needs_cleanup");
  assert.equal($("#detail-title").textContent, "job-53");
  assert.equal(ui.bindings.confirmedSettings.settings.cacheKeepAlive, true);
  $("[data-job-filter=failed]").click();
  await drain();
  assert.deepEqual(list.children.map(button => button.dataset.jobId), ["job-3", "job-54"]);
  assert.equal(list.children[0], firstPage[3]);
  $("[data-job-filter=all]").click();
  await drain();
  assert.equal(list.children.length, 40);
  assert.ok(firstPage.every((button, i) => button === list.children[i]));
});

test("Fullstack UI↔Server: per-turn duration, timestamp fallback and whip context exclude the review gap", async t => {
  const times = { whipCount: 3, turnStartedAt: "2026-01-01T02:00:00Z", finishedAt: "2026-01-01T02:00:42Z" };
  const { ui, drain } = await mountLiveStack(t, {
    seedJobs: [sidebarJob("timed", { ...times, turnDurationMs: 7250 }), sidebarJob("fallback", times)],
  });
  const { $ } = ui;
  const elapsed = id => $(`[data-job-id=${id}]`).querySelector(".job-elapsed");
  assert.equal(elapsed("timed").textContent, "7s");
  assert.equal(elapsed("fallback").textContent, "42s");
  assert.match(elapsed("timed").title, /任务总耗时 120m42s/);
  assert.match($("#detail-status").textContent, /7s/);
  assert.match($("#detail-meta").title, /任务总耗时 120m42s/);
  $("#btn-toggle-whip").click();
  $("#whip-note").input("修正计时");
  $("#btn-send-whip").click();
  await drain();
  assert.match(ui.calls("sendMessage")[0].content[0].text, /^请调用 Codex Forge 的 codex_whip.*timed.*whipCount=3.*expected_whip_count=3.*修正计时/);
  $("[data-job-id=fallback]").click();
  await drain();
  assert.match($("#detail-status").textContent, /42s/);
  assert.doesNotMatch($("#detail-status").textContent, /120m/);
  $("#settings-toggle").click();
  assert.equal($("#memories-policy").textContent, "Memories · 默认禁用");
});

test("Fullstack UI↔Server: running clock, phase, usage, memories, live preview and overlapping command completions", async t => {
  const ts = new Date().toISOString();
  const stream = sidebarJob("running", {
    ownerInstanceId: instanceId, status: "running", phase: "connect", finishedAt: undefined,
    whipCount: 2, turnStartedAt: ts, updatedAt: ts, heartbeatAt: ts,
    livePreview: { type: "think", text: "正在分析 <diff>", ts },
    tokenUsage: {
      total: { totalTokens: 31415 }, last: { totalTokens: 1250, inputTokens: 1000, cachedInputTokens: 760 },
      modelContextWindow: 4000,
    },
    reroutedModel: { fromModel: "gpt-test", toModel: "gpt-alt", reason: "capacity" }, compactionCount: 3,
  });
  addJobEvent(stream, "cmd", "$ build", { itemId: "first" });
  addJobEvent(stream, "cmd", "$ test", { itemId: "second" });
  const { ui, store, drain } = await mountLiveStack(t, { seedJobs: [stream], memories: "1" });
  const { $ } = ui;
  const update = async fn => {
    store.updateJobs(([job]) => { fn(job); return []; }, { pruneHistory: false });
    await ui.poll();
    await drain();
  };
  assert.equal($("#detail-phase").textContent, "connect");
  assert.match($("#detail-tokens").textContent, /31415.*1250.*缓存 76%.*上下文 25%/);
  assert.match($("#detail-reroute").textContent, /gpt-alt/);
  assert.match($("#detail-reroute").title, /gpt-test.*capacity/);
  assert.match($("#detail-compactions").textContent, /×3/);
  $("#settings-toggle").click();
  assert.equal($("#memories-policy").textContent, "Memories · 环境变量启用");
  assert.equal($("#live-preview").hidden, false);
  assert.match($("#live-preview").textContent, /思考中.*正在分析 <diff>/);
  const initial = ui.bindings.currentSnapshot.selectedJob.events;
  await update(job => {
    job.phase = "running";
    job.turnStartedAt = new Date(ui.now() - 11000).toISOString();
    job.livePreview = { ...job.livePreview, type: "delta", text: "已有进展" };
    addJobEvent(job, "cmd", "[exit=0] $ build", { itemId: "first", completed: true });
  });
  const updated = ui.bindings.currentSnapshot.selectedJob.events;
  assert.equal(updated.length, 2);
  assert.equal(updated[0].seq, initial[0].seq);
  assert.deepEqual(updated[1], initial[1]);
  assert.match($("#tab-events").textContent, /\[exit=0\] \$ build/);
  assert.match($("#live-preview").textContent, /回复中.*已有进展/);
  assert.equal($("#detail-phase").textContent, "running");
  assert.equal($(".job-elapsed").textContent, "11s");
  ui.advance(2000);
  ui.tickIntervals();
  assert.equal($(".job-elapsed").textContent, "13s");
  assert.match($("#detail-status").textContent, /13s/);
  await update(job => addJobEvent(job, "cmd", "[exit=1] $ test", { itemId: "second", completed: true }));
  assert.match($("#tab-events").textContent, /\[exit=1\] \$ test/);
  assert.equal(ui.bindings.currentSnapshot.selectedJob.events[1].seq, initial[1].seq);
  await update(job => Object.assign(job, {
    status: "aborted", finishedAt: ts, turnDurationMs: 13300, errorDiagnostics: "aborted by user",
  }));
  assert.equal($("#live-preview").hidden, true);
  assert.equal($("#live-text").textContent, "");
  assert.equal($("#detail-phase").hidden, true);
  assert.equal($("#diagnostics-text").textContent, "aborted by user");
  assert.equal($("#error-diagnostics").open, false);
});

test("Fullstack UI↔Server: redacted failure diagnostics and multi-file Git hunks reach the DOM safely", async t => {
  const file = "src/<dialog>.ts";
  const diffText = [
    `diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`,
    "@@ -1,2 +1,3 @@", " unchanged", "--- old", "+++ new", "+added",
    "diff --git a/old file.txt b/old file.txt", "deleted file mode 100644", "--- a/old file.txt", "+++ /dev/null",
    "@@ -1 +0,0 @@", "-gone", "\\ No newline at end of file",
  ].join("\n");
  const { ui, drain } = await mountLiveStack(t, {
    seedJobs: [sidebarJob("failed", {
      status: "failed", diffText, errorDiagnostics: "stderr <img onerror=bad>\npassword=fixture-value\nlast line",
    })],
  });
  const { $ } = ui;
  const diagnostics = $("#error-diagnostics");
  assert.equal(diagnostics.hidden, false);
  assert.equal(diagnostics.open, false);
  assert.match($("#diagnostics-text").textContent, /<img onerror=bad>\npassword=\[REDACTED\]\nlast line/);
  assert.equal(diagnostics.querySelector("img"), null);
  assert.doesNotMatch(diagnostics.textContent, /fixture-value/);
  $("[data-tab=diff]").click();
  const files = $("#diff-content").querySelectorAll(".diff-file");
  assert.equal(files.length, 2);
  assert.ok(files.every(node => node.tag === "details" && node.open));
  assert.match(files[0].querySelector("summary").textContent, /src\/<dialog>\.ts/);
  assert.equal(files[0].querySelector("dialog"), null);
  assert.match(files[1].querySelector("summary").textContent, /old file\.txt/);
  assert.deepEqual(files.map(file => file.querySelector(".diff-stat-add").textContent), ["+2", "+0"]);
  assert.deepEqual(files.map(file => file.querySelector(".diff-stat-del").textContent), ["-1", "-1"]);
  files[0].open = false;
  diagnostics.open = true;
  await ui.poll();
  await drain();
  assert.equal($("#diff-content").querySelector(".diff-file"), files[0]);
  assert.equal(files[0].open, false);
  assert.equal(diagnostics.open, true);
});
