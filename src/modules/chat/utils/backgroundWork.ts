import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import type { TFunction } from 'i18next';

import type { BackgroundTaskStatus, BackgroundTaskSummary, ChatMessage } from '@/shared/types';
import type { SubagentViewerTarget } from '@/modules/chat/context/SubagentViewerContext';
import {
  describeWorkflowAgent,
  findCurrentWorkflowAgent,
  listRunningBackgroundLaunches,
  ownBackgroundTasks,
  readBackgroundTaskId,
  readBackgroundTaskStatus,
} from '@/modules/chat/utils/backgroundTasks';
import { readBackgroundTaskStops, recordTaskStopRequest, useBackgroundTaskStops } from '@/modules/chat/utils/backgroundTaskStops';
import { parseToolPayload } from '@/modules/chat/utils/messageTransforms';
import { parseWorkflowMeta } from '@/modules/chat/utils/workflowScriptMeta';

/** One task a session launched — agent, workflow, monitor or backgrounded command — as the strip and the header list it. */
export type BackgroundWorkItem = {
  /** The row's tool id, or the task id for a task with no loaded row. */
  key: string;
  taskId?: string;
  /** False when the task lives in a foreign process (e.g. Claude Desktop) CloudCLI cannot stop. */
  canStop: boolean;
  kind: string;
  name: string;
  progress: string;
  title: string;
  /** Undefined for a finished backgrounded command whose outcome nothing reported. */
  status?: BackgroundTaskStatus;
  /** Launched by one of the session's agents rather than by the session itself. */
  nested?: boolean;
  /** Scrolls to its card, or loads the transcript to reach it. None for a nested task. */
  open?: () => void;
  /** Opens the task in the transcript viewer: an agent's transcript, a command's output. */
  view?: () => void;
};

type ListWorkOptions = {
  t: TFunction;
  /** Opens the transcript viewer; null where there is none. */
  openViewer: ((target: SubagentViewerTarget) => void) | null;
  onReveal: (message: ChatMessage) => void;
  onLoadAll: () => void;
};

/** The one-line description the launch was given, as the card reads it. */
function readLaunchDescription(message: ChatMessage): string {
  if (message.workflow?.description) {
    return message.workflow.description;
  }
  const input = parseToolPayload(message.toolInput);
  const { description, summary, script } = input && typeof input === 'object'
    ? (input as { description?: unknown; summary?: unknown; script?: unknown })
    : { description: undefined, summary: undefined, script: undefined };
  if (typeof description === 'string' && description) {
    return description;
  }
  if (typeof summary === 'string' && summary) {
    return summary;
  }
  // The CLI sets a workflow's description in the script's `meta` header, not
  // in the tool input, and reports it back as the run's first summary.
  return typeof script === 'string' ? parseWorkflowMeta(script).description ?? '' : '';
}

/** What one task's chip says: its kind, its name, and how far it has got. */
function describeTask(message: ChatMessage, t: TFunction) {
  const live = message.taskStatus;
  const name = message.toolName === 'Workflow'
    ? message.workflow?.name || live?.workflowName || ''
    : message.subagent?.description || live?.description || '';
  const kind = message.toolName === 'Workflow'
    ? t('workflow.title', 'Workflow')
    : message.toolName === 'Bash'
      ? t('workflow.backgroundCommand', 'Command')
      : message.toolName === 'Monitor'
        ? t('workflow.backgroundMonitor', 'Monitor')
        : t('workflow.backgroundAgent', 'Agent');

  // A workflow reports on each agent it spawned — "2/6 agents · audit:sidebar"
  // says how many have finished and the one it is on. Short of that, its own
  // summary, unless it merely restates the launch's description (a workflow's
  // progress opens with it) or the chip's name — that says nothing new and it
  // is long. An agent reports only what it has spent. The history-loaded agent
  // counts stand in for a workflow the live stream has not described yet.
  let agentsProgress = '';
  if (live?.agents?.length) {
    const finished = live.agents.filter((agent) => agent.state === 'done' || agent.state === 'failed').length;
    const current = findCurrentWorkflowAgent(live.agents);
    agentsProgress = t('workflow.agentsProgress', { finished, count: live.agents.length, defaultValue_one: '{{finished}}/{{count}} agent', defaultValue_other: '{{finished}}/{{count}} agents' });
    if (current) {
      agentsProgress += ` · ${describeWorkflowAgent(current)}`;
    }
  }
  const description = readLaunchDescription(message);
  const summary = live?.summary && live.summary !== description && live.summary !== name ? live.summary : '';
  const progress = agentsProgress
    || summary
    || (live?.usage ? `${live.usage.toolUses} ${live.usage.toolUses === 1 ? 'tool' : 'tools'}` : '')
    || (message.workflow && message.workflow.agentCounts.total > 0
      ? `${message.workflow.agentCounts.completed + message.workflow.agentCounts.failed}/${message.workflow.agentCounts.total}`
      : '');

  return { kind, name, progress };
}

