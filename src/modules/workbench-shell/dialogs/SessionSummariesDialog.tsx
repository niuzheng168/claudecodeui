import { useEffect, useState } from 'react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { DialogFrame, DialogHint } from '@/modules/workbench-shell/dialogs/DialogFrame';
import { sessionKey } from '@/modules/workbench-shell/model/workbenchModel';
import { errorMessage } from '@/modules/workbench-shell/panels/project/projectPanelUtils';
import { useWorkbenchEntry } from '@/modules/workbench-shell/store';
import { Button } from '@/shared/ui';

const REASONS: Readonly<Record<string, string>> = { waiting: '等你', failed: '出错', settled: '停下来', continuous: '连续运行中' };

type SessionSummary = { text: string; reason: string; at: string };

type SessionSummariesDialogProps = {
  nodeId: string;
  sessionId: string;
  portalApi: PortalApiClient;
};

/** 会话的摘要: a session's earlier summaries, newest first; they stay readable while its machine is offline. */
export function SessionSummariesDialog({ nodeId, sessionId, portalApi }: SessionSummariesDialogProps) {
  const { closeDialog } = useWorkbenchActions();
  const title = useWorkbenchEntry('sessionsByKey', sessionKey(nodeId, sessionId))?.title;
  // What the Portal kept, null until it answers.
  const [summaries, setSummaries] = useState<readonly SessionSummary[] | null>(null);
  // Why they could not be read.
  const [error, setError] = useState('');

  useEffect(() => {
    const request = new AbortController();
    portalApi.activity.summaries(nodeId, sessionId, request.signal).then((result) => {
      if (!request.signal.aborted) setSummaries(Array.isArray(result?.summaries) ? result.summaries as SessionSummary[] : []);
    }).catch((cause: unknown) => {
      if (!request.signal.aborted) setError(`没有读到摘要：${errorMessage(cause)}`);
    });
    return () => request.abort();
  }, [nodeId, portalApi, sessionId]);

  return (
    <DialogFrame
      title={title ? `「${title}」的摘要` : '会话的摘要'}
      onClose={closeDialog}
      error={error}
      footer={<Button type="button" variant="outline" size="sm" onClick={closeDialog}>关闭</Button>}
    >
      {!summaries && !error && <DialogHint>正在读取…</DialogHint>}
      {summaries?.length === 0 && <DialogHint>还没有摘要</DialogHint>}
      {Boolean(summaries?.length) && (
        <ol className="space-y-3">
          {summaries?.map((summary) => (
            <li key={`${summary.at} ${summary.reason}`} className="space-y-0.5">
              <DialogHint>{`${new Date(summary.at).toLocaleString('zh-CN')} · ${REASONS[summary.reason] ?? summary.reason}`}</DialogHint>
              <p className="whitespace-pre-wrap break-words">{summary.text}</p>
            </li>
          ))}
        </ol>
      )}
    </DialogFrame>
  );
}
