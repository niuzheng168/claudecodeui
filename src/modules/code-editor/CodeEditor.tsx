import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { usePaletteOps } from '@/modules/command-palette';
import { useTheme } from '@/shared/context/ThemeContext';
import type { CodeEditorFile, CodeEditorGotoTarget } from '@/shared/types';
import { useCodeEditorDocument } from '@/modules/code-editor/hooks/useCodeEditorDocument';
import { useEditorKeyboardShortcuts } from '@/modules/code-editor/hooks/useEditorKeyboardShortcuts';
import CodeEditorView from '@/modules/code-editor/CodeEditorView';

type CodeEditorProps = {
  file: CodeEditorFile;
  onClose: () => void;
  // Reports whether the buffer differs from the file on disk, so the owner can
  // guard replacing this editor with another file the same way closing is.
  onUnsavedChangesChange?: (hasUnsavedChanges: boolean) => void;
  projectPath?: string;
  isSidebar?: boolean;
  isExpanded?: boolean;
  onToggleExpand?: (() => void) | null;
  onPopOut?: (() => void) | null;
};

/** Standalone single-file CodeMirror editor retained for backward compatibility and direct consumers. */
export default function CodeEditor({
  file,
  onClose,
  onUnsavedChangesChange,
  projectPath,
  isSidebar = false,
  isExpanded = false,
  onToggleExpand = null,
  onPopOut = null,
}: CodeEditorProps) {
  const { t } = useTranslation('codeEditor');
  const paletteOps = usePaletteOps();
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showDiff, setShowDiff] = useState(Boolean(file.diffInfo));
  const [markdownPreview, setMarkdownPreview] = useState(false);

  const { isDarkMode } = useTheme();

  const {
    content,
    setContent,
    loading,
    saving,
    saveSuccess,
    saveError,
    isBinary,
    previewKind,
    fileProjectId,
    hasUnsavedChanges,
    handleSave,
    handleDownload,
    handleDownloadOriginal,
  } = useCodeEditorDocument({
    file,
    projectPath,
  });

  // Every way of closing (Escape, the header X, the binary and media views)
  // goes through here: a dirty buffer asks first, a clean one closes at once.
  const requestClose = useCallback(() => {
    if (
      hasUnsavedChanges
      && !window.confirm(t('unsavedChanges.confirmClose', 'You have unsaved changes. Close this file and discard them?'))
    ) {
      return;
    }
    onClose();
  }, [hasUnsavedChanges, onClose, t]);

  // Cleared on unmount so a closed editor can never block the next open.
  useEffect(() => {
    onUnsavedChangesChange?.(hasUnsavedChanges);
    return () => onUnsavedChangesChange?.(false);
  }, [hasUnsavedChanges, onUnsavedChangesChange]);

  useEffect(() => {
    if (!hasUnsavedChanges) return undefined;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [hasUnsavedChanges]);

  const gotoTarget = useMemo<CodeEditorGotoTarget | null>(
    () => (file.line ? { line: file.line, col: file.col ?? null } : null),
    [file],
  );

  useEditorKeyboardShortcuts({
    onSave: handleSave,
    onClose: requestClose,
    dependency: content,
  });

  const handleToggleDiff = useCallback(() => setShowDiff((previous) => !previous), []);
  const handleToggleMarkdownPreview = useCallback(() => setMarkdownPreview((previous) => !previous), []);
  const handleToggleFullscreen = useCallback(() => setIsFullscreen((previous) => !previous), []);
  const handleOpenSettings = useCallback(() => paletteOps.openSettings('appearance'), [paletteOps]);

  return (
    <CodeEditorView
      file={file}
      content={content}
      onChange={setContent}
      loading={loading}
      saving={saving}
      saveSuccess={saveSuccess}
      saveError={saveError}
      isBinary={isBinary}
      previewKind={previewKind}
      fileProjectId={fileProjectId}
      hasUnsavedChanges={hasUnsavedChanges}
      showDiff={showDiff}
      onToggleDiff={handleToggleDiff}
      markdownPreview={markdownPreview}
      onToggleMarkdownPreview={handleToggleMarkdownPreview}
      gotoTarget={gotoTarget}
      isSidebar={isSidebar}
      isExpanded={isExpanded}
      isFullscreen={isFullscreen}
      onToggleFullscreen={handleToggleFullscreen}
      onToggleExpand={onToggleExpand}
      onPopOut={onPopOut}
      onSave={() => void handleSave()}
      onDownload={handleDownload}
      onDownloadOriginal={handleDownloadOriginal}
      onClose={requestClose}
      isDarkMode={isDarkMode}
      onOpenSettings={handleOpenSettings}
    />
  );
}
