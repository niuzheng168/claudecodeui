import { useCallback, useEffect, useRef } from 'react';

import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import {
  claimingDirectory,
  projectDirectoryScopes,
  sessionKey,
} from '@/modules/workbench-shell/model/workbenchModel';
import {
  patchRecordEntries,
  patchWorkbenchActivity,
  patchWorkbenchSessions,
  replaceRecordEntries,
  replaceWorkbenchNodes,
  replaceWorkbenchProjects,
} from '@/modules/workbench-shell/store';
import type {
  WorkbenchInboxMessage,
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchSessionActivity,
  WorkbenchSessionSummary,
  WorkbenchSharedGrant,
  WorkbenchStore,
} from '@/modules/workbench-shell/store';
import type { NodeId, NodeTransportRegistry } from '@/shared/transport';
import type { ServerEvent } from '@/shared/types';

export const DEFAULT_ACTIVITY_POLL_MS = 15_000;
export const DEFAULT_FULL_SYNC_POLL_MS = 60_000;

export type UseWorkbenchSyncOptions = {
  store: WorkbenchStore;
  portalApi: PortalApiClient;
  registry?: NodeTransportRegistry | null;
  enabled?: boolean;
  activityPollMs?: number;
  fullSyncPollMs?: number;
};

export type UseWorkbenchSyncResult = {
  refreshAll: () => Promise<void>;
  refreshActivity: () => Promise<void>;
  refreshProjects: () => Promise<void>;
  markSessionRead: (nodeId: NodeId, sessionId: string, at?: number) => Promise<void>;
};

function isHttpStatus(error: unknown, status: number): boolean {
  return Boolean(error && typeof error === 'object' && (error as { status?: unknown }).status === status);
}

function normalizeNode(
  raw: Record<string, unknown>,
  existing?: WorkbenchMachineSummary,
): WorkbenchMachineSummary | null {
  const id = typeof raw.id === 'string' ? raw.id : typeof raw.nodeId === 'string' ? raw.nodeId : '';
  if (!id) return null;
  const name = typeof raw.name === 'string' && raw.name ? raw.name : id;
  const status = typeof raw.status === 'string' ? raw.status : existing?.status;
  const online = typeof raw.online === 'boolean'
    ? raw.online
    : typeof raw.available === 'boolean'
      ? raw.available
      : typeof raw.status === 'string'
        ? raw.status === 'online' || raw.status === 'connected'
        : existing?.online ?? false;
  const rawBasePath = typeof raw.basePath === 'string' && raw.basePath
    ? raw.basePath
    : typeof raw.path === 'string' && raw.path
      ? raw.path
      : `/cloudcli/${id}/`;
  return {
    ...raw,
    id,
    name,
    online,
    status,
    basePath: rawBasePath.endsWith('/') ? rawBasePath : `${rawBasePath}/`,
  };
}

function normalizeProject(raw: Record<string, unknown>): WorkbenchProject | null {
  const id = typeof raw.id === 'string' ? raw.id : '';
  if (!id) return null;
  return {
    ...raw,
    id,
    name: typeof raw.name === 'string' ? raw.name : id,
    directories: Array.isArray(raw.directories) ? (raw.directories as WorkbenchProject['directories']) : [],
  };
}

function normalizeActivityEntry(raw: Record<string, unknown>): WorkbenchSessionActivity | null {
  const nodeId = typeof raw.nodeId === 'string' ? raw.nodeId : '';
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : '';
  if (!nodeId || !sessionId) return null;
  const key = sessionKey(nodeId, sessionId);
  const rawState = typeof raw.state === 'string' ? raw.state : typeof raw.status === 'string' ? raw.status : 'idle';
  const status: WorkbenchSessionActivity['status'] =
    rawState === 'waiting' || rawState === 'running' || rawState === 'background' ? rawState : 'idle';
  return {
    ...raw,
    key,
    nodeId,
    sessionId,
    status,
    waitingForUser: status === 'waiting' || Boolean(raw.waitingForUser),
    waitingKind: typeof raw.waitingKind === 'string' ? raw.waitingKind : undefined,
    outcome: typeof raw.outcome === 'string' ? raw.outcome : undefined,
    lastActivityAt: (raw.lastActivity as number | string | undefined) ?? (raw.lastActivityAt as number | string | undefined) ?? null,
    turnEndedAt: (raw.turnEndedAt as number | string | undefined) ?? null,
    readAt: (raw.readAt as number | string | undefined) ?? null,
  };
}

