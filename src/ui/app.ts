import { App, applyDocumentTheme, applyHostStyleVariables, type McpUiStyles } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { DIFF_TRUNCATION_PREFIX, fileStatusClass, LIVE_DIFF_HEADER, renderDiff } from "./diff.ts";
import { nextDiffState } from "./diff-state.ts";
import { escapeHtml } from "./html.ts";
import { setRichText } from "./markdown.ts";
import { createDropdown, type DropdownItem } from "./dropdown.ts";
import { copyTextToClipboard } from "./clipboard.ts";
import {
  formatIdleElapsed, formatTokenUsage, JOB_FILTER_LABELS, matchesBoardFilter, matchesEventFilter,
  needsWorktreeCleanupBadge, shouldCollapsePin, summarizeBoardBadge, turnElapsed,
  type BoardFilter, type EventFilter, type JobFilter, type TokenUsage,
} from "./phase2-helpers.ts";

declare const __APP_VERSION__: string;

type DragonSpeakLevel = "L0" | "L1" | "L2" | "L3";
type ViewScope = "session" | "all";

// This optional host extension is outside the MCP Apps request union.
interface FileViewExtension {
  request<T extends z.ZodTypeAny>(
    request: { method: "com.google.antigravity/toggle-aux-pane"; params: { tabType: "fileView"; uri: string } },
    schema: T,
  ): Promise<z.output<T>>;
}

interface Settings {
  model: string;
  reasoningEffort: string;
  serviceTier?: string;
  sandbox: string;
  approvalPolicy: string;
  maxWaitSeconds: number;
  dragonSpeakLevel: DragonSpeakLevel;
  renderMarkdown: boolean;
  cacheKeepAlive: boolean;
  revision: number;
  writeId?: string;
}

interface ConfirmedSettings {
  settings: Settings;
  revision: number;
  writeId?: string;
  requestGeneration: number;
}

interface DragonContextAck {
  stale: boolean;
  level: DragonSpeakLevel;
  revision: number;
  writeId?: string;
  contextText?: string;
}

interface ModelServiceTier {
  id: string;
  name: string;
  description?: string;
}

interface ModelPreset {
  id: string;
  displayName: string;
  efforts: string[];
  serviceTiers?: ModelServiceTier[];
  defaultServiceTier?: string | null;
}

interface JobEvent {
  seq?: number;
  ts: string;
  type: string;
  text: string;
}

interface JobPrompt {
  whipCount: number;
  text: string;
  ts: string;
  images?: Array<{ name: string; sizeBytes: number; detail?: "auto" | "low" | "high" | "original" }>;
}

interface ChangedFile {
  status: string;
  path: string;
  fileUri?: string;
}

type JobStatus = "running" | "completed" | "failed" | "aborted";

interface JobResponse extends JobPrompt {
  status?: JobStatus;
  error?: string;
}

interface RenderedTurns {
  turns: JobResponse[];
  markdown: boolean;
}

interface JobWorkspace {
  kind: "direct" | "preparing" | "worktree" | "cleaned" | "unavailable";
  label?: string;
  shortPath?: string;
  copyPath?: string;
  subdir?: string;
  executionPath?: string;
}

interface GitSummary {
  workspaceKind: "direct" | "worktree" | "read_only";
  baseCommit: string | null;
  currentHead: string | null;
  trackedChanged: number;
  untracked: number;
  untrackedPreview: string[];
  filesTruncated: boolean;
  diffTruncated: boolean;
  snapshotStatus: "complete" | "partial" | "unavailable" | "skipped_read_only";
}

const PHASE_LABELS = {
  launch: "启动", checkout: "准备工作区", connect: "连接引擎", running: "执行中", snapshot: "采集快照",
};

interface JobSummary {
  jobId: string;
  sessionId?: string;
  agentName: string;
  worktreePath?: string;
  worktreeBase?: string;
  worktreeSubdir?: string;
  originRepoDirty?: boolean;
  gitSummary?: GitSummary;
  worktreeTerminationError?: string;
  workspace?: JobWorkspace;
  canDelete?: boolean;
  threadId?: string;
  title: string;
  cwd?: string;
  status: JobStatus;
  whipCount: number;
  model: string;
  reasoningEffort: string;
  serviceTier?: string;
  turnServiceTier?: string;
  resolvedServiceTier?: string;
  sandbox: string;
  startedAt: string;
  turnStartedAt?: string;
  turnDurationMs?: number;
  updatedAt: string;
  finishedAt?: string;
  error?: string;
  phase?: keyof typeof PHASE_LABELS | "terminal";
  tokenUsage?: TokenUsage;
  reroutedModel?: { fromModel: string; toModel: string; reason: string };
  compactionCount?: number;
  errorDiagnostics?: string;
  livePreview?: { type: "delta" | "think"; text: string; ts: string };
  eventCount: number;
  lastEventText?: string;
}

interface JobDetail extends JobSummary {
  canCleanupWorktree?: boolean;
  cleanupBusy?: boolean;
  events: JobEvent[];
  droppedEventCount?: number;
  prompts?: JobPrompt[];
  responses?: JobResponse[];
  diffStat?: string;
  diffText?: string;
  changedFiles?: ChangedFile[];
  isLiveWorktreeDiff?: boolean;
  persistedDiffVersion?: string;
}

interface CleanupResult {
  ok: boolean;
  jobId: string;
  code: string;
  message: string;
  requiresForce: boolean;
  whipCount?: number;
  confirmation?: string;
  directoryMissing?: boolean;
}

type CleanupState =
  | { phase: "idle" }
  | { phase: "checking" | "forcing"; jobId: string; whipCount: number }
  | { phase: "confirm"; jobId: string; whipCount: number; confirmation: string };

type BoardMessageType = "note" | "contract" | "question" | "blocker" | "handoff" | "review";

interface BoardData {
  sessionId: string;
  seq: number;
  pins: Array<{ key: string; title: string; content: string; updatedBy: string }>;
  messages: Array<{ id: string; from: string; to: string; type: BoardMessageType; body: string; ts: string }>;
}

interface SessionSummary {
  sessionId: string;
  label: string;
  jobCount: number;
  runningCount?: number;
  pinCount: number;
  messageCount: number;
  updatedAt?: string;
}

interface QuotaWindow {
  remainingPercent: number;
  usedPercent?: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
  resetPassed: boolean;
}

interface UpdateView {
  status: "unknown" | "disabled" | "update_available" | "ahead" | "up_to_date";
  latestVersion: string | null;
  availableUpdate: { version: string; releaseUrl: string } | null;
}

interface HistorySummary {
  clearable: number;
  blockedByWorktree: number;
  running: number;
  clearSignature?: string;
}

interface Snapshot {
  code?: "REVISION_CONFLICT" | "DANGER_CONFIRMATION_REQUIRED" | "STALE_CONFIRMATION" | "HISTORY_CONFLICT";
  requiresDangerConfirmation?: boolean;
  dangerConfirmation?: string;
  expiresAt?: number;
  clearedJobIds?: string[];
  version?: string;
  configServiceTier?: string | null;
  quota?: {
    status: "unknown" | "available" | "stale" | "unsupported";
    primary?: QuotaWindow | null;
    secondary?: QuotaWindow | null;
  };
  update?: UpdateView;
  engine: {
    state: "idle" | "starting" | "ready" | "error";
    pid?: number;
    userAgent?: string;
    runningJobs: number;
    lastError?: string;
  };
  activeSessionId?: string;
  scope?: ViewScope;
  filter?: JobFilter;
  filteredTotal?: number;
  memoriesPolicy?: { disabled: boolean; source: "default" | "env" };
  counts?: {
    session: number;
    all: number;
    running: number;
    needsCleanup: number;
    failed: number;
  };
  history?: HistorySummary;
  models?: ModelPreset[];
  settings: Settings;
  dragonSpeakContextText?: string;
  jobs: JobSummary[];
  sessions: SessionSummary[];
  selectedJob?: JobDetail | null;
  board: BoardData | null;
  boardAgentNames: string[];
}

const DEFAULT_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];
const ALL_EFFORTS = ["none", "minimal", ...DEFAULT_EFFORTS, "persistent"];
const FALLBACK_SERVICE_TIERS: ModelServiceTier[] = [
  { id: "priority", name: "Fast", description: "2x speed, increased usage" },
  { id: "ultrafast", name: "Ultrafast", description: "The fastest available responses for latency-sensitive work." },
];
const ALLOWED_STATUS_CLASS = new Set<JobStatus>(["running", "completed", "failed", "aborted"]);
const BOARD_TYPES = new Set<BoardMessageType>(["note", "contract", "question", "blocker", "handoff", "review"]);
const UNBOUND_JOBS_NOTICE = "当前面板尚未绑定到具体会话。可在上方下拉框选择会话，或在对话中派发新任务后自动绑定。";
const UNBOUND_BOARD_NOTICE = "可在上方下拉框选择会话，查看或留言到该会话的独立黑板。也可在对话中让代理派发任务或刷新 Codex Forge 面板来绑定。";

const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.0.0";
const app = new App({ name: "codex-forge-monitor", version: APP_VERSION }, {});

let currentHostTheme: "light" | "dark" | null = null;
const appliedHostStyleKeys = new Set<string>();

function clearHostStyleVariables() {
  for (const key of appliedHostStyleKeys) {
    document.documentElement.style.removeProperty(key);
  }
  appliedHostStyleKeys.clear();
}

function applyHostTheme(ctx?: {
  theme?: "light" | "dark";
  styles?: { variables?: McpUiStyles };
} | null) {
  const nextTheme = ctx?.theme === "light" || ctx?.theme === "dark" ? ctx.theme : null;
  if (nextTheme) {
    if (nextTheme !== currentHostTheme) {
      clearHostStyleVariables();
    }
    currentHostTheme = nextTheme;
    applyDocumentTheme(nextTheme);
  }
  const vars = ctx?.styles?.variables;
  if (vars && typeof vars === "object") {
    applyHostStyleVariables(vars);
    for (const [key, value] of Object.entries(vars)) {
      if (value !== undefined) appliedHostStyleKeys.add(key);
    }
  }
}

let currentSnapshot: Snapshot | null = null;
let boundSessionId: string | null = null;
let hostSessionId: string | null = null;
let hostSessionEpoch = 0;
let userNavVersion = 0;
let pendingToolInput: {
  requestedSessionId: string | null;
  requestedJobId: string | null;
  navVersion: number;
  settingsGeneration: number;
  ambiguousErrorSession?: string | null;
} | null = null;
// No tool request ID is available. Count cancelled calls per session so
// consecutive cancellations each need a late result and fresh snapshot.
const cancelledToolSessions = new Map<string | null, { count: number; pendingResolve: number; refreshAfter?: number }>();
type JobFocus = { jobId: string; retried: boolean };
let pendingJobFocus: JobFocus | null = null;
let sessionDirectory: SessionSummary[] = [];
let viewScope: ViewScope = "session";
let jobFilter: JobFilter = "all";
let selectedJobId: string | null = null;
let renderedJobId: string | null = null;
let renderedJobWhipCount: number | null = null;
let renderedWorkspace: JobWorkspace | undefined;
type DetailTab = "events" | "response" | "diff" | "prompts";
let activeTab: DetailTab = "events";
let eventFilter: EventFilter = "all";
let renderedEventsSignature: { rows: string; stream: string } | null = null;
let elapsedTimer: number | null = null;
let idleReference = "";
let pendingPrompts: JobPrompt[] | null = null;
let pendingResponses: JobResponse[] | null = null;
let pendingDiffDetail: JobDetail | null = null;
const inFlightDiffRefreshes = new Set<string>();
let renderedPrompts: RenderedTurns | null = null;
let renderedResponses: RenderedTurns | null = null;
let renderedDiff: { prefix: string; text?: string; stat?: string } | null = null;
let renderedFiles: ChangedFile[] = [];
let diffState: ReturnType<typeof nextDiffState> | null = null;
let renderedPinsSignature: string | null = null;
let renderedBoardMessagesSignature: string | null = null;
let boardMessageFilter: BoardFilter = "all";
const expandedPinKeys = new Set<string>();
let promptScrollTop = 0;
let responseScrollTop = 0;
let wasFollowingStream = false;
let diffScrollTop = 0;
let diffScrollLeft = 0;
type SettingsField = "model" | "reasoningEffort" | "serviceTier" | "sandbox";
type ToggleField = "dragonSpeakLevel" | "cacheKeepAlive" | "renderMarkdown";
type SettingsPatch = Readonly<{
  model?: string;
  reasoning_effort?: string;
  service_tier?: string;
  sandbox?: string;
  dragon_speak_level?: DragonSpeakLevel;
  cache_keep_alive?: boolean;
  render_markdown?: boolean;
}>;
const DANGER_TTL_MS = 60_000;
interface DangerConfirmation {
  token: string | null; // Local confirmation before sending to a legacy server.
  frozenPatch: SettingsPatch;
  serverRevision: number;
  serverWriteId?: string;
  serverSandbox: string;
  sessionId: string | null;
  scope: ViewScope;
  hostSessionEpoch: number;
  draftRevision: number;
  expiresAt: number;
}
let settingsCollapsed = true;
let savingSettings = false;
let settingsRevision = 0;
const settingsFieldRevisions: Record<SettingsField, number> = {
  model: 0,
  reasoningEffort: 0,
  serviceTier: 0,
  sandbox: 0,
};
const dirtySettingsFields = new Set<SettingsField>();
let confirmedSettings: ConfirmedSettings | null = null;
let settingsRequestGeneration = 0;
let settingsWriteTail: Promise<void> | null = null;
let pendingDanger: DangerConfirmation | null = null;
let dangerTimer: number | null = null;
let dangerEpoch = 0;
const pendingToggles = new Set<ToggleField>();
let attachedPillLevel: DragonSpeakLevel | null = null;
let viewSeq = 0;
let fetchingSeq = 0;
let scopePending = true;
let pendingMutations = 0;
let pendingDetailRefresh = false;
let clearingHistory = false;
let historyGeneration = 0;
let historyNeedsRefresh = false;
let pendingClear: {
  scope: ViewScope;
  sessionId: string | null;
  clearable: number;
  signature: string;
} | null = null;
type BoardRequest = { key: string; id: string };
let pendingBoardClear: { sessionId: string; seq: number } | null = null;
let pendingManualSessionRollback: {
  prevSessionId: string | null;
  prevScope: ViewScope;
  prevSnapshot: Snapshot | null;
  prevBoardBody: string;
  prevBoardTarget: string;
  prevBoardType: string;
  prevBoardRequest: BoardRequest | null;
  targetSessionId: string;
} | null = null;
let sendingWhip = false;
let cleanupState: CleanupState = { phase: "idle" };
let cleanupSeq = 0;
const pendingCleanupJobs = new Set<string>();
const pendingAbortJobs = new Set<string>();
const pendingDeleteJobs = new Set<string>();
let pollTimer: number | null = null;
let canSendMessage = false;
let canUpdateModelContext = false;
let initialized = false;
let activeView: "jobs" | "board" = "jobs";
let boardMutation: symbol | null = null;
let pendingBoardRequestId: BoardRequest | null = null;
let boardRequestSeq = 0;
const whipDraftByJob = new Map<string, string>();
const buttonMarkup = new WeakMap<HTMLElement, string>();
type JobCard = { node: HTMLButtonElement; signature: string; elapsed: HTMLElement };
const jobCards = new Map<string, JobCard>();
// Retain only the last 40 keys for each filter so returning to a filter can reuse its buttons.
const filterPages = new Map<JobFilter, Set<string>>();

