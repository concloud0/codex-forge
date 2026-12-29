import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  TRANSIENT_FILE_ERRORS, atomicWriteFileSync, isJsonObject, parseStoreJson, removeFileWithRetry, retryFileOperation,
} from "./atomic-file.mjs";

const MAX_PINS = 20;
const MAX_MESSAGES = 300;
const STALE_MS = 15_000;
const SIGNAL_RETRY_ERRORS = new Set([...TRANSIENT_FILE_ERRORS, "ENOENT", "EINTR", "EAGAIN", "EMFILE", "ENFILE"]);
const LINK_UNSUPPORTED = new Set(["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EPERM", "EACCES", "EINVAL"]);
const pause = new Int32Array(new SharedArrayBuffer(4));
const pendingReleases = new Map();
let releaseTimer;

export const boardReadFields = {
  since_seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.number().int().min(1).max(MAX_MESSAGES).optional(),
};
export const boardPostFields = {
  body: z.string().trim().min(1).max(4_000),
  requestId: z.string().trim().min(1).max(256).optional(),
  type: z.enum(["note", "contract", "question", "blocker", "handoff", "review"]).optional(),
  to: z.string().trim().min(1).max(80).optional(),
};
export const boardPinFields = {
  key: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(160),
  content: z.string().trim().min(1).max(4_000),
};
export const boardClearFields = {
  target: z.enum(["all", "pins", "messages"]).optional(),
  pin_keys: z.array(z.string().trim().min(1).max(80)).min(1).max(MAX_PINS).optional(),
  message_seqs: z.array(z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)).min(1).max(MAX_MESSAGES).optional(),
  before_seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
};

export function boardKey(sessionId) {
  if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("session_id is required");
  const prefix = sessionId.slice(0, 24).replace(/[^a-zA-Z0-9_-]/g, "_");
  // Hash the exact JS string, including unpaired UTF-16 surrogates.
  const digest = createHash("sha256").update(sessionId, "utf16le").digest("hex");
  return `${prefix}-${digest}`;
}

function boardFile(dataDir, sessionId) {
  return path.join(dataDir, "boards", `${boardKey(sessionId)}.json`);
}

function signalFile(dataDir, sessionId) {
  return path.join(dataDir, "signals", `board.${boardKey(sessionId)}.json`);
}

function readBoardFile(file, sessionId) {
  return parseStoreJson(fs.readFileSync(file), `boards/${path.basename(file)}`, (board) =>
    typeof board?.sessionId === "string" && board.sessionId.trim() &&
    (sessionId === undefined || board.sessionId === sessionId) &&
    Number.isSafeInteger(board.seq) && board.seq >= 0 &&
    Array.isArray(board.pins) && board.pins.every((pin) => isJsonObject(pin) &&
      typeof pin.key === "string" && typeof pin.title === "string" && typeof pin.content === "string" &&
      typeof pin.updatedBy === "string") &&
    Array.isArray(board.messages) && board.messages.every((msg) => isJsonObject(msg) &&
      Number.isSafeInteger(msg.seq) && msg.seq >= 0 && typeof msg.from === "string" && typeof msg.body === "string" &&
      typeof msg.to === "string" && typeof msg.ts === "string"),
  "BOARD_CORRUPT");
}

function loadBoard(file, sessionId) {
  try {
    return readBoardFile(file, sessionId);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { sessionId, seq: 0, updatedAt: new Date().toISOString(), pins: [], messages: [] };
  }
}

export function listBoardSummaries(dataDir, { includePinTitle = false } = {}) {
  const dir = path.join(dataDir, "boards");
  let files;
  try {
    files = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const summaries = [];
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(".json")) continue;
    try {
      const { sessionId, seq, pins, messages, updatedAt } = readBoardFile(path.join(dir, file.name));
      if (file.name !== `${boardKey(sessionId)}.json` ||
          typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt))) continue;
      const summary = { sessionId, seq, pinCount: pins.length, messageCount: messages.length, updatedAt };
      if (includePinTitle && typeof pins[0]?.title === "string") {
        summary.firstPinTitle = pins[0].title.trim().slice(0, 160);
      }
      summaries.push(summary);
    } catch {
      // An unreadable or corrupt file cannot contribute a directory entry.
    }
  }
  return summaries;
}

function writeBoardSignal(file, value) {
  // notifyAfterCommit owns the retry budget for the whole notification.
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFileSync(file, JSON.stringify(value), { mode: 0o600, renameBudgetMs: 0 });
}

