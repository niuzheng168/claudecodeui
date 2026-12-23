import { act, renderHook } from '@testing-library/react';
import { createElement } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  normalizeOverviewTab,
  parseWorkbenchRoute,
  routesEqual,
  serializeWorkbenchRoute,
  useWorkbenchRoute,
} from '@/modules/workbench-shell/routing';
import {
  WorkbenchStoreContext,
  createWorkbenchStore,
} from '@/modules/workbench-shell/store';
import type { WorkbenchRoute } from '@/modules/workbench-shell/store';

describe('workbench-shell routing URL parsing & normalization', () => {
  it('defaults empty or unknown overview queries to activity tab', () => {
    expect(parseWorkbenchRoute('')).toEqual({ kind: 'overview', tab: 'activity' });
    expect(parseWorkbenchRoute('?')).toEqual({ kind: 'overview', tab: 'activity' });
    expect(parseWorkbenchRoute('?tab=sessions')).toEqual({ kind: 'overview', tab: 'activity' });
    expect(parseWorkbenchRoute('?tab=does-not-exist')).toEqual({ kind: 'overview', tab: 'activity' });
    expect(normalizeOverviewTab(undefined)).toBe('activity');
    expect(normalizeOverviewTab('sessions')).toBe('activity');
    expect(normalizeOverviewTab('unknown')).toBe('activity');
  });

  it('parses all overview tabs and enforces isAdmin guard for admin tab and legacy hash', () => {
    expect(parseWorkbenchRoute('?tab=usage')).toEqual({ kind: 'overview', tab: 'usage' });
    expect(parseWorkbenchRoute('?tab=settings')).toEqual({ kind: 'overview', tab: 'settings' });
    expect(parseWorkbenchRoute('?tab=security')).toEqual({ kind: 'overview', tab: 'security' });
    expect(parseWorkbenchRoute('?tab=admin', { isAdmin: true })).toEqual({
      kind: 'overview',
      tab: 'admin',
    });
    expect(parseWorkbenchRoute('?tab=admin', { isAdmin: false })).toEqual({
      kind: 'overview',
      tab: 'activity',
    });
    expect(parseWorkbenchRoute('', { isAdmin: true, hash: '#admin-section' })).toEqual({
      kind: 'overview',
      tab: 'admin',
    });
    expect(parseWorkbenchRoute('', { isAdmin: false, hash: '#admin-section' })).toEqual({
      kind: 'overview',
      tab: 'activity',
    });
  });

  it('parses project routes, with 全面贯彻 first and earlier tab names', () => {
    expect(parseWorkbenchRoute('?overview=proj-alpha')).toEqual({
      kind: 'project',
      projectId: 'proj-alpha',
      tab: 'delivery',
    });
    expect(parseWorkbenchRoute('?overview=proj-alpha&tab=automations')).toEqual({
      kind: 'project',
      projectId: 'proj-alpha',
      tab: 'automations',
    });
    expect(parseWorkbenchRoute('?overview=proj-alpha&tab=resources')).toEqual({
      kind: 'project',
      projectId: 'proj-alpha',
      tab: 'memory',
    });
    expect(parseWorkbenchRoute('?overview=proj-alpha&tab=tasks')).toEqual({
      kind: 'project',
      projectId: 'proj-alpha',
      tab: 'ado',
    });
    expect(parseWorkbenchRoute('?overview=proj-alpha&tab=bogus')).toEqual({
      kind: 'project',
      projectId: 'proj-alpha',
      tab: 'delivery',
    });
  });

  it('parses session, new-session, machine, ungrouped and shared-session routes', () => {
    expect(parseWorkbenchRoute('?node=gpu-1&session=s-42&project=proj-1')).toEqual({
      kind: 'session',
      nodeId: 'gpu-1',
      sessionId: 's-42',
    });

    expect(
      parseWorkbenchRoute('?node=gpu-1&newSession=p-node&workbenchProject=wp-1&directory=%2Frepo%2Fapp'),
    ).toEqual({
      kind: 'new-session',
      nodeId: 'gpu-1',
      projectId: 'p-node',
      workbenchProjectId: 'wp-1',
      directory: '/repo/app',
    });

    // A machine's own workspace, also for addresses that do not say where the session would run.
    for (const search of ['?node=gpu-1', '?node=gpu-1&newSession=1', '?node=gpu-1&newSession=p-node']) {
      expect(parseWorkbenchRoute(search)).toEqual({ kind: 'machine', nodeId: 'gpu-1' });
    }
    expect(parseWorkbenchRoute('?node=..%2Fevil&session=s-1')).toEqual({ kind: 'overview', tab: 'activity' });
    expect(parseWorkbenchRoute('?overview=none')).toEqual({ kind: 'ungrouped' });

    expect(parseWorkbenchRoute('?shared=grant-xyz&node=gpu-1&session=s-1')).toEqual({
      kind: 'shared-session',
      grantId: 'grant-xyz',
    });
  });
});

