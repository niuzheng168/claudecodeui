import { buildPrWorkerBrief } from '@/modules/providers/services/pr-inspector.service.js';
import { CODEY_DEPLOY_VERIFY_SKILL } from '@/modules/providers/shared/skills/codey-bundled-skills.js';
import type { PrDriveWorkerContext } from '@/modules/providers/services/pr-inspector.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import type {
  NormalizedMessage,
  PrDeployE2eState,
  PrDeployReport,
  PrDeployStage,
  PrDeployStageState,
} from '@/shared/index.js';

/**
 * What a PR auto-drive's background worker session is asked and what it
 * reports back. The worker is an ordinary child session of the session that
 * made the PR, so it runs on whichever harness that session uses; everything
 * here is plain text in and plain text out. The worker ends a PR turn with a
 * `<codey-pr-status>` line and a deployment check with a JSON
 * `<codey-deploy-status>` block (shared/skills/codey-oversee).
 */

const MAX_REPLY_CHARS = 32_000;
const MAX_STAGES = 16;
const MAX_STAGE_NAME = 80;
const MAX_DETAIL = 500;
const MAX_SUMMARY = 500;
const MAX_MAP = 4_000;
const MAX_PROMPT_REPORT = 6_000;

const STAGE_STATES: readonly PrDeployStageState[] = ['pending', 'in_progress', 'blocked', 'deployed', 'succeeded', 'failed', 'skipped'];
const E2E_STATES: readonly PrDeployE2eState[] = ['pending', 'running', 'passed', 'failed', 'skipped', 'n/a'];
const REPORT_STATES: readonly PrDeployReport['state'][] = ['tracking', 'succeeded', 'failed', 'needs_human'];

export type PrWorkerStatus = { state: 'pushed' | 'waiting' | 'needs_human'; summary: string };

export type WorkerReply = { text: string; at: string | null };

function clip(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function safeUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Maps the loose words an agent may use onto the stage states the UI knows. */
function normalizeStageState(value: unknown): PrDeployStageState {
  const raw = typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
  if ((STAGE_STATES as readonly string[]).includes(raw)) return raw as PrDeployStageState;
  if (['running', 'rolling_out', 'deploying', 'inprogress', 'started'].includes(raw)) return 'in_progress';
  if (['done', 'completed', 'complete', 'passed', 'verified', 'success'].includes(raw)) return 'succeeded';
  if (['waiting_approval', 'awaiting_approval', 'approval', 'gated', 'waiting'].includes(raw)) return 'blocked';
  if (['error', 'broken', 'rolled_back'].includes(raw)) return 'failed';
  if (['not_started', 'queued', 'notstarted'].includes(raw)) return 'pending';
  return 'pending';
}

function normalizeE2eState(value: unknown): PrDeployE2eState | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const raw = value.trim().toLowerCase();
  if ((E2E_STATES as readonly string[]).includes(raw)) return raw as PrDeployE2eState;
  if (['pass', 'ok', 'success', 'succeeded', 'green'].includes(raw)) return 'passed';
  if (['fail', 'error', 'red'].includes(raw)) return 'failed';
  if (['in_progress', 'in progress', 'started'].includes(raw)) return 'running';
  if (['na', 'none', 'not applicable'].includes(raw)) return 'n/a';
  return 'pending';
}

/** The JSON inside the last `<codey-deploy-status>` block of a reply, normalized; null when there is none or it doesn't parse. */
export function parseDeployReport(text: string, reportedAt: string): PrDeployReport | null {
  const blocks = [...text.matchAll(/<codey-deploy-status>([\s\S]*?)<\/codey-deploy-status>/gi)];
  const body = blocks.at(-1)?.[1]?.trim();
  if (!body) return null;
  const json = body.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    raw = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const stateRaw = typeof raw.state === 'string' ? raw.state.trim().toLowerCase() : '';
  const state = (REPORT_STATES as readonly string[]).includes(stateRaw) ? stateRaw as PrDeployReport['state'] : 'tracking';
  const stages: PrDeployStage[] = [];
  for (const entry of Array.isArray(raw.stages) ? raw.stages.slice(0, MAX_STAGES) : []) {
    if (!entry || typeof entry !== 'object') continue;
    const stage = entry as Record<string, unknown>;
    const name = clip(stage.name, MAX_STAGE_NAME);
    if (!name) continue;
    const e2e = normalizeE2eState(stage.e2e);
    const detail = clip(stage.detail, MAX_DETAIL);
    const url = safeUrl(stage.url);
    stages.push({
      name,
      state: normalizeStageState(stage.state),
      ...(e2e ? { e2e } : {}),
      ...(detail ? { detail } : {}),
      ...(url ? { url } : {}),
    });
  }
  const minutes = typeof raw.nextCheckMinutes === 'number' && Number.isFinite(raw.nextCheckMinutes)
    ? Math.round(raw.nextCheckMinutes)
    : undefined;
  const summary = clip(raw.summary, MAX_SUMMARY);
  const map = clip(raw.map, MAX_MAP);
  return {
    state,
    ...(summary ? { summary } : {}),
    stages,
    ...(map ? { map } : {}),
    ...(minutes !== undefined ? { nextCheckMinutes: minutes } : {}),
    reportedAt,
  };
}

