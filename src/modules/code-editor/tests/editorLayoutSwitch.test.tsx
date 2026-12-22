import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { test, vi } from 'vitest';

import type { Project } from '@/shared/types';
import type { EditorTab } from '@/modules/code-editor/types/editorTabs';
import { savePersistedWorkspaceTabs } from '@/modules/code-editor/utils/tabPersistence';

/**
 * Regression guard for #870: `EditorSidebar` keeps a single editor shell slot
 * across docked, expanded, mobile, and popped-out modal layouts so switching
 * layouts never unmounts `CodeEditorSurface`, never re-reads disk, and never
 * drops unsaved edits or tabs.
 */

const readFile = vi.fn(async () => ({ ok: true, json: async () => ({ content: 'hello' }) }));
const saveFile = vi.fn(async () => ({ ok: true, json: async () => ({ success: true }) }));

vi.mock('@/shared/api', () => ({
  api: { readFile, saveFile, readFileBlob: vi.fn() },
  readApiJson: async (response: { json: () => Promise<unknown> }) => response.json(),
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: false, toggleDarkMode: () => undefined }),
}));

vi.mock('@uiw/react-codemirror', () => {
  function CodeMirrorStub({ value, onChange }: { value: string; onChange?: (value: string) => void }) {
    return (
      <textarea
        data-testid="editor"
        value={value}
        onChange={(event) => onChange?.(event.target.value)}
      />
    );
  }

  return { default: CodeMirrorStub };
});

const { default: EditorSidebar } = await import('@/modules/code-editor/EditorSidebar');
const { useEditorTabs } = await import('@/modules/code-editor/hooks/useEditorTabs');

const project: Project = { projectId: 'p1', displayName: 'repo', fullPath: '/repo', path: '/repo' };

// The width the sidebar's ResizeObserver/resize handler reads off the parent.
let containerWidth = 1400;

Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
  configurable: true,
  get: () => containerWidth,
});

globalThis.ResizeObserver = class {
  observe() {}

  unobserve() {}

  disconnect() {}
} as unknown as typeof ResizeObserver;

const onDirtyStateChange = vi.fn();

function SidebarHarness({ isMobile }: { isMobile: boolean }) {
  const controller = useEditorTabs({
    persistenceScopeKey: null,
    defaultProject: project,
    storage: null,
    onDirtyStateChange,
  });

  const { openFile } = controller;
  useEffect(() => {
    openFile('/repo/a.txt');
  }, [openFile]);

  return (
    <div>
      <EditorSidebar
        controller={controller}
        isMobile={isMobile}
        editorExpanded={false}
        editorWidth={600}
        hasManualWidth={false}
        resizeHandleRef={{ current: null }}
        onResizeStart={() => undefined}
        onToggleEditorExpand={() => undefined}
        projectPath="/repo"
      />
    </div>
  );
}

const renderSidebar = async (isMobile = false) => {
  readFile.mockClear();
  onDirtyStateChange.mockClear();
  containerWidth = 1400;
  const view = render(<SidebarHarness isMobile={isMobile} />);
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  await waitFor(() => assert.equal(editor.value, 'hello'));
  return { ...view, editor };
};

const typeInto = (editor: HTMLTextAreaElement, value: string) => {
  fireEvent.change(editor, { target: { value } });
};

/** The docked layout is the only one with a drag handle beside the editor. */
const isDocked = () => screen.queryByTitle('Drag to resize') !== null;

/** The floating layout is the modal one: a full-viewport overlay. */
const isFloating = (container: HTMLElement) => container.querySelector('.fixed.inset-0') !== null;

// Everything a layout switch must not destroy, in one assertion.
const assertBufferSurvived = () => {
  assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'hello edited');
  assert.ok(screen.getByLabelText('Unsaved changes'), 'the dirty dot is still shown');
  assert.equal(readFile.mock.calls.length, 1, 'the file was not re-read from disk');
  assert.equal(onDirtyStateChange.mock.calls.at(-1)?.[0], true);
};

