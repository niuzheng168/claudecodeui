import assert from 'node:assert/strict';

import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import type { CodeEditorFile, Project } from '@/shared/types';

/**
 * Regression guard for #870: the editor closed on Escape, the header X, or a
 * click on another file and silently threw away whatever had been typed. A
 * dirty buffer now asks first; a clean one — including right after a save —
 * still closes without a word.
 */

const readFile = vi.fn(async () => ({ ok: true, json: async () => ({ content: 'hello' }) }));
const saveFile = vi.fn(async () => ({ ok: true, json: async () => ({ success: true }) }));

vi.mock('@/shared/api', () => ({
  api: { readFile, saveFile },
  readApiJson: async (response: { json: () => Promise<unknown> }) => response.json(),
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: false, toggleDarkMode: () => undefined }),
}));

// A textarea is enough of CodeMirror here: the guard only cares that typing
// reaches `onChange`.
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

const { default: CodeEditor } = await import('@/modules/code-editor/CodeEditor');
const { useEditorSidebar } = await import('@/modules/code-editor/hooks/useEditorSidebar');

afterEach(() => {
  window.localStorage.clear();
});

const file: CodeEditorFile = { name: 'a.txt', path: '/repo/a.txt', projectId: 'p1' };
const otherFile: CodeEditorFile = { name: 'b.txt', path: '/repo/b.txt', projectId: 'p1' };

const renderEditor = async (onUnsavedChangesChange?: (dirty: boolean) => void) => {
  const onClose = vi.fn();
  render(<CodeEditor file={file} onClose={onClose} onUnsavedChangesChange={onUnsavedChangesChange} />);
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  await waitFor(() => assert.equal(editor.value, 'hello'));
  return { onClose, editor };
};

const typeInto = (editor: HTMLTextAreaElement, value: string) => {
  fireEvent.change(editor, { target: { value } });
};

const pressEscape = () => {
  fireEvent.keyDown(document, { key: 'Escape' });
};

// Compared as a boolean rather than against the element: a failed
// `assert.equal(<jsdom node>, null)` inspects the whole node tree and takes the
// test runner down with it.
const isDirtyDotShown = () => screen.queryByLabelText('Unsaved changes') !== null;

test('Escape with unsaved edits asks first and stays open when declined', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { onClose, editor } = await renderEditor();

  typeInto(editor, 'hello edited');
  pressEscape();

  assert.equal(confirm.mock.calls.length, 1);
  assert.match(String(confirm.mock.calls[0][0]), /unsaved changes/i);
  assert.equal(onClose.mock.calls.length, 0);
  // The edit is still there to be saved.
  assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'hello edited');
});

test('Escape with unsaved edits closes once the user accepts', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  const { onClose, editor } = await renderEditor();

  typeInto(editor, 'hello edited');
  pressEscape();

  assert.equal(confirm.mock.calls.length, 1);
  assert.equal(onClose.mock.calls.length, 1);
});

test('Escape with a clean buffer closes without asking', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { onClose } = await renderEditor();

  pressEscape();

  assert.equal(confirm.mock.calls.length, 0);
  assert.equal(onClose.mock.calls.length, 1);
});

test('an Escape already handled elsewhere in the page is left alone', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  // Stands in for the chat aborting a run or a composer menu closing: they also
  // listen on the document and call preventDefault(). Registered before the
  // editor mounts and in the capture phase so it runs first, as they do.
  const handledElsewhere = (event: KeyboardEvent) => event.preventDefault();
  document.addEventListener('keydown', handledElsewhere, true);

  try {
    const { onClose, editor } = await renderEditor();
    typeInto(editor, 'hello edited');

    fireEvent.keyDown(document.body, { key: 'Escape' });

    assert.equal(confirm.mock.calls.length, 0);
    assert.equal(onClose.mock.calls.length, 0);

    // The next Escape nobody else claims still reaches the editor.
    document.removeEventListener('keydown', handledElsewhere, true);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    assert.equal(confirm.mock.calls.length, 1);
  } finally {
    document.removeEventListener('keydown', handledElsewhere, true);
  }
});

const openLayer = (attributes: Record<string, string>) => {
  const layer = document.createElement('div');
  Object.entries(attributes).forEach(([name, value]) => layer.setAttribute(name, value));
  document.body.appendChild(layer);
  return layer;
};

