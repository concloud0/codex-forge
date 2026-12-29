import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { job, mount, settings, snapshot, ts } from "./ui-harness.mjs";

test("Wave 3B: filter switches ignore a late page, restore a rejected page and reset on session changes", async t => {
  const jobs = [
    job("running", { status: "running", finishedAt: undefined }),
    job("failed", { status: "failed" }), job("aborted", { status: "aborted" }),
    job("tree", { worktreePath: "/wt" }), job("other", { sessionId: "B" }),
  ];
  const { $, state, hold, poll, calls, session } = await mount(t, { jobs });
  const list = $("#jobs-list");
  const original = [...list.children];
  const pill = value => $(`[data-job-filter=${value}]`);
  const names = () => list.children.map(node => node.dataset.jobId);
  const page = filter => snapshot(state, { session_id: "A", filter });
  const delayed = hold("app_get_snapshot", { structuredContent: page("running") });
  $("#btn-clear-history").click();
  assert.equal($("#clear-history-confirm").hidden, false);
  pill("running").click();
  assert.equal($("#clear-history-confirm").hidden, true);
  assert.equal(list.inert, true);
  assert.equal($("#btn-clear-history").disabled, true);
  assert.equal(calls("app_get_snapshot").at(-1).filter, "running");
  pill("failed").click();
  await flush();
  assert.deepEqual(names(), ["failed", "aborted"]);
  assert.equal(list.inert, false);
  assert.equal(list.children[0], original[1]);
  await delayed();
  assert.deepEqual(names(), ["failed", "aborted"]);
  assert.equal(pill("failed").getAttribute("aria-pressed"), "true");
  state.failPoll = true;
  pill("needs_cleanup").click();
  await flush();
  assert.equal(pill("failed").getAttribute("aria-pressed"), "true");
  assert.equal(pill("needs_cleanup").getAttribute("aria-pressed"), "false");
  assert.equal(list.inert, false);
  state.failPoll = false;
  await poll();
  assert.equal(calls("app_get_snapshot").at(-1).filter, "failed");
  jobs[2].status = "completed";
  await poll();
  assert.equal(pill("failed").textContent, "失败 1");
  assert.deepEqual(names(), ["failed"]);
  pill("all").click();
  await flush();
  assert.ok(original.every((card, i) => card === list.children[i]));
  pill("needs_cleanup").click();
  await flush();
  assert.deepEqual(names(), ["tree"]);
  await session.choose("B");
  assert.equal(calls("app_get_snapshot").at(-1).filter, "all");
  assert.equal(pill("all").getAttribute("aria-pressed"), "true");
  assert.deepEqual(names(), ["other"]);
  assert.equal(pill("needs_cleanup").textContent, "待清理 0");
});

test("Wave 3B: filtered pages retain full-scope counts above the cut and an explicit tool focus can leave the filter", async t => {
  const jobs = Array.from({ length: 54 }, (_, i) => job("j" + i, i < 11 ? {} : { status: "failed" }));
  const { $, app, calls } = await mount(t, { jobs });
  $("[data-job-filter=failed]").click();
  await flush();
  assert.equal($("#jobs-list").children.length, 40);
  assert.equal($("[data-job-filter=all]").textContent, "全部 54");
  assert.equal($("[data-job-filter=failed]").textContent, "失败 43");
  assert.match($("#jobs-summary").textContent, /40\/43/);
  app.ontoolinput({ arguments: { session_id: "A", job_id: "j2" } });
  app.ontoolresult({ structuredContent: { engine: { state: "ready" }, settings, activeSessionId: "A" } });
  await flush();
  assert.equal(calls("app_get_snapshot").at(-1).filter, "all");
  assert.equal($("#detail-title").textContent, "j2");
  assert.equal($("#jobs-list").document.activeElement, $("[data-job-id=j2]"));
});

