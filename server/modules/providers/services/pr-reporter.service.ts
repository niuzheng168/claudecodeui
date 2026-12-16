import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import { appConfigDb, prReportOutboxDb, sessionsDb } from '@/modules/database/index.js';
import type { PrReportOutboxRow } from '@/modules/database/index.js';
import type { SessionPullRequest, SessionPullRequestsLookup } from '@/shared/index.js';

import { PR_INDEX_VERSION, sessionPullRequestsService } from './session-pull-requests.service.js';

/**
 * Tells the owner's main node which PRs this machine's sessions created or
 * were linked to, through the Portal (`POST /api/v1/pull-requests/reports`),
 * so a project's PR list is read from the main node instead of every
 * transcript on every machine.
 *
 * Every session is looked at once, then again whenever it was active (its
 * `updated_at` moved), a PR was linked to it by hand or one of its Auto-Land
 * drives changed. A busy session waits until it has been quiet for a minute,
 * or ten minutes at most. Only lists that changed are sent; a session that
 * no longer lists any PR (or was deleted) is sent empty so the main node
 * forgets it. Once nothing is left to send the machine says it is complete:
 * the main node then answers for all of its sessions.
 *
 * The Portal's reply names the main node. When it changes, the new one has
 * none of this machine's reports: everything with PRs is sent again, the
 * first report asking it to drop whatever it had from this machine.
 *
 * When PRs are read from transcripts differently (`PR_INDEX_VERSION`), or a
 * report says more (`REPORT_FORMAT`), every session is looked at again and
 * the lists that now differ are sent.
 */

const TICK_MS = 15_000;
const SWEEP_MS = 60_000;
const QUIET_MS = 60_000;
const OVERDUE_MS = 10 * 60_000;
const BATCH_SESSIONS = 25;
/** A tick keeps taking batches for this long, so a first full report does not take hours. */
const TICK_WORK_MS = 10_000;
const LOOKUP_BUDGET_MS = 5 * 60_000;
/** The Portal takes 64 KiB per request. */
const MAX_REPORT_BYTES = 48 * 1024;
const MAX_SESSION_BYTES = 40 * 1024;
const RETRY_BASE_MS = 15_000;
const RETRY_MAX_MS = 5 * 60_000;
/** An older Portal, or a machine it does not take reports from. */
const REFUSED_STATUSES = new Set([401, 403, 404, 405]);
const REFUSED_PAUSE_MS = 60 * 60_000;
/** No main node chosen yet, or one too old to keep reports. */
const NO_MAIN_PAUSE_MS = 15 * 60_000;
const UNACCEPTABLE_STATUSES = new Set([400, 413]);
/** A machine with nothing to report still asks now and then, to notice a new main node. */
const HEARTBEAT_MS = 60 * 60_000;
const MAIN_NODE_KEY = 'pr_reports_main_node';
const COMPLETE_FOR_KEY = 'pr_reports_complete_for';
const INDEX_VERSION_KEY = 'pr_reports_index_version';
/** Bumped when reports carry more (2: drive progress; 3: when deployment tracking ends). */
const REPORT_FORMAT = 3;
// Read when used: the PR service is still loading while this module is (they import each other through the providers index).
const reportedVersion = () => `${PR_INDEX_VERSION}/${REPORT_FORMAT}`;

type ReportedDrive = SessionPullRequestsLookup['drives'][number];

export type PrReportEntry = {
  sessionId: string;
  projectPath: string | null;
  createdAt?: string;
  pullRequests: SessionPullRequest[];
  drives: ReportedDrive[];
};

export type PrReport = { sessions: PrReportEntry[]; complete: boolean; reset: boolean };

export type PrReporterDeps = {
  send: (report: PrReport) => Promise<unknown>;
  lookup?: (sessionIds: string[]) => Promise<SessionPullRequestsLookup[]>;
  now?: () => number;
};

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