test('Escape that closes Settings over a dirty editor does not ask to discard it', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { onClose, editor } = await renderEditor();
  typeInto(editor, 'hello edited');

  // Shaped like Settings: a modal dialog closing on a window-level Escape that
  // it does not consume, opened from the editor's own gear so focus stays there.
  const settings = openLayer({ role: 'dialog', 'aria-modal': 'true' });
  const closeSettings = vi.fn(() => settings.remove());
  const closeSettingsOnEscape = (event: KeyboardEvent) => {
    if (event.key === 'Escape') closeSettings();
  };
  window.addEventListener('keydown', closeSettingsOnEscape);
  try {
    fireEvent.keyDown(editor, { key: 'Escape' });
  } finally {
    window.removeEventListener('keydown', closeSettingsOnEscape);
    settings.remove();
  }

  assert.equal(closeSettings.mock.calls.length, 1);
  assert.equal(confirm.mock.calls.length, 0);
  assert.equal(onClose.mock.calls.length, 0);

  // With Settings gone the next Escape is the editor's again.
  pressEscape();
  assert.equal(confirm.mock.calls.length, 1);
});

test('Escape is left to an open menu or marked escape layer', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { onClose, editor } = await renderEditor();
  typeInto(editor, 'hello edited');

  // The file tree's context menu and the shared ActionMenu close on Escape
  // without consuming it.
  const layers: Record<string, string>[] = [{ role: 'menu' }, { 'data-escape-layer': '' }];
  for (const attributes of layers) {
    const layer = openLayer(attributes);
    fireEvent.keyDown(layer, { key: 'Escape' });
    layer.remove();
  }

  assert.equal(confirm.mock.calls.length, 0);
  assert.equal(onClose.mock.calls.length, 0);
});

test('a CRLF file is not dirty just because CodeMirror reports LF', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  readFile.mockImplementationOnce(async () => ({ ok: true, json: async () => ({ content: 'first\r\nsecond' }) }));

  const onClose = vi.fn();
  render(<CodeEditor file={file} onClose={onClose} />);
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  // Like CodeMirror, a textarea reports the document with LF line endings.
  await waitFor(() => assert.equal(editor.value, 'first\nsecond'));
  assert.equal(isDirtyDotShown(), false);

  typeInto(editor, 'first\nsecond edited');
  assert.equal(isDirtyDotShown(), true);

  // Undone by hand: the buffer matches the file again, CRLF or not.
  typeInto(editor, 'first\nsecond');

  assert.equal(isDirtyDotShown(), false);
  pressEscape();
  assert.equal(confirm.mock.calls.length, 0);
  assert.equal(onClose.mock.calls.length, 1);
});

test('a save still in flight when another file opens leaves that file clean', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  let releaseSave: (() => void) | null = null;
  saveFile.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => { releaseSave = resolve; });
    return { ok: true, json: async () => ({ success: true }) };
  });
  readFile.mockImplementationOnce(async () => ({ ok: true, json: async () => ({ content: 'hello' }) }));
  readFile.mockImplementationOnce(async () => ({ ok: true, json: async () => ({ content: 'other file' }) }));

  const onClose = vi.fn();
  const { rerender } = render(<CodeEditor file={file} onClose={onClose} />);
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  await waitFor(() => assert.equal(editor.value, 'hello'));

  typeInto(editor, 'hello edited');
  fireEvent.keyDown(document, { key: 's', ctrlKey: true });
  await waitFor(() => assert.equal(saveFile.mock.calls.length, 1));

  // The user accepts the switch while the write is still on the wire.
  rerender(<CodeEditor file={otherFile} onClose={onClose} />);
  await waitFor(() => assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'other file'));

  await act(async () => {
    releaseSave?.();
  });
  // Back to the plain save title: neither the old file's baseline nor its
  // "saved" tick was allowed to land on the file that is open now.
  await waitFor(() => assert.ok(screen.getByTitle('actions.save')));

  assert.equal(isDirtyDotShown(), false);
  pressEscape();
  assert.equal(confirm.mock.calls.length, 0);
  assert.equal(onClose.mock.calls.length, 1);
});

// A macrotask boundary lets a released request's whole promise chain settle.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('a slow read of the previous file never replaces the one open now', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  let releaseFirstRead: (() => void) | null = null;
  readFile.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => { releaseFirstRead = resolve; });
    return { ok: true, json: async () => ({ content: 'hello' }) };
  });
  readFile.mockImplementationOnce(async () => ({ ok: true, json: async () => ({ content: 'other file' }) }));

  const onClose = vi.fn();
  const { rerender } = render(<CodeEditor file={file} onClose={onClose} />);
  rerender(<CodeEditor file={otherFile} onClose={onClose} />);
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  await waitFor(() => assert.equal(editor.value, 'other file'));
  typeInto(editor, 'other file edited');

  await act(async () => {
    releaseFirstRead?.();
    await settle();
  });

  assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'other file edited');
  assert.equal(isDirtyDotShown(), true);
  pressEscape();
  assert.equal(confirm.mock.calls.length, 1);
  assert.equal(onClose.mock.calls.length, 0);
});

