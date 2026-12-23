import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  ChangeEvent,
  ClipboardEvent,
  FormEvent,
  KeyboardEvent,
  MouseEvent,
  ReactNode,
  RefObject,
  TouchEvent,
} from 'react';
import { Loader2, ArrowUpIcon, ChevronDownIcon, ChevronUpIcon, PencilIcon, Quote, Unlink, XIcon } from 'lucide-react';

import { useVoiceInput } from '@/modules/chat/hooks/useVoiceInput';
import { useVoiceRewrite } from '@/modules/chat/hooks/useVoiceRewrite';
import { useInlineCompletion } from '@/modules/chat/hooks/useInlineCompletion';
import { useVoiceAvailable } from '@/modules/chat/hooks/useVoiceAvailable';
import { useCodeyVoice } from '@/shared/hooks/useCodeyVoice';
import { useDeviceSettings } from '@/shared/hooks/useDeviceSettings';
import { useUiPreferences } from '@/shared/context/UiPreferencesContext';
import { isCodeyPortalSso, isComposerModeShortcut } from '@/shared/utils';
import type { AttachmentRejection, PendingSteer, BackgroundSendChoice, BackgroundSendPrompt, SessionTakeOverPrompt, ChatMessage, VoiceDraftInsertion, QueuedDraft, ScheduledMessage, SlashCommand, SessionActivity, PendingPermissionRequest, PermissionMode, ProviderModelOption } from '@/shared/types';
import { MCP_ELICITATION_TOOL_NAME } from '@/shared/constants';
import {
  PromptInput,
  PromptInputHeader,
  PromptInputBody,
  PromptInputTextarea,
  PromptInputSubmit,
} from '@/modules/chat/composer/PromptInput';
import CommandMenu from '@/modules/chat/composer/CommandMenu';
import ActivityIndicator from '@/modules/chat/composer/ActivityIndicator';
import ComposerAttachment from '@/modules/chat/composer/ComposerAttachment';
import AttachmentRejectionNotice from '@/modules/chat/composer/AttachmentRejectionNotice';
import { ComposerToolbar } from '@/modules/chat/composer/ComposerToolbar';
import { ComposerVoiceControl } from '@/modules/chat/composer/ComposerVoiceControl';
import { VoiceRewriteControl } from '@/modules/chat/composer/VoiceRewriteControl';
import TokenUsageSummary from '@/modules/chat/composer/TokenUsageSummary';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';
import QueuedMessageCard from '@/modules/chat/composer/QueuedMessageCard';
import SteeredMessageCard from '@/modules/chat/composer/SteeredMessageCard';
import BackgroundSendDialog from '@/modules/chat/composer/BackgroundSendDialog';
import SessionTakeOverDialog from '@/modules/chat/composer/SessionTakeOverDialog';
import { ScheduledMessageList } from '@/modules/chat/composer/ScheduledMessageList';
import ComposerModelMenu from '@/modules/chat/composer/ComposerModelMenu';
import ComposerPermissionMenu from '@/modules/chat/composer/ComposerPermissionMenu';
import { ComposerCompletionOverlay } from '@/modules/chat/composer/ComposerCompletionOverlay';
import { ComposerCompletionBar } from '@/modules/chat/composer/ComposerCompletionBar';
import { ComposerCompletionControl } from '@/modules/chat/composer/ComposerCompletionControl';
import ComposerSendMenu from '@/modules/chat/composer/ComposerSendMenu';

type MentionableFile = {
  name: string;
  path: string;
};

// A stable empty default, so a composer with no steered messages (every
// caller but the chat tab) does not get a new array each render.
const NO_PENDING_STEERS: PendingSteer[] = [];

