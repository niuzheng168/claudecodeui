import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { test, vi } from 'vitest';

import type { Project } from '@/shared/types';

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
