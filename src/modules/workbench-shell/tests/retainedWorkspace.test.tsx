import { act, cleanup, render } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EmbeddedWorkspaceProps } from '@/modules/project-workspace';
import { WorkbenchActionsContext } from '@/modules/workbench-shell/actions';
import type { WorkbenchActions } from '@/modules/workbench-shell/actions';
import {
  WorkbenchStoreContext,
  createWorkbenchStore,
  patchWorkbenchActivity,
  useWorkbenchKey,
} from '@/modules/workbench-shell/store';
import type { WorkbenchRoute } from '@/modules/workbench-shell/store';
import {
  RetainedWorkspaceHost,
  SharedSessionInline,
  evictRetainedSlots,
  openNodeSettings,
} from '@/modules/workbench-shell/workspace';
import type { RetainedWorkspaceHostProps } from '@/modules/workbench-shell/workspace';
import { requestWorkbenchDelivery, clearWorkbenchDeliveryRequest } from '@/shared/codeyWorkbench';
import {
  NodeTransportRegistryProvider,
  createNodeTransportRegistry,
} from '@/shared/transport';

afterEach(() => {
  cleanup();
});

describe('evictRetainedSlots', () => {
  const makeSlot = (nodeId: string, lastActivatedAt: number) => ({
    entry: {
      slotKey: nodeId,
      nodeId,
      sessionId: `s-${nodeId}`,
      projectId: null,
      lastActivatedAt,
    },
  });

  it('evicts oldest unprotected background slots above softMax', () => {
    const kept = evictRetainedSlots({
      slots: [makeSlot('n1', 10), makeSlot('n2', 20), makeSlot('n3', 30)],
      activeNodeId: 'n3',
      dirtyNodeIds: new Set(),
      activeRunNodeIds: new Set(),
      limits: { softMax: 2, hardMax: 3 },
    });
    expect(kept.map((item) => item.entry.nodeId)).toEqual(['n2', 'n3']);
  });

  it('protects active-run slots above softMax and dirty-editor slots even above hardMax', () => {
    const kept = evictRetainedSlots({
      slots: [
        makeSlot('dirty-1', 1),
        makeSlot('dirty-2', 2),
        makeSlot('run-1', 3),
        makeSlot('run-2', 4),
        makeSlot('idle-1', 5),
        makeSlot('active', 6),
      ],
      activeNodeId: 'active',
      dirtyNodeIds: new Set(['dirty-1', 'dirty-2']),
      activeRunNodeIds: new Set(['run-1', 'run-2']),
      limits: { softMax: 3, hardMax: 4 },
    });
    // idle-1 evicted in pass 1 (count 6 -> 5), run-1 evicted in pass 2 (count 5 -> 4).
    // Both dirty slots, active slot, and newer active-run slot survive.
    expect(kept.map((item) => item.entry.nodeId)).toEqual([
      'dirty-1',
      'dirty-2',
      'run-2',
      'active',
    ]);
  });
});