let configServiceTier: string | null = null;
const DEFAULT_MODELS: ModelPreset[] = [
  { id: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", efforts: [...DEFAULT_EFFORTS, "persistent"], serviceTiers: FALLBACK_SERVICE_TIERS },
  { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", efforts: DEFAULT_EFFORTS, serviceTiers: FALLBACK_SERVICE_TIERS },
  { id: "gpt-6.2-astra", displayName: "GPT-6.2-Astra", efforts: DEFAULT_EFFORTS, serviceTiers: FALLBACK_SERVICE_TIERS },
  { id: "gpt-6.1-sol", displayName: "GPT-6.1-Sol", efforts: DEFAULT_EFFORTS, serviceTiers: FALLBACK_SERVICE_TIERS },
  {
    id: "gpt-5.6-sol",
    displayName: "GPT-5.6-Sol",
    efforts: DEFAULT_EFFORTS,
    serviceTiers: [{ id: "priority", name: "Fast", description: "1.5x speed, increased usage" }],
  },
];

let modelPresets = DEFAULT_MODELS;

const el = {
  engineDot: document.getElementById("engine-dot")!,
  engineText: document.getElementById("engine-text")!,
  engineError: document.getElementById("engine-error")!,
  btnRefresh: document.getElementById("btn-refresh") as HTMLButtonElement,
  btnEngine: document.getElementById("btn-engine") as HTMLButtonElement,
  quotaStrip: document.getElementById("quota-strip") as HTMLButtonElement,
  versionText: document.getElementById("version-text")!,
  btnUpdateOpen: document.getElementById("btn-update-open") as HTMLButtonElement,
  btnUpdateDismiss: document.getElementById("btn-update-dismiss") as HTMLButtonElement,
  updateLink: document.getElementById("update-link") as HTMLInputElement,
  viewJobs: document.getElementById("view-jobs") as HTMLButtonElement,
  viewBoard: document.getElementById("view-board") as HTMLButtonElement,
  sessionSelect: document.getElementById("session-select")!,
  jobsView: document.getElementById("jobs-view")!,
  boardView: document.getElementById("board-view")!,
  boardUnbound: document.getElementById("board-unbound")!,
  boardBound: document.getElementById("board-bound")!,
  boardPins: document.getElementById("board-pins")!,
  boardPinsHeading: document.getElementById("board-pins-heading")!,
  boardMessages: document.getElementById("board-messages")!,
  boardFilters: document.getElementById("board-filters")!,
  boardComposer: document.getElementById("board-composer") as HTMLFormElement,
  boardBody: document.getElementById("board-body") as HTMLTextAreaElement,
  boardTarget: document.getElementById("board-target")!,
  boardTargetHint: document.getElementById("board-target-hint")!,
  boardType: document.getElementById("board-type")!,
  boardClear: document.getElementById("btn-board-clear") as HTMLButtonElement,
  boardPost: document.getElementById("btn-board-post") as HTMLButtonElement,
  boardConfirmRow: document.getElementById("board-confirm")!,
  boardCancel: document.getElementById("btn-board-cancel") as HTMLButtonElement,
  boardConfirm: document.getElementById("btn-board-confirm") as HTMLButtonElement,
  boardToast: document.getElementById("board-toast")!,
  markdownStatus: document.getElementById("markdown-status")!,
  settingsToggle: document.getElementById("settings-toggle") as HTMLButtonElement,
  settingsSummary: document.getElementById("settings-summary")!,
  settingsBody: document.getElementById("settings-body")!,
  jobsToggle: document.getElementById("jobs-toggle") as HTMLButtonElement,
  jobsSummary: document.getElementById("jobs-summary")!,
  jobsBody: document.getElementById("jobs-body")!,
  btnToggleJobsHeight: document.getElementById("btn-toggle-jobs-height") as HTMLButtonElement,
  btnToggleReaderHeight: document.getElementById("btn-toggle-reader-height") as HTMLButtonElement,
  inputModel: document.getElementById("input-model") as HTMLInputElement,
  modelChips: document.getElementById("model-chips")!,
  effortSeg: document.getElementById("effort-seg")!,
  serviceTierHint: document.getElementById("service-tier-hint")!,
  serviceTierSeg: document.getElementById("service-tier-seg")!,
  sandboxSeg: document.getElementById("sandbox-seg")!,
  btnSaveSettings: document.getElementById("btn-save-settings") as HTMLButtonElement,
  memoriesPolicy: document.getElementById("memories-policy")!,
  dangerConfirmRow: document.getElementById("danger-confirm")!,
  dangerCancel: document.getElementById("btn-danger-cancel") as HTMLButtonElement,
  dangerConfirm: document.getElementById("btn-danger-confirm") as HTMLButtonElement,
  saveToast: document.getElementById("save-toast")!,
  dragonSeg: document.getElementById("dragon-seg")!,
  dragonStatus: document.getElementById("dragon-status")!,
  scopePills: document.getElementById("scope-pills")!,
  jobFilters: document.getElementById("job-filters")!,
  btnClearHistory: document.getElementById("btn-clear-history") as HTMLButtonElement,
  clearHistoryHint: document.getElementById("clear-history-hint")!,
  clearHistoryConfirmRow: document.getElementById("clear-history-confirm")!,
  clearHistoryWarning: document.getElementById("clear-history-warning")!,
  clearHistoryCancel: document.getElementById("btn-clear-history-cancel") as HTMLButtonElement,
  clearHistoryConfirm: document.getElementById("btn-clear-history-confirm") as HTMLButtonElement,
  jobsList: document.getElementById("jobs-list")!,
  detailCard: document.getElementById("detail-card")!,
  detailTitle: document.getElementById("detail-title")!,
  detailMeta: document.getElementById("detail-meta")!,
  detailAgent: document.getElementById("detail-agent")!,
  detailStatus: document.getElementById("detail-status")!,
  detailSignals: document.getElementById("detail-signals")!,
  detailPhase: document.getElementById("detail-phase")!,
  detailTokens: document.getElementById("detail-tokens")!,
  detailReroute: document.getElementById("detail-reroute")!,
  detailCompactions: document.getElementById("detail-compactions")!,
  diagnostics: document.getElementById("error-diagnostics") as HTMLDetailsElement,
  diagnosticsText: document.getElementById("diagnostics-text")!,
  detailWorkspace: document.getElementById("detail-workspace") as HTMLButtonElement,
  workspaceMode: document.getElementById("workspace-mode")!,
  workspacePath: document.getElementById("workspace-path")!,
  detailThread: document.getElementById("detail-thread")!,
  btnRefreshDiff: document.getElementById("btn-refresh-diff") as HTMLButtonElement,
  detailMarkdown: document.getElementById("detail-markdown")!,
  eventsToolbar: document.getElementById("events-toolbar")!,
  eventsIdle: document.getElementById("events-idle-timer")!,
  eventsNotice: document.getElementById("events-notice")!,
  livePreview: document.getElementById("live-preview")!,
  liveLabel: document.getElementById("live-label")!,
  liveText: document.getElementById("live-text")!,
  tabEvents: document.getElementById("tab-events")!,
  tabResponse: document.getElementById("tab-response")!,
  tabPrompts: document.getElementById("tab-prompts")!,
  tabDiff: document.getElementById("tab-diff")!,
  diffFiles: document.getElementById("diff-files")!,
  gitSummary: document.getElementById("git-summary")!,
  gitUntracked: document.getElementById("git-untracked")!,
  diffNotice: document.getElementById("diff-notice")!,
  diffContent: document.getElementById("diff-content")!,
  btnAbortJob: document.getElementById("btn-abort-job") as HTMLButtonElement,
  btnDeleteJob: document.getElementById("btn-delete-job") as HTMLButtonElement,
  btnCleanupWorktree: document.getElementById("btn-cleanup-worktree") as HTMLButtonElement,
  cleanupConfirmRow: document.getElementById("cleanup-confirm")!,
  cleanupWarning: document.getElementById("cleanup-warning")!,
  cleanupCancel: document.getElementById("btn-cleanup-cancel") as HTMLButtonElement,
  cleanupConfirm: document.getElementById("btn-cleanup-confirm") as HTMLButtonElement,
  btnToggleWhip: document.getElementById("btn-toggle-whip") as HTMLButtonElement,
  whipBox: document.getElementById("whip-box")!,
  whipSessionWarning: document.getElementById("whip-session-warning")!,
  whipNote: document.getElementById("whip-note") as HTMLTextAreaElement,
  whipToast: document.getElementById("whip-toast")!,
  btnSendWhip: document.getElementById("btn-send-whip") as HTMLButtonElement,
};

const sessionDropdown = createDropdown(el.sessionSelect, { label: "选择会话", items: [{ value: "", label: "选择会话（未绑定）...", disabled: true }], onChange: (sessionId) => {
  if (!sessionId || sessionId === boundSessionId) return;
  recordUserNavigation();
  pendingManualSessionRollback = {
    prevSessionId: boundSessionId,
    prevScope: viewScope,
    prevSnapshot: currentSnapshot,
    prevBoardBody: el.boardBody.value,
    prevBoardTarget: boardTargetDropdown.getValue(),
    prevBoardType: boardTypeDropdown.getValue(),
    prevBoardRequest: pendingBoardRequestId,
    targetSessionId: sessionId,
  };
  resetSessionBinding(sessionId);
  void fetchSnapshot(false);
} });
const boardTargetDropdown = createDropdown(el.boardTarget, {
  label: "发给", items: [{ value: "all", label: "@all" }],
  onChange: () => {
    invalidateEditedBoardRequest();
    renderBoard(currentSnapshot);
  },
});
const boardTypeDropdown = createDropdown(el.boardType, {
  label: "类型", value: "note",
  items: ["note", "contract", "question", "blocker", "handoff", "review"].map((value) => ({ value, label: value })),
  onChange: invalidateEditedBoardRequest,
});
let jobsCollapsed = false;
let jobsListExpanded = false;
let readerExpanded = false;
let whipBoxOpen = false;
let whipBoxAvailable = false;

function isCrossSessionWhip(detail?: JobDetail | null) {
  return Boolean(detail?.sessionId && detail.sessionId !== hostSessionId);
}

function syncWhipBoxUi() {
  const copyOnly = whipBoxAvailable && isCrossSessionWhip(currentSnapshot?.selectedJob);
  const warning = !copyOnly ? "" : hostSessionId
    ? "此任务属于其他会话，已禁止直接跨会话返工；可复制整改意见后切回原会话发送"
    : "无法确认当前会话，请复制整改意见后切回原会话发送";
  const label = copyOnly ? "复制整改意见" : "发回对话抽鞭子";
  setOptionalText(el.whipSessionWarning, warning);
  if (el.btnSendWhip.textContent !== label) el.btnSendWhip.textContent = label;
  el.btnToggleWhip.hidden = !whipBoxAvailable;
  const open = whipBoxAvailable && whipBoxOpen && !el.btnToggleWhip.disabled;
  el.whipBox.style.display = open ? "flex" : "none";
  el.btnToggleWhip.setAttribute("aria-expanded", String(open));
  el.btnToggleWhip.textContent = open ? "收起返工" : "抽鞭子返工";
}

const draftSettings: Pick<Settings, SettingsField> = {
  model: "gpt-6.2-sol",
  reasoningEffort: "high",
  serviceTier: "",
  sandbox: "workspace-write",
};
const dragonButtons = el.dragonSeg.querySelectorAll<HTMLButtonElement>("button");
const keepAliveButtons = document.querySelectorAll<HTMLButtonElement>("button[data-keep-alive]");
const markdownButtons = document.querySelectorAll<HTMLButtonElement>("button[data-markdown]");

function markSettingsFieldDirty(field: SettingsField) {
  invalidateDanger();
  settingsRevision += 1;
  settingsFieldRevisions[field] = settingsRevision;
  dirtySettingsFields.add(field);
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toTimeString().slice(0, 8);
}

function safeStatus(status: string): JobStatus {
  return ALLOWED_STATUS_CLASS.has(status as JobStatus) ? (status as JobStatus) : "failed";
}

function statusLabel(status: JobStatus): string {
  switch (status) {
    case "running":
      return "施工中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "aborted":
      return "已中止";
  }
}

const toastTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

function showToast(node: HTMLElement, msg: string, isErr = false) {
  clearTimeout(toastTimers.get(node));
  toastTimers.delete(node);
  node.textContent = msg;
  node.classList.toggle("err", isErr);
  if (msg) {
    toastTimers.set(node, setTimeout(() => {
      toastTimers.delete(node);
      if (node.textContent === msg) node.textContent = "";
    }, 3200));
  }
}

const turnCopyText = new WeakMap<HTMLButtonElement, string>();
const copyTokens = new WeakMap<HTMLButtonElement, number>();

function createCopyButton(className: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = "复制";
  return button;
}

function setCopyableRichText(node: HTMLElement, text: string, markdown: boolean) {
  setRichText(node, text, markdown);
  if (!markdown) return;
  for (const pre of node.querySelectorAll("pre")) {
    pre.append(createCopyButton("btn-copy-code"));
  }
}

async function copyWithFeedback(button: HTMLButtonElement, text: string) {
  const token = (copyTokens.get(button) ?? 0) + 1;
  copyTokens.set(button, token);
  button.textContent = "复制";
  const copied = await copyTextToClipboard(text).catch(() => false);
  if (!button.isConnected || copyTokens.get(button) !== token) return;
  if (!copied) {
    showToast(el.markdownStatus, "复制失败", true);
    return;
  }
  button.textContent = "已复制";
  window.setTimeout(() => {
    if (button.isConnected && copyTokens.get(button) === token) button.textContent = "复制";
  }, 1500);
}

function handleCopyClick(event: MouseEvent) {
  const button = (event.target as Element).closest<HTMLButtonElement>("button[data-copy-turn], button.btn-copy-code");
  if (!button) return;
  const turnText = turnCopyText.get(button);
  if (turnText !== undefined) {
    void copyWithFeedback(button, turnText);
    return;
  }
  const pre = button.closest(".md-body pre");
  if (!pre) return;
  const text = pre.querySelector("code")?.textContent ?? "";
  void copyWithFeedback(button, text);
}

function bindFilterPills<Filter extends string>(
  group: HTMLElement, attribute: "data-event-filter" | "data-board-filter" | "data-job-filter", onChange: (filter: Filter) => void
) {
  const buttons = group.querySelectorAll<HTMLButtonElement>(`button[${attribute}]`);
  const sync = (filter: Filter) => {
    for (const pill of buttons) {
      const active = pill.getAttribute(attribute) === filter;
      pill.classList.toggle("active", active);
      pill.setAttribute("aria-pressed", String(active));
    }
  };
  for (const button of buttons) {
    button.addEventListener("click", () => {
      if (button.getAttribute("aria-pressed") === "true") return;
      const filter = button.getAttribute(attribute) as Filter;
      sync(filter);
      onChange(filter);
    });
  }
  return sync;
}

function normalizeServiceTier(value?: string): string {
  if (typeof value !== "string") return "";
  const cleaned = value.trim().toLowerCase();
  if (cleaned === "standard") return "default";
  return !cleaned || cleaned === "auto" || cleaned === "inherit" ? "" : cleaned;
}

function isSameServiceTier(a?: string, b?: string): boolean {
  const normA = normalizeServiceTier(a);
  const normB = normalizeServiceTier(b);
  if (!normA || !normB) return normA === normB;
  const canon = (tier: string) => (tier === "fast" ? "priority" : tier);
  return canon(normA) === canon(normB);
}

function getModelServiceTiers(modelId: string): ModelServiceTier[] {
  const preset = modelPresets.find((m) => m.id === modelId);
  if (preset && Array.isArray(preset.serviceTiers)) return preset.serviceTiers;
  return FALLBACK_SERVICE_TIERS;
}

function canonicalizeDraftServiceTier(tier: string | undefined, modelId: string): string {
  const norm = normalizeServiceTier(tier);
  if (!norm || norm === "default") return norm;
  const matched = getModelServiceTiers(modelId).find((item) => item.id === norm || isSameServiceTier(item.id, norm));
  return matched ? matched.id : norm;
}

function serviceTierLabel(tier?: string, modelId?: string): string {
  const norm = normalizeServiceTier(tier);
  if (!norm) return "跟随配置";
  if (norm === "default") return "标准";
  const preset = modelId ? modelPresets.find((m) => m.id === modelId) : undefined;
  const matched = preset?.serviceTiers?.find((item) => item.id === norm || isSameServiceTier(item.id, norm));
  if (matched?.name) return matched.name;
  if (norm === "priority" || norm === "fast") return "Fast";
  if (norm === "ultrafast") return "Ultrafast";
  if (norm === "flex") return "Flex";
  return norm;
}

function setDraftModel(model: string, { resetUnsupportedTier = true, markDirty = false } = {}) {
  const prevEffort = draftSettings.reasoningEffort;
  const prevTier = draftSettings.serviceTier;
  draftSettings.model = model;
  if (markDirty) markSettingsFieldDirty("model");
  const preset = modelPresets.find((m) => m.id === model);
  const supported = preset?.efforts;
  if (supported?.length && !supported.includes(draftSettings.reasoningEffort)) {
    draftSettings.reasoningEffort = supported.includes("high") ? "high" : supported[0];
    if (markDirty && draftSettings.reasoningEffort !== prevEffort) markSettingsFieldDirty("reasoningEffort");
  }
  const currentTier = normalizeServiceTier(draftSettings.serviceTier);
  if (currentTier && currentTier !== "default" && preset && Array.isArray(preset.serviceTiers)) {
    const matched = preset.serviceTiers.find((item) => item.id === currentTier || isSameServiceTier(item.id, currentTier));
    if (matched) draftSettings.serviceTier = matched.id;
    else if (resetUnsupportedTier) draftSettings.serviceTier = "";
    if (markDirty && draftSettings.serviceTier !== prevTier) markSettingsFieldDirty("serviceTier");
  }
}

function setButtonList(node: HTMLElement, html: string, key: string): boolean {
  if (buttonMarkup.get(node) === html) return false;
  const focused = document.activeElement;
  const focusKey = focused && node.contains(focused) ? focused.getAttribute(key) : null;
  node.innerHTML = html;
  buttonMarkup.set(node, html);
  if (focusKey !== null) {
    Array.from(node.querySelectorAll<HTMLButtonElement>(`button[${key}]`))
      .find((button) => button.getAttribute(key) === focusKey)?.focus({ preventScroll: true });
  }
  return true;
}

function renderEffortButtons() {
  const known = modelPresets.find((m) => m.id === draftSettings.model)?.efforts;
  const supported = known?.length ? known : [...new Set([...ALL_EFFORTS, draftSettings.reasoningEffort])];
  const html = supported
    .map(
      (ef) =>
        `<button type="button" data-effort="${escapeHtml(ef)}" title="${escapeHtml(ef)}" class="${ef === draftSettings.reasoningEffort ? "active" : ""}" aria-pressed="${ef === draftSettings.reasoningEffort}">${escapeHtml(ef)}</button>`
    )
    .join("");
  if (!setButtonList(el.effortSeg, html, "data-effort")) return;
  el.effortSeg.querySelectorAll<HTMLButtonElement>("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      draftSettings.reasoningEffort = btn.dataset.effort || "high";
      markSettingsFieldDirty("reasoningEffort");
      syncSettingsUi();
    });
  });
}

function renderModelChips() {
  const html = modelPresets
    .map(
      (m) =>
        `<button type="button" class="chip ${m.id === draftSettings.model ? "active" : ""}" data-model="${escapeHtml(m.id)}" title="${escapeHtml(m.id)}" aria-pressed="${m.id === draftSettings.model}">${escapeHtml(m.id)}</button>`
    )
    .join("");
  if (!setButtonList(el.modelChips, html, "data-model")) return;
  el.modelChips.querySelectorAll<HTMLButtonElement>(".chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      setDraftModel(chip.dataset.model || "gpt-6.2-sol", { markDirty: true });
      syncSettingsUi();
    });
  });
}

function resolvedConfigServiceTierLabel(modelId: string): string | null {
  if (configServiceTier === null) return null;
  return configServiceTier ? serviceTierLabel(configServiceTier, modelId) : "标准";
}

function followConfigTierOption(modelId: string): ModelServiceTier {
  const label = resolvedConfigServiceTierLabel(modelId);
  if (label) {
    return {
      id: "",
      name: "跟随配置",
      description: `继承 config.toml（当前：${label}）`,
    };
  }
  return { id: "", name: "跟随配置", description: "继承 config.toml" };
}

function syncServiceTierHint(modelId: string) {
  const label = resolvedConfigServiceTierLabel(modelId);
  if (label) {
    el.serviceTierHint.textContent = `config.toml: ${label}`;
    el.serviceTierHint.title = configServiceTier
      ? `Codex config.toml · service_tier=${configServiceTier}`
      : "Codex config.toml（未显式设置，按标准运行）";
    return;
  }
  el.serviceTierHint.textContent = "service_tier · 按模型动态适配";
  el.serviceTierHint.title = "";
}

function renderServiceTierButtons() {
  const currentTier = canonicalizeDraftServiceTier(draftSettings.serviceTier, draftSettings.model);
  syncServiceTierHint(draftSettings.model);
  const modelTiers = getModelServiceTiers(draftSettings.model);
  const options: ModelServiceTier[] = [
    followConfigTierOption(draftSettings.model),
    { id: "default", name: "标准", description: "1x speed, standard usage" },
  ];
  for (const tier of modelTiers) {
    const norm = normalizeServiceTier(tier.id);
    if (!norm || norm === "default") continue;
    if (options.some((item) => isSameServiceTier(item.id, norm))) continue;
    options.push({ ...tier, id: norm });
  }
  if (currentTier && currentTier !== "default" && !options.some((item) => isSameServiceTier(item.id, currentTier))) {
    options.push({
      id: currentTier,
      name: serviceTierLabel(currentTier, draftSettings.model),
      description: `service_tier=${currentTier}`,
    });
  }

  const focused = document.activeElement;
  const focusKey = focused && el.serviceTierSeg.contains(focused) ? focused.getAttribute("data-service-tier") : null;
  const pool = Array.from(el.serviceTierSeg.querySelectorAll<HTMLButtonElement>("button[data-service-tier]"));
  const nextButtons: HTMLButtonElement[] = [];

  for (const tier of options) {
    const active = isSameServiceTier(tier.id, currentTier);
    const title = tier.description || tier.name;
    let idx = pool.findIndex((btn) => (btn.dataset.serviceTier ?? "") === tier.id);
    if (idx === -1) idx = pool.findIndex((btn) => isSameServiceTier(btn.dataset.serviceTier ?? "", tier.id));
    let btn: HTMLButtonElement;
    if (idx >= 0) {
      btn = pool.splice(idx, 1)[0];
    } else {
      btn = document.createElement("button");
      btn.type = "button";
      btn.addEventListener("click", () => {
        const nextTier = btn.dataset.serviceTier ?? "";
        if (isSameServiceTier(nextTier, draftSettings.serviceTier)) return;
        draftSettings.serviceTier = nextTier;
        markSettingsFieldDirty("serviceTier");
        syncSettingsUi();
      });
    }
    btn.dataset.serviceTier = tier.id;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
    btn.title = title;
    btn.textContent = tier.name;
    nextButtons.push(btn);
  }

  for (const stale of pool) stale.remove();
  nextButtons.forEach((btn, index) => {
    const currentAtIndex = el.serviceTierSeg.children[index];
    if (currentAtIndex !== btn) {
      el.serviceTierSeg.insertBefore(btn, currentAtIndex ?? null);
    }
  });

  if (focusKey !== null && !el.serviceTierSeg.contains(document.activeElement)) {
    const target =
      nextButtons.find((btn) => isSameServiceTier(btn.dataset.serviceTier ?? "", focusKey)) ?? nextButtons[0];
    target?.focus({ preventScroll: true });
  }
}