/**
 * What the viewer shows for a launch row: an agent's transcript (with the
 * card's own timeline to fall back on), a backgrounded command's output, or
 * nothing — a workflow's agents are opened from its card.
 */
function readRowViewTarget(message: ChatMessage, title: string): SubagentViewerTarget | null {
  if (message.toolName === 'Workflow' || message.toolName === 'Monitor') {
    return null;
  }
  const taskId = readBackgroundTaskId(message);
  if (message.toolName === 'Bash') {
    return taskId
      ? { kind: 'output', taskId, title, fallbackOutput: typeof message.toolResult?.content === 'string' ? message.toolResult.content : undefined }
      : null;
  }
  const agentId = message.subagent?.id ?? taskId;
  return agentId
    ? {
      kind: 'agent',
      agentId,
      title,
      fallback: {
        activity: message.subagentActivity,
        activityCount: message.subagent?.activityCount,
        status: message.subagent?.status,
        model: message.subagent?.model,
      },
    }
    : null;
}

/** What the viewer shows for a task known only from the activity map. */
function readTaskViewTarget(task: BackgroundTaskSummary, title: string): SubagentViewerTarget | null {
  if (task.taskType === 'local_bash') {
    return { kind: 'output', taskId: task.taskId, title };
  }
  return task.taskType === 'local_agent' ? { kind: 'agent', agentId: task.taskId, title } : null;
}

function taskKind(taskType: string | undefined, t: TFunction): string {
  return taskType === 'local_workflow'
    ? t('workflow.title', 'Workflow')
    : taskType === 'local_bash'
      ? t('workflow.backgroundCommand', 'Command')
      : t('workflow.backgroundAgent', 'Agent');
}

/**
 * The tasks a session has running: the launch rows whose task still runs,
 * plus the tasks the activity map lists whose row is not loaded (or is loaded
 * without a word on its task). Tasks the server said have ended are left out.
 * The tasks its agents launched are listed only when nothing else runs,
 * unless `includeNested` asks for all of them.
 */
