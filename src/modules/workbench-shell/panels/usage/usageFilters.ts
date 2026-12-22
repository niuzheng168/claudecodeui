import { USAGE_PERIODS } from '@/modules/workbench-shell/model';
import type { UsageGroup, UsagePeriod } from '@/modules/workbench-shell/model';

export type UsageFilters = {
  period: UsagePeriod;
  group: UsageGroup;
  /** Null: every machine. */
  selectedNodes: string[] | null;
};

/** `?tab=usage&period=day&nodes=a,b`, which the Portal's old usage links lead to; null when the address names neither. */
export function readUsageFilters(search: string): Partial<UsageFilters> | null {
  const params = new URLSearchParams(search);
  const period = params.get('period');
  const nodes = (params.get('nodes') ?? '').split(',').map((id) => id.trim()).filter(Boolean);
  if (!period && nodes.length === 0) return null;
  return {
    ...(period && period in USAGE_PERIODS ? { period: period as UsagePeriod } : {}),
    ...(nodes.length ? { selectedNodes: nodes } : {}),
  };
}

/** Writes the filters into the address, leaving out what is the default. */
export function writeUsageFilters({ period, selectedNodes }: UsageFilters): void {
  const url = new URL(window.location.href);
  if (period === 'week') url.searchParams.delete('period');
  else url.searchParams.set('period', period);
  if (selectedNodes?.length) url.searchParams.set('nodes', selectedNodes.join(','));
  else url.searchParams.delete('nodes');
  if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url);
}
