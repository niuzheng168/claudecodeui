import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import { formatCompact } from '@/modules/workbench-shell/model';
import { SettingsPanel } from '@/modules/workbench-shell/panels/settings';
import { UsagePanel } from '@/modules/workbench-shell/panels/usage';
import type {
  WorkbenchMachineSummary,
  WorkbenchProject,
  WorkbenchSessionSummary,
} from '@/modules/workbench-shell/store';

const MACHINES: readonly WorkbenchMachineSummary[] = [
  {
    id: 'node-alpha',
    name: 'Alpha Linux',
    online: true,
    status: 'online',
    version: '0.4.26',
    accent: '#2563eb',
  },
  {
    id: 'node-beta',
    name: 'Beta Workstation',
    online: true,
    status: 'online',
    version: '0.4.27',
    accent: '#16a34a',
  },
];

const PROJECTS: readonly WorkbenchProject[] = [
  {
    id: 'proj-alpha',
    name: 'Alpha App',
    directories: [{ nodeId: 'node-alpha', path: '/workspace/alpha' }],
  },
];

const SESSIONS: readonly WorkbenchSessionSummary[] = [
  {
    key: 'node-alpha/sess-1',
    nodeId: 'node-alpha',
    sessionId: 'sess-1',
    projectId: 'proj-alpha',
    path: '/workspace/alpha',
    title: 'Refactor auth handler',
    provider: 'claude',
  },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createUsageMockPortalApi(): {
  portalApi: PortalApiClient;
  requests: Array<{ method: string; url: string }>;
} {
  const requests: Array<{ method: string; url: string }> = [];

  const fetchFn: typeof fetch = vi.fn(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push({ method, url });

    const isMonth = url.includes('period=month');
    const mult = isMonth ? 3 : 1;

    if (url.includes('/api/node-data/node-alpha/token-usage/daily')) {
      return jsonResponse({
        days: [
          {
            date: '2026-12-17',
            totals: {
              total_tokens: 1_000 * mult,
              input_tokens: 700 * mult,
              output_tokens: 300 * mult,
              request_count: 4 * mult,
              costs: [{ currency: 'USD', amount: 0.5 * mult }],
            },
          },
          {
            date: '2026-12-18',
            totals: {
              total_tokens: 2_000 * mult,
              input_tokens: 1_400 * mult,
              output_tokens: 600 * mult,
              request_count: 6 * mult,
              costs: [{ currency: 'USD', amount: 1.0 * mult }],
            },
          },
        ],
      });
    }
    if (url.includes('/api/node-data/node-beta/token-usage/daily')) {
      return jsonResponse({
        days: [
          {
            date: '2026-12-18',
            totals: {
              total_tokens: 500 * mult,
              input_tokens: 350 * mult,
              output_tokens: 150 * mult,
              request_count: 2 * mult,
              costs: [{ currency: 'USD', amount: 0.25 * mult }],
            },
          },
        ],
      });
    }
    if (url.includes('/api/node-data/node-alpha/token-usage/sessions')) {
      return jsonResponse({
        sessions: [
          {
            session_id: 'sess-1',
            totals: {
              total_tokens: 3_000 * mult,
              input_tokens: 2_100 * mult,
              output_tokens: 900 * mult,
              request_count: 10 * mult,
              costs: [{ currency: 'USD', amount: 1.5 * mult }],
            },
          },
        ],
      });
    }
    if (url.includes('/api/node-data/node-beta/token-usage/sessions')) {
      return jsonResponse({
        sessions: [
          {
            session_id: 'sess-2',
            totals: {
              total_tokens: 500 * mult,
              input_tokens: 350 * mult,
              output_tokens: 150 * mult,
              request_count: 2 * mult,
              costs: [{ currency: 'USD', amount: 0.25 * mult }],
            },
          },
        ],
      });
    }
    if (url.includes('/api/node-data/node-alpha/token-usage/events')) {
      return jsonResponse({
        items: [
          {
            id: 1,
            created_at_ms: Date.parse('2026-12-18T11:30:00Z'),
            model: 'claude-sonnet-4',
            endpoint: 'provider_messages',
            source: 'provider',
            reasoning_effort: 'high',
            input_tokens: 1_400 * mult,
            output_tokens: 600 * mult,
            total_tokens: 2_000 * mult,
            cost: { currency: 'USD', amount: 1.0 * mult, source: 'config' },
          },
        ],
        page: 1, page_size: 40, total: 1, total_pages: 1,
      });
    }
    if (url.includes('/api/node-data/node-beta/token-usage/events')) {
      return jsonResponse({
        items: [
          {
            id: 2,
            created_at_ms: Date.parse('2026-12-18T11:45:00Z'),
            model: 'gpt-5.3-codex',
            endpoint: 'responses',
            source: 'copilot',
            reasoning_effort: 'medium',
            input_tokens: 350 * mult,
            output_tokens: 150 * mult,
            total_tokens: 500 * mult,
            cost: { currency: 'USD', amount: 0.25 * mult, source: 'copilot' },
          },
        ],
        page: 1, page_size: 40, total: 1, total_pages: 1,
      });
    }
    if (url.includes('/api/node-data/node-alpha/token-usage')) {
      return jsonResponse({
        totals: {
          input_tokens: 2_100 * mult,
          output_tokens: 900 * mult,
          total_tokens: 3_000 * mult,
          request_count: 10 * mult,
          costs: [{ currency: 'USD', amount: 1.5 * mult }],
        },
        byModel: [
          {
            model: 'claude-sonnet-4',
            input_tokens: 2_100 * mult,
            output_tokens: 900 * mult,
            total_tokens: 3_000 * mult,
            request_count: 10 * mult,
            costs: [{ currency: 'USD', amount: 1.5 * mult }],
          },
        ],
      });
    }
    if (url.includes('/api/node-data/node-beta/token-usage')) {
      return jsonResponse({
        totals: {
          input_tokens: 350 * mult,
          output_tokens: 150 * mult,
          total_tokens: 500 * mult,
          request_count: 2 * mult,
          costs: [{ currency: 'USD', amount: 0.25 * mult }],
        },
        byModel: [
          {
            model: 'gpt-5.3-codex',
            input_tokens: 350 * mult,
            output_tokens: 150 * mult,
            total_tokens: 500 * mult,
            request_count: 2 * mult,
            costs: [{ currency: 'USD', amount: 0.25 * mult }],
          },
        ],
      });
    }
    if (url.includes('/api/node-data/node-alpha/usage') || url.includes('/api/node-data/node-beta/usage')) {
      return jsonResponse({
        login: 'octocat',
        copilot_plan: 'pro',
        quota_reset_date_utc: '2027-01-01T00:00:00Z',
        quota_snapshots: {
          premium_interactions: {
            quota_id: 'premium_interactions',
            entitlement: 300,
            remaining: 240,
            percent_remaining: 80,
          },
        },
      });
    }

    return jsonResponse({});
  });

  const portalApi = createPortalApiClient({
    fetchFn,
    onUnauthorized: vi.fn(),
  });
  return { portalApi, requests };
}