/** The last `<codey-pr-status>` line of a PR turn's reply, if the worker wrote one. */
export function parsePrWorkerStatus(text: string): PrWorkerStatus | null {
  const matches = [...text.matchAll(/<codey-pr-status\s+state\s*=\s*["']?([a-z_]+)["']?\s*>([\s\S]*?)<\/codey-pr-status>/gi)];
  const last = matches.at(-1);
  if (!last) return null;
  const state = last[1].toLowerCase();
  if (state !== 'pushed' && state !== 'waiting' && state !== 'needs_human') return null;
  return { state, summary: clip(last[2], MAX_SUMMARY) ?? '' };
}

/** The worker's reply to its last prompt: every assistant text after the last user message. */
export async function readWorkerReply(
  sessionId: string,
  history: (id: string) => Promise<{ messages: NormalizedMessage[] }> = (id) => sessionsService.fetchHistory(id, { limit: 100, offset: 0 }),
): Promise<WorkerReply> {
  const { messages } = await history(sessionId);
  let lastUser = -1;
  messages.forEach((message, index) => {
    if (message.role === 'user' && message.kind === 'text') lastUser = index;
  });
  const reply = messages
    .slice(lastUser + 1)
    .filter((message) => message.role === 'assistant' && message.kind === 'text' && typeof message.content === 'string' && message.content);
  return {
    text: reply.map((message) => message.content).join('\n\n').slice(-MAX_REPLY_CHARS),
    at: reply.at(-1)?.timestamp ?? null,
  };
}

/** A report as the next check-in sees it: its last word, without the map (which goes in separately). */
function describeReport(report: PrDeployReport): string {
  const { map: _map, ...rest } = report;
  const text = JSON.stringify(rest);
  return text.length > MAX_PROMPT_REPORT ? `${text.slice(0, MAX_PROMPT_REPORT)}…` : text;
}

export type DeployCheckInput = {
  worker: PrDriveWorkerContext;
  pr: {
    url: string;
    platform: 'github' | 'ado';
    number: number;
    title: string | null;
    repository: string | null;
    targetBranch?: string;
  };
  mergeCommitSha: string | null;
  check: number;
  startedAt: string | null;
  /** When Codey stops following the rollout. */
  endsAt: string | null;
  /** How often Codey checks in, and the longest wait the worker may ask for. */
  checkHours: number;
  maxCheckHours: number;
  previous: PrDeployReport | null;
  /** How this repository deployed last time, from an earlier drive's worker. */
  knownMap: string | null;
  /** The last check-in ended without its `<codey-deploy-status>` block. */
  missedReport?: boolean;
};

/** One deployment check-in for the worker (深化落实). */
export function buildDeployCheckPrompt(input: DeployCheckInput): string {
  const { pr, worker } = input;
  const lines = [
    `<codey-deploy-verify pr="${pr.url}" platform="${pr.platform}" number="${pr.number}" check="${input.check}">`,
    ...buildPrWorkerBrief(worker, { url: pr.url, title: pr.title }, CODEY_DEPLOY_VERIFY_SKILL),
    `The PR is merged${input.startedAt ? ` (tracking since ${input.startedAt})` : ''}. Follow the change through this repository's deployment rings (for example TIP → Canary → Prod), run the E2E checks that are due in every ring it has reached, and report.`,
    `- Repository: ${pr.repository ?? '(see the PR)'}${pr.targetBranch ? `, target branch \`${pr.targetBranch}\`` : ''}`,
    input.mergeCommitSha
      ? `- Merge commit: ${input.mergeCommitSha}`
      : '- Merge commit: not known yet — find it from the PR.',
  ];
  if (input.missedReport) {
    lines.push('', 'Your last check-in ended without the `<codey-deploy-status>` block, so Codey could not read it. Reuse what you already found, finish the check, and end with the block this time.');
  }
  if (input.previous) {
    lines.push('', 'Your last report (carry on from it; don\'t redo rings that already passed):', describeReport(input.previous));
    if (input.previous.map) lines.push('', 'Your deployment map so far:', input.previous.map);
  } else if (input.knownMap) {
    lines.push('', 'Deployment map an earlier check wrote for this repository (confirm it still holds, then use it):', input.knownMap);
  }
  lines.push(
    '',
    `This is one check-in: Codey wakes you again in ${input.checkHours} hours, or later if \`nextCheckMinutes\` asks for it (at most ${input.maxCheckHours} hours), so don't wait for the rollout in this turn.`,
    ...(input.endsAt ? [`Codey follows the rollout until ${input.endsAt}; after that the user decides whether to keep going.`] : []),
    'Don\'t approve gates, start or roll back production deployments, or change infrastructure.',
    'End your reply with exactly one `<codey-deploy-status>` block holding the JSON report the skill describes.',
    '</codey-deploy-verify>',
  );
  return lines.join('\n');
}
