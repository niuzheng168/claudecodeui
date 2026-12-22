import { useState } from 'react';

import { splitSessionKey } from '@/modules/workbench-shell/model/workbenchModel';
import { useWorkbenchStore } from '@/modules/workbench-shell/store';
import type { WorkbenchStoreState } from '@/modules/workbench-shell/store';

export type SessionInfo = {
  key: string;
  title: string;
  machine: string;
  /** The machine and the directory, as the dialogs say under their title. */
  place: string;
  /** Its project, null for none. */
  projectId: string | null;
};

function sessionInfo(state: WorkbenchStoreState, key: string): SessionInfo {
  const { nodeId } = splitSessionKey(key);
  const session = state.sessionsByKey[key];
  const entry = session ? undefined
    : [...(state.overview?.entries ?? []), ...(state.overview?.unwatched ?? [])].find((item) => item.key === key);
  const projectId = session?.projectId ?? entry?.projectId ?? null;
  const machine = state.nodesById[nodeId]?.name || nodeId;
  return {
    key,
    title: (session?.title ?? entry?.title)?.trim() || '未命名会话',
    machine,
    place: [machine, session?.path].filter(Boolean).join(' · '),
    projectId: projectId && state.projectsById[projectId] ? projectId : null,
  };
}

/** What a dialog says about its sessions, as they were when it opened. Used by the session dialogs. */
export function useSessionInfos(keys: readonly string[]): readonly SessionInfo[] {
  const store = useWorkbenchStore();
  // Fixed while the dialog is open: a refresh must not change what is being confirmed.
  const [infos] = useState(() => keys.map((key) => sessionInfo(store.getState(), key)));
  return infos;
}
