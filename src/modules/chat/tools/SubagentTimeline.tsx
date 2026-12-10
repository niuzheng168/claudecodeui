import { memo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Bot, Brain, MessageSquareText, UserRound } from 'lucide-react';

import type { DiffLine, Project, SubagentActivity } from '@/shared/types';
import { cn } from '@/shared/utils';
import { MarkdownContent } from '@/modules/chat/tools/ContentRenderers/MarkdownContent';
import { ToolRenderer } from '@/modules/chat/tools/ToolRenderer';
import { useIsExportingTranscript } from '@/modules/chat/context/TranscriptRenderContext';

type SubagentTimelineProps = {
  activity: SubagentActivity[];
  /** Total entries the agent recorded, which exceeds `activity` when a long run was truncated for transport. */
  activityCount?: number;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  selectedProject?: Project | null;
  /** Opens the transcript of an agent this one spawned; absent where no viewer exists. */
  onOpenAgent?: (agentId: string, title?: string) => void;
  /** Opens this agent's full transcript, offered where the preview leaves steps out. */
  onOpenFull?: () => void;
};

/**
 * How many timeline entries are drawn before the "show more" step. A single
 * entry can expand into a diff viewer, so an agent with a long run would
 * otherwise mount hundreds of tool renderers the moment it is opened.
 */
const INITIALLY_RENDERED_ACTIVITIES = 25;

/**
 * A turn the agent was sent: its task, or a follow-up from the agent that
 * spawned it. Only the full transcript carries these.
 */
const SubagentUserTurn = memo(({ activity }: { activity: SubagentActivity }) => {
  const { t } = useTranslation();
  return (
    <div className="my-1.5 rounded-md border border-border/50 bg-muted/40 px-2.5 py-1.5">
      <div className="mb-0.5 flex items-center gap-1 text-[10px] uppercase tracking-wide text-muted-foreground/60">
        <UserRound className="h-3 w-3" />
        {t('subagent.sentToAgent', 'Sent to the agent')}
      </div>
      <div className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground/90">{activity.content}</div>
    </div>
  );
});
SubagentUserTurn.displayName = 'SubagentUserTurn';

/** What a nested agent's entry is called on its open button: its description, else its task's head. */
function describeSpawnedAgent(input: unknown): string | undefined {
  let parsed = input;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return undefined;
    }
  }
  const record = parsed && typeof parsed === 'object' ? parsed as { description?: unknown; prompt?: unknown } : {};
  const text = typeof record.description === 'string' && record.description
    ? record.description
    : typeof record.prompt === 'string' ? record.prompt.split('\n', 1)[0] : '';
  return text.trim() || undefined;
}

/** One prose or reasoning entry from the agent's own narration; its prose is Markdown, like the main thread's. */
const SubagentNote = memo(({ activity }: { activity: SubagentActivity }) => {
  const isThinking = activity.kind === 'thinking';
  const Icon = isThinking ? Brain : MessageSquareText;

  return (
    <div className="flex gap-2 py-1">
      <Icon className={cn('mt-0.5 h-3 w-3 flex-shrink-0', isThinking ? 'text-muted-foreground/50' : 'text-muted-foreground/70')} />
      {isThinking ? (
        <div className="min-w-0 flex-1 whitespace-pre-wrap break-words text-xs italic leading-relaxed text-muted-foreground/70">
          {activity.content}
        </div>
      ) : (
        <MarkdownContent
          content={activity.content ?? ''}
          className="prose prose-sm min-w-0 max-w-none flex-1 break-words text-xs leading-relaxed text-muted-foreground dark:prose-invert prose-p:my-1 prose-headings:my-1.5 prose-ul:my-1 prose-li:my-0"
        />
      )}
    </div>
  );
});
SubagentNote.displayName = 'SubagentNote';

