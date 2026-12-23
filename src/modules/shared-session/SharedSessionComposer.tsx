import { useTranslation } from 'react-i18next';

import { ChatComposer } from '@/modules/chat';
import type { ChatMessage, LLMProvider, PendingPermissionRequest, SessionActivity } from '@/shared/types';
import { useSharedSessionComposer } from '@/modules/shared-session/hooks/useSharedSessionComposer';

/** What the chat's composer shows for a session of the reader's own, and never here. */
const NOTHING: never[] = [];
const doNothing = () => {};
const noProps = () => ({});
const plainText = (text: string) => text;

type SharedSessionComposerProps = {
  sessionId: string;
  ownerName: string;
  provider: LLMProvider;
  /** Whether files can be sent along; not through a Portal from before it took them. */
  takesAttachments: boolean;
  sendByCtrlEnter: boolean;
  /** Sends one message; resolves true once the Portal accepted it. */
  onSend: (text: string, files: File[]) => Promise<boolean>;
  activity: SessionActivity | null;
  /** The turn on screen is the reader's own, so Stop is theirs. */
  canStop: boolean;
  onStop: () => void;
  permissionRequests: PendingPermissionRequest[];
  onPermissionDecision: (
    requestIds: string | string[],
    decision: { allow?: boolean; message?: string; rememberEntry?: string | null; updatedInput?: unknown },
  ) => void;
  /** The conversation, which a dictated text's rewrite and the completion refer to. */
  chatMessages: ChatMessage[];
  tokenUsage: Record<string, unknown> | null;
};

/**
 * The shared-session page's composer: the chat's own, with files, voice input,
 * rewriting and completion. What the owner decides for their session is left
 * out — model and effort, permission mode, commands and files of their
 * machine, and what runs later. A message goes to the session through the
 * Portal, and waits its turn there while another one runs.
 */
export default function SharedSessionComposer({
  sessionId,
  ownerName,
  provider,
  takesAttachments,
  sendByCtrlEnter,
  onSend,
  activity,
  canStop,
  onStop,
  permissionRequests,
  onPermissionDecision,
  chatMessages,
  tokenUsage,
}: SharedSessionComposerProps) {
  const { t } = useTranslation('chat');
  const composer = useSharedSessionComposer({ sessionId, sendByCtrlEnter, onSend });

  return (
    <ChatComposer
      pendingPermissionRequests={permissionRequests}
      handlePermissionDecision={onPermissionDecision}
      activity={activity}
      // Someone else's turn leaves the send button as it is: there is nothing for the reader to stop, and a message waits its turn at the session.
      isLoading={canStop}
      onAbortSession={onStop}
      canAbortSession={canStop}
      permissionMode="default"
      availablePermissionModes={NOTHING}
      onSelectPermissionMode={doNothing}
      providerLabel={t(`messageTypes.${provider}`, { defaultValue: provider === 'antigravity' ? 'Google Antigravity' : provider })}
      effort=""
      availableEffortOptions={NOTHING}
      onSelectEffort={doNothing}
      model=""
      availableModelOptions={NOTHING}
      onSelectModel={doNothing}
      modelsLoading={false}
      tokenBudget={tokenUsage}
      slashCommandsCount={0}
      hasInput={Boolean(composer.input.trim())}
      onClearInput={composer.clearInput}
      onSubmit={composer.handleSubmit}
      isSending={composer.isSending}
      isDragActive={takesAttachments && composer.isDragActive}
      queuedDraft={null}
      isEditingSentMessage={false}
      onCancelEditMessage={doNothing}
      scheduledMessages={NOTHING}
      onCancelScheduledMessage={doNothing}
      onEditQueuedDraft={doNothing}
      onDeleteQueuedDraft={doNothing}
      attachedFiles={composer.attachedFiles}
      onRemoveAttachment={(index) => composer.setAttachedFiles((files) => files.filter((_, position) => position !== index))}
      attachmentRejections={composer.attachmentRejections}
      onDismissAttachmentRejections={composer.dismissAttachmentRejections}
      showFileDropdown={false}
      filteredFiles={NOTHING}
      selectedFileIndex={-1}
      onSelectFile={doNothing}
      filteredCommands={NOTHING}
      selectedCommandIndex={-1}
      onCommandSelect={doNothing}
      onCloseCommandMenu={doNothing}
      isCommandMenuOpen={false}
      frequentCommands={NOTHING}
      getRootProps={takesAttachments ? composer.getRootProps as (...args: unknown[]) => Record<string, unknown> : noProps}
      getInputProps={takesAttachments ? composer.getInputProps as (...args: unknown[]) => Record<string, unknown> : undefined}
      openAttachmentPicker={takesAttachments ? composer.openAttachmentPicker : undefined}
      inputHighlightRef={composer.inputHighlightRef}
      renderInputWithMentions={plainText}
      textareaRef={composer.textareaRef}
      input={composer.input}
      onVoiceTranscript={composer.handleVoiceTranscript}
      onReplaceVoiceDraft={composer.replaceDraft}
      onReplaceComposerDraft={composer.replaceDraft}
      completionContextKey={sessionId}
      completionHistory={chatMessages}
      voiceHistory={chatMessages}
      voiceContextKey={sessionId}
      offersVoiceWithoutSetting
      onInputChange={(event) => composer.setInput(event.target.value)}
      onTextareaClick={doNothing}
      onTextareaKeyDown={composer.handleKeyDown}
      onTextareaPaste={takesAttachments ? composer.handlePaste : doNothing}
      onTextareaScrollSync={composer.syncOverlayScroll}
      onTextareaInput={(event) => composer.syncOverlayScroll(event.currentTarget)}
      isInputFocused={composer.isInputFocused}
      onInputFocusChange={composer.setIsInputFocused}
      placeholder={t('sharedSession.composer.placeholder', {
        owner: ownerName,
        defaultValue: "Message {{owner}}'s agent…",
      })}
      isTextareaExpanded={composer.isTextareaExpanded}
      sendByCtrlEnter={sendByCtrlEnter}
    />
  );
}
