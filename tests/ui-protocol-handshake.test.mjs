import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { callTool, createScenario, postBoardMessage } from "../scripts/e2e-ui-browser.mjs";
import { job, mount, settings, snapshot } from "./ui-harness.mjs";

const writes = ui => ui.calls("app_update_settings");
const reply = state => ({ structuredContent: snapshot(state) });
const alternate = {
  ...settings, revision: 17, writeId: "remote", model: "remote-model", reasoningEffort: "low",
  sandbox: "read-only", serviceTier: "default", dragonSpeakLevel: "L3", cacheKeepAlive: true, renderMarkdown: true,
};

function assertControls({ $, bindings }, expected) {
  assert.equal($("#input-model").value, expected.model);
  assert.ok($("#settings-summary").textContent.startsWith(expected.model + " · " + expected.reasoningEffort));
  const tiers = $("#service-tier-seg").querySelectorAll("[aria-pressed=true]");
  assert.deepEqual(tiers.map(b => b.dataset.serviceTier), [expected.serviceTier ?? ""]);
  for (const [key, value] of Object.entries({
    effort: expected.reasoningEffort, sandbox: expected.sandbox, "dragon-level": expected.dragonSpeakLevel,
    "keep-alive": expected.cacheKeepAlive, markdown: expected.renderMarkdown,
  })) {
    const buttons = $("#app").querySelectorAll("[data-" + key + "]");
    assert.equal(buttons.filter(b => b.getAttribute("aria-pressed") === "true").length, key === "markdown" ? 2 : 1);
    for (const button of buttons) {
      const active = button.getAttribute("data-" + key) === String(value);
      assert.equal(button.getAttribute("aria-pressed"), String(active), key);
      assert.equal(button.classList.contains("active"), active, key);
    }
  }
  assert.equal(bindings.confirmedSettings.revision, expected.revision);
  assert.equal(bindings.confirmedSettings.writeId, expected.writeId);
  assert.equal(bindings.currentSnapshot.settings.writeId, expected.writeId);
}

test("X18 two panels share one CAS store, merge clean fields on conflict and retry only on user action", async t => {
  const server = createScenario();
  server.settings = { ...settings };
  const toolHandler = (name, args) => callTool(server, name, args);
  const a = await mount(t, { toolHandler });
  const b = await mount(t, { toolHandler });
  assert.equal(a.$("#memories-policy").getAttribute("title"), "CODEX_FORGE_USE_MEMORIES");
  a.$("#settings-toggle").click();
  b.$("#settings-toggle").click();
  b.$("#input-model").input("unsaved");
  a.$("[data-sandbox=read-only]").click();
  a.$("#btn-save-settings").click();
  await flush();
  assert.equal(writes(a)[0].expected_revision, 0);
  assert.equal(writes(a)[0].expected_write_id, "initial");
  assert.equal(server.settings.revision, 1);
  b.$("#btn-save-settings").click();
  await flush();
  assert.equal(writes(b).length, 1);
  assert.equal(writes(b)[0].expected_revision, 0);
  assert.equal(writes(b)[0].expected_write_id, "initial");
  assert.equal("sandbox" in writes(b)[0], false);
  assert.equal(server.settings.model, settings.model);
  assert.match(b.$("#save-toast").textContent, /保留草稿/);
  assertControls(b, { ...server.settings, model: "unsaved" });
  await b.poll();
  assert.equal(writes(b).length, 1);
  b.$("#btn-save-settings").click();
  await flush();
  assert.equal(writes(b)[1].expected_revision, 1);
  assert.equal(writes(b)[1].expected_write_id, "write-1");
  assert.equal("sandbox" in writes(b)[1], false);
  assert.equal(server.settings.model, "unsaved");
  assert.equal(server.settings.sandbox, "read-only");
  await a.poll();
  assertControls(a, server.settings);
  assertControls(b, server.settings);
});

test("X18 all four paths serialize, use the last committed identity and acknowledge the host's DragonSpeak write", async t => {
  const ui = await mount(t);
  const { $, calls, hold, state } = ui;
  $("#settings-toggle").click();
  $("#input-model").input("serial");
  const finish = hold("app_update_settings");
  $("#btn-save-settings").click();
  $("[data-keep-alive=true]").click();
  $("[data-markdown=true]").click();
  $("[data-dragon-level=L2]").click();
  $("[data-dragon-level=L2]").click();
  await flush();
  assert.equal(writes(ui).length, 1);
  assert.equal($("#btn-save-settings").disabled, true);
  await finish();
  const patches = [{ model: "serial" }, { cache_keep_alive: true }, { render_markdown: true }, { dragon_speak_level: "L2" }];
  assert.deepEqual(writes(ui), patches.map((patch, i) => ({
    scope: "session", session_id: "A", selected_job_id: "one", ...patch,
    expected_revision: i, expected_write_id: i ? "write-" + i : "initial",
  })));
  assert.deepEqual(calls("updateModelContext"), [{ content: [{ type: "text", text: "Level L2" }] }]);
  assert.deepEqual(calls("app_ack_dragon_context"), [{ session_id: "A", level: "L2", revision: 4, write_id: "write-4" }]);
  assertControls(ui, state.settings);
  assert.equal(state.settings.revision, 4);
});

test("X18 legacy revision zero without writeId is explicit and the first returned writeId is adopted", async t => {
  const initial = { ...settings };
  delete initial.writeId;
  const ui = await mount(t, { settings: initial });
  ui.$("[data-markdown=true]").click();
  await flush();
  assert.equal(writes(ui)[0].expected_revision, 0);
  assert.equal("expected_write_id" in writes(ui)[0], false);
  ui.$("[data-keep-alive=true]").click();
  await flush();
  assert.equal(writes(ui)[1].expected_write_id, "write-1");
  assertControls(ui, ui.state.settings);
});

test("X18 late poll cannot undo a lower revision restore or a same-revision replacement across all controls", async t => {
  const ui = await mount(t, { settings: { ...alternate } });
  const { $, hold, state, poll, bindings } = ui;
  assertControls(ui, alternate);
  const stale = hold("app_get_snapshot", reply(state));
  await poll();
  state.settings = { ...settings, writeId: "restored" };
  $("#btn-refresh").click();
  await flush();
  assertControls(ui, state.settings);
  const generation = bindings.confirmedSettings.requestGeneration;
  await stale();
  assert.equal(bindings.confirmedSettings.requestGeneration, generation);
  assertControls(ui, state.settings);
  state.settings = { ...alternate, revision: 0, writeId: "replacement" };
  await poll();
  assertControls(ui, state.settings);
  $("[data-keep-alive=false]").click();
  await flush();
  assert.equal(writes(ui)[0].expected_revision, 0);
  assert.equal(writes(ui)[0].expected_write_id, "replacement");
});

test("X18 ontoolresult applies the entire restored snapshot synchronously and rejects older tool generations", async t => {
  const ui = await mount(t, { settings: { ...alternate } });
  const { app, state, hold, poll } = ui;
  state.settings = { ...settings, writeId: "restored" };
  const finish = hold("app_get_snapshot");
  app.ontoolinput({ arguments: { session_id: "A" } });
  app.ontoolresult(reply(state));
  assertControls(ui, state.settings);
  await finish();
  const old = reply(state);
  app.ontoolinput({ arguments: { session_id: "A" } });
  state.settings = { ...alternate, revision: 0, writeId: "same-rev" };
  await poll();
  assertControls(ui, state.settings);
  const refresh = hold("app_get_snapshot");
  app.ontoolresult(old);
  assertControls(ui, state.settings);
  await refresh();
  assertControls(ui, state.settings);
});

test("a confirmed host change makes an open foreign draft copy-only immediately", async t => {
  const { $, app, state, calls, hold } = await mount(t);
  $("#btn-toggle-whip").click();
  $("#whip-note").input("check this turn");
  const finish = hold("app_get_snapshot");
  app.ontoolinput({ arguments: { session_id: "B" } });
  app.ontoolresult({ structuredContent: snapshot(state, { session_id: "B" }) });
  const button = $("#btn-send-whip");
  assert.equal(button.textContent, "复制整改意见");
  button.click();
  await finish();
  assert.equal(calls("sendMessage").length, 0);
  assert.match(calls("writeText")[0], /job_id=one .*expected_whip_count=0.*check this turn$/);
  assert.equal($("#whip-note").value, "check this turn");
});

test("X18 a rejected tool result can refresh settings without binding its session or consuming job focus", async t => {
  const ui = await mount(t);
  const { $, app, state, bindings } = ui;
  await challenge(ui, $ => $("#input-model").input("keep-this"));
  $("#whip-note").focus();
  app.ontoolinput({ arguments: { session_id: "B", job_id: "other" } });
  app.ontoolresult({
    isError: true,
    structuredContent: {
      ...snapshot(state, { session_id: "B" }), code: "REVISION_CONFLICT", settings: { ...alternate },
    },
  });
  dangerOpen(ui, false);
  assertControls(ui, { ...alternate, model: "keep-this", sandbox: "danger-full-access" });
  assert.equal(bindings.hostSessionId, "A");
  assert.equal(bindings.boundSessionId, "A");
  assert.equal($("#detail-title").textContent, "one");
  assert.match($("#save-toast").textContent, /已保留草稿/);
});

