import { prAutoDrivesDb, sessionsDb } from '@/modules/database/index.js';
import type { PrAutoDriveRow } from '@/modules/database/index.js';
import { claudeCodeRefusesBypassPermissions } from '@/modules/providers/services/codey-claude-gateway.service.js';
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
import type { PrInspectionSnapshot, PrInspectorDeps } from '@/modules/providers/services/pr-inspector.service.js';
import {
  WS_OPEN_STATE,
  chatRunRegistry,
  connectedClients,
  runDetachedChatTurn,
} from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type {
  LLMProvider,
  PrAutoDriveConfig,
  PrAutoDriveState,
  PrAutoDriveSummary,
} from '@/shared/index.js';
import { AppError } from '@/shared/index.js';

const POLL_INTERVAL_MS = 45_000;
const MIN_WAKEUP_COOLDOWN_MS = 60_000;
const DEFAULT_MAX_WAKEUPS = 10;
const MAX_CONSECUTIVE_INSPECT_ERRORS = 5;

export const DEFAULT_PR_AUTO_DRIVE_CONFIG: PrAutoDriveConfig = {
  fixCi: true,
  addressComments: true,
  resolveConflicts: true,
  autoMerge: true,
};

type PrAutoDriveDeps = {
  runtime?: ProviderRuntimeGateway;
  inspectPr?: (prUrl: string, options?: { cwd?: string }) => Promise<PrInspectionSnapshot>;
  triggerAutoMerge?: (
    snapshot: PrInspectionSnapshot,
    options?: { cwd?: string },
  ) => Promise<{ enabled: boolean; merged: boolean; detail: string }>;
  runTurn?: typeof runDetachedChatTurn;
  now?: () => number;
  inspectorDeps?: PrInspectorDeps;
};

let pollTimer: ReturnType<typeof setInterval> | null = null;
let configuredRuntime: ProviderRuntimeGateway | null = null;
const inFlightDriveIds = new Set<string>();
const consecutiveErrorsByDriveId = new Map<string, number>();

