import { prAutoDrivesDb, prReportOutboxDb, sessionsDb } from '@/modules/database/index.js';
import type { PrAutoDriveRow, PrReviewRequestRowState } from '@/modules/database/index.js';
import { claudeCodeRefusesBypassPermissions } from '@/modules/providers/services/codey-claude-gateway.service.js';
import {
  buildDeployCheckPrompt,
  parseDeployReport,
  parsePrWorkerStatus,
  readWorkerReply,
} from '@/modules/providers/services/pr-drive-worker.service.js';
import type { WorkerReply } from '@/modules/providers/services/pr-drive-worker.service.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import { providerModelsService } from '@/modules/providers/services/provider-models.service.js';
import {
  buildPrDriveWakeupPrompt,
  buildSummaryFromSnapshot,
  computeBlockerFingerprint,
  inspectPullRequest,
  parsePullRequestTargetUrl,
  recordPullRequestSnapshot,
  triggerPrAutoMerge,
} from '@/modules/providers/services/pr-inspector.service.js';
import type { PrDriveWorkerContext, PrInspectionSnapshot, PrInspectorDeps } from '@/modules/providers/services/pr-inspector.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { reviewNotifierService } from '@/modules/providers/services/review-notifier.service.js';
import type { ReviewRequestPr, ReviewRequestResult } from '@/modules/providers/services/review-notifier.service.js';
import {
  CODEY_DEPLOY_VERIFY_SKILL,
  CODEY_PR_SHEPHERD_SKILL,
  codeyBundledSkillFile,
} from '@/modules/providers/shared/skills/codey-bundled-skills.js';
import {
  WS_OPEN_STATE,
  broadcastSessionUpserted,
  chatRunRegistry,
  connectedClients,
  runDetachedChatTurn,
} from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type {
  LLMProvider,
  PrAutoDriveConfig,
  PrAutoDriveState,
  PrAutoDriveStatus,
  PrAutoDriveSummary,
  PrDeployReport,
  PrDriveProgress,
  PrReviewChat,
  PrReviewRequestState,
  SessionPullRequestsLookup,
} from '@/shared/index.js';
import { AppError } from '@/shared/index.js';

const POLL_INTERVAL_MS = 45_000;
const MIN_WAKEUP_COOLDOWN_MS = 60_000;
const DEFAULT_MAX_WAKEUPS = 10;
const MAX_CONSECUTIVE_INSPECT_ERRORS = 5;
const TURN_START_RACE_MS = 100;
/** Transcripts can trail the end of a run by a moment; the reply is read after this. */
const SETTLE_DELAY_MS = 1_500;
/** Polls an idle worker's reply may lag behind before the turn counts as ending without one. */
const MAX_SETTLE_ATTEMPTS = 3;
/** 深化落实 checks in every two hours; the worker may ask for longer when nothing can move sooner, not for sooner. */
const DEFAULT_DEPLOY_CHECK_MINUTES = 120;
const MIN_DEPLOY_CHECK_MINUTES = 120;
const MAX_DEPLOY_CHECK_MINUTES = 720;
const RETRY_DEPLOY_CHECK_MINUTES = 10;
/** A check-in that ended without its report is asked for it again soon, while the worker still has the context. */
const MISSING_REPORT_RETRY_MINUTES = 2;
/** A rollout is followed for a week from the merge; starting 深化落实 again starts another week. */
const MAX_DEPLOY_DAYS = 7;
/** Less than this left of the week and there is no last check at its end. */
const LAST_DEPLOY_CHECK_GAP_MINUTES = 60;
const MAX_DEPLOY_FAILURES = 3;
const MAX_WORKER_TITLE_CHARS = 80;
const MAX_REVIEW_REQUEST_ATTEMPTS = 3;
const REVIEW_REQUEST_RETRY_MS = 5 * 60_000;
/** A commit nobody approved this long after the review was asked for is brought up once more. */
const REVIEW_REMINDER_MS = 30 * 60_000;
/** One that waited much longer, as over a node's downtime, is left to the people in the chat. */
const REVIEW_REMINDER_LATEST_MS = 12 * 60 * 60_000;
const ACTIVE_PR_STATUSES: readonly PrAutoDriveStatus[] = ['watching', 'driving', 'waiting_approval'];

export const DEFAULT_PR_AUTO_DRIVE_CONFIG: PrAutoDriveConfig = {
  fixCi: true,
  addressComments: true,
  resolveConflicts: true,
  autoMerge: true,
  trackDeployment: false,
  requestReview: true,
};

/**
 * What the drive monitor offers on this node; the UI shows 深化落实 only when
 * `deploy-tracking` is listed, the review request with `review-request` (when
 * the node has a review notifier),
 * linking PRs by hand with `pr-links`, a PR's checks and threads one by one
 * with `pr-detail`, changes a running drive in place with `drive-config`, and
 * stops one that got stuck or waits for the user with `stop-stuck`, and takes
 * the user's word that a rollout is done with `mark-done`.
 */
export const prAutoDriveFeatures = () => [
  'background-worker', 'deploy-tracking', ...(reviewNotifierService.isConfigured() ? ['review-request'] : []),
  'pr-links', 'pr-detail', 'drive-config', 'stop-stuck', 'mark-done',
];

type PrAutoDriveDeps = {
  runtime?: ProviderRuntimeGateway;
  inspectPr?: (prUrl: string, options?: { cwd?: string }) => Promise<PrInspectionSnapshot>;
  triggerAutoMerge?: (
    snapshot: PrInspectionSnapshot,
    options?: { cwd?: string },
  ) => Promise<{ enabled: boolean; merged: boolean; detail: string }>;
  runTurn?: typeof runDetachedChatTurn;
  readReply?: (workerSessionId: string) => Promise<WorkerReply>;
  /** Tests turn off reading the reply right after a turn ends and poll themselves. */
  settleWhenTurnEnds?: boolean;
  /** The user's review chat, null where no notifier can reach it; tests set one without user preferences. */
  reviewChatFor?: (userId: number) => PrReviewChat | null;
  requestReview?: (chat: PrReviewChat, pr: ReviewRequestPr) => Promise<ReviewRequestResult>;
  now?: () => number;
  inspectorDeps?: PrInspectorDeps;
};

let pollTimer: ReturnType<typeof setInterval> | null = null;
let configuredRuntime: ProviderRuntimeGateway | null = null;
const inFlightDriveIds = new Set<string>();
const consecutiveErrorsByDriveId = new Map<string, number>();
const settleAttemptsByDriveId = new Map<string, number>();

function parseConfig(raw: string | null | undefined): PrAutoDriveConfig {
  if (!raw) {
    return { ...DEFAULT_PR_AUTO_DRIVE_CONFIG };
  }
  try {
    return normalizeConfigInput(JSON.parse(raw) as Partial<PrAutoDriveConfig>);
  } catch {
    return { ...DEFAULT_PR_AUTO_DRIVE_CONFIG };
  }
}

function parseSummary(raw: string | null | undefined): PrAutoDriveSummary | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as PrAutoDriveSummary;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function parseDeployReportJson(raw: string | null | undefined): PrDeployReport | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PrDeployReport;
    return parsed && typeof parsed === 'object' && Array.isArray(parsed.stages) ? parsed : null;
  } catch {
    return null;
  }
}