test("X18 a delayed write and its finally cannot attach or restore an older high-revision DragonSpeak level", async t => {
  const ui = await mount(t, { settings: { ...alternate } });
  const { $, hold, state, calls } = ui;
  const captured = reply(state);
  captured.structuredContent.settings = { ...alternate, revision: 18, writeId: "late", dragonSpeakLevel: "L1" };
  captured.structuredContent.dragonSpeakContextText = "late";
  const finish = hold("app_update_settings", captured);
  $("[data-dragon-level=L1]").click();
  state.settings = { ...settings, writeId: "restore" };
  $("#btn-refresh").click();
  await flush();
  assertControls(ui, state.settings);
  await finish();
  assertControls(ui, state.settings);
  assert.equal(calls("updateModelContext").length, 0);
  assert.equal(calls("app_ack_dragon_context").length, 0);
  assert.equal($("[data-dragon-level=L1]").getAttribute("aria-disabled"), "false");
});

test("X18 a poll that saw the write first still allows a matching save to retire only unchanged edits", async t => {
  const ui = await mount(t);
  const { $, state, hold, bindings } = ui;
  $("#settings-toggle").click();
  $("#input-model").input("submitted");
  $("[data-effort=low]").click();
  state.settings = { ...settings, model: "submitted", reasoningEffort: "low", revision: 1, writeId: "committed" };
  const finish = hold("app_update_settings", reply(state));
  $("#btn-save-settings").click();
  $("#input-model").input("still-editing");
  state.jobs[0].title = "newer detail";
  $("#btn-refresh").click();
  await flush();
  const accepted = bindings.confirmedSettings;
  assert.equal(accepted.writeId, "committed");
  await finish();
  assert.equal(bindings.confirmedSettings, accepted);
  assert.equal($("#detail-title").textContent, "newer detail");
  assert.match($("#save-toast").textContent, /已保存/);
  assertControls(ui, { ...state.settings, model: "still-editing" });
  $("#btn-save-settings").click();
  await flush();
  assert.deepEqual(writes(ui)[1], {
    scope: "session", session_id: "A", selected_job_id: "one", model: "still-editing",
    expected_revision: 1, expected_write_id: "committed",
  });
});

test("X18 a matching late receipt completes the write without replaying stale auxiliary data", async t => {
  const ui = await mount(t);
  const { $, state, hold, bindings, poll } = ui;
  $("#settings-toggle").click();
  $("#input-model").input("submitted");
  state.settings = { ...settings, model: "submitted", revision: 1, writeId: "same" };
  const captured = reply(state);
  captured.structuredContent.selectedJob.title = "stale detail";
  const finish = hold("app_update_settings", captured);
  $("#btn-save-settings").click();
  state.jobs.push(job("new"));
  $("#quota-strip").click();
  await flush();
  const accepted = bindings.confirmedSettings;
  assert.equal(accepted.writeId, "same");
  await finish();
  assert.equal(bindings.confirmedSettings, accepted);
  assert.equal($("#detail-title").textContent, "one");
  assert.equal(bindings.currentSnapshot.history.clearable, 1);
  assert.equal($("#btn-clear-history").disabled, true);
  $("#btn-save-settings").click();
  await flush();
  assert.equal(writes(ui).length, 1);
  assert.match($("#save-toast").textContent, /未改动/);
  await poll();
  assert.equal(bindings.currentSnapshot.history.clearable, 2);
  assert.equal($("#btn-clear-history").disabled, false);
});

test("X18 a matching late DragonSpeak write attaches and acknowledges exactly once even after refresh", async t => {
  const ui = await mount(t);
  const { $, hold, state, calls, bindings } = ui;
  state.settings = { ...settings, dragonSpeakLevel: "L2", revision: 1, writeId: "published" };
  const captured = reply(state);
  captured.structuredContent.dragonSpeakContextText = "confirmed L2";
  const finish = hold("app_update_settings", captured);
  $("[data-dragon-level=L2]").click();
  state.jobs[0].title = "fresh";
  $("#btn-refresh").click();
  await flush();
  const accepted = bindings.confirmedSettings;
  assert.equal(accepted.writeId, "published");
  assert.equal(calls("updateModelContext").length, 0);
  await finish();
  assert.equal(bindings.confirmedSettings, accepted);
  assert.equal($("#detail-title").textContent, "fresh");
  assert.deepEqual(calls("updateModelContext"), [{ content: [{ type: "text", text: "confirmed L2" }] }]);
  assert.deepEqual(calls("app_ack_dragon_context"), [{ session_id: "A", level: "L2", revision: 1, write_id: "published" }]);
});

test("X18 a late save with a different writeId at the same revision does not retire a draft", async t => {
  const ui = await mount(t);
  const { $, hold, state } = ui;
  $("#input-model").input("draft");
  state.settings = { ...settings, revision: 1, writeId: "overwritten", model: "draft" };
  const finish = hold("app_update_settings", reply(state));
  $("#btn-save-settings").click();
  state.settings = { ...alternate, revision: 1 };
  $("#btn-refresh").click();
  await flush();
  await finish();
  assertControls(ui, { ...alternate, model: "draft", revision: 1 });
  $("#btn-save-settings").click();
  await flush();
  assert.equal(writes(ui)[1].model, "draft");
  assert.equal(writes(ui)[1].expected_write_id, "remote");
});

test("X18 a legacy rollback reusing revision 6 keeps the entire draft if any submitted value differs", async t => {
  const initial = { ...settings, writeId: undefined, revision: 5 };
  const saved = { ...initial, revision: 6, model: "draft", reasoningEffort: "low", serviceTier: "priority", sandbox: "read-only" };
  for (const field of ["model", "reasoningEffort", "serviceTier", "sandbox"]) {
    const ui = await mount(t, { settings: initial });
    const { $, state, hold, bindings } = ui;
    $("#settings-toggle").click();
    $("#input-model").input(saved.model);
    $("[data-effort=low]").click();
    $("#service-tier-seg").children.find(b => b.dataset.serviceTier === "priority").click();
    $("[data-sandbox=read-only]").click();
    state.settings = saved;
    const finish = hold("app_update_settings", reply(state));
    $("#btn-save-settings").click();
    const [submitted] = writes(ui);
    assert.deepEqual(submitted, {
      scope: "session", session_id: "A", selected_job_id: "one", expected_revision: 5,
      model: "draft", reasoning_effort: "low", service_tier: "priority", sandbox: "read-only",
    });
    state.settings = { ...saved, [field]: initial[field] };
    $("#btn-refresh").click();
    await flush();
    await finish();
    assert.equal(bindings.confirmedSettings.settings[field], initial[field], field);
    assert.doesNotMatch($("#save-toast").textContent, /已保存/, field);
    assertControls(ui, saved);
    $("#btn-save-settings").click();
    await flush();
    assert.deepEqual(writes(ui)[1], { ...submitted, expected_revision: 6 }, field);
  }
});

test("X18 a matching legacy receipt accepts canonical tier aliases and ignores unrelated settings", async t => {
  const ui = await mount(t, { settings: { ...settings, writeId: undefined, revision: 5 } });
  const { $, state, hold } = ui;
  $("#settings-toggle").click();
  $("#service-tier-seg").children.find(b => b.dataset.serviceTier === "priority").click();
  state.settings = { ...state.settings, revision: 6, serviceTier: "priority" };
  const finish = hold("app_update_settings", reply(state));
  $("#btn-save-settings").click();
  state.settings = { ...state.settings, serviceTier: "fast", model: "other-panel" };
  $("#btn-refresh").click();
  await flush();
  await finish();
  assert.match($("#save-toast").textContent, /已保存/);
  assertControls(ui, { ...state.settings, serviceTier: "priority" });
  $("#btn-save-settings").click();
  assert.equal(writes(ui).length, 1);
  assert.match($("#save-toast").textContent, /未改动/);
});

test("X18 same-revision legacy toggle receipts cannot restore rolled-back controls or attach DragonSpeak", async t => {
  for (const [selector, field, value] of [
    ["[data-keep-alive=false]", "cacheKeepAlive", false],
    ["[data-markdown=false]", "renderMarkdown", false],
    ["[data-dragon-level=L2]", "dragonSpeakLevel", "L2"],
  ]) {
    const ui = await mount(t, {
      settings: { ...settings, writeId: undefined, revision: 5, cacheKeepAlive: true, renderMarkdown: true },
    });
    const { $, state, hold, calls } = ui;
    const restored = { ...state.settings, revision: 6 };
    state.settings = { ...restored, [field]: value };
    const receipt = reply(state);
    receipt.structuredContent.dragonSpeakContextText = "stale context";
    const finish = hold("app_update_settings", receipt);
    $(selector).click();
    state.settings = restored;
    $("#btn-refresh").click();
    await flush();
    await finish();
    assertControls(ui, restored);
    assert.doesNotMatch($("#markdown-status").textContent, /已保存/);
    assert.equal(calls("updateModelContext").length, 0);
    assert.equal(calls("app_ack_dragon_context").length, 0);
  }
});

for (const outcome of ["cancelled", "consumed", "unpaired conflict"]) {
  test("X18 " + outcome + " tool result requests a fresh snapshot without applying unpaired settings", async t => {
    const ui = await mount(t);
    const { $, state, app, hold, bindings, calls } = ui;
    const stale = { structuredContent: snapshot(state, { session_id: "B" }) };
    if (outcome === "unpaired conflict") {
      stale.isError = true;
      stale.structuredContent.code = "REVISION_CONFLICT";
    } else {
      app.ontoolinput({ arguments: { session_id: "A" } });
      if (outcome === "cancelled") app.ontoolcancelled();
      else app.ontoolresult(reply(state));
      await flush();
    }
    state.settings = { ...alternate };
    $("#btn-refresh").click();
    await flush();
    const accepted = bindings.confirmedSettings;
    const count = calls("app_get_snapshot").length;
    const finish = hold("app_get_snapshot");
    app.ontoolresult(stale);
    assert.equal(bindings.confirmedSettings, accepted);
    assert.equal(bindings.boundSessionId, "A");
    assert.equal(bindings.hostSessionId, "A");
    assertControls(ui, alternate);
    assert.equal(calls("app_get_snapshot").length, count + 1);
    assert.equal(calls("app_get_snapshot").at(-1).session_id, "A");
    state.settings = { ...settings, writeId: "verified-restore" };
    await finish();
    assertControls(ui, state.settings);
    assert.equal(bindings.confirmedSettings.requestGeneration, accepted.requestGeneration + 1);
  });
}

