import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { job, mount, settings, snapshot, ts } from "./ui-harness.mjs";

const turn = (text, status) => ({ whipCount: 0, ts, text, status });
const toolResult = (activeSessionId, selectedJob) => ({
  structuredContent: { engine: { state: "ready" }, settings, activeSessionId, selectedJob },
});

test("UI-L04 reuses 40 keyed buttons without writes, including focus after reorder and nested clicks", async t => {
  const jobs = Array.from({ length: 40 }, (_, i) => job("j" + i));
  const { $, poll, calls } = await mount(t, { jobs });
  const list = $("#jobs-list");
  const cards = [...list.children];
  assert.equal(cards.length, 40);
  assert.equal(list.listeners.get("click").length, 1);
  assert.ok(cards.every(node => !node.listeners.has("click")));
  const writes = () => [list, ...cards].map(node => node.writes);
  const before = writes();
  cards[39].focus();
  jobs[2].updatedAt = "2026-01-02T00:00:00Z"; // invisible metadata
  await poll();
  assert.deepEqual(writes(), before);
  assert.ok(cards.every((node, i) => list.children[i] === node));

  jobs[4].title = "new title";
  await poll();
  assert.equal(list.children[4], cards[4]);
  assert.equal(cards[4].querySelector(".job-title").textContent, "new title");
  assert.deepEqual(writes().flatMap((count, i) => count !== before[i] ? [i] : []), [5]);

  jobs.splice(3, 1);
  jobs.unshift(jobs.pop(), job("added"));
  await poll();
  assert.deepEqual(list.children.map(card => card.dataset.jobId), jobs.map(job => job.jobId));
  assert.equal(list.children[0], cards[39]);
  assert.equal(list.document.activeElement, cards[39]);
  assert.equal(list.contains(cards[3]), false);
  assert.equal(list.children[2], cards[0]);
  const count = calls("app_get_snapshot").length;
  cards[39].querySelector(".badge").click();
  await flush();
  assert.equal(calls("app_get_snapshot").length, count + 1);
  assert.equal(calls("app_get_snapshot").at(-1).job_id, "j39");
  assert.equal(cards[39].getAttribute("aria-current"), "true");
  assert.ok(cards[39].classList.contains("selected"));
  assert.equal(cards[0].getAttribute("aria-current"), "false");
  assert.equal(list.document.activeElement, cards[39]);
  jobs.length = 0;
  await poll();
  assert.match(list.textContent, /暂无派活记录/);
  jobs.push(job("j39"));
  await poll();
  assert.equal(list.children.length, 1);
  assert.notEqual(list.children[0], cards[39]);
  assert.equal(list.listeners.get("click").length, 1);
});

test("UI-L04 display signature tracks badges, catalog names, duration and worktree state", async t => {
  const item = job("one");
  const models = [{ id: "custom", efforts: ["high"], serviceTiers: [{ id: "fast", name: "priority tier" }] }];
  const { $, poll } = await mount(t, { jobs: [item], models });
  const card = $(".job-item");
  for (const [change, expected] of [
    [{ agentName: "lead" }, "lead"],
    [{ model: "custom" }, "custom · high"],
    [{ reasoningEffort: "max" }, "custom · max"],
    [{ resolvedServiceTier: "fast" }, "priority tier"],
    [{ sandbox: "read-only" }, "read-only"],
    [{ workspace: { kind: "worktree", label: "repo" }, canDelete: true }, "wt · repo"],
    [{ canDelete: false }, "待清 Worktree"],
    [{ whipCount: 2 }, "第 2 鞭"],
    [{ finishedAt: "2026-01-01T00:01:23Z" }, "1m23s"],
    [{ status: "running" }, "施工中"],
  ]) {
    Object.assign(item, change);
    await poll();
    assert.equal($(".job-item"), card);
    assert.ok(card.textContent.includes(expected), expected);
  }
  assert.equal(card.querySelector(".warn-wt"), null);
  models[0].serviceTiers[0].name = "new speed";
  await poll();
  assert.equal(card.querySelector(".speed").textContent, "new speed");
});

test("UI-L04 hidden tabs coalesce optional turns and board work until visible, including Markdown changes", async t => {
  const item = job("one", {
    prompts: [turn("old prompt")], responses: [turn("old response")], diffText: "old diff",
    changedFiles: [{ status: "M", path: "one.ts" }],
  });
  const { $, state, poll, calls } = await mount(t, {
    jobs: [item], settings: { ...settings, renderMarkdown: true },
    pins: [{ key: "p", title: "contract", content: "pin", updatedBy: "backend" }],
    messages: [{ id: "m", type: "question", from: "backend", to: "all", ts, body: "board reply" }],
  });
  const prompts = $("#tab-prompts");
  const responses = $("#tab-response");
  const diff = $("#diff-content");
  const pins = $("#board-pins");
  const messages = $("#board-messages");
  assert.match($("#view-board").textContent, /1 pin/);
  item.prompts = [turn("latest prompt")];
  item.responses = [turn("latest response")];
  item.diffText = "latest diff";
  await poll();
  delete item.prompts;
  delete item.responses;
  await poll();
  assert.equal(state.markdownCalls, 0);
  for (const node of [prompts, responses, diff, $("#diff-files"), pins, messages]) {
    assert.equal(node.children.length, 0, node.id);
  }
  $("[data-tab=prompts]").click();
  assert.match(prompts.textContent, /latest prompt/); // synchronous, before the fetch
  assert.equal(calls("app_get_snapshot").at(-1).include_prompts, true);
  await flush();
  assert.equal(state.markdownCalls, 1);
  assert.equal(responses.children.length, 0);
  $("[data-tab=response]").click();
  assert.match(responses.textContent, /latest response/);
  await flush();
  assert.equal(state.markdownCalls, 2);
  const oldResponse = responses.children[0];
  $("#view-board").click();
  assert.match(messages.textContent, /board reply/);
  assert.match(pins.textContent, /pin/);
  await flush();
  assert.equal(state.markdownCalls, 4);
  const previous = [pins.children[0], messages.children[0], $(".job-title")];
  const controls = [$("#settings-summary"), $("#service-tier-seg"), $("[data-dragon-level=L0]"),
    $("[data-keep-alive=false]"), $("[data-markdown=true]")];
  const beforePoll = controls.map(node => node.writes);
  item.title = "changed in background";
  item.responses = [turn("from board poll")];
  await poll();
  assert.equal(pins.children[0], previous[0]);
  assert.equal(messages.children[0], previous[1]);
  assert.equal($(".job-title"), previous[2]);
  assert.deepEqual(controls.map(node => node.writes), beforePoll, "unchanged hidden settings must not be rewritten");
  assert.equal(state.markdownCalls, 4);
  assert.equal(calls("app_get_snapshot").at(-1).include_responses, undefined);
  state.settings = { ...state.settings, renderMarkdown: false, writeId: "same-revision-markdown" };
  await poll();
  assert.equal($("[data-markdown=false]").getAttribute("aria-pressed"), "true");
  assert.equal(state.markdownCalls, 4);
  assert.equal(responses.children[0], oldResponse);
  assert.ok(prompts.querySelector(".md-body"));
  $("#view-jobs").click();
  assert.equal($(".job-title").textContent, item.title);
  assert.match(responses.textContent, /from board poll/);
  assert.equal(responses.querySelector(".md-body"), null);
  assert.equal(calls("app_get_snapshot").at(-1).include_responses, true);
  await flush();
  $("[data-tab=prompts]").click();
  assert.equal(prompts.querySelector(".md-body"), null);
  await flush();
  assert.equal(diff.children.length, 0);
  $("[data-tab=diff]").click();
  assert.match(diff.textContent, /latest diff/);
});

