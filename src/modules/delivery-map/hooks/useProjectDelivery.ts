import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { LaneControls } from '@/modules/delivery-map/DeliveryActions';
import { readChangedDrives, readError } from '@/modules/delivery-map/hooks/useSessionPullRequests';
import { canMarkDriveDone, canStopDrive, isInProgress } from '@/modules/delivery-map/utils/deliveryLanes';
import { readDeliveryPlans, readListedLanes, withChangedDrives, type DeliveryPlan, type ListedDrive, type ListedLane } from '@/modules/delivery-map/utils/deliveryPlans';
import type { NodeApiClient } from '@/shared/api';

const REFRESH_MS = 60_000;
/** A machine reports a changed drive within about a minute, and the Portal keeps its answer for another. */
const OVERRIDE_MS = 150_000;
const KEPT_PROJECTS = 8;

/** Reads the Portal; rejects with a message to show. */
export type ProjectDeliverySource = {
  pullRequests: (projectId: string, refresh: boolean) => Promise<unknown>;
  plans: (projectId: string, refresh: boolean) => Promise<unknown>;
};

type Link = { id: number; title: string; url: string };

export type ProjectDeliveryData = {
  /** The PRs on their way, by key; null until they were read once. */
  lanes: Map<string, ListedLane> | null;
  /** PRs not listed because their state is not known yet. */
  unknown: number;
  nodes: Array<{ nodeId: string; ok: boolean; error?: string }>;
  generatedAt: string;
  lanesError: string;
  /** The project's plans; null until they were read once. */
  plans: DeliveryPlan[] | null;
  /** The PRs of the plans that are through. */
  listed: Map<string, ListedLane>;
  /** The user's other plans, which have none of the project's PRs. */
  others: Link[];
  organizations: Array<{ name: string; error?: string }>;
  plansError: string;
};

const EMPTY: ProjectDeliveryData = {
  lanes: null, unknown: 0, nodes: [], generatedAt: '', lanesError: '', plans: null, listed: new Map(), others: [], organizations: [], plansError: '',
};

/** The latest answers, so coming back to a project shows them at once. */
const kept = new Map<string, ProjectDeliveryData>();

type Json = Record<string, unknown>;
const records = (value: unknown): Json[] => (Array.isArray(value) ? value.filter((entry): entry is Json => Boolean(entry) && typeof entry === 'object') : []);
const text = (value: unknown) => (typeof value === 'string' ? value : '');
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

function readLanes(value: unknown): Partial<ProjectDeliveryData> {
  const body = (value ?? {}) as Json;
  return {
    lanes: readListedLanes(body), unknown: Number(body.unknown) || 0, generatedAt: text(body.generatedAt), lanesError: '',
    nodes: records(body.nodes).map((node) => ({ nodeId: text(node.nodeId), ok: node.ok !== false, ...(text(node.error) ? { error: text(node.error) } : {}) })),
  };
}

function readPlans(value: unknown): Partial<ProjectDeliveryData> {
  const answer = readDeliveryPlans(value);
  if (!answer) throw new Error('Unexpected answer');
  const body = value as Json;
  return {
    plans: answer.plans, listed: answer.listed, plansError: '',
    others: records(body.others).flatMap((root) => (typeof root.id === 'number' && text(root.url).startsWith('https://') ? [{ id: root.id, title: text(root.title), url: text(root.url) }] : [])),
    organizations: records(body.organizations).map((entry) => ({ name: text(entry.name), ...(text(entry.error) ? { error: text(entry.error) } : {}) })),
  };
}

type Change = 'start' | 'check' | 'stop' | 'done' | 'configure';

type Options = {
  projectId: string;
  source: ProjectDeliverySource;
  apiOf: (nodeId: string) => NodeApiClient;
  /** A rollout stopped or marked done leaves the page: says so, with the way back. */
  onSettled: (lane: ListedLane, how: 'stop' | 'done', again: () => void) => void;
};

/**
 * The PRs of a project that are still on their way and its plans, read from
 * the Portal every minute, and the changes of their drives on the machines
 * their sessions run on. Used by the project page (ProjectDeliveryMap).
 */
