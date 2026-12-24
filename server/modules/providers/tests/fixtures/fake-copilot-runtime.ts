import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { CopilotClient } from '@microsoft/copilot-sdk';

import { closeConnection, initializeDatabase } from '@/modules/database/index.js';
import { copilotDirectory } from '@/modules/providers/list/copilot/copilot-client.service.js';
import type { CopilotEvent } from '@/modules/providers/list/copilot/copilot-events.service.js';
import { copilotCatalog } from '@/modules/providers/list/copilot/copilot-models.provider.js';
import { listCopilotProcesses } from '@/modules/providers/list/copilot/copilot-process.service.js';
import type { AnyRecord } from '@/shared/index.js';

/**
 * Shared by the Copilot tests: events in the shape Copilot records them, a
 * Copilot home of their own, and a stand-in for the runtime process. The
 * stand-in replaces methods of the SDK's client, which is the one thing every
 * Copilot service reaches the process through, so nothing is ever spawned.
 */

const ENVIRONMENT_KEYS = [
  'DATABASE_PATH', 'HOME', 'USERPROFILE', 'COPILOT_HOME', 'COPILOT_GITHUB_TOKEN', 'COPILOT_ALLOW_ALL', 'COPILOT_AGENT_SESSION_ID',
  'COPILOT_API_GITHUB_TOKEN', 'COPILOT_API_HOME', 'COPILOT_API_ENTERPRISE_URL', 'COPILOT_API_OAUTH_APP',
  'CODEY_MANAGED', 'CODEY_COPILOT_CONTEXT_TIER', 'CODEY_MEMORY_CACHE_ROOT', 'CODEY_SESSION_ID',
] as const;

type EventOptions = { agentId?: string; ephemeral?: boolean };

/** Makes events one second apart, each with an ID of its own. */
export function copilotEvents() {
  let count = 0;
  return (type: string, data: AnyRecord = {}, options: EventOptions = {}): CopilotEvent => {
    count += 1;
    return {
      type, data, id: `${String(count).padStart(8, '0')}-0000-4000-8000-000000000000`,
      timestamp: new Date(Date.UTC(2026, 11, 24, 10, 0, count)).toISOString(), ...options,
    };
  };
}

/** The lines of a transcript: one event each, its type first. */
export const copilotLines = (events: CopilotEvent[]): string => events.map((event) => `${JSON.stringify(event)}\n`).join('');

export type CopilotHomeFixture = {
  root: string;
  /** What `COPILOT_HOME` points at. */
  home: string;
  /** A project directory. */
  workspace: string;
  directory(id: string): string;
  transcript(id: string): string;
  /** Lays a session down as Copilot does. `workspace.yaml` is left out when `workspace` is null. */
  writeSession(id: string, events: CopilotEvent[], workspace?: AnyRecord | null): Promise<string>;
};

let emptyDatabase: Buffer | undefined;

/** Creating the schema is most of what these tests would take, so each file does it once and starts every test from a copy. */
async function prepareDatabase(file: string): Promise<void> {
  if (emptyDatabase) {
    await writeFile(file, emptyDatabase);
    return;
  }
  await writeFile(file, '');
  await initializeDatabase();
  closeConnection();
  emptyDatabase = await readFile(file);
}