type ChatComposerProps = {
  pendingPermissionRequests: PendingPermissionRequest[];
  handlePermissionDecision: (
    requestIds: string | string[],
    decision: { allow?: boolean; message?: string; rememberEntry?: string | null; updatedInput?: unknown },
  ) => void;
  /** Saves an allow rule; absent for another user's session, where no rule can be kept. */
  handleGrantToolPermission?: (suggestion: { entry: string; toolName: string }) => { success: boolean };
  activity: SessionActivity | null;
  isLoading: boolean;
  onAbortSession: () => void;
  /** Promotes the queued card, never the textarea; the run must advertise queued steering. */
  onSteerQueued?: (messageId?: string) => void;
  /** A message sent while a turn runs joins that turn (Claude); otherwise it waits for the turn to end. */
  sendJoinsRunningTurn?: boolean;
  /** Queues the draft for after the running turn, where it would join that turn. */
  onQueueUntilTurnEnds?: () => void;
  canSteer?: boolean;
  steerUnavailableReason?: string | null;
  isSteering?: boolean;
  steerError?: string | null;
  steeringMessageId?: string;
  /** Whether the viewed session can currently be interrupted; threaded to the send menu's Stop row, which otherwise looks actionable while `onAbortSession` already no-ops. Defaults to true so existing callers and tests, which never had a non-interruptible turn, keep working. */
  canAbortSession?: boolean;
  permissionMode: PermissionMode;
  availablePermissionModes: PermissionMode[];
  onSelectPermissionMode: (mode: PermissionMode) => void;
  providerLabel: string;
  effort: string;
  availableEffortOptions: NonNullable<ProviderModelOption['effort']>['values'];
  defaultEffort?: string | null;
  onSelectEffort: (effort: string) => void;
  model: string;
  availableModelOptions: ProviderModelOption[];
  onSelectModel: (model: string) => void;
  modelsLoading: boolean;
  tokenBudget: Record<string, unknown> | null;
  /** Opens the usage breakdown; absent where there is none, which leaves the numbers alone. */
  onShowTokenUsage?: () => void;
  /** Clears the session's context; absent when the session cannot be cleared. */
  onClearContext?: () => void;
  slashCommandsCount: number;
  /** Absent where the session takes no slash commands. */
  onToggleCommandMenu?: () => void;
  hasInput: boolean;
  onClearInput: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement> | MouseEvent<HTMLButtonElement> | TouchEvent<HTMLButtonElement>) => void;
  isDragActive: boolean;
  queuedDraft: QueuedDraft | null;
  queuedDrafts?: QueuedDraft[];
  /** Open while a send waits for the user to decide about the session's background work. */
  backgroundSendPrompt?: BackgroundSendPrompt | null;
  onResolveBackgroundSendPrompt?: (choice: BackgroundSendChoice) => void;
  /** Open while a refused Claude turn waits for the user to decide about the terminal that has its session open. */
  takeOverPrompt?: SessionTakeOverPrompt | null;
  onResolveTakeOverPrompt?: (confirmed: boolean) => void;
  /** Set while the composer is replacing an already-sent message. */
  isEditingSentMessage: boolean;
  onCancelEditMessage: () => void;
  /** Messages waiting to be sent to this session later. */
  scheduledMessages: ScheduledMessage[];
  /** Absent where a message cannot be sent later. */
  onScheduleMessage?: (scheduledFor: Date) => void;
  onCancelScheduledMessage: (id: string) => void;
  onEditQueuedDraft: (messageId?: string) => void;
  onDeleteQueuedDraft: (messageId?: string) => void;
  /** Handle send menu choices (queue, steer, side question, send). */
  onSendMenuChoice?: (choice: 'queue' | 'steer' | 'sideQuestion' | 'send') => void;
  /** False until the capability matrix has loaded, or for a provider it does not list; passed through to the send menu and the background-send dialog so neither offers a side question that would be refused. */
  supportsSideQuestions?: boolean;
  /** Whether the provider can take a message into a running turn; gates the send menu's Steer row the same way `supportsSideQuestions` gates its row. */
  supportsSteering?: boolean;
  /** Messages sent into the running turn that the agent has not read yet, each shown as a card above the composer until its echo lands in the transcript. */
  pendingSteers?: PendingSteer[];
  attachedFiles: File[];
  onRemoveAttachment: (index: number) => void;
  /** Files the latest attach attempt refused (too large, or past the count limit), listed in a notice above the chips. */
  attachmentRejections: AttachmentRejection[];
  onDismissAttachmentRejections: () => void;
  showFileDropdown: boolean;
  filteredFiles: MentionableFile[];
  selectedFileIndex: number;
  onSelectFile: (file: MentionableFile) => void;
  filteredCommands: SlashCommand[];
  selectedCommandIndex: number;
  onCommandSelect: (command: SlashCommand, index: number, isHover: boolean) => void;
  onCloseCommandMenu: () => void;
  isCommandMenuOpen: boolean;
  frequentCommands: SlashCommand[];
  getRootProps: (...args: unknown[]) => Record<string, unknown>;
  /** The file input's props; absent, with `openAttachmentPicker`, where no files can be sent. */
  getInputProps?: (...args: unknown[]) => Record<string, unknown>;
  openAttachmentPicker?: () => void;
  inputHighlightRef: RefObject<HTMLDivElement>;
  renderInputWithMentions: (text: string) => ReactNode;
  textareaRef: RefObject<HTMLTextAreaElement>;
  /** Monotonic request from a transcript suggestion; reveals and focuses the draft without sending. */
  focusRequest?: number;
  input: string;
  onVoiceTranscript?: (text: string, send?: boolean) => VoiceDraftInsertion | void;
  onReplaceVoiceDraft?: (expected: string, replacement: string) => void;
  onReplaceComposerDraft?: (expected: string, replacement: string) => void;
  completionContextKey?: string;
  completionHistory?: ChatMessage[];
  voiceHistory?: ChatMessage[];
  voiceContextKey?: string;
  voiceRecordingAllowed?: boolean;
  /** Offers voice input wherever the Portal has the service, without the machine setting that turns it on: a shared session's page has no settings. */
  offersVoiceWithoutSetting?: boolean;
  /** A message is on its way to another machine: the send button waits for it. */
  isSending?: boolean;
  onInputChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  onTextareaClick: (event: MouseEvent<HTMLTextAreaElement>) => void;
  onTextareaKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onTextareaPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onTextareaScrollSync: (target: HTMLTextAreaElement) => void;
  onTextareaInput: (event: FormEvent<HTMLTextAreaElement>) => void;
  isInputFocused?: boolean;
  onInputFocusChange?: (focused: boolean) => void;
  placeholder: string;
  isTextareaExpanded: boolean;
  sendByCtrlEnter?: boolean;
  /** Compact spacing for the Side Chat drawer. */
  compact?: boolean;
  /** Optional selected text quoted from the main chat; shown as a removable card above the input. */
  quotedSnippet?: string | null;
  onClearQuotedSnippet?: () => void;
  /** True while the open session is still owned by Antigravity Desktop and can be detached in place. */
  isDesktopOwned?: boolean;
  isDetachingDesktop?: boolean;
  detachDesktopError?: string | null;
  onDetachDesktop?: () => void;
};

/**
 * Rendered by chat's ChatInterface as the whole input area: textarea, pending
 * attachments, queued message, permission banner, voice input and the
 * model/permission popovers that drive the next turn. The shared-session
 * module renders it (through the chat barrel) for a session of another user,
 * without the callbacks of what only that session's owner decides.
 */
