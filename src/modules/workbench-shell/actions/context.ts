import { createContext, useContext } from 'react';

import type { WorkbenchActions } from '@/modules/workbench-shell/actions/types';

export const WorkbenchActionsContext = createContext<WorkbenchActions | null>(null);

/** What the Workbench can do; throws outside `WorkbenchActionsContext`. */
export function useWorkbenchActions(): WorkbenchActions {
  const actions = useContext(WorkbenchActionsContext);
  if (!actions) {
    throw new Error('useWorkbenchActions must be used within a WorkbenchActionsContext.Provider');
  }
  return actions;
}