test("UI-L04 preserves live diffs, scroll axes and file-only updates with one URI-checked listener", async t => {
  const file = { path: "src/a.ts", status: "M", fileUri: "file:///src/a.ts" };
  const item = job("one", { diffText: "saved", persistedDiffVersion: "1", changedFiles: [file] });
  const { $, poll, calls } = await mount(t, { jobs: [item] });
  const files = $("#diff-files");
  const diff = $("#diff-content");
  const openFile = () => calls("com.google.antigravity/toggle-aux-pane");
  $("[data-tab=diff]").click();
  const pill = $(".file-pill");
  assert.equal(files.listeners.get("click").length, 1);
  assert.equal(pill.listeners.has("click"), false);
  await poll();
  assert.equal($(".file-pill"), pill);
  pill.click();
  assert.deepEqual(openFile(), [{ tabType: "fileView", uri: file.fileUri }]);
  const lines = diff.children[0];
  item.changedFiles = [{ ...file, fileUri: "javascript:bad", path: "renamed" }];
  await poll();
  assert.equal(diff.children[0], lines);
  assert.equal($(".file-pill").disabled, true);
  $(".file-pill").emit("click");
  assert.equal(openFile().length, 1);

  diff.scrollTo(23, 91);
  $("[data-tab=events]").click();
  diff.scrollTo(0, 0);
  Object.assign(item, { isLiveWorktreeDiff: true, diffText: "unsaved", changedFiles: [file] });
  await poll();
  Object.assign(item, { isLiveWorktreeDiff: false, diffText: "saved" });
  await poll();
  assert.equal(diff.children[0], lines);
  $("[data-tab=diff]").click();
  assert.match(diff.textContent, /当前工作区实时 Diff.*unsaved/s);
  assert.deepEqual([diff.scrollLeft, diff.scrollTop], [23, 91]);
  $(".file-pill").click();
  assert.equal(openFile().length, 2);
  assert.equal(files.listeners.get("click").length, 1);
  $("#view-board").click();
  await flush();
  diff.scrollTo(0, 0);
  Object.assign(item, { persistedDiffVersion: "2", diffText: "new baseline" });
  await poll();
  assert.match(diff.textContent, /unsaved/);
  $("#view-jobs").click();
  assert.equal(diff.textContent, "new baseline");
  assert.deepEqual([diff.scrollLeft, diff.scrollTop], [23, 91]);
});

test("UI-L04 restores reading positions and follows running responses only near the previous bottom", async t => {
  const item = job("one", { prompts: [turn("request")], responses: [turn("stream", "running")] });
  const { $, poll } = await mount(t, { jobs: [item] });
  const response = $("#tab-response");
  const prompts = $("#tab-prompts");
  $("[data-tab=prompts]").click();
  await flush();
  prompts.scrollTop = 47;
  $("[data-tab=response]").click();
  await flush();
  prompts.scrollTop = 0;
  Object.assign(response, { scrollTop: 370, scrollHeight: 500, clientHeight: 100 });
  $("#view-board").click();
  await flush();
  response.scrollTop = 0;
  item.responses = [turn("progress", "running")];
  await poll();
  $("#view-jobs").click();
  assert.equal(response.scrollTop, response.scrollHeight);
  await flush();
  response.scrollTop = 98;
  $("[data-tab=prompts]").click();
  assert.equal(prompts.scrollTop, 47);
  await flush();
  response.scrollTop = 0;
  item.responses = [turn("more progress", "running")];
  await poll();
  $("[data-tab=response]").click();
  assert.equal(response.scrollTop, 98);
  await flush();
  item.responses = [turn("still running", "running")];
  await poll();
  assert.equal(response.scrollTop, 98);
});

