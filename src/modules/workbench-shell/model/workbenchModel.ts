/**
 * Pure domain helpers for the Workbench Shell: path comparison, recognizing
 * worktree checkouts, placing node directories into Workbench projects,
 * session trees, pin ordering, and session states. Zero DOM or network access.
 */

const WINDOWS_PATH = /^(?:[A-Za-z]:\/|\/\/)/;

export type WorktreeInfo = {
  kind: 'claude' | 'codex' | 'cursor' | 'cloudcli' | 'git';
  root: string | null;
  repoName: string;
  label: string;
};

export type NodeRepositoryInfo = {
  worktree?: boolean;
  checkout?: string | null;
  root?: string | null;
  branch?: string | null;
};

export type NodeListedSession = {
  id: string;
  provider?: string;
  __provider?: string;
  lastActivity?: string;
  updated_at?: string;
  createdAt?: string;
  created_at?: string;
  parentSessionId?: string | null;
  outsideListing?: boolean;
  [key: string]: unknown;
};

export type NodeListedProject = {
  projectId: string;
  fullPath: string;
  displayName?: string;
  isStarred?: boolean;
  repository?: NodeRepositoryInfo | null;
  sessions?: NodeListedSession[];
  hasMore?: boolean;
  total?: number;
  [key: string]: unknown;
};

export type MachineProjectListing = {
  nodeId: string;
  projects?: NodeListedProject[];
};

export type DirectoryScopeEntry = {
  nodeId: string;
  path: string;
  worktrees?: readonly string[];
  key?: string;
  addedAt?: string;
  projectId?: string;
  [key: string]: unknown;
};

export type RepositoryGroupEntry = {
  project: NodeListedProject;
  worktree: WorktreeInfo | null;
};

export type RepositoryGroup = {
  key: string;
  root: string | null;
  name: string;
  entries: RepositoryGroupEntry[];
  isStarred: boolean;
};

export type SessionTreeRowLike = {
  node: { id: string };
  session: { id: string; parentSessionId?: string | null };
};

export type SessionTreeNode<T> = {
  row: T;
  key: string;
  parentKey: string | null;
  depth: number;
  children: SessionTreeNode<T>[];
};

export type RunningSessionEntry = {
  sessionId: string;
  background?: boolean;
  waitingForUser?: boolean;
  waitingKind?: string;
  [key: string]: unknown;
};

export type SessionSidebarState = 'waiting' | 'running' | 'background' | 'done' | '';

export type SeenRecord = {
  since: number;
  at: Map<string, number>;
};

/** Forward slashes, no duplicate or trailing separators; keeps "/" and "C:/". */
export function normalizePath(value: unknown): string {
  let text = String(value ?? '').trim().replace(/\\/g, '/');
  const unc = text.startsWith('//');
  text = text.replace(/\/{2,}/g, '/');
  if (unc) text = `/${text}`;
  if (text.length > 1 && !/^[A-Za-z]:\/$/.test(text)) text = text.replace(/\/+$/, '');
  return text;
}

/** Comparison key: Windows drive and UNC paths compare case-insensitively. */
export function pathKey(value: unknown): string {
  const text = normalizePath(value);
  return WINDOWS_PATH.test(text) ? text.toLowerCase() : text;
}

export function baseName(value: unknown): string {
  const text = normalizePath(value);
  return text.slice(text.lastIndexOf('/') + 1) || text;
}

/** True when `child` is `parent` or inside it, on a path-segment boundary. */
export function isPathWithin(child: unknown, parent: unknown): boolean {
  const childKey = pathKey(child);
  const parentKey = pathKey(parent);
  if (!childKey || !parentKey) return false;
  if (childKey === parentKey) return true;
  return childKey.startsWith(parentKey.endsWith('/') ? parentKey : `${parentKey}/`);
}

/**
 * Session matching uses these paths; directory lists and pickers use only the
 * original explicit entries. Associations share their source's machine/time.
 */
export function projectDirectoryScopes<T extends DirectoryScopeEntry>(
  directories: readonly T[],
): Array<Omit<T, 'worktrees' | 'key'>> {
  return directories.flatMap(({ worktrees, key: _key, ...directory }) => [
    directory,
    ...(Array.isArray(worktrees) ? worktrees : []).map((path) => ({ ...directory, path })),
  ]);
}

