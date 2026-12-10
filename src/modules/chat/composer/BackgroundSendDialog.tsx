import { useTranslation } from 'react-i18next';

import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import type { BackgroundSendChoice, BackgroundSendPrompt } from '@/shared/types';

type BackgroundSendDialogProps = {
  prompt: BackgroundSendPrompt | null;
  /** False until the capability matrix has loaded, or for a provider it does not list; the side-question button is left out rather than offered and then refused. */
  supportsSideQuestions?: boolean;
  /** False only for an attachment-only composer: a side question cannot carry attachments, so an empty question would be refused silently. Defaults to true so existing callers, which only ever opened this dialog with typed text, keep working. */
  hasText?: boolean;
  onResolve: (choice: BackgroundSendChoice) => void;
};

/**
 * Rendered by chat's ChatComposer when a message would stop the background
 * work of a session whose turn has ended: before sending, when the send cannot
 * leave the work running (an edit, work another process runs, a node without
 * supportsSendingOverBackgroundWork), so the choices are to send anyway, queue
 * the message until the work finishes, or cancel; and after the node refused
 * a send that needs a new Claude Code process (`prompt.refused`), when the
 * message is already on screen as sent and only sending anyway or cancelling
 * is left.
 *
 * Cancel comes first in the DOM so Dialog's open-focus lands on it: an Enter
 * pressed right after the send that opened the prompt (a double Enter, a key
 * repeat) cancels instead of stopping the work. Esc and a click outside also
 * cancel. Sending anyway takes a deliberate click or Tab.
 */
export default function BackgroundSendDialog({ prompt, supportsSideQuestions = false, hasText = true, onResolve }: BackgroundSendDialogProps) {
  const { t } = useTranslation('chat');

  return (
    <Dialog
      open={prompt !== null}
      onOpenChange={(open) => {
        if (!open) {
          onResolve('cancel');
        }
      }}
    >
      <DialogContent aria-describedby="background-send-dialog-description" className="p-5">
        <DialogTitle className="not-sr-only text-base font-semibold text-foreground">
          {t('claudeStatus.backgroundTask.prompt.title', {
            defaultValue: 'This session still has background work running',
          })}
        </DialogTitle>

        {prompt && prompt.work.length > 0 && (
          <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-foreground/90">
            {prompt.work.map((item, index) => (
              <li key={`${index}-${item}`} className="break-words">{item}</li>
            ))}
          </ul>
        )}

        <p id="background-send-dialog-description" className="mt-3 text-sm text-muted-foreground">
          {prompt?.refused
            ? t('claudeStatus.backgroundTask.prompt.descriptionNewProcess', {
              defaultValue: 'This message needs a new Claude Code process, because it uses a different model, effort, permission mode or tools than the process running that work. Starting one stops the work; anything it has not reported yet is lost. Your message was not sent.',
            })
            : t('claudeStatus.backgroundTask.prompt.description', {
              defaultValue: 'A new message starts a new turn, which stops that work; anything it has not reported yet is lost. Queue the message to send it when the work finishes.',
            })}
        </p>

        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => onResolve('cancel')}>
            {t('claudeStatus.backgroundTask.prompt.cancel', { defaultValue: 'Cancel' })}
          </Button>
          {!prompt?.refused && (
            <Button type="button" variant="default" onClick={() => onResolve('queue')}>
              {t('claudeStatus.backgroundTask.prompt.queue', { defaultValue: 'Queue' })}
            </Button>
          )}
          {supportsSideQuestions && hasText && !prompt?.refused && (
            <Button type="button" variant="outline" onClick={() => onResolve('sideQuestion')}>
              {t('claudeStatus.backgroundTask.prompt.sideQuestion', { defaultValue: 'Side question' })}
            </Button>
          )}
          <Button type="button" variant="destructive" onClick={() => onResolve('send')}>
            {t('claudeStatus.backgroundTask.prompt.sendAnyway', { defaultValue: 'Send anyway' })}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
