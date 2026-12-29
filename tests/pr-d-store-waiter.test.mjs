import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { StoreCorruptError } from "../src/atomic-file.mjs";
import { boardKey, clearBoard, postBoardMessage, readBoard } from "../src/board-store.mjs";
import { createJobStore } from "../src/job-store.mjs";

const runNode = promisify(execFile);
const session = "pr-d";
const message = { from: "agent", body: "hello" };
const boardName = boardKey(session) + ".json";
const boardModule = new URL("../src/board-store.mjs", import.meta.url).href;
const waiter = fileURLToPath(new URL("../scripts/wait-job.mjs", import.meta.url));
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const ioError = (code) => Object.assign(new Error(code), { code });

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-d-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const board = path.join(dir, "boards", boardName);
  return {
    dir, board, lock: board + ".lock", signal: path.join(dir, "signals", "board." + boardName),
    store: createJobStore({ dataDir: dir, instanceId: `inst_${process.pid}_abcd` }),
  };
}

test("BE-H11: the hard link publishes a complete unique owner, including when reaping a legacy lock", (t) => {
  const { dir, lock } = fixture(t);
  fs.mkdirSync(path.dirname(lock));
  fs.writeFileSync(lock, "");
  fs.utimesSync(lock, 1, 1);
  const owners = [];
  const link = fs.linkSync;
  t.mock.method(fs, "linkSync", (candidate, target) => {
    const payload = readJson(candidate);
    link(candidate, target);
    assert.deepEqual(readJson(target), payload);
    assert.equal(payload.pid, process.pid);
    assert.ok(payload.token && payload.timestamp);
    owners.push(payload.token);
  });
  postBoardMessage(dir, session, message);
  postBoardMessage(dir, session, message);
  assert.equal(owners.length, 3); // reaper, writer, writer
  assert.equal(new Set(owners).size, owners.length);
  assert.deepEqual(fs.readdirSync(path.dirname(lock)), [boardName]);
});

test("BE-H11: an unsupported hard link still publishes an initialized, exclusive owner", (t) => {
  const { dir, lock } = fixture(t);
  const rename = fs.renameSync;
  fs.mkdirSync(path.dirname(lock));
  const live = JSON.stringify({ pid: process.pid, token: "other", timestamp: Date.now() });
  fs.writeFileSync(lock, live);
  let attempts = 0;
  let publications = 0;
  t.mock.method(fs, "linkSync", () => {
    if (++attempts === 2) {
      assert.equal(fs.readFileSync(lock, "utf8"), live);
      fs.unlinkSync(lock);
    }
    throw ioError("ENOTSUP");
  });
  t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to);
    if (to !== lock + ".dir") return;
    const owner = readJson(path.join(to, "owner"));
    assert.equal(owner.pid, process.pid);
    assert.ok(owner.token);
    publications++;
  });
  assert.equal(postBoardMessage(dir, session, message).seq, 1);
  assert.equal(publications, 2);
  assert.deepEqual(fs.readdirSync(path.dirname(lock)), [boardName]);
});

test("M5: Windows EISDIR falls back only for a regular candidate", (t) => {
  const { dir, lock } = fixture(t);
  const link = t.mock.method(fs, "linkSync", () => { throw ioError("EISDIR"); });
  const rename = t.mock.method(fs, "renameSync");
  const send = () => postBoardMessage(dir, session, message);
  if (process.platform === "win32") {
    assert.equal(send().seq, 1);
    assert.ok(rename.mock.calls.some(({ arguments: [, to] }) => to === lock + ".dir"));
    assert.ok(!fs.existsSync(lock + ".dir"));
  }
  // A real directory at the source must still be rejected.
  link.mock.mockImplementation((candidate) => {
    fs.unlinkSync(candidate);
    fs.mkdirSync(candidate);
    throw ioError("EISDIR");
  });
  t.mock.method(process, "emitWarning", () => {});
  assert.throws(send, { code: "EISDIR" });
  assert.ok(!fs.existsSync(lock + ".dir"));
});

test("H3: an old plain PID lock still protects a live legacy writer", (t) => {
  const { dir, lock } = fixture(t);
  fs.mkdirSync(path.dirname(lock));
  fs.writeFileSync(lock, String(process.pid));
  fs.utimesSync(lock, 1, 1);
  const link = fs.linkSync;
  let attempts = 0;
  t.mock.method(fs, "linkSync", (from, to) => {
    if (to === lock && ++attempts === 2) {
      assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid));
      fs.unlinkSync(lock);
    }
    link(from, to);
  });
  assert.equal(postBoardMessage(dir, session, message).seq, 1);
  assert.equal(attempts, 2);
});

test("BE-H11: a stale observation cannot remove a live replacement while taking the reaper guard", (t) => {
  const { dir, lock } = fixture(t);
  const live = { pid: process.pid, token: "live", timestamp: 1 };
  fs.mkdirSync(path.dirname(lock));
  fs.writeFileSync(lock, "");
  fs.utimesSync(lock, 1, 1);
  const link = fs.linkSync;
  let replaced = false;
  t.mock.method(fs, "linkSync", (from, to) => {
    if (to === lock && replaced) {
      assert.deepEqual(readJson(lock), live);
      fs.unlinkSync(lock); // The simulated writer voluntarily releases it now.
    }
    link(from, to);
    if (to === lock + ".reap") {
      fs.unlinkSync(lock);
      fs.writeFileSync(lock, JSON.stringify(live));
      fs.utimesSync(lock, 1, 1);
      replaced = true;
    }
  });
  assert.equal(postBoardMessage(dir, session, message).seq, 1);
  assert.ok(replaced);
});

