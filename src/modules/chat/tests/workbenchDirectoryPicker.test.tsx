import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import WorkbenchDirectoryPicker from '@/modules/chat/transcript/WorkbenchDirectoryPicker';
import {
  WORKBENCH_CHOOSE_DIRECTORY_MESSAGE,
  WORKBENCH_DIRECTORIES_MESSAGE,
} from '@/shared/codeyWorkbench';

/**
 * The Codey Workbench offers the directories a new session may start in, on
 * any of the user's machines; the new session page shows them as a card under
 * the model card and hands a pick back. In a test the page is its own parent.
 */

const DIRECTORIES = [
  { machine: 'alex-east-2', name: 'codey', path: '/home/alex/g/codey', worktree: '', available: true },
  { machine: 'alex-east-2', name: 'codey-ui', path: '/home/alex/g/codey/.claude/worktrees/ui', worktree: 'ui', available: true },
  { machine: 'alex-west-1', name: 'codey', path: '/home/alex/g/codey', worktree: '', available: false },
];

const offer = (data: Record<string, unknown>, origin = window.location.origin) => {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: WORKBENCH_DIRECTORIES_MESSAGE, ...data },
      origin,
      source: window,
    }));
  });
};

const isShown = (text: string) => screen.queryByText(text) !== null;

beforeEach(() => {
  // cmdk measures its list and scrolls the highlighted row into view; jsdom does neither.
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Element.prototype.scrollIntoView = () => undefined;
});

afterEach(() => {
  offer({ directories: null });
  vi.unstubAllGlobals();
});

test('the card appears once the Workbench offers several directories', () => {
  render(<WorkbenchDirectoryPicker />);
  assert.equal(screen.queryByRole('button'), null);

  offer({ directories: DIRECTORIES.slice(0, 1), selected: 0 });
  assert.equal(screen.queryByRole('button'), null, 'one directory leaves nothing to choose');

  offer({ directories: DIRECTORIES, selected: 1 });
  const card = screen.getByRole('button');
  assert.match(card.textContent ?? '', /alex-east-2·ui\/home\/alex\/g\/codey\/\.claude\/worktrees\/ui/);

  offer({ directories: null });
  assert.equal(screen.queryByRole('button'), null);
});

test('offers from another origin or with a bad selection are ignored', () => {
  render(<WorkbenchDirectoryPicker />);
  offer({ directories: DIRECTORIES, selected: 0 }, 'https://elsewhere.example');
  assert.equal(screen.queryByRole('button'), null);

  offer({ directories: DIRECTORIES, selected: 3 });
  assert.equal(screen.queryByRole('button'), null);
});

test('picking another directory hands it back to the Workbench', () => {
  const postMessage = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  render(<WorkbenchDirectoryPicker />);
  offer({ directories: DIRECTORIES, selected: 0 });

  fireEvent.click(screen.getByRole('button'));
  screen.getByText('Choose a directory');
  // Grouped by machine; the unreachable machine's directory is listed but not offered.
  assert.ok(isShown('alex-west-1'));
  const unavailable = screen.getByText('Unavailable').closest('[cmdk-item]');
  assert.equal(unavailable?.getAttribute('aria-disabled'), 'true');

  fireEvent.click(screen.getByText('ui'));
  assert.deepEqual(postMessage.mock.calls, [[
    { type: WORKBENCH_CHOOSE_DIRECTORY_MESSAGE, index: 1 },
    window.location.origin,
  ]]);
  assert.equal(isShown('Choose a directory'), false);
});

test('picking the current directory only closes the list', () => {
  const postMessage = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  render(<WorkbenchDirectoryPicker />);
  offer({ directories: DIRECTORIES, selected: 0 });

  fireEvent.click(screen.getByRole('button'));
  fireEvent.click(within(screen.getByRole('dialog')).getAllByText('codey')[0]);
  assert.equal(postMessage.mock.calls.length, 0);
  assert.equal(isShown('Choose a directory'), false);
});