type StoredReviewRequest = {
  chatId?: string;
  chatTopic?: string;
  messageId?: string | null;
  messageUrl?: string | null;
  error?: string;
  attempts?: number;
  /** The commit the request was about; a new one that needs approval asks again. */
  headSha?: string | null;
  /** A request reached the chat before, for an earlier commit or this one. */
  askedBefore?: boolean;
  /** This request was for a later commit, after an earlier one. */
  again?: boolean;
  /** When to bring it up again, and when that was done. */
  remindAt?: string;
  remindedAt?: string;
};

function parseReviewRequestJson(raw: string | null | undefined): StoredReviewRequest {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as StoredReviewRequest;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function toReviewRequestState(row: PrAutoDriveRow): PrReviewRequestState | null {
  if (!row.review_request_state) return null;
  const stored = parseReviewRequestJson(row.review_request_json);
  return {
    state: row.review_request_state,
    at: row.review_request_at,
    ...(stored.chatTopic ? { chatTopic: stored.chatTopic } : {}),
    ...(stored.messageUrl ? { messageUrl: stored.messageUrl } : {}),
    ...(stored.error ? { error: stored.error } : {}),
    ...(typeof stored.attempts === 'number' ? { attempts: stored.attempts } : {}),
    ...(stored.again ? { again: true } : {}),
    ...(stored.remindedAt ? { remindedAt: stored.remindedAt } : {}),
  };
}

function isSessionBusy(sessionId: string, runtime?: ProviderRuntimeGateway | null): boolean {
  return chatRunRegistry.isProcessing(sessionId) || runtime?.hasBackgroundWork?.(sessionId) === true;
}

function isPrActive(row: PrAutoDriveRow): boolean {
  return ACTIVE_PR_STATUSES.includes(row.status);
}

function isRowActive(row: PrAutoDriveRow): boolean {
  return isPrActive(row) || row.deploy_status === 'tracking';
}

export function toPrAutoDriveState(
  row: PrAutoDriveRow,
  runtime: ProviderRuntimeGateway | null = configuredRuntime,
): PrAutoDriveState {
  const report = parseDeployReportJson(row.deploy_report_json);
  // The map is for the next worker, not the menu.
  const { map: _map, ...visibleReport } = report ?? { stages: [] };
  return {
    id: row.id,
    sessionId: row.session_id,
    prUrl: row.pr_url,
    platform: row.platform,
    prNumber: row.pr_number,
    ...(row.repository ? { repository: row.repository } : {}),
    ...(row.title ? { title: row.title } : {}),
    status: row.status,
    config: parseConfig(row.config_json),
    wakeups: row.wakeups,
    maxWakeups: row.max_wakeups,
    lastCheckedAt: row.last_checked_at,
    lastWakeupAt: row.last_wakeup_at,
    lastSummary: parseSummary(row.last_summary_json),
    lastError: row.last_error,
    workerSessionId: row.worker_session_id,
    workerBusy: row.worker_session_id ? isSessionBusy(row.worker_session_id, runtime) : false,
    deploy: row.deploy_status
      ? {
        status: row.deploy_status,
        report: report ? visibleReport as PrDeployReport : null,
        mergeCommitSha: row.merge_commit_sha,
        startedAt: row.deploy_started_at,
        endsAt: deployEndsAt(row.deploy_started_at),
        nextCheckAt: row.deploy_status === 'tracking' ? row.deploy_next_check_at : null,
        checks: row.deploy_wakeups,
        ...(row.deploy_status === 'succeeded' && row.deploy_marked_done_at ? { markedDoneAt: row.deploy_marked_done_at } : {}),
      }
      : null,
    reviewRequest: toReviewRequestState(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const PROGRESS_TEXT = 300;
const PROGRESS_STAGES = 16;

const clip = (value: string | null | undefined, max = PROGRESS_TEXT): string | undefined =>
  (value?.trim() ? value.trim().slice(0, max) : undefined);

/** How far a drive got, for the project PR list; see `PrDriveProgress`. */
export function toDriveProgress(drive: PrAutoDriveState): PrDriveProgress {
  const detail = clip(drive.lastError) ?? clip(drive.lastSummary?.detail);
  const request = drive.reviewRequest;
  const report = drive.deploy?.report ?? null;
  const summary = clip(report?.summary, 600);
  return {
    wakeups: drive.wakeups,
    maxWakeups: drive.maxWakeups,
    ...(detail ? { detail } : {}),
    ...(drive.lastError ? { failed: true } : {}),
    ...(request
      ? {
        reviewRequest: {
          state: request.state,
          at: request.at,
          ...(request.chatTopic ? { chatTopic: request.chatTopic } : {}),
          ...(request.messageUrl ? { messageUrl: request.messageUrl } : {}),
          ...(request.again ? { again: true } : {}),
          ...(request.remindedAt ? { remindedAt: request.remindedAt } : {}),
        },
      }
      : {}),
    ...(drive.deploy
      ? {
        deploy: {
          status: drive.deploy.status,
          ...(summary ? { summary } : {}),
          stages: (report?.stages ?? []).slice(0, PROGRESS_STAGES).map((stage) => {
            const stageDetail = clip(stage.detail);
            return {
              name: stage.name,
              state: stage.state,
              ...(stage.e2e ? { e2e: stage.e2e } : {}),
              ...(stageDetail ? { detail: stageDetail } : {}),
              ...(stage.url ? { url: stage.url } : {}),
            };
          }),
          ...(report?.reportedAt ? { reportedAt: report.reportedAt } : {}),
          ...(drive.deploy.endsAt ? { endsAt: drive.deploy.endsAt } : {}),
          nextCheckAt: drive.deploy.nextCheckAt,
          checks: drive.deploy.checks,
          ...(drive.deploy.markedDoneAt ? { markedDoneAt: drive.deploy.markedDoneAt } : {}),
        },
      }
      : {}),
  };
}

/** A session's drives as its PR report and the project PR lookup list them. */
export function listReportedDrives(sessionId: string): SessionPullRequestsLookup['drives'] {
  return prAutoDrivesDb.listForSession(sessionId).map((row) => {
    const drive = toPrAutoDriveState(row);
    return { prUrl: drive.prUrl, status: drive.status, workerSessionId: drive.workerSessionId, progress: toDriveProgress(drive) };
  });
}

export function announcePrAutoDriveChanged(sessionId: string): void {
  try {
    // The main node's PR list shows the session's drives too.
    prReportOutboxDb.markDirty([sessionId], Date.now(), true);
  } catch {
    // Reported with the session's next activity instead.
  }
  const frame = JSON.stringify({
    kind: 'pr_auto_drive_changed',
    sessionId,
    timestamp: new Date().toISOString(),
  });

  connectedClients.forEach((client) => {
    if (client.readyState !== WS_OPEN_STATE) {
      return;
    }
    try {
      client.send(frame);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[PrAutoDrive] Failed to announce a change', { sessionId, error: message });
    }
  });
}

/** Writes a patch and tells the owning session's clients, returning the new state. */
type DrivePatch = Parameters<typeof prAutoDrivesDb.updateInspection>[1];

/** The drive as it is now, when the user ended what a pass works on (stopped it, or marked the rollout done) after the pass read `row`; else null. */
function stoppedSince(row: PrAutoDriveRow): PrAutoDriveRow | null {
  const current = prAutoDrivesDb.getById(row.id);
  const stopped = isPrActive(row) ? current?.status === 'stopped'
    : row.deploy_status === 'tracking' && current?.deploy_status !== 'tracking';
  return stopped ? current : null;
}

/**
 * Writes what a pass found. Looking at a PR takes seconds, so the user may
 * have stopped the drive meanwhile; that stands, and only what the pass
 * learned about the PR is kept (a merge or close included).
 */
function recordPass(row: PrAutoDriveRow, patch: DrivePatch): PrAutoDriveRow | null {
  if (!stoppedSince(row)) return prAutoDrivesDb.updateInspection(row.id, patch);
  const {
    status, lastError: _error, workerTurn: _turn, workerTurnAt: _turnAt,
    deployStatus: _deploy, deployStartedAt: _started, deployNextCheckAt: _next, ...found
  } = patch;
  return prAutoDrivesDb.updateInspection(row.id, {
    ...found,
    ...(status === 'merged' || status === 'closed' ? { status } : {}),
  });
}

function applyPatch(row: PrAutoDriveRow, patch: DrivePatch): PrAutoDriveState | null {
  const updated = recordPass(row, patch);
  if (updated) announcePrAutoDriveChanged(row.session_id);
  return updated ? toPrAutoDriveState(updated) : null;
}

/**
 * Resolves the turn options for a detached PR Auto-Drive wakeup.
 *
 * PR Auto-Drive runs autonomously without an interactive user watching every tool call,
 * so it uses `bypassPermissions` whenever the provider supports it (except Claude under
 * root outside a sandbox, where the Claude CLI refuses bypass mode on launch).
 */
export async function resolveDriveTurnOptions(
  provider: LLMProvider,
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
  uid: number | undefined = process.getuid?.(),
): Promise<Record<string, unknown>> {
  const options: Record<string, unknown> = {};
  try {
    const selection = await providerModelsService.resolveSessionModel(provider, { sessionId });
    if (selection.model) options.model = selection.model;
    if (selection.effort) options.effort = selection.effort;
  } catch {
    // Let the provider use its configured default when model lookup fails.
  }

  const capabilities = providerCapabilitiesService.getProviderCapabilities(provider);
  const canBypass = capabilities.permissionModes.includes('bypassPermissions')
    && !(provider === 'claude' && claudeCodeRefusesBypassPermissions(env, uid));
  if (canBypass) {
    options.permissionMode = 'bypassPermissions';
    if (provider === 'cursor') {
      options.skipPermissions = true;
    }
  } else if (capabilities.defaultPermissionMode && capabilities.defaultPermissionMode !== 'bypassPermissions') {
    options.permissionMode = capabilities.defaultPermissionMode;
  } else {
    options.permissionMode = 'default';
  }
  return options;
}

function normalizeConfigInput(raw?: Partial<PrAutoDriveConfig>): PrAutoDriveConfig {
  return {
    fixCi: raw?.fixCi !== false,
    addressComments: raw?.addressComments !== false,
    resolveConflicts: raw?.resolveConflicts !== false,
    autoMerge: raw?.autoMerge !== false,
    trackDeployment: raw?.trackDeployment === true,
    requestReview: raw?.requestReview !== false,
  };
}

type ParentSession = NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;

function workerContext(parent: ParentSession, skill: string): PrDriveWorkerContext {
  return {
    parentSessionId: parent.session_id,
    parentTitle: parent.custom_name?.trim() || null,
    parentPath: parent.project_path ?? '',
    skillFile: codeyBundledSkillFile(skill),
  };
}

function workerTitle(row: PrAutoDriveRow): string {
  const title = `PR #${row.pr_number}${row.title ? ` · ${row.title}` : ''}`;
  return title.length > MAX_WORKER_TITLE_CHARS ? `${title.slice(0, MAX_WORKER_TITLE_CHARS - 1)}…` : title;
}

/**
 * The drive's background worker: a child session of the one that made the PR,
 * on the same harness and in the same directory, created on first use. The
 * owning session is never sent a turn, so the user keeps working there.
 */
function ensureWorkerSession(row: PrAutoDriveRow, parent: ParentSession, firstPrompt: string): { sessionId: string; created: boolean } {
  if (row.worker_session_id) {
    const existing = sessionsDb.getSessionById(row.worker_session_id);
    if (existing && !existing.isArchived) {
      return { sessionId: existing.session_id, created: false };
    }
  }
  const { sessionId } = sessionsService.createAppSession(parent.provider as LLMProvider, parent.project_path ?? '', firstPrompt, {
    parentSessionId: parent.session_id,
  });
  sessionsDb.updateSessionCustomName(sessionId, workerTitle(row));
  prAutoDrivesDb.updateInspection(row.id, { workerSessionId: sessionId });
  void broadcastSessionUpserted(sessionId).catch(() => {
    // The sidebar picks the session up from its first run anyway.
  });
  return { sessionId, created: true };
}

type WorkerTurnResult = { started: true; state: PrAutoDriveState | null } | { started: false; busy: boolean; error: string | null };

/**
 * Sends one drive turn to the worker session. The turn kind is recorded first,
 * so the reply is read when the turn ends even across a restart.
 */
async function runWorkerTurn(
  row: PrAutoDriveRow,
  parent: ParentSession,
  kind: 'pr' | 'deploy',
  prompt: string,
  runtime: ProviderRuntimeGateway,
  deps: PrAutoDriveDeps,
  patch: DrivePatch,
): Promise<WorkerTurnResult> {
  const nowMs = (deps.now ?? Date.now)();
  const worker = ensureWorkerSession(row, parent, prompt);
  const provider = parent.provider as LLMProvider;
  // A new worker starts on the owning session's model; afterwards it keeps its own.
  const turnOptions = await resolveDriveTurnOptions(provider, worker.created ? parent.session_id : worker.sessionId);
  const runTurn = deps.runTurn ?? runDetachedChatTurn;
  if (stoppedSince(row)) return { started: false, busy: false, error: null };

  const startedRow = prAutoDrivesDb.updateInspection(row.id, {
    ...patch,
    workerTurn: kind,
    workerTurnAt: new Date(nowMs).toISOString(),
  });
  settleAttemptsByDriveId.delete(row.id);
  if (startedRow) announcePrAutoDriveChanged(row.session_id);

  const turnPromise = runTurn(
    { sessionId: worker.sessionId, userId: row.user_id, content: prompt, options: turnOptions },
    { runtime },
  );

  // Observe an immediate refusal (e.g. the user just started a turn in the worker); otherwise let it run detached.
  const quickResult = await Promise.race([
    turnPromise.then((res) => ({ settled: true as const, res })),
    new Promise<{ settled: false }>((resolve) => setTimeout(() => resolve({ settled: false }), TURN_START_RACE_MS)),
  ]);
  if (quickResult.settled && !quickResult.res.started) {
    prAutoDrivesDb.updateInspection(row.id, { workerTurn: null });
    return {
      started: false,
      busy: quickResult.res.error === 'A run was already in progress for this session.',
      error: quickResult.res.error,
    };
  }

  // Stopped while the turn was starting: the stop may have come before there was a run to end.
  const stopped = stoppedSince(row);
  if (stopped) {
    await endWorkerWork({ ...stopped, worker_turn: kind }, runtime);
    return { started: true, state: toPrAutoDriveState(stopped, runtime) };
  }

  if (deps.settleWhenTurnEnds === false) {
    return { started: true, state: startedRow ? toPrAutoDriveState(startedRow, runtime) : null };
  }
  // Read the reply as soon as the turn ends; the regular poll is the fallback.
  void turnPromise
    .catch(() => undefined)
    .then(() => new Promise((resolve) => { setTimeout(resolve, SETTLE_DELAY_MS).unref(); }))
    .then(() => pollSinglePrAutoDrive(row.id, deps))
    .catch((error: unknown) => {
      console.error('[PrAutoDrive] Reading the worker reply failed:', error instanceof Error ? error.message : String(error));
    });

  return { started: true, state: startedRow ? toPrAutoDriveState(startedRow, runtime) : null };
}

function clampCheckMinutes(minutes: number | undefined): number {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return DEFAULT_DEPLOY_CHECK_MINUTES;
  return Math.min(MAX_DEPLOY_CHECK_MINUTES, Math.max(MIN_DEPLOY_CHECK_MINUTES, Math.round(minutes)));
}

/** When 深化落实 stops following the rollout: a week after it started. */
function deployEndsAt(startedAt: string | null): string | null {
  const started = startedAt ? Date.parse(startedAt) : NaN;
  return Number.isFinite(started) ? new Date(started + MAX_DEPLOY_DAYS * 86_400_000).toISOString() : null;
}

/**
 * The next deployment check, `minutes` from now. One that would fall after the
 * week is moved to its end; null when the week is over, or so nearly over
 * that a last check would come right after this one.
 */
function nextDeployCheckAt(row: PrAutoDriveRow, nowMs: number, minutes: number): string | null {
  const next = nowMs + minutes * 60_000;
  const endsAt = Date.parse(deployEndsAt(row.deploy_started_at) ?? '');
  if (!Number.isFinite(endsAt) || next <= endsAt) return new Date(next).toISOString();
  return endsAt - nowMs >= LAST_DEPLOY_CHECK_GAP_MINUTES * 60_000 ? new Date(endsAt).toISOString() : null;
}

const DEPLOY_WEEK_OVER = `Followed the rollout for ${MAX_DEPLOY_DAYS} days without seeing it through. Start 深化落实 again to keep following it.`;

/**
 * Reads the reply of a drive turn that has ended and acts on what the worker
 * reported: a deployment report schedules the next check, `needs_human`
 * pauses the drive. Returns the updated row, or the same row while the turn
 * still runs or its reply has not reached the transcript yet.
 */
async function settleWorkerTurn(
  row: PrAutoDriveRow,
  runtime: ProviderRuntimeGateway | undefined,
  deps: PrAutoDriveDeps,
): Promise<PrAutoDriveRow> {
  if (!row.worker_turn || !row.worker_session_id) return row;
  if (isSessionBusy(row.worker_session_id, runtime)) return row;

  let reply: WorkerReply = { text: '', at: null };
  try {
    reply = await (deps.readReply ?? readWorkerReply)(row.worker_session_id);
  } catch (error) {
    console.error('[PrAutoDrive] Could not read the worker reply:', error instanceof Error ? error.message : String(error));
  }
  const turnAt = row.worker_turn_at ? Date.parse(row.worker_turn_at) : NaN;
  const replyAt = reply.at ? Date.parse(reply.at) : NaN;
  const fresh = Boolean(reply.text) && (!Number.isFinite(turnAt) || !Number.isFinite(replyAt) || replyAt >= turnAt - 1_000);
  if (!fresh) {
    const attempts = (settleAttemptsByDriveId.get(row.id) ?? 0) + 1;
    settleAttemptsByDriveId.set(row.id, attempts);
    if (attempts < MAX_SETTLE_ATTEMPTS) return row;
  }
  settleAttemptsByDriveId.delete(row.id);
  const text = fresh ? reply.text : '';
  const nowMs = (deps.now ?? Date.now)();

  if (row.worker_turn === 'deploy') {
    const report = parseDeployReport(text, new Date(nowMs).toISOString());
    const tracking = row.deploy_status === 'tracking';
    if (report) {
      const previousMap = parseDeployReportJson(row.deploy_report_json)?.map;
      const nextCheckAt = report.state === 'tracking'
        ? nextDeployCheckAt(row, nowMs, clampCheckMinutes(report.nextCheckMinutes))
        : null;
      const weekOver = report.state === 'tracking' && !nextCheckAt;
      return recordPass(row, {
        workerTurn: null,
        deployReport: report.map || !previousMap ? report : { ...report, map: previousMap },
        deployFailures: 0,
        lastError: weekOver && tracking ? DEPLOY_WEEK_OVER : null,
        // The user may have stopped tracking while the check ran; that stands.
        ...(tracking ? { deployStatus: weekOver ? 'error' as const : report.state, deployNextCheckAt: nextCheckAt } : {}),
      }) ?? row;
    }
    const failures = row.deploy_failures + 1;
    const retryAt = failures < MAX_DEPLOY_FAILURES ? nextDeployCheckAt(row, nowMs, MISSING_REPORT_RETRY_MINUTES) : null;
    return recordPass(row, {
      workerTurn: null,
      deployFailures: failures,
      lastError: retryAt
        ? 'The background worker\'s last deployment check ended without a status report; checking again shortly.'
        : failures >= MAX_DEPLOY_FAILURES
          ? `The background worker ended ${failures} deployment checks in a row without a status report. Open its session to see why.`
          : `The background worker's last deployment check ended without a status report. ${DEPLOY_WEEK_OVER}`,
      ...(tracking
        ? (retryAt ? { deployNextCheckAt: retryAt } : { deployStatus: 'error' as const, deployNextCheckAt: null })
        : {}),
    }) ?? row;
  }

  const status = parsePrWorkerStatus(text);
  if (status?.state === 'needs_human' && isPrActive(row)) {
    return recordPass(row, {
      workerTurn: null,
      status: 'error',
      lastError: status.summary || 'The background worker needs your decision; open its session.',
    }) ?? row;
  }
  return recordPass(row, {
    workerTurn: null,
    ...(row.status === 'driving' ? { status: 'watching' as const } : {}),
  }) ?? row;
}

/**
 * Evaluates a single active PR auto-drive row once: reads a finished worker
 * turn, inspects the PR, transitions terminal states, triggers native
 * auto-merge / completion when unblocked, wakes the background worker when
 * new actionable blockers appeared, and after the merge runs the scheduled
 * deployment checks.
 */
export async function pollSinglePrAutoDrive(
  driveId: string,
  deps: PrAutoDriveDeps = {},
): Promise<PrAutoDriveState | null> {
  if (inFlightDriveIds.has(driveId)) {
    const current = prAutoDrivesDb.getById(driveId);
    return current ? toPrAutoDriveState(current) : null;
  }

  inFlightDriveIds.add(driveId);
  try {
    let row = prAutoDrivesDb.getById(driveId);
    if (!row || (!isRowActive(row) && !row.worker_turn)) {
      return row ? toPrAutoDriveState(row) : null;
    }

    const runtime = deps.runtime ?? configuredRuntime ?? undefined;
    const parent = sessionsDb.getSessionById(row.session_id);
    if (!parent) {
      return applyPatch(row, {
        ...(isPrActive(row) ? { status: 'stopped' as const } : {}),
        ...(row.deploy_status === 'tracking' ? { deployStatus: 'stopped' as const } : {}),
        workerTurn: null,
        lastError: 'Session no longer exists.',
      });
    }

    if (row.worker_turn) {
      const before = row;
      row = await settleWorkerTurn(row, runtime, deps);
      if (row !== before) announcePrAutoDriveChanged(row.session_id);
      if (row.worker_turn) {
        if (isPrActive(row) && row.worker_turn === 'pr' && row.status !== 'driving') {
          return applyPatch(row, { status: 'driving' });
        }
        return toPrAutoDriveState(row, runtime);
      }
      if (!isRowActive(row)) return toPrAutoDriveState(row, runtime);
    }

    if (isPrActive(row)) {
      return await drivePullRequest(row, parent, runtime, deps);
    }
    return await checkDeployment(row, parent, runtime, deps);
  } finally {
    inFlightDriveIds.delete(driveId);
  }
}

async function drivePullRequest(
  row: PrAutoDriveRow,
  parent: ParentSession,
  runtime: ProviderRuntimeGateway | undefined,
  deps: PrAutoDriveDeps,
): Promise<PrAutoDriveState | null> {
  const nowMs = (deps.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const config = parseConfig(row.config_json);
  const cwd = parent.project_path?.trim() || undefined;

  // The user may be talking to the worker session directly; don't stack a drive turn on top.
  if (row.worker_session_id && isSessionBusy(row.worker_session_id, runtime)) {
    return row.status === 'driving' ? toPrAutoDriveState(row, runtime) : applyPatch(row, { status: 'driving' });
  }

  const inspectFn = deps.inspectPr
    ?? ((url: string, opts?: { cwd?: string }) => inspectPullRequest(url, { cwd: opts?.cwd, deps: deps.inspectorDeps }));

  let snapshot: PrInspectionSnapshot;
  try {
    snapshot = await inspectFn(row.pr_url, { cwd });
    consecutiveErrorsByDriveId.delete(row.id);
  } catch (error) {
    const errCount = (consecutiveErrorsByDriveId.get(row.id) ?? 0) + 1;
    consecutiveErrorsByDriveId.set(row.id, errCount);
    const message = error instanceof Error ? error.message : String(error);
    return applyPatch(row, {
      status: errCount >= MAX_CONSECUTIVE_INSPECT_ERRORS ? 'error' : row.status,
      lastCheckedAt: nowIso,
      lastError: message.slice(0, 500),
    });
  }

  recordPullRequestSnapshot(snapshot, nowIso, nowMs);
  // Stopped while the PR was read: don't merge it, ask for a review or wake the worker any more.
  const stoppedMeanwhile = snapshot.prState === 'open' ? stoppedSince(row) : null;
  if (stoppedMeanwhile) return toPrAutoDriveState(stoppedMeanwhile, runtime);
  const summary = buildSummaryFromSnapshot(snapshot);
  const basePatch = {
    title: snapshot.title ?? row.title,
    repository: snapshot.target.repository ?? row.repository,
    lastHeadSha: snapshot.headSha,
    lastCheckedAt: nowIso,
    lastError: null,
  };

  // 1. Terminal PR states. A merge with 深化落实 on hands over to deployment tracking.
  if (snapshot.prState === 'merged' || snapshot.prState === 'closed') {
    const startTracking = snapshot.prState === 'merged' && config.trackDeployment && !row.deploy_status;
    const updated = recordPass(row, {
      ...basePatch,
      status: snapshot.prState,
      lastSummary: summary,
      ...(snapshot.mergeCommitSha ? { mergeCommitSha: snapshot.mergeCommitSha } : {}),
      ...(startTracking
        ? { deployStatus: 'tracking' as const, deployStartedAt: nowIso, deployNextCheckAt: nowIso, deployFailures: 0 }
        : {}),
    });
    if (updated) announcePrAutoDriveChanged(row.session_id);
    if (updated && startTracking && updated.deploy_status === 'tracking') {
      return checkDeployment(updated, parent, runtime, deps);
    }
    return updated ? toPrAutoDriveState(updated, runtime) : null;
  }

  // 2. Check actionable blockers (conflicts, failed CI, unresolved review comments).
  const fingerprint = computeBlockerFingerprint(snapshot, config);
  if (fingerprint) {
    const fingerprintChanged = fingerprint !== row.last_fingerprint;
    const headChanged = Boolean(snapshot.headSha && row.last_head_sha && snapshot.headSha !== row.last_head_sha);

    // Avoid waking on the exact same blocker state while waiting for user/agent or after a previous attempt.
    if (!fingerprintChanged && !headChanged) {
      return applyPatch(row, {
        ...basePatch,
        status: 'watching',
        lastSummary: {
          ...summary,
          detail: 'Blockers unchanged since last wakeup; waiting for updates.',
        },
      });
    }

    if (row.wakeups >= row.max_wakeups) {
      return applyPatch(row, {
        ...basePatch,
        status: 'error',
        lastSummary: summary,
        lastError: `Reached max auto-drive rounds (${row.max_wakeups}). Review the PR and restart if needed.`,
      });
    }

    // Respect cooldown between consecutive wakeups so freshly pushed commits have time to settle.
    if (row.last_wakeup_at) {
      const elapsed = nowMs - Date.parse(row.last_wakeup_at);
      if (Number.isFinite(elapsed) && elapsed < MIN_WAKEUP_COOLDOWN_MS) {
        return applyPatch(row, {
          ...basePatch,
          status: 'watching',
          lastSummary: summary,
        });
      }
    }

    const unavailable = runtimeUnavailable(runtime, parent);
    if (unavailable || !runtime) {
      return applyPatch(row, {
        ...basePatch,
        status: 'error',
        lastSummary: summary,
        lastError: unavailable ?? 'Provider runtime is not initialized.',
      });
    }

    const nextRound = row.wakeups + 1;
    const prompt = buildPrDriveWakeupPrompt(
      snapshot,
      config,
      nextRound,
      row.max_wakeups,
      workerContext(parent, CODEY_PR_SHEPHERD_SKILL),
    );
    // Persist driving state and fingerprint before launching the turn to prevent duplicate wakeups.
    const result = await runWorkerTurn(row, parent, 'pr', prompt, runtime, deps, {
      ...basePatch,
      status: 'driving',
      lastFingerprint: fingerprint,
      lastWakeupAt: nowIso,
      incrementWakeups: true,
      lastSummary: {
        ...summary,
        detail: `Triggered round ${nextRound}/${row.max_wakeups} in the background worker.`,
      },
    });
    if (!result.started) {
      return applyPatch(row, {
        status: result.busy ? 'driving' : 'watching',
        lastFingerprint: result.busy ? row.last_fingerprint : fingerprint,
        lastError: result.busy ? null : result.error,
      });
    }
    return result.state;
  }

  // 3. No actionable blockers (no conflicts, no failed CI, no unresolved review threads).
  const hasPendingCi = summary.ciPending > 0;
  const reviewPatch = await requestReviewWhenReady(row, snapshot, summary, config, deps, nowMs);
  if (stoppedSince(row)) return applyPatch(row, reviewPatch);
  // Azure DevOps auto-complete itself waits for every branch policy, builds
  // included, and a "Require a merge strategy" policy only passes once it is
  // set — so it is set as soon as nothing needs fixing. GitHub's auto-merge is
  // still enabled only once CI is green.
  const waitForCi = hasPendingCi && snapshot.target.platform !== 'ado';
  const triggerMergeFn = deps.triggerAutoMerge
    ?? ((snap: PrInspectionSnapshot, opts?: { cwd?: string }) =>
      triggerPrAutoMerge(snap, { cwd: opts?.cwd, deps: deps.inspectorDeps }));

  if (config.autoMerge && !snapshot.isDraft && !waitForCi && (snapshot.canMergeNow || !snapshot.autoMergeEnabled)) {
    // Enable native auto-merge / auto-complete once nothing needs fixing (and, on GitHub, CI is green), or complete immediately if ready.
    try {
      const mergeResult = await triggerMergeFn(snapshot, { cwd });
      const nextSummary: PrAutoDriveSummary = {
        ...summary,
        autoMergeEnabled: mergeResult.enabled || summary.autoMergeEnabled,
        detail: mergeResult.detail,
      };
      const nextStatus = mergeResult.merged
        ? 'merged'
        : !snapshot.approvalSatisfied
          ? 'waiting_approval'
          : 'watching';
      const updated = recordPass(row, {
        ...basePatch,
        ...reviewPatch,
        status: nextStatus,
        lastFingerprint: null,
        lastSummary: nextSummary,
        ...(mergeResult.merged && config.trackDeployment && !row.deploy_status
          // The merge commit is read from the PR on the next look; the worker finds it otherwise.
          ? { deployStatus: 'tracking' as const, deployStartedAt: nowIso, deployNextCheckAt: nowIso, deployFailures: 0 }
          : {}),
      });
      if (updated) announcePrAutoDriveChanged(row.session_id);
      return updated ? toPrAutoDriveState(updated, runtime) : null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return applyPatch(row, {
        ...basePatch,
        ...reviewPatch,
        status: !snapshot.approvalSatisfied ? 'waiting_approval' : 'watching',
        lastFingerprint: null,
        lastSummary: {
          ...summary,
          detail: `Auto-merge could not be enabled automatically: ${message.slice(0, 180)}`,
        },
        lastError: message.slice(0, 500),
      });
    }
  }

  const nextStatus = !snapshot.approvalSatisfied && !hasPendingCi
    ? 'waiting_approval'
    : 'watching';
  const nextDetail = snapshot.isDraft
    ? 'PR is still a draft; watching for updates.'
    : hasPendingCi
      ? (snapshot.autoMergeEnabled
        ? `Auto-merge enabled; waiting on ${summary.ciPending} CI check(s)…`
        : `Waiting on ${summary.ciPending} CI check(s)…`)
      : !snapshot.approvalSatisfied
        ? (snapshot.autoMergeEnabled
          ? 'All checks passed; auto-merge enabled, waiting for required approval.'
          : 'All checks passed; waiting for required approval.')
        : snapshot.autoMergeEnabled
          ? 'Auto-merge enabled; waiting for PR completion.'
          : 'All checks passed and no unresolved comments.';

  return applyPatch(row, {
    ...basePatch,
    ...reviewPatch,
    status: nextStatus,
    lastFingerprint: null,
    lastSummary: {
      ...summary,
      detail: nextDetail,
    },
  });
}

type ReviewRequestPatch = {
  reviewRequestState?: PrReviewRequestRowState;
  reviewRequestAt?: string;
  reviewRequestJson?: string;
};

/**
 * Whenever the PR needs a reviewer's approval — open, not a draft, approval
 * missing, CI passed, and nothing the worker has to fix first (conflicts,
 * open threads) — posts it to the user's review chat, so reviewers are
 * asked about a commit that builds. Once per head commit: a new commit that leaves the PR without
 * approval (votes reset on push) asks again, saying so. The first request of
 * a PR is skipped when the chat already links it (posted by hand); a commit
 * another drive of the same PR already asked about is not asked twice. A
 * failed post is retried a few times, minutes apart. A commit still without
 * approval after half an hour is brought up once more.
 */
async function requestReviewWhenReady(
  row: PrAutoDriveRow,
  snapshot: PrInspectionSnapshot,
  summary: PrAutoDriveSummary,
  config: PrAutoDriveConfig,
  deps: PrAutoDriveDeps,
  nowMs: number,
): Promise<ReviewRequestPatch> {
  if (!config.requestReview) return {};
  const needsReview = snapshot.prState === 'open'
    && !snapshot.isDraft
    && !snapshot.hasConflicts
    && !snapshot.approvalSatisfied
    && summary.ciFailed === 0
    && summary.ciPending === 0
    && summary.unresolvedComments === 0;
  if (!needsReview) return {};

  const previous = parseReviewRequestJson(row.review_request_json);
  const headSha = snapshot.headSha ?? previous.headSha ?? null;
  const askedBefore = row.review_request_state === 'sent' || row.review_request_state === 'already_posted'
    || Boolean(previous.askedBefore);
  const sameCommit = (previous.headSha ?? null) === headSha;
  if (row.review_request_state === 'sent' || row.review_request_state === 'already_posted') {
    // Requests from before commits were recorded were about the commit there was then: keep it.
    if (previous.headSha === undefined) return { reviewRequestJson: JSON.stringify({ ...previous, headSha, askedBefore: true }) };
    if (sameCommit) return remindOfReview(row, snapshot, previous, deps, nowMs);
  }
  const attempts = row.review_request_state === 'failed' && sameCommit ? previous.attempts ?? 1 : 0;
  if (row.review_request_state === 'failed' && sameCommit) {
    const lastAt = row.review_request_at ? Date.parse(row.review_request_at) : NaN;
    if (attempts >= MAX_REVIEW_REQUEST_ATTEMPTS) return {};
    if (Number.isFinite(lastAt) && nowMs - lastAt < REVIEW_REQUEST_RETRY_MS) return {};
  }

  const chat = reviewChatOf(row, deps);
  if (!chat) return {};
  const at = new Date(nowMs).toISOString();

  const earlier = prAutoDrivesDb.findSentReviewRequest(row.pr_url, row.id);
  const earlierStored = earlier ? parseReviewRequestJson(earlier.review_request_json) : null;
  if (earlier && earlierStored && (earlierStored.headSha ?? null) === headSha) {
    return {
      reviewRequestState: 'already_posted',
      reviewRequestAt: at,
      reviewRequestJson: JSON.stringify({
        chatId: earlierStored.chatId ?? chat.chatId,
        chatTopic: earlierStored.chatTopic ?? chat.topic,
        messageUrl: earlierStored.messageUrl ?? null,
        headSha,
        askedBefore: true,
      }),
    };
  }

  // Asked before, here or in another session: this is a new commit that needs approval again.
  const again = askedBefore || Boolean(earlier);
  try {
    const result = await (deps.requestReview ?? reviewNotifierService.requestReview)(chat, {
      url: row.pr_url,
      platform: row.platform,
      number: row.pr_number,
      title: snapshot.title ?? row.title,
      ...(again ? { again: true, headSha } : {}),
    });
    return {
      reviewRequestState: result.state,
      reviewRequestAt: at,
      reviewRequestJson: JSON.stringify({
        chatId: chat.chatId,
        chatTopic: chat.topic,
        ...(result.state === 'sent' ? { messageId: result.messageId, messageUrl: result.messageUrl } : {}),
        headSha,
        askedBefore: true,
        ...(again ? { again: true } : {}),
        attempts: attempts + 1,
        remindAt: new Date(nowMs + REVIEW_REMINDER_MS).toISOString(),
      }),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[PrAutoDrive] Review request failed:', message);
    return {
      reviewRequestState: 'failed',
      reviewRequestAt: at,
      reviewRequestJson: JSON.stringify({
        chatId: chat.chatId,
        chatTopic: chat.topic,
        error: message.slice(0, 300),
        headSha,
        askedBefore,
        attempts: attempts + 1,
      }),
    };
  }
}

function reviewChatOf(row: PrAutoDriveRow, deps: PrAutoDriveDeps): PrReviewChat | null {
  if (deps.reviewChatFor) return deps.reviewChatFor(row.user_id);
  return reviewNotifierService.isConfigured() ? reviewNotifierService.getReviewChat(row.user_id) : null;
}

/** Brings a commit that still has no approval up in the chat once more, a while after it was asked about. */
async function remindOfReview(
  row: PrAutoDriveRow, snapshot: PrInspectionSnapshot, stored: StoredReviewRequest, deps: PrAutoDriveDeps, nowMs: number,
): Promise<ReviewRequestPatch> {
  const due = Date.parse(stored.remindAt ?? '');
  if (stored.remindedAt || !(nowMs >= due) || nowMs - due > REVIEW_REMINDER_LATEST_MS) return {};
  const chat = reviewChatOf(row, deps);
  if (!chat) return {};
  try {
    await (deps.requestReview ?? reviewNotifierService.requestReview)(chat, {
      url: row.pr_url, platform: row.platform, number: row.pr_number, title: snapshot.title ?? row.title, remind: true,
      waitedMinutes: Math.max(1, Math.round((nowMs - Date.parse(row.review_request_at ?? stored.remindAt!)) / 60_000)),
    });
    return { reviewRequestJson: JSON.stringify({ ...stored, remindedAt: new Date(nowMs).toISOString() }) };
  } catch (error) {
    console.error('[PrAutoDrive] Review reminder failed:', error instanceof Error ? error.message : error);
    return { reviewRequestJson: JSON.stringify({ ...stored, remindAt: new Date(nowMs + REVIEW_REMINDER_MS).toISOString() }) };
  }
}

/** Why the worker cannot run on this node, or null when it can. */
function runtimeUnavailable(runtime: ProviderRuntimeGateway | undefined, parent: ParentSession): string | null {
  if (!runtime) return 'Provider runtime is not initialized.';
  if (!parent.project_path?.trim()) return 'The session has no working directory for a background worker.';
  if (!runtime.hasRuntime(parent.provider as LLMProvider)) {
    return `Provider "${parent.provider}" runtime is unavailable on this node.`;
  }
  return null;
}

/**
 * 深化落实: once the PR merged, wakes the worker every two hours (later when it
 * asks) to follow the change ring by ring and run E2E checks, until it reports
 * the rollout done, failed, or needing the user, or a week has passed.
 */
async function checkDeployment(
  row: PrAutoDriveRow,
  parent: ParentSession,
  runtime: ProviderRuntimeGateway | undefined,
  deps: PrAutoDriveDeps,
): Promise<PrAutoDriveState | null> {
  if (row.deploy_status !== 'tracking') return toPrAutoDriveState(row, runtime);
  const nowMs = (deps.now ?? Date.now)();
  const dueAt = row.deploy_next_check_at ? Date.parse(row.deploy_next_check_at) : NaN;
  // Checks are never scheduled past the week, so a due one still runs: the last
  // one, at the week's end or once the machine is back, says where it stands.
  if (Number.isFinite(dueAt) && dueAt > nowMs) return toPrAutoDriveState(row, runtime);

  if (row.worker_session_id && isSessionBusy(row.worker_session_id, runtime)) {
    return toPrAutoDriveState(row, runtime);
  }
  const unavailable = runtimeUnavailable(runtime, parent);
  if (unavailable || !runtime) {
    return applyPatch(row, { deployStatus: 'error', deployNextCheckAt: null, lastError: unavailable });
  }

  const previous = parseDeployReportJson(row.deploy_report_json);
  const prompt = buildDeployCheckPrompt({
    worker: workerContext(parent, CODEY_DEPLOY_VERIFY_SKILL),
    pr: {
      url: row.pr_url,
      platform: row.platform,
      number: row.pr_number,
      title: row.title,
      repository: row.repository,
    },
    mergeCommitSha: row.merge_commit_sha,
    check: row.deploy_wakeups + 1,
    startedAt: row.deploy_started_at,
    endsAt: deployEndsAt(row.deploy_started_at),
    checkHours: DEFAULT_DEPLOY_CHECK_MINUTES / 60,
    maxCheckHours: MAX_DEPLOY_CHECK_MINUTES / 60,
    previous,
    knownMap: previous?.map || !row.repository ? null : prAutoDrivesDb.findLatestDeployMap(row.repository, row.id),
    missedReport: row.deploy_failures > 0,
  });
  const result = await runWorkerTurn(row, parent, 'deploy', prompt, runtime, deps, {
    incrementDeployWakeups: true,
    deployNextCheckAt: null,
    lastError: null,
  });
  if (!result.started) {
    if (result.busy) return toPrAutoDriveState(row, runtime);
    const retryAt = nextDeployCheckAt(row, nowMs, RETRY_DEPLOY_CHECK_MINUTES);
    return applyPatch(row, retryAt
      ? { deployNextCheckAt: retryAt, lastError: result.error }
      : { deployStatus: 'error', deployNextCheckAt: null, lastError: `${result.error ?? 'The deployment check did not start.'} ${DEPLOY_WEEK_OVER}` });
  }
  return result.state;
}

export async function pollAllActivePrAutoDrives(deps: PrAutoDriveDeps = {}): Promise<number> {
  const active = prAutoDrivesDb.listActive();
  if (active.length === 0) {
    return 0;
  }
  await Promise.all(active.map((row) => pollSinglePrAutoDrive(row.id, deps)));
  return active.length;
}

/**
 * Ends what the drive has going in its worker: the turn running there, and
 * the background tasks and wakeups a turn left behind, which would go on for
 * days. What the user started there themselves is left alone.
 */
async function endWorkerWork(row: PrAutoDriveRow, runtime: ProviderRuntimeGateway | null): Promise<void> {
  const worker = row.worker_session_id ? sessionsDb.getSessionById(row.worker_session_id) : null;
  if (!worker || !runtime) return;
  if (!row.worker_turn && isSessionBusy(worker.session_id, runtime)) return;
  try {
    const run = chatRunRegistry.getRun(worker.session_id);
    if (run?.status === 'running') {
      const aborted = await runtime.abort(run.provider, worker.session_id);
      chatRunRegistry.completeRunIfCurrent(run, { exitCode: aborted ? 0 : 1, aborted: true });
    }
    // Between turns this closes a process that still holds such work; without one it does nothing.
    await runtime.abort(worker.provider as LLMProvider, worker.session_id);
  } catch (error) {
    console.error('[PrAutoDrive] Could not stop the worker:', error instanceof Error ? error.message : String(error));
  }
}

export const prAutoDriveService = {
  listForSession(sessionId: string): PrAutoDriveState[] {
    return prAutoDrivesDb.listForSession(sessionId).map((row) => toPrAutoDriveState(row));
  },

  listForSessions(sessionIds: string[]): PrAutoDriveState[] {
    return prAutoDrivesDb.listForSessions(sessionIds).map((row) => toPrAutoDriveState(row));
  },

  async startDrive(
    input: {
      userId: number;
      sessionId: string;
      prUrl: string;
      title?: string;
      repository?: string;
      config?: Partial<PrAutoDriveConfig>;
      maxWakeups?: number;
    },
    deps: PrAutoDriveDeps = {},
  ): Promise<PrAutoDriveState> {
    const session = sessionsDb.getSessionById(input.sessionId);
    if (!session) {
      throw new AppError(`Session "${input.sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const parsed = parsePullRequestTargetUrl(input.prUrl);
    if (!parsed) {
      throw new AppError('A valid GitHub or Azure DevOps pull request URL is required.', {
        code: 'INVALID_PR_URL',
        statusCode: 400,
      });
    }

    const config = normalizeConfigInput(input.config);
    const maxWakeups = typeof input.maxWakeups === 'number' && Number.isInteger(input.maxWakeups)
      ? Math.max(1, Math.min(30, input.maxWakeups))
      : DEFAULT_MAX_WAKEUPS;

    const row = prAutoDrivesDb.upsertStart({
      userId: input.userId,
      sessionId: input.sessionId,
      prUrl: parsed.url,
      platform: parsed.platform,
      prNumber: parsed.number,
      repository: input.repository?.trim() || parsed.repository,
      title: input.title?.trim() || null,
      config,
      maxWakeups,
    });
    consecutiveErrorsByDriveId.delete(row.id);
    announcePrAutoDriveChanged(row.session_id);

    // Kick off the first inspection immediately in the background (or awaited in tests when deps are injected).
    if (deps.inspectPr || deps.runTurn || deps.triggerAutoMerge) {
      return (await pollSinglePrAutoDrive(row.id, deps)) ?? toPrAutoDriveState(row);
    }

    void pollSinglePrAutoDrive(row.id, deps).catch((error: unknown) => {
      console.error('[PrAutoDrive] Initial poll failed:', error instanceof Error ? error.message : String(error));
    });

    return toPrAutoDriveState(row);
  },

  /** Stops a drive for good, whatever it is at: driving the PR, following its rollout, or waiting for the user. */
  async stopDrive(sessionId: string, prUrl?: string, deps: PrAutoDriveDeps = {}): Promise<PrAutoDriveState[]> {
    const normalizedUrl = prUrl ? (parsePullRequestTargetUrl(prUrl)?.url ?? prUrl.trim()) : undefined;
    const before = normalizedUrl
      ? [prAutoDrivesDb.getBySessionAndPrUrl(sessionId, normalizedUrl)].filter((r): r is PrAutoDriveRow => Boolean(r))
      : prAutoDrivesDb.listForSession(sessionId).filter(isRowActive);
    const runtime = deps.runtime ?? configuredRuntime;

    // Recorded before anything is awaited, so a pass under way sees it (`recordPass`).
    const stopped = prAutoDrivesDb.stop(sessionId, normalizedUrl);
    for (const row of stopped) {
      consecutiveErrorsByDriveId.delete(row.id);
      settleAttemptsByDriveId.delete(row.id);
    }
    if (stopped.length > 0) {
      announcePrAutoDriveChanged(sessionId);
    }
    await Promise.all(before.map((row) => endWorkerWork(row, runtime)));
    return stopped.map((row) => toPrAutoDriveState(row, runtime));
  },

  /**
   * Takes the user's word that a merged PR's rollout is done although not every
   * ring is, for example when the last regions fail for reasons of their own.
   * It is followed no more; the rings keep what the last check found.
   */
  async markRolloutDone(sessionId: string, prUrl: string, deps: PrAutoDriveDeps = {}): Promise<PrAutoDriveState> {
    const row = prAutoDrivesDb.getBySessionAndPrUrl(sessionId, parsePullRequestTargetUrl(prUrl)?.url ?? prUrl.trim());
    if (!row) {
      throw new AppError('This session does not drive that PR.', {
        code: 'PR_AUTO_DRIVE_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (!row.deploy_status) {
      throw new AppError('The rollout of that PR is not being followed.', {
        code: 'PR_ROLLOUT_NOT_TRACKED',
        statusCode: 409,
      });
    }
    const runtime = deps.runtime ?? configuredRuntime;
    // One that went through by itself is done already.
    if (row.deploy_status === 'succeeded') return toPrAutoDriveState(row, runtime);
    // Recorded before anything is awaited, as in `stopDrive`.
    const done = prAutoDrivesDb.updateInspection(row.id, {
      deployStatus: 'succeeded',
      deployMarkedDoneAt: new Date((deps.now ?? Date.now)()).toISOString(),
      deployNextCheckAt: null,
      workerTurn: null,
      lastError: null,
    }) ?? row;
    settleAttemptsByDriveId.delete(row.id);
    announcePrAutoDriveChanged(sessionId);
    await endWorkerWork(row, runtime);
    return toPrAutoDriveState(done, runtime);
  },

  /** Changes what one running drive does — ask for review, merge, follow the rollout — without restarting it. */
  updateDrive(
    sessionId: string,
    prUrl: string,
    change: Partial<Pick<PrAutoDriveConfig, 'requestReview' | 'autoMerge' | 'trackDeployment'>>,
    deps: PrAutoDriveDeps = {},
  ): PrAutoDriveState {
    const normalizedUrl = parsePullRequestTargetUrl(prUrl)?.url ?? prUrl.trim();
    const row = prAutoDrivesDb.getBySessionAndPrUrl(sessionId, normalizedUrl);
    if (!row) {
      throw new AppError('This session does not drive that PR.', {
        code: 'PR_AUTO_DRIVE_NOT_FOUND',
        statusCode: 404,
      });
    }
    const updated = prAutoDrivesDb.updateInspection(row.id, {
      config: { ...parseConfig(row.config_json), ...change },
      // Turning it back on after a failed post tries again.
      ...(change.requestReview && row.review_request_state === 'failed'
        ? { reviewRequestState: null, reviewRequestAt: null, reviewRequestJson: null }
        : {}),
    }) ?? row;
    announcePrAutoDriveChanged(sessionId);
    // A PR that is ready already need not wait for the next poll.
    if (isPrActive(updated) && ((change.requestReview && !updated.review_request_state) || change.autoMerge)) {
      void pollSinglePrAutoDrive(row.id, deps).catch((error: unknown) => {
        console.error('[PrAutoDrive] Poll after changing a drive failed:', error instanceof Error ? error.message : String(error));
      });
    }
    return toPrAutoDriveState(updated);
  },

  /** "Check now": inspects the PR at once, and runs a due-or-not deployment check when the worker is free. */
  async pollNow(sessionId: string, prUrl?: string, deps: PrAutoDriveDeps = {}): Promise<PrAutoDriveState[]> {
    const normalizedUrl = prUrl ? (parsePullRequestTargetUrl(prUrl)?.url ?? prUrl.trim()) : undefined;
    const rows = normalizedUrl
      ? [prAutoDrivesDb.getBySessionAndPrUrl(sessionId, normalizedUrl)].filter((r): r is PrAutoDriveRow => Boolean(r))
      : prAutoDrivesDb.listForSession(sessionId).filter(isRowActive);

    const results: PrAutoDriveState[] = [];
    for (const row of rows) {
      if (row.deploy_status === 'tracking' && !isPrActive(row) && !row.worker_turn) {
        prAutoDrivesDb.updateInspection(row.id, { deployNextCheckAt: new Date((deps.now ?? Date.now)()).toISOString() });
      }
      const updated = await pollSinglePrAutoDrive(row.id, deps);
      if (updated) {
        results.push(updated);
      }
    }
    return results;
  },
};

export function initializePrAutoDriveMonitor(runtime: ProviderRuntimeGateway): void {
  configuredRuntime = runtime;
  if (pollTimer) {
    return;
  }

  const runPass = () => {
    void pollAllActivePrAutoDrives({ runtime }).catch((error: unknown) => {
      console.error('[PrAutoDrive] Poll pass failed:', error instanceof Error ? error.message : String(error));
    });
  };

  // Run one initial catch-up pass shortly after boot so drives active before restart resume promptly.
  setTimeout(runPass, 5_000).unref();
  pollTimer = setInterval(runPass, POLL_INTERVAL_MS);
  pollTimer.unref();
}

export function closePrAutoDriveMonitor(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  configuredRuntime = null;
  inFlightDriveIds.clear();
  consecutiveErrorsByDriveId.clear();
  settleAttemptsByDriveId.clear();
}
