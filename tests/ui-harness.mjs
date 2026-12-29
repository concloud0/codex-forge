import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { delimiter } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { build } from "esbuild";
import { canAccessAppJob } from "../src/worktree-cleanup.mjs";
import { clearHistory, dragonAck, filterJobs, historySummary, postBoardMessage, updateSettings } from "../scripts/e2e-ui-browser.mjs";

const ui = new URL("../src/ui/", import.meta.url);
const html = await readFile(new URL("index.html", ui), "utf8");
const source = await readFile(new URL("app.ts", ui), "utf8");
const { outputFiles } = await build({
  stdin: {
    sourcefile: "app.ts", resolveDir: fileURLToPath(ui), loader: "ts",
    // Custom dropdowns expose labels and ARIA state in the DOM but no native value.
    contents: source + "\nexport { boundSessionId, hostSessionId, sessionDropdown, boardTargetDropdown, pollTimer, confirmedSettings, currentSnapshot, whipDraftByJob };",
  },
  bundle: true, write: false, format: "cjs", target: "es2022",
  nodePaths: process.env.NODE_PATH?.split(delimiter),
  external: ["@modelcontextprotocol/ext-apps", "dompurify"],
});
const script = new Script(outputFiles[0].text, { filename: "app.bundle.js" });

// Only the tag, class, id and attribute selectors used by the monitor.
function matcher(selector) {
  if (selector.includes(",")) {
    const matches = selector.split(/,\s*/).map(matcher);
    return node => matches.some(match => match(node));
  }
  if (selector.startsWith("button.")) return node => node.tag === "button" && node.classList.contains(selector.slice(7));
  if (selector.startsWith(".")) return node => node.classList.contains(selector.slice(1));
  if (selector.startsWith("#")) return node => node.id === selector.slice(1);
  const [, tag, attr, value] = /^(\w+)?(?:\[([\w-]+)(?:=([\w-]+))?\])?$/.exec(selector);
  return node => (!tag || node.tag === tag) && (!attr ||
    (value === undefined ? node.getAttribute(attr) !== null : node.getAttribute(attr) === value));
}