function syncSettingsUi() {
  if ((document.activeElement !== el.inputModel || !dirtySettingsFields.has("model")) && el.inputModel.value !== draftSettings.model) {
    el.inputModel.value = draftSettings.model;
  }
  const currentTier = normalizeServiceTier(draftSettings.serviceTier);
  const configLabel = resolvedConfigServiceTierLabel(draftSettings.model);
  const tierSuffix = currentTier
    ? ` · ${serviceTierLabel(currentTier, draftSettings.model)}`
    : configLabel
      ? ` · 跟随(${configLabel})`
      : "";
  const summaryText = `${draftSettings.model} · ${draftSettings.reasoningEffort}${tierSuffix}`;
  if (el.settingsSummary.textContent !== summaryText) el.settingsSummary.textContent = summaryText;
  if (el.settingsSummary.title !== summaryText) el.settingsSummary.title = summaryText;
  renderModelChips();
  renderEffortButtons();
  renderServiceTierButtons();
  el.sandboxSeg.querySelectorAll<HTMLButtonElement>("button").forEach((b) => {
    const active = b.dataset.sandbox === draftSettings.sandbox;
    if (b.getAttribute("aria-pressed") === String(active)) return;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", String(active));
  });
  el.btnSaveSettings.disabled = !confirmedSettings || savingSettings;
}

function parseDragonSpeakLevel(value: unknown): DragonSpeakLevel {
  return value === "L0" || value === "L1" || value === "L2" || value === "L3" ? value : "L0";
}

function hydrateCleanFields(settings: Settings) {
  if (!dirtySettingsFields.has("model")) draftSettings.model = settings.model;
  if (!dirtySettingsFields.has("reasoningEffort")) draftSettings.reasoningEffort = settings.reasoningEffort;
  if (!dirtySettingsFields.has("serviceTier")) draftSettings.serviceTier = normalizeServiceTier(settings.serviceTier);
  if (!dirtySettingsFields.has("sandbox")) draftSettings.sandbox = settings.sandbox;
}

// Order requests by dispatch time. A restore can replace a write at the same
// revision or roll the entire file back to zero.
function applyAuthoritativeSettings(settings: Settings, requestGeneration: number, renderingSnapshot = false) {
  if (confirmedSettings && requestGeneration <= confirmedSettings.requestGeneration) return false;
  const revision = settings.revision ?? 0;
  const { writeId } = settings;
  if (pendingDanger && (pendingDanger.serverRevision !== revision || pendingDanger.serverWriteId !== writeId ||
      pendingDanger.serverSandbox !== settings.sandbox)) invalidateDanger();

  const previousMarkdown = markdownEnabled();
  const previous = confirmedSettings?.settings;
  confirmedSettings = { settings, revision, writeId, requestGeneration };
  if (!renderingSnapshot && currentSnapshot) currentSnapshot = { ...currentSnapshot, settings };
  hydrateCleanFields(settings);
  if (activeView === "jobs" || !previous || previous.model !== settings.model ||
      previous.reasoningEffort !== settings.reasoningEffort || previous.serviceTier !== settings.serviceTier ||
      previous.sandbox !== settings.sandbox) syncSettingsUi();
  syncDragonSpeakUi();
  syncKeepAliveUi();
  syncMarkdownUi();
  if (!renderingSnapshot && previousMarkdown !== markdownEnabled()) {
    if (activeView === "board") renderBoard(currentSnapshot);
    else flushActiveDetail();
  }
  return true;
}

function syncToggleButtons(
  buttons: NodeListOf<HTMLButtonElement>, field: ToggleField, dataKey: string, value: string | boolean,
) {
  const busy = String(!confirmedSettings || pendingToggles.has(field));
  for (const button of buttons) {
    const active = button.dataset[dataKey] === String(value);
    if (button.getAttribute("aria-pressed") !== String(active)) {
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    }
    if (button.getAttribute("aria-disabled") !== busy) button.setAttribute("aria-disabled", busy);
  }
}

function syncDragonSpeakUi() {
  syncToggleButtons(dragonButtons, "dragonSpeakLevel", "dragonLevel", parseDragonSpeakLevel(confirmedSettings?.settings.dragonSpeakLevel));
}

function syncKeepAliveUi() {
  syncToggleButtons(keepAliveButtons, "cacheKeepAlive", "keepAlive", confirmedSettings?.settings.cacheKeepAlive === true);
}

function markdownEnabled(): boolean {
  return confirmedSettings?.settings.renderMarkdown !== false;
}

function syncMarkdownUi() {
  syncToggleButtons(markdownButtons, "renderMarkdown", "markdown", markdownEnabled());
}

function updateScopeUi(counts?: { session: number; all: number }) {
  el.scopePills.querySelectorAll<HTMLButtonElement>(".scope-btn").forEach((btn) => {
    const sc = btn.dataset.scope as ViewScope;
    const active = sc === viewScope;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
    if (sc === "session") {
      btn.textContent = !boundSessionId ? "当前会话 (未绑定)" : counts ? `当前会话 (${counts.session})` : "当前会话";
    } else {
      btn.textContent = counts ? `全部历史 (${counts.all})` : "全部历史";
    }
  });
}

function updateJobFilters(snap?: Snapshot) {
  const counts = snap?.counts;
  const totals = {
    all: counts?.[viewScope], running: counts?.running, needs_cleanup: counts?.needsCleanup, failed: counts?.failed,
  };
  for (const button of el.jobFilters.querySelectorAll<HTMLButtonElement>("button[data-job-filter]")) {
    const filter = button.dataset.jobFilter as JobFilter;
    const count = filter === jobFilter ? snap?.filteredTotal ?? totals[filter] : totals[filter];
    const label = JOB_FILTER_LABELS[filter] + (validCount(count) ? ` ${count}` : "");
    if (button.textContent !== label) button.textContent = label;
  }
}

function beginFilterChange(filter: JobFilter) {
  jobFilter = filter;
  scopePending = true;
  setFilterPending(true);
  setClearHistoryConfirmation(false);
  resetCleanup();
  el.jobsList.scrollTop = 0;
}

function setFilterPending(pending: boolean) {
  if (el.jobsList.getAttribute("aria-busy") === String(pending)) return;
  el.jobsList.inert = el.detailCard.inert = pending;
  el.jobsList.setAttribute("aria-busy", String(pending));
}

function renderSessionPicker() {
  const options: DropdownItem[] = sessionDirectory.map(({ sessionId, label, jobCount, pinCount, messageCount }) => ({
    value: sessionId,
    label,
    meta: `${jobCount}任务 · ${pinCount + messageCount}黑板`,
  }));
  if (!boundSessionId) {
    options.unshift({ value: "", label: "选择会话（未绑定）...", disabled: true });
  } else if (!options.some(({ value }) => value === boundSessionId)) {
    options.unshift({ value: boundSessionId, label: boundSessionId.slice(0, 12), meta: "" });
  }
  sessionDropdown.setOptions(options);
  sessionDropdown.setValue(boundSessionId ?? "");
  const title = options.find(option => option.value === sessionDropdown.getValue())?.label ?? "";
  if (el.sessionSelect.title !== title) el.sessionSelect.title = title;
}

function scopeArgs(): Record<string, string> {
  return {
    scope: viewScope,
    ...(boundSessionId ? { session_id: boundSessionId } : {}),
  };
}

function jobActionArgs(jobId: string): Record<string, string> {
  const unscopedHistoryJob = viewScope === "all" && !currentSnapshot?.selectedJob?.sessionId;
  return unscopedHistoryJob ? { scope: "all", job_id: jobId } : { ...scopeArgs(), job_id: jobId };
}

function canDeleteJob(job: JobSummary) {
  return job.canDelete ?? (job.status !== "running" && !job.worktreePath && job.workspace?.kind !== "worktree");
}

function cleanupPending() {
  return pendingCleanupJobs.size > 0 || currentSnapshot?.selectedJob?.cleanupBusy === true;
}

