export type EventFilter = "all" | "cmd" | "tool" | "patch" | "error";
export type JobFilter = "all" | "running" | "needs_cleanup" | "failed";

export const JOB_FILTER_LABELS: Record<JobFilter, string> = {
  all: "全部", running: "施工中", needs_cleanup: "待清理", failed: "失败",
};

function durationLabel(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  const sec = Math.max(0, Math.round(ms / 1000));
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m${sec % 60}s`;
}

export function turnElapsed(job: {
  startedAt: string; turnStartedAt?: string; finishedAt?: string; turnDurationMs?: number;
  status: string; whipCount: number;
}, now = Date.now()) {
  const running = job.status === "running";
  const end = running ? now : Date.parse(job.finishedAt ?? "");
  const start = Date.parse(job.turnStartedAt ?? "");
  const total = end - Date.parse(job.startedAt);
  const ms = job.turnDurationMs;
  const elapsed = !running && typeof ms === "number" && Number.isFinite(ms) && ms >= 0
    ? ms : Number.isFinite(start) ? end - start : total;
  const duration = durationLabel(elapsed);
  const title = job.whipCount > 0 ? `本轮 ${duration} · 任务总耗时 ${durationLabel(total)}（含轮间等待）` : "";
  return { duration, title };
}

export interface TokenUsage {
  total: { totalTokens: number };
  last: { totalTokens: number };
  cacheHitRate: number | null;
  contextUsageRatio: number | null;
}

export function formatTokenUsage(usage?: TokenUsage) {
  if (!usage) return "";
  const count = (n: number) => Number.isFinite(n)
    ? String(Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.round(n)))) : "";
  const total = count(usage.total?.totalTokens);
  const last = count(usage.last?.totalTokens);
  const parts = [];
  if (total) parts.push(`Token ${total}`);
  if (last) parts.push(`最近 ${last}`);
  for (const [label, ratio] of [["缓存", usage.cacheHitRate], ["上下文", usage.contextUsageRatio]] as const) {
    if (typeof ratio === "number" && Number.isFinite(ratio)) {
      parts.push(`${label} ${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`);
    }
  }
  return parts.join(" · ");
}

export function matchesEventFilter(eventType: string, filter: EventFilter): boolean {
  switch (filter) {
    case "all": return true;
    case "cmd": return eventType === "cmd";
    case "tool": return eventType === "tool" || eventType === "search";
    case "patch": return eventType === "patch";
    case "error": return eventType === "error" || eventType === "abort" || eventType === "retry";
  }
}

export type BoardFilter = "all" | "alert" | "contract" | "handoff";

export function matchesBoardFilter(messageType: string, filter: BoardFilter): boolean {
  switch (filter) {
    case "all": return true;
    case "alert": return messageType === "question" || messageType === "blocker";
    case "contract": return messageType === "contract";
    case "handoff": return messageType === "handoff";
  }
}

export function summarizeBoardBadge(board: { pins: unknown[]; messages: Array<{ type: string }> } | null): {
  text: string;
  alertCount: number;
  pinCount: number;
  messageCount: number;
} {
  const pinCount = board?.pins.length ?? 0;
  const messageCount = board?.messages.length ?? 0;
  const alertCount = board?.messages.filter(({ type }) => matchesBoardFilter(type, "alert")).length ?? 0;
  const counts = [pinCount ? `${pinCount} pin` : "", messageCount ? String(messageCount) : ""].filter(Boolean);
  const text = counts.length ? `协作黑板 (${counts.join(" · ")})` : "协作黑板";
  return { text, alertCount, pinCount, messageCount };
}

export function shouldCollapsePin(content: string): boolean {
  return content.length > 260 || content.split(/\r?\n/).length > 6;
}

export function needsWorktreeCleanupBadge(job: {
  status: string;
  canDelete?: boolean;
  worktreePath?: string;
  workspace?: { kind?: string };
}): boolean {
  return job.status !== "running" && !(job.canDelete ?? (!job.worktreePath && job.workspace?.kind !== "worktree"));
}

export function formatIdleElapsed(referenceIso: string, nowMs = Date.now()): string {
  const referenceMs = Date.parse(referenceIso);
  if (Number.isNaN(referenceMs)) return "0s";
  const seconds = Math.max(0, Math.floor((nowMs - referenceMs) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
