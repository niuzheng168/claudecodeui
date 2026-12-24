import path from 'node:path';

import type { CopilotClient } from '@microsoft/copilot-sdk';

import { copilotDirectory, requireCopilotCredential } from '@/modules/providers/list/copilot/copilot-client.service.js';
import { copilotHome } from '@/modules/providers/list/copilot/copilot-settings.service.js';
import { AppError, readJsonConfig, readOptionalString } from '@/shared/index.js';
import type { IProviderModels, ProviderModelOption, ProviderModelsDefinition } from '@/shared/index.js';

type CopilotModel = Awaited<ReturnType<CopilotClient['listModels']>>[number];

const CATALOG_TTL_MS = 5 * 60_000;

/** Copilot picks a model per task itself under this name. */
const AUTO_MODEL = 'auto';

/** Copilot offers some models' full window as a tier of its own, which costs more once a prompt outgrows the regular one. */
export type CopilotContextTier = 'default' | 'long_context';

/**
 * The runtime opens every session with the largest window its model has, as
 * the other harnesses do. `CODEY_COPILOT_CONTEXT_TIER=default` keeps the regular one.
 */
export function copilotContextTier(model: CopilotModel | undefined, env: NodeJS.ProcessEnv = process.env): CopilotContextTier {
  return model?.billing?.tokenPrices?.longContext && env.CODEY_COPILOT_CONTEXT_TIER !== 'default' ? 'long_context' : 'default';
}

function toOption(model: CopilotModel): ProviderModelOption {
  const prices = model.billing?.tokenPrices;
  const limits = model.capabilities.limits;
  const efforts = model.supportedReasoningEfforts ?? [];
  const contextWindow = (copilotContextTier(model) === 'long_context' ? prices?.longContext?.maxPromptTokens : prices?.maxPromptTokens)
    || limits?.max_prompt_tokens || limits?.max_context_window_tokens;
  return {
    value: model.id,
    label: model.name,
    description: model.id === AUTO_MODEL ? 'GitHub Copilot picks a model for each task' : ['GitHub Copilot', model.vendor].filter(Boolean).join(' · '),
    ...(contextWindow ? { contextWindow } : {}),
    ...(efforts.length ? {
      effort: { default: model.defaultReasoningEffort ?? efforts[0], values: efforts.map((value) => ({ value })) },
    } : {}),
  };
}

async function listAccountModels(): Promise<CopilotModel[]> {
  await requireCopilotCredential();
  return copilotDirectory.use((client) => client.listModels());
}

/** Exported for tests; everything else shares `copilotCatalog`. */
export function createCopilotCatalog(listModels: () => Promise<CopilotModel[]> = listAccountModels) {
  let cached: { models: Promise<CopilotModel[]>; expiresAt: number } | null = null;

  /** The models the signed-in account may use, as Copilot lists them. */
  async function list(): Promise<CopilotModel[]> {
    if (!cached || cached.expiresAt < Date.now()) {
      const entry = {
        models: listModels().then((models) => models.filter((model) => model.policy?.state !== 'disabled')),
        expiresAt: Date.now() + CATALOG_TTL_MS,
      };
      cached = entry;
      entry.models.catch(() => { if (cached === entry) cached = null; });
    }
    return cached.models;
  }

  return {
    list,
    /** A model by ID, or undefined for one the account does not list. */
    find: async (id: string | undefined): Promise<CopilotModel | undefined> => (await list()).find((model) => model.id === id),
    /** After a new sign-in the next read asks the new account. */
    reset(): void { cached = null; },
  };
}

/** The runtime and the model picker read the account's catalog here. */
export const copilotCatalog = createCopilotCatalog();

/** The provider registry offers the signed-in account's own models; nothing about them is built in. */
export class CopilotProviderModels implements IProviderModels {
  constructor(private readonly catalog = copilotCatalog) {}

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    let models: CopilotModel[];
    try {
      models = await this.catalog.list();
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(`GitHub Copilot could not list its models: ${error instanceof Error ? error.message : String(error)}`, {
        code: 'COPILOT_MODELS_UNAVAILABLE', statusCode: 503,
      });
    }
    // The model chosen in Copilot itself, else the one it would pick.
    const chosen = readOptionalString((await readJsonConfig(path.join(copilotHome(), 'settings.json')).catch(() => ({} as Record<string, unknown>))).model);
    const preferred = [chosen, AUTO_MODEL].find((id) => models.some((model) => model.id === id));
    return { OPTIONS: models.map(toOption), DEFAULT: preferred ?? models[0]?.id ?? '' };
  }

  async getCurrentActiveModel() {
    return { model: (await this.getSupportedModels()).DEFAULT, isFallback: true };
  }
}
