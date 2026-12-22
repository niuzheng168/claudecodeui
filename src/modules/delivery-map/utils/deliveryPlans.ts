import { normalizePrUrlKey } from '@/modules/delivery-map/hooks/useSessionPullRequests';
import { buildDeliveryLanes, orderLanes, type DeliveryLane } from '@/modules/delivery-map/utils/deliveryLanes';
import type { PrAutoDriveState, PrDeployState, SessionPullRequest } from '@/shared/types';

/** Where a work item stands; `ready` is one that is not started and has nothing left to wait for. */
export type PlanStatus = 'done' | 'active' | 'blocked' | 'ready' | 'new' | 'skipped';

type PlanItem = { id: number; title: string; url: string; status: PlanStatus };

export type PlanNode = PlanItem & {
  type: string;
  state: string;
  assignedTo: string;
  /** Has items below it, drawn inside its box. */
  group: boolean;
  /** The items it waits for, in the plan or in its `outside`. */
  after: number[];
  pullRequests: string[];
};

/** A tree of Azure DevOps work items, as the Portal worked it out and laid it out (codey's src/workbench-plans.mjs). */
export type DeliveryPlan = {
  key: string;
  root: PlanItem & { assignedTo: string; pullRequests: string[] };
  /** Of the pieces of work: the items without children. */
  counts: { total: number; done: number; ready: number };
  truncated: boolean;
  nodes: PlanNode[];
  /** What items of the plan wait for outside it. */
  outside: PlanItem[];
  layout: {
    width: number;
    height: number;
    /** In px; a group's box comes before those inside it, `head` is the height of its heading. */
    boxes: Array<{ id: number; x: number; y: number; width: number; height: number; head?: number }>;
    /** `open` while what the arrow leaves is not done. */
    edges: Array<{ from: number; to: number; path: string; open: boolean }>;
  };
};

/** A session's drive of a PR, as the Portal lists it or as its machine answered a change. */
export type ListedDrive = { nodeId: string; sessionId: string; drive: PrAutoDriveState };

/** A PR of the project as the Portal lists it: the session it belongs to, the ids of all that work on it, background sessions included, and every drive on it. */
export type ListedLane = {
  lane: DeliveryLane;
  session: { nodeId: string; sessionId: string } | null;
  sessionIds: string[];
  drives: ListedDrive[];
};

export type DeliveryPlans = { plans: DeliveryPlan[]; listed: Map<string, ListedLane> };

type Json = Record<string, unknown>;

const STATUSES = new Set<unknown>(['done', 'active', 'blocked', 'ready', 'new', 'skipped']);
const isRecord = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const records = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isRecord) : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const numbers = (value: unknown): number[] => (Array.isArray(value) ? value.filter((entry): entry is number => Number.isFinite(entry)) : []);
const links = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.startsWith('https://')) : []);

function readItem(value: Json): PlanItem | null {
  if (!Number.isSafeInteger(value.id) || !text(value.url).startsWith('https://') || !STATUSES.has(value.status)) return null;
  return { id: value.id as number, title: text(value.title), url: text(value.url), status: value.status as PlanStatus };
}

function readPlan(value: Json): DeliveryPlan | null {
  const root = isRecord(value.root) ? readItem(value.root) : null;
  const layout = isRecord(value.layout) ? value.layout : null;
  if (!root || !layout || !Number.isFinite(layout.width) || !Number.isFinite(layout.height)) return null;
  const nodes = records(value.nodes).flatMap((entry) => {
    const item = readItem(entry);
    return item ? [{
      ...item, type: text(entry.type), state: text(entry.state), assignedTo: text(entry.assignedTo), group: entry.group === true,
      after: numbers(entry.after), pullRequests: links(entry.pullRequests),
    }] : [];
  });
  const known = new Set(nodes.map((node) => node.id));
  const counts = isRecord(value.counts) ? value.counts : {};
  return {
    key: `${text(value.organization)}/${root.id}`,
    root: { ...root, assignedTo: text((value.root as Json).assignedTo), pullRequests: links((value.root as Json).pullRequests) },
    counts: { total: Number(counts.total) || 0, done: Number(counts.done) || 0, ready: Number(counts.ready) || 0 },
    truncated: value.truncated === true,
    nodes,
    outside: records(value.outside).flatMap((entry) => readItem(entry) ?? []),
    layout: {
      width: layout.width as number,
      height: layout.height as number,
      boxes: records(layout.boxes)
        .filter((box) => known.has(box.id as number) && [box.x, box.y, box.width, box.height].every((side) => Number.isFinite(side)))
        .map((box) => ({
          id: box.id as number, x: box.x as number, y: box.y as number, width: box.width as number, height: box.height as number,
          ...(Number.isFinite(box.head) ? { head: box.head as number } : {}),
        })),
      edges: records(layout.edges).map((edge) => ({ from: Number(edge.from), to: Number(edge.to), path: text(edge.path), open: edge.open === true })),
    },
  };
}

