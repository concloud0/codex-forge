import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { StoreCorruptError } from "../src/atomic-file.mjs";
import { createJobStore, sanitizeJob, summarizeJob } from "../src/job-store.mjs";

const ts = "2026-01-01T00:00:00.000Z";

function fixture(t, jobs) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "schema-compat-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  const store = createJobStore({ dataDir, instanceId: `inst_${process.pid}_server` });
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify(jobs));
  return store;
}

// Use extension names that are still unknown after the P0/P1 schema additions.
function record(jobId) {
  return {
    jobId, status: "running", whipCount: 1, futureDurationMs: 42, futureCwd: "/future",
    futureUsage: { input: 5, details: [null, false, { cached: 3 }] }, futurePhase: "initial",
    events: [{ ts, type: "delta", text: "a", seq: 1, futureSeq: 1, whipCount: 1 }],
    prompts: [{ ts, text: "prompt", whipCount: 1, attachments: ["a"] }],
    responses: [{ ts, text: "draft", whipCount: 1, metrics: { total: 2 } }],
  };
}

function checkMetadata(job) {
  assert.equal(job.futureDurationMs, 42);
  assert.equal(job.futureCwd, "/future");
  assert.deepEqual(job.futureUsage, record(job.jobId).futureUsage);
  assert.equal(job.futurePhase, "initial");
  assert.equal(job.events[0].seq, 1);
  assert.equal(job.events[0].futureSeq, 1);
  assert.equal(job.events[0].whipCount, 1);
  assert.deepEqual(job.prompts[0].attachments, ["a"]);
  assert.deepEqual(job.responses[0].metrics, { total: 2 });
}

test("extensions are cloned and survive strict reads, unrelated updates and stale recovery", (t) => {
  const raw = record("stale");
  const job = sanitizeJob(raw);
  raw.futureUsage.details[2].cached = 0;
  raw.prompts[0].attachments.push("b");
  raw.responses[0].metrics.total = 0;
  checkMetadata(job);
  const store = fixture(t, [record("stale"), { ...record("sibling"), status: "completed" }]);
  store.loadJobsStrict().forEach(checkMetadata);
  store.updateJobs(([active]) => {
    active.lastResponse = "partial";
    return [];
  });
  JSON.parse(fs.readFileSync(store.JOBS_FILE, "utf8")).forEach(checkMetadata);
  assert.equal(store.reconcileStaleJobs().recoveredCount, 1);
  const jobs = store.loadJobsStrict();
  jobs.forEach(checkMetadata);
  assert.equal(jobs[0].status, "aborted");
  assert.equal(jobs[0].responses[0].text, "partial");
  assert.equal(jobs[0].responses[0].status, "aborted");
  assert.equal(jobs[1].status, "completed");
});

