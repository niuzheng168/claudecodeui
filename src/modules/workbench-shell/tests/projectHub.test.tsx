import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createPortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import type { PortalApiClient, ProjectAutomation } from '@/modules/workbench-shell/api/portalApi';
import type { ProjectTabId } from '@/modules/workbench-shell/model';
import { ProjectHubPanel } from '@/modules/workbench-shell/panels/project';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchSessionActivity,
  WorkbenchSessionSummary,
} from '@/modules/workbench-shell/store';
import type { NodeTransportRegistry } from '@/shared/transport';

const MACHINES: readonly WorkbenchMachineSummary[] = [
  {
    id: 'node-alpha',
    name: 'Dev Linux Box',
    online: true,
    status: 'online',
    version: '0.4.27',
    accent: '#2563eb',
  },
  {
    id: 'node-beta',
    name: 'GPU Worker',
    online: false,
    status: 'offline',
    version: '0.4.26',
  },
];

const PROJECT: WorkbenchProject = {
  id: 'proj-alpha',
  name: 'Alpha Platform',
  description: 'Core orchestration platform',
  home: 'alpha-home',
  branchPrefix: 'feat/',
  repos: [{ name: 'alpha-web', url: 'https://github.com/acme/alpha-web.git' }],
  directories: [
    {
      nodeId: 'node-alpha',
      path: '/home/dev/alpha-home',
      label: 'Primary workspace',
    },
  ],
};

const SESSIONS: readonly WorkbenchSessionSummary[] = [
  {
    key: 'node-alpha/sess-1',
    nodeId: 'node-alpha',
    sessionId: 'sess-1',
    projectId: 'proj-alpha',
    path: '/home/dev/alpha-home/tasks/codey-task-101',
    title: 'Implement unified shell hub',
    provider: 'claude',
    updatedAt: '2026-12-18T12:00:00Z',
  },
];