describe('RetainedWorkspaceHost', () => {
  it('mounts native workspaces with zero iframes, preserves scroll, and freezes paused background slots to 0 renders', () => {
    const store = createWorkbenchStore({
      nodesById: {
        'node-a': { id: 'node-a', name: 'Node A', online: true },
        'node-b': { id: 'node-b', name: 'Node B', online: true },
      },
      nodeIds: ['node-a', 'node-b'],
    });
    const registry = createNodeTransportRegistry();
    const renderCounts = new Map<string, number>();
    const observedActivityCounts = new Map<string, number>();
    const openedSessions: Array<{ nodeId: string; sessionId: string }> = [];
    const recordRender = (nodeId: string, count: number) => {
      renderCounts.set(nodeId, (renderCounts.get(nodeId) ?? 0) + 1);
      observedActivityCounts.set(nodeId, count);
    };

    function MockWorkspace({
      nodeId,
      activeSessionId,
      editorPersistenceScopeKey,
      hostBridge,
      onRecordRender,
    }: EmbeddedWorkspaceProps & { onRecordRender: (id: string, count: number) => void }) {
      const activityByKey = useWorkbenchKey('activityByKey');
      onRecordRender(nodeId, Object.keys(activityByKey).length);

      if (hostBridge.onOpenSession && !openedSessions.some((e) => e.nodeId === nodeId && e.sessionId === '__sub__')) {
        openedSessions.push({ nodeId, sessionId: '__sub__' });
        hostBridge.onOpenSession((sid) => {
          openedSessions.push({ nodeId, sessionId: sid });
        });
      }

      return (
        <div
          data-testid={`mock-ws-${nodeId}`}
          data-session-id={activeSessionId ?? ''}
          data-editor-scope={editorPersistenceScopeKey ?? ''}
        >
          <div className="chat-messages-pane" data-testid={`pane-${nodeId}`}>
            {nodeId}:{activeSessionId}
          </div>
        </div>
      );
    }

    const renderHost = (route: WorkbenchRoute) => (
      <WorkbenchStoreContext.Provider value={store}>
        <NodeTransportRegistryProvider registry={registry}>
          <RetainedWorkspaceHost
            route={route}
            portalPrincipal={{ id: 'u-1', username: 'alice', role: 'admin' }}
            isMobile={false}
            renderWorkspace={(props) => <MockWorkspace {...props} onRecordRender={recordRender} />}
          />
        </NodeTransportRegistryProvider>
      </WorkbenchStoreContext.Provider>
    );

    const view = render(
      renderHost({ kind: 'session', nodeId: 'node-a', sessionId: 's-a1' }),
    );

    // Zero iframes anywhere in the DOM.
    expect(document.querySelectorAll('iframe').length).toBe(0);
    expect(registry.getActiveNode()).toBe('node-a');

    const slotA = view.getByTestId('retained-slot-node-a');
    expect(slotA.style.display).toBe('flex');
    expect(slotA.getAttribute('data-retained-slot-paused')).toBe('false');
    expect(view.getByTestId('mock-ws-node-a').getAttribute('data-editor-scope')).toBe('node:node-a');

    // Simulate user scrolling the chat pane on node-a before switching away.
    const paneA = view.getByTestId('pane-node-a');
    paneA.scrollTop = 420;

    // Switch to node-b -> node-a becomes hidden + paused (stays mounted).
    view.rerender(
      renderHost({ kind: 'session', nodeId: 'node-b', sessionId: 's-b1' }),
    );

    expect(document.querySelectorAll('iframe').length).toBe(0);
    expect(registry.getActiveNode()).toBe('node-b');
    expect(view.getByTestId('retained-slot-node-a').style.display).toBe('none');
    expect(view.getByTestId('retained-slot-node-a').getAttribute('data-retained-slot-paused')).toBe('true');
    expect(view.getByTestId('retained-slot-node-b').style.display).toBe('flex');

    const rendersBeforeBurstA = renderCounts.get('node-a') ?? 0;
    const rendersBeforeBurstB = renderCounts.get('node-b') ?? 0;

    // Emit 8 store activity mutations while node-a is paused in the background.
    act(() => {
      for (let i = 1; i <= 8; i += 1) {
        patchWorkbenchActivity(store, {
          [`node-b/s-b${i}`]: {
            key: `node-b/s-b${i}`,
            nodeId: 'node-b',
            sessionId: `s-b${i}`,
            state: 'running',
            lastActivity: 1000 + i,
          },
        });
      }
    });

    // Active slot (node-b) updated; paused background slot (node-a) had 0 re-renders!
    expect(renderCounts.get('node-b')).toBeGreaterThan(rendersBeforeBurstB);
    expect(renderCounts.get('node-a')).toBe(rendersBeforeBurstA);

    // Mutate paneA.scrollTop as if browser reset hidden container scroll, then switch back to node-a.
    paneA.scrollTop = 0;
    view.rerender(
      renderHost({ kind: 'session', nodeId: 'node-a', sessionId: 's-a1' }),
    );

    expect(registry.getActiveNode()).toBe('node-a');
    expect(view.getByTestId('retained-slot-node-a').style.display).toBe('flex');
    expect(view.getByTestId('retained-slot-node-a').getAttribute('data-retained-slot-paused')).toBe('false');
    // Scroll position restored and latest store activity caught up in one resume commit.
    expect(paneA.scrollTop).toBe(420);
    expect(observedActivityCounts.get('node-a')).toBe(8);
    // It shows that session already; only another one is asked for, whose scroll position is its own.
    expect(openedSessions.filter((e) => e.sessionId !== '__sub__')).toEqual([]);
    paneA.scrollTop = 0;
    view.rerender(renderHost({ kind: 'session', nodeId: 'node-b', sessionId: 's-b1' }));
    view.rerender(renderHost({ kind: 'session', nodeId: 'node-a', sessionId: 's-a2' }));
    expect(paneA.scrollTop).toBe(0);
    expect(openedSessions.some((e) => e.nodeId === 'node-a' && e.sessionId === 's-a2')).toBe(true);

    // Navigating to an Overview route hides the workspace host and clears active node.
    view.rerender(renderHost({ kind: 'overview', tab: 'activity' }));
    expect(registry.getActiveNode()).toBeNull();
    expect(view.getByTestId('retained-workspace-host').style.display).toBe('none');

    registry.dispose();
  });

  it('protects nodes with dirty editor tabs from LRU eviction until clean', () => {
    const store = createWorkbenchStore();
    const registry = createNodeTransportRegistry();
    const dirtyCallbacks = new Map<string, (dirty: boolean) => void>();
    const onNewSessionDispatched = vi.fn();

    const renderHost = (route: WorkbenchRoute) => (
      <WorkbenchStoreContext.Provider value={store}>
        <NodeTransportRegistryProvider registry={registry}>
          <RetainedWorkspaceHost
            route={route}
            portalPrincipal={null}
            isMobile={false}
            limits={{ softMax: 2, hardMax: 2 }}
            renderWorkspace={(props) => {
              if (props.onEditorDirtyStateChange) {
                dirtyCallbacks.set(props.nodeId, props.onEditorDirtyStateChange);
              }
              if (props.hostBridge.onNewSession) {
                props.hostBridge.onNewSession(onNewSessionDispatched);
              }
              return <div data-testid={`slot-body-${props.nodeId}`}>{props.nodeId}</div>;
            }}
          />
        </NodeTransportRegistryProvider>
      </WorkbenchStoreContext.Provider>
    );

    const view = render(renderHost({ kind: 'session', nodeId: 'n1', sessionId: 's1' }));
    // Mark n1 dirty (unsaved multi-tab editor buffer).
    act(() => {
      dirtyCallbacks.get('n1')?.(true);
    });

    view.rerender(renderHost({ kind: 'session', nodeId: 'n2', sessionId: 's2' }));
    view.rerender(renderHost({ kind: 'session', nodeId: 'n3', sessionId: 's3' }));

    // n1 is protected because it has dirty editor tabs -> n2 is evicted instead!
    expect(view.queryByTestId('retained-slot-n1')).not.toBeNull();
    expect(view.queryByTestId('retained-slot-n2')).toBeNull();
    expect(view.queryByTestId('retained-slot-n3')).not.toBeNull();

    // Opening another node while n1 is still dirty keeps n1 and evicts n3.
    view.rerender(renderHost({ kind: 'session', nodeId: 'n4', sessionId: 's4' }));
    expect(view.queryByTestId('retained-slot-n1')).not.toBeNull();
    expect(view.queryByTestId('retained-slot-n3')).toBeNull();
    expect(view.queryByTestId('retained-slot-n4')).not.toBeNull();

    // Once n1's dirty tabs are saved/closed, add n5 -> n1 can now be evicted.
    act(() => {
      dirtyCallbacks.get('n1')?.(false);
    });
    view.rerender(renderHost({ kind: 'session', nodeId: 'n5', sessionId: 's5' }));
    expect(view.queryByTestId('retained-slot-n1')).toBeNull();
    expect(view.queryByTestId('retained-slot-n4')).not.toBeNull();
    expect(view.queryByTestId('retained-slot-n5')).not.toBeNull();

    registry.dispose();
  });
});

