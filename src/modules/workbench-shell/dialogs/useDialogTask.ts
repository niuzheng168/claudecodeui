import { useCallback, useEffect, useRef, useState } from 'react';

import { errorMessage } from '@/modules/workbench-shell/panels/project/projectPanelUtils';

/**
 * What a dialog's buttons do: one at a time, with the reason in the dialog when
 * it fails. `run` resolves to whether it went well while the dialog is still open.
 * Used by the Workbench dialogs.
 */
export function useDialogTask() {
  // Keeps the buttons off while the answer is on its way, so nothing is sent twice.
  const [isBusy, setIsBusy] = useState(false);
  // Why the last try failed.
  const [error, setError] = useState('');
  const openRef = useRef(true);

  useEffect(() => {
    openRef.current = true;
    return () => {
      openRef.current = false;
    };
  }, []);

  const isOpen = useCallback(() => openRef.current, []);

  const run = useCallback(async (task: () => Promise<void>): Promise<boolean> => {
    setIsBusy(true);
    setError('');
    try {
      await task();
      return openRef.current;
    } catch (cause) {
      setError(errorMessage(cause));
      return false;
    } finally {
      setIsBusy(false);
    }
  }, []);

  return { isBusy, error, setError, isOpen, run };
}