async function cancelBeforeRollback(t, isError = false) {
  const ui = await mount(t, {
    jobs: [job("one"), job("target"), job("other", { sessionId: "B" })],
    settings: { ...alternate, revision: 8 },
  });
  ui.app.ontoolinput({ arguments: { session_id: "A" } });
  const late = reply(ui.state);
  if (isError) {
    late.isError = true;
    late.structuredContent.code = "REVISION_CONFLICT";
  }
  ui.app.ontoolcancelled();
  ui.state.settings = { ...settings, revision: 0, writeId: "restored" };
  await ui.poll();
  assertControls(ui, ui.state.settings);
  return { ui, late };
}

for (const isError of [false, true]) {
  test("X18 a cancelled " + (isError ? "conflict" : "success") + " cannot borrow a later input's generation after rollback", async t => {
    const { ui, late } = await cancelBeforeRollback(t, isError);
    const { $, state, app, calls, hold, bindings } = ui;
    const restored = bindings.confirmedSettings;
    assert.equal(restored.revision, 0);
    app.ontoolinput({ arguments: { session_id: "A", job_id: "target" } });
    const count = calls("app_get_snapshot").length;
    const finish = hold("app_get_snapshot");
    app.ontoolresult(late);
    assert.equal(bindings.confirmedSettings, restored);
    assertControls(ui, state.settings);
    assert.equal(calls("app_get_snapshot").length, count + 1);
    const firstTarget = isError ? "one" : "target";
    assert.equal(calls("app_get_snapshot").at(-1).job_id, firstTarget);
    await finish();
    assertControls(ui, state.settings);
    assert.equal($("#detail-title").textContent, firstTarget);
    app.ontoolresult(reply(state));
    await flush();
    assert.equal($("#detail-title").textContent, "target");
    assert.equal(calls("app_get_snapshot").at(-1).job_id, "target");
    // The next paired call can once again publish settings immediately.
    state.settings = { ...alternate, revision: 1, writeId: "new" };
    app.ontoolinput({ arguments: { session_id: "A" } });
    app.ontoolresult(reply(state));
    assertControls(ui, state.settings);
    await flush();
  });

  test("X18 session B cannot release A's cancelled " + (isError ? "conflict" : "success") + " or corrupt the next CAS", async t => {
    const { ui, late } = await cancelBeforeRollback(t, isError);
    const { $, state, app, calls, hold, bindings } = ui;
    const restored = bindings.confirmedSettings;
    app.ontoolinput({ arguments: { session_id: "B" } });
    app.ontoolresult({ structuredContent: snapshot(state, { session_id: "B" }) });
    assert.ok(bindings.confirmedSettings.requestGeneration > restored.requestGeneration);
    await flush();
    assert.equal(bindings.boundSessionId, "B");
    assert.equal($("#detail-title").textContent, "other");
    const accepted = bindings.confirmedSettings;
    assert.equal(accepted.revision, 0);
    assert.equal(accepted.writeId, "restored");
    app.ontoolinput({ arguments: { session_id: "A", job_id: "target" } });
    const before = calls("app_get_snapshot").length;
    const finish = hold("app_get_snapshot");
    app.ontoolresult(late);
    assert.equal(bindings.confirmedSettings, accepted);
    assert.equal(calls("app_get_snapshot").length, before + 1);
    // Dispatch before the fresh snapshot can conceal a transient rollback of the CAS fields.
    $("#input-model").input("after-restore");
    $("#btn-save-settings").click();
    assert.equal(writes(ui).length, 1);
    assert.equal(writes(ui)[0].expected_revision, 0);
    assert.equal(writes(ui)[0].expected_write_id, "restored");
    await flush();
    await finish();
    assert.equal(state.settings.model, "after-restore");
    assert.equal(bindings.confirmedSettings.revision, 1);
  });
}

for (const order of [["new"], ["old", "new"], ["new", "old"], ["conflict", "new"], ["new", "conflict"]]) {
  test("X18 a cancelled session still focuses the current job on " + order.join(" then ") + " before refresh", async t => {
    const { ui, late } = await cancelBeforeRollback(t, order.includes("conflict"));
    const { $, state, app, hold, calls, bindings, poll } = ui;
    $("#view-board").click();
    await flush();
    const accepted = bindings.confirmedSettings;
    app.ontoolinput({ arguments: { session_id: "A", job_id: "target" } });
    const pending = [];
    for (const result of order) {
      pending.push(hold("app_get_snapshot"));
      app.ontoolresult(result === "new" ? reply(state) : late);
      assert.equal(bindings.confirmedSettings, accepted);
      const waitingForSuccess = result === "conflict" && pending.length === 1;
      assert.equal($("#jobs-view").hidden, waitingForSuccess);
      assert.deepEqual(calls("app_get_snapshot").at(-1), {
        scope: "session", filter: "all", session_id: "A", job_id: waitingForSuccess ? "one" : "target",
      });
    }
    for (const finish of pending.reverse()) await finish();
    assert.equal($("#detail-title").textContent, "target");
    assert.equal($("#jobs-list").document.activeElement, $("[data-job-id=target]"));
    assertControls(ui, state.settings);
    await poll();
    assert.equal(calls("app_get_snapshot").at(-1).job_id, "target");
    assert.equal($("#detail-title").textContent, "target");
    assert.equal(bindings.confirmedSettings.revision, 0);
  });
}

test("X18 an on-time success and its full refresh cannot account for an outstanding cancelled result", async t => {
  const { ui, late } = await cancelBeforeRollback(t);
  const { $, state, app, bindings, calls, hold } = ui;
  app.ontoolinput({ arguments: { session_id: "A", job_id: "target" } });
  app.ontoolresult(reply(state));
  await flush();
  assert.equal($("#detail-title").textContent, "target");
  const accepted = bindings.confirmedSettings;
  app.ontoolinput({ arguments: { session_id: "A", job_id: "one" } });
  const finish = hold("app_get_snapshot");
  app.ontoolresult(late);
  assert.equal(bindings.confirmedSettings, accepted);
  assert.equal(calls("app_get_snapshot").at(-1).job_id, "one");
  await finish();
  assert.equal($("#detail-title").textContent, "one");
  assertControls(ui, state.settings);
});

test("X18 a cancellation without session metadata protects both A and B while honoring each new target", async t => {
  const ui = await mount(t, { jobs: [job("one"), job("target"), job("other", { sessionId: "B" })] });
  const { $, state, app, bindings, calls, hold } = ui;
  app.ontoolinput({ arguments: { job_id: "one" } });
  app.ontoolcancelled();
  for (const [session_id, job_id] of [["B", "other"], ["A", "target"]]) {
    const before = bindings.confirmedSettings;
    app.ontoolinput({ arguments: { session_id, job_id } });
    const finish = hold("app_get_snapshot");
    app.ontoolresult({ structuredContent: { ...snapshot(state, { session_id }), settings: alternate } });
    assert.equal(bindings.confirmedSettings, before);
    assert.deepEqual(calls("app_get_snapshot").at(-1), { scope: "session", filter: "all", session_id, job_id });
    await finish();
    assert.equal($("#detail-title").textContent, job_id);
    assertControls(ui, state.settings);
  }
});

test("X18 a cancelled B waits through an unrelated A lookup and binds on the first valid B result", async t => {
  const { $, app, state, bindings, calls, hold } = await mount(t, {
    jobs: [job("one"), job("default", { sessionId: "B" }), job("target", { sessionId: "B" })],
  });
  app.ontoolinput({ arguments: { session_id: "B" } });
  app.ontoolcancelled();
  app.ontoolinput({ arguments: { session_id: "B", job_id: "target" } });
  app.ontoolresult({ structuredContent: { activeSessionId: "B", settings: alternate } });
  await flush(); // The host's implicit lookup still returns A.
  assert.equal(bindings.boundSessionId, null);
  assert.equal(bindings.hostSessionId, "A");
  assert.equal(bindings.confirmedSettings.revision, 0);
  app.ontoolresult(reply(state));
  assert.equal(bindings.boundSessionId, null);
  const finish = hold("app_get_snapshot");
  app.ontoolresult({ structuredContent: { ...snapshot(state, { session_id: "B" }), settings: alternate } });
  assert.equal(bindings.boundSessionId, "B");
  assert.equal(bindings.hostSessionId, "B");
  assert.equal(bindings.confirmedSettings.revision, 0);
  assert.deepEqual(calls("app_get_snapshot").at(-1), { scope: "session", filter: "all", session_id: "B", job_id: "target" });
  await finish();
  assert.equal($("#detail-title").textContent, "target");
  assert.equal(bindings.confirmedSettings.writeId, "initial");
});

