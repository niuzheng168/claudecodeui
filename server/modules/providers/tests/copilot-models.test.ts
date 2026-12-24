import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { copilotContextTier, CopilotProviderModels, createCopilotCatalog } from '@/modules/providers/list/copilot/copilot-models.provider.js';
import { AppError } from '@/shared/index.js';

import { withFakeCopilot } from './fixtures/fake-copilot-runtime.js';

type Catalog = ReturnType<typeof createCopilotCatalog>;
type CopilotModel = Awaited<ReturnType<Catalog['list']>>[number];

const model = (id: string, fields: Record<string, unknown> = {}) => (
  { id, name: id.toUpperCase(), capabilities: { limits: { max_prompt_tokens: 128_000, max_context_window_tokens: 200_000 } }, ...fields }
) as unknown as CopilotModel;
const provider = (models: CopilotModel[]) => new CopilotProviderModels(createCopilotCatalog(async () => models));

const LONG = { billing: { tokenPrices: { maxPromptTokens: 272_000, longContext: { maxPromptTokens: 872_000 } } } };

test('the picker offers the account\'s own models, with their windows and effort levels', async () => {
  await withFakeCopilot(async () => {
    const { OPTIONS, DEFAULT } = await provider([
      model('gpt-6-luna', { name: 'GPT-6 Luna', vendor: 'OpenAI', supportedReasoningEfforts: ['none', 'low', 'high'], defaultReasoningEffort: 'low', ...LONG }),
      model('gemini-4-hydrogen', { supportedReasoningEfforts: ['medium', 'high'] }),
      model('switched-off', { policy: { state: 'disabled' } }),
      model('auto', { capabilities: {} }),
    ]).getSupportedModels();
    assert.deepEqual(OPTIONS, [
      {
        value: 'gpt-6-luna', label: 'GPT-6 Luna', description: 'GitHub Copilot · OpenAI', contextWindow: 872_000,
        effort: { default: 'low', values: [{ value: 'none' }, { value: 'low' }, { value: 'high' }] },
      },
      { value: 'gemini-4-hydrogen', label: 'GEMINI-4-HYDROGEN', description: 'GitHub Copilot', contextWindow: 128_000, effort: { default: 'medium', values: [{ value: 'medium' }, { value: 'high' }] } },
      { value: 'auto', label: 'AUTO', description: 'GitHub Copilot picks a model for each task' },
    ]);
    assert.equal(DEFAULT, 'auto');
  });
});

test('the default is the model chosen in Copilot, as long as the account still has it', async () => {
  await withFakeCopilot(async ({ home }) => {
    const models = provider([model('gpt-6-luna'), model('gemini-4-hydrogen')]);
    assert.equal((await models.getSupportedModels()).DEFAULT, 'gpt-6-luna', 'without `auto`, the first');
    await mkdir(home, { recursive: true });
    await writeFile(path.join(home, 'settings.json'), '{"model":"gemini-4-hydrogen"}');
    assert.deepEqual(await models.getCurrentActiveModel(), { model: 'gemini-4-hydrogen', isFallback: true });
    await writeFile(path.join(home, 'settings.json'), '{"model":"retired"}');
    assert.equal((await models.getSupportedModels()).DEFAULT, 'gpt-6-luna');
    await writeFile(path.join(home, 'settings.json'), '{not json');
    assert.equal((await models.getSupportedModels()).DEFAULT, 'gpt-6-luna');
    assert.equal((await provider([]).getSupportedModels()).DEFAULT, '');
  });
});

test('the largest window is used unless the node says otherwise', () => {
  assert.equal(copilotContextTier(model('a', LONG), {}), 'long_context');
  assert.equal(copilotContextTier(model('a', LONG), { CODEY_COPILOT_CONTEXT_TIER: 'default' }), 'default');
  assert.equal(copilotContextTier(model('a'), {}), 'default');
  assert.equal(copilotContextTier(undefined, {}), 'default');
});

test('the catalog is asked for once, and again after a failure or a new sign-in', async () => {
  let asked = 0;
  let fails = true;
  const catalog = createCopilotCatalog(async () => {
    asked += 1;
    if (fails) throw new Error('offline');
    return [model('gpt-6-luna')];
  });
  const outcomes = await Promise.allSettled([catalog.list(), catalog.list()]);
  assert.deepEqual([outcomes.map(({ status }) => status), asked], [['rejected', 'rejected'], 1]);
  fails = false;
  assert.equal((await catalog.find('gpt-6-luna'))?.id, 'gpt-6-luna');
  assert.equal(await catalog.find('unknown'), undefined);
  assert.equal(asked, 2);
  catalog.reset();
  await catalog.list();
  assert.equal(asked, 3);
});

test('a list that cannot be read says why, and a missing sign-in says how to fix it', async () => {
  const failing = (error: Error) => new CopilotProviderModels(createCopilotCatalog(() => Promise.reject(error))).getSupportedModels();
  await assert.rejects(failing(new Error('offline')), { code: 'COPILOT_MODELS_UNAVAILABLE', message: /offline/ });
  await assert.rejects(failing(new AppError('Sign in.', { code: 'COPILOT_NOT_SIGNED_IN', statusCode: 401 })), { code: 'COPILOT_NOT_SIGNED_IN' });
  await withFakeCopilot(async ({ copilot }) => {
    copilot.auth = { isAuthenticated: false };
    await assert.rejects(new CopilotProviderModels().getSupportedModels(), { code: 'COPILOT_NOT_SIGNED_IN', message: /gh auth login/ });
    process.env.CODEY_MANAGED = 'true';
    await assert.rejects(new CopilotProviderModels().getSupportedModels(), { message: /codey copilot login/ });
    copilot.auth = { isAuthenticated: true, authType: 'user', login: 'octocat' };
    assert.deepEqual((await new CopilotProviderModels().getSupportedModels()).OPTIONS.map(({ value }) => value), ['gpt-6-luna'], 'asked again once signed in');
  });
});
