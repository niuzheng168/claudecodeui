import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  ProjectAutomationsPanel,
  describeTrigger,
  parseCronExpression,
  previewNextRuns,
} from '@/modules/automations';
import type {
  AutomationMachineSummary,
  AutomationProjectSummary,
  AutomationRecord,
  AutomationRunRecord,
  PortalAutomationsApi,
  StartOptions,
} from '@/modules/automations';

const PROJECT: AutomationProjectSummary = {
  id: 'p-1234567890abcdef',
  name: 'Codey Core',
  description: 'Main workspace',
  home: 'codey-core',
  branchPrefix: 'codey/',
  directories: [
    { nodeId: 'n-main', path: '/home/dev/codey' },
    { nodeId: 'n-gpu', path: '/srv/codey' },
  ],
};

const MACHINES: AutomationMachineSummary[] = [
  { id: 'n-main', name: 'Main Box', online: true },
  { id: 'n-gpu', name: 'GPU Runner', online: false },
];

const CRON_AUTOMATION: AutomationRecord = {
  id: 'auto-1111111111111111',
  projectId: PROJECT.id,
  name: '工作日构建巡检',
  description: '检查 main 分支 CI 与依赖状态',
  enabled: true,
  triggerType: 'interval',
  triggerConfig: { preset: 'weekdays', hour: 9, minute: 0, timezone: 'Asia/Shanghai' },
  missedRunGraceMinutes: 15,
  nextRunAt: '2026-12-18T01:00:00.000Z',
  precheckCommand: 'git fetch origin && git diff --quiet HEAD origin/main && exit 1 || exit 0',
  precheckTimeoutSeconds: 60,
  executionMode: 'new_worktree',
  targetNodeId: 'n-main',
  targetPath: '/home/dev/codey',
  provider: 'claude',
  model: 'claude-sonnet-4-5',
  effort: 'xhigh',
  permissionMode: 'bypassPermissions',
  promptTemplate: '请巡检 {{project_name}} 的变更：{{precheck_output}}',
  lastRun: {
    id: 'arun-1001',
    automationId: 'auto-1111111111111111',
    triggerSource: 'scheduled',
    status: 'failed',
    startedAt: '2026-12-17T01:00:00.000Z',
    finishedAt: '2026-12-17T01:01:30.000Z',
    precheckExitCode: 0,
    precheckDurationMs: 420,
    nodeId: 'n-main',
    sessionId: 'sess-prev-1',
    error: '构建测试失败',
    createdAt: '2026-12-17T01:00:00.000Z',
  },
};

const WEBHOOK_AUTOMATION: AutomationRecord = {
  id: 'auto-2222222222222222',
  projectId: PROJECT.id,
  name: '部署告警自动排查',
  description: '',
  enabled: false,
  triggerType: 'webhook',
  triggerConfig: {},
  executionMode: 'new_task_folder',
  targetNodeId: 'n-gpu',
  provider: 'gemini',
  promptTemplate: '分析告警：{{webhook_payload}}',
  webhookUrl: 'https://portal.example/api/v1/automations/auto-2222222222222222/webhook',
  webhookSecretPrefix: 'whsec_ab12',
  lastRun: null,
};

function createMockApi(overrides: Partial<PortalAutomationsApi> = {}): PortalAutomationsApi {
  return {
    list: vi.fn().mockResolvedValue({ automations: [CRON_AUTOMATION, WEBHOOK_AUTOMATION] }),
    create: vi.fn().mockResolvedValue({
      automation: {
        ...WEBHOOK_AUTOMATION,
        id: 'auto-3333333333333333',
        name: '新建 Webhook',
        enabled: true,
        webhookUrl: 'https://portal.example/api/v1/automations/auto-3333333333333333/webhook',
        webhookSecretPrefix: 'whsec_new1',
      },
      webhookSecret: 'whsec_new1_plaintext_secret_once',
    }),
    update: vi.fn().mockImplementation(async (_projectId, id, payload) => ({
      automation: {
        ...(id === CRON_AUTOMATION.id ? CRON_AUTOMATION : WEBHOOK_AUTOMATION),
        ...payload,
      },
    })),
    delete: vi.fn().mockResolvedValue({ deleted: true }),
    runNow: vi.fn().mockResolvedValue({
      run: {
        id: 'arun-2002',
        automationId: CRON_AUTOMATION.id,
        triggerSource: 'manual',
        status: 'queued',
        nodeId: 'n-main',
        createdAt: '2026-12-17T16:00:00.000Z',
      } satisfies AutomationRunRecord,
    }),
    precheckTest: vi.fn().mockResolvedValue({
      passed: true,
      exitCode: 0,
      timedOut: false,
      durationMs: 245,
      stdout: 'diff detected: src/index.ts',
      stderr: '',
      resolvedCwd: '/home/dev/codey',
    }),
    listRuns: vi.fn().mockResolvedValue({
      runs: [
        {
          id: 'arun-1001',
          automationId: CRON_AUTOMATION.id,
          triggerSource: 'scheduled',
          status: 'succeeded',
          startedAt: '2026-12-17T01:00:00.000Z',
          finishedAt: '2026-12-17T01:00:45.000Z',
          precheckExitCode: 0,
          precheckDurationMs: 320,
          nodeId: 'n-main',
          sessionId: 'sess-run-42',
          worktreePath: '/home/dev/codey-worktrees/auto-check',
          summary: '巡检通过，所有测试正常。',
          createdAt: '2026-12-17T01:00:00.000Z',
        },
      ],
      nextBefore: null,
    }),
    getRun: vi.fn().mockResolvedValue({
      run: {
        id: 'arun-1001',
        automationId: CRON_AUTOMATION.id,
        triggerSource: 'scheduled',
        status: 'succeeded',
        precheckExitCode: 0,
        precheckOutput: 'changed files:\n- src/app.ts',
        nodeId: 'n-main',
        sessionId: 'sess-run-42',
        createdAt: '2026-12-17T01:00:00.000Z',
      },
    }),
    rotateWebhookSecret: vi.fn().mockResolvedValue({
      webhookSecret: 'whsec_rotated_secret_999',
      webhookSecretPrefix: 'whsec_rota',
      previousExpiresAt: '2026-12-18T16:00:00.000Z',
    }),
    ...overrides,
  };
}