test("X18 matching host metadata can restore B after an ambiguous failure without consuming the tool focus", async t => {
  const { $, app, state, bindings, poll } = await mount(t, {
    jobs: [job("one"), job("default", { sessionId: "B" }), job("target", { sessionId: "B" })],
  });
  app.ontoolinput({ arguments: { session_id: "B" } });
  app.ontoolcancelled();
  app.ontoolinput({ arguments: { session_id: "B", job_id: "target" } });
  app.ontoolresult({ isError: true });
  await flush();
  assert.equal(bindings.boundSessionId, null);
  state.initialSession = "B";
  await poll(2);
  assert.equal(bindings.hostSessionId, "B");
  assert.equal(bindings.boundSessionId, "B");
  assert.equal($("#detail-title").textContent, "default");
  app.ontoolresult(reply(state));
  await flush();
  assert.equal($("#detail-title").textContent, "target");
});

test("X18 an error for session A leaves B's pending tool input and requested focus intact", async t => {
  for (const cancelled of [false, true]) {
    const ui = await mount(t, { jobs: [job("one"), job("default", { sessionId: "B" }), job("target", { sessionId: "B" })] });
    const { $, app, state, bindings, calls, hold } = ui;
    if (cancelled) {
      app.ontoolinput({ arguments: { session_id: "A" } });
      app.ontoolcancelled();
    }
    app.ontoolinput({ arguments: { session_id: "B", job_id: "target" } });
    const before = bindings.confirmedSettings;
    const count = calls("app_get_snapshot").length;
    app.ontoolresult({
      isError: true, structuredContent: { ...snapshot(state), settings: alternate, code: "REVISION_CONFLICT" },
    });
    assert.equal(bindings.boundSessionId, null);
    assert.equal(bindings.hostSessionId, "A");
    assert.equal(bindings.confirmedSettings, before);
    assert.equal(calls("app_get_snapshot").length, count);
    assert.notEqual(bindings.pollTimer, null);
    const finish = hold("app_get_snapshot");
    app.ontoolresult({ structuredContent: snapshot(state, { session_id: "B" }) });
    assert.equal(bindings.boundSessionId, "B");
    assert.equal(bindings.hostSessionId, "B");
    assert.deepEqual(calls("app_get_snapshot").at(-1), { scope: "session", filter: "all", session_id: "B", job_id: "target" });
    await finish();
    assert.equal($("#detail-title").textContent, "target");
    assert.equal($("#jobs-list").document.activeElement, $("[data-job-id=target]"));
  }
});

for (const change of ["writeId", "rollback", "host"]) {
  test("X18 DragonSpeak rechecks " + change + " after updateModelContext before acknowledgement", async t => {
    const ui = await mount(t);
    const { $, hold, state, calls, app } = ui;
    const finish = hold("updateModelContext");
    $("[data-dragon-level=L1]").click();
    await flush();
    assert.equal(calls("updateModelContext").length, 1);
    if (change === "host") {
      app.ontoolinput({ arguments: { session_id: "B" } });
      app.ontoolresult({ structuredContent: snapshot(state, { session_id: "B" }) });
    } else {
      state.settings = change === "writeId" ? { ...state.settings, writeId: "replaced" }
        : { ...alternate, writeId: "restore", revision: 0 };
      $("#btn-refresh").click();
    }
    await flush();
    await finish();
    assert.equal(calls("app_ack_dragon_context").length, 0);
    assertControls(ui, state.settings);
  });
}

test("X18 a stale DragonSpeak ack reconciles only against a full snapshot matching the replacement identity", async t => {
  const ui = await mount(t);
  const { $, state, hold, calls } = ui;
  const finish = hold("app_ack_dragon_context");
  $("[data-dragon-level=L1]").click();
  await flush();
  assert.equal(calls("app_ack_dragon_context").length, 1);
  state.settings = { ...alternate, revision: 1, writeId: "same-revision" };
  await finish();
  assertControls(ui, state.settings);
  assert.deepEqual(calls("app_ack_dragon_context"), [
    { session_id: "A", revision: 1, write_id: "write-1", level: "L1" },
    { session_id: "A", revision: 1, write_id: "same-revision", level: "L3" },
  ]);
  assert.equal(calls("updateModelContext")[1].content[0].text, "Level L3");
});

test("X18 no write_id is fabricated for a legacy DragonSpeak reply at revision zero", async t => {
  const ui = await mount(t);
  const { $, state, calls } = ui;
  state.toolHandler = name => {
    if (name !== "app_update_settings") return;
    delete state.settings.writeId;
    state.settings.dragonSpeakLevel = "L1";
    return { structuredContent: { ...snapshot(state), dragonSpeakContextText: "Level L1" } };
  };
  $("[data-dragon-level=L1]").click();
  await flush();
  assert.deepEqual(calls("app_ack_dragon_context"), [{ session_id: "A", revision: 0, level: "L1" }]);
  assertControls(ui, state.settings);
});

test("X18 a same-revision writeId conflict rolls back toggles and keeps the unsaved model", async t => {
  for (const selector of ["[data-keep-alive=true]", "[data-markdown=true]", "[data-dragon-level=L2]"]) {
    const ui = await mount(t);
    ui.$("#input-model").input("draft");
    ui.state.settings = { ...settings, writeId: "raced", reasoningEffort: "low", sandbox: "read-only" };
    ui.$(selector).click();
    await flush();
    assertControls(ui, { ...ui.state.settings, model: "draft" });
    assert.equal(writes(ui).length, 1);
    assert.equal(ui.calls("updateModelContext").length, 0);
    assert.match(ui.$("#markdown-status").textContent, /重新保存/);
  }
});

function dangerOpen(ui, open) {
  assert.equal(ui.$("#danger-confirm").hidden, !open);
  assert.equal(ui.$("#btn-save-settings").getAttribute("aria-expanded"), String(open));
}

async function challenge(ui, edit) {
  const { $, state } = ui;
  const before = structuredClone(state.settings);
  $("#settings-toggle").click();
  edit?.($);
  $("[data-sandbox=danger-full-access]").click();
  $("#btn-save-settings").click();
  dangerOpen(ui, false);
  await flush();
  dangerOpen(ui, true);
  assert.equal(writes(ui).length, 1);
  assert.equal("danger_confirmation" in writes(ui)[0], false);
  assert.deepEqual(state.settings, before);
}

test("X19 two-step escalation freezes every dirty field, submits once and preserves edits during confirmation RPC", async t => {
  const ui = await mount(t);
  const { $, state, hold, poll } = ui;
  await challenge(ui, $ => {
    $("#input-model").input("frozen");
    $("[data-effort=low]").click();
    $("#service-tier-seg").children.find(b => b.dataset.serviceTier === "default").click();
  });
  const [first] = writes(ui);
  assert.deepEqual(first, {
    scope: "session", session_id: "A", selected_job_id: "one", expected_revision: 0, expected_write_id: "initial",
    model: "frozen", reasoning_effort: "low", service_tier: "default", sandbox: "danger-full-access",
  });
  const [token] = state.dangerTickets.keys();
  assert.ok(token);
  await poll();
  dangerOpen(ui, true);
  $("#btn-save-settings").click();
  assert.equal(writes(ui).length, 1);
  // Even DOM changes without an input event must never change the authorized patch.
  $("#input-model").value = "untrusted-late-value";
  const finish = hold("app_update_settings");
  $("#btn-danger-confirm").click();
  $("#btn-danger-confirm").emit("click");
  $("#btn-save-settings").emit("click");
  dangerOpen(ui, false);
  assert.deepEqual(writes(ui), [first, { ...first, danger_confirmation: token }]);
  $("#input-model").input("next-draft");
  await finish();
  assert.equal(state.dangerTickets.size, 0);
  assert.equal(state.settings.revision, 1);
  assert.equal(state.settings.model, "frozen");
  assert.equal(state.settings.sandbox, "danger-full-access");
  assert.equal(state.settings.serviceTier, "default");
  assert.equal(state.settings.reasoningEffort, "low");
  assert.equal($("#input-model").value, "next-draft");
  $("#btn-save-settings").click();
  await flush();
  assert.deepEqual(writes(ui)[2], {
    scope: "session", session_id: "A", selected_job_id: "one", expected_revision: 1,
    expected_write_id: "write-1", model: "next-draft",
  });
  assert.equal(state.settings.model, "next-draft");
  assert.equal(state.settings.revision, 2);
});

for (const [reason, invalidate] of Object.entries({
  model: ({ $ }) => $("#input-model").input("edited"),
  effort: ({ $ }) => $("[data-effort=low]").click(),
  tier: ({ $ }) => $("#service-tier-seg").children.find(b => b.dataset.serviceTier === "default").click(),
  sandbox: ({ $ }) => $("[data-sandbox=read-only]").click(),
  session: ({ session }) => session.choose("B"),
  scope: ({ $ }) => $("[data-scope=all]").click(),
  host: ({ app, state, $ }) => {
    // The editor keeps the sidebar bound to A while the conversation changes.
    $("#whip-note").focus();
    app.ontoolinput({ arguments: { session_id: "B" } });
    app.ontoolresult({ structuredContent: snapshot(state, { session_id: "B" }) });
  },
  collapse: ({ $ }) => $("#settings-toggle").click(),
  board: ({ $ }) => $("#view-board").click(),
  cancel: ({ $ }) => $("#btn-danger-cancel").click(),
  revision: ({ state, poll }) => { state.settings.revision++; return poll(); },
  writeId: ({ state, poll }) => { state.settings.writeId = "replacement"; return poll(); },
  serverSandbox: ({ state, poll }) => { state.settings.sandbox = "read-only"; return poll(); },
})) {
  test("X19 " + reason + " invalidates a pending challenge and even a synthetic click cannot replay it", async t => {
    const ui = await mount(t);
    await challenge(ui);
    await invalidate(ui);
    await flush();
    dangerOpen(ui, false);
    ui.$("#btn-danger-confirm").emit("click");
    await flush();
    assert.equal(writes(ui).length, 1);
    assert.notEqual(ui.state.settings.sandbox, "danger-full-access");
    if (reason === "host") {
      assert.equal(ui.bindings.boundSessionId, "A");
      assert.equal(ui.bindings.hostSessionId, "B");
    }
  });
}