/** The host with a workspace that only records what it is given and asked. */
function mountHost(props: Partial<RetainedWorkspaceHostProps> = {}, actions: Partial<WorkbenchActions> = {}) {
  const store = createWorkbenchStore({
    nodeIds: ['n1', 'n2'],
    nodesById: { n1: { id: 'n1', name: 'One', online: true }, n2: { id: 'n2', name: 'Two', online: true } },
  });
  const registry = createNodeTransportRegistry();
  const asked: unknown[][] = [];
  const workspaces = new Map<string, EmbeddedWorkspaceProps>();

  function Workspace(workspace: EmbeddedWorkspaceProps) {
    const { nodeId, hostBridge } = workspace;
    workspaces.set(nodeId, workspace);
    useEffect(() => {
      const stops = [
        hostBridge.onOpenSession?.((sessionId, delivery) => asked.push([nodeId, 'session', sessionId, delivery])),
        hostBridge.onNewSession?.((request) => asked.push([nodeId, 'new', request])),
        hostBridge.onOpenSettings?.((tab) => asked.push([nodeId, 'settings', tab])),
      ];
      return () => stops.forEach((stop) => stop?.());
    }, [hostBridge, nodeId]);
    return null;
  }

  const host = (route: WorkbenchRoute) => (
    <WorkbenchStoreContext.Provider value={store}>
      <WorkbenchActionsContext.Provider value={actions as WorkbenchActions}>
        <NodeTransportRegistryProvider registry={registry}>
          <RetainedWorkspaceHost
            portalPrincipal={null}
            isMobile={false}
            renderWorkspace={(workspace) => <Workspace {...workspace} />}
            {...props}
            route={route}
          />
        </NodeTransportRegistryProvider>
      </WorkbenchActionsContext.Provider>
    </WorkbenchStoreContext.Provider>
  );
  const view = render(host({ kind: 'overview', tab: 'activity' }));
  return {
    store,
    asked,
    workspaces,
    view,
    go: (route: WorkbenchRoute) => view.rerender(host(route)),
    /** The workspace of a machine went somewhere by itself. */
    moved: (nodeId: string, sessionId: string | null, draft?: { projectId: string; path: string; name: string }) => act(() => {
      workspaces.get(nodeId)!.onSessionNavigate!(nodeId, sessionId, { replace: false, ...(draft ? { draft } : {}) });
    }),
  };
}