test("Wave 3B: live preview does not replace event rows, coalesced commands repaint and hidden tabs catch up", async t => {
  const item = job("cmd", {
    status: "running", finishedAt: undefined, phase: "launch",
    events: [{ type: "cmd", seq: 5, ts, text: "$ node --test" }, { type: "cmd", seq: 6, ts, text: "$ build" }],
    livePreview: { type: "think", text: "分析", ts }, droppedEventCount: 4,
  });
  const { $, poll } = await mount(t, { jobs: [item] });
  const rows = $("#tab-events");
  const first = rows.children[0];
  assert.match($("#events-notice").textContent, /已丢弃 4/);
  for (const phase of ["launch", "checkout", "connect", "running", "snapshot"]) {
    item.phase = phase;
    item.livePreview.text = "进度 " + phase;
    await poll();
    assert.equal($("#detail-phase").textContent, phase);
    assert.equal($("#live-text").textContent, "进度 " + phase);
    assert.equal(rows.children[0], first);
  }
  item.events[0].text = "[exit=0] $ node --test"; // Same length, sequence, timestamp and final row.
  await poll();
  assert.match(rows.textContent, /exit=0/);
  item.events[1].text = "[exit=1] $ build";
  await poll();
  assert.match(rows.textContent, /exit=1/);
  $("[data-event-filter=error]").click();
  assert.doesNotMatch(rows.textContent, /exit=/);
  $("[data-tab=diff]").click();
  item.droppedEventCount = 12;
  item.livePreview = { type: "delta", text: "实时更新", ts };
  await poll();
  assert.equal($("#events-toolbar").hidden, true);
  assert.doesNotMatch($("#live-text").textContent, /实时更新/);
  $("[data-tab=events]").click();
  assert.match($("#live-preview").textContent, /回复中.*实时更新/);
  assert.match($("#events-notice").textContent, /已丢弃 12/);
  item.status = "completed";
  await poll();
  assert.equal($("#detail-phase").hidden, true);
  assert.equal($("#live-preview").hidden, true);
});

test("P2-01 unbound picker keeps the disabled placeholder until a session is chosen", async t => {
  const { session, calls, bindings } = await mount(t, {
    initialSession: null, jobs: [job("one"), job("two", { sessionId: "B" })],
  });
  const { trigger, menu } = session;
  const [placeholder, first, second] = menu.children;
  assert.equal(bindings.boundSessionId, null);
  assert.equal(bindings.sessionDropdown.getValue(), "");
  assert.equal(session.selected(), "选择会话（未绑定）...");
  assert.equal(placeholder.getAttribute("aria-disabled"), "true");
  assert.equal(first.querySelector(".ui-select-option-label").textContent, "A");
  assert.equal(second.querySelector(".ui-select-option-label").textContent, "B");
  assert.equal(menu.hidden, true);
  assert.equal(trigger.getAttribute("aria-activedescendant"), null);
  trigger.emit("keydown", { key: "ArrowDown" });
  assert.equal(menu.hidden, false);
  assert.equal(trigger.getAttribute("aria-activedescendant"), first.id);
  assert.ok(first.classList.contains("active"));
  assert.equal(placeholder.getAttribute("aria-selected"), "true");
  assert.deepEqual(calls("app_get_snapshot"), [{ scope: "session", filter: "all" }]);
});

test("P1-04 board keeps its recipient and draft through a failed poll and a missing agent", async t => {
  const { $, state, poll, dropdown, session, bindings } = await mount(t);
  $("#view-board").click();
  await flush();
  const target = dropdown("#board-target");
  const hint = $("#board-target-hint");
  await target.choose("@backend");
  $("#board-body").input("keep this draft");
  state.failPoll = true;
  await poll();
  assert.equal($("#engine-text").textContent, "拉取失败");
  assert.equal($("#board-bound").hidden, true);
  state.failPoll = false;
  await poll();
  assert.equal($("#board-bound").hidden, false);
  assert.equal(bindings.boardTargetDropdown.getValue(), "backend");
  assert.equal(target.selected(), "@backend");
  assert.equal($("#board-body").value, "keep this draft");

  state.agents = ["frontend"];
  await poll();
  assert.equal(bindings.boardTargetDropdown.getValue(), "backend");
  assert.equal(target.selected(), "@backend");
  assert.equal($("#board-body").value, "keep this draft");
  assert.equal(hint.hidden, false);
  assert.match(hint.textContent, /@backend 当前无对应任务/);
  state.agents.push("backend");
  await poll();
  assert.equal(target.selected(), "@backend");
  assert.equal(hint.hidden, true);
  state.agents = [];
  await poll();
  assert.equal(hint.hidden, false);
  await session.choose("B");
  assert.equal(bindings.boardTargetDropdown.getValue(), "all");
  assert.equal(target.selected(), "@all");
  assert.equal(hint.hidden, true);
  assert.equal($("#board-body").value, "");
});