const ACTIVITY: Readonly<Record<string, WorkbenchSessionActivity>> = {
  'node-alpha/sess-1': {
    key: 'node-alpha/sess-1',
    nodeId: 'node-alpha',
    sessionId: 'sess-1',
    status: 'waiting',
    waitingForUser: true,
    waitingKind: 'approval',
    lastActivityAt: '2026-12-18T12:00:00Z',
    summary: 'Waiting for user review',
  },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createMockTransportRegistry(): NodeTransportRegistry {
  const mockClient = {
    requestJson: vi.fn(async (path: string) => {
      if (path.includes('/api/project-home/status')) {
        return {
          ok: true,
          homePath: '/home/dev/alpha-home',
          exists: true,
          repos: [
            {
              name: 'alpha-web',
              url: 'https://github.com/acme/alpha-web.git',
              state: 'ready',
              branch: 'main',
            },
          ],
        };
      }
      return { ok: true };
    }),
  };
  return {
    getOrCreate: vi.fn(() => mockClient),
    get: vi.fn(() => mockClient),
  } as unknown as NodeTransportRegistry;
}

type MockPortalOptions = {
  automations?: ProjectAutomation[];
  adoItems?: Array<Record<string, unknown>>;
  memoryEntries?: Array<Record<string, unknown>>;
  memoryProposals?: Array<Record<string, unknown>>;
  onRequest?: (method: string, url: string, body: unknown) => Response | Promise<Response> | null;
};

function createMockPortalApi(options: MockPortalOptions = {}): {
  portalApi: PortalApiClient;
  requests: Array<{ method: string; url: string; body: unknown }>;
} {
  const requests: Array<{ method: string; url: string; body: unknown }> = [];
  const defaultAutomations: ProjectAutomation[] = options.automations ?? [
    {
      id: 'auto-nightly',
      projectId: PROJECT.id,
      name: 'Nightly Smoke Verification',
      description: 'Runs nightly regression suite',
      enabled: true,
      triggerType: 'cron',
      triggerConfig: { cronExpr: '0 2 * * *', timezone: 'UTC' },
      executionMode: 'new_task_folder',
      targetNodeId: 'node-alpha',
      provider: 'claude',
      promptTemplate: 'Run smoke tests',
      lastRun: {
        id: 'run-1',
        automationId: 'auto-nightly',
        projectId: PROJECT.id,
        triggerSource: 'scheduled',
        status: 'failed',
        nodeId: 'node-alpha',
        error: 'Exit code 1',
        createdAt: '2026-12-18T02:00:00Z',
      },
    },
  ];

  const defaultAdoItems = options.adoItems ?? [
    {
      id: 4001,
      title: 'Fix login redirect loop on Safari',
      type: 'Bug',
      state: 'Active',
      status: 'proposed',
      url: 'https://dev.azure.com/acme/alpha/_workitems/edit/4001',
      triage: { verdict: 'actionable', reason: 'Reproducible in portal auth' },
    },
    {
      id: 4002,
      title: 'Migrate legacy webhook signer',
      type: 'Task',
      state: 'Active',
      status: 'started',
      url: 'https://dev.azure.com/acme/alpha/_workitems/edit/4002',
    },
    {
      id: 4003,
      title: 'Archive deprecated metrics job',
      type: 'Task',
      state: 'Closed',
      status: 'done',
      url: 'https://dev.azure.com/acme/alpha/_workitems/edit/4003',
    },
  ];

  const memoryEntries = [...(options.memoryEntries ?? [
    {
      id: 'mem-1',
      kind: 'decision',
      state: 'adopted',
      mode: 'manual',
      title: 'Use PostgreSQL in production',
      filename: 'postgres-decision.md',
      body: 'Production always deploys on PostgreSQL 16.',
      updatedAt: '2026-12-17T10:00:00Z',
    },
    {
      id: 'mem-2',
      kind: 'pitfall',
      state: 'candidate',
      mode: 'auto',
      title: 'Avoid sync setState in effects',
      filename: 'effect-pitfall.md',
      body: 'Derive loading state from requestKey instead.',
      updatedAt: '2026-12-18T09:00:00Z',
    },
  ])];

  const memoryProposals = [...(options.memoryProposals ?? [
    {
      id: 'prop-1',
      text: 'Always run oxlint before submitting PRs',
      nodeId: 'node-alpha',
      sessionId: 'sess-1',
      createdAt: '2026-12-18T11:00:00Z',
    },
  ])];

  const fetchFn: typeof fetch = vi.fn(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    let parsedBody: unknown = undefined;
    if (typeof init?.body === 'string') {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {
        parsedBody = init.body;
      }
    }
    requests.push({ method, url, body: parsedBody });

    if (options.onRequest) {
      const override = await options.onRequest(method, url, parsedBody);
      if (override) return override;
    }

    if (url.includes('/pull-requests')) {
      return jsonResponse({ pullRequests: [] });
    }
    if (url.includes('/ado/intake/items')) {
      return jsonResponse({
        items: defaultAdoItems,
        settings: { autoDiagnose: false, maxDiagnoses: 2, provider: 'claude' },
      });
    }
    if (url.includes('/ado/links')) {
      return jsonResponse({ links: [] });
    }
    if (url.includes('/memory/notes/preview') && method === 'POST') {
      return jsonResponse({
        draftId: '0123456789abcdef0123456789abcdef',
        changes: [
          {
            action: 'create',
            kind: 'convention',
            title: 'Deployment Checklist',
            body: 'Run unit tests before every release.',
          },
        ],
      });
    }
    if (url.includes('/memory/notes/confirm') && method === 'POST') {
      return jsonResponse({ ok: true, saved: 1 });
    }
    if (url.includes('/memory/maintenance/runs')) {
      return jsonResponse({ runs: [] });
    }
    if (url.includes('/memory/proposals/') && method === 'DELETE') {
      return jsonResponse({ ok: true });
    }
    if (url.match(/\/memory\/[^/?]+$/) && method === 'PATCH') {
      return jsonResponse({ ok: true, entry: memoryEntries[1] });
    }
    if (url.match(/\/memory\/[^/?]+$/) && method === 'DELETE') {
      return jsonResponse({ ok: true });
    }
    if (url.includes('/memory') && method === 'POST') {
      return jsonResponse({ ok: true, entry: { id: 'mem-new', ...(parsedBody as Record<string, unknown>) } });
    }
    if (url.includes('/memory') && method === 'GET') {
      return jsonResponse({
        memory: memoryEntries,
        proposals: memoryProposals,
        storage: { nodeId: 'node-alpha' },
        total: memoryEntries.length,
        nextCursor: null,
      });
    }
    if (url.includes('/automations') && method === 'GET') {
      return jsonResponse({ automations: defaultAutomations });
    }
    if (url.includes('/auto-drive') && method === 'GET') {
      return jsonResponse({ enabled: false, since: null });
    }
    if (url.includes('/auto-drive') && method === 'PUT') {
      return jsonResponse({ enabled: Boolean((parsedBody as { enabled?: boolean })?.enabled), since: '2026-12-18T12:00:00Z' });
    }
    if (url.endsWith(`/api/workbench/projects/${PROJECT.id}`) && method === 'PATCH') {
      return jsonResponse({
        project: {
          ...PROJECT,
          ...(parsedBody as Record<string, unknown>),
        },
      });
    }
    if (url.endsWith(`/api/workbench/projects/${PROJECT.id}`) && method === 'DELETE') {
      return jsonResponse({ deleted: true });
    }
    return jsonResponse({ ok: true });
  });

  const portalApi = createPortalApiClient({
    fetchFn,
    onUnauthorized: vi.fn(),
  });

  return { portalApi, requests };
}

