// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkbenchShellApp } from '@/modules/workbench-shell/WorkbenchShellApp';
import { createPortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';
import {
  createWorkbenchStore,
  setWorkbenchRoute,
} from '@/modules/workbench-shell/store';
import type { WorkbenchStore } from '@/modules/workbench-shell/store';
import { createNodeTransportRegistry } from '@/shared/transport';
import type { NodeTransportRegistry, WorkbenchRuntimeConfig } from '@/shared/transport';

// Mock SharedSessionApp so SharedSessionInline can be verified without booting a live SSE/fetch loop.
vi.mock('@/modules/shared-session', () => ({
  SharedSessionApp: ({ runtime, embedded }: { runtime: { grantId?: string; title?: string | null }; embedded?: boolean }) => (
    <div
      data-testid="mock-shared-session-app"
      data-grant-id={runtime.grantId ?? ''}
      data-embedded={embedded ? 'true' : 'false'}
    >
      {runtime.title || runtime.grantId}
    </div>
  ),
}));

const BASE_RUNTIME: WorkbenchRuntimeConfig = {
  portalApiBase: '',
  nodeGatewayPrefix: '/cloudcli',
  sharedSessionPrefix: '/shared-sessions',
  principal: {
    id: 'u-1',
    username: 'alice',
    role: 'admin',
  },
  uiRelease: 'ui-test-0.4.27',
  features: {
    automations: true,
    multiTabEditor: true,
    legacyFallbackUrl: '/workbench?legacy=1',
  },
};

function createStubFetch(): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.includes('/api/workbench/projects') && method === 'POST') {
      const body = init?.body ? (JSON.parse(String(init.body)) as { name?: string }) : {};
      return new Response(
        JSON.stringify({
          project: {
            id: 'p-created-01',
            name: body.name || 'Created Project',
            directories: [],
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes('/automations')) {
      return new Response(JSON.stringify({ automations: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.includes('/api/settings/security')) {
      return new Response(
        JSON.stringify({ passkeys: [], tokens: [], totpEnabled: false }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes('/api/settings')) {
      return new Response(
        JSON.stringify({ nodes: [], mainNodeId: 'n-alpha' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes('/api/node-data/')) {
      return new Response(
        JSON.stringify({ totals: { cost: 0, inputTokens: 0, outputTokens: 0 }, events: [], accounts: [] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({ ok: true, projects: [], sessions: [], nodes: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

function createSeededStore(): WorkbenchStore {
  return createWorkbenchStore({
    activeRoute: { kind: 'overview', tab: 'activity' },
    mainNodeId: 'n-alpha',
    nodeIds: ['n-alpha', 'n-beta'],
    nodesById: {
      'n-alpha': { id: 'n-alpha', name: 'Alpha Box', online: true, basePath: '/cloudcli/n-alpha/' },
      'n-beta': { id: 'n-beta', name: 'Beta Box', online: true, basePath: '/cloudcli/n-beta/' },
    },
    projectIds: ['p-codey'],
    projectsById: {
      'p-codey': {
        id: 'p-codey',
        name: 'Codey Core',
        description: 'Unified shell project',
        directories: [
          { nodeId: 'n-alpha', path: '/srv/codey' },
          { nodeId: 'n-beta', path: '/srv/codey-mirror' },
        ],
      },
    },
    sessionKeys: ['n-alpha/sess-1', 'n-beta/sess-2'],
    sessionsByKey: {
      'n-alpha/sess-1': {
        key: 'n-alpha/sess-1',
        nodeId: 'n-alpha',
        sessionId: 'sess-1',
        projectId: 'p-codey',
        path: '/srv/codey',
        directory: '/srv/codey',
        title: 'Refactor unified shell',
        provider: 'claude',
        updatedAt: Date.now() - 60_000,
      },
      'n-beta/sess-2': {
        key: 'n-beta/sess-2',
        nodeId: 'n-beta',
        sessionId: 'sess-2',
        projectId: 'p-codey',
        path: '/srv/codey-mirror',
        directory: '/srv/codey-mirror',
        title: 'Verify ACP pool',
        provider: 'codex',
        updatedAt: Date.now() - 120_000,
      },
    },
    activityByKey: {
      'n-alpha/sess-1': {
        key: 'n-alpha/sess-1',
        nodeId: 'n-alpha',
        sessionId: 'sess-1',
        status: 'waiting',
        waitingForUser: true,
        lastActivityAt: Date.now() - 30_000,
      },
      'n-beta/sess-2': {
        key: 'n-beta/sess-2',
        nodeId: 'n-beta',
        sessionId: 'sess-2',
        status: 'running',
        lastActivityAt: Date.now() - 10_000,
      },
    },
    sharedGrantsById: {
      'grant-42': {
        id: 'grant-42',
        title: 'Partner Debug Session',
        ownerName: 'bob',
        sessionId: 'shared-sess-9',
        apiRoot: '/shared-sessions/grant-42/api',
      },
    },
    inboxMessagesById: {
      'msg-1': {
        id: 'msg-1',
        from: 'bob',
        to: 'alice',
        text: 'Please review PR #128',
        status: 'pending',
        createdAt: Date.now() - 5_000,
      },
    },
  });
}

describe('WorkbenchShellApp integration', () => {
  let registry: NodeTransportRegistry;
  let portalApi: PortalApiClient;
  let store: WorkbenchStore;

  beforeEach(() => {
    window.localStorage.clear();
    if (!window.matchMedia) {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      });
    }
    store = createSeededStore();
    portalApi = createPortalApiClient({ fetchFn: createStubFetch(), onUnauthorized: vi.fn() });
    registry = createNodeTransportRegistry({
      gatewayPrefix: '/cloudcli',
    });
  });

  afterEach(() => {
    cleanup();
    registry.dispose();
    vi.restoreAllMocks();
  });

  it('switches across Overview, Project Hub (including Automations), native multi-machine Sessions, Usage, Settings, Messages, and SharedSession with zero iframes', async () => {
    const renderedWorkspaces: Array<{ nodeId: string; sessionId: string | null; rootCount: number }> = [];

    render(
      <WorkbenchShellApp
        runtime={BASE_RUNTIME}
        store={store}
        portalApi={portalApi}
        registry={registry}
        syncEnabled={false}
        syncWindow={false}
        renderWorkspace={(props) => {
          const fileCtx = props.hostBridge?.files ?? null;
          renderedWorkspaces.push({
            nodeId: props.nodeId,
            sessionId: props.activeSessionId,
            rootCount: fileCtx?.roots.length ?? 0,
          });
          return (
            <div
              data-testid={`fake-workspace-${props.nodeId}`}
              data-session-id={props.activeSessionId ?? ''}
              data-file-roots={String(fileCtx?.roots.length ?? 0)}
            >
              Workspace {props.nodeId}:{props.activeSessionId}
            </div>
          );
        }}
      />,
    );

    // 1. Overview renders initially with 0 iframes and installs Android callback bridge.
    expect(document.querySelectorAll('iframe').length).toBe(0);
    expect(
      (window as Window & { __codeyAndroidCallbacks?: unknown }).__codeyAndroidCallbacks,
    ).toBeInstanceOf(Map);
    expect(document.querySelector('a[href="/workbench?legacy=1"]')).not.toBeNull();

    // 2. Navigate to Project Hub -> verify Track 4 Automations tab works without Terminal/Git tabs.
    act(() => {
      setWorkbenchRoute(store, { kind: 'project', projectId: 'p-codey', tab: 'automations' });
    });
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /自动化/ })).toBeTruthy();
    });
    expect(screen.queryByRole('tab', { name: /Terminal|终端|Source Control|Git/i })).toBeNull();
    expect(document.querySelectorAll('iframe').length).toBe(0);

    // 3. Navigate to a session on n-alpha -> verify native EmbeddedWorkspace mounts with cross-machine file roots.
    act(() => {
      setWorkbenchRoute(store, {
        kind: 'session',
        nodeId: 'n-alpha',
        sessionId: 'sess-1',
        projectId: 'p-codey',
      });
    });
    const alphaWorkspace = await screen.findByTestId('fake-workspace-n-alpha');
    expect(alphaWorkspace.getAttribute('data-session-id')).toBe('sess-1');
    expect(alphaWorkspace.getAttribute('data-file-roots')).toBe('2');
    expect(renderedWorkspaces.some((w) => w.nodeId === 'n-alpha' && w.rootCount === 2)).toBe(true);
    expect(document.querySelectorAll('iframe').length).toBe(0);

    // 4. Switch to a session on n-beta -> n-alpha remains mounted (display: none) while n-beta becomes active.
    act(() => {
      setWorkbenchRoute(store, {
        kind: 'session',
        nodeId: 'n-beta',
        sessionId: 'sess-2',
        projectId: 'p-codey',
      });
    });
    await screen.findByTestId('fake-workspace-n-beta');
    expect(screen.getByTestId('retained-slot-n-alpha').getAttribute('data-retained-slot-active')).toBe('false');
    expect(screen.getByTestId('retained-slot-n-beta').getAttribute('data-retained-slot-active')).toBe('true');

    // 5. Switch to Usage (embedded inside Settings), Messages, Security, and SharedSessionInline -> still 0 iframes and retained slots preserved.
    act(() => {
      setWorkbenchRoute(store, { kind: 'overview', tab: 'usage' });
    });
    expect(screen.getByTestId('workbench-workspace-layer').className).toContain('hidden');
    expect(screen.getByTestId('settings-panel')).toBeTruthy();
    expect(screen.getByTestId('settings-section-pill-usage').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('usage-panel')).toBeTruthy();
    expect(document.querySelector('[data-sidebar-util="settings"]')?.classList.contains('is-active')).toBe(true);
    expect(document.querySelectorAll('iframe').length).toBe(0);

    act(() => {
      setWorkbenchRoute(store, { kind: 'overview', tab: 'messages' });
    });
    expect(screen.getByTestId('workbench-messages-view')).toBeTruthy();
    expect(screen.getByText('Please review PR #128')).toBeTruthy();

    act(() => {
      setWorkbenchRoute(store, { kind: 'overview', tab: 'security' });
    });
    expect(screen.getByTestId('settings-section-pill-security').getAttribute('aria-selected')).toBe('true');
    expect(document.querySelectorAll('iframe').length).toBe(0);

    act(() => {
      setWorkbenchRoute(store, { kind: 'shared-session', grantId: 'grant-42' });
    });
    const sharedEl = await screen.findByTestId('mock-shared-session-app');
    expect(sharedEl.getAttribute('data-grant-id')).toBe('grant-42');
    expect(sharedEl.getAttribute('data-embedded')).toBe('true');
    expect(document.querySelectorAll('iframe').length).toBe(0);
  });

  it('opens UnifiedCommandPalette with Ctrl+K and navigates to a project Automations tab', async () => {
    render(
      <WorkbenchShellApp
        runtime={BASE_RUNTIME}
        store={store}
        portalApi={portalApi}
        registry={registry}
        syncEnabled={false}
        syncWindow={false}
        renderWorkspace={(props) => <div data-testid={`fake-workspace-${props.nodeId}`} />}
      />,
    );

    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });

    const searchInput = await screen.findByRole('combobox', { name: '搜索机器、项目、会话或操作' });
    fireEvent.change(searchInput, { target: { value: 'Codey Core automations' } });

    const automationOption = await screen.findByRole('option', { name: /打开项目自动化/ });
    fireEvent.click(automationOption);

    await waitFor(() => {
      expect(store.getState().activeRoute).toEqual({
        kind: 'project',
        projectId: 'p-codey',
        tab: 'automations',
      });
    });
    expect(document.querySelectorAll('iframe').length).toBe(0);
  });

  it('creates a new project via CreateProjectDialog and opens it in Project Hub', async () => {
    render(
      <WorkbenchShellApp
        runtime={BASE_RUNTIME}
        store={store}
        portalApi={portalApi}
        registry={registry}
        syncEnabled={false}
        syncWindow={false}
        renderWorkspace={(props) => <div data-testid={`fake-workspace-${props.nodeId}`} />}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
    const nameInput = await screen.findByLabelText('项目名称');
    fireEvent.change(nameInput, { target: { value: 'New Automation Lab' } });
    fireEvent.click(screen.getByRole('button', { name: '创建项目' }));

    await waitFor(() => {
      expect(store.getState().activeRoute).toEqual({
        kind: 'project',
        projectId: 'p-created-01',
        tab: 'sessions',
      });
    });
  });
});