export function listRunningWork(
  messages: ChatMessage[],
  tasks: BackgroundTaskSummary[] | undefined,
  ended: ReadonlySet<string>,
  { t, openViewer, onReveal, onLoadAll }: ListWorkOptions,
  { includeNested = false }: { includeNested?: boolean } = {},
): BackgroundWorkItem[] {
  const viewWith = (target: SubagentViewerTarget | null) => (openViewer && target ? () => openViewer(target) : undefined);
  // A loaded row that has a word on its task — settled or not — is the word;
  // a task whose row is not loaded, or is loaded without one (a backgrounded
  // command's launch row from history says nothing until the poll does), is
  // drawn from the map.
  const settledToolIds = new Set(
    messages.filter((message) => readBackgroundTaskStatus(message) !== undefined).map((message) => message.toolId),
  );
  const taskByToolUseId = new Map<string, BackgroundTaskSummary>();
  const taskById = new Map<string, BackgroundTaskSummary>();
  for (const task of tasks ?? []) {
    if (task.toolUseId) taskByToolUseId.set(task.toolUseId, task);
    if (task.taskId) taskById.set(task.taskId, task);
  }
  const fromMap = (includeNested ? tasks ?? [] : ownBackgroundTasks(tasks ?? [])).filter((task) => !settledToolIds.has(task.toolUseId));

  const listed: BackgroundWorkItem[] = [
    ...listRunningBackgroundLaunches(messages).map((message) => {
      const { kind, name, progress } = describeTask(message, t);
      const taskId = readBackgroundTaskId(message);
      const matchedTask = taskByToolUseId.get(message.toolId) ?? (taskId ? taskById.get(taskId) : undefined);
      return {
        key: message.toolId,
        taskId,
        canStop: matchedTask?.canStop !== false,
        kind,
        name,
        progress,
        title: [kind, name, progress].filter(Boolean).join(' · '),
        status: 'running' as const,
        open: () => onReveal(message),
        view: viewWith(readRowViewTarget(message, [kind, name].filter(Boolean).join(' · '))),
      };
    }),
    ...fromMap.map((task) => {
      const kind = taskKind(task.taskType, t);
      const name = task.workflowName ?? task.description;
      const label = [kind, name].filter(Boolean).join(' · ');
      return {
        key: task.taskId,
        taskId: task.taskId,
        canStop: task.canStop !== false,
        kind,
        name,
        progress: '',
        // Launched by one of the session's agents: its row is in that agent's
        // transcript, so no page of this one will ever hold it.
        title: task.nested
          ? `${label} · ${t('workflow.taskOfAgent', 'Launched by one of this session\'s agents')}`
          : `${label} · ${t('workflow.taskRowNotLoaded', 'Launched earlier in this conversation; click to load it')}`,
        status: 'running' as const,
        ...(task.nested ? { nested: true } : {}),
        open: task.nested ? undefined : onLoadAll,
        // A nested task has no card here, but its transcript or output is still on the node.
        view: viewWith(readTaskViewTarget(task, label)),
      };
    }),
  ];
  // The server has said these are not running, whatever the rows still say.
  return listed.filter((item) => !item.taskId || !ended.has(item.taskId));
}

/** A row that launched an agent, a workflow, a monitor or a backgrounded command. */
function isLaunchRow(message: ChatMessage): message is ChatMessage & { toolId: string } {
  if (!message.isToolUse || !message.toolId) {
    return false;
  }
  return Boolean(message.subagent || message.workflow || message.taskStatus)
    || message.toolName === 'Monitor'
    || (message.toolName === 'Bash' && readBackgroundTaskId(message) !== undefined);
}

/** How many finished tasks the header lists, newest first. */
const MAX_FINISHED_WORK = 20;

/**
 * The tasks of the loaded transcript that are no longer running, newest first:
 * the agents a session spawned — foreground or background — its workflows and
 * its backgrounded commands, each openable in the viewer.
 */
export function listFinishedWork(
  messages: ChatMessage[],
  running: BackgroundWorkItem[],
  { t, openViewer, onReveal }: ListWorkOptions,
): BackgroundWorkItem[] {
  const runningKeys = new Set(running.flatMap((item) => [item.key, item.taskId].filter(Boolean) as string[]));
  const finished: BackgroundWorkItem[] = [];
  for (let index = messages.length - 1; index >= 0 && finished.length < MAX_FINISHED_WORK; index -= 1) {
    const message = messages[index];
    if (!isLaunchRow(message) || runningKeys.has(message.toolId)) {
      continue;
    }
    const taskId = readBackgroundTaskId(message);
    if (taskId && runningKeys.has(taskId)) {
      continue;
    }
    const described = describeTask(message, t);
    const kind = described.kind;
    // With no live word left, the launch's own description says what it did.
    const name = described.name || readLaunchDescription(message);
    const status = readBackgroundTaskStatus(message);
    const target = readRowViewTarget(message, [kind, name].filter(Boolean).join(' · '));
    finished.push({
      key: message.toolId,
      taskId,
      canStop: false,
      kind,
      name,
      progress: '',
      title: [kind, name].filter(Boolean).join(' · '),
      // A row the transcript still calls running is one whose task the server says has ended.
      status: status === 'running' ? 'stopped' : status,
      open: () => onReveal(message),
      view: openViewer && target ? () => openViewer(target) : undefined,
    });
  }
  return finished;
}