function ControlledProjectHub({
  initialTab = 'sessions',
  portalApi,
  transportRegistry,
  onOpenSession = vi.fn(),
  onProjectUpdated = vi.fn(),
  onProjectDeleted = vi.fn(),
  onTabChangeSpy = vi.fn(),
}: {
  initialTab?: ProjectTabId;
  portalApi: PortalApiClient;
  transportRegistry?: NodeTransportRegistry;
  onOpenSession?: (nodeId: string, sessionId: string) => void;
  onProjectUpdated?: (updated?: WorkbenchProject) => void;
  onProjectDeleted?: (projectId: string) => void;
  onTabChangeSpy?: (tab: ProjectTabId) => void;
}) {
  const [tab, setTab] = useState<ProjectTabId>(initialTab);
  const [projectState, setProjectState] = useState<WorkbenchProject>(PROJECT);

  return (
    <ProjectHubPanel
      project={projectState}
      projects={[projectState]}
      machines={MACHINES}
      sessions={SESSIONS}
      activityByKey={ACTIVITY}
      portalApi={portalApi}
      transportRegistry={transportRegistry ?? createMockTransportRegistry()}
      activeTab={tab}
      onTabChange={(next) => {
        setTab(next);
        onTabChangeSpy(next);
      }}
      onOpenSession={onOpenSession}
      onProjectUpdated={(updated) => {
        if (updated) setProjectState(updated);
        onProjectUpdated(updated);
      }}
      onProjectDeleted={onProjectDeleted}
    />
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ProjectHubPanel', () => {
  it('switches across all 6 calm orchestration tabs without introducing Terminal or Git tabs', async () => {
    const { portalApi } = createMockPortalApi();
    const onTabChangeSpy = vi.fn();

    render(<ControlledProjectHub portalApi={portalApi} onTabChangeSpy={onTabChangeSpy} />);

    const tablist = screen.getByTestId('project-hub-tablist');
    const tabs = within(tablist).getAllByRole('tab');
    expect(tabs).toHaveLength(6);

    const tabLabels = tabs.map((tab) => tab.textContent ?? '');
    expect(tabLabels.some((label) => /terminal|终端/i.test(label))).toBe(false);
    expect(tabLabels.some((label) => /^git$/i.test(label.trim()))).toBe(false);

    // Default tab is sessions
    expect(screen.getByTestId('project-tab-sessions').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('Implement unified shell hub')).toBeTruthy();

    // Switch through prs -> ado -> memory -> automations -> settings
    const orderedTabs: ProjectTabId[] = ['prs', 'ado', 'memory', 'automations', 'settings'];
    for (const tabId of orderedTabs) {
      fireEvent.click(screen.getByTestId(`project-tab-${tabId}`));
      expect(onTabChangeSpy).toHaveBeenCalledWith(tabId);
      expect(screen.getByTestId(`project-tab-${tabId}`).getAttribute('aria-selected')).toBe('true');
    }

    await waitFor(() => {
      expect(screen.getByTestId('project-settings-tab')).toBeTruthy();
    });
  });

  it('mounts Track 4 ProjectAutomationsPanel via automationsAdapter and surfaces failed-run indicator', async () => {
    const { portalApi, requests } = createMockPortalApi();

    render(<ControlledProjectHub initialTab="automations" portalApi={portalApi} />);

    expect(screen.getByTestId('project-automations-tab')).toBeTruthy();

    await waitFor(() => {
      expect(screen.getByText('Nightly Smoke Verification')).toBeTruthy();
    });

    expect(
      requests.some(
        (req) =>
          req.method === 'GET' &&
          req.url.includes(`/api/workbench/projects/${PROJECT.id}/automations`),
      ),
    ).toBe(true);

    // Alert dot reflects failed run summary reported by Track 4 panel
    await waitFor(() => {
      expect(screen.getByTestId('project-tab-dot-automations')).toBeTruthy();
    });
  });

  it('renders ADO items and filters by status and search keyword', async () => {
    const { portalApi } = createMockPortalApi();

    render(<ControlledProjectHub initialTab="ado" portalApi={portalApi} />);

    await waitFor(() => {
      expect(screen.getByText(/Fix login redirect loop on Safari/)).toBeTruthy();
      expect(screen.getByText(/Migrate legacy webhook signer/)).toBeTruthy();
      expect(screen.getByText(/Archive deprecated metrics job/)).toBeTruthy();
    });

    // Filter to "进行中" (started)
    const statusGroup = screen.getByRole('group', { name: '工单状态筛选' });
    fireEvent.click(within(statusGroup).getByRole('button', { name: /进行中/ }));

    expect(screen.queryByText(/Fix login redirect loop on Safari/)).toBeNull();
    expect(screen.getByText(/Migrate legacy webhook signer/)).toBeTruthy();
    expect(screen.queryByText(/Archive deprecated metrics job/)).toBeNull();

    // Switch back to "全部" and filter by search input
    fireEvent.click(within(statusGroup).getByRole('button', { name: /全部/ }));
    const searchInput = screen.getByRole('searchbox', { name: '筛选 Work Items' });
    fireEvent.change(searchInput, { target: { value: 'Safari' } });

    expect(screen.getByText(/Fix login redirect loop on Safari/)).toBeTruthy();
    expect(screen.queryByText(/Migrate legacy webhook signer/)).toBeNull();
  });

  it('renders memory entries & proposals, filters by state, runs note preview+confirm, and adopts candidates', async () => {
    const { portalApi, requests } = createMockPortalApi();

    render(<ControlledProjectHub initialTab="memory" portalApi={portalApi} />);

    await waitFor(() => {
      expect(screen.getByTestId('memory-card-mem-1')).toBeTruthy();
      expect(screen.getByTestId('memory-card-mem-2')).toBeTruthy();
      expect(screen.getByTestId('memory-proposal-prop-1')).toBeTruthy();
    });

    // Filter by state: candidate only
    const memoryStateGroup = screen.getByRole('group', { name: '按记忆状态筛选' });
    fireEvent.click(within(memoryStateGroup).getByRole('button', { name: /候选/ }));
    expect(screen.queryByTestId('memory-card-mem-1')).toBeNull();
    expect(screen.getByTestId('memory-card-mem-2')).toBeTruthy();

    // Adopt candidate entry
    const candidateCard = screen.getByTestId('memory-card-mem-2');
    fireEvent.click(within(candidateCard).getByRole('button', { name: '采纳' }));
    await waitFor(() => {
      expect(
        requests.some(
          (req) =>
            req.method === 'PATCH' &&
            req.url.includes(`/api/workbench/projects/${PROJECT.id}/memory/mem-2`) &&
            (req.body as { state?: string })?.state === 'adopted',
        ),
      ).toBe(true);
    });

    // Open "记一条" dialog -> preview -> confirm save
    fireEvent.click(screen.getByTestId('memory-note-btn'));
    const textarea = await screen.findByLabelText('想让项目记住什么？');
    fireEvent.change(textarea, { target: { value: 'Run unit tests before every release.' } });
    fireEvent.click(screen.getByRole('button', { name: '整理建议' }));

    await waitFor(() => {
      expect(screen.getByText('Deployment Checklist')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: '确认保存' }));
    await waitFor(() => {
      expect(
        requests.some(
          (req) =>
            req.method === 'POST' &&
            req.url.includes(`/api/workbench/projects/${PROJECT.id}/memory/notes/confirm`) &&
            (req.body as { draftId?: string })?.draftId === '0123456789abcdef0123456789abcdef',
        ),
      ).toBe(true);
    });
  });

  it('edits project identity, renders 0.4.27 Project Home settings, and deletes project after confirmation', async () => {
    const { portalApi, requests } = createMockPortalApi();
    const onProjectUpdated = vi.fn();
    const onProjectDeleted = vi.fn();

    render(
      <ControlledProjectHub
        initialTab="settings"
        portalApi={portalApi}
        onProjectUpdated={onProjectUpdated}
        onProjectDeleted={onProjectDeleted}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('project-settings-tab')).toBeTruthy();
      expect(screen.getByTestId('project-home-settings')).toBeTruthy();
    });

    // Verify 0.4.27 Project Home & repo display
    const homeSection = screen.getByTestId('project-home-settings');
    expect(homeSection.textContent).toContain('~/alpha-home');
    expect(homeSection.textContent).toContain('alpha-web');

    // Edit project name and save
    const nameInput = screen.getByLabelText('项目名称');
    fireEvent.change(nameInput, { target: { value: 'Alpha Platform v2' } });
    fireEvent.click(screen.getByTestId('project-settings-save-btn'));

    await waitFor(() => {
      expect(
        requests.some(
          (req) =>
            req.method === 'PATCH' &&
            req.url.endsWith(`/api/workbench/projects/${PROJECT.id}`) &&
            (req.body as { name?: string })?.name === 'Alpha Platform v2',
        ),
      ).toBe(true);
      expect(onProjectUpdated).toHaveBeenCalled();
    });

    // Delete project via confirmation dialog
    fireEvent.click(screen.getByTestId('project-delete-btn'));
    const confirmDeleteBtn = await screen.findByTestId('project-confirm-delete-btn');
    fireEvent.click(confirmDeleteBtn);

    await waitFor(() => {
      expect(
        requests.some(
          (req) =>
            req.method === 'DELETE' &&
            req.url.endsWith(`/api/workbench/projects/${PROJECT.id}`),
        ),
      ).toBe(true);
      expect(onProjectDeleted).toHaveBeenCalledWith(PROJECT.id);
    });
  });
});