describe('cronPresets helpers', () => {
  test('parses 5-field Vixie cron and rejects impossible dates', () => {
    const parsed = parseCronExpression('0 9 * * MON-FRI');
    expect(parsed.ok).toBe(true);

    const sunday7 = parseCronExpression('30 8 * * 7');
    expect(sunday7.ok).toBe(true);
    if (sunday7.ok) expect(sunday7.rule.dow.values.has(0)).toBe(true);

    const impossible = previewNextRuns('cron', { cronExpr: '0 0 31 2 *', timezone: 'UTC' }, 3);
    expect(impossible.valid).toBe(false);
    expect(impossible.error).toContain('9 年');

    const bad = parseCronExpression('0 9 * *');
    expect(bad.ok).toBe(false);
  });

  test('computes next 3 occurrences for interval presets and formats Chinese summaries', () => {
    const now = Date.parse('2026-12-17T00:00:00.000Z');
    const preview = previewNextRuns(
      'interval',
      { preset: 'daily', hour: 9, minute: 30, timezone: 'Asia/Shanghai' },
      3,
      now,
    );
    expect(preview.valid).toBe(true);
    expect(preview.runs).toHaveLength(3);
    expect(preview.runs[1] - preview.runs[0]).toBe(86_400_000);

    expect(describeTrigger(CRON_AUTOMATION)).toBe('工作日 09:00 · Asia/Shanghai');
    expect(describeTrigger(WEBHOOK_AUTOMATION)).toBe('Webhook 触发');
  });
});

