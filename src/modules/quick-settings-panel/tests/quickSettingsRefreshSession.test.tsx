import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import QuickSettingsPanelView from '@/modules/quick-settings-panel/QuickSettingsPanelView';
import { ThemeProvider } from '@/shared/context/ThemeContext';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { Project } from '@/shared/types';

const deviceState = vi.hoisted(() => ({ isMobile: false }));

vi.mock('@/shared/hooks/useDeviceSettings', () => ({
  useDeviceSettings: () => ({ isMobile: deviceState.isMobile }),
}));
vi.mock('@/shared/hooks/useProjectSlashCommands', () => ({
  useProjectSlashCommands: () => ({ commands: [], isLoading: false, error: false }),
}));
vi.mock('@/shared/hooks/useSelectedProvider', () => ({
  useSelectedProvider: () => 'codex',
}));

const project: Project = {
  projectId: 'p1',
  displayName: 'Repo',
  fullPath: '/repo',
  path: '/repo',
};

function renderPanel(props: {
  hasActiveSession?: boolean;
  onRefreshSession?: () => Promise<void> | void;
}) {
  return render(
    <ThemeProvider>
      <UiPreferencesProvider>
        <QuickSettingsPanelView
          selectedProject={project}
          hasActiveSession={props.hasActiveSession}
          onRefreshSession={props.onRefreshSession}
        />
      </UiPreferencesProvider>
    </ThemeProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  deviceState.isMobile = false;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

test('omits the session refresh control when no handler is provided', () => {
  renderPanel({ hasActiveSession: true });

  expect(screen.queryByRole('button', { name: 'Refresh current session' })).toBeNull();
});

test('disables refresh when no session is open and explains why in the title', () => {
  const onRefresh = vi.fn();
  renderPanel({ hasActiveSession: false, onRefreshSession: onRefresh });

  const button = screen.getByRole('button', { name: 'Refresh current session' }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  expect(button.title).toBe('Open a session to refresh');

  fireEvent.click(button);
  expect(onRefresh).not.toHaveBeenCalled();
});

test('refreshes once while pending, shows busy feedback, and auto-closes an unpinned overlay when settled', async () => {
  deviceState.isMobile = true;
  let finishRefresh!: () => void;
  const onRefresh = vi.fn(
    () => new Promise<void>((resolve) => {
      finishRefresh = resolve;
    }),
  );

  renderPanel({ hasActiveSession: true, onRefreshSession: onRefresh });

  // Open the overlay via the drag handle.
  fireEvent.click(screen.getByRole('button', { name: 'Open settings panel' }));
  expect(screen.getByRole('button', { name: 'Close settings panel' })).toBeTruthy();

  const refreshButton = screen.getByRole('button', { name: 'Refresh current session' }) as HTMLButtonElement;
  expect(refreshButton.disabled).toBe(false);

  // Double-clicking triggers only one refresh.
  fireEvent.click(refreshButton);
  fireEvent.click(refreshButton);
  expect(onRefresh).toHaveBeenCalledTimes(1);

  const busyButton = screen.getByRole('button', { name: 'Refreshing session…' }) as HTMLButtonElement;
  expect(busyButton.disabled).toBe(true);
  expect(busyButton.getAttribute('aria-busy')).toBe('true');

  await act(async () => {
    finishRefresh();
  });

  // Settling restores idle state and dismisses the mobile overlay.
  expect(screen.getByRole('button', { name: 'Open settings panel' })).toBeTruthy();
  const settledButton = screen.getByRole('button', { name: 'Refresh current session' }) as HTMLButtonElement;
  expect(settledButton.disabled).toBe(false);
  expect(settledButton.getAttribute('aria-busy')).toBe('false');
});

test('keeps a pinned desktop panel open after refreshing the current session', async () => {
  localStorage.setItem('quickSettingsPanel', JSON.stringify({ pinned: true, tab: 'settings' }));
  const onRefresh = vi.fn(async () => {});

  renderPanel({ hasActiveSession: true, onRefreshSession: onRefresh });

  const refreshButton = screen.getByRole('button', { name: 'Refresh current session' });
  await act(async () => {
    fireEvent.click(refreshButton);
  });

  expect(onRefresh).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'Close settings panel' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Refresh current session' })).toBeTruthy();
});

test('does not close an unpinned overlay if the user closed and reopened it while refresh was still in flight', async () => {
  deviceState.isMobile = true;
  let finishRefresh!: () => void;
  const onRefresh = vi.fn(
    () => new Promise<void>((resolve) => {
      finishRefresh = resolve;
    }),
  );

  renderPanel({ hasActiveSession: true, onRefreshSession: onRefresh });

  fireEvent.click(screen.getByRole('button', { name: 'Open settings panel' }));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh current session' }));

  // Close and reopen while the refresh promise is still pending.
  fireEvent.click(screen.getByRole('button', { name: 'Close settings panel' }));
  fireEvent.click(screen.getByRole('button', { name: 'Open settings panel' }));
  expect(screen.getByRole('button', { name: 'Close settings panel' })).toBeTruthy();

  await act(async () => {
    finishRefresh();
  });

  // Panel must stay open because it was reopened in a newer open generation.
  expect(screen.getByRole('button', { name: 'Close settings panel' })).toBeTruthy();
});

test('clears busy state and closes the overlay even when refresh rejects', async () => {
  deviceState.isMobile = true;
  const onRefresh = vi.fn(async () => {
    throw new Error('network error');
  });

  renderPanel({ hasActiveSession: true, onRefreshSession: onRefresh });

  fireEvent.click(screen.getByRole('button', { name: 'Open settings panel' }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Refresh current session' }));
  });

  expect(onRefresh).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'Open settings panel' })).toBeTruthy();
  const button = screen.getByRole('button', { name: 'Refresh current session' }) as HTMLButtonElement;
  expect(button.disabled).toBe(false);
});
