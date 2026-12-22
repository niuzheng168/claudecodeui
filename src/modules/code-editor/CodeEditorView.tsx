import { EditorView } from '@codemirror/view';
import { unifiedMergeView } from '@codemirror/merge';
import type { Extension } from '@codemirror/state';
import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import type { CodeEditorFile, CodeEditorGotoTarget, PreviewKind } from '@/shared/types';
import type {
  EditorCursorPosition,
  EditorFileClient,
  TabViewSnapshot,
} from '@/modules/code-editor/types/editorTabs';
import { useCodeEditorSettings } from '@/modules/code-editor/hooks/useCodeEditorSettings';
import {
  createLineHighlightExtension,
  createMinimapExtension,
  createScrollToFirstChunkExtension,
  getLanguageExtensions,
} from '@/modules/code-editor/utils/editorExtensions';
import { getEditorStyles } from '@/modules/code-editor/utils/editorStyles';
import { createEditorToolbarPanelExtension } from '@/modules/code-editor/utils/editorToolbarPanel';
import CodeEditorBinaryFile from '@/modules/code-editor/CodeEditorBinaryFile';
import CodeEditorFooter from '@/modules/code-editor/CodeEditorFooter';
import CodeEditorHeader from '@/modules/code-editor/CodeEditorHeader';
import CodeEditorLoadingState from '@/modules/code-editor/CodeEditorLoadingState';
import CodeEditorMediaPreview from '@/modules/code-editor/CodeEditorMediaPreview';
import CodeEditorSurface from '@/modules/code-editor/CodeEditorSurface';

export type CodeEditorViewProps = {
  file: CodeEditorFile;
  content: string;
  onChange: (value: string) => void;
  loading: boolean;
  saving: boolean;
  saveSuccess: boolean;
  saveError: string | null;
  isBinary: boolean;
  previewKind: PreviewKind | null;
  fileProjectId?: string;
  hasUnsavedChanges: boolean;
  deletedOnDisk?: boolean;
  /** The file on disk is newer than the unsaved edits' base; shown with a way to overwrite it or to load it. */
  changedOnDisk?: boolean;
  onOverwrite?: () => void;
  onLoadFromDisk?: () => void;
  showDiff: boolean;
  onToggleDiff: () => void;
  markdownPreview: boolean;
  onToggleMarkdownPreview: () => void;
  gotoTarget: CodeEditorGotoTarget | null;
  cursorPos?: { line: number; col: number } | null;
  docRevision?: number;
  restoredSnapshot?: TabViewSnapshot | null;
  restoredScrollTop?: number;
  onRegisterViewCapture?: (capture: (() => TabViewSnapshot | null) | null) => void;
  onScrollTopChange?: (scrollTop: number) => void;
  onCursorChange?: (cursorPos: EditorCursorPosition) => void;
  /** Key passed to CodeEditorSurface so switching tabs cleanly mounts/restores CM6 state. */
  surfaceKey?: string;
  isSidebar: boolean;
  isExpanded: boolean;
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
  onToggleExpand?: (() => void) | null;
  onPopOut?: (() => void) | null;
  onSave: () => void;
  onDownload: () => void;
  onDownloadOriginal: () => Promise<void>;
  onClose: () => void;
  onEditSourceFile?: () => void;
  embeddedInTabShell?: boolean;
  fileClient?: EditorFileClient;
  isDarkMode: boolean;
  onOpenSettings: () => void;
};

/**
 * Stateless presentation shell shared by multi-tab `EditorSidebar` and
 * standalone single-file `CodeEditor`.
 */