function createSettingsMockPortalApi(): {
  portalApi: PortalApiClient;
  requests: Array<{ method: string; url: string; body: unknown }>;
} {
  const requests: Array<{ method: string; url: string; body: unknown }> = [];
  let mainNodeId: string | null = 'node-alpha';
  let tokens = [
    {
      id: 'tok-1',
      name: 'CI Deploy Script',
      createdAt: '2026-12-01T00:00:00Z',
      expiresAt: '2026-12-31T00:00:00Z',
    },
  ];
  const passkeys = [
    {
      id: 'pk-1',
      name: 'MacBook Touch ID',
      addedAt: '2026-11-01T00:00:00Z',
      lastUsedAt: '2026-12-18T10:00:00Z',
      backedUp: true,
    },
  ];

  const securityPayload = () => ({
    factor: 'passkey',
    restricted: false,
    rpId: 'codey.example.com',
    passkeys,
    totp: { addedAt: '2026-11-15T00:00:00Z' },
    tokens,
  });

  const settingsPayload = () => ({
    nodes: [
      {
        id: 'node-alpha',
        name: 'Alpha Linux',
        accent: '#2563eb',
        networkMode: 'frp',
        platform: 'linux-x64',
        region: 'eastus',
        workspaceAvailable: true,
        workspaceHealth: {
          reachable: true,
          version: '0.4.26',
          checkedAt: Date.now() - 60_000,
          codey: { version: '0.4.26', commit: 'abc12345def', nodeMajor: 22 },
        },
        components: {
          codey: { source: 'workspace_health', version: '0.4.26', commit: 'abc12345def', nodeMajor: 22 },
        },
      },
      {
        id: 'node-beta',
        name: 'Beta Workstation',
        accent: '#16a34a',
        networkMode: 'devtunnel',
        platform: 'linux-x64',
        region: 'westus2',
        workspaceAvailable: true,
        workspaceHealth: {
          reachable: true,
          version: '0.4.27',
          checkedAt: Date.now() - 30_000,
          codey: { version: '0.4.27', commit: 'fed98765cba', nodeMajor: 22 },
        },
        components: {
          codey: { source: 'workspace_health', version: '0.4.27', commit: 'fed98765cba', nodeMajor: 22 },
        },
      },
    ],
    machineSetup: {
      enabled: true,
      codey: '0.4.27',
      runtimePlatforms: ['linux-x64', 'windows-x64'],
      npmAvailable: true,
      npmFile: 'codey-0.4.27.tgz',
      npmSha256: 'a'.repeat(64),
    },
  });

  const fetchFn: typeof fetch = vi.fn(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: unknown = undefined;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    requests.push({ method, url, body });

    if (url === '/api/workbench/main-node' && method === 'GET') {
      return jsonResponse({ nodeId: mainNodeId });
    }
    if (url === '/api/workbench/main-node' && method === 'PUT') {
      mainNodeId = (body as { nodeId?: string | null })?.nodeId ?? null;
      return jsonResponse({ nodeId: mainNodeId });
    }
    if (url === '/api/settings' && method === 'GET') return jsonResponse(settingsPayload());
    if (url === '/api/settings/nodes/node-alpha/update' && method === 'POST') {
      return jsonResponse({
        outcome: 'completed',
        state: 'completed',
        version: '0.4.27',
        ok: true,
      });
    }
    if (url === '/api/settings/security' && method === 'GET') {
      return jsonResponse(securityPayload());
    }
    if (url === '/api/settings/security/tokens' && method === 'POST') {
      const payload = body as { name?: string };
      tokens = [
        ...tokens,
        {
          id: 'tok-2',
          name: payload.name || 'Backup Job',
          createdAt: '2026-12-18T12:00:00Z',
          expiresAt: '2026-12-25T12:00:00Z',
        },
      ];
      return jsonResponse({ token: 'cdy_tok-2_secretvalue' });
    }
    if (url === '/api/settings/security/tokens/tok-1' && method === 'DELETE') {
      tokens = tokens.filter((item) => item.id !== 'tok-1');
      return jsonResponse(securityPayload());
    }
    return jsonResponse({ ok: true });
  });

  const portalApi = createPortalApiClient({
    fetchFn,
    onUnauthorized: vi.fn(),
  });
  return { portalApi, requests };
}

