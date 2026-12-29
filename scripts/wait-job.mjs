import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { boardKey, readBoard } from "../src/board-store.mjs";
import { parseStoreJson, StoreCorruptError, TRANSIENT_FILE_ERRORS } from "../src/atomic-file.mjs";
import { completionSignal, isTerminalStatus, sanitizeJob, validJobRecords } from "../src/job-store.mjs";

const KEEPALIVE_INTERVAL_MS = 240_000;
const FALLBACK_INTERVAL_MS = 1000;
const transientErrors = new Set(["ENOENT", ...TRANSIENT_FILE_ERRORS]);

function parseCounter(value) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error("Expected a nonnegative integer counter.");
  }
  return Number(value);
}

function jobSpec(jobId, whip) {
  if (!/^[a-zA-Z0-9_-]+$/.test(jobId ?? "")) throw new Error("Invalid job ID.");
  const whipCount = parseCounter(whip);
  return { jobId, whipCount, name: `${jobId}.w${whipCount}.json` };
}

function readOptions() {
  const { values } = parseArgs({
    options: {
      "data-dir": { type: "string" },
      job: { type: "string" },
      whip: { type: "string" },
      jobs: { type: "string" },
      mode: { type: "string", default: "all" },
      "board-session": { type: "string" },
      "board-since": { type: "string" },
      "keepalive-until": { type: "string" },
      timeout: { type: "string", default: "900" },
    },
  });
  const { "data-dir": dataDir, job, jobs, whip, mode, timeout, "board-session": sessionId } = values;
  const timeoutMs = Number(timeout) * 1000;
  const keepaliveUntil = values["keepalive-until"] === undefined ? undefined : parseCounter(values["keepalive-until"]);
  if (keepaliveUntil !== undefined && (!keepaliveUntil || !Number.isSafeInteger(keepaliveUntil * 1000))) {
    throw new Error("Expected --keepalive-until <epochSec> to be a positive integer.");
  }
  if (!dataDir?.trim() || (job === undefined) === (jobs === undefined) ||
      (jobs !== undefined && whip !== undefined) || !["any", "all"].includes(mode) ||
      (sessionId === undefined && values["board-since"] !== undefined) ||
      !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error("Invalid waiter arguments.");
  }
  const specs = job !== undefined ? [jobSpec(job, whip ?? "0")] : jobs.split(",").map((entry) => {
    const [id, count, ...extra] = entry.split(":");
    if (count === undefined || extra.length) throw new Error("Expected jobId:whip entries.");
    return jobSpec(id, count);
  });
  if (new Set(specs.map(({ name }) => name)).size !== specs.length) {
    throw new Error("Duplicate job and whip entry.");
  }
  const board = sessionId === undefined ? null : {
    sessionId,
    sinceSeq: parseCounter(values["board-since"] ?? "0"),
    name: `board.${boardKey(sessionId)}.json`,
  };
  return { dataDir, specs, single: job !== undefined, mode, board, timeoutMs, keepaliveUntil };
}

function isKeepAliveEnabled(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8"))?.cacheKeepAlive === true;
  } catch {
    return false;
  }
}

function tryRead(operation) {
  try {
    return operation();
  } catch (error) {
    if (!transientErrors.has(error.code)) throw error;
  }
}

function readSignal(dir, name) {
  const file = path.join(dir, name);
  return tryRead(() => {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return;
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      // Only disposable signals may be incomplete. Main store errors are fatal.
      if (!(error instanceof SyntaxError)) throw error;
    }
  });
}