test("BE-H11: concurrent processes keep every post and commit one copy of a shared request", async (t) => {
  const { dir } = fixture(t);
  const code = `
    import fs from "node:fs";
    import { postBoardMessage } from "${boardModule}";
    const [dir, from] = process.argv.slice(1);
    // Race both publication paths against each other on the same real volume.
    if (from === "c" || from === "d") {
      fs.linkSync = () => { throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" }); };
    }
    for (let n = 0; n < 6; n++) {
      postBoardMessage(dir, "pr-d", { from, body: from + n });
    }
    console.log(postBoardMessage(dir, "pr-d", { from, body: "shared", requestId: "once" }).id);
  `;
  const results = await Promise.all(["a", "b", "c", "d"].map((from) => runNode(process.execPath,
    ["--input-type=module", "-e", code, dir, from], { windowsHide: true, timeout: 30_000 })));
  assert.equal(new Set(results.map(({ stdout }) => stdout.trim())).size, 1);
  const { messages, seq } = readBoard(dir, session);
  assert.equal(seq, 25);
  assert.equal(new Set(messages.map(({ body }) => body)).size, 25);
  assert.deepEqual(messages.map((m) => m.seq), Array.from({ length: 25 }, (_, i) => i + 1));
  assert.deepEqual(fs.readdirSync(path.join(dir, "boards")), [boardName]);
});

test("BE-H11: a replay does not rewrite the board or roll the latest signal back", (t) => {
  const { dir, board, signal } = fixture(t);
  const original = postBoardMessage(dir, session, { ...message, requestId: "one" });
  postBoardMessage(dir, session, message);
  const before = readJson(board);
  const latest = readJson(signal);
  assert.deepEqual(postBoardMessage(dir, session, { ...message, requestId: "one" }), original);
  assert.equal(original.requestId, "one");
  assert.deepEqual(readJson(board), before);
  assert.deepEqual(readJson(signal), latest);
  clearBoard(dir, session, { message_seqs: [original.seq] });
  assert.equal(postBoardMessage(dir, session, { ...message, requestId: "one" }).seq, 3);
});

test("M6/L3: normalize request IDs and reject conflicting payloads without changing either file", (t) => {
  const { dir, board, signal } = fixture(t);
  const send = (fields) => postBoardMessage(dir, session, { ...message, requestId: "one", ...fields });
  assert.throws(() => send({ requestId: "  \t " }), /requestId/);
  const original = send({ requestId: " one ", body: " hello " });
  assert.equal(original.requestId, "one");
  assert.deepEqual(send({ type: "note", to: " all " }), original);
  const before = [readJson(board), readJson(signal)];
  for (const change of [{ type: "blocker" }, { body: "changed" }, { to: "overseer" }]) {
    assert.throws(() => send(change), /requestId.*conflict/i);
  }
  assert.deepEqual([readJson(board), readJson(signal)], before);
});

test("BE-H11: a process exiting just after the board rename leaves a recoverable commit", async (t) => {
  const { dir, board, lock, signal } = fixture(t);
  const code = `
    import fs from "node:fs";
    import { postBoardMessage } from "${boardModule}";
    const [dir, board] = process.argv.slice(1);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === board) process.exit(43);
    };
    postBoardMessage(dir, "pr-d", { from: "agent", body: "hello", requestId: "interrupted" });
  `;
  await assert.rejects(runNode(process.execPath, ["--input-type=module", "-e", code, dir, board],
    { windowsHide: true, timeout: 10_000 }), { code: 43 });
  const committed = readJson(board);
  assert.equal(committed.seq, 1);
  assert.ok(fs.existsSync(lock) && !fs.existsSync(signal));
  fs.utimesSync(lock, 1, 1); // Advance past the stale grace period without sleeping.
  const replay = postBoardMessage(dir, session, { ...message, requestId: "interrupted" });
  assert.deepEqual(replay, committed.messages[0]);
  assert.deepEqual(readJson(board), committed);
  assert.ok(!fs.existsSync(lock));
});

test("BE-H11: release retries Windows sharing errors and checks the token again on each retry", (t) => {
  const { dir, lock } = fixture(t);
  const remove = fs.rmSync;
  const faults = ["EPERM", "EACCES", "EBUSY"];
  let replace = false;
  t.mock.method(fs, "rmSync", (file, options) => {
    if (file === lock && faults.length) throw ioError(faults.shift());
    if (file === lock && replace) {
      replace = false;
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token: "successor", timestamp: Date.now() }));
      throw ioError("EPERM");
    }
    remove(file, options);
  });
  assert.equal(postBoardMessage(dir, session, message).seq, 1);
  assert.equal(faults.length, 0);
  assert.ok(!fs.existsSync(lock));
  replace = true;
  assert.equal(postBoardMessage(dir, session, message).seq, 2);
  assert.equal(readJson(lock).token, "successor");
});