function applyActivityPayload(store: WorkbenchStore, payload: Record<string, unknown>): void {
  const rawSessions = Array.isArray(payload.sessions) ? payload.sessions : [];
  const nextActivity: Record<string, WorkbenchSessionActivity> = {};
  for (const item of rawSessions) {
    if (!item || typeof item !== 'object') continue;
    const normalized = normalizeActivityEntry(item as Record<string, unknown>);
    if (normalized) nextActivity[normalized.key] = normalized;
  }

  const reportingNodes = Array.isArray(payload.reportingNodes)
    ? payload.reportingNodes.filter((id): id is string => typeof id === 'string')
    : null;

  store.setState((state) => {
    const activityByKey = replaceRecordEntries(state.activityByKey, nextActivity);
    const reportingChanged =
      reportingNodes !== null
      && (
        reportingNodes.length !== state.reportingNodes.length
        || reportingNodes.some((id, index) => state.reportingNodes[index] !== id)
      );
    if (activityByKey === state.activityByKey && !reportingChanged) {
      return { lastSyncedAt: Date.now() };
    }
    return {
      activityByKey,
      ...(reportingChanged && reportingNodes ? { reportingNodes } : {}),
      lastSyncedAt: Date.now(),
    };
  });
}

function applyProjectsPayload(store: WorkbenchStore, payload: Record<string, unknown>): void {
  const rawProjects = Array.isArray(payload.projects) ? payload.projects : [];
  const projects = rawProjects
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map(normalizeProject)
    .filter((project): project is WorkbenchProject => project !== null);

  replaceWorkbenchProjects(store, projects);

  store.setState((state) => {
    const updates: Partial<typeof state> = {};
    if (Array.isArray(payload.pins)) {
      const pinnedKeys = payload.pins
        .map((item) => {
          if (typeof item === 'string') return item;
          if (item && typeof item === 'object') {
            const rec = item as Record<string, unknown>;
            if (typeof rec.nodeId === 'string' && typeof rec.sessionId === 'string') {
              return sessionKey(rec.nodeId, rec.sessionId);
            }
          }
          return '';
        })
        .filter(Boolean);
      const nextPins = replaceRecordEntries(
        state.pinsByScope,
        { pinned: pinnedKeys } as Record<string, readonly string[]>,
      );
      if (nextPins !== state.pinsByScope) updates.pinsByScope = nextPins;
    } else if (payload.pins && typeof payload.pins === 'object') {
      const nextPins = replaceRecordEntries(
        state.pinsByScope,
        payload.pins as Record<string, readonly string[]>,
      );
      if (nextPins !== state.pinsByScope) updates.pinsByScope = nextPins;
    }

    const rawOrders = (payload.orders && typeof payload.orders === 'object' && !Array.isArray(payload.orders))
      ? payload.orders
      : (payload.order && typeof payload.order === 'object' && !Array.isArray(payload.order))
        ? payload.order
        : null;
    if (rawOrders) {
      const nextOrders = replaceRecordEntries(
        state.ordersByScope,
        rawOrders as Record<string, readonly string[]>,
      );
      if (nextOrders !== state.ordersByScope) updates.ordersByScope = nextOrders;
    }

    const sessionPatches: Record<string, WorkbenchSessionSummary> = {};
    if (Array.isArray(payload.sessions)) {
      for (const item of payload.sessions) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const nodeId = typeof rec.nodeId === 'string' ? rec.nodeId : '';
        const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : '';
        if (!nodeId || !sessionId) continue;
        const key = sessionKey(nodeId, sessionId);
        const projectId = typeof rec.projectId === 'string' ? rec.projectId : null;
        const existing = state.sessionsByKey[key];
        if (existing) {
          if (existing.projectId !== projectId) {
            sessionPatches[key] = { ...existing, projectId };
          }
        } else {
          sessionPatches[key] = { key, nodeId, sessionId, projectId };
        }
      }
    } else if (payload.sessions && typeof payload.sessions === 'object') {
      // Map of `nodeId/sessionId` -> projectId placement from Portal projects payload.
      const placements = payload.sessions as Record<string, string | null>;
      for (const [key, projectId] of Object.entries(placements)) {
        const existing = state.sessionsByKey[key];
        if (existing) {
          if (existing.projectId !== projectId) {
            sessionPatches[key] = { ...existing, projectId };
          }
        } else {
          const slash = key.indexOf('/');
          if (slash > 0) {
            sessionPatches[key] = {
              key,
              nodeId: key.slice(0, slash),
              sessionId: key.slice(slash + 1),
              projectId,
            };
          }
        }
      }
    }
    if (Object.keys(sessionPatches).length > 0) {
      const sessionsByKey = patchRecordEntries(state.sessionsByKey, sessionPatches);
      if (sessionsByKey !== state.sessionsByKey) {
        updates.sessionsByKey = sessionsByKey;
        updates.sessionKeys = Object.keys(sessionsByKey);
      }
    }
    return Object.keys(updates).length > 0 ? updates : null;
  });
}