// Decode once, after tokenization, as a browser does for escaped text and attributes.
function decode(value) {
  const entities = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };
  return value.replace(/&(amp|lt|gt|quot|#39);/g, (_, key) => entities[key]);
}

class Element {
  children = [];
  parentElement = null;
  writes = 0;
  attrs = new Map();
  listeners = new Map();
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
  classes = new Set();
  classList = {
    contains: name => this.classes.has(name),
    add: name => this.classes.add(name),
    remove: name => this.classes.delete(name),
    toggle: (name, enabled) => {
      this.writes++;
      return enabled ? this.classes.add(name) : this.classes.delete(name);
    },
  };

  constructor(tag, document) {
    this.tag = tag;
    this.document = document;
  }
  set className(value) { this.classes = new Set(value.split(/\s+/).filter(Boolean)); }
  setAttribute(key, value) {
    this.writes++;
    this.attrs.set(key, String(value));
    if (key === "class") this.className = value;
    if (key === "id" || key === "value") this[key] = value;
    if (key === "hidden" || key === "disabled" || key === "open") this[key] = true;
    if (key.startsWith("data-")) {
      this.dataset[key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = value;
    }
  }
  getAttribute(key) {
    if (key.startsWith("data-")) return this.dataset[key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] ?? null;
    return this.attrs.get(key) ?? null;
  }
  removeAttribute(key) { this.attrs.delete(key); }
  append(...nodes) {
    for (const node of nodes) {
      if (node?.tag === "#fragment") this.append(...node.children);
      else this.insertBefore(node, null);
    }
  }
  replaceChildren(...nodes) {
    this.writes++;
    for (const child of this.children) {
      child.parentElement = null;
      if (child.contains(this.document.activeElement)) this.document.activeElement = null;
    }
    this.children = [];
    this.text = "";
    this.append(...nodes);
  }
  remove() {
    if (!this.parentElement) return;
    const parent = this.parentElement;
    parent.writes++;
    parent.children.splice(parent.children.indexOf(this), 1);
    this.parentElement = null;
    if (this.contains(this.document.activeElement)) this.document.activeElement = null;
  }
  insertBefore(node, before) {
    if (node === before) return;
    this.writes++;
    node.remove();
    node.parentElement = this;
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node);
  }
  contains(node) { return this === node || this.children.some(child => child.contains(node)); }
  set textContent(value) { this.replaceChildren(); this.text = value; }
  get textContent() { return this.text + this.children.map(child => child.textContent).join(""); }

  // Parse both the template body and app-generated lists, including data-* and boolean attributes.
  set innerHTML(markup) {
    this.replaceChildren();
    const stack = [this];
    for (const [token] of markup.matchAll(/<!--[\s\S]*?-->|<[^>]+>|[^<]+/g)) {
      if (token.startsWith("<!--")) continue;
      if (token.startsWith("</")) {
        assert.equal(stack.pop().tag, token.slice(2, -1));
      } else if (token.startsWith("<")) {
        const [, tag, attrs] = /^<([\w-]+)(.*)>$/s.exec(token);
        const node = this.document.createElement(tag);
        for (const [, key, value = ""] of attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
          node.setAttribute(key, decode(value));
        }
        stack.at(-1).append(node);
        if (!token.endsWith("/>") && !["input", "br", "hr", "img"].includes(tag)) stack.push(node);
      } else {
        stack.at(-1).text += decode(token);
      }
    }
    assert.equal(stack.length, 1, "unclosed template tag");
  }
  querySelectorAll(selector) {
    const match = matcher(selector);
    const result = [];
    function visit(node) {
      for (const child of node.children) {
        if (match(child)) result.push(child);
        visit(child);
      }
    }
    visit(this);
    return result;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector) {
    const match = matcher(selector);
    for (let node = this; node; node = node.parentElement) if (match(node)) return node;
    return null;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  emit(type, fields = {}) {
    const event = { target: this, preventDefault() {}, ...fields };
    for (let node = this; node; node = type === "click" ? node.parentElement : null) {
      for (const fn of node.listeners.get(type) ?? []) fn(event);
    }
  }
  click() { if (!this.disabled) this.emit("click"); }
  input(value) { this.value = value; this.emit("input"); }
  focus() { this.document.activeElement = this; }
  scrollTo(left, top) { this.scrollLeft = left; this.scrollTop = top; }
  scrollIntoView() {}
  getBoundingClientRect() { return { left: 10, top: 10, bottom: 40, width: 180 }; }
}

function createDocument() {
  const document = {
    documentElement: { clientWidth: 1000 },
    createElement: tag => new Element(tag, document),
    createDocumentFragment: () => new Element("#fragment", document),
    getElementById: id => document.body.querySelector("#" + id),
    querySelectorAll: selector => document.body.querySelectorAll(selector),
    addEventListener() {},
  };
  document.body = document.createElement("body");
  document.body.innerHTML = /<body[^>]*>([\s\S]*?)<\/body>/.exec(html)[1];
  return document;
}

const ts = "2026-01-01T00:00:00Z";
const settings = {
  model: "test", reasoningEffort: "high", sandbox: "workspace-write", approvalPolicy: "never",
  maxWaitSeconds: 25, dragonSpeakLevel: "L0", renderMarkdown: false, cacheKeepAlive: false,
  revision: 0, writeId: "initial",
};

function job(jobId, overrides = {}) {
  return {
    jobId, title: jobId, threadId: "thread-" + jobId, sessionId: "A", agentName: "backend",
    status: "completed", whipCount: 0, startedAt: ts, updatedAt: ts, finishedAt: ts,
    model: settings.model, reasoningEffort: settings.reasoningEffort, sandbox: settings.sandbox,
    eventCount: 2, events: [{ ts, type: "cmd", text: "command" }, { ts, type: "tool", text: "lookup" }],
    ...overrides,
  };
}

function snapshot(state, { scope = "session", session_id: sid = state.initialSession, filter = "all",
  selected_job_id, job_id = selected_job_id } = {}) {
  const running = jobs => jobs.filter(j => j.status === "running").length;
  const forSession = id => state.jobs.filter(j => j.sessionId === id);
  const local = sid ? forSession(sid) : [];
  const { jobs, counts } = filterJobs(state.jobs, local, scope, filter);
  // As in buildAppSnapshot, All History can list jobs the current binding cannot open.
  const selectedJob = jobs.find(j => j.jobId === job_id && canAccessAppJob(j, scope, sid)) ??
    (filter === "all" ? local[0] : jobs.find(j => canAccessAppJob(j, scope, sid))) ?? null;
  const sessions = state.directory.map(sessionId => ({
    sessionId, label: sessionId, jobCount: forSession(sessionId).length,
    runningCount: running(forSession(sessionId)), pinCount: 0, messageCount: state.messages.length,
  }));
  return structuredClone({
    scope, activeSessionId: sid, settings: state.settings, sessions, jobs: jobs.slice(0, 40),
    ...(state.models ? { models: state.models } : {}),
    ...(state.quota ? { quota: state.quota } : {}),
    selectedJob,
    engine: { state: "ready", runningJobs: running(state.jobs) },
    filter, filteredTotal: jobs.length, counts, memoriesPolicy: state.memoriesPolicy,
    history: historySummary(state.jobs, scope, sid),
    board: sid ? { sessionId: sid, seq: state.boardSeq, pins: state.pins, messages: state.messages } : null,
    boardAgentNames: state.agents,
  });
}

async function mount(t, overrides = {}) {
  const state = {
    initialSession: "A", directory: ["A", "B"], jobs: [job("one")],
    agents: ["backend"], pins: [], messages: [], boardSeq: 1, markdownCalls: 0,
    settings: structuredClone(settings),
    ...overrides,
  };
  const document = createDocument();
  const $ = selector => {
    const node = document.body.querySelector(selector);
    assert.ok(node, "missing " + selector);
    return node;
  };
  const log = [];
  const calls = name => log.filter(call => call.name === name).map(call => call.args);
  const pending = new Map();
  let appInstance = null;
  function hold(name, capturedReply) {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    pending.set(name, { gate, capturedReply });
    return async () => {
      assert.ok(!pending.has(name), name + " was never called");
      release();
      await flush();
    };
  }
  class App {
    constructor() { appInstance = this; }
    async connect() {
      if (state.connectError) throw state.connectError;
    }
    getHostContext() { return {}; }
    getHostCapabilities() { return { message: {}, updateModelContext: {} }; }
    async request({ method, params }) {
      log.push({ name: method, args: structuredClone(params) });
      return { isError: false };
    }
    sendMessage(message) { return this.callServerTool({ name: "sendMessage", arguments: message }); }
    updateModelContext(context) { return this.callServerTool({ name: "updateModelContext", arguments: context }); }
    async callServerTool({ name, arguments: args }) {
      log.push({ name, args: structuredClone(args) });
      const held = pending.get(name);
      pending.delete(name);
      if (held) {
        await held.gate;
        if (held.capturedReply !== undefined) return held.capturedReply;
      }
      if (state.toolHandler) {
        const custom = await state.toolHandler(name, args);
        if (custom !== undefined) return custom;
      }
      if (name === "sendMessage" || name === "updateModelContext") return { isError: false };
      if (name === "app_get_snapshot" && state.failPoll) return { isError: true };
      if (name === "app_ack_dragon_context") return { structuredContent: dragonAck(state.settings, args) };
      if (name === "app_update_settings" || name === "app_clear_history") {
        const bound = { session_id: state.initialSession, ...args };
        const extra = name === "app_update_settings" ? updateSettings(state, bound, now) : clearHistory(state, bound);
        return { isError: Boolean(extra.code), structuredContent: { ...snapshot(state, args), ...extra } };
      }
      if (name === "app_board_post") {
        const board = { sessionId: args.session_id, messages: state.messages, seq: state.boardSeq };
        const posted = postBoardMessage(state, board, args);
        state.boardSeq = board.seq;
        return { isError: !posted };
      }
      const structuredContent = snapshot(state, args);
      if (name === "app_cleanup_worktree") {
        structuredContent.cleanup = { jobId: args.job_id, ok: true, message: "cleaned", requiresForce: false };
      }
      return { structuredContent };
    }
  }

  // No real clocks. Poll tests step the scheduled callback, and flush only drains async continuations.
  const timeouts = new Map();
  const intervals = new Map();
  let now = Date.now();
  let timerId = 0;
  const schedule = timers => (fn, delay = 0) => {
    timers.set(++timerId, Object.assign(() => fn(), { due: now + delay }));
    return timerId;
  };
  t.after(() => {
    timeouts.clear();
    intervals.clear();
    assert.notEqual($("#engine-text").textContent, "连接断开", "snapshot render threw");
  });
  const sandbox = {
    navigator: { clipboard: { async writeText(text) {
      if (state.clipboardDenied) throw new Error("Clipboard denied");
      log.push({ name: "writeText", args: text });
    } } },
    module: { exports: {} }, document, innerHeight: 800, addEventListener() {},
    Date: class extends Date { static now() { return now; } },
    setTimeout: schedule(timeouts), clearTimeout: id => timeouts.delete(id),
    setInterval: schedule(intervals), clearInterval: id => intervals.delete(id),
    require(name) {
      if (name === "@modelcontextprotocol/ext-apps") return { App };
      // Count real renderMarkdown entries, using its escaped fallback outside a browser.
      if (name === "dompurify") return { addHook() {}, get isSupported() { state.markdownCalls++; return false; } };
      throw new Error("Unexpected import " + name);
    },
  };
  sandbox.window = sandbox;
  script.runInNewContext(sandbox);
  await flush();
  assert.ok(calls("app_get_snapshot").length);
  assert.notEqual($("#engine-text").textContent, "连接断开");

  async function poll(expectedCalls = 1) {
    const count = calls("app_get_snapshot").length;
    const id = sandbox.module.exports.pollTimer;
    assert.ok(id !== null && timeouts.has(id), "expected one scheduled poll");
    const run = timeouts.get(id);
    timeouts.delete(id);
    run();
    await flush();
    assert.equal(calls("app_get_snapshot").length, count + expectedCalls);
    assert.notEqual($("#engine-text").textContent, "连接断开");
  }
  function dropdown(selector) {
    const trigger = $(selector).querySelector(".ui-select-trigger");
    const menu = $("#" + trigger.getAttribute("aria-controls"));
    const label = option => option.querySelector(".ui-select-option-label").textContent;
    return {
      trigger, menu,
      selected() {
        const selected = menu.querySelectorAll("[aria-selected=true]");
        assert.equal(selected.length, 1);
        const value = label(selected[0]);
        assert.equal(trigger.querySelector(".ui-select-label").textContent, value);
        return value;
      },
      async choose(value) {
        trigger.click();
        assert.equal(menu.hidden, false);
        const option = menu.children.find(node => label(node) === value);
        assert.ok(option, "missing option " + value);
        option.click();
        await flush();
        assert.equal(this.selected(), value);
      },
    };
  }
  function advance(ms, runTimers = true) {
    now += ms;
    // Polling is stepped independently. A suspended frame can deliver a click
    // before a delayed timer even when the wall-clock deadline has elapsed.
    if (!runTimers) return;
    for (const [id, run] of timeouts) {
      if (id !== sandbox.module.exports.pollTimer && run.due <= now) {
        timeouts.delete(id);
        run();
      }
    }
  }
  return { $, state, calls, hold, poll, advance, now: () => now, dropdown, session: dropdown("#session-select"),
    tickIntervals() { for (const tick of intervals.values()) tick(); },
    bindings: sandbox.module.exports, app: appInstance, timeouts };
}

export { job, mount, settings, snapshot, ts };
