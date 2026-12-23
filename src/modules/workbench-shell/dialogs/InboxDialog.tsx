import { useState } from 'react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { DialogFrame, DialogHint } from '@/modules/workbench-shell/dialogs/DialogFrame';
import { attachmentHref, parseSessionAddress } from '@/modules/workbench-shell/model/sharedModel';
import { useNowMs } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import { relativeTime } from '@/modules/workbench-shell/panels/project/projectTabHelpers';
import { useWorkbenchKey } from '@/modules/workbench-shell/store';
import type { WorkbenchInboxMessage } from '@/modules/workbench-shell/store';
import { Button } from '@/shared/ui';

type InboxCardProps = {
  message: WorkbenchInboxMessage;
  /** Gets why the message did not reach the agent, empty when it did. */
  onAnswered: (problem: string) => void;
};

function InboxCard({ message, onAnswered }: InboxCardProps) {
  const { closeDialog, openSession, respondToMessage } = useWorkbenchActions();
  const now = useNowMs();
  // Keeps the card's buttons off while the Portal answers; the card goes once the inbox is read again.
  const [isAnswering, setIsAnswering] = useState(false);
  const target = parseSessionAddress(message.to?.address);
  const expires = new Date(message.expiresAt ?? '').toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' });

  const respond = async (accept: boolean) => {
    setIsAnswering(true);
    try {
      onAnswered(await respondToMessage(message.id, accept));
    } finally {
      setIsAnswering(false);
    }
  };

  return (
    <li className="space-y-2 rounded-lg border border-border p-3">
      <div>
        <strong className="mr-2">{message.from?.user ?? '未知用户'}</strong>
        <span className="text-xs text-muted-foreground">
          {[
            `发往${message.to?.title ? `「${message.to.title}」` : '会话'}`,
            message.to?.machine,
            relativeTime(message.createdAt, now),
            message.expiresAt ? `${expires} 过期` : '',
          ].filter(Boolean).join(' · ')}
        </span>
      </div>
      {message.text && (
        <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-mono text-xs">{message.text}</pre>
      )}
      {Boolean(message.attachments?.length) && (
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
          <span className="text-muted-foreground">附件</span>
          {message.attachments?.map((attachment, index) => (
            <a
              key={attachment.file ?? index}
              className="break-all text-primary underline underline-offset-4"
              href={attachmentHref(message.to?.address, attachment) ?? undefined}
              target="_blank"
              rel="noopener"
            >
              {attachment.name}
            </a>
          ))}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {target && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="mr-auto"
            disabled={isAnswering}
            onClick={() => {
              closeDialog();
              openSession(target.nodeId, target.sessionId);
            }}
          >
            打开会话
          </Button>
        )}
        <Button type="button" variant="outline" size="sm" disabled={isAnswering} onClick={() => void respond(false)}>拒绝</Button>
        <Button type="button" size="sm" disabled={isAnswering} onClick={() => void respond(true)}>交给 agent</Button>
      </div>
    </li>
  );
}

/** 其他用户的消息: what waits for the user to pass on, in full. */
export function InboxDialog() {
  const { closeDialog } = useWorkbenchActions();
  const inbox = useWorkbenchKey('inbox');
  // Why the last message did not reach its agent.
  const [problem, setProblem] = useState('');

  return (
    <DialogFrame
      title="其他用户的消息"
      onClose={closeDialog}
      error={problem}
      footer={<Button type="button" variant="outline" size="sm" onClick={closeDialog}>关闭</Button>}
    >
      <DialogHint>
        这些消息来自你允许过的其他用户。交给 agent 后，这个会话会用它自己的模型和权限处理，对方的 agent 可以收到回复；拒绝后对方会看到已拒绝。
      </DialogHint>
      {inbox.length ? (
        <ul className="space-y-2">
          {inbox.map((message) => <InboxCard key={message.id} message={message} onAnswered={setProblem} />)}
        </ul>
      ) : <DialogHint>没有等待确认的消息</DialogHint>}
    </DialogFrame>
  );
}
