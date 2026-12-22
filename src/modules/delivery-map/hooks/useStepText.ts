import { useTranslation } from 'react-i18next';

import type { DeliveryStep } from '@/modules/delivery-map/utils/deliveryLanes';

/** Returns what a step says about itself in the user's language, for the lanes and the panel. */
export function useStepText(): (step: DeliveryStep) => string {
  const { t } = useTranslation();
  return (step) => t(`deliveryMap.state.${step.id}.${step.state}`, { count: step.count, total: step.total });
}
