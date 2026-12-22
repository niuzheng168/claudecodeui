import { useEffect, useState } from 'react';

import type { WorkbenchMachineSummary } from '@/modules/workbench-shell/store';

export type { NotifyFn } from '@/modules/workbench-shell/store';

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