// Fail fast if an acquisition would otherwise wait out the entire 20s lock timeout.
function limitLockAttempts(t, directory = false) {
  let attempts = 0;
  const link = fs.linkSync;
  t.mock.method(fs, "linkSync", (from, to) => {
    assert.ok(++attempts <= 8, "lock was not recovered");
    if (directory) throw ioError("ENOTSUP");
    link(from, to);
  });
}

for (const suffix of ["", ".dir", ".reap", ".reap.dir"]) {
  test(`H1: a live process recovers its own .lock${suffix} after the release budget expires`, (t) => {
    const { dir, lock } = fixture(t);
    const directory = suffix.endsWith(".dir");
    const target = lock + suffix;
    if (suffix.startsWith(".reap")) {
      fs.mkdirSync(path.dirname(lock));
      fs.writeFileSync(lock, "");
      fs.utimesSync(lock, 1, 1);
    }
    limitLockAttempts(t, directory);
    const warnings = t.mock.method(process, "emitWarning", () => {});
    const operation = directory ? "renameSync" : "rmSync";
    const original = fs[operation];
    let blocked = true;
    t.mock.method(fs, operation, (from, ...args) => {
      if (blocked && from === target) throw ioError(directory ? "EPERM" : "EBUSY");
      return original(from, ...args);
    });
    assert.equal(postBoardMessage(dir, session, message).seq, 1);
    assert.ok(warnings.mock.callCount() >= 1);
    assert.equal(readJson(directory ? path.join(target, "owner") : target).pid, process.pid);
    blocked = false;
    assert.equal(postBoardMessage(dir, session, message).seq, 2);
    assert.deepEqual(fs.readdirSync(path.dirname(lock)), [boardName]);
  });
}

test("H1: a deferred release cannot remove a replacement token even with the same PID", (t) => {
  const { dir, lock } = fixture(t);
  const remove = fs.rmSync;
  t.mock.method(process, "emitWarning", () => {});
  const busy = t.mock.method(fs, "rmSync", (file, options) => {
    if (file === lock) throw ioError("EBUSY");
    remove(file, options);
  });
  postBoardMessage(dir, session, message);
  busy.mock.restore();
  const successor = { ...readJson(lock), token: "different" };
  fs.writeFileSync(lock, JSON.stringify(successor));
  const link = fs.linkSync;
  let observed = false;
  t.mock.method(fs, "linkSync", (from, to) => {
    if (to === lock && !observed) {
      assert.deepEqual(readJson(lock), successor);
      observed = true;
      remove(lock);
    }
    link(from, to);
  });
  assert.equal(postBoardMessage(dir, session, message).seq, 2);
  assert.ok(observed);
});

test("H1: an idle live owner frees its lock for a competing process after the retry budget", async (t) => {
  const { dir, lock } = fixture(t);
  const contended = path.join(dir, "contended");
  const remove = fs.rmSync;
  const warnings = t.mock.method(process, "emitWarning", () => {});
  let retries = 0;
  t.mock.method(fs, "rmSync", (file, options) => {
    // The handle stays busy until the other process actually encounters the lock.
    if (file === lock && (!fs.existsSync(contended) || ++retries === 1)) throw ioError("EBUSY");
    remove(file, options);
  });
  assert.equal(postBoardMessage(dir, session, message).seq, 1);
  assert.equal(readJson(lock).pid, process.pid);
  const code = `
    import fs from "node:fs";
    import { postBoardMessage } from "${boardModule}";
    const [dir, contended] = process.argv.slice(1);
    const link = fs.linkSync;
    fs.linkSync = (from, to) => {
      try { link(from, to); }
      catch (error) {
        if (error.code === "EEXIST") fs.writeFileSync(contended, "ready");
        throw error;
      }
    };
    console.log(postBoardMessage(dir, "pr-d", { from: "second", body: "after" }).seq);
  `;
  const { stdout } = await runNode(process.execPath, ["--input-type=module", "-e", code, dir, contended],
    { windowsHide: true, timeout: 6000 });
  assert.equal(stdout.trim(), "2");
  assert.equal(retries, 2);
  assert.equal(warnings.mock.callCount(), 1);
  assert.deepEqual(readBoard(dir, session).messages.map((item) => item.body), ["hello", "after"]);
  assert.ok(!fs.existsSync(lock));
});

test("H1: a scheduled retry respects a new owner's token", async (t) => {
  const { dir, lock } = fixture(t);
  const remove = fs.rmSync;
  t.mock.method(process, "emitWarning", () => {});
  const busy = t.mock.method(fs, "rmSync", (file, options) => {
    if (file === lock) throw ioError("EPERM");
    remove(file, options);
  });
  postBoardMessage(dir, session, message);
  busy.mock.restore();
  const replacement = { ...readJson(lock), token: "successor" };
  fs.writeFileSync(lock, JSON.stringify(replacement));
  const read = fs.readFileSync;
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("no background ownership check")), 3000);
    t.mock.method(fs, "readFileSync", (file, ...args) => {
      const data = read(file, ...args);
      if (file === lock) {
        clearTimeout(timeout);
        resolve();
      }
      return data;
    });
  });
  assert.deepEqual(readJson(lock), replacement);
});