beforeEach(() => {
  window.history.replaceState(null, '', '/workbench?tab=usage');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('UsagePanel', () => {
  it('aggregates multi-machine usage, switches periods & grouping, and filters by node chips', async () => {
    const { portalApi, requests } = createUsageMockPortalApi();

    render(<UsagePanel portalApi={portalApi} machines={MACHINES} projects={PROJECTS} sessions={SESSIONS} />);

    // Wait for initial multi-machine aggregation: 3,000 + 500 = 3,500 tokens, 12 requests
    await waitFor(() => {
      expect(screen.getByTestId('usage-total-tokens').textContent).toBe(formatCompact(3_500));
      expect(screen.getByTestId('usage-total-requests').textContent).toBe('12');
    });

    // Daily timeline, Copilot quota consistency section, and recent events render
    expect(screen.getByTestId('usage-daily-timeline')).toBeTruthy();
    expect(screen.getByTestId('usage-quotas-section').textContent).toContain('octocat');
    // Both machines' requests, newest first
    expect([...screen.getByTestId('usage-events-section').querySelectorAll('tbody tr')].map((row) => row.textContent)).toEqual([
      expect.stringContaining('gpt-5.3-codex'), expect.stringContaining('claude-sonnet-4'),
    ]);

    // Switch grouping to "按模型" (model) and verify both models appear
    fireEvent.click(screen.getByTestId('usage-group-model'));
    const breakdown = screen.getByTestId('usage-breakdown-section');
    expect(breakdown.textContent).toContain('claude-sonnet-4');
    expect(breakdown.textContent).toContain('gpt-5.3-codex');

    // Uncheck node-beta filter chip -> only node-alpha (3,000 tokens, 10 requests) remains selected
    fireEvent.click(screen.getByTestId('usage-node-chip-node-beta'));
    expect(window.location.search).toBe('?tab=usage&nodes=node-alpha');
    expect(screen.getByTestId('usage-total-tokens').textContent).toBe(formatCompact(3_000));
    expect(screen.getByTestId('usage-total-requests').textContent).toBe('10');

    // Switch period to "近 30 天" (month) -> triggers re-fetch with period=month and scales totals 3x
    fireEvent.click(screen.getByTestId('usage-period-month'));
    expect(window.location.search).toBe('?tab=usage&nodes=node-alpha&period=month');
    // Last week's numbers are not this month's.
    expect(screen.queryByTestId('usage-total-tokens')).toBeNull();

    await waitFor(() => {
      expect(screen.getByTestId('usage-total-tokens').textContent).toBe(formatCompact(9_000));
      expect(screen.getByTestId('usage-total-requests').textContent).toBe('30');
    });

    expect(requests.some((req) => req.url.includes('period=month'))).toBe(true);
  });

  it('takes the period and machines from the address, and keeps them while the tab is left', async () => {
    window.history.replaceState(null, '', '/workbench?tab=usage&period=day&nodes=node-beta');
    const { portalApi, requests } = createUsageMockPortalApi();
    const view = render(<UsagePanel portalApi={portalApi} machines={MACHINES} />);
    await waitFor(() => expect(screen.getByTestId('usage-total-tokens').textContent).toBe('500'));
    expect(requests.every((req) => !req.url.includes('period=') || req.url.includes('period=day'))).toBe(true);

    view.unmount();
    window.history.replaceState(null, '', '/workbench?tab=usage');
    render(<UsagePanel portalApi={portalApi} machines={MACHINES} />);
    expect(screen.getByTestId('usage-period-day').getAttribute('aria-pressed')).toBe('true');
    expect(window.location.search).toBe('?tab=usage&period=day&nodes=node-beta');
  });

  it('shows each machine as it answers, keeps what was read when a refresh fails, and asks four at a time', async () => {
    const machines = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ ...MACHINES[0], id, name: `Machine ${id}` }));
    const waiting = new Map<string, () => void>();
    const failing = new Set<string>();
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const [, nodeId, path] = /\/api\/node-data\/([^/]+)(\/[^?]+)/.exec(String(input))!;
      if (failing.has(nodeId)) return jsonResponse({ error: 'ACA 连接节点超时' }, 504);
      if (path === '/token-usage' && !failing.size) await new Promise<void>((resolve) => waiting.set(nodeId, resolve));
      return path === '/token-usage' ? jsonResponse({ totals: { total_tokens: 100, request_count: 1 } }) : jsonResponse({ error: '没有' }, 404);
    });
    const portalApi = createPortalApiClient({ fetchFn: fetchFn as typeof fetch, onUnauthorized: vi.fn() });
    render(<UsagePanel portalApi={portalApi} machines={machines} />);

    await waitFor(() => expect([...waiting.keys()]).toEqual(['a', 'b', 'c', 'd']));
    waiting.get('b')!();
    await waitFor(() => expect(screen.getByTestId('usage-total-tokens').textContent).toBe('100'));
    expect(screen.getByTestId('usage-waiting').textContent).toBe('正在读取：Machine a、Machine c、Machine d、Machine e');
    await waitFor(() => expect(waiting.has('e')).toBe(true));
    for (const nodeId of ['a', 'c', 'd', 'e']) waiting.get(nodeId)!();
    await waitFor(() => expect(screen.getByTestId('usage-refresh-meta').textContent).toContain('60s 后自动刷新'));
    expect(screen.getByTestId('usage-total-tokens').textContent).toBe('500');

    failing.add('a');
    fireEvent.click(screen.getByTestId('usage-refresh'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Machine a：用量汇总（ACA 连接节点超时）'));
    expect(screen.getByTestId('usage-total-tokens').textContent).toBe('500');
  });
});