// undefined means unavailable (e.g. an eviction). null is evidence against
// a provisional success and must invalidate it, even on the last watch event.
function completionFromRecord(record, whipCount) {
  if (!record) return;
  const { job, rawResponses, quarantined, archiveAmbiguous } = record;
  if (job?.whipCount === whipCount && isTerminalStatus(job.status)) return completionSignal(job);
  const matchesTurn = (item) => item?.whipCount === whipCount;
  if (!job || job.whipCount <= whipCount) {
    return archiveAmbiguous || rawResponses.some(matchesTurn) || quarantined.some(matchesTurn) ? null : undefined;
  }
  const turn = { jobId: job.jobId, whipCount, threadId: job.threadId };
  const prior = job.responses.find(matchesTurn);
  if (isTerminalStatus(prior?.status)) {
    return completionSignal({ ...turn, finishedAt: prior.ts, status: prior.status, error: prior.error });
  }
  if (archiveAmbiguous || rawResponses.some(matchesTurn) || quarantined.some(matchesTurn)) return null;
  return { ...completionSignal({ ...turn, status: "completed" }), inferred: true };
}

function readBoardAlert(dataDir, dir, board, poll) {
  // The signal only gates watcher bursts. A committed board can outlive its notification.
  if (!poll) {
    const signal = readSignal(dir, board.name);
    if (signal?.sessionId !== board.sessionId || !(signal.seq > board.sinceSeq)) return;
  }
  // A newer note can replace the signal before the watcher handles an alert.
  const snapshot = tryRead(() => readBoard(dataDir, board.sessionId, { sinceSeq: board.sinceSeq }));
  const message = snapshot?.messages.find(({ to, type }) => to === "overseer" || type === "blocker" || type === "question");
  if (message) return { trigger: "board_alert", sessionId: board.sessionId, seq: message.seq, lastMessage: message };
}