test("H1: a permanently busy lock does not keep the writer process alive", async (t) => {
  const { dir, lock } = fixture(t);
  const code = `
    import fs from "node:fs";
    import { postBoardMessage } from "${boardModule}";
    const remove = fs.rmSync;
    fs.rmSync = (file, options) => {
      if (file.endsWith(".lock")) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      remove(file, options);
    };
    postBoardMessage(process.argv[1], "pr-d", { from: "one", body: "done" });
  `;
  await runNode(process.execPath, ["--input-type=module", "-e", code, dir], { windowsHide: true, timeout: 4000 });
  assert.ok(fs.existsSync(lock));
  assert.equal(readBoard(dir, session).seq, 1);
});

test("L2: reclaim an expired empty directory lock whose owner file vanished", (t) => {
  const { dir, lock } = fixture(t);
  fs.mkdirSync(lock + ".dir", { recursive: true });
  fs.utimesSync(lock + ".dir", 1, 1);
  limitLockAttempts(t);
  assert.equal(postBoardMessage(dir, session, message).seq, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(lock)), [boardName]);
});

test("directory fallback reclaims a stale owner and a stale reaper under separate guards", (t) => {
  const { dir, lock } = fixture(t);
  for (const suffix of [".dir", ".reap.dir"]) {
    const directory = lock + suffix;
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "owner"), JSON.stringify({ pid: 0, token: "old" }));
    fs.utimesSync(directory, 1, 1);
  }
  limitLockAttempts(t, true);
  assert.equal(postBoardMessage(dir, session, message).seq, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(lock)), [boardName]);
});

test("L2: board temp creation retries sharing failures and cleans up partial candidates", (t) => {
  const { dir, board } = fixture(t);
  const open = fs.openSync;
  const write = fs.writeFileSync;
  let attempts = 0;
  let partialFd;
  t.mock.method(fs, "openSync", (file, ...args) => {
    if (!file.startsWith(board + ".") || !file.endsWith(".tmp")) return open(file, ...args);
    if (++attempts === 1) throw ioError("EPERM");
    const fd = open(file, ...args);
    if (attempts === 2) partialFd = fd;
    return fd;
  });
  t.mock.method(fs, "writeFileSync", (file, data, options) => {
    if (file === partialFd) {
      partialFd = undefined;
      write(file, "{");
      throw ioError("EBUSY");
    }
    write(file, data, options);
  });
  const sent = postBoardMessage(dir, session, message);
  assert.equal(attempts, 3);
  assert.deepEqual(readJson(board).messages, [sent]);
  assert.deepEqual(fs.readdirSync(path.dirname(board)), [boardName]);
});

test("BE-H11: ENOENT on release is harmless and clear retries removing a busy signal", (t) => {
  const { dir, lock, signal } = fixture(t);
  const warnings = t.mock.method(process, "emitWarning", () => {});
  const rm = fs.rmSync;
  let attempts = 0;
  t.mock.method(fs, "rmSync", (file, options) => {
    if (file === signal && ++attempts === 1) throw ioError("EACCES");
    rm(file, options);
    if (file === lock) throw ioError("ENOENT");
  });
  postBoardMessage(dir, session, message);
  assert.equal(clearBoard(dir, session).removedMessages, 1);
  assert.equal(attempts, 2);
  assert.ok(!fs.existsSync(signal) && !fs.existsSync(lock));
  assert.equal(warnings.mock.callCount(), 0);
});

test("BE-H11: a failed board rename aborts, a failed signal retries and never undoes the commit", (t) => {
  const { dir, board, signal, lock } = fixture(t);
  const rename = fs.renameSync;
  const warnings = t.mock.method(process, "emitWarning", () => {});
  let failBoard = true;
  let attempts = 0;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === board && failBoard) throw ioError("ENOSPC");
    if (to === signal) {
      attempts++;
      if (attempts === 1) throw ioError("ENOENT");
      if (attempts !== 3) throw ioError("EPERM");
    }
    rename(from, to);
  });
  assert.throws(() => postBoardMessage(dir, session, message), { code: "ENOSPC" });
  assert.ok(!fs.existsSync(board) && !fs.existsSync(signal) && !fs.existsSync(lock));
  failBoard = false;
  assert.equal(postBoardMessage(dir, session, message).seq, 1);
  assert.equal(readJson(signal).seq, 1);
  assert.equal(warnings.mock.callCount(), 0);
  const sent = postBoardMessage(dir, session, { ...message, requestId: "retry" });
  assert.equal(sent.seq, 2);
  assert.ok(attempts >= 5);
  assert.equal(warnings.mock.callCount(), 1);
  assert.deepEqual(readJson(board).messages.at(-1), sent);
  assert.deepEqual(postBoardMessage(dir, session, { ...message, requestId: "retry" }), sent);
  assert.ok(!fs.existsSync(lock));
  assert.deepEqual(fs.readdirSync(path.dirname(signal)), [path.basename(signal)]);
});