function parseConfig(raw: string | null | undefined): PrAutoDriveConfig {
  if (!raw) {
    return { ...DEFAULT_PR_AUTO_DRIVE_CONFIG };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<PrAutoDriveConfig>;
    return {
      fixCi: parsed.fixCi !== false,
      addressComments: parsed.addressComments !== false,
      resolveConflicts: parsed.resolveConflicts !== false,
      autoMerge: parsed.autoMerge !== false,
    };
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

export function toPrAutoDriveState(row: PrAutoDriveRow): PrAutoDriveState {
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
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function announcePrAutoDriveChanged(sessionId: string): void {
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

function isSessionBusy(sessionId: string, runtime?: ProviderRuntimeGateway): boolean {
  return chatRunRegistry.isProcessing(sessionId) || runtime?.hasBackgroundWork?.(sessionId) === true;
}

function normalizeConfigInput(raw?: Partial<PrAutoDriveConfig>): PrAutoDriveConfig {
  return {
    fixCi: raw?.fixCi !== false,
    addressComments: raw?.addressComments !== false,
    resolveConflicts: raw?.resolveConflicts !== false,
    autoMerge: raw?.autoMerge !== false,
  };
}

/**
 * Evaluates a single active PR auto-drive row once: inspects the PR, transitions terminal states,
 * triggers native auto-merge / completion when unblocked, or wakes the owning session if new
 * actionable blockers appeared.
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
    const row = prAutoDrivesDb.getById(driveId);
    if (!row || !['watching', 'driving', 'waiting_approval'].includes(row.status)) {
      return row ? toPrAutoDriveState(row) : null;
    }

    const session = sessionsDb.getSessionById(row.session_id);
    if (!session) {
      const stopped = prAutoDrivesDb.updateInspection(row.id, {
        status: 'stopped',
        lastError: 'Session no longer exists.',
      });
      if (stopped) announcePrAutoDriveChanged(row.session_id);
      return stopped ? toPrAutoDriveState(stopped) : null;
    }

    const runtime = deps.runtime ?? configuredRuntime ?? undefined;
    const nowMs = (deps.now ?? Date.now)();
    const nowIso = new Date(nowMs).toISOString();
    const config = parseConfig(row.config_json);
    const cwd = session.project_path?.trim() || undefined;

    // While the owning session is actively running a turn, avoid waking it again or polling wastefully.
    if (isSessionBusy(row.session_id, runtime)) {
      if (row.status !== 'driving') {
        const updated = prAutoDrivesDb.updateInspection(row.id, { status: 'driving' });
        if (updated) announcePrAutoDriveChanged(row.session_id);
        return updated ? toPrAutoDriveState(updated) : null;
      }
      return toPrAutoDriveState(row);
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
      const nextStatus = errCount >= MAX_CONSECUTIVE_INSPECT_ERRORS ? 'error' : row.status;
      const updated = prAutoDrivesDb.updateInspection(row.id, {
        status: nextStatus,
        lastCheckedAt: nowIso,
        lastError: message.slice(0, 500),
      });
      if (updated) announcePrAutoDriveChanged(row.session_id);
      return updated ? toPrAutoDriveState(updated) : null;
    }

    recordPullRequestSnapshot(snapshot, nowIso, nowMs);
    const summary = buildSummaryFromSnapshot(snapshot);
    const basePatch = {
      title: snapshot.title ?? row.title,
      repository: snapshot.target.repository ?? row.repository,
      lastHeadSha: snapshot.headSha,
      lastCheckedAt: nowIso,
      lastError: null,
    };

    // 1. Terminal PR states.
    if (snapshot.prState === 'merged' || snapshot.prState === 'closed') {
      const updated = prAutoDrivesDb.updateInspection(row.id, {
        ...basePatch,
        status: snapshot.prState,
        lastSummary: summary,
      });
      if (updated) announcePrAutoDriveChanged(row.session_id);
      return updated ? toPrAutoDriveState(updated) : null;
    }

    // 2. Check actionable blockers (conflicts, failed CI, unresolved review comments).
    const fingerprint = computeBlockerFingerprint(snapshot, config);
    if (fingerprint) {
      const fingerprintChanged = fingerprint !== row.last_fingerprint;
      const headChanged = Boolean(snapshot.headSha && row.last_head_sha && snapshot.headSha !== row.last_head_sha);

      // Avoid waking on the exact same blocker state while waiting for user/agent or after a previous attempt.
      if (!fingerprintChanged && !headChanged) {
        const updated = prAutoDrivesDb.updateInspection(row.id, {
          ...basePatch,
          status: 'watching',
          lastSummary: {
            ...summary,
            detail: 'Blockers unchanged since last wakeup; waiting for updates.',
          },
        });
        if (updated) announcePrAutoDriveChanged(row.session_id);
        return updated ? toPrAutoDriveState(updated) : null;
      }

      if (row.wakeups >= row.max_wakeups) {
        const updated = prAutoDrivesDb.updateInspection(row.id, {
          ...basePatch,
          status: 'error',
          lastSummary: summary,
          lastError: `Reached max auto-drive rounds (${row.max_wakeups}). Review the PR and restart if needed.`,
        });
        if (updated) announcePrAutoDriveChanged(row.session_id);
        return updated ? toPrAutoDriveState(updated) : null;
      }

      // Respect cooldown between consecutive wakeups so freshly pushed commits have time to settle.
      if (row.last_wakeup_at) {
        const elapsed = nowMs - Date.parse(row.last_wakeup_at);
        if (Number.isFinite(elapsed) && elapsed < MIN_WAKEUP_COOLDOWN_MS) {
          const updated = prAutoDrivesDb.updateInspection(row.id, {
            ...basePatch,
            status: 'watching',
            lastSummary: summary,
          });
          if (updated) announcePrAutoDriveChanged(row.session_id);
          return updated ? toPrAutoDriveState(updated) : null;
        }
      }

      if (!runtime) {
        const updated = prAutoDrivesDb.updateInspection(row.id, {
          ...basePatch,
          status: 'error',
          lastSummary: summary,
          lastError: 'Provider runtime is not initialized.',
        });
        if (updated) announcePrAutoDriveChanged(row.session_id);
        return updated ? toPrAutoDriveState(updated) : null;
      }

      const provider = session.provider as LLMProvider;
      if (!runtime.hasRuntime(provider)) {
        const updated = prAutoDrivesDb.updateInspection(row.id, {
          ...basePatch,
          status: 'error',
          lastSummary: summary,
          lastError: `Provider "${provider}" runtime is unavailable on this node.`,
        });
        if (updated) announcePrAutoDriveChanged(row.session_id);
        return updated ? toPrAutoDriveState(updated) : null;
      }

      const nextRound = row.wakeups + 1;
      const prompt = buildPrDriveWakeupPrompt(snapshot, config, nextRound, row.max_wakeups);
      const turnOptions = await resolveDriveTurnOptions(provider, row.session_id);
      const runTurn = deps.runTurn ?? runDetachedChatTurn;

      // Persist driving state and fingerprint before launching the turn to prevent duplicate wakeups.
      const drivingRow = prAutoDrivesDb.updateInspection(row.id, {
        ...basePatch,
        status: 'driving',
        lastFingerprint: fingerprint,
        lastWakeupAt: nowIso,
        incrementWakeups: true,
        lastSummary: {
          ...summary,
          detail: `Triggered round ${nextRound}/${row.max_wakeups} to address blockers.`,
        },
      });
      if (drivingRow) announcePrAutoDriveChanged(row.session_id);

      const turnPromise = runTurn(
        {
          sessionId: row.session_id,
          userId: row.user_id,
          content: prompt,
          options: turnOptions,
        },
        { runtime },
      );

      // Observe immediate start refusal (e.g. session became busy concurrently); otherwise let the turn run detached.
      const quickResult = await Promise.race([
        turnPromise.then((res) => ({ settled: true as const, res })),
        new Promise<{ settled: false }>((resolve) => setTimeout(() => resolve({ settled: false }), 100)),
      ]);

      if (quickResult.settled && !quickResult.res.started) {
        const raceBusy = quickResult.res.error === 'A run was already in progress for this session.';
        const reverted = prAutoDrivesDb.updateInspection(row.id, {
          status: raceBusy ? 'driving' : 'watching',
          lastFingerprint: raceBusy ? row.last_fingerprint : fingerprint,
          lastError: raceBusy ? null : quickResult.res.error,
        });
        if (reverted) announcePrAutoDriveChanged(row.session_id);
        return reverted ? toPrAutoDriveState(reverted) : null;
      }

      // Attach completion handler so once the turn finishes we return to `watching` cleanly.
      void turnPromise.finally(() => {
        const latest = prAutoDrivesDb.getById(row.id);
        if (latest && latest.status === 'driving') {
          prAutoDrivesDb.updateInspection(row.id, { status: 'watching' });
          announcePrAutoDriveChanged(row.session_id);
        }
      });

      return drivingRow ? toPrAutoDriveState(drivingRow) : null;
    }

    // 3. No actionable blockers (no conflicts, no failed CI, no unresolved review threads).
    const hasPendingCi = summary.ciPending > 0;
    const triggerMergeFn = deps.triggerAutoMerge
      ?? ((snap: PrInspectionSnapshot, opts?: { cwd?: string }) =>
        triggerPrAutoMerge(snap, { cwd: opts?.cwd, deps: deps.inspectorDeps }));

    if (config.autoMerge && !snapshot.isDraft && !hasPendingCi && (snapshot.canMergeNow || !snapshot.autoMergeEnabled)) {
      // Enable native auto-merge / auto-complete once CI is green with no blockers, or complete immediately if ready.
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
        const updated = prAutoDrivesDb.updateInspection(row.id, {
          ...basePatch,
          status: nextStatus,
          lastFingerprint: null,
          lastSummary: nextSummary,
        });
        if (updated) announcePrAutoDriveChanged(row.session_id);
        return updated ? toPrAutoDriveState(updated) : null;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const nextStatus = !snapshot.approvalSatisfied ? 'waiting_approval' : 'watching';
        const updated = prAutoDrivesDb.updateInspection(row.id, {
          ...basePatch,
          status: nextStatus,
          lastFingerprint: null,
          lastSummary: {
            ...summary,
            detail: `Auto-merge could not be enabled automatically: ${message.slice(0, 180)}`,
          },
          lastError: message.slice(0, 500),
        });
        if (updated) announcePrAutoDriveChanged(row.session_id);
        return updated ? toPrAutoDriveState(updated) : null;
      }
    }

    const nextStatus = !snapshot.approvalSatisfied && !hasPendingCi
      ? 'waiting_approval'
      : 'watching';
    const nextDetail = snapshot.isDraft
      ? 'PR is still a draft; watching for updates.'
      : hasPendingCi
        ? `Waiting on ${summary.ciPending} CI check(s)…`
        : !snapshot.approvalSatisfied
          ? (snapshot.autoMergeEnabled
            ? 'All checks passed; auto-merge enabled, waiting for required approval.'
            : 'All checks passed; waiting for required approval.')
          : snapshot.autoMergeEnabled
            ? 'Auto-merge enabled; waiting for PR completion.'
            : 'All checks passed and no unresolved comments.';

    const updated = prAutoDrivesDb.updateInspection(row.id, {
      ...basePatch,
      status: nextStatus,
      lastFingerprint: null,
      lastSummary: {
        ...summary,
        detail: nextDetail,
      },
    });
    if (updated) announcePrAutoDriveChanged(row.session_id);
    return updated ? toPrAutoDriveState(updated) : null;
  } finally {
    inFlightDriveIds.delete(driveId);
  }
}

export async function pollAllActivePrAutoDrives(deps: PrAutoDriveDeps = {}): Promise<number> {
  const active = prAutoDrivesDb.listActive();
  if (active.length === 0) {
    return 0;
  }
  await Promise.all(active.map((row) => pollSinglePrAutoDrive(row.id, deps)));
  return active.length;
}

export const prAutoDriveService = {
  listForSession(sessionId: string): PrAutoDriveState[] {
    return prAutoDrivesDb.listForSession(sessionId).map(toPrAutoDriveState);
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

  stopDrive(sessionId: string, prUrl?: string): PrAutoDriveState[] {
    const normalizedUrl = prUrl ? (parsePullRequestTargetUrl(prUrl)?.url ?? prUrl.trim()) : undefined;
    const stopped = prAutoDrivesDb.stop(sessionId, normalizedUrl);
    for (const row of stopped) {
      consecutiveErrorsByDriveId.delete(row.id);
    }
    if (stopped.length > 0) {
      announcePrAutoDriveChanged(sessionId);
    }
    return stopped.map(toPrAutoDriveState);
  },

  async pollNow(sessionId: string, prUrl?: string, deps: PrAutoDriveDeps = {}): Promise<PrAutoDriveState[]> {
    const normalizedUrl = prUrl ? (parsePullRequestTargetUrl(prUrl)?.url ?? prUrl.trim()) : undefined;
    const rows = normalizedUrl
      ? [prAutoDrivesDb.getBySessionAndPrUrl(sessionId, normalizedUrl)].filter((r): r is PrAutoDriveRow => Boolean(r))
      : prAutoDrivesDb.listForSession(sessionId).filter((r) => ['watching', 'driving', 'waiting_approval'].includes(r.status));

    const results: PrAutoDriveState[] = [];
    for (const row of rows) {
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
}
