import { useEffect, useRef } from 'react';

/** Used by the settings, usage and admin panels: runs `task` on an interval while the page is visible, and when it becomes visible. */
export function useVisibleInterval(task: () => void, intervalMs: number): void {
  const taskRef = useRef(task);
  useEffect(() => {
    taskRef.current = task;
  }, [task]);

  useEffect(() => {
    const run = () => {
      if (document.visibilityState === 'visible') taskRef.current();
    };
    const timer = window.setInterval(run, intervalMs);
    document.addEventListener('visibilitychange', run);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', run);
    };
  }, [intervalMs]);
}
