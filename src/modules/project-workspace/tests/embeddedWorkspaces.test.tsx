import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { EmbeddedWorkspace } from '@/modules/project-workspace';
import type { EmbeddedWorkspaceProps } from '@/modules/project-workspace';
import type { WorkbenchHostBridge, WorkbenchNewSession } from '@/shared/codeyWorkbench';
import { ThemeProvider } from '@/shared/context/ThemeContext';
import { createNodeTransportRegistry } from '@/shared/transport';
import type { NodeTransportRegistry } from '@/shared/transport';

// The page is the unified shell's before any module of the app reads it.
vi.hoisted(() => {
  (window as Window & { __CODEY_WORKBENCH__?: unknown }).__CODEY_WORKBENCH__ = {};
});

type Sent = { node: string; method: string; path: string; body: unknown };

const PROJECT = { projectId: 'dir-1', path: '/work/codey', fullPath: '/work/codey', displayName: 'codey', sessions: [], sessionMeta: { hasMore: false, total: 0 } };

let sent: Sent[] = [];
let registry: NodeTransportRegistry;

/** Answers for every machine; each has the same project, which only its address tells apart. */
const answer = (path: string): unknown => {
  if (path.startsWith('/api/projects?') || path === '/api/projects') return [PROJECT];
  if (path.startsWith('/api/user/preferences')) return { preferences: {} };
  if (path.startsWith('/api/user/drafts')) return { drafts: [] };
  return {};
};