test("UI-L04 changing job or whip discards both queued and rendered content", async t => {
  const first = job("first", { prompts: [turn("first prompt")], diffText: "first diff" });
  const second = job("second", {
    responses: [turn("old response")], prompts: [turn("second prompt")], diffText: "second diff",
    changedFiles: [{ path: "old", status: "A" }],
  });
  const { $, poll } = await mount(t, { jobs: [first, second] });
  $("[data-job-id=second]").click();
  await flush();
  $("[data-tab=diff]").click();
  assert.equal($("#diff-content").textContent, "second diff");
  $("[data-tab=response]").click();
  await flush();
  assert.match($("#tab-response").textContent, /old response/);
  $("[data-tab=events]").click();
  Object.assign(second, job("second", {
    whipCount: 1, diffText: "next diff", prompts: undefined, responses: undefined, changedFiles: [],
  }));
  await poll();
  for (const id of ["tab-response", "tab-prompts", "diff-content", "diff-files"]) {
    assert.equal($("#" + id).children.length, 0);
  }
  $("[data-tab=prompts]").click();
  assert.equal($("#tab-prompts").textContent, "");
  await flush();
  $("[data-tab=diff]").click();
  assert.equal($("#diff-content").textContent, "next diff");
  second.prompts = [turn("queued")];
  await poll();
  delete first.prompts;
  $("[data-job-id=first]").click();
  await flush();
  $("[data-tab=prompts]").click();
  assert.equal($("#tab-prompts").textContent, "");
  await flush();
});

test("UI-M03 cross-session rework copies the current job, round and draft without sending", async t => {
  const remote = job("remote", { sessionId: "B" });
  const { $, session, poll, calls, state } = await mount(t, {
    jobs: [job("local"), remote, job("other", { sessionId: "B" })],
  });
  const warning = $("#whip-session-warning");
  const send = $("#btn-send-whip");
  const note = $("#whip-note");
  const copy = async () => {
    assert.equal(warning.hidden, false);
    assert.match(warning.textContent, /已禁止直接跨会话返工.*切回原会话/);
    assert.equal(send.textContent, "复制整改意见");
    const draft = note.value;
    const count = calls("writeText").length;
    send.click();
    await flush();
    assert.equal(calls("sendMessage").length, 0);
    assert.equal(calls("writeText").length, count + 1);
    const text = calls("writeText").at(-1);
    assert.match(text, /^请调用 Codex Forge 的 codex_whip .*job_id=remote /);
    assert.ok(text.includes("expected_whip_count=" + remote.whipCount));
    assert.ok(text.endsWith(draft));
    assert.equal(note.value, draft);
    assert.match($("#whip-toast").textContent, /已复制/);
  };
  await session.choose("B");
  $("#btn-toggle-whip").click();
  note.input("revise");
  await copy();
  await copy();
  note.input("revised draft");
  remote.whipCount++;
  await poll();
  await copy();
  $("[data-job-id=other]").click();
  await flush();
  $("[data-job-id=remote]").click();
  await flush();
  assert.equal(note.value, "revised draft");
  await copy();
  await session.choose("A");
  assert.equal(warning.hidden, true);
  await session.choose("B");
  $("#view-board").click();
  await flush();
  $("#view-jobs").click();
  await copy();

  state.clipboardDenied = true;
  send.click();
  await flush();
  assert.match($("#whip-toast").textContent, /复制失败/);
  assert.equal(note.value, "revised draft");
  assert.equal(calls("sendMessage").length, 0);
});

test("UI-M03 All History protects foreign tasks, with single-click host and unscoped rework", async t => {
  const { $, calls, app } = await mount(t, {
    jobs: [job("local"), job("foreign", { sessionId: "B" }), job("legacy", { sessionId: undefined })],
  });
  const send = $("#btn-send-whip");
  const warning = $("#whip-session-warning");
  const edit = value => {
    $("#btn-toggle-whip").click();
    $("#whip-note").input(value);
  };
  edit("local note");
  assert.equal(warning.hidden, true);
  send.click();
  await flush();
  assert.equal(calls("sendMessage").length, 1);
  $("[data-scope=all]").click();
  await flush();
  $("[data-job-id=foreign]").click();
  await flush();
  edit("foreign note");
  assert.equal(warning.hidden, false);
  send.click();
  await flush();
  assert.match(calls("writeText")[0], /job_id=foreign .*foreign note$/);
  assert.equal(calls("sendMessage").length, 1);
  app.ontoolinput({ arguments: { session_id: "B" } });
  app.ontoolresult(toolResult("B"));
  await flush();
  assert.equal(warning.hidden, true);
  assert.equal(send.textContent, "发回对话抽鞭子");
  send.click();
  await flush();
  assert.equal(calls("sendMessage").length, 2);
  $("[data-job-id=legacy]").click();
  await flush();
  edit("legacy note");
  assert.equal(warning.hidden, true);
  send.click();
  await flush();
  assert.equal(calls("sendMessage").length, 3);
});

test("UI-L05 metadata-bound tool focus overrides a compact default for both changed and unchanged sessions", async t => {
  const a = job("a");
  const b = job("b", { sessionId: "B" });
  const target = job("target", { sessionId: "B" });
  const { $, app, bindings, calls, poll, hold } = await mount(t, { jobs: [a, b, target] });
  $("#view-board").click();
  await flush();
  const release = hold("app_get_snapshot");
  $("#btn-refresh").click();
  app.ontoolinput({ arguments: { job_id: "target" } });
  app.ontoolresult(toolResult("B", b));
  await flush();
  await release(); // late A snapshot must not overwrite B
  assert.equal(bindings.boundSessionId, "B");
  assert.equal($("#jobs-view").hidden, false);
  assert.equal($("#detail-title").textContent, "target");
  assert.equal($("[data-job-id=target]").getAttribute("aria-current"), "true");
  assert.equal($("#jobs-list").document.activeElement, $("[data-job-id=target]"));
  assert.deepEqual(calls("app_get_snapshot").at(-1), { scope: "session", filter: "all", session_id: "B", job_id: "target" });
  $("#btn-refresh").focus();
  await poll();
  assert.equal($("#detail-title").textContent, "target");
  assert.equal($("#jobs-list").document.activeElement, $("#btn-refresh"));

  $("#jobs-toggle").click();
  app.ontoolinput({ arguments: { job_id: "b" } });
  app.ontoolresult(toolResult("B"));
  await flush();
  assert.equal($("#detail-title").textContent, "b");
  assert.equal($("#jobs-list").document.activeElement, $("#detail-title"));
  assert.equal(calls("app_get_snapshot").at(-1).job_id, "b");
});

