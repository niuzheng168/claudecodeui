import { useEffect, useMemo, useState } from 'react';

import type { NodeApiClient } from '@/shared/api';
import { createPerNodeCache, useNodeApi } from '@/shared/transport';
import type { LLMProvider } from '@/shared/types';
import { getEnabledProviders, runsCopilotNatively } from '@/shared/utils';

/**
 * The backend-owned answer to "what can this provider actually do".
 *
 * Only the fields consumers outside chat need are declared; the matrix itself
 * is larger and lives in `provider-capabilities.service.ts`.
 */
type ProviderCapabilityRow = {
  provider: LLMProvider;
  supportsSessionForking?: boolean;
};

type ProviderCapabilities = Partial<Record<LLMProvider, ProviderCapabilityRow>>;

/**
 * Cached at module scope, for each machine, because the matrix is static for
 * the life of the server process and more than one part of the UI asks for it.
 * Without this, opening the sidebar would refetch it on every mount.
 */
const capabilitiesOf = createPerNodeCache(() => ({
  cached: null as ProviderCapabilities | null,
  inFlight: null as Promise<ProviderCapabilities> | null,
}));

async function loadCapabilities(api: NodeApiClient): Promise<ProviderCapabilities> {
  const capabilities = capabilitiesOf(api);
  if (capabilities.cached) {
    return capabilities.cached;
  }
  if (capabilities.inFlight) {
    return capabilities.inFlight;
  }

  capabilities.inFlight = (async () => {
    try {
      const response = await api.providers.capabilities();
      const body = (await response.json()) as { success?: boolean; data?: { providers?: ProviderCapabilityRow[] } };
      const rows = body.success && Array.isArray(body.data?.providers) ? body.data.providers : [];
      const byProvider: ProviderCapabilities = {};
      for (const row of rows) {
        byProvider[row.provider] = row;
      }
      capabilities.cached = byProvider;
      return byProvider;
    } catch (error) {
      console.error('Error loading provider capabilities:', error);
      // Not cached: a transient failure should not disable affordances for the
      // rest of the session.
      return {};
    } finally {
      capabilities.inFlight = null;
    }
  })();

  return capabilities.inFlight;
}

/**
 * Reports which providers can branch a session's transcript.
 *
 * Empty until the matrix loads, so an affordance is never offered and then
 * withdrawn.
 */
export function useSessionForkingProviders(): Set<LLMProvider> {
  const api = useNodeApi();
  const [providers, setProviders] = useState<Set<LLMProvider>>(() => new Set());

  useEffect(() => {
    let cancelled = false;

    void loadCapabilities(api).then((capabilities) => {
      if (cancelled) return;
      const forkable = new Set<LLMProvider>();
      for (const row of Object.values(capabilities)) {
        if (row?.supportsSessionForking) {
          forkable.add(row.provider);
        }
      }
      setProviders(forkable);
    });

    return () => {
      cancelled = true;
    };
  }, [api]);

  return providers;
}

/**
 * The harnesses the current node offers: this deployment's, without GitHub
 * Copilot until the node says it runs it itself. Used by the settings and
 * onboarding modules, whose copilot entry would lead nowhere on an older node.
 */
export function useOfferedProviders(): LLMProvider[] {
  const api = useNodeApi();
  // False until the matrix loads, so Copilot is never offered and then
  // withdrawn; it cannot be derived, as only the node knows its version's answer.
  const [copilotIsNative, setCopilotIsNative] = useState(false);

  useEffect(() => {
    let cancelled = false;

    void loadCapabilities(api).then((capabilities) => {
      if (!cancelled) setCopilotIsNative(runsCopilotNatively(capabilities.copilot));
    });

    return () => {
      cancelled = true;
    };
  }, [api]);

  return useMemo(
    () => getEnabledProviders().filter((provider) => provider !== 'copilot' || copilotIsNative),
    [copilotIsNative],
  );
}
