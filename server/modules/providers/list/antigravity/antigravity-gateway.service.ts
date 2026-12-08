import { readBoundedJsonResponse, readCodeyModelApiConfiguration, readObjectRecord } from '@/shared/index.js';
import type { ProviderModelsDefinition, ProviderModelOption } from '@/shared/index.js';
import { startAntigravityCopilotBridge } from '@/modules/providers/list/antigravity/antigravity-copilot-bridge.service.js';

const CANONICAL_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'extra_high']);
const normalizeEffort = (value: string): string | undefined => {
  const canonical = value === 'xhigh' ? 'extra_high' : value;
  return CANONICAL_EFFORTS.has(canonical) ? canonical : undefined;
};

/** Auth, catalog and runtime share the same managed gateway, never ambient Google credentials. */
export function createAntigravityGateway(dependencies: {
  environment?: () => NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
} = {}) {
  const environment = dependencies.environment ?? (() => process.env);
  const request = dependencies.fetch ?? globalThis.fetch;
  // Usage/history reads must not refetch the catalog for every streamed step.
  let contextWindows = new Map<string, number>();
  let upstreamEfforts = new Map<string, Map<string, string>>();
  let catalogReadAt = 0;
  let catalogRequest: Promise<unknown> | undefined;
  async function getModels(): Promise<ProviderModelsDefinition> {
    const { key, baseUrl } = readCodeyModelApiConfiguration(environment());
    let response: Response;
    try {
      response = await request(`${baseUrl}/models`, {
        headers: { Authorization: `Bearer ${key}` }, redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch { throw new Error('The Codey model API is unavailable. Check the Copilot proxy.'); }
    if (!response.ok) throw new Error(`The Codey model API returned HTTP ${response.status}.`);
    const body = await readBoundedJsonResponse(response, 4 * 1024 * 1024).catch(() => null);
    if (!Array.isArray(body?.data)) throw new Error('Invalid Codey model catalog.');
    const options: ProviderModelOption[] = [];
    const nextUpstreamEfforts = new Map<string, Map<string, string>>();
    for (const raw of body.data) {
      const model = readObjectRecord(raw);
      if (typeof model?.id !== 'string' || !/(^|\/)gemini-/i.test(model.id)
        || options.some(option => option.value === model.id)
        || readObjectRecord(model.policy)?.state === 'disabled'
        || model.model_picker_enabled === false
        || !Array.isArray(model.supported_endpoints)
        || !model.supported_endpoints.includes('/chat/completions')) continue;
      const capabilities = readObjectRecord(model.capabilities);
      const window = readObjectRecord(capabilities?.limits)?.max_context_window_tokens;
      const contextWindow = typeof window === 'number' && Number.isSafeInteger(window) && window > 0 ? window : undefined;
      const supports = readObjectRecord(capabilities?.supports);
      const effortMap = new Map<string, string>();
      for (const rawEffort of Array.isArray(supports?.reasoning_effort) ? supports.reasoning_effort : []) {
        if (typeof rawEffort !== 'string') continue;
        const canonical = normalizeEffort(rawEffort);
        if (canonical && !effortMap.has(canonical)) effortMap.set(canonical, rawEffort);
      }
      const efforts = [...effortMap.keys()];
      nextUpstreamEfforts.set(model.id, effortMap);
      options.push({
        value: model.id, label: typeof model.name === 'string' ? model.name : model.id,
        description: 'Antigravity SDK · Copilot proxy (no Google login)',
        ...(contextWindow ? { contextWindow } : {}),
        ...(efforts.length ? { effort: { default: efforts.includes('high') ? 'high' : efforts[0],
          values: efforts.map(value => ({ value })) } } : {}),
      });
    }
    options.sort((a, b) => Number(b.value === 'gemini-4-carbon') - Number(a.value === 'gemini-4-carbon'));
    contextWindows = new Map(options.flatMap(option => option.contextWindow ? [[option.value, option.contextWindow]] : []));
    upstreamEfforts = nextUpstreamEfforts;
    catalogReadAt = Date.now();
    return { OPTIONS: options, DEFAULT: options[0]?.value ?? '', modelApiManaged: true };
  }
  return {
    isManaged: () => environment().CODEY_MANAGED === 'true',
    getModels,
    async getContextWindow(model: string): Promise<number | undefined> {
      if (environment().CODEY_MANAGED !== 'true') return undefined;
      const cached = contextWindows.get(model);
      if (Date.now() - catalogReadAt > 60_000) {
        catalogRequest ??= getModels().catch(() => undefined).finally(() => { catalogRequest = undefined; });
        // Return a known cached context window immediately and refresh in the
        // background so history/usage reads never block on a slow /models call.
        if (cached !== undefined && catalogReadAt > 0) {
          return cached;
        }
        await catalogRequest;
      }
      return contextWindows.get(model);
    },
    /**
     * Used by Antigravity automatic session titles for one direct Chat Completions
     * request with the same validated endpoint and key the managed bridge gets.
     * Null on unmanaged nodes, so ambient Google credentials are never used here;
     * throws like `getModels` when the gateway is misconfigured.
     */
    chatCompletionsRequest(): { url: string; headers: Record<string, string> } | null {
      if (environment().CODEY_MANAGED !== 'true') return null;
      const { key, baseUrl } = readCodeyModelApiConfiguration(environment());
      return {
        url: `${baseUrl}/chat/completions`,
        headers: { Authorization: `Bearer ${key}` },
      };
    },
    async open(model: string, effort?: string) {
      const option = (await getModels()).OPTIONS.find(item => item.value === model);
      if (!option) throw new Error(`The Copilot proxy does not offer ${model}. Check Copilot model access and proxy discovery; Google login is not required.`);
      const canonicalEffort = effort ? normalizeEffort(effort) : undefined;
      if (effort && (!canonicalEffort || !option.effort?.values.some(value => value.value === canonicalEffort))) {
        throw new Error(`The Copilot proxy does not offer thinking level ${effort} for ${model}.`);
      }
      const upstreamEffort = canonicalEffort
        ? upstreamEfforts.get(model)?.get(canonicalEffort) ?? canonicalEffort
        : undefined;
      return startAntigravityCopilotBridge({
        ...readCodeyModelApiConfiguration(environment()), model, effort: upstreamEffort, fetch: request,
      });
    },
  };
}

/** Provider registry facets use this host-owned gateway instance. */
export const antigravityGateway = createAntigravityGateway();