test("X19 expiry closes after 60 seconds and the click guard also covers a suspended timer", async t => {
  for (const runTimers of [true, false]) {
    const ui = await mount(t);
    await challenge(ui);
    ui.advance(59_999);
    dangerOpen(ui, true);
    ui.advance(1, runTimers);
    dangerOpen(ui, !runTimers);
    ui.$("#btn-danger-confirm").emit("click");
    await flush();
    dangerOpen(ui, false);
    assert.match(ui.$("#save-toast").textContent, /过期/);
    assert.equal(writes(ui).length, 1);
  }
});

test("X19 time in transit counts against the 60 second budget, including a reply already expired on arrival", async t => {
  for (const transit of [45_000, 60_000, 61_000]) {
    const ui = await mount(t);
    const { $, advance, hold } = ui;
    $("#settings-toggle").click();
    $("[data-sandbox=danger-full-access]").click();
    const finish = hold("app_update_settings");
    $("#btn-save-settings").click();
    assert.equal(writes(ui).length, 1);
    advance(transit);
    await finish();
    if (transit < 60_000) {
      dangerOpen(ui, true);
      advance(60_000 - transit - 1);
      dangerOpen(ui, true);
      advance(1);
    }
    dangerOpen(ui, false);
    assert.match($("#save-toast").textContent, /过期/);
    $("#btn-danger-confirm").emit("click");
    assert.equal(writes(ui).length, 1);
  }
});

test("X19 explicit server expiry can shorten the local deadline but never extend it", async t => {
  for (const lifetime of [0, 12_000, 90_000]) {
    const ui = await mount(t);
    const { $, state, advance, now } = ui;
    const expiresAt = now() + lifetime;
    state.toolHandler = name => name === "app_update_settings" ? {
      isError: true, structuredContent: {
        ...snapshot(state), requiresDangerConfirmation: true, dangerConfirmation: "expires", expiresAt,
      },
    } : undefined;
    $("#settings-toggle").click();
    $("[data-sandbox=danger-full-access]").click();
    $("#btn-save-settings").click();
    await flush();
    if (lifetime) {
      advance(Math.min(lifetime, 60_000) - 1);
      dangerOpen(ui, true);
      advance(1);
    }
    dangerOpen(ui, false);
    assert.match($("#save-toast").textContent, /过期/);
    assert.equal(writes(ui).length, 1);
  }
});

test("X19 late challenges cannot reopen after draft changes, collapse and reopen, or a scope round-trip", async t => {
  for (const action of ["edit", "collapse", "scope"]) {
    const ui = await mount(t);
    const { $, hold } = ui;
    $("#settings-toggle").click();
    $("[data-sandbox=danger-full-access]").click();
    const finish = hold("app_update_settings");
    $("#btn-save-settings").click();
    if (action === "edit") $("#input-model").input("after-submit");
    if (action === "collapse") {
      $("#settings-toggle").click();
      $("#settings-toggle").click();
    }
    if (action === "scope") {
      $("[data-scope=all]").click();
      await flush();
      $("[data-scope=session]").click();
      await flush();
    }
    await finish();
    dangerOpen(ui, false);
    assert.equal(writes(ui).length, 1);
    assert.equal(ui.state.settings.revision, 0);
  }
});

for (const code of ["REVISION_CONFLICT", "STALE_CONFIRMATION"]) {
  test("X19 " + code + " closes the consumed challenge, preserves dirty changes and requires a new first step", async t => {
    const ui = await mount(t);
    const { $, state } = ui;
    await challenge(ui, $ => $("#input-model").input("my-model"));
    if (code === "REVISION_CONFLICT") state.settings = { ...alternate, revision: 0 };
    else state.dangerTickets.clear();
    $("#btn-danger-confirm").click();
    await flush();
    dangerOpen(ui, false);
    assert.equal(writes(ui).length, 2);
    assert.equal($("#input-model").value, "my-model");
    assert.equal(state.settings.revision, 0);
    assert.match($("#save-toast").textContent, code === "REVISION_CONFLICT" ? /核对后重新保存/ : /失效/);
    $("#btn-danger-confirm").emit("click");
    await ui.poll();
    assert.equal(writes(ui).length, 2);
    $("#btn-save-settings").click();
    await flush();
    dangerOpen(ui, true);
    assert.equal(writes(ui).length, 3);
    assert.equal(writes(ui)[2].expected_write_id, state.settings.writeId);
    assert.equal("danger_confirmation" in writes(ui)[2], false);
  });
}

test("X19 an intervening toggle write invalidates the challenge without submitting the sandbox draft", async t => {
  const ui = await mount(t);
  await challenge(ui);
  ui.$("[data-keep-alive=true]").click();
  await flush();
  dangerOpen(ui, false);
  ui.$("#btn-danger-confirm").emit("click");
  assert.equal(writes(ui).length, 2);
  assert.equal("sandbox" in writes(ui)[1], false);
  assert.equal(ui.state.settings.cacheKeepAlive, true);
  assert.equal(ui.state.settings.sandbox, "workspace-write");
  assert.equal(ui.$("[data-sandbox=danger-full-access]").getAttribute("aria-pressed"), "true");
});

test("X19 a legacy server must receive zero elevation writes until local confirmation of the frozen patch", async t => {
  for (const writeId of [undefined, "", "   "]) {
    const ui = await mount(t, { settings: { ...settings, writeId } });
    const { $, state } = ui;
    state.toolHandler = (name, args) => {
      if (name !== "app_update_settings") return;
      state.settings = { ...state.settings, model: args.model, sandbox: args.sandbox, revision: 1 };
      return reply(state);
    };
    $("#settings-toggle").click();
    $("#input-model").input("legacy-draft");
    $("[data-sandbox=danger-full-access]").click();
    $("#btn-save-settings").click();
    await flush();
    dangerOpen(ui, true);
    assert.equal(writes(ui).length, 0);
    assert.equal(state.settings.sandbox, "workspace-write");
    $("#btn-danger-cancel").click();
    $("#btn-danger-confirm").emit("click");
    assert.equal(writes(ui).length, 0);
    $("#btn-save-settings").click();
    await flush();
    $("#input-model").input("updated-draft");
    dangerOpen(ui, false);
    $("#btn-danger-confirm").emit("click");
    assert.equal(writes(ui).length, 0);
    $("#btn-save-settings").click();
    await flush();
    dangerOpen(ui, true);
    $("#input-model").value = "unconfirmed";
    $("#btn-danger-confirm").click();
    $("#btn-danger-confirm").emit("click");
    await flush();
    dangerOpen(ui, false);
    assert.deepEqual(writes(ui), [{
      scope: "session", session_id: "A", selected_job_id: "one", expected_revision: 0,
      model: "updated-draft", sandbox: "danger-full-access",
    }]);
    assert.equal(state.settings.sandbox, "danger-full-access");
    assert.match($("#save-toast").textContent, /已保存/);
    $("#btn-save-settings").click();
    assert.match($("#save-toast").textContent, /未改动/);
  }
});

test("X19 a legacy draft toggled back to cached danger still needs approval after a remote downgrade", async t => {
  const ui = await mount(t, { settings: { ...settings, writeId: undefined, sandbox: "danger-full-access" } });
  const { $, state, bindings } = ui;
  state.toolHandler = (name, args) => {
    if (name !== "app_update_settings") return;
    state.settings = { ...state.settings, sandbox: args.sandbox, revision: 1 };
    return reply(state);
  };
  $("#settings-toggle").click();
  $("[data-sandbox=read-only]").click();
  state.settings = { ...state.settings, sandbox: "read-only" };
  $("[data-sandbox=danger-full-access]").click();
  assert.equal(bindings.confirmedSettings.settings.sandbox, "danger-full-access");
  $("#btn-save-settings").click();
  await flush();
  assert.equal(writes(ui).length, 0);
  assert.equal(state.settings.sandbox, "read-only");
  dangerOpen(ui, true);
  $("#btn-danger-confirm").click();
  await flush();
  dangerOpen(ui, false);
  assert.deepEqual(writes(ui), [{
    scope: "session", session_id: "A", selected_job_id: "one", expected_revision: 0, sandbox: "danger-full-access",
  }]);
  assert.equal(state.settings.sandbox, "danger-full-access");
});

test("X19 a first write without an ID can still receive a server challenge after local approval", async t => {
  const ui = await mount(t, { settings: { ...settings, writeId: undefined } });
  const { $, state } = ui;
  $("#settings-toggle").click();
  $("[data-sandbox=danger-full-access]").click();
  $("#btn-save-settings").click();
  await flush();
  dangerOpen(ui, true);
  assert.equal(writes(ui).length, 0);
  $("#btn-danger-confirm").click();
  await flush();
  dangerOpen(ui, true);
  assert.equal(writes(ui).length, 1);
  assert.equal("danger_confirmation" in writes(ui)[0], false);
  assert.equal(state.settings.revision, 0);
  const [token] = state.dangerTickets.keys();
  assert.ok(token);
  $("#btn-danger-confirm").click();
  await flush();
  dangerOpen(ui, false);
  assert.deepEqual(writes(ui)[1], { ...writes(ui)[0], danger_confirmation: token });
  assert.equal(state.settings.sandbox, "danger-full-access");
  assert.equal(state.settings.revision, 1);
});

