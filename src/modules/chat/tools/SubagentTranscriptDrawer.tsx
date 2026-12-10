import { memo, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Bot, CircleAlert, CircleCheck, CircleDashed, TerminalSquare, X } from 'lucide-react';

import type { DiffLine, Project, SubagentTranscriptStatus } from '@/shared/types';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { cn } from '@/shared/utils';
import { MarkdownContent } from '@/modules/chat/tools/ContentRenderers/MarkdownContent';
import { SubagentTimeline } from '@/modules/chat/tools/SubagentTimeline';
import type { SubagentViewerTarget } from '@/modules/chat/context/SubagentViewerContext';
import { useBackgroundTaskOutput, useSubagentTranscript } from '@/modules/chat/hooks/useSubagentTranscript';

type SubagentTranscriptDrawerProps = {
  /** What to show; null keeps the drawer closed. */
  target: SubagentViewerTarget | null;
  /** The session the agent or command belongs to, which every read is addressed by. */
  sessionId: string | null;
  onClose: () => void;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  selectedProject?: Project | null;
};

const STATUS_STYLES: Record<SubagentTranscriptStatus, string> = {
  running: 'text-purple-600 dark:text-purple-300',
  completed: 'text-muted-foreground',
  failed: 'text-red-600 dark:text-red-400',
  stopped: 'text-muted-foreground/70',
  unknown: 'text-muted-foreground/70',
};

/** An agent's or command's status, as the viewer's header shows it. */
function StatusBadge({ status }: { status: SubagentTranscriptStatus }) {
  const { t } = useTranslation();
  const label = t(`subagent.status.${status}`, status);
  return (
    <span className={cn('flex flex-shrink-0 items-center gap-1 text-[11px]', STATUS_STYLES[status])}>
      {status === 'running' ? (
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-purple-500 dark:bg-purple-400" />
      ) : status === 'failed' ? (
        <CircleAlert className="h-3 w-3" />
      ) : status === 'completed' ? (
        <CircleCheck className="h-3 w-3" />
      ) : (
        <CircleDashed className="h-3 w-3" />
      )}
      {label}
    </span>
  );
}

/** One line under the header saying why only the card's own preview is shown. */
function FallbackNote({ unsupported, message }: { unsupported: boolean; message?: string }) {
  const { t } = useTranslation();
  return (
    <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
      {unsupported
        ? t('subagent.nodeNeedsUpdate', 'This node needs an update to show the full transcript. Showing what this conversation already has.')
        : t('subagent.transcriptUnavailable', 'The full transcript is not available: {{reason}}', { reason: message || '—' })}
    </div>
  );
}

type AgentViewProps = Omit<SubagentTranscriptDrawerProps, 'target' | 'onClose'> & {
  target: Extract<SubagentViewerTarget, { kind: 'agent' }>;
  onOpenAgent: (agentId: string, title?: string) => void;
};

/**
 * One agent's whole transcript: the task it was given, everything it did and
 * every message it was sent, a page at a time, followed live while it runs.
 * An agent it spawned opens in its place, with the way back above it.
 */
