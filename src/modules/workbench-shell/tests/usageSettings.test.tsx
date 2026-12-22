import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
        events: [
          {
            id: 'evt-1',
            created_at_ms: Date.parse('2026-12-18T11:30:00Z'),
            model: 'claude-sonnet-4',
            endpoint: '/v1/messages',
            source: 'claude',
            reasoning_effort: 'high',
            input_tokens: 1_400 * mult,
            output_tokens: 600 * mult,
            total_tokens: 2_000 * mult,
            cost: { currency: 'USD', amount: 1.0 * mult },
          },
        ],
      });
    }
    if (url.includes('/api/node-data/node-beta/token-usage/events')) {
      return jsonResponse({
        events: [
          {
            id: 'evt-2',
            created_at_ms: Date.parse('2026-12-18T11:45:00Z'),
            model: 'gpt-5.3-codex',
            endpoint: '/v1/responses',
            source: 'codex',
            reasoning_effort: 'medium',
            input_tokens: 350 * mult,
            output_tokens: 150 * mult,
            total_tokens: 500 * mult,
            cost: { currency: 'USD', amount: 0.25 * mult },
          },
        ],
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
    if ((url === '/api/settings' || url === '/api/settings/node-status') && method === 'GET') {
      return jsonResponse(settingsPayload());
    }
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('UsagePanel', () => {
  it('aggregates multi-machine usage, switches periods & grouping, and filters by node chips', async () => {
    const { portalApi, requests } = createUsageMockPortalApi();
    const onFilterChange = vi.fn();

    render(
      <UsagePanel
        portalApi={portalApi}
        machines={MACHINES}
        projects={PROJECTS}
        sessions={SESSIONS}
        onFilterChange={onFilterChange}
      />,
    );

    // Wait for initial multi-machine aggregation: 3,000 + 500 = 3,500 tokens, 12 requests
    await waitFor(() => {
      expect(screen.getByTestId('usage-total-tokens').textContent).toBe(formatCompact(3_500));
      expect(screen.getByTestId('usage-total-requests').textContent).toBe('12');
    });

    // Daily timeline, Copilot quota consistency section, and recent events render
    expect(screen.getByTestId('usage-daily-timeline')).toBeTruthy();
    expect(screen.getByTestId('usage-quotas-section').textContent).toContain('octocat');
    expect(screen.getByTestId('usage-events-section')).toBeTruthy();

    // Switch grouping to "按模型" (model) and verify both models appear
    fireEvent.click(screen.getByTestId('usage-group-model'));
    const breakdown = screen.getByTestId('usage-breakdown-section');
    expect(breakdown.textContent).toContain('claude-sonnet-4');
    expect(breakdown.textContent).toContain('gpt-5.3-codex');

    // Uncheck node-beta filter chip -> only node-alpha (3,000 tokens, 10 requests) remains selected
    fireEvent.click(screen.getByTestId('usage-node-chip-node-beta'));
    expect(onFilterChange).toHaveBeenCalledWith({
      period: 'week',
      selectedNodes: ['node-alpha'],
    });
    expect(screen.getByTestId('usage-total-tokens').textContent).toBe(formatCompact(3_000));
    expect(screen.getByTestId('usage-total-requests').textContent).toBe('10');

    // Switch period to "近 30 天" (month) -> triggers re-fetch with period=month and scales totals 3x
    fireEvent.click(screen.getByTestId('usage-period-month'));
    expect(onFilterChange).toHaveBeenCalledWith({
      period: 'month',
      selectedNodes: ['node-alpha'],
    });

    await waitFor(() => {
      expect(screen.getByTestId('usage-total-tokens').textContent).toBe(formatCompact(9_000));
      expect(screen.getByTestId('usage-total-requests').textContent).toBe('30');
    });

    expect(requests.some((req) => req.url.includes('period=month'))).toBe(true);
  });
});

describe('SettingsPanel', () => {
  it('manages primary node designation, machines health/update actions, security tokens, and Legacy Workbench escape hatch', async () => {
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
    fireEvent.click(screen.getByTestId('machine-set-main-node-beta'));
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
    const confirmBtn = await screen.findByTestId('security-confirm-destructive');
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
