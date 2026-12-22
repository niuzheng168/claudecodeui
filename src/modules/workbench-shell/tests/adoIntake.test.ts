import { describe, expect, it } from 'vitest';

import {
  chosenFields,
  intakeActions,
  intakePollDelay,
  itemPullRequests,
  preferredEffort,
  settingsSummary,
} from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import type { AdoIntakeItem } from '@/modules/workbench-shell/panels/project/ado/adoIntake';
import { diagnosisDirectories, startWorkspaces } from '@/modules/workbench-shell/panels/project/ado/adoWorkspaces';
import { NODE_A, NODE_B, PROJECT } from '@/modules/workbench-shell/tests/projectTabFixtures';

const item = (fields: Partial<AdoIntakeItem>): AdoIntakeItem => ({
  id: 42013,
  title: '登录后循环跳转',
  url: 'https://dev.azure.com/acme/voice/_workitems/edit/42013',
  status: 'proposed',
  ...fields,
});

const session = { nodeId: NODE_A, sessionId: 's-1', path: '/home/zhn/voice-agent/tasks/codey-ado-42013', provider: 'codex' };
const actions = (entry: AdoIntakeItem, now?: number) => {
  const { shown, more } = intakeActions(entry, now);
  return { shown: shown.map(({ action }) => action), more: more.map(({ action }) => action) };
};

/** The statuses each action is allowed from (`FROM` in src/ado-intake.mjs). */
const WAITING = ['proposed', 'triage_failed', 'asked', 'diagnose_failed', 'diagnosed'];
const FROM: Record<string, string[]> = {
  triage: ['proposed', 'triage_failed', 'asked', 'ignored', 'gone', 'diagnose_failed'],
  ignore: ['triage', ...WAITING, 'diagnose_queued', 'gone'],
  diagnose: [...WAITING, 'ignored', 'gone'],
  execute: ['diagnosed'],
  start: ['triage', ...WAITING, 'diagnose_queued', 'ignored', 'gone'],
  ask: WAITING,
  duplicate: WAITING,
  forward: ['triage', ...WAITING, 'diagnose_queued', 'ignored'],
  reject: ['triage', ...WAITING, 'diagnose_queued', 'started', 'ignored'],
  done: ['started', 'diagnosed'],
  remove: ['done', 'rejected', 'forwarded', 'duplicate', 'ignored', 'gone'],
};

describe('intakeActions', () => {
  it('offers only what the Portal accepts from each status', () => {
    const statuses = [
      'triage', 'triaging', 'proposed', 'triage_failed', 'asked', 'diagnose_queued', 'diagnosing', 'cross_checking', 'diagnosed',
      'diagnose_failed', 'started', 'done', 'rejected', 'forwarded', 'duplicate', 'ignored', 'gone',
    ];
    for (const status of statuses) {
      const { shown, more } = actions(item({ status, diagnosisSession: session, session }));
      for (const action of [...shown, ...more].filter((entry) => entry !== 'open-session')) {
        expect(FROM[action], `${action} from ${status}`).toContain(status);
      }
    }
  });

  it('leads with what triage or the diagnosis suggests', () => {
    expect(actions(item({ triage: { verdict: 'actionable', directory: { nodeId: NODE_A, path: '/x' } } })).shown).toEqual(['diagnose', 'start']);
    expect(actions(item({ triage: { verdict: 'other_project' } })).shown).toEqual(['forward', 'diagnose']);
    expect(actions(item({ triage: { verdict: 'not_ours' } })).shown).toEqual(['reject', 'diagnose']);
    const diagnosed = (verdict: string) => actions(item({ status: 'diagnosed', diagnosisSession: session, diagnosis: { verdict } })).shown;
    expect(diagnosed('fix')).toEqual(['execute', 'start', 'open-session']);
    expect(diagnosed('no_action')).toEqual(['done', 'ignore', 'open-session']);
    expect(diagnosed('needs_info')).toEqual(['ask', 'reject', 'open-session']);
    expect(actions(item({ status: 'diagnosed', diagnosisSession: session, diagnosis: { verdict: 'fix' } })).more).toContain('done');
    expect(actions(item({})).more).toContain('triage');
  });

  it('retries a start or an execution only once it has gone unanswered', () => {
    const now = Date.parse('2026-12-22T10:00:00Z');
    const fresh = item({ status: 'starting', startKind: 'execute', updatedAt: '2026-12-22T09:58:00Z' });
    expect(actions(fresh, now).shown).toEqual([]);
    const stale = { ...fresh, updatedAt: '2026-12-22T09:50:00Z' };
    expect(actions(stale, now).shown).toEqual(['execute']);
    expect(actions({ ...stale, startKind: 'start' }, now).shown).toEqual(['start']);
  });
});