// Run the real CLI. A preload can inject an error or change files at a precise
// boundary (e.g. watch installation, after the first read) without racing timers.
async function wait(dir, args, preload = "", timeout = "2") {
  const setup = `
    import fs from "node:fs";
    import path from "node:path";
    const dir = process.argv[process.argv.indexOf("--data-dir") + 1];
    const jobs = path.join(dir, "jobs.json");
    ${preload}
  `;
  const flags = preload ? ["--import", "data:text/javascript," + encodeURIComponent(setup)] : [];
  const { stdout } = await runNode(process.execPath, [
    ...flags, waiter, "--data-dir", dir, "--timeout", timeout, ...args,
  ], { windowsHide: true, timeout: 15_000 });
  return JSON.parse(stdout);
}

test("BE-H12: an initial jobs.json read recovers missing signals with the usual completion fields", async (t) => {
  const { dir, store } = fixture(t);
  const jobs = ["completed", "failed", "aborted"].map((status, i) => ({
    jobId: "job" + i, status, whipCount: i, threadId: "thread", finishedAt: "2026-02-01T12:00:00Z",
    error: i ? "x".repeat(1400) : null, events: [{ text: "log" }], diffStat: "file", lastResponse: "private",
  }));
  const expected = jobs.map((job) => store.writeCompletionSignal(job));
  for (const file of fs.readdirSync(store.SIGNALS_DIR)) fs.unlinkSync(path.join(store.SIGNALS_DIR, file));
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify(jobs));
  const result = await wait(dir, ["--jobs", "job0:0,job1:1,job2:2", "--mode", "all"],
    'fs.watch = () => { process.exit(91); }'); // A successful initial read never arms the watcher.
  assert.deepEqual(result, { mode: "all", completed: expected });
});

test("BE-H12: advanced whips use the archived outcome or infer completion without borrowing newer errors", async (t) => {
  const { dir, store } = fixture(t);
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify([{
    jobId: "next", whipCount: 3, status: "running", threadId: "thread", error: "wrong turn",
    responses: [{ whipCount: 2, text: "", status: "aborted", ts: "2026-02-01T12:00:00Z", error: "stop" }],
  }, { jobId: "malformed", whipCount: "5", status: "completed" }]));
  const result = await wait(dir, ["--jobs", "next:2,next:1,next:3,next:4,malformed:0", "--mode", "any"]);
  assert.deepEqual(result.completed.map(({ jobId, whipCount, status, error }) => [jobId, whipCount, status, error]),
    [["next", 2, "aborted", "stop"], ["next", 1, "completed", null]]);
  assert.equal(result.completed[1].inferred, true);
  assert.deepEqual(result.pending, [
    { jobId: "next", whipCount: 3 }, { jobId: "next", whipCount: 4 }, { jobId: "malformed", whipCount: 0 },
  ]);
});

test("BE-H12: all latches both signal and record results per whip across history clear", async (t) => {
  const { dir, store } = fixture(t);
  store.writeCompletionSignal({ jobId: "a", whipCount: 0, status: "failed", error: "original" });
  const first = store.readCompletionSignal("a", 0);
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify([{ jobId: "a", whipCount: 1, status: "completed" }]));
  const result = await wait(dir, ["--jobs", "a:1,b:0,a:0", "--mode", "all"], `
    const watch = fs.watch;
    fs.watch = (signals, callback) => {
      const watcher = watch(signals, callback);
      fs.writeFileSync(jobs, "[]");
      fs.unlinkSync(path.join(signals, "a.w0.json"));
      fs.writeFileSync(path.join(signals, "b.w0.json"), JSON.stringify({ jobId: "b", whipCount: 0, status: "aborted" }));
      return watcher;
    };
  `);
  assert.deepEqual(result.completed.map((job) => job.status), ["completed", "aborted", "failed"]);
  assert.deepEqual(result.completed[2], first);
  assert.deepEqual(readJson(store.JOBS_FILE), []);
});

test("M1: all upgrades an inference when a failed signal becomes readable after EPERM", async (t) => {
  const { dir, store } = fixture(t);
  store.writeCompletionSignal({ jobId: "a", whipCount: 0, status: "failed", error: "actual error" });
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify([{ jobId: "a", whipCount: 1, status: "running" }]));
  const result = await wait(dir, ["--jobs", "a:0,b:0", "--mode", "all"], `
    const read = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      if (file !== path.join(dir, "signals", "a.w0.json")) return read(file, ...args);
      fs.readFileSync = read;
      throw Object.assign(new Error("busy"), { code: "EPERM" });
    };
    fs.watch = (signals) => {
      fs.writeFileSync(path.join(signals, "b.w0.json"), '{"jobId":"b","whipCount":0,"status":"completed"}');
      throw new Error("watch unavailable");
    };
  `);
  assert.deepEqual(result.completed[0], store.readCompletionSignal("a", 0));
});