test("X19 flag-only challenges and missing tokens on a server with a persisted writeId", async t => {
  for (const mode of ["flag", "missing"]) {
    const ui = await mount(t);
    const { $, state } = ui;
    state.toolHandler = (name, args) => {
      if (name !== "app_update_settings") return;
      if (args.danger_confirmation === "flag-token") {
        state.settings = { ...state.settings, sandbox: args.sandbox, revision: 1, writeId: "saved" };
        return reply(state);
      }
      return {
        isError: true, structuredContent: {
          ...snapshot(state), requiresDangerConfirmation: true, dangerConfirmation: mode === "flag" ? "flag-token" : "",
        },
      };
    };
    $("#settings-toggle").click();
    $("[data-sandbox=danger-full-access]").click();
    $("#btn-save-settings").click();
    await flush();
    dangerOpen(ui, mode === "flag");
    $("#btn-danger-confirm").emit("click");
    await flush();
    dangerOpen(ui, false);
    assert.equal(writes(ui).length, mode === "flag" ? 2 : 1);
    if (mode === "missing") {
      assert.match($("#save-toast").textContent, /确认无效/);
      assert.equal(state.settings.sandbox, "workspace-write");
    } else {
      assert.equal(state.settings.sandbox, "danger-full-access");
      assert.match($("#save-toast").textContent, /已保存/);
      $("#btn-save-settings").click();
      assert.match($("#save-toast").textContent, /未改动/);
    }
  }
});

const unbound = (id, overrides) => job(id, { sessionId: undefined, ...overrides });
async function allHistory(t, jobs) {
  const ui = await mount(t, { jobs });
  ui.$("[data-scope=all]").click();
  await flush();
  return ui;
}

test("X20 All History signs only unbound terminal jobs, ignoring bound churn and retaining worktrees and running jobs", async t => {
  const jobs = [
    job("a"), job("b", { sessionId: "B" }), unbound("done"), unbound("aborted", { status: "aborted" }),
    unbound("failed", { status: "failed" }), unbound("busy", { status: "running" }),
    unbound("work", { worktreePath: "/worktree" }), job("foreign-running", { status: "running", sessionId: "B" }),
  ];
  const { $, state, calls, bindings, poll } = await allHistory(t, jobs);
  const { clearSignature, ...counts } = bindings.currentSnapshot.history;
  assert.deepEqual(counts, { clearable: 3, running: 1, blockedByWorktree: 1 });
  assert.ok(clearSignature);
  $("#btn-clear-history").click();
  assert.equal($("#clear-history-warning").textContent,
    "将永久清除 3 条未绑定任何会话的已结束任务记录。所有已绑定会话的记录、运行中任务及仍有关联 Worktree 的任务均会保留。此操作无法撤销。");
  jobs[0].whipCount++;
  jobs[1].jobId = "foreign";
  await poll();
  assert.equal($("#clear-history-confirm").hidden, false);
  $("#btn-clear-history-confirm").click();
  $("#btn-clear-history-confirm").emit("click");
  await flush();
  assert.deepEqual(calls("app_clear_history"), [{ scope: "all", session_id: "A", expected_signature: clearSignature }]);
  assert.deepEqual(state.jobs.map(j => j.jobId), ["a", "foreign", "busy", "work", "foreign-running"]);
  assert.deepEqual(bindings.currentSnapshot.clearedJobIds, ["done", "aborted", "failed"]);
  assert.equal($("#btn-clear-history").disabled, true);
  assert.equal($("#clear-history-hint").hidden, false);
  assert.match($("#clear-history-hint").textContent, /没有可清理的未绑定历史记录/);
});

test("X20 a same-count 43rd candidate swap closes confirmation without replacing any of the 40 visible cards", async t => {
  const jobs = Array.from({ length: 42 }, (_, i) => job("bound-" + i));
  jobs.push(unbound("original"));
  const { $, calls, bindings, poll } = await allHistory(t, jobs);
  const list = $("#jobs-list");
  const cards = [...list.children];
  const before = bindings.currentSnapshot.history;
  assert.equal(cards.length, 40);
  assert.equal(before.clearable, 1);
  $("#btn-clear-history").click();
  await poll();
  assert.equal($("#clear-history-confirm").hidden, false);
  jobs[42] = unbound("replacement");
  await poll();
  assert.equal(bindings.currentSnapshot.history.clearable, before.clearable);
  assert.notEqual(bindings.currentSnapshot.history.clearSignature, before.clearSignature);
  assert.ok(cards.every((card, i) => list.children[i] === card));
  assert.equal($("#clear-history-confirm").hidden, true);
  $("#btn-clear-history-confirm").emit("click");
  assert.equal(calls("app_clear_history").length, 0);
});

test("X20 HISTORY_CONFLICT refreshes candidates, closes confirmation and requires another signed click", async t => {
  const { $, state, hold, calls, bindings } = await allHistory(t, [job("bound"), unbound("old")]);
  const before = bindings.currentSnapshot.history.clearSignature;
  $("#btn-clear-history").click();
  const finish = hold("app_clear_history");
  $("#btn-clear-history-confirm").click();
  state.jobs[1] = unbound("new");
  await finish();
  const after = bindings.currentSnapshot.history.clearSignature;
  assert.notEqual(after, before);
  assert.deepEqual(state.jobs.map(j => j.jobId), ["bound", "new"]);
  assert.equal($("[data-job-id=new]").getAttribute("data-job-id"), "new");
  assert.equal($("#clear-history-confirm").hidden, true);
  assert.match($("#markdown-status").textContent, /已变化.*重新确认/);
  $("#btn-clear-history-confirm").emit("click");
  assert.equal(calls("app_clear_history").length, 1);
  $("#btn-clear-history").click();
  $("#btn-clear-history-confirm").click();
  await flush();
  assert.deepEqual(calls("app_clear_history").map(args => args.expected_signature), [before, after]);
  assert.deepEqual(state.jobs.map(j => j.jobId), ["bound"]);
});

test("X20 clearedJobIds deletes only the off-window cleared draft, leaving another off-window bound draft restorable", async t => {
  const bound = job("bound");
  const loose = unbound("loose");
  const { $, state, bindings, poll } = await allHistory(t, [bound, loose]);
  $("#btn-toggle-whip").click();
  $("#whip-note").input("keep me");
  $("[data-job-id=loose]").click();
  await flush();
  $("#btn-toggle-whip").click();
  $("#whip-note").input("delete me");
  const drafts = bindings.whipDraftByJob;
  assert.deepEqual(structuredClone([...drafts]), [["bound", "keep me"], ["loose", "delete me"]]);
  state.jobs.unshift(...Array.from({ length: 41 }, (_, i) => job("new-" + i)));
  await poll();
  assert.ok(bindings.currentSnapshot.jobs.every(j => j.jobId.startsWith("new-")));
  $("#btn-clear-history").click();
  $("#btn-clear-history-confirm").click();
  await flush();
  assert.deepEqual(bindings.currentSnapshot.clearedJobIds, ["loose"]);
  assert.deepEqual(structuredClone([...drafts]), [["bound", "keep me"]]);
  state.jobs = [bound, ...state.jobs.filter(j => j !== bound)];
  await poll();
  $("[data-job-id=bound]").click();
  await flush();
  assert.equal($("#whip-note").value, "keep me");
  assert.equal($("#whip-box").style.display, "flex");
});

for (const scope of ["all", "session"]) {
  test("X20 " + scope + " requires a nonblank string signature to enable, open and submit a clear", async t => {
    const jobs = [job("one"), unbound("loose")];
    const { $, state, poll, calls, bindings } = scope === "all" ? await allHistory(t, jobs) : await mount(t, { jobs });
    const button = $("#btn-clear-history");
    for (const signature of [undefined, "", " \t ", null, 42, ["bad"]]) {
      button.click();
      assert.equal($("#clear-history-confirm").hidden, false);
      state.toolHandler = (name, args) => {
        const snap = snapshot(state, args);
        if (signature === undefined) delete snap.history.clearSignature;
        else snap.history.clearSignature = signature;
        return { structuredContent: snap };
      };
      await poll();
      assert.equal(button.disabled, true);
      assert.equal($("#clear-history-hint").hidden, false);
      assert.match($("#clear-history-hint").textContent, /签名/);
      assert.equal($("#clear-history-confirm").hidden, true);
      button.disabled = false;
      button.emit("click");
      assert.equal($("#clear-history-confirm").hidden, true);
      state.toolHandler = undefined;
      await poll();
      button.click();
      assert.equal($("#clear-history-confirm").hidden, false);
      bindings.currentSnapshot.history.clearSignature = signature;
      $("#btn-clear-history-confirm").click();
      assert.equal($("#clear-history-confirm").hidden, true);
      assert.equal(calls("app_clear_history").length, 0);
      await poll();
    }
  });
}

test("X20 a signed clear without clearedJobIds preserves drafts outside the top 40", async t => {
  const bound = job("bound");
  const { $, state, bindings, poll, calls } = await allHistory(t, [bound, unbound("loose")]);
  $("#btn-toggle-whip").click();
  $("#whip-note").input("keep me");
  state.jobs.unshift(...Array.from({ length: 41 }, (_, i) => job("new-" + i)));
  await poll();
  assert.ok(bindings.currentSnapshot.jobs.every(j => j.jobId.startsWith("new-")));
  const signature = bindings.currentSnapshot.history.clearSignature;
  state.toolHandler = (name, args) => {
    if (name !== "app_clear_history") return;
    state.jobs = state.jobs.filter(j => j.sessionId);
    return { structuredContent: snapshot(state, args) };
  };
  $("#btn-clear-history").click();
  $("#btn-clear-history-confirm").click();
  await flush();
  assert.deepEqual(calls("app_clear_history"), [{ scope: "all", session_id: "A", expected_signature: signature }]);
  assert.equal(bindings.currentSnapshot.history.clearable, 0);
  assert.equal(bindings.whipDraftByJob.get("bound"), "keep me");
  state.jobs = [bound];
  await poll();
  assert.equal($("#whip-note").value, "keep me");
});

