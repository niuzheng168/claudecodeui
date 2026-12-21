type CodeEditorFooterProps = {
  content: string;
  linesLabel: string;
  charactersLabel: string;
  shortcutsLabel: string;
  cursorPos?: { line: number; col: number } | null;
};

/** Rendered by CodeEditor / CodeEditorView inside the code-editor module to show line/character counts, cursor position, and shortcut hint. */
export default function CodeEditorFooter({
  content,
  linesLabel,
  charactersLabel,
  shortcutsLabel,
  cursorPos = null,
}: CodeEditorFooterProps) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-muted px-3 py-1.5">
      <div className="flex min-w-0 items-center gap-3 text-xs text-gray-600 dark:text-gray-400">
        {cursorPos && (
          <span className="tabular-nums">
            Ln {cursorPos.line}, Col {cursorPos.col}
          </span>
        )}
        <span className="tabular-nums">
          {linesLabel} {content.split('\n').length}
        </span>
        <span className="tabular-nums">
          {charactersLabel} {content.length}
        </span>
      </div>

      <div className="truncate text-xs text-gray-500 dark:text-gray-400">{shortcutsLabel}</div>
    </div>
  );
}
