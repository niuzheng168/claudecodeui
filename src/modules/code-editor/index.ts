export { default as EditorSidebar } from '@/modules/code-editor/EditorSidebar';
export { default as CodeEditor } from '@/modules/code-editor/CodeEditor';
export { useEditorTabs } from '@/modules/code-editor/hooks/useEditorTabs';
export { useEditorSidebar } from '@/modules/code-editor/hooks/useEditorSidebar';
export { buildEditorTabId, normalizeRootKey, normalizeTabPath } from '@/modules/code-editor/utils/tabIdentity';
export { default as MarkdownPreview } from '@/modules/code-editor/markdown/MarkdownPreview';
export { default as MermaidDiagram } from '@/modules/code-editor/markdown/MermaidDiagram';

export type {
  EditorCursorPosition,
  EditorFileClient,
  EditorFileScope,
  EditorOpenFileOptions,
  EditorSidebarProps,
  EditorTab,
  EditorTabDocumentState,
  EditorTabId,
  EditorTabMode,
  EditorTabsController,
  EditorTabsState,
  PendingClosePrompt,
  TabViewSnapshot,
  UseEditorTabsOptions,
} from '@/modules/code-editor/types/editorTabs';