test("UI-L05 tool job survives implicit polling bind and explicit session transitions, without stale reuse", async t => {
  const { $, app, state, calls, bindings } = await mount(t, {
    initialSession: null,
    jobs: [job("first"), job("target"), job("b", { sessionId: "B" }), job("next", { sessionId: "B" })],
  });
  state.initialSession = "A";
  app.ontoolinput({ arguments: { job_id: "target" } });
  app.ontoolresult(toolResult(undefined));
  await flush();
  assert.deepEqual(calls("app_get_snapshot").slice(-2), [
    { scope: "session", filter: "all", job_id: "target" },
    { scope: "session", filter: "all", session_id: "A", job_id: "target" },
  ]);
  assert.equal($("#detail-title").textContent, "target");
  assert.equal($("#jobs-list").document.activeElement, $("[data-job-id=target]"));

  app.ontoolinput({ arguments: { session_id: "B", job_id: "next" } });
  app.ontoolresult(toolResult("A"));
  assert.equal(bindings.boundSessionId, null);
  app.ontoolresult(toolResult("B"));
  await flush();
  assert.equal($("#detail-title").textContent, "next");
  for (const fail of [() => app.ontoolcancelled(), () => app.ontoolresult({ isError: true })]) {
    app.ontoolinput({ arguments: { job_id: "b" } });
    fail();
    app.ontoolresult(toolResult("B"));
    await flush();
    assert.equal($("#detail-title").textContent, "next");
  }
});

test("UI-L05 an empty unbound poll cannot consume focus before the host supplies metadata", async t => {
  const { $, app, state, poll, calls } = await mount(t, {
    initialSession: null, jobs: [job("default"), job("requested")],
  });
  app.ontoolinput({ arguments: { job_id: "requested" } });
  app.ontoolresult(toolResult(undefined));
  await flush();
  assert.equal($("#jobs-list").querySelector(".job-item"), null);
  state.initialSession = "A";
  await poll(2);
  assert.equal(calls("app_get_snapshot").at(-1).job_id, "requested");
  assert.equal($("#detail-title").textContent, "requested");
  assert.equal($("#jobs-list").document.activeElement, $("[data-job-id=requested]"));
});

test("UI-M03 failed and cancelled tools cannot turn a manually selected session into the host", async t => {
  for (const outcome of ["error", "cancel"]) {
    const { $, app, session, calls, bindings } = await mount(t, {
      jobs: [job("local"), job("foreign", { sessionId: "B" })],
    });
    await session.choose("B");
    app.ontoolinput({ arguments: { session_id: "B" } });
    assert.equal(bindings.hostSessionId, "A");
    if (outcome === "error") app.ontoolresult({ isError: true });
    else app.ontoolcancelled();
    assert.equal(bindings.hostSessionId, "A");
    $("#btn-toggle-whip").click();
    $("#whip-note").input("check session");
    assert.equal($("#whip-session-warning").hidden, false);
    $("#btn-send-whip").click();
    assert.equal(calls("sendMessage").length, 0);
    $("#btn-send-whip").click();
    await flush();
    assert.equal(calls("sendMessage").length, 0);
    assert.equal(calls("writeText").length, 2);
  }
});

test("UI-M03 an unknown host restricts scoped jobs to copying", async t => {
  const { $, session, calls, bindings } = await mount(t, {
    initialSession: null, jobs: [job("scoped"), job("legacy", { sessionId: undefined })],
  });
  await session.choose("A");
  assert.equal(bindings.hostSessionId, null);
  $("#btn-toggle-whip").click();
  $("#whip-note").input("scoped note");
  assert.match($("#whip-session-warning").textContent, /无法确认|未知/);
  $("#btn-send-whip").click();
  assert.equal(calls("sendMessage").length, 0);
  $("#btn-send-whip").click();
  await flush();
  assert.equal(calls("sendMessage").length, 0);
  assert.match(calls("writeText").at(-1), /job_id=scoped .*scoped note$/);

  $("[data-scope=all]").click();
  await flush();
  $("[data-job-id=legacy]").click();
  await flush();
  assert.equal($("#whip-session-warning").hidden, true);
  $("#btn-toggle-whip").click();
  $("#whip-note").input("unscoped note");
  $("#btn-send-whip").click();
  await flush();
  assert.equal(calls("sendMessage").length, 1);
});

test("UI-M03 a late implicit snapshot cannot overwrite a confirmed or reconfirmed host", async t => {
  for (const initialSession of [null, "B"]) {
    const { $, app, state, session, bindings, hold, calls, poll } = await mount(t, {
      initialSession, jobs: [job("local"), job("remote", { sessionId: "B" })],
    });
    if (initialSession) await session.choose("A"); // browse A while the confirmed host stays B
    app.ontoolinput({ arguments: { session_id: "B", job_id: "remote" } });
    assert.equal(bindings.boundSessionId, null);
    state.initialSession = "A";
    const finishImplicit = hold("app_get_snapshot");
    $("[data-scope=all]").click();
    $("#view-board").click();
    app.ontoolresult(toolResult("B"));
    assert.equal(bindings.hostSessionId, "B");
    await finishImplicit();
    await poll();
    assert.equal(bindings.hostSessionId, "B");
    assert.equal($("[data-scope=all]").getAttribute("aria-selected"), "true");
    assert.equal($("#board-view").hidden, false);

    $("#view-jobs").click();
    $("[data-job-id=local]").click();
    await flush();
    $("#btn-toggle-whip").click();
    $("#whip-note").input("check the recipient");
    $("#btn-send-whip").click();
    assert.equal(calls("sendMessage").length, 0);
    assert.equal($("#btn-send-whip").textContent, "复制整改意见");
    assert.match(calls("writeText")[0], /job_id=local .*check the recipient$/);
  }
});

