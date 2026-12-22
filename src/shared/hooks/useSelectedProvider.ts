import { useEffect, useState } from 'react';

import { readSelectedProvider } from '@/shared/selectedProvider';
import { useNodeTransport } from '@/shared/transport';
import type { LLMProvider } from '@/shared/types';

/** Used by the git-panel module (to attribute a generated commit message to a provider) and the quick-settings-panel module (to list the provider's slash commands). */
export function useSelectedProvider(): LLMProvider {
  const { preferences } = useNodeTransport();
  // Mirrors the stored selection so the panel re-renders when it changes.
  // Reading storage during render would not, and this value decides which
  // provider a generated commit message is attributed to.
  const [provider, setProvider] = useState(() => readSelectedProvider(preferences));

  // One subscription covers a switch made in this tab and one hydrated from the
  // server, including a switch made on another device: the store notifies
  // synchronously in the writing tab too.
  useEffect(() => preferences.subscribe(() => {
    setProvider(readSelectedProvider(preferences));
  }), [preferences]);

  return provider;
}