/**
 * Rendered by SubagentPanel and WorkflowPanel for an agent's recorded
 * timeline — tool calls through the same router the main thread uses, prose
 * and reasoning as notes — with a "show more" step for long runs and a note
 * for the entries the backend left out of a truncated one.
 *
 * Only mount it while its panel is open: a run of a hundred tools is a
 * hundred tool renderers.
 */
export const SubagentTimeline = memo(({
  activity,
  activityCount,
  onFileOpen,
  createDiff,
  selectedProject,
  onOpenAgent,
  onOpenFull,
}: SubagentTimelineProps) => {
  const { t } = useTranslation();
  const isExporting = useIsExportingTranscript();
  // Raised by the "show more" step so a long run can be inspected in full
  // without paying for it up front.
  const [renderLimit, setRenderLimit] = useState(INITIALLY_RENDERED_ACTIVITIES);
  const effectiveRenderLimit = isExporting ? Number.POSITIVE_INFINITY : renderLimit;

  // The backend truncates very long timelines for transport; say so rather
  // than implying the agent stopped where the list does.
  const untransmittedCount = Math.max(0, (activityCount ?? activity.length) - activity.length);
  const visibleEntries = activity.slice(0, effectiveRenderLimit);
  const hiddenCount = activity.length - visibleEntries.length;

  return (
    <>
      {visibleEntries.length > 0 && (
        <div className="border-l border-border/60 pl-2">
          {visibleEntries.map((entry, index) => (
            entry.kind === 'tool' ? (
              <div key={entry.toolId ?? `activity-${index}`}>
                {/* Rendered through the same router the main thread uses, so a
                    subagent's shell command or diff looks exactly like one the
                    top-level agent ran. */}
                <ToolRenderer
                  toolName={entry.toolName || 'UnknownTool'}
                  toolInput={entry.toolInput}
                  toolResult={entry.toolResult}
                  toolId={entry.toolId}
                  mode="input"
                  onFileOpen={onFileOpen}
                  createDiff={createDiff}
                  selectedProject={selectedProject}
                />
                {entry.agentId && onOpenAgent && !isExporting && (
                  <button
                    type="button"
                    onClick={() => onOpenAgent(entry.agentId!, describeSpawnedAgent(entry.toolInput))}
                    className="mb-1 ml-1 flex items-center gap-1 text-[11px] text-purple-600 underline-offset-2 hover:underline dark:text-purple-300"
                  >
                    <Bot className="h-3 w-3" />
                    {t('subagent.openNestedAgent', 'Open this agent\'s transcript')}
                  </button>
                )}
              </div>
            ) : entry.kind === 'user' ? (
              <SubagentUserTurn key={`activity-${index}`} activity={entry} />
            ) : (
              <SubagentNote key={`activity-${index}`} activity={entry} />
            )
          ))}
        </div>
      )}

      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => setRenderLimit((previous) => previous + INITIALLY_RENDERED_ACTIVITIES * 4)}
          className="text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
        >
          {t('subagent.showMoreSteps', { count: hiddenCount, defaultValue_one: 'Show {{count}} more step', defaultValue_other: 'Show {{count}} more steps' })}
        </button>
      )}

      {untransmittedCount > 0 && hiddenCount === 0 && (
        <div className="text-[11px] text-muted-foreground/60">
          {/* History keeps an agent's newest steps, so what it leaves out came first. */}
          {t('subagent.earlierStepsOmitted', { count: untransmittedCount, defaultValue_one: '{{count}} earlier step is not included', defaultValue_other: '{{count}} earlier steps are not included' })}
          {onOpenFull && !isExporting && (
            <>
              {' · '}
              <button
                type="button"
                onClick={onOpenFull}
                className="text-purple-600 underline-offset-2 hover:underline dark:text-purple-300"
              >
                {t('subagent.viewFullTranscript', 'View full transcript')}
              </button>
            </>
          )}
        </div>
      )}
    </>
  );
});
SubagentTimeline.displayName = 'SubagentTimeline';