test("P2-02 whip success preserves in-flight edits, clears unchanged drafts and blocks running jobs", async t => {
  const { $, state, hold, calls } = await mount(t);
  const note = $("#whip-note");
  const send = $("#btn-send-whip");
  const toggle = $("#btn-toggle-whip");
  toggle.click();
  note.input("abc");
  const edited = hold("sendMessage");
  send.click();
  assert.equal(send.disabled, true);
  assert.match(calls("sendMessage")[0].content[0].text, /^请调用 Codex Forge 的 codex_whip .*one .*abc$/);
  note.input("abc123");
  await edited();
  assert.equal(note.value, "abc123");
  assert.equal($("#whip-box").style.display, "flex");
  assert.equal(toggle.getAttribute("aria-expanded"), "true");

  const unchanged = hold("sendMessage");
  send.click();
  assert.match(calls("sendMessage")[1].content[0].text, /abc123$/);
  await unchanged();
  assert.equal(note.value, "");
  assert.equal($("#whip-box").style.display, "none");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");

  state.jobs[0] = job("one", { status: "running", finishedAt: undefined });
  $("#btn-refresh").click();
  await flush();
  assert.equal($("#events-idle-timer").hidden, false);
  toggle.click();
  note.input("another edit");
  assert.equal(send.disabled, true);
  send.emit("click"); // Also exercise the handler guard, bypassing native disabled-click suppression.
  assert.equal(calls("sendMessage").length, 2);
});

test("P1-05 cleanup locks all jobs until the first worktree request settles", async t => {
  const jobs = ["one", "two"].map(id => job(id, { canCleanupWorktree: true, workspace: { kind: "worktree" } }));
  const { $, hold, calls } = await mount(t, { jobs });
  const cleanup = $("#btn-cleanup-worktree");
  const finish = hold("app_cleanup_worktree");
  assert.equal(cleanup.hidden, false);
  cleanup.click();
  assert.equal(calls("app_cleanup_worktree")[0].job_id, "one");
  $("[data-job-id=two]").click();
  await flush();
  assert.equal($("#detail-title").textContent, "two");
  assert.equal(cleanup.hidden, false);
  assert.equal(cleanup.disabled, true);
  cleanup.emit("click");
  assert.equal(calls("app_cleanup_worktree").length, 1);
  await finish();
  assert.equal($("#detail-title").textContent, "two");
  assert.equal(cleanup.disabled, false);
  cleanup.click();
  await flush();
  assert.deepEqual(calls("app_cleanup_worktree").map(args => args.job_id), ["one", "two"]);
});

test("P1-01 history confirmation tracks scope, session and clearable count and submits once", async t => {
  for (const scope of ["session", "all"]) {
    await t.test(scope, async t => {
      const jobs = [
        job("one"), job("two"), job("three", { sessionId: "B" }),
        job("busy", { status: "running", finishedAt: undefined }),
        ...["u1", "u2", "u3"].map(id => job(id, { sessionId: undefined })),
      ];
      const { $, state, session, poll, calls, hold } = await mount(t, { jobs });
      const clear = $("#btn-clear-history");
      const confirm = $("#btn-clear-history-confirm");
      const selectScope = async next => {
        $("[data-scope=" + next + "]").click();
        await flush();
        assert.equal($("[data-scope=" + next + "]").getAttribute("aria-selected"), "true");
      };
      const expanded = open => {
        assert.equal($("#clear-history-confirm").hidden, !open);
        assert.equal(clear.getAttribute("aria-expanded"), String(open));
      };
      const open = count => {
        expanded(false);
        clear.click();
        expanded(true);
        assert.equal(calls("app_clear_history").length, 0);
        assert.equal($("#clear-history-warning").textContent, scope === "all"
          ? "将永久清除 " + count + " 条未绑定任何会话的已结束任务记录。所有已绑定会话的记录、运行中任务及仍有关联 Worktree 的任务均会保留。此操作无法撤销。"
          : "将永久清除当前会话的 " + count + " 条历史记录，操作不可恢复。");
      };

      await selectScope(scope);
      const count = scope === "all" ? 3 : 2;
      open(count);
      await poll();
      expanded(true);
      const changing = jobs[scope === "all" ? 5 : 1];
      changing.status = "running";
      changing.finishedAt = undefined;
      await poll();
      expanded(false);
      confirm.emit("click");
      open(count - 1);
      // Check before the next snapshot can independently invalidate the count.
      const finishScope = hold("app_get_snapshot");
      await selectScope(scope === "all" ? "session" : "all");
      expanded(false);
      await finishScope();
      await selectScope(scope);
      open(count - 1);
      const finishSession = hold("app_get_snapshot");
      await session.choose("B");
      expanded(false);
      await finishSession();

      await session.choose("A");
      await selectScope(scope);
      open(count - 1);
      const finish = hold("app_clear_history");
      assert.equal(confirm.textContent, "确认清空");
      confirm.click();
      expanded(false);
      assert.equal(clear.disabled, true);
      assert.equal(confirm.disabled, true);
      clear.emit("click");
      confirm.emit("click");
      const expected_signature = snapshot(state, { scope, session_id: "A" }).history.clearSignature;
      assert.ok(expected_signature);
      assert.deepEqual(calls("app_clear_history"), [{ scope, session_id: "A", expected_signature }]);
      await finish();
      expanded(false);
      assert.equal(calls("app_clear_history").length, 1);
      assert.equal(state.jobs.length, jobs.length - (count - 1));
      assert.ok(state.jobs.includes(changing));
    });
  }
});

