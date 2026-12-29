import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { delimiter } from "node:path";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import {
  advanceStream, callTool, corpus, createScenario, unsafeMarkup,
} from "../scripts/e2e-ui-browser.mjs";

const { build } = createRequire(import.meta.url)("esbuild");
const ui = new URL("../src/ui/", import.meta.url);
const template = await readFile(new URL("index.html", ui), "utf8");
const appSource = await readFile(new URL("app.ts", ui), "utf8");

async function bundle(contents) {
  const { outputFiles } = await build({
    stdin: { contents, loader: "ts", resolveDir: fileURLToPath(ui) },
    format: "cjs", bundle: true, target: "es2022", write: false,
    nodePaths: process.env.NODE_PATH?.split(delimiter),
    external: ["@modelcontextprotocol/ext-apps", "dompurify"],
  });
  return new Script(outputFiles[0].text, { filename: "ui-stress.cjs" });
}

const [appScript, renderers] = await Promise.all([
  bundle(appSource + "\nexport { boundSessionId, pollTimer, currentSnapshot, pendingMutations };"),
  bundle('export * from "./html.ts"; export * from "./diff.ts"; export * from "./markdown.ts";'),
]);

function decode(value) {
  const named = { amp: "&", quot: '"', lt: "<", gt: ">", apos: "'" };
  return value.replace(/&(amp|quot|lt|gt|apos|#x[\da-f]+|#\d+);/gi, (_, entity) =>
    named[entity] ?? String.fromCodePoint(Number(entity.slice(1).replace(/^x/i, "0x"))));
}

// A narrow DOM adapter for the selectors and HTML emitted by app.ts. Browser
// parsing and DOMPurify itself are exercised separately against the built page.
function matcher(selector) {
  if (selector.startsWith("#")) return node => node.id === selector.slice(1);
  if (selector.startsWith(".")) return node => node.classList.contains(selector.slice(1));
  const [, tag, key, value] = /^(\w+)?(?:\[([\w-]+)(?:=([\w-]+))?\])?$/.exec(selector);
  return node => (!tag || node.tag === tag) && (!key ||
    (value === undefined ? node.attrs.has(key) : node.getAttribute(key) === value));
}

class Element {
  children = [];
  attrs = new Map();
  classes = new Set();
  dataset = {};
  style = {};
  hidden = false;
  disabled = false;
  value = "";
  text = "";
  scrollTop = 0;
  scrollLeft = 0;
  scrollHeight = 0;
  clientHeight = 0;
  listeners = new Map();
  classList = {
    contains: name => this.classes.has(name),
    add: name => this.classes.add(name),
    remove: name => this.classes.delete(name),
    toggle: (name, yes) => yes ? this.classes.add(name) : this.classes.delete(name),
  };
  constructor(tag, doc) { this.tag = tag; this.doc = doc; }
  set className(names) { this.classes = new Set(names.split(/\s+/)); }
  setAttribute(key, value) {
    this.attrs.set(key, String(value));
    if (key === "class") this.className = value;
    if (key === "id" || key === "value") this[key] = value;
    if (key === "hidden" || key === "disabled") this[key] = true;
    if (key.startsWith("data-")) this.dataset[key.slice(5).replace(/-(.)/g, (_, c) => c.toUpperCase())] = value;
  }
  getAttribute(key) { return this.attrs.get(key) ?? null; }
  removeAttribute(key) { this.attrs.delete(key); }
  append(...nodes) {
    for (const node of nodes) {
      if (node.tag === "#fragment") this.append(...node.children);
      else this.insertBefore(node, null);
    }
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parent = null;
    this.children = [];
    this.text = "";
    this.append(...nodes);
  }
  remove() {
    if (!this.parent) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
  insertBefore(node, before) {
    if (node === before) return;
    node.remove();
    node.parent = this;
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node);
  }
  contains(node) { return this === node || this.children.some(child => child.contains(node)); }
  closest(selector) { return matcher(selector)(this) ? this : this.parent?.closest(selector); }
  get textContent() { return this.text + this.children.map(c => c.textContent).join(""); }
  set textContent(value) { this.replaceChildren(); this.text = String(value); }
  set innerHTML(html) {
    this.replaceChildren();
    const stack = [this];
    for (const [token] of html.matchAll(/<!--[\s\S]*?-->|<[^>]+>|[^<]+/g)) {
      if (token.startsWith("<!--")) continue;
      if (token.startsWith("</")) {
        assert.equal(stack.pop().tag, token.slice(2, -1));
      } else if (token.startsWith("<")) {
        const [, tag, attrs] = /^<([\w-]+)(.*)>$/s.exec(token);
        const child = this.doc.createElement(tag);
        for (const [, key, quoted, single, bare] of attrs.matchAll(/([:\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
          child.setAttribute(key, decode(quoted ?? single ?? bare ?? ""));
        }
        const icon = tag === "svg" && (this === this.doc.body || this.classList.contains("ui-select-chevron"));
        this.doc.issues.push(...unsafeMarkup(tag, child.attrs, icon));
        stack.at(-1).append(child);
        if (!token.endsWith("/>") && !["input", "img", "hr", "br"].includes(tag)) stack.push(child);
      } else stack.at(-1).text += decode(token);
    }
    assert.equal(stack.length, 1, "unclosed markup");
  }
  querySelectorAll(selector) {
    const matches = matcher(selector);
    const result = [];
    function visit(parent) {
      for (const child of parent.children) {
        if (matches(child)) result.push(child);
        visit(child);
      }
    }
    visit(this);
    return result;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  addEventListener(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, []);
    this.listeners.get(name).push(fn);
  }
  emit(type, target = this) {
    // The job list and file pills use delegated click handlers.
    const event = { target, preventDefault() {} };
    for (let node = this; node; node = type === "click" ? node.parent : null) {
      for (const listener of node.listeners.get(type) ?? []) listener(event);
    }
  }
  click() { if (!this.disabled) this.emit("click"); }
  input(value) { this.value = value; this.emit("input"); }
  focus() { this.doc.activeElement = this; }
  select() {}
  scrollIntoView() {}
  scrollTo(x, y) { this.scrollLeft = x; this.scrollTop = y; }
  getBoundingClientRect() { return { left: 8, top: 12, bottom: 28, width: 160 }; }
}

function createDocument() {
  const doc = {
    issues: [], documentElement: { clientWidth: 420 },
    createElement: tag => new Element(tag, doc),
    createDocumentFragment: () => new Element("#fragment", doc),
    getElementById: id => doc.body.querySelector("#" + id),
    querySelectorAll: selector => doc.body.querySelectorAll(selector),
    addEventListener() {},
  };
  doc.body = doc.createElement("body");
  doc.body.innerHTML = /<body[^>]*>([\s\S]*?)<\/body>/.exec(template)[1];
  return doc;
}

// Keep real Marked output visible to the assertions. Apply the production URL
// regexp and afterSanitizeAttributes hook, without silently stripping unsafe tags.
function sanitizer(isSupported = true) {
  return {
    isSupported, calls: 0,
    addHook(name, hook) { assert.equal(name, "afterSanitizeAttributes"); this.hook = hook; },
    sanitize(html, options) {
      this.calls++;
      this.options = options;
      return html.replace(/<a href="([^"]*)"/g, (_, raw) => {
        const href = decode(raw);
        const node = new Element("a");
        node.tagName = "A";
        if (options.ALLOWED_URI_REGEXP.test(href)) node.setAttribute("href", href);
        this.hook(node);
        if (!node.attrs.has("href")) return "<a";
        return `<a href="${raw}" target="${node.getAttribute("target")}" rel="${node.getAttribute("rel")}"`;
      });
    },
  };
}

function loadRenderers(purify) {
  const module = { exports: {} };
  renderers.runInNewContext({ module, require(name) { assert.equal(name, "dompurify"); return purify; } });
  return module.exports;
}

async function mount(t, state = createScenario()) {
  const document = createDocument();
  const purify = sanitizer();
  const log = [];
  const gates = new Map();
  const timeouts = new Map();
  const intervals = new Map();
  const errors = [];
  let nextId = 0;
  const schedule = timers => fn => { timers.set(++nextId, fn); return nextId; };
  const calls = name => log.filter(entry => entry.name === name).map(entry => entry.args);
  const $ = selector => {
    const node = document.body.querySelector(selector);
    assert.ok(node, "Missing " + selector);
    return node;
  };
  class App {
    constructor(info) { assert.equal(info.name, "codex-forge-monitor"); }
    async connect() {}
    getHostContext() { return {}; }
    getHostCapabilities() { return { message: {}, openLinks: {} }; }
    async openLink(args) { log.push({ name: "link", args: structuredClone(args) }); return {}; }
    async request({ method, params }) { log.push({ name: method, args: structuredClone(params) }); return {}; }
    async callServerTool({ name, arguments: args }) {
      log.push({ name, args: structuredClone(args) });
      const gate = gates.get(name);
      gates.delete(name);
      // Capture data at request time so a late response is genuinely stale.
      const reply = gate?.reply ?? callTool(state, name, args);
      if (gate) await gate.promise;
      return reply;
    }
  }
  const sandbox = {
    module: { exports: {} }, document, innerHeight: 800, addEventListener() {},
    console: { error: (...details) => errors.push(details) },
    setTimeout: schedule(timeouts), clearTimeout: id => timeouts.delete(id),
    setInterval: schedule(intervals), clearInterval: id => intervals.delete(id),
    require(name) {
      if (name === "@modelcontextprotocol/ext-apps") return { App };
      if (name === "dompurify") return purify;
      throw Error("Unexpected import " + name);
    },
  };
  sandbox.window = sandbox;
  appScript.runInNewContext(sandbox);
  const bindings = sandbox.module.exports;
  const check = () => {
    assert.doesNotMatch($("#engine-text").textContent, /连接断开|拉取失败|连接失败/);
    assert.deepEqual(document.issues, []);
    assert.deepEqual(errors, []);
    assert.ok(intervals.size <= 1, "duplicate idle timer");
  };
  t.after(() => {
    check();
    assert.equal(gates.size, 0);
    assert.equal(bindings.pendingMutations, 0);
    assert.ok(timeouts.has(bindings.pollTimer), "polling stopped");
  });
  await flush();
  check();
  assert.equal(bindings.boundSessionId, "A");
  function hold(name, reply) {
    const { promise, resolve } = Promise.withResolvers();
    gates.set(name, { promise, reply });
    return async () => {
      assert.ok(!gates.has(name), "Expected " + name);
      resolve();
      await flush();
      check();
    };
  }
  async function poll() {
    const timer = bindings.pollTimer;
    assert.ok(timeouts.has(timer), "missing poll callback");
    const run = timeouts.get(timer);
    timeouts.delete(timer);
    const before = calls("app_get_snapshot").length;
    run();
    await flush();
    assert.equal(calls("app_get_snapshot").length, before + 1);
    check();
    return calls("app_get_snapshot").at(-1);
  }
  async function click(selector) {
    $(selector).click();
    await flush();
    check();
  }
  return { $, state, purify, bindings, hold, calls, poll, click };
}

test("UI-L04 reuses 40 job buttons and defers hidden board and tab work across 20 streaming polls", { timeout: 30_000 }, async t => {
  const start = performance.now();
  const { $, state, bindings, poll, click, purify } = await mount(t);
  const job = state.jobs[0];
  const diffBytes = Buffer.byteLength(job.diffText);
  assert.ok(diffBytes >= 200 * 1024);
  assert.equal(state.jobs.reduce((n, j) => n + j.events.length, 0), 8000);
  assert.equal($("#jobs-summary").textContent, "当前会话 10 · 施工中 2");
  await click("[data-scope=all]");
  const list = $("#jobs-list");
  const buttons = list.querySelectorAll(".job-item");
  assert.equal(buttons.length, 40);
  assert.ok(buttons.every((button, i) => button.tag === "button" && button.dataset.jobId === state.jobs[i].jobId));
  const messages = $("#board-messages");
  const pins = $("#board-pins");
  const diff = $("#diff-content");
  const files = $("#diff-files");
  assert.equal(messages.querySelectorAll(".board-entry").length, 0);
  assert.equal(diff.children.length, 0);
  assert.equal(files.children.length, 0);
  await click("[data-tab=prompts]");
  assert.equal($("#tab-prompts").querySelectorAll(".prompt-entry").length, 20);
  assert.match($("#tab-prompts").textContent, /派活 19/);
  function checkDiff(marker) {
    assert.equal($("#tab-diff").hidden, false);
    assert.equal(files.querySelectorAll(".file-pill").length, 80);
    assert.equal(diff.querySelectorAll(".diff-file").length, 80);
    assert.ok(diff.textContent.endsWith(marker), "latest diff " + marker);
  }
  const samples = [];
  let delta;
  let reused = 0;
  let maxHiddenEntries = 0;
  for (let i = 0; i < 20; i++) {
    const tab = ["events", "prompts", "response", "diff", "response"][i % 5];
    await click(`[data-tab=${tab}]`);
    if (tab === "diff") checkDiff(delta);
    const previousDiff = diff.children[0];
    delta = advanceStream(state);
    const started = performance.now();
    const args = await poll();
    samples.push(performance.now() - started);
    assert.equal(args.scope, "all");
    assert.equal(args.session_id, "A");
    assert.equal(args.job_id, job.jobId);
    assert.equal(Boolean(args.include_responses), tab === "response");
    assert.equal(Boolean(args.include_prompts), tab === "prompts");
    assert.equal($("#jobs-view").hidden, false);
    assert.equal($("#board-view").hidden, true);
    assert.equal($("#view-board").getAttribute("aria-pressed"), "false");
    assert.equal($(`[data-tab=${tab}]`).getAttribute("aria-selected"), "true");
    const current = list.querySelectorAll(".job-item");
    assert.equal(current.length, 40);
    for (const [index, button] of buttons.entries()) {
      assert.ok(current[index] === button, `replaced job ${index} at poll ${i + 1}`);
      assert.equal(button.dataset.jobId, state.jobs[index].jobId);
      reused++;
    }
    assert.equal(list.querySelectorAll("[aria-current=true]").length, 1);
    assert.equal($("#detail-title").textContent, job.title);
    assert.equal($("#jobs-summary").textContent, "全部历史 40");
    assert.equal($("#engine-text").textContent, "施工中 · 8");
    assert.equal(bindings.currentSnapshot.jobs.filter(j => j.sessionId && j.status !== "running").length, 32);
    assert.equal(bindings.currentSnapshot.history.clearable, 0);
    assert.equal(bindings.currentSnapshot.history.running, 0);
    assert.ok(bindings.currentSnapshot.history.clearSignature);
    assert.equal($("#btn-clear-history").disabled, true);
    assert.equal($("#clear-history-hint").textContent, "没有可清理的未绑定历史记录");
    maxHiddenEntries = Math.max(maxHiddenEntries, messages.querySelectorAll(".board-entry").length);
    assert.equal(maxHiddenEntries, 0, "rendered hidden board at " + delta);
    assert.equal(pins.children.length, 0);
    assert.ok(bindings.currentSnapshot.board.messages.at(-1).body.includes(delta));
    assert.match($("#view-board").textContent, /20 pin · 300/);
    assert.equal($(".board-alert-badge").textContent, "150");
    if (tab === "diff") checkDiff(delta);
    else {
      assert.ok(diff.children[0] === previousDiff, "hidden diff was rebuilt");
      assert.ok(!diff.textContent.includes(delta), "hidden diff advanced");
    }
    if (tab === "events") {
      assert.equal($("#tab-events").children.length, 200);
      assert.ok($("#tab-events").textContent.includes(delta));
    }
    if (tab === "response") {
      assert.equal($("#tab-response").querySelectorAll(".prompt-entry").length, 20);
      assert.equal($("#tab-response").querySelectorAll(".md-table-wrap").length, 20);
      assert.ok($("#tab-response").textContent.includes(delta));
    }
  }
  // Check synchronously, before the board's follow-up request can settle.
  $("[data-tab=diff]").click();
  checkDiff(delta);
  const beforeBoard = purify.calls;
  $("#view-board").click();
  assert.ok($("#jobs-view").hidden && !$("#board-view").hidden);
  assert.equal(messages.querySelectorAll(".board-entry").length, 300);
  assert.ok(messages.textContent.includes(delta));
  assert.equal(pins.querySelectorAll(".board-entry").length, 20);
  assert.equal(pins.querySelectorAll(".board-pin-collapsed").length, 14);
  assert.equal(purify.calls - beforeBoard, 320);
  await flush();
  assert.equal(purify.calls - beforeBoard, 320, "unchanged follow-up snapshot rebuilt Markdown");
  samples.sort((a, b) => a - b);
  t.diagnostic(JSON.stringify({
    polls: samples.length, diffBytes, markdownCalls: purify.calls, reused, buttons: buttons.length,
    hiddenBoardEntries: maxHiddenEntries, visibleBoardEntries: messages.children.length, flushedMarker: delta,
    medianPollMs: +((samples[9] + samples[10]) / 2).toFixed(2), p95PollMs: +samples[18].toFixed(2),
    totalMs: Math.round(performance.now() - start),
  }));
});

test("refresh during abort, edits during polling, busy board and same-count history replacement", async t => {
  const { $, calls, hold, poll, click, state, bindings } = await mount(t);
  const abort = hold("app_abort_job", { isError: true, content: [{ type: "text", text: "abort rejected" }] });
  $("#btn-abort-job").click();
  await click("#btn-refresh");
  assert.ok($("#btn-abort-job").disabled);
  $("#btn-abort-job").emit("click");
  assert.equal(calls("app_abort_job").length, 1);
  await abort();
  assert.equal($("#btn-abort-job").disabled, false);
  assert.equal($("#markdown-status").textContent, "abort rejected");

  await click("#settings-toggle");
  const stale = hold("app_get_snapshot");
  await poll();
  $("#input-model").input("draft-model");
  await stale();
  state.settings.revision++;
  state.settings.writeId = "external-write";
  state.settings.model = "new-server-model";
  await poll();
  assert.equal($("#input-model").value, "draft-model");
  assert.match($("#settings-summary").textContent, /draft-model/);
  assert.equal(calls("app_update_settings").length, 0);

  await click("#btn-clear-history");
  assert.equal($("#clear-history-confirm").hidden, false);
  const count = bindings.currentSnapshot.history.clearable;
  const signature = bindings.currentSnapshot.history.clearSignature;
  await poll();
  assert.equal(bindings.currentSnapshot.history.clearSignature, signature);
  assert.equal($("#clear-history-confirm").hidden, false);
  state.jobs[4].jobId = "replacement";
  await poll();
  assert.equal(bindings.currentSnapshot.history.clearable, count);
  assert.notEqual(bindings.currentSnapshot.history.clearSignature, signature);
  assert.equal($("#clear-history-confirm").hidden, true);
  $("#btn-clear-history-confirm").emit("click");
  assert.equal(calls("app_clear_history").length, 0);

  await click("#view-board");
  const post = hold("app_board_post");
  $("#board-body").input("待发送");
  $("#board-composer").emit("submit");
  $("#board-body").input("新草稿");
  $("#board-composer").emit("submit");
  assert.equal($("#board-composer").getAttribute("aria-busy"), "true");
  assert.ok($("#btn-board-post").disabled && $("#btn-board-clear").disabled);
  assert.ok($("#board-pins").querySelectorAll("[data-pin-key]").every(button => button.disabled));
  const request_id = calls("app_board_post")[0].request_id;
  assert.match(request_id, /^[a-z0-9-]+$/i);
  assert.deepEqual(calls("app_board_post"), [{ session_id: "A", body: "待发送", type: "note", to: "all", request_id }]);
  await post();
  assert.equal($("#board-body").value, "新草稿");
  assert.equal($("#board-messages").children.length, 300);
  assert.match($("#board-messages").textContent, /待发送/);
  const retained = state.boards[0].messages;
  assert.equal(retained.length, 300);
  assert.equal(retained[0].id, "msg-1");
  assert.equal(retained.at(-1).requestId, request_id);
  assert.equal(retained.filter(m => m.requestId === request_id).length, 1);
  assert.equal($("#btn-board-post").disabled, false);
  assert.equal($("#btn-board-clear").disabled, false);
  await poll();
});

test("two out-of-order session replies cannot replace the latest session or steal its poll", async t => {
  const { $, bindings, hold, poll, calls, click } = await mount(t);
  const select = id => {
    const trigger = $("#session-select").querySelector(".ui-select-trigger");
    trigger.click();
    const menu = $("#" + trigger.getAttribute("aria-controls"));
    menu.children.find(o => o.querySelector(".ui-select-option-label").textContent === id).click();
  };
  const releaseB = hold("app_get_snapshot");
  select("B");
  const releaseC = hold("app_get_snapshot");
  select("C");
  select("D");
  await flush();
  const timer = bindings.pollTimer;
  await releaseC();
  await releaseB();
  assert.deepEqual(calls("app_get_snapshot").slice(-3).map(a => a.session_id), ["B", "C", "D"]);
  assert.equal(bindings.boundSessionId, "D");
  assert.equal(bindings.pollTimer, timer);
  assert.equal(bindings.currentSnapshot.board.sessionId, "D");
  assert.match($("#detail-title").textContent, /^任务 3 /);
  assert.equal((await poll()).session_id, "D");
  await click("#view-board");
  assert.equal($("#board-messages").children.length, 1);
  assert.match($("#board-messages").textContent, /协作留言 D-0/);
  select("A");
  await flush();
  assert.equal(bindings.boundSessionId, "A");
  assert.equal($("#board-messages").children.length, 300);
  assert.match($("#board-messages").textContent, /协作留言 A-299/);
  assert.equal($("#board-pins").children.length, 20);
});

test("escaped literals, real Marked output, URL policy and the unsupported-DOM fallback", () => {
  const purify = sanitizer();
  const { escapeHtml, renderMarkdown, renderDiff } = loadRenderers(purify);
  const fallback = loadRenderers(sanitizer(false));
  const { probes, urls, markdown } = corpus();
  assert.equal(escapeHtml('"<&>\''), "&quot;&lt;&amp;&gt;&#39;");
  assert.equal(fallback.renderMarkdown(markdown), escapeHtml(markdown));
  const doc = createDocument();
  const box = doc.createElement("div");
  for (const probe of probes) {
    const literal = escapeHtml(probe);
    assert.doesNotMatch(literal, /[<>"']/);
    box.innerHTML = literal;
    assert.equal(box.textContent, probe);
    const diff = `diff --git a/${probe} b/b\n@@ -1 +1 @@\n-${probe}\n+${probe}`;
    box.innerHTML = renderDiff(diff);
    assert.equal(box.querySelector(".diff-add").textContent, "+" + probe);
    assert.equal(box.querySelector(".diff-del").textContent, "-" + probe);
    box.innerHTML = renderDiff(probe + " | 2 +-");
    assert.equal(box.textContent, probe + " | 2 +-");
  }
  box.innerHTML = renderMarkdown(markdown);
  assert.equal(box.querySelector("strong").textContent, "MD-CANARY");
  assert.deepEqual(box.querySelectorAll("[href]").map(a => a.getAttribute("href")), ["https://example.invalid/ok"]);
  assert.equal(box.querySelector("code").textContent.trim(), probes[0]);
  const config = purify.options;
  assert.equal(config.ALLOW_DATA_ATTR, false);
  assert.equal(config.ALLOW_ARIA_ATTR, false);
  assert.ok(config.ALLOWED_TAGS.includes("a"));
  assert.ok(!config.ALLOWED_TAGS.some(tag => /^(img|svg|iframe|script|object|style)$/.test(tag)));
  assert.ok(!config.ALLOWED_ATTR.some(attr => /^(?:on|style|src)/.test(attr)));
  const allowed = ["https://example.invalid", "HTTP://example.invalid", "mailto:qa@example.invalid"];
  for (const url of [...urls, "file:///tmp/lower", ...allowed]) {
    const a = doc.createElement("a");
    a.tagName = "A";
    a.setAttribute("href", url);
    purify.hook(a);
    const ok = allowed.includes(url);
    assert.equal(config.ALLOWED_URI_REGEXP.test(url), ok, url);
    assert.equal(a.getAttribute("href"), ok ? url : null, url);
    if (ok) {
      assert.equal(a.getAttribute("target"), "_blank");
      assert.equal(a.getAttribute("rel"), "noopener noreferrer");
    }
  }
  const input = doc.createElement("input");
  input.tagName = "INPUT";
  purify.hook(input);
  assert.equal(input.getAttribute("type"), "checkbox");
  assert.equal(input.disabled, true);
  assert.deepEqual(doc.issues, []);
});

test("Wave 3B: Git file grouping keeps metadata outside folds and counts actual hunk changes only", () => {
  const { renderDiff, LIVE_DIFF_HEADER, DIFF_TRUNCATION_PREFIX } = loadRenderers(sanitizer());
  const marker = DIFF_TRUNCATION_PREFIX + "，超过 40000 字符]";
  const html = renderDiff([
    LIVE_DIFF_HEADER,
    "diff --git a/my b/file name b/my b/file name", "--- a/my b/file name", "+++ b/my b/file name",
    "@@ -1,2 +1,2 @@", "--- heading", "+++ heading", " unchanged",
    "@@ -7,0 +8 @@ context", "+extra", "\\ No newline at end of file",
    'diff --git "a/old file" "b/new file"', "similarity index 100%", "rename from old file", "rename to new file",
    "diff --git a/image b/image", "Binary files a/image and b/image differ", marker,
  ].join("\r\n"));
  assert.ok(html.indexOf(LIVE_DIFF_HEADER) < html.indexOf("<details"));
  assert.ok(html.indexOf(marker) > html.lastIndexOf("</details>"));
  const doc = createDocument();
  const box = doc.createElement("div");
  box.innerHTML = html;
  const files = box.querySelectorAll("details");
  assert.equal(files.length, 3);
  assert.match(files[0].querySelector("summary").textContent, /^my b\/file name/);
  assert.match(files[1].querySelector("summary").textContent, /^old file → new file/);
  assert.equal(files[0].querySelectorAll(".diff-header").length, 2);
  assert.deepEqual(files.map(n => n.querySelector(".diff-stat-add").textContent), ["+2", "+0", "+0"]);
  assert.deepEqual(files.map(n => n.querySelector(".diff-stat-del").textContent), ["-1", "-0", "-0"]);
  assert.deepEqual(doc.issues, []);
  for (const text of ["@@ -1 +1 @@\n-old\n+new", "diff --git a/x b/x\n@@ -1 +1 @@\n-old\n+new"]) {
    const fragment = renderDiff(text);
    assert.doesNotMatch(fragment, /<details/);
    assert.match(fragment, /diff-del">-old/);
    assert.match(fragment, /diff-add">\+new/);
  }
  assert.match(renderDiff("docs | 3 ++-"), /diff-stat-add">\+\+/);
});

test("Wave 3B: stream, reroute, diagnostics, untracked paths, subdir and collapsible filenames stay literal", async t => {
  const { probes } = corpus();
  const state = createScenario();
  const job = state.jobs[0];
  job.changedFiles = [];
  job.events = [{ seq: 24, ts: job.updatedAt, type: "cmd", text: "initial" }];
  job.eventCount = 1;
  const { $, click, poll } = await mount(t, state);
  for (const [i, probe] of probes.entries()) {
    const path = `dir/${probe} & "${i}".txt`;
    Object.assign(job, {
      status: "running", phase: "snapshot", worktreeBase: probe, worktreeSubdir: path,
      reroutedModel: { fromModel: probe, toModel: path, reason: probe },
      livePreview: { type: i % 2 ? "delta" : "think", text: probe, ts: job.updatedAt },
      errorDiagnostics: probe,
      diffText: [
        `diff --git a/${path} b/${path}`, "@@ -1 +1 @@", "-old", "+" + probe,
        "diff --git a/safe b/safe", "@@ -0,0 +1 @@", "+ok",
      ].join("\n"),
    });
    job.gitSummary.untrackedPreview = [path, probe];
    await click("[data-tab=events]");
    await poll();
    assert.equal($("#live-text").textContent, probe);
    assert.equal($("#live-text").children.length, 0);
    assert.equal($("#error-diagnostics").hidden, true, "ignore diagnostics on running jobs");
    assert.ok($("#detail-reroute").textContent.includes(path));
    assert.ok($("#detail-reroute").title.includes(probe));
    assert.equal($("#detail-reroute").children.length, 0);
    await click("[data-tab=diff]");
    assert.ok($("#git-summary").textContent.includes(path));
    assert.equal($("#git-summary").title, probe);
    assert.equal($("#git-summary").children.length, 0);
    assert.ok($("#git-untracked").textContent.includes(path));
    assert.equal($("#git-untracked").children.length, 0);
    const files = $("#diff-content").querySelectorAll(".diff-file");
    assert.equal(files.length, 2);
    assert.ok(files.every(node => node.tag === "details" && node.getAttribute("open") !== null));
    const summary = files[0].querySelector("summary");
    assert.ok(summary.textContent.startsWith(path));
    assert.equal(summary.getAttribute("title"), `diff --git a/${path} b/${path}`);
    assert.equal(summary.children.length, 1);
    assert.equal(files[0].querySelector(".diff-add").textContent, "+" + probe);
    job.status = i % 2 ? "failed" : "aborted";
    await poll();
    assert.equal($("#error-diagnostics").hidden, false);
    assert.equal($("#error-diagnostics").open, false);
    assert.equal($("#diagnostics-text").textContent, probe);
    assert.equal($("#diagnostics-text").children.length, 0);
    await click("[data-tab=events]");
    assert.equal($("#live-preview").hidden, true);
    assert.equal($("#live-text").textContent, "");
  }
});

test("Wave 3B: malformed token counts, rates, phase and counters cannot inject or escape their ranges", async t => {
  const { $, poll, state } = await mount(t);
  const job = state.jobs[0];
  for (const value of [NaN, Infinity, -Infinity, null, undefined, true, "0.3", [], {}, ...corpus().probes]) {
    job.tokenUsage = {
      total: { totalTokens: value }, last: { totalTokens: value },
      cacheHitRate: value, contextUsageRatio: value,
    };
    job.phase = job.droppedEventCount = job.compactionCount = value;
    await poll();
    assert.equal($("#detail-tokens").hidden, true);
    assert.equal($("#detail-tokens").textContent, "");
    assert.equal($("#detail-phase").hidden, true);
    assert.equal($("#detail-compactions").hidden, true);
    assert.equal($("#events-notice").hidden, true);
  }
  job.tokenUsage = {
    total: { totalTokens: Number.MAX_VALUE }, last: { totalTokens: -12 },
    cacheHitRate: -0.01, contextUsageRatio: Number.MAX_VALUE,
  };
  await poll();
  assert.equal($("#detail-tokens").textContent, `Token ${Number.MAX_SAFE_INTEGER} · 最近 0 · 缓存 0% · 上下文 100%`);
});

test("prompt image chips keep hostile names literal and reject untrusted detail on metadata-only refresh", async t => {
  const { $, state, click, poll } = await mount(t, createScenario({ hostile: true }));
  await click("[data-tab=prompts]");
  const panel = $("#tab-prompts");
  const prompt = state.jobs[0].prompts[0];
  const chips = panel.querySelectorAll(".prompt-image-chip");
  assert.equal(chips.length, 3);
  assert.equal(chips[0].querySelector(".prompt-image-name").textContent, prompt.images[0].name);
  assert.match(chips[0].textContent, /14\.2 KBoriginal$/);
  assert.equal(chips[1].textContent, "图.gif99 B");
  assert.match(chips[2].textContent, /1\.2 MBlow$/);
  for (const probe of corpus().probes) {
    const name = "x".repeat(120) + probe + ".png";
    prompt.images = [{ name, sizeBytes: 99, detail: probe }];
    await poll();
    const chip = panel.querySelector(".prompt-image-chip");
    assert.equal(chip.textContent, name + "99 B");
    assert.equal(chip.querySelector(".prompt-image-name").children.length, 0);
    assert.equal(chip.querySelectorAll(".prompt-image-detail").length, 0);
  }
  delete prompt.images;
  await poll();
  assert.equal(panel.querySelectorAll(".prompt-images").length, 0);
});

test("untrusted snapshot text stays literal in IDs, metadata, board Markdown, prompts and diff with filtered file URIs", async t => {
  const { $, state, click, calls, poll } = await mount(t, createScenario({ hostile: true }));
  const { probes, urls } = corpus();
  const job = state.jobs[0];
  const item = $(".job-item");
  assert.equal(item.dataset.jobId, job.jobId);
  assert.equal(item.querySelector(".job-title").textContent, job.title);
  assert.equal(item.querySelector(".board-role").textContent, job.agentName);
  assert.equal($(".chip").dataset.model, job.model);
  assert.equal($("#workspace-path").textContent, job.workspace.shortPath);
  await click("[data-tab=events]");
  assert.ok($("#tab-events").textContent.includes(probes[0]));
  await click("[data-tab=prompts]");
  assert.ok($("#tab-prompts").textContent.includes(probes[1]));
  for (const [control, container] of [["[data-tab=response]", "#tab-response"], ["#view-board", "#board-messages"]]) {
    await click(control);
    assert.ok($(container).querySelectorAll("strong").some(n => n.textContent === "MD-CANARY"));
    assert.deepEqual($(container).querySelectorAll("[href]").map(a => a.getAttribute("href")), ["https://example.invalid/ok"]);
  }
  assert.equal($("#board-pins").querySelector("[data-pin-key]").dataset.pinKey, state.boards[0].pins[0].key);
  await click("#view-jobs");
  await click("[data-tab=diff]");
  assert.ok($("#diff-content").textContent.includes(probes[0]));
  const pills = $("#diff-files").querySelectorAll(".file-pill");
  assert.equal(pills.length, 80);
  assert.ok(pills[0].textContent.includes(probes[1]));
  const aux = "com.google.antigravity/toggle-aux-pane";
  for (const pill of pills.slice(0, urls.length)) {
    assert.ok(pill.disabled);
    assert.equal(pill.dataset.uri, "");
    pill.emit("click");
  }
  assert.equal(calls(aux).length, 0);
  pills.at(-1).click();
  assert.deepEqual(calls(aux), [{ tabType: "fileView", uri: job.changedFiles.at(-1).fileUri }]);
  for (const url of [...urls, "http://example.invalid", "file:///project/file"]) {
    state.update.availableUpdate.releaseUrl = url;
    await poll();
    await click("#btn-update-open");
    assert.equal(calls("link").length, 0, url);
    assert.equal($("#update-link").hidden, true);
  }
  const url = "https://example.invalid/release";
  state.update.availableUpdate.releaseUrl = url;
  await poll();
  await click("#btn-update-open");
  assert.deepEqual(calls("link"), [{ url }]);
  t.diagnostic(JSON.stringify({ markupProbes: probes.length, blockedFiles: urls.length, blockedReleases: urls.length + 2 }));
});

test("quota primary/secondary reject non-finite or non-numeric input and clamp CSS widths", async t => {
  const { $, state, poll } = await mount(t);
  const cases = [
    [NaN], [Infinity], [-Infinity], [null], [true], ["99"], ["100%;background:url(javascript:)"],
    ['99" onclick=""'], [-50, 0], [999, 100], [4.6, 5], [20.4, 20], [0, 0], [100, 100],
  ];
  for (const [remainingPercent, expected] of cases) {
    const windows = [300, 10080].map(windowDurationMins => ({
      remainingPercent, usedPercent: Infinity, resetsAt: NaN, windowDurationMins, resetPassed: false,
    }));
    state.quota = { status: "stale", windows, primary: windows[0], secondary: windows[1] };
    await poll();
    const strip = $("#quota-strip");
    const widths = strip.querySelectorAll(".quota-fill").map(n => n.getAttribute("style"));
    assert.doesNotMatch(strip.title + strip.textContent, /NaN|Infinity|onclick|javascript|background/i);
    if (expected === undefined) {
      assert.deepEqual(widths, []);
      assert.equal(strip.textContent, "额度 --");
    } else {
      assert.deepEqual(widths, Array(2).fill(`width:${expected}%`));
      assert.equal(strip.textContent, `5h ${expected}% (旧)周 ${expected}% (旧)`);
    }
  }
  t.diagnostic(JSON.stringify({ quotaInputs: cases.length, quotaWindows: cases.length * 2 }));
});
