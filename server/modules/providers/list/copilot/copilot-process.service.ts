import { randomUUID } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { CopilotClient, CopilotSession, PermissionRequest, PermissionRequestResult, SessionEvent } from '@microsoft/copilot-sdk';

import {
  createNotificationEvent, notifyBackgroundWorkCompleted, notifyUserIfEnabled,
} from '@/modules/notifications/index.js';
import {
  closeCopilotClient, copilotDirectory, onCopilotRuntimeExit, openCopilotClient, requireCopilotCredential,
} from '@/modules/providers/list/copilot/copilot-client.service.js';
import {
  COPILOT_COMMAND, COPILOT_COMMAND_OUTPUT, COPILOT_CUT_OFF_ANSWER, CopilotEventReader, readCopilotTranscript,
} from '@/modules/providers/list/copilot/copilot-events.service.js';
import type { CopilotEvent, CopilotTask } from '@/modules/providers/list/copilot/copilot-events.service.js';
import type { CopilotContextTier } from '@/modules/providers/list/copilot/copilot-models.provider.js';
import {
  approvesCopilotRequest, copilotPrompts, describeCopilotRequest, toCopilotDecision,
} from '@/modules/providers/list/copilot/copilot-permissions.service.js';
import { copilotHome, copilotSessionDirectory, copilotTranscriptPath } from '@/modules/providers/list/copilot/copilot-settings.service.js';
import { toCopilotQuestion } from '@/modules/providers/list/copilot/copilot-tools.service.js';
import { CopilotUsageMeter } from '@/modules/providers/list/copilot/copilot-usage.service.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import { getGlobalImageAssetsDir } from '@/shared/image-attachments.js';
import {
  MCP_ELICITATION_TOOL_NAME, createCompleteMessage, createNormalizedMessage, errorMessage,
  readObjectRecord, sideChatNote, stripAnsiSequences, toElicitationResult,
} from '@/shared/index.js';
import type { AnyRecord, NormalizedMessage } from '@/shared/index.js';
import type {
  BackgroundTaskSummary, ProviderPermissionDecision, ProviderRuntimeContext, ProviderRuntimeWriter, ScheduledTaskSummary,
} from '@/shared/types.js';

/** How a session answers from its next turn on. A running session takes all of it without a restart. */
export type CopilotSettings = {
  /** Undefined leaves the choice to Copilot. */
  model?: string;
  effort?: string;
  contextTier: CopilotContextTier;
  permissionMode: 'manual' | 'assisted' | 'allow-all';
  agentMode: 'interactive' | 'plan' | 'autopilot';
  /** Approved without asking: looking around the workspace, and editing in it. */
  approveReads: boolean;
  approveEdits: boolean;
};

type Attachment = { type: 'file'; path: string; displayName?: string };

type Turn = {
  /** Copilot repeats this on the prompt's transcript row; the client's own send receipt when it is one. */
  clientTurnId: string;
  /** The runtime took the prompt up. Until then it may be finishing a turn it started itself. */
  started: boolean;
  aborted: boolean;
  failure: string | null;
  /** The failure is already on screen as an error row. */
  failureShown: boolean;
  graceTimer?: ReturnType<typeof setTimeout>;
  finish(): void;
};

type OpenOptions = {
  /** The session's ID in Codey. */
  key: string;
  /** The conversation to continue, or null to start one. */
  nativeId: string | null;
  cwd: string;
  settings: CopilotSettings;
  skillDirectories: string[];
  writer: ProviderRuntimeWriter;
  /** Names a new session's project for its memory hook. */
  memoryLaunchId?: string;
  unattended: boolean;
  startFollowUpRun?: ProviderRuntimeContext['startFollowUpRun'];
  sideChatOf?: string | null;
  sessionName?: string | null;
};

/** How long a session's process stays up for its next turn. */
const IDLE_TIMEOUT_MS = 10 * 60_000;
const MAX_IDLE_PROCESSES = 3;
/** Silence after which background work is taken for stuck. */
const SILENCE_CEILING_MS = 30 * 60_000;
const ABORT_WAIT_MS = 5_000;
/** A message sent into a turn's last moments starts another one; the turn waits this long for it. */
const STEER_GRACE_MS = 15_000;
const TRANSCRIPT_WAIT_MS = 1_500;
const TRANSCRIPT_POLL_MS = 25;
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const SCHEDULED_PROMPT_MAX_CHARS = 200;
const MAX_TASK_OUTPUT_CHARS = 1024 * 1024;

