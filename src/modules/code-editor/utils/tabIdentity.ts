import type {
  EditorFileScope,
  EditorTab,
  EditorTabId,
  EditorTabIdentityInput,
} from '@/modules/code-editor/types/editorTabs';

const GATEWAY_NODE_RE = /^\/(?:cloudcli|machines)\/([a-zA-Z0-9_-]+)\/$/;

/**
 * Normalizes the node/root origin into a canonical key so Track 1's explicit
 * `nodeId` and CloudCLI's `/cloudcli/<nodeId>/` gateway prefix map to the same
 * root identity across sessions and persistence.
 */
export function normalizeRootKey(
  nodeId?: string,
  fileApiBasePath?: string,
  explicitRootKey?: string,
): string {
  const explicit = explicitRootKey?.trim();
  if (explicit) {
    return explicit;
  }

  const trimmedNodeId = nodeId?.trim();
  if (trimmedNodeId) {
    return trimmedNodeId;
  }

  const trimmedBase = fileApiBasePath?.trim();
  if (trimmedBase) {
    const withLeadingSlash = trimmedBase.startsWith('/') ? trimmedBase : `/${trimmedBase}`;
    const normalized = withLeadingSlash.endsWith('/') ? withLeadingSlash : `${withLeadingSlash}/`;
    const match = normalized.match(GATEWAY_NODE_RE);
    if (match) {
      return match[1];
    }
    return `base:${normalized}`;
  }

  return 'standalone';
}

/**
 * The one set of tabs a machine has, whatever page shows it: `node:<nodeId>`, as the
 * Unified React Shell names it. Every node page of the Portal shares one origin's
 * storage, so the key has to name the machine; it names no project, so opening
 * another project or a new session keeps the open tabs and their unsaved edits.
 */
export function editorTabsScopeOf(deploymentBasePath: string): string {
  return `node:${normalizeRootKey(undefined, deploymentBasePath === '/' ? undefined : deploymentBasePath)}`;
}

/**
 * Normalizes a filesystem path for canonical tab matching:
 * - trims surrounding whitespace and converts `\` to `/`
 * - collapses repeated slashes while preserving UNC `//` prefix
 * - strips trailing slashes except POSIX `/` and Windows drive roots `C:/`
 * - lowercases Windows drive paths and UNC paths; keeps POSIX paths case-sensitive
 */
export function normalizeTabPath(filePath: string): string {
  let normalized = filePath.trim().replace(/\\/g, '/');
  const isUnc = normalized.startsWith('//');
  normalized = normalized.replace(/\/{2,}/g, '/');
  if (isUnc) {
    normalized = `/${normalized}`;
  }
  if (normalized.length > 1 && !/^[a-z]:\/$/i.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return /^(?:[a-z]:|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized;
}

/**
 * Builds the canonical JSON 4-tuple Tab ID `[rootKey, projectScope, normalizedPath, mode]`.
 * Immune to separator collisions (e.g. `::` in file paths).
 */
export function buildEditorTabId(input: EditorTabIdentityInput): EditorTabId {
  const rootKey = normalizeRootKey(input.nodeId, input.fileApiBasePath, input.rootKey);
  const projectScope = (input.projectId ?? '').trim();
  const normalizedPath = normalizeTabPath(input.filePath);
  return JSON.stringify([rootKey, projectScope, normalizedPath, input.mode]);
}

/**
 * Checks whether an open tab belongs to an external file-tree mutation scope.
 */
export function isSameFileScope(
  tab: Pick<EditorTab, 'file'>,
  scope?: Partial<EditorFileScope>,
): boolean {
  if (!scope) {
    return true;
  }

  if (scope.nodeId !== undefined || scope.fileApiBasePath !== undefined) {
    const tabRoot = normalizeRootKey(tab.file.nodeId, tab.file.fileApiBasePath, tab.file.rootKey);
    const scopeRoot = normalizeRootKey(scope.nodeId, scope.fileApiBasePath);
    if (tabRoot !== scopeRoot) {
      return false;
    }
  }

  if (scope.projectId !== undefined) {
    const tabProject = (tab.file.projectId ?? '').trim();
    const scopeProject = scope.projectId.trim();
    if (tabProject !== scopeProject) {
      return false;
    }
  }

  return true;
}

/** Extracts the display file basename from a POSIX or Windows path. */
export function extractFileName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized.split('/').pop() || filePath;
}
