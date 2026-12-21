import { memo, useCallback, useMemo, useState } from 'react';
import {
  Archive,
  CheckCheck,
  ChevronRight,
  ExternalLink,
  MoreHorizontal,
  Pin,
  PinOff,
  Share2,
} from 'lucide-react';

import { compactTime } from '@/modules/workbench-shell/model/overviewModel';
import type { SessionTreeNode } from '@/modules/workbench-shell/model/workbenchModel';
import {
  deriveSessionSidebarStatus,
  getSessionDisplayTitle,
  getSessionTimeMs,
  statusAriaLabel,
} from '@/modules/workbench-shell/sidebar/sidebarModel';
import type {
  SidebarSessionAction,
  SidebarTreeEntry,
} from '@/modules/workbench-shell/sidebar/sidebarModel';
import {
  useWorkbenchEntry,
  useWorkbenchEntrySelector,
} from '@/modules/workbench-shell/store';
import { ActionMenu, LLMProviderLogo } from '@/shared/ui';
import type { ActionMenuItem } from '@/shared/ui/ActionMenu';
import { cn } from '@/shared/utils';

export type SidebarSessionRowProps = {
  treeNode: SessionTreeNode<SidebarTreeEntry>;
  activeSessionKey: string;
  pinnedKeySet: ReadonlySet<string>;
  multiSelectMode: boolean;
  selectedKeySet: ReadonlySet<string>;
  showMachineMeta?: boolean;
  showProjectMeta?: boolean;
  now: number;
  onSelectSession: (nodeId: string, sessionId: string, projectId: string | null) => void;
  onToggleSelect: (sessionKey: string) => void;
  onTogglePin?: (sessionKey: string, nextPinned: boolean) => void;
  onSessionAction?: (action: SidebarSessionAction, sessionKey: string) => void;
  /** Render-counter hook for unit/performance testing; unused in production. */
  onRenderTrack?: (sessionKey: string) => void;
};

/**
 * Granular O(1) per-session sidebar row.
 * Subscribes strictly to its own `sessionsByKey[key]` and `activityByKey[key]` entries so
 * streaming updates on another session never trigger a selector call or render here.
 */