const UNATTENDED_ANSWER = 'Nobody is watching this session. Decide yourself, and say what you assumed.';
const STARTS_TURN = new Set(['assistant.turn_start', 'user.message', 'system.notification']);
const TASK_STATUS: Record<string, CopilotTask['status']> = { completed: 'completed', idle: 'completed', failed: 'failed', cancelled: 'stopped' };

function describeSchedule(entry: { cron?: string; intervalMs?: number; at?: number; nextRunAt: string }): string {
  if (entry.cron) return entry.cron;
  if (!entry.intervalMs) return new Date(entry.at ?? entry.nextRunAt).toISOString();
  const minutes = entry.intervalMs / 60_000;
  return minutes >= 60 && minutes % 60 === 0 ? `every ${minutes / 60}h` : minutes >= 1 ? `every ${Math.round(minutes)}m` : `every ${Math.round(entry.intervalMs / 1000)}s`;
}

const processes = new Map<string, CopilotProcess>();
/** Processes on their way out. A session is not opened again until its last one has written its transcript. */
const exiting = new Map<string, Promise<void>>();

/**
 * The Copilot runtime serving one session. It outlives a turn: the next one
 * starts without loading the conversation again, and background commands,
 * agents and scheduled prompts keep running in it. What it does between
 * Codey's turns gets a run of its own, so the session shows as busy.
 */
export class CopilotProcess {
  readonly key: string;
  readonly nativeId: string;
  readonly cwd: string;
  readonly startedAt = Date.now();
  /** Running commands' output so far, by the call that started them. */
  readonly outputs = new Map<string, string>();
  retired = false;
  ended: Promise<void> = Promise.resolve();