function isoTime(value?: string | null): string | undefined {
  if (!value) return undefined;
  const time = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(' ', 'T')}Z` : value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

/** What the main node is told about a session; too long a list loses its statuses, then its oldest PRs. */
export function buildReportEntry(
  sessionId: string,
  lookup: SessionPullRequestsLookup | undefined,
  session: { project_path?: string | null; created_at?: string | null } | null,
): PrReportEntry {
  const createdAt = isoTime(session?.created_at);
  const entry: PrReportEntry = {
    sessionId,
    projectPath: session?.project_path?.trim() || null,
    ...(createdAt ? { createdAt } : {}),
    pullRequests: lookup?.found ? lookup.pullRequests : [],
    drives: lookup?.found ? lookup.drives : [],
  };
  if (bytes(entry) > MAX_SESSION_BYTES) {
    entry.pullRequests = entry.pullRequests.map(({ status: _status, ...pr }) => pr);
  }
  // Then the notes on deployment stages, then the drives' progress.
  if (bytes(entry) > MAX_SESSION_BYTES) {
    entry.drives = entry.drives.map((drive) => (drive.progress?.deploy
      ? {
        ...drive,
        progress: {
          ...drive.progress,
          deploy: { ...drive.progress.deploy, stages: drive.progress.deploy.stages.map(({ detail: _detail, ...stage }) => stage) },
        },
      }
      : drive));
  }
  if (bytes(entry) > MAX_SESSION_BYTES) {
    entry.drives = entry.drives.map(({ progress: _progress, ...drive }) => drive);
  }
  while (entry.pullRequests.length > 0 && bytes(entry) > MAX_SESSION_BYTES) {
    entry.pullRequests = entry.pullRequests.slice(0, -1);
  }
  return entry;
}

/** Names what an entry says; null when it lists nothing. When a status was checked does not count. */
export function reportEntryHash(entry: PrReportEntry): string | null {
  if (entry.pullRequests.length === 0 && entry.drives.length === 0) return null;
  const pullRequests = entry.pullRequests.map((pr) => {
    if (!pr.status) return pr;
    const { checkedAt: _checkedAt, ...status } = pr.status;
    return { ...pr, status };
  });
  return createHash('sha256')
    .update(JSON.stringify([entry.projectPath, pullRequests, entry.drives]))
    .digest('hex')
    .slice(0, 32);
}

export class PrReporter {
  private failures = 0;
  private retryAt = 0;
  private pausedUntil = 0;
  private nextSweepAt = 0;
  private lastReportAt = 0;
  private readonly now: () => number;
  private readonly lookup: (sessionIds: string[]) => Promise<SessionPullRequestsLookup[]>;

  constructor(private readonly deps: PrReporterDeps) {
    this.now = deps.now ?? Date.now;
    this.lookup = deps.lookup ?? ((sessionIds) => sessionPullRequestsService.lookupSessions(sessionIds, {
      includeStatus: false,
      budgetMs: LOOKUP_BUDGET_MS,
    }));
  }

  /** The main node this machine's reports are in step with; null before the first report or after it changed. */
  get mainNode(): string | null {
    return appConfigDb.get(MAIN_NODE_KEY) || null;
  }

  async tick(): Promise<void> {
    const started = this.now();
    if (started < this.pausedUntil || started < this.retryAt) return;
    if (started >= this.nextSweepAt) {
      this.nextSweepAt = started + SWEEP_MS;
      prReportOutboxDb.sweep(started);
      if (appConfigDb.get(INDEX_VERSION_KEY) !== reportedVersion()) {
        prReportOutboxDb.markAllDirty(started);
        appConfigDb.set(INDEX_VERSION_KEY, reportedVersion());
      }
    }
    while (this.now() - started < TICK_WORK_MS) {
      const now = this.now();
      const due = prReportOutboxDb.listDue(now - QUIET_MS, now - OVERDUE_MS, BATCH_SESSIONS);
      if (due.length === 0) {
        await this.reportComplete();
        return;
      }
      if (!(await this.reportBatch(due))) return;
    }
  }

  /** Reads and reports one batch; false when the Portal did not take it. */
  private async reportBatch(due: PrReportOutboxRow[]): Promise<boolean> {
    const present = due.filter((row) => row.present).map((row) => row.session_id);
    const lookups = new Map((present.length ? await this.lookup(present) : []).map((lookup) => [lookup.sessionId, lookup]));
    const changed: Array<{ row: PrReportOutboxRow; entry: PrReportEntry; hash: string | null }> = [];
    let read = 0;
    for (const row of due) {
      const lookup = lookups.get(row.session_id);
      // Still being read: it stays due and is looked at again.
      if (row.present && (!lookup || lookup.pending)) continue;
      read += 1;
      const entry = buildReportEntry(row.session_id, lookup, row.present ? sessionsDb.getSessionById(row.session_id) : null);
      const hash = reportEntryHash(entry);
      if (hash === row.reported_hash) prReportOutboxDb.settle(row, hash, this.now());
      else changed.push({ row, entry, hash });
    }

    for (let index = 0; index < changed.length;) {
      const chunk = [changed[index]!];
      let size = bytes(chunk[0]!.entry);
      for (index += 1; index < changed.length; index += 1) {
        const next = bytes(changed[index]!.entry);
        if (size + next > MAX_REPORT_BYTES) break;
        chunk.push(changed[index]!);
        size += next;
      }
      const reset = this.mainNode === null;
      try {
        const reply = await this.deps.send({ sessions: chunk.map((item) => item.entry), complete: false, reset });
        this.failures = 0;
        this.lastReportAt = this.now();
        for (const item of chunk) prReportOutboxDb.settle(item.row, item.hash, this.now());
        this.acceptReply(reply, reset);
      } catch (error) {
        if (!this.handleFailure(error)) return false;
        // Refused as it is, it would be refused again: it goes with its next change.
        console.warn('[PrReports] The Portal refused a report:', error instanceof Error ? error.message : String(error));
        for (const item of chunk) prReportOutboxDb.settle(item.row, item.hash, this.now());
      }
    }
    // Nothing read this time (all still being read): try again on a later tick.
    return read > 0;
  }

  /**
   * Tells the main node, once per main node, that it now has every session of
   * this machine; after that an empty report now and then, whose reply says
   * whether the main node changed.
   */
  private async reportComplete(): Promise<void> {
    if (prReportOutboxDb.countDirty() > 0) return;
    const main = this.mainNode;
    const complete = main === null || appConfigDb.get(COMPLETE_FOR_KEY) !== main;
    if (!complete && this.now() - this.lastReportAt < HEARTBEAT_MS) return;
    const reset = main === null;
    try {
      const reply = await this.deps.send({ sessions: [], complete, reset });
      this.failures = 0;
      this.lastReportAt = this.now();
      const inStep = this.acceptReply(reply, reset);
      if (complete && inStep) appConfigDb.set(COMPLETE_FOR_KEY, inStep);
    } catch (error) {
      // Refused as it is: asking again right away would be refused again.
      if (this.handleFailure(error)) this.pausedUntil = this.now() + REFUSED_PAUSE_MS;
    }
  }

  /** Follows the main node the Portal names; returns it when this machine's reports there are in step. */
  private acceptReply(reply: unknown, wasReset: boolean): string | null {
    const named = (reply as { mainNodeId?: unknown } | null)?.mainNodeId;
    if (typeof named !== 'string' || !named) return null;
    const known = this.mainNode;
    if (known === named) return named;
    if (known === null && wasReset) {
      appConfigDb.set(MAIN_NODE_KEY, named);
      return named;
    }
    // Another main node now: it has none of this machine's reports.
    appConfigDb.set(MAIN_NODE_KEY, '');
    appConfigDb.set(COMPLETE_FOR_KEY, '');
    prReportOutboxDb.forgetReported(this.now());
    return null;
  }

  /** Waits as the failure calls for; true when the report itself was refused and should be dropped. */
  private handleFailure(error: unknown): boolean {
    const status = (error as { status?: unknown })?.status;
    const now = this.now();
    if (typeof status === 'number' && UNACCEPTABLE_STATUSES.has(status)) return true;
    if (typeof status === 'number' && REFUSED_STATUSES.has(status)) {
      this.pausedUntil = now + REFUSED_PAUSE_MS;
    } else if (status === 409) {
      this.pausedUntil = now + NO_MAIN_PAUSE_MS;
    } else {
      this.failures += 1;
      this.retryAt = now + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (this.failures - 1));
    }
    return false;
  }
}

type PortalRequest = (method: string, pathname: string, options: { body?: unknown }) => Promise<unknown>;

async function loadPortalRequest(): Promise<PortalRequest | null> {
  const modulePath = process.env.CODEY_PORTAL_CLIENT_MODULE;
  if (!modulePath) return null;
  try {
    const loaded = await import(pathToFileURL(modulePath).href) as { portalRequest?: unknown };
    return typeof loaded.portalRequest === 'function' ? loaded.portalRequest as PortalRequest : null;
  } catch (error) {
    console.warn('[PrReports] Cannot load the Codey Portal client:', error instanceof Error ? error.message : String(error));
    return null;
  }
}

let running: { timer: NodeJS.Timeout } | null = null;

/** Starts reporting when CloudCLI runs inside an installed Codey node (which has a signed Portal client). */
export async function initializePrReporter(): Promise<void> {
  if (running) return;
  const request = await loadPortalRequest();
  if (!request) return;
  const reporter = new PrReporter({ send: (report) => request('POST', '/api/v1/pull-requests/reports', { body: report }) });
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await reporter.tick();
    } catch (error) {
      console.warn('[PrReports] Report failed:', error instanceof Error ? error.message : String(error));
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => { void tick(); }, TICK_MS);
  timer.unref?.();
  running = { timer };
  void tick();
}

export function closePrReporter(): void {
  if (!running) return;
  clearInterval(running.timer);
  running = null;
}