for (const [tool, selector] of [["app_refresh_quota", "#quota-strip"], ["app_control_engine", "#btn-engine"]]) {
  test("X20 " + tool + " cannot authorize clearing B while the cards still show A as completed", async t => {
    const running = id => job(id, { status: "running", finishedAt: undefined });
    const { $, state, bindings, calls, hold, poll } = await mount(t, { jobs: [job("A"), running("B")] });
    const displayed = bindings.currentSnapshot.history;
    const button = $("#btn-clear-history");
    button.click();
    assert.equal($("#clear-history-confirm").hidden, false);
    state.jobs = [running("A"), job("B")];
    const next = snapshot(state).history;
    assert.equal(next.clearable, displayed.clearable);
    assert.notEqual(next.clearSignature, displayed.clearSignature);
    $(selector).click();
    await flush();
    assert.equal(calls(tool).length, 1);
    assert.equal(bindings.currentSnapshot.history, displayed);
    assert.match($("[data-job-id=A]").textContent, /已完成/);
    assert.match($("[data-job-id=B]").textContent, /施工中/);
    assert.equal($("#clear-history-confirm").hidden, true);
    assert.equal(button.disabled, true);
    assert.equal($("#btn-clear-history-confirm").disabled, true);
    assert.equal($("#clear-history-hint").hidden, false);
    assert.match($("#clear-history-hint").textContent, /刷新/);
    const finish = hold("app_get_snapshot");
    await poll();
    assert.equal(button.disabled, true);
    button.disabled = false;
    button.emit("click");
    assert.equal($("#clear-history-confirm").hidden, true);
    $("#btn-clear-history-confirm").emit("click");
    assert.equal(calls("app_clear_history").length, 0);
    await finish();
    assert.match($("[data-job-id=A]").textContent, /施工中/);
    assert.match($("[data-job-id=B]").textContent, /已完成/);
    assert.equal(bindings.currentSnapshot.history.clearSignature, next.clearSignature);
    assert.equal(button.disabled, false);
    button.click();
    $("#btn-clear-history-confirm").click();
    await flush();
    assert.deepEqual(calls("app_clear_history"), [{ scope: "session", session_id: "A", expected_signature: next.clearSignature }]);
    assert.deepEqual(bindings.currentSnapshot.clearedJobIds, ["B"]);
    assert.deepEqual(state.jobs.map(j => j.jobId), ["A"]);
  });

  test("X20 " + tool + " invalidates only changed clear candidates and ignores late replies", async t => {
    const jobs = Array.from({ length: 42 }, (_, i) => job("bound-" + i));
    jobs.push(unbound("hidden"));
    const { $, bindings, state, calls, hold, poll } = await allHistory(t, jobs);
    const initial = bindings.currentSnapshot.history;
    $("#btn-clear-history").click();
    $(selector).click();
    await flush();
    assert.equal(calls(tool).length, 1);
    assert.equal($("#clear-history-confirm").hidden, false);
    jobs[42] = unbound("swapped");
    $(selector).click();
    await flush();
    assert.equal(bindings.currentSnapshot.history, initial);
    assert.equal($("#btn-clear-history").disabled, true);
    assert.equal($("#clear-history-confirm").hidden, true);
    $("#btn-clear-history-confirm").emit("click");
    assert.equal(calls("app_clear_history").length, 0);
    await poll();
    const changed = bindings.currentSnapshot.history;
    assert.equal(changed.clearable, initial.clearable);
    assert.notEqual(changed.clearSignature, initial.clearSignature);
    assert.equal($("#btn-clear-history").disabled, false);
    $("#btn-clear-history").click();
    assert.equal($("#clear-history-confirm").hidden, false);
    const captured = snapshot(state, { scope: "all" });
    captured.history.clearable++;
    const finish = hold(tool, { structuredContent: captured });
    $(selector).click();
    await finish();
    assert.equal($("#clear-history-confirm").hidden, true);
    assert.equal($("#btn-clear-history").disabled, true);
    assert.equal(bindings.currentSnapshot.history, changed);
    const countRefresh = hold("app_get_snapshot", { structuredContent: captured });
    await poll();
    await countRefresh();
    assert.equal(bindings.currentSnapshot.history.clearable, 2);
    assert.equal($("#btn-clear-history").disabled, false);
    const late = hold(tool, { structuredContent: captured });
    $(selector).click();
    await poll();
    $("#btn-clear-history").click();
    await late();
    assert.equal($("#clear-history-confirm").hidden, false);
    assert.equal(bindings.currentSnapshot.history.clearable, 1);
    $("#btn-clear-history-confirm").click();
    await flush();
    assert.equal(calls("app_clear_history")[0].expected_signature, changed.clearSignature);
  });
}

test("X20 an older full poll cannot unblock changed auxiliary history and unrelated scopes are ignored", async t => {
  const { $, state, bindings, hold, calls, poll } = await allHistory(t, [job("one"), unbound("loose")]);
  const initial = snapshot(state, { scope: "all" });
  const finish = hold("app_get_snapshot", { structuredContent: initial });
  $("#btn-refresh").click();
  state.jobs[1] = unbound("replacement");
  $("#quota-strip").click();
  await flush();
  assert.equal($("#btn-clear-history").disabled, true);
  assert.equal(bindings.currentSnapshot.history.clearSignature, initial.history.clearSignature);
  await finish();
  assert.equal($("#btn-clear-history").disabled, true);
  assert.equal(bindings.currentSnapshot.history.clearSignature, initial.history.clearSignature);
  state.failPoll = true;
  await poll();
  assert.equal($("#btn-clear-history").disabled, true);
  state.failPoll = false;
  await poll();
  assert.equal($("#btn-clear-history").disabled, false);
  const signed = bindings.currentSnapshot.history;
  assert.notEqual(signed.clearSignature, initial.history.clearSignature);
  assert.ok($("[data-job-id=replacement]"));
  $("#btn-clear-history").click();
  assert.equal($("#clear-history-confirm").hidden, false);
  const otherScope = hold("app_control_engine", reply(state));
  $("#btn-engine").click();
  await otherScope();
  assert.equal(bindings.currentSnapshot.history.clearSignature, signed.clearSignature);
  assert.equal($("#clear-history-confirm").hidden, false);
  const unsigned = snapshot(state, { scope: "all" });
  delete unsigned.history.clearSignature;
  const removeSignature = hold("app_control_engine", { structuredContent: unsigned });
  $("#btn-engine").click();
  await removeSignature();
  assert.equal($("#btn-clear-history").disabled, true);
  assert.equal($("#clear-history-confirm").hidden, true);
  $("#btn-clear-history-confirm").emit("click");
  assert.equal(calls("app_clear_history").length, 0);
});

test("X20 a changed count alone invalidates confirmation and an explicit empty clearedJobIds never triggers legacy pruning", async t => {
  const { $, state, poll, calls, bindings } = await mount(t);
  $("#whip-note").input("retained");
  $("#btn-clear-history").click();
  state.toolHandler = (name, args) => {
    const snap = snapshot(state, args);
    snap.history.clearable++;
    if (name === "app_clear_history") {
      snap.jobs = [];
      snap.selectedJob = null;
      snap.clearedJobIds = [];
    }
    return { structuredContent: snap };
  };
  await poll();
  assert.equal($("#clear-history-confirm").hidden, true);
  $("#btn-clear-history-confirm").emit("click");
  assert.equal(calls("app_clear_history").length, 0);
  $("#btn-clear-history").click();
  $("#btn-clear-history-confirm").click();
  await flush();
  assert.equal(calls("app_clear_history").length, 1);
  assert.equal(bindings.whipDraftByJob.get("one"), "retained");
});

test("board reuses request_id after a lost successful reply, delivers once, and rotates after success", async t => {
  const { $, state, calls, dropdown } = await mount(t);
  $("#view-board").click();
  await flush();
  let loseReply = true;
  state.toolHandler = (name, args) => {
    if (name !== "app_board_post" || !loseReply) return;
    loseReply = false;
    const board = { sessionId: args.session_id, seq: state.boardSeq, messages: state.messages };
    postBoardMessage(state, board, args);
    state.boardSeq = board.seq;
    throw new Error("reply lost");
  };
  const submit = async () => {
    $("#board-composer").emit("submit");
    await flush();
    return calls("app_board_post").at(-1);
  };
  $("#board-body").input("same post");
  const first = await submit();
  assert.match(first.request_id, /^[a-z0-9-]+$/i);
  assert.match($("#board-toast").textContent, /reply lost/);
  assert.equal($("#board-body").value, "same post");
  await dropdown("#board-target").choose("@all");
  await dropdown("#board-type").choose("note");
  assert.deepEqual(await submit(), first);
  assert.equal($("#board-body").value, "");
  assert.equal(state.messages.length, 1);
  assert.equal(state.boardSeq, 2);
  $("#board-body").input("same post");
  assert.notEqual((await submit()).request_id, first.request_id);
  assert.equal(state.messages.length, 2);
});