/** A session's background work as the workspace header shows it. */
export type SessionBackgroundWork = {
  running: BackgroundWorkItem[];
  finished: BackgroundWorkItem[];
  /** Asks the node to stop one task; absent before the session exists. */
  stop?: (taskId: string) => void;
};

const published = new Map<string, SessionBackgroundWork>();
const listeners = new Set<() => void>();

function publish(sessionId: string, work: SessionBackgroundWork | null): void {
  if (work) {
    published.set(sessionId, work);
  } else if (!published.delete(sessionId)) {
    return;
  }
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The background work the open chat has published for a session, for the
 * workspace header, which sits outside the chat and its transcript. Null while
 * no chat shows that session.
 */
export function useSessionBackgroundWork(sessionId: string | null | undefined): SessionBackgroundWork | null {
  return useSyncExternalStore(subscribe, () => (sessionId ? published.get(sessionId) ?? null : null));
}

type PublishOptions = {
  /** False for a side chat, whose work is not the session's. */
  enabled: boolean;
  sessionId: string | null;
  messages: ChatMessage[];
  tasks: BackgroundTaskSummary[] | undefined;
  sendMessage: (message: unknown) => void;
  openViewer: ((target: SubagentViewerTarget) => void) | null;
  onReveal: (message: ChatMessage) => void;
  onLoadAll: () => void;
  t: TFunction;
};

/**
 * Used by ChatInterface to hand its session's tasks to the workspace header.
 * A new list is published only when what it shows changes, not on every
 * streamed token; the actions it carries reach the chat's current rows
 * through a ref, so they never act on a stale one.
 */
export function usePublishSessionBackgroundWork({
  enabled,
  sessionId,
  messages,
  tasks,
  sendMessage,
  openViewer,
  onReveal,
  onLoadAll,
  t,
}: PublishOptions): void {
  const stops = useBackgroundTaskStops(enabled ? sessionId : null);
  const options = { t, openViewer, onReveal, onLoadAll };
  // The header lists every task, an agent's own commands too; the strip keeps to the session's.
  const running = enabled && sessionId ? listRunningWork(messages, tasks, stops.ended, options, { includeNested: true }) : [];
  const finished = enabled && sessionId ? listFinishedWork(messages, running, options) : [];

  const latest = useRef({ running, finished, sendMessage });
  // Before the publishing effect below reads it, and before any click can.
  useLayoutEffect(() => {
    latest.current = { running, finished, sendMessage };
  });

  const signature = JSON.stringify(
    [...running, ...finished].map((item) => [item.key, item.taskId, item.status, item.nested, item.kind, item.name, item.progress, item.canStop, Boolean(item.open), Boolean(item.view)]),
  );

  useEffect(() => {
    if (!enabled || !sessionId) {
      return;
    }
    const act = (key: string, action: 'open' | 'view') => () => {
      const { running: currentRunning, finished: currentFinished } = latest.current;
      [...currentRunning, ...currentFinished].find((item) => item.key === key)?.[action]?.();
    };
    const route = (item: BackgroundWorkItem): BackgroundWorkItem => ({
      ...item,
      open: item.open ? act(item.key, 'open') : undefined,
      view: item.view ? act(item.key, 'view') : undefined,
    });
    publish(sessionId, {
      running: latest.current.running.map(route),
      finished: latest.current.finished.map(route),
      stop: (taskId: string) => {
        if (readBackgroundTaskStops(sessionId).stopping.has(taskId)) {
          return;
        }
        recordTaskStopRequest(sessionId, taskId);
        latest.current.sendMessage({ type: 'chat.stop-task', sessionId, taskId });
      },
    });
  }, [enabled, sessionId, signature]);

  useEffect(() => {
    if (!enabled || !sessionId) {
      return undefined;
    }
    return () => publish(sessionId, null);
  }, [enabled, sessionId]);
}

/** For tests: forgets every published session. */
export function resetPublishedBackgroundWork(): void {
  published.clear();
  listeners.forEach((listener) => listener());
}
