import ReactDOM from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';

import '@/styles/workbench-shell.css';
import { i18n } from '@/modules/i18n';
import { WorkbenchShellApp } from '@/modules/workbench-shell/WorkbenchShellApp';
import { normalizeWorkbenchRuntime } from '@/modules/workbench-shell/runtimeConfig';
import { ensureNewUiDocumentAttr } from '@/shared/newUiMode';

/**
 * Mounts the Codey Unified React Shell (`/workbench`) into `#root` when Portal
 * injects `window.__CODEY_WORKBENCH__`. Kept in its own lazy-loaded chunk so
 * standalone CloudCLI and Shared Session pages never pay its bundle cost.
 */
export function mountWorkbenchShell(rootElement: HTMLElement, rawRuntime: unknown): void {
  ensureNewUiDocumentAttr();
  const runtime = normalizeWorkbenchRuntime(rawRuntime);
  ReactDOM.createRoot(rootElement).render(
    <I18nextProvider i18n={i18n}>
      <WorkbenchShellApp runtime={runtime} />
    </I18nextProvider>,
  );
}
