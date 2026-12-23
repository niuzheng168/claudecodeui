import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent, MouseEvent, TouchEvent } from 'react';

import { useComposerAttachments, useImeComposition, useInputHistory } from '@/modules/chat';
import type { VoiceDraftInsertion } from '@/shared/types';
import { deploymentStorageKey, isSoftKeyboardEnvironment } from '@/shared/utils';

const DRAFT_STORAGE_KEY = 'shared-session-draft';
const FALLBACK_LINE_HEIGHT_PX = 24;

/** The draft lives in this browser: the grant's page has its own base path, so each shared session has its own. */
function readDraft(): string {
  try {
    return localStorage.getItem(deploymentStorageKey(DRAFT_STORAGE_KEY)) ?? '';
  } catch {
    return '';
  }
}

function writeDraft(text: string): void {
  try {
    const key = deploymentStorageKey(DRAFT_STORAGE_KEY);
    if (text) localStorage.setItem(key, text);
    else localStorage.removeItem(key);
  } catch {
    // Without storage the draft lasts as long as the page.
  }
}

type UseSharedSessionComposerArgs = {
  /** What the arrow keys recall sent messages for. */
  sessionId: string;
  /** Ctrl/Cmd+Enter sends and Enter starts a new line, as the reader chose for their own chat. */
  sendByCtrlEnter: boolean;
  /** Sends one message; resolves true once the Portal accepted it, which clears what was sent. */
  onSend: (text: string, files: File[]) => Promise<boolean>;
};

/**
 * What the reader is writing to a shared session: its text, files and draft,
 * and the keys and buttons that send it. The chat's own composer state is not
 * used because it belongs to a session of the reader's machine, with that
 * machine's drafts, queue, commands and models.
 */
export function useSharedSessionComposer({ sessionId, sendByCtrlEnter, onSend }: UseSharedSessionComposerArgs) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const inputHighlightRef = useRef<HTMLDivElement>(null);
  // The message being written; kept when a send fails so nothing is lost.
  const [input, setInputState] = useState(readDraft);
  // What a send reads: a recalled or dictated text can be sent before the next render.
  const inputValueRef = useRef(input);
  // A send is in flight: the button waits and a second Enter does not send twice.
  const [isSending, setIsSending] = useState(false);
  const isSendingRef = useRef(false);
  // Whether the text has outgrown the resting box, which changes the box's shape.
  const [isTextareaExpanded, setIsTextareaExpanded] = useState(false);
  // Whether the box has focus, which the activity tab above it follows.
  const [isInputFocused, setIsInputFocused] = useState(false);
  const attachments = useComposerAttachments();
  const { attachedFiles, setAttachedFiles, dismissAttachmentRejections } = attachments;
  const { isImeEnter } = useImeComposition();

  const setInput = useCallback((value: string) => {
    inputValueRef.current = value;
    setInputState(value);
  }, []);

  useEffect(() => {
    writeDraft(input);
  }, [input]);

  // Grow the box with its content, whether typed, restored, recalled or dictated.
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    if (!input.trim()) {
      setIsTextareaExpanded(false);
      return;
    }
    textarea.style.height = `${textarea.scrollHeight}px`;
    const lineHeight = Number.parseInt(window.getComputedStyle(textarea).lineHeight, 10) || FALLBACK_LINE_HEIGHT_PX;
    setIsTextareaExpanded(textarea.scrollHeight > lineHeight * 2);
  }, [input]);

  const { recordSentMessage, handleHistoryKeyDown } = useInputHistory({ setInput, textareaRef, scope: sessionId });

  const send = useCallback(async () => {
    const text = inputValueRef.current.trim();
    if ((!text && attachedFiles.length === 0) || isSendingRef.current) return;
    isSendingRef.current = true;
    setIsSending(true);
    try {
      if (await onSend(text, attachedFiles)) {
        recordSentMessage(text);
        // Whatever was typed or attached while the send was in flight stays.
        if (inputValueRef.current.trim() === text) setInput('');
        setAttachedFiles((current) => current.filter((file) => !attachedFiles.includes(file)));
        dismissAttachmentRejections();
      }
    } finally {
      isSendingRef.current = false;
      setIsSending(false);
      textareaRef.current?.focus();
    }
  }, [attachedFiles, dismissAttachmentRejections, onSend, recordSentMessage, setAttachedFiles, setInput]);

  const handleSubmit = useCallback((
    event: FormEvent<HTMLFormElement> | MouseEvent<HTMLButtonElement> | TouchEvent<HTMLButtonElement>,
  ) => {
    event.preventDefault();
    void send();
  }, [send]);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter') {
      handleHistoryKeyDown(event);
      return;
    }
    if (isImeEnter(event) || event.shiftKey || event.altKey) return;
    if (event.ctrlKey || event.metaKey || (!sendByCtrlEnter && !isSoftKeyboardEnvironment())) {
      event.preventDefault();
      void send();
    }
  }, [handleHistoryKeyDown, isImeEnter, send, sendByCtrlEnter]);

  const handleVoiceTranscript = useCallback((text: string, sendNow?: boolean): VoiceDraftInsertion => {
    const base = inputValueRef.current.trim();
    const prefix = base ? `${base} ` : '';
    const draft = `${prefix}${text}`;
    setInput(draft);
    if (sendNow) void send();
    return { prefix, transcript: text, draft };
  }, [send, setInput]);

  /** Puts in a rewrite or a completion, unless the text it was made for has changed since. */
  const replaceDraft = useCallback((expected: string, replacement: string) => {
    if (inputValueRef.current === expected) setInput(replacement);
  }, [setInput]);

  const syncOverlayScroll = useCallback((target: HTMLTextAreaElement) => {
    if (!inputHighlightRef.current) return;
    inputHighlightRef.current.scrollTop = target.scrollTop;
    inputHighlightRef.current.scrollLeft = target.scrollLeft;
  }, []);

  const clearInput = useCallback(() => {
    setInput('');
    textareaRef.current?.focus();
  }, [setInput]);

  return {
    ...attachments,
    textareaRef,
    inputHighlightRef,
    input,
    setInput,
    isSending,
    isTextareaExpanded,
    isInputFocused,
    setIsInputFocused,
    handleSubmit,
    handleKeyDown,
    handleVoiceTranscript,
    replaceDraft,
    syncOverlayScroll,
    clearInput,
  };
}