test("the runner merges progress and completion with newer active and sibling records", (t) => {
  const turn = { jobId: "active", whipCount: 1, launchNonce: "nonce" };
  const store = fixture(t, [
    { ...record("active"), ...turn }, { ...record("sibling"), status: "completed" },
  ]);
  store.writeTurnInput("active", 1, "nonce", { ...turn, prompt: "test" });
  // Run the CLI and its real progress/finalize hooks, replacing only the external turn.
  const script = `
    import fs from "node:fs";
    import { CodexAppServerClient } from "./src/codex-runtime.mjs";
    import { addJobEvent, createJobStore } from "./src/job-store.mjs";
    CodexAppServerClient.prototype.executeTurn = async function(job) {
      const store = createJobStore({ dataDir: this.dataDir, instanceId: "server" });
      function annotate(version) {
        store.updateJobs((jobs) => {
          for (const j of jobs) {
            j.futurePhase = "futurePhase-" + version;
            j.events[0].futureSeq = version;
            j.prompts[0].attachments = [version];
            j.responses[0].metrics.total = version;
          }
          return [];
        });
      }
      annotate(2);
      job.lastResponse = "stream";
      addJobEvent(job, "delta", "b");
      addJobEvent(job, "think", "start");
      await this.onProgress(job, { immediate: true });
      fs.copyFileSync(store.JOBS_FILE, store.JOBS_FILE + ".progress");
      annotate(3);
      store.updateJobs(([active]) => {
        active.events.at(-1).futureSeq = 4;
        addJobEvent(active, "server", "external");
        active.responses[0].error = "obsolete";
        active.responses.push({ whipCount: 0, ts: active.startedAt, text: "old", extra: true });
        return [];
      });
      addJobEvent(job, "think", "ing");
      return { status: "completed", items: [{ type: "agentMessage", text: "final" }] };
    };
    await import("./scripts/job-runner.mjs");
  `;
  execFileSync(process.execPath, [
    "--input-type=module", "-e", script, "--",
    "--data-dir", store.DATA_DIR, "--job", "active", "--whip", "1", "--nonce", "nonce",
  ], { cwd: new URL("../", import.meta.url), timeout: 15_000, windowsHide: true });
  const progress = JSON.parse(fs.readFileSync(store.JOBS_FILE + ".progress", "utf8"));
  const final = JSON.parse(fs.readFileSync(store.JOBS_FILE, "utf8"));
  for (const [jobs, version] of [[progress, 2], [final, 3]]) {
    assert.equal(jobs.length, 2);
    for (const job of jobs) {
      assert.equal(job.futurePhase, "futurePhase-" + version);
      assert.equal(job.events[0].futureSeq, version);
      assert.deepEqual(job.prompts[0].attachments, [version]);
      assert.equal(job.responses[0].metrics.total, version);
    }
    assert.equal(jobs[1].events[0].text, "a");
    assert.equal(jobs[1].responses[0].text, "draft");
  }
  assert.equal(progress[0].status, "running");
  assert.equal(progress[0].lastResponse, "stream");
  assert.deepEqual(progress[0].events.map((e) => e.text), ["ab", "start"]);
  const [active] = final;
  assert.equal(active.status, "completed", active.error);
  assert.deepEqual(active.events.map((e) => e.type), ["delta", "think", "server", "done"]);
  assert.equal(active.events[1].text, "starting");
  assert.equal(active.events[1].futureSeq, 4);
  assert.deepEqual(active.events.map((event) => event.seq), [1, 2, 3, 4]);
  assert.equal(active.responses[0].text, "final");
  assert.equal(active.responses[0].error, undefined);
  assert.equal(active.responses[1].extra, true);
  assert.equal(store.readCompletionSignal("active", 1).status, "completed");
});

test("dangerous keys are stripped from every record and nested extension object", () => {
  const unsafe = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"prototype":1}');
  const inject = (item) => ({ ...item, ...unsafe, nested: [{ ...unsafe, ok: true }] });
  const raw = inject(record("safe"));
  for (const key of ["events", "prompts", "responses"]) raw[key] = raw[key].map(inject);
  const job = sanitizeJob(raw);
  for (const item of [job, job.events[0], job.prompts[0], job.responses[0]]) {
    assert.equal(Object.getPrototypeOf(item), Object.prototype);
    for (const key of Object.keys(unsafe)) assert.equal(Object.hasOwn(item, key), false);
    assert.deepEqual(item.nested, [{ ok: true }]);
  }
  assert.equal(Object.prototype.polluted, undefined);
});

test("only enumerable own JSON data is copied without invoking getters or toJSON", () => {
  const raw = Object.assign(Object.create({ inherited: 1 }), record("values"), {
    missing: undefined, fn() {}, symbol: Symbol(), nan: NaN, infinite: Infinity, bigint: 1n,
    toJSON() { assert.fail("toJSON called"); },
  });
  Object.defineProperty(raw, "hidden", { value: 1 });
  Object.defineProperty(raw, "getter", { enumerable: true, get() { assert.fail("getter called"); } });
  raw.nested = { keep: 0, omit: NaN, toJSON: raw.toJSON };
  raw.invalidArray = [1, undefined, 3];
  raw.cycle = raw;
  const job = sanitizeJob(raw);
  checkMetadata(job);
  assert.deepEqual(job.nested, { keep: 0 });
  for (const key of ["inherited", "hidden", "getter", "missing", "fn", "symbol", "nan", "infinite", "bigint",
    "toJSON", "cycle", "invalidArray"]) {
    assert.equal(Object.hasOwn(job, key), false, key);
  }
  assert.doesNotThrow(() => JSON.stringify(job));
});