function terminationError(detail: JobDetail) {
  return detail.worktreeTerminationError ||
    currentSnapshot?.jobs.find(job => job.jobId === detail.jobId)?.worktreeTerminationError;
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function hasSignedCandidates(history?: HistorySummary): history is HistorySummary & { clearSignature: string } {
  return !historyNeedsRefresh && nonBlank(history?.clearSignature) && history.clearable > 0;
}

function clearConfirmationMatches() {
  const history = currentSnapshot?.history;
  return pendingClear && hasSignedCandidates(history) && pendingClear.scope === viewScope &&
    pendingClear.sessionId === boundSessionId && pendingClear.clearable === history.clearable &&
    pendingClear.signature === history.clearSignature;
}

function setClearHistoryConfirmation(open: boolean) {
  const history = currentSnapshot?.history;
  pendingClear = open && hasSignedCandidates(history) ? Object.freeze({
    scope: viewScope, sessionId: boundSessionId, clearable: history.clearable, signature: history.clearSignature,
  }) : null;
  el.clearHistoryConfirmRow.hidden = !pendingClear;
  el.btnClearHistory.setAttribute("aria-expanded", String(Boolean(pendingClear)));
  if (!pendingClear) return;
  const { clearable } = pendingClear;
  el.clearHistoryWarning.textContent = viewScope === "all"
    ? `将永久清除 ${clearable} 条未绑定任何会话的已结束任务记录。所有已绑定会话的记录、运行中任务及仍有关联 Worktree 的任务均会保留。此操作无法撤销。`
    : `将永久清除当前会话的 ${clearable} 条历史记录，操作不可恢复。`;
  if (jobFilter !== "all") el.clearHistoryWarning.textContent += "清除范围不受当前筛选限制。";
  el.clearHistoryCancel.focus();
}

function updateClearHistoryButton() {
  // jobs 只包含前 40 条，清理必须校验全量候选集的签名。
  const { clearable, blockedByWorktree, running } = currentSnapshot?.history ?? {};
  const signed = hasSignedCandidates(currentSnapshot?.history);
  if (pendingClear && !clearConfirmationMatches()) setClearHistoryConfirmation(false);
  const hints = [];
  if (viewScope === "all" && clearable === 0) hints.push("没有可清理的未绑定历史记录");
  if (clearable) hints.push(signed ? `可清除 ${clearable} 条` : "清理签名无效，请刷新");
  if (blockedByWorktree) hints.push(`${clearable ? "另有 " : ""}${blockedByWorktree} 条需先在任务详情中清理独立 Worktree`);
  if (running) hints.push(`${running} 条运行中，不能清除`);
  const detail = currentSnapshot?.selectedJob;
  const cleanupHint = detail && terminationError(detail) ? "需人工核实残留 Git 进程" : "正在清理 Worktree…";
  const title = clearingHistory ? "正在清空历史记录…" : scopePending ? "正在加载历史记录…"
    : historyNeedsRefresh ? "历史记录已变化，请刷新任务列表后重新确认"
    : cleanupPending() && clearable ? cleanupHint
    : clearable == null ? "暂无完整历史统计，无法清空" : hints.join("，") || "暂无历史记录";
  el.btnClearHistory.disabled = clearingHistory || sendingWhip || cleanupPending() || scopePending || !signed;
  el.clearHistoryConfirm.disabled = el.btnClearHistory.disabled;
  el.btnClearHistory.title = title;
  el.clearHistoryHint.textContent = title;
  el.clearHistoryHint.hidden = scopePending || (signed && !blockedByWorktree && !running);
}

function historyChanged(next?: HistorySummary) {
  const shown = currentSnapshot?.history;
  return shown?.clearSignature !== next?.clearSignature || shown?.clearable !== next?.clearable ||
    shown?.running !== next?.running || shown?.blockedByWorktree !== next?.blockedByWorktree;
}

// Only a full snapshot can publish a signature alongside its job cards.
function applyAuxiliaryHistory(snap: Snapshot | undefined, generation: number) {
  if (!currentSnapshot || scopePending || !snap || !snapshotMatchesView(snap) || generation < historyGeneration) return;
  historyGeneration = generation;
  if (!historyChanged(snap.history)) return;
  historyNeedsRefresh = true;
  updateClearHistoryButton();
}

function recordUserNavigation() {
  userNavVersion++;
  if (pendingToolInput) pendingToolInput.requestedJobId = null;
  pendingJobFocus = null;
}

function isEditing() {
  const active = document.activeElement as HTMLElement | null;
  return Boolean(active?.isContentEditable || active?.closest("input, textarea, select, [role=textbox]"));
}

function switchView(view: "jobs" | "board", source: "user" | "tool" = "user") {
  const switchedView = view !== activeView;
  if (switchedView) {
    if (source === "user") recordUserNavigation();
    saveDetailScroll();
    setClearHistoryConfirmation(false);
    setBoardClearConfirmation(false, false);
    boardTargetDropdown.close();
    boardTypeDropdown.close();
    resetCleanup();
  }
  activeView = view;
  el.jobsView.hidden = view !== "jobs";
  el.boardView.hidden = view !== "board";
  if (switchedView && view === "board") {
    invalidateDanger();
    syncElapsedTimer();
    renderBoard(currentSnapshot);
  } else if (switchedView && currentSnapshot && !scopePending) {
    syncSettingsUi();
    renderJobsView(currentSnapshot, true);
  }
  for (const [button, active] of [[el.viewJobs, view === "jobs"], [el.viewBoard, view === "board"]] as const) {
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
  const needsSnapshot = view === "board"
    ? Boolean(boundSessionId)
    : switchedView && (activeTab === "prompts" || activeTab === "response");
  if (source === "user" && needsSnapshot && initialized) {
    if (!pendingMutations) {
      void fetchSnapshot(false);
    } else if (view === "jobs") {
      pendingDetailRefresh = true;
    }
  }
}

function renderBoard(snap: Snapshot | null) {
  const board = boundSessionId && snap?.board?.sessionId === boundSessionId ? snap.board : null;
  const { text, alertCount } = summarizeBoardBadge(board);
  const label = `${text}${alertCount ? ` <span class="board-alert-badge" aria-label="有 ${alertCount} 条待处理 question 或 blocker">${alertCount}</span>` : ""}`;
  if (buttonMarkup.get(el.viewBoard) !== label) {
    el.viewBoard.innerHTML = label;
    buttonMarkup.set(el.viewBoard, label);
  }
  // The view switcher stays visible even when the board itself is hidden.
  if (activeView !== "board") return;
  if (el.boardUnbound.hidden !== Boolean(board)) el.boardUnbound.hidden = Boolean(board);
  if (el.boardBound.hidden !== !board) el.boardBound.hidden = !board;
  if (!board) {
    boardTargetDropdown.close();
    boardTypeDropdown.close();
    if (pendingBoardClear) setBoardClearConfirmation(false, false);
    const notice = boundSessionId ? "正在加载当前会话的黑板…" : UNBOUND_BOARD_NOTICE;
    if (el.boardUnbound.textContent !== notice) el.boardUnbound.textContent = notice;
    return;
  }
  if (pendingBoardClear && (pendingBoardClear.sessionId !== board.sessionId || pendingBoardClear.seq !== board.seq)) {
    setBoardClearConfirmation(false, false);
    showToast(el.boardToast, "黑板已有新内容，清空确认已失效", true);
  }

  const targets = new Set(["all", "overseer", ...(snap?.boardAgentNames ?? [])]);
  const selectedTarget = boardTargetDropdown.getValue();
  const missing = !targets.has(selectedTarget);
  const options: DropdownItem[] = Array.from(targets, (value) => ({ value, label: `@${value}` }));
  if (missing) options.push({ value: selectedTarget, label: `@${selectedTarget}`, meta: "当前无对应任务" });
  boardTargetDropdown.setOptions(options);
  const targetTitle = `@${selectedTarget}`;
  if (el.boardTarget.title !== targetTitle) el.boardTarget.title = targetTitle;
  const hint = missing ? `@${selectedTarget} 当前无对应任务，留言仍将定向发送。` : "";
  if (el.boardTargetHint.textContent !== hint) el.boardTargetHint.textContent = hint;
  if (el.boardTargetHint.hidden !== !missing) el.boardTargetHint.hidden = !missing;

  const markdown = markdownEnabled();
  renderBoardPins(board, markdown);
  renderBoardMessages(board, markdown);
}

function syncPinExpansion(button: HTMLButtonElement, expanded: boolean) {
  button.closest(".board-entry")?.querySelector(".board-text")?.classList.toggle("board-pin-collapsed", !expanded);
  button.textContent = expanded ? "收起" : "展开契约";
  button.setAttribute("aria-expanded", String(expanded));
}

function renderBoardPins(board: BoardData, markdown: boolean) {
  const signature = JSON.stringify([board.sessionId, markdown, board.pins]);
  if (signature === renderedPinsSignature) return;
  renderedPinsSignature = signature;

  const focused = document.activeElement;
  const focusedInside = el.boardPins.contains(focused);
  const focusedToggle = focusedInside ? focused?.getAttribute("data-pin-toggle") : null;
  setButtonList(el.boardPins, board.pins.map((pin) => `
    <article class="board-entry">
      <div class="board-entry-head">
        <strong>${escapeHtml(pin.title)}</strong>
        <code class="board-meta">${escapeHtml(pin.key)}</code>
        <span class="board-meta">· ${escapeHtml(pin.updatedBy)}</span>
        <button type="button" class="soft" data-pin-key="${escapeHtml(pin.key)}" aria-label="取消置顶 ${escapeHtml(pin.title)}">取消置顶</button>
      </div>
      <div class="board-text"></div>
      ${shouldCollapsePin(pin.content) ? `<button type="button" class="soft btn-pin-toggle" data-pin-toggle="${escapeHtml(pin.key)}">展开契约</button>` : ""}
    </article>`).join("") || '<p class="empty">暂无置顶契约</p>', "data-pin-key");
  el.boardPins.querySelectorAll<HTMLElement>(".board-text").forEach((node, index) => {
    setCopyableRichText(node, board.pins[index].content, markdown);
  });
  for (const toggle of el.boardPins.querySelectorAll<HTMLButtonElement>("button[data-pin-toggle]")) {
    const key = toggle.dataset.pinToggle!;
    syncPinExpansion(toggle, expandedPinKeys.has(key));
    if (key === focusedToggle && toggle !== focused) toggle.focus({ preventScroll: true });
  }
  if (focusedInside && !el.boardPins.contains(document.activeElement)) el.boardPinsHeading.focus({ preventScroll: true });
  syncBoardActionButtons();
}

function renderBoardMessages(board: BoardData, markdown: boolean) {
  const signature = JSON.stringify([board.sessionId, markdown, board.messages, boardMessageFilter]);
  if (signature === renderedBoardMessagesSignature) return;
  renderedBoardMessagesSignature = signature;

  const messages = board.messages.filter((message) => matchesBoardFilter(message.type, boardMessageFilter));
  el.boardMessages.innerHTML = messages.map((message) => {
    const type = BOARD_TYPES.has(message.type) ? message.type : "note";
    const time = new Date(message.ts);
    return `<article class="board-entry">
      <div class="board-entry-head">
        <span class="badge board-role" title="${escapeHtml(message.from)}">${escapeHtml(message.from)}</span>
        <span class="board-meta">→ @${escapeHtml(message.to)}</span>
        <span class="badge board-type ${type}">${type}</span>
        <time class="board-meta" datetime="${escapeHtml(message.ts)}">${escapeHtml(time.toLocaleString())}</time>
      </div>
      <div class="board-text"></div>
    </article>`;
  }).join("") || `<p class="empty">${board.messages.length ? "当前筛选下暂无留言" : "暂无留言"}</p>`;
  el.boardMessages.querySelectorAll<HTMLElement>(".board-text").forEach((node, index) => {
    setCopyableRichText(node, messages[index].body, markdown);
  });
}

function quotaWindowLabel(minutes: QuotaWindow["windowDurationMins"], fallback: string) {
  if (!minutes) return fallback;
  if (minutes === 10_080) return "周";
  if (minutes < 60) return `${Math.round(minutes)}m`;
  return minutes < 1440 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
}

function renderQuota(quota?: Snapshot["quota"]) {
  const refreshHint = "点击刷新 Codex 剩余额度";
  const isStale = quota?.status === "stale";
  const tooltip: string[] = [];
  const windows = [[quota?.primary, "短期"], [quota?.secondary, "长期"]] as const;
  const parts = windows.flatMap(([window, fallback]) => {
    if (!window || quota?.status === "unknown" || quota?.status === "unsupported") return [];
    const rawRemaining = window.remainingPercent;
    if (typeof rawRemaining !== "number" || !Number.isFinite(rawRemaining)) return [];
    const remainingPercent = Math.max(0, Math.min(100, Math.round(rawRemaining)));
    const rawUsed = window.usedPercent;
    const usedPercent = typeof rawUsed === "number" && Number.isFinite(rawUsed)
      ? Math.max(0, Math.min(100, Math.round(rawUsed)))
      : 100 - remainingPercent;
    const { resetPassed, resetsAt } = window;
    const label = escapeHtml(quotaWindowLabel(window.windowDurationMins, fallback));
    const resetDate = typeof resetsAt === "number" && Number.isFinite(resetsAt) ? new Date(resetsAt * 1000) : null;
    const resetTime = resetDate && !Number.isNaN(resetDate.getTime()) ? resetDate : null;
    tooltip.push(`${quotaWindowLabel(window.windowDurationMins, fallback)} 剩余 ${remainingPercent}% · 已用 ${usedPercent}%` +
      (resetTime ? ` · 本地重置时间 ${resetTime.toLocaleString()}` : "") +
      (resetPassed ? " · 已过重置时间，待刷新" : "") +
      (isStale ? " · 缓存数据" : ""));
    if (resetPassed) return [`<span class="quota-window">${label} 待刷新</span>`];

    const tone = remainingPercent <= 5 ? " critical" : remainingPercent <= 20 ? " low" : "";
    const resetClock = tone === " critical" && resetTime ? ` · ${escapeHtml(resetTime.toTimeString().slice(0, 5))}重置` : "";
    const staleMark = isStale ? " (旧)" : "";
    return [`<span class="quota-window${tone}">${label} ${remainingPercent}%${staleMark}${resetClock}<span class="quota-bar" aria-hidden="true"><span class="quota-fill" style="width:${remainingPercent}%"></span></span></span>`];
  });
  const html = parts.join("") || (quota?.status === "unsupported" ? "额度不可用" : "额度 --");
  if (buttonMarkup.get(el.quotaStrip) !== html) {
    el.quotaStrip.innerHTML = html;
    buttonMarkup.set(el.quotaStrip, html);
  }
  el.quotaStrip.title = [...tooltip, refreshHint].join("\n");
}

function versionLabel(version: string) {
  return version.startsWith("v") ? version : `v${version}`;
}

function renderUpdate(snap: Snapshot | null) {
  const current = versionLabel(snap?.version || APP_VERSION);
  const update = snap?.update;
  const available = update?.availableUpdate;
  const latest = update?.latestVersion ? versionLabel(update.latestVersion) : null;
  let title = `当前 ${current}`;
  if (update?.status === "ahead" && latest) title += ` · 领先公开版 ${latest}`;
  if (update?.status === "up_to_date") title += " · 已是最新";
  if (update?.status === "update_available" && !available && latest) title += ` · 已忽略 ${latest}`;
  if (update?.status === "disabled") title += " · 更新检查已关闭";
  if (update?.status === "unknown") title += " · 暂无更新信息";

  el.versionText.textContent = current;
  el.versionText.title = title;
  el.versionText.hidden = Boolean(available);
  el.btnUpdateOpen.hidden = el.btnUpdateDismiss.hidden = !available;
  if (available) {
    el.btnUpdateOpen.textContent = `↑ 新版 ${versionLabel(available.version)} ↗`;
    el.btnUpdateOpen.title = `${title} · 打开发布页面`;
  }
  if (el.updateLink.value !== available?.releaseUrl) {
    el.updateLink.hidden = true;
    el.updateLink.value = "";
  }
}

function workspaceBadge(workspace?: JobWorkspace) {
  if (!workspace?.label) return "";
  const { kind, label, copyPath, shortPath } = workspace;
  if (kind === "unavailable") return "";
  const prefix = {
    direct: "",
    worktree: "wt · ",
    preparing: "wt 准备中 · ",
    cleaned: "wt(已清理) · ",
  }[kind];
  const cssClass = kind === "direct" || kind === "cleaned" ? " badge-ws" : " badge-wt";
  return `<span class="badge meta${cssClass}" title="${escapeHtml(copyPath || shortPath || label)}">${prefix}${escapeHtml(label)}</span>`;
}

function renderDetailWorkspace(workspace?: JobWorkspace) {
  if (renderedWorkspace?.kind === workspace?.kind &&
      renderedWorkspace?.shortPath === workspace?.shortPath && renderedWorkspace?.copyPath === workspace?.copyPath) return;
  renderedWorkspace = workspace;
  el.detailWorkspace.hidden = !workspace;
  if (!workspace) return;

  const mode = {
    direct: "工作区",
    worktree: "Worktree",
    preparing: "Worktree (准备中)",
    cleaned: "Worktree (已清理)",
    unavailable: "工作区不可用",
  }[workspace.kind];
  el.workspaceMode.textContent = workspace.shortPath ? `${mode} · ` : mode;
  el.workspacePath.textContent = workspace.shortPath || "";
  el.detailWorkspace.disabled = !workspace.copyPath;
  el.detailWorkspace.title = workspace.copyPath ? `${workspace.copyPath}\n点击复制路径` : workspace.shortPath || mode;
}

function showJobsNotice(message: string) {
  if (!el.jobsList.querySelector(".job-item") && el.jobsList.textContent?.trim() === message) return;
  el.jobsList.replaceChildren();
  if (message) {
    const notice = document.createElement("div");
    notice.className = "empty";
    notice.textContent = message;
    el.jobsList.append(notice);
  }
}

function jobSpeedTier(job: JobSummary) {
  const tier = normalizeServiceTier(job.resolvedServiceTier ||
    (job.turnServiceTier !== undefined ? job.turnServiceTier : job.serviceTier));
  return tier && tier !== "default" ? tier : "";
}

function renderCardTime(node: HTMLElement, job: JobSummary) {
  const { duration, title } = turnElapsed(job);
  if (node.textContent !== duration) node.textContent = duration;
  if (node.title !== title) node.title = title;
}

function renderJobCard(job: JobSummary) {
  const { jobId, title, agentName, model, reasoningEffort, sandbox, workspace, whipCount } = job;
  const selected = jobId === selectedJobId;
  const status = safeStatus(job.status);
  const tier = jobSpeedTier(job);
  const speed = tier && serviceTierLabel(tier, model);
  const warn = needsWorktreeCleanupBadge(job);
  const signature = JSON.stringify([
    title, status, agentName, model, reasoningEffort, tier, speed, sandbox, workspace?.kind,
    workspace?.label, workspace?.copyPath || workspace?.shortPath, warn, whipCount, selected,
  ]);
  const cached = jobCards.get(jobId);
  if (cached?.signature === signature) {
    renderCardTime(cached.elapsed, job);
    return cached.node;
  }

  const node = cached?.node ?? document.createElement("button");
  if (!cached) {
    node.type = "button";
    node.className = "job-item";
    node.setAttribute("data-job-id", jobId);
  }
  node.classList.toggle("selected", selected);
  node.setAttribute("aria-current", String(selected));
  const modelLabel = escapeHtml(`${model} · ${reasoningEffort}`);
  node.innerHTML = `
    <div class="job-top">
      <span class="job-title" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
      <span class="badge ${status}">${statusLabel(status)}</span>
    </div>
    <div class="badges">
      <span class="badge board-role" title="${escapeHtml(agentName)}">${escapeHtml(agentName)}</span>
      <span class="badge meta" title="${modelLabel}">${modelLabel}</span>
      ${tier ? `<span class="badge speed" title="service_tier=${escapeHtml(tier)}">${escapeHtml(speed)}</span>` : ""}
      <span class="badge meta" title="${escapeHtml(sandbox)}">${escapeHtml(sandbox)}</span>
      ${workspaceBadge(workspace)}
      ${warn ? '<span class="badge warn-wt" title="独立 Worktree 尚未清理">待清 Worktree</span>' : ""}
      ${whipCount > 0 ? `<span class="badge whip">第 ${escapeHtml(String(whipCount))} 鞭</span>` : ""}
      <span class="badge meta job-elapsed"></span>
    </div>`;
  const elapsed = node.querySelector<HTMLElement>(".job-elapsed")!;
  renderCardTime(elapsed, job);
  jobCards.set(jobId, { node, signature, elapsed });
  return node;
}

function renderJobsList(jobs: JobSummary[]) {
  const list = el.jobsList;
  const ids = new Set(jobs.map(job => job.jobId));
  filterPages.set(jobFilter, ids);
  for (const [id, card] of jobCards) {
    if (ids.has(id)) continue;
    card.node.remove();
    if (![...filterPages.values()].some(page => page.has(id))) jobCards.delete(id);
  }
  if (!jobs.length) {
    showJobsNotice(jobFilter !== "all" ? `暂无「${JOB_FILTER_LABELS[jobFilter]}」任务`
      : viewScope === "all" ? "暂无派活记录。在对话里说「让 Codex Forge 实现这个需求」即可派发。"
      : boundSessionId ? "当前会话暂无派活记录。在对话里说「让 Codex Forge 实现这个需求」即可派发，或切到「全部历史」查看以往任务。"
      : UNBOUND_JOBS_NOTICE);
    return;
  }
  if (list.children[0]?.classList.contains("empty")) list.replaceChildren();
  const focused = document.activeElement;
  jobs.forEach((job, index) => {
    const node = renderJobCard(job);
    const before = list.children[index];
    if (before !== node) list.insertBefore(node, before ?? null);
  });
  // Moving a button with insertBefore can drop keyboard focus.
  if (focused && document.activeElement !== focused && list.contains(focused)) {
    (focused as HTMLElement).focus({ preventScroll: true });
  }
}

function markCancelledResultSeen(sessionId: string | null) {
  const entry = cancelledToolSessions.get(sessionId);
  if (!entry) return;
  entry.pendingResolve = Math.min(entry.count, entry.pendingResolve + 1);
  entry.refreshAfter = settingsRequestGeneration;
}

function settleToolCancellation(sessionId: string | null, generation: number) {
  const entry = cancelledToolSessions.get(sessionId);
  if (!entry || entry.refreshAfter === undefined || generation <= entry.refreshAfter) return;
  entry.count -= entry.pendingResolve;
  entry.pendingResolve = 0;
  entry.refreshAfter = undefined;
  if (entry.count <= 0) cancelledToolSessions.delete(sessionId);
}

function renderSnapshot(snap: Snapshot, settingsGeneration?: number, manualRefresh = false) {
  if (settingsGeneration !== undefined) {
    if (snap.activeSessionId) settleToolCancellation(snap.activeSessionId, settingsGeneration);
    settleToolCancellation(null, settingsGeneration);
    if (settingsGeneration < historyGeneration) {
      historyNeedsRefresh ||= historyChanged(snap.history);
    } else {
      historyGeneration = settingsGeneration;
      historyNeedsRefresh = false;
    }
  }
  if (viewScope === "all" && boundSessionId && !snap.activeSessionId && snap.counts && currentSnapshot?.counts) {
    snap = {
      ...snap,
      counts: { ...snap.counts, session: currentSnapshot.counts.session },
      board: currentSnapshot.board,
      boardAgentNames: currentSnapshot.boardAgentNames,
    };
  }
  currentSnapshot = snap;
  const memories = snap.memoriesPolicy;
  setOptionalText(el.memoriesPolicy, typeof memories?.disabled === "boolean"
    ? `Memories · ${memories.source === "env" ? "环境变量" : "默认"}${memories.disabled ? "禁用" : "启用"}` : "");
  renderQuota(snap.quota);
  renderUpdate(snap);
  if (Array.isArray(snap.models) && snap.models.length > 0) {
    modelPresets = snap.models;
  }
  configServiceTier = snap.configServiceTier === undefined ? null : snap.configServiceTier;
  // The cached view used on a failed session switch carries no new settings.
  if (settingsGeneration === undefined || !applyAuthoritativeSettings(snap.settings, settingsGeneration, true)) {
    if (confirmedSettings) currentSnapshot = { ...snap, settings: confirmedSettings.settings };
    syncSettingsUi();
  }
  sessionDirectory = snap.sessions;
  renderSessionPicker();
  renderBoard(snap);

  el.engineDot.className = "dot";
  if (snap.engine.runningJobs > 0) {
    el.engineDot.classList.add("busy");
    el.engineText.textContent = `施工中 · ${snap.engine.runningJobs}`;
  } else if (snap.engine.state === "starting") {
    el.engineDot.classList.add("busy");
    el.engineText.textContent = "刷新中";
  } else if (snap.engine.state === "error") {
    el.engineDot.classList.add("error");
    el.engineText.textContent = "异常";
  } else {
    if (snap.engine.state === "ready") el.engineDot.classList.add("ready");
    el.engineText.textContent = "待命";
  }

  if (snap.engine.lastError) {
    el.engineError.style.display = "block";
    el.engineError.textContent = snap.engine.lastError;
  } else {
    el.engineError.style.display = "none";
    el.engineError.textContent = "";
  }

  if (!selectedJobId || (snap.selectedJob?.jobId !== selectedJobId && !snap.jobs.some((j) => j.jobId === selectedJobId))) {
    selectedJobId = snap.selectedJob?.jobId ?? null;
  }

  const detail = snap.selectedJob;
  // 手动刷新可能先看到已清理的记录，在途请求仍要展示最终结果。
  if (cleanupState.phase !== "idle" && (!snap.jobs.length || !detail || detail.jobId !== selectedJobId ||
      detail.jobId !== cleanupState.jobId || detail.whipCount !== cleanupState.whipCount ||
      detail.status === "running" || terminationError(detail) ||
      (cleanupState.phase === "confirm" && !detail.canCleanupWorktree && !detail.cleanupBusy))) {
    const expired = cleanupState.phase === "confirm";
    resetCleanup();
    if (expired) showToast(el.markdownStatus, "任务已变化，清理确认已失效", true);
  }
  if (!snap.jobs.length || !detail || detail.jobId !== selectedJobId) {
    if (renderedJobId) resetDetailContent();
    renderedJobId = null;
    renderedJobWhipCount = null;
  } else {
    const switchedJob = renderedJobId !== detail.jobId;
    const whipChanged = !switchedJob && renderedJobWhipCount !== detail.whipCount;
    if (switchedJob) {
      if (renderedJobId) resetDetailContent();
      const draft = whipDraftByJob.get(detail.jobId) || "";
      el.whipToast.textContent = "";
      el.whipNote.value = draft;
      whipBoxOpen = Boolean(draft.trim());
    } else if (whipChanged) {
      // Measure the old content before clearing it. New turns can arrive in a later poll.
      saveDetailScroll();
      resetDetailTabs();
    }
    renderedJobId = detail.jobId;
    renderedJobWhipCount = detail.whipCount;
    // Partial snapshots omit turns. Keep the latest supplied data for this job/round.
    if (detail.prompts) pendingPrompts = detail.prompts;
    if (detail.responses) pendingResponses = detail.responses;
    queueJobDiff(detail, manualRefresh);

    if (whipChanged && activeView === "jobs" &&
        ((activeTab === "prompts" && !detail.prompts) || (activeTab === "response" && !detail.responses))) {
      pendingDetailRefresh = true;
      if (initialized && !pendingMutations) void fetchSnapshot(false);
    }
  }
  if (activeView === "jobs") renderJobsView(snap);
}

function renderJobsView(snap: Snapshot, restoreScroll = false) {
  const runningCount = viewScope === "session" && boundSessionId
    ? snap.sessions.find((session) => session.sessionId === boundSessionId)?.runningCount
    : undefined;
  let summary = viewScope === "all"
    ? `全部历史 ${snap.counts?.all ?? snap.jobs.length}`
    : `当前会话 ${snap.counts?.session ?? snap.jobs.length}` + (runningCount == null ? "" : ` · 施工中 ${runningCount}`);
  if (validCount(snap.filteredTotal) && snap.filteredTotal > snap.jobs.length) {
    summary += ` · 显示 ${snap.jobs.length}/${snap.filteredTotal}`;
  }
  if (el.jobsSummary.textContent !== summary) el.jobsSummary.textContent = summary;
  syncCleanupUi();
  updateScopeUi(snap.counts);
  updateJobFilters(snap);
  renderJobsList(snap.jobs);

  const detail = snap.selectedJob;
  syncElapsedTimer(snap);
  if (!detail || detail.jobId !== renderedJobId) {
    el.detailCard.style.display = "none";
    return;
  }
  syncDetailActionButtons();
  const detailStatus = safeStatus(detail.status);
  el.detailCard.style.display = "flex";
  if (el.detailTitle.textContent !== detail.title) el.detailTitle.textContent = detail.title;
  if (el.detailTitle.title !== detail.title) el.detailTitle.title = detail.title;
  if (el.detailAgent.textContent !== detail.agentName) el.detailAgent.textContent = detail.agentName;
  renderDetailStatus(detail);
  renderSignals(detail);
  el.detailThread.textContent = detail.threadId ? detail.threadId.slice(0, 14) : detail.jobId;
  el.detailThread.title = detail.threadId || detail.jobId;
  renderDetailWorkspace(detail.workspace);

  flushActiveDetail(restoreScroll);

  el.btnAbortJob.style.display = detailStatus === "running" ? "inline-block" : "none";
  el.btnDeleteJob.style.display = canDeleteJob(detail) ? "inline-block" : "none";
  whipBoxAvailable = Boolean(canSendMessage && detail.threadId && detail.workspace?.kind !== "cleaned");
  syncWhipBoxUi();
}

function setOptionalText(node: HTMLElement, value: string, title?: string) {
  if (node.textContent !== value) node.textContent = value;
  if (title !== undefined && node.title !== title) node.title = title;
  if (node.hidden !== !value) node.hidden = !value;
}

function renderDetailStatus(detail: JobDetail) {
  const tier = jobSpeedTier(detail);
  const tierPart = tier ? ` · ${serviceTierLabel(tier, detail.model)}` : "";
  const { duration, title } = turnElapsed(detail);
  const status = ` · ${statusLabel(safeStatus(detail.status))} · ${duration}${tierPart}`;
  if (el.detailStatus.textContent !== status) el.detailStatus.textContent = status;
  const meta = detail.agentName + status + (title ? "\n" + title : "");
  if (el.detailMeta.title !== meta) el.detailMeta.title = meta;
}

function renderSignals(detail?: JobDetail) {
  const { status, phase, reroutedModel: route, compactionCount: compact, errorDiagnostics } = detail ?? {};
  const active = status === "running" && phase && phase !== "terminal" && Object.hasOwn(PHASE_LABELS, phase)
    ? phase : "";
  setOptionalText(el.detailPhase, active, active ? PHASE_LABELS[active] : "");
  setOptionalText(el.detailTokens, formatTokenUsage(detail?.tokenUsage));
  setOptionalText(el.detailReroute, route ? `模型改道${route.toModel ? " → " + route.toModel : ""}` : "",
    route ? [route.fromModel, route.toModel, route.reason].filter(Boolean).join(" · ") : "");
  setOptionalText(el.detailCompactions, validCount(compact) && compact > 0 ? `上下文压缩 ×${compact}` : "");
  const hideSignals = !active && el.detailTokens.hidden && !route && el.detailCompactions.hidden;
  if (el.detailSignals.hidden !== hideSignals) el.detailSignals.hidden = hideSignals;

  const diagnostics = (status === "failed" || status === "aborted") && nonBlank(errorDiagnostics) ? errorDiagnostics : "";
  if (el.diagnosticsText.textContent !== diagnostics) {
    el.diagnostics.open = false;
    el.diagnosticsText.textContent = diagnostics;
  }
  if (el.diagnostics.hidden !== !diagnostics) el.diagnostics.hidden = !diagnostics;
}

// One clock for every visible running card, the detail header and the event idle time.
function tickElapsed() {
  if (activeView !== "jobs" || scopePending || !currentSnapshot) return;
  for (const job of currentSnapshot.jobs) {
    const card = jobCards.get(job.jobId);
    if (card && job.status === "running") renderCardTime(card.elapsed, job);
  }
  const detail = currentSnapshot.selectedJob;
  if (detail?.jobId !== renderedJobId || detail.status !== "running") return;
  renderDetailStatus(detail);
  if (idleReference) el.eventsIdle.textContent = `距上次事件 ${formatIdleElapsed(idleReference)}`;
}

function syncElapsedTimer(snap?: Snapshot) {
  const detail = snap?.selectedJob;
  const running = detail?.status === "running" && detail.jobId === renderedJobId;
  idleReference = running ? detail.turnStartedAt || detail.startedAt : "";
  if (running) {
    // A coalesced command may be newer than the last row.
    let latest = Date.parse(idleReference);
    for (const event of detail.events) {
      const time = Date.parse(event.ts);
      if (time > latest) {
        latest = time;
        idleReference = event.ts;
      }
    }
    const preview = detail.livePreview;
    if (preview && Date.parse(preview.ts) > latest) idleReference = preview.ts;
  }
  setOptionalText(el.eventsIdle, idleReference ? `距上次事件 ${formatIdleElapsed(idleReference)}` : "");
  if (running || snap?.jobs.some(job => job.status === "running")) {
    if (elapsedTimer === null) elapsedTimer = window.setInterval(tickElapsed, 1000);
  } else if (elapsedTimer !== null) {
    window.clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
}

function renderEvents() {
  const detail = currentSnapshot?.selectedJob;
  if (!detail || detail.jobId !== renderedJobId || activeView !== "jobs" || activeTab !== "events") return;
  const { events: currentJobEvents, eventCount, droppedEventCount: dropped } = detail;
  const preview = detail.status === "running" ? detail.livePreview : undefined;
  // Include every visible field, not just the tail cursor: concurrent cmd items can finish out of order.
  const rows = JSON.stringify([renderedJobId, eventFilter, currentJobEvents.length,
    currentJobEvents.map(({ seq, ts, type, text }) => [seq, ts, type, text])]);
  const stream = JSON.stringify([eventCount, dropped, preview?.type, preview?.ts, preview?.text]);
  const previous = renderedEventsSignature;
  if (previous?.rows === rows && previous.stream === stream) return;
  renderedEventsSignature = { rows, stream };
  const notices = [];
  if (eventCount > currentJobEvents.length) {
    notices.push(`仅显示最近 ${currentJobEvents.length} 条事件（当前已保存 ${eventCount} 条）`);
  }
  if (validCount(dropped) && dropped > 0) notices.push(`已丢弃 ${dropped} 条早期事件`);
  setOptionalText(el.eventsNotice, notices.join(" · "));
  const live = preview && (preview.type === "delta" || preview.type === "think") && nonBlank(preview.text);
  el.livePreview.hidden = !live;
  el.liveLabel.textContent = live ? preview.type === "think" ? "思考中" : "回复中" : "";
  const text = live ? preview.text : "";
  if (el.liveText.textContent !== text) {
    const follow = el.liveText.scrollHeight - el.liveText.scrollTop - el.liveText.clientHeight < 20;
    el.liveText.textContent = text;
    if (follow) el.liveText.scrollTop = el.liveText.scrollHeight;
  }
  if (previous?.rows === rows) return;

  const node = el.tabEvents;
  const nearBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 40;
  const events = currentJobEvents.filter((ev) => matchesEventFilter(ev.type, eventFilter));
  const empty = currentJobEvents.length ? "当前筛选条件下暂无匹配事件" : "等待实时事件流...";
  node.innerHTML = events.map((ev) =>
    `<div class="event-line"><span class="event-time">${escapeHtml(fmtTime(ev.ts))}</span><span class="event-type">${escapeHtml(ev.type)}</span><span class="event-msg">${escapeHtml(ev.text)}</span></div>`
  ).join("") || `<div style="color:var(--ink-3)">${empty}</div>`;
  if (nearBottom) node.scrollTop = node.scrollHeight;
}

function queueJobDiff(detail: JobDetail, manualRefresh = false) {
  // Track live vs persisted versions even when the diff is hidden.
  diffState = nextDiffState(diffState, detail, { manualRefresh });
  if (!diffState.live || detail.isLiveWorktreeDiff) pendingDiffDetail = detail;
}

function renderGitSummary(detail: JobDetail) {
  const summary = detail.gitSummary;
  const base = detail.worktreeBase || summary?.baseCommit;
  const subdir = detail.worktreeSubdir || detail.workspace?.subdir;
  const info = [];
  if (nonBlank(base)) info.push(`基线 ${base.slice(0, 12)}`);
  if (nonBlank(summary?.currentHead) && summary.currentHead !== base) info.push(`HEAD ${summary.currentHead.slice(0, 12)}`);
  if (nonBlank(subdir)) info.push(`子目录 ${subdir}`);
  if (detail.originRepoDirty) info.push("原仓库有未提交改动");
  if (summary) {
    if (summary.snapshotStatus === "skipped_read_only") info.push("只读任务，已跳过 Git 快照");
    else if (summary.snapshotStatus === "unavailable") info.push("Git 快照不可用");
    else {
      if (validCount(summary.trackedChanged)) {
        info.push(`已跟踪改动 ${summary.trackedChanged}`);
      }
      if (summary.snapshotStatus === "partial") info.push("快照不完整");
      if (summary.filesTruncated) info.push("文件列表已截断");
    }
  }
  setOptionalText(el.gitSummary, info.join(" · "), nonBlank(base) ? base : "");
  const untracked = summary?.untracked;
  let notice = "";
  if (validCount(untracked) && untracked > 0) {
    const paths = Array.isArray(summary?.untrackedPreview) ? summary.untrackedPreview.filter(nonBlank).slice(0, 10) : [];
    notice = [`未跟踪文件 ${untracked} 个（不含在 Diff 中）`, ...paths].join("\n");
  }
  setOptionalText(el.gitUntracked, notice);
}

function renderJobDiff(detail: JobDetail) {
  renderGitSummary(detail);
  const files = detail.changedFiles ?? [];
  if (files.length !== renderedFiles.length || files.some((file, index) => {
    const prev = renderedFiles[index];
    return file.status !== prev.status || file.path !== prev.path || file.fileUri !== prev.fileUri;
  })) {
    const filesHtml = files.map((f) => {
      const uri = typeof f.fileUri === "string" && f.fileUri.startsWith("file:") ? f.fileUri : "";
      const title = `${f.path}\n${uri ? "点击打开文件" : "路径不可用"}`;
      return `<button type="button" class="file-pill ${fileStatusClass(f.status)}" data-uri="${escapeHtml(uri)}" title="${escapeHtml(title)}"${uri ? "" : " disabled"}>${escapeHtml(f.status)} ${escapeHtml(f.path)}</button>`;
    }).join("");
    setButtonList(el.diffFiles, filesHtml, "data-uri");
    renderedFiles = files;
  }
  const prefix = detail.isLiveWorktreeDiff ? `${LIVE_DIFF_HEADER}\n` : "";
  const { diffText: text, diffStat: stat } = detail;
  const diff = text || stat;
  el.diffNotice.hidden = !(detail.gitSummary?.diffTruncated || diff?.startsWith(DIFF_TRUNCATION_PREFIX) ||
    diff?.includes(`\n${DIFF_TRUNCATION_PREFIX}`));
  if (renderedDiff?.prefix === prefix && renderedDiff.text === text && renderedDiff.stat === stat) return;
  renderedDiff = { prefix, text, stat };
  diffScrollTop = el.diffContent.scrollTop;
  diffScrollLeft = el.diffContent.scrollLeft;
  const collapsed = new Set<string>();
  for (const file of el.diffContent.querySelectorAll("details")) {
    const key = file.querySelector("summary")?.getAttribute("title");
    if (key && file.open === false) collapsed.add(key);
  }
  el.diffContent.innerHTML = diff
    ? `<div class="diff-lines">${renderDiff(prefix + diff)}</div>`
    : '<div class="diff-empty">暂无可展示的 Git Diff</div>';
  if (collapsed.size) {
    for (const file of el.diffContent.querySelectorAll("details")) {
      if (collapsed.has(file.querySelector("summary")?.getAttribute("title") ?? "")) file.open = false;
    }
  }
  el.diffContent.scrollTo(diffScrollLeft, diffScrollTop);
}

function resetDetailContent() {
  syncElapsedTimer();
  renderedWorkspace = undefined;
  el.detailWorkspace.hidden = true;
  whipBoxOpen = false;
  whipBoxAvailable = false;
  syncWhipBoxUi();
  promptScrollTop = responseScrollTop = 0;
  wasFollowingStream = false;
  resetDetailTabs();
}

function resetDetailTabs() {
  renderedEventsSignature = null;
  el.eventsNotice.hidden = el.livePreview.hidden = true;
  el.diagnostics.open = false;
  renderSignals();
  el.liveText.textContent = "";
  diffState = null;
  pendingDiffDetail = null;
  pendingPrompts = pendingResponses = null;
  renderedPrompts = renderedResponses = renderedDiff = null;
  renderedFiles = [];
  setButtonList(el.diffFiles, "", "data-uri");
  el.diffNotice.hidden = true;
  setOptionalText(el.gitSummary, "", "");
  setOptionalText(el.gitUntracked, "");
  diffScrollTop = diffScrollLeft = 0;
  for (const node of [el.tabEvents, el.tabPrompts, el.tabResponse, el.diffContent]) {
    node.replaceChildren();
    node.scrollTop = 0;
  }
  el.diffContent.scrollLeft = 0;
}

function formatImageSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function appendPromptImages(entry: HTMLElement, images: JobPrompt["images"]) {
  if (!Array.isArray(images) || !images.length) return;
  const strip = document.createElement("div");
  strip.className = "prompt-images";
  strip.setAttribute("role", "group");
  strip.setAttribute("aria-label", "图片附件");
  for (const image of images) {
    if (typeof image?.name !== "string" || !image.name || !Number.isSafeInteger(image.sizeBytes) || image.sizeBytes <= 0) continue;
    const chip = document.createElement("span");
    chip.className = "prompt-image-chip";
    const name = document.createElement("span");
    name.className = "prompt-image-name";
    name.textContent = name.title = image.name;
    const size = document.createElement("span");
    size.textContent = formatImageSize(image.sizeBytes);
    chip.append(name, size);
    if (image.detail && ["auto", "low", "high", "original"].includes(image.detail)) {
      const badge = document.createElement("span");
      badge.className = "prompt-image-detail";
      badge.textContent = image.detail;
      chip.append(badge);
    }
    strip.append(chip);
  }
  if (strip.children.length) entry.append(strip);
}

function renderTurnList(tab: "prompts" | "response", turns: JobResponse[]) {
  const response = tab === "response";
  const node = response ? el.tabResponse : el.tabPrompts;
  const previous = response ? renderedResponses : renderedPrompts;
  const markdown = markdownEnabled();
  if (previous?.markdown === markdown && previous.turns.length === turns.length && turns.every((turn, index) => {
    const prev = previous.turns[index];
    return turn.whipCount === prev.whipCount && turn.text === prev.text && turn.ts === prev.ts &&
      turn.status === prev.status && turn.error === prev.error &&
      (response || JSON.stringify(turn.images) === JSON.stringify(prev.images));
  })) return;

  const scrollTop = previous?.turns.length ? node.scrollTop : response ? responseScrollTop : promptScrollTop;
  const latest = turns.at(-1);
  const previousLatest = previous?.turns.at(-1);
  const followStream = response && latest?.status === "running" && (previousLatest
    ? Boolean(latest.text) && (latest.whipCount !== previousLatest.whipCount || latest.text !== previousLatest.text) &&
      node.scrollHeight - scrollTop - node.clientHeight < 40
    : wasFollowingStream);
  const content = document.createDocumentFragment();
  if (!turns.length) {
    const hint = document.createElement("p");
    hint.className = "empty";
    hint.textContent = response ? "（Codex 尚未返回回复）" : "（该历史任务早于派活指令记录功能，暂无已保存的派活内容）";
    content.append(hint);
  }
  for (const turn of turns) {
    const entry = document.createElement("article");
    entry.className = "prompt-entry";
    const header = document.createElement("header");
    header.className = "prompt-header";
    const label = document.createElement("strong");
    label.textContent = turn.whipCount === 0
      ? (response ? "初始回复" : "初始派活")
      : `第 ${turn.whipCount} 鞭${response ? "回复" : "返工"}`;
    header.append(label);
    const { status } = turn;
    if (status === "running" || status === "failed" || status === "aborted") {
      const badge = document.createElement("span");
      badge.className = `badge ${status}`;
      badge.textContent = statusLabel(status);
      header.append(badge);
    }
    const time = document.createElement("time");
    time.dateTime = turn.ts;
    time.textContent = new Date(turn.ts).toLocaleString();
    const copy = createCopyButton("btn-copy-inline");
    copy.dataset.copyTurn = "";
    copy.setAttribute("aria-label", `复制${label.textContent}`);
    turnCopyText.set(copy, turn.text);
    header.append(time, copy);
    entry.append(header);
    if (!response) appendPromptImages(entry, turn.images);
    if (turn.error) {
      const error = document.createElement("div");
      error.className = "response-error";
      error.textContent = `错误：${turn.error}`;
      entry.append(error);
    }
    const body = document.createElement("div");
    body.className = "prompt-text";
    setCopyableRichText(body, turn.text, markdown);
    entry.append(body);
    content.append(entry);
  }
  node.replaceChildren(content);
  node.scrollTop = followStream ? node.scrollHeight : scrollTop;
  const state = { turns, markdown };
  if (response) {
    renderedResponses = state;
    if (latest) wasFollowingStream = false;
  } else {
    renderedPrompts = state;
  }
}

function saveDetailScroll() {
  if (activeView !== "jobs" || !renderedJobId) return;
  if (activeTab === "response" && renderedResponses?.turns.length) {
    responseScrollTop = el.tabResponse.scrollTop;
    wasFollowingStream = el.tabResponse.scrollHeight - responseScrollTop - el.tabResponse.clientHeight < 40;
  }
  if (activeTab === "prompts" && renderedPrompts?.turns.length) promptScrollTop = el.tabPrompts.scrollTop;
  if (activeTab === "diff") {
    diffScrollTop = el.diffContent.scrollTop;
    diffScrollLeft = el.diffContent.scrollLeft;
  }
}

function flushActiveDetail(restoreScroll = false) {
  if (activeView !== "jobs" || !renderedJobId) return;
  // Restore before measuring the old content for stream auto-follow.
  if (activeTab === "diff") {
    if (restoreScroll) el.diffContent.scrollTo(diffScrollLeft, diffScrollTop);
    if (pendingDiffDetail) renderJobDiff(pendingDiffDetail);
    pendingDiffDetail = null;
  } else if (activeTab === "response") {
    if (restoreScroll && renderedResponses) el.tabResponse.scrollTop = responseScrollTop;
    const turns = pendingResponses ?? renderedResponses?.turns;
    if (turns) renderTurnList("response", turns);
    pendingResponses = null;
  } else if (activeTab === "prompts") {
    if (restoreScroll && renderedPrompts) el.tabPrompts.scrollTop = promptScrollTop;
    const turns = pendingPrompts ?? renderedPrompts?.turns;
    if (turns) renderTurnList("prompts", turns);
    pendingPrompts = null;
  } else {
    renderEvents();
  }
}

function updateActiveTab(next: DetailTab = activeTab) {
  const changed = next !== activeTab;
  if (changed) saveDetailScroll();
  activeTab = next;
  document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((b) => {
    const active = b.dataset.tab === activeTab;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", String(active));
  });
  el.eventsToolbar.hidden = activeTab !== "events";
  el.tabEvents.style.display = activeTab === "events" ? "block" : "none";
  el.tabResponse.hidden = activeTab !== "response";
  el.tabPrompts.hidden = activeTab !== "prompts";
  el.tabDiff.hidden = activeTab !== "diff";
  el.btnRefreshDiff.hidden = el.tabDiff.hidden;
  el.detailMarkdown.hidden = el.tabResponse.hidden && el.tabPrompts.hidden;
  flushActiveDetail(changed);
}

function scheduleNextPoll(ms: number) {
  if (pollTimer !== null) window.clearTimeout(pollTimer);
  pollTimer = window.setTimeout(() => {
    pollTimer = null;
    if (!pendingMutations) void fetchSnapshot(false);
  }, ms);
}

function beginViewRequest(): number {
  if (pollTimer !== null) window.clearTimeout(pollTimer);
  pollTimer = null;
  return ++viewSeq;
}

type SnapshotResult = {
  isError?: boolean;
  structuredContent?: Snapshot & { cleanup?: CleanupResult };
  content?: Array<{ text?: string }>;
};

function snapshotMatchesView(snap: Snapshot) {
  if (snap.scope !== viewScope) return false;
  if (snap.activeSessionId && snap.activeSessionId !== boundSessionId) return false;
  if (viewScope === "session" && (snap.activeSessionId ?? null) !== boundSessionId) return false;
  return !snap.board || snap.board.sessionId === boundSessionId;
}

function applySnapshot(seq: number, settingsGeneration: number, snap?: Snapshot, focus: JobFocus | null = null, manualRefresh = false) {
  if (seq !== viewSeq || !snap || !snapshotMatchesView(snap) || (snap.filter ?? "all") !== jobFilter) return;
  // Only a snapshot requested for this focus can resolve it. An empty unbound
  // poll may precede the host metadata and must not consume the retry.
  if (focus && (boundSessionId || viewScope === "all")) {
    const detailId = snap.selectedJob?.jobId ?? null;
    if (detailId !== renderedJobId && document.activeElement === el.whipNote) {
      pendingJobFocus = null;
      return;
    }
    selectedJobId = detailId;
    const missing = detailId !== focus.jobId && !snap.jobs.some(job => job.jobId === focus.jobId);
    pendingJobFocus = missing && !focus.retried ? { jobId: focus.jobId, retried: true } : null;
  }
  scopePending = false;
  setFilterPending(false);
  renderSnapshot(snap, settingsGeneration, manualRefresh);
  if (focus && focus.jobId === renderedJobId && activeView === "jobs" && !isEditing()) {
    // A requested job may be outside the 40-card window or the list may be collapsed.
    const target = (!jobsCollapsed && filterPages.get(jobFilter)?.has(focus.jobId) &&
      jobCards.get(focus.jobId)?.node) || el.detailTitle;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest" });
  }
}

function resetScopeView() {
  invalidateDanger();
  jobFilter = "all";
  syncJobFilter(jobFilter);
  updateJobFilters();
  setFilterPending(false);
  filterPages.clear();
  jobCards.clear();
  scopePending = true;
  setClearHistoryConfirmation(false);
  resetCleanup();
  pendingDetailRefresh = false;
  selectedJobId = null;
  renderedJobId = null;
  renderedJobWhipCount = null;
  resetDetailContent();
  el.detailCard.style.display = "none";
  el.jobsSummary.textContent = viewScope === "all" ? "全部历史" : boundSessionId ? "当前会话" : "当前会话 0";
  const notice = viewScope === "session" && !boundSessionId ? UNBOUND_JOBS_NOTICE : "";
  showJobsNotice(notice);
  updateScopeUi();
}

function setHostSessionId(sessionId: string) {
  hostSessionEpoch++;
  invalidateDanger();
  if (hostSessionId === sessionId) return;
  pendingBoardRequestId = null;
  resetCleanup();
  hostSessionId = sessionId;
  syncWhipBoxUi();
}

function resetSessionBinding(sessionId: string | null, jobId: string | null = null, scope: ViewScope = "session") {
  beginViewRequest();
  boundSessionId = sessionId;
  currentSnapshot = null;
  viewScope = scope;
  resetScopeView();
  selectedJobId = jobId;
  eventFilter = "all";
  boardMessageFilter = "all";
  syncEventFilter(eventFilter);
  syncBoardFilter(boardMessageFilter);
  updateActiveTab("events");
  el.whipNote.value = "";
  el.whipToast.textContent = "";
  boardMutation = null;
  pendingBoardRequestId = null;
  el.boardComposer.removeAttribute("aria-busy");
  el.boardBody.value = "";
  boardTypeDropdown.close();
  boardTypeDropdown.setValue("note");
  boardTargetDropdown.close();
  boardTargetDropdown.setValue("all");
  el.boardTargetHint.hidden = true;
  el.boardTargetHint.textContent = "";
  pendingBoardClear = null;
  el.boardConfirmRow.hidden = true;
  el.boardClear.setAttribute("aria-expanded", "false");
  el.boardToast.textContent = "";
  syncBoardActionButtons();
  setButtonList(el.boardPins, "", "data-pin-key");
  el.boardMessages.replaceChildren();
  expandedPinKeys.clear();
  renderedPinsSignature = null;
  renderedBoardMessagesSignature = null;
  renderSessionPicker();
  renderBoard(null);
}

function setJobSelection(jobId: string, jobSessionId?: string) {
  if (viewScope === "all" && jobSessionId && jobSessionId !== boundSessionId) {
    resetSessionBinding(jobSessionId, jobId, "all");
  } else if (jobId !== selectedJobId) {
    selectedJobId = jobId;
    resetCleanup();
    renderedJobId = null;
    renderedJobWhipCount = null;
    resetDetailContent();
    el.detailCard.style.display = "none";
  }
}

async function mutateSnapshot(
  name: string,
  args: Record<string, unknown>,
  onResult?: (res: SnapshotResult, current: boolean, settingsGeneration: number) => void | "skipSnapshot"
) {
  const seq = beginViewRequest();
  const settingsGeneration = ++settingsRequestGeneration;
  pendingMutations += 1;
  try {
    const res = await app.callServerTool({ name, arguments: args }) as SnapshotResult;
    if (onResult?.(res, seq === viewSeq, settingsGeneration) !== "skipSnapshot") {
      const snap = res.structuredContent;
      if (seq === viewSeq && snap && snapshotMatchesView(snap) && (snap.filter ?? "all") !== jobFilter) {
        // Mutations return an unfiltered page. Accept their receipts, but only a
        // fresh app_get_snapshot can supply the selected filter's first 40 jobs.
        if (snap.settings) applyAuthoritativeSettings(snap.settings, settingsGeneration);
        applyAuxiliaryHistory(snap, settingsGeneration);
        void fetchSnapshot(false);
      } else {
        applySnapshot(seq, settingsGeneration, snap);
      }
    }
    return res;
  } finally {
    pendingMutations -= 1;
    if (!pendingMutations && fetchingSeq !== viewSeq) {
      const nextMs = pendingDetailRefresh || seq !== viewSeq ? 0 : 1500;
      pendingDetailRefresh = false;
      scheduleNextPoll(nextMs);
    }
  }
}

function diffRefreshKey(detail: JobDetail) {
  return JSON.stringify([detail.jobId, detail.sessionId, detail.whipCount]);
}

function applyLateDiff(key: string, snap?: Snapshot) {
  if (!snap || !snapshotMatchesView(snap) || (snap.filter ?? "all") !== jobFilter) return;
  const live = snap.selectedJob;
  const current = currentSnapshot?.selectedJob;
  if (!live?.isLiveWorktreeDiff || !current || current.jobId !== renderedJobId ||
      current.workspace?.kind === "cleaned" || diffRefreshKey(live) !== key || diffRefreshKey(current) !== key) return;
  queueJobDiff(live);
  if (activeTab === "diff") flushActiveDetail();
}

async function fetchSnapshot(refreshGit = false) {
  let refreshKey: string | null = null;
  if (refreshGit) {
    const detail = currentSnapshot?.selectedJob;
    if (!detail || detail.jobId !== renderedJobId) return;
    refreshKey = diffRefreshKey(detail);
    if (inFlightDiffRefreshes.has(refreshKey)) return;
    inFlightDiffRefreshes.add(refreshKey);
  }
  const reqSeq = beginViewRequest();
  const settingsGeneration = ++settingsRequestGeneration;
  const requestHostEpoch = hostSessionEpoch;
  pendingDetailRefresh = false;
  fetchingSeq = reqSeq;
  const focus = pendingJobFocus;
  const jobId = focus?.jobId ?? selectedJobId;
  let nextMs = 4500;
  try {
    const res = (await app.callServerTool({
      name: "app_get_snapshot",
      arguments: {
        ...scopeArgs(),
        filter: jobFilter,
        ...(jobId ? { job_id: jobId } : {}),
        ...(refreshKey ? { refresh_git: true } : {}),
        ...(activeView === "jobs" && activeTab === "prompts" ? { include_prompts: true } : {}),
        ...(activeView === "jobs" && activeTab === "response" ? { include_responses: true } : {}),
      },
    })) as SnapshotResult;

    // A newer view request can supersede the snapshot while Git is still running.
    if (reqSeq !== viewSeq || focus !== pendingJobFocus) {
      if (refreshKey && !res?.isError) applyLateDiff(refreshKey, res?.structuredContent);
      return;
    }

    if (res?.isError || !res?.structuredContent) {
      if (pendingManualSessionRollback && pendingManualSessionRollback.targetSessionId === boundSessionId) {
        const rollback = pendingManualSessionRollback;
        pendingManualSessionRollback = null;
        resetSessionBinding(rollback.prevSessionId, rollback.prevSnapshot?.selectedJob?.jobId ?? null, rollback.prevScope);
        el.boardBody.value = rollback.prevBoardBody;
        boardTargetDropdown.setValue(rollback.prevBoardTarget);
        boardTypeDropdown.setValue(rollback.prevBoardType);
        if (rollback.prevSnapshot) {
          scopePending = false;
          jobFilter = rollback.prevSnapshot.filter ?? "all";
          syncJobFilter(jobFilter);
          renderSnapshot(rollback.prevSnapshot);
        }
        if (rollback.prevBoardRequest?.key === boardDraftKey()) pendingBoardRequestId = rollback.prevBoardRequest;
        showToast(
          activeView === "board" ? el.boardToast : el.markdownStatus,
          res?.content?.[0]?.text || "无法切换到该会话，已恢复原绑定",
          true
        );
        return;
      }
      if (currentSnapshot) currentSnapshot = { ...currentSnapshot, board: null, boardAgentNames: [] };
      renderBoard(null);
      el.engineDot.className = "dot error";
      el.engineText.textContent = "拉取失败";
      return;
    }

    pendingManualSessionRollback = null;
    const snap = res.structuredContent;
    if (refreshKey && snap.selectedJob?.isLiveWorktreeDiff && diffRefreshKey(snap.selectedJob) !== refreshKey) {
      // The server fell back to another job or a new whip started during collection.
      void fetchSnapshot(false);
      return;
    }
    // An unbound request can resolve to a session when the host supplies conversation metadata.
    const requestedSession = pendingToolInput?.requestedSessionId;
    const confirmedSession = requestedSession === snap.activeSessionId && pendingToolInput?.ambiguousErrorSession === requestedSession;
    if (!boundSessionId && snap.activeSessionId && (!requestedSession || confirmedSession)) {
      if (requestHostEpoch === hostSessionEpoch) setHostSessionId(snap.activeSessionId);
      resetSessionBinding(snap.activeSessionId, selectedJobId, viewScope);
      void fetchSnapshot(false);
      return;
    }
    applySnapshot(reqSeq, settingsGeneration, snap, focus, refreshGit);
    nextMs = snap.engine.runningJobs > 0 || (activeView === "board" && boundSessionId) ? 1500 : 4500;
  } catch {
    if (reqSeq !== viewSeq) return;
    el.engineDot.className = "dot error";
    el.engineText.textContent = "连接断开";
  } finally {
    if (refreshKey) inFlightDiffRefreshes.delete(refreshKey);
    if (fetchingSeq === reqSeq) fetchingSeq = 0;
    if (reqSeq === viewSeq) {
      if (el.jobsList.inert && currentSnapshot && snapshotMatchesView(currentSnapshot)) {
        // A rejected filter request must never leave an old page under a new label.
        jobFilter = currentSnapshot.filter ?? "all";
        scopePending = false;
        setFilterPending(false);
        syncJobFilter(jobFilter);
        if (activeView === "jobs") renderJobsView(currentSnapshot);
        showToast(el.markdownStatus, "筛选失败，已恢复原任务列表", true);
      }
      // A failed retry also consumes the single retry budget.
      if (focus?.retried && pendingJobFocus === focus) pendingJobFocus = null;
      scheduleNextPoll(nextMs);
    } else {
      resumePollingIfIdle();
    }
  }
}

function syncBoardActionButtons() {
  const busy = boardMutation !== null;
  el.boardPost.disabled = busy;
  el.boardClear.disabled = busy;
  el.boardConfirm.disabled = busy;
  el.boardPins.querySelectorAll<HTMLButtonElement>("button[data-pin-key]").forEach((btn) => {
    btn.disabled = busy;
  });
}

async function changeBoard(name: string, args: Record<string, string>, onSuccess?: () => void, successText = "黑板已更新") {
  const sessionId = boundSessionId;
  if (!sessionId || boardMutation) return;
  const mutation = Symbol();
  boardMutation = mutation;
  el.boardComposer.setAttribute("aria-busy", "true");
  syncBoardActionButtons();
  try {
    await mutateSnapshot(name, { ...args, session_id: sessionId }, (result) => {
      if (boardMutation !== mutation) return;
      if (result.isError) {
        showToast(el.boardToast, result.content?.[0]?.text || "黑板操作失败", true);
      } else {
        onSuccess?.();
        showToast(el.boardToast, successText);
      }
    });
  } catch (error) {
    if (boardMutation === mutation) showToast(el.boardToast, String(error), true);
  } finally {
    if (boardMutation === mutation) {
      boardMutation = null;
      el.boardComposer.removeAttribute("aria-busy");
      syncBoardActionButtons();
      if (!pendingMutations) void fetchSnapshot(false);
    }
  }
}

function setBoardClearConfirmation(open: boolean, focusControl = true) {
  if (open) {
    const board = currentSnapshot?.board;
    if (!boundSessionId || !board || board.sessionId !== boundSessionId || boardMutation) return;
    pendingBoardClear = { sessionId: boundSessionId, seq: board.seq };
  } else {
    pendingBoardClear = null;
  }
  el.boardConfirmRow.hidden = !open;
  el.boardClear.setAttribute("aria-expanded", String(open));
  if (focusControl) (open ? el.boardCancel : el.boardClear).focus();
}

el.viewJobs.addEventListener("click", () => switchView("jobs"));
el.viewBoard.addEventListener("click", () => switchView("board"));
el.jobsList.addEventListener("click", (event) => {
  if (scopePending) return;
  const card = (event.target as Element).closest<HTMLButtonElement>(".job-item");
  const id = card?.dataset.jobId;
  if (!id || jobCards.get(id)?.node !== card) return;
  const job = currentSnapshot?.jobs.find(job => job.jobId === id);
  if (!job) return;
  recordUserNavigation();
  if (id === selectedJobId && renderedJobId === id) return;
  setJobSelection(id, job.sessionId);
  if (initialized) void fetchSnapshot(false);
});
el.diffFiles.addEventListener("click", async (event) => {
  const pill = (event.target as Element).closest<HTMLButtonElement>(".file-pill");
  const uri = pill?.dataset.uri;
  if (!pill || pill.disabled || !uri?.startsWith("file:")) return;
  try {
    const res = await (app as App & FileViewExtension).request(
      { method: "com.google.antigravity/toggle-aux-pane", params: { tabType: "fileView", uri } },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
    if (!res?.isError) return;
  } catch {
    // Older hosts may not implement the file-view request.
  }
  showToast(el.markdownStatus, "当前视图不支持直接打开文件标签页", true);
});
for (const node of [el.tabResponse, el.tabPrompts, el.boardPins, el.boardMessages]) {
  node.addEventListener("click", handleCopyClick);
}
const syncJobFilter = bindFilterPills<JobFilter>(el.jobFilters, "data-job-filter", (filter) => {
  recordUserNavigation();
  beginFilterChange(filter);
  void fetchSnapshot(false);
});
const syncEventFilter = bindFilterPills<EventFilter>(el.eventsToolbar, "data-event-filter", (filter) => {
  eventFilter = filter;
  renderEvents();
});
const syncBoardFilter = bindFilterPills<BoardFilter>(el.boardFilters, "data-board-filter", (filter) => {
  boardMessageFilter = filter;
  const board = currentSnapshot?.board;
  if (activeView === "board" && boundSessionId && board?.sessionId === boundSessionId) {
    renderBoardMessages(board, markdownEnabled());
  }
});

function boardDraftKey() {
  return JSON.stringify([boundSessionId, el.boardBody.value, boardTargetDropdown.getValue(), boardTypeDropdown.getValue()]);
}

function invalidateEditedBoardRequest() {
  if (pendingBoardRequestId && pendingBoardRequestId.key !== boardDraftKey()) pendingBoardRequestId = null;
}

el.boardBody.addEventListener("input", invalidateEditedBoardRequest);
el.boardComposer.addEventListener("submit", (event) => {
  event.preventDefault();
  if (boardMutation || !boundSessionId) return;
  const body = el.boardBody.value;
  if (!body.trim()) {
    showToast(el.boardToast, "请输入留言", true);
    el.boardBody.focus();
    return;
  }
  const to = boardTargetDropdown.getValue();
  const type = boardTypeDropdown.getValue();
  const key = boardDraftKey();
  if (pendingBoardRequestId?.key !== key) {
    const id = globalThis.crypto?.randomUUID?.() ??
      `board-${Date.now().toString(36)}-${++boardRequestSeq}-${Math.random().toString(36).slice(2)}`;
    pendingBoardRequestId = { key, id };
  }
  const request = pendingBoardRequestId;
  void changeBoard("app_board_post", { body, to, type, request_id: request.id }, () => {
    if (pendingBoardRequestId !== request) return;
    pendingBoardRequestId = null;
    if (boardDraftKey() === key) el.boardBody.value = "";
  }, "留言已发布");
});
el.boardPins.addEventListener("click", (event) => {
  const toggle = (event.target as Element).closest<HTMLButtonElement>("button[data-pin-toggle]");
  if (toggle) {
    const key = toggle.dataset.pinToggle!;
    const expanded = !expandedPinKeys.has(key);
    if (expanded) expandedPinKeys.add(key);
    else expandedPinKeys.delete(key);
    syncPinExpansion(toggle, expanded);
    return;
  }
  if (boardMutation) return;
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-pin-key]");
  if (button?.dataset.pinKey) void changeBoard("app_board_unpin", { key: button.dataset.pinKey }, undefined, "已取消置顶");
});
el.boardClear.addEventListener("click", () => {
  if (boardMutation) return;
  setBoardClearConfirmation(Boolean(el.boardConfirmRow.hidden));
});
el.boardCancel.addEventListener("click", () => setBoardClearConfirmation(false));
el.boardConfirm.addEventListener("click", () => {
  if (boardMutation || !pendingBoardClear) return;
  const board = currentSnapshot?.board;
  if (!boundSessionId || !board || board.sessionId !== pendingBoardClear.sessionId || board.seq !== pendingBoardClear.seq) {
    setBoardClearConfirmation(false, false);
    showToast(el.boardToast, "黑板已有新内容，清空确认已失效", true);
    return;
  }
  setBoardClearConfirmation(false, false);
  void changeBoard("app_board_clear", {}, undefined, "黑板已清空");
});

function invalidateDanger() {
  dangerEpoch++;
  if (!pendingDanger) return;
  if (dangerTimer !== null) window.clearTimeout(dangerTimer);
  dangerTimer = null;
  pendingDanger = null;
  el.dangerConfirmRow.hidden = true;
  el.btnSaveSettings.setAttribute("aria-expanded", "false");
}

function dangerStillValid(ticket: DangerConfirmation) {
  return ticket.draftRevision === settingsRevision && ticket.hostSessionEpoch === hostSessionEpoch &&
    ticket.scope === viewScope && ticket.sessionId === boundSessionId && Date.now() < ticket.expiresAt &&
    ticket.serverRevision === confirmedSettings?.revision && ticket.serverWriteId === confirmedSettings.writeId &&
    ticket.serverSandbox === confirmedSettings.settings.sandbox;
}

function openDangerConfirmation(token: string | null, frozenPatch: SettingsPatch, server: ConfirmedSettings, expiresAt: number) {
  const remaining = expiresAt - Date.now();
  if (!(remaining > 0)) {
    showToast(el.saveToast, "权限确认已过期，请重新保存", true);
    return;
  }
  const ticket = pendingDanger = Object.freeze({
    token, frozenPatch, serverRevision: server.revision, serverWriteId: server.writeId,
    serverSandbox: server.settings.sandbox, sessionId: boundSessionId, scope: viewScope,
    hostSessionEpoch, draftRevision: settingsRevision, expiresAt,
  });
  dangerTimer = window.setTimeout(() => {
    if (pendingDanger !== ticket) return;
    invalidateDanger();
    showToast(el.saveToast, "权限确认已过期，请重新保存", true);
  }, remaining);
  el.dangerConfirmRow.hidden = false;
  el.btnSaveSettings.setAttribute("aria-expanded", "true");
  el.dangerCancel.focus();
}

function settingsConflictMessage(code: Snapshot["code"]) {
  if (code === "STALE_CONFIRMATION") return "权限确认已失效，请重新保存并确认";
  if (code === "REVISION_CONFLICT") return dirtySettingsFields.size
    ? "设置已变化，已保留草稿，请核对后重新保存" : "设置已变化，请核对后重试";
}

// Legacy restores can reuse a revision. Compare only the submitted fields,
// including explicit false toggles and the empty (inherited) service tier.
function matchesSettingsPatch(settings: Settings, patch: SettingsPatch) {
  return (patch.model === undefined || patch.model === settings.model) &&
    (patch.reasoning_effort === undefined || patch.reasoning_effort === settings.reasoningEffort) &&
    (patch.service_tier === undefined || isSameServiceTier(patch.service_tier, settings.serviceTier)) &&
    (patch.sandbox === undefined || patch.sandbox === settings.sandbox) &&
    (patch.dragon_speak_level === undefined || patch.dragon_speak_level === settings.dragonSpeakLevel) &&
    (patch.cache_keep_alive === undefined || patch.cache_keep_alive === settings.cacheKeepAlive) &&
    (patch.render_markdown === undefined || patch.render_markdown === settings.renderMarkdown);
}

// Queue only explicit user actions. Read CAS at dispatch so adjacent clicks
// observe the previous write, and never retry a rejected patch automatically.
async function writeSettings(
  patch: SettingsPatch,
  submitted?: Map<SettingsField, number>,
  ticket?: DangerConfirmation,
) {
  const previous = settingsWriteTail;
  let release!: () => void;
  const tail = settingsWriteTail = new Promise<void>(resolve => { release = resolve; });
  const sessionId = boundSessionId;
  const scope = viewScope;
  const hostEpoch = hostSessionEpoch;
  const challengeEpoch = dangerEpoch;
  try {
    if (previous) await previous;
    if (!confirmedSettings || sessionId !== boundSessionId || scope !== viewScope || hostEpoch !== hostSessionEpoch ||
        (submitted && challengeEpoch !== dangerEpoch) || (ticket && !dangerStillValid(ticket))) {
      throw new Error("设置或会话已变化，请重新提交");
    }
    const revision = ticket ? ticket.serverRevision : confirmedSettings.revision;
    const writeId = ticket ? ticket.serverWriteId : confirmedSettings.writeId;
    // Without a persisted write ID, the server may apply the very first RPC.
    if (!ticket && patch.sandbox === "danger-full-access" && !nonBlank(writeId)) {
      openDangerConfirmation(null, patch, confirmedSettings, Date.now() + DANGER_TTL_MS);
      return;
    }
    let generation = 0;
    const sentAt = Date.now();
    const result = await mutateSnapshot("app_update_settings", {
      ...scopeArgs(),
      ...(selectedJobId ? { selected_job_id: selectedJobId } : {}),
      ...patch,
      expected_revision: revision,
      ...(nonBlank(writeId) ? { expected_write_id: writeId } : {}),
      ...(ticket?.token ? { danger_confirmation: ticket.token } : {}),
    }, (reply, current, requestGeneration) => {
      generation = requestGeneration;
      const snap = reply.structuredContent;
      if (!snap?.settings || generation <= (confirmedSettings?.requestGeneration ?? 0)) return "skipSnapshot";
      // Settings are global even when a new selection superseded this view.
      if (!current || !snapshotMatchesView(snap)) applyAuthoritativeSettings(snap.settings, generation);
    });
    const snap = result.structuredContent;
    // A later refresh can publish this very write before its receipt arrives.
    // Complete it against the accepted identity without replaying the older view.
    if (!result.isError && snap?.settings && !snap.code && !snap.requiresDangerConfirmation) {
      if ((snap.settings.revision ?? 0) !== confirmedSettings.revision) return;
      if (nonBlank(confirmedSettings.writeId) || nonBlank(snap.settings.writeId)) {
        if (snap.settings.writeId !== confirmedSettings.writeId) return;
      } else if (!matchesSettingsPatch(confirmedSettings.settings, patch)) return;
      if (submitted) {
        for (const [field, rev] of submitted) {
          if (settingsFieldRevisions[field] === rev) dirtySettingsFields.delete(field);
        }
        hydrateCleanFields(confirmedSettings.settings);
      }
      return snap;
    }
    if (generation < confirmedSettings.requestGeneration) return;
    const conflict = settingsConflictMessage(snap?.code);
    if (conflict) {
      invalidateDanger();
      throw new Error(conflict);
    }
    if (snap?.requiresDangerConfirmation || snap?.code === "DANGER_CONFIRMATION_REQUIRED") {
      if (challengeEpoch !== dangerEpoch) return;
      if (ticket?.token || patch.sandbox !== "danger-full-access" || !snap.settings || !nonBlank(snap.dangerConfirmation)) {
        throw new Error("权限确认无效，请重新保存");
      }
      const expiresAt = Math.min(sentAt + DANGER_TTL_MS, snap.expiresAt ?? Infinity);
      openDangerConfirmation(snap.dangerConfirmation, patch, confirmedSettings, expiresAt);
      return;
    }
    throw new Error(result.content?.[0]?.text || "保存设置失败");
  } finally {
    if (settingsWriteTail === tail) settingsWriteTail = null;
    release();
  }
}

el.settingsToggle.addEventListener("click", () => {
  settingsCollapsed = !settingsCollapsed;
  if (settingsCollapsed) invalidateDanger();
  el.settingsBody.classList.toggle("collapsed", settingsCollapsed);
  el.settingsToggle.setAttribute("aria-expanded", String(!settingsCollapsed));
});

el.jobsToggle.addEventListener("click", () => {
  if (!el.jobsBody.classList.contains("collapsed")) {
    const focusInside = el.jobsBody.contains(document.activeElement);
    jobsCollapsed = true;
    el.jobsBody.classList.add("collapsed");
    if (focusInside) el.jobsToggle.focus();
  } else {
    jobsCollapsed = false;
    el.jobsBody.classList.remove("collapsed");
  }
  el.jobsToggle.setAttribute("aria-expanded", String(!jobsCollapsed));
});
el.btnToggleJobsHeight.addEventListener("click", () => {
  jobsListExpanded = !jobsListExpanded;
  el.jobsList.classList.toggle("expanded", jobsListExpanded);
  el.btnToggleJobsHeight.textContent = jobsListExpanded ? "还原" : "展开";
  el.btnToggleJobsHeight.setAttribute("aria-pressed", String(jobsListExpanded));
});
el.btnToggleReaderHeight.addEventListener("click", () => {
  readerExpanded = !readerExpanded;
  el.detailCard.classList.toggle("reader-expanded", readerExpanded);
  el.btnToggleReaderHeight.textContent = readerExpanded ? "还原" : "展开";
  el.btnToggleReaderHeight.setAttribute("aria-pressed", String(readerExpanded));
});

el.inputModel.addEventListener("input", () => {
  setDraftModel(el.inputModel.value.trim(), { resetUnsupportedTier: false, markDirty: true });
  syncSettingsUi();
});

el.inputModel.addEventListener("change", () => {
  setDraftModel(el.inputModel.value.trim(), { resetUnsupportedTier: true, markDirty: true });
  syncSettingsUi();
});

el.sandboxSeg.querySelectorAll<HTMLButtonElement>("button").forEach((btn) => {
  btn.addEventListener("click", () => {
    draftSettings.sandbox = btn.dataset.sandbox || "workspace-write";
    markSettingsFieldDirty("sandbox");
    syncSettingsUi();
  });
});

function settingsError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

for (const button of dragonButtons) {
  button.addEventListener("click", async () => {
    if (!confirmedSettings || pendingToggles.has("dragonSpeakLevel")) return;
    const level = parseDragonSpeakLevel(button.dataset.dragonLevel);
    const sameLevel = level === confirmedSettings.settings.dragonSpeakLevel;
    const retryClear = sameLevel && level === "L0" && attachedPillLevel && attachedPillLevel !== "L0";
    if (sameLevel && !retryClear) return;

    const host = hostSessionId;
    const epoch = hostSessionEpoch;
    const sameHost = () => host === hostSessionId && epoch === hostSessionEpoch;
    const isCurrent = (settings: Settings) => sameHost() && settings.revision === confirmedSettings?.revision &&
      settings.writeId === confirmedSettings.writeId && settings.dragonSpeakLevel === confirmedSettings.settings.dragonSpeakLevel;
    const status = () => activeView !== "jobs" || settingsCollapsed ? el.markdownStatus : el.dragonStatus;
    pendingToggles.add("dragonSpeakLevel");
    syncDragonSpeakUi();
    showToast(status(), retryClear ? "清除中…" : "保存中…");

    async function clearStalePill() {
      if (!sameHost() || !attachedPillLevel || attachedPillLevel === "L0" ||
          confirmedSettings?.settings.dragonSpeakLevel !== "L0") return;
      const current = confirmedSettings.settings;
      await app.updateModelContext({ content: [] });
      if (isCurrent(current)) attachedPillLevel = null;
    }

    let saved = false;
    try {
      if (retryClear) {
        await clearStalePill();
        if (sameHost()) showToast(status(), "已清除旧药丸");
        return;
      }
      const snap = await writeSettings({ dragon_speak_level: level });
      if (!snap || !isCurrent(snap.settings)) return;
      saved = true;
      showToast(status(), "已保存");
      if (!canUpdateModelContext) return;
      let settings = snap.settings;
      let text = snap.dragonSpeakContextText;
      // A stale acknowledgement only describes DragonSpeak. Get a complete
      // authoritative snapshot before attaching a replacement context.
      for (let attempt = 0; attempt < 2 && text && isCurrent(settings); attempt++) {
        await app.updateModelContext({ content: [{ type: "text", text }] });
        if (!sameHost()) return;
        attachedPillLevel = settings.dragonSpeakLevel;
        if (!isCurrent(settings)) {
          await clearStalePill();
          return;
        }
        const { dragonSpeakLevel, revision, writeId } = settings;
        const result = await app.callServerTool({
          name: "app_ack_dragon_context",
          arguments: {
            ...(host ? { session_id: host } : {}),
            level: dragonSpeakLevel, revision,
            ...(nonBlank(writeId) ? { write_id: writeId } : {}),
          },
        });
        const ack = result.structuredContent as DragonContextAck | undefined;
        if (!ack?.stale || !isCurrent(settings)) return;
        await fetchSnapshot(false);
        settings = confirmedSettings.settings;
        if (!sameHost() || settings.revision !== ack.revision || settings.writeId !== ack.writeId ||
            settings.dragonSpeakLevel !== ack.level) return;
        text = ack.contextText;
      }
    } catch (error) {
      if (!sameHost()) return;
      if (saved && level === "L0") {
        try { await clearStalePill(); } catch { showToast(status(), "已保存，请关闭旧药丸", true); }
      } else {
        showToast(status(), saved ? "已保存，龙语上下文同步失败" : settingsError(error), true);
      }
    } finally {
      pendingToggles.delete("dragonSpeakLevel");
      syncDragonSpeakUi();
    }
  });
}

el.dangerCancel.addEventListener("click", () => {
  invalidateDanger();
  el.btnSaveSettings.focus();
});
el.dangerConfirm.addEventListener("click", () => {
  const ticket = pendingDanger;
  if (!ticket || savingSettings) return;
  invalidateDanger();
  if (!dangerStillValid(ticket)) {
    showToast(el.saveToast, "设置已变化或确认已过期，请重新保存", true);
    return;
  }
  void submitSettings(ticket.frozenPatch, ticket);
});

el.btnSaveSettings.addEventListener("click", () => {
  if (!confirmedSettings || savingSettings || pendingDanger || el.btnSaveSettings.disabled) return;
  if (dirtySettingsFields.size === 0) {
    showToast(el.saveToast, "当前设置未改动");
    return;
  }
  const model = el.inputModel.value.trim();
  if (dirtySettingsFields.has("model") && !model) {
    showToast(el.saveToast, "模型名不能为空", true);
    el.inputModel.focus();
    return;
  }
  const effectiveModel = dirtySettingsFields.has("model") ? model : draftSettings.model;
  const preset = modelPresets.find((m) => m.id === effectiveModel);
  if (
    (dirtySettingsFields.has("model") || dirtySettingsFields.has("reasoningEffort")) &&
    preset?.efforts?.length &&
    !preset.efforts.includes(draftSettings.reasoningEffort)
  ) {
    showToast(el.saveToast, `当前模型不支持思考强度 ${draftSettings.reasoningEffort}，请重新选择`, true);
    return;
  }
  const patch: Record<string, string> = {};
  if (dirtySettingsFields.has("model")) patch.model = model;
  if (dirtySettingsFields.has("reasoningEffort")) patch.reasoning_effort = draftSettings.reasoningEffort;
  if (dirtySettingsFields.has("serviceTier")) patch.service_tier = canonicalizeDraftServiceTier(draftSettings.serviceTier, effectiveModel);
  if (dirtySettingsFields.has("sandbox")) patch.sandbox = draftSettings.sandbox;
  void submitSettings(Object.freeze(patch));
});

async function submitSettings(patch: SettingsPatch, ticket?: DangerConfirmation) {
  const submitted = new Map<SettingsField, number>();
  for (const field of dirtySettingsFields) submitted.set(field, settingsFieldRevisions[field]);
  savingSettings = true;
  el.btnSaveSettings.disabled = true;
  showToast(el.saveToast, "");
  try {
    const saved = await writeSettings(patch, submitted, ticket);
    if (saved) showToast(el.saveToast, "已保存，下一单生效");
  } catch (error) {
    showToast(el.saveToast, settingsError(error), true);
  } finally {
    savingSettings = false;
    syncSettingsUi();
  }
}

for (const button of [...keepAliveButtons, ...markdownButtons]) {
  const keepAlive = button.dataset.keepAlive !== undefined;
  const field = keepAlive ? "cacheKeepAlive" : "renderMarkdown";
  const sync = keepAlive ? syncKeepAliveUi : syncMarkdownUi;
  button.addEventListener("click", async () => {
    const enabled = (keepAlive ? button.dataset.keepAlive : button.dataset.markdown) === "true";
    if (!confirmedSettings || pendingToggles.has(field) || confirmedSettings.settings[field] === enabled) return;
    pendingToggles.add(field);
    sync();
    try {
      const result = await writeSettings(keepAlive ? { cache_keep_alive: enabled } : { render_markdown: enabled });
      if (result && typeof result.settings[field] !== "boolean") {
        showToast(el.markdownStatus, keepAlive ? "保存保活设置失败" : "保存显示方式失败", true);
      }
    } catch (error) {
      showToast(el.markdownStatus, settingsError(error), true);
    } finally {
      pendingToggles.delete(field);
      sync();
    }
  });
}

el.btnRefresh.addEventListener("click", () => void fetchSnapshot(false));
el.btnRefreshDiff.addEventListener("click", () => {
  recordUserNavigation();
  void fetchSnapshot(true);
});

el.quotaStrip.addEventListener("click", async () => {
  if (el.quotaStrip.disabled) return;
  const generation = ++settingsRequestGeneration;
  el.quotaStrip.disabled = true;
  try {
    const res = (await app.callServerTool({
      name: "app_refresh_quota",
      arguments: {
        ...scopeArgs(),
        selected_job_id: selectedJobId ?? undefined,
      },
    })) as SnapshotResult;
    if (res?.structuredContent?.settings) applyAuthoritativeSettings(res.structuredContent.settings, generation);
    applyAuxiliaryHistory(res?.structuredContent, generation);
    if (res?.structuredContent?.quota) renderQuota(res.structuredContent.quota);
    if (res?.isError) {
      showToast(el.markdownStatus, res.content?.[0]?.text || "刷新 Codex 额度失败", true);
    }
  } catch {
    showToast(el.markdownStatus, "刷新 Codex 额度失败", true);
  } finally {
    el.quotaStrip.disabled = false;
  }
});

el.btnUpdateOpen.addEventListener("click", async () => {
  const url = currentSnapshot?.update?.availableUpdate?.releaseUrl;
  if (!url || !/^https:\/\//i.test(url)) return;
  try {
    if (typeof app.openLink === "function" && app.getHostCapabilities()?.openLinks) {
      const res = await app.openLink({ url });
      if (!res?.isError) {
        el.updateLink.hidden = true;
        return;
      }
    }
  } catch {
    // Hosts may reject external links from the sidebar.
  }
  if (currentSnapshot?.update?.availableUpdate?.releaseUrl !== url) return;
  el.updateLink.value = url;
  el.updateLink.hidden = false;
  el.updateLink.focus();
  el.updateLink.select();
  showToast(el.markdownStatus, "宿主拒绝打开外链，请按 Ctrl+C 复制链接");
});

el.btnUpdateDismiss.addEventListener("click", async () => {
  const version = currentSnapshot?.update?.availableUpdate?.version;
  if (!version) return;
  el.btnUpdateDismiss.disabled = true;
  try {
    const res = await mutateSnapshot("app_dismiss_update", {
      ...scopeArgs(),
      selected_job_id: selectedJobId ?? undefined,
      version,
    });
    if (res?.isError) {
      showToast(el.markdownStatus, res.content?.[0]?.text || "忽略新版失败", true);
    }
  } catch {
    showToast(el.markdownStatus, "忽略新版失败", true);
  } finally {
    el.btnUpdateDismiss.disabled = false;
  }
});

el.detailWorkspace.addEventListener("click", async () => {
  const copyPath = renderedWorkspace?.copyPath;
  const jobId = renderedJobId;
  if (!copyPath || !jobId) return;
  const copied = await copyTextToClipboard(copyPath);
  if (renderedJobId !== jobId || renderedWorkspace?.copyPath !== copyPath) return;
  if (copied) showToast(el.markdownStatus, "已复制工作区路径");
  else {
    el.workspacePath.textContent = copyPath;
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el.workspacePath);
    selection?.removeAllRanges();
    selection?.addRange(range);
    showToast(el.markdownStatus, "请按 Ctrl+C 复制路径");
  }
});

el.btnEngine.addEventListener("click", async () => {
  if (el.btnEngine.disabled) return;
  const generation = ++settingsRequestGeneration;
  const showModelToast = (message: string, isError = false) => {
    const saveToastVisible = activeView === "jobs" && !settingsCollapsed;
    showToast(saveToastVisible ? el.saveToast : el.markdownStatus, message, isError);
  };
  el.btnEngine.disabled = true;
  el.btnEngine.textContent = "刷新中...";
  try {
    const res = (await app.callServerTool({
      name: "app_control_engine",
      arguments: {
        ...scopeArgs(),
        action: "refresh_models",
        ...(selectedJobId ? { selected_job_id: selectedJobId } : {}),
      },
    })) as SnapshotResult;
    const snap = res?.structuredContent;
    if (snap) {
      if (Array.isArray(snap.models) && snap.models.length > 0) modelPresets = snap.models;
      if (snap.configServiceTier !== undefined) configServiceTier = snap.configServiceTier;
      if (snap.quota) renderQuota(snap.quota);
      if (!snap.settings || !applyAuthoritativeSettings(snap.settings, generation)) syncSettingsUi();
      applyAuxiliaryHistory(snap, generation);
    }
    if (res?.isError) {
      showModelToast(res.content?.[0]?.text || "刷新模型失败", true);
    } else {
      showModelToast("模型目录已更新");
    }
  } catch (error) {
    showModelToast(String(error), true);
  } finally {
    el.btnEngine.textContent = "刷新模型";
    el.btnEngine.disabled = false;
  }
});

el.scopePills.querySelectorAll<HTMLButtonElement>(".scope-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const next = (btn.dataset.scope as ViewScope) || "session";
    if (next !== viewScope) {
      recordUserNavigation();
      viewScope = next;
      resetScopeView();
      void fetchSnapshot(false);
    }
  });
});

