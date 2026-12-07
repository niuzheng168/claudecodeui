import { isEmbeddedInWorkbench, setNewUiMode, useNewUiMode } from '@/shared/newUiMode';

/**
 * Floating bottom-right New UI switch rendered only when CloudCLI is opened
 * standalone (not inside the Codey Portal Workbench iframe, which already
 * renders its own synced bottom-right toggle).
 */
export default function NewUiFloatingToggle() {
  const newUi = useNewUiMode();

  if (isEmbeddedInWorkbench()) {
    return null;
  }

  return (
    <button
      type="button"
      role="switch"
      aria-checked={newUi}
      aria-label="Toggle New UI"
      title={newUi ? 'Using New UI — click to switch back to Classic UI' : 'Switch to New UI (off by default)'}
      onClick={() => setNewUiMode(!newUi)}
      className="codey-new-ui-floating-toggle"
      data-testid="codey-new-ui-toggle"
    >
      <span className="codey-new-ui-floating-track" aria-hidden="true">
        <span className="codey-new-ui-floating-thumb" />
      </span>
      <span className="codey-new-ui-floating-label">New UI</span>
    </button>
  );
}
