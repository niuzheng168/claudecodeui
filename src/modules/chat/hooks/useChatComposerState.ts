import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  ChangeEvent,
  ClipboardEvent,
  Dispatch,
  FormEvent,
  KeyboardEvent,
  MouseEvent,
  SetStateAction,
  TouchEvent,
} from 'react';
import { useDropzone } from 'react-dropzone';
import { useTranslation } from 'react-i18next';

import { ApiRequestError } from '@/shared/api';
import { useNodeTransport } from '@/shared/transport';
import {
  MAX_CHAT_ATTACHMENT_COUNT,
  MAX_CHAT_ATTACHMENT_SIZE_BYTES,
  PROVIDER_PERMISSION_PREFERENCE_KEYS,
} from '@/shared/constants';
import type { AttachmentRejection, BackgroundSendChoice, BackgroundSendPrompt, SessionOpenElsewhere, SessionTakeOverPrompt, StoredQueuedMessage, SteerChatMessage, CommandModalPayload, CostCommandData, HelpCommandData, MarkSessionProcessing, ModelCommandData, PendingSteer, QueuedDraft, SessionActivityMap, StatusCommandData, SteerOutcome, QueuedSendOptions, ChatAttachment, ChatMessage, PendingPermissionRequest, PermissionMode, SessionEstablishedContext, Project, ProjectSession, LLMProvider, SlashCommand } from '@/shared/types';
import { grantClaudeToolPermission } from '@/modules/chat/utils/chatPermissions';
import { uploadAttachmentFiles } from '@/modules/chat/utils/uploadAttachmentFiles';
import { isComposerModeShortcut, isNativeCodexCommand, isNativeHarnessCommand } from '@/shared/utils';
import type { NodeDraftStore } from '@/shared/chatDrafts';
import { escapeRegExp } from '@/modules/chat/utils/chatFormatting';
import { describeBackgroundTask, ownBackgroundTasks } from '@/modules/chat/utils/backgroundTasks';
import { useFileMentions } from '@/modules/chat/hooks/useFileMentions';
import { useInputHistory } from '@/modules/chat/hooks/useInputHistory';
import { useSlashCommands } from '@/modules/chat/hooks/useSlashCommands';
import { useAskSideQuestion } from '@/modules/chat/hooks/useSideQuestions';

type UseChatComposerStateArgs = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  /** Bumped on every New Session click; a new chat's session records the value its send started under. */
  newSessionTrigger?: number;
  provider: LLMProvider;
  permissionMode: PermissionMode | string;
  cyclePermissionMode: () => void;
  selectPermissionMode?: (mode: PermissionMode) => void;
  resolvePermissionModeForProvider: (provider: LLMProvider, requestedMode: PermissionMode | string) => PermissionMode;
  /**
   * Model every send and command carries: the open session's model when there
   * is one, otherwise the user's per-provider selection.
   */
  currentProviderModel: string;
  currentProviderEffort: string;
  isLoading: boolean;
  processingSessions?: SessionActivityMap;
  canAbortSession: boolean;
  activeRunId?: string | null;
  tokenBudget: Record<string, unknown> | null;
  sendMessage: (message: unknown) => void;
  steerMessage?: SteerChatMessage;
  /** The running turn takes queued messages now (useChatSteering's `canSteerQueued`). */
  canSteerQueued?: boolean;
  /** Whether the chat socket is currently open; a side-question ask while it is not would send nothing and leave the optimistic entry pending forever. */
  isConnected?: boolean;
  sendByCtrlEnter?: boolean;
  /** From the capability matrix, like `supportsSideQuestions`: whether the provider can take a message into a running turn (`chat.steer`). Gates the send menu's Steer choice. */
  supportsSteering?: boolean;
  /** From the capability matrix: whether a send over the session's background work leaves that work running. Without it every such send asks first. */
  supportsSendingOverBackgroundWork?: boolean;
  onSessionProcessing?: MarkSessionProcessing;
  /**
   * Invoked with the freshly allocated session id when the user sends the
   * first message of a brand-new conversation. The backend allocates the id
   * via POST /api/providers/sessions BEFORE the websocket send, so the id is
   * stable for the conversation's whole lifetime — the consumer navigates to
   * /session/:id and records it as the current session.
   */
  onSessionEstablished?: (sessionId: string, context: SessionEstablishedContext) => void;
  /**
   * Asked before a brand-new conversation's session is allocated: the project
   * of a worktree made for it (useNewSessionWorktree), or null to start in the
   * selected project.
   */
  prepareNewSessionProject?: () => Promise<Project | null>;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  /** Runs the `/clear` command: clears the open session's context. */
  onClearContext?: () => void;
  /** Runs the `/fork` command: forks the current conversation into a new session. */
  onForkSession?: (title?: string) => void | Promise<void>;
  /** Whether the current Antigravity session already has a native swarm board. */
  hasActiveSwarm?: boolean;
  /** Opens/focuses the Antigravity live Swarm Board panel (used by `/swarm board`). */
  onOpenSwarmBoard?: () => void;
  scrollToBottom: () => void;
  addMessage: (msg: ChatMessage) => void;
  setIsUserScrolledUp: (isScrolledUp: boolean) => void;
  setPendingPermissionRequests: Dispatch<SetStateAction<PendingPermissionRequest[]>>;
  /** From the capability matrix, exactly like `supportsSessionForking`; false until it has loaded. Gates the `/btw` branch. */
  supportsSideQuestions?: boolean;
  /**
   * When true (side-chat panel), never read or write persisted server/localStorage
   * drafts so burn-after-reading leaves zero client or server draft residue.
   */
  disableDraftPersistence?: boolean;
  /**
   * Optional quoted text attached from a main-chat text selection. Prepended
   * cleanly as a blockquote when the user submits, then cleared via callback.
   */
  quotedSnippet?: string | null;
  onClearQuotedSnippet?: () => void;
};

type MentionableFile = {
  name: string;
  path: string;
};

type CommandExecutionResult = {
  type: 'builtin' | 'custom';
  action?: string;
  data?: any;
  content?: string;
  hasBashCommands?: boolean;
  hasFileIncludes?: boolean;
};





type SubmitOptions = {
  /**
   * Send the text as a chat message even when it starts with "/" (or is
   * "help"). Set only for the re-submit of a custom command's expanded body:
   * like the Claude Code CLI, that body is never read as a command again, so a
   * body that opens with its own or another command's name cannot loop or
   * run that command instead of being sent.
   */
  skipCommandInterception?: boolean;
  /**
   * Keep the message queued until the running turn ends, where a Claude turn
   * would take it at once (Alt+Enter, or the tools menu).
   */
  queueUntilTurnEnds?: boolean;
  /**
   * The send menu already answered the background-work question before
   * `submitMessage` runs, so the dialog that would ask it again never opens.
   */
  presetBackgroundChoice?: 'queue' | 'send';
  /**
   * The send menu's Steer row: while a turn runs, send the message into it
   * (read at the agent's next tool call) instead of queueing it for after.
   * Falls through to the ordinary send when no turn is running any more.
   */
  steerIntoTurn?: boolean;
};

// Claude Code runs a slash command as a turn of its own, so the node never
// steers one into a running turn (claude-runtime's steering); it stays queued.
const CLAUDE_SLASH_COMMAND = /^\/[\w:.-]+(?:\s|$)/;

const createFakeSubmitEvent = () => {
  return { preventDefault: () => undefined } as unknown as FormEvent<HTMLFormElement>;
};

/**
 * A v4 UUID for a steered message or attachment upload request. The id becomes the message's transcript
 * uuid, so it must be a real one. `crypto.randomUUID` only exists in secure
 * contexts, and the app is often opened over plain http on a LAN address
 * (a phone on the same network), so this falls back to `getRandomValues`.
 */