export default function ChatComposer({
  pendingPermissionRequests,
  handlePermissionDecision,
  handleGrantToolPermission,
  activity,
  isLoading,
  onAbortSession,
  onSteerQueued,
  sendJoinsRunningTurn = false,
  onQueueUntilTurnEnds,
  canSteer = false,
  steerUnavailableReason = null,
  isSteering = false,
  steerError = null,
  steeringMessageId,
  canAbortSession = true,
  permissionMode,
  availablePermissionModes,
  onSelectPermissionMode,
  providerLabel,
  effort,
  availableEffortOptions,
  defaultEffort = null,
  onSelectEffort,
  model,
  availableModelOptions,
  onSelectModel,
  modelsLoading,
  tokenBudget,
  onClearContext,
  onShowTokenUsage,
  slashCommandsCount,
  onToggleCommandMenu,
  hasInput,
  onClearInput,
  onSubmit,
  isDragActive,
  queuedDraft,
  queuedDrafts,
  backgroundSendPrompt = null,
  onResolveBackgroundSendPrompt,
  takeOverPrompt = null,
  onResolveTakeOverPrompt,
  isEditingSentMessage,
  onCancelEditMessage,
  scheduledMessages,
  onScheduleMessage,
  onCancelScheduledMessage,
  onEditQueuedDraft,
  onDeleteQueuedDraft,
  onSendMenuChoice,
  supportsSideQuestions,
  supportsSteering = false,
  pendingSteers = NO_PENDING_STEERS,
  attachedFiles,
  onRemoveAttachment,
  attachmentRejections,
  onDismissAttachmentRejections,
  showFileDropdown,
  filteredFiles,
  selectedFileIndex,
  onSelectFile,
  filteredCommands,
  selectedCommandIndex,
  onCommandSelect,
  onCloseCommandMenu,
  isCommandMenuOpen,
  frequentCommands,
  getRootProps,
  getInputProps,
  openAttachmentPicker,
  inputHighlightRef,
  renderInputWithMentions,
  textareaRef,
  focusRequest = 0,
  input,
  onVoiceTranscript,
  onReplaceVoiceDraft,
  onReplaceComposerDraft,
  completionContextKey,
  completionHistory,
  voiceHistory,
  voiceContextKey,
  voiceRecordingAllowed = true,
  offersVoiceWithoutSetting = false,
  isSending = false,
  onInputChange,
  onTextareaClick,
  onTextareaKeyDown,
  onTextareaPaste,
  onTextareaScrollSync,
  onTextareaInput,
  isInputFocused = false,
  onInputFocusChange,
  placeholder,
  isTextareaExpanded,
  sendByCtrlEnter,
  compact = false,
  quotedSnippet = null,
  onClearQuotedSnippet,
  isDesktopOwned = false,
  isDetachingDesktop = false,
  detachDesktopError = null,
  onDetachDesktop,
}: ChatComposerProps) {
  const { t, i18n } = useTranslation('chat');
  const { isMobile } = useDeviceSettings({ trackPWA: false });
  const isZh = (i18n?.language || '').toLowerCase().startsWith('zh');
  // Folding or unfolding by hand holds until a message in the shelf starts or stops needing attention.
  const [shelfFoldChoice, setShelfFoldChoice] = useState<{ folded: boolean; needsAttention: boolean } | null>(null);
  // Folding applies to the current focus request. A new transcript suggestion
  // reveals the draft directly, without an effect/state-update round trip.
  const [collapsedAtFocusRequest, setCollapsedAtFocusRequest] = useState<number | null>(null);
  const isComposerCollapsed = isMobile && collapsedAtFocusRequest === focusRequest;
  // Only one toggle is mounted at a time: in the footer when open, above the hidden form when closed.
  const composerToggleRef = useRef<HTMLButtonElement | null>(null);
  // Explicit toggles transfer keyboard focus without reopening the mobile keyboard or stealing focus on resize.
  const restoreToggleFocusRef = useRef(false);
  const composerContentId = useId();
  useLayoutEffect(() => {
    if (!restoreToggleFocusRef.current) return;
    restoreToggleFocusRef.current = false;
    if (isMobile) composerToggleRef.current?.focus({ preventScroll: true });
  }, [isComposerCollapsed, isMobile]);
  // Consume each request once so a later manual expand/collapse keeps its
  // existing focus behavior rather than replaying an old suggestion click.
  const handledFocusRequestRef = useRef(0);
  useLayoutEffect(() => {
    if (focusRequest === handledFocusRequestRef.current) return;
    handledFocusRequestRef.current = focusRequest;
    textareaRef.current?.focus();
  }, [focusRequest, textareaRef]);
  const fileDropdownRef = useRef<HTMLDivElement | null>(null);
  const selectedFileRef = useRef<HTMLDivElement | null>(null);
  const commandMenuPosition = useMemo(() => {
    if (!isCommandMenuOpen) {
      return { top: 0, left: 16, bottom: 90 };
    }
    const textareaRect = textareaRef.current?.getBoundingClientRect();
    return {
      top: textareaRect ? Math.max(16, textareaRect.top - 316) : 0,
      left: textareaRect ? textareaRect.left : 16,
      bottom: textareaRect ? window.innerHeight - textareaRect.top + 8 : 90,
    };
  }, [isCommandMenuOpen, textareaRef]);

  useEffect(() => {
    const dropdown = fileDropdownRef.current;
    const selectedFile = selectedFileRef.current;
    if (!showFileDropdown || !dropdown || !selectedFile) {
      return;
    }

    const itemTop = selectedFile.offsetTop;
    const itemBottom = itemTop + selectedFile.offsetHeight;
    const visibleTop = dropdown.scrollTop;
    const visibleBottom = visibleTop + dropdown.clientHeight;

    if (itemTop < visibleTop) {
      dropdown.scrollTop = itemTop;
    } else if (itemBottom > visibleBottom) {
      dropdown.scrollTop = itemBottom - dropdown.clientHeight;
    }
  }, [selectedFileIndex, showFileDropdown]);

  // Voice state is hosted here (not in the mic button) so the main Send button can stop
  // recording and send the transcript in one tap, the way the mic button drops it in the box.
  const standaloneVoiceAvailable = useVoiceAvailable();
  const managedVoice = isCodeyPortalSso();
  const { voiceEnabled: isVoiceTurnedOn } = useUiPreferences();
  const voiceEnabled = isVoiceTurnedOn || (managedVoice && offersVoiceWithoutSetting);
  const codeyVoice = useCodeyVoice(managedVoice && voiceEnabled);
  const isManagedVoiceConfigured = Boolean(
    codeyVoice.config?.providers.find((item) => item.id === codeyVoice.preferences.provider)?.configured,
  );
  // Nobody asked for voice where it is offered without the setting, so an unconfigured one is not worth a dead button.
  const voiceVisible = managedVoice
    ? isVoiceTurnedOn || (offersVoiceWithoutSetting && isManagedVoiceConfigured)
    : standaloneVoiceAvailable;
  const voiceAvailable = managedVoice ? isManagedVoiceConfigured : standaloneVoiceAvailable;
  const rewriteConfigured = codeyVoice.config?.rewrite?.configured === true;
  const replaceVoiceDraft = useCallback((expected: string, replacement: string) => {
    onReplaceVoiceDraft?.(expected, replacement);
  }, [onReplaceVoiceDraft]);
  const rewrite = useVoiceRewrite({
    contextKey: voiceContextKey || '',
    draft: input,
    enabled: managedVoice && voiceEnabled && voiceRecordingAllowed && Boolean(onReplaceVoiceDraft),
    configured: rewriteConfigured,
    useHistory: codeyVoice.preferences.rewriteUseHistory !== false,
    language: codeyVoice.preferences.language,
    replaceDraft: replaceVoiceDraft,
  });
  const { remember: rememberVoice, clear: clearVoice } = rewrite;
  // useVoiceInput captures this callback at recording start, freezing the
  // current session's reference dialogue rather than reading another tab later.
  const receiveVoiceTranscript = useCallback((text: string, send?: boolean) => {
    const insertion = onVoiceTranscript?.(text, rewriteConfigured ? false : send);
    if (managedVoice && insertion) rememberVoice(insertion, voiceHistory || []);
  }, [onVoiceTranscript, rewriteConfigured, managedVoice, rememberVoice, voiceHistory]);
  // Brief, localized recording errors belong to the active composer, never another session's draft.
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const voiceErrorTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleVoiceError = useCallback((msg: string) => {
    setVoiceError(t(`voice.errors.${msg}`, { defaultValue: t('voice.failed') }));
    if (voiceErrorTimer.current) clearTimeout(voiceErrorTimer.current);
    voiceErrorTimer.current = setTimeout(() => setVoiceError(null), 4000);
  }, [t]);
  useEffect(() => () => {
    if (voiceErrorTimer.current) clearTimeout(voiceErrorTimer.current);
  }, []);
  const { state: voiceState, toggle: voiceToggle, stop: voiceStop, cancel: voiceCancel, activePreferences: recordingPreferences } = useVoiceInput(
    receiveVoiceTranscript,
    handleVoiceError,
    {
      contextKey: voiceContextKey,
      enabled: voiceVisible && voiceAvailable && voiceRecordingAllowed,
      managed: managedVoice ? {
        ...codeyVoice.preferences,
        maxDurationSeconds: codeyVoice.config?.maxDurationSeconds || 120,
      } : undefined,
    },
  );
  const isRecording = voiceState === 'recording';
  const isTranscribing = voiceState === 'transcribing';
  const toggleVoice = useCallback(() => {
    if (voiceState === 'idle') clearVoice();
    voiceToggle();
  }, [voiceState, clearVoice, voiceToggle]);

  useEffect(() => {
    // Editing a transcript message must reveal its draft; active voice work must keep its controls reachable.
    if (isEditingSentMessage || voiceState !== 'idle' || rewrite.busy) {
      setCollapsedAtFocusRequest(null);
    }
  }, [isEditingSentMessage, voiceState, rewrite.busy]);

  // Detect if an interactive panel that takes the person's answer is active:
  // a question from the agent, or an MCP server's request for input.
  const hasQuestionPanel = pendingPermissionRequests.some(
    (r) => r.toolName === 'AskUserQuestion' || r.toolName === MCP_ELICITATION_TOOL_NAME
  );

  // Hide the thinking/status bar while any permission request is pending
  const hasPendingPermissions = pendingPermissionRequests.length > 0;
  const hasActivityIndicator = Boolean(activity && !hasPendingPermissions);
  // Only a fully measured ghost may replace the explicit, full-text suggestion bar.
  const [ghostVisible, setGhostVisible] = useState(false);
  const replaceCompletionDraft = useCallback((expected: string, next: string) => {
    (onReplaceComposerDraft ?? onReplaceVoiceDraft)?.(expected, next);
  }, [onReplaceComposerDraft, onReplaceVoiceDraft]);
  const completion = useInlineCompletion({
    managed: managedVoice,
    active: voiceRecordingAllowed !== false && Boolean(onReplaceComposerDraft ?? onReplaceVoiceDraft),
    blocked: voiceState !== 'idle' || rewrite.busy || isSteering || isEditingSentMessage || showFileDropdown ||
      isCommandMenuOpen || hasPendingPermissions || isComposerCollapsed,
    contextKey: JSON.stringify([completionContextKey ?? voiceContextKey ?? '', model, permissionMode]),
    draft: input, history: completionHistory ?? voiceHistory ?? [], textareaRef,
    replaceDraft: replaceCompletionDraft,
  });

  const queuedSteerUnavailableReason = !canSteer
    ? steerUnavailableReason
    : voiceState !== 'idle'
      ? t('input.steer.voiceBusy')
      : rewrite.busy
        ? t('input.steer.rewriteBusy')
        : null;
  const queue = queuedDrafts ?? (queuedDraft ? [queuedDraft] : []);
  const hasQueuedDraft = queue.length > 0;
  const canQueueDraft = (isLoading || hasQueuedDraft) && Boolean(input.trim() || attachedFiles.length > 0);
  // Sending now joins the running turn when it takes messages; Alt with the
  // send key, or the tools menu, keeps the message for after the turn instead.
  const joinsRunningTurn = canQueueDraft && isLoading && sendJoinsRunningTurn && canSteer;
  const submitHint = joinsRunningTurn
    ? sendByCtrlEnter
      ? t('input.hintText.joinTurnCtrlEnter', { defaultValue: 'Ctrl+Enter to add to the running turn • Ctrl+Alt+Enter to queue it for after' })
      : t('input.hintText.joinTurn', { defaultValue: 'Enter to add to the running turn • Alt+Enter to queue it for after' })
    : canQueueDraft
      ? t('input.hintText.queue', { defaultValue: 'Enter to queue your next message' })
      // Without commands there are no permission modes to switch either: only what sends is worth a hint.
      : !onToggleCommandMenu
        ? sendByCtrlEnter
          ? t('input.hintText.ctrlEnterOnly', { defaultValue: 'Ctrl+Enter to send • Enter for new line' })
          : t('input.hintText.enterOnly', { defaultValue: 'Enter to send • Shift+Enter for new line' })
        : sendByCtrlEnter
          ? t('input.hintText.ctrlEnter')
          : t('input.hintText.enter');
  const submitAriaLabel = isTranscribing ? t('input.send') : joinsRunningTurn
    ? t('input.steer.send', { defaultValue: 'Send now' })
    : canQueueDraft
      ? t('input.queue.sendNext', { defaultValue: 'Queue next message' })
      : isLoading
        ? t('input.stop')
        : isRecording && rewriteConfigured ? t('voice.rewrite.stopPreview') : t('input.send');
  const hasAnyInput = Boolean(input.trim() || attachedFiles.length > 0 || quotedSnippet?.trim());
  const visibleScheduled = useMemo(
    () => scheduledMessages.filter((message) => message.status === 'pending' || message.status === 'failed'),
    [scheduledMessages],
  );
  const hasShelfItems = visibleScheduled.length > 0 || queue.length > 0;
  const useUnifiedShelf = Boolean(!hasQuestionPanel && !isComposerCollapsed && hasShelfItems);
  // Folded to one line on phones, except while a message in it was not sent: its reason must not need a tap to be seen.
  const shelfNeedsAttention = visibleScheduled.some((message) => message.status === 'failed')
    || queue.some((draft) => Boolean(draft.steerHold)
      || (Boolean(steerError) && (!steeringMessageId || draft.id === steeringMessageId)));
  const isShelfFolded = shelfFoldChoice?.needsAttention === shelfNeedsAttention
    ? shelfFoldChoice.folded
    : isMobile && !shelfNeedsAttention;
  const shelfSummaryParts: string[] = [];
  if (visibleScheduled.length > 0) {
    shelfSummaryParts.push(isZh ? `定时 ${visibleScheduled.length}` : `Scheduled ${visibleScheduled.length}`);
  }
  if (queue.length > 0) {
    shelfSummaryParts.push(isZh ? `排队 ${queue.length}` : `Queued ${queue.length}`);
  }
  const shelfPreviewText = visibleScheduled[0]?.content || queue[0]?.content || '';

  const queuedCards = queue.length > 0 ? (
    <div className={useUnifiedShelf ? 'max-h-44 overflow-y-auto' : 'max-h-60 overflow-y-auto'} data-slot="queued-messages">
      {queue.map((draft, index) => (
        <QueuedMessageCard
          key={draft.id ?? index}
          position={index + 1}
          content={draft.content}
          attachmentCount={
            draft.uploadedAttachments?.length ?? draft.attachments.length
          }
          onEdit={() => {
            setCollapsedAtFocusRequest(null);
            onEditQueuedDraft(draft.id);
          }}
          onDelete={() => onDeleteQueuedDraft(draft.id)}
          onSteer={isLoading && !isEditingSentMessage && onSteerQueued ? () => onSteerQueued(draft.id) : undefined}
          canSteer={canSteer && !isSteering && voiceState === 'idle' && !rewrite.busy}
          steerUnavailableReason={queuedSteerUnavailableReason}
          isSteering={isSteering && (steeringMessageId ? draft.id === steeringMessageId : index === 0)}
          steerError={!steeringMessageId || draft.id === steeringMessageId ? steerError : null}
          held={draft.steerHold === 'unconfirmed'}
        />
      ))}
    </div>
  ) : null;

  return (
    <div
      className={`chat-composer-shell relative flex-shrink-0 ${compact ? 'px-2.5 pb-2.5 pt-0' : 'px-2 pb-2 pt-0 sm:px-4 sm:pb-4 md:px-4 md:pb-6'}`}
      data-has-shelf={useUnifiedShelf ? 'true' : undefined}
    >
      {!hasPendingPermissions && (
        // The outer box is inset by the shell's horizontal padding so it matches the
        // shell's content box. The input below takes its percentage width from that
        // content box, so the tabs line up with the input's edges at every pane width.
        <div className="pointer-events-none absolute inset-x-2 bottom-full z-10 translate-y-px bg-transparent sm:inset-x-4">
          <div className="chat-content-width mx-auto">
            <ActivityIndicator activity={activity} onAbort={onAbortSession} isInputFocused={isInputFocused} />
          </div>
        </div>
      )}

      {pendingPermissionRequests.length > 0 && (
        <div className="mx-auto mb-3 chat-content-width">
          <PermissionRequestsBanner
            pendingPermissionRequests={pendingPermissionRequests}
            providerLabel={providerLabel}
            handlePermissionDecision={handlePermissionDecision}
            handleGrantToolPermission={handleGrantToolPermission}
          />
        </div>
      )}

      {!useUnifiedShelf && (
        <ScheduledMessageList
          scheduledMessages={scheduledMessages}
          onCancel={onCancelScheduledMessage}
        />
      )}

      {isDesktopOwned && onDetachDesktop && (
        <div
          data-testid="desktop-owned-session-banner"
          className="mx-auto mb-2 flex chat-content-width flex-wrap items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-foreground"
        >
          <Unlink className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="min-w-0 flex-1">
            <span>
              {t('composer.desktopOwned.description', {
                defaultValue:
                  'This session is managed by Antigravity Desktop. Detach it so Codey can continue directly in place without forking.',
              })}
            </span>
            {detachDesktopError && (
              <p className="mt-1 text-red-600 dark:text-red-400">{detachDesktopError}</p>
            )}
          </div>
          <button
            type="button"
            disabled={isDetachingDesktop || isLoading}
            onClick={onDetachDesktop}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-amber-600 px-2.5 py-1 font-medium text-white transition-colors hover:bg-amber-700 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-amber-500 dark:text-zinc-950 dark:hover:bg-amber-400"
          >
            {isDetachingDesktop && <Loader2 className="h-3 w-3 animate-spin" />}
            {isDetachingDesktop
              ? t('composer.desktopOwned.detaching', { defaultValue: 'Detaching…' })
              : t('composer.desktopOwned.action', { defaultValue: 'Detach from Desktop' })}
          </button>
        </div>
      )}

      {isEditingSentMessage && (
        <div className="mx-auto mb-2 flex chat-content-width items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-foreground">
          <PencilIcon className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <span className="min-w-0 flex-1">
            {t('composer.editing.title')}
            {' — '}
            <span className="text-muted-foreground">{t('composer.editing.filesNotReverted')}</span>
          </span>
          <button
            type="button"
            onClick={onCancelEditMessage}
            className="shrink-0 rounded-md px-2 py-1 font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {t('composer.editing.cancel')}
          </button>
        </div>
      )}

      {onResolveBackgroundSendPrompt && (
        <BackgroundSendDialog
          prompt={backgroundSendPrompt}
          onResolve={onResolveBackgroundSendPrompt}
          supportsSideQuestions={supportsSideQuestions}
          hasText={Boolean(input.trim())}
        />
      )}
      {pendingSteers.map((steer) => (
        <SteeredMessageCard key={steer.messageId} steer={steer} providerLabel={providerLabel} />
      ))}

      {onResolveTakeOverPrompt && (
        <SessionTakeOverDialog
          prompt={takeOverPrompt}
          onResolve={onResolveTakeOverPrompt}
        />
      )}

      {!useUnifiedShelf && queuedCards}

      {/* The question panel replaces the input, but how to answer often depends on
          how much context is left, so the token usage stays reachable below it. */}
      {hasQuestionPanel && (
        <div className="mx-auto flex chat-content-width justify-end">
          <TokenUsageSummary usage={tokenBudget} onClick={onShowTokenUsage} />
        </div>
      )}

      {!hasQuestionPanel && <div className="relative mx-auto chat-content-width">
        {isComposerCollapsed && (
          <button
            ref={composerToggleRef}
            type="button"
            data-slot="composer-collapsed-bar"
            aria-expanded={false}
            aria-controls={composerContentId}
            disabled={voiceState !== 'idle' || rewrite.busy}
            onClick={() => {
              restoreToggleFocusRef.current = true;
              setCollapsedAtFocusRequest(null);
            }}
            className={[
              'flex min-h-11 w-full touch-manipulation items-center justify-center gap-2 rounded-xl border border-border/50 bg-card/80 px-3 text-xs font-medium text-muted-foreground shadow-sm transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50',
              hasActivityIndicator ? 'rounded-t-none' : '',
            ].filter(Boolean).join(' ')}
          >
            <ChevronUpIcon className="h-4 w-4" aria-hidden />
            {t('composer.expandInput')}
          </button>
        )}
        {/* Keep fields mounted and measurable so drafts, attachments and textarea sizing survive folding. */}
        <div
          id={composerContentId}
          aria-hidden={isComposerCollapsed || undefined}
          className={isComposerCollapsed ? 'invisible h-0 overflow-hidden' : undefined}
        >
        {showFileDropdown && filteredFiles.length > 0 && (
          <div
            ref={fileDropdownRef}
            className="absolute bottom-full left-0 right-0 z-50 mb-2 max-h-48 overflow-y-auto rounded-xl border border-border/50 bg-card/95 shadow-lg backdrop-blur-md"
          >
            {filteredFiles.map((file, index) => (
              <div
                key={file.path}
                ref={index === selectedFileIndex ? selectedFileRef : undefined}
                className={`cursor-pointer touch-manipulation border-b border-border/30 px-4 py-3 last:border-b-0 ${
                  index === selectedFileIndex
                    ? 'bg-primary/8 text-primary'
                    : 'text-foreground hover:bg-accent/50'
                }`}
                onMouseDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onSelectFile(file);
                }}
              >
                <div className="text-sm font-medium">{file.name}</div>
                <div className="font-mono text-xs text-muted-foreground">{file.path}</div>
              </div>
            ))}
          </div>
        )}

        <CommandMenu
          commands={filteredCommands}
          selectedIndex={selectedCommandIndex}
          onSelect={onCommandSelect}
          onClose={onCloseCommandMenu}
          position={commandMenuPosition}
          isOpen={isCommandMenuOpen && !isComposerCollapsed}
          frequentCommands={frequentCommands}
        />

        {useUnifiedShelf && (
          <div className="codey-composer-shelf" data-slot="composer-shelf" data-folded={isShelfFolded ? 'true' : 'false'}>
            <button
              type="button"
              className="codey-shelf-bar"
              aria-expanded={!isShelfFolded}
              onClick={() => setShelfFoldChoice({ folded: !isShelfFolded, needsAttention: shelfNeedsAttention })}
            >
              <span className="codey-shelf-counts">{shelfSummaryParts.join(' · ')}</span>
              {isShelfFolded && shelfPreviewText && (
                <span className="codey-shelf-preview">{shelfPreviewText}</span>
              )}
              <span className="codey-shelf-chevron">
                {isShelfFolded ? (
                  <ChevronUpIcon className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <ChevronDownIcon className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </span>
            </button>
            {!isShelfFolded && (
              <div className="codey-shelf-body">
                <ScheduledMessageList
                  scheduledMessages={scheduledMessages}
                  onCancel={onCancelScheduledMessage}
                />
                {queuedCards}
              </div>
            )}
          </div>
        )}

        <PromptInput
          onSubmit={onSubmit as (event: FormEvent<HTMLFormElement>) => void}
          status={isLoading ? 'streaming' : 'ready'}
          className={[
            // Animating inherited visibility prevents the new mobile toggle from receiving focus.
            isMobile ? 'transition-[border-color,border-radius,box-shadow]' : '',
            isTextareaExpanded ? 'chat-input-expanded' : '',
            hasActivityIndicator && !useUnifiedShelf ? 'rounded-t-none' : '',
            useUnifiedShelf ? 'codey-has-shelf' : '',
          ].filter(Boolean).join(' ')}
          {...getRootProps()}
        >
          {isDragActive && (
            <div className="absolute inset-0 z-50 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/50 bg-primary/15">
              <div className="rounded-xl border border-border/30 bg-card p-4 shadow-lg">
                <svg className="mx-auto mb-2 h-8 w-8 text-primary" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"
                  />
                </svg>
                <p className="text-sm font-medium">Drop files here</p>
              </div>
            </div>
          )}

          {(quotedSnippet?.trim() || attachmentRejections.length > 0 || attachedFiles.length > 0) && (
            <PromptInputHeader className="flex flex-col gap-2">
              {quotedSnippet?.trim() && (
                <div
                  data-slot="side-chat-quote"
                  className="flex items-start gap-2 rounded-xl border border-primary/25 bg-primary/5 px-2.5 py-2 text-xs text-foreground"
                >
                  <Quote className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <div className="mb-0.5 text-[10px] font-medium uppercase tracking-wide text-primary/80">
                      {t('sideChat.quotedLabel', { defaultValue: 'Quoted selection' })}
                    </div>
                    <p className="line-clamp-3 whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground">
                      {quotedSnippet}
                    </p>
                  </div>
                  {onClearQuotedSnippet && (
                    <button
                      type="button"
                      onClick={onClearQuotedSnippet}
                      aria-label={t('sideChat.clearQuote', { defaultValue: 'Remove quote' })}
                      title={t('sideChat.clearQuote', { defaultValue: 'Remove quote' })}
                      className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <XIcon className="h-3.5 w-3.5" aria-hidden />
                    </button>
                  )}
                </div>
              )}
              <AttachmentRejectionNotice
                rejections={attachmentRejections}
                onDismiss={onDismissAttachmentRejections}
              />
              {attachedFiles.length > 0 && (
                <div className="rounded-xl bg-muted/40 p-2">
                  <div className="flex flex-wrap gap-2">
                    {attachedFiles.map((file, index) => (
                      <ComposerAttachment
                        key={`${file.name}-${file.lastModified}-${index}`}
                        file={file}
                        onRemove={() => onRemoveAttachment(index)}
                      />
                    ))}
                  </div>
                </div>
              )}
            </PromptInputHeader>
          )}

          {getInputProps && <input {...getInputProps()} />}

          <PromptInputBody>
            <div ref={inputHighlightRef} aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden rounded-xl">
              <div className="chat-input-placeholder block w-full whitespace-pre-wrap break-words px-4 py-2 text-sm leading-6 text-transparent">
                {renderInputWithMentions(input)}
              </div>
            </div>

            <PromptInputTextarea
              ref={textareaRef}
              dir="auto"
              value={input}
              onChange={(event) => {
                onInputChange(event);
                if ((event.nativeEvent as InputEvent).isComposing) {
                  completion.onCompositionStart();
                  return;
                }
                completion.receiveUserInput(event.currentTarget.value);
              }}
              onClick={onTextareaClick}
              onKeyDown={(event) => {
                if (completion.isComposing() || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                if (event.key === 'Enter' || isComposerModeShortcut(event)) completion.invalidate();
                onTextareaKeyDown(event);
                completion.onKeyDown(event);
              }}
              onPaste={(event) => { completion.invalidate(); onTextareaPaste(event); }}
              onSelect={completion.onSelectionChange}
              onCompositionStart={completion.onCompositionStart}
              onCompositionEnd={(event) => completion.onCompositionEnd(event.currentTarget.value)}
              onScroll={(event) => onTextareaScrollSync(event.target as HTMLTextAreaElement)}
              onFocus={() => onInputFocusChange?.(true)}
              onBlur={(event) => {
                onInputFocusChange?.(false);
                if (!(event.relatedTarget instanceof Element) || !event.relatedTarget.closest('[data-completion-controls]')) {
                  completion.invalidate();
                }
              }}
              onInput={onTextareaInput}
              placeholder={placeholder}
            />
            {completion.candidate && (
              <ComposerCompletionOverlay prefix={input} suffix={completion.candidate.suffix}
                textareaRef={textareaRef} onVisibilityChange={setGhostVisible} />
            )}
        </PromptInputBody>

        {managedVoice && (
          <ComposerCompletionBar candidate={completion.candidate} ghostVisible={ghostVisible}
            preferences={completion.preferences}
            phase={completion.phase} notice={completion.notice} canUndo={completion.canUndo}
            onAccept={() => completion.accept(true)}
            onDismiss={completion.dismiss} onUndo={completion.undo} />
        )}

        {!isComposerCollapsed && <ComposerToolbar
          onAttachFiles={openAttachmentPicker}
          collapseControl={isMobile ? (
            <button ref={composerToggleRef} type="button" aria-expanded={true} aria-controls={composerContentId}
              disabled={voiceState !== 'idle' || rewrite.busy}
              onClick={() => {
                textareaRef.current?.blur();
                onInputFocusChange?.(false);
                onCloseCommandMenu();
                completion.invalidate();
                restoreToggleFocusRef.current = true;
                setCollapsedAtFocusRequest(focusRequest);
              }}
              className="inline-flex h-6 shrink-0 touch-manipulation items-center gap-1 rounded-md px-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50">
              <ChevronDownIcon className="h-3.5 w-3.5" aria-hidden />
              {t('composer.collapseInput')}
            </button>
          ) : null}
          completionControl={managedVoice ? (
            <ComposerCompletionControl configured={completion.configured} ready={completion.ready}
              preferences={completion.preferences} onPreferenceChange={completion.setPreference} />
          ) : null}
          voiceControl={onVoiceTranscript && voiceVisible ? (
            <ComposerVoiceControl state={voiceState} onToggle={toggleVoice} onCancel={voiceCancel}
              disabled={!voiceAvailable || !voiceRecordingAllowed || rewrite.busy}
              optionsLocked={rewrite.busy}
              managed={managedVoice ? {
                config: codeyVoice.config,
                preferences: recordingPreferences || codeyVoice.preferences,
                onChange: codeyVoice.update,
                onRefresh: codeyVoice.refresh,
                loadFailed: Boolean(codeyVoice.error),
              } : undefined} />
          ) : null}
          rewriteControl={managedVoice && voiceVisible ? (
            <VoiceRewriteControl key={voiceContextKey} busy={rewrite.busy} canRewrite={rewrite.canRewrite && voiceState === 'idle'}
              canUndo={rewrite.canUndo && voiceState === 'idle'} configured={rewriteConfigured}
              canRestore={rewrite.canRestore && voiceState === 'idle'} hasPreviousRewrite={rewrite.hasPreviousRewrite}
              originalText={rewrite.originalText} notice={rewrite.notice} candidate={rewrite.candidate}
              canApply={rewrite.canApply && voiceState === 'idle'} needsAttention={rewrite.needsAttention}
              onApply={rewrite.applyCandidate}
              onRewrite={rewrite.rewrite} onCancel={rewrite.cancel} onUndo={rewrite.undo} onRestore={rewrite.restore} />
          ) : null}
          modelControl={<ComposerModelMenu
              effort={effort}
              effortOptions={availableEffortOptions}
              defaultEffort={defaultEffort}
              onSelectEffort={onSelectEffort}
              model={model}
              modelOptions={availableModelOptions}
              onSelectModel={onSelectModel}
              modelsLoading={modelsLoading}
            />}
          permissionControl={<ComposerPermissionMenu
              permissionMode={permissionMode}
              permissionModes={availablePermissionModes}
              onSelectPermissionMode={onSelectPermissionMode}
              providerLabel={providerLabel}
            />}
          submitControl={onSendMenuChoice && !onSteerQueued && !sendJoinsRunningTurn && (isLoading || activity?.background) && hasAnyInput && !isRecording && !isTranscribing && !isSteering ? (
            <ComposerSendMenu
              state={isLoading ? 'responding' : 'background'}
              hasInput={hasAnyInput}
              hasText={Boolean(input.trim())}
              canAbortSession={canAbortSession}
              supportsSideQuestions={supportsSideQuestions}
              supportsSteering={supportsSteering}
              sendByCtrlEnter={sendByCtrlEnter}
              onSelect={(choice) => {
                if (choice === 'stop') onAbortSession();
                else onSendMenuChoice(choice);
              }}
            />
          ) : <PromptInputSubmit
              onClick={
                canQueueDraft
                  ? (e: MouseEvent<HTMLButtonElement>) => {
                      e.preventDefault();
                      onSubmit(e);
                    }
                  : isLoading
                    ? onAbortSession
                    : isRecording
                      ? (e: MouseEvent<HTMLButtonElement>) => {
                          e.preventDefault();
                          voiceStop({ send: !rewriteConfigured });
                        }
                      : undefined
              }
              disabled={
                isTranscribing || isSending ? true : isSteering && canQueueDraft
                  ? true
                  : isLoading
                  ? !isRecording && !canAbortSession
                  : isRecording
                    ? false
                    : isTranscribing
                      ? true
                      : !input.trim() && attachedFiles.length === 0 && !quotedSnippet?.trim()
              }
              aria-label={submitAriaLabel}
              title={submitAriaLabel}
              className="h-9 w-9"
            >
              {isTranscribing || isSending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : canQueueDraft ? (
                <ArrowUpIcon className="h-4 w-4" />
              ) : undefined}
            </PromptInputSubmit>}
          tokenUsage={tokenBudget}
          contextWindow={availableModelOptions.find((option) => option.value === model)?.contextWindow}
          onShowTokenUsage={onShowTokenUsage}
          onClearContext={onClearContext}
          clearContextDisabled={isLoading}
          commandsCount={slashCommandsCount}
          onShowCommands={onToggleCommandMenu}
          hasInput={hasInput}
          onClearInput={onClearInput}
          canSchedule={Boolean(input.trim())}
          onSchedule={onScheduleMessage}
          onQueueUntilTurnEnds={joinsRunningTurn && !isSteering ? onQueueUntilTurnEnds : undefined}
          submitHint={submitHint}
          hideHint={Boolean(input.trim() && !canQueueDraft)}
          voiceStatus={voiceState === 'idle' ? undefined : t(`voice.${voiceState}`)}
          voiceError={voiceVisible ? voiceError : null}
        />}
      </PromptInput>
        </div>
      </div>}
    </div>
  );
}