el.btnClearHistory.addEventListener("click", () => {
  if (!el.btnClearHistory.disabled) setClearHistoryConfirmation(!pendingClear);
});
el.clearHistoryCancel.addEventListener("click", () => {
  setClearHistoryConfirmation(false);
  el.btnClearHistory.focus();
});
el.clearHistoryConfirm.addEventListener("click", async () => {
  const pending = pendingClear;
  if (!pending || el.clearHistoryConfirm.disabled) return;
  const valid = clearConfirmationMatches();
  setClearHistoryConfirmation(false);
  if (!valid) return;
  clearingHistory = true;
  resetCleanup();
  try {
    const res = await mutateSnapshot("app_clear_history", {
      ...scopeArgs(),
      expected_signature: pending.signature,
    }, (result, current) => {
      const snap = result.structuredContent;
      if (result.isError || !snap || snap.code === "HISTORY_CONFLICT") return;
      if (Array.isArray(snap.clearedJobIds)) {
        for (const id of snap.clearedJobIds) whipDraftByJob.delete(id);
      }
      if (current) {
        selectedJobId = null;
        renderedJobId = null;
        renderedJobWhipCount = null;
        resetDetailContent();
      }
    });
    if (res.structuredContent?.code === "HISTORY_CONFLICT") {
      showToast(el.markdownStatus, "待清理的任务已变化，请核对历史记录后重新确认", true);
    } else if (res.isError) showToast(el.markdownStatus, res.content?.[0]?.text || "清除历史失败", true);
  } catch (error) {
    showToast(el.markdownStatus, String(error), true);
  } finally {
    clearingHistory = false;
    syncCleanupUi();
  }
});

