import type { TFunction } from 'i18next';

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

/** What the Portal says itself, in the languages it has. */
export type PortalWords = { zh: string; en: string };

/** What a run of 全面贯彻 does with an item now (codey's src/plan-run-steps.mjs); the words are `deliveryMap.run.step.*`. */
export type PlanRunStep = {
  id: number;
  step: string;
  /** How it is done when its session does not change code here: `operate` for carrying something out, or a way the Portal adds. */
  how: string;
  /** The Portal's words for an added way at work. */
  atWork: PortalWords | null;
  /** It waits for the user, who can answer with one of `actions`. */
  needsUser: boolean;
  waitsFor: number[];
  detail: string;
  session: { nodeId: string; sessionId: string } | null;
  actions: PlanRunAction[];
  /** Who brought the item onto the plan while it was being carried out, and why; `needed` when the item it came out of (`source`) is not through before it. */
  added: { by: string; why: string; source: number | null; needed: boolean } | null;
};
const ACTIONS = ['include', 'exclude', 'confirm', 'retry'] as const;
export type PlanRunAction = typeof ACTIONS[number];

/** A plan being carried out: its items one after another, a session and its PRs each. */
export type PlanRun = {
  id: string;
  status: 'running' | 'stopped' | 'done';
  detail: string;
  /** Why the Portal's last look at it did not go through. */
  problem: string;
  counts: { total: number; done: number; working: number; pullRequests: number; queued: number; waiting: number; needsUser: number };
  steps: Map<number, PlanRunStep>;
};

/** A tree of Azure DevOps work items, as the Portal worked it out and laid it out (codey's src/workbench-plans.mjs). */
export type DeliveryPlan = {
  key: string;
  organization: string;
  /** Null when nobody had it carried out, or the Portal cannot. */
  run: PlanRun | null;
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

/** `projectId`: the Codey project a session's plans are of; empty from an older Portal. */
export type DeliveryPlans = { projectId: string; plans: DeliveryPlan[]; listed: Map<string, ListedLane> };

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

const RUN_STATUSES = new Set<unknown>(['running', 'stopped', 'done']);
const RUN_COUNTS = ['total', 'done', 'working', 'pullRequests', 'queued', 'waiting', 'needsUser'] as const;

/** Used by the readers of the Portal's answers. */
export function readWords(value: unknown): PortalWords | null {
  return isRecord(value) && text(value.zh) && text(value.en) ? { zh: text(value.zh), en: text(value.en) } : null;
}

/** Used where the Portal's own words are shown: those of the interface's language. */
export const portalWords = (words: PortalWords, language: string): string => (language.startsWith('zh') ? words.zh : words.en);

function readRun(value: unknown): PlanRun | null {
  if (!isRecord(value) || !text(value.id) || !RUN_STATUSES.has(value.status)) return null;
  const counts = isRecord(value.counts) ? value.counts : {};
  return {
    id: text(value.id), status: value.status as PlanRun['status'], detail: text(value.detail), problem: text(value.problem),
    counts: Object.fromEntries(RUN_COUNTS.map((name) => [name, Number(counts[name]) || 0])) as PlanRun['counts'],
    steps: new Map(records(value.steps).filter((step) => Number.isSafeInteger(step.id)).map((step) => {
      const session = isRecord(step.session) ? step.session : {}, added = isRecord(step.added) ? step.added : null;
      return [step.id as number, {
        id: step.id as number, step: text(step.step), how: text(step.how), atWork: readWords(step.atWork), needsUser: step.needsUser === true, waitsFor: numbers(step.waitsFor), detail: text(step.detail),
        session: text(session.nodeId) && text(session.sessionId) ? { nodeId: text(session.nodeId), sessionId: text(session.sessionId) } : null,
        actions: ACTIONS.filter((action) => Array.isArray(step.actions) && step.actions.includes(action)),
        added: added && { by: text(added.by), why: text(added.why), source: Number.isSafeInteger(added.source) ? added.source as number : null, needed: added.needed === true },
      }];
    })),
  };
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
    organization: text(value.organization),
    run: readRun(value.run),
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
    projectId: text(value.projectId),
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

/** The plans that have one of the PRs, that had the session opened for one of their items, or that the session made (`made`, by their keys). */
export function plansOf(plans: DeliveryPlan[], keys: Set<string>, sessionId = '', made: string[] = []): DeliveryPlan[] {
  return plans.filter((plan) => made.includes(plan.key)
    || [plan.root, ...plan.nodes].some((item) => item.pullRequests.some((url) => keys.has(normalizePrUrlKey(url))))
    || (sessionId !== '' && [...plan.run?.steps.values() ?? []].some((step) => step.session?.sessionId === sessionId)));
}

/** Used by the graph and an item's details: a step in words; who is at work says it better than that a session is. */
export function stepText({ step, how, atWork, needsUser }: PlanRunStep, t: TFunction, language: string): string {
  if (step === 'working' && atWork) return portalWords(atWork, language);
  if (step === 'pr' && needsUser) return t('deliveryMap.run.step.pr_unapproved');
  return t(`deliveryMap.run.step.${step === 'working' && how === 'operate' ? 'working_operate' : step}`, { defaultValue: step });
}

/** Steps an item's box has no line for: its status or its PR says it already, as the Portal's `RUN_STEPS` have it. */
const QUIET_STEPS = new Set(['done', 'skipped', 'excluded', 'waiting', 'pr', 'closing', 'reached']);

/** What a running plan's item shows of its step: always when it needs the user, else while no PR says more. */
export function shownStep(plan: DeliveryPlan, itemId: number, hasLane: boolean): PlanRunStep | null {
  const step = plan.run?.status === 'running' ? plan.run.steps.get(itemId) : null;
  return step && (step.needsUser || (!QUIET_STEPS.has(step.step) && !hasLane)) ? step : null;
}
