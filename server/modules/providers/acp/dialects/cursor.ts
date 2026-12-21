import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import spawn from 'cross-spawn';

import { cursorRuntime } from '@/modules/providers/list/cursor/cursor-runtime.provider.js';
import type { IProviderRuntime } from '@/shared/interfaces.js';
import type { ProviderCapabilities, ProviderPermissionDecision } from '@/shared/types.js';
import { readObjectRecord, readOptionalString } from '@/shared/utils.js';

import {
  type AcpCustomRequestAction,
  type AcpDialect,
  type AcpQuestionItem,
  type AcpToolCallUpdate,
  type AcpToolDiff,
} from './acp-dialect.js';

const CURSOR_ACP_PROBE_TIMEOUT_MS = 3_000;
const CURSOR_SKIP_OPTION_ID = '__ask_question_skip__';

export const CURSOR_LEGACY_CAPABILITIES: Omit<ProviderCapabilities, 'provider'> = {
  permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
  defaultPermissionMode: 'default',
  supportsImages: true,
  supportsFiles: true,
  supportsAbort: true,
  supportsPermissionRequests: false,
  supportsTokenUsage: false,
  supportsEffort: false,
  effortLevels: [],
  supportsMessageEditing: false,
  supportsSessionForking: false,
  supportsSideQuestions: false,
  supportsSteering: false,
  supportsSendingOverBackgroundWork: false,
  supportsContextClearing: false,
};

export const CURSOR_ACP_CAPABILITIES: Omit<ProviderCapabilities, 'provider'> = {
  permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
  defaultPermissionMode: 'default',
  supportsImages: true,
  supportsFiles: true,
  supportsAbort: true,
  supportsPermissionRequests: true,
  supportsTokenUsage: true,
  supportsEffort: true,
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  supportsMessageEditing: false,
  supportsSessionForking: false,
  supportsSideQuestions: false,
  supportsSteering: false,
  supportsSendingOverBackgroundWork: false,
  supportsContextClearing: false,
};

function resolveCursorConfigDir(homeDir: string, env: NodeJS.ProcessEnv): string {
  const explicit = readOptionalString(env.CURSOR_CONFIG_DIR);
  if (explicit) {
    return path.resolve(explicit);
  }
  const xdgConfig = readOptionalString(env.XDG_CONFIG_HOME);
  if (xdgConfig) {
    return path.join(path.resolve(xdgConfig), 'cursor');
  }
  return path.join(homeDir, '.cursor');
}

/**
 * Probes whether a `cursor-agent` binary supports the `acp` subcommand.
 */
