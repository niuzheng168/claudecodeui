import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { useAutoAdvance } from '@/modules/delivery-map/hooks/useAutoAdvance';
import type { AutoAdvanceGoal } from '@/shared/types';
import { cn } from '@/shared/utils';

const GOALS: readonly AutoAdvanceGoal[] = ['off', 'merge', 'rollout'];

/** Rendered by DeliveryMap's header: how far new PRs of every session are taken without anyone asking (自动推进). */
export default function AutoAdvanceControl({ autoAdvance }: { autoAdvance: ReturnType<typeof useAutoAdvance> }) {
  const { t } = useTranslation();
  const { state, saving, failed, setGoal } = autoAdvance;
  if (!state) return null;
  return (
    <div className="flex flex-col gap-1 sm:items-end">
      <div className="flex items-center gap-2">
        <span className="text-xs font-medium text-foreground" id="delivery-auto-advance">{t('deliveryMap.auto.label')}</span>
        <div role="radiogroup" aria-labelledby="delivery-auto-advance" className="inline-flex rounded-lg bg-muted/60 p-[3px]">
          {GOALS.map((goal) => (
            <button
              key={goal}
              type="button"
              role="radio"
              aria-checked={state.goal === goal}
              disabled={saving !== null}
              onClick={() => { if (state.goal !== goal) void setGoal(goal); }}
              className={cn(
                'inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/60',
                state.goal === goal ? 'bg-background text-foreground shadow-sm ring-1 ring-border/50' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {saving === goal && <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />}
              {t(`deliveryMap.auto.${goal}`)}
            </button>
          ))}
        </div>
      </div>
      <p className={cn('max-w-xl text-xs leading-relaxed sm:text-right', failed ? 'text-red-700 dark:text-red-300' : 'text-muted-foreground')}>
        {failed ? t('deliveryMap.auto.saveFailed') : t(state.goal === 'off' && state.projectSince ? 'deliveryMap.auto.projectHint' : `deliveryMap.auto.${state.goal}Hint`)}
      </p>
    </div>
  );
}