export const SidebarSessionRow = memo(function SidebarSessionRow({
  treeNode,
  activeSessionKey,
  pinnedKeySet,
  multiSelectMode,
  selectedKeySet,
  showMachineMeta = true,
  showProjectMeta = false,
  now,
  onSelectSession,
  onToggleSelect,
  onTogglePin,
  onSessionAction,
  onRenderTrack,
}: SidebarSessionRowProps) {
  const { key, nodeId, sessionId } = treeNode.row;
  const isActive = key === activeSessionKey;
  const isPinned = pinnedKeySet.has(key);
  const isSelected = selectedKeySet.has(key);
  const session = useWorkbenchEntry('sessionsByKey', key);
  const activity = useWorkbenchEntry('activityByKey', key);
  const nodeName = useWorkbenchEntrySelector('nodesById', nodeId, (node) => node?.name ?? nodeId);
  const resolvedProjectId = session?.projectId ?? treeNode.row.projectId ?? '';
  const projectName = useWorkbenchEntrySelector(
    'projectsById',
    resolvedProjectId,
    (project) => project?.name ?? '',
  );

  const [childrenExpanded, setChildrenExpanded] = useState(true);

  onRenderTrack?.(key);

  const title = getSessionDisplayTitle(session, sessionId);
  const status = deriveSessionSidebarStatus(activity, isActive);
  const statusLabel = statusAriaLabel(status);
  const timeMs = getSessionTimeMs(session, activity);
  const timeLabel = compactTime(timeMs, now);
  const provider = session?.provider ?? 'claude';

  const metaParts: string[] = [];
  if (showProjectMeta && projectName) metaParts.push(projectName);
  if (showMachineMeta && nodeName) metaParts.push(nodeName);
  const metaText = metaParts.join(' · ');

  const handleRowClick = useCallback(() => {
    if (multiSelectMode) {
      onToggleSelect(key);
      return;
    }
    onSelectSession(nodeId, sessionId, session?.projectId ?? treeNode.row.projectId ?? null);
  }, [
    key,
    multiSelectMode,
    nodeId,
    onSelectSession,
    onToggleSelect,
    session?.projectId,
    sessionId,
    treeNode.row.projectId,
  ]);

  const menuItems = useMemo<ActionMenuItem[]>(() => {
    const items: ActionMenuItem[] = [
      {
        key: isPinned ? 'unpin' : 'pin',
        label: isPinned ? '取消置顶' : '置顶会话',
        icon: isPinned ? PinOff : Pin,
        onSelect: () => {
          if (onTogglePin) {
            onTogglePin(key, !isPinned);
          } else {
            onSessionAction?.(isPinned ? 'unpin' : 'pin', key);
          }
        },
      },
      {
        key: 'mark-read',
        label: '标为已读',
        icon: CheckCheck,
        onSelect: () => onSessionAction?.('mark-read', key),
      },
      {
        key: 'open-external',
        label: '新标签打开',
        icon: ExternalLink,
        onSelect: () => onSessionAction?.('open-external', key),
      },
      {
        key: 'share',
        label: '分享会话',
        icon: Share2,
        onSelect: () => onSessionAction?.('share', key),
      },
      {
        key: 'archive',
        label: '归档会话',
        icon: Archive,
        isDanger: true,
        showDividerBefore: true,
        onSelect: () => onSessionAction?.('archive', key),
      },
    ];
    return items;
  }, [isPinned, key, onSessionAction, onTogglePin]);

  const hasChildren = treeNode.children.length > 0;

  return (
    <div className="wb-session-branch" data-session-key={key}>
      <div
        className={cn(
          'wb-session-row',
          isActive && 'is-active',
          isSelected && 'is-selected',
        )}
        data-session-row={key}
        data-status={status || 'idle'}
      >
        {hasChildren && (
          <button
            type="button"
            className="wb-tree-caret-btn"
            aria-label={childrenExpanded ? '收起子会话' : '展开子会话'}
            aria-expanded={childrenExpanded}
            onClick={() => setChildrenExpanded((prev) => !prev)}
          >
            <ChevronRight
              className={cn('h-3 w-3 transition-transform', childrenExpanded && 'rotate-90')}
              aria-hidden
            />
          </button>
        )}

        {multiSelectMode && (
          <input
            type="checkbox"
            className="wb-session-checkbox"
            aria-label={`选择会话 ${title}`}
            checked={isSelected}
            onChange={() => onToggleSelect(key)}
          />
        )}

        <button
          type="button"
          className="wb-session"
          aria-current={isActive ? 'page' : undefined}
          title={title}
          onClick={handleRowClick}
        >
          <span
            className="wb-session-icon"
            data-state={status || 'idle'}
            aria-label={statusLabel || undefined}
          >
            <LLMProviderLogo provider={provider} className="wb-provider h-4 w-4" />
            {status && <span className={cn('wb-state-bar', `is-${status}`)} aria-hidden="true" />}
          </span>
          <span className="wb-session-text">
            <span className="wb-session-head">
              <span className="wb-session-title">{title}</span>
              {timeLabel && <span className="wb-session-time">{timeLabel}</span>}
            </span>
            {metaText && <span className="wb-session-meta">{metaText}</span>}
          </span>
        </button>

        {!multiSelectMode && (
          <div className="wb-row-action">
            <ActionMenu
              label="会话操作"
              ariaLabel={`${title}：会话操作`}
              icon={MoreHorizontal}
              iconOnly
              portal
              variant="ghost"
              size="icon"
              triggerClassName="h-6 w-6 rounded-md text-muted-foreground hover:text-foreground"
              items={menuItems}
            />
          </div>
        )}
      </div>

      {hasChildren && childrenExpanded && (
        <div className="wb-session-children" role="group" aria-label={`${title} 的子会话`}>
          {treeNode.children.map((child) => (
            <SidebarSessionRow
              key={child.key}
              treeNode={child}
              activeSessionKey={activeSessionKey}
              pinnedKeySet={pinnedKeySet}
              multiSelectMode={multiSelectMode}
              selectedKeySet={selectedKeySet}
              showMachineMeta={showMachineMeta}
              showProjectMeta={showProjectMeta}
              now={now}
              onSelectSession={onSelectSession}
              onToggleSelect={onToggleSelect}
              onTogglePin={onTogglePin}
              onSessionAction={onSessionAction}
              onRenderTrack={onRenderTrack}
            />
          ))}
        </div>
      )}
    </div>
  );
});
