import { useEffect, useRef, useState } from 'react';

import { errorMessage, toEpochMs } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { WorkbenchMachineSummary } from '@/modules/workbench-shell/store';
import type { NodeTransportRegistry } from '@/shared/transport';

/** The HTTP status of a failed request; 409 means the entry was changed elsewhere first. */
export function httpStatusOf(error: unknown): number | undefined {
  const status = error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined;
  return typeof status === 'number' ? status : undefined;
}

const NODE_TIMEOUT_MS = 30_000;

/** A request to one machine's Workspace that gives up after a while: a machine that hangs must not leave the page waiting. */
export async function fetchFromNode(
  registry: NodeTransportRegistry | null | undefined,
  machine: WorkbenchMachineSummary,
  path: string,
  { signal, body }: { signal?: AbortSignal; body?: unknown } = {},
): Promise<Response> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, NODE_TIMEOUT_MS);
  const init = {
    signal: controller.signal,
    ...(body === undefined
      ? {}
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  };
  try {
    if (registry) return await registry.getTransport(machine.id).fetch(path, init);
    const base = (machine.basePath || `/cloudcli/${encodeURIComponent(machine.id)}/`).replace(/\/*$/, '');
    return await fetch(`${base}${path}`, { credentials: 'same-origin', cache: 'no-store', ...init });
  } catch (error) {
    throw timedOut ? new Error('机器没有及时回应') : new Error(errorMessage(error, '连不上这台机器'));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/** "5 分钟前", "3 天前", or past a week the date. */
export function relativeTime(value: unknown, now = Date.now()): string {
  const time = toEpochMs(value);
  if (!time) return '';
  const minutes = Math.round((now - time) / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days} 天前`;
  return new Date(time).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

export function clockTime(time: number): string {
  return new Date(time).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** A time still to come: "40 分钟后", "2 小时后", or past a day its date and hour. */
export function laterTime(time: number, now = Date.now()): string {
  const minutes = Math.round((time - now) / 60_000);
  if (minutes < 1) return '马上';
  if (minutes < 60) return `${minutes} 分钟后`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} 小时后`;
  return clockTime(time);
}

const kept = new Map<string, unknown>();

/** State that outlives its tab, such as filters: leaving the tab and coming back shows it as it was. Not saved across page loads. */
export function useKeptState<T>(key: string, initial: () => T) {
  const [value, setValue] = useState<T>(() => (kept.has(key) ? (kept.get(key) as T) : initial()));
  useEffect(() => {
    kept.set(key, value);
  }, [key, value]);
  return [value, setValue] as const;
}

/** For a dialog the user types in: a click beside it must not throw that away; Esc and the buttons close it. */
export function useStaysOpenBeside(onOpenChange: (open: boolean) => void) {
  const besideRef = useRef(false);
  return {
    onPointerDownOutside: () => {
      besideRef.current = true;
    },
    onOpenChange: (open: boolean) => {
      if (open || !besideRef.current) onOpenChange(open);
      besideRef.current = false;
    },
  };
}

/** For tests: forgets what the tabs kept. */
export function forgetKeptState(): void {
  kept.clear();
}
