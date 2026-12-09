import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { sessionsDb } from '@/modules/database/index.js';
import {
  antigravityDesktopClient,
  findDesktopProjectIdForPath,
  type AntigravityDesktopClient,
} from '@/modules/providers/list/antigravity/antigravity-desktop.client.js';
import {
  followAntigravityDesktopTurn,
  prepareAntigravityDesktopObservation,
} from '@/modules/providers/list/antigravity/antigravity-desktop-observer.service.js';
import {
  desktopTranscriptPath,
  hasDesktopConversation,
  isDesktopTranscriptPath,
} from '@/modules/providers/list/antigravity/antigravity-desktop-store.service.js';
import { sanitizeAntigravityTrajectoryDb } from '@/modules/providers/list/antigravity/antigravity-fork.provider.js';
import {
  loadAntigravityHooks, runAntigravityHooks,
  type AntigravityHookEvent, type AntigravityHooksConfig,
} from '@/modules/providers/list/antigravity/antigravity-hooks.service.js';
import { AntigravityMcpProvider } from '@/modules/providers/list/antigravity/antigravity-mcp.provider.js';
import { antigravityGateway } from '@/modules/providers/list/antigravity/antigravity-gateway.service.js';
import { readAntigravityTokenUsage } from '@/modules/providers/list/antigravity/antigravity-usage.service.js';
import { resolveExistingSharedSkillRoots } from '@/modules/providers/shared/skills/shared-skill-roots.js';
import {
  antigravityBridge, antigravityPython, antigravitySwarmSkillsDir,
  readAntigravityCredentials, readAntigravitySwarmSkillInstructions,
} from '@/modules/providers/list/antigravity/antigravity-settings.service.js';
import { hasAntigravitySdkSwarm } from '@/modules/providers/list/antigravity/antigravity-swarm.service.js';
import {
  antigravitySessionStore, AntigravitySessionSynchronizer,
} from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { stripHostSessionLineageEnv } from '@/modules/providers/services/session-lineage.service.js';
import {
  AppError, createCompleteMessage, createNormalizedMessage, readObjectRecord, readOptionalString,
  normalizeAttachmentDescriptors, resolveImageAbsolutePath, isAllowedImageSourcePath,
  stripServerInternalEnv,
} from '@/shared/index.js';
import type {
  AnyRecord, IProviderRuntime, NormalizedMessage, ProviderPermissionDecision,
  ProviderRuntimeContext, ProviderRuntimeWriter,
} from '@/shared/index.js';

type PendingPrompt = {
  requestId: string;
  sessionId: string;
  toolName: string;
  input: unknown;
  context: { canRemember: false };
  receivedAt: Date;
  answer(decision: ProviderPermissionDecision): void;
};
type Turn = {
  child: ChildProcessWithoutNullStreams;
  closed: Promise<number | null>;
  aborted: boolean;
  stopping?: Promise<boolean>;
  closeBridge?: () => Promise<void>;
};

const provider = 'antigravity' as const;
const stringify = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value ?? '');