describe('ProjectAutomationsPanel', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('renders automation cards and reports enabled/failed counts via onSummaryChange', async () => {
    const api = createMockApi();
    const onSummaryChange = vi.fn();
    const onOpenSession = vi.fn();
    const onNotify = vi.fn();

    render(
      <ProjectAutomationsPanel
        project={PROJECT}
        machines={MACHINES}
        portalApi={{ automations: api }}
        onOpenSession={onOpenSession}
        onNotify={onNotify}
        onSummaryChange={onSummaryChange}
      />,
    );

    await waitFor(() => expect(screen.getByText('工作日构建巡检')).toBeTruthy());
    expect(screen.getByText('部署告警自动排查')).toBeTruthy();
    expect(screen.getByText('工作日 09:00 · Asia/Shanghai')).toBeTruthy();
    expect(screen.getByText('Main Box')).toBeTruthy();
    expect(screen.getByText('（离线）')).toBeTruthy();
    expect(onSummaryChange).toHaveBeenCalledWith({ enabledCount: 1, failedCount: 1 });
  });

  test('optimistically toggles enabled state and rolls back on API failure', async () => {
    const api = createMockApi({
      update: vi.fn().mockRejectedValueOnce(new Error('网络不可达')),
    });
    const onNotify = vi.fn();

    render(
      <ProjectAutomationsPanel
        project={PROJECT}
        machines={MACHINES}
        portalApi={{ automations: api }}
        onOpenSession={vi.fn()}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => expect(screen.getByText('工作日构建巡检')).toBeTruthy());
    const toggle = screen.getByRole('switch', { name: '工作日构建巡检 启用开关' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(onNotify).toHaveBeenCalledWith('更新状态失败：网络不可达', 'error');
    });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  test('triggers Run Now with skipPrecheck option and handles 409 conflict', async () => {
    const conflictErr = Object.assign(new Error('already running'), {
      status: 409,
      code: 'AUTOMATION_ALREADY_RUNNING',
    });
    const api = createMockApi({
      runNow: vi
        .fn()
        .mockRejectedValueOnce(conflictErr)
        .mockResolvedValueOnce({
          run: {
            id: 'arun-skip-1',
            automationId: CRON_AUTOMATION.id,
            triggerSource: 'manual',
            status: 'queued',
            skipPrecheck: true,
            nodeId: 'n-main',
            createdAt: '2026-12-17T16:10:00.000Z',
          },
        }),
    });
    const onNotify = vi.fn();

    render(
      <ProjectAutomationsPanel
        project={PROJECT}
        machines={MACHINES}
        portalApi={{ automations: api }}
        onOpenSession={vi.fn()}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => expect(screen.getByText('工作日构建巡检')).toBeTruthy());
    const card = screen.getByTestId(`automation-card-${CRON_AUTOMATION.id}`);

    // First click hits 409 conflict
    fireEvent.click(within(card).getByRole('button', { name: '立即运行' }));
    await waitFor(() => {
      expect(onNotify).toHaveBeenCalledWith(
        '「工作日构建巡检」已有运行正在执行中，请等待当前运行结束',
        'error',
      );
    });

    // Skip precheck click succeeds
    fireEvent.click(within(card).getByRole('button', { name: '跳过预检' }));
    await waitFor(() => {
      expect(api.runNow).toHaveBeenLastCalledWith(PROJECT.id, CRON_AUTOMATION.id, {
        skipPrecheck: true,
      });
      expect(onNotify).toHaveBeenCalledWith('已触发「工作日构建巡检」（跳过预检）', 'success');
    });
  });

  test('expands run history, fetches full precheck output, and opens session via callback', async () => {
    const api = createMockApi();
    const onOpenSession = vi.fn();

    render(
      <ProjectAutomationsPanel
        project={PROJECT}
        machines={MACHINES}
        portalApi={{ automations: api }}
        onOpenSession={onOpenSession}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText('工作日构建巡检')).toBeTruthy());
    const card = screen.getByTestId(`automation-card-${CRON_AUTOMATION.id}`);

    fireEvent.click(within(card).getByRole('button', { name: '运行历史' }));
    await waitFor(() => expect(screen.getByText('巡检通过，所有测试正常。')).toBeTruthy());

    // Expand precheck output -> fetches full output via getRun
    fireEvent.click(within(card).getByRole('button', { name: '查看预检输出' }));
    await waitFor(() => expect(screen.getByText(/changed files:/)).toBeTruthy());
    expect(api.getRun).toHaveBeenCalledWith(PROJECT.id, CRON_AUTOMATION.id, 'arun-1001');

    // Click session link in run row -> fires onOpenSession
    fireEvent.click(within(card).getByRole('button', { name: '打开会话' }));
    expect(onOpenSession).toHaveBeenCalledWith('n-main', 'sess-run-42');
  });

  test('creates webhook automation with one-time secret reveal, dry-runs precheck, and loads startOptions', async () => {
    const api = createMockApi();
    const fetchStartOptions = vi.fn().mockResolvedValue({
      agents: {
        claude: {
          available: true,
          models: [{ value: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', efforts: ['high', 'xhigh'], defaultEffort: 'high' }],
          defaultModel: 'claude-sonnet-4-5',
          permissionModes: ['default', 'bypassPermissions'],
          defaultPermissionMode: 'default',
        },
        gemini: {
          available: true,
          models: [{ value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', efforts: [], defaultEffort: null }],
          defaultModel: 'gemini-2.5-pro',
          permissionModes: ['default'],
          defaultPermissionMode: 'default',
        },
      },
    } satisfies StartOptions);
    const onNotify = vi.fn();

    render(
      <ProjectAutomationsPanel
        project={PROJECT}
        machines={MACHINES}
        portalApi={{ automations: api }}
        fetchStartOptions={fetchStartOptions}
        onOpenSession={vi.fn()}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => expect(screen.getByText('工作日构建巡检')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '新建自动化' }));

    await waitFor(() => expect(fetchStartOptions).toHaveBeenCalledWith('n-main'));

    // Live trigger preview is visible for interval preset
    expect(screen.getByTestId('trigger-preview').textContent).toContain('接下来 3 次触发');

    // Expand precheck and test dry-run
    fireEvent.click(screen.getByRole('button', { name: /零 Token Shell 预检/ }));
    const precheckTextarea = screen.getByPlaceholderText(/git fetch origin/);
    fireEvent.change(precheckTextarea, { target: { value: 'echo ok' } });
    fireEvent.click(screen.getByRole('button', { name: '试跑预检' }));

    await waitFor(() => expect(screen.getByText(/预检通过（exit=0/)).toBeTruthy());
    expect(screen.getByText(/diff detected: src\/index\.ts/)).toBeTruthy();

    // Switch to Webhook trigger and submit
    fireEvent.click(screen.getByRole('radio', { name: 'Webhook' }));
    fireEvent.change(screen.getByPlaceholderText('例如：每日构建健康巡检'), {
      target: { value: '新建 Webhook' },
    });
    fireEvent.change(screen.getByPlaceholderText('描述 Agent 每次触发时要执行的任务…'), {
      target: { value: '处理事件 {{webhook_payload}}' },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建自动化' }));

    await waitFor(() => expect(api.create).toHaveBeenCalled());
    // One-time secret reveal modal appears
    await waitFor(() => expect(screen.getByTestId('webhook-secret-value')).toBeTruthy());
    expect((screen.getByTestId('webhook-secret-value') as HTMLInputElement).value).toBe(
      'whsec_new1_plaintext_secret_once',
    );
  });

  test('rotates webhook secret from card action and reveals new one-time secret', async () => {
    const api = createMockApi();

    render(
      <ProjectAutomationsPanel
        project={PROJECT}
        machines={MACHINES}
        portalApi={{ automations: api }}
        onOpenSession={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText('部署告警自动排查')).toBeTruthy());
    const card = screen.getByTestId(`automation-card-${WEBHOOK_AUTOMATION.id}`);
    fireEvent.click(within(card).getByRole('button', { name: '轮换密钥' }));

    await waitFor(() => expect(screen.getByRole('button', { name: '生成新密钥' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '生成新密钥' }));

    await waitFor(() => expect(api.rotateWebhookSecret).toHaveBeenCalledWith(PROJECT.id, WEBHOOK_AUTOMATION.id, { graceHours: 24 }));
    await waitFor(() => expect(screen.getByTestId('webhook-secret-value')).toBeTruthy());
    expect((screen.getByTestId('webhook-secret-value') as HTMLInputElement).value).toBe(
      'whsec_rotated_secret_999',
    );
  });

  test('starts from the main folder’s machine and runs in one of its repositories or a path typed in', async () => {
    const api = createMockApi();
    const agents = {
      claude: {
        available: true,
        models: [{ value: 'opus', label: 'Opus', efforts: ['high', 'xhigh'] }],
        defaultModel: 'opus',
        permissionModes: ['default'],
        defaultPermissionMode: 'default',
      },
    };
    render(
      <ProjectAutomationsPanel
        project={{
          ...PROJECT,
          directories: [
            { nodeId: 'n-gpu', path: '/srv/codey' },
            { nodeId: 'n-main', path: '/home/dev/core/web' },
            { nodeId: 'n-main', path: '/home/dev/core/service' },
          ],
          homeNodeId: 'n-main',
        }}
        machines={MACHINES}
        portalApi={{ automations: api }}
        fetchStartOptions={vi.fn().mockResolvedValue({ agents })}
        onOpenSession={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByText('工作日构建巡检')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '新建自动化' }));
    const select = (name: string) => screen.getByLabelText(name) as HTMLSelectElement;
    expect(select('目标机器').value).toBe('n-main');

    fireEvent.change(select('执行模式'), { target: { value: 'new_worktree' } });
    expect([...select('项目目录').options].map((option) => option.value)).toEqual([
      '/home/dev/core/web',
      '/home/dev/core/service',
      '__custom__',
    ]);
    fireEvent.change(select('项目目录'), { target: { value: '__custom__' } });
    fireEvent.change(screen.getByPlaceholderText('/path/to/repo'), { target: { value: '/home/dev/other' } });
    // Another machine has no such path.
    fireEvent.change(select('目标机器'), { target: { value: 'n-gpu' } });
    expect(select('项目目录').value).toBe('/srv/codey');
    fireEvent.change(select('目标机器'), { target: { value: 'n-main' } });
    fireEvent.change(select('项目目录'), { target: { value: '/home/dev/core/service' } });
    await waitFor(() => expect(select('Effort').value).toBe('xhigh'));

    fireEvent.change(screen.getByPlaceholderText('例如：每日构建健康巡检'), { target: { value: '巡检' } });
    fireEvent.change(screen.getByPlaceholderText('描述 Agent 每次触发时要执行的任务…'), { target: { value: '巡检服务' } });
    fireEvent.click(screen.getByRole('button', { name: '创建自动化' }));
    await waitFor(() =>
      expect(api.create).toHaveBeenCalledWith(
        PROJECT.id,
        expect.objectContaining({ targetNodeId: 'n-main', targetPath: '/home/dev/core/service', effort: 'xhigh' }),
      ));
  });
});