export default function CodeEditorView({
  file,
  content,
  onChange,
  loading,
  saving,
  saveSuccess,
  saveError,
  isBinary,
  previewKind,
  fileProjectId,
  hasUnsavedChanges,
  deletedOnDisk = false,
  changedOnDisk = false,
  onOverwrite,
  onLoadFromDisk,
  showDiff,
  onToggleDiff,
  markdownPreview,
  onToggleMarkdownPreview,
  gotoTarget,
  cursorPos = null,
  docRevision = 0,
  restoredSnapshot = null,
  restoredScrollTop = 0,
  onRegisterViewCapture,
  onScrollTopChange,
  onCursorChange,
  surfaceKey,
  isSidebar,
  isExpanded,
  isFullscreen,
  onToggleFullscreen,
  onToggleExpand = null,
  onPopOut = null,
  onSave,
  onDownload,
  onDownloadOriginal,
  onClose,
  onEditSourceFile,
  embeddedInTabShell = false,
  fileClient,
  isDarkMode,
  onOpenSettings,
}: CodeEditorViewProps) {
  const { t } = useTranslation('codeEditor');

  const {
    wordWrap,
    minimapEnabled,
    showLineNumbers,
    fontSize,
  } = useCodeEditorSettings();

  const isMarkdownFile = useMemo(() => {
    const extension = file.name.split('.').pop()?.toLowerCase();
    return extension === 'md' || extension === 'markdown';
  }, [file.name]);

  const isHtmlPreviewFile = useMemo(() => {
    const extension = file.name.split('.').pop()?.toLowerCase();
    return extension === 'html' || extension === 'htm';
  }, [file.name]);

  const openHtmlPreview = useCallback(() => {
    const previewWindow = window.open('', '_blank');
    if (!previewWindow) return;

    previewWindow.opener = null;
    previewWindow.document.title = file.name;
    previewWindow.document.body.style.margin = '0';

    const iframe = previewWindow.document.createElement('iframe');
    iframe.title = file.name;
    iframe.sandbox.add('allow-forms', 'allow-modals', 'allow-popups', 'allow-scripts');
    iframe.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;background:white';
    iframe.srcdoc = content;

    previewWindow.document.body.appendChild(iframe);
  }, [content, file.name]);

  const minimapExtension = useMemo(
    () => createMinimapExtension({ file, showDiff, minimapEnabled, isDarkMode }),
    [file, isDarkMode, minimapEnabled, showDiff],
  );

  const scrollToFirstChunkExtension = useMemo(
    () => createScrollToFirstChunkExtension({ file, showDiff }),
    [file, showDiff],
  );

  const lineHighlightExtension = useMemo(() => createLineHighlightExtension(), []);

  const toolbarPanelExtension = useMemo(
    () => createEditorToolbarPanelExtension({
      file,
      showDiff,
      isSidebar,
      isExpanded,
      embeddedInTabShell,
      onToggleDiff,
      onPopOut,
      onToggleExpand,
      labels: {
        changes: t('toolbar.changes'),
        previousChange: t('toolbar.previousChange'),
        nextChange: t('toolbar.nextChange'),
        hideDiff: t('toolbar.hideDiff'),
        showDiff: t('toolbar.showDiff'),
        collapse: t('toolbar.collapse'),
        expand: t('toolbar.expand'),
      },
    }),
    [embeddedInTabShell, file, isExpanded, isSidebar, onPopOut, onToggleDiff, onToggleExpand, showDiff, t],
  );

  const extensions = useMemo(() => {
    const allExtensions: Extension[] = [
      ...getLanguageExtensions(file.name),
      ...lineHighlightExtension,
      ...toolbarPanelExtension,
    ];

    if (file.diffInfo && showDiff && file.diffInfo.old_string !== undefined) {
      allExtensions.push(
        unifiedMergeView({
          original: file.diffInfo.old_string,
          mergeControls: false,
          highlightChanges: true,
          syntaxHighlightDeletions: false,
          gutter: true,
        }),
      );
      allExtensions.push(...minimapExtension);
      allExtensions.push(...scrollToFirstChunkExtension);
    }

    if (wordWrap) {
      allExtensions.push(EditorView.lineWrapping);
    }

    return allExtensions;
  }, [
    file.diffInfo,
    file.name,
    lineHighlightExtension,
    minimapExtension,
    scrollToFirstChunkExtension,
    showDiff,
    toolbarPanelExtension,
    wordWrap,
  ]);

  if (loading) {
    return (
      <CodeEditorLoadingState
        isDarkMode={isDarkMode}
        isSidebar={isSidebar}
        embeddedInTabShell={embeddedInTabShell}
        loadingText={t('loading', { fileName: file.name })}
      />
    );
  }

  if (previewKind) {
    return (
      <CodeEditorMediaPreview
        key={`${file.nodeId ?? ''}:${file.fileApiBasePath ?? ''}:${file.projectId ?? ''}:${file.path}`}
        file={file}
        kind={previewKind}
        projectId={fileProjectId}
        isSidebar={isSidebar}
        isFullscreen={isFullscreen}
        embeddedInTabShell={embeddedInTabShell}
        fileClient={fileClient}
        onClose={onClose}
        onToggleFullscreen={onToggleFullscreen}
        labels={{
          loading: t('filePreview.loading', 'Loading preview...'),
          error: t('filePreview.error', 'Unable to display this file.'),
          openInNewTab: t('filePreview.openInNewTab', 'Open in new tab'),
          fullscreen: t('actions.fullscreen', 'Fullscreen'),
          exitFullscreen: t('actions.exitFullscreen', 'Exit fullscreen'),
          close: t('actions.close', 'Close'),
        }}
      />
    );
  }

  if (isBinary) {
    return (
      <CodeEditorBinaryFile
        key={`${file.nodeId ?? ''}:${file.fileApiBasePath ?? ''}:${file.projectId ?? ''}:${file.path}`}
        file={file}
        isSidebar={isSidebar}
        isFullscreen={isFullscreen}
        embeddedInTabShell={embeddedInTabShell}
        onClose={onClose}
        onToggleFullscreen={onToggleFullscreen}
        onDownload={onDownloadOriginal}
        title={t('binaryFile.title', 'Binary File')}
        message={t(
          'binaryFile.message',
          'The file "{{fileName}}" cannot be displayed in the text editor because it is a binary file.',
          { fileName: file.name },
        )}
        labels={{
          download: t('binaryFile.download', 'Download original file'),
          downloading: t('binaryFile.downloading', 'Downloading…'),
          downloadFailed: t('binaryFile.downloadFailed', 'Could not download the file. Please try again.'),
          close: t('actions.close', 'Close'),
        }}
      />
    );
  }

  const editorBody = (
    <>
      <CodeEditorHeader
        file={file}
        isSidebar={isSidebar}
        isFullscreen={isFullscreen}
        isMarkdownFile={isMarkdownFile}
        isHtmlPreviewFile={isHtmlPreviewFile}
        markdownPreview={markdownPreview}
        saving={saving}
        saveSuccess={saveSuccess}
        hasUnsavedChanges={hasUnsavedChanges}
        embeddedInTabShell={embeddedInTabShell}
        onEditSourceFile={onEditSourceFile}
        onToggleMarkdownPreview={onToggleMarkdownPreview}
        onOpenHtmlPreview={openHtmlPreview}
        onOpenSettings={onOpenSettings}
        onDownload={onDownload}
        onSave={onSave}
        onToggleFullscreen={onToggleFullscreen}
        onClose={onClose}
        labels={{
          showingChanges: t('header.showingChanges'),
          copyPath: t('actions.copyPath', 'Copy file path'),
          pathCopied: t('actions.pathCopied', 'File path copied'),
          editSourceFile: t('tabs.editSourceFile', 'Edit source file'),
          editMarkdown: t('actions.editMarkdown'),
          previewMarkdown: t('actions.previewMarkdown'),
          previewHtml: t('actions.previewHtml', 'Open HTML preview in new tab'),
          settings: t('toolbar.settings'),
          download: t('actions.download'),
          save: t('actions.save'),
          saving: t('actions.saving'),
          saved: t('actions.saved'),
          fullscreen: t('actions.fullscreen'),
          exitFullscreen: t('actions.exitFullscreen'),
          close: t('actions.close'),
          unsavedChanges: t('unsavedChanges.indicator', 'Unsaved changes'),
        }}
      />

      {deletedOnDisk && (
        <div className="border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-800 dark:border-amber-900/40 dark:bg-amber-900/20 dark:text-amber-300">
          {t('tabs.deletedOnDiskNotice', 'This file was deleted on disk. Save to recreate it or close the tab.')}
        </div>
      )}

      {changedOnDisk && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-800 dark:border-amber-900/40 dark:bg-amber-900/20 dark:text-amber-300"
        >
          <span className="min-w-0 flex-1">
            {t('tabs.changedOnDiskNotice', 'This file changed on disk after you opened it. Your edits are not saved.')}
          </span>
          {onLoadFromDisk && (
            <button type="button" onClick={onLoadFromDisk} className="shrink-0 font-medium underline underline-offset-2">
              {t('tabs.loadFromDisk', 'Load the version on disk')}
            </button>
          )}
          {onOverwrite && (
            <button type="button" onClick={onOverwrite} className="shrink-0 font-medium underline underline-offset-2">
              {t('tabs.overwriteDisk', 'Overwrite with my edits')}
            </button>
          )}
        </div>
      )}

      {saveError && (
        <div className="border-b border-red-200 bg-red-50 px-3 py-1.5 text-xs text-red-700 dark:border-red-900/40 dark:bg-red-900/20 dark:text-red-300">
          {saveError}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-hidden">
        <CodeEditorSurface
          key={surfaceKey}
          content={content}
          onChange={onChange}
          markdownPreview={markdownPreview}
          isMarkdownFile={isMarkdownFile}
          isDarkMode={isDarkMode}
          fontSize={fontSize}
          showLineNumbers={showLineNumbers}
          extensions={extensions}
          gotoTarget={gotoTarget}
          docRevision={docRevision}
          restoredSnapshot={restoredSnapshot}
          restoredScrollTop={restoredScrollTop}
          onRegisterViewCapture={onRegisterViewCapture}
          onScrollTopChange={onScrollTopChange}
          onCursorChange={onCursorChange}
        />
      </div>

      <CodeEditorFooter
        content={content}
        cursorPos={cursorPos}
        linesLabel={t('footer.lines')}
        charactersLabel={t('footer.characters')}
        shortcutsLabel={
          embeddedInTabShell
            ? t('footer.multiTabShortcuts', 'Ctrl+S save · Alt+[/] switch · Alt+W close')
            : t('footer.shortcuts')
        }
      />
    </>
  );

  if (embeddedInTabShell) {
    return (
      <>
        <style>{getEditorStyles(isDarkMode)}</style>
        <div className="flex min-h-0 w-full flex-1 flex-col bg-background">
          {editorBody}
        </div>
      </>
    );
  }

  const outerContainerClassName = isSidebar
    ? 'w-full h-full flex flex-col'
    : `fixed inset-0 z-[9999] md:bg-black/50 md:flex md:items-center md:justify-center md:p-4 ${isFullscreen ? 'md:p-0' : ''}`;

  const innerContainerClassName = isSidebar
    ? 'bg-background flex flex-col w-full h-full'
    : `bg-background shadow-2xl flex flex-col w-full h-full md:rounded-lg md:shadow-2xl${
      isFullscreen ? ' md:w-full md:h-full md:rounded-none' : ' md:w-full md:max-w-6xl md:h-[80vh] md:max-h-[80vh]'
    }`;

  return (
    <>
      <style>{getEditorStyles(isDarkMode)}</style>
      <div className={outerContainerClassName}>
        <div className={innerContainerClassName}>
          {editorBody}
        </div>
      </div>
    </>
  );
}