/** Registry and focused runtime tests create isolated SDK transports and turn registries. */
export function createAntigravityRuntime(dependencies: {
  createBridge?: (cwd: string, environment: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams;
  startupTimeoutMs?: number;
  approvalTimeoutMs?: number;
  gateway?: typeof antigravityGateway;
  desktopClient?: AntigravityDesktopClient;
  desktopPollMs?: number;
  desktopHome?: string;
  desktopProjectsDir?: string;
} = {}): IProviderRuntime {
  const gateway = dependencies.gateway ?? antigravityGateway;
  const desktopClient = dependencies.desktopClient ?? antigravityDesktopClient;
  const turns = new Map<string, Turn>();
  const desktopObservers = new Map<string, AbortController>();
  const prompts = new Map<string, PendingPrompt>();

  async function workspaceInstructions(cwd: string): Promise<string> {
    const sections: string[] = [];
    for (const name of ['AGENTS.md', 'GEMINI.md']) {
      try {
        const text = await readFile(path.join(cwd, name), 'utf8');
        sections.push(`${name}:\n${text}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return sections.join('\n\n');
  }

  async function stopChild(turn: Turn, userAbort = true): Promise<boolean> {
    if (userAbort) turn.aborted = true;
    await turn.closeBridge?.();
    if (turn.child.stdin.writable) turn.child.stdin.write('{"event":"cancel"}\n');
    let timer: ReturnType<typeof setTimeout>;
    const exited = await Promise.race([
      turn.closed.then(() => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 5_000); }),
    ]);
    clearTimeout(timer!);
    if (!exited) {
      if (process.platform === 'win32') {
        await new Promise<void>(resolve => {
          const killer = spawn('taskkill', ['/pid', String(turn.child.pid), '/T', '/F'], { windowsHide: true });
          killer.on('error', () => resolve());
          killer.on('exit', () => resolve());
        });
      } else if (turn.child.pid) {
        try { process.kill(-turn.child.pid, 'SIGKILL'); }
        catch { turn.child.kill('SIGKILL'); }
      }
      await turn.closed;
    }
    return true;
  }

  async function run(
    command: string, options: AnyRecord, writer: ProviderRuntimeWriter, context: ProviderRuntimeContext,
  ) {
    const appId = readOptionalString(options.sessionId);
    const nativeId = context.resolveProviderSessionId(appId) ?? randomUUID();
    const key = appId ?? nativeId;
    if (turns.has(key)) throw new Error('An Antigravity turn is already running for this session.');
    let turn: Turn | undefined;
    let proxy: Awaited<ReturnType<typeof gateway.open>> | undefined;
    let failed: string | null = null;
    let failedError: unknown = null;
    let ready = false;
    let resultReceived = false;
    const requestIds = new Set<string>();
    const recordedTexts = new Set<string>();
    const texts = new Map<string, { content: string; thinking: string }>();
    const toolIds = new Set<string>();
    const pendingSwarmTools = new Map<string, { toolName: string; summary: string }>();
    const SWARM_TOOL_NAMES = new Set(['swarm', 'post_message', 'read_board', 'swarm_wait']);
    const turnId = randomUUID();
    const emit = (fields: Partial<NormalizedMessage> & Pick<NormalizedMessage, 'kind'>) => {
      const message = createNormalizedMessage({ ...fields, provider, sessionId: key });
      writer.send(message);
      return message;
    };
    const record = (message: NormalizedMessage) => antigravitySessionStore.append(nativeId, message);
    const reportError = (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (!failed) emit({ kind: 'error', content: message });
      failed ??= message;
      failedError ??= error;
    };
    let model = '';
    let contextWindow: number | undefined;
    let lastBudget = '';
    let sdkConversationId = nativeId;
    const publishUsage = async (sdkUsage: unknown) => {
      if (!ready) return;
      const tokenBudget = await readAntigravityTokenUsage(nativeId, antigravitySessionStore.transcript(nativeId),
        { sdkUsage, contextWindow, model, sdkConversationId }).catch(() => null);
      // Missing/unreadable optional telemetry must not cancel an agent turn.
      if (!tokenBudget || (tokenBudget.sessionTokens === undefined && !tokenBudget.contextUsageAvailable)) return;
      const serialized = JSON.stringify(tokenBudget);
      if (serialized === lastBudget) return;
      lastBudget = serialized;
      await record(emit({ kind: 'status', text: 'token_budget', tokenBudget }));
    };
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let resolvedCwd: string | undefined;
    let hookEnv: NodeJS.ProcessEnv | undefined;
    let hooksConfig: AntigravityHooksConfig = {};
    let sessionStartRan = false;
    const pendingHooks = new Set<Promise<void>>();
    try {
      const cwd = await realpath(readOptionalString(options.cwd) ?? readOptionalString(options.projectPath) ?? process.cwd());
      resolvedCwd = cwd;
      const existing = await antigravitySessionStore.read(nativeId);
      const existingRow = appId ? sessionsDb.getSessionById(appId) : null;
      const existingProviderId = context.resolveProviderSessionId(appId);
      const isExistingDesktopSession = Boolean(existingProviderId) && !existing && (
        isDesktopTranscriptPath(existingRow?.jsonl_path, dependencies.desktopHome)
        || await hasDesktopConversation(nativeId, dependencies.desktopHome)
      );
      if (isExistingDesktopSession) {
        throw new AppError(
          'This conversation is owned by Antigravity Desktop, whose public API does not support sending follow-up turns from external clients. Detach it from Antigravity Desktop to continue directly in Codey, or Fork it to branch.',
          { code: 'ANTIGRAVITY_DESKTOP_FOLLOWUP_UNSUPPORTED', statusCode: 409 },
        );
      }

      // Optional opt-in creation on Antigravity Desktop via documented ConversationService/CreateConversation.
      // When requested (`options.target === 'desktop'` or `CODEY_ANTIGRAVITY_CREATE_IN_DESKTOP=1`)
      // on a brand-new session without attachments, create it directly in Desktop so it appears
      // immediately in Antigravity Desktop's sidebar and stream its progress back into Codey.
      const attachmentsList = [
        ...normalizeAttachmentDescriptors(options.images),
        ...normalizeAttachmentDescriptors(options.files),
      ];
      const wantsDesktopCreation = !existingProviderId
        && !existing
        && attachmentsList.length === 0
        && (options.target === 'desktop' || /^(true|1)$/i.test(process.env.CODEY_ANTIGRAVITY_CREATE_IN_DESKTOP || ''));
      if (wantsDesktopCreation) {
        const desktopProjectId = await findDesktopProjectIdForPath(cwd, dependencies.desktopProjectsDir);
        const requestedModel = readOptionalString(options.model);
        const requestedEffort = readOptionalString(options.reasoningEffort) ?? readOptionalString(options.effort);
        const desktopEffort = requestedEffort === 'extra_high' ? 'xhigh' : requestedEffort;
        const desktopModel = requestedModel && desktopEffort && desktopEffort !== 'default'
          ? `${requestedModel}-${desktopEffort}`
          : requestedModel;
        const created = await desktopClient.createConversation({
          projectId: desktopProjectId ?? undefined,
          title: existingRow?.custom_name ?? command.split('\n')[0].slice(0, 100),
          model: desktopModel,
          prompt: command,
          tags: ['codey'],
        });
        if (created?.id) {
          const desktopTranscript = desktopTranscriptPath(created.id, dependencies.desktopHome);
          if (appId) {
            sessionsDb.updateSessionTranscriptPath(appId, desktopTranscript);
          }
          writer.setSessionId?.(created.id);
          emit({ kind: 'session_created', newSessionId: created.id });
          const controller = new AbortController();
          desktopObservers.set(key, controller);
          try {
            await followAntigravityDesktopTurn({
              sessionId: key,
              nativeId: created.id,
              transcriptPath: desktopTranscript,
              writer,
              signal: controller.signal,
              client: desktopClient,
              pollMs: dependencies.desktopPollMs,
              desktopHome: dependencies.desktopHome,
              projectsDir: dependencies.desktopProjectsDir,
              initialModel: requestedModel,
              baselineSignatures: new Map(),
            });
          } finally {
            if (desktopObservers.get(key) === controller) desktopObservers.delete(key);
          }
          return;
        }
        if (options.target === 'desktop') {
          throw new AppError(
            'Antigravity Desktop server is not running locally. Start Antigravity Desktop or switch to the default Codey SDK mode.',
            { code: 'ANTIGRAVITY_DESKTOP_UNAVAILABLE', statusCode: 503 },
          );
        }
      }

      if (existing && await realpath(existing.projectPath) !== cwd) {
        throw new Error('Antigravity session belongs to another workspace.');
      }
      let effectivePermissionMode = readOptionalString(options.permissionMode) ?? 'default';
      let effectivePrompt = command;
      let slashCommand: 'plan' | undefined = effectivePermissionMode === 'plan' ? 'plan' : undefined;
      let compact = false;
      let swarmExplicit = false;

      const planMatch = command.match(/^\/plan(?:\s+([\s\S]*))?$/i);
      if (planMatch) {
        const planPrompt = planMatch[1]?.trim();
        if (!planPrompt || planPrompt.toLowerCase() === 'on' || planPrompt.toLowerCase() === 'off') {
          throw new Error('Use /plan in the composer to switch modes, or /plan <prompt> to start planning.');
        }
        effectivePrompt = planPrompt;
        effectivePermissionMode = 'plan';
        slashCommand = 'plan';
      }

      const compactMatch = command.match(/^\/compact(?:\s+([\s\S]*))?$/i);
      if (compactMatch) {
        if (!existing) {
          throw new Error('Start a conversation before compacting context with /compact.');
        }
        compact = true;
        const focus = compactMatch[1]?.trim();
        effectivePrompt = focus
          ? `Compact the conversation context now, preserving: ${focus}`
          : 'Compact the conversation context now and briefly confirm completion.';
      }

      const swarmMatch = command.match(/^\/swarm(?:\s+([\s\S]*))?$/i);
      if (swarmMatch) {
        const swarmPrompt = swarmMatch[1]?.trim();
        if (!swarmPrompt || swarmPrompt.toLowerCase() === 'board') {
          throw new Error('Use /swarm <task> to run a multi-agent swarm, or /swarm board in the composer to open the live board.');
        }
        swarmExplicit = true;
        effectivePrompt = swarmPrompt;
      }

      sdkConversationId = existing?.sdkConversationId ?? nativeId;
      const stateDir = path.join(antigravitySessionStore.directory(nativeId), 'sdk');
      const swarmEnabled = swarmExplicit || await hasAntigravitySdkSwarm(stateDir, sdkConversationId);
      if (existing) {
        const trajectoryDbPath = path.join(stateDir, 'trajectories', `${sdkConversationId}.db`);
        if (existsSync(trajectoryDbPath)) {
          try {
            sanitizeAntigravityTrajectoryDb(trajectoryDbPath);
          } catch {
            // Best-effort sanitization; never block SDK startup on unexpected DB layouts.
          }
        }
      }
      const models = await context.getProviderModels();
      model = await context.resolveResumeModel(appId, readOptionalString(options.model)) ?? models.DEFAULT;
      contextWindow = models.OPTIONS.find(option => option.value === model)?.contextWindow;
      if (!(await context.isProviderInstalled())) {
        throw new Error('Google Antigravity SDK is not installed. Run codey antigravity install.');
      }
      const requestedEffort = readOptionalString(options.reasoningEffort) ?? readOptionalString(options.effort);
      // The shared composer sends "default" for the model's native setting; normalize Copilot's xhigh alias.
      const effort = requestedEffort === 'default'
        ? undefined
        : requestedEffort === 'xhigh' ? 'extra_high' : requestedEffort;
      if (effort && !['minimal', 'low', 'medium', 'high', 'extra_high'].includes(effort)) {
        throw new Error(`Unsupported Google thinking level: ${effort}`);
      }
      const managed = gateway.isManaged();
      if (managed) proxy = await gateway.open(model, effort);
      const credentials = proxy
        ? { ...proxy.credentials, project: undefined, location: undefined }
        : readAntigravityCredentials();
      if (!proxy && !(credentials.vertex ? credentials.project && credentials.location : credentials.apiKey)) {
        throw new Error('Google credentials are not configured. Run codey antigravity login.');
      }
      const attachments = [
        ...normalizeAttachmentDescriptors(options.images),
        ...normalizeAttachmentDescriptors(options.files),
      ];
      const attachmentPaths = await Promise.all(attachments.map(async attachment => {
        const resolved = resolveImageAbsolutePath(cwd, attachment.path);
        if (!isAllowedImageSourcePath(resolved, cwd)) {
          throw new Error('Google attachments must be in the workspace or Codey upload store.');
        }
        const canonical = await realpath(resolved);
        if (!isAllowedImageSourcePath(canonical, cwd)) {
          throw new Error('Google attachments cannot link to files outside the allowed roots.');
        }
        return canonical;
      }));
      const baseEnvironment: NodeJS.ProcessEnv = {
        ...stripServerInternalEnv(stripHostSessionLineageEnv(process.env)),
        PYTHONUTF8: '1', PYTHONUNBUFFERED: '1',
        CODEY_ANTIGRAVITY_SESSION_ID: nativeId,
      };
      if (managed) {
        for (const name of ['CODEY_MODEL_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
          'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_GENAI_USE_VERTEXAI',
          'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION']) delete baseEnvironment[name];
      }
      const childEnvironment: NodeJS.ProcessEnv = {
        ...baseEnvironment,
        CODEY_SESSION_ID: key,
      };
      hookEnv = baseEnvironment;
      hooksConfig = await loadAntigravityHooks(cwd, { env: baseEnvironment });
      const contextBlocks: string[] = [];
      if (hooksConfig.SessionStart?.length) {
        const launchId = !existing ? readOptionalString(options.memoryLaunchId) : undefined;
        const startEnv = launchId ? { ...baseEnvironment, CODEY_MEMORY_LAUNCH_ID: launchId } : baseEnvironment;
        const startHook = await runAntigravityHooks(hooksConfig, 'SessionStart', {
          session_id: nativeId, cwd, source: existing ? 'resume' : 'startup',
        }, { cwd, env: startEnv });
        sessionStartRan = true;
        if (startHook.additionalContext) contextBlocks.push(startHook.additionalContext);
      }
      if (hooksConfig.UserPromptSubmit?.length) {
        const promptHook = await runAntigravityHooks(hooksConfig, 'UserPromptSubmit', {
          session_id: nativeId, cwd, prompt: command,
        }, { cwd, env: childEnvironment });
        if (promptHook.blocked) {
          throw new Error(promptHook.reason || 'Blocked by UserPromptSubmit hook.');
        }
        if (promptHook.additionalContext) contextBlocks.push(promptHook.additionalContext);
      }
      const hookEvents = (['PreToolUse', 'PostToolUse', 'Stop'] as const)
        .filter(eventName => Boolean(hooksConfig[eventName]?.length));
      const child = dependencies.createBridge?.(cwd, childEnvironment) ?? spawn(antigravityPython(), [antigravityBridge()], {
        cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        detached: process.platform !== 'win32',
        env: childEnvironment,
      });
      const closed = new Promise<number | null>(resolve => {
        child.once('error', error => { reportError(error); resolve(null); });
        child.once('close', resolve);
      });
      turn = { child, closed, aborted: false, closeBridge: proxy?.close };
      turns.set(key, turn);
      // Never log stderr: SDK diagnostics can contain request headers or keys.
      child.stderr.resume();
      child.stdin.on('error', error => { if (!turn?.aborted) reportError(error); });
      startupTimer = setTimeout(() => {
        reportError(new Error('Antigravity SDK did not start within 60 seconds.'));
        void stopChild(turn!, false);
      }, dependencies.startupTimeoutMs ?? 60_000);
      const mcpServers = await new AntigravityMcpProvider().listRuntimeServers(cwd);
      const skillsPaths = await resolveExistingSharedSkillRoots(cwd);
      if (swarmEnabled) {
        const swarmSkillsRoot = antigravitySwarmSkillsDir();
        if (!skillsPaths.includes(swarmSkillsRoot)) {
          skillsPaths.push(swarmSkillsRoot);
        }
      }
      if (swarmExplicit) {
        contextBlocks.unshift(readAntigravitySwarmSkillInstructions());
      }
      const flushPendingSwarmTools = async () => {
        if (pendingSwarmTools.size === 0) return;
        for (const [toolId, entry] of pendingSwarmTools) {
          await record(emit({
            kind: 'tool_result',
            id: `${toolId}:result`,
            toolId,
            toolName: entry.toolName,
            content: entry.summary,
            isError: false,
          }));
        }
        pendingSwarmTools.clear();
        emit({ kind: 'status', text: 'swarm_update' });
      };
      child.stdin.write(JSON.stringify({
        prompt: effectivePrompt,
        ...(slashCommand ? { slashCommand } : {}),
        ...(compact ? { compact: true } : {}),
        ...(swarmEnabled ? { swarm: true } : {}),
        ...(contextBlocks.length ? { context: contextBlocks.join('\n\n') } : {}),
        ...(hookEvents.length ? { hookEvents } : {}),
        cwd, model, effort, credentials, managed,
        conversationId: sdkConversationId, resume: Boolean(existing),
        stateDir,
        permissionMode: effectivePermissionMode,
        attachments: attachmentPaths, mcpServers,
        skillsPaths,
        instructions: await workspaceInstructions(cwd),
      }) + '\n');
      for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
        if (line.length > 16 * 1024 * 1024) throw new Error('Antigravity SDK event exceeds the size limit.');
        const event = readObjectRecord(JSON.parse(line));
        if (!event) throw new Error('Invalid Antigravity SDK event.');
        if (event.event === 'ready') {
          if (event.conversationId !== sdkConversationId) throw new Error('Antigravity returned a different conversation ID.');
          clearTimeout(startupTimer);
          ready = true;
          if (!existing) await antigravitySessionStore.create({
            id: nativeId, projectPath: cwd, title: command.split('\n')[0].slice(0, 100),
            createdAt: new Date().toISOString(), model,
          });
          writer.setSessionId?.(nativeId);
          emit({ kind: 'session_created', newSessionId: nativeId });
          await antigravitySessionStore.setModel(nativeId, model);
          await record(createNormalizedMessage({
            kind: 'text', role: 'user', content: command,
            id: `${turnId}:user`, forkAnchorId: `${turnId}:user`,
            clientMessageId: readOptionalString(options.clientUserMessageId),
            provider, sessionId: key, images: options.images, files: options.files,
          }));
          await new AntigravitySessionSynchronizer().synchronizeFile(antigravitySessionStore.transcript(nativeId));
        } else if (event.event === 'hook') {
          const requestId = readOptionalString(event.requestId);
          const hookEvent = readOptionalString(event.hookEvent) as AntigravityHookEvent | undefined;
          if (!requestId || !hookEvent || turn.aborted) continue;
          const hookPayload = {
            ...(readObjectRecord(event.payload) ?? {}),
            session_id: nativeId,
            cwd,
          };
          const task = runAntigravityHooks(hooksConfig, hookEvent, hookPayload, { cwd, env: childEnvironment })
            .catch(() => ({ blocked: false }))
            .then(result => {
              if (!turn?.aborted && child.stdin.writable) {
                child.stdin.write(JSON.stringify({ event: 'hook_result', requestId, result }) + '\n');
              }
            })
            .finally(() => { pendingHooks.delete(task); });
          pendingHooks.add(task);
        } else if (event.event === 'tool_start') {
          const tool = readObjectRecord(event.tool) ?? {};
          const toolName = String(tool.name);
          const toolId = String(tool.id || `${tool.step_id}:${toolName}`);
          if (!toolIds.has(toolId)) {
            toolIds.add(toolId);
            await record(emit({ kind: 'tool_use', id: `${toolId}:call`, toolId,
              toolName, toolInput: tool.args }));
            if (SWARM_TOOL_NAMES.has(toolName)) {
              const args = readObjectRecord(tool.args);
              const action = readOptionalString(args?.action);
              const target = readOptionalString(args?.name) ?? readOptionalString(args?.title);
              const summary = toolName === 'swarm' && action
                ? `Swarm ${action}${target ? ` (${target})` : ''} completed.`
                : `${toolName} completed.`;
              pendingSwarmTools.set(toolId, { toolName, summary });
              emit({ kind: 'status', text: 'swarm_update' });
            }
          }
        } else if (event.event === 'permission') {
          const requestId = readOptionalString(event.requestId);
          if (!requestId || turn.aborted) continue;
          let input = event.input;
          if (event.question) {
            const questions = readObjectRecord(input)?.questions;
            input = { questions: Array.isArray(questions) ? questions.map(raw => {
              const question = readObjectRecord(raw) ?? {};
              return {
                question: question.question, header: 'Google',
                multiSelect: question.is_multi_select === true,
                options: Array.isArray(question.options) ? question.options.map(rawOption => {
                  const option = readObjectRecord(rawOption) ?? {};
                  return { label: option.text, description: '' };
                }) : [],
              };
            }) : [] };
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          const pending: PendingPrompt = {
          requestId, sessionId: key, toolName: String(event.toolName), input,
          context: { canRemember: false }, receivedAt: new Date(),
            answer: decision => {
              if (!prompts.delete(requestId)) return;
              clearTimeout(timer);
              requestIds.delete(requestId);
              emit({ kind: 'permission_resolved', requestId });
              if (child.stdin.writable) child.stdin.write(JSON.stringify({ event: 'decision', requestId, ...decision }) + '\n');
            },
          };
          prompts.set(requestId, pending);
          requestIds.add(requestId);
          timer = setTimeout(() => pending.answer({ allow: false, message: 'Approval timed out.' }),
            dependencies.approvalTimeoutMs ?? (event.question ? 30 * 60_000 : 60_000));
        emit({ kind: 'permission_request', requestId, toolName: pending.toolName, input, context: pending.context });
        } else if (event.event === 'step') {
          const step = readObjectRecord(event.step) ?? {};
          const isSubagentStep = Boolean(readOptionalString(step.parent_trajectory_id));
          if (isSubagentStep) {
            // Worker/subagent trajectories belong to the Swarm Board & member transcripts,
            // never interleaved into the coordinator's main chat bubble.
            if (['DONE', 'ERROR', 'CANCELED'].includes(String(step.status))) {
              emit({ kind: 'status', text: 'swarm_update' });
            }
            continue;
          }
          if (step.source === 'MODEL') {
            await flushPendingSwarmTools();
          }
          const id = String(step.id || `${turnId}:${step.step_index}`);
          const state = texts.get(id) ?? { content: '', thinking: '' };
          if (typeof step.content_delta === 'string' && step.content_delta && step.source === 'MODEL' && step.target === 'TARGET_USER') {
            state.content += step.content_delta;
            emit({ kind: 'stream_delta', content: step.content_delta, model });
          }
          if (typeof step.thinking_delta === 'string' && step.thinking_delta) {
            state.thinking += step.thinking_delta;
          }
          texts.set(id, state);
          if (['DONE', 'ERROR', 'CANCELED'].includes(String(step.status)) && !recordedTexts.has(id)) {
            const content = step.source === 'MODEL' && step.target === 'TARGET_USER'
              ? String(step.content || state.content) : '';
            const thinking = String(step.thinking || state.thinking);
            if (thinking) await record(emit({ kind: 'thinking', id: `${id}:thinking`, content: thinking, model }));
            if (content) {
              // Text already streamed: persist the same response, do not append it twice live.
              if (!state.content) emit({ kind: 'stream_delta', content, model });
              emit({ kind: 'stream_end', model });
              await record(createNormalizedMessage({ kind: 'text', role: 'assistant',
                id, forkAnchorId: id, content, model, provider, sessionId: key }));
            }
            recordedTexts.add(id);
          }
          if (step.type === 'COMPACTION' && step.status === 'DONE') {
            const compactId = `${id}:compact`;
            await record(emit({ kind: 'text', role: 'assistant', id: compactId, forkAnchorId: compactId,
              content: String(step.content || 'Context compacted.'),
              compact: { phase: 'done' }, isCompactSummary: true }));
          }
          if (step.status === 'ERROR' && step.error) await record(emit({ kind: 'error', content: String(step.error) }));
        } else if (event.event === 'tool_result') {
          const result = readObjectRecord(event.result) ?? {};
          const toolName = String(result.name);
          const toolId = String(result.id || `${result.step_id}:${toolName}`);
          pendingSwarmTools.delete(toolId);
          await record(emit({ kind: 'tool_result', id: `${toolId}:result`, toolId,
            toolName, content: stringify(result.error || result.result), isError: Boolean(result.error) }));
          if (SWARM_TOOL_NAMES.has(toolName)) {
            emit({ kind: 'status', text: 'swarm_update' });
          }
        } else if (event.event === 'usage') {
          await publishUsage(event.usage);
        } else if (event.event === 'error') {
          reportError(String(event.message || 'Antigravity SDK failed.'));
        } else if (event.event === 'result') {
          await flushPendingSwarmTools();
          resultReceived = true;
          if (event.cancelled === true && !turn.aborted) {
            reportError(new Error('Antigravity SDK cancelled the turn before completion.'));
          }
          await publishUsage(event.usage);
          child.stdin.end();
        }
      }
      const exitCode = await closed;
      if (!turn.aborted && (exitCode !== 0 || !ready || !resultReceived)) {
        reportError(new Error(`Antigravity SDK ended without completing the turn (exit ${exitCode}).`));
      }
    } catch (error) {
      if (!turn?.aborted) reportError(error);
    } finally {
      clearTimeout(startupTimer);
      for (const id of requestIds) prompts.get(id)?.answer({ allow: false, message: 'Run ended.' });
      if (turn) {
        if (turn.child.exitCode === null && turn.child.signalCode === null) {
          await stopChild(turn, false);
        }
        turns.delete(key);
      }
      await proxy?.close();
      await Promise.allSettled([...pendingHooks]);
      if ((ready || sessionStartRan) && resolvedCwd && hookEnv && hooksConfig.SessionEnd?.length) {
        await runAntigravityHooks(hooksConfig, 'SessionEnd', {
          session_id: nativeId, cwd: resolvedCwd, reason: turn?.aborted ? 'aborted' : 'other',
        }, { cwd: resolvedCwd, env: hookEnv }).catch(() => undefined);
      }
      if (ready) {
        // Preserve an interrupted answer so a reload does not erase streamed work.
        for (const [id, text] of texts) {
          if (!recordedTexts.has(id) && text.content) {
            await record(createNormalizedMessage({
              id, provider, sessionId: key, kind: 'text', role: 'assistant', content: text.content, model,
            }));
          }
        }
        // The native harness may flush its last usage row only as it exits,
        // including on cancellation/error before a result event.
        await publishUsage(undefined);
      }
    }
    if (turn?.aborted) return; // The authenticated abort gateway owns the terminal event.
    emit(createCompleteMessage({ provider, sessionId: key, exitCode: failed ? 1 : 0 }));
    if (failed) throw (failedError instanceof AppError ? failedError : new Error(failed));
  }

  return {
    run,
    canInterrupt: sessionId => turns.has(sessionId),
    prepareObservation: (sessionId, context) => prepareAntigravityDesktopObservation(sessionId, context, {
      client: desktopClient,
      pollMs: dependencies.desktopPollMs,
      desktopHome: dependencies.desktopHome,
      projectsDir: dependencies.desktopProjectsDir,
    }),
    abort(sessionId) {
      const turn = turns.get(sessionId);
      if (turn) {
        turn.stopping ??= stopChild(turn);
        return turn.stopping;
      }
      const observer = desktopObservers.get(sessionId);
      if (observer) {
        desktopObservers.delete(sessionId);
        observer.abort();
        return true;
      }
      return false;
    },
    permissions: {
      resolve: (requestId, decision) => prompts.get(requestId)?.answer(decision),
      listPending: sessionId => [...prompts.values()]
        .filter(prompt => prompt.sessionId === sessionId)
        .map(({ answer: _answer, ...prompt }) => prompt),
    },
  };
}

/** Registry runtime backed by the official Python SDK, with UI-owned tool approvals. */
export const antigravityRuntime = createAntigravityRuntime();
