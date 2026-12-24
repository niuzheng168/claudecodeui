import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';
import type { ProjectSession, ProviderModelsDefinition } from '@/shared/types';

/**
 * One UI is served to nodes of every version. A node with the native GitHub
 * Copilot harness offers the models, efforts and modes of the signed-in
 * account; an older one reaches `copilot` through the generic ACP bridge, whose
 * capability row has no forking, and must neither offer it for a new chat nor
 * overwrite what the browser remembers for the machines that have it.
 */

const mocks = vi.hoisted(() => ({ models: vi.fn(), capabilities: vi.fn() }));

const okJson = (data: unknown) => Promise.resolve({ ok: true, json: async () => data });

vi.mock('@/shared/api', () => ({
  api: {
    user: {
      preferences: () => okJson({ success: true, preferences: {} }),
      savePreferences: () => okJson({ success: true, preferences: {} }),
    },
    providers: {
      models: mocks.models,
      capabilities: mocks.capabilities,
      projectSelection: () => okJson({ success: true, data: null }),
      sessionActiveModel: () => okJson({ success: true, data: null }),
    },
  },
}));

const effort = (values: string[], standard: string) => ({ default: standard, values: values.map((value) => ({ value })) });
const CODEX: ProviderModelsDefinition = { DEFAULT: 'gpt-6.1-sol', OPTIONS: [{ value: 'gpt-6.1-sol', label: 'Sol' }] };
const COPILOT: ProviderModelsDefinition = {
  DEFAULT: 'auto',
  OPTIONS: [
    { value: 'auto', label: 'Auto' },
    { value: 'gpt-6.2', label: 'GPT-6.2', effort: effort(['none', 'low', 'medium', 'high', 'xhigh'], 'medium') },
  ],
};
const GENERIC_COPILOT: ProviderModelsDefinition = { DEFAULT: 'default', OPTIONS: [{ value: 'default', label: 'Default' }] };

const row = (provider: string, permissionModes: string[], extra: Record<string, unknown> = {}) => ({
  provider, permissionModes, defaultPermissionMode: 'default', supportsEffort: true, ...extra,
});
const NATIVE = row('copilot', ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'], {
  defaultPermissionMode: 'bypassPermissions', supportsSessionForking: true, supportsMessageEditing: true, supportsSideQuestions: true,
  supportsSteering: true, supportsSendingOverBackgroundWork: true, supportsContextClearing: true,
});
const GENERIC = row('copilot', ['default', 'acceptEdits', 'bypassPermissions', 'plan'], { supportsSessionForking: false });

const serve = (copilot: ProviderModelsDefinition, capabilities: unknown[]) => {
  mocks.models.mockImplementation((provider: string) => okJson({
    success: true,
    data: { models: provider === 'copilot' ? copilot : provider === 'codex' ? CODEX : null },
  }));
  mocks.capabilities.mockImplementation(() => okJson({ success: true, data: { providers: capabilities } }));
};

const renderProviderState = async (selectedSession: ProjectSession | null = null) => {
  const { useChatProviderState } = await import('@/modules/chat/hooks/useChatProviderState');
  return renderHook(
    (props: { selectedSession: ProjectSession | null }) => useChatProviderState({ ...props, selectedProject: null }),
    { initialProps: { selectedSession } },
  );
};

beforeEach(() => {
  localStorage.clear();
  vi.stubEnv('VITE_CODEY_MANAGED', 'true');
  resetUserPreferences();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

test('a node with the native harness offers Copilot\'s own models, efforts and modes', async () => {
  serve(COPILOT, [NATIVE]);
  writeUserPreference('selectedProvider', 'copilot');
  const { result } = await renderProviderState();

  await waitFor(() => assert.equal(result.current.currentProviderModelOptions.length, 2));
  assert.equal(result.current.provider, 'copilot');
  assert.equal(result.current.currentProviderModel, 'auto');
  assert.deepEqual(result.current.currentProviderEffortOptions, []);
  assert.deepEqual(result.current.availablePermissionModes, ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan']);
  assert.equal(result.current.permissionMode, 'bypassPermissions');
  assert.equal(result.current.supportsSessionForking && result.current.supportsSteering && result.current.supportsContextClearing, true);

  await act(async () => { await result.current.selectProviderModel('copilot', 'gpt-6.2'); });
  assert.equal(localStorage.getItem('copilot-model'), 'gpt-6.2');
  assert.deepEqual(result.current.currentProviderEffortOptions.map(({ value }) => value), ['none', 'low', 'medium', 'high', 'xhigh']);
  assert.equal(result.current.currentProviderDefaultEffort, 'medium');
});

test('Copilot is not offered before the node has said that it runs it itself', async () => {
  serve(COPILOT, []);
  mocks.capabilities.mockImplementation(() => new Promise(() => {}));
  const { result } = await renderProviderState();

  await waitFor(() => assert.equal(result.current.providerModelsLoading, false));
  assert.equal(result.current.providerModelCatalog.codex?.OPTIONS.length, 1);
  assert.equal('copilot' in result.current.providerModelCatalog, false);
});

test('an older node does not offer Copilot, and leaves the choices for the other machines alone', async () => {
  serve(GENERIC_COPILOT, [GENERIC]);
  writeUserPreference('selectedProvider', 'copilot');
  localStorage.setItem('copilot-model', 'gpt-6.2');
  localStorage.setItem('copilot-effort', 'high');
  const { result } = await renderProviderState();

  await waitFor(() => assert.equal(result.current.providerModelsLoading, false));
  await waitFor(() => assert.equal(result.current.provider, 'codex'));
  // The store the hook wrote to: each test imports it anew.
  const { readUserPreference } = await import('@/shared/userSettings');
  assert.equal(readUserPreference('selectedProvider', ''), 'codex');
  assert.equal('copilot' in result.current.providerModelCatalog, false);
  assert.equal(localStorage.getItem('copilot-model'), 'gpt-6.2');
  assert.equal(localStorage.getItem('copilot-effort'), 'high');
});

test('an old Copilot session still opens on an older node, on the model of its CLI', async () => {
  serve(GENERIC_COPILOT, [GENERIC]);
  localStorage.setItem('copilot-model', 'gpt-6.2');
  const session: ProjectSession = { id: 'old', __provider: 'copilot' };
  const { result, rerender } = await renderProviderState(session);

  await waitFor(() => assert.deepEqual(result.current.availablePermissionModes, GENERIC.permissionModes));
  assert.equal(result.current.provider, 'copilot');
  assert.equal(result.current.currentProviderModel, '');
  assert.deepEqual(result.current.currentProviderModelOptions, []);
  assert.deepEqual(result.current.currentProviderEffortOptions, []);
  assert.equal(result.current.supportsSessionForking, false);

  // The chat after it starts with a harness the node offers.
  rerender({ selectedSession: null });
  await waitFor(() => assert.equal(result.current.provider, 'codex'));
});