/** Runs a test against an empty Copilot home and database, and puts the environment back. */
export async function withCopilotHome(run: (fixture: CopilotHomeFixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'copilot-home-'));
  const previous = new Map(ENVIRONMENT_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENVIRONMENT_KEYS) delete process.env[key];
  const home = path.join(root, 'copilot');
  const workspace = path.join(root, 'project');
  process.env.HOME = process.env.USERPROFILE = path.join(root, 'user');
  process.env.COPILOT_HOME = home;
  process.env.COPILOT_API_HOME = path.join(root, 'copilot-api');
  process.env.CODEY_MEMORY_CACHE_ROOT = path.join(root, 'memory');
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  const directory = (id: string) => path.join(home, 'session-state', id);
  const transcript = (id: string) => path.join(directory(id), 'events.jsonl');
  closeConnection();
  try {
    await mkdir(workspace, { recursive: true });
    await mkdir(process.env.HOME, { recursive: true });
    await prepareDatabase(process.env.DATABASE_PATH);
    await run({
      root, home, workspace, directory, transcript,
      async writeSession(id, events, fields = {}) {
        await mkdir(directory(id), { recursive: true });
        await writeFile(transcript(id), copilotLines(events));
        if (fields) {
          const yaml = { id, cwd: workspace, user_named: false, created_at: '2026-12-24T10:00:00.000Z', updated_at: '2026-12-24T10:00:00.000Z', ...fields };
          await writeFile(path.join(directory(id), 'workspace.yaml'), Object.entries(yaml).map(([key, value]) => `${key}: ${value}\n`).join(''));
        }
        return transcript(id);
      },
    });
  } finally {
    closeConnection();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

/** Waits for something the code under test does on its own time. */
export async function until(condition: () => unknown, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await delay(2);
  }
}

type SentPrompt = { prompt: string; clientTurnId?: string; mode?: string; displayPrompt?: string; attachments?: AnyRecord[] };

/** The conversation as the runtime process holds it. A test speaks for the model through it. */
export class FakeCopilotSession {
  readonly sent: SentPrompt[] = [];
  /** Every other request made of the session, by name and in order. */
  readonly calls: Array<[string, unknown]> = [];
  /** Events the transcript does not have yet; set to an array to hold them back. */
  held: CopilotEvent[] | null = null;
  mode = 'interactive';

  constructor(readonly sessionId: string, readonly config: AnyRecord, readonly client: AnyRecord, private readonly fake: FakeCopilot) {
    this.mode = fake.modes.get(sessionId) ?? 'interactive';
  }

  emit(type: string, data: AnyRecord = {}, options: EventOptions = {}): CopilotEvent {
    const event: CopilotEvent = { type, data, id: randomUUID(), timestamp: new Date().toISOString(), ...options };
    if (!event.ephemeral) {
      if (this.held) this.held.push(event);
      else this.write([event]);
    }
    this.config.events?.onEvent?.(event);
    return event;
  }

  write(events: CopilotEvent[]): void {
    const directory = path.join(process.env.COPILOT_HOME!, 'session-state', this.sessionId);
    mkdirSync(directory, { recursive: true });
    appendFileSync(path.join(directory, 'events.jsonl'), copilotLines(events));
  }

  /** Writes out what was held back. */
  flush(): void {
    const { held } = this;
    this.held = null;
    if (held) this.write(held);
  }

  /** Takes up a prompt: its row, then the start of a turn. */
  begin(input: SentPrompt, fields: AnyRecord = {}): CopilotEvent {
    const event = this.emit('user.message', {
      content: input.displayPrompt ?? input.prompt, messageId: randomUUID(), delivery: 'idle',
      ...(input.clientTurnId ? { clientTurnId: input.clientTurnId } : {}), ...fields,
    });
    this.emit('assistant.turn_start', { turnId: '0' });
    return event;
  }

  /** Streams an answer and finishes the step that wrote it. */
  say(content: string, model = 'gpt-6-luna'): void {
    const messageId = randomUUID();
    this.emit('assistant.message_delta', { messageId, deltaContent: content }, { ephemeral: true });
    this.emit('assistant.usage', { model, inputTokens: 100, outputTokens: 10, maxPromptTokens: 1_000 }, { ephemeral: true });
    this.emit('assistant.message', { messageId, model, content, toolRequests: [] });
    this.emit('assistant.turn_end', { turnId: '0' });
  }

  call(toolCallId: string, toolName: string, input: unknown, options: EventOptions = {}): void {
    this.emit('tool.execution_start', { toolCallId, toolName, arguments: input }, options);
  }