document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    recordUserNavigation();
    updateActiveTab((btn.dataset.tab as DetailTab) || "events");
    if ((activeTab === "prompts" || activeTab === "response") && initialized) {
      if (!pendingMutations) void fetchSnapshot(false);
      else pendingDetailRefresh = true;
    }
  });
});

function syncDetailActionButtons() {
  el.btnAbortJob.disabled = Boolean(renderedJobId && pendingAbortJobs.has(renderedJobId));
  el.btnDeleteJob.disabled = Boolean(renderedJobId && pendingDeleteJobs.has(renderedJobId));
}

el.btnAbortJob.addEventListener("click", async () => {
  const targetId = renderedJobId;
  if (!targetId || pendingAbortJobs.has(targetId)) return;
  pendingAbortJobs.add(targetId);
  syncDetailActionButtons();
  try {
    const res = await mutateSnapshot("app_abort_job", {
      ...jobActionArgs(targetId),
      ...(renderedJobWhipCount !== null ? { whip_count: renderedJobWhipCount } : {}),
    });
    const isError = Boolean(res.isError);
    showToast(el.markdownStatus, res.content?.[0]?.text || (isError ? "急停失败" : "已发送急停请求"), isError);
  } catch (error) {
    showToast(el.markdownStatus, String(error), true);
  } finally {
    pendingAbortJobs.delete(targetId);
    syncDetailActionButtons();
  }
});