test('the pop-out and dock-back buttons keep the unsaved buffer and the dirty dot', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { container, editor } = await renderSidebar();
  assert.ok(isDocked());

  typeInto(editor, 'hello edited');

  fireEvent.click(screen.getByTitle('Open in modal'));

  await waitFor(() => assert.ok(isFloating(container)));
  assert.equal(isDocked(), false);
  assertBufferSurvived();
  assert.equal(confirm.mock.calls.length, 0);
  assert.ok(screen.getByTitle('actions.fullscreen'));
  assert.ok(screen.getByTitle('actions.close'));

  // Dock back into the sidebar without losing edits.
  fireEvent.click(screen.getByTitle('Dock to sidebar'));
  await waitFor(() => assert.ok(isDocked()));
  assert.equal(isFloating(container), false);
  assertBufferSurvived();
});

test('a container too narrow to split pops the editor out without losing edits', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { container, editor } = await renderSidebar();

  typeInto(editor, 'hello edited');

  // Below MIN_LEFT_CONTENT_WIDTH + MIN_EDITOR_WIDTH the sidebar pops out by itself.
  containerWidth = 300;
  act(() => { window.dispatchEvent(new Event('resize')); });

  await waitFor(() => assert.ok(isFloating(container)));
  assertBufferSurvived();
  assert.equal(confirm.mock.calls.length, 0);
  assert.equal(screen.queryByTitle('Dock to sidebar'), null);

  // Widening again leaves the editor floating until user docks it back, and shows Dock Back.
  containerWidth = 1400;
  act(() => { window.dispatchEvent(new Event('resize')); });
  assertBufferSurvived();
  assert.ok(screen.getByTitle('Dock to sidebar'));
});

test('crossing the mobile breakpoint in both directions keeps the unsaved buffer', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { container, editor, rerender } = await renderSidebar();

  typeInto(editor, 'hello edited');

  // Window narrowed past 768px: the workspace reports mobile.
  rerender(<SidebarHarness isMobile />);
  await waitFor(() => assert.ok(isFloating(container)));
  assert.equal(isDocked(), false);
  assertBufferSurvived();

  // ...and widened back to desktop, which docks the editor again.
  rerender(<SidebarHarness isMobile={false} />);
  await waitFor(() => assert.ok(isDocked()));
  assert.equal(isFloating(container), false);
  assertBufferSurvived();
  assert.ok(screen.getByTitle('Open in modal'));

  assert.equal(confirm.mock.calls.length, 0);
});

test('an editor opened on mobile is floating from the start', async () => {
  const { container } = await renderSidebar(true);

  assert.ok(isFloating(container));
  assert.equal(isDocked(), false);
  assert.equal(screen.queryByTitle('Open in modal'), null);
});

/** A page load with a stored tab: nothing opens a file by itself. */
function RestoredHarness({ isMobile, storage }: { isMobile: boolean; storage: Storage }) {
  const [isExpanded, setIsExpanded] = useState(false);
  const controller = useEditorTabs({ persistenceScopeKey: 'node:a', defaultProject: project, storage });
  return (
    <div>
      <button type="button" onClick={() => controller.openFile('/repo/link.txt')}>open link</button>
      <EditorSidebar
        controller={controller}
        isMobile={isMobile}
        editorExpanded={isExpanded}
        editorWidth={600}
        hasManualWidth={false}
        resizeHandleRef={{ current: null }}
        onResizeStart={() => undefined}
        onToggleEditorExpand={() => setIsExpanded((previous) => !previous)}
        projectPath="/repo"
      />
      <output data-testid="expanded">{String(isExpanded)}</output>
    </div>
  );
}

const storedTabs = () => {
  window.localStorage.clear();
  savePersistedWorkspaceTabs('node:a', {
    tabs: [{
      id: 'x', file: { name: 'a.txt', path: '/repo/a.txt', projectId: 'p1' }, mode: 'file',
      isPinned: false, isPreview: false, markdownPreview: false, cursorPos: null, scrollTop: 0,
    } as unknown as EditorTab],
    activeTabId: 'x',
  }, window.localStorage);
  return window.localStorage;
};