describe('workbench-shell route serialization & structural equality', () => {
  it('serializes routes cleanly while preserving non-route params like shell=react', () => {
    const base = 'https://codey.example.com/workbench?shell=react&tab=usage&period=week&nodes=n1';

    expect(serializeWorkbenchRoute({ kind: 'overview', tab: 'usage' }, base)).toBe(
      '/workbench?shell=react&period=week&nodes=n1&tab=usage',
    );
    expect(serializeWorkbenchRoute({ kind: 'overview', tab: 'activity' }, base)).toBe(
      '/workbench?shell=react',
    );
    expect(serializeWorkbenchRoute({ kind: 'overview', tab: 'settings' }, base)).toBe(
      '/workbench?shell=react&tab=settings',
    );
    expect(
      serializeWorkbenchRoute({ kind: 'project', projectId: 'proj-1', tab: 'delivery' }, base),
    ).toBe('/workbench?shell=react&overview=proj-1');
    expect(
      serializeWorkbenchRoute({ kind: 'project', projectId: 'proj-1', tab: 'automations' }, base),
    ).toBe('/workbench?shell=react&overview=proj-1&tab=automations');
    expect(
      serializeWorkbenchRoute({ kind: 'session', nodeId: 'n1', sessionId: 's9' }, base),
    ).toBe('/workbench?shell=react&node=n1&session=s9');
    expect(
      serializeWorkbenchRoute(
        {
          kind: 'new-session',
          nodeId: 'n1',
          projectId: 'p-node',
          workbenchProjectId: 'wp-2',
          directory: '/work/demo',
        },
        base,
      ),
    ).toBe('/workbench?shell=react&node=n1&newSession=p-node&workbenchProject=wp-2&directory=%2Fwork%2Fdemo');
    expect(
      serializeWorkbenchRoute({ kind: 'shared-session', grantId: 'g-1' }, base),
    ).toBe('/workbench?shell=react&shared=g-1');
    expect(serializeWorkbenchRoute({ kind: 'machine', nodeId: 'n1' }, base)).toBe('/workbench?shell=react&node=n1');
    expect(serializeWorkbenchRoute({ kind: 'ungrouped' }, base)).toBe('/workbench?shell=react&overview=none');
  });

  it('compares routes structurally with routesEqual', () => {
    const cases: Array<[WorkbenchRoute, WorkbenchRoute, boolean]> = [
      [{ kind: 'overview', tab: 'activity' }, { kind: 'overview', tab: 'activity' }, true],
      [{ kind: 'overview', tab: 'activity' }, { kind: 'overview', tab: 'usage' }, false],
      [
        { kind: 'project', projectId: 'p1', tab: 'automations' },
        { kind: 'project', projectId: 'p1', tab: 'automations' },
        true,
      ],
      [
        { kind: 'project', projectId: 'p1', tab: 'automations' },
        { kind: 'project', projectId: 'p1', tab: 'settings' },
        false,
      ],
      [
        { kind: 'session', nodeId: 'n1', sessionId: 's1' },
        { kind: 'session', nodeId: 'n1', sessionId: 's1' },
        true,
      ],
      [
        { kind: 'session', nodeId: 'n1', sessionId: 's1' },
        { kind: 'session', nodeId: 'n2', sessionId: 's1' },
        false,
      ],
      [
        { kind: 'new-session', nodeId: 'n1', projectId: 'p1', directory: '/a' },
        { kind: 'new-session', nodeId: 'n1', projectId: 'p1', directory: '/b' },
        false,
      ],
      [{ kind: 'machine', nodeId: 'n1' }, { kind: 'machine', nodeId: 'n1' }, true],
      [{ kind: 'shared-session', grantId: 'g1' }, { kind: 'shared-session', grantId: 'g2' }, false],
    ];
    for (const [left, right, expected] of cases) {
      expect(routesEqual(left, right)).toBe(expected);
    }
  });
});

describe('useWorkbenchRoute history synchronization', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/workbench?shell=react');
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/workbench');
  });

  it('hydrates initial route from window.location, pushes/replaces history, and responds to popstate', () => {
    window.history.replaceState({}, '', '/workbench?shell=react&overview=proj-init&tab=prs');
    const store = createWorkbenchStore();
    const pushSpy = vi.spyOn(window.history, 'pushState');
    const replaceSpy = vi.spyOn(window.history, 'replaceState');

    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(WorkbenchStoreContext.Provider, { value: store }, children);

    const { result } = renderHook(() => useWorkbenchRoute({ isAdmin: false }), { wrapper });

    expect(result.current.route).toEqual({
      kind: 'project',
      projectId: 'proj-init',
      tab: 'prs',
    });

    act(() => {
      result.current.navigate({ kind: 'session', nodeId: 'gpu-1', sessionId: 'sess-99' });
    });
    expect(result.current.route).toEqual({
      kind: 'session',
      nodeId: 'gpu-1',
      sessionId: 'sess-99',
    });
    expect(window.location.search).toBe('?shell=react&node=gpu-1&session=sess-99');
    expect(pushSpy).toHaveBeenCalledTimes(1);

    // Replace navigation uses history.replaceState.
    act(() => {
      result.current.navigate({ kind: 'overview', tab: 'usage' }, { replace: true });
    });
    expect(result.current.route).toEqual({ kind: 'overview', tab: 'usage' });
    expect(window.location.search).toBe('?shell=react&tab=usage');
    expect(replaceSpy).toHaveBeenCalledTimes(1);

    // Non-admin navigating to admin is safely downgraded to activity.
    act(() => {
      result.current.navigate({ kind: 'overview', tab: 'admin' });
    });
    expect(result.current.route).toEqual({ kind: 'overview', tab: 'activity' });

    // Simulate browser Back/Forward via popstate.
    act(() => {
      window.history.replaceState({}, '', '/workbench?shell=react&shared=grant-back');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(result.current.route).toEqual({ kind: 'shared-session', grantId: 'grant-back' });
  });
});