  finish(toolCallId: string, content: string, data: AnyRecord = {}, options: EventOptions = {}): void {
    this.emit('tool.execution_complete', { toolCallId, success: true, result: { content }, ...data }, options);
  }

  /** Leaves a command running: `sleep` in the shell numbered `shellId`. */
  startShell(toolCallId: string, shellId: string): void {
    this.call(toolCallId, 'bash', { command: 'sleep 60', description: 'Sleep', mode: 'async' });
    this.finish(toolCallId, `<command started in background with shellId: ${shellId}>`);
    this.fake.tasks.set(shellId, 'running');
  }

  /** Copilot has nothing left to do. */
  idle(data: AnyRecord = {}): void {
    this.emit('session.usage_checkpoint', {});
    this.emit('assistant.idle', data, { ephemeral: true });
  }

  setModel = async (model: string, options: AnyRecord) => { this.calls.push(['setModel', { model, ...options }]); };

  disconnect = async () => { this.calls.push(['disconnect', null]); };

  send = async (input: SentPrompt) => {
    this.sent.push(input);
    // The runtime accepts a prompt before it reports anything about it.
    setImmediate(() => void this.fake.onSend(this, input));
    return randomUUID();
  };

  abort = async () => {
    this.calls.push(['abort', null]);
    this.emit('abort', { reason: 'user_initiated' });
    this.emit('assistant.turn_end', { turnId: '0' });
    this.idle({ aborted: true });
  };

  readonly rpc = {
    mode: {
      get: async () => this.mode,
      set: async ({ mode }: { mode: string }) => {
        this.calls.push(['mode.set', mode]);
        this.mode = mode;
        this.fake.modes.set(this.sessionId, mode);
      },
    },
    permissions: { setMode: async ({ mode }: { mode: string }) => { this.calls.push(['permissions.setMode', mode]); } },
    log: async ({ message, type }: { message: string; type: string }) => ({ eventId: this.emit('session.info', { infoType: type, message }).id }),
    history: {
      compact: async (input: AnyRecord) => { this.calls.push(['compact', input]); return this.fake.onCompact(this); },
      truncate: async ({ eventId }: { eventId: string }) => { this.calls.push(['truncate', eventId]); },
    },
    commands: {
      list: async () => ({ commands: Object.keys(this.fake.commands).map((name) => ({ name })) }),
      invoke: async ({ name, input }: { name: string; input?: string }) => { this.calls.push(['command', { name, input }]); return this.fake.commands[name]; },
    },
    queue: { clear: async () => { this.calls.push(['queue.clear', null]); } },
    ui: { ephemeralQuery: async ({ question }: { question: string }) => ({ answer: await this.fake.onAside(this, question) }) },
    name: { setAuto: async ({ summary }: { summary: string }) => { this.calls.push(['name.setAuto', summary]); } },
    tasks: {
      list: async () => ({ tasks: [...this.fake.tasks].map(([id, status]) => ({ id, status })) }),
      cancel: async ({ id }: { id: string }) => { this.calls.push(['tasks.cancel', id]); return { cancelled: this.fake.tasks.delete(id) }; },
    },
    schedule: { list: async () => ({ entries: this.fake.schedules }) },
  };
}