function bestEffort(description, operation, { budgetMs = 300, quiet = false } = {}) {
  try {
    retryFileOperation(operation, budgetMs);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return true;
    if (!quiet) process.emitWarning(`Board ${description} failed (${error.code || error.name}).`);
    return false;
  }
}

function notifyAfterCommit(signal, board, result) {
  const deadline = performance.now() + 250;
  while (true) {
    try {
      return signal(board, result);
    } catch (error) {
      if (!SIGNAL_RETRY_ERRORS.has(error.code) || performance.now() >= deadline) {
        process.emitWarning(`Board committed; wake signal update failed (${error.code || error.name}).`);
        return;
      }
      Atomics.wait(pause, 0, 0, 10);
    }
  }
}

function ownerAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

function readLock(lockPath, staleOnly = false) {
  try {
    const stat = fs.lstatSync(lockPath, { bigint: true });
    if (staleOnly && Date.now() - Number(stat.mtimeMs) <= STALE_MS) return;
    const directory = stat.isDirectory();
    if (!directory && !stat.isFile()) return;
    let owner;
    try {
      owner = fs.readFileSync(directory ? path.join(lockPath, "owner") : lockPath, "utf8");
    } catch (error) {
      if (!staleOnly || !directory || error.code !== "ENOENT") throw error;
      if (fs.readdirSync(lockPath).length) return;
      owner = null;
    }
    if (staleOnly) {
      // We can read legacy decimal PIDs. Drain old writers before upgrading:
      // their PID-only readers can mistake a live JSON owner for a dead one.
      let parsed;
      try { parsed = JSON.parse(owner); } catch { /* stale malformed lock */ }
      if (ownerAlive(typeof parsed === "number" ? parsed : parsed?.pid)) return;
    }
    return { lockPath, owner, directory, identity: `${stat.dev}:${stat.ino}:${stat.mtimeNs}` };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function removePrivateDir(dir, budgetMs) {
  bestEffort("lock temp cleanup", () => {
    fs.rmSync(path.join(dir, "owner"), { force: true });
    fs.rmdirSync(dir);
  }, { budgetMs });
}

function tryLock(lockPath) {
  const fallback = lockPath + ".dir";
  // A live PID prevents stale reaping. Only revisit claims we failed to release,
  // including scavenger guards that may otherwise see no further acquisitions.
  for (const [file, claim] of pendingReleases) {
    if (file === lockPath || file === fallback || file.startsWith(lockPath + ".reap")) releaseLock(claim);
  }
  const owner = JSON.stringify({ pid: process.pid, token: randomUUID(), timestamp: Date.now() });
  const dir = retryFileOperation(() => fs.mkdtempSync(lockPath + "."));
  const candidate = path.join(dir, "owner");
  let published;
  let acquired = false;
  try {
    fs.writeFileSync(candidate, owner, { flag: "wx", mode: 0o600 });
    try {
      fs.linkSync(candidate, lockPath);
      published = { lockPath, owner, directory: false };
    } catch (error) {
      // libuv can report ERROR_INVALID_FUNCTION as EISDIR on Windows exFAT.
      const unsupportedVolume = process.platform === "win32" && error.code === "EISDIR" &&
        fs.lstatSync(candidate).isFile();
      if (!LINK_UNSUPPORTED.has(error.code) && !unsupportedVolume) throw error;
      // On Windows a directory rename can replace a FILE. Use a separate
      // name where the only other possible owner is a non-empty directory.
      if (fs.lstatSync(fallback, { throwIfNoEntry: false })) return;
      fs.renameSync(dir, fallback);
      published = { lockPath: fallback, owner, directory: true };
    }
    // Publish first, then check the other name. Racing publishers may both
    // back off, but neither can enter while the other holds its claim.
    const other = published.directory ? lockPath : fallback;
    if (fs.lstatSync(other, { throwIfNoEntry: false })) return;
    acquired = true;
    return published;
  } catch (error) {
    if (!TRANSIENT_FILE_ERRORS.has(error.code) && !["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
  } finally {
    if (published && !acquired) releaseLock(published);
    if (!published?.directory) removePrivateDir(dir);
  }
}

function scheduleReleaseRetry(delayMs = 50) {
  if (releaseTimer || !pendingReleases.size) return;
  releaseTimer = setTimeout(() => {
    releaseTimer = undefined;
    for (const claim of pendingReleases.values()) releaseLock(claim);
    scheduleReleaseRetry(Math.min(500, delayMs * 4));
  }, delayMs);
  releaseTimer.unref();
}

function releaseLock(claim) {
  const { lockPath, owner, directory, identity: staleIdentity } = claim;
  // Only the first release spends the synchronous retry budget and warns.
  const retrying = pendingReleases.get(lockPath) === claim;
  const budgetMs = retrying ? 0 : undefined;
  const released = bestEffort("lock release", () => {
    // Match the entire owner payload, including its unique token, on every retry.
    const lock = readLock(lockPath, staleIdentity !== undefined);
    if (!lock || lock.directory !== directory || lock.owner !== owner) return;
    if (staleIdentity !== undefined && lock.identity !== staleIdentity) return;
    // The outer retry must verify ownership again before each removal.
    if (!directory) return removeFileWithRetry(lockPath, 0);
    if (owner === null) return fs.rmdirSync(lockPath); // Only succeeds while still empty.
    const retired = `${lockPath}.${randomUUID()}.tmp`;
    fs.renameSync(lockPath, retired);
    removePrivateDir(retired, budgetMs);
  }, { budgetMs, quiet: retrying });
  // Foreign stale claims may only be removed under their reaper guard.
  if (staleIdentity !== undefined) return;
  if (released) {
    pendingReleases.delete(lockPath);
    if (!pendingReleases.size && releaseTimer) {
      clearTimeout(releaseTimer);
      releaseTimer = undefined;
    }
  } else if (!retrying) {
    pendingReleases.set(lockPath, claim);
    scheduleReleaseRetry();
  }
}

function reclaimLock(lockPath) {
  const stale = readLock(lockPath, true) ?? readLock(lockPath + ".dir", true);
  if (!stale) return;
  // Serialize scavengers so a second one cannot unlink a replacement lock.
  const guard = `${lockPath}.reap`;
  const claim = tryLock(guard);
  if (claim === undefined) {
    reclaimLock(guard);
    return;
  }
  try {
    releaseLock(stale);
  } finally {
    releaseLock(claim);
  }
}

function updateBoard(dataDir, sessionId, change, signal, post) {
  const file = boardFile(dataDir, sessionId);
  const lockPath = path.resolve(`${file}.lock`);
  retryFileOperation(() => fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }));
  const deadline = performance.now() + STALE_MS + 5000;
  let claim = tryLock(lockPath);
  while (claim === undefined) {
    retryFileOperation(() => reclaimLock(lockPath));
    if (performance.now() >= deadline) throw new Error("Timed out acquiring board lock");
    Atomics.wait(pause, 0, 0, 10 + Math.floor(Math.random() * 15));
    claim = tryLock(lockPath);
  }
  let fd;
  let firstError;
  try {
    // Pin the published owner while mutating the board. Close before retiring it on Windows.
    const ownerFile = claim.directory ? path.join(claim.lockPath, "owner") : claim.lockPath;
    fd = retryFileOperation(() => fs.openSync(ownerFile, "r"));
    if (fs.readFileSync(fd, "utf8") !== claim.owner) throw new Error("Board lock owner changed");
    const board = retryFileOperation(() => loadBoard(file, sessionId));
    if (post?.requestId) {
      const existing = board.messages.find((message) =>
        typeof message?.requestId === "string" && message.requestId.trim() === post.requestId);
      if (existing) {
        if (existing.body !== post.body || existing.type !== post.type || existing.to !== post.to) {
          throw new Error("Board requestId conflict (body, type or to differs from the original message).");
        }
        return existing;
      }
    }
    const result = change(board);
    board.updatedAt = new Date().toISOString();
    const content = JSON.stringify(board);
    retryFileOperation(() => atomicWriteFileSync(file, content, { mode: 0o600, fsync: true }), 250);
    if (signal) notifyAfterCommit(signal, board, result);
    return result;
  } catch (error) {
    firstError = error;
  } finally {
    try {
      if (fd !== undefined) fs.closeSync(fd);
    } catch (error) {
      firstError ??= error;
    }
    releaseLock(claim);
    if (firstError) throw firstError;
  }
}

export function readBoard(dataDir, sessionId, { sinceSeq, limit = MAX_MESSAGES } = {}) {
  const board = loadBoard(boardFile(dataDir, sessionId), sessionId);
  board.messages = sinceSeq === undefined
    ? board.messages.slice(Math.max(0, board.messages.length - limit))
    : board.messages.filter((message) => message.seq > sinceSeq).slice(0, limit);
  return board;
}

export function postBoardMessage(dataDir, sessionId, msg) {
  const { body, type = "note", to = "all", requestId } = z.object(boardPostFields).parse(msg);
  return updateBoard(dataDir, sessionId, (board) => {
    if (board.seq === Number.MAX_SAFE_INTEGER) throw new Error("Board sequence exhausted");
    const message = {
      seq: ++board.seq,
      id: randomUUID(),
      from: z.string().trim().min(1).max(80).parse(msg.from),
      to,
      type,
      body,
      ...(requestId !== undefined ? { requestId } : {}),
      ...(msg.jobId ? { jobId: msg.jobId } : {}),
      ts: new Date().toISOString(),
    };
    board.messages.push(message);
    board.messages = board.messages.slice(-MAX_MESSAGES);
    return message;
  }, (board, lastMessage) => {
    writeBoardSignal(signalFile(dataDir, sessionId), { sessionId, seq: board.seq, lastMessage });
  }, { requestId, body, type, to });
}

export function upsertBoardPin(dataDir, sessionId, pin) {
  const fields = z.object(boardPinFields).parse(pin);
  const updatedBy = z.string().trim().min(1).max(80).parse(pin.updatedBy);
  return updateBoard(dataDir, sessionId, (board) => {
    const entry = { ...fields, updatedBy, updatedAt: new Date().toISOString() };
    const index = board.pins.findIndex(({ key }) => key === entry.key);
    if (index >= 0) {
      board.pins[index] = entry;
    } else {
      if (board.pins.length >= MAX_PINS) throw new Error("Board already has 20 pins");
      board.pins.push(entry);
    }
    return entry;
  });
}

export function removeBoardPin(dataDir, sessionId, key) {
  return updateBoard(dataDir, sessionId, (board) => {
    board.pins = board.pins.filter((pin) => pin.key !== key);
  });
}

export function clearBoard(dataDir, sessionId, options = {}) {
  const { target, pin_keys: pinKeys, message_seqs: messageSeqs, before_seq: beforeSeq } =
    z.object(boardClearFields).strict().parse(options ?? {});
  const hasPinFilter = Boolean(pinKeys?.length);
  const hasMessageFilter = Boolean(messageSeqs?.length) || beforeSeq !== undefined;
  const hasFilter = hasPinFilter || hasMessageFilter;
  if (target === "all" && hasFilter) {
    throw new Error("Omit target when using selective pin_keys, message_seqs, or before_seq.");
  }
  if (target === "pins" && hasMessageFilter) {
    throw new Error("Cannot combine target='pins' with message_seqs or before_seq.");
  }
  if (target === "messages" && hasPinFilter) {
    throw new Error("Cannot combine target='messages' with pin_keys.");
  }

  const clearAllPins = target === "all" || (!hasFilter && !target) || (target === "pins" && !hasPinFilter);
  const clearAllMessages = target === "all" || (!hasFilter && !target) || (target === "messages" && !hasMessageFilter);
  const pinKeySet = hasPinFilter ? new Set(pinKeys) : null;
  const msgSeqSet = messageSeqs?.length ? new Set(messageSeqs) : null;

  let signalAction = null;
  const result = updateBoard(dataDir, sessionId, (board) => {
    const prevPins = board.pins.length;
    const prevMessages = board.messages.length;
    if (clearAllPins) {
      board.pins = [];
    } else if (pinKeySet) {
      board.pins = board.pins.filter((pin) => !pinKeySet.has(pin.key));
    }
    if (clearAllMessages) {
      board.messages = [];
    } else if (hasMessageFilter) {
      board.messages = board.messages.filter(
        (msg) => !(msgSeqSet?.has(msg.seq) || (beforeSeq !== undefined && msg.seq <= beforeSeq))
      );
    }
    const removedPins = prevPins - board.pins.length;
    const removedMessages = prevMessages - board.messages.length;
    if (clearAllMessages || (hasMessageFilter && board.messages.length === 0)) {
      signalAction = { type: "remove" };
    } else if (hasMessageFilter) {
      signalAction = {
        type: "sync",
        seq: board.seq,
        lastMessage: board.messages.at(-1),
      };
    }
    return {
      removedPins,
      removedMessages,
      remainingPins: board.pins.length,
      remainingMessages: board.messages.length,
    };
  }, () => {
    const file = signalFile(dataDir, sessionId);
    if (!signalAction) return;
    if (signalAction.type === "remove") {
      fs.rmSync(file, { force: true });
      return;
    }
    writeBoardSignal(file, { sessionId, seq: signalAction.seq, lastMessage: signalAction.lastMessage });
  });
  return result;
}