test("UI-L05 manual job, scope, session and view navigation supersede late tool results", async t => {
  for (const action of ["job", "scope", "session", "view"]) {
    const { $, app, session, bindings, poll } = await mount(t, {
      jobs: [job("initial"), job("tool"), job("manual"), job("remote", { sessionId: "B" })],
    });
    app.ontoolinput({ arguments: { job_id: "tool", ...(action === "view" ? { session_id: "A" } : {}) } });
    if (action === "job") $("[data-job-id=manual]").click();
    if (action === "scope") $("[data-scope=all]").click();
    if (action === "session") await session.choose("B");
    if (action === "view") $("#view-board").click();
    await flush();
    $("#btn-refresh").focus();
    app.ontoolresult(toolResult("A", job("tool")));
    await flush();
    await poll();
    assert.equal(bindings.boundSessionId, action === "session" ? "B" : "A", action);
    assert.equal($("#board-view").hidden, action !== "view", action);
    assert.equal($("[data-scope=all]").getAttribute("aria-selected"), String(action === "scope"), action);
    assert.equal($("#btn-refresh").document.activeElement?.id, "btn-refresh", action);
    if (action === "view") $("#view-jobs").click();
    assert.equal($("#detail-title").textContent, action === "session" ? "remote" : action === "job" ? "manual" : "initial", action);
  }
});

test("UI-L05 a delayed implicit binding keeps All History chosen during the tool call", async t => {
  const { $, app, state, poll, bindings } = await mount(t, {
    initialSession: null, jobs: [job("local"), job("remote", { sessionId: "B" })],
  });
  app.ontoolinput({ arguments: { job_id: "remote" } });
  $("[data-scope=all]").click();
  await flush();
  state.initialSession = "A";
  app.ontoolresult(toolResult("A"));
  await poll(2);
  assert.equal(bindings.boundSessionId, "A");
  assert.equal($("[data-scope=all]").getAttribute("aria-selected"), "true");
  assert.equal($("[data-job-id=remote]").getAttribute("aria-current"), "false");
  assert.equal($("#detail-title").textContent, "local");
});

test("UI-L05 a late tool cannot interrupt rollback of a manual session switch", async t => {
  const { $, app, hold, session, bindings, poll } = await mount(t, {
    toolHandler(name, args) {
      if (name === "app_get_snapshot" && args.session_id === "B") return { isError: true };
    },
  });
  app.ontoolinput({ arguments: { job_id: "other" } });
  const finish = hold("app_get_snapshot");
  await session.choose("B");
  app.ontoolresult(toolResult("A"));
  await finish();
  assert.equal(bindings.boundSessionId, "A");
  assert.match($("#markdown-status").textContent, /已恢复原绑定/);
  await poll();
});

test("UI-L05 user navigation also cancels a focus snapshot already in flight", async t => {
  const { $, app, hold, calls } = await mount(t, { jobs: [job("one"), job("tool")] });
  const finish = hold("app_get_snapshot");
  app.ontoolinput({ arguments: { job_id: "tool" } });
  app.ontoolresult(toolResult("A"));
  assert.equal(calls("app_get_snapshot").at(-1).job_id, "tool");
  $("#view-board").click();
  await finish();
  assert.equal($("#board-view").hidden, false);
  assert.equal(calls("app_get_snapshot").at(-1).job_id, "one");
  $("#view-jobs").click();
  assert.equal($("#detail-title").textContent, "one");
});

test("UI-L05 detail clicks cancel tool focus both before the result and during its snapshot", async t => {
  for (const selector of ["#btn-refresh-diff", "[data-tab=response]", "[data-tab=events]", "[data-job-id=one]"]) {
    for (const inFlight of [false, true]) {
      const { $, app, calls, hold, poll } = await mount(t, { jobs: [job("one"), job("tool")] });
      $("[data-tab=diff]").click();
      app.ontoolinput({ arguments: { job_id: "tool" } });
      const release = inFlight ? hold("app_get_snapshot") : null;
      if (release) {
        app.ontoolresult(toolResult("A"));
        assert.equal(calls("app_get_snapshot").at(-1).job_id, "tool");
      }
      const before = calls("app_get_snapshot").length;
      $(selector).click();
      if (release) await release();
      else app.ontoolresult(toolResult("A"));
      await flush();
      const requests = calls("app_get_snapshot").slice(before);
      if (selector === "#btn-refresh-diff") {
        assert.deepEqual(requests, [{ scope: "session", filter: "all", session_id: "A", job_id: "one", refresh_git: true }]);
      }
      if (selector === "[data-job-id=one]") assert.equal(requests.length, 0);
      assert.ok(requests.every(args => args.job_id === "one"), selector);
      await poll();
      assert.equal(calls("app_get_snapshot").at(-1).job_id, "one", selector);
      assert.equal($("#detail-title").textContent, "one", selector);
      assert.equal($("[data-job-id=one]").getAttribute("aria-current"), "true", selector);
    }
  }
});

test("UI-L05 resolving a tool focus leaves active editors and their drafts alone", async t => {
  for (const id of ["input-model", "whip-note", "board-body", "editable"]) {
    const { $, app, hold } = await mount(t, { jobs: [job("one"), job("tool")] });
    if (id === "board-body") {
      $("#view-board").click();
      await flush();
    }
    if (id === "input-model") $("#settings-toggle").click();
    if (id === "whip-note") {
      $("#btn-toggle-whip").click();
      $("#btn-refresh").focus(); // the user starts editing while the requested job loads
    }
    const doc = $("#jobs-list").document;
    if (id === "editable") {
      const editor = doc.createElement("div");
      editor.id = id;
      editor.isContentEditable = true;
      doc.body.append(editor);
    }
    const editor = $("#" + id);
    app.ontoolinput({ arguments: { job_id: "tool" } });
    const finish = id === "board-body" ? null : hold("app_get_snapshot");
    if (finish) app.ontoolresult(toolResult("A"));
    editor.focus();
    editor.input("keep typing");
    if (finish) await finish();
    else {
      app.ontoolresult(toolResult("A"));
      await flush();
      assert.equal($("#board-view").hidden, false);
    }
    assert.equal(doc.activeElement?.id, id);
    assert.equal(editor.value, "keep typing");
    if (id === "whip-note") assert.equal($("#detail-title").textContent, "one");
  }
});

