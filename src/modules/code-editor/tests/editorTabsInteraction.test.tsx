import assert from 'node:assert/strict';

import { history, undo } from '@codemirror/commands';
import { foldState } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { test, vi } from 'vitest';

import type { Project } from '@/shared/types';
import type { EditorFileClient, EditorTabsController } from '@/modules/code-editor/types/editorTabs';
import { EDITOR_PERSISTED_FIELDS } from '@/modules/code-editor/utils/tabViewCache';

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: false, toggleDarkMode: () => undefined }),
}));

vi.mock('@uiw/react-codemirror', () => {
  function CodeMirrorStub({
    value,
    onChange,
  }: {
    value: string;
    onChange?: (value: string) => void;
  }) {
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

Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
  configurable: true,
  get: () => 1400,
});

globalThis.ResizeObserver = class {
  observe() {}

  unobserve() {}

  disconnect() {}
} as unknown as typeof ResizeObserver;

const project: Project = { projectId: 'p1', displayName: 'repo', fullPath: '/repo', path: '/repo' };

function createFileClient(files: Record<string, string>) {
  const saved: Array<{ path: string; content: string }> = [];
  const client: EditorFileClient = {
    readFile: vi.fn(async (_scope, filePath) => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ content: files[filePath] ?? '' }),
    }) as unknown as Response),
    saveFile: vi.fn(async (_scope, filePath, content) => {
      saved.push({ path: filePath, content });
      files[filePath] = content;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ success: true }),
      } as unknown as Response;
    }),
    readFileBlob: vi.fn(async () => new Response(new Blob(['bin']))),
  };
  return { client, saved };
}

function MultiTabHarness({
  fileClient,
  initialFiles,
  onController,
}: {
  fileClient: EditorFileClient;
  initialFiles: Array<{ path: string; preview?: boolean }>;
  onController?: (controller: EditorTabsController) => void;
}) {
  const controller = useEditorTabs({
    persistenceScopeKey: null,
    defaultProject: project,
    fileClient,
    storage: null,
  });

  useEffect(() => {
    onController?.(controller);
  }, [controller, onController]);

  const { openFile } = controller;
  useEffect(() => {
    for (const item of initialFiles) {
      openFile(item.path, { preview: item.preview });
    }
    // Initial mount only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openFile]);

  return (
    <div>
      <EditorSidebar
        controller={controller}
        isMobile={false}
        editorExpanded={false}
        editorWidth={640}
        hasManualWidth={false}
        resizeHandleRef={{ current: null }}
        onResizeStart={() => undefined}
        onToggleEditorExpand={() => undefined}
        projectPath="/repo"
      />
    </div>
  );
}

test('switching tabs preserves unsaved drafts, Alt+[/]/W/Shift+P shortcuts work, and Escape yields to .cm-search', async () => {
  const { client } = createFileClient({
    '/repo/a.ts': 'alpha',
    '/repo/b.ts': 'beta',
  });

  render(
    <MultiTabHarness
      fileClient={client}
      initialFiles={[{ path: '/repo/a.ts' }, { path: '/repo/b.ts' }]}
    />,
  );

  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  await waitFor(() => assert.equal(editor.value, 'beta'));

  // Edit b.ts, then switch to a.ts via Alt+[
  fireEvent.change(editor, { target: { value: 'beta edited' } });
  fireEvent.keyDown(editor, { key: '[', altKey: true });

  await waitFor(() => assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'alpha'));

  // Pin a.ts via Alt+Shift+P
  fireEvent.keyDown(screen.getByTestId('editor'), { key: 'P', code: 'KeyP', altKey: true, shiftKey: true });
  const tabs = screen.getAllByRole('tab');
  assert.equal(tabs[0].getAttribute('data-tab-pinned'), 'true');

  // Switch back to b.ts via Alt+] -> draft survived!
  fireEvent.keyDown(screen.getByTestId('editor'), { key: ']', altKey: true });
  await waitFor(() => assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'beta edited'));

  // Escape yields while a CodeMirror search panel (.cm-search) is open.
  const searchPanel = document.createElement('div');
  searchPanel.className = 'cm-search';
  document.body.appendChild(searchPanel);
  try {
    fireEvent.keyDown(document, { key: 'Escape' });
    assert.equal(screen.queryByRole('dialog') !== null, false);
  } finally {
    searchPanel.remove();
  }

  // Alt+W on dirty b.ts opens UnsavedChangesDialog; Save & Close persists and closes only b.ts.
  fireEvent.keyDown(screen.getByTestId('editor'), { key: 'w', altKey: true });
  const dialog = await screen.findByRole('dialog');
  assert.ok(dialog);
  fireEvent.click(screen.getByText('Save & Close'));

  await waitFor(() => assert.equal(screen.queryByRole('dialog') !== null, false));
  assert.equal(screen.getAllByRole('tab').length, 1);
  assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'alpha');
});

