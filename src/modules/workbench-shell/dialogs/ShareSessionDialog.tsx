import { useEffect, useRef, useState } from 'react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import type { SharedGrantPayload } from '@/modules/workbench-shell/api/portalApi';
import {
  DialogField,
  DialogFrame,
  DialogGroup,
  DialogHint,
  DialogWarning,
  selectClass,
} from '@/modules/workbench-shell/dialogs/DialogFrame';
import { SharedPortsEditor } from '@/modules/workbench-shell/dialogs/SharedPortsEditor';
import {
  DEFAULT_PORTS_DURATION,
  PORTS_PLACEHOLDER,
  readSharedPorts,
} from '@/modules/workbench-shell/dialogs/sharedPorts';
import { useSessionInfos } from '@/modules/workbench-shell/dialogs/sessionInfo';
import { useDialogTask } from '@/modules/workbench-shell/dialogs/useDialogTask';
import { PREVIEW_DURATIONS, grantDescription, sessionAddress } from '@/modules/workbench-shell/model/sharedModel';
import { sessionKey } from '@/modules/workbench-shell/model/workbenchModel';
import { errorMessage, useNowMs } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import type { WorkbenchSharedGrant } from '@/modules/workbench-shell/store';
import { Button, Input } from '@/shared/ui';

const DAY_MS = 86_400_000;
const GRANT_DURATIONS: ReadonlyArray<readonly [label: string, days: number | null]> = [
  ['1 天', 1], ['7 天', 7], ['30 天', 30], ['90 天', 90], ['不过期', null],
];
const DEFAULT_GRANT_DURATION = 1;

type ShareSessionDialogProps = {
  nodeId: string;
  sessionId: string;
  title?: string;
};

/**
 * 共享给其他用户: lets another Codey user message this session, or also read and
 * chat in it (docs/codey-api-v1.md §7, docs/codey-shared-sessions.md), and lists who may.
 */
