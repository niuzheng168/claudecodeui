import { useEffect, useState } from 'react';

import type { NodeApiClient } from '@/shared/api';
import { useUiPreferences } from '@/shared/context/UiPreferencesContext';
import { createPerNodeCache, useNodeApi } from '@/shared/transport';
import { readVoiceConfig, VOICE_CONFIG_SYNC_EVENT } from '@/shared/voiceConfig';
import { isCodeyPortalSso } from '@/shared/utils';

// Voice UI is gated on the `voiceEnabled` UI preference (toggled in Quick Settings /
// the Settings modal) and a configured voice backend.
const healthRequestOf = createPerNodeCache(() => ({ pending: null as Promise<boolean> | null }));

function checkVoiceHealth(api: NodeApiClient): Promise<boolean> {
  const healthRequest = healthRequestOf(api);
  if (healthRequest.pending) return healthRequest.pending;
  const request = api.voice.health()
    .then(async (response) => {
      if (!response.ok) throw new Error(`Voice health check failed (${response.status})`);
      const data = await response.json();
      return data?.configured === true;
    })
    .finally(() => {
      healthRequest.pending = null;
    });
  healthRequest.pending = request;
  return request;
}

export function useVoiceAvailable(): boolean {
  const api = useNodeApi();
  const managed = isCodeyPortalSso();
  // Read through the shared preferences owner. This used to re-parse the
  // preferences blob and register its own storage + sync listeners, once per
  // assistant message row.
  const { voiceEnabled: enabled } = useUiPreferences();
  // Standalone STT/TTS availability; managed Codey input has a separate broker and no TTS endpoint.
  const [available, setAvailable] = useState(false);

  useEffect(() => {
    let active = true;
    let requestId = 0;

    const check = async () => {
      if (!enabled || managed) {
        setAvailable(false);
        return;
      }
      if (readVoiceConfig().baseUrl.trim()) {
        setAvailable(true);
        return;
      }
      const id = ++requestId;
      try {
        const result = await checkVoiceHealth(api);
        if (active && id === requestId) setAvailable(result);
      } catch {
        if (active && id === requestId) setAvailable(false);
      }
    };

    void check();
    window.addEventListener(VOICE_CONFIG_SYNC_EVENT, check);
    return () => {
      active = false;
      window.removeEventListener(VOICE_CONFIG_SYNC_EVENT, check);
    };
  }, [api, enabled, managed]);

  return !managed && enabled && available;
}