describe('UsagePanel by session and project', () => {
  const totals = (tokens: number) => ({ total_tokens: tokens, request_count: 1 });
  /** Machine `new` says whose the gateway's sessions are, `old` has no such route. */
  const open = (owners: () => Response) => {
    const asked: Array<{ url: string; body: unknown }> = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/usage-owners')) {
        asked.push({ url, body: JSON.parse(String(init?.body)) });
        return url.startsWith('/cloudcli/new/') ? owners() : new Response('Cannot POST', { status: 404 });
      }
      if (url.includes('/token-usage/sessions')) {
        return jsonResponse({ sessions: [
          { session_id: 'native-1', totals: totals(500) }, { session_id: 'native-0', totals: totals(300) },
          { session_id: 'native-archived', totals: totals(200) }, { session_id: 'found-on-disk', totals: totals(100) },
          { session_id: null, totals: totals(50) },
        ] });
      }
      if (url.includes('/token-usage/daily')) return jsonResponse({ days: [] });
      return url.includes('/token-usage?') ? jsonResponse({ totals: totals(1_150) }) : jsonResponse({ error: '没有' }, 404);
    });
    const portalApi = createPortalApiClient({ fetchFn: fetchFn as typeof fetch, onUnauthorized: vi.fn() });
    const unlistedProject = vi.fn((_nodeId: string, _sessionId: string, owner: { path: string } | null) =>
      (owner ? (owner.path === '/workspace/alpha' ? 'proj-alpha' : null) : undefined));
    render(
      <UsagePanel
        portalApi={portalApi}
        machines={[
          { ...MACHINES[0], id: 'new', name: 'New', basePath: '/cloudcli/new/' },
          { ...MACHINES[1], id: 'old', name: 'Old' },
        ]}
        projects={PROJECTS}
        sessions={['new', 'old'].flatMap((nodeId) => ['app-1', 'found-on-disk'].map((sessionId) =>
          ({ ...SESSIONS[0], key: `${nodeId}/${sessionId}`, nodeId, sessionId, title: `${nodeId} ${sessionId}` })))}
        unlistedProject={unlistedProject}
      />,
    );
    return asked;
  };
  const rows = () => [...screen.getByTestId('usage-breakdown-section').querySelectorAll('tbody tr')]
    .map((row) => [...row.querySelectorAll('td')].slice(0, 2).map((cell) => cell.textContent));

  it('counts what a harness calls its session for the Codey session, listed or not, and leaves older machines as they were', async () => {
    const owner = (id: string, sessionId: string, title: string) =>
      ({ id, sessionId, title, projectPath: '/workspace/alpha', createdAt: '2026-12-01T00:00:00.000Z' });
    const asked = open(() => jsonResponse({ success: true, data: { sessions: [
      owner('native-1', 'app-1', 'Other title'), owner('native-0', 'app-1', 'Other title'), owner('native-archived', 'app-2', 'Archived chat'),
    ] } }));
    await waitFor(() => expect(screen.getByTestId('usage-total-tokens').textContent).toBe(formatCompact(2_300)));
    const ids = ['native-1', 'native-0', 'native-archived', 'found-on-disk'];
    expect(asked).toEqual(expect.arrayContaining([
      { url: '/cloudcli/new/api/providers/sessions/usage-owners', body: { ids } },
      { url: '/cloudcli/old/api/providers/sessions/usage-owners', body: { ids } },
    ]));
    // A machine without the route is not in trouble.
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(screen.getByTestId('usage-group-session'));
    expect(rows()).toEqual([
      [expect.stringContaining('Old 上没对上会话的调用'), '1,050'],
      [expect.stringContaining('new app-1'), '800'],
      [expect.stringContaining('Archived chat'), '200'],
      [expect.stringContaining('new found-on-disk'), '100'],
      [expect.stringContaining('old found-on-disk'), '100'],
      [expect.stringContaining('New 上没对上会话的调用'), '50'],
    ]);
    fireEvent.click(screen.getByTestId('usage-group-project'));
    expect(rows()).toEqual([[expect.stringContaining('Alpha App'), '1,200'], [expect.stringContaining('没对上会话的调用'), '1,100']]);
  });

  it('says when a machine failed to tell, and keeps what it told before', async () => {
    let failing = false;
    open(() => (failing ? jsonResponse({ error: '机器没有回应' }, 504) : jsonResponse({ success: true, data: { sessions: [
      { id: 'native-1', sessionId: 'app-1', title: '', projectPath: null, createdAt: null },
    ] } })));
    await waitFor(() => expect(screen.getByTestId('usage-total-tokens').textContent).toBe(formatCompact(2_300)));
    fireEvent.click(screen.getByTestId('usage-group-session'));
    const matched = [expect.stringContaining('new app-1'), '500'];
    expect(rows()).toContainEqual(matched);
    failing = true;
    fireEvent.click(screen.getByTestId('usage-refresh'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('New：会话对应（机器没有回应）'));
    expect(rows()).toContainEqual(matched);
  });
});