test('a failed save of the previous file is not reported on the one open now', async () => {
  let failSave: ((error: Error) => void) | null = null;
  saveFile.mockImplementationOnce(async () => {
    await new Promise<void>((_resolve, reject) => { failSave = reject; });
    return { ok: true, json: async () => ({ success: true }) };
  });
  readFile.mockImplementationOnce(async () => ({ ok: true, json: async () => ({ content: 'hello' }) }));
  readFile.mockImplementationOnce(async () => ({ ok: true, json: async () => ({ content: 'other file' }) }));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);

  const onClose = vi.fn();
  const { rerender } = render(<CodeEditor file={file} onClose={onClose} />);
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  await waitFor(() => assert.equal(editor.value, 'hello'));
  typeInto(editor, 'hello edited');
  fireEvent.keyDown(document, { key: 's', ctrlKey: true });
  await waitFor(() => assert.equal(saveFile.mock.calls.length, 1));

  rerender(<CodeEditor file={otherFile} onClose={onClose} />);
  await waitFor(() => assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'other file'));
  await act(async () => {
    failSave?.(new Error('disk full'));
    await settle();
  });

  assert.equal(screen.queryByText('disk full') !== null, false);
  // The open file can be saved straight away rather than waiting on the old write.
  assert.equal(screen.getByTitle('actions.save').hasAttribute('disabled'), false);
});

test('the header close button is guarded the same way', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { onClose, editor } = await renderEditor();

  typeInto(editor, 'hello edited');
  // No i18n instance is initialised here, so labels without a default render as their key.
  fireEvent.click(screen.getByTitle('actions.close'));

  assert.equal(confirm.mock.calls.length, 1);
  assert.equal(onClose.mock.calls.length, 0);
});

test('a successful save clears the dirty state', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { onClose, editor } = await renderEditor();

  typeInto(editor, 'hello edited');
  fireEvent.keyDown(document, { key: 's', ctrlKey: true });
  await waitFor(() => assert.equal(saveFile.mock.calls.length, 1));
  // The dot in the header goes away once the write has landed.
  await waitFor(() => assert.equal(isDirtyDotShown(), false));

  pressEscape();

  assert.equal(confirm.mock.calls.length, 0);
  assert.equal(onClose.mock.calls.length, 1);
});

test('the header shows a dirty indicator only while there are unsaved edits', async () => {
  const { editor } = await renderEditor();
  assert.equal(isDirtyDotShown(), false);

  typeInto(editor, 'hello edited');
  assert.equal(isDirtyDotShown(), true);

  // Undoing the edit by hand makes the buffer match the disk again.
  typeInto(editor, 'hello');
  assert.equal(isDirtyDotShown(), false);
});

test('leaving the page is only intercepted while there are unsaved edits', async () => {
  const { editor } = await renderEditor();

  const askClean = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(askClean);
  assert.equal(askClean.defaultPrevented, false);

  typeInto(editor, 'hello edited');
  const askDirty = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(askDirty);
  assert.equal(askDirty.defaultPrevented, true);
});

test('dirtiness is reported upward and reset when the editor unmounts', async () => {
  const onUnsavedChangesChange = vi.fn();
  const onClose = vi.fn();
  const { unmount } = render(
    <CodeEditor file={file} onClose={onClose} onUnsavedChangesChange={onUnsavedChangesChange} />,
  );
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  await waitFor(() => assert.equal(editor.value, 'hello'));

  typeInto(editor, 'hello edited');
  assert.equal(onUnsavedChangesChange.mock.calls.at(-1)?.[0], true);

  unmount();
  assert.equal(onUnsavedChangesChange.mock.calls.at(-1)?.[0], false);
});

const project: Project = { projectId: 'p1', displayName: 'repo', fullPath: '/repo', path: '/repo' };