export function probeCursorAcpSupportSync(binaryPath: string): boolean {
  if (!binaryPath) {
    return false;
  }
  try {
    const result = spawn.sync(binaryPath, ['acp', '--help'], {
      stdio: 'ignore',
      timeout: CURSOR_ACP_PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}

function resolveCursorBinarySync(env: NodeJS.ProcessEnv, homeDir: string): string | null {
  const extraDirs = [path.join(homeDir, '.local', 'bin')];
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const rawPath = env[pathKey] ?? '';
  const searchDirs = [...extraDirs, ...rawPath.split(path.delimiter).filter(Boolean)];
  const names = process.platform === 'win32'
    ? ['cursor-agent.exe', 'cursor-agent.cmd', 'cursor-agent.bat', 'cursor-agent']
    : ['cursor-agent'];

  for (const dir of searchDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fsSync.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // Keep scanning.
      }
    }
  }
  return null;
}

let cachedCursorSyncProbe: { binaryPath: string; mtimeMs: number; supported: boolean } | null = null;

/** Resets the synchronous Cursor ACP probe cache (for tests). */
export function resetCursorAcpProbeCache(): void {
  cachedCursorSyncProbe = null;
}

/**
 * Synchronously determines whether Cursor ACP capabilities are active
 * (respecting `CODEY_CURSOR_TRANSPORT=acp|legacy|auto` and caching binary probe).
 */
export function isCursorAcpTransportEnabledSync(env: NodeJS.ProcessEnv = process.env): boolean {
  const override = env.CODEY_CURSOR_TRANSPORT?.trim().toLowerCase();
  if (override === 'legacy') {
    return false;
  }
  if (override === 'acp') {
    return true;
  }

  const homeDir = env.HOME || env.USERPROFILE || os.homedir();
  const binaryPath = resolveCursorBinarySync(env, homeDir);
  if (!binaryPath) {
    return false;
  }

  let mtimeMs = -1;
  try {
    mtimeMs = Math.trunc(fsSync.statSync(binaryPath).mtimeMs);
  } catch {
    return false;
  }

  if (
    cachedCursorSyncProbe
    && cachedCursorSyncProbe.binaryPath === binaryPath
    && cachedCursorSyncProbe.mtimeMs === mtimeMs
  ) {
    return cachedCursorSyncProbe.supported;
  }

  const supported = probeCursorAcpSupportSync(binaryPath);
  cachedCursorSyncProbe = { binaryPath, mtimeMs, supported };
  return supported;
}

function cleanCursorDiff(diff: AcpToolDiff): AcpToolDiff {
  let oldText = diff.oldText;
  let newText = diff.newText;

  if (
    oldText === '-- /dev/null'
    || oldText === '--- /dev/null'
    || oldText === '/dev/null'
  ) {
    oldText = null;
  }

  if (typeof newText === 'string') {
    newText = newText.replace(/^\+{2,3}\s+b\/[^\r\n]*\r?\n/, '');
  }

  return {
    ...diff,
    ...(oldText !== undefined ? { oldText } : {}),
    ...(newText !== undefined ? { newText } : {}),
  };
}

function normalizeCursorToolUpdate(update: AcpToolCallUpdate): AcpToolCallUpdate {
  let nextDiff = update.diff;
  if (nextDiff && typeof nextDiff === 'object') {
    nextDiff = cleanCursorDiff(nextDiff);
  }

  let nextContent = update.content;
  if (Array.isArray(update.content)) {
    let changed = false;
    const mapped = update.content.map((block) => {
      if (!block || typeof block !== 'object' || block.type !== 'diff') {
        return block;
      }
      changed = true;
      const cleaned = cleanCursorDiff({
        path: typeof block.path === 'string' ? block.path : undefined,
        oldText: typeof block.oldText === 'string' || block.oldText === null ? block.oldText : undefined,
        newText: typeof block.newText === 'string' ? block.newText : undefined,
      });
      return {
        ...block,
        ...cleaned,
      };
    });
    if (changed) {
      nextContent = mapped;
    }
  }

  return {
    ...update,
    ...(nextDiff ? { diff: nextDiff } : {}),
    ...(nextContent ? { content: nextContent } : {}),
    diffNullOldTextIsNewFile: true,
  };
}

function readAnswerValues(
  decision: ProviderPermissionDecision,
  question: AcpQuestionItem,
  index: number,
): string[] {
  const updated = readObjectRecord(decision.updatedInput);
  const answers = readObjectRecord(updated?.answers);
  const rawValue = answers?.[question.question]
    ?? (question.questionId ? answers?.[question.questionId] : undefined)
    ?? answers?.[String(index)]
    ?? (typeof decision.message === 'string' && decision.message.trim() ? decision.message.trim() : undefined);

  if (Array.isArray(rawValue)) {
    return rawValue
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean);
  }
  if (typeof rawValue === 'string' && rawValue.trim()) {
    return question.multiSelect
      ? rawValue.split(',').map((part) => part.trim()).filter(Boolean)
      : [rawValue.trim()];
  }
  return [];
}