test("board retries a lost response exactly once after the host rejects a manual session switch", async t => {
  const { $, state, calls, session, dropdown, bindings } = await mount(t);
  $("#view-board").click();
  await flush();
  await dropdown("#board-target").choose("@backend");
  await dropdown("#board-type").choose("question");
  $("#board-body").input("draft");
  state.toolHandler = (name, args) => {
    if (name === "app_get_snapshot" && args.session_id === "B") {
      return { isError: true, content: [{ text: "switch rejected" }] };
    }
    if (name === "app_board_post" && !state.messages.length) {
      const board = { sessionId: args.session_id, seq: state.boardSeq, messages: state.messages };
      postBoardMessage(state, board, args);
      state.boardSeq = board.seq;
      throw new Error("reply lost");
    }
  };
  $("#board-composer").emit("submit");
  await flush();
  const first = calls("app_board_post")[0];
  assert.ok(first.request_id);
  assert.match($("#board-toast").textContent, /reply lost/);
  session.trigger.click();
  session.menu.children.find(node => node.querySelector(".ui-select-option-label").textContent === "B").click();
  await flush();
  assert.equal(bindings.boundSessionId, "A");
  assert.equal(session.selected(), "A");
  assert.equal($("#board-toast").textContent, "switch rejected");
  assert.equal($("#board-body").value, "draft");
  assert.equal(dropdown("#board-type").selected(), "question");
  assert.equal(dropdown("#board-target").selected(), "@backend");
  $("#board-composer").emit("submit");
  await flush();
  assert.deepEqual(calls("app_board_post"), [first, first]);
  assert.equal(state.messages.length, 1);
  assert.equal(state.boardSeq, 2);
  assert.equal($("#board-body").value, "");
});

test("board editing body, recipient or type, or switching sessions rotates the retry ID even if the draft is restored", async t => {
  const { $, calls, dropdown, session } = await mount(t, {
    toolHandler: name => name === "app_board_post" ? { isError: true, content: [{ text: "offline" }] } : undefined,
  });
  $("#view-board").click();
  await flush();
  const ids = new Set();
  const send = async () => {
    $("#board-composer").emit("submit");
    await flush();
    const args = calls("app_board_post").at(-1);
    assert.equal($("#board-body").value, "draft");
    assert.equal($("#board-toast").textContent, "offline");
    assert.ok(args.request_id && !ids.has(args.request_id));
    ids.add(args.request_id);
    return args;
  };
  $("#board-body").input("draft");
  await send();
  $("#board-body").input("edit");
  $("#board-body").input("draft");
  await send();
  await dropdown("#board-target").choose("@backend");
  assert.equal((await send()).to, "backend");
  await dropdown("#board-type").choose("question");
  assert.equal((await send()).type, "question");
  await dropdown("#board-target").choose("@all");
  await dropdown("#board-type").choose("note");
  await send();
  await session.choose("B");
  $("#board-body").input("draft");
  assert.equal((await send()).session_id, "B");
  assert.equal(ids.size, 6);
});

test("a summary-only worktreeTerminationError blocks cleanup until a corrected detail arrives", async t => {
  const { $, state, poll } = await mount(t, { jobs: [job("worktree", { canCleanupWorktree: true })] });
  state.toolHandler = (name, args) => {
    if (name !== "app_get_snapshot") return;
    const snap = snapshot(state, args);
    snap.jobs = snap.jobs.map(j => ({ ...j, worktreeTerminationError: "summary only" }));
    return { structuredContent: snap };
  };
  await poll();
  const cleanup = $("#btn-cleanup-worktree");
  assert.match(cleanup.title, /summary only/);
  assert.equal(cleanup.disabled, true);
  delete state.toolHandler;
  await poll();
  assert.equal(cleanup.disabled, false);
});

test("Wave 3B: an unconfirmed Git exit cancels an outstanding force token and blocks an open whip draft", async t => {
  const item = job("stuck", { canCleanupWorktree: true, worktreePath: "/wt", whipCount: 4 });
  const { $, state, calls, poll } = await mount(t, { jobs: [item] });
  state.toolHandler = (name, args) => {
    if (name !== "app_cleanup_worktree") return;
    return { isError: true, structuredContent: {
      ...snapshot(state, args),
      cleanup: { jobId: "stuck", code: "DIRTY", ok: false, requiresForce: true,
        message: "Changes", whipCount: 4, confirmation: "single-use" },
    } };
  };
  $("#btn-toggle-whip").click();
  $("#whip-note").input("keep this draft");
  $("#btn-cleanup-worktree").click();
  await flush();
  assert.equal($("#cleanup-confirm").hidden, false);
  assert.equal(calls("app_cleanup_worktree")[0].whip_count, 4);
  item.worktreeTerminationError = "exit not confirmed";
  await poll();
  assert.equal($("#cleanup-confirm").hidden, true);
  for (const selector of ["#btn-cleanup-worktree", "#btn-cleanup-confirm", "#btn-toggle-whip", "#btn-send-whip"]) {
    assert.equal($(selector).disabled, true);
    $(selector).emit("click");
  }
  assert.equal(calls("app_cleanup_worktree").length, 1);
  assert.equal(calls("sendMessage").length, 0);
  delete item.worktreeTerminationError;
  await poll();
  assert.equal($("#btn-toggle-whip").disabled, false);
  assert.equal($("#whip-note").value, "keep this draft");
  $("#btn-cleanup-confirm").emit("click");
  assert.equal(calls("app_cleanup_worktree").length, 1, "the original token must be dead");
});

test("worktreeTerminationError overrides busy and missing cleanup capability without interpreting HTML", async t => {
  const error = 'git timeout <img src=x onerror="bad">';
  const item = job("stuck", { worktreeTerminationError: error, cleanupBusy: true, worktreePath: "/stuck" });
  const { $, poll, calls } = await mount(t, { jobs: [item] });
  const cleanup = $("#btn-cleanup-worktree");
  for (const busy of [true, false]) {
    item.cleanupBusy = busy;
    await poll();
    assert.equal(cleanup.hidden, false);
    assert.equal(cleanup.disabled, true);
    assert.match(cleanup.textContent, /需人工核实残留 Git 进程/);
    assert.ok(cleanup.title.includes(error));
    assert.equal($("#app").querySelector("img"), null);
    assert.equal($("#app").querySelector("[onerror]"), null);
    cleanup.emit("click");
    assert.equal(calls("app_cleanup_worktree").length, 0);
  }
  delete item.worktreeTerminationError;
  item.canCleanupWorktree = true;
  await poll();
  assert.equal(cleanup.title, "");
  assert.equal(cleanup.textContent, "清理 Worktree");
  assert.equal(cleanup.disabled, false);
});

test("X18 two consecutive cancellations on session A stay ambiguous until both late replies settle", async t => {
  const ui = await mount(t, { jobs: [job("one"), job("target")], settings: { ...alternate, revision: 8, writeId: "old" } });
  const { $, state, app, hold, bindings, poll } = ui;
  app.ontoolinput({ arguments: { session_id: "A" } });
  const late1 = reply(state);
  app.ontoolcancelled();
  app.ontoolinput({ arguments: { session_id: "A" } });
  const late2 = reply(state);
  app.ontoolcancelled();
  state.settings = { ...settings, revision: 0, writeId: "restored" };
  await poll();
  assert.equal(bindings.confirmedSettings.revision, 0);
  assert.equal(bindings.confirmedSettings.writeId, "restored");

  // First late reply triggers an authoritative refresh, decrementing count from 2 to 1.
  app.ontoolresult(late1);
  await flush();
  assert.equal(bindings.confirmedSettings.revision, 0);
  assert.equal(bindings.confirmedSettings.writeId, "restored");

  // A new call starts and the second cancelled reply arrives; it must still not borrow generation.
  app.ontoolinput({ arguments: { session_id: "A", job_id: "target" } });
  const finish = hold("app_get_snapshot");
  app.ontoolresult(late2);
  assert.equal(bindings.confirmedSettings.revision, 0);
  assert.equal(bindings.confirmedSettings.writeId, "restored");
  $("#input-model").input("post-double-cancel");
  $("#btn-save-settings").click();
  assert.equal(writes(ui).length, 1);
  assert.equal(writes(ui)[0].expected_revision, 0);
  assert.equal(writes(ui)[0].expected_write_id, "restored");
  await flush();
  await finish();
  assert.equal(state.settings.model, "post-double-cancel");
});

test("X18 a sessionless switch to B keeps pending focus when cancelled session A replies first", async t => {
  const ui = await mount(t, {
    jobs: [job("one"), job("default-b", { sessionId: "B" }), job("target-b", { sessionId: "B" })],
    settings: { ...alternate, revision: 8, writeId: "old" },
  });
  const { $, state, app, bindings, poll } = ui;
  app.ontoolinput({ arguments: { session_id: "A" } });
  const lateA = reply(state);
  app.ontoolcancelled();
  state.settings = { ...settings, revision: 0, writeId: "restored" };
  await poll();

  // New sessionless tool call wants target-b in session B, but late A arrives first.
  app.ontoolinput({ arguments: { job_id: "target-b" } });
  app.ontoolresult(lateA);
  await flush();
  assert.equal(bindings.confirmedSettings.revision, 0);
  assert.equal(bindings.confirmedSettings.writeId, "restored");

  // Now B's genuine reply arrives: it must still consume the pending input, bind B, and focus target-b.
  app.ontoolresult({ structuredContent: snapshot(state, { session_id: "B" }) });
  await flush();
  assert.equal(bindings.boundSessionId, "B");
  assert.equal(bindings.hostSessionId, "B");
  assert.equal($("#detail-title").textContent, "target-b");
  await poll();
  assert.equal(bindings.boundSessionId, "B");
  assert.equal($("#detail-title").textContent, "target-b");
});