test("P2-03/04 session running count, event truncation and session-local filters", async t => {
  const busy = { sessionId: "B", status: "running", finishedAt: undefined };
  const jobs = [job("one", { eventCount: 7 }), job("two", busy), job("three", busy)];
  const messages = ["note", "question"].map(type => ({
    id: type, from: "backend", to: "all", ts, type, body: type + " body",
  }));
  const { $, state, session, poll } = await mount(t, { jobs, messages });
  const summary = $("#jobs-summary");
  const notice = $("#events-notice");
  assert.equal($("#engine-text").textContent, "施工中 · 2");
  assert.equal(summary.textContent, "当前会话 1 · 施工中 0");
  assert.equal(notice.hidden, false);
  assert.equal(notice.textContent, "仅显示最近 2 条事件（当前已保存 7 条）");
  state.directory = ["B"];
  jobs[0].events.push({ ts, type: "patch", text: "edit" });
  jobs[0].eventCount = 8;
  await poll();
  assert.equal(summary.textContent, "当前会话 1");
  assert.equal(notice.hidden, false);
  assert.equal(notice.textContent, "仅显示最近 3 条事件（当前已保存 8 条）");
  state.directory = ["A", "B"];
  jobs[0].eventCount = jobs[0].events.length;
  jobs.push(job("four"));
  await poll();
  assert.equal(notice.hidden, true);

  function checkFilter(group, attr, expected) {
    const pills = $(group).querySelectorAll("button[" + attr + "]");
    assert.ok(pills.some(pill => pill.getAttribute(attr) === expected));
    for (const pill of pills) {
      const selected = pill.getAttribute(attr) === expected;
      assert.equal(pill.classList.contains("active"), selected);
      assert.equal(pill.getAttribute("aria-pressed"), String(selected));
    }
  }
  $("[data-event-filter=cmd]").click();
  $("[data-job-id=four]").click();
  await flush();
  assert.equal($("#detail-title").textContent, "four");
  checkFilter("#events-toolbar", "data-event-filter", "cmd");
  assert.match($("#tab-events").textContent, /command/);
  assert.doesNotMatch($("#tab-events").textContent, /lookup/);
  $("#view-board").click();
  await flush();
  $("[data-board-filter=alert]").click();
  checkFilter("#board-filters", "data-board-filter", "alert");
  assert.match($("#board-messages").textContent, /question body/);
  assert.doesNotMatch($("#board-messages").textContent, /note body/);

  await session.choose("B");
  checkFilter("#board-filters", "data-board-filter", "all");
  checkFilter("#events-toolbar", "data-event-filter", "all");
  assert.match($("#board-messages").textContent, /note body/);
  $("#view-jobs").click();
  assert.equal(summary.textContent, "当前会话 2 · 施工中 2");
  assert.match($("#tab-events").textContent, /lookup/);
});

