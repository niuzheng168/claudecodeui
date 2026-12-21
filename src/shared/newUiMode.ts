import { useSyncExternalStore } from 'react';

export const NEW_UI_STORAGE_KEY = 'codey.ui.newUi.v1';
export const NEW_UI_ATTR = 'data-codey-new-ui';
export const NEW_UI_READY_ATTR = 'data-codey-new-ui-ready';
export const NEW_UI_MESSAGE = 'codey-workbench:ui-mode';
export const TOOL_TRACE_MODE_STORAGE_KEY = 'codey.ui.toolTraceMode.v1';

export type ToolTraceMode = 'collapsed' | 'changes' | 'expanded';

const VALID_TRACE_MODES = new Set<ToolTraceMode>(['collapsed', 'changes', 'expanded']);

const newUiListeners = new Set<() => void>();
const traceModeListeners = new Set<() => void>();

let currentNewUi = false;
let currentTraceMode: ToolTraceMode = 'collapsed';
let initialized = false;

function readStorage(key: string): string | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null): void {
  try {
    if (typeof window === 'undefined') return;
    if (value === null) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // Private browsing or sandboxed storage.
  }
}

function parseTraceMode(raw: string | null): ToolTraceMode {
  if (raw && VALID_TRACE_MODES.has(raw as ToolTraceMode)) {
    return raw as ToolTraceMode;
  }
  return 'collapsed';
}

function applyNewUiAttribute(enabled: boolean): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const current = document.documentElement.getAttribute(NEW_UI_ATTR) === '1';
  if (enabled && !current) {
    document.documentElement.setAttribute(NEW_UI_ATTR, '1');
  } else if (!enabled && current) {
    document.documentElement.removeAttribute(NEW_UI_ATTR);
  }
}

function notifyNewUi(next: boolean): void {
  applyNewUiAttribute(next);
  if (currentNewUi === next) return;
  currentNewUi = next;
  newUiListeners.forEach((listener) => listener());
}

function notifyTraceMode(next: ToolTraceMode): void {
  if (currentTraceMode === next) return;
  currentTraceMode = next;
  traceModeListeners.forEach((listener) => listener());
}

function ensureInitialized(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.setAttribute(NEW_UI_READY_ATTR, '1');
  }

  const attrEnabled =
    typeof document !== 'undefined' &&
    document.documentElement?.getAttribute(NEW_UI_ATTR) === '1';
  const storedEnabled = readStorage(NEW_UI_STORAGE_KEY) === '1';
  currentNewUi = attrEnabled || storedEnabled;
  applyNewUiAttribute(currentNewUi);
  currentTraceMode = parseTraceMode(readStorage(TOOL_TRACE_MODE_STORAGE_KEY));

  window.addEventListener('message', (event: MessageEvent) => {
    if (event.origin !== window.location.origin) return;
    if (event.source !== window.parent && event.source !== window) return;
    const data = event.data as { type?: unknown; newUi?: unknown } | null;
    if (!data || typeof data !== 'object' || data.type !== NEW_UI_MESSAGE) return;
    notifyNewUi(Boolean(data.newUi));
  });

  window.addEventListener('storage', (event: StorageEvent) => {
    if (event.key === NEW_UI_STORAGE_KEY || event.key === null) {
      notifyNewUi(readStorage(NEW_UI_STORAGE_KEY) === '1');
    }
    if (event.key === TOOL_TRACE_MODE_STORAGE_KEY || event.key === null) {
      notifyTraceMode(parseTraceMode(readStorage(TOOL_TRACE_MODE_STORAGE_KEY)));
    }
  });

  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.documentElement) {
    const observer = new MutationObserver(() => {
      const enabled = document.documentElement.getAttribute(NEW_UI_ATTR) === '1';
      if (enabled !== currentNewUi) {
        currentNewUi = enabled;
        newUiListeners.forEach((listener) => listener());
      }
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [NEW_UI_ATTR],
    });
  }
}

export function isEmbeddedInWorkbench(): boolean {
  if (typeof window === 'undefined') return false;
  if ((window as Window & { __CODEY_WORKBENCH__?: unknown }).__CODEY_WORKBENCH__) {
    return true;
  }
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export function readNewUiMode(): boolean {
  ensureInitialized();
  return currentNewUi;
}

export function setNewUiMode(enabled: boolean): void {
  ensureInitialized();
  const next = Boolean(enabled);
  writeStorage(NEW_UI_STORAGE_KEY, next ? '1' : null);
  notifyNewUi(next);
}

export function useNewUiMode(): boolean {
  ensureInitialized();
  return useSyncExternalStore(
    (listener) => {
      newUiListeners.add(listener);
      return () => {
        newUiListeners.delete(listener);
      };
    },
    () => readNewUiMode(),
    () => false,
  );
}

export function readToolTraceMode(): ToolTraceMode {
  ensureInitialized();
  return currentTraceMode;
}

export function setToolTraceMode(mode: ToolTraceMode): void {
  ensureInitialized();
  const next = parseTraceMode(mode);
  writeStorage(TOOL_TRACE_MODE_STORAGE_KEY, next);
  notifyTraceMode(next);
}

export function useToolTraceMode(): ToolTraceMode {
  ensureInitialized();
  return useSyncExternalStore(
    (listener) => {
      traceModeListeners.add(listener);
      return () => {
        traceModeListeners.delete(listener);
      };
    },
    () => readToolTraceMode(),
    () => 'collapsed',
  );
}
