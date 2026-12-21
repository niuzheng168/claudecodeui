import { memo } from 'react';
import { ChevronRight, Plus, Server } from 'lucide-react';

import type { SessionTreeNode } from '@/modules/workbench-shell/model/workbenchModel';
import { SidebarSessionRow } from '@/modules/workbench-shell/sidebar/SidebarSessionRow';
import type {
  SidebarSessionAction,
  SidebarTreeEntry,
} from '@/modules/workbench-shell/sidebar/sidebarModel';
import { useWorkbenchEntry } from '@/modules/workbench-shell/store';
import { cn } from '@/shared/utils';

export type SidebarMachineRowProps = {
  nodeId: string;
  isMainNode: boolean;
  collapsed: boolean;
  sessionForest: readonly SessionTreeNode<SidebarTreeEntry>[];
  activeSessionKey: string;
  pinnedKeySet: ReadonlySet<string>;
  multiSelectMode: boolean;
  selectedKeySet: ReadonlySet<string>;
  now: number;
  onToggleCollapse: (sectionId: string) => void;
  onStartNewSession?: (nodeId: string) => void;
  onSelectSession: (nodeId: string, sessionId: string, projectId: string | null) => void;
  onToggleSelect: (sessionKey: string) => void;
  onTogglePin?: (sessionKey: string, nextPinned: boolean) => void;
  onSessionAction?: (action: SidebarSessionAction, sessionKey: string) => void;
  onRenderTrack?: (sessionKey: string) => void;
};

/**
 * Granular per-machine sidebar group subscribed solely to `nodesById[nodeId]`.
 */
export const SidebarMachineRow = memo(function SidebarMachineRow({
  nodeId,
  isMainNode,
  collapsed,
  sessionForest,
  activeSessionKey,
  pinnedKeySet,
  multiSelectMode,
  selectedKeySet,
  now,
  onToggleCollapse,
  onStartNewSession,
  onSelectSession,
  onToggleSelect,
  onTogglePin,
  onSessionAction,
  onRenderTrack,
}: SidebarMachineRowProps) {
  const node = useWorkbenchEntry('nodesById', nodeId);
  if (!node) return null;

  const sectionId = `machine:${nodeId}`;

  return (
    <section className="wb-group wb-machine-group" data-node-id={nodeId}>
      <div className="wb-group-header">
        <button
          type="button"
          className="wb-group-toggle"
          aria-expanded={!collapsed}
          onClick={() => onToggleCollapse(sectionId)}
        >
          <ChevronRight
            className={cn('h-3.5 w-3.5 shrink-0 transition-transform', !collapsed && 'rotate-90')}
            aria-hidden
          />
          <span
            className={cn('wb-machine-dot', node.online ? 'is-online' : 'is-offline')}
            aria-label={node.online ? '在线' : '离线'}
          />
          <Server className="h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden />
          <span className="wb-group-name">{node.name}</span>
          {isMainNode && <span className="wb-chip wb-chip-subtle">主</span>}
          {!node.online && <span className="wb-chip wb-chip-offline">离线</span>}
        </button>

        {onStartNewSession && node.online && (
          <button
            type="button"
            className="wb-icon-button wb-group-quick-btn"
            aria-label={`在 ${node.name} 新建会话`}
            title={`在 ${node.name} 新建会话`}
            onClick={() => onStartNewSession(nodeId)}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden />
          </button>
        )}
      </div>

      {!collapsed && (
        <div className="wb-group-list">
          {sessionForest.length > 0 ? (
            sessionForest.map((treeNode) => (
              <SidebarSessionRow
                key={treeNode.key}
                treeNode={treeNode}
                activeSessionKey={activeSessionKey}
                pinnedKeySet={pinnedKeySet}
                multiSelectMode={multiSelectMode}
                selectedKeySet={selectedKeySet}
                showMachineMeta={false}
                showProjectMeta
                now={now}
                onSelectSession={onSelectSession}
                onToggleSelect={onToggleSelect}
                onTogglePin={onTogglePin}
                onSessionAction={onSessionAction}
                onRenderTrack={onRenderTrack}
              />
            ))
          ) : (
            <p className="wb-group-empty">暂无会话</p>
          )}
        </div>
      )}
    </section>
  );
});