test('a project whose machines only offer task folders picks machines without showing folder paths', () => {
  const postMessage = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  render(<WorkbenchDirectoryPicker />);
  offer({
    directories: [
      { machine: 'alex-east-2', name: '新任务', path: '/home/alex/checkout/tasks', worktree: '', available: true, task: true },
      { machine: 'alex-east-3', name: '新任务 codey-task-0002', path: '/home/alex/checkout/tasks/codey-task-0002', worktree: '', available: true, task: true },
    ],
    selected: 1,
  });
  const card = screen.getByRole('button');
  assert.match(card.textContent ?? '', /alex-east-3新任务 codey-task-0002/);
  assert.equal(card.textContent?.includes('/home/alex/checkout/tasks'), false, 'task card hides folder paths');

  fireEvent.click(card);
  screen.getByText('Choose a machine');
  const dialog = screen.getByRole('dialog');
  assert.equal(dialog.querySelectorAll('[cmdk-group-heading]').length, 0, 'one entry per machine needs no machine headings');
  assert.equal(dialog.textContent?.includes('/home/alex/checkout/tasks'), false, 'machine picker hides folder paths');
  fireEvent.click(within(dialog).getByText('alex-east-2'));
  assert.deepEqual(postMessage.mock.calls, [[
    { type: WORKBENCH_CHOOSE_DIRECTORY_MESSAGE, index: 0 },
    window.location.origin,
  ]]);
});

test('when both new tasks and existing folders are offered, the card first asks whether it is a new task', () => {
  const postMessage = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  const MIXED = [
    { machine: 'alex-east-2', name: '新任务 codey-task-0001', path: '/home/alex/checkout/tasks', worktree: '', available: true, task: true },
    { machine: 'alex-east-3', name: '新任务', path: '/home/alex/checkout/tasks', worktree: '', available: true, task: true },
    { machine: 'alex-east-2', name: 'checkout', path: '/home/alex/checkout', worktree: '', available: true, task: false },
    { machine: 'alex-east-2', name: 'harbor', path: '/home/alex/checkout/harbor', worktree: '', available: true, task: false },
    { machine: 'alex-east-3', name: 'harbor', path: '/home/alex/checkout/harbor', worktree: '', available: true, task: false },
  ];
  render(<WorkbenchDirectoryPicker />);
  offer({ directories: MIXED, selected: 0 });

  const newTaskPill = screen.getByRole('button', { name: 'New task' });
  const folderPill = screen.getByRole('button', { name: 'Existing folder' });
  assert.equal(newTaskPill.getAttribute('aria-pressed'), 'true');
  assert.equal(folderPill.getAttribute('aria-pressed'), 'false');

  // In new-task mode, clicking the machine row opens a pure machine list with no paths.
  const machineRow = screen.getByRole('button', { name: /alex-east-2/ });
  assert.equal(machineRow.textContent?.includes('/home/alex/checkout/tasks'), false);
  fireEvent.click(machineRow);
  screen.getByText('Choose a machine');
  let dialog = screen.getByRole('dialog');
  assert.equal(dialog.querySelectorAll('[cmdk-group-heading]').length, 0);
  assert.equal(dialog.textContent?.includes('/home/alex/checkout/tasks'), false);
  fireEvent.click(within(dialog).getByText('alex-east-3'));
  assert.deepEqual(postMessage.mock.calls.at(-1), [
    { type: WORKBENCH_CHOOSE_DIRECTORY_MESSAGE, index: 1 },
    window.location.origin,
  ]);

  // Switching to "Existing folder" directly opens the folder picker grouped by machine.
  fireEvent.click(folderPill);
  screen.getByText('Choose a directory');
  dialog = screen.getByRole('dialog');
  assert.equal(dialog.querySelectorAll('[cmdk-group-heading]').length, 2);
  fireEvent.click(within(dialog).getAllByText('harbor')[0]);
  assert.deepEqual(postMessage.mock.calls.at(-1), [
    { type: WORKBENCH_CHOOSE_DIRECTORY_MESSAGE, index: 3 },
    window.location.origin,
  ]);

  // Once a folder is selected, "Existing folder" is active and clicking "New task" opens the machine picker.
  offer({ directories: MIXED, selected: 3 });
  assert.equal(screen.getByRole('button', { name: 'New task' }).getAttribute('aria-pressed'), 'false');
  assert.equal(screen.getByRole('button', { name: 'Existing folder' }).getAttribute('aria-pressed'), 'true');
  const folderRow = screen.getByRole('button', { name: /alex-east-2.*harbor/ });
  assert.match(folderRow.textContent ?? '', /\/home\/alex\/checkout\/harbor/);

  fireEvent.click(screen.getByRole('button', { name: 'New task' }));
  screen.getByText('Choose a machine');
  dialog = screen.getByRole('dialog');
  assert.equal(dialog.textContent?.includes('/home/alex/checkout/tasks'), false);
  fireEvent.click(within(dialog).getByText('alex-east-2'));
  assert.deepEqual(postMessage.mock.calls.at(-1), [
    { type: WORKBENCH_CHOOSE_DIRECTORY_MESSAGE, index: 0 },
    window.location.origin,
  ]);
});