test("M1: all checks for a late archive at the last signal and retains a vanished inference", async (t) => {
  const { dir, store } = fixture(t);
  const next = { jobId: "a", whipCount: 1, status: "running" };
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify([next, { ...next, jobId: "gone" }]));
  const prior = { whipCount: 0, status: "aborted", text: "", ts: "2026-02-01T12:00:00Z", error: "stopped" };
  const result = await wait(dir, ["--jobs", "a:0,gone:0,b:0", "--mode", "all"], `
    const watch = fs.watch;
    fs.watch = (signals, callback) => {
      const watcher = watch(signals, callback);
      fs.writeFileSync(jobs, JSON.stringify([${JSON.stringify({ ...next, responses: [prior] })}]));
      fs.writeFileSync(path.join(signals, "b.w0.json"), '{"jobId":"b","whipCount":0,"status":"completed"}');
      return watcher;
    };
  `);
  const [upgraded, gone] = result.completed;
  assert.equal(upgraded.status, "aborted");
  assert.equal(upgraded.error, prior.error);
  assert.equal(upgraded.finishedAt, prior.ts);
  assert.equal(upgraded.inferred, undefined);
  assert.equal(gone.inferred, true);
});

test("M2: corrupt archives cannot assert success or replace a valid failure", async (t) => {
  const { dir, store } = fixture(t);
  const failed = { whipCount: 0, text: "", ts: "2026-02-01T12:00:00Z", status: "failed", error: "first" };
  const invalid = [
    { ...failed, status: "queued" },
    { whipCount: 0, status: "completed", ts: failed.ts },
    { whipCount: 0, status: "completed", text: "", ts: "invalid" },
  ];
  const next = { jobId: "a", status: "running", whipCount: 2 };
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify([
    { ...next, responses: [failed, ...invalid] },
    ...invalid.map((entry, i) => ({ ...next, jobId: "bad" + i, responses: [entry] })),
  ]));
  const result = await wait(dir, ["--jobs", "a:0,bad0:0,bad1:0,bad2:0", "--mode", "any"]);
  assert.deepEqual(result.completed.map((job) => [job.jobId, job.status, job.error]), [["a", "failed", "first"]]);
  assert.deepEqual(result.pending.map((job) => job.jobId), ["bad0", "bad1", "bad2"]);
  assert.deepEqual(readJson(store.JOBS_FILE)[0].responses, [failed, ...invalid]);
});

test("M3: ignore invalid counters and support legacy whip zero", async (t) => {
  const { dir, store } = fixture(t);
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify([
    { jobId: "a", status: "failed", whipCount: 2 },
    { jobId: "b", status: "aborted" }, { jobId: "b", status: "completed", whipCount: "7" },
  ]));
  const result = await wait(dir, ["--jobs", "a:2,b:0", "--mode", "all"], "", "0.1");
  assert.deepEqual(result.completed.map((job) => [job.whipCount, job.status]), [[2, "failed"], [0, "aborted"]]);
});

test("ambiguous archives and explicit invalid counters never imply completion", async (t) => {
  const { dir, store } = fixture(t);
  const invalid = ["5", -1, 1.5, null, false, Number.MAX_SAFE_INTEGER + 1].map((whipCount, i) => ({
    jobId: "bad" + i, whipCount, status: "completed",
  }));
  const ambiguous = { jobId: "unindexed", status: "running", whipCount: 2, responses: [{ status: "failed" }] };
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify([...invalid, ambiguous, { jobId: "legacy", status: "failed" }]));
  const ids = [...invalid, ambiguous].map(({ jobId }) => jobId);
  const result = await wait(dir, ["--jobs", [...ids, "legacy"].map((id) => id + ":0").join(","), "--mode", "any"]);
  assert.deepEqual(result.completed.map((job) => job.jobId), ["legacy"]);
  assert.deepEqual(result.pending.map((job) => job.jobId), ids);
});

test("BE-H12: a valid signal wins and watcher bursts do not reread jobs.json", async (t) => {
  const { dir, store } = fixture(t);
  store.writeCompletionSignal({ jobId: "done", whipCount: 1, status: "failed" });
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify([{ jobId: "done", whipCount: 1, status: "completed" }]));
  const result = await wait(dir, ["--jobs", "done:1,pending:0", "--mode", "all"], `
    const read = fs.readFileSync;
    let scans = 0;
    fs.readFileSync = (file, ...args) => {
      if (file === jobs && ++scans > 1) throw new Error("extra history scan");
      return read(file, ...args);
    };
    const watch = fs.watch;
    fs.watch = (signals, callback) => {
      const watcher = watch(signals, callback);
      for (let i = 0; i < 20; i++) callback("change", "pending.w0.json");
      fs.writeFileSync(path.join(signals, "pending.w0.json"), '{"jobId":"pending","whipCount":0,"status":"completed"}');
      return watcher;
    };
  `);
  assert.deepEqual(result.completed.map((job) => job.status), ["failed", "completed"]);
});

test("BE-H12: periodic fallback retries EPERM and observes later completion even without filesystem events", async (t) => {
  const { dir, store } = fixture(t);
  fs.writeFileSync(store.JOBS_FILE, '[{"jobId":"delayed","status":"running"}]');
  const result = await wait(dir, ["--job", "delayed"], `
    const read = fs.readFileSync;
    let attempts = 0;
    fs.readFileSync = (file, ...args) => {
      if (file !== jobs) return read(file, ...args);
      if (++attempts === 1) throw Object.assign(new Error("busy"), { code: "EPERM" });
      const text = read(file, ...args);
      if (attempts === 2) fs.writeFileSync(jobs, '[{"jobId":"delayed","whipCount":0,"status":"failed"}]');
      return text;
    };
    fs.watch = () => { throw new Error("unavailable"); };
  `, "4");
  assert.equal(result.jobId, "delayed");
  assert.equal(result.status, "failed");
});

