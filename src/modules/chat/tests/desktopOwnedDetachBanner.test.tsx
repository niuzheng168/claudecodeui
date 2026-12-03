import { createRef } from 'react';
import type { ComponentProps } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import ChatComposer from '@/modules/chat/composer/ChatComposer';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options: Record<string, unknown> = {}) => (options.defaultValue as string) || key,
  }),
}));
vi.mock('@/shared/context/UiPreferencesContext', () => ({
  useUiPreferences: () => ({ voiceEnabled: false }),
}));
vi.mock('@/shared/hooks/useCodeyVoice', () => ({
  useCodeyVoice: () => ({ preferences: { provider: 'azure-speech', language: 'auto' }, config: null }),
}));
vi.mock('@/modules/chat/hooks/useVoiceAvailable', () => ({
  useVoiceAvailable: () => false,
}));
vi.mock('@/modules/chat/hooks/useVoiceInput', () => ({
  useVoiceInput: () => ({ state: 'idle' }),
}));
vi.mock('@/modules/chat/hooks/useVoiceRewrite', () => ({
  useVoiceRewrite: () => ({ busy: false, notice: undefined, originalText: undefined }),
}));
vi.mock('@/modules/chat/hooks/useInlineCompletion', () => ({
  useInlineCompletion: () => ({
    candidate: null,
    configured: false,
    ready: false,
    preferences: { completionEnabled: false, useHistory: false },
    phase: 'idle',
    notice: null,
    canUndo: false,
    setPreference: vi.fn(),
    invalidate: vi.fn(),
    isComposing: () => false,
  }),
}));