  private session!: CopilotSession;
  private readonly reader: CopilotEventReader;
  private readonly meter = new CopilotUsageMeter();
  private settings: CopilotSettings;
  private writer: ProviderRuntimeWriter;
  private turn: Turn | null = null;
  /** Messages sent into a running turn that it has not taken up yet, with the row ID a direct sender waits for. */
  private readonly steers = new Map<string, string | null>();
  private followUp = false;
  /** One of Copilot's own commands ran since the settings were applied, and may have changed them. */
  private settingsUncertain = false;
  /** Copilot is running a turn, whoever started it. */
  private busy = false;
  private waitedForWork = false;
  private schedules: ScheduledTaskSummary[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastActiveAt = Date.now();
  private sideQuestion: { requestId: string | null; onChunk?: (text: string) => void } | null = null;
  private sideQuestions: Promise<unknown> = Promise.resolve();
  private idleWaiters: Array<() => void> = [];
  /** The event this process announced itself with, to tell it from another one's. */
  private openedBy = '"no event yet"';
  private transcriptOffset = 0;
  /** The latest event that belongs in the transcript. */
  private lastWritten = '';

  private constructor(private readonly client: CopilotClient, private readonly options: OpenOptions) {
    this.key = options.key;
    this.nativeId = options.nativeId ?? randomUUID();
    this.cwd = options.cwd;
    this.settings = options.settings;
    this.writer = options.writer;
    this.reader = new CopilotEventReader({ sessionId: this.nativeId, nativeId: this.nativeId, live: true });
  }

  /** Starts the runtime and opens the session in it, new or continued. */
  static async open(options: OpenOptions): Promise<CopilotProcess> {
    await exiting.get(options.key);
    const client = await openCopilotClient({
      credential: await requireCopilotCredential(), workingDirectory: options.cwd,
      env: { CODEY_SESSION_ID: options.key, ...(options.memoryLaunchId ? { CODEY_MEMORY_LAUNCH_ID: options.memoryLaunchId } : {}) },
    });
    const proc = new CopilotProcess(client, options);
    try {
      await proc.connect();
    } catch (error) {
      proc.retired = true;
      void closeCopilotClient(client);
      // The account may have been signed out, or switched, since it was looked up.
      if (/authenticat|unauthori[sz]ed|401/i.test(errorMessage(error))) copilotDirectory.reset();
      throw error;
    }
    processes.set(proc.key, proc);
    onCopilotRuntimeExit(client, () => proc.onRuntimeExit());
    proc.settle();
    return proc;
  }

  private async connect(): Promise<void> {
    const { nativeId, settings } = this;
    if (this.options.nativeId) {
      // What others added before this process opened the conversation, it reads now.
      this.transcriptOffset = (await stat(copilotTranscriptPath(nativeId))).size;
      // Earlier tool calls, plans and checklists are what this turn's events refer back to.
      for (const event of await readCopilotTranscript(copilotTranscriptPath(nativeId))) {
        this.reader.read(event);
        this.meter.observe(event);
      }
    }
    const config = {
      ...(settings.model ? { model: settings.model } : {}),
      workingDirectory: this.cwd,
      clientName: 'codey',
      enableConfigDiscovery: true,
      // Opening a project in Codey is the consent Copilot's terminal asks for: its MCP servers, hooks and skills load.
      filesystem: { trustWorkingDirectory: 'session' as const },
      hooks: {
        enableRepositoryHooks: true,
        ...(this.options.sideChatOf ? { handlers: { onUserPromptSubmitted: this.sideChatHook(this.options.sideChatOf) } } : {}),
      },
      inference: { contextTier: settings.contextTier, ...(settings.effort ? { reasoningEffort: settings.effort as never } : {}) },
      tools: { manageScheduleEnabled: true },
      skills: { directories: this.options.skillDirectories },
      permissions: { mode: settings.permissionMode, onRequest: (request: PermissionRequest) => this.decide(request) },
      interaction: {
        // Answers in the person's own words only fit this form of the question tool.
        askUserVariant: 'legacy' as const,
        onUserInputRequest: (request: { question: string; choices?: string[] }) => this.answerQuestion(request),
        onExitPlanModeRequest: (request: { summary: string; planContent?: string }) => this.approvePlan(request),
        ...(this.options.unattended ? {} : { onElicitationRequest: (request: AnyRecord) => this.fillForm(request) }),
      },
      events: { streaming: true, includeSubAgentStreamingEvents: false, onEvent: (event: SessionEvent) => this.onEvent(event as unknown as CopilotEvent) },
    };
    this.session = this.options.nativeId
      ? await this.client.resumeSession(nativeId, config)
      : await this.client.createSession({ ...config, sessionId: nativeId });
    // A continued conversation keeps the mode it was left in.
    if (await this.session.rpc.mode.get() !== settings.agentMode) await this.session.rpc.mode.set({ mode: settings.agentMode });
    void this.refreshSchedules();
  }

  /** Beside the prompt, not in the system prompt: that would cost the side chat the cached history it was forked for. */
  private sideChatHook(parent: string) {
    let told = false;
    return () => {
      if (told) return;
      told = true;
      return { additionalContext: sideChatNote(parent) };
    };
  }

  get isBusy(): boolean { return this.busy || this.turn !== null; }

  get canSteer(): boolean { return !this.retired && this.busy && !this.turn?.aborted; }

  /** Applies what changed since the last turn. */
  async configure(settings: CopilotSettings): Promise<void> {
    const previous: Partial<CopilotSettings> = this.settingsUncertain ? {} : this.settings;
    if (settings.model && (settings.model !== previous.model || settings.effort !== previous.effort || settings.contextTier !== previous.contextTier)) {
      await this.session.setModel(settings.model, {
        contextTier: settings.contextTier, ...(settings.effort ? { reasoningEffort: settings.effort as never } : {}),
      });
    }
    if (settings.permissionMode !== previous.permissionMode) await this.session.rpc.permissions.setMode({ mode: settings.permissionMode });
    if (settings.agentMode !== previous.agentMode) await this.session.rpc.mode.set({ mode: settings.agentMode });
    this.settings = settings;
    this.settingsUncertain = false;
  }

  /**
   * Whether a terminal or an editor continued the conversation since this
   * process last looked, in which case it holds an outdated one.
   */
  async wasContinuedElsewhere(): Promise<boolean> {
    const file = await open(copilotTranscriptPath(this.nativeId)).catch(() => null);
    if (!file) return false;
    try {
      const { size } = await file.stat();
      const appended = Buffer.alloc(Math.max(0, size - this.transcriptOffset));
      await file.read(appended, 0, appended.length, this.transcriptOffset);
      this.transcriptOffset = size;
      return appended.toString('utf8').split('\n')
        .some((line) => line.startsWith('{"type":"session.resume"') && !line.includes(this.openedBy));
    } finally {
      await file.close();
    }
  }

  /** Runs one turn to its end. Resolves when Copilot is done with it, however it ended. */
  async runTurn(input: {
    writer: ProviderRuntimeWriter; prompt: string; displayPrompt?: string; attachments: Attachment[]; clientTurnId: string;
  }): Promise<{ aborted: boolean; failure: string | null; failureShown: boolean }> {
    const { turn, done } = this.beginTurn(input.writer, input.clientTurnId);
    try {
      await this.session.send({
        prompt: input.prompt, clientTurnId: input.clientTurnId,
        ...(input.displayPrompt ? { displayPrompt: input.displayPrompt } : {}),
        ...(input.attachments.length ? { attachments: input.attachments } : {}),
      });
    } catch (error) {
      turn.failure ??= errorMessage(error);
      this.finishTurn(turn);
    }
    await done;
    return turn;
  }

  /** `/compact`: a turn with no prompt, over when the summary has replaced the conversation. */
  async compact(writer: ProviderRuntimeWriter, instructions: string): Promise<{ aborted: boolean; failure: string | null; failureShown: boolean }> {
    const { turn } = this.beginTurn(writer, randomUUID());
    turn.started = true;
    try {
      await this.session.rpc.log({ message: `/compact ${instructions}`.trim(), type: COPILOT_COMMAND });
      const result = await this.session.rpc.history.compact({ trigger: 'manual', ...(instructions ? { customInstructions: instructions } : {}) });
      if (!result.success) turn.failure ??= 'Copilot found nothing to compact in this conversation.';
    } catch (error) {
      turn.failure ??= errorMessage(error);
    }
    this.finishTurn(turn);
    return turn;
  }

  /**
   * Runs one of Copilot's own slash commands. Gives back the prompt it stands
   * for, or null when it has answered; undefined means there is no such command.
   */
  async invokeCommand(writer: ProviderRuntimeWriter, name: string, input: string): Promise<{ prompt: string; displayPrompt: string } | null | undefined> {
    const { commands } = await this.session.rpc.commands.list({ includeBuiltins: true, includeSkills: true, includeClientCommands: false });
    if (!commands.some((command) => command.name === name || command.aliases?.includes(name))) return undefined;
    this.writer = writer;
    this.settingsUncertain = true;
    const result = await this.session.rpc.commands.invoke({ name, ...(input ? { input } : {}) });
    if (result.kind === 'agent-prompt') {
      if (result.mode && result.mode !== this.settings.agentMode) await this.session.rpc.mode.set({ mode: result.mode });
      return { prompt: result.prompt, displayPrompt: result.displayPrompt };
    }
    const text = result.kind === 'text' ? (result.markdown || !result.text.includes('\n') ? result.text : `\`\`\`text\n${stripAnsiSequences(result.text)}\n\`\`\``)
      : result.kind === 'completed' ? result.message ?? 'Done.'
        : result.kind === 'select-subcommand'
          ? [result.title, ...result.options.map((option) => `- \`/${result.command} ${option.name}\` ${option.description ?? ''}`)].join('\n')
          : `/${name} works only in Copilot's own terminal.`;
    // Kept in the transcript, or both would be gone at the next reload.
    await this.session.rpc.log({ message: `/${name} ${input}`.trim(), type: COPILOT_COMMAND });
    await this.session.rpc.log({ message: text, type: COPILOT_COMMAND_OUTPUT });
    return null;
  }

  /**
   * Waits for the transcript to have everything seen so far. Copilot writes it
   * a moment behind its events, and a page that reads it when the turn ends
   * would find the end of the answer missing.
   */
  async written(): Promise<void> {
    const file = await open(copilotTranscriptPath(this.nativeId)).catch(() => null);
    if (!file) return;
    try {
      const deadline = Date.now() + TRANSCRIPT_WAIT_MS;
      for (;;) {
        const { size } = await file.stat();
        const tail = Buffer.alloc(Math.min(size, TRANSCRIPT_TAIL_BYTES));
        await file.read(tail, 0, tail.length, size - tail.length);
        if (tail.includes(this.lastWritten) || Date.now() > deadline || this.retired) return;
        await delay(TRANSCRIPT_POLL_MS);
      }
    } finally {
      await file.close();
    }
  }

  /** Adds a message to the turn under way. `rowId` asks for the row to be sent back once it is taken up. */
  async steer(prompt: string, attachments: Attachment[], clientTurnId: string, rowId: string | null): Promise<void> {
    this.steers.set(clientTurnId, rowId);
    try {
      await this.session.send({ prompt, clientTurnId, mode: 'immediate', ...(attachments.length ? { attachments } : {}) });
    } catch (error) {
      this.steers.delete(clientTurnId);
      throw error;
    }
  }

  /** Stops the turn under way and leaves the process, and its background work, running. */
  async abort(): Promise<void> {
    const { turn } = this;
    if (turn) turn.aborted = true;
    // The gateway ends the run it aborted, so a turn Copilot started itself must not.
    this.followUp = false;
    copilotPrompts.withdraw(this.key, 'aborted');
    const idle = new Promise<void>((resolve) => { this.idleWaiters.push(resolve); });
    // A message still queued would start the next turn right after this one.
    await this.session.rpc.queue.clear().catch(() => {});
    const stopping = this.session.abort().then(() => (this.busy ? idle : undefined));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopped = await Promise.race([
      stopping.then(() => true, () => false),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ABORT_WAIT_MS); }),
    ]);
    clearTimeout(timer);
    if (!stopped) await this.retire();
    else await this.keepCutOffAnswer().catch(() => {});
    if (turn) this.finishTurn(turn);
  }

  private async keepCutOffAnswer(): Promise<void> {
    const text = this.reader.cutOff;
    this.reader.cutOff = '';
    if (!text.trim()) return;
    this.lastWritten = (await this.session.rpc.log({ message: text, type: COPILOT_CUT_OFF_ANSWER })).eventId;
    await this.written();
  }

  /** Answers from the conversation so far without adding to it, one question at a time. */
  askAside(question: string, onChunk?: (text: string) => void): Promise<string> {
    const answer = this.sideQuestions.then(async () => {
      this.sideQuestion = { requestId: null, ...(onChunk ? { onChunk } : {}) };
      try {
        return (await this.session.rpc.ui.ephemeralQuery({ question })).answer;
      } finally {
        this.sideQuestion = null;
      }
    });
    this.sideQuestions = answer.catch(() => {});
    return answer;
  }

  /** Names the session as Copilot's own summaries do, which a name the user chose overrides. */
  async setAutomaticName(name: string): Promise<void> {
    await this.session.rpc.name.setAuto({ summary: name });
  }

  /** Drops a prompt and everything after it from the conversation. */
  async truncate(eventId: string): Promise<void> {
    await this.session.rpc.history.truncate({ eventId });
    // Calls and tasks of the dropped part are gone with it; the next turn reads the rest anew.
    await this.retire();
  }

  tasks(): BackgroundTaskSummary[] {
    return this.runningTasks().map((task) => ({
      taskId: task.taskId, toolUseId: task.toolCallId, taskType: task.kind === 'agent' ? 'local_agent' : 'local_bash',
      description: task.description, startedAt: task.startedAt, ...(task.launchedBy ? { nested: true } : {}),
    }));
  }

  scheduled(): ScheduledTaskSummary[] { return this.schedules; }

  async stopTask(taskId: string): Promise<boolean> {
    const task = this.runningTasks().find((candidate) => candidate.taskId === taskId);
    if (!task) return false;
    const { cancelled } = await this.session.rpc.tasks.cancel({ id: task.nativeId });
    if (!cancelled && task.status === 'running') throw new Error(`Copilot could not stop background task "${taskId}".`);
    if (task.status === 'running') this.send(this.reader.settle(task, 'stopped'));
    this.settle();
    return true;
  }

  /** Ends the process, with whatever still runs in it. Settles once it is gone. */
  retire(): Promise<void> {
    if (!this.retired) {
      this.retired = true;
      this.unregister();
      this.ended = closeCopilotClient(this.client).finally(() => {
        this.reader.close();
        if (exiting.get(this.key) === this.ended) exiting.delete(this.key);
      });
      exiting.set(this.key, this.ended);
    }
    return this.ended;
  }

  private unregister(): void {
    clearTimeout(this.timer);
    copilotPrompts.withdraw(this.key, 'cancelled');
    if (processes.get(this.key) === this) processes.delete(this.key);
    // A page read while it was up still shows its background work as running.
    sessionHistoryCache.invalidate(this.key);
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  /** The SDK says nothing when the runtime dies; without this a turn in it would never end. */
  private onRuntimeExit(): void {
    if (this.retired) return;
    this.retired = true;
    this.unregister();
    void closeCopilotClient(this.client);
    this.reader.close();
    if (this.turn) {
      this.turn.failure ??= 'The Copilot runtime stopped unexpectedly. Send the message again to continue.';
      this.finishTurn(this.turn);
    } else {
      this.closeFollowUp(1);
    }
  }

  private runningTasks(): CopilotTask[] {
    return [...this.reader.tasks.values()].filter((task) => task.background && task.status === 'running');
  }

  private send(message: NormalizedMessage): void { this.writer.send(message); }

  private status(fields: Partial<NormalizedMessage>): void {
    this.send(createNormalizedMessage({ kind: 'status', provider: 'copilot', sessionId: this.nativeId, ...fields }));
  }

  private beginTurn(writer: ProviderRuntimeWriter, clientTurnId: string): { turn: Turn; done: Promise<void> } {
    clearTimeout(this.timer);
    // A turn Copilot started itself and still runs streams into this one from here on.
    this.closeFollowUp(0);
    let finish = () => {};
    const done = new Promise<void>((resolve) => { finish = resolve; });
    const turn: Turn = { clientTurnId, started: false, aborted: false, failure: null, failureShown: false, finish };
    this.turn = turn;
    this.writer = writer;
    this.status({ canSteer: true, canInterrupt: true });
    return { turn, done };
  }

  private finishTurn(turn: Turn): void {
    clearTimeout(turn.graceTimer);
    if (this.turn === turn) {
      this.turn = null;
      this.steers.clear();
      this.waitedForWork = this.runningTasks().length > 0;
      this.settle();
    }
    turn.finish();
  }

  private openFollowUp(): void {
    if (this.followUp) return;
    const writer = this.options.startFollowUpRun?.(this.key, this.nativeId, this.writer.userId ?? null);
    if (!writer) return;
    this.writer = writer;
    this.followUp = true;
    this.status({ canSteer: true, canInterrupt: true });
  }

  private closeFollowUp(exitCode: number): void {
    if (!this.followUp) return;
    this.followUp = false;
    this.send(createCompleteMessage({ provider: 'copilot', sessionId: this.nativeId, exitCode }));
  }

  /** Decides how long to wait with no turn running: for background work, for the next turn, or not at all. */
  private settle(): void {
    clearTimeout(this.timer);
    if (this.retired || this.isBusy || copilotPrompts.isWaiting(this.key)) return;
    if (this.schedules.length) return; // The next one may be hours away.
    const waiting = this.runningTasks().length > 0;
    this.lastActiveAt = Date.now();
    this.timer = setTimeout(() => void this.retire(), waiting ? SILENCE_CEILING_MS : IDLE_TIMEOUT_MS);
    this.timer.unref();
    if (waiting) return;
    const idle = [...processes.values()]
      .filter((proc) => !proc.isBusy && !proc.schedules.length && !proc.runningTasks().length)
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt);
    for (const proc of idle.slice(0, Math.max(0, idle.length - MAX_IDLE_PROCESSES))) void proc.retire();
  }

  private onEvent(event: CopilotEvent): void {
    if (this.retired) return;
    const { data } = event;
    const isRoot = !event.agentId;
    if (event.type === 'session.resume') this.openedBy = event.id;
    if (!event.ephemeral) this.lastWritten = event.id;
    switch (event.type) {
      case 'tool.shell_output': {
        const id = String(data.toolCallId);
        this.outputs.set(id, ((this.outputs.get(id) ?? '') + String(data.text ?? '')).slice(-MAX_TASK_OUTPUT_CHARS));
        if (!this.turn) this.settle();
        return;
      }
      case 'ui.ephemeral_query':
        this.onSideQuestion(data);
        return;
      case 'session.background_tasks_changed':
        void this.refreshTasks();
        return;
      case 'session.schedule_created': case 'session.schedule_cancelled': case 'session.schedule_rearmed':
        void this.refreshSchedules();
        return;
      case 'session.mode_changed':
        if (isRoot && typeof data.newMode === 'string') this.settings = { ...this.settings, agentMode: data.newMode as CopilotSettings['agentMode'] };
        return;
      case 'session.compaction_start':
        // Compacting a large context can take a minute: name it instead of the generic activity label.
        if (isRoot) this.status({ text: 'Compacting conversation', canInterrupt: true });
        return;
      case 'assistant.idle':
        if (isRoot) this.onIdle(data.aborted === true);
        return;
      default:
    }
    if (isRoot && STARTS_TURN.has(event.type)) {
      this.busy = true;
      clearTimeout(this.timer);
      clearTimeout(this.turn?.graceTimer);
      if (!this.turn) this.openFollowUp();
    }
    for (const row of this.reader.read(event)) this.forward(event, row);
    if (event.type === 'session.compaction_complete' && isRoot) this.status({ text: '', canInterrupt: true });
    if (event.type === 'tool.execution_complete' && !this.runningTasks().some((task) => task.toolCallId === data.toolCallId)) {
      this.outputs.delete(String(data.toolCallId));
    }
    if (this.meter.observe(event)) {
      const tokenBudget = this.meter.read();
      if (tokenBudget) this.status({ text: 'token_budget', tokenBudget });
    }
  }

  private forward(event: CopilotEvent, row: NormalizedMessage): void {
    const { turn } = this;
    if (row.kind === 'text' && row.role === 'user') {
      // The client shows what it sent already, and what an agent was told belongs to the agent's card.
      if (event.agentId) return;
      const id = row.clientMessageId ?? '';
      if (turn && id === turn.clientTurnId) turn.started = true;
      const rowId = this.steers.get(id);
      this.steers.delete(id);
      if (rowId) this.send({ ...row, id: rowId, transcriptAnchorId: undefined, forkAnchorId: undefined });
      return;
    }
    if (row.kind === 'error' && turn) {
      turn.failure = row.content ?? 'Copilot failed.';
      turn.failureShown = true;
    } else if (turn?.failureShown && row.kind === 'stream_delta') {
      turn.failure = null; // It went on after all, on another model or after a retry.
    }
    this.send(row);
  }

  private onIdle(aborted: boolean): void {
    this.busy = false;
    for (const resolve of this.idleWaiters.splice(0)) resolve();
    const { turn } = this;
    if (!turn) {
      void this.written().then(() => { if (!this.busy) this.closeFollowUp(0); });
      if (this.waitedForWork && !this.runningTasks().length && !this.schedules.length) {
        this.waitedForWork = false;
        notifyBackgroundWorkCompleted({
          userId: this.writer.userId ?? null, provider: 'copilot', sessionId: this.key, sessionName: this.options.sessionName ?? null,
        } as never);
      }
      this.settle();
      return;
    }
    if (turn.aborted) return; // Whoever stopped it finishes it, once what it had answered is kept.
    // The turn it was already running ended; it takes this one's prompt up next.
    if (!turn.started && !turn.failure && !aborted) return;
    if (this.steers.size && !aborted) {
      clearTimeout(turn.graceTimer);
      turn.graceTimer = setTimeout(() => this.finishTurn(turn), STEER_GRACE_MS);
      return;
    }
    if (aborted) turn.failure ??= 'Copilot stopped this turn.';
    this.finishTurn(turn);
  }

  private onSideQuestion(data: AnyRecord): void {
    const { sideQuestion } = this;
    if (!sideQuestion) return;
    if (data.phase === 'started') sideQuestion.requestId ??= String(data.requestId);
    else if (data.phase === 'chunk' && data.requestId === sideQuestion.requestId && data.chunk) sideQuestion.onChunk?.(String(data.chunk));
  }

  /** A task cancelled in the runtime reports to nobody, so the runtime's own list has the last word. */
  private async refreshTasks(): Promise<void> {
    if (!this.runningTasks().length) return;
    const listed = await this.session.rpc.tasks.list().then(({ tasks }) => new Map(tasks.map((task) => [task.id, task.status as string])), () => null);
    if (!listed || this.retired) return;
    for (const task of this.runningTasks()) {
      const status = listed.has(task.nativeId) ? TASK_STATUS[listed.get(task.nativeId)!] : 'stopped';
      if (status) this.send(this.reader.settle(task, status));
    }
    this.settle();
  }

  private async refreshSchedules(): Promise<void> {
    const entries = await this.session.rpc.schedule.list().then((list) => list.entries, () => null);
    if (!entries || this.retired) return;
    this.schedules = entries.map((entry) => ({
      id: String(entry.id), schedule: describeSchedule(entry), recurring: entry.recurring,
      prompt: (entry.displayPrompt ?? entry.prompt).slice(0, SCHEDULED_PROMPT_MAX_CHARS),
      since: this.schedules.find((known) => known.id === String(entry.id))?.since ?? Date.now(),
    }));
    this.settle();
  }

  private async ask(toolName: string, input: unknown, context?: AnyRecord, message?: string): Promise<ProviderPermissionDecision | null> {
    clearTimeout(this.timer);
    const decision = await copilotPrompts.ask(this.key, { toolName, input, ...(context ? { context } : {}) }, {
      asked: (prompt) => {
        this.send(createNormalizedMessage({ kind: 'permission_request', provider: 'copilot', sessionId: this.nativeId, ...prompt }));
        notifyUserIfEnabled({
          userId: this.writer.userId ?? null,
          event: createNotificationEvent({
            provider: 'copilot', sessionId: this.key, kind: 'action_required', severity: 'warning', requiresUserAction: true,
            code: message ? 'agent.notification' : 'permission.required',
            meta: { ...(message ? { message } : { toolName }), sessionName: this.options.sessionName ?? null },
            dedupeKey: `copilot:permission:${this.key}:${prompt.requestId}`,
          } as never),
        } as never);
      },
      answered: (requestId) => this.send(createNormalizedMessage({ kind: 'permission_resolved', provider: 'copilot', sessionId: this.nativeId, requestId })),
      cancelled: (requestId, reason) => this.send(createNormalizedMessage({ kind: 'permission_cancelled', provider: 'copilot', sessionId: this.nativeId, requestId, reason })),
    });
    this.settle();
    return decision;
  }

  private async decide(request: PermissionRequest): Promise<PermissionRequestResult> {
    const { approveReads, approveEdits } = this.settings;
    if (approvesCopilotRequest(request, {
      cwd: this.cwd, sessionDirectory: copilotSessionDirectory(this.nativeId), approveReads, approveEdits,
      readableRoots: [getGlobalImageAssetsDir(), path.join(copilotHome(), 'skills'), ...this.options.skillDirectories],
    })) return { kind: 'approve-once' };
    if (this.options.unattended) return { kind: 'user-not-available' };
    const { toolName, input, context, sessionApproval } = describeCopilotRequest(request, this.reader.openRows(request.toolCallId));
    return toCopilotDecision(await this.ask(toolName, input, context), sessionApproval);
  }

  private async answerQuestion(request: { question: string; choices?: string[] }): Promise<{ answer: string; wasFreeform: boolean }> {
    if (this.options.unattended) return { answer: UNATTENDED_ANSWER, wasFreeform: true };
    const decision = await this.ask('AskUserQuestion', toCopilotQuestion(request));
    const answer = decision?.allow ? readObjectRecord(readObjectRecord(decision.updatedInput)?.answers)?.[request.question] : undefined;
    return typeof answer === 'string' && answer
      ? { answer, wasFreeform: !request.choices?.includes(answer) }
      : { answer: decision?.message || 'The user closed the question without answering it.', wasFreeform: true };
  }

  private async approvePlan(request: { summary: string; planContent?: string }): Promise<{ approved: boolean; selectedAction?: string; feedback?: string }> {
    if (this.options.unattended) return { approved: false, feedback: 'Nobody is here to approve the plan. End your turn with it.' };
    const decision = await this.ask('ExitPlanMode', { plan: request.planContent || request.summary });
    return decision?.allow
      ? { approved: true, selectedAction: 'interactive' }
      : { approved: false, ...(decision?.message ? { feedback: decision.message } : {}) };
  }

  private async fillForm(request: AnyRecord) {
    const mode = request.mode === 'url' ? 'url' as const : 'form' as const;
    const decision = await this.ask(MCP_ELICITATION_TOOL_NAME, {
      serverName: request.elicitationSource, message: request.message, mode, requestedSchema: request.requestedSchema, url: request.url,
    }, undefined, `${request.elicitationSource ?? 'An MCP server'} asks: ${request.message}`);
    return toElicitationResult(decision, mode);
  }
}

/** The process serving a session, by its ID in Codey. */
export function findCopilotProcess(key: string): CopilotProcess | undefined {
  return processes.get(key);
}

/** The process serving a conversation, by Copilot's own ID: history, forks and titles know only that one. */
export function findCopilotProcessByNativeId(nativeId: string): CopilotProcess | undefined {
  return [...processes.values()].find((proc) => proc.nativeId === nativeId);
}

/** The running-sessions list asks every process what it still has going. */
export function listCopilotProcesses(): CopilotProcess[] {
  return [...processes.values()];
}