async function syncMachineListings(
  store: WorkbenchStore,
  registry: NodeTransportRegistry,
  nodes: readonly WorkbenchMachineSummary[],
): Promise<void> {
  if (nodes.length === 0) return;

  const scopes: Array<{ projectId: string; nodeId: string; path: string; addedAt?: string }> = [];
  for (const project of Object.values(store.getState().projectsById)) {
    for (const dir of projectDirectoryScopes(project.directories ?? [])) {
      if (typeof dir.nodeId === 'string' && typeof dir.path === 'string') {
        scopes.push({
          projectId: project.id,
          nodeId: dir.nodeId,
          path: dir.path,
          ...(typeof dir.addedAt === 'string' ? { addedAt: dir.addedAt } : {}),
        });
      }
    }
  }

  const results = await Promise.allSettled(
    nodes.map(async (node) => {
      const transport = registry.getTransport(node.id, {
        nodeName: node.name,
      });
      const response = await transport.fetch('/api/projects?sessionsLimit=20&skipSynchronization=1');
      if (!response.ok) {
        return { node, ok: false as const, projects: null };
      }
      const data = await response.json().catch(() => null);
      if (!Array.isArray(data)) {
        return { node, ok: null as null, projects: null };
      }
      return { node, ok: true as const, projects: data as Array<Record<string, unknown>> };
    }),
  );

  const nodePatches: Record<string, WorkbenchMachineSummary> = {};
  const sessionPatches: Record<string, WorkbenchSessionSummary> = {};
  const currentState = store.getState();

  for (const outcome of results) {
    if (outcome.status !== 'fulfilled') continue;
    const { node, ok, projects } = outcome.value;
    if (ok === null) continue;
    const currentNode = currentState.nodesById[node.id] ?? node;
    const nextOnline = ok;
    const nextStatus = ok ? 'online' : 'offline';
    if (currentNode.online !== nextOnline || currentNode.status !== nextStatus) {
      nodePatches[node.id] = {
        ...currentNode,
        online: nextOnline,
        status: nextStatus,
      };
    }

    if (!ok || !projects) continue;
    for (const rawProject of projects) {
      const nodeProjectId = typeof rawProject.projectId === 'string'
        ? rawProject.projectId
        : typeof rawProject.name === 'string'
          ? rawProject.name
          : null;
      const projectPath = typeof rawProject.fullPath === 'string' && rawProject.fullPath
        ? rawProject.fullPath
        : typeof rawProject.path === 'string'
          ? rawProject.path
          : '';
      const repo = rawProject.repository && typeof rawProject.repository === 'object'
        ? (rawProject.repository as Record<string, unknown>)
        : null;
      const repoRoot = typeof repo?.root === 'string' ? repo.root : null;
      const rawSessions = Array.isArray(rawProject.sessions)
        ? (rawProject.sessions as Array<Record<string, unknown>>)
        : [];
      for (const rawSession of rawSessions) {
        const sessionId = typeof rawSession.id === 'string' ? rawSession.id : '';
        if (!sessionId) continue;
        const key = sessionKey(node.id, sessionId);
        const existing = currentState.sessionsByKey[key];
        const summary = typeof rawSession.summary === 'string'
          ? rawSession.summary
          : typeof rawSession.title === 'string'
            ? rawSession.title
            : undefined;
        const createdAt = (rawSession.createdAt as string | number | undefined) ?? existing?.createdAt ?? null;
        const updatedAt = (rawSession.lastActivity as string | number | undefined)
          ?? (rawSession.updated_at as string | number | undefined)
          ?? createdAt
          ?? null;
        const claimed = existing?.projectId !== undefined
          ? existing.projectId
          : claimingDirectory(
            {
              nodeId: node.id,
              path: projectPath,
              root: repoRoot,
              time: typeof createdAt === 'string' ? createdAt : null,
            },
            scopes,
          )?.projectId ?? null;
        sessionPatches[key] = {
          ...existing,
          key,
          nodeId: node.id,
          sessionId,
          projectId: claimed,
          nodeProjectId,
          path: projectPath || existing?.path,
          directory: projectPath || existing?.directory,
          title: summary || existing?.title,
          summary: summary || existing?.summary,
          provider: typeof rawSession.provider === 'string' ? rawSession.provider : existing?.provider,
          updatedAt,
          createdAt,
          parentSessionId: typeof rawSession.parentSessionId === 'string' ? rawSession.parentSessionId : existing?.parentSessionId ?? null,
        };
      }
    }
  }

  if (Object.keys(nodePatches).length > 0) {
    store.setState((state) => {
      const nodesById = patchRecordEntries(state.nodesById, nodePatches);
      return nodesById === state.nodesById ? null : { nodesById };
    });
  }
  if (Object.keys(sessionPatches).length > 0) {
    patchWorkbenchSessions(store, sessionPatches);
  }
}

