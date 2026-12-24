import { render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { LLMProviderLogo } from '@/shared/ui';
import { runsCopilotNatively, sendsJoinRunningTurn, startsCopilotNatively } from '@/shared/utils';

const mocks = vi.hoisted(() => ({ capabilities: vi.fn() }));

vi.mock('@/shared/api', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  api: { providers: { capabilities: mocks.capabilities } },
}));

const answer = (copilot: Record<string, unknown> | null) => {
  mocks.capabilities.mockResolvedValue(new Response(JSON.stringify({
    success: true, data: { providers: [{ provider: 'claude', supportsSessionForking: true }, ...(copilot ? [{ provider: 'copilot', ...copilot }] : [])] },
  })));
};

// The matrix is cached for the page's life, so each test takes the module anew.
const offered = async () => {
  const { useOfferedProviders } = await import('@/shared/hooks/useProviderCapabilities');
  return renderHook(() => useOfferedProviders()).result;
};

beforeEach(() => {
  vi.stubEnv('VITE_CODEY_MANAGED', 'true');
  mocks.capabilities.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

test('GitHub Copilot is offered once the node says it runs it itself', async () => {
  answer({ supportsSessionForking: true });
  const result = await offered();
  expect(result.current).toEqual(['codex', 'claude', 'antigravity']);
  await waitFor(() => expect(result.current).toEqual(['codex', 'claude', 'antigravity', 'copilot']));
});

test.each([
  ['has it through the generic bridge', { supportsSessionForking: false }],
  ['does not know it', null],
])('GitHub Copilot is not offered by a node that %s', async (_name, row) => {
  answer(row);
  const result = await offered();
  await waitFor(() => expect(mocks.capabilities).toHaveBeenCalledTimes(1));
  await Promise.resolve();
  expect(result.current).toEqual(['codex', 'claude', 'antigravity']);
});

test('the node\'s own answers decide, not the provider\'s name', () => {
  expect(runsCopilotNatively(undefined)).toBe(false);
  expect(runsCopilotNatively({ supportsSessionForking: true })).toBe(true);
  expect(startsCopilotNatively({ permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'] })).toBe(false);
  expect(startsCopilotNatively({ permissionModes: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'] })).toBe(true);
  expect(sendsJoinRunningTurn('copilot', false)).toBe(false);
  expect(['claude', 'copilot', 'codex', 'antigravity'].map((provider) => sendsJoinRunningTurn(provider, true))).toEqual([true, true, false, false]);
});

test('a Copilot session has its own mark', () => {
  render(<LLMProviderLogo provider="copilot" className="h-4 w-4" />);
  expect(screen.getByRole('img', { name: 'GitHub Copilot' }).getAttribute('class')).toBe('h-4 w-4');
});