async function waitForSignal({ dataDir, specs, single, mode, board, timeoutMs, keepaliveUntil }) {
  const dir = path.join(dataDir, "signals");
  const names = new Set(specs.map(({ name }) => name));
  const jobIds = new Set(specs.map(({ jobId }) => jobId));
  if (board) names.add(board.name);
  const latched = new Map();
  const disputed = new Set();
  const jobsFile = path.join(dataDir, "jobs.json");
  let lastStamp;

  function readRecords(force) {
    const jobs = new Map();
    tryRead(() => {
      const stat = fs.statSync(jobsFile, { bigint: true });
      const stamp = `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
      if (!force && stamp === lastStamp) return;
      const records = parseStoreJson(fs.readFileSync(jobsFile), "jobs.json", validJobRecords);
      for (const raw of records) {
        if (!jobIds.has(raw.jobId) || jobs.get(raw.jobId)?.job) continue;
        const hasInvalidTurnIndex = (item) =>
          !item || typeof item !== "object" || !Number.isSafeInteger(item.whipCount) || item.whipCount < 0;
        const responsesCorrupt = raw.responses !== undefined && !Array.isArray(raw.responses);
        const rawResponses = Array.isArray(raw.responses) ? raw.responses : [];
        const quarantinedCorrupt = raw.quarantinedResponses !== undefined && !Array.isArray(raw.quarantinedResponses);
        const quarantined = Array.isArray(raw.quarantinedResponses) ? raw.quarantinedResponses : [];
        const { whipCount = 0 } = raw;
        // A duplicate with no outcome must not hide an earlier terminal response.
        const job = Number.isSafeInteger(whipCount) && whipCount >= 0 && !responsesCorrupt
          ? sanitizeJob({ ...raw, responses: rawResponses.filter((item) => isTerminalStatus(item?.status)) })
          : null;
        jobs.set(raw.jobId, {
          job,
          rawResponses,
          quarantined,
          archiveAmbiguous: responsesCorrupt || quarantinedCorrupt ||
            rawResponses.some(hasInvalidTurnIndex) || quarantined.some(hasInvalidTurnIndex),
        });
      }
      lastStamp = stamp;
    });
    return jobs;
  }

  function readResult(reason) {
    const completed = [];
    const pending = [];
    let records;

    function readTurn({ jobId, whipCount, name }, allowRecords) {
      const previous = latched.get(name);
      if (previous && !previous.inferred) return previous;
      const signal = readSignal(dir, name);
      let outcome;
      if (signal?.jobId === jobId && signal.whipCount === whipCount && isTerminalStatus(signal.status)) {
        outcome = signal;
      } else if (allowRecords) {
        // Share a single history scan across all pending and provisional results.
        records ??= readRecords(reason !== "fallback");
        outcome = completionFromRecord(records.get(jobId), whipCount);
      }
      if (outcome === null) {
        latched.delete(name);
        // Compaction cannot repair a disputed turn. Wait for an actual outcome.
        disputed.add(name);
      } else if (outcome && (!outcome.inferred || !disputed.has(name))) {
        latched.set(name, outcome);
      }
      return latched.get(name);
    }

    for (const spec of specs) {
      const signal = readTurn(spec, Boolean(reason));
      if (signal) {
        completed.push(signal);
      } else {
        pending.push({ jobId: spec.jobId, whipCount: spec.whipCount });
      }
    }
    if (single && completed.length) return completed[0];
    if (!single && mode === "all" && !pending.length) {
      // The final watcher event may coincide with a newly readable signal or archive.
      const verified = specs.map((spec) => readTurn(spec, true));
      if (verified.every(Boolean)) return { mode, completed: verified };
    }
    if (!single && mode === "any" && completed.length) return { mode, completed, pending };
    if (board) return readBoardAlert(dataDir, dir, board, Boolean(reason));
  }

  const existing = readResult("initial");
  if (existing) return existing;

  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    // Polling the main records does not require a writable signals directory.
    if (!transientErrors.has(error.code)) throw error;
  }
  return new Promise((resolve, reject) => {
    let watcher;
    let fallback;
    let timeout;
    let keepalive;

    function finish(signal, error) {
      watcher?.close();
      clearInterval(fallback);
      clearTimeout(timeout);
      clearTimeout(keepalive);
      if (error) reject(error);
      else resolve(signal);
    }

    function scheduleKeepAlive() {
      if (keepaliveUntil === undefined) return;
      if (keepaliveUntil * 1000 - Date.now() >= KEEPALIVE_INTERVAL_MS) {
        keepalive = setTimeout(check, KEEPALIVE_INTERVAL_MS, "keepalive");
      }
    }

    function check(reason) {
      try {
        const signal = readResult(reason);
        if (signal || reason === "timeout") finish(signal);
        else if (reason === "keepalive") {
          if (isKeepAliveEnabled(dataDir) && Date.now() <= keepaliveUntil * 1000 + 15_000) {
            finish({ keepalive: 1 });
          } else {
            scheduleKeepAlive();
          }
        }
      } catch (error) {
        finish(undefined, error);
      }
    }

    try {
      watcher = fs.watch(dir, (_event, changedFile) => {
        if (!changedFile || names.has(changedFile)) check();
      });
      watcher.on("error", () => watcher.close());
    } catch {
      // The periodic read also works when the filesystem cannot be watched.
    }
    fallback = setInterval(check, FALLBACK_INTERVAL_MS, "fallback");
    timeout = setTimeout(check, timeoutMs, "timeout");
    scheduleKeepAlive();
    check();
  });
}

try {
  const options = readOptions();
  const signal = await waitForSignal(options);
  if (signal) {
    console.log(JSON.stringify(signal));
  } else {
    const jobs = options.specs.map(({ jobId, whipCount }) => `${jobId} (whip ${whipCount})`).join(", ");
    console.error(`Timed out waiting for ${jobs} after ${options.timeoutMs / 1000}s.`);
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error.message);
  if (!(error instanceof StoreCorruptError)) {
    console.error("Usage: node scripts/wait-job.mjs --data-dir <dir> (--job <id> [--whip <n>] | --jobs <id:n,...> [--mode any|all]) [--board-session <id> --board-since <seq>] [--timeout <sec>]");
  }
  process.exitCode = 1;
}