test('opening another file while dirty opens a second tab and preserves the dirty first tab without asking', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { result } = renderHook(() => useEditorSidebar({ selectedProject: project, isMobile: false, storage: null }));

  act(() => { result.current.handleFileOpen('/repo/a.txt'); });
  await waitFor(() => assert.equal(result.current.tabsController.getState().activeTab?.doc.loadStatus, 'loaded'));
  const tabAId = result.current.tabsController.getState().activeTabId!;

  act(() => { result.current.tabsController.updateTabContent(tabAId, 'hello edited'); });
  assert.equal(result.current.tabsController.getState().hasAnyDirtyTabs, true);

  let opened: boolean | null = null;
  act(() => { opened = result.current.handleFileOpen('/repo/b.txt'); });

  assert.equal(confirm.mock.calls.length, 0);
  assert.equal(opened, true);
  assert.equal(result.current.editingFile?.path, '/repo/b.txt');
  assert.equal(result.current.tabsController.getState().tabs.length, 2);
  const tabA = result.current.tabsController.getState().tabs.find((tab) => tab.id === tabAId);
  assert.equal(tabA?.doc.draftContent, 'hello edited');
  assert.equal(tabA?.doc.isDirty, true);
});

test('opening a same-named file on another root keeps both roots open as distinct tabs', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { result } = renderHook(() => useEditorSidebar({ selectedProject: project, isMobile: false, storage: null }));
  const rootA = { ...project, fileApiBasePath: '/cloudcli/a/' };
  const rootB = { ...project, fileApiBasePath: '/cloudcli/b/', fileRootLabel: 'B · repo · main' };

  act(() => { result.current.handleFileOpen('/repo/a.txt', null, null, rootA); });
  await waitFor(() => assert.equal(result.current.tabsController.getState().activeTab?.doc.loadStatus, 'loaded'));
  const tabAId = result.current.tabsController.getState().activeTabId!;
  act(() => { result.current.tabsController.updateTabContent(tabAId, 'root A draft'); });

  act(() => {
    assert.equal(result.current.handleFileOpen('/repo/a.txt', null, null, rootB), true);
  });
  assert.equal(confirm.mock.calls.length, 0);
  assert.equal(result.current.tabsController.getState().tabs.length, 2);
  assert.equal(result.current.editingFile?.fileApiBasePath, '/cloudcli/b/');
  assert.equal(result.current.editingFile?.fileRootLabel, 'B · repo · main');
  assert.equal(result.current.tabsController.getState().tabs.find((t) => t.id === tabAId)?.doc.draftContent, 'root A draft');

  // Chat's project has not changed; its next open still uses the original scope.
  act(() => { result.current.handleFileOpen('/repo/chat.txt'); });
  assert.equal(result.current.editingFile?.fileApiBasePath, undefined);
});

test('re-opening an already open dirty file reuses its tab and never asks', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { result } = renderHook(() => useEditorSidebar({ selectedProject: project, isMobile: false, storage: null }));

  act(() => { result.current.handleFileOpen('/repo/a.txt'); });
  await waitFor(() => assert.equal(result.current.tabsController.getState().activeTab?.doc.loadStatus, 'loaded'));
  const tabAId = result.current.tabsController.getState().activeTabId!;
  act(() => { result.current.tabsController.updateTabContent(tabAId, 'draft'); });

  act(() => { result.current.handleFileOpen('/repo/a.txt'); });
  assert.equal(confirm.mock.calls.length, 0);
  assert.equal(result.current.tabsController.getState().tabs.length, 1);
  assert.equal(result.current.tabsController.getState().activeTab?.doc.draftContent, 'draft');
});

test('re-opening a dirty diff tab with a new diff payload prompts via pendingClosePrompt', () => {
  const { result } = renderHook(() => useEditorSidebar({ selectedProject: project, isMobile: false, storage: null }));

  act(() => { result.current.handleFileOpen('/repo/a.txt', { old_string: 'a', new_string: 'b' }); });
  const diffTabId = result.current.tabsController.getState().activeTabId!;
  act(() => { result.current.tabsController.updateTabContent(diffTabId, 'b edited'); });
  act(() => { result.current.handleFileOpen('/repo/a.txt', { old_string: 'a', new_string: 'c' }); });

  assert.equal(result.current.tabsController.getState().pendingClosePrompt?.kind, 'replace-diff');
  assert.equal(result.current.editingFile?.diffInfo?.new_string, 'b');

  act(() => { result.current.tabsController.confirmDiscardAndClose(); });
  assert.equal(result.current.tabsController.getState().pendingClosePrompt, null);
  assert.equal(result.current.editingFile?.diffInfo?.new_string, 'c');
});

