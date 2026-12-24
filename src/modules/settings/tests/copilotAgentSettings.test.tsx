import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import type { ProviderAuthStatus, ProviderAuthStatusMap } from '@/shared/types';

const mocks = vi.hoisted(() => ({ capabilities: vi.fn() }));

vi.mock('@/shared/api', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  // The version row and the MCP and skill lists ask for more; none of it matters here.
  api: { providers: new Proxy({ capabilities: mocks.capabilities } as Record<string, unknown>, {
    get: (target, name: string) => target[name] ?? (() => new Promise(() => {})),
  }) },
}));

const status = (fields: Partial<ProviderAuthStatus> = {}): ProviderAuthStatus => ({
  authenticated: false, email: null, method: null, error: null, loading: false, ...fields,
});
const STATUSES: ProviderAuthStatusMap = {
  claude: status(), cursor: status(), codex: status(), opencode: status(), antigravity: status(),
  copilot: status({ authenticated: true, email: 'octocat', method: 'codey_login' }),
};

const renderAgents = async (supportsSessionForking: boolean) => {
  mocks.capabilities.mockResolvedValue(new Response(JSON.stringify({
    success: true, data: { providers: [{ provider: 'copilot', supportsSessionForking }] },
  })));
  const { default: AgentsSettingsTab } = await import('@/modules/settings/tabs/agents-settings/AgentsSettingsTab');
  const onProviderLogin = vi.fn();
  render(
    <AgentsSettingsTab
      providerAuthStatus={STATUSES}
      onProviderLogin={onProviderLogin}
      claudePermissions={{ allowedTools: [], disallowedTools: [], skipPermissions: false }}
      onClaudePermissionsChange={() => {}}
      cursorPermissions={{ allowedCommands: [], disallowedCommands: [], skipPermissions: false }}
      onCursorPermissionsChange={() => {}}
      codexPermissionMode="default"
      onCodexPermissionModeChange={() => {}}
      projects={[]}
    />,
  );
  return onProviderLogin;
};

beforeEach(async () => {
  vi.stubEnv('VITE_CODEY_MANAGED', 'true');
  await i18n.changeLanguage('en');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

test('Copilot has an account, MCP servers and skills on a node that runs it itself', async () => {
  const onProviderLogin = await renderAgents(true);
  fireEvent.click(await screen.findByRole('button', { name: /GitHub Copilot/ }));
  expect(screen.getByText('Logged in as octocat')).toBeTruthy();
  expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Account', 'MCP Servers', 'Skills']);
  // Unlike Antigravity's, its login is the user's own GitHub account, on a managed node too.
  fireEvent.click(screen.getByRole('button', { name: 'Re-login' }));
  expect(onProviderLogin).toHaveBeenCalledWith('copilot');

  fireEvent.click(screen.getByRole('tab', { name: 'MCP Servers' }));
  expect(screen.getByText('Model Context Protocol servers provide additional tools and data sources to GitHub Copilot')).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: 'Skills' }));
  expect(screen.getAllByText(/GitHub Copilot/).length).toBeGreaterThan(1);
});

test('an older node\'s settings have no Copilot', async () => {
  await renderAgents(false);
  await waitFor(() => expect(mocks.capabilities).toHaveBeenCalled());
  await Promise.resolve();
  expect(screen.queryByRole('button', { name: /GitHub Copilot/ }) === null).toBe(true);
  expect(screen.getByRole('button', { name: /Google Antigravity/ })).toBeTruthy();
});
