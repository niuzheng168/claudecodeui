import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EmbeddedWorkspaceProps } from '@/modules/project-workspace';
import {
  WorkbenchStoreContext,
  createWorkbenchStore,
  patchWorkbenchActivity,
  useWorkbenchKey,
} from '@/modules/workbench-shell/store';
import type { WorkbenchRoute } from '@/modules/workbench-shell/store';
import {
  RetainedWorkspaceHost,
  evictRetainedSlots,
} from '@/modules/workbench-shell/workspace';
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
            status: 'running',
            lastActivityAt: 1000 + i,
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
      renderHost({ kind: 'session', nodeId: 'node-a', sessionId: 's-a2' }),
    );

    expect(registry.getActiveNode()).toBe('node-a');
    expect(view.getByTestId('retained-slot-node-a').style.display).toBe('flex');
    expect(view.getByTestId('retained-slot-node-a').getAttribute('data-retained-slot-paused')).toBe('false');
    // Scroll position restored and latest store activity caught up in one resume commit.
    expect(paneA.scrollTop).toBe(420);
    expect(observedActivityCounts.get('node-a')).toBe(8);
    // Switching sessions on the already-mounted slot also dispatched onOpenSession.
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
