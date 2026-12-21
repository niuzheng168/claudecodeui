import { useContext, useEffect, useState } from 'react';

import {
  isPathWithin,
  isTaskPath,
  projectDirectoryScopes,
} from '@/modules/workbench-shell/model';
import type { OverviewActivityEntry } from '@/modules/workbench-shell/model';
import { WorkbenchStoreContext } from '@/modules/workbench-shell/store';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchSessionActivity,
  WorkbenchSessionSummary,
  WorkbenchStore,
} from '@/modules/workbench-shell/store';

export type NotifyFn = (message: string, tone?: 'info' | 'success' | 'error') => void;

export type TaskFolderKind = 'task' | 'ado' | 'auto';

export type ProjectTaskFolderBadge = {
  name: string;
  kind: TaskFolderKind;
  label: string;
  fullPath: string;
};

const TASK_FOLDER_RE = /[\\/]tasks[\\/](codey-(task|ado|auto)-[0-9]+)[\\/]?$/;

const TASK_KIND_LABELS: Readonly<Record<TaskFolderKind, string>> = Object.freeze({
  task: '任务目录',
  ado: 'ADO 目录',
  auto: '自动化目录',
});

export function extractTaskFolderBadge(path: string | null | undefined): ProjectTaskFolderBadge | null {
  if (!path || !isTaskPath(path)) return null;
  const match = TASK_FOLDER_RE.exec(path);
  if (!match) return null;
  const kind = match[2] as TaskFolderKind;
  return {
    name: match[1],
    kind,
    label: TASK_KIND_LABELS[kind],
    fullPath: path,
  };
}

export function toEpochMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && asNumber > 0) return asNumber;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function formatClockTime(value: unknown): string {
  const ms = toEpochMs(value);
  if (ms <= 0) return '—';
  return new Date(ms).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function formatShortDate(value: unknown): string {
  const ms = toEpochMs(value);
  if (ms <= 0) return '—';
  return new Date(ms).toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

export function errorMessage(error: unknown, fallback = '操作失败'): string {
  if (error instanceof Error && error.message) return error.message;
  if (error && typeof error === 'object' && 'message' in error) {
    const candidate = (error as { message?: unknown }).message;
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  if (typeof error === 'string' && error.trim()) return error.trim();
  return fallback;
}

export function machineNameOf(machines: readonly WorkbenchMachineSummary[], nodeId: string): string {
  const found = machines.find((machine) => machine.id === nodeId);
  return found?.name || nodeId;
}

export function machineOnlineOf(machine: WorkbenchMachineSummary | null | undefined): boolean {
  if (!machine) return false;
  if (typeof machine.online === 'boolean') return machine.online;
  return machine.status === 'online' || machine.connectionStatus === 'connected';
}

export type EnrichedSessionActivity = OverviewActivityEntry & {
  title: string;
  path: string;
  provider: string;
  summaryText: string;
  taskBadge: ProjectTaskFolderBadge | null;
  session: WorkbenchSessionSummary | null;
};

export function toOverviewActivityEntry(activity: WorkbenchSessionActivity): OverviewActivityEntry {
  const rawState =
    typeof activity.state === 'string' && activity.state
      ? activity.state
      : activity.waitingForUser
        ? 'waiting'
        : activity.status;
  const lastActivity = toEpochMs(activity.lastActivity ?? activity.lastActivityAt);
  const turnEndedAt = toEpochMs(activity.turnEndedAt);
  const readAt = toEpochMs(activity.readAt);
  const since = toEpochMs(activity.since) || lastActivity || turnEndedAt;
  return {
    nodeId: activity.nodeId,
    sessionId: activity.sessionId,
    state: rawState || 'idle',
    waitingKind: activity.waitingKind,
    outcome: activity.outcome,
    since: since || undefined,
    lastActivity: lastActivity || undefined,
    turnEndedAt: turnEndedAt || undefined,
    readAt: readAt || undefined,
  };
}

export function sessionBelongsToProject(
  session: WorkbenchSessionSummary,
  project: WorkbenchProject,
): boolean {
  if (session.projectId !== undefined && session.projectId !== null) {
    return session.projectId === project.id;
  }
  const sessionPath = session.path || session.directory || '';
  if (!sessionPath) return false;
  const scopes = projectDirectoryScopes(project.directories);
  return scopes.some(
    (scope) => scope.nodeId === session.nodeId && isPathWithin(sessionPath, scope.path),
  );
}

export function useOptionalWorkbenchStore(): WorkbenchStore | null {
  return useContext(WorkbenchStoreContext);
}

/**
 * Pure-render-safe clock hook: avoids calling `Date.now()` directly during render
 * (required by `react/purity`), updating periodically when `intervalMs > 0`.
 */
export function useNowMs(intervalMs = 30_000): number {
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    if (intervalMs <= 0) return;
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