export class FakeCopilot {
  readonly clients: AnyRecord[] = [];
  readonly sessions: FakeCopilotSession[] = [];
  readonly modes = new Map<string, string>();
  /** Background work by Copilot's own number for it. */
  readonly tasks = new Map<string, string>();
  readonly forks: AnyRecord[] = [];
  readonly deleted: string[] = [];
  auth: AnyRecord = { isAuthenticated: true, authType: 'user', login: 'octocat' };
  models: AnyRecord[] = [{
    id: 'gpt-6-luna', name: 'GPT-6 Luna', vendor: 'OpenAI', capabilities: { limits: { max_prompt_tokens: 1_000 } },
    supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low',
  }];
  schedules: AnyRecord[] = [];
  commands: Record<string, AnyRecord> = {};
  onSend: (session: FakeCopilotSession, input: SentPrompt) => void | Promise<void> = (session, input) => {
    session.begin(input);
    session.say('Done.');
    session.idle();
  };
  onAside: (session: FakeCopilotSession, question: string) => string | Promise<string> = () => 'Aside.';
  onCompact: (session: FakeCopilotSession) => AnyRecord = () => ({ success: true });
  onFork: (input: AnyRecord) => { sessionId: string } | Promise<{ sessionId: string }> = () => { throw new Error('No fork expected.'); };

  onDelete: (id: string) => void = (id) => { this.deleted.push(id); };

  /** The session opened last. */
  get session(): FakeCopilotSession {
    const session = this.sessions[this.sessions.length - 1];
    if (!session) throw new Error('No Copilot session was opened.');
    return session;
  }

  /** The process under a session dies on its own. */
  crash(session = this.session): void {
    exit(session.client, 1);
  }
}

function exit(client: AnyRecord, code: number): void {
  const child = client.cliProcess as (EventEmitter & { exitCode: number | null }) | null;
  if (!child || child.exitCode !== null) return;
  child.exitCode = code;
  child.emit('exit', code, null);
}

/** Runs a test with every Copilot client it opens replaced by `FakeCopilot`. */
export async function withFakeCopilot(run: (fixture: CopilotHomeFixture & { copilot: FakeCopilot }) => Promise<void>): Promise<void> {
  const copilot = new FakeCopilot();
  // Above every real process ID, so none is mistaken for a running one.
  let pid = 2 ** 30;
  const open = (client: AnyRecord, sessionId: string, config: AnyRecord): FakeCopilotSession => {
    const session = new FakeCopilotSession(sessionId, config, client, copilot);
    copilot.sessions.push(session);
    return session;
  };
  const methods: Record<string, PropertyDescriptor> = {
    start: {
      async value(this: AnyRecord) {
        pid += 1;
        this.cliProcess = Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null });
        copilot.clients.push(this);
      },
    },
    stop: { async value(this: AnyRecord) { exit(this, 0); return []; } },
    forceStop: { async value(this: AnyRecord) { exit(this, 0); } },
    getAuthStatus: { value: async () => copilot.auth },
    listModels: { value: async () => copilot.models },
    deleteSession: { value: async (id: string) => copilot.onDelete(id) },
    createSession: {
      async value(this: AnyRecord, config: AnyRecord) {
        const session = open(this, config.sessionId, config);
        session.emit('session.start', { sessionId: config.sessionId });
        return session;
      },
    },
    resumeSession: {
      async value(this: AnyRecord, sessionId: string, config: AnyRecord) {
        const session = open(this, sessionId, config);
        if (!config.suppressResumeEvent) session.emit('session.resume', {});
        return session;
      },
    },
    rpc: {
      get: () => ({ sessions: { fork: async (input: AnyRecord) => { copilot.forks.push(input); return copilot.onFork(input); } } }),
    },
  };
  const { prototype } = CopilotClient;
  const originals = Object.keys(methods).map((name) => [name, Object.getOwnPropertyDescriptor(prototype, name)!] as const);
  const forget = () => { copilotDirectory.reset(); copilotCatalog.reset(); };
  forget();
  for (const [name, descriptor] of Object.entries(methods)) Object.defineProperty(prototype, name, { configurable: true, ...descriptor });
  try {
    await withCopilotHome(async (home) => {
      try {
        await run({ ...home, copilot });
      } finally {
        await Promise.all(listCopilotProcesses().map((proc) => proc.retire()));
        forget();
      }
    });
  } finally {
    for (const [name, descriptor] of originals) Object.defineProperty(prototype, name, descriptor);
  }
}
