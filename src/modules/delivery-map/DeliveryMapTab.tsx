import { Loader2, Map as MapIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

import type { SessionPullRequestsState } from '@/modules/delivery-map/hooks/useSessionPullRequests';
import { buildDeliveryLanes, countPhases } from '@/modules/delivery-map/utils/deliveryLanes';
import { Pill, Tooltip } from '@/shared/ui';
import { cn } from '@/shared/utils';

type DeliveryMapTabProps = {
  sessionId: string;
  state: SessionPullRequestsState;
  isActive: boolean;
  onSelect: () => void;
  /** Moves between the tabs of the bar it sits in. */
  onKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void;
};

/**
 * Rendered by project-workspace in the chat group of the tab bar: opens the
 * delivery map, says how many PRs the session has, and lights up when one
 * appears or needs the user.
 */
export default function DeliveryMapTab({ sessionId, state, isActive, onSelect, onKeyDown }: DeliveryMapTabProps) {
  const { t } = useTranslation();
  const { pullRequests, drives, loaded } = state;
  const count = pullRequests.length;
  // How many PRs the user has seen of this session: those there when it was opened, and all once they open the map.
  const [seen, setSeen] = useState<{ sessionId: string; count: number } | null>(null);
  useEffect(() => {
    if (!loaded) return;
    setSeen((current) => {
      const next = isActive || current?.sessionId !== sessionId ? count : Math.min(current.count, count);
      return current?.sessionId === sessionId && current.count === next ? current : { sessionId, count: next };
    });
  }, [count, isActive, loaded, sessionId]);

  const { needsYou } = useMemo(() => countPhases(buildDeliveryLanes(pullRequests, drives)), [drives, pullRequests]);
  const working = drives.some((drive) => drive.status === 'driving' || drive.workerBusy);
  const fresh = seen?.sessionId === sessionId && count > seen.count;
  const label = [
    t('deliveryMap.title'),
    count > 0 ? t('deliveryMap.tab.count', { count }) : '',
    fresh ? t('deliveryMap.tab.fresh') : '',
    needsYou > 0 ? t('deliveryMap.phase.needsYou', { count: needsYou }) : '',
  ].filter(Boolean).join(' · ');

  return (
    <Tooltip content={label} position="bottom">
      <Pill
        role="tab"
        aria-label={label}
        aria-selected={isActive}
        tabIndex={isActive ? 0 : -1}
        isActive={isActive}
        onClick={onSelect}
        onKeyDown={onKeyDown}
        className={cn('h-8 px-2.5 py-[5px]', fresh && 'bg-primary/10 text-primary ring-1 ring-primary/40')}
      >
        {working
          ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" aria-hidden="true" />
          : <MapIcon className={cn('h-3.5 w-3.5 shrink-0', count > 0 && 'text-primary')} strokeWidth={isActive || count > 0 ? 2.1 : 1.8} aria-hidden="true" />}
        <span className={cn('truncate lg:inline', isActive ? 'inline max-w-28' : 'hidden')}>{t('deliveryMap.title')}</span>
        {count > 0 && (
          <span
            className={cn(
              'inline-flex min-w-[18px] items-center justify-center rounded-full px-1.5 py-0.5 text-[11px] font-semibold tabular-nums leading-none',
              needsYou > 0 ? 'bg-amber-500/20 text-amber-800 dark:text-amber-200' : 'bg-primary/15 text-primary',
            )}
          >
            {count}
          </span>
        )}
      </Pill>
    </Tooltip>
  );
}