test("extension depth and key limits apply independently at every record and object", () => {
  const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => ["x" + i, i]));
  const six = [[[[[[1]]]]]];
  const raw = { jobId: "limits", six, seven: [six], nested: many, ...many, events: [many] };
  const job = sanitizeJob(raw);
  assert.deepEqual(job.six, six);
  assert.equal(job.seven, undefined);
  assert.equal(Object.keys(job.nested).length, 32);
  assert.equal(Object.keys(job).filter((key) => key.startsWith("x")).length, 30);
  assert.equal(job.events[0].x31, 31);
  assert.equal(job.events[0].x32, undefined);
});

test("a deeply nested future value cannot overflow the stack during a locked rewrite", (t) => {
  const store = fixture(t, []);
  const deep = "[".repeat(20_000) + "0" + "]".repeat(20_000);
  fs.writeFileSync(store.JOBS_FILE, `[{"jobId":"deep","status":"running","deep":${deep},"keep":42}]`);
  store.updateJobs(() => []);
  const [job] = store.loadJobsStrict();
  assert.equal(Object.hasOwn(job, "deep"), false);
  assert.equal(job.keep, 42);
});

test("the 16 KiB UTF-8 JSON budget is shared across retained records and resets per job", (t) => {
  const limit = 16 * 1024;
  const extension = { data: "界".repeat(1000) };
  const item = { ts, text: "ok", whipCount: 1, ...extension };
  const remaining = limit - 3 * Buffer.byteLength(JSON.stringify(extension));
  const exact = "x".repeat(remaining - Buffer.byteLength(JSON.stringify({ fits: "" })));
  const store = fixture(t, [{
    jobId: "budget", status: "running", events: [{ ts, type: "log", text: "ok", ...extension }], prompts: [item],
    responses: [{ ...item, data: "x".repeat(15000) }, item],
    huge: "界".repeat(6000), escaped: "\n".repeat(9000), fits: exact, overflow: 1,
  }, record("other")]);
  store.updateJobs(() => []);
  const [job, other] = store.loadJobsStrict();
  for (const key of ["events", "prompts", "responses"]) assert.equal(job[key][0].data, extension.data);
  assert.equal(job.fits, exact);
  for (const key of ["huge", "escaped", "overflow"]) assert.equal(Object.hasOwn(job, key), false);
  checkMetadata(other);
});

test("optional and runtime fields cannot bypass sanitization, and summaries stay explicit", () => {
  const raw = record("reserved");
  Object.assign(raw, {
    runnerPid: -1, launchNonce: "!", heartbeatAt: "bad", abortRequestedAt: 1, launchDeadlineAt: false,
    serviceTier: "auto", turnServiceTier: 1, resolvedServiceTier: "/", cancelRequested: true,
    cancelReason: "stale", _turnError: "old", activeTurnId: "stale", title: "a".repeat(100),
  });
  Object.assign(raw.responses[0], { status: "running", error: 123 });
  const job = sanitizeJob(raw);
  for (const key of ["runnerPid", "launchNonce", "heartbeatAt", "abortRequestedAt", "launchDeadlineAt",
    "serviceTier", "turnServiceTier", "resolvedServiceTier", "cancelRequested", "cancelReason", "_turnError", "activeTurnId"]) {
    assert.equal(job[key], undefined, key);
  }
  assert.equal(job.responses[0].status, undefined);
  assert.equal(job.responses[0].error, undefined);
  assert.equal(job.title.length, 80);
  const summary = summarizeJob(job);
  assert.equal(summary.lastEventText, "[delta] a");
  for (const key of ["futureCwd", "futurePhase", "futureUsage", "futureDurationMs"]) assert.equal(Object.hasOwn(summary, key), false);
});

test("future fields never excuse corruption of v0.1.0 required fields", (t) => {
  const store = fixture(t, []);
  for (const invalid of [{ jobId: " " }, { status: "unknown" }, { changedFiles: [{ path: "a", status: 1 }] }]) {
    const data = JSON.stringify([{ ...record("bad"), ...invalid }]);
    fs.writeFileSync(store.JOBS_FILE, data);
    assert.throws(() => store.loadJobsStrict(), StoreCorruptError);
    assert.throws(() => store.updateJobs(() => []), StoreCorruptError);
    assert.equal(fs.readFileSync(store.JOBS_FILE, "utf8"), data);
  }
});
