import { useSyncExternalStore } from 'react';

export const NEW_UI_ATTR = 'data-codey-new-ui';
export const NEW_UI_READY_ATTR = 'data-codey-new-ui-ready';
export const TOOL_TRACE_MODE_STORAGE_KEY = 'codey.ui.toolTraceMode.v1';

export type ToolTraceMode = 'collapsed' | 'changes' | 'expanded';

const VALID_TRACE_MODES = new Set<ToolTraceMode>(['collapsed', 'changes', 'expanded']);

const traceModeListeners = new Set<() => void>();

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

function notifyTraceMode(next: ToolTraceMode): void {
  if (currentTraceMode === next) return;
  currentTraceMode = next;
  traceModeListeners.forEach((listener) => listener());
}

function ensureInitialized(): void {
  if (typeof document !== 'undefined' && document.documentElement) {
    if (document.documentElement.getAttribute(NEW_UI_ATTR) !== '1') {
      document.documentElement.setAttribute(NEW_UI_ATTR, '1');
    }
    if (document.documentElement.getAttribute(NEW_UI_READY_ATTR) !== '1') {
      document.documentElement.setAttribute(NEW_UI_READY_ATTR, '1');
    }
  }
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  currentTraceMode = parseTraceMode(readStorage(TOOL_TRACE_MODE_STORAGE_KEY));

  window.addEventListener('storage', (event: StorageEvent) => {
    if (event.key === TOOL_TRACE_MODE_STORAGE_KEY || event.key === null) {
      notifyTraceMode(parseTraceMode(readStorage(TOOL_TRACE_MODE_STORAGE_KEY)));
    }
  });
}

/** Ensures `data-codey-new-ui="1"` is applied on `<html>` before app rendering. */
export function ensureNewUiDocumentAttr(): void {
  ensureInitialized();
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
