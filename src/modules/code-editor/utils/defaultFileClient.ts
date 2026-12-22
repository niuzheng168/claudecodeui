import { createPerNodeCache } from '@/shared/transport';
import type { EditorFileClient } from '@/modules/code-editor/types/editorTabs';

/**
 * The editor's file client of one machine: reads and saves through that
 * machine's API client, or through the file root's own gateway for a file of
 * another machine in the same project. `UseEditorTabsOptions.fileClient`
 * replaces it.
 */
export const editorFileClientOf = createPerNodeCache((api): EditorFileClient => ({
  readFile: (scope, filePath, signal) =>
    api.readFile(scope.projectId, filePath, {
      apiBasePath: scope.fileApiBasePath,
      ...(signal ? { signal } : {}),
    }),
  saveFile: (scope, filePath, content) =>
    api.saveFile(scope.projectId, filePath, content, {
      apiBasePath: scope.fileApiBasePath,
    }),
  readFileBlob: (scope, filePath, signal) =>
    api.readFileBlob(scope.projectId, filePath, {
      apiBasePath: scope.fileApiBasePath,
      ...(signal ? { signal } : {}),
    }),
}));

export const getEditorErrorMessage = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
};

export async function readEditorFileError(response: Response, action: string): Promise<string> {
  const fallback = `${action}: ${response.status} ${response.statusText}`.trim();
  try {
    if (response.headers?.get?.('content-type')?.includes('json')) {
      const payload: unknown = await response.json();
      if (typeof payload === 'object' && payload !== null && 'error' in payload) {
        const error = payload.error;
        const message = typeof error === 'string'
          ? error
          : typeof error === 'object' && error !== null && 'message' in error
            ? error.message
            : null;
        if (typeof message === 'string' && message.trim()) {
          return `${fallback}: ${message}`;
        }
      }
    }
  } catch {
    // Proxy HTML, empty bodies, and malformed JSON should keep the HTTP status.
  }
  return fallback;
}

/**
 * CodeMirror reports LF line endings regardless of original CRLF on disk, so
 * both sides are normalized when computing dirty state (#870).
 */
export const normalizeEditorLineEndings = (text: string): string => text.replace(/\r\n?/g, '\n');

export function computeIsTabDirty(params: {
  loadStatus: 'idle' | 'loading' | 'loaded' | 'error';
  loadError: string | null;
  previewKind: string | null;
  isBinary: boolean;
  draftContent: string;
  savedContent: string;
}): boolean {
  if (
    params.loadStatus !== 'loaded'
    || params.loadError !== null
    || params.previewKind !== null
    || params.isBinary
  ) {
    return false;
  }
  if (params.draftContent === params.savedContent) {
    return false;
  }
  return normalizeEditorLineEndings(params.draftContent) !== normalizeEditorLineEndings(params.savedContent);
}