function handleSocketServerEvent(store: WorkbenchStore, nodeId: NodeId, event: ServerEvent): void {
  const record = event as Record<string, unknown>;
  const kind = typeof record.kind === 'string'
    ? record.kind
    : typeof record.type === 'string'
      ? record.type
      : '';

  if (kind === 'session_upserted' && record.session && typeof record.session === 'object') {
    const raw = record.session as Record<string, unknown>;
    const sessionId = typeof raw.id === 'string' ? raw.id : '';
    if (!sessionId) return;
    const key = sessionKey(nodeId, sessionId);
    const existing = store.getState().sessionsByKey[key];
    patchWorkbenchSessions(store, {
      [key]: {
        ...existing,
        ...raw,
        key,
        nodeId,
        sessionId,
        title: typeof raw.summary === 'string' ? raw.summary : typeof raw.title === 'string' ? raw.title : existing?.title,
        provider: typeof raw.provider === 'string' ? raw.provider : typeof raw.__provider === 'string' ? raw.__provider : existing?.provider,
        updatedAt: (raw.lastActivity as string | number | undefined) ?? (raw.updated_at as string | number | undefined) ?? Date.now(),
      },
    });
    return;
  }

  const sessionId = typeof record.sessionId === 'string'
    ? record.sessionId
    : typeof record.session_id === 'string'
      ? record.session_id
      : '';
  if (!sessionId) return;

  const key = sessionKey(nodeId, sessionId);
  const existing = store.getState().activityByKey[key];
  const now = Date.now();

  if (kind === 'permission_request' || kind === 'ask_user_question' || kind === 'chat.permission_request') {
    patchWorkbenchActivity(store, {
      [key]: {
        ...(existing ?? { key, nodeId, sessionId }),
        status: 'waiting',
        waitingForUser: true,
        waitingKind: kind === 'ask_user_question' ? 'question' : 'permission',
        lastActivityAt: now,
      },
    });
  } else if (kind === 'permission_resolved' || kind === 'chat.permission_resolved') {
    patchWorkbenchActivity(store, {
      [key]: {
        ...(existing ?? { key, nodeId, sessionId }),
        status: 'running',
        waitingForUser: false,
        waitingKind: undefined,
        lastActivityAt: now,
      },
    });
  } else if (kind === 'run_completed' || kind === 'claude-complete' || kind === 'chat.complete' || kind === 'turn_completed') {
    const outcome = typeof record.outcome === 'string'
      ? record.outcome
      : record.error || record.failed
        ? 'failed'
        : record.interrupted
          ? 'interrupted'
          : 'completed';
    patchWorkbenchActivity(store, {
      [key]: {
        ...(existing ?? { key, nodeId, sessionId }),
        status: record.background ? 'background' : 'idle',
        waitingForUser: false,
        waitingKind: undefined,
        outcome,
        lastActivityAt: now,
        turnEndedAt: now,
      },
    });
  } else if (kind === 'chat.status' || kind === 'session_status') {
    const rawStatus = typeof record.status === 'string' ? record.status : '';
    const status: WorkbenchSessionActivity['status'] =
      rawStatus === 'waiting' || record.waitingForUser === true
        ? 'waiting'
        : rawStatus === 'running'
          ? 'running'
          : rawStatus === 'background'
            ? 'background'
            : 'idle';
    patchWorkbenchActivity(store, {
      [key]: {
        ...(existing ?? { key, nodeId, sessionId }),
        status,
        waitingForUser: status === 'waiting',
        waitingKind: typeof record.waitingKind === 'string' ? record.waitingKind : existing?.waitingKind,
        lastActivityAt: now,
      },
    });
  }
}