/**
 * Recognizes the worktree layouts the agents create, from the path alone:
 * - Claude Code / Desktop: <repo>/.claude/worktrees/<name>
 * - Codex Desktop:         <home>/.codex/worktrees/<id>/<repo>
 * - Cursor:                <home>/.cursor/worktrees/<repo>/<id>
 * - Workspace (CloudCLI):  <parent>/<repo>-worktrees/<branch>
 * Codex and Cursor paths do not say where the main checkout is (`root` null).
 */
export function worktreeFromPath(fullPath: unknown): WorktreeInfo | null {
  const value = normalizePath(fullPath);
  const native = (root: string) => (String(fullPath ?? '').includes('\\') ? root.replace(/\//g, '\\') : root);
  let match = /^(.+)\/\.claude\/worktrees\/([^/]+)(?:\/.*)?$/.exec(value);
  if (match) return { kind: 'claude', root: native(match[1]), repoName: baseName(match[1]), label: match[2] };
  match = /^.*\/\.codex\/worktrees\/([^/]+)\/([^/]+)(?:\/.*)?$/.exec(value);
  if (match) return { kind: 'codex', root: null, repoName: match[2], label: match[1] };
  match = /^.*\/\.cursor\/worktrees\/([^/]+)\/([^/]+)(?:\/.*)?$/.exec(value);
  if (match) return { kind: 'cursor', root: null, repoName: match[1], label: match[2] };
  match = /^(.*)\/([^/]+)-worktrees\/([^/]+)$/.exec(value);
  if (match) return { kind: 'cloudcli', root: native(`${match[1]}/${match[2]}`), repoName: match[2], label: match[3] };
  return null;
}

/**
 * Prefers what the node read from Git (`project.repository`, newer nodes);
 * a node reports null when the directory no longer exists, so deleted
 * worktrees still fall back to the path layout.
 */
export function worktreeOf(
  project?: { fullPath?: string | null; repository?: NodeRepositoryInfo | null } | null,
): WorktreeInfo | null {
  const repository = project?.repository;
  if (repository && typeof repository === 'object') {
    if (!repository.worktree) return null;
    const checkout = repository.checkout || project?.fullPath || '';
    const layout = worktreeFromPath(checkout);
    const root = repository.root || layout?.root || null;
    return {
      kind: layout?.kind ?? 'git',
      root,
      repoName: root ? baseName(root) : layout?.repoName ?? baseName(checkout),
      label: repository.branch || layout?.label || baseName(checkout),
    };
  }
  return worktreeFromPath(project?.fullPath);
}

function sessionTime(session: NodeListedSession | null | undefined): number {
  const time = Date.parse(session?.lastActivity || session?.updated_at || session?.createdAt || session?.created_at || '');
  return Number.isFinite(time) ? time : 0;
}

/**
 * Whether a machine listed a directory that cannot be on it: CloudCLI on
 * Windows turns another machine's `/home/…` into `\home\…`, a rooted path
 * without a drive.
 */
export function isForeignPath(fullPath: unknown): boolean {
  return /^\\(?!\\)/.test(String(fullPath ?? ''));
}

/**
 * Copies of one conversation listed by two machines. Returns the `nodeId/sessionId`
 * keys of the secondary copies that should be hidden from listings.
 */
export function sessionCopies(machines: readonly MachineProjectListing[]): Set<string> {
  type CopyRecord = { nodeId: string; project: NodeListedProject; session: NodeListedSession };
  const byConversation = new Map<string, Map<string, CopyRecord>>();
  for (const { nodeId, projects } of machines) {
    for (const project of projects ?? []) {
      for (const session of project.sessions ?? []) {
        const key = `${session.provider ?? session.__provider ?? ''}:${session.id}`;
        let copies = byConversation.get(key);
        if (!copies) {
          copies = new Map();
          byConversation.set(key, copies);
        }
        if (!copies.has(nodeId)) copies.set(nodeId, { nodeId, project, session });
      }
    }
  }
  const created = (copy: CopyRecord) =>
    Date.parse(copy.session.createdAt || copy.session.created_at || '') || Infinity;
  const hidden = new Set<string>();
  for (const copies of byConversation.values()) {
    if (copies.size < 2) continue;
    const [, ...others] = [...copies.values()].sort((left, right) =>
      Number(isForeignPath(left.project.fullPath)) - Number(isForeignPath(right.project.fullPath))
      || created(left) - created(right)
      || sessionTime(right.session) - sessionTime(left.session),
    );
    for (const copy of others) hidden.add(`${copy.nodeId}/${copy.session.id}`);
  }
  return hidden;
}

/**
 * The secondary copies `sessionCopies` leaves out of one machine's session.
 */
export function copiesOf(
  machines: readonly MachineProjectListing[],
  nodeId: string,
  session: NodeListedSession,
): Array<{ nodeId: string; project: NodeListedProject; session: NodeListedSession }> {
  const hidden = sessionCopies(machines);
  const provider = session.provider ?? session.__provider ?? '';
  const copies: Array<{ nodeId: string; project: NodeListedProject; session: NodeListedSession }> = [];
  for (const machine of machines) {
    if (machine.nodeId === nodeId || !hidden.has(`${machine.nodeId}/${session.id}`)) continue;
    for (const project of machine.projects ?? []) {
      const copy = project.sessions?.find(
        (item) => item.id === session.id && (item.provider ?? item.__provider ?? '') === provider,
      );
      if (copy) {
        copies.push({ nodeId: machine.nodeId, project, session: copy });
        break;
      }
    }
  }
  return copies;
}

/**
 * Merges a machine's new listing while keeping older sessions loaded via "more"
 * and descendants of kept older parents.
 */
export function mergeListing(
  previous: readonly NodeListedProject[] | null | undefined,
  next: readonly NodeListedProject[],
): NodeListedProject[] {
  const earlier = new Map((previous ?? []).map((project) => [project.projectId, project]));
  return next.map((project) => {
    const old = earlier.get(project.projectId);
    const oldSessions = old?.sessions ?? [];
    const nextSessions = project.sessions ?? [];
    if (!old || !project.hasMore || oldSessions.length <= nextSessions.length) return project;
    const known = new Set(nextSessions.map((session) => session.id));
    const oldest = Math.min(...nextSessions.map(sessionTime));
    const kept = oldSessions.filter((session) => !known.has(session.id) && sessionTime(session) <= oldest);
    const keptIds = new Set(kept.map((session) => session.id));
    let added = true;
    while (added) {
      added = false;
      for (const session of oldSessions) {
        if (known.has(session.id) || keptIds.has(session.id)) continue;
        if (session.parentSessionId && keptIds.has(session.parentSessionId)) {
          kept.push(session);
          keptIds.add(session.id);
          added = true;
        }
      }
    }
    const mergedSessions = [...nextSessions, ...kept];
    const total = project.total ?? mergedSessions.length;
    return {
      ...project,
      sessions: mergedSessions,
      hasMore: mergedSessions.filter((session) => !session.outsideListing).length < total,
    };
  });
}

/**
 * Folds one node's directories into repositories: a main checkout and every
 * worktree of it become one group.
 */
export function groupRepositories(
  projects: readonly NodeListedProject[] | null | undefined,
): RepositoryGroup[] {
  const groups: RepositoryGroup[] = [];
  const byKey = new Map<string, RepositoryGroup>();
  const worktrees: Array<{ project: NodeListedProject; worktree: WorktreeInfo }> = [];
  const addGroup = (key: string, root: string | null, name: string): RepositoryGroup => {
    const group: RepositoryGroup = { key, root, name, entries: [], isStarred: false };
    byKey.set(key, group);
    groups.push(group);
    return group;
  };
  for (const project of projects ?? []) {
    const worktree = worktreeOf(project);
    if (worktree) {
      worktrees.push({ project, worktree });
      continue;
    }
    const key = pathKey(project.fullPath);
    const group = byKey.get(key) ?? addGroup(key, project.fullPath, project.displayName || baseName(project.fullPath));
    group.name = project.displayName || group.name;
    group.isStarred = group.isStarred || Boolean(project.isStarred);
    group.entries.unshift({ project, worktree: null });
  }
  const byName = new Map<string, RepositoryGroup | null>();
  for (const group of groups) {
    const name = baseName(group.root).toLowerCase();
    byName.set(name, byName.has(name) ? null : group);
  }
  for (const { project, worktree } of worktrees) {
    let group: RepositoryGroup | null | undefined = worktree.root
      ? byKey.get(pathKey(worktree.root))
      : byName.get(worktree.repoName.toLowerCase());
    if (!group) {
      const key = worktree.root ? pathKey(worktree.root) : `${worktree.kind}:${worktree.repoName.toLowerCase()}`;
      group = byKey.get(key) ?? addGroup(key, worktree.root, worktree.repoName);
    }
    group.isStarred = group.isStarred || Boolean(project.isStarred);
    group.entries.push({ project, worktree });
  }
  return groups;
}

/** Every loaded session of a group, newest first, tagged with its checkout. */
export function groupSessions(
  group: RepositoryGroup,
): Array<{ session: NodeListedSession; entry: RepositoryGroupEntry; time: number }> {
  const items: Array<{ session: NodeListedSession; entry: RepositoryGroupEntry; time: number }> = [];
  for (const entry of group.entries) {
    for (const session of entry.project.sessions ?? []) {
      items.push({ session, entry, time: sessionTime(session) });
    }
  }
  return items.sort((left, right) => right.time - left.time);
}

/** The directory that stands for a repository group when it is added to a project. */
export function memberPathForGroup(group: RepositoryGroup): string {
  return group.root ?? group.entries[0]?.project.fullPath ?? '';
}

/**
 * A list in the order the user dragged it into, merging unranked items by `compare`.
 */
export function arrange<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  compare: (left: T, right: T) => number,
  saved?: readonly string[] | null,
): T[] {
  const fallback = [...items].sort(compare);
  if (!saved?.length) return fallback;
  const rank = new Map(saved.map((key, index) => [key, index]));
  const ordered = items
    .filter((item) => rank.has(keyOf(item)))
    .sort((left, right) => (rank.get(keyOf(left)) ?? 0) - (rank.get(keyOf(right)) ?? 0));
  const rest = fallback.filter((item) => !rank.has(keyOf(item)));
  const result: T[] = [];
  while (ordered.length || rest.length) {
    const takeRest = rest.length > 0 && (!ordered.length || compare(rest[0], ordered[0]) <= 0);
    result.push((takeRest ? rest.shift() : ordered.shift()) as T);
  }
  return result;
}

/** `keys` with `source` moved before (or after) `target`; null when nothing changes. */
export function moveKey(
  keys: readonly string[],
  source: string,
  target: string,
  after = false,
): string[] | null {
  if (source === target || !keys.includes(source) || !keys.includes(target)) return null;
  const next = keys.filter((key) => key !== source);
  next.splice(next.indexOf(target) + (after ? 1 : 0), 0, source);
  return next.every((key, index) => key === keys[index]) ? null : next;
}

/** How the page and the Portal key a session: `nodeId/sessionId`. */
export function sessionKey(nodeId: string, sessionId: string): string {
  return `${nodeId}/${sessionId}`;
}

/** A session key back in its parts; a node ID never holds a slash. */
export function splitSessionKey(key: string): { nodeId: string; sessionId: string } {
  const slash = key.indexOf('/');
  return { nodeId: key.slice(0, slash), sessionId: key.slice(slash + 1) };
}

/**
 * Builds a parent-child session forest from an already-ordered list of rows.
 * Missing parents promote orphans to roots; cycles are broken without drops.
 */
export function buildSessionTree<T = SessionTreeRowLike>(
  rows: readonly T[],
  options: {
    keyOf?: (row: T) => string;
    parentKeyOf?: (row: T) => string | null;
    matches?: ((row: T) => boolean) | null;
  } = {},
): SessionTreeNode<T>[] {
  if (!Array.isArray(rows) || !rows.length) return [];
  const keyOf = options.keyOf
    ?? ((row: T) => {
      const typed = row as unknown as SessionTreeRowLike;
      return sessionKey(typed.node.id, typed.session.id);
    });
  const parentKeyOf = options.parentKeyOf
    ?? ((row: T) => {
      const typed = row as unknown as SessionTreeRowLike;
      return typed.session?.parentSessionId ? sessionKey(typed.node.id, typed.session.parentSessionId) : null;
    });
  const matches = options.matches ?? null;

  const orderedKeys: string[] = [];
  const rowByKey = new Map<string, T>();
  const rawParentByKey = new Map<string, string | null>();

  for (const row of rows) {
    const key = keyOf(row);
    if (!key || rowByKey.has(key)) continue;
    orderedKeys.push(key);
    rowByKey.set(key, row);
    const parentKey = parentKeyOf(row);
    rawParentByKey.set(key, parentKey && parentKey !== key ? parentKey : null);
  }

  const parentByKey = new Map<string, string | null>();
  for (const key of orderedKeys) {
    const candidate = rawParentByKey.get(key) ?? null;
    if (!candidate || !rowByKey.has(candidate)) {
      parentByKey.set(key, null);
      continue;
    }
    let createsCycle = false;
    let cursor: string | null = candidate;
    const seen = new Set<string>([key]);
    while (cursor) {
      if (seen.has(cursor)) {
        createsCycle = true;
        break;
      }
      seen.add(cursor);
      cursor = parentByKey.get(cursor) ?? null;
    }
    parentByKey.set(key, createsCycle ? null : candidate);
  }

  const childrenByParent = new Map<string, string[]>();
  const rootKeys: string[] = [];
  for (const key of orderedKeys) {
    const parentKey = parentByKey.get(key) ?? null;
    if (!parentKey) {
      rootKeys.push(key);
      continue;
    }
    const siblings = childrenByParent.get(parentKey);
    if (siblings) siblings.push(key);
    else childrenByParent.set(parentKey, [key]);
  }

  const buildNode = (key: string, depth: number): SessionTreeNode<T> | null => {
    const row = rowByKey.get(key)!;
    const children = (childrenByParent.get(key) ?? [])
      .map((childKey) => buildNode(childKey, depth + 1))
      .filter((child): child is SessionTreeNode<T> => child !== null);
    if (matches && !matches(row) && !children.length) return null;
    return { row, key, parentKey: parentByKey.get(key) ?? null, depth, children };
  };

  return rootKeys
    .map((rootKey) => buildNode(rootKey, 0))
    .filter((node): node is SessionTreeNode<T> => node !== null);
}

/**
 * The pinned sessions (keys, in the user's order) with `keys` pinned together
 * in their order: just before `before`, just after `after`, or first.
 */
export function placePins(
  pins: readonly string[],
  keys: readonly string[],
  { before = null, after = null }: { before?: string | null; after?: string | null } = {},
): string[] {
  const moving = [...new Set(keys)];
  const rest = pins.filter((key) => !moving.includes(key));
  const anchorKey = before ?? after;
  const anchor = anchorKey ? rest.indexOf(anchorKey) : -1;
  const at = anchor < 0 ? 0 : before === null ? anchor + 1 : anchor;
  return [...rest.slice(0, at), ...moving, ...rest.slice(at)];
}

/**
 * The rows the pinned list holds, in `rows`' order: each pinned session and
 * every session under it.
 */
export function pinnedRows<T = SessionTreeRowLike>(
  pins: readonly string[],
  rows: readonly T[],
  options: {
    keyOf?: (row: T) => string;
    parentKeyOf?: (row: T) => string | null;
  } = {},
): T[] {
  const keyOf = options.keyOf
    ?? ((row: T) => {
      const typed = row as unknown as SessionTreeRowLike;
      return sessionKey(typed.node.id, typed.session.id);
    });
  const parentKeyOf = options.parentKeyOf
    ?? ((row: T) => {
      const typed = row as unknown as SessionTreeRowLike;
      return typed.session?.parentSessionId ? sessionKey(typed.node.id, typed.session.parentSessionId) : null;
    });

  const children = new Map<string, string[]>();
  for (const row of rows) {
    const parent = parentKeyOf(row);
    if (parent) children.set(parent, [...(children.get(parent) ?? []), keyOf(row)]);
  }
  const listed = new Set(rows.map(keyOf));
  const held = new Set<string>();
  const queue = pins.filter((key) => listed.has(key));
  while (queue.length) {
    const key = queue.shift()!;
    if (held.has(key)) continue;
    held.add(key);
    queue.push(...(children.get(key) ?? []));
  }
  return rows.filter((row) => held.has(keyOf(row)));
}

/**
 * `keys` with every session under them, as keys: unlike `pinnedRows`, also for
 * a session `rows` no longer has (an archived one), whose sub-sessions go on.
 */
export function withSubSessions<T = SessionTreeRowLike>(
  keys: readonly string[],
  rows: readonly T[],
  options: {
    keyOf?: (row: T) => string;
    parentKeyOf?: (row: T) => string | null;
  } = {},
): Set<string> {
  const keyOf = options.keyOf
    ?? ((row: T) => {
      const typed = row as unknown as SessionTreeRowLike;
      return sessionKey(typed.node.id, typed.session.id);
    });
  const parentKeyOf = options.parentKeyOf
    ?? ((row: T) => {
      const typed = row as unknown as SessionTreeRowLike;
      return typed.session?.parentSessionId ? sessionKey(typed.node.id, typed.session.parentSessionId) : null;
    });
  const parents = new Map(rows.map((row) => [keyOf(row), parentKeyOf(row)]));
  const held = new Set(keys);
  for (const start of parents.keys()) {
    const path = new Set<string>();
    let key: string | null | undefined = start;
    while (key && !held.has(key) && !path.has(key)) {
      path.add(key);
      key = parents.get(key);
    }
    if (key && held.has(key)) path.forEach((item) => held.add(item));
  }
  return held;
}

/**
 * Which project directory takes in a session no one has placed yet, or null.
 */
export function claimingDirectory<T extends { projectId?: string; nodeId: string; path: string; addedAt?: string }>(
  session: { nodeId: string; path: string; root?: string | null; time?: string | null },
  directories: readonly T[] | null | undefined,
): T | null {
  const locations = [session.path, session.root].filter((value): value is string => Boolean(value));
  const candidates = (directories ?? []).filter(
    (directory) =>
      directory.nodeId === session.nodeId
      && locations.some((location) => isPathWithin(location, directory.path)),
  );
  if (!candidates.length) return null;
  const added = (directory: T) => Date.parse(directory.addedAt ?? '') || 0;
  const depth = (directory: T) => pathKey(directory.path).length;
  const started = Date.parse(session.time ?? '');
  const held = Number.isFinite(started)
    ? candidates.filter((directory) => added(directory) <= started)
    : candidates;
  if (held.length) {
    return held.sort((left, right) => depth(right) - depth(left) || added(right) - added(left))[0];
  }
  return candidates.sort((left, right) => added(left) - added(right) || depth(right) - depth(left))[0];
}

// ─── Session states ─────────────────────────────────────────────────────────

/** How far a node's clock may run ahead of the browser's before a session's last activity counts as news. */
export const ACTIVITY_CLOCK_SLACK_MS = 5_000;

/** How many sessions keep the time the user last had them open; the oldest are dropped first. */
export const SEEN_LIMIT = 500;

/**
 * Merges what a node's running-sessions list says about each session.
 */
export function runningEntries(
  sessions: readonly RunningSessionEntry[] | null | undefined,
): Map<string, RunningSessionEntry> {
  const entries = new Map<string, RunningSessionEntry>();
  for (const entry of Array.isArray(sessions) ? sessions : []) {
    if (typeof entry?.sessionId !== 'string' || !entry.sessionId) continue;
    const previous = entries.get(entry.sessionId);
    entries.set(
      entry.sessionId,
      previous
        ? {
          ...previous,
          ...entry,
          background: Boolean(previous.background || entry.background),
          waitingForUser: Boolean(previous.waitingForUser || entry.waitingForUser),
        }
        : entry,
    );
  }
  return entries;
}

/**
 * What the Workbench shows for a session: waiting / running / background / done / "".
 */
export function sessionState({
  entry,
  listed,
  viewing,
  seenAt,
  lastListedAt = 0,
  activityAt = 0,
}: {
  entry?: RunningSessionEntry | null;
  listed?: boolean;
  viewing?: boolean;
  seenAt: number;
  lastListedAt?: number;
  activityAt?: number;
}): SessionSidebarState {
  if (entry?.waitingForUser) return 'waiting';
  if (entry) return entry.background ? 'background' : 'running';
  if (viewing) return '';
  if (listed && lastListedAt > seenAt) return 'done';
  return activityAt > seenAt + ACTIVITY_CLOCK_SLACK_MS ? 'done' : '';
}

/**
 * Reads the stored record of when the user last had each session open.
 */
export function readSeenRecord(stored: string | null | undefined, now: number): SeenRecord {
  try {
    const value = JSON.parse(stored ?? '') as { since?: unknown; at?: unknown };
    if (typeof value?.since === 'number' && Number.isFinite(value.since)) {
      const at = Object.entries(
        value.at && typeof value.at === 'object' ? (value.at as Record<string, unknown>) : {},
      ).filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]));
      return { since: value.since, at: new Map(at) };
    }
  } catch {
    // Missing or unreadable: start over.
  }
  return { since: now, at: new Map() };
}

/**
 * Merges two seen records, the later time of each session winning, capped at SEEN_LIMIT.
 */
export function mergeSeenRecords(left: SeenRecord, right: SeenRecord): SeenRecord {
  const at = new Map(left.at);
  for (const [key, time] of right.at) {
    const existing = at.get(key);
    if (existing === undefined || existing < time) at.set(key, time);
  }
  const kept = [...at].sort((a, b) => b[1] - a[1]).slice(0, SEEN_LIMIT);
  return { since: Math.min(left.since, right.since), at: new Map(kept) };
}

/** The record as it is stored. */
export function serializeSeenRecord(record: SeenRecord): string {
  return JSON.stringify({ since: record.since, at: Object.fromEntries(record.at) });
}