test("BE-H12: unrelated, running, missing and future turns still time out", async (t) => {
  const { dir, store } = fixture(t);
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify([
    { jobId: "other", whipCount: 3, status: "completed" }, { jobId: "a", whipCount: 0, status: "running" },
    { jobId: "c", whipCount: 1, status: "aborted" },
  ]));
  await assert.rejects(wait(dir, ["--jobs", "a:0,b:0,c:2", "--mode", "any"], "", "0.1"), { code: 2 });
});

for (const code of ["EPERM", "EBUSY", "EACCES"]) {
  test(`jobs.json retries a transient ${code} with an unchanged stamp and an incomplete signal`, async (t) => {
    const { dir, store } = fixture(t);
    fs.writeFileSync(path.join(store.SIGNALS_DIR, "late.w0.json"), "{");
    fs.writeFileSync(store.JOBS_FILE, '[{"jobId":"late","status":"aborted"}]');
    const result = await wait(dir, ["--job", "late"], `
      const read = fs.readFileSync;
      fs.readFileSync = (file, ...args) => {
        if (file !== jobs) return read(file, ...args);
        fs.readFileSync = read;
        throw Object.assign(new Error("busy"), { code: "${code}" });
      };
      fs.watch = () => { throw new Error("unavailable"); };
    `, "0.1");
    assert.equal(result.status, "aborted");
  });

  test(`L2: ${code} creating the signal directory leaves main-record polling available`, async (t) => {
    const { dir, store } = fixture(t);
    fs.rmdirSync(store.SIGNALS_DIR);
    const result = await wait(dir, ["--job", "late"], `
      const mkdir = fs.mkdirSync;
      fs.mkdirSync = (target, options) => {
        if (target !== path.join(dir, "signals")) return mkdir(target, options);
        fs.writeFileSync(jobs, '[{"jobId":"late","whipCount":0,"status":"failed"}]');
        throw Object.assign(new Error("busy"), { code: "${code}" });
      };
    `, "0.1");
    assert.equal(result.status, "failed");
    assert.ok(!fs.existsSync(store.SIGNALS_DIR));
  });
}

const boardArgs = ["--job", "waiting", "--board-session", session, "--board-since", "1"];

test("H2: initial check reads the committed board even if its signal was lost", async (t) => {
  const { dir, signal } = fixture(t);
  postBoardMessage(dir, session, { ...message, type: "blocker" });
  const lastMessage = postBoardMessage(dir, session, { ...message, type: "question" });
  fs.unlinkSync(signal);
  const result = await wait(dir, boardArgs, "fs.watch = () => process.exit(91);");
  assert.deepEqual(result, { trigger: "board_alert", sessionId: session, seq: 2, lastMessage });
});

test("H2: a stale signal gates watcher bursts but cannot suppress periodic board checks", async (t) => {
  const { dir } = fixture(t);
  postBoardMessage(dir, session, { ...message, type: "blocker" });
  const result = await wait(dir, boardArgs, `
    const watch = fs.watch;
    const interval = setInterval;
    let polling = false;
    globalThis.setInterval = (fn, ms, ...args) => interval(() => {
      polling = true;
      try { fn(...args); } finally { polling = false; }
    }, ms);
    fs.watch = (signals, callback) => {
      const watcher = watch(signals, callback);
      const file = path.join(dir, "boards", "${boardName}");
      const board = JSON.parse(fs.readFileSync(file, "utf8"));
      board.messages.push({ ...board.messages[0], seq: ++board.seq, type: "question", to: "all" });
      fs.writeFileSync(file, JSON.stringify(board));
      const read = fs.readFileSync;
      fs.readFileSync = (target, ...args) => {
        if (target === file && !polling) throw new Error("unexpected board scan");
        return read(target, ...args);
      };
      for (let i = 0; i < 10; i++) callback("change", "board.${boardName}");
      return watcher;
    };
  `, "3");
  assert.equal(result.trigger, "board_alert");
  assert.equal(result.seq, 2);
});

test("H2: timeout retries a transient direct board read with no signal or watcher", async (t) => {
  const { dir, signal } = fixture(t);
  postBoardMessage(dir, session, message);
  const lastMessage = postBoardMessage(dir, session, { ...message, to: "overseer" });
  assert.equal(lastMessage.to, "overseer");
  fs.unlinkSync(signal);
  const result = await wait(dir, boardArgs, `
    const read = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      if (file !== path.join(dir, "boards", "${boardName}")) return read(file, ...args);
      fs.readFileSync = read;
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    };
    fs.watch = () => { throw new Error("unavailable"); };
  `, "0.1");
  assert.deepEqual(result.lastMessage, lastMessage);
});

