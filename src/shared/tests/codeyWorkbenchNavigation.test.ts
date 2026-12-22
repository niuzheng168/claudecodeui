import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { test } from 'vitest';

import {
  clearWorkbenchDeliveryRequest,
  markWorkbenchFrame,
  onWorkbenchNewSession,
  onWorkbenchOpenSession,
  useWorkbenchDeliveryRequest,
  useWorkbenchPageReady,
  WORKBENCH_NEW_SESSION_MESSAGE,
  WORKBENCH_OPEN_SESSION_MESSAGE,
  type WorkbenchNewSession,
} from '@/shared/codeyWorkbench';

/**
 * The Codey Workbench switches an open frame to another session of its machine,
 * or to the new session page of one of its projects, instead of loading the app
 * again. In a test the page is its own parent.
 */

type Sender = { origin?: string; source?: MessageEventSource | null };

const post = (data: Record<string, unknown>, { origin = window.location.origin, source = window }: Sender = {}) => {
  window.dispatchEvent(new MessageEvent('message', { data, origin, source }));
};

const ask = (data: Record<string, unknown>, sender?: Sender) => post({ type: WORKBENCH_OPEN_SESSION_MESSAGE, ...data }, sender);

const askNewSession = (data: Record<string, unknown>, sender?: Sender) => post({ type: WORKBENCH_NEW_SESSION_MESSAGE, ...data }, sender);

const MARKS = ['data-codey-workbench-directories', 'data-codey-workbench-navigation', 'data-codey-workbench-new-session', 'data-codey-workbench-files'];

test('the entry marks a page in a frame with what it can do, and a page of its own not at all', () => {
  const marked = () => MARKS.filter((mark) => document.documentElement.hasAttribute(mark));
  // jsdom's page is its own parent.
  markWorkbenchFrame();
  assert.deepEqual(marked(), []);
  const parent = Object.getOwnPropertyDescriptor(window, 'parent');
  Object.defineProperty(window, 'parent', { value: {}, configurable: true });
  try {
    markWorkbenchFrame();
    assert.deepEqual(marked(), MARKS);
  } finally {
    if (parent) Object.defineProperty(window, 'parent', parent);
    MARKS.forEach((mark) => document.documentElement.removeAttribute(mark));
  }
});

test('the page passes on each session the Workbench asks for', () => {
  const opened: string[] = [];
  const stop = onWorkbenchOpenSession((sessionId) => opened.push(sessionId));
  ask({ sessionId: 'session-1' });
  ask({ sessionId: '' });
  ask({ sessionId: 42 });
  stop();
  ask({ sessionId: 'after-unsubscribe' });
  assert.deepEqual(opened, ['session-1']);
});

test('a session can be asked for at a step of its delivery map, until the map shows it or another is asked for', () => {
  const opened: Array<[string, boolean]> = [];
  const stop = onWorkbenchOpenSession((sessionId, delivery) => opened.push([sessionId, delivery]));
  const { result, unmount } = renderHook(() => useWorkbenchDeliveryRequest());
  const step = { prUrl: 'https://github.com/acme/codey/pull/42', step: 'checks' };
  act(() => ask({ sessionId: 'session-1', delivery: step }));
  assert.deepEqual(result.current, { sessionId: 'session-1', ...step });
  act(() => clearWorkbenchDeliveryRequest());
  assert.equal(result.current, null);
  act(() => ask({ sessionId: 'session-1', delivery: step }));
  act(() => ask({ sessionId: 'session-2' }));
  assert.equal(result.current, null, 'a plain request for a session drops the step');
  act(() => ask({ sessionId: 'session-3', delivery: { prUrl: 42, step: 'checks' } }));
  assert.equal(result.current, null);
  assert.deepEqual(opened, [['session-1', true], ['session-1', true], ['session-2', false], ['session-3', false]]);
  unmount();
  stop();
});

test('inside a frame, the page is marked ready while a drawn workspace is mounted', () => {
  const parent = Object.getOwnPropertyDescriptor(window, 'parent');
  Object.defineProperty(window, 'parent', { value: {}, configurable: true });
  try {
    const ready = () => document.documentElement.hasAttribute('data-codey-workbench-ready');
    assert.equal(ready(), false);
    const first = renderHook(() => useWorkbenchPageReady());
    const second = renderHook(() => useWorkbenchPageReady());
    assert.equal(ready(), true);
    first.unmount();
    assert.equal(ready(), true, 'another workspace view is still drawn');
    second.unmount();
    assert.equal(ready(), false);
  } finally {
    if (parent) Object.defineProperty(window, 'parent', parent);
  }
});

test('only the embedding page on this origin can switch the session', () => {
  const opened: string[] = [];
  const stop = onWorkbenchOpenSession((sessionId) => opened.push(sessionId));
  ask({ sessionId: 'foreign-origin' }, { origin: 'https://example.invalid' });
  ask({ sessionId: 'other-window' }, { source: null });
  stop();
  assert.deepEqual(opened, []);
});

test('the page passes on each project the Workbench asks to start a new session in', () => {
  const requested: WorkbenchNewSession[] = [];
  const stop = onWorkbenchNewSession((request) => requested.push(request));
  askNewSession({ projectId: 'project-1', path: '/repo/one', name: 'one' });
  askNewSession({ projectId: 'project-2' });
  askNewSession({ projectId: '' });
  askNewSession({ projectId: 7, path: '/repo/seven' });
  askNewSession({ projectId: 'foreign-origin' }, { origin: 'https://example.invalid' });
  askNewSession({ projectId: 'other-window' }, { source: null });
  stop();
  askNewSession({ projectId: 'after-unsubscribe' });
  assert.deepEqual(requested, [
    { projectId: 'project-1', path: '/repo/one', name: 'one' },
    { projectId: 'project-2', path: '', name: '' },
  ]);
});