const DRAFT: WorkbenchRoute = {
  kind: 'new-session', nodeId: 'n1', projectId: 'dir-7', directory: '/work/codey', name: 'codey', workbenchProjectId: 'p-0123456789abcdef',
};
const DRAFT_REQUEST = { projectId: 'dir-7', path: '/work/codey', name: 'codey', workbenchProjectId: 'p-0123456789abcdef' };

describe('What a retained workspace is asked to show', () => {
  it('starts a fresh draft with the ids of the route, on a new slot and on a mounted one', () => {
    const { go, asked, moved, workspaces } = mountHost();
    go(DRAFT);
    expect(asked).toEqual([['n1', 'new', DRAFT_REQUEST]]);
    expect(workspaces.get('n1')?.activeSessionId).toBeNull();

    go({ kind: 'session', nodeId: 'n1', sessionId: 's1' });
    moved('n1', 's1');
    go(DRAFT);
    expect(asked.slice(1)).toEqual([['n1', 'session', 's1', false], ['n1', 'new', DRAFT_REQUEST]]);

    // Back to the same draft after another machine: again a fresh one.
    go({ kind: 'session', nodeId: 'n2', sessionId: 's2' });
    go(DRAFT);
    expect(asked.slice(3)).toEqual([['n1', 'new', DRAFT_REQUEST]]);
  });

  it('keeps a request until the workspace listens', () => {
    let listen: ((listener: (sessionId: string) => void) => void) | undefined;
    const { go } = mountHost({
      renderWorkspace: ({ hostBridge }) => {
        listen = hostBridge.onOpenSession;
        return null;
      },
    });
    go({ kind: 'session', nodeId: 'n1', sessionId: 's1' });
    go({ kind: 'session', nodeId: 'n1', sessionId: 's2' });
    go({ kind: 'session', nodeId: 'n1', sessionId: 's3' });
    const heard: string[] = [];
    listen!((sessionId) => heard.push(sessionId));
    expect(heard).toEqual(['s3']);
  });

  it('says when the session is opened at a step of its pull request', () => {
    const { go, asked } = mountHost();
    go({ kind: 'session', nodeId: 'n1', sessionId: 's1' });
    requestWorkbenchDelivery({ sessionId: 's2', prUrl: 'https://pr/1', step: 'review' });
    go({ kind: 'session', nodeId: 'n1', sessionId: 's2' });
    clearWorkbenchDeliveryRequest();
    go({ kind: 'session', nodeId: 'n1', sessionId: 's3' });
    expect(asked).toEqual([['n1', 'session', 's2', true], ['n1', 'session', 's3', false]]);
  });

  it("shows a machine's whole workspace with its sidebar, where it was", () => {
    const onSessionNavigate = vi.fn();
    const { go, asked, moved, workspaces, store } = mountHost({ onSessionNavigate });
    go({ kind: 'session', nodeId: 'n1', sessionId: 's1' });
    expect(workspaces.get('n1')).toMatchObject({ showSidebar: false, isVisible: true });
    go({ kind: 'machine', nodeId: 'n1' });
    expect(workspaces.get('n1')).toMatchObject({ showSidebar: true, isVisible: true });
    expect(asked).toEqual([]);

    // Its sidebar opens sessions without the route; the store says which.
    moved('n1', 's9');
    expect(onSessionNavigate).not.toHaveBeenCalled();
    expect(store.getState().retainedSlots[0].sessionId).toBe('s9');

    go({ kind: 'session', nodeId: 'n1', sessionId: 's1' });
    expect(asked).toEqual([['n1', 'session', 's1', false]]);
    expect(workspaces.get('n1')?.showSidebar).toBe(false);
  });

  it('tells the shell where the workspace on screen went, and only that one', () => {
    const onSessionNavigate = vi.fn();
    const onBackgroundSession = vi.fn();
    const { go, moved } = mountHost({ onSessionNavigate, onBackgroundSession });
    go(DRAFT);
    // The draft page it was asked for is no news; another directory's is, and so is the session it becomes.
    moved('n1', null, { projectId: 'dir-7', path: '/work/codey', name: 'codey' });
    expect(onSessionNavigate).not.toHaveBeenCalled();
    const other = { projectId: 'dir-8', path: '/work/codey-tree', name: 'codey-tree' };
    moved('n1', null, other);
    expect(onSessionNavigate).toHaveBeenLastCalledWith('n1', null, { replace: false, draft: other });
    moved('n1', 's5');
    expect(onSessionNavigate).toHaveBeenLastCalledWith('n1', 's5', { replace: false });

    // The user left before the first message went through: the page stays, the session is still filed.
    onSessionNavigate.mockClear();
    go({ kind: 'session', nodeId: 'n2', sessionId: 's2' });
    go(DRAFT);
    moved('n1', null, { projectId: 'dir-7', path: '/work/codey', name: 'codey' });
    go({ kind: 'session', nodeId: 'n2', sessionId: 's2' });
    moved('n1', 's6');
    expect(onSessionNavigate).not.toHaveBeenCalled();
    expect(onBackgroundSession).toHaveBeenCalledTimes(1);
    expect(onBackgroundSession).toHaveBeenCalledWith('n1', 's6', 'p-0123456789abcdef');
  });

  it("opens a machine's settings from any page, in a hidden workspace when it has none", () => {
    const { asked, workspaces, view, go } = mountHost();
    act(() => openNodeSettings('n2', 'plugins'));
    expect(asked).toEqual([['n2', 'settings', 'plugins']]);
    expect(workspaces.get('n2')?.isVisible).toBe(false);
    expect(view.getByTestId('retained-slot-n2').hidden).toBe(true);

    go({ kind: 'session', nodeId: 'n2', sessionId: 's2' });
    expect(asked.slice(1)).toEqual([['n2', 'session', 's2', false]]);
    act(() => openNodeSettings('n2'));
    expect(asked.slice(2)).toEqual([['n2', 'settings', 'agents']]);
  });

  it('drops the workspace of a machine that left the account', () => {
    const { go, store, view } = mountHost();
    go({ kind: 'session', nodeId: 'n1', sessionId: 's1' });
    go({ kind: 'session', nodeId: 'n2', sessionId: 's2' });
    store.setState({ nodesLoaded: true, nodesById: { n2: { id: 'n2', name: 'Two', online: true } } });
    go({ kind: 'session', nodeId: 'n2', sessionId: 's3' });
    expect(view.queryByTestId('retained-slot-n1')).toBeNull();
    expect(view.queryByTestId('retained-slot-n2')).not.toBeNull();
  });

  it("opens the session of a clicked notification on the machine whose worker says so", () => {
    const worker = new EventTarget();
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: worker });
    const openSession = vi.fn();
    const { view } = mountHost({}, { openSession });
    const click = (scope: string, port: { postMessage: () => void }) => worker.dispatchEvent(Object.assign(new Event('message'), {
      data: { type: 'notification:navigate', sessionId: 's4', scope }, ports: [port],
    }));
    const answer = vi.fn();
    click('/cloudcli/unknown/', { postMessage: answer });
    expect(answer).not.toHaveBeenCalled();
    click('/cloudcli/n2/', { postMessage: answer });
    expect(answer).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenCalledWith('n2', 's4');
    view.unmount();
    Reflect.deleteProperty(navigator, 'serviceWorker');
  });
});

describe('SharedSessionInline', () => {
  it("shows the Portal's page of the grant in a frame and keeps it while another page is on screen", () => {
    const view = render(<SharedSessionInline grantId={null} />);
    expect(view.container.querySelector('iframe')).toBeNull();
    view.rerender(<SharedSessionInline grantId="g 1" />);
    const frame = view.getByTitle('共享会话') as HTMLIFrameElement;
    expect(frame.getAttribute('src')).toBe('/shared-sessions/g%201/');
    expect(frame.hidden).toBe(false);
    view.rerender(<SharedSessionInline grantId={null} />);
    expect(view.getByTitle('共享会话')).toBe(frame);
    expect(frame.hidden).toBe(true);
    view.rerender(<SharedSessionInline grantId="g2" />);
    expect(view.getByTitle('共享会话').getAttribute('src')).toBe('/shared-sessions/g2/');
  });
});