for (const fault of ["ENOENT", "EPERM", "EACCES", "EBUSY"]) {
  test(`BE-H12: readBoard retries ${fault} and returns the original alert`, async (t) => {
    const { dir } = fixture(t);
    const lastMessage = postBoardMessage(dir, session, { ...message, type: "blocker" });
    const result = await wait(dir, ["--job", "waiting", "--board-session", session, "--board-since", "0"], `
      const read = fs.readFileSync;
      const board = path.join(dir, "boards", "${boardName}");
      fs.readFileSync = (file, ...args) => {
        if (file !== board) return read(file, ...args);
        fs.readFileSync = read;
        throw Object.assign(new Error("busy"), { code: "${fault}" });
      };
    `);
    assert.deepEqual(result, { trigger: "board_alert", sessionId: session, seq: 1, lastMessage });
  });
}

test("BE-H13: invalid top-level JSON fails closed on a write", (t) => {
  const { store } = fixture(t);
  for (const raw of ["[{", '{"unexpected":true}']) {
    fs.writeFileSync(store.JOBS_FILE, raw);
    assert.deepEqual(store.loadJobs(), []);
    assert.throws(() => store.updateJobs(() => []), { code: "STORE_CORRUPT" });
    assert.equal(fs.readFileSync(store.JOBS_FILE, "utf8"), raw);
    assert.ok(!fs.existsSync(store.JOBS_LOCK));
  }
});

function assertCorrupt(waiting, expected) {
  assert.ok(expected instanceof StoreCorruptError);
  return assert.rejects(waiting, (error) => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, "");
    assert.equal(error.stderr.trim(), expected.message);
    assert.doesNotMatch(error.stderr, /private|Timed out|Usage:|Unexpected token|\n\s+at /);
    return true;
  });
}

const noWatch = "fs.watch = () => process.exit(91);";

test("waiter rejects the entire corrupt jobs file before watching, including unrelated invalid records", async (t) => {
  const { dir, store } = fixture(t);
  const done = { jobId: "done", status: "completed" };
  for (const data of [
    "", Buffer.alloc(128), '[{"prompt":"private"', "{}", JSON.stringify([done, null]),
    JSON.stringify([done, { jobId: "other", status: "queued" }]),
    JSON.stringify([done, { ...done, jobId: "other", changedFiles: [{ path: "private" }] }]),
    Buffer.from('[{"jobId":"done","status":"completed","title":"\xff"}]', "latin1"),
  ]) {
    fs.writeFileSync(store.JOBS_FILE, data);
    const { error } = store.inspectJobsSnapshot();
    assert.equal(error.code, "STORE_CORRUPT");
    await assertCorrupt(wait(dir, ["--job", "done"], noWatch), error);
    assert.throws(() => store.updateJobs(() => assert.fail("unexpected mutation")), { code: error.code });
    assert.deepEqual(fs.readFileSync(store.JOBS_FILE), Buffer.from(data));
    assert.deepEqual(fs.readdirSync(store.SIGNALS_DIR), []);
  }
});

test("a corrupt board without a signal rejects both the waiter and an idempotent replay", async (t) => {
  const { dir, board, signal, lock } = fixture(t);
  const post = { ...message, requestId: "once" };
  const saved = postBoardMessage(dir, session, post);
  const invalid = { ...readJson(board), messages: [saved, null] };
  fs.unlinkSync(signal);
  for (const data of [Buffer.alloc(32), '{"private":', JSON.stringify(invalid)]) {
    fs.writeFileSync(board, data);
    let expected;
    assert.throws(() => readBoard(dir, session), (error) => {
      expected = error;
      return error.code === "BOARD_CORRUPT";
    });
    await assertCorrupt(wait(dir, boardArgs, noWatch), expected);
    assert.throws(() => postBoardMessage(dir, session, post), { code: "BOARD_CORRUPT" });
    assert.deepEqual(fs.readFileSync(board), Buffer.from(data));
    assert.ok(!fs.existsSync(lock) && !fs.existsSync(signal));
  }
});

test("mode all surfaces corruption during polling even after latching a completion", async (t) => {
  const { dir, store } = fixture(t);
  store.writeCompletionSignal({ jobId: "done", whipCount: 0, status: "failed" });
  fs.writeFileSync(store.JOBS_FILE, "[]");
  const result = wait(dir, ["--jobs", "done:0,late:0", "--mode", "all"], `
    fs.watch = () => {
      fs.writeFileSync(jobs, Buffer.alloc(128));
      throw new Error("unavailable");
    };
  `, "30");
  await assertCorrupt(result, new StoreCorruptError("jobs.json", 128, "ALL_ZERO", "STORE_CORRUPT"));
  assert.deepEqual(fs.readFileSync(store.JOBS_FILE), Buffer.alloc(128));
});

test("Fusion M1: eviction matches the sidecar file spelling using the host filesystem case rules", (t) => {
  const { store } = fixture(t);
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify([{ jobId: "CaseJob", status: "completed" }]));
  const file = path.join(store.SIGNALS_DIR, "casejob.W0.HB.JSON");
  fs.writeFileSync(file, "old");
  store.updateJobs((jobs) => { jobs.length = 0; return []; });
  assert.equal(fs.existsSync(file), process.platform !== "win32");
});
