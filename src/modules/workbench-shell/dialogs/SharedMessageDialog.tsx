import { useEffect, useRef, useState } from 'react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import {
  DialogField,
  DialogFrame,
  DialogGroup,
  DialogHint,
  textareaClass,
} from '@/modules/workbench-shell/dialogs/DialogFrame';
import { useDialogTask } from '@/modules/workbench-shell/dialogs/useDialogTask';
import {
  activePreviewPorts,
  messageStatusText,
  previewHref,
  previewPortLabel,
  sharedMeta,
  sharedTitle,
} from '@/modules/workbench-shell/model/sharedModel';
import { errorMessage, useNowMs } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import { httpStatusOf, relativeTime } from '@/modules/workbench-shell/panels/project/projectTabHelpers';
import { useWorkbenchStore } from '@/modules/workbench-shell/store';
import type { WorkbenchSharedGrant } from '@/modules/workbench-shell/store';
import { Button } from '@/shared/ui';
import { copyTextToClipboard } from '@/shared/utils';

const MAX_MESSAGE = 32_000;
const LISTED_MESSAGES = 20;
const REVOKED = '对方已撤销或授权已过期';
const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  codex: 'Codex',
  claude: 'Claude',
  cursor: 'Cursor',
  gemini: 'Gemini',
  opencode: 'OpenCode',
  antigravity: 'Google Antigravity',
  copilot: 'GitHub Copilot',
};

type SentMessage = {
  id: string;
  text: string;
  status: string;
  error?: { message?: string } | null;
  createdAt: string;
};

/** The web pages of the owner's machine a grant also shares, each opening its port preview. */
function SharedPorts({ grant, now }: { grant: WorkbenchSharedGrant; now: number }) {
  const ports = activePreviewPorts(grant.previews, now);
  if (!ports.length) return null;
  return (
    <DialogGroup label="对方共享的网页">
      <p className="flex flex-wrap gap-x-3 gap-y-1">
        {ports.map((port) => (
          <a
            key={port}
            className="text-primary underline underline-offset-4"
            href={previewHref(grant.session.address, port) ?? undefined}
            target="_blank"
            rel="noopener"
          >
            {`localhost:${previewPortLabel(port)}`}
          </a>
        ))}
      </p>
    </DialogGroup>
  );
}

function SharedMessageForm({ grant, portalApi }: { grant: WorkbenchSharedGrant; portalApi: PortalApiClient }) {
  const { closeDialog, reloadShared } = useWorkbenchActions();
  const task = useDialogTask();
  const now = useNowMs();
  const textRef = useRef<HTMLTextAreaElement>(null);
  const { address, provider = '' } = grant.session;
  // The message being typed.
  const [text, setText] = useState('');
  // What was sent there, null until the Portal answers.
  const [sent, setSent] = useState<readonly SentMessage[] | null>(null);
  // Why that could not be read.
  const [listError, setListError] = useState('');
  // Counts what was sent from here; each time the list is read again.
  const [sends, setSends] = useState(0);
  // What the copy button says about the last press.
  const [copyLabel, setCopyLabel] = useState('复制 Codey 会话 ID');

  useEffect(() => {
    const request = new AbortController();
    portalApi.messages.list({ box: 'sent', session: address, limit: LISTED_MESSAGES }, request.signal).then((page) => {
      if (request.signal.aborted) return;
      setSent(Array.isArray(page?.items) ? page.items as SentMessage[] : []);
      setListError('');
    }).catch((cause: unknown) => {
      if (!request.signal.aborted) setListError(`读取失败：${errorMessage(cause)}`);
    });
    return () => request.abort();
  }, [address, portalApi, sends]);

  const send = async () => {
    const body = text.trim();
    if (!body) {
      task.setError('请填写消息');
      return;
    }
    await task.run(async () => {
      let message: Partial<SentMessage>;
      try {
        message = await portalApi.messages.send({ to: address, text: body });
      } catch (cause) {
        if (httpStatusOf(cause) !== 404) throw cause;
        // The grant was revoked or ran out since the list was read.
        void reloadShared();
        throw new Error(REVOKED);
      }
      setText('');
      if (message?.status === 'failed') throw new Error(`没有送达：${message.error?.message ?? '目标会话不可用'}`);
    });
    setSends((count) => count + 1);
  };

  return (
    <DialogFrame
      title={`给「${sharedTitle(grant)}」发消息`}
      onClose={closeDialog}
      onSubmit={() => void send()}
      error={task.error}
      focusRef={textRef}
      footer={(
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mr-auto"
            onClick={async () => setCopyLabel(await copyTextToClipboard(address) ? '已复制' : '复制失败，再点一次')}
          >
            {copyLabel}
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={closeDialog}>关闭</Button>
          <Button type="submit" size="sm" disabled={task.isBusy}>发送</Button>
        </>
      )}
    >
      <DialogHint>{[PROVIDER_NAMES[provider] ?? provider, sharedMeta(grant, now)].filter(Boolean).join(' · ')}</DialogHint>
      <DialogHint>
        你可以给这个会话发消息，但看不到它的内容。从这里发出的消息没有来源会话，对方的 agent 无法回复；要来回对话，复制 Codey 会话 ID，让你自己会话里的 agent 用 send_message 发给它，回复会回到那个会话。
      </DialogHint>
      <SharedPorts grant={grant} now={now} />
      <DialogField label="消息">
        <textarea
          ref={textRef}
          className={textareaClass}
          rows={5}
          maxLength={MAX_MESSAGE}
          placeholder="发给对方会话的 agent"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </DialogField>
      <DialogGroup label="已发送">
        {!sent && !listError && <DialogHint>正在读取…</DialogHint>}
        {listError && <DialogHint>{listError}</DialogHint>}
        {!listError && sent?.length === 0 && <DialogHint>还没有发过消息</DialogHint>}
        {!listError && Boolean(sent?.length) && (
          <ul className="space-y-2">
            {sent?.map((message) => (
              <li key={message.id} className="space-y-1.5 rounded-lg border border-border p-3">
                <div>
                  <strong className="mr-2">{messageStatusText(message)}</strong>
                  <span className="text-xs text-muted-foreground">{relativeTime(message.createdAt, now)}</span>
                </div>
                <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-mono text-xs">{message.text}</pre>
              </li>
            ))}
          </ul>
        )}
      </DialogGroup>
    </DialogFrame>
  );
}

type SharedMessageDialogProps = {
  grantId: string;
  portalApi: PortalApiClient;
};

/**
 * 给「…」发消息: sends to a session another user shared and shows what was sent
 * there. A message from the browser has no session of its own, so the other agent
 * cannot answer it; the hint says how to talk back and forth.
 */
export function SharedMessageDialog({ grantId, portalApi }: SharedMessageDialogProps) {
  const { closeDialog } = useWorkbenchActions();
  const store = useWorkbenchStore();
  // The grant as it was when the dialog opened: a revoked one leaves the list, and the dialog has to say so.
  const [grant] = useState(() => store.getState().sharedWithMe.find((item) => item.id === grantId));
  if (grant) return <SharedMessageForm grant={grant} portalApi={portalApi} />;
  return (
    <DialogFrame
      title="给共享会话发消息"
      onClose={closeDialog}
      footer={<Button type="button" variant="outline" size="sm" onClick={closeDialog}>关闭</Button>}
    >
      <DialogHint>{REVOKED}</DialogHint>
    </DialogFrame>
  );
}