const SHOW_EDITOR = /tabs\.showEditor|Open files/;

test('tabs restored on a phone stay behind the chat until asked for, and "back to chat" puts them away again', async () => {
  containerWidth = 390;
  const { container } = render(<RestoredHarness isMobile storage={storedTabs()} />);
  assert.equal(isFloating(container), false);

  const show = screen.getByRole('button', { name: SHOW_EDITOR });
  assert.match(show.textContent ?? '', /1/);
  fireEvent.click(show);
  assert.ok(isFloating(container));
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  typeInto(editor, 'hello edited');

  fireEvent.click(screen.getByRole('button', { name: 'Back to chat' }));
  assert.equal(isFloating(container), false);
  // Escape belongs to the chat now, not to the editor out of sight.
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(screen.queryByRole('dialog') !== null, false);

  fireEvent.click(screen.getByRole('button', { name: SHOW_EDITOR }));
  assert.ok(isFloating(container));
  assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'hello edited');
});

test('opening a file on a phone shows the editor again', async () => {
  containerWidth = 390;
  const { container } = render(<RestoredHarness isMobile storage={storedTabs()} />);
  assert.equal(isFloating(container), false);
  fireEvent.click(screen.getByText('open link'));
  assert.ok(isFloating(container));
  await waitFor(() => assert.equal(screen.getAllByRole('tab').length, 2));
});

test('restored tabs dock where there is room, and do not pop up over the chat where there is not', async () => {
  containerWidth = 1400;
  const wide = render(<RestoredHarness isMobile={false} storage={storedTabs()} />);
  assert.ok(isDocked());
  wide.unmount();

  containerWidth = 300;
  const { container } = render(<RestoredHarness isMobile={false} storage={storedTabs()} />);
  assert.equal(isDocked(), false);
  assert.equal(isFloating(container), false);
  assert.ok(screen.getByRole('button', { name: SHOW_EDITOR }));
});

test('"back to chat" from a popped-out editor leaves the expanded layout, which hides the chat', async () => {
  containerWidth = 1400;
  const { container } = render(<RestoredHarness isMobile={false} storage={storedTabs()} />);
  await screen.findByTestId('editor');
  fireEvent.click(screen.getByTitle('Expand editor to full width'));
  assert.equal(screen.getByTestId('expanded').textContent, 'true');
  fireEvent.click(screen.getByTitle('Open in modal'));
  assert.ok(isFloating(container));
  fireEvent.click(screen.getByRole('button', { name: 'Back to chat' }));
  assert.equal(isFloating(container), false);
  assert.equal(screen.getByTestId('expanded').textContent, 'false');
});

test('a file changed on disk under unsaved edits offers both versions', async () => {
  containerWidth = 1400;
  render(<RestoredHarness isMobile={false} storage={storedTabs()} />);
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  typeInto(editor, 'hello edited');
  saveFile.mockClear();
  readFile.mockResolvedValue({ ok: true, json: async () => ({ content: 'by the agent' }) });
  try {
    fireEvent.keyDown(document, { key: 's', ctrlKey: true });
    await screen.findByRole('alert');
    assert.equal(saveFile.mock.calls.length, 0);
    assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'hello edited');

    fireEvent.click(screen.getByText('Load the version on disk'));
    // Only discarding is offered: saving is what was just refused.
    assert.equal(screen.queryByText('Save & Close') !== null, false);
    fireEvent.click(await screen.findByText('Discard'));
    await waitFor(() => assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'by the agent'));
  } finally {
    readFile.mockImplementation(async () => ({ ok: true, json: async () => ({ content: 'hello' }) }));
  }
});

test('a workspace taken off screen and shown again keeps its editor docked', async () => {
  const { container } = await renderSidebar();
  for (const width of [0, 1400]) {
    containerWidth = width;
    act(() => { window.dispatchEvent(new Event('resize')); });
  }
  assert.ok(isDocked());
  assert.equal(isFloating(container), false);
});