const AgentView = memo(({ target, sessionId, onFileOpen, createDiff, selectedProject, onOpenAgent }: AgentViewProps) => {
  const { t } = useTranslation();
  const { state, loadMore } = useSubagentTranscript({ sessionId, agentId: target.agentId, enabled: true });
  const fallback = target.fallback;

  if (state.phase === 'loading') {
    return <div className="p-4 text-xs text-muted-foreground">{t('subagent.loadingTranscript', 'Reading the agent\'s transcript…')}</div>;
  }

  if (state.phase !== 'ready') {
    // The node cannot serve the transcript: show what the card holds.
    return (
      <div className="space-y-2 p-4 text-xs">
        {state.phase === 'error'
          ? <FallbackNote unsupported={false} message={state.message} />
          : <FallbackNote unsupported={state.phase === 'unsupported'} message={state.phase === 'notFound' ? state.message : undefined} />}
        {fallback?.prompt && <PromptBox prompt={fallback.prompt} />}
        {fallback?.activity && fallback.activity.length > 0 && (
          <SubagentTimeline
            activity={fallback.activity}
            activityCount={fallback.activityCount}
            onFileOpen={onFileOpen}
            createDiff={createDiff}
            selectedProject={selectedProject}
            onOpenAgent={onOpenAgent}
          />
        )}
        {fallback?.result && (
          <div className="rounded border border-border/40 bg-muted/30 p-2">
            <div className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground/60">{t('subagent.result', 'Result')}</div>
            <MarkdownContent content={fallback.result} className="prose prose-sm max-w-none dark:prose-invert" />
          </div>
        )}
      </div>
    );
  }

  const { transcript } = state;
  // The task is shown above the timeline; its first turn repeats it.
  const activity = transcript.prompt && transcript.activity[0]?.kind === 'user' && transcript.activity[0].content === transcript.prompt
    ? transcript.activity.slice(1)
    : transcript.activity;

  return (
    <div className="space-y-2 p-4 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground/70">
        <StatusBadge status={transcript.status} />
        {transcript.model && <span className="uppercase tracking-wide">{transcript.model}</span>}
        <span>{t('subagent.entryCount', { count: transcript.total, defaultValue_one: '{{count}} entry', defaultValue_other: '{{count}} entries' })}</span>
      </div>
      {transcript.prompt && <PromptBox prompt={transcript.prompt} />}
      {activity.length === 0 ? (
        <div className="text-[11px] text-muted-foreground/60">{t('subagent.nothingRecorded', 'Nothing recorded yet')}</div>
      ) : (
        <SubagentTimeline
          activity={activity}
          onFileOpen={onFileOpen}
          createDiff={createDiff}
          selectedProject={selectedProject}
          onOpenAgent={onOpenAgent}
        />
      )}
      {transcript.nextOffset !== null && (
        <button
          type="button"
          onClick={loadMore}
          disabled={state.loadingMore}
          className="rounded-md border border-border/60 px-2.5 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
        >
          {state.loadingMore
            ? t('subagent.loadingMore', 'Loading…')
            : t('subagent.loadMore', 'Load more ({{loaded}} of {{total}})', { loaded: transcript.activity.length, total: transcript.total })}
        </button>
      )}
    </div>
  );
});
AgentView.displayName = 'AgentView';

/** The agent's task, collapsed to a few lines until asked for in full. */
function PromptBox({ prompt }: { prompt: string }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const long = prompt.length > 600 || prompt.split('\n').length > 8;
  return (
    <div className="rounded border border-border/40 bg-muted/40 p-2 text-xs text-muted-foreground">
      <div className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground/60">{t('subagent.task', 'Task')}</div>
      <div className={cn('whitespace-pre-wrap break-words', long && !expanded && 'line-clamp-[8]')}>{prompt}</div>
      {long && (
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          className="mt-1 text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
        >
          {expanded ? t('subagent.showLess', 'Show less') : t('subagent.showAll', 'Show all')}
        </button>
      )}
    </div>
  );
}

/**
 * A backgrounded command's output, tailed live while it runs. The view keeps
 * to the end as output arrives unless the reader has scrolled up to read.
 */