test("UI-L05 All History keeps an inaccessible tool target clickable with or without a local fallback", async t => {
  for (const hasLocal of [true, false]) {
    const jobs = [job("foreign", { sessionId: "B" })];
    if (hasLocal) jobs.push(job("local"));
    const { $, app, bindings, calls } = await mount(t, { jobs });
    $("[data-scope=all]").click();
    await flush();
    app.ontoolinput({ arguments: { session_id: "A", job_id: "foreign" } });
    app.ontoolresult(toolResult("A"));
    await flush();
    const foreign = $("[data-job-id=foreign]");
    assert.equal(bindings.boundSessionId, "A");
    assert.equal(foreign.getAttribute("aria-current"), "false");
    if (hasLocal) {
      assert.equal($("#detail-title").textContent, "local");
      assert.equal($("#detail-card").style.display, "flex");
    }
    foreign.click();
    await flush();
    assert.deepEqual(calls("app_get_snapshot").at(-1), { scope: "all", filter: "all", session_id: "B", job_id: "foreign" });
    assert.equal($("#detail-title").textContent, "foreign");
    assert.equal($("#detail-card").style.display, "flex");
    assert.equal($("#whip-session-warning").hidden, false);
  }
});

test("UI-L05 a missing tool job gets one bound retry, cancelled by navigation or a failed retry", async t => {
  for (const mode of ["arrives", "absent", "error", "navigate"]) {
    const jobs = Array.from({ length: 40 }, (_, i) => job("j" + i));
    const { $, app, state, calls, poll } = await mount(t, { jobs });
    const count = calls("app_get_snapshot").length;
    app.ontoolinput({ arguments: { job_id: "later" } });
    app.ontoolresult(toolResult("A", jobs[0]));
    await flush();
    assert.equal(calls("app_get_snapshot").length, count + 1);
    assert.equal(calls("app_get_snapshot").at(-1).job_id, "later");
    assert.equal($("#detail-title").textContent, "j0");
    if (mode === "arrives") jobs.push(job("later")); // accessible, outside the list window
    if (mode === "navigate") {
      $("[data-job-id=j1]").click();
      await flush();
    }
    state.failPoll = mode === "error";
    await poll();
    state.failPoll = false;
    if (mode === "navigate") {
      assert.equal(calls("app_get_snapshot").at(-1).job_id, "j1");
      assert.equal($("#detail-title").textContent, "j1");
    } else {
      assert.equal(calls("app_get_snapshot").at(-1).job_id, "later");
      if (mode === "arrives") {
        assert.equal($("#detail-title").textContent, "later");
        assert.equal($("#detail-title").document.activeElement?.id, "detail-title");
      } else {
        jobs.push(job("later"));
        await poll();
        assert.equal(calls("app_get_snapshot").at(-1).job_id, "j0");
        assert.equal($("#detail-title").textContent, "j0");
      }
    }
  }
});

test("UI-L05 cancellation or failure resumes polling even before an invalidated poll returns", async t => {
  for (const cancel of [true, false]) {
    const { app, hold, poll, bindings, timeouts } = await mount(t);
    const releaseStale = hold("app_get_snapshot");
    await poll();
    app.ontoolinput({ arguments: { session_id: "B", job_id: "stale" } });
    if (cancel) app.ontoolcancelled();
    else app.ontoolresult({ isError: true });
    const resumed = bindings.pollTimer;
    assert.ok(timeouts.has(resumed));
    await releaseStale();
    assert.equal(bindings.pollTimer, resumed);
    assert.equal(timeouts.size, 1);
    await poll(2);
    assert.equal(bindings.boundSessionId, "A");
    await poll();
  }
});

test("UI-L04 a new whip preserves prompt and response reading positions until turns arrive", async t => {
  const item = job("one", { prompts: [turn("old prompt")], responses: [turn("old reply")] });
  const { $, poll } = await mount(t, { jobs: [item, job("two", { responses: [turn("other job")] })] });
  const prompts = $("#tab-prompts");
  const response = $("#tab-response");
  $("[data-tab=prompts]").click();
  await flush();
  prompts.scrollTop = 87;
  $("[data-tab=response]").click();
  await flush();
  Object.assign(response, { scrollHeight: 700, scrollTop: 132, clientHeight: 100 });
  item.whipCount = 1;
  delete item.responses;
  delete item.prompts;
  await poll(2); // even the immediate re-fetch has no turns yet
  assert.equal(response.textContent, "");
  assert.equal(prompts.textContent, "");
  $("[data-tab=events]").click(); // don't overwrite saved positions from empty DOM
  item.responses = [{ ...turn("new reply", "running"), whipCount: 1 }];
  item.prompts = [{ ...turn("new prompt"), whipCount: 1 }];
  await poll();
  $("[data-tab=prompts]").click();
  assert.match(prompts.textContent, /new prompt/);
  assert.equal(prompts.scrollTop, 87);
  await flush();
  $("[data-tab=response]").click();
  assert.match(response.textContent, /new reply/);
  assert.equal(response.scrollTop, 132);
  await flush();
  $("[data-job-id=two]").click();
  await flush();
  assert.equal(response.scrollTop, 0);
});

test("UI-L04 new turns keep a following reader pinned, including whip changes while on the board", async t => {
  for (const hidden of [false, true]) {
    const item = job("one", { responses: [turn("old reply", "completed")] });
    const { $, poll } = await mount(t, { jobs: [item] });
    const response = $("#tab-response");
    $("[data-tab=response]").click();
    await flush();
    Object.assign(response, { scrollHeight: 600, scrollTop: 490, clientHeight: 100 });
    if (hidden) {
      $("#view-board").click();
      await flush();
      response.scrollTop = 0;
    }
    item.whipCount++;
    item.responses = [...item.responses, { ...turn("stream", "running"), whipCount: 1 }];
    await poll();
    if (hidden) {
      assert.equal(response.textContent, "");
      response.scrollHeight = 810;
      $("#view-jobs").click();
    }
    assert.match(response.textContent, /stream/);
    assert.equal(response.scrollTop, response.scrollHeight);
    await flush();
  }
});