const createSteerMessageId = (): string => {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/** Whether a live user message is the echo of the steered message with this id. */
const isEchoOfSteer = (echoId: string, messageId: string): boolean => (
  // A text-only message is echoed under its own id; one with images is split
  // into parts named `<id>_text_<n>` / `<id>_images`.
  echoId === messageId || echoId.startsWith(`${messageId}_`)
);

const isImageAttachment = (attachment: ChatAttachment) => {
  if (attachment.mimeType?.startsWith('image/')) return true;
  return /\.(gif|jpe?g|png|svg|webp)$/i.test(attachment.path || attachment.name || '');
};

const restoreQueuedDrafts = (drafts: NodeDraftStore, sessionKey: string): QueuedDraft[] =>
  drafts.readQueuedMessages(sessionKey).map(saved => ({
    id: saved.id,
    content: saved.content,
    attachments: [],
    uploadedAttachments: saved.attachments ?? saved.images,
    options: saved.options,
    steerHold: saved.steerHold,
  }));

function storedQueuedDraft(draft: QueuedDraft): StoredQueuedMessage {
  return {
    id: draft.id,
    content: draft.content,
    options: draft.options,
    attachments: draft.uploadedAttachments ?? [],
    ...(draft.steerHold ? { steerHold: draft.steerHold } : {}),
  };
}

function matchesQueuedDraft(draft: QueuedDraft | null, saved: StoredQueuedMessage | null): boolean {
  return Boolean(draft && saved && draft.id === saved.id && draft.content === saved.content
    && JSON.stringify(draft.options ?? {}) === JSON.stringify(saved.options ?? {})
    && JSON.stringify(draft.uploadedAttachments ?? []) === JSON.stringify(saved.attachments ?? saved.images ?? []));
}

const getNotificationSessionSummary = (
  selectedSession: ProjectSession | null,
  fallbackInput: string,
): string | null => {
  const sessionSummary = selectedSession?.summary || selectedSession?.name || selectedSession?.title;
  if (typeof sessionSummary === 'string' && sessionSummary.trim()) {
    const normalized = sessionSummary.replace(/\s+/g, ' ').trim();
    return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
  }

  const normalizedFallback = fallbackInput.replace(/\s+/g, ' ').trim();
  if (!normalizedFallback) {
    return null;
  }

  return normalizedFallback.length > 80 ? `${normalizedFallback.slice(0, 77)}...` : normalizedFallback;
};

/**
 * Enter that CONFIRMS an IME candidate must not also submit.
 *
 * `event.isComposing` alone is not enough: Safari fires `compositionend` BEFORE the confirming
 * Enter's `keydown`, so the flag is already `false` by the time the handler runs. Chrome and
 * Firefox fire it after, which is why the naive guard looks correct on those two and the bug
 * reads as Safari-only. A tight window after `compositionend` covers it — that sequence is
 * synchronous (microseconds), while a human pressing Enter a second time takes >= 100ms and
 * never lands inside it.
 */
const SAFARI_IME_RACE_WINDOW_MS = 30;

/**
 * A phone or tablet types through an on-screen keyboard: its return key is
 * labelled "new line", and Shift+Enter — the desktop combination for a newline
 * in Enter-to-send mode — cannot be typed on it at all. `(pointer: coarse)`
 * marks exactly those primary inputs; a touch laptop keeps its fine primary
 * pointer and with it the desktop Enter behaviour.
 */
function isSoftKeyboardEnvironment(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(pointer: coarse)').matches;
}

/** The composer's input state machine — text, drafts, sending, queueing and the keyboard handling around them; used by ChatInterface. */
export function useChatComposerState({
  selectedProject,
  selectedSession,
  currentSessionId,
  newSessionTrigger,
  provider,
  permissionMode,
  cyclePermissionMode,
  selectPermissionMode,
  resolvePermissionModeForProvider,
  currentProviderModel,
  currentProviderEffort,
  isLoading,
  processingSessions,
  canAbortSession,
  activeRunId,
  tokenBudget,
  sendMessage,
  steerMessage,
  canSteerQueued = false,
  isConnected = true,
  supportsSideQuestions = false,
  sendByCtrlEnter,
  supportsSteering = false,
  supportsSendingOverBackgroundWork = false,
  onSessionProcessing,
  onSessionEstablished,
  prepareNewSessionProject,
  onFileOpen,
  onShowSettings,
  onClearContext,
  onForkSession,
  hasActiveSwarm = false,
  onOpenSwarmBoard,
  scrollToBottom,
  addMessage,
  setIsUserScrolledUp,
  setPendingPermissionRequests,
  disableDraftPersistence = false,
  quotedSnippet = null,
  onClearQuotedSnippet,
}: UseChatComposerStateArgs) {
  const { api, drafts, preferences } = useNodeTransport();
  const { t } = useTranslation('chat');
  // The composer text together with the chat scope it belongs to. They are one
  // state rather than a value plus a ref because they have to move in lockstep:
  // on a session switch there is one commit where the scope has already changed
  // while the text has not, and anything that persisted the text in that commit
  // would write the previous session's message into the new session's draft.
  // A ref cannot express this — React evaluates a state updater eagerly, so a
  // ref set inside one is already ahead by the time the effects run.
  //
  // Restored synchronously from the draft mirror so a reload shows what was
  // being typed on the first paint rather than after the drafts request lands.
  /**
   * The already-sent message the composer is currently replacing, or null.
   *
   * Holds the anchor rather than the message, because that is all the send
   * needs and it keeps a stale message object from being captured while the
   * transcript refreshes underneath the composer.
   */
  const [editingAnchorId, setEditingAnchorId] = useState<string | null>(null);

  const [inputState, setInputState] = useState<{ scope: string | null; value: string }>(() => {
    if (typeof window === 'undefined') {
      return { scope: null, value: '' };
    }
    const initialScope = selectedSession?.id || currentSessionId
      || (selectedProject ? `project:${selectedProject.projectId}` : null);
    return {
      scope: initialScope,
      value: initialScope && !disableDraftPersistence ? drafts.readDraftText(initialScope) : '',
    };
  });
  const input = inputState.value;
  const [attachedFiles, setAttachedFiles] = useState<File[]>([]);
  // Files the latest attach attempt refused. They never become attachments, so
  // the composer lists them in their own notice; without it a refused file just
  // vanishes from a multi-file pick.
  const [attachmentRejections, setAttachmentRejections] = useState<AttachmentRejection[]>([]);
  const [isTextareaExpanded, setIsTextareaExpanded] = useState(false);
  const [commandModalPayload, setCommandModalPayload] = useState<CommandModalPayload | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const inputHighlightRef = useRef<HTMLDivElement>(null);
  const textareaLineHeightRef = useRef<number | null>(null);
  const lastAutosizedInputRef = useRef<string | null>(null);
  const handleSubmitRef = useRef<
    ((
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: QueuedDraft,
      submitOptions?: SubmitOptions,
    ) => Promise<void>) | null
  >(null);
  const inputValueRef = useRef(input);
  // Read when a send starts, so the established session reports that send's
  // New Session trigger even if the user clicks New Session while it is out.
  // Written once committed, never from a render React throws away.
  const newSessionTriggerRef = useRef(newSessionTrigger);
  useLayoutEffect(() => {
    newSessionTriggerRef.current = newSessionTrigger;
  }, [newSessionTrigger]);
  const selectedProjectId = selectedProject?.projectId;
  // Prefer the stable backend-allocated id (selectedSession.id) but fall back
  // to currentSessionId for a just-established session that hasn't been
  // handed back to the parent's `selectedSession` prop yet.
  const sessionKey = selectedSession?.id || currentSessionId || null;
  // Always the composer's own `sendMessage`, never `useWebSocket()` directly,
  // which throws outside a provider and would break the composer's tests.
  const askSideQuestion = useAskSideQuestion(sendMessage);
  // The chat scope a draft belongs to: the open session, or the project for a
  // chat that has not been sent yet and so has no session id. Drafts used to be
  // keyed by project alone, so every session in a project shared one draft.
  const draftScope = sessionKey ?? (selectedProjectId ? `project:${selectedProjectId}` : null);
  const draftScopeRef = useRef(draftScope);
  draftScopeRef.current = draftScope;
  // Composition is tracked on `window` in the capture phase rather than on the textarea, so a
  // composition that starts in one field and ends after focus moves still closes cleanly.
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);

  useEffect(() => {
    const onStart = () => {
      isComposingRef.current = true;
    };
    const onEnd = () => {
      isComposingRef.current = false;
      lastCompositionEndAtRef.current = performance.now();
    };
    // `blur` does not bubble, but a capture-phase listener on `window` still sees it on the way
    // down — otherwise a composition abandoned by clicking away would stay open forever.
    const onBlur = () => {
      isComposingRef.current = false;
    };
    window.addEventListener('compositionstart', onStart, true);
    window.addEventListener('compositionend', onEnd, true);
    window.addEventListener('blur', onBlur, true);
    return () => {
      window.removeEventListener('compositionstart', onStart, true);
      window.removeEventListener('compositionend', onEnd, true);
      window.removeEventListener('blur', onBlur, true);
    };
  }, []);

  const setInput = useCallback<Dispatch<SetStateAction<string>>>((next) => {
    setInputState((previous) => ({
      scope: draftScopeRef.current,
      value: typeof next === 'function' ? next(previous.value) : next,
    }));
  }, []);
  // Explicit transcript suggestions reveal/focus even a folded mobile composer;
  // draft hydration and ordinary input changes must not trigger that behavior.
  const [composerFocusRequest, setComposerFocusRequest] = useState(0);
  const insertFollowupPrompt = useCallback((prompt: string) => {
    if (!prompt.trim()) return;
    setInput(previous => previous.trim() ? `${previous}\n\n${prompt}` : prompt);
    setComposerFocusRequest(previous => previous + 1);
  }, [setInput]);
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;

  // Recall writes go through the same pair of stores a send reads: the state
  // (for the render) and inputValueRef (so an immediate Enter submits the
  // recalled text, not a stale value).
  const setInputFromHistory = useCallback((value: string) => {
    setInput(value);
    inputValueRef.current = value;
  }, [setInput]);
  const { recordSentMessage, handleHistoryKeyDown } = useInputHistory({
    setInput: setInputFromHistory,
    textareaRef,
    scope: draftScope,
  });

  // The displayed server-owned queue retains local File previews until its receipt changes.
  const [queuedDrafts, setQueuedDrafts] = useState<QueuedDraft[]>(() => {
    if (typeof window === 'undefined' || !sessionKey) {
      return [];
    }
    return restoreQueuedDrafts(drafts, sessionKey);
  });
  const queuedDraft = queuedDrafts[0] ?? null;
  // Serialize uploads within a session so repeated Send cannot duplicate or
  // reorder the same textarea contents before its first upload finishes.
  const queueUploadsRef = useRef(new Set<string>());
  // Prevent a card from the previous render/session being promoted in the new session.
  const queuedDraftSessionRef = useRef<string | null>(sessionKey);

  // Keep queued-claim/ack progress and errors scoped to the originating session.
  const [steeringState, setSteeringState] = useState<{
    scope: string; message: StoredQueuedMessage; pending: boolean; error: string | null;
  } | null>(null);
  // Synchronous lock prevents two clicks/Enter from sending or queueing the same draft before React commits.
  const steeringInFlightRef = useRef<string | null>(null);
  // Queued messages sent while a Claude turn runs, by receipt id, that join
  // that turn as soon as it takes them (see the effect after handleSteerQueued).
  const joiningTurnIdsRef = useRef(new Set<string>());
  // Reserve native submissions per draft/session while a control or new-session request is awaiting acknowledgement.
  const nativeCommandsInFlightRef = useRef(new Set<string>());
  // Messages this tab sent into a running turn that the agent has not read
  // yet. Each is a card above the composer until its echo reaches the
  // transcript; the run ending without it puts the text back in the composer,
  // and a refusal (the turn had already ended) queues it as the next turn.
  const [pendingSteers, setPendingSteers] = useState<PendingSteer[]>([]);
  // Read by the outcome handler, which the realtime listener calls between
  // renders: a refusal can follow an acceptance before React re-renders.
  // Written only through `updatePendingSteers` below, with the state.
  const pendingSteersRef = useRef(pendingSteers);

  const handleBuiltInCommand = useCallback(
    (result: CommandExecutionResult) => {
      const { action, data } = result;
      switch (action) {
        case 'help':
          setCommandModalPayload({
            kind: 'help',
            data: (data || {}) as HelpCommandData,
          });
          break;

        case 'models':
          setCommandModalPayload({
            kind: 'models',
            data: (data || {}) as ModelCommandData,
          });
          break;

        case 'cost': {
          setCommandModalPayload({
            kind: 'cost',
            data: (data || {}) as CostCommandData,
          });
          break;
        }

        case 'status': {
          setCommandModalPayload({
            kind: 'status',
            data: (data || {}) as StatusCommandData,
          });
          break;
        }

        case 'memory':
          if (data.error) {
            addMessage({
              type: 'assistant',
              content: `Warning: ${data.message}`,
              timestamp: Date.now(),
            });
          } else {
            addMessage({
              type: 'assistant',
              content: `${data.message}\n\nPath: \`${data.path}\``,
              timestamp: Date.now(),
            });
            if (data.exists && onFileOpen) {
              onFileOpen(data.path);
            }
          }
          break;

        case 'config':
          onShowSettings?.();
          break;

        case 'clear':
          onClearContext?.();
          break;

        case 'fork':
          void onForkSession?.(typeof data?.title === 'string' ? data.title : undefined);
          break;

        default:
          console.warn('Unknown built-in command action:', action);
      }
    },
    [onClearContext, onForkSession, onFileOpen, onShowSettings, addMessage],
  );

  const closeCommandModal = useCallback(() => {
    setCommandModalPayload(null);
  }, []);

  const handleCustomCommand = useCallback(async (result: CommandExecutionResult) => {
    const { content, hasBashCommands } = result;

    if (hasBashCommands) {
      const confirmed = window.confirm(
        'This command contains bash commands that will be executed. Do you want to proceed?',
      );
      if (!confirmed) {
        addMessage({
          type: 'assistant',
          content: 'Command execution cancelled',
          timestamp: Date.now(),
        });
        return;
      }
    }

    const commandContent = content || '';
    setInput(commandContent);
    inputValueRef.current = commandContent;

    // Defer submit to next tick so the command text is reflected in UI before dispatching.
    // The expanded body is the message itself: it skips slash-command interception.
    setTimeout(() => {
      if (handleSubmitRef.current) {
        handleSubmitRef.current(createFakeSubmitEvent(), undefined, { skipCommandInterception: true });
      }
    }, 0);
  }, [addMessage]);

  const executeCommand = useCallback(
    async (command: SlashCommand, rawInput?: string, options?: { preserveInput?: boolean }) => {
      if (!command || !selectedProject) {
        return;
      }

      if (isNativeHarnessCommand(command)) {
        // Exact native commands selected with Enter go through the same
        // guarded submit path; the legacy custom-command executor is not used.
        await handleSubmitRef.current?.(createFakeSubmitEvent());
        return;
      }

      try {
        const effectiveInput = rawInput ?? input;
        // Everything typed after the command name is its argument text, line
        // breaks included (`[\s\S]`, unlike `.`), trimmed as the Claude Code CLI
        // does. `$ARGUMENTS` gets it verbatim; `$1`, `$2`, … get its tokens.
        // The name must open the input and end at whitespace or the end: a pick
        // from the slash menu passes the whole composer, where the name may
        // appear later or inside a longer word ("see /echo2 …" has no arguments).
        const commandMatch = effectiveInput
          .trimStart()
          .match(new RegExp(`^${escapeRegExp(command.name)}(?=\\s|$)([\\s\\S]*)`));
        const rawArgs = commandMatch ? commandMatch[1].trim() : '';
        const args = rawArgs ? rawArgs.split(/\s+/) : [];

        // The `/api/commands/execute` context sends `projectId` now instead of
        // a folder-derived project name; the path is still included verbatim.
        const context = {
          projectPath: selectedProject.fullPath || selectedProject.path,
          projectId: selectedProject.projectId,
          // The selected session first: currentSessionId can still name the previous one.
          sessionId: selectedSession?.id || currentSessionId || null,
          provider,
          model: currentProviderModel,
          tokenUsage: tokenBudget,
        };

        const response = await api.commands.execute({
          commandName: command.name,
          commandPath: command.path,
          args,
          rawArgs,
          context,
        });

        if (!response.ok) {
          let errorMessage = `Failed to execute command (${response.status})`;
          try {
            const errorData = await response.json();
            errorMessage = errorData?.message || errorData?.error || errorMessage;
          } catch {
            // Ignore JSON parse failures and use fallback message.
          }
          throw new Error(errorMessage);
        }

        const result = (await response.json()) as CommandExecutionResult;
        if (result.type === 'builtin') {
          handleBuiltInCommand(result);
          if (!options?.preserveInput) {
            setInput('');
            inputValueRef.current = '';
          }
        } else if (result.type === 'custom') {
          await handleCustomCommand(result);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.error('Error executing command:', error);
        addMessage({
          type: 'assistant',
          content: `Error executing command: ${message}`,
          timestamp: Date.now(),
        });
      }
    },
    [
      api,
      currentProviderModel,
      currentSessionId,
      handleBuiltInCommand,
      handleCustomCommand,
      input,
      provider,
      selectedProject,
      selectedSession?.id,
      setInput,
      addMessage,
      tokenBudget,
    ],
  );

  const showCostModal = useCallback(() => {
    executeCommand(
      {
        name: '/cost',
        description: 'Display token usage information',
        namespace: 'builtin',
        metadata: { type: 'builtin' },
      } as SlashCommand,
      '/cost',
      { preserveInput: true },
    );
  }, [executeCommand]);

  const {
    slashCommands,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    handleCommandInputChange,
    handleCommandMenuKeyDown,
  } = useSlashCommands({
    selectedProject,
    provider,
    input,
    setInput,
    textareaRef,
    onExecuteCommand: executeCommand,
  });

  const {
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    setCursorPosition,
    handleFileMentionsKeyDown,
  } = useFileMentions({
    selectedProject,
    input,
    setInput,
    textareaRef,
  });

  const syncInputOverlayScroll = useCallback((target: HTMLTextAreaElement) => {
    if (!inputHighlightRef.current || !target) {
      return;
    }
    inputHighlightRef.current.scrollTop = target.scrollTop;
    inputHighlightRef.current.scrollLeft = target.scrollLeft;
  }, []);

  const resizeTextarea = useCallback((target: HTMLTextAreaElement) => {
    target.style.height = 'auto';
    const nextHeight = Math.max(22, target.scrollHeight);
    target.style.height = `${nextHeight}px`;

    let lineHeight = textareaLineHeightRef.current;
    if (!lineHeight) {
      lineHeight = parseInt(window.getComputedStyle(target).lineHeight);
      textareaLineHeightRef.current = Number.isFinite(lineHeight) ? lineHeight : 24;
    }

    const expanded = nextHeight > (textareaLineHeightRef.current || 24) * 2;
    setIsTextareaExpanded((previous) => previous === expanded ? previous : expanded);
    lastAutosizedInputRef.current = target.value;
  }, []);

  // Picker, drag-and-drop and paste all come through here, so the size and count
  // limits are checked in one place and every refused file is reported. Each
  // attempt replaces the notice, so it always describes the latest one.
  const handleAttachmentFiles = useCallback((files: File[]) => {
    const accepted: File[] = [];
    const rejections: AttachmentRejection[] = [];
    let freeSlots = Math.max(0, MAX_CHAT_ATTACHMENT_COUNT - attachedFiles.length);

    files.forEach((file) => {
      if (!file || typeof file !== 'object') {
        console.warn('Invalid file object:', file);
        return;
      }
      const fileName = file.name || 'Unknown file';
      if (file.size > MAX_CHAT_ATTACHMENT_SIZE_BYTES) {
        rejections.push({ fileName, reason: 'too-large' });
        return;
      }
      if (freeSlots === 0) {
        rejections.push({ fileName, reason: 'too-many' });
        return;
      }
      freeSlots -= 1;
      accepted.push(file);
    });

    setAttachmentRejections(rejections);
    if (accepted.length > 0) {
      setAttachedFiles((previous) => [...previous, ...accepted]);
    }
  }, [attachedFiles]);

  const dismissAttachmentRejections = useCallback(() => {
    setAttachmentRejections([]);
  }, []);

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const items = Array.from(event.clipboardData.items);

      // One call for the whole paste: the free-slot count is read once per call,
      // so attaching the images one by one would let a paste overfill the composer.
      const pastedImages = items
        .filter((item) => item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null);
      if (pastedImages.length > 0) {
        handleAttachmentFiles(pastedImages);
        return;
      }

      if (items.length === 0 && event.clipboardData.files.length > 0) {
        const files = Array.from(event.clipboardData.files);
        const imageFiles = files.filter((file) => file.type.startsWith('image/'));
        if (imageFiles.length > 0) {
          handleAttachmentFiles(imageFiles);
        }
      }
    },
    [handleAttachmentFiles],
  );

  // No `maxSize` / `maxFiles` here: react-dropzone would set those files aside
  // before `onDrop` (and `maxFiles` refuses the whole drop, not just the extra
  // files), so `handleAttachmentFiles` applies both limits itself and reports them.
  const { getRootProps, getInputProps, isDragActive, open } = useDropzone({
    onDrop: (acceptedFiles) => handleAttachmentFiles(acceptedFiles),
    noClick: true,
    noKeyboard: true,
  });

  // Snapshot of everything `chat.send` needs beyond the text itself. Built at
  // send time for immediate sends and at queue time for queued ones, so a
  // queued message keeps the provider settings it was composed under even if
  // it is later dispatched outside this composer (app-level auto-send).
  const buildSendOptions = useCallback((currentInput: string): QueuedSendOptions => {
    const getToolsSettings = () => preferences.read(
      PROVIDER_PERMISSION_PREFERENCE_KEYS[provider],
      {
        allowedTools: [],
        disallowedTools: [],
        skipPermissions: false,
      },
    );

    const toolsSettings = getToolsSettings();

    return {
      model: currentProviderModel,
      effort: currentProviderEffort,
      permissionMode: resolvePermissionModeForProvider(provider, permissionMode),
      ...(provider === 'codex' ? { codexPlanMode: permissionMode === 'plan' } : {}),
      toolsSettings,
      skipPermissions: toolsSettings?.skipPermissions || false,
      sessionSummary: getNotificationSessionSummary(selectedSession, currentInput),
      ...(selectedProject?.workbenchProjectId ? { workbenchProjectId: selectedProject.workbenchProjectId } : {}),
    };
  }, [
    preferences,
    currentProviderEffort,
    currentProviderModel,
    permissionMode,
    provider,
    resolvePermissionModeForProvider,
    selectedSession,
    selectedProject?.workbenchProjectId,
  ]);

  // Read at send time through a ref: the map changes on every poll, and a
  // submit handler rebuilt that often would re-render the whole composer.
  const processingSessionsRef = useRef(processingSessions);
  useEffect(() => {
    processingSessionsRef.current = processingSessions;
  }, [processingSessions]);

  // Sending over background work asks first. The dialog is rendered by the
  // composer; the submit awaits the user's choice through this resolver.
  const [backgroundSendPrompt, setBackgroundSendPrompt] = useState<BackgroundSendPrompt | null>(null);
  const backgroundSendResolverRef = useRef<((choice: BackgroundSendChoice) => void) | null>(null);

  const askBeforeSendingOverBackgroundWork = useCallback(
    (work: string[], refused = false) => new Promise<BackgroundSendChoice>((resolve) => {
      // Only one prompt at a time: a stale one is answered "cancel".
      backgroundSendResolverRef.current?.('cancel');
      backgroundSendResolverRef.current = resolve;
      setBackgroundSendPrompt(refused ? { work, refused } : { work });
    }),
    [],
  );

  const resolveBackgroundSendPrompt = useCallback((choice: BackgroundSendChoice) => {
    const resolve = backgroundSendResolverRef.current;
    backgroundSendResolverRef.current = null;
    setBackgroundSendPrompt(null);
    resolve?.(choice);
  }, []);

  // An unmounted composer cannot answer; let the pending submit finish.
  useEffect(() => () => {
    backgroundSendResolverRef.current?.('cancel');
    backgroundSendResolverRef.current = null;
  }, []);

  // The last turn this composer sent to each session, so a Claude turn the
  // node refused because `claude` in a terminal has the session open, or
  // because it would stop the session's background work, can be resent once
  // the user agrees to end that process or that work.
  const lastSentTurnsRef = useRef(new Map<string, { clientMessageId?: string; options: Record<string, unknown> }>());
  const [takeOverPrompt, setTakeOverPrompt] = useState<SessionTakeOverPrompt | null>(null);
  const takeOverPromptRef = useRef<SessionTakeOverPrompt | null>(null);
  // A side question never touches the session: on a successful ask, the
  // typed text is cleared the same way a sent message is, without the parts
  // (queued draft, session processing) that belong only to an actual turn.
  // A side question cannot carry attachments, so they are left untouched — unlike a real
  // send, which takes them. Called only when `askSideQuestion` returned
  // `true`; a refusal (no connection) leaves the text in place too, so the
  // user does not lose what they typed.
  //
  // Also ends edit mode, matching `cancelEditMessage`: a side question asked
  // while editing a sent message must not leave `editingAnchorId` set over
  // the now-empty composer, which previously turned the next plain send into
  // a `chat.edit-send` that replaced the edited turn and everything after it.
  //
  // `scope` is the chat the question was typed in: a send that waited for an
  // upload can be answered from the background-work dialog after a chat
  // switch, and the chat open by then keeps its text. The chat left keeps text edited since, too.
  const clearComposerAfterSideQuestion = useCallback((text: string, scope: string | null = draftScopeRef.current) => {
    if (scope !== draftScopeRef.current) {
      if (scope && drafts.readDraftText(scope) === text) {
        drafts.writeDraftText(scope, '');
      }
      return;
    }
    if (scope) {
      drafts.writeDraftText(scope, '');
    }
    setInput('');
    inputValueRef.current = '';
    setEditingAnchorId(null);
    resetCommandMenuState();
    setIsTextareaExpanded(false);
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
    if (draftScopeRef.current && !disableDraftPersistence) {
      drafts.writeDraftText(draftScopeRef.current, '');
    }
  }, [drafts, disableDraftPersistence, resetCommandMenuState, setInput]);

  // Shared by the `/btw` command, Option/Alt+Enter, the background-send
  // dialog's side question choice and the send menu's side question row: all
  // four ask the same way and clear the composer the same way on success, and
  // refuse the same way when there is nothing to ask it on — no connection,
  // no provider support, or (a brand-new chat) no session yet. Without this
  // check here, a caller with no session relied on `useAskSideQuestion`
  // refusing a null `sessionId` on its own, which it does silently: the
  // keypress did nothing, with no error and no explanation. Checking it once,
  // here, means every caller gets the same `noSession` message instead of
  // each needing its own copy of the check.
  const askSideQuestionAndClear = useCallback(
    (sessionId: string | null, text: string, scope?: string | null) => {
      if (!supportsSideQuestions) {
        addMessage({
          type: 'error',
          content: t('sideQuestion.unsupported'),
          timestamp: Date.now(),
        });
        return;
      }
      if (!sessionId) {
        addMessage({
          type: 'error',
          content: t('sideQuestion.noSession'),
          timestamp: Date.now(),
        });
        return;
      }
      if (askSideQuestion(sessionId, text, { model: currentProviderModel }, isConnected)) {
        clearComposerAfterSideQuestion(text, scope);
      }
    },
    [addMessage, askSideQuestion, clearComposerAfterSideQuestion, currentProviderModel, isConnected, supportsSideQuestions, t],
  );

  // Asks only about a refusal of the turn this composer sent last: a refusal
  // replayed to a reopened tab, or one of another tab's sends, is just shown.
  const askToTakeOverSession = useCallback((sessionId: string, holder: SessionOpenElsewhere) => {
    const turn = lastSentTurnsRef.current.get(sessionId);
    if (!turn || !holder.messageId || turn.clientMessageId !== holder.messageId) {
      return;
    }
    const prompt = { sessionId, pid: holder.pid, entrypoint: holder.entrypoint };
    takeOverPromptRef.current = prompt;
    setTakeOverPrompt(prompt);
  }, []);

  // A send the node refused because it needs a new Claude Code process (a
  // different model, effort, permission mode or tools), which would stop the
  // session's background work. Only this composer's own last send is asked
  // about, as for a take-over; sending anyway resends it with the same
  // identity as one that may stop the work. There is no Queue here: the
  // refused message is already on screen as sent.
  const askAfterBackgroundWorkRefusal = useCallback((sessionId: string, messageId: string | null) => {
    const turn = lastSentTurnsRef.current.get(sessionId);
    if (!turn || !messageId || turn.clientMessageId !== messageId) {
      return;
    }
    const tasks = processingSessionsRef.current?.get(sessionId)?.tasks ?? [];
    const work = ownBackgroundTasks(tasks).map((task) => describeBackgroundTask(task, t));
    void askBeforeSendingOverBackgroundWork(work, true).then((choice) => {
      // A later send from this composer replaced the refused one meanwhile.
      if (lastSentTurnsRef.current.get(sessionId) !== turn) {
        return;
      }
      lastSentTurnsRef.current.delete(sessionId);
      if (choice !== 'send') {
        return;
      }
      onSessionProcessing?.(sessionId, { statusText: null, canInterrupt: true });
      sendMessage({ ...turn, options: { ...turn.options, stopBackgroundWork: true } });
    });
  }, [askBeforeSendingOverBackgroundWork, onSessionProcessing, sendMessage, t]);

  // Confirming resends the refused turn, with the same identity, as one that
  // may end the terminal's process; the bubble already on screen stays its own.
  const resolveTakeOverPrompt = useCallback((confirmed: boolean) => {
    const prompt = takeOverPromptRef.current;
    takeOverPromptRef.current = null;
    setTakeOverPrompt(null);
    const turn = prompt ? lastSentTurnsRef.current.get(prompt.sessionId) : undefined;
    if (!prompt || !turn) {
      return;
    }
    lastSentTurnsRef.current.delete(prompt.sessionId);
    if (confirmed) {
      onSessionProcessing?.(prompt.sessionId, { statusText: null, canInterrupt: true });
      sendMessage({ ...turn, options: { ...turn.options, takeOver: true } });
    }
  }, [onSessionProcessing, sendMessage]);

  // Persist a message to send "when this finishes" and show it as a queued
  // card. Used while a turn is in flight (or earlier queued messages still
  // wait) and when the user chooses to queue behind background work.
  // Attachments must already be uploaded. Every submission is its own receipt
  // at the end of the session's FIFO queue: the server dispatches them in
  // order, one turn each, and any one of them can be steered, edited or
  // deleted on its own.
  const queueMessage = useCallback(
    (durableDraft: QueuedDraft, queuedSessionKey: string | null, { fromComposer = true } = {}) => {
      durableDraft = { ...durableDraft, id: durableDraft.id ?? crypto.randomUUID() };
      if (queuedSessionKey) {
        // Only explicit Send/Edit/Delete actions write the server-owned queue.
        drafts.enqueueQueuedMessage(queuedSessionKey, storedQueuedDraft(durableDraft));
      }

      // Recorded under the session the message was queued FOR, and before
      // the session-switch return below — the queued text must be
      // recallable even when it dispatches without this composer.
      recordSentMessage(durableDraft.content, queuedSessionKey);

      if (fromComposer) {
        setAttachedFiles((files) => files.filter((file) => !durableDraft.attachments.includes(file)));
      }

      // The server owns dispatch after persistence. If the user changed
      // sessions during upload, the durable record is already enough; do
      // not attach its UI card to the newly opened composer.
      if (queuedSessionKey && sessionKeyRef.current !== queuedSessionKey) {
        // The composer they left still holds the text as its draft: clear it,
        // or going back and pressing Enter would queue the same message again.
        if (fromComposer && !disableDraftPersistence && drafts.readDraftText(queuedSessionKey) === durableDraft.content) {
          drafts.writeDraftText(queuedSessionKey, '');
        }
        return;
      }

      queuedDraftSessionRef.current = queuedSessionKey;
      setQueuedDrafts(current => [...current.filter(draft => draft.id !== durableDraft.id), durableDraft]);
      if (!fromComposer) return;
      setInput('');
      inputValueRef.current = '';
      setAttachmentRejections([]);
      resetCommandMenuState();
      setIsTextareaExpanded(false);
      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto';
      }
      if (draftScopeRef.current && !disableDraftPersistence) {
        drafts.writeDraftText(draftScopeRef.current, '');
      }
    },
    [drafts, disableDraftPersistence, recordSentMessage, resetCommandMenuState, setInput],
  );

  // Every change to the pending steers goes through here so the ref the
  // outcome handler reads is never behind the state.
  const updatePendingSteers = useCallback((update: (current: PendingSteer[]) => PendingSteer[]) => {
    const next = update(pendingSteersRef.current);
    pendingSteersRef.current = next;
    setPendingSteers(next);
  }, []);

  // Sends a message into the session's running turn (`chat.steer`): the agent
  // reads it at its next tool call, without the turn stopping. It leaves the
  // composer at once, as a sent message does, and waits as a card until the
  // agent reads it. Attachments must already be uploaded.
  const steerIntoRunningTurn = useCallback(
    (message: { content: string; attachments: File[]; uploadedAttachments: unknown[] }, steerSessionKey: string) => {
      const messageId = createSteerMessageId();
      updatePendingSteers((current) => [...current, {
        messageId,
        sessionKey: steerSessionKey,
        content: message.content,
        attachments: message.attachments,
        uploadedAttachments: message.uploadedAttachments,
        status: 'sending',
      }]);
      sendMessage({
        type: 'chat.steer',
        sessionId: steerSessionKey,
        messageId,
        content: message.content,
        options: { attachments: message.uploadedAttachments },
      });
      recordSentMessage(message.content, steerSessionKey);
      // Attachments are not kept per chat: the steered ones leave even when another chat is open now.
      setAttachedFiles((files) => files.filter((file) => !message.attachments.includes(file)));

      if (sessionKeyRef.current === steerSessionKey) {
        setInput('');
        inputValueRef.current = '';
        setAttachmentRejections([]);
        resetCommandMenuState();
        setIsTextareaExpanded(false);
        if (textareaRef.current) {
          textareaRef.current.style.height = 'auto';
        }
        if (draftScopeRef.current && !disableDraftPersistence) {
          drafts.writeDraftText(draftScopeRef.current, '');
        }
      } else if (!disableDraftPersistence && drafts.readDraftText(steerSessionKey) === message.content) {
        // The user changed sessions during the upload; the composer they left
        // must not still hold the message as its draft.
        drafts.writeDraftText(steerSessionKey, '');
      }
    },
    [drafts, disableDraftPersistence, recordSentMessage, resetCommandMenuState, sendMessage, setInput, updatePendingSteers],
  );

  /**
   * Settles a steered message as the realtime handler reports on it. Used by
   * ChatInterface, which hands it to the realtime handler.
   */
  const handleSteerOutcome = useCallback(
    (_sessionId: string, messageId: string, outcome: SteerOutcome) => {
      if (outcome === 'delivered') {
        if (pendingSteersRef.current.some((steer) => isEchoOfSteer(messageId, steer.messageId))) {
          updatePendingSteers((current) => current.filter((steer) => !isEchoOfSteer(messageId, steer.messageId)));
        }
        return;
      }

      const steer = pendingSteersRef.current.find((candidate) => candidate.messageId === messageId);
      if (!steer) {
        return;
      }
      if (outcome === 'accepted') {
        updatePendingSteers((current) => current.map((candidate) => (
          candidate.messageId === messageId ? { ...candidate, status: 'accepted' } : candidate
        )));
        return;
      }

      // Refused: the turn had already ended when it arrived. The user meant it
      // for this conversation now, so it goes out as the next turn — the
      // queue sends it as soon as the session is idle, which it about is.
      updatePendingSteers((current) => current.filter((candidate) => candidate.messageId !== messageId));
      void queueMessage({
        content: steer.content,
        attachments: steer.attachments,
        uploadedAttachments: steer.uploadedAttachments,
        options: buildSendOptions(steer.content),
      }, steer.sessionKey, { fromComposer: false });
    },
    [buildSendOptions, queueMessage, updatePendingSteers],
  );

  // The run ended with a steered message the server took but the agent never
  // read — the user stopped the run, or it failed. Nothing will send it now,
  // so it goes back into the composer (ahead of anything typed since) rather
  // than vanishing or being sent behind the user's back after a stop.
  const wasLoadingRef = useRef(isLoading);
  useEffect(() => {
    const wasLoading = wasLoadingRef.current;
    wasLoadingRef.current = isLoading;
    if (!wasLoading || isLoading || !sessionKey) {
      return;
    }
    const unread = pendingSteersRef.current.filter(
      (steer) => steer.sessionKey === sessionKey && steer.status === 'accepted',
    );
    if (unread.length === 0) {
      return;
    }
    updatePendingSteers((current) => current.filter((steer) => !unread.includes(steer)));
    const restored = [...unread.map((steer) => steer.content), inputValueRef.current]
      .filter((part) => part.trim())
      .join('\n\n');
    setInput(restored);
    inputValueRef.current = restored;
    setAttachedFiles((current) => [...unread.flatMap((steer) => steer.attachments), ...current]);
    if (!disableDraftPersistence) {
      drafts.writeDraftText(sessionKey, restored);
    }
  }, [drafts, disableDraftPersistence, isLoading, sessionKey, setInput, updatePendingSteers]);

  // Cards belong to the session they were sent into; switching away drops
  // them (the messages themselves are already the run's, on the server).
  useEffect(() => {
    if (pendingSteersRef.current.some((steer) => steer.sessionKey !== sessionKey)) {
      updatePendingSteers((current) => current.filter((steer) => steer.sessionKey === sessionKey));
    }
  }, [sessionKey, updatePendingSteers]);

  // Only the open session's cards are shown.
  const visiblePendingSteers = useMemo(
    () => pendingSteers.filter((steer) => steer.sessionKey === sessionKey),
    [pendingSteers, sessionKey],
  );

  const submitMessage = useCallback(
    async (
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: QueuedDraft,
      submitOptions?: SubmitOptions,
    ) => {
      event.preventDefault();
      let nativeCommandScope: string | null = null;
      let queueUploadScope: string | null = null;
      try {
      const sendNewSessionTrigger = newSessionTriggerRef.current;
      if (steeringInFlightRef.current === sessionKey && sessionKey) return;
      if (sessionKey && queueUploadsRef.current.has(sessionKey)) return;
      setSteeringState((current) => current?.scope === sessionKey ? null : current);
      const rawInput = queuedSubmission?.content ?? inputValueRef.current;
      const trimmedQuote = !queuedSubmission && quotedSnippet ? quotedSnippet.trim() : '';
      const formattedQuote = trimmedQuote
        ? trimmedQuote
            .split('\n')
            .map((line) => (line ? `> ${line}` : '>'))
            .join('\n')
        : '';
      const currentInput = formattedQuote
        ? (rawInput.trim() ? `${formattedQuote}\n\n${rawInput}` : formattedQuote)
        : rawInput;
      const currentAttachments = queuedSubmission?.attachments ?? attachedFiles;
      const previouslyUploadedAttachments = queuedSubmission?.uploadedAttachments ?? [];
      if (
        (
          !currentInput.trim()
          && currentAttachments.length === 0
          && previouslyUploadedAttachments.length === 0
        )
        || !selectedProject
      ) {
        return;
      }
      // The chat this send belongs to: the upload and session allocation below can outlast a
      // chat switch, and the cleanup at the end must not empty whichever chat is open by then.
      const submittedScope = draftScopeRef.current;

      // A custom command's expanded body is the message itself, never a command.
      const nativeCommand = submitOptions?.skipCommandInterception
        ? null
        : currentInput.match(/^\/(goal|plan)(?:\s+([\s\S]*))?$/);
      let nativeSendOptions: QueuedSendOptions = {};
      let rewrittenPlanMessage: string | null = null;
      if (nativeCommand) {
        const name = `/${nativeCommand[1]}`;
        const argumentsText = (nativeCommand[2] ?? '').trim();
        if (name === '/goal') {
          if (provider !== 'codex' || !slashCommands.some((command) =>
            command.name === name && isNativeCodexCommand(command))) {
            addMessage({
              type: 'error',
              content: provider !== 'codex' ? `${name} is available only for Codex.`
                : `This node has not advertised native ${name} support. Wait for commands to load, or update the node's Codey backend.`,
              timestamp: new Date(),
            });
            return;
          }
        } else if (!slashCommands.some((command) =>
          command.name === name && isNativeHarnessCommand(command, provider))) {
          addMessage({
            type: 'error',
            content: `This node has not advertised native ${name} support. Wait for commands to load, or update the node's Codey backend.`,
            timestamp: new Date(),
          });
          return;
        }
        if (editingAnchorId) {
          addMessage({ type: 'error', content: 'Use native commands in a new message, not while editing an earlier turn.', timestamp: new Date() });
          return;
        }
        const scope = draftScopeRef.current!;
        if (nativeCommandsInFlightRef.current.has(scope)) return;
        nativeCommandsInFlightRef.current.add(scope);
        nativeCommandScope = scope;

        if (name === '/goal') {
          if (currentAttachments.length || previouslyUploadedAttachments.length) {
            addMessage({ type: 'error', content: 'Goal commands do not accept attachments. Refer to a project file in the objective instead.', timestamp: new Date() });
            return;
          }
          const control = !argumentsText || /^(?:status|help|pause|clear|budget)(?:\s|$)/.test(argumentsText)
            || argumentsText === 'edit';
          if (control) {
            try {
              const response = await api.commands.goal(selectedSession?.id || currentSessionId || null, argumentsText);
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || `Goal command failed (${response.status})`);
              if (draftScopeRef.current !== scope) return;
              addMessage({ type: 'assistant', content: result.message, timestamp: new Date() });
              if (inputValueRef.current === currentInput) {
                const draft = typeof result.draft === 'string' ? result.draft : '';
                setInput(draft);
                inputValueRef.current = draft;
                resetCommandMenuState();
              }
            } catch (error) {
              if (draftScopeRef.current === scope) {
                addMessage({ type: 'error', content: error instanceof Error ? error.message : 'Goal command failed.', timestamp: new Date() });
              }
            }
            return;
          }
          if (permissionMode === 'plan') {
            addMessage({ type: 'error', content: 'Use /plan off before starting or resuming an autonomous goal.', timestamp: new Date() });
            return;
          }
        } else {
          if (!selectPermissionMode) return;
          if (resolvePermissionModeForProvider(provider, 'plan') !== 'plan') {
            addMessage({
              type: 'error',
              content: 'Native Plan Mode is not available in this node capability snapshot. Wait for capabilities to load or update the node backend.',
              timestamp: new Date(),
            });
            return;
          }
          const toggleOnly = !argumentsText || argumentsText === 'on' || argumentsText === 'off';
          if (toggleOnly && (currentAttachments.length || previouslyUploadedAttachments.length)) {
            addMessage({ type: 'error', content: 'Add a prompt after /plan to send attachments, or remove them before switching modes.', timestamp: new Date() });
            return;
          }
          if (toggleOnly) {
            // Leaving planning returns to normal approval mode, never silently
            // restores a previous full-access grant.
            const nextMode = argumentsText === 'off' || (!argumentsText && permissionMode === 'plan') ? 'default' : 'plan';
            const providerLabel = provider === 'codex'
              ? 'Codex'
              : provider === 'claude'
                ? 'Claude'
                : provider === 'antigravity'
                  ? 'Antigravity'
                  : provider === 'cursor'
                    ? 'Cursor'
                    : 'OpenCode';
            selectPermissionMode(nextMode);
            addMessage({
              type: 'assistant',
              content: nextMode === 'plan'
                ? `${providerLabel} Plan Mode enabled for the next message. Use /plan off to return to normal mode.`
                : `${providerLabel} Plan Mode disabled. Normal approval mode will apply to the next message.`,
              timestamp: new Date(),
            });
            setInput('');
            inputValueRef.current = '';
            resetCommandMenuState();
            return;
          }
          if (!isLoading) selectPermissionMode('plan');
          // React may not render the new mode before the first send.
          nativeSendOptions = provider === 'codex'
            ? { permissionMode: 'plan', codexPlanMode: true }
            : { permissionMode: 'plan' };
          if (provider !== 'codex' && provider !== 'claude' && provider !== 'antigravity') {
            rewrittenPlanMessage = argumentsText;
          }
        }
        if (isLoading) {
          addMessage({ type: 'error', content: 'Wait for the current run to finish before starting a native command. /goal pause and /goal clear remain available while it runs.', timestamp: new Date() });
          return;
        }
      }

      // Codex and Antigravity native /compact require an existing session so we
      // don't allocate an empty brand-new conversation just to fail compaction.
      if (!queuedSubmission && !submitOptions?.skipCommandInterception
        && (provider === 'codex' || provider === 'antigravity')
        && /^\/compact(?:\s|$)/i.test(currentInput.trim())
        && !selectedSession?.id && !currentSessionId) {
        addMessage({
          type: 'error',
          content: 'Start a conversation before compacting context with /compact.',
          timestamp: new Date(),
        });
        return;
      }

      // Antigravity native /swarm: `/swarm board` (or bare `/swarm` when a swarm
      // already exists) opens the live Swarm Board even while a turn is running;
      // `/swarm <task>` continues to `chat.send` for the Antigravity runtime.
      if (!queuedSubmission && !submitOptions?.skipCommandInterception) {
        const swarmMatch = currentInput.trim().match(/^\/swarm(?:\s+([\s\S]*))?$/i);
        if (swarmMatch) {
          if (provider !== 'antigravity') {
            addMessage({
              type: 'error',
              content: '/swarm is only available in Google Antigravity chats.',
              timestamp: new Date(),
            });
            return;
          }
          const swarmArgs = (swarmMatch[1] ?? '').trim();
          if (swarmArgs.toLowerCase() === 'board' || (!swarmArgs && hasActiveSwarm)) {
            onOpenSwarmBoard?.();
            setInput('');
            inputValueRef.current = '';
            resetCommandMenuState();
            return;
          }
          if (!swarmArgs) {
            addMessage({
              type: 'assistant',
              content: 'Use `/swarm <task>` to start a multi-agent swarm, or `/swarm board` to open the live Swarm Board.',
              timestamp: new Date(),
            });
            setInput('');
            inputValueRef.current = '';
            resetCommandMenuState();
            return;
          }
        }
      }

      // `/btw <question>` never becomes a turn: checked before the in-flight
      // queue below, since that branch runs before slash-command
      // interception ever would. Recognised in every state, including a
      // brand-new chat that has no session yet — there is nothing to ask it
      // on the side of, so `askSideQuestionAndClear` refuses it with an error
      // instead of falling through to the normal send path below, which
      // would otherwise allocate a session and send the raw `/btw ...` text
      // as a turn. A queued re-dispatch never carries this prefix, so it is
      // skipped.
      if (!queuedSubmission && !submitOptions?.skipCommandInterception) {
        const btwMatch = currentInput.trim().match(/^\/btw(?:\s+([\s\S]*))?$/i);
        if (btwMatch) {
          askSideQuestionAndClear(sessionKey, btwMatch[1] ?? '');
          return;
        }
      }

      // A turn is already in flight: stash this message instead of sending it.
      // Upload attached files now so the queued record contains durable image
      // descriptors that can be sent even if another session is open later.
      if (isLoading || (sessionKey && drafts.readQueuedMessages(sessionKey).length > 0)) {
        // A run can restart in the tiny gap between scheduling and flushing a
        // queued submission. Put the same durable draft back without uploading
        // its files again.
        if (queuedSubmission) {
          if (sessionKey) drafts.enqueueQueuedMessage(sessionKey, storedQueuedDraft(queuedSubmission));
          queuedDraftSessionRef.current = sessionKey;
          if (sessionKey) setQueuedDrafts(restoreQueuedDrafts(drafts, sessionKey));
          return;
        }

        // Steering sends the message into the running turn instead of after
        // it, when the send menu asked for that and the provider can take it.
        // A slash command is a turn of its own, so it always waits in the queue.
        const steersIntoTurn = submitOptions?.steerIntoTurn === true
          && supportsSteering && !steerMessage
          && Boolean(sessionKey)
          && !currentInput.trimStart().startsWith('/');
        const queuedOptions = { ...buildSendOptions(currentInput), ...nativeSendOptions };
        const queuedSessionKey = sessionKey;
        if (queuedSessionKey) {
          queueUploadScope = queuedSessionKey;
          queueUploadsRef.current.add(queuedSessionKey);
        }
        let uploadedAttachments: unknown[] = [];
        try {
          uploadedAttachments = await uploadAttachmentFiles(api, currentAttachments, createSteerMessageId());
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('Queued file upload failed:', error);
          addMessage({
            type: 'error',
            content: `Failed to upload files: ${message}`,
            timestamp: new Date(),
          });
          return;
        }

        if (steersIntoTurn && queuedSessionKey) {
          steerIntoRunningTurn({
            content: currentInput,
            attachments: currentAttachments,
            uploadedAttachments,
          }, queuedSessionKey);
          if (trimmedQuote) {
            onClearQuotedSnippet?.();
          }
          return;
        }

        const receiptId = crypto.randomUUID();
        queueMessage({
          id: receiptId,
          content: currentInput,
          attachments: currentAttachments,
          uploadedAttachments,
          options: queuedOptions,
        }, queuedSessionKey);
        if (trimmedQuote) {
          onClearQuotedSnippet?.();
        }
        // Like Claude Desktop, a Claude turn takes what is sent while it runs.
        // A card left behind by a session switch during the upload just waits.
        if (provider === 'claude' && isLoading && steerMessage && !submitOptions?.queueUntilTurnEnds
          && !CLAUDE_SLASH_COMMAND.test(currentInput.trimStart())
          && queuedSessionKey && queuedSessionKey === sessionKeyRef.current) {
          joiningTurnIdsRef.current.add(receiptId);
        }
        return;
      }

      // Intercept slash commands only when "/" is the first input character.
      // Also accept exact "help" as a convenience alias for users who expect CLI-style help.
      const commandInput = currentInput.trimEnd();
      const isHelpAlias = commandInput.trim().toLowerCase() === 'help';
      if (
        !nativeCommand
        && !submitOptions?.skipCommandInterception
        && (commandInput.startsWith('/') || isHelpAlias)
      ) {
        // The name ends at the first whitespace of any kind, so "/cmd" followed
        // by a line break still runs /cmd (the Claude Code CLI splits the same way).
        const firstWhitespace = commandInput.search(/\s/);
        const commandName = isHelpAlias
          ? '/help'
          : firstWhitespace > 0 ? commandInput.slice(0, firstWhitespace) : commandInput;
        const matchedCommand =
          slashCommands.find((cmd: SlashCommand) => cmd.name === commandName) ||
          (commandName === '/help'
            ? ({
                name: '/help',
                description: 'Show available commands and help',
                namespace: 'builtin',
                metadata: { type: 'builtin' },
              } as SlashCommand)
            : undefined);
        // Skills and harness-native commands (Claude CLI commands, Codex /compact
        // & /review, Antigravity /compact...) go straight to the provider runtime.
        if (matchedCommand && matchedCommand.type !== 'skill' && !isNativeHarnessCommand(matchedCommand)) {
          executeCommand(matchedCommand, isHelpAlias ? '/help' : commandInput);
          recordSentMessage(currentInput);
          setInput('');
          inputValueRef.current = '';
          setAttachedFiles([]);
          setAttachmentRejections([]);
          resetCommandMenuState();
          setIsTextareaExpanded(false);
          if (textareaRef.current) {
            textareaRef.current.style.height = 'auto';
          }
          return;
        }
      }

      const messageContent = rewrittenPlanMessage ?? currentInput;

      let uploadedAttachments = previouslyUploadedAttachments;
      if (uploadedAttachments.length === 0 && currentAttachments.length > 0) {
        try {
          uploadedAttachments = await uploadAttachmentFiles(api, currentAttachments, createSteerMessageId());
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('File upload failed:', error);
          addMessage({
            type: 'error',
            content: `Failed to upload files: ${message}`,
            timestamp: new Date(),
          });
          return;
        }
      }

      if (nativeCommandScope && draftScopeRef.current !== nativeCommandScope) return;
      const sessionSummary = getNotificationSessionSummary(selectedSession, currentInput);

      // The conversation always has a stable backend-allocated session id
      // BEFORE the first websocket send: brand-new chats allocate one here
      // via the session gateway. There is no client-visible session-id
      // handoff later — this id stays valid for the conversation's lifetime.
      // Built once: the new session row records the same selection the send carries.
      const sendOptions = queuedSubmission?.options ?? buildSendOptions(messageContent);
      let targetSessionId = selectedSession?.id || currentSessionId || null;
      if (!targetSessionId) {
        let sessionProject = selectedProject;
        if (prepareNewSessionProject) {
          try {
            sessionProject = (await prepareNewSessionProject()) ?? selectedProject;
          } catch (error) {
            const message = error instanceof Error ? error.message : 'Unknown error';
            addMessage({
              type: 'error',
              content: t('newSessionWorktree.failed', {
                message,
                defaultValue: 'Failed to create the worktree: {{message}}',
              }),
              timestamp: new Date(),
            });
            return;
          }
        }
        let createdSessionName = sessionSummary;
        try {
          const response = await api.providers.createSession({
            provider,
            projectPath: sessionProject.fullPath || sessionProject.path || '',
            initialMessage: messageContent,
            model: sendOptions.model,
            effort: sendOptions.effort,
            permissionMode: sendOptions.permissionMode,
          });
          if (!response.ok) {
            throw new Error(`Failed to create session (${response.status})`);
          }
          const body = await response.json();
          targetSessionId = body?.data?.sessionId || null;
          // A blank server name would leave the session unlabeled, so the local
          // summary stays the fallback unless a real name comes back.
          const returnedSessionName = typeof body?.data?.sessionName === 'string'
            ? body.data.sessionName.trim()
            : '';
          if (returnedSessionName) {
            createdSessionName = returnedSessionName;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('Session creation failed:', error);
          addMessage({
            type: 'error',
            content: `Failed to start a new session: ${message}`,
            timestamp: new Date(),
          });
          return;
        }

        if (!targetSessionId) {
          addMessage({
            type: 'error',
            content: 'Failed to start a new session: no session id returned.',
            timestamp: new Date(),
          });
          return;
        }

        // Navigation during session allocation must not start a goal in the
        // background, route back to the old project, or clear the new draft.
        if (nativeCommandScope && draftScopeRef.current !== nativeCommandScope) return;
        onSessionEstablished?.(targetSessionId, {
          provider,
          project: sessionProject,
          summary: createdSessionName,
          newSessionTrigger: sendNewSessionTrigger,
          selection: {
            model: sendOptions.model,
            effort: sendOptions.effort,
            permissionMode: sendOptions.permissionMode,
          },
        });
      }

      // A Claude session's process takes the next turn over the input it
      // already reads, and the CLI keeps its background tasks across turns, so
      // on a node that says so (supportsSendingOverBackgroundWork) the message
      // goes straight out and the work keeps running. A send that needs a new
      // process is refused by the node instead (askAfterBackgroundWorkRefusal).
      // Asked up front, because the work would stop: an edit, which always
      // needs a new process; work another process runs (Claude Desktop or a
      // terminal, whose tasks cannot be stopped from here), which ends when
      // the session is taken over; and any send on an older node. Sending then
      // is the user's call, not one to make for them — and queueing behind the
      // work, which the server holds until it finishes, is the safe
      // alternative. Tasks the session scheduled are no reason to ask: Claude
      // Code takes them over when it resumes the session for the new turn.
      const backgroundActivity = processingSessionsRef.current?.get(targetSessionId);
      const backgroundTasks = backgroundActivity?.background ? backgroundActivity.tasks ?? [] : [];
      const workOutlivesSend = supportsSendingOverBackgroundWork && !editingAnchorId
        && backgroundTasks.every((task) => task.canStop !== false);
      let stopBackgroundWork = false;
      if (backgroundTasks.length > 0 && !workOutlivesSend) {
        const work = ownBackgroundTasks(backgroundTasks)
          .map((task) => describeBackgroundTask(task, t));
        const choice = submitOptions?.presetBackgroundChoice ?? await askBeforeSendingOverBackgroundWork(work);
        if (choice === 'cancel') {
          return;
        }
        if (choice === 'sideQuestion') {
          askSideQuestionAndClear(targetSessionId, currentInput, submittedScope);
          return;
        }
        if (choice === 'queue') {
          if (queuedSubmission) {
            if (sessionKey) {
              drafts.enqueueQueuedMessage(sessionKey, storedQueuedDraft(queuedSubmission));
              queuedDraftSessionRef.current = sessionKey;
              setQueuedDrafts(restoreQueuedDrafts(drafts, sessionKey));
            }
            return;
          }
          // Attachments were uploaded above; queue the same descriptors.
          queueMessage({
            id: crypto.randomUUID(),
            content: currentInput,
            attachments: currentAttachments,
            uploadedAttachments,
            options: { ...sendOptions, ...nativeSendOptions },
          }, targetSessionId);
          return;
        }
        stopBackgroundWork = true;
      }

      const attachmentRecords = uploadedAttachments as ChatAttachment[];
      // A native correction can be persisted under a turn that started long
      // before this send. Correlate the echo by identity, not by its clock.
      // Claude keeps this id as the prompt row's uuid, which also pairs
      // identical repeated texts exactly. Claude Code names the rows of local
      // slash commands (/compact, /context) itself, so those keep the
      // text-and-time match an echo without an identity falls back to.
      const clientMessageId = provider === 'codex'
        || (provider === 'claude' && !messageContent.trimStart().startsWith('/'))
        ? crypto.randomUUID()
        : undefined;
      const userMessage: ChatMessage = {
        type: 'user',
        ...(clientMessageId ? { clientMessageId } : {}),
        content: currentInput,
        images: attachmentRecords.filter(isImageAttachment),
        files: attachmentRecords.filter((attachment) => !isImageAttachment(attachment)),
        timestamp: new Date(),
        // Tags this echo as the replacement, so the truncation the server
        // broadcasts a moment later cuts the turns being replaced without
        // taking the message the user just sent with them.
        ...(editingAnchorId ? { replacesAnchorId: editingAnchorId } : {}),
      };

      addMessage(userMessage);
      // Mark this request as processing in the per-session activity map (the
      // single source of truth the indicator derives from). The id is always
      // concrete at this point — no pending placeholder exists anymore.
      onSessionProcessing?.(targetSessionId, {
        statusText: null,
        canInterrupt: true,
      });

      setIsUserScrolledUp(false);
      setTimeout(() => scrollToBottom(), 100);

      // One message shape for every provider. The backend resolves the
      // provider, project path, and provider-native resume id from the
      // session row; `options` only carries composer-level preferences.
      const sentTurn = {
        // Replacing an already-sent message is its own frame: it changes the
        // shape of the conversation, so it gets validated separately and can
        // report why it was refused.
        type: editingAnchorId ? 'chat.edit-send' : 'chat.send',
        sessionId: targetSessionId,
        ...(clientMessageId ? { clientMessageId } : {}),
        ...(editingAnchorId ? { anchorId: editingAnchorId } : {}),
        content: messageContent,
        options: {
          ...sendOptions,
          ...nativeSendOptions,
          attachments: uploadedAttachments,
          ...(stopBackgroundWork ? { stopBackgroundWork: true } : {}),
        },
      };
      // An edit has already rewound the conversation when it is refused, so
      // only a plain send can be resent as it was.
      if (clientMessageId && !editingAnchorId) {
        lastSentTurnsRef.current.set(targetSessionId, sentTurn);
      }
      sendMessage(sentTurn);
      // Only this send's edit: an edit begun in another chat during the upload stays.
      setEditingAnchorId((current) => (current === editingAnchorId ? null : current));

      // Recorded under the (possibly just-allocated) session id, so the first
      // message of a new chat lands in the history of the session the user is
      // navigated to. Queued drafts were recorded when they were queued; the
      // consecutive-duplicate check keeps this second call a no-op.
      recordSentMessage(currentInput, targetSessionId);
      // Attachments are not kept per chat, so only the ones just sent go.
      setAttachedFiles((files) => files.filter((file) => !currentAttachments.includes(file)));
      // A brand-new chat moves from its project scope to its allocated session id meanwhile.
      const stillOpen = draftScopeRef.current === submittedScope || draftScopeRef.current === targetSessionId;
      if (!stillOpen) {
        // The chat left keeps text the user went back and edited during the upload.
        if (submittedScope && !disableDraftPersistence && drafts.readDraftText(submittedScope) === currentInput) {
          drafts.writeDraftText(submittedScope, '');
        }
        return;
      }
      if (submittedScope && !disableDraftPersistence) {
        drafts.writeDraftText(submittedScope, '');
      }
      setInput('');
      inputValueRef.current = '';
      if (trimmedQuote) {
        onClearQuotedSnippet?.();
      }
      resetCommandMenuState();
      setAttachmentRejections([]);
      setIsTextareaExpanded(false);

      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto';
      }

      if (draftScopeRef.current && !disableDraftPersistence) {
        drafts.writeDraftText(draftScopeRef.current, '');
      }
      } finally {
        if (nativeCommandScope) nativeCommandsInFlightRef.current.delete(nativeCommandScope);
        if (queueUploadScope) queueUploadsRef.current.delete(queueUploadScope);
      }
    },
    [
      drafts,
      api,
      selectedSession,
      askBeforeSendingOverBackgroundWork,
      askSideQuestionAndClear,
      attachedFiles,
      buildSendOptions,
      currentSessionId,
      disableDraftPersistence,
      editingAnchorId,
      executeCommand,
      hasActiveSwarm,
      isLoading,
      onClearQuotedSnippet,
      onOpenSwarmBoard,
      onSessionProcessing,
      onSessionEstablished,
      prepareNewSessionProject,
      provider,
      permissionMode,
      quotedSnippet,
      selectPermissionMode,
      resolvePermissionModeForProvider,
      queueMessage,
      recordSentMessage,
      resetCommandMenuState,
      scrollToBottom,
      selectedProject,
      sendMessage,
      sessionKey,
      setInput,
      addMessage,
      setIsUserScrolledUp,
      slashCommands,
      steerMessage,
      steerIntoRunningTurn,
      supportsSendingOverBackgroundWork,
      supportsSteering,
      t,
    ],
  );

  const handleSteerQueued = useCallback(async (messageId?: string) => {
    const scope = sessionKey;
    const saved = scope ? drafts.readQueuedMessages(scope).find((message, index) => messageId ? message.id === messageId : index === 0) : null;
    const draft = queuedDrafts.find(candidate => matchesQueuedDraft(candidate, saved ?? null));
    if (!scope || !isLoading || !steerMessage || editingAnchorId
      || steeringInFlightRef.current || queuedDraftSessionRef.current !== scope
      || !saved || saved.steerHold || !draft || draft.steerHold) return;

    steeringInFlightRef.current = scope;
    setSteeringState({ scope, message: saved, pending: true, error: null });
    try {
      // Send first persists the queue and uploads its files. Wait for that save,
      // then promote the exact receipt; never read or re-upload the new textarea draft.
      await drafts.flushChatDraft(scope);
      await steerMessage(scope, saved.content, saved.attachments ?? saved.images ?? [], saved);
      drafts.forgetQueuedMessage(scope, saved);
      if (sessionKeyRef.current === scope) {
        setQueuedDrafts(current => current.filter(candidate => !matchesQueuedDraft(candidate, saved)));
        setIsUserScrolledUp(false);
        scrollToBottom();
      }
      // No optimistic echo or new-run activity: the accepted
      // prompt arrives through the existing run's sequenced websocket stream.
      setSteeringState({ scope, message: saved, pending: false, error: null });
    } catch (error) {
      // A lost acknowledgement is not permission to send again. Mark only the
      // local receipt for review; the server restores/holds it atomically on failure.
      if (error && typeof error === 'object' && 'queueHeld' in error && error.queueHeld === true) {
        drafts.holdQueuedMessage(scope, saved);
        if (sessionKeyRef.current === scope) {
          setQueuedDrafts(current => current.map(candidate => matchesQueuedDraft(candidate, saved)
            ? { ...candidate, steerHold: 'unconfirmed' } : candidate));
        }
      }
      setSteeringState({
        scope, message: saved, pending: false, error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      steeringInFlightRef.current = null;
      // Reconcile another device's edit or the dispatcher's claim without ever
      // writing a stale React snapshot back into the queue.
      void drafts.hydrate();
    }
  }, [
    drafts,
    editingAnchorId, isLoading, queuedDrafts,
    scrollToBottom, sessionKey, setIsUserScrolledUp, steerMessage,
  ]);

  // A message sent while a Claude turn runs joins that turn, as in Claude
  // Desktop: it is queued first, so nothing is lost, then appended like
  // 立即追加 once the run takes queued messages, one at a time and in order.
  // Claude Code reads it at its next tool boundary. One the turn did not take
  // stays queued and is sent after the turn, like any other.
  useEffect(() => {
    const joining = joiningTurnIdsRef.current;
    if (!isLoading) {
      joining.clear();
      return;
    }
    if (joining.size === 0 || !sessionKey || !canSteerQueued || editingAnchorId || steeringInFlightRef.current) {
      return;
    }
    const nextId = drafts.readQueuedMessages(sessionKey).find((message) => message.id && joining.has(message.id))?.id;
    if (!nextId) {
      return;
    }
    joining.delete(nextId);
    void handleSteerQueued(nextId);
  }, [drafts, canSteerQueued, editingAnchorId, handleSteerQueued, isLoading, sessionKey, steeringState]);

  // Another session's composer does not carry this one's messages into its turn.
  useEffect(() => () => joiningTurnIdsRef.current.clear(), [sessionKey]);

  // Chat scopes with a submit still awaiting its upload or, for a brand-new
  // chat, its session id. The composer does not change until that returns (the
  // text stays, send stays enabled), so on a slow server the user submits
  // again — and each extra submit of a new chat allocated its own session and
  // sent it the same first message.
  const submittingScopesRef = useRef(new Set<string>());

  const handleSubmit = useCallback(
    async (
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: QueuedDraft,
      submitOptions?: SubmitOptions,
    ) => {
      const scope = draftScopeRef.current ?? '';
      if (submittingScopesRef.current.has(scope)) {
        // Still cancel the event: an ignored form submit must not reload the page.
        event.preventDefault();
        return;
      }
      submittingScopesRef.current.add(scope);
      try {
        await submitMessage(event, queuedSubmission, submitOptions);
      } finally {
        submittingScopesRef.current.delete(scope);
      }
    },
    [submitMessage],
  );

  // The send menu's entry point: side question never becomes a turn, so it never goes
  // through `submitMessage`; Queue and Send anyway answer the background-work
  // question the menu already asked, so the dialog never opens for them; Steer
  // goes through the submit like Queue does (same upload and validation) and
  // only diverges once the message is ready to leave the composer.
  const handleSendMenuChoice = useCallback(
    async (choice: 'queue' | 'steer' | 'sideQuestion' | 'send'): Promise<void> => {
      if (choice === 'sideQuestion') {
        askSideQuestionAndClear(sessionKey, inputValueRef.current);
        return;
      }
      if (choice === 'steer') {
        await handleSubmit(createFakeSubmitEvent(), undefined, { steerIntoTurn: true });
        return;
      }
      await handleSubmit(createFakeSubmitEvent(), undefined, { presetBackgroundChoice: choice, queueUntilTurnEnds: choice === 'queue' });
    },
    [askSideQuestionAndClear, handleSubmit, sessionKey],
  );

  useEffect(() => {
    handleSubmitRef.current = handleSubmit;
  }, [handleSubmit]);

  // The tools menu's way to keep a message for after the running Claude turn.
  const handleQueueUntilTurnEnds = useCallback(() => {
    void handleSubmit(createFakeSubmitEvent(), undefined, { queueUntilTurnEnds: true });
  }, [handleSubmit]);

  // The VPS dispatcher owns sending. While the card is visible, periodically
  // reconcile the server receipt so the UI notices claims and held/remote edits.
  useEffect(() => {
    if (!sessionKey || !queuedDraft) {
      return;
    }
    const timer = setInterval(() => void drafts.hydrate(), 5_000);
    // A hidden tab's timers are throttled (to about once a minute after a few
    // minutes), so its cards can be far behind; catch up as soon as it is shown.
    const reconcileWhenShown = () => {
      if (document.visibilityState === 'visible') {
        void drafts.hydrate();
      }
    };
    document.addEventListener('visibilitychange', reconcileWhenShown);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', reconcileWhenShown);
    };
  }, [drafts, queuedDraft, sessionKey]);

  // Editing or deleting a card takes that message off the server's queue at
  // once, before the dispatcher's next poll can send it.
  const editQueuedDraft = useCallback((messageId?: string) => {
    const draft = queuedDrafts.find((candidate, index) => messageId ? candidate.id === messageId : index === 0);
    if (!draft || !sessionKey || queuedDraftSessionRef.current !== sessionKey
      || steeringInFlightRef.current === sessionKey) {
      return;
    }
    drafts.clearQueuedMessage(sessionKey, storedQueuedDraft(draft));
    setSteeringState(null);
    setQueuedDrafts(current => current.filter(candidate => candidate !== draft));
    setInput(draft.content);
    inputValueRef.current = draft.content;
    setAttachedFiles(draft.attachments);
    textareaRef.current?.focus();
  }, [drafts, queuedDrafts, sessionKey, setInput]);

  const deleteQueuedDraft = useCallback((messageId?: string) => {
    if (!sessionKey || steeringInFlightRef.current === sessionKey) return;
    const draft = queuedDrafts.find((candidate, index) => messageId ? candidate.id === messageId : index === 0);
    if (!draft) return;
    drafts.clearQueuedMessage(sessionKey, storedQueuedDraft(draft));
    setSteeringState(null);
    setQueuedDrafts(current => current.filter(candidate => candidate !== draft));
  }, [drafts, queuedDrafts, sessionKey]);

  // A voice transcript either fills the input (to edit before sending) or, when the
  // user tapped "stop and send", is submitted straight away. Mirror the value into
  // inputValueRef synchronously so handleSubmit reads the new text, not the stale state.
  const handleVoiceTranscript = useCallback((text: string, send?: boolean) => {
    const base = inputValueRef.current.trim();
    const prefix = base ? `${base} ` : '';
    const next = `${prefix}${text}`;
    setInput(next);
    inputValueRef.current = next;
    if (send) handleSubmitRef.current?.(createFakeSubmitEvent());
    return { prefix, transcript: text, draft: next };
  }, [setInput]);

  // React's functional update is the final compare-and-set: a pending local
  // edit or a hydrated draft wins even if a network callback saw older props.
  const replaceComposerDraft = useCallback((expected: string, replacement: string) => {
    const scope = draftScope;
    if (draftScopeRef.current !== scope) return;
    setInputState((previous) => previous.scope === scope && previous.value === expected &&
      draftScopeRef.current === scope ? { scope, value: replacement } : previous);
  }, [draftScope]);

  // A committed rewrite/undo must reach the submit reader before the next
  // keyboard event, without sending anything from the rewrite callback itself.
  useLayoutEffect(() => {
    inputValueRef.current = input;
  }, [input]);

  // Swap in the open scope's draft, and pick up one that arrives from another
  // device with the hydrated drafts.
  useEffect(() => {
    if (!draftScope || disableDraftPersistence) {
      return;
    }

    // Queue changes/other sessions also notify this store. They must not replace
    // freshly typed React text whose own persistence effect has not run yet.
    let lastSavedInput: string | undefined;
    const restoreDraft = () => {
      const savedInput = drafts.readDraftText(draftScope);
      if (savedInput === lastSavedInput) return;
      lastSavedInput = savedInput;
      setInputState((previous) => {
        if (previous.scope === draftScope && previous.value === savedInput) {
          return previous;
        }
        inputValueRef.current = savedInput;
        return { scope: draftScope, value: savedInput };
      });
    };

    restoreDraft();
    return drafts.subscribe(restoreDraft);
  }, [drafts, disableDraftPersistence, draftScope]);

  // Only persist text that was typed for the scope it is about to be written
  // to; see the inputState declaration for why the scope travels with the text.
  useEffect(() => {
    if (!draftScope || disableDraftPersistence || inputState.scope !== draftScope) {
      return;
    }
    drafts.writeDraftText(draftScope, inputState.value);
  }, [drafts, disableDraftPersistence, inputState, draftScope]);

  // Restoring, hydrating and accepting are read-only queue operations. Persisting
  // from an effect would resurrect a consumed queue or erase another device's edit.
  // Switching sessions swaps in that session's queued messages. Browser File
  // objects are local to the mounted composer, while their already-uploaded
  // descriptors restore from storage and remain sendable.
  useEffect(() => {
    let switched = queuedDraftSessionRef.current !== sessionKey;
    queuedDraftSessionRef.current = sessionKey;
    if (!sessionKey) {
      setQueuedDrafts([]);
      return;
    }
    const restoreQueue = () => {
      if (steeringInFlightRef.current === sessionKey) return;
      const saved = drafts.readQueuedMessages(sessionKey);
      const retainFiles = !switched;
      switched = false;
      setQueuedDrafts(current => {
        const restored = restoreQueuedDrafts(drafts, sessionKey);
        return restored.map((draft, index) => {
          const existing = retainFiles ? current.find(candidate => matchesQueuedDraft(candidate, saved[index])) : undefined;
          return existing ? { ...existing, steerHold: draft.steerHold } : draft;
        });
      });
    };
    restoreQueue();
    return drafts.subscribe(restoreQueue);
  }, [drafts, sessionKey]);

  useEffect(() => {
    if (!textareaRef.current) {
      return;
    }
    if (lastAutosizedInputRef.current === input) {
      return;
    }
    // Re-run for restored drafts and programmatic input changes. User typing is
    // already resized in onInput, so this avoids doing the same forced layout twice.
    resizeTextarea(textareaRef.current);
  }, [input, resizeTextarea]);

  useEffect(() => {
    if (!textareaRef.current || input.trim()) {
      return;
    }
    textareaRef.current.style.height = 'auto';
    setIsTextareaExpanded(false);
  }, [input]);

  const handleInputChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      const newValue = event.target.value;
      const cursorPos = event.target.selectionStart;

      setInput(newValue);
      inputValueRef.current = newValue;
      setCursorPosition(cursorPos);

      if (!newValue.trim()) {
        event.target.style.height = 'auto';
        setIsTextareaExpanded(false);
        resetCommandMenuState();
        return;
      }

      handleCommandInputChange(newValue, cursorPos);
    },
    [handleCommandInputChange, resetCommandMenuState, setCursorPosition],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (isComposerModeShortcut(event)) {
        event.preventDefault();
        if (!event.repeat) cyclePermissionMode();
        return;
      }
      // Modified Tab belongs to browser/focus navigation, not menus or permissions.
      if (event.key === 'Tab' && (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey)) return;
      if (event.key === 'Enter') {
        const endedJustNow =
          performance.now() - lastCompositionEndAtRef.current < SAFARI_IME_RACE_WINDOW_MS;
        if (event.nativeEvent.isComposing || isComposingRef.current || endedJustNow) {
          return;
        }

        // Option/Alt+Enter asks a side question in every state (loading,
        // background, idle) and even with the command menu or file-mention
        // dropdown open, so this has to run ahead of
        // `handleCommandMenuKeyDown`/`handleFileMentionsKeyDown` below: both
        // consume a plain Enter to select their highlighted entry and never
        // check altKey, so they would otherwise run the highlighted command
        // or mention instead of asking the side question.
        if (event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey && !(isLoading && provider === 'claude' && steerMessage)) {
          event.preventDefault();
          askSideQuestionAndClear(sessionKey, inputValueRef.current);
          return;
        }
      }

      if (handleCommandMenuKeyDown(event)) {
        return;
      }

      if (handleFileMentionsKeyDown(event)) {
        return;
      }

      // ArrowUp in an empty composer recalls sent messages. A bare Tab is left
      // to the slash menu and to accepting an inline completion; the permission
      // mode cycles on the composer mode shortcut above.
      if (handleHistoryKeyDown(event)) {
        return;
      }

      if (event.key === 'Enter') {
        const endedJustNow =
          performance.now() - lastCompositionEndAtRef.current < SAFARI_IME_RACE_WINDOW_MS;
        if (event.nativeEvent.isComposing || isComposingRef.current || endedJustNow) {
          return;
        }

        // Alt with the send key keeps the message for after the running turn.
        const submitOptions = event.altKey ? { queueUntilTurnEnds: true } : undefined;
        if ((event.ctrlKey || event.metaKey) && !event.shiftKey) {
          event.preventDefault();
          handleSubmit(event, undefined, submitOptions);
        } else if (!event.shiftKey && !event.ctrlKey && !event.metaKey && !sendByCtrlEnter && !isSoftKeyboardEnvironment()) {
          event.preventDefault();
          handleSubmit(event, undefined, submitOptions);
        }
      }
    },
    [
      askSideQuestionAndClear,
      cyclePermissionMode,
      handleCommandMenuKeyDown,
      handleFileMentionsKeyDown,
      handleHistoryKeyDown,
      handleSubmit,
      sendByCtrlEnter,
      sessionKey,
      provider,
      isLoading,
      steerMessage,
      showCommandMenu,
    ],
  );

  const handleTextareaClick = useCallback(
    (event: MouseEvent<HTMLTextAreaElement>) => {
      setCursorPosition(event.currentTarget.selectionStart);
    },
    [setCursorPosition],
  );

  const handleTextareaInput = useCallback(
    (event: FormEvent<HTMLTextAreaElement>) => {
      const target = event.currentTarget;
      resizeTextarea(target);
      setCursorPosition(target.selectionStart);
      syncInputOverlayScroll(target);
    },
    [resizeTextarea, setCursorPosition, syncInputOverlayScroll],
  );

  const handleClearInput = useCallback(() => {
    setInput('');
    inputValueRef.current = '';
    resetCommandMenuState();
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.focus();
    }
    setIsTextareaExpanded(false);
  }, [resetCommandMenuState]);

  const handleAbortSession = useCallback(() => {
    if (!canAbortSession) {
      return;
    }

    const targetSessionId = selectedSession?.id || currentSessionId || null;
    if (!targetSessionId) {
      console.warn('Abort requested but no session ID is available.');
      return;
    }

    // The backend resolves the provider from the session row, so no provider
    // field is needed here.
    sendMessage({
      type: 'chat.abort',
      sessionId: targetSessionId,
      ...(activeRunId ? { expectedRunId: activeRunId } : {}),
    });
  }, [activeRunId, canAbortSession, currentSessionId, selectedSession?.id, sendMessage]);

  const handleGrantToolPermission = useCallback(
    (suggestion: { entry: string; toolName: string }) => {
      if (!suggestion || provider !== 'claude') {
        return { success: false };
      }
      return grantClaudeToolPermission(preferences, suggestion.entry);
    },
    [preferences, provider],
  );

  const handlePermissionDecision = useCallback(
    (
      requestIds: string | string[],
      decision: { allow?: boolean; message?: string; rememberEntry?: string | null; updatedInput?: unknown },
    ) => {
      const ids = Array.isArray(requestIds) ? requestIds : [requestIds];
      const validIds = ids.filter(Boolean);
      if (validIds.length === 0) {
        return;
      }

      validIds.forEach((requestId) => {
        sendMessage({
          type: 'chat.permission-response',
          requestId,
          allow: Boolean(decision?.allow),
          updatedInput: decision?.updatedInput,
          message: decision?.message,
          rememberEntry: decision?.rememberEntry,
        });
      });

      setPendingPermissionRequests((previous) =>
        previous.filter((request) => !validIds.includes(request.requestId)),
      );
    },
    [sendMessage, setPendingPermissionRequests],
  );

  const [isInputFocused, setIsInputFocused] = useState(false);

  const handleInputFocusChange = useCallback(
    (focused: boolean) => {
      setIsInputFocused(focused);
    },
    [],
  );

  /** Loads an already-sent message back into the composer to be replaced. */
  const beginEditMessage = useCallback((message: ChatMessage) => {
    if (!message.transcriptAnchorId) return;
    setEditingAnchorId(message.transcriptAnchorId);
    setInput(message.content || '');
    inputValueRef.current = message.content || '';
    textareaRef.current?.focus();
  }, [setInput]);

  const cancelEditMessage = useCallback(() => {
    setEditingAnchorId(null);
    setInput('');
    inputValueRef.current = '';
  }, [setInput]);

  return {
    input,
    setInput,
    insertFollowupPrompt,
    composerFocusRequest,
    editingAnchorId,
    beginEditMessage,
    cancelEditMessage,
    textareaRef,
    inputHighlightRef,
    isTextareaExpanded,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    showFileDropdown,
    filteredFiles: filteredFiles as MentionableFile[],
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    attachedFiles,
    setAttachedFiles,
    attachmentRejections,
    dismissAttachmentRejections,
    getRootProps,
    getInputProps,
    isDragActive,
    openAttachmentPicker: open,
    handleSubmit,
    handleQueueUntilTurnEnds,
    handleSteerQueued,
    isSteering: steeringState?.scope === sessionKey && steeringState.pending,
    steeringMessageId: steeringState?.scope === sessionKey ? steeringState.message.id : undefined,
    steerError: steeringState?.scope === sessionKey && queuedDrafts.some(draft => matchesQueuedDraft(draft, steeringState.message))
      ? steeringState.error : null,
    handleSendMenuChoice,
    backgroundSendPrompt,
    resolveBackgroundSendPrompt,
    takeOverPrompt,
    askToTakeOverSession,
    askAfterBackgroundWorkRefusal,
    resolveTakeOverPrompt,
    queuedDraft,
    queuedDrafts,
    editQueuedDraft,
    deleteQueuedDraft,
    pendingSteers: visiblePendingSteers,
    handleSteerOutcome,
    handleVoiceTranscript,
    replaceVoiceDraft: replaceComposerDraft,
    replaceComposerDraft,
    handleInputChange,
    handleKeyDown,
    handlePaste,
    handleTextareaClick,
    handleTextareaInput,
    syncInputOverlayScroll,
    handleClearInput,
    handleAbortSession,
    handlePermissionDecision,
    handleGrantToolPermission,
    handleInputFocusChange,
    isInputFocused,
    commandModalPayload,
    closeCommandModal,
    showCostModal,
  };
}
