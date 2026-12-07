import { memo, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertCircle,
  Brain,
  ChevronRight,
  ExternalLink,
  FileCode2,
  FileSearch,
  MessageSquare,
  Terminal,
  Wrench,
} from 'lucide-react';

import type {
  ChatMessage,
  ClaudePermissionSuggestion,
  DiffLine,
  LLMProvider,
  PermissionGrantResult,
  Project,
} from '@/shared/types';
import type { ToolTraceMode } from '@/shared/newUiMode';
import type {
  ChangedFileSummary,
  TraceStepKind,
  TraceStepSummary,
  TurnTraceItem,
} from '@/modules/chat/utils/turnTraceGrouping';
import { useIsExportingTranscript } from '@/modules/chat/context/TranscriptRenderContext';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';

type TraceFilter = 'all' | TraceStepKind;

type TurnWorkTraceProps = {
  trace: TurnTraceItem;
  traceMode: ToolTraceMode;
  prevMessage: ChatMessage | null;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  getMessageKey: (message: ChatMessage) => string;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  onGrantToolPermission?: (suggestion: ClaudePermissionSuggestion) => PermissionGrantResult | null | undefined;
  showRawParameters?: boolean;
  showThinking?: boolean;
  selectedProject?: Project | null;
  provider: LLMProvider | string;
  onForkFromMessage?: (message: ChatMessage) => void;
  /** When false, ChangedFilesStrip is rendered after the turn's final assistant reply instead. */
  showChangedFilesInline?: boolean;
};

type ChangedFilesStripProps = {
  files: ChangedFileSummary[];
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  className?: string;
};

function formatTraceSummary(trace: TurnTraceItem, isZh: boolean): string {
  const { counts, changedFiles, isLive, liveLabel } = trace;
  const parts: string[] = [];

  if (isLive) {
    if (isZh) {
      parts.push(counts.total > 1 ? `执行中 · 第 ${counts.total} 步` : '正在执行');
    } else {
      parts.push(counts.total > 1 ? `Working · step ${counts.total}` : 'Working');
    }
    if (liveLabel) {
      parts.push(liveLabel);
      return parts.join(' · ');
    }
  } else if (counts.total > 0) {
    parts.push(isZh ? `已完成 ${counts.total} 步` : `Completed ${counts.total} ${counts.total === 1 ? 'step' : 'steps'}`);
  }

  if (changedFiles.length > 0) {
    parts.push(
      isZh
        ? `修改 ${changedFiles.length} 个文件`
        : `edited ${changedFiles.length} ${changedFiles.length === 1 ? 'file' : 'files'}`,
    );
  } else if (counts.edit > 0) {
    parts.push(isZh ? `${counts.edit} 次编辑` : `${counts.edit} ${counts.edit === 1 ? 'edit' : 'edits'}`);
  }

  if (counts.read > 0) {
    parts.push(isZh ? `查看 ${counts.read} 处` : `read ${counts.read}`);
  }

  if (counts.command > 0) {
    parts.push(isZh ? `运行 ${counts.command} 次命令` : `ran ${counts.command} ${counts.command === 1 ? 'cmd' : 'cmds'}`);
  }

  if (counts.thought > 0) {
    parts.push(isZh ? `思考 ${counts.thought} 次` : `thought ${counts.thought}×`);
  }

  if (parts.length === 1 && counts.other > 0) {
    parts.push(isZh ? `${counts.other} 项操作` : `${counts.other} ${counts.other === 1 ? 'action' : 'actions'}`);
  }

  return parts.join(' · ') || (isZh ? '执行过程' : 'Work trace');
}

function getStepIcon(step: TraceStepSummary) {
  if (step.isError) return AlertCircle;
  if (step.isNarration) return MessageSquare;
  switch (step.kind) {
    case 'edit':
      return FileCode2;
    case 'command':
      return Terminal;
    case 'read':
      return FileSearch;
    case 'thought':
      return Brain;
    default:
      return Wrench;
  }
}