function parseCursorQuestionItems(params: Record<string, unknown>): AcpQuestionItem[] {
  const rawQuestions = Array.isArray(params.questions)
    ? params.questions
    : readOptionalString(params.question) || readOptionalString(params.prompt)
      ? [params]
      : [];

  const items: AcpQuestionItem[] = [];
  for (let idx = 0; idx < rawQuestions.length; idx += 1) {
    const entry = readObjectRecord(rawQuestions[idx]);
    if (!entry) {
      continue;
    }
    const question = readOptionalString(entry.question)
      ?? readOptionalString(entry.prompt)
      ?? readOptionalString(entry.text)
      ?? 'Please answer the following question:';
    const questionId = readOptionalString(entry.id)
      ?? readOptionalString(entry.questionId)
      ?? `q_${idx}`;
    const header = readOptionalString(entry.header) ?? readOptionalString(entry.title);
    const rawOptions = Array.isArray(entry.options) ? entry.options : [];
    const options = rawOptions
      .map((opt) => {
        const rec = readObjectRecord(opt);
        if (!rec) {
          return null;
        }
        const value = readOptionalString(rec.id)
          ?? readOptionalString(rec.optionId)
          ?? readOptionalString(rec.value)
          ?? readOptionalString(rec.label);
        const label = readOptionalString(rec.label)
          ?? readOptionalString(rec.name)
          ?? value;
        if (!label) {
          return null;
        }
        const description = readOptionalString(rec.description);
        return {
          label,
          ...(description ? { description } : {}),
          ...(value ? { value } : {}),
        };
      })
      .filter((opt): opt is { label: string; description?: string; value?: string } => opt !== null);

    items.push({
      questionId,
      question,
      ...(header ? { header } : {}),
      options,
      multiSelect: Boolean(entry.multiSelect ?? entry.allowMultiple),
      custom: entry.custom !== false,
    });
  }
  return items;
}

function handleCursorCustomRequest(
  method: string,
  params: unknown,
): AcpCustomRequestAction | undefined {
  const record = readObjectRecord(params) ?? {};

  if (method === 'cursor/ask_question') {
    const questions = parseCursorQuestionItems(record);
    return {
      kind: 'ask_user_question',
      questions,
      mapAnswer: (decision) => {
        if (!decision.allow) {
          return { outcome: { outcome: 'cancelled' } };
        }
        const answers = questions.map((question, index) => {
          const picked = readAnswerValues(decision, question, index);
          const selectedOptionIds = picked.map((entry) => {
            const matched = question.options.find(
              (opt) => opt.value === entry || opt.label === entry,
            );
            return matched?.value ?? entry;
          });
          return {
            questionId: question.questionId ?? `q_${index}`,
            selectedOptionIds,
          };
        });
        return {
          outcome: {
            outcome: 'answered',
            answers,
          },
        };
      },
    };
  }

  // Cursor encodes some questions inside `session/request_permission` with a
  // `__ask_question_skip__` sentinel option. Intercepting here guarantees
  // `bypassPermissions` never auto-approves the first option.
  if (method === 'session/request_permission') {
    const rawOptions = Array.isArray(record.options) ? record.options : [];
    const parsedOptions = rawOptions
      .map((item) => readObjectRecord(item))
      .filter((item): item is Record<string, unknown> => item !== null && typeof item.optionId === 'string');

    const skipOption = parsedOptions.find(
      (opt) => opt.optionId === CURSOR_SKIP_OPTION_ID || opt.name === CURSOR_SKIP_OPTION_ID,
    );
    if (skipOption) {
      const toolCall = readObjectRecord(record.toolCall);
      const questionText = readOptionalString(record.prompt)
        ?? readOptionalString(toolCall?.title)
        ?? 'Cursor is asking a question';
      const selectableOptions = parsedOptions
        .filter((opt) => opt !== skipOption)
        .map((opt) => {
          const optionId = String(opt.optionId);
          return {
            label: readOptionalString(opt.name) ?? optionId,
            value: optionId,
          };
        });
      const question: AcpQuestionItem = {
        questionId: 'permission_question',
        question: questionText,
        options: selectableOptions,
        multiSelect: false,
        custom: false,
      };
      return {
        kind: 'ask_user_question',
        questions: [question],
        mapAnswer: (decision) => {
          if (!decision.allow) {
            return {
              outcome: {
                outcome: 'selected',
                optionId: String(skipOption.optionId),
              },
            };
          }
          const picked = readAnswerValues(decision, question, 0)[0];
          const matched = selectableOptions.find(
            (opt) => opt.value === picked || opt.label === picked,
          );
          if (matched?.value) {
            return {
              outcome: {
                outcome: 'selected',
                optionId: matched.value,
              },
            };
          }
          return {
            outcome: {
              outcome: 'selected',
              optionId: String(skipOption.optionId),
            },
          };
        },
      };
    }
  }

  if (method === 'cursor/create_plan') {
    const planText = readOptionalString(record.plan)
      ?? readOptionalString(record.content)
      ?? readOptionalString(record.markdown)
      ?? readOptionalString(record.summary)
      ?? (Array.isArray(record.steps)
        ? record.steps
          .map((step, i) => {
            if (typeof step === 'string') {
              return `${i + 1}. ${step}`;
            }
            const stepRec = readObjectRecord(step);
            const title = readOptionalString(stepRec?.title) ?? readOptionalString(stepRec?.content);
            return title ? `${i + 1}. ${title}` : '';
          })
          .filter(Boolean)
          .join('\n')
        : '')
      ?? 'Plan created.';
    return {
      kind: 'assistant_message_and_reply',
      text: planText || 'Plan created.',
      reply: { outcome: { outcome: 'accepted' } },
    };
  }

  if (method === 'cursor/update_todos') {
    const todos = Array.isArray(record.todos) ? record.todos : [];
    const completed = todos.filter((item) => {
      const rec = readObjectRecord(item);
      return rec?.status === 'completed' || rec?.done === true;
    }).length;
    const status = todos.length > 0
      ? `Updated todos (${completed}/${todos.length} completed)`
      : 'Updated todos';
    return {
      kind: 'status_and_reply',
      status,
      reply: {},
    };
  }

  if (method === 'cursor/task') {
    const title = readOptionalString(record.description)
      ?? readOptionalString(record.title)
      ?? 'Running Cursor subtask';
    return {
      kind: 'status_and_reply',
      status: title,
      reply: {},
    };
  }

  if (method === 'cursor/generate_image') {
    const prompt = readOptionalString(record.prompt);
    return {
      kind: 'status_and_reply',
      status: prompt ? `Generating image: ${prompt}` : 'Generating image',
      reply: {},
    };
  }

  return undefined;
}

