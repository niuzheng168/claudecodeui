import type { SessionInfo } from '@/modules/workbench-shell/dialogs/sessionInfo';

const SHOWN = 5;

/** Names the first few sessions a bulk action takes, so the dialog says what it is about. Used by 移到… and 永久删除. */
export function SessionNames({ sessions }: { sessions: readonly SessionInfo[] }) {
  return (
    <ul className="max-h-36 space-y-0.5 overflow-y-auto text-sm">
      {sessions.slice(0, SHOWN).map((session) => (
        <li key={session.key} className="flex min-w-0 gap-2">
          <span className="truncate">{session.title}</span>
          <span className="shrink-0 text-muted-foreground">{session.machine}</span>
        </li>
      ))}
      {sessions.length > SHOWN && <li className="text-muted-foreground">{`还有 ${sessions.length - SHOWN} 个`}</li>}
    </ul>
  );
}