export function useProjectDelivery({ projectId, source, apiOf, onSettled }: Options) {
  const [state, setState] = useState(() => ({ projectId, data: kept.get(projectId) ?? EMPTY, loading: true }));
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [failures, setFailures] = useState<ReadonlyMap<string, string>>(new Map());
  // Drives changed here, shown as the machine answered until its report is in the Portal's list.
  const [changed, setChanged] = useState<ReadonlyMap<string, { drives: ListedDrive[]; at: number }>>(new Map());
  // PRs brought back by 重新落实 after they left the list.
  const [revived, setRevived] = useState<ReadonlyMap<string, ListedLane>>(new Map());
  const loadRef = useRef<(refresh: boolean) => Promise<void>>(async () => undefined);

  useEffect(() => {
    let disposed = false;
    const load = async (refresh: boolean) => {
      const put = (part: Partial<ProjectDeliveryData>, loading: boolean) => {
        if (disposed) return;
        setState((current) => {
          const data = { ...(current.projectId === projectId ? current.data : kept.get(projectId) ?? EMPTY), ...part };
          kept.delete(projectId);
          kept.set(projectId, data);
          while (kept.size > KEPT_PROJECTS) kept.delete(kept.keys().next().value!);
          return { projectId, data, loading };
        });
      };
      put({}, true);
      await Promise.all([
        source.pullRequests(projectId, refresh).then((value) => put(readLanes(value), true)).catch((error: unknown) => put({ lanesError: reason(error) }, true)),
        source.plans(projectId, refresh).then((value) => put(readPlans(value), true)).catch((error: unknown) => put({ plansError: reason(error) }, true)),
      ]);
      put({}, false);
    };
    loadRef.current = load;
    void load(false);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load(false);
    }, REFRESH_MS);
    return () => {
      disposed = true;
      clearInterval(timer);
      loadRef.current = async () => undefined;
    };
  }, [projectId, source]);

  const data = state.projectId === projectId ? state.data : kept.get(projectId) ?? EMPTY;
  /** Every PR of the project this page knows, those that are through included, with the drives as they are now. */
  const known = useMemo(() => {
    const now = Date.now();
    const all = new Map([...data.listed, ...(data.lanes ?? []), ...revived]);
    for (const [key, { drives, at }] of changed) {
      const entry = all.get(key);
      if (entry && now - at < OVERRIDE_MS) all.set(key, withChangedDrives(entry, drives));
    }
    return all;
  }, [changed, data.lanes, data.listed, revived]);
  /** Those still on their way. */
  const lanes = useMemo(
    () => new Map([...new Set([...(data.lanes?.keys() ?? []), ...revived.keys()])].flatMap((key) => {
      const entry = known.get(key);
      return entry && isInProgress(entry.lane) ? [[key, entry] as const] : [];
    })),
    [data.lanes, known, revived],
  );

  const change = useCallback(async (entry: ListedLane, action: Change, config?: Record<string, boolean>): Promise<boolean> => {
    const { key, pr } = entry.lane;
    if (!entry.session) return false;
    setBusy((current) => new Set([...current, key]));
    setFailures((current) => { const next = new Map(current); next.delete(key); return next; });
    // Several sessions can drive one PR; ending it is for all of them, or it would just go on in another.
    const ends = action === 'stop' ? canStopDrive : action === 'done' ? canMarkDriveDone : null;
    const ending = ends ? entry.drives.filter(({ drive }) => ends(drive)) : [];
    const targets = ending.length > 0 ? ending.map(({ nodeId, sessionId }) => ({ nodeId, sessionId })) : [entry.session];
    const drives: ListedDrive[] = [];
    const errors: string[] = [];
    await Promise.all(targets.map(async ({ nodeId, sessionId }) => {
      try {
        const { providers } = apiOf(nodeId);
        const response = action === 'check' ? await providers.checkPrAutoDrive(sessionId, pr.url)
          : action === 'done' ? await providers.markPrRolloutDone(sessionId, pr.url)
            : action === 'stop' ? await providers.stopPrAutoDrive(sessionId, pr.url)
              : action === 'configure' ? await providers.updatePrAutoDrive(sessionId, pr.url, config ?? {})
              : await providers.startPrAutoDrive(sessionId, { prUrl: pr.url, title: pr.title, repository: pr.repository, ...(config ? { config } : {}) });
        if (!response.ok) {
          // Before 0.4.33 a machine has no such route; one that has it names what it did not find.
          const code = action === 'done' && response.status === 404 ? (await response.clone().json().catch(() => null))?.error?.code : null;
          throw new Error(action === 'done' && response.status === 404 && code !== 'PR_AUTO_DRIVE_NOT_FOUND'
            ? '这台机器的 Codey 版本较旧，更新后才能标记完成' : await readError(response));
        }
        const drive = readChangedDrives(await response.json().catch(() => null)).find((candidate) => candidate.prUrl === pr.url || candidate.prNumber === pr.number);
        if (drive) drives.push({ nodeId, sessionId, drive });
        // Before 0.4.32 a machine leaves a rollout that got stuck as it is.
        if (action === 'stop' && drive && canStopDrive(drive)) errors.push('这台机器的 Codey 版本较旧，更新后才能停止');
      } catch (error) {
        errors.push(reason(error));
      }
    }));
    if (drives.length > 0) setChanged((current) => new Map([...current, [key, { drives, at: Date.now() }]]));
    if (errors.length > 0) setFailures((current) => new Map([...current, [key, [...new Set(errors)].join('；')]]));
    setBusy((current) => new Set([...current].filter((other) => other !== key)));
    if (ends && errors.length === 0 && !isInProgress(withChangedDrives(entry, drives).lane)) {
      onSettled(entry, action === 'stop' ? 'stop' : 'done', () => {
        setRevived((current) => new Map([...current, [key, entry]]));
        void change(entry, 'start', { trackDeployment: true });
      });
    }
    return errors.length === 0;
  }, [apiOf, onSettled]);

  /** A lane's buttons. */
  const controlsOf = useCallback((entry: ListedLane): LaneControls => ({
    busyPrUrl: busy.has(entry.lane.key) ? entry.lane.pr.url : null,
    canTrackDeployment: true, canMarkRolloutDone: true, canStopStuck: true, canConfigureDrive: true,
    checkAutoDriveNow: () => change(entry, 'check'),
    stopAutoDrive: () => change(entry, 'stop'),
    markRolloutDone: () => change(entry, 'done'),
    startAutoDrive: (_pr, config) => change(entry, 'start', config as Record<string, boolean> | undefined),
    updateDrive: (_prUrl, config) => change(entry, 'configure', config),
  }), [busy, change]);

  const refresh = useCallback(() => { void loadRef.current(true); }, []);
  return { data, loading: state.projectId !== projectId || state.loading, known, lanes, busy, failures, controlsOf, refresh };
}