/**
 * Cursor ACP v1 dialect unlocking interactive approvals, `AskUserQuestion`,
 * effort levels, and token usage with seamless legacy CLI fallback.
 */
export const CURSOR_ACP_DIALECT: AcpDialect = {
  id: 'cursor',
  displayName: 'Cursor',
  source: 'builtin',
  command: 'cursor-agent',
  installDirectories: ({ homeDir }) => [path.join(homeDir, '.local', 'bin')],
  buildArgs: () => ['--disable-auto-update', 'acp'],
  poolPolicy: {
    cwdScope: 'shared-multi-cwd',
    idleTtlMs: 60_000,
    resolveAccountKey: ({ homeDir, env }) => resolveCursorConfigDir(homeDir, env),
    getConfigFingerprintPaths: ({ homeDir, env }) => {
      const dir = resolveCursorConfigDir(homeDir, env);
      return [path.join(dir, 'cli-config.json'), path.join(dir, 'mcp.json')];
    },
  },
  clientCapabilities: {
    meta: { parameterizedModelPicker: true },
  },
  capabilities: CURSOR_ACP_CAPABILITIES,
  modelIdAliases: {
    auto: 'default',
  },
  historyMode: 'native',
  handleCustomRequest: handleCursorCustomRequest,
  normalizeToolUpdate: normalizeCursorToolUpdate,
  fallback: {
    transportOverrideEnv: 'CODEY_CURSOR_TRANSPORT',
    probeAcpSupport: async ({ binaryPath }) => probeCursorAcpSupportSync(binaryPath),
    legacyRuntime: cursorRuntime as IProviderRuntime,
    legacyCapabilities: CURSOR_LEGACY_CAPABILITIES,
  },
};