test('middle-click closes unpinned tab and does not close pinned tab; context menu and overflow menu work', async () => {
  const { client } = createFileClient({
    '/repo/a.ts': 'alpha',
    '/repo/b.ts': 'beta',
    '/repo/c.ts': 'gamma',
  });

  render(
    <MultiTabHarness
      fileClient={client}
      initialFiles={[{ path: '/repo/a.ts' }, { path: '/repo/b.ts' }, { path: '/repo/c.ts' }]}
    />,
  );

  await waitFor(() => assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'gamma'));
  assert.equal(screen.getAllByRole('tab').length, 3);

  // Right-click a.ts and Pin it via context menu.
  fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 100, clientY: 50 });
  const menu = await screen.findByRole('menu');
  assert.ok(menu.hasAttribute('data-escape-layer'));
  fireEvent.click(screen.getByRole('menuitem', { name: /Pin Tab/i }));
  assert.equal(screen.getAllByRole('tab')[0].getAttribute('data-tab-pinned'), 'true');

  // Middle-click on pinned a.ts does NOT close it.
  fireEvent(screen.getAllByRole('tab')[0], new MouseEvent('auxclick', { bubbles: true, button: 1 }));
  assert.equal(screen.getAllByRole('tab').length, 3);

  // Middle-click on unpinned b.ts closes it immediately.
  fireEvent(screen.getAllByRole('tab')[1], new MouseEvent('auxclick', { bubbles: true, button: 1 }));
  assert.equal(screen.getAllByRole('tab').length, 2);

  // Open overflow menu and click Close Saved (closes clean unpinned c.ts, keeps pinned a.ts).
  fireEvent.click(screen.getByLabelText('All open tabs'));
  await screen.findByRole('menu');
  fireEvent.click(screen.getByText('Close Saved'));

  assert.equal(screen.getAllByRole('tab').length, 1);
  assert.equal(screen.getAllByRole('tab')[0].getAttribute('data-tab-pinned'), 'true');
});

test('CodeMirror 6 state serialization preserves real historyField undo stack across tab switches', () => {
  const extensions = [history(), foldState];
  let state = EditorState.create({ doc: 'initial', extensions });
  state = state.update({ changes: { from: 7, insert: ' world' } }).state;
  assert.equal(state.doc.toString(), 'initial world');

  // Serialize with EDITOR_PERSISTED_FIELDS and restore into a brand new EditorState.
  const json = state.toJSON(EDITOR_PERSISTED_FIELDS);
  const restored = EditorState.fromJSON(json, { extensions }, EDITOR_PERSISTED_FIELDS);
  assert.equal(restored.doc.toString(), 'initial world');

  // Running CodeMirror's real undo command reverts back to 'initial'!
  let undoneState = restored;
  const didUndo = undo({
    state: restored,
    dispatch: (tr) => {
      undoneState = tr.state;
    },
  });
  assert.equal(didUndo, true);
  assert.equal(undoneState.doc.toString(), 'initial');
});

test('pointer drag reorder moves unpinned tabs after 5px threshold and promotes preview tabs', async () => {
  const { client } = createFileClient({
    '/repo/a.ts': 'a',
    '/repo/b.ts': 'b',
  });

  render(
    <MultiTabHarness
      fileClient={client}
      initialFiles={[{ path: '/repo/a.ts' }, { path: '/repo/b.ts', preview: true }]}
    />,
  );

  await waitFor(() => assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'b'));
  const [tabA, tabB] = screen.getAllByRole('tab');
  assert.equal(tabB.getAttribute('data-tab-preview'), 'true');

  vi.spyOn(tabA, 'getBoundingClientRect').mockReturnValue({
    left: 0, right: 100, width: 100, top: 0, bottom: 36, height: 36, x: 0, y: 0, toJSON: () => ({}),
  } as DOMRect);
  vi.spyOn(tabB, 'getBoundingClientRect').mockReturnValue({
    left: 100, right: 200, width: 100, top: 0, bottom: 36, height: 36, x: 100, y: 0, toJSON: () => ({}),
  } as DOMRect);

  // Drag tabB left of tabA's midpoint (clientX = 20)
  fireEvent(tabB, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 150, clientY: 18 }));
  fireEvent(window, new MouseEvent('pointermove', { bubbles: true, clientX: 20, clientY: 18 }));
  assert.ok(screen.getByTestId('tab-drop-indicator-left'));

  fireEvent(window, new MouseEvent('pointerup', { bubbles: true, clientX: 20, clientY: 18 }));

  const reordered = screen.getAllByRole('tab');
  assert.match(reordered[0].textContent ?? '', /b\.ts/);
  assert.equal(reordered[0].getAttribute('data-tab-preview'), 'false');
  assert.match(reordered[1].textContent ?? '', /a\.ts/);
});