// Capture the server's snapshot at click time, then settle Git independently of later requests.
function startLiveRefresh({ $, state }, diffText, changedFiles = []) {
  let release;
  state.toolHandler = (name, args) => {
    if (name !== "app_get_snapshot" || !args.refresh_git) return;
    const snap = snapshot(state, args);
    Object.assign(snap.selectedJob, { isLiveWorktreeDiff: true, diffText, changedFiles });
    return new Promise(resolve => { release = () => resolve({ structuredContent: snap }); });
  };
  $("#btn-refresh-diff").click();
  delete state.toolHandler;
  assert.ok(release, "expected a live diff request");
  return async () => { release(); await flush(); };
}

test("UI-L04 one live refresh survives five ordinary tab and board requests without replaying the snapshot", async t => {
  const item = job("one", { diffText: "saved", persistedDiffVersion: "v1" });
  const ui = await mount(t, { jobs: [item] });
  const { $, calls, poll } = ui;
  $("[data-tab=diff]").click();
  const before = calls("app_get_snapshot").length;
  const finishLive = startLiveRefresh(ui, "live changes", [{ status: "M", path: "live.ts" }]);
  item.title = "updated title";
  $("[data-tab=response]").click();
  $("[data-tab=prompts]").click();
  $("#view-board").click();
  $("#view-jobs").click();
  $("#view-board").click();
  await flush();
  const requests = calls("app_get_snapshot").slice(before);
  assert.equal(requests.length, 6);
  assert.equal(requests[0].refresh_git, true);
  assert.equal(requests[1].include_responses, true);
  assert.equal(requests[2].include_prompts, true);
  assert.equal(requests.filter(args => args.refresh_git).length, 1);
  await finishLive();
  assert.equal($("#diff-content").textContent, "saved");
  assert.equal($("#diff-files").children.length, 0);
  $("#view-jobs").click();
  assert.equal($("#detail-title").textContent, "updated title");
  $("[data-tab=diff]").click();
  assert.match($("#diff-content").textContent, /当前工作区实时 Diff.*live changes/s);
  assert.match($(".file-pill").textContent, /live\.ts/);
  await flush();
  await poll();
  assert.match($("#diff-content").textContent, /live changes/);
  assert.equal(calls("app_get_snapshot").filter(args => args.refresh_git).length, 1);
});

test("v0.1.0 manual refresh returning the unchanged persisted diff replaces the previous live view", async t => {
  const item = job("one", { diffText: "persisted", persistedDiffVersion: "v1" });
  const ui = await mount(t, { jobs: [item] });
  const { $, poll } = ui;
  $("[data-tab=diff]").click();
  await startLiveRefresh(ui, "live text", [{ status: "M", path: "live.ts" }])();
  await poll();
  assert.match($("#diff-content").textContent, /当前工作区实时 Diff.*live text/s);
  assert.equal($("#diff-files").children.length, 1);
  $("#btn-refresh-diff").click();
  await flush();
  assert.equal($("#diff-content").textContent, "persisted");
  assert.equal($("#diff-files").children.length, 0);
  await poll();
  assert.equal($("#diff-content").textContent, "persisted");
});

test("Wave 3B: Git metadata refreshes without rebuilding unchanged diff files, collapse follows file paths", async t => {
  const file = name => `diff --git a/${name} b/${name}\n@@ -1 +1 @@\n-old\n+new`;
  const item = job("one", { diffText: [file("a"), file("b")].join("\n") });
  const { $, poll } = await mount(t, { jobs: [item] });
  $("[data-tab=diff]").click();
  const diff = $("#diff-content");
  const first = diff.querySelector(".diff-file");
  first.open = false;
  item.gitSummary = { untracked: 1, untrackedPreview: ["only.txt"], diffTruncated: true };
  await poll();
  assert.equal(diff.querySelector(".diff-file"), first);
  assert.equal(first.open, false);
  assert.match($("#git-untracked").textContent, /only\.txt/);
  assert.equal($("#diff-notice").hidden, false);
  item.diffText = [file("b"), file("a")].join("\n");
  item.gitSummary = { untracked: 0, untrackedPreview: [] };
  await poll();
  assert.deepEqual(diff.querySelectorAll(".diff-file").map(n => n.open), [true, false]);
  assert.equal($("#git-untracked").hidden, true);
  item.whipCount++;
  await poll();
  assert.deepEqual(diff.querySelectorAll(".diff-file").map(n => n.open), [true, true]);
});

test("UI-L04 repeated refresh clicks coalesce until the live diff lands on the visible tab", async t => {
  const item = job("one", { diffText: "saved", persistedDiffVersion: "v1" });
  const ui = await mount(t, { jobs: [item] });
  const { $, hold, calls, poll } = ui;
  const refreshCount = () => calls("app_get_snapshot").filter(args => args.refresh_git).length;
  $("[data-tab=diff]").click();
  const finishLive = startLiveRefresh(ui, "visible live");
  const finishResponse = hold("app_get_snapshot");
  $("[data-tab=response]").click();
  $("[data-tab=diff]").click();
  $("#btn-refresh-diff").click();
  assert.equal(refreshCount(), 1);
  await finishLive();
  assert.match($("#diff-content").textContent, /当前工作区实时 Diff.*visible live/s);
  await finishResponse();
  assert.match($("#diff-content").textContent, /visible live/);
  Object.assign(item, { persistedDiffVersion: "v2", diffText: "new baseline" });
  await poll();
  assert.equal($("#diff-content").textContent, "new baseline");
  $("#btn-refresh-diff").click();
  await flush();
  assert.equal(refreshCount(), 2);
});

