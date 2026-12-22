import { useState } from 'react';

import { useWorkbenchActions } from '@/modules/workbench-shell/actions';
import { parseSessionAddress } from '@/modules/workbench-shell/model/sharedModel';
import type { WorkbenchInboxMessage } from '@/modules/workbench-shell/store';

/** Another user's message to one of the user's sessions, to pass on or decline. Used by the overview's 待处理. */
export function OverviewInboxRow({ message }: { message: WorkbenchInboxMessage }) {
  const actions = useWorkbenchActions();
  // Keeps both buttons off while the Portal answers; the row goes once the inbox is read again.
  const [isAnswering, setIsAnswering] = useState(false);
  const target = parseSessionAddress(message.to?.address);
  const heading = `${message.from?.user ?? '未知用户'} · ${message.to?.title || '会话'}`;
  const preview = (message.text ?? '').replace(/\s+/g, ' ').trim();

  const respond = async (accept: boolean) => {
    setIsAnswering(true);
    try {
      const failure = await actions.respondToMessage(message.id, accept);
      if (failure) actions.notify(failure, 'error');
    } finally {
      setIsAnswering(false);
    }
  };

  return (
    <div className="wb-inbox-row" data-inbox-id={message.id}>
      <div className="wb-inbox-row-main">
        <div className="wb-ov-session-head">
          <span className="wb-status-dot is-waiting" aria-hidden="true" />
          {target ? (
            <button
              type="button"
              className="wb-ov-inbox-title"
              title={heading}
              onClick={() => actions.openSession(target.nodeId, target.sessionId)}
            >
              {heading}
            </button>
          ) : (
            <span className="wb-ov-inbox-title" title={heading}>{heading}</span>
          )}
        </div>
        {preview && <p className="wb-inbox-row-text" title={message.text}>{preview}</p>}
      </div>
      <div className="wb-inbox-row-actions">
        <button type="button" className="wb-inline-pill-btn" disabled={isAnswering} onClick={() => void respond(true)}>
          交给 agent
        </button>
        <button type="button" className="wb-inline-ghost-btn" disabled={isAnswering} onClick={() => void respond(false)}>
          拒绝
        </button>
      </div>
    </div>
  );
}