el.btnDeleteJob.addEventListener("click", async () => {
  const targetId = renderedJobId;
  if (!targetId || pendingDeleteJobs.has(targetId)) return;
  pendingDeleteJobs.add(targetId);
  syncDetailActionButtons();
  try {
    const res = await mutateSnapshot("app_delete_job", jobActionArgs(targetId), (result, current) => {
      if (result.isError) return;
      whipDraftByJob.delete(targetId);
      if (current && selectedJobId === targetId) selectedJobId = null;
    });
    if (res.isError) {
      showToast(el.markdownStatus, res.content?.[0]?.text || "无法删除", true);
      return;
    }
  } catch (error) {
    showToast(el.markdownStatus, String(error), true);
  } finally {
    pendingDeleteJobs.delete(targetId);
    syncDetailActionButtons();
  }
});

function syncCleanupUi() {
  const detail = currentSnapshot?.selectedJob;
  const busy = detail && (detail.cleanupBusy || pendingCleanupJobs.has(detail.jobId));
  const error = detail && terminationError(detail);
  updateClearHistoryButton();
  const terminationHint = error ? `需人工核实残留 Git 进程。\n${error}` : "";
  el.btnToggleWhip.disabled = Boolean(error);
  el.btnToggleWhip.title = terminationHint;
  el.btnSendWhip.disabled = Boolean(error) || sendingWhip || clearingHistory || cleanupPending() || detail?.status === "running";
  el.btnSendWhip.title = terminationHint || (detail?.status === "running" ? "任务运行中，完成后可返工" : "");
  const confirming = cleanupState.phase === "confirm";
  el.btnCleanupWorktree.hidden = !detail || detail.jobId !== selectedJobId ||
    (!error && (detail.status === "running" || !(detail.canCleanupWorktree || detail.cleanupBusy)));
  el.btnCleanupWorktree.disabled = Boolean(error) || clearingHistory || sendingWhip || cleanupPending();
  el.btnCleanupWorktree.title = terminationHint ||
    (!busy && cleanupPending() ? "其他任务正在清理 Worktree，请等待清理完成" : "");
  el.btnCleanupWorktree.textContent = error ? "需人工核实残留 Git 进程" : cleanupState.phase === "checking" ? "检查中…"
    : busy ? "清理中…" : "清理 Worktree";
  el.btnCleanupWorktree.setAttribute("aria-expanded", String(confirming));
  el.cleanupConfirmRow.hidden = !confirming;
  el.cleanupConfirm.disabled = el.btnCleanupWorktree.disabled;
}