test("UI-L04 an old live diff cannot overwrite or unlock a newer whip's in-flight refresh", async t => {
  const item = job("one", { diffText: "first round" });
  const ui = await mount(t, { jobs: [item] });
  const { $, calls } = ui;
  $("[data-tab=diff]").click();
  const finishOld = startLiveRefresh(ui, "live 0");
  Object.assign(item, { whipCount: 1, diffText: "second round" });
  $("#btn-refresh").click();
  await flush();
  const finishNew = startLiveRefresh(ui, "live 1");
  await finishOld();
  assert.equal($("#diff-content").textContent, "second round");
  $("#btn-refresh-diff").click();
  assert.equal(calls("app_get_snapshot").filter(args => args.refresh_git).length, 2);
  await finishNew();
  assert.match($("#diff-content").textContent, /当前工作区实时 Diff.*live 1/s);
});

test("UI-L04 live refresh never follows another job, session or whip, or loops on error", async t => {
  const item = job("one", { diffText: "saved" });
  const ui = await mount(t, {
    jobs: [item, job("two", { diffText: "second" }), job("foreign", { sessionId: "B", diffText: "remote" })],
  });
  const { $, state, hold, calls, poll, session } = ui;
  const latest = () => calls("app_get_snapshot").at(-1);
  const refresh = () => {
    $("[data-tab=diff]").click();
    const release = hold("app_get_snapshot");
    $("#btn-refresh-diff").click();
    assert.equal(latest().refresh_git, true);
    return release;
  };
  const staleWhip = refresh();
  item.whipCount++;
  // A live result collected after a round change must yield to a persisted snapshot.
  state.toolHandler = (name, args) => {
    if (name !== "app_get_snapshot" || !args.refresh_git) return;
    const snap = snapshot(state, args);
    Object.assign(snap.selectedJob, { isLiveWorktreeDiff: true, diffText: "unrequested round" });
    return { structuredContent: snap };
  };
  await staleWhip();
  delete state.toolHandler;
  assert.equal(latest().refresh_git, undefined);
  assert.equal($("#diff-content").textContent, "saved");
  await poll();
  assert.equal(latest().refresh_git, undefined);
  const staleJob = startLiveRefresh(ui, "wrong job");
  $("[data-job-id=two]").click();
  assert.equal(latest().refresh_git, undefined);
  await staleJob();
  assert.equal($("#diff-content").textContent, "second");
  const staleSession = startLiveRefresh(ui, "wrong session");
  await session.choose("B");
  assert.equal(latest().refresh_git, undefined);
  await staleSession();
  $("[data-tab=diff]").click();
  assert.equal($("#diff-content").textContent, "remote");
  const failure = refresh();
  state.failPoll = true;
  await failure();
  state.failPoll = false;
  await poll();
  assert.equal(latest().refresh_git, undefined);
  const retry = startLiveRefresh(ui, "manual retry");
  await retry();
  assert.match($("#diff-content").textContent, /manual retry/);
});

test("UI-L03 long identifiers keep full tooltip text and escaped markup across jobs, diff and board", async t => {
  const long = "custom-" + "x".repeat(100);
  const unsafe = '"><img src=x onerror="bad">';
  const item = job("one", {
    title: long, agentName: long, model: long, reasoningEffort: "max", sandbox: unsafe,
    workspace: { kind: "direct", shortPath: long, label: unsafe },
    changedFiles: [{ path: long, status: "M" }, { path: unsafe, status: "??", fileUri: "javascript:bad" }],
  });
  const { $ } = await mount(t, {
    jobs: [item], models: [{ id: long, efforts: ["max"] }, { id: unsafe, efforts: [] }],
    messages: [{ id: "m", type: "note", from: long, to: unsafe, body: "message", ts }],
  });
  for (const selector of [".chip", ".job-title", ".board-role"]) {
    assert.equal($(selector).getAttribute("title"), long);
  }
  assert.equal($(".job-item").querySelector(".meta").getAttribute("title"), long + " · max");
  assert.equal($("#detail-title").title, long);
  assert.equal($("#detail-workspace").title, long);
  assert.ok($("#detail-meta").title.includes(long));
  $("[data-tab=diff]").click();
  assert.ok($(".file-pill").getAttribute("title").includes(long));
  assert.equal($("#diff-files").children[1].disabled, true);
  $("#view-board").click();
  await flush();
  assert.equal($("#board-messages").querySelector(".board-role").getAttribute("title"), long);
  assert.equal($("#app").querySelector("img"), null);
  assert.equal($("#app").querySelector("[onerror]"), null);
});

test("build:ui syntax check ignores a preceding module and injects the generated payload literally", async t => {
  const root = await mkdtemp(fileURLToPath(new URL(".build-ui-", import.meta.url)));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await mkdir(path.join(root, "scripts"));
  await mkdir(path.join(root, "src/ui"), { recursive: true });
  await copyFile(new URL("../scripts/build-ui.mjs", import.meta.url), path.join(root, "scripts/build-ui.mjs"));
  await writeFile(path.join(root, "package.json"), '{"version":"1.0.0","type":"module"}');
  const decoy = '<script type="module">\ninvalid syntax here\n</script>';
  await writeFile(path.join(root, "src/ui/index.html"), decoy + "\n<!--__APP_SCRIPT__-->");
  await writeFile(path.join(root, "src/ui/app.ts"), 'console.log("</script>", "$&");');
  execFileSync(process.execPath, ["scripts/build-ui.mjs"], { cwd: root, windowsHide: true });
  const result = await readFile(path.join(root, "dist/monitor.html"), "utf8");
  assert.ok(result.startsWith(decoy + '\n<script type="module">\n'));
  assert.equal(result.includes("<!--__APP_SCRIPT__-->"), false);
  assert.ok(result.includes("$&"));
  assert.equal(result.match(/<\/script>/gi).length, 2);
});
