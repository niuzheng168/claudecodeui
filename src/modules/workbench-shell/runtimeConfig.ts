import { groupActivity } from '@/modules/workbench-shell/model';
import type {
  WorkbenchDraft,
  WorkbenchMachineSummary,
  WorkbenchStoreState,
} from '@/modules/workbench-shell/store';
import type { WorkbenchDirectories } from '@/shared/codeyWorkbench';
import type { WorkbenchRuntimeConfig, WorkbenchRuntimePrincipal } from '@/shared/transport';

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Normalizes the raw `window.__CODEY_WORKBENCH__` runtime object injected by
 * Portal `/workbench/_ui/runtime.js` into a strictly typed `WorkbenchRuntimeConfig`.
 */
export function normalizeWorkbenchRuntime(raw: unknown): WorkbenchRuntimeConfig {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawPrincipal =
    record.principal && typeof record.principal === 'object'
      ? (record.principal as Record<string, unknown>)
      : {};
  const rawFeatures =
    record.features && typeof record.features === 'object'
      ? (record.features as Record<string, unknown>)
      : {};

  const principal: WorkbenchRuntimePrincipal = {
    id: readNonEmptyString(rawPrincipal.id) ?? '',
    username: readNonEmptyString(rawPrincipal.username) ?? 'user',
    role: rawPrincipal.role === 'admin' ? 'admin' : 'user',
    ...(typeof rawPrincipal.restricted === 'boolean'
      ? { restricted: rawPrincipal.restricted }
      : {}),
  };

  return {
    portalApiBase: typeof record.portalApiBase === 'string' ? record.portalApiBase : '',
    nodeGatewayPrefix: readNonEmptyString(record.nodeGatewayPrefix) ?? '/cloudcli',
    sharedSessionPrefix: readNonEmptyString(record.sharedSessionPrefix) ?? '/shared-sessions',
    principal,
    uiRelease: readNonEmptyString(record.uiRelease) ?? 'dev',
    features: {
      automations: rawFeatures.automations !== false,
      multiTabEditor: rawFeatures.multiTabEditor !== false,
      legacyFallbackUrl:
        readNonEmptyString(rawFeatures.legacyFallbackUrl) ?? '/workbench?legacy=1',
    },
  };
}

/** The places the new session's page offers, when there is a choice to make. */
export function draftDirectories(
  draft: WorkbenchDraft | null,
  nodesById: Readonly<Record<string, WorkbenchMachineSummary>>,
): WorkbenchDirectories | null {
  if (!draft || draft.choices.length < 2) return null;
  return {
    selected: draft.index,
    directories: draft.choices.map((choice) => ({
      machine: nodesById[choice.nodeId]?.name ?? choice.nodeId,
      // A new task shows where task folders go on its machine, made or not; its name says which folder it got.
      name: choice.task && choice.projectId ? `新任务 ${choice.name}` : choice.name,
      path: choice.taskRoot ?? choice.path,
      worktree: choice.worktree,
      available: Boolean(nodesById[choice.nodeId]) && nodesById[choice.nodeId].available !== false,
      task: Boolean(choice.task),
    })),
  };
}

/** The classic Workbench at the page this one shows. */
export function legacyWorkbenchUrl(fallbackUrl: string, search: string): string {
  const url = new URL(fallbackUrl, 'http://portal.local');
  for (const [name, value] of new URLSearchParams(search)) {
    // The classic page opens a machine's new session page only from its own lists.
    if (!['shell', 'legacy', 'newSession', 'workbenchProject', 'directory'].includes(name)) url.searchParams.set(name, value);
  }
  return `${url.pathname}${url.search}`;
}

/**
 * The sessions that need the user, the ones that wait first, for
 * `Alt+ArrowUp` / `Alt+ArrowDown`.
 */
export function attentionSessionKeys(state: Pick<WorkbenchStoreState, 'overview'>): string[] {
  const groups = groupActivity(state.overview?.entries ?? []);
  return [...groups.waiting, ...groups.unread].map((entry) => entry.key);
}