test("Batch4 UI-H01/M07 field-level settings save never overwrites unmodified sandbox and validates capabilities", async t => {
  const { $, state, calls, poll } = await mount(t, {
    settings: { ...settings, model: "gpt-6.3-astra", reasoningEffort: "high", sandbox: "danger-full-access", revision: 1 },
    models: [
      { id: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", efforts: ["low", "high", "max"] },
      { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", efforts: ["low", "high"] },
    ],
  });

  // Another pane lowered sandbox to read-only before our next poll; saving only model must NOT send sandbox.
  $("#settings-toggle").click();
  state.settings = { ...state.settings, sandbox: "read-only", revision: 2, writeId: "another-pane" };
  $("#input-model").input("gpt-6.2-sol");
  $("#btn-save-settings").click();
  await flush();
  assert.equal(calls("app_update_settings").length, 1);
  assert.equal(calls("app_update_settings")[0].model, "gpt-6.2-sol");
  assert.equal("sandbox" in calls("app_update_settings")[0], false);
  assert.equal(calls("app_update_settings")[0].expected_revision, 1);
  assert.equal(calls("app_update_settings")[0].expected_write_id, "initial");
  assert.equal($("#input-model").value, "gpt-6.2-sol");
  assert.match($("#save-toast").textContent, /已保留草稿/);
  assert.equal($("#sandbox-seg").querySelector("[data-sandbox=read-only]").classList.contains("active"), true);

  // Explicit escalation to danger-full-access opens confirm, and server revision change invalidates it.
  $("#sandbox-seg").querySelector("[data-sandbox=danger-full-access]").click();
  $("#btn-save-settings").click();
  await flush();
  assert.equal($("#danger-confirm").hidden, false);
  assert.equal(calls("app_update_settings").length, 2);
  assert.equal(calls("app_update_settings")[1].expected_write_id, "another-pane");
  assert.equal(state.settings.sandbox, "read-only");
  state.settings = { ...state.settings, revision: 3, writeId: "newer" };
  await poll();
  assert.equal($("#danger-confirm").hidden, true);
  $("#btn-danger-confirm").emit("click");
  await flush();
  assert.equal(calls("app_update_settings").length, 2);

  // Model catalog shrinking to drop selected effort blocks saving stale effort (UI-M07).
  $("#sandbox-seg").querySelector("[data-sandbox=read-only]").click();
  $("#input-model").input("gpt-6.3-astra");
  $("#effort-seg").querySelector("[data-effort=max]").click();
  state.models = [{ id: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", efforts: ["low"] }];
  await poll();
  $("#btn-save-settings").click();
  await flush();
  assert.equal(calls("app_update_settings").length, 2);
  assert.match($("#save-toast").textContent, /不支持思考强度 max/);
});

test("Batch4 UI-H02 history candidate swap at same count and board seq/view change invalidate confirmations", async t => {
  const jobs = [
    job("a"),
    job("b", { status: "running", finishedAt: undefined }),
  ];
  const { $, state, calls, poll } = await mount(t, { jobs });
  $("#btn-clear-history").click();
  assert.equal($("#clear-history-confirm").hidden, false);

  // Delete job 'a' and complete job 'b' so clearable stays 1, but candidate set changed.
  state.jobs = [job("b", { status: "completed", finishedAt: ts })];
  await poll();
  assert.equal($("#clear-history-confirm").hidden, true);
  $("#btn-clear-history-confirm").emit("click");
  await flush();
  assert.equal(calls("app_clear_history").length, 0);

  // Board clear confirm must close on view switch and on board.seq increment.
  $("#view-board").click();
  await flush();
  $("#btn-board-clear").click();
  assert.equal($("#board-confirm").hidden, false);
  $("#view-jobs").click();
  assert.equal($("#board-confirm").hidden, true);
  $("#view-board").click();
  await flush();
  $("#btn-board-clear").click();
  assert.equal($("#board-confirm").hidden, false);
  state.boardSeq = 2;
  await poll();
  assert.equal($("#board-confirm").hidden, true);
  assert.match($("#board-toast").textContent, /清空确认已失效/);
  $("#btn-board-confirm").emit("click");
  await flush();
  assert.equal(calls("app_board_clear").length, 0);
});

test("Batch4 UI-M01/M02 host-rejected manual session switch rolls back draft and tool error/cancel resumes polling", async t => {
  let rejectB = true;
  const { $, calls, dropdown, session, bindings, app, timeouts, poll } = await mount(t, {
    toolHandler(name, args) {
      if (name === "app_get_snapshot" && args.session_id === "B" && rejectB) {
        return { isError: true, content: [{ text: "session_id does not match the current conversation" }] };
      }
    },
  });
  $("#view-board").click();
  await flush();
  const target = dropdown("#board-target");
  await target.choose("@backend");
  $("#board-body").input("unsent draft");

  // Manually choose B while host rejects it: must roll back to A and preserve board draft/target.
  const trigger = $("#session-select").querySelector(".ui-select-trigger");
  const menu = $("#" + trigger.getAttribute("aria-controls"));
  trigger.click();
  menu.children.find(node => node.querySelector(".ui-select-option-label").textContent === "B").click();
  await flush();
  assert.equal(bindings.boundSessionId, "A");
  assert.equal(session.selected(), "A");
  assert.equal($("#board-body").value, "unsent draft");
  assert.equal(bindings.boardTargetDropdown.getValue(), "backend");
  assert.match($("#board-toast").textContent, /session_id does not match/);

  // Tool input resets binding and clears poll timer; subsequent error or cancel must resume polling.
  rejectB = false;
  app.ontoolinput({ arguments: { session_id: "B" } });
  assert.equal(bindings.pollTimer, null);
  app.ontoolresult({ isError: true });
  assert.ok(bindings.pollTimer !== null);
  await poll(2); // Poll while unbound discovers activeSessionId "A" and immediately fetches bound snapshot.
  assert.equal(bindings.boundSessionId, "A");

  app.ontoolinput({ arguments: { session_id: "B" } });
  assert.equal(bindings.pollTimer, null);
  app.ontoolcancelled();
  assert.ok(bindings.pollTimer !== null);
});

test("Batch4 UI-M05/M06/M08/M10 refresh mid-abort keeps error, model refresh allows polling, quota clamps & board locks busy", async t => {
  const { $, state, calls, hold, poll } = await mount(t, {
    jobs: [job("one", {
      status: "running", finishedAt: undefined, whipCount: 0,
      responses: [{ whipCount: 0, text: "round 0 reply", ts, status: "running" }],
    })],
    toolHandler(name) {
      if (name === "app_abort_job") return { isError: true, content: [{ text: "abort rejected" }] };
    },
  });

  // UI-M05: manual refresh during in-flight abort must not re-enable abort or swallow error toast.
  const finishAbort = hold("app_abort_job");
  $("#btn-abort-job").click();
  assert.equal($("#btn-abort-job").disabled, true);
  $("#btn-refresh").click();
  await flush();
  assert.equal($("#btn-abort-job").disabled, true);
  await finishAbort();
  assert.equal($("#btn-abort-job").disabled, false);
  assert.equal($("#markdown-status").textContent, "abort rejected");

  // UI-M06: refresh_models does not block polling, and whipCount bump clears stale responses and re-fetches.
  $("[data-tab=response]").click();
  await flush();
  assert.match($("#tab-response").textContent, /round 0 reply/);
  const finishModels = hold("app_control_engine");
  $("#btn-engine").click();
  state.jobs[0] = job("one", { status: "running", finishedAt: undefined, whipCount: 1 });
  await poll(2); // Poll sees whipCount 0 -> 1 without responses and triggers immediate detail refresh.
  assert.doesNotMatch($("#tab-response").textContent, /round 0 reply/);
  await finishModels();

  // UI-M08: out-of-range and non-numeric quota values are clamped/dropped, stale marker shown.
  state.quota = {
    status: "stale",
    primary: { remainingPercent: 135, windowDurationMins: 300 },
    secondary: { remainingPercent: "99\" onclick=x", windowDurationMins: 10080 },
  };
  await poll();
  assert.match($("#quota-strip").textContent, /5h 100% \(旧\)/);
  assert.doesNotMatch($("#quota-strip").textContent, /onclick/);

  // UI-M10: board buttons disabled during in-flight post, ignoring duplicate submits.
  $("#view-board").click();
  await flush();
  $("#board-body").input("hello board");
  const finishPost = hold("app_board_post");
  $("#board-composer").emit("submit");
  assert.equal($("#btn-board-post").disabled, true);
  assert.equal($("#btn-board-clear").disabled, true);
  $("#board-composer").emit("submit");
  assert.equal(calls("app_board_post").length, 1);
  assert.ok(calls("app_board_post")[0].request_id);
  await finishPost();
  assert.equal($("#btn-board-post").disabled, false);
  assert.equal($("#btn-board-clear").disabled, false);
  assert.equal($("#board-toast").textContent, "留言已发布");
});