function renderComposer(overrides: Partial<ComponentProps<typeof ChatComposer>> = {}) {
  const props: ComponentProps<typeof ChatComposer> = {
    pendingPermissionRequests: [],
    handlePermissionDecision: vi.fn(),
    handleGrantToolPermission: vi.fn(() => ({ success: false })),
    activity: null,
    isLoading: false,
    onAbortSession: vi.fn(),
    permissionMode: 'default',
    availablePermissionModes: ['default'],
    onSelectPermissionMode: vi.fn(),
    providerLabel: 'Antigravity',
    effort: 'extra_high',
    availableEffortOptions: [],
    onSelectEffort: vi.fn(),
    model: 'gemini-4-neon',
    availableModelOptions: [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
    onSelectModel: vi.fn(),
    modelsLoading: false,
    tokenBudget: null,
    onShowTokenUsage: vi.fn(),
    slashCommandsCount: 0,
    onToggleCommandMenu: vi.fn(),
    hasInput: false,
    onClearInput: vi.fn(),
    onSubmit: vi.fn(),
    isDragActive: false,
    queuedDraft: null,
    isEditingSentMessage: false,
    onCancelEditMessage: vi.fn(),
    scheduledMessages: [],
    onScheduleMessage: vi.fn(),
    onCancelScheduledMessage: vi.fn(),
    onEditQueuedDraft: vi.fn(),
    onDeleteQueuedDraft: vi.fn(),
    attachedFiles: [],
    onRemoveAttachment: vi.fn(),
    attachmentRejections: [],
    onDismissAttachmentRejections: vi.fn(),
    showFileDropdown: false,
    filteredFiles: [],
    selectedFileIndex: 0,
    onSelectFile: vi.fn(),
    filteredCommands: [],
    selectedCommandIndex: 0,
    onCommandSelect: vi.fn(),
    onCloseCommandMenu: vi.fn(),
    isCommandMenuOpen: false,
    frequentCommands: [],
    getRootProps: () => ({}),
    getInputProps: () => ({ type: 'file' }),
    openAttachmentPicker: vi.fn(),
    inputHighlightRef: createRef<HTMLDivElement>(),
    renderInputWithMentions: (input) => input,
    textareaRef: createRef<HTMLTextAreaElement>(),
    input: '',
    onInputChange: vi.fn(),
    onTextareaClick: vi.fn(),
    onTextareaKeyDown: vi.fn(),
    onTextareaPaste: vi.fn(),
    onTextareaScrollSync: vi.fn(),
    onTextareaInput: vi.fn(),
    onInputFocusChange: vi.fn(),
    placeholder: 'Write a message',
    isTextareaExpanded: false,
    ...overrides,
  };
  return render(<ChatComposer {...props} />);
}

test('desktop-owned banner stays hidden for SDK sessions and renders one-click Detach for Desktop sessions', () => {
  const onDetachDesktop = vi.fn();
  const { rerender } = renderComposer({ isDesktopOwned: false, onDetachDesktop });
  expect(screen.queryByTestId('desktop-owned-session-banner')).toBeNull();

  rerender(
    <ChatComposer
      {...({
        pendingPermissionRequests: [],
        handlePermissionDecision: vi.fn(),
        handleGrantToolPermission: vi.fn(() => ({ success: false })),
        activity: null,
        isLoading: false,
        onAbortSession: vi.fn(),
        permissionMode: 'default',
        availablePermissionModes: ['default'],
        onSelectPermissionMode: vi.fn(),
        providerLabel: 'Antigravity',
        effort: 'extra_high',
        availableEffortOptions: [],
        onSelectEffort: vi.fn(),
        model: 'gemini-4-neon',
        availableModelOptions: [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
        onSelectModel: vi.fn(),
        modelsLoading: false,
        tokenBudget: null,
        onShowTokenUsage: vi.fn(),
        slashCommandsCount: 0,
        onToggleCommandMenu: vi.fn(),
        hasInput: false,
        onClearInput: vi.fn(),
        onSubmit: vi.fn(),
        isDragActive: false,
        queuedDraft: null,
        isEditingSentMessage: false,
        onCancelEditMessage: vi.fn(),
        scheduledMessages: [],
        onScheduleMessage: vi.fn(),
        onCancelScheduledMessage: vi.fn(),
        onEditQueuedDraft: vi.fn(),
        onDeleteQueuedDraft: vi.fn(),
        attachedFiles: [],
        onRemoveAttachment: vi.fn(),
        attachmentRejections: [],
        onDismissAttachmentRejections: vi.fn(),
        showFileDropdown: false,
        filteredFiles: [],
        selectedFileIndex: 0,
        onSelectFile: vi.fn(),
        filteredCommands: [],
        selectedCommandIndex: 0,
        onCommandSelect: vi.fn(),
        onCloseCommandMenu: vi.fn(),
        isCommandMenuOpen: false,
        frequentCommands: [],
        getRootProps: () => ({}),
        getInputProps: () => ({ type: 'file' }),
        openAttachmentPicker: vi.fn(),
        inputHighlightRef: createRef<HTMLDivElement>(),
        renderInputWithMentions: (input: string) => input,
        textareaRef: createRef<HTMLTextAreaElement>(),
        input: '',
        onInputChange: vi.fn(),
        onTextareaClick: vi.fn(),
        onTextareaKeyDown: vi.fn(),
        onTextareaPaste: vi.fn(),
        onTextareaScrollSync: vi.fn(),
        onTextareaInput: vi.fn(),
        onInputFocusChange: vi.fn(),
        placeholder: 'Write a message',
        isTextareaExpanded: false,
        isDesktopOwned: true,
        onDetachDesktop,
      } satisfies ComponentProps<typeof ChatComposer>)}
    />,
  );

  expect(screen.getByTestId('desktop-owned-session-banner')).toBeTruthy();
  const button = screen.getByRole('button', { name: 'Detach from Desktop' });
  expect((button as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(button);
  expect(onDetachDesktop).toHaveBeenCalledTimes(1);
});

test('desktop-owned banner disables button while detaching or loading and displays inline errors', () => {
  const onDetachDesktop = vi.fn();
  const detachingView = renderComposer({
    isDesktopOwned: true,
    isDetachingDesktop: true,
    detachDesktopError: 'Desktop conversation is still running.',
    onDetachDesktop,
  });
  const detachingButton = screen.getByRole('button', { name: 'Detaching…' }) as HTMLButtonElement;
  expect(detachingButton.disabled).toBe(true);
  expect(screen.getByText('Desktop conversation is still running.')).toBeTruthy();
  detachingView.unmount();

  renderComposer({
    isDesktopOwned: true,
    isLoading: true,
    onDetachDesktop,
  });
  const busyButton = screen.getByRole('button', { name: 'Detach from Desktop' }) as HTMLButtonElement;
  expect(busyButton.disabled).toBe(true);
});
