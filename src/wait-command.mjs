const HIGH_EFFORT_TIERS = new Set(["max", "ultra", "persistent"]);
const LONG_TURN_TIMEOUT_SEC = 3600;
const KEEPALIVE_INTERVAL_SEC = 240;

export function quoteWaitArg(value, platform = process.platform) {
  return platform === "win32"
    ? `'${String(value).replaceAll("'", "''")}'`
    : `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function computeKeepaliveUntil(job, cacheKeepAlive, nowMs = Date.now()) {
  if (!cacheKeepAlive) return null;
  const start = job.turnStartedAt || job.prompts?.find((p) => p.whipCount === job.whipCount)?.ts || job.startedAt;
  const startMs = Date.parse(start);
  const nowSec = Math.floor(nowMs / 1000);
  const baseSec = Number.isFinite(startMs) ? Math.floor(startMs / 1000) : nowSec;
  const deadline = baseSec + 9 * KEEPALIVE_INTERVAL_SEC + 60;
  return deadline - nowSec >= KEEPALIVE_INTERVAL_SEC ? deadline : null;
}

function formatWaitCommand(scriptPath, dataDir, target, jobs, cacheKeepAlive, nowMs = Date.now()) {
  let command = `node ${quoteWaitArg(scriptPath)} --data-dir ${quoteWaitArg(dataDir)} ${target}`;
  if (jobs.some((job) => HIGH_EFFORT_TIERS.has(job.reasoningEffort))) {
    command += ` --timeout ${LONG_TURN_TIMEOUT_SEC}`;
  }
  if (cacheKeepAlive) {
    let earliest = null;
    for (const job of jobs) {
      const deadline = computeKeepaliveUntil(job, cacheKeepAlive, nowMs);
      if (deadline !== null && (earliest === null || deadline < earliest)) earliest = deadline;
    }
    if (earliest !== null) command += ` --keepalive-until ${earliest}`;
  }
  return command;
}

export function formatSingleWaitCommand({ scriptPath, dataDir, job, cacheKeepAlive, nowMs }) {
  const target = `--job ${quoteWaitArg(job.jobId)} --whip ${job.whipCount}`;
  return formatWaitCommand(scriptPath, dataDir, target, [job], cacheKeepAlive, nowMs);
}

export function formatBatchWaitCommand({ scriptPath, dataDir, jobs, mode = "all", cacheKeepAlive, nowMs }) {
  if (mode !== "any" && mode !== "all") throw new TypeError("Expected wait mode any or all.");
  const specs = jobs.map((job) => `${job.jobId}:${job.whipCount}`).join(",");
  const target = `--jobs ${quoteWaitArg(specs)} --mode ${mode}`;
  return formatWaitCommand(scriptPath, dataDir, target, jobs, cacheKeepAlive, nowMs);
}