export function ShareSessionDialog({ nodeId, sessionId, title }: ShareSessionDialogProps) {
  const { closeDialog, readSessionGrants, revokeGrant, setGrantPreviews, shareSession } = useWorkbenchActions();
  const [session] = useSessionInfos([sessionKey(nodeId, sessionId)]);
  const task = useDialogTask();
  const now = useNowMs();
  const userRef = useRef<HTMLInputElement>(null);
  const address = sessionAddress(nodeId, sessionId);
  // Who it is shared with, null until the Portal answers.
  const [grants, setGrants] = useState<readonly WorkbenchSharedGrant[] | null>(null);
  // Why that could not be read.
  const [listError, setListError] = useState('');
  // Counts the changes made here; each reads the list again.
  const [changes, setChanges] = useState(0);
  // The grant whose web ports are being changed in the list.
  const [editingId, setEditingId] = useState('');
  // The next grant, as the form has it; the durations are indexes in their lists.
  const [user, setUser] = useState('');
  const [access, setAccess] = useState<SharedGrantPayload['access']>('message');
  const [mode, setMode] = useState<SharedGrantPayload['mode']>('confirm');
  const [approvals, setApprovals] = useState<SharedGrantPayload['approvals']>('owner');
  const [duration, setDuration] = useState(DEFAULT_GRANT_DURATION);
  const [ports, setPorts] = useState('');
  const [portsDuration, setPortsDuration] = useState(DEFAULT_PORTS_DURATION);
  const isSharingPorts = Boolean(ports.trim());

  useEffect(() => {
    let isCurrent = true;
    readSessionGrants(address).then((items) => {
      if (!isCurrent) return;
      setGrants(items);
      setListError('');
    }).catch((cause: unknown) => {
      if (isCurrent) setListError(`读取失败：${errorMessage(cause)}`);
    });
    return () => {
      isCurrent = false;
    };
  }, [address, changes, readSessionGrants]);

  const changeAccess = (value: SharedGrantPayload['access']) => {
    setAccess(value);
    if (value !== 'chat') setApprovals('owner');
  };

  const revoke = async (grantId: string) => {
    if (await task.run(() => revokeGrant(grantId))) setChanges((count) => count + 1);
  };

  const savePorts = async (grant: WorkbenchSharedGrant, text: string, portsFor: number) => {
    const isSaved = await task.run(async () => {
      await setGrantPreviews(grant.id, readSharedPorts(text, portsFor, grant.expiresAt));
    });
    if (!isSaved) return;
    setEditingId('');
    setChanges((count) => count + 1);
  };

  const share = async () => {
    const name = user.trim().toLowerCase();
    if (!name) {
      task.setError('请填写对方的用户名');
      return;
    }
    if (mode === 'auto' && !window.confirm(`允许 ${name} 的消息不经确认直接交给这个会话的 agent？`)) return;
    if (approvals === 'user' && !window.confirm(`允许 ${name} 批准他发起的那一轮里的命令和文件修改？`)) return;
    const isShared = await task.run(async () => {
      const [, days] = GRANT_DURATIONS[duration];
      const expiresAt = days === null ? null : new Date(Date.now() + days * DAY_MS).toISOString();
      const previews = readSharedPorts(ports, portsDuration, expiresAt);
      await shareSession({ session: address, user: name, mode, access, approvals, expiresAt, previews });
    });
    if (!isShared) return;
    setUser('');
    setPorts('');
    setChanges((count) => count + 1);
  };

  return (
    <DialogFrame
      title="共享给其他用户"
      onClose={closeDialog}
      onSubmit={() => void share()}
      error={task.error}
      focusRef={userRef}
      footer={(
        <>
          <Button type="button" variant="outline" size="sm" onClick={closeDialog}>关闭</Button>
          <Button type="submit" size="sm" disabled={task.isBusy}>允许</Button>
        </>
      )}
    >
      <DialogHint>{`${title || session.title} · ${session.machine}`}</DialogHint>
      <DialogGroup label="已共享">
        {!grants && !listError && <DialogHint>正在读取…</DialogHint>}
        {listError && <DialogHint>{listError}</DialogHint>}
        {!listError && grants?.length === 0 && <DialogHint>还没有允许其他用户</DialogHint>}
        {!listError && Boolean(grants?.length) && (
          <ul className="divide-y divide-border rounded-md border border-border">
            {grants?.map((grant) => (
              <li key={grant.id} className="space-y-2 px-3 py-2">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="min-w-0 flex-1 basis-60 break-words">{grantDescription(grant, now)}</span>
                  <div className="ml-auto flex gap-3">
                    <Button
                      type="button"
                      variant="link"
                      size="sm"
                      className="h-7 px-0 text-xs"
                      onClick={() => setEditingId((id) => (id === grant.id ? '' : grant.id))}
                    >
                      网页端口…
                    </Button>
                    <Button
                      type="button"
                      variant="link"
                      size="sm"
                      className="h-7 px-0 text-xs text-destructive"
                      disabled={task.isBusy}
                      onClick={() => void revoke(grant.id)}
                    >
                      撤销
                    </Button>
                  </div>
                </div>
                {editingId === grant.id && (
                  <SharedPortsEditor
                    grant={grant}
                    isBusy={task.isBusy}
                    onSave={(text, portsFor) => void savePorts(grant, text, portsFor)}
                    onCancel={() => setEditingId('')}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
      </DialogGroup>
      <DialogField label="用户名">
        <Input
          ref={userRef}
          type="text"
          maxLength={32}
          autoComplete="off"
          autoCapitalize="none"
          placeholder="对方的 Codey 用户名"
          value={user}
          onChange={(event) => setUser(event.target.value)}
        />
      </DialogField>
      <DialogField label="对方可以">
        <select className={selectClass} value={access} onChange={(event) => changeAccess(event.target.value as typeof access)}>
          <option value="message">只发消息，看不到会话内容</option>
          <option value="chat">看历史并对话</option>
        </select>
      </DialogField>
      <DialogField label="收到消息时">
        <select className={selectClass} value={mode} onChange={(event) => setMode(event.target.value as typeof mode)}>
          <option value="confirm">需要我确认（推荐）</option>
          <option value="auto">自动交给 agent</option>
        </select>
      </DialogField>
      {access === 'chat' && (
        <DialogField label="工具调用批准">
          <select className={selectClass} value={approvals} onChange={(event) => setApprovals(event.target.value as typeof approvals)}>
            <option value="owner">只有我（推荐）</option>
            <option value="user">对方也可以批准他发起的轮次</option>
          </select>
        </DialogField>
      )}
      <DialogField label="有效期">
        <select className={selectClass} value={duration} onChange={(event) => setDuration(Number(event.target.value))}>
          {GRANT_DURATIONS.map(([label], index) => <option key={label} value={index}>{label}</option>)}
        </select>
      </DialogField>
      <DialogField label="同时共享网页">
        <Input
          type="text"
          maxLength={200}
          autoComplete="off"
          placeholder={PORTS_PLACEHOLDER}
          value={ports}
          onChange={(event) => setPorts(event.target.value)}
        />
      </DialogField>
      {isSharingPorts && (
        <DialogField label="网页共享多久">
          <select className={selectClass} value={portsDuration} onChange={(event) => setPortsDuration(Number(event.target.value))}>
            {PREVIEW_DURATIONS.map(([label], index) => <option key={label} value={index}>{label}</option>)}
          </select>
        </DialogField>
      )}
      {access === 'chat' && (
        <DialogWarning>
          对方能看到这个会话的全部历史，包括 agent 读过的文件内容和命令输出，并能看着它运行、停止他自己发起的那一轮。
        </DialogWarning>
      )}
      {mode === 'auto' && (
        <DialogWarning>
          自动交给 agent 相当于把这个会话的权限借给对方：对方的消息会直接让这个会话的 agent 执行，包括读写文件、运行命令，回复也会带回对方。只对完全信任的人使用。
        </DialogWarning>
      )}
      {approvals === 'user' && (
        <DialogWarning>对方发起的那一轮要运行命令、改文件时，对方可以直接批准，不用等你。</DialogWarning>
      )}
      {isSharingPorts && (
        <DialogWarning>
          对方能打开这台机器上这些端口的网页，并以你的身份使用它们（提交表单、调用接口），直到网页共享到期、你改掉端口或撤销共享。只共享对方需要看的端口。
        </DialogWarning>
      )}
      <DialogHint>
        会话出现在对方 Workbench 左栏的“他人共享”里。选择“需要我确认”时，消息先出现在你左栏的收件提示里，你确认后才交给 agent。你的会话页会标出哪些消息是对方发的。改设置就对同一个用户再共享一次；只改网页端口用列表里的“网页端口…”；撤销立即生效。
      </DialogHint>
    </DialogFrame>
  );
}