const OutputView = memo(({ target, sessionId }: { target: Extract<SubagentViewerTarget, { kind: 'output' }>; sessionId: string | null }) => {
  const { t } = useTranslation();
  const state = useBackgroundTaskOutput({ sessionId, taskId: target.taskId, enabled: true });
  const scrollRef = useRef<HTMLPreElement>(null);
  const followRef = useRef(true);
  const content = state.phase === 'ready' ? state.output.content : '';

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element && followRef.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [content]);

  if (state.phase === 'loading') {
    return <div className="p-4 text-xs text-muted-foreground">{t('subagent.loadingOutput', 'Reading the command\'s output…')}</div>;
  }

  if (state.phase !== 'ready') {
    return (
      <div className="space-y-2 p-4 text-xs">
        {state.phase === 'error'
          ? <FallbackNote unsupported={false} message={state.message} />
          : <FallbackNote unsupported={state.phase === 'unsupported'} message={state.phase === 'notFound' ? state.message : undefined} />}
        {target.fallbackOutput && (
          <pre className="max-h-[70vh] overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/50 p-2 font-mono text-[11px] text-muted-foreground">
            {target.fallbackOutput}
          </pre>
        )}
      </div>
    );
  }

  const { output } = state;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-4 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground/70">
        <StatusBadge status={output.status} />
        <span className="min-w-0 truncate font-mono" title={output.outputFile}>{output.outputFile}</span>
        {output.truncated && (
          <span>{t('subagent.outputTail', 'Last {{shown}} of {{size}}', { shown: formatBytes(output.content.length), size: formatBytes(output.size) })}</span>
        )}
      </div>
      <pre
        ref={scrollRef}
        onScroll={(event) => {
          const element = event.currentTarget;
          followRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
        }}
        className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/50 p-2 font-mono text-[11px] leading-relaxed text-foreground/90"
      >
        {output.content || t('subagent.noOutputYet', 'No output yet')}
      </pre>
    </div>
  );
});
OutputView.displayName = 'OutputView';

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/**
 * Rendered by ChatInterface once per conversation: a panel on the right
 * (a full-screen sheet on a phone) that shows a subagent's whole transcript
 * or a backgrounded command's output, opened from the agent's card, a
 * command row or a background-task chip. Opening an agent another agent
 * spawned stacks it, and the back arrow returns to the one before.
 */
export const SubagentTranscriptDrawer = memo(({ target, sessionId, onClose, onFileOpen, createDiff, selectedProject }: SubagentTranscriptDrawerProps) => {
  const { t } = useTranslation();
  // The agents drilled into from `root`; a new open starts over from its own.
  const [drilled, setDrilled] = useState<{ root: SubagentViewerTarget | null; nested: SubagentViewerTarget[] }>({ root: null, nested: [] });
  const stack = target ? [target, ...(drilled.root === target ? drilled.nested : [])] : [];
  const setStack = (next: (nested: SubagentViewerTarget[]) => SubagentViewerTarget[]) => {
    setDrilled((previous) => ({ root: target, nested: next(previous.root === target ? previous.nested : []) }));
  };

  const current = stack[stack.length - 1] ?? null;
  const openAgent = (agentId: string, title?: string) => {
    setStack((nested) => [...nested, { kind: 'agent', agentId, title }]);
  };

  const title = current?.title
    || (current?.kind === 'output' ? t('subagent.commandOutput', 'Command output') : t('subagent.agentTranscript', 'Agent transcript'));

  return (
    <Dialog open={Boolean(target && current)} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        wrapperClassName="z-[60]"
        animationClassName="animate-bottom-sheet-content-show sm:animate-none"
        className="left-auto right-0 top-0 flex h-dvh w-full max-w-none translate-x-0 translate-y-0 flex-col overflow-hidden rounded-none border-0 p-0 sm:w-[min(48rem,92vw)] sm:border-l"
      >
        <DialogTitle>{title}</DialogTitle>
        <div className="flex flex-shrink-0 items-center gap-2 border-b border-border/60 px-3 py-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
          {stack.length > 1 && (
            <button
              type="button"
              onClick={() => setStack((nested) => nested.slice(0, -1))}
              aria-label={t('subagent.back', 'Back')}
              title={t('subagent.back', 'Back')}
              className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
          )}
          {current?.kind === 'output'
            ? <TerminalSquare className="h-4 w-4 flex-shrink-0 text-emerald-500" />
            : <Bot className="h-4 w-4 flex-shrink-0 text-purple-500 dark:text-purple-400" />}
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground" title={title}>{title}</span>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('subagent.close', 'Close')}
            title={t('subagent.close', 'Close')}
            className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className={cn('min-h-0 flex-1', current?.kind === 'output' ? 'flex flex-col' : 'overflow-y-auto')}>
          {current?.kind === 'agent' && (
            <AgentView
              // A different agent is a different transcript: start its reading over.
              key={`${stack.length}:${current.agentId}`}
              target={current}
              sessionId={sessionId}
              onFileOpen={onFileOpen}
              createDiff={createDiff}
              selectedProject={selectedProject}
              onOpenAgent={openAgent}
            />
          )}
          {current?.kind === 'output' && (
            <OutputView key={current.taskId} target={current} sessionId={sessionId} />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
});
SubagentTranscriptDrawer.displayName = 'SubagentTranscriptDrawer';