test('the same path in another project is a different file: the unsaved one stays open, and closing it asks first', async () => {
  // Nested projects list the same absolute paths.
  const nestedProject: Project = { projectId: 'p2', displayName: 'sub', fullPath: '/repo/sub', path: '/repo/sub' };
  const { result, rerender } = renderHook(
    ({ selectedProject }) => useEditorSidebar({ selectedProject, isMobile: false }),
    { initialProps: { selectedProject: project } },
  );
  const editor = result.current.tabsController;

  act(() => { result.current.handleFileOpen('/repo/sub/a.txt'); });
  await waitFor(() => assert.equal(editor.getState().activeTab?.doc.loadStatus, 'loaded'));
  const p1TabId = editor.getState().activeTabId!;
  act(() => { editor.updateTabContent(p1TabId, 'p1 draft'); });

  rerender({ selectedProject: nestedProject });
  assert.equal(editor.getState().activeTab?.doc.draftContent, 'p1 draft');
  act(() => { result.current.handleFileOpen('/repo/sub/a.txt'); });
  assert.equal(result.current.editingFile?.projectId, 'p2');
  assert.equal(editor.getState().tabs.length, 2);

  act(() => { editor.requestCloseAllTabs(); });
  assert.deepEqual(editor.getState().pendingClosePrompt?.dirtyTabs.map((tab) => tab.id), [p1TabId]);
  act(() => { editor.cancelPendingClose(); });
  assert.equal(editor.getState().tabs.find((tab) => tab.id === p1TabId)?.doc.draftContent, 'p1 draft');
});

test('a new session of a Portal project, or no project at all, leaves unsaved edits alone', async () => {
  const { result, rerender } = renderHook(
    ({ selectedProject }: { selectedProject: Project | null }) => useEditorSidebar({ selectedProject, isMobile: false }),
    { initialProps: { selectedProject: project as Project | null } },
  );
  const editor = result.current.tabsController;
  act(() => { result.current.handleFileOpen('/repo/a.txt'); });
  await waitFor(() => assert.equal(editor.getState().activeTab?.doc.loadStatus, 'loaded'));
  act(() => { editor.updateTabContent(editor.getState().activeTabId!, 'draft'); });

  rerender({ selectedProject: { ...project, workbenchProjectId: 'p-0123456789abcdef' } });
  rerender({ selectedProject: null });

  assert.equal(result.current.tabsController, editor);
  assert.equal(editor.getState().activeTab?.doc.draftContent, 'draft');
  assert.equal(editor.getState().hasAnyDirtyTabs, true);
});

test('open tabs are stored per machine, so another machine\'s page does not open them', async () => {
  const page = window as Window & { __CLOUDCLI_BASE_PATH__?: string };
  const newSession: Project = { ...project, workbenchProjectId: 'p-0123456789abcdef' };
  const openPage = (nodeId: string) => {
    page.__CLOUDCLI_BASE_PATH__ = `/cloudcli/${nodeId}/`;
    return renderHook(() => useEditorSidebar({ selectedProject: newSession, isMobile: false }));
  };
  try {
    const onA = openPage('node-a');
    act(() => { onA.result.current.handleFileOpen('/home/a/repo/x.md'); });
    onA.unmount();
    // The key the unified shell gives the same machine.
    assert.ok(window.localStorage.getItem('codey.editorTabs.v1:node:node-a'));

    const onB = openPage('node-b');
    assert.deepEqual(onB.result.current.tabsController.getState().tabs, []);
    onB.unmount();

    const backOnA = openPage('node-a');
    assert.equal(backOnA.result.current.editingFile?.path, '/home/a/repo/x.md');
  } finally {
    delete page.__CLOUDCLI_BASE_PATH__;
  }
});

test('editing, moving the cursor and scrolling do not render the workspace', async () => {
  let renders = 0;
  const { result } = renderHook(() => {
    renders += 1;
    return useEditorSidebar({ selectedProject: project, isMobile: false, storage: null });
  });
  act(() => { result.current.handleFileOpen('/repo/a.txt'); });
  const editor = result.current.tabsController;
  await waitFor(() => assert.equal(editor.getState().activeTab?.doc.loadStatus, 'loaded'));
  const tabId = editor.getState().activeTabId!;
  const { handleFileOpen, handleToggleEditorExpand } = result.current;
  // Turning dirty is reported once.
  act(() => { editor.updateTabContent(tabId, 'h'); });

  const before = renders;
  act(() => { editor.updateTabContent(tabId, 'he'); });
  act(() => { editor.recordTabCursorPos(tabId, { line: 1, col: 3, anchor: 2, head: 2 }); });
  act(() => { editor.recordTabScrollTop(tabId, 120); });
  assert.equal(renders, before);

  // Opening another file renders it, with the callbacks the memoised chat and file tree hold unchanged.
  act(() => { result.current.handleFileOpen('/repo/b.txt'); });
  assert.equal(result.current.tabsController, editor);
  assert.equal(result.current.handleFileOpen, handleFileOpen);
  assert.equal(result.current.handleToggleEditorExpand, handleToggleEditorExpand);
});