test('a single machine for new tasks hides the machine picker button and switches back in one click', () => {
  const postMessage = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  const SINGLE_TASK = [
    { machine: 'alex-east-2', name: '新任务 codey-task-0001', path: '/home/alex/checkout/tasks', worktree: '', available: true, task: true },
    { machine: 'alex-east-2', name: 'checkout', path: '/home/alex/checkout', worktree: '', available: true, task: false },
    { machine: 'alex-east-2', name: 'harbor', path: '/home/alex/checkout/harbor', worktree: '', available: true, task: false },
  ];
  render(<WorkbenchDirectoryPicker />);
  offer({ directories: SINGLE_TASK, selected: 0 });

  // Only the two mode pills are buttons; the single task machine is displayed statically.
  assert.equal(screen.getAllByRole('button').length, 2);
  assert.ok(isShown('alex-east-2'));

  // Clicking "Existing folder" opens the folder picker.
  fireEvent.click(screen.getByRole('button', { name: 'Existing folder' }));
  screen.getByText('Choose a directory');
  fireEvent.click(within(screen.getByRole('dialog')).getByText('harbor'));
  assert.deepEqual(postMessage.mock.calls.at(-1), [
    { type: WORKBENCH_CHOOSE_DIRECTORY_MESSAGE, index: 2 },
    window.location.origin,
  ]);

  // Once in folder mode, clicking "New task" picks the single available machine immediately without opening a dialog.
  offer({ directories: SINGLE_TASK, selected: 2 });
  fireEvent.click(screen.getByRole('button', { name: 'New task' }));
  assert.equal(screen.queryByRole('dialog'), null);
  assert.deepEqual(postMessage.mock.calls.at(-1), [
    { type: WORKBENCH_CHOOSE_DIRECTORY_MESSAGE, index: 0 },
    window.location.origin,
  ]);
});

test('a single existing folder switches to it in one click from new-task mode', () => {
  const postMessage = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  render(<WorkbenchDirectoryPicker />);
  offer({
    directories: [
      { machine: 'alex-east-2', name: '新任务', path: '/home/alex/checkout/tasks', worktree: '', available: true, task: true },
      { machine: 'alex-east-3', name: '新任务', path: '/home/alex/checkout/tasks', worktree: '', available: true, task: true },
      DIRECTORIES[0],
    ],
    selected: 0,
  });
  fireEvent.click(screen.getByRole('button', { name: 'Existing folder' }));
  assert.equal(screen.queryByRole('dialog'), null);
  assert.deepEqual(postMessage.mock.calls, [[
    { type: WORKBENCH_CHOOSE_DIRECTORY_MESSAGE, index: 2 },
    window.location.origin,
  ]]);
});