describe('intakePollDelay', () => {
  it('looks again sooner while an item is triaged or started than while it is diagnosed', () => {
    expect(intakePollDelay([item({ status: 'proposed' })])).toBeNull();
    expect(intakePollDelay([item({ status: 'diagnosing' })])).toBe(30_000);
    expect(intakePollDelay([item({ status: 'diagnosing' }), item({ status: 'triaging' })])).toBe(10_000);
  });
});

describe('startWorkspaces', () => {
  const name = (nodeId: string) => (nodeId === NODE_A ? 'usw2' : 'pve');

  it('starts in the task folder of the main folder the triage chose, and marks it', () => {
    const { workspaces, preferred } = startWorkspaces(
      PROJECT,
      item({ triage: { directory: { nodeId: NODE_A, path: '/home/zhn/voice-agent/service' } } }),
      name,
    );
    expect(preferred).toBe(`task\n${NODE_A}\n/home/zhn/voice-agent`);
    expect(workspaces.map(({ mode }) => mode)).toEqual(['task', 'worktree', 'here']);
    expect(workspaces[0].label).toContain('tasks/codey-ado-42013');
    expect(workspaces[0].label).toContain('（建议）');
  });

  it('follows the triage on working in the directory itself', () => {
    const triage = { directory: { nodeId: NODE_B, path: '/root/tools' }, worktree: false };
    expect(startWorkspaces(PROJECT, item({ triage }), name).preferred).toBe(`here\n${NODE_B}\n/root/tools`);
  });

  it('carries on in the diagnosis session, unless a start elsewhere is being retried', () => {
    const diagnosed = item({ status: 'diagnosed', diagnosisSession: { ...session, directory: '/home/zhn/voice-agent' } });
    expect(startWorkspaces(PROJECT, diagnosed, name).preferred).toBe(`diagnosis\n${NODE_A}\n${session.path}`);
    const elsewhere = { ...diagnosed, status: 'starting', directory: { nodeId: NODE_B, path: '/root/tools' } };
    expect(startWorkspaces(PROJECT, elsewhere, name).preferred).toBe(`worktree\n${NODE_B}\n/root/tools`);
  });

  it('diagnoses in repositories, never in the main folder that holds them', () => {
    expect(diagnosisDirectories(PROJECT).map(({ path }) => path)).toEqual([
      '/home/zhn/voice-agent/web',
      '/home/zhn/voice-agent/service',
      '/root/tools',
    ]);
  });
});

describe('itemPullRequests', () => {
  it('adds what the sessions created since, takes the newest status and leaves linked ones out', () => {
    const stored = {
      url: 'https://acme.visualstudio.com/voice/_git/web/pullrequest/7',
      status: { state: 'open', checkedAt: '2026-12-22T08:00:00Z' },
    };
    const live = [
      {
        url: 'https://dev.azure.com/acme/voice/_git/web/pullrequest/7',
        status: { state: 'merged', checkedAt: '2026-12-22T09:00:00Z' },
        sessions: [{ nodeId: NODE_A, sessionId: 's-1', role: 'created' }],
      },
      { url: 'https://github.com/acme/web/pull/8', sessions: [{ nodeId: NODE_A, sessionId: 's-1', role: 'linked' }] },
      { url: 'https://github.com/acme/web/pull/9', sessions: [{ nodeId: NODE_A, sessionId: 'other', role: 'created' }] },
    ];
    const merged = itemPullRequests(item({ status: 'started', session, pullRequests: [stored] }), live);
    expect(merged).toHaveLength(1);
    expect(merged[0].status?.state).toBe('merged');
  });
});

describe('choices', () => {
  it('prefers the agents’ highest usual effort and leaves empty choices to the Portal', () => {
    expect(preferredEffort(['low', 'xhigh'])).toBe('xhigh');
    expect(preferredEffort(['low', 'extra_high'])).toBe('extra_high');
    expect(preferredEffort(['low', 'high'])).toBe('');
    expect(chosenFields({ model: '', effort: 'xhigh' })).toEqual({ effort: 'xhigh' });
  });

  it('sums up the diagnosis settings', () => {
    const settings = {
      autoDiagnose: true, maxDiagnoses: 2, provider: 'codex', model: 'gpt', effort: 'xhigh', permission: 'bypassPermissions',
      autoExecute: true, crossCheck: { provider: 'claude', model: '', effort: '' },
    };
    expect(settingsSummary(settings)).toBe(
      '自动 · 同时最多 2 个 · Codex · gpt · xhigh · 完全访问 · 置信度高且 Claude · 机器默认模型 交叉验证也是高时自动执行',
    );
  });
});