function resetCleanup() {
  cleanupSeq++;
  cleanupState = { phase: "idle" };
  syncCleanupUi();
}

async function cleanupWorktree(force: boolean) {
  const detail = currentSnapshot?.selectedJob;
  if (scopePending || !detail || detail.jobId !== renderedJobId || terminationError(detail) ||
      el.btnCleanupWorktree.hidden || el.btnCleanupWorktree.disabled) return;
  const { jobId, whipCount } = detail;
  const prompt = cleanupState.phase === "confirm" ? cleanupState : null;
  if (force && (!prompt || prompt.jobId !== jobId || prompt.whipCount !== whipCount)) return;

  const seq = ++cleanupSeq;
  cleanupState = { phase: force ? "forcing" : "checking", jobId, whipCount };
  pendingCleanupJobs.add(jobId);
  syncCleanupUi();
  let failure = "清理 Worktree 失败";
  try {
    // 手动刷新会取代旧快照，清理结果仍按独立序号处理。
    const actionArgs = jobActionArgs(jobId);
    await mutateSnapshot("app_cleanup_worktree", {
      ...actionArgs,
      whip_count: whipCount,
      ...(force ? { force: true, confirmation: prompt?.confirmation } : {}),
    }, (response) => {
      if (seq !== cleanupSeq) return;
      resetCleanup();
      const snap = response.structuredContent;
      const result = snap?.cleanup;
      if (!result || result.jobId !== jobId) {
        showToast(el.markdownStatus, response.content?.[0]?.text || failure, true);
        return;
      }
      if (result.ok || !result.requiresForce || force || (result.code !== "DIRTY" && result.code !== "ORPHAN")) {
        showToast(el.markdownStatus, result.message, !result.ok);
        return;
      }
      const target = snap?.selectedJob;
      // 全部历史中的无归属任务不发送 session_id，宿主也可能没有补充会话。
      const sessionMatches = (!detail.sessionId && viewScope === "all") || snap?.activeSessionId === boundSessionId;
      if (el.btnCleanupWorktree.hidden || !result.confirmation ||
          (result.whipCount !== undefined && result.whipCount !== whipCount) ||
          snap?.scope !== viewScope || !sessionMatches ||
          target?.jobId !== jobId || target.sessionId !== detail.sessionId ||
          target.whipCount !== whipCount || !target.canCleanupWorktree || target.worktreeTerminationError ||
          snap?.jobs.some(job => job.jobId === jobId && job.worktreeTerminationError)) {
        showToast(el.markdownStatus, "清理确认已失效，请重新检查", true);
        return;
      }
      cleanupState = { phase: "confirm", jobId, whipCount, confirmation: result.confirmation };
      const dirty = result.code === "DIRTY";
      el.cleanupWarning.textContent = result.message;
      el.cleanupConfirm.textContent = dirty ? "确认丢弃并清理" : "确认强制清理";
      pendingCleanupJobs.delete(jobId);
      syncCleanupUi();
      el.cleanupCancel.focus();
    });
  } catch (error) {
    failure = String(error);
  } finally {
    pendingCleanupJobs.delete(jobId);
    // 正常回调和切换任务都会递增序号，仅未收到结果的当前请求需要报错。
    if (seq === cleanupSeq) {
      resetCleanup();
      showToast(el.markdownStatus, failure, true);
    }
    syncCleanupUi();
  }
}

el.btnCleanupWorktree.addEventListener("click", () => {
  if (cleanupState.phase === "confirm") resetCleanup();
  else void cleanupWorktree(false);
});
el.cleanupCancel.addEventListener("click", () => {
  resetCleanup();
  el.btnCleanupWorktree.focus();
});
el.cleanupConfirm.addEventListener("click", () => void cleanupWorktree(true));

el.btnToggleWhip.addEventListener("click", () => {
  if (!whipBoxAvailable || el.btnToggleWhip.disabled) return;
  whipBoxOpen = !whipBoxOpen;
  syncWhipBoxUi();
  if (whipBoxOpen) el.whipNote.focus();
});

el.whipNote.addEventListener("input", () => {
  if (!renderedJobId) return;
  if (el.whipNote.value) whipDraftByJob.set(renderedJobId, el.whipNote.value);
  else whipDraftByJob.delete(renderedJobId);
});

el.btnSendWhip.addEventListener("click", async () => {
  const detail = currentSnapshot?.selectedJob;
  if (scopePending || el.btnSendWhip.disabled || !whipBoxAvailable || !whipBoxOpen || activeView !== "jobs" ||
      !detail || detail.jobId !== renderedJobId || terminationError(detail) || detail.whipCount !== renderedJobWhipCount ||
      !validCount(detail.whipCount)) return;
  const sentRaw = el.whipNote.value;
  const note = sentRaw.trim();
  const targetId = renderedJobId;
  if (!note || !targetId) {
    showToast(el.whipToast, "请先输入整改意见", true);
    return;
  }
  const text = `请调用 Codex Forge 的 codex_whip 工具对任务 job_id=${targetId} 抽鞭子返工（当前 whipCount=${detail.whipCount}，请传 expected_whip_count=${detail.whipCount}）。具体要求：${note}`;
  if (isCrossSessionWhip(detail)) {
    const copied = await copyTextToClipboard(text).catch(() => false);
    if (renderedJobId === targetId && renderedJobWhipCount === detail.whipCount) {
      showToast(el.whipToast, copied ? "已复制，请切回原会话发送" : "复制失败，草稿已保留", !copied);
    }
    return;
  }
  sendingWhip = true;
  syncCleanupUi();
  try {
    const res = (await app.sendMessage({
      role: "user",
      content: [{ type: "text", text }],
    })) as { isError?: boolean } | undefined;
    if (res?.isError) {
      if (renderedJobId === targetId) showToast(el.whipToast, "发送被宿主拒绝，内容已保留", true);
      return;
    }
    if ((whipDraftByJob.get(targetId) ?? "") === sentRaw) {
      whipDraftByJob.delete(targetId);
    }
    if (renderedJobId !== targetId) return;
    if (el.whipNote.value !== sentRaw) {
      showToast(el.markdownStatus, "已发回对话，新编辑内容已保留");
      return;
    }
    el.whipNote.value = "";
    whipBoxOpen = false;
    syncWhipBoxUi();
    showToast(el.markdownStatus, "已发回对话");
  } catch (e) {
    if (renderedJobId === targetId) showToast(el.whipToast, `发送失败: ${String(e)}`, true);
  } finally {
    sendingWhip = false;
    syncCleanupUi();
  }
});

function resumePollingIfIdle() {
  if (initialized && !pendingMutations && pollTimer === null && fetchingSeq !== viewSeq) {
    scheduleNextPoll(1500);
  }
}

app.ontoolinput = ({ arguments: args }) => {
  pendingJobFocus = null;
  const requestedSessionId = typeof args?.session_id === "string" && args.session_id.trim() ? args.session_id : null;
  pendingToolInput = {
    requestedSessionId,
    requestedJobId: typeof args?.job_id === "string" && args.job_id.trim() ? args.job_id : null,
    navVersion: userNavVersion,
    settingsGeneration: ++settingsRequestGeneration,
  };
  if (requestedSessionId && requestedSessionId !== boundSessionId && !isEditing()) {
    pendingManualSessionRollback = null;
    resetSessionBinding(null);
  }
};

function cancelToolInput() {
  pendingToolInput = null;
  pendingJobFocus = null;
  resumePollingIfIdle();
}

app.ontoolresult = (result) => {
  const input = pendingToolInput;
  const sc = result.structuredContent as Pick<Snapshot, "engine" | "settings" | "activeSessionId" | "selectedJob" | "code"> | undefined;
  const sid = sc?.activeSessionId;
  if (input?.requestedSessionId && sid && sid !== input.requestedSessionId) {
    resumePollingIfIdle();
    return;
  }
  const sessionId = sid || input?.requestedSessionId || null;
  const ambiguous = cancelledToolSessions.has(null) || cancelledToolSessions.has(sessionId) ||
    (sessionId === null && cancelledToolSessions.size > 0);
  // One valid reply might be the new call's only result. It cannot by itself
  // rule out a delayed reply to the cancelled call.
  if (!input || input.ambiguousErrorSession === sessionId) {
    if (sessionId && cancelledToolSessions.has(sessionId)) {
      markCancelledResultSeen(sessionId);
    } else if (!input && cancelledToolSessions.has(null)) {
      markCancelledResultSeen(null);
    }
  }
  if (!input && (ambiguous || (initialized && confirmedSettings))) {
    if (initialized) void fetchSnapshot(false);
    return;
  }
  const generation = input?.settingsGeneration ?? 0;
  if (result.isError || !sc?.engine || !sc.settings) {
    if (ambiguous) {
      // The rejection may belong to the cancelled call. Keep the new input.
      if (input) input.ambiguousErrorSession = sessionId;
      if (initialized) void fetchSnapshot(false);
      return;
    }
    // A rejected write can carry authoritative settings, but never establishes
    // a host session or authorizes tool focus.
    const conflict = settingsConflictMessage(sc?.code);
    if (conflict && sc?.settings && (!input?.requestedSessionId || sc.activeSessionId === input.requestedSessionId) &&
        applyAuthoritativeSettings(sc.settings, generation)) {
      invalidateDanger();
      showToast(activeView === "jobs" && !settingsCollapsed ? el.saveToast : el.markdownStatus, conflict, true);
    }
    cancelToolInput();
    return;
  }

  if (input?.requestedSessionId && !sid) {
    resumePollingIfIdle();
    return;
  }
  // A sessionless new input (e.g. focusing a job in another session) must not
  // be consumed by an ambiguous reply from a cancelled session. Keep input
  // alive for the real reply while still offering focus and refreshing state.
  const keepSessionlessInput = Boolean(input && !input.requestedSessionId && ambiguous);
  if (keepSessionlessInput) {
    if (sid && cancelledToolSessions.has(sid)) markCancelledResultSeen(sid);
    else if (cancelledToolSessions.has(null)) markCancelledResultSeen(null);
  } else {
    pendingToolInput = null;
  }
  // The result confirms the conversation receiving sendMessage. A newer
  // manual selection still owns the sidebar, even if it is a different session.
  if (sid && !keepSessionlessInput) {
    // Reconfirming the same host also supersedes older implicit session lookups.
    setHostSessionId(sid);
  }
  const navigated = input && input.navVersion !== userNavVersion;
  const editingDraft = document.activeElement === el.boardBody || document.activeElement === el.whipNote;
  const bindsSession = !keepSessionlessInput && Boolean(sid && sid !== boundSessionId);
  if (!navigated && !editingDraft) {
    if (input?.requestedJobId) pendingJobFocus = { jobId: input.requestedJobId, retried: false };
    if (bindsSession && sid) {
      pendingManualSessionRollback = null;
      resetSessionBinding(sid, pendingJobFocus ? null : sc.selectedJob?.jobId);
    }
    if (pendingJobFocus && jobFilter !== "all") {
      beginFilterChange("all");
      syncJobFilter(jobFilter);
    }
    if (pendingJobFocus && activeView !== "jobs") switchView("jobs", "tool");
  }
  // Focus belongs to the current input even if only a fresh snapshot can
  // establish the settings for this session.
  if (!ambiguous) applyAuthoritativeSettings(sc.settings, generation);
  const refreshView = !navigated && (!pendingMutations || bindsSession || pendingJobFocus);
  if (initialized && (ambiguous || refreshView)) void fetchSnapshot(false);
  else resumePollingIfIdle();
};

(app as unknown as { ontoolcancelled?: () => void }).ontoolcancelled = () => {
  const key = pendingToolInput?.requestedSessionId ?? null;
  const entry = cancelledToolSessions.get(key) ?? { count: 0, pendingResolve: 0 };
  entry.count += 1;
  entry.refreshAfter = undefined;
  cancelledToolSessions.set(key, entry);
  cancelToolInput();
};

app.onhostcontextchanged = (ctx) => {
  applyHostTheme(ctx);
};

async function init() {
  renderUpdate(null);
  try {
    await app.connect();
  } catch (error) {
    el.engineDot.className = "dot error";
    el.engineText.textContent = "连接失败";
    el.engineError.style.display = "block";
    el.engineError.textContent = String(error);
    return;
  }
  applyHostTheme(app.getHostContext());
  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  canSendMessage = Boolean(caps && (caps.message || caps.sendMessage));
  canUpdateModelContext = Boolean(caps && caps.updateModelContext);
  updateActiveTab();
  renderSessionPicker();
  renderBoard(currentSnapshot);
  updateScopeUi();
  syncSettingsUi();
  syncMarkdownUi();
  syncKeepAliveUi();
  syncDragonSpeakUi();
  updateClearHistoryButton();
  initialized = true;
  el.quotaStrip.disabled = false;
  await fetchSnapshot(false);
}

void init();