/**
 * Synchronizes Portal control-plane data (nodes, projects, activity, pins,
 * order, main node, inbox messages, shared grants) and live pooled WebSocket
 * events into the normalized `WorkbenchStore` using O(1) record patches.
 */
export function useWorkbenchSync({
  store,
  portalApi,
  registry = null,
  enabled = true,
  activityPollMs = DEFAULT_ACTIVITY_POLL_MS,
  fullSyncPollMs = DEFAULT_FULL_SYNC_POLL_MS,
}: UseWorkbenchSyncOptions): UseWorkbenchSyncResult {
  const inFlightFullRef = useRef<Promise<void> | null>(null);
  const inFlightActivityRef = useRef<Promise<void> | null>(null);
  const activitySupportedRef = useRef(true);
  const sharedSupportedRef = useRef(true);

  const refreshProjects = useCallback(async () => {
    try {
      const projectsPayload = await portalApi.projects.list();
      if (projectsPayload && typeof projectsPayload === 'object') {
        applyProjectsPayload(store, projectsPayload);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to sync projects';
      store.setState({ syncError: message });
    }
  }, [portalApi, store]);

  const refreshActivity = useCallback(async () => {
    if (!activitySupportedRef.current) return;
    if (inFlightActivityRef.current) return inFlightActivityRef.current;
    const task = (async () => {
      try {
        const payload = await portalApi.activity.get();
        if (payload && typeof payload === 'object') {
          applyActivityPayload(store, payload);
        }
      } catch (error) {
        if (isHttpStatus(error, 404)) {
          activitySupportedRef.current = false;
        } else {
          console.error('[useWorkbenchSync] Activity poll failed:', error);
        }
      } finally {
        inFlightActivityRef.current = null;
      }
    })();
    inFlightActivityRef.current = task;
    return task;
  }, [portalApi, store]);

  const refreshAll = useCallback(async () => {
    if (inFlightFullRef.current) return inFlightFullRef.current;
    const task = (async () => {
      store.setState((state) => (
        state.syncStatus === 'idle' ? { syncStatus: 'loading', syncError: null } : { syncError: null }
      ));

      try {
        const [nodesRes, projectsRes, activityRes, mainNodeRes, messagesRes, sharedRes] = await Promise.allSettled([
          portalApi.nodes.list(),
          portalApi.projects.list(),
          activitySupportedRef.current ? portalApi.activity.get() : Promise.resolve(null),
          portalApi.mainNode.get(),
          portalApi.messages.list(),
          sharedSupportedRef.current ? portalApi.sharedSessions.list() : Promise.resolve(null),
        ]);

        let syncedNodes: WorkbenchMachineSummary[] = [];
        if (nodesRes.status === 'fulfilled' && Array.isArray(nodesRes.value?.nodes)) {
          const existingNodes = store.getState().nodesById;
          syncedNodes = nodesRes.value.nodes
            .map((raw) => {
              const id = typeof raw.id === 'string' ? raw.id : typeof raw.nodeId === 'string' ? raw.nodeId : '';
              return normalizeNode(raw, id ? existingNodes[id] : undefined);
            })
            .filter((node): node is WorkbenchMachineSummary => node !== null);
          replaceWorkbenchNodes(store, syncedNodes);
        }

        if (projectsRes.status === 'fulfilled' && projectsRes.value) {
          applyProjectsPayload(store, projectsRes.value);
        }

        if (activityRes.status === 'fulfilled' && activityRes.value) {
          applyActivityPayload(store, activityRes.value);
        } else if (activityRes.status === 'rejected' && isHttpStatus(activityRes.reason, 404)) {
          activitySupportedRef.current = false;
        }

        if (sharedRes.status === 'rejected' && isHttpStatus(sharedRes.reason, 404)) {
          sharedSupportedRef.current = false;
        }

        store.setState((state) => {
          const next: Partial<typeof state> = {
            syncStatus: 'ready',
            lastSyncedAt: Date.now(),
          };
          if (mainNodeRes.status === 'fulfilled') {
            const mainNodeId = typeof mainNodeRes.value?.mainNodeId === 'string'
              ? mainNodeRes.value.mainNodeId
              : null;
            if (mainNodeId !== state.mainNodeId) next.mainNodeId = mainNodeId;
          }
          if (messagesRes.status === 'fulfilled' && Array.isArray(messagesRes.value?.messages)) {
            const record: Record<string, WorkbenchInboxMessage> = {};
            for (const raw of messagesRes.value.messages as Array<Record<string, unknown>>) {
              if (typeof raw?.id === 'string') record[raw.id] = raw as WorkbenchInboxMessage;
            }
            const nextInbox = replaceRecordEntries(state.inboxMessagesById, record);
            if (nextInbox !== state.inboxMessagesById) next.inboxMessagesById = nextInbox;
          }
          if (sharedRes.status === 'fulfilled' && Array.isArray(sharedRes.value?.grants)) {
            const record: Record<string, WorkbenchSharedGrant> = {};
            for (const raw of sharedRes.value.grants as Array<Record<string, unknown>>) {
              if (typeof raw?.id === 'string') record[raw.id] = raw as WorkbenchSharedGrant;
            }
            const nextShared = replaceRecordEntries(state.sharedGrantsById, record);
            if (nextShared !== state.sharedGrantsById) next.sharedGrantsById = nextShared;
          }
          return next;
        });

        if (registry && syncedNodes.length > 0) {
          await syncMachineListings(store, registry, syncedNodes);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Workbench sync failed';
        store.setState({ syncStatus: 'error', syncError: message });
      } finally {
        inFlightFullRef.current = null;
      }
    })();
    inFlightFullRef.current = task;
    return task;
  }, [portalApi, registry, store]);

  const markSessionRead = useCallback(
    async (nodeId: NodeId, sessionId: string, at = Date.now()) => {
      const key = sessionKey(nodeId, sessionId);
      const existing = store.getState().activityByKey[key];
      if (existing) {
        patchWorkbenchActivity(store, {
          [key]: { ...existing, readAt: at },
        });
      }
      if (!activitySupportedRef.current) return;
      try {
        await portalApi.activity.markReads([{ nodeId, sessionId, at }]);
      } catch (error) {
        if (isHttpStatus(error, 404) || isHttpStatus(error, 405)) {
          activitySupportedRef.current = false;
        } else {
          console.error('[useWorkbenchSync] markSessionRead failed:', error);
        }
      }
    },
    [portalApi, store],
  );

  // Live pooled WebSocket event bridge into normalized store.
  useEffect(() => {
    if (!enabled || !registry) return undefined;
    return registry.onEvent((nodeId, event) => {
      handleSocketServerEvent(store, nodeId, event);
    });
  }, [enabled, registry, store]);

  // Initial bootstrap + visibility-aware polling timers.
  useEffect(() => {
    if (!enabled) return undefined;

    void refreshAll();

    const activityTimer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void refreshActivity();
    }, activityPollMs);

    const fullTimer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void refreshAll();
    }, fullSyncPollMs);

    const handleResume = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      void refreshActivity();
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleResume);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleResume);
    }

    return () => {
      window.clearInterval(activityTimer);
      window.clearInterval(fullTimer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleResume);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleResume);
      }
    };
  }, [activityPollMs, enabled, fullSyncPollMs, refreshActivity, refreshAll]);

  return {
    refreshAll,
    refreshActivity,
    refreshProjects,
    markSessionRead,
  };
}
