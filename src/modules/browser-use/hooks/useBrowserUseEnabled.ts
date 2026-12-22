import { useCallback, useEffect, useState } from 'react';

import { useNodeApi } from '@/shared/transport';

/** Tracks whether the Browser Use workspace is enabled in server settings. */
export function useBrowserUseEnabled() {
  const api = useNodeApi();
  const [browserUseEnabled, setBrowserUseEnabled] = useState(false);

  const loadBrowserUseSettings = useCallback(async () => {
    try {
      const response = await api.browserUse.settings();
      const data = await response.json();
      setBrowserUseEnabled(Boolean(
        response.ok
        && data?.success !== false
        && data?.data?.settings?.enabled,
      ));
    } catch {
      setBrowserUseEnabled(false);
    }
  }, [api]);

  useEffect(() => {
    void loadBrowserUseSettings();
    window.addEventListener('browserUseSettingsChanged', loadBrowserUseSettings);
    return () => window.removeEventListener('browserUseSettingsChanged', loadBrowserUseSettings);
  }, [loadBrowserUseSettings]);

  return browserUseEnabled;
}