function getStepKindLabel(step: TraceStepSummary, isZh: boolean): string {
  if (step.isNarration) return isZh ? '说明' : 'Note';
  switch (step.kind) {
    case 'edit':
      return isZh ? '编辑' : 'Edit';
    case 'command':
      return isZh ? '命令' : 'Run';
    case 'read':
      return isZh ? '查看' : 'Read';
    case 'thought':
      return isZh ? '思考' : 'Thought';
    default:
      return step.toolName;
  }
}

function splitDisplayPath(displayPath: string): { name: string; dir: string } {
  const normalized = displayPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const slashIndex = normalized.lastIndexOf('/');
  if (slashIndex <= 0) {
    return { name: normalized || displayPath, dir: '' };
  }
  return {
    name: normalized.slice(slashIndex + 1),
    dir: normalized.slice(0, slashIndex),
  };
}

/**
 * Collapsible changed-files bar attached beneath the turn's answer
 * (or beneath the work trace when a turn has no final prose reply).
 * Defaults to a single compact summary line so multi-file turns never crowd
 * the transcript, especially on mobile.
 */
export const ChangedFilesStrip = memo(function ChangedFilesStrip({
  files,
  onFileOpen,
  className = '',
}: ChangedFilesStripProps) {
  const { i18n } = useTranslation('chat');
  const isZh = (i18n?.language || '').toLowerCase().startsWith('zh');
  const isExporting = useIsExportingTranscript();
  const [manualOpen, setManualOpen] = useState(false);

  const { totalAdded, totalRemoved } = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const file of files) {
      added += file.added;
      removed += file.removed;
    }
    return { totalAdded: added, totalRemoved: removed };
  }, [files]);

  if (files.length === 0) return null;

  const isOpen = isExporting || manualOpen;
  const labelText = isZh
    ? `已改动 ${files.length} 个文件`
    : `${files.length} ${files.length === 1 ? 'file' : 'files'} changed`;

  return (
    <div
      className={`codey-changed-files-strip ${className}`.trim()}
      data-slot="changed-files-strip"
      data-open={isOpen ? 'true' : 'false'}
    >
      <button
        type="button"
        className="codey-changed-files-toggle"
        aria-expanded={isOpen}
        onClick={() => setManualOpen((prev) => !prev)}
      >
        <ChevronRight
          className={`codey-changed-files-chevron h-3.5 w-3.5 shrink-0 ${isOpen ? 'rotate-90' : ''}`}
          aria-hidden="true"
        />
        <FileCode2 className="codey-changed-files-icon h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="codey-changed-files-label">{labelText}</span>
        {(totalAdded > 0 || totalRemoved > 0) && (
          <span className="codey-changed-file-diff codey-changed-files-totals">
            {totalAdded > 0 && <span className="codey-diff-add">+{totalAdded}</span>}
            {totalRemoved > 0 && <span className="codey-diff-del">-{totalRemoved}</span>}
          </span>
        )}
        <span className="codey-changed-files-action">
          {isOpen ? (isZh ? '收起' : 'Hide') : (isZh ? '展开' : 'Show')}
        </span>
      </button>

      {isOpen && (
        <div className="codey-changed-files-list" data-slot="changed-files-list">
          {files.map((file) => {
            const { name, dir } = splitDisplayPath(file.displayPath);
            return (
              <button
                key={file.path}
                type="button"
                className="codey-changed-file-chip"
                title={file.path}
                onClick={() => onFileOpen?.(file.path, file.diffInfo)}
              >
                <span className="codey-changed-file-name">{name}</span>
                {dir && <span className="codey-changed-file-dir">{dir}</span>}
                <span className="codey-changed-file-meta">
                  {file.editCount > 1 && (
                    <span className="codey-changed-file-count">×{file.editCount}</span>
                  )}
                  {(file.added > 0 || file.removed > 0) && (
                    <span className="codey-changed-file-diff">
                      {file.added > 0 && <span className="codey-diff-add">+{file.added}</span>}
                      {file.removed > 0 && <span className="codey-diff-del">-{file.removed}</span>}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
});

/**
 * Turn-level folded work trace for opt-in New UI mode.
 * Replaces dozens of interleaved Bash/Read/Edit/Thought/Output rows with a calm
 * single-line summary and a 1-click filterable audit drawer.
 */
function TurnWorkTrace({
  trace,
  traceMode,
  prevMessage,
  createDiff,
  getMessageKey,
  onFileOpen,
  onShowSettings,
  onGrantToolPermission,
  showRawParameters,
  showThinking,
  selectedProject,
  provider,
  onForkFromMessage,
  showChangedFilesInline = false,
}: TurnWorkTraceProps) {
  const { i18n } = useTranslation('chat');
  const isZh = (i18n?.language || '').toLowerCase().startsWith('zh');
  const isExporting = useIsExportingTranscript();

  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const [activeFilter, setActiveFilter] = useState<TraceFilter>('all');
  const [expandedStepKeys, setExpandedStepKeys] = useState<Record<string, boolean>>({});

  const isOpen = isExporting || (manualOpen !== null ? manualOpen : traceMode === 'expanded');

  const summaryText = useMemo(() => formatTraceSummary(trace, isZh), [trace, isZh]);

  const stepKeys = useMemo(() => {
    const seen = new Map<string, number>();
    return trace.steps.map((step) => {
      const base = getMessageKey(step.message);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      return count === 0 ? base : `${base}__${count}`;
    });
  }, [trace.steps, getMessageKey]);

  const filterOptions = useMemo(() => {
    const items: Array<{ id: TraceFilter; label: string; count: number }> = [
      { id: 'all', label: isZh ? '全部' : 'All', count: trace.steps.length },
    ];
    if (trace.counts.edit > 0) {
      items.push({ id: 'edit', label: isZh ? '修改' : 'Edits', count: trace.counts.edit });
    }
    if (trace.counts.command > 0) {
      items.push({ id: 'command', label: isZh ? '命令' : 'Commands', count: trace.counts.command });
    }
    if (trace.counts.read > 0) {
      items.push({ id: 'read', label: isZh ? '查看' : 'Reads', count: trace.counts.read });
    }
    if (trace.counts.thought > 0) {
      items.push({ id: 'thought', label: isZh ? '思考' : 'Thoughts', count: trace.counts.thought });
    }
    if (trace.counts.other > 0) {
      items.push({ id: 'other', label: isZh ? '其他' : 'Other', count: trace.counts.other });
    }
    return items;
  }, [trace.counts, trace.steps.length, isZh]);

  const visibleSteps = useMemo(() => {
    return trace.steps
      .map((step, idx) => ({ step, key: stepKeys[idx], index: idx }))
      .filter(({ step }) => {
        if (activeFilter === 'all') return true;
        return step.kind === activeFilter && !step.isNarration;
      });
  }, [trace.steps, stepKeys, activeFilter]);

  const errorSteps = useMemo(
    () => trace.steps.filter((step) => step.isError),
    [trace.steps],
  );

  const toggleStepDetail = (key: string) => {
    setExpandedStepKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <div
      className="chat-message tool codey-work-trace px-3 sm:px-0"
      data-slot="turn-work-trace"
      data-open={isOpen ? 'true' : 'false'}
      data-message-timestamp={trace.timestamp || undefined}
    >
      <button
        type="button"
        onClick={() => setManualOpen(!isOpen)}
        aria-expanded={isOpen}
        className="codey-trace-trigger"
      >
        <ChevronRight
          className={`codey-trace-chevron h-3.5 w-3.5 shrink-0 ${isOpen ? 'rotate-90' : ''}`}
          aria-hidden="true"
        />
        {trace.isLive && <span className="codey-trace-live-dot" aria-hidden="true" />}
        <span className="codey-trace-summary">{summaryText}</span>
        {trace.hasError && (
          <span className="codey-trace-error-badge">
            <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
            {isZh ? `${trace.counts.error} 处错误` : `${trace.counts.error} error${trace.counts.error > 1 ? 's' : ''}`}
          </span>
        )}
        <span className="codey-trace-toggle-label">
          {isOpen ? (isZh ? '收起' : 'Hide') : (isZh ? '详情' : 'Details')}
        </span>
      </button>

      {/* Surface tool failures visibly even when collapsed so errors are never hidden */}
      {!isOpen && errorSteps.length > 0 && (
        <div className="codey-trace-error-preview">
          {errorSteps.slice(0, 2).map((step, idx) => (
            <button
              key={`err-${idx}`}
              type="button"
              className="codey-trace-error-row"
              onClick={() => setManualOpen(true)}
            >
              <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="codey-trace-step-verb">{step.toolName}</span>
              <span className="codey-trace-step-target">{step.target}</span>
            </button>
          ))}
        </div>
      )}

      {/* In 'changes' density mode (or tool-only turns), show edited files directly below trigger */}
      {!isOpen && (traceMode === 'changes' || showChangedFilesInline) && trace.changedFiles.length > 0 && (
        <ChangedFilesStrip
          files={trace.changedFiles}
          onFileOpen={onFileOpen}
          className="mt-1.5"
        />
      )}

      {isOpen && (
        <div className="codey-trace-drawer" data-slot="turn-trace-drawer">
          {filterOptions.length > 2 && (
            <div className="codey-trace-filters" role="group" aria-label={isZh ? '筛选执行步骤' : 'Filter steps'}>
              {filterOptions.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={activeFilter === option.id}
                  onClick={() => setActiveFilter(option.id)}
                  className={`codey-trace-filter-btn ${activeFilter === option.id ? 'is-active' : ''}`}
                >
                  <span>{option.label}</span>
                  <span className="codey-trace-filter-count">{option.count}</span>
                </button>
              ))}
            </div>
          )}

          <div className="codey-trace-step-list">
            {visibleSteps.map(({ step, key, index }) => {
              const StepIcon = getStepIcon(step);
              const detailOpen = isExporting || Boolean(expandedStepKeys[key]) || step.isError;
              const prevForStep = index === 0 ? prevMessage : trace.steps[index - 1].message;

              return (
                <div
                  key={key}
                  className={`codey-trace-step ${step.isError ? 'is-error' : ''} ${step.isNarration ? 'is-narration' : ''}`}
                >
                  <div className="codey-trace-step-head">
                    <button
                      type="button"
                      className="codey-trace-step-btn"
                      aria-expanded={detailOpen}
                      onClick={() => toggleStepDetail(key)}
                    >
                      <ChevronRight
                        className={`codey-trace-step-caret h-3 w-3 shrink-0 ${detailOpen ? 'rotate-90' : ''}`}
                        aria-hidden="true"
                      />
                      <StepIcon className="codey-trace-step-icon h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span className="codey-trace-step-verb">{getStepKindLabel(step, isZh)}</span>
                      <span className="codey-trace-step-target" title={step.filePath || step.target}>
                        {step.target}
                      </span>
                      {step.diffStats && (step.diffStats.added > 0 || step.diffStats.removed > 0) && (
                        <span className="codey-changed-file-diff shrink-0">
                          {step.diffStats.added > 0 && <span className="codey-diff-add">+{step.diffStats.added}</span>}
                          {step.diffStats.removed > 0 && <span className="codey-diff-del">-{step.diffStats.removed}</span>}
                        </span>
                      )}
                    </button>

                    {step.filePath && onFileOpen && (
                      <button
                        type="button"
                        className="codey-trace-step-open"
                        title={isZh ? '打开文件' : 'Open file'}
                        aria-label={isZh ? `打开 ${step.target}` : `Open ${step.target}`}
                        onClick={() => onFileOpen(step.filePath!, step.diffInfo)}
                      >
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                      </button>
                    )}
                  </div>

                  {detailOpen && (
                    <div className="codey-trace-step-detail">
                      <MessageComponent
                        message={step.message}
                        prevMessage={prevForStep}
                        createDiff={createDiff}
                        onFileOpen={onFileOpen}
                        onShowSettings={onShowSettings}
                        onGrantToolPermission={onGrantToolPermission}
                        showRawParameters={showRawParameters}
                        showThinking={showThinking}
                        selectedProject={selectedProject}
                        provider={provider}
                        onForkFromMessage={onForkFromMessage}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {showChangedFilesInline && trace.changedFiles.length > 0 && (
            <div className="mt-2 border-t border-border/40 pt-2">
              <ChangedFilesStrip
                files={trace.changedFiles}
                onFileOpen={onFileOpen}
                className="mt-0"
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default memo(TurnWorkTrace);