describe('SettingsPanel', () => {
  it('manages the main node, machine updates, access tokens and the way back to the classic Workbench', async () => {
    const { portalApi, requests } = createSettingsMockPortalApi();
    const onMainNodeChange = vi.fn();

    render(
      <SettingsPanel
        portalApi={portalApi}
        machines={MACHINES}
        principal={{ displayName: 'Ada Lovelace', role: 'admin' }}
        uiRelease="react-shell-0.4.27"
        onMainNodeChange={onMainNodeChange}
      />,
    );

    // Explicit Switch to Legacy Workbench escape hatch links point to /workbench?legacy=1
    const headerEscapeLink = screen.getByTestId('legacy-workbench-link-header');
    const footerEscapeLink = screen.getByTestId('legacy-workbench-link-footer');
    expect(headerEscapeLink.getAttribute('href')).toBe('/workbench?legacy=1');
    expect(footerEscapeLink.getAttribute('href')).toBe('/workbench?legacy=1');

    // Machines & primary node load
    await waitFor(() => {
      expect(screen.getByTestId('main-node-current').textContent).toContain('Alpha Linux');
      expect(screen.getByTestId('machine-card-node-alpha')).toBeTruthy();
      expect(screen.getByTestId('machine-card-node-beta')).toBeTruthy();
    });

    // Quick-designate node-beta as primary node
    fireEvent.click(screen.getByRole('button', { name: 'Beta Workstation：更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /设为主节点/ }));
    await waitFor(() => {
      expect(
        requests.some(
          (req) =>
            req.method === 'PUT' &&
            req.url === '/api/workbench/main-node' &&
            (req.body as { nodeId?: string })?.nodeId === 'node-beta',
        ),
      ).toBe(true);
      expect(onMainNodeChange).toHaveBeenCalledWith('node-beta');
      expect(screen.getByTestId('main-node-current').textContent).toContain('Beta Workstation');
    });

    // Trigger remote update on outdated machine node-alpha (0.4.26 -> 0.4.27)
    fireEvent.click(screen.getByTestId('machine-update-node-alpha'));
    await waitFor(() => {
      expect(
        requests.some(
          (req) => req.method === 'POST' && req.url === '/api/settings/nodes/node-alpha/update',
        ),
      ).toBe(true);
      expect(screen.getByTestId('machine-update-status-node-alpha').textContent).toContain('0.4.27');
    });

    // Security summary renders passkeys, TOTP, and tokens
    await waitFor(() => {
      expect(screen.getByTestId('security-passkey-pk-1').textContent).toContain('MacBook Touch ID');
      expect(screen.getByTestId('security-totp-card').textContent).toContain('已设置');
      expect(screen.getByTestId('security-token-tok-1').textContent).toContain('CI Deploy Script');
    });

    // Create a new API access token and verify one-time secret reveal
    fireEvent.change(screen.getByTestId('security-token-name-input'), {
      target: { value: 'Nightly Backup' },
    });
    fireEvent.click(screen.getByTestId('security-token-create-button'));

    await waitFor(() => {
      expect(
        requests.some(
          (req) =>
            req.method === 'POST' &&
            req.url === '/api/settings/security/tokens' &&
            (req.body as { name?: string })?.name === 'Nightly Backup',
        ),
      ).toBe(true);
      expect(screen.getByTestId('security-created-token').textContent).toContain('cdy_tok-2_secretvalue');
    });

    // Revoke existing token tok-1 via confirmation dialog
    fireEvent.click(screen.getByTestId('security-token-revoke-tok-1'));
    const confirmBtn = await screen.findByTestId('settings-dialog-submit');
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(
        requests.some(
          (req) => req.method === 'DELETE' && req.url === '/api/settings/security/tokens/tok-1',
        ),
      ).toBe(true);
      expect(screen.queryByTestId('security-token-tok-1')).toBeNull();
    });

    // Filter pills isolate sections cleanly (including embedded Usage tab inside Settings)
    fireEvent.click(screen.getByTestId('settings-section-pill-security'));
    expect(screen.queryByTestId('settings-machines-section')).toBeNull();
    expect(screen.getByTestId('settings-security-section')).toBeTruthy();
    expect(screen.queryByTestId('usage-panel')).toBeNull();

    // Switching to the Usage pill renders UsagePanel inside Settings while hiding machines/security
    fireEvent.click(screen.getByTestId('settings-section-pill-usage'));
    expect(screen.queryByTestId('settings-machines-section')).toBeNull();
    expect(screen.queryByTestId('settings-security-section')).toBeNull();
    expect(screen.getByTestId('usage-panel')).toBeTruthy();

    // Even when filtered to usage, Legacy Workbench escape hatch remains accessible
    expect(within(screen.getByTestId('legacy-workbench-escape-card')).getByRole('link').getAttribute('href')).toBe(
      '/workbench?legacy=1',
    );
  });
});