/** A listed drive put in the shape a machine answers one in, so both follow the same rules. */
function readListedDrive(value: Json, pr: SessionPullRequest): ListedDrive {
  const progress = isRecord(value.progress) ? value.progress : {};
  const deploy = isRecord(progress.deploy) ? progress.deploy : null;
  return {
    nodeId: text(value.nodeId), sessionId: text(value.sessionId),
    drive: {
      id: `${text(value.nodeId)}/${text(value.sessionId)}`, sessionId: text(value.sessionId), prUrl: pr.url, platform: pr.platform, prNumber: pr.number,
      status: value.status as PrAutoDriveState['status'],
      config: { fixCi: true, addressComments: true, resolveConflicts: true, autoMerge: true, trackDeployment: Boolean(deploy), requestReview: true },
      wakeups: Number(progress.wakeups) || 0, maxWakeups: Number(progress.maxWakeups) || 0,
      lastCheckedAt: null, lastWakeupAt: null, lastSummary: null, lastError: text(progress.detail) || null,
      workerSessionId: text(value.workerSessionId) || null, workerBusy: false, reviewRequest: null, createdAt: '', updatedAt: '',
      deploy: deploy ? {
        status: deploy.status as PrDeployState['status'], mergeCommitSha: null, startedAt: null, endsAt: text(deploy.endsAt) || null,
        nextCheckAt: text(deploy.nextCheckAt) || null, checks: Number(deploy.checks) || 0,
        report: {
          state: 'tracking', stages: (Array.isArray(deploy.stages) ? deploy.stages : []) as NonNullable<PrDeployState['report']>['stages'],
          reportedAt: text(deploy.reportedAt), ...(text(deploy.summary) ? { summary: text(deploy.summary) } : {}),
        },
        ...(text(deploy.markedDoneAt) ? { markedDoneAt: text(deploy.markedDoneAt) } : {}),
      } : null,
    },
  };
}

function readListed(value: Json): ListedLane | null {
  const url = text(value.url);
  if (!url.startsWith('https://') || !Number.isSafeInteger(value.number)) return null;
  const pr = {
    url, platform: value.platform === 'github' ? 'github' : 'ado', number: value.number as number,
    ...(text(value.title) ? { title: text(value.title) } : {}), ...(text(value.repository) ? { repository: text(value.repository) } : {}),
    ...(typeof value.isDraft === 'boolean' ? { isDraft: value.isDraft } : {}), ...(text(value.createdAt) ? { createdAt: text(value.createdAt) } : {}),
    ...(isRecord(value.status) ? { status: value.status as unknown as SessionPullRequest['status'] } : {}),
  } satisfies SessionPullRequest;
  const drives = records(value.drives).map((drive) => readListedDrive(drive, pr));
  const sessions = records(value.sessions);
  const owner = drives[0] ?? sessions.find((session) => session.role !== 'worker');
  const session = owner && text(owner.nodeId) && text(owner.sessionId) ? { nodeId: text(owner.nodeId), sessionId: text(owner.sessionId) } : null;
  // 自动推进 waits for the session to stop, or could not start; once a drive exists it speaks for itself.
  const waiting = isRecord(value.autoDrive) && (value.autoDrive.state === 'pending' || value.autoDrive.state === 'failed')
    ? { state: value.autoDrive.state, ...(text(value.autoDrive.detail) ? { detail: text(value.autoDrive.detail) } : {}) } as const : null;
  const advance = waiting && { goal: 'off' as const, since: null, projectSince: null, pending: new Map([[normalizePrUrlKey(url), waiting]]) };
  return {
    // The list puts drives at work first, then those following a rollout.
    lane: buildDeliveryLanes([pr], drives[0] ? [drives[0].drive] : [], advance)[0]!, session, drives,
    sessionIds: sessions.map((entry) => text(entry.sessionId)).filter(Boolean),
  };
}

/** The PRs of a Portal answer by their key. */
export function readListedLanes(value: unknown): Map<string, ListedLane> {
  return new Map(records(isRecord(value) ? value.pullRequests : null).flatMap((entry) => {
    const listed = readListed(entry);
    return listed ? [[listed.lane.key, listed] as const] : [];
  }));
}

/** A PR with the drives changed here, as their machines answered. */
export function withChangedDrives(entry: ListedLane, changed: ListedDrive[]): ListedLane {
  const others = entry.drives.filter((old) => !changed.some((drive) => drive.nodeId === old.nodeId && drive.sessionId === old.sessionId));
  const drives = [...changed, ...others];
  return { ...entry, drives, lane: buildDeliveryLanes([entry.lane.pr], drives[0] ? [drives[0].drive] : [])[0]! };
}

/** The Portal's answer; null when it is not one, as from a Portal too old to have it. */
export function readDeliveryPlans(value: unknown): DeliveryPlans | null {
  if (!isRecord(value) || !Array.isArray(value.plans)) return null;
  return {
    plans: records(value.plans).flatMap((plan) => readPlan(plan) ?? []),
    listed: readListedLanes(value),
  };
}

/** The lanes an item's PRs have, those of this session first, then what needs someone soonest. */
export function lanesOf(item: { pullRequests: string[] }, own: Map<string, DeliveryLane>, listed: DeliveryPlans['listed']): DeliveryLane[] {
  const keys = item.pullRequests.map(normalizePrUrlKey);
  const mine = keys.flatMap((key) => own.get(key) ?? []);
  const others = keys.flatMap((key) => (own.has(key) ? [] : listed.get(key)?.lane ?? []));
  return [...orderLanes(mine), ...orderLanes(others)];
}

/** The keys of the PRs a session works on: its own, and for a drive's background session the one it drives. */
export function workedOn(sessionId: string, own: Map<string, DeliveryLane>, listed: DeliveryPlans['listed']): Set<string> {
  return new Set([...own.keys(), ...[...listed].flatMap(([key, entry]) => (entry.sessionIds.includes(sessionId) ? [key] : []))]);
}

/** The plans that have one of the PRs. */
export function plansOf(plans: DeliveryPlan[], keys: Set<string>): DeliveryPlan[] {
  return plans.filter((plan) => [plan.root, ...plan.nodes].some((item) => item.pullRequests.some((url) => keys.has(normalizePrUrlKey(url)))));
}
