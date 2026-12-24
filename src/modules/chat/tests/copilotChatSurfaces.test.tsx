import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';
import { buildTranscriptMarkdown } from '@/modules/chat/export/buildTranscriptMarkdown';
import ModelLibraryPanel from '@/modules/chat/modals/ModelLibraryPanel';
import ProviderSelectionEmptyState from '@/modules/chat/transcript/ProviderSelectionEmptyState';
import type { ProviderModelActions, ProviderModelsDefinition } from '@/shared/types';

const CODEX: ProviderModelsDefinition = { DEFAULT: 'gpt-6.1-sol', OPTIONS: [{ value: 'gpt-6.1-sol', label: 'Sol' }] };
const COPILOT: ProviderModelsDefinition = { DEFAULT: 'auto', OPTIONS: [{ value: 'auto', label: 'Auto' }, { value: 'gpt-6.2', label: 'GPT-6.2' }] };
const ACTIONS = {} as ProviderModelActions;

beforeEach(async () => { await i18n.changeLanguage('en'); });

test('the new-session page offers GitHub Copilot, names it, and picks one of its models', () => {
  // The command list measures itself and scrolls to its selection; jsdom does neither.
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = () => undefined;
  const setProvider = vi.fn();
  const setProviderModel = vi.fn();
  render(
    <ProviderSelectionEmptyState
      selectedSession={null}
      currentSessionId={null}
      provider="copilot"
      setProvider={setProvider}
      textareaRef={{ current: null }}
      providerModels={{ claude: '', codex: 'gpt-6.1-sol', cursor: '', opencode: '', antigravity: '', copilot: 'auto' }}
      setProviderModel={setProviderModel}
      providerModelCatalog={{ codex: CODEX, copilot: COPILOT }}
      providerModelActions={ACTIONS}
      providerModelsLoading={false}
      tasksEnabled={false}
      isTaskMasterInstalled={null}
      setInput={() => {}}
    />,
  );
  expect(screen.getByText('Ready to use GitHub Copilot with auto. Start typing your message below.')).toBeTruthy();
  fireEvent.click(screen.getByText('Click to change model'));
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'GPT-6.2' } });
  fireEvent.click(screen.getByText('GPT-6.2'));
  expect(setProvider).toHaveBeenCalledWith('copilot');
  expect(setProviderModel).toHaveBeenCalledWith('copilot', 'gpt-6.2');
});

test('the model library has Copilot only where its catalog is there', () => {
  const view = render(<ModelLibraryPanel initialProvider="copilot" providerModelCatalog={{ copilot: COPILOT }} actions={ACTIONS} />);
  expect(screen.getByRole('button', { name: /GitHub Copilot/ })).toBeTruthy();
  expect(screen.getByText('GPT-6.2')).toBeTruthy();
  view.rerender(<ModelLibraryPanel initialProvider="copilot" providerModelCatalog={{ codex: CODEX }} actions={ACTIONS} />);
  expect(screen.queryByRole('button', { name: /GitHub Copilot/ }) === null).toBe(true);
});

test('what Copilot remembers is said to last for the session, and never touches Claude\'s rules', () => {
  const decide = vi.fn();
  const remember = vi.fn(() => ({ success: true }));
  render(
    <PermissionRequestsBanner
      providerLabel="GitHub Copilot"
      pendingPermissionRequests={[{
        requestId: 'copilot-1', toolName: 'Bash', input: { command: 'git status --short' },
        context: { patterns: ['git status --short'], always: ['git status'], rememberScope: 'session' },
      }]}
      handlePermissionDecision={decide}
      handleGrantToolPermission={remember}
    />,
  );
  expect(screen.getByText(/Allow for this session covers/).textContent).toContain('git status');
  expect(screen.queryByText('Always allow') === null).toBe(true);
  expect(screen.queryByText(/Allow rule/) === null).toBe(true);
  fireEvent.click(screen.getByText('Allow for this session'));
  expect(decide).toHaveBeenCalledWith('copilot-1', { allow: true, rememberEntry: 'always' });
  expect(remember).not.toHaveBeenCalled();
});

test('an exported transcript names Copilot', () => {
  const markdown = buildTranscriptMarkdown({
    messages: [{ type: 'assistant', content: 'Done.', timestamp: '2026-12-24T00:00:00.000Z' }],
    sessionTitle: 'Test', provider: 'copilot', exportedAt: new Date('2026-12-24T00:00:00.000Z'), createDiff: () => [],
  });
  expect(markdown).toContain('### GitHub Copilot\n');
});