beforeEach(() => {
  localStorage.clear();
  sent = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input), 'http://portal.local');
    const [, node, path] = /^\/cloudcli\/([^/]+)(\/.*)$/.exec(url.pathname) ?? [null, '', url.pathname];
    sent.push({
      node: node ?? '', method: init?.method ?? 'GET', path: path ?? '',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : null,
    });
    return new Response(JSON.stringify(answer(`${path}${url.search}`)), { headers: { 'Content-Type': 'application/json' } });
  }));
  vi.stubGlobal('WebSocket', class extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    send() {}
    close() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView ??= () => undefined;
  window.matchMedia ??= ((query: string) => ({
    matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  registry = createNodeTransportRegistry({ gatewayPrefix: '/cloudcli' });
});

afterEach(() => {
  cleanup();
  registry.dispose();
  vi.unstubAllGlobals();
});

function bridge() {
  let ask: ((request: WorkbenchNewSession) => void) | undefined;
  let openSettings: ((tab?: string) => void) | undefined;
  const value: WorkbenchHostBridge = {
    directories: null,
    files: null,
    onOpenSession: () => () => undefined,
    onNewSession: (listener) => {
      ask = listener;
      return () => undefined;
    },
    onOpenSettings: (listener) => {
      openSettings = listener;
      return () => undefined;
    },
  };
  return { value, newSession: (request: WorkbenchNewSession) => ask?.(request), settings: (tab: string) => openSettings?.(tab) };
}

const PRINCIPAL = { id: 'u1', username: 'alex', role: 'user' as const };
const DRAFT = { projectId: 'dir-1', path: '/work/codey', name: 'codey' };

const workspace = (nodeId: string, props: Partial<EmbeddedWorkspaceProps> & Pick<EmbeddedWorkspaceProps, 'hostBridge'>) => (
  <div data-testid={nodeId} hidden={props.isVisible === false}>
    <EmbeddedWorkspace
      nodeId={nodeId}
      transport={registry.getTransport(nodeId)}
      portalPrincipal={PRINCIPAL}
      activeSessionId={null}
      isMobile={false}
      {...props}
    />
  </div>
);

describe('two machines mounted in the unified shell', () => {
  it("keeps each one's requests, drafts and preferences with its machine", async () => {
    const a = bridge();
    const b = bridge();
    const view = render(
      <ThemeProvider>
        {workspace('n-a', { hostBridge: a.value })}
        {workspace('n-b', { hostBridge: b.value, isVisible: false })}
      </ThemeProvider>,
    );
    await waitFor(() => expect(sent.filter((request) => request.path === '/api/projects').map((request) => request.node).sort()).toEqual(['n-a', 'n-b']));
    act(() => {
      a.newSession(DRAFT);
      b.newSession(DRAFT);
    });
    const composer = await waitFor(() => {
      const field = view.getByTestId('n-a').querySelector('textarea');
      expect(field).not.toBeNull();
      return field as HTMLTextAreaElement;
    });

    // The same project on both machines, but only this one's draft.
    fireEvent.change(composer, { target: { value: 'only for a' } });
    await waitFor(() => expect(sent.some((request) => request.method === 'PUT' && JSON.stringify(request.body).includes('only for a'))).toBe(true), { timeout: 3_000 });
    expect(sent.filter((request) => JSON.stringify(request.body)?.includes('only for a')).every((request) => request.node === 'n-a')).toBe(true);
    expect(registry.getTransport('n-b').drafts.readDraftText('project:dir-1')).toBe('');
    expect((view.getByTestId('n-b').querySelector('textarea') as HTMLTextAreaElement | null)?.value ?? '').toBe('');

    // Nothing asked an address of no machine: the shell's page has no API of its own for a workspace.
    expect(sent.filter((request) => !request.node && request.path.startsWith('/api/')).map((request) => request.path)).toEqual([]);
  });

  it('hides the layers of a workspace with it', () => {
    const a = bridge();
    const b = bridge();
    const tree = (visible: 'n-a' | 'n-b') => (
      <ThemeProvider>
        {workspace('n-a', { hostBridge: a.value, isVisible: visible === 'n-a' })}
        {workspace('n-b', { hostBridge: b.value, isVisible: visible === 'n-b' })}
      </ThemeProvider>
    );
    const view = render(tree('n-a'));
    const layers = () => [...document.querySelectorAll<HTMLElement>('[data-codey-workspace-layers]')].map((element) => element.hidden);
    expect(layers()).toEqual([false, true]);
    view.rerender(tree('n-b'));
    expect(layers()).toEqual([true, false]);
    view.unmount();
    expect(layers()).toEqual([]);
  });

  it("shows a machine's settings over the page even while its workspace is hidden, and closes them with it", async () => {
    const a = bridge();
    const tree = (isVisible: boolean) => <ThemeProvider>{workspace('n-a', { hostBridge: a.value, isVisible })}</ThemeProvider>;
    const view = render(tree(false));
    act(() => a.settings('appearance'));
    const dialog = await view.findByRole('dialog', { name: '设置' });
    expect(dialog.closest('[hidden]')).toBeNull();

    // A theme picked there is the machine's and, being one for the shell, the page's.
    fireEvent.change(view.getByRole('combobox', { name: '主题' }), { target: { value: 'dark' } });
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    await waitFor(() => expect(sent.filter((request) => request.method === 'PATCH' && request.path === '/api/user/preferences')
      .map((request) => [request.node, request.body])).toEqual([['n-a', { theme: 'dark' }]]), { timeout: 2_000 });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(view.queryByRole('dialog', { name: '设置' })).toBeNull();

    view.rerender(tree(true));
    act(() => a.settings('git'));
    await view.findByRole('dialog', { name: '设置' });
    view.rerender(tree(false));
    expect(view.queryByRole('dialog', { name: '设置' })).toBeNull();
  });

  it("shows CloudCLI's own sidebar only for the machine's whole workspace", async () => {
    const a = bridge();
    const tree = (showSidebar: boolean) => <ThemeProvider>{workspace('n-a', { hostBridge: a.value, showSidebar })}</ThemeProvider>;
    const view = render(tree(false));
    expect(view.container.querySelector('[data-codey-workspace-sidebar]')).toBeNull();
    view.rerender(tree(true));
    await waitFor(() => expect(view.container.querySelector('[data-codey-workspace-sidebar]')).not.toBeNull());
  });

  it("opens the shell's drawer with the phone's menu button, or the workspace's own sidebar where that is shown", async () => {
    const a = bridge();
    const openDrawer = vi.fn();
    const tree = (showSidebar: boolean) => (
      <ThemeProvider>{workspace('n-a', { hostBridge: a.value, showSidebar, isMobile: true, onEmbeddedMenuClick: openDrawer })}</ThemeProvider>
    );
    const view = render(tree(false));
    // Past the loading screen, whose button goes with it.
    await waitFor(() => expect(view.queryByText(i18n.t('mainContent.loading'))).toBeNull());
    fireEvent.click(view.getByRole('button', { name: '打开菜单' }));
    expect(openDrawer).toHaveBeenCalledTimes(1);

    view.rerender(tree(true));
    const sidebar = view.container.querySelector('[data-codey-workspace-sidebar]');
    expect(sidebar?.className).toContain('invisible');
    fireEvent.click(view.getByRole('button', { name: '打开菜单' }));
    expect(sidebar?.className).not.toContain('invisible');
    expect(openDrawer).toHaveBeenCalledTimes(1);
  });
});
