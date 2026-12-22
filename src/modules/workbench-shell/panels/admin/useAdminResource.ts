import { useCallback, useEffect, useState } from 'react';

import { errorMessage } from '@/modules/workbench-shell/panels/project/projectPanelUtils';

export type AdminResource<T> = {
  data: T | null;
  loading: boolean;
  /** Why the last read failed; `data` is then what was read before. */
  error: string;
  reload: () => void;
  /** Takes the Portal's answer to a change, which is the new data. */
  replace: (data: T) => void;
};

/** Used by AdminPanel for each of its blocks: read when the block opens and again when asked. */
export function useAdminResource<T>(read: () => Promise<T>): AdminResource<T> {
  // Each reload is a new run.
  const [run, setRun] = useState(0);
  // The last good answer, why the last read failed, and which run that was.
  const [state, setState] = useState<{ data: T | null; error: string; doneRun: number }>({
    data: null,
    error: '',
    doneRun: -1,
  });

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const data = await read();
        if (active) setState({ data, error: '', doneRun: run });
      } catch (error) {
        if (active) setState((prev) => ({ ...prev, error: errorMessage(error), doneRun: run }));
      }
    })();
    return () => {
      active = false;
    };
  }, [read, run]);

  return {
    data: state.data,
    error: state.error,
    loading: state.doneRun !== run,
    reload: useCallback(() => setRun((prev) => prev + 1), []),
    replace: useCallback((data: T) => setState((prev) => ({ ...prev, data, error: '' })), []),
  };
}
