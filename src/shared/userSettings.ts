import { api } from '@/shared/api';
import type { NodeApiClient } from '@/shared/api';
import { CODE_EDITOR_STORAGE_KEYS } from '@/shared/constants';
import { deploymentStorageKey, getDeploymentBasePath, isUnifiedShell } from '@/shared/utils';

/**
 * The one reader and writer for the settings that used to live in browser
 * localStorage and now live in `auth.db`.
 *
 * The server is the source of truth — that is what makes a setting follow the
 * user from a laptop to a phone. localStorage keeps a mirror of the last known
 * server state purely so the very first paint is synchronous: without it the
 * app would flash the default light theme, the default language and a
 * collapsed sidebar on every load while the fetch was in flight.
 *
 * Reads are therefore synchronous against the mirror, and writes go to the
 * mirror immediately and to the server on a short debounce.
 */

/** Every setting the server stores for a user. */
export type UserPreferences = {
  theme: 'light' | 'dark';
  userLanguage: string;
  tasksEnabled: boolean;
  projectSortOrder: 'name' | 'date';
  claudePermissions: unknown;
  cursorPermissions: unknown;
  codexPermissions: unknown;
  opencodePermissions: unknown;
  antigravityPermissions: unknown;
  copilotPermissions: unknown;
  codeEditorSettings: unknown;
  uiPreferences: unknown;
  composerPreferences: unknown;
  selectedProvider: string;
};

export type UserPreferenceKey = keyof UserPreferences;

/**
 * Shell-global UI preferences shared across all machines in Unified React Shell.
 * (`toolTraceMode` lives in `@/shared/newUiMode` and is already global.)
 * Node-scoped preferences (`claudePermissions`, `codexPermissions`, `selectedProvider`,
 * `projectSortOrder`, etc.) stay isolated per node.
 */
export const SHELL_GLOBAL_PREFERENCE_KEYS: ReadonlySet<UserPreferenceKey> = new Set<UserPreferenceKey>([
  'theme',
  'userLanguage',
]);

export const SHELL_GLOBAL_PREFERENCES_STORAGE_KEY = 'codey.shell.global-preferences.v1';

/** Fired after any preference changes, from a local write or from a hydrate. */
export const USER_PREFERENCES_CHANGED_EVENT = 'user-preferences:changed';

/**
 * Long enough to collapse a burst of edits (dragging the font-size select,
 * toggling several switches) into one request, short enough that closing the
 * tab right after a change almost never loses it.
 */
const SERVER_WRITE_DEBOUNCE_MS = 400;

/**
 * The localStorage keys each preference was read from before this module.
 *
 * Kept so an existing install does not lose its settings on upgrade: on the
 * first hydrate, any key the server has never seen is seeded from its legacy
 * location and pushed up. Removing an entry here silently resets that setting
 * for every user who has not opened the app since the migration.
 */
const LEGACY_STORAGE_KEYS: Record<UserPreferenceKey, string> = {
  theme: 'theme',
  userLanguage: 'userLanguage',
  tasksEnabled: 'tasks-enabled',
  projectSortOrder: 'claude-settings',
  claudePermissions: 'claude-settings',
  cursorPermissions: 'cursor-tools-settings',
  codexPermissions: 'codex-settings',
  opencodePermissions: 'opencode-settings',
  antigravityPermissions: 'antigravity-settings',
  // Newer than the localStorage settings, so there is nothing to migrate.
  copilotPermissions: '',
  // Unused: the four code-editor settings never shared one key, so they are
  // read by readLegacyCodeEditorSettings instead.
  codeEditorSettings: '',
  uiPreferences: 'uiPreferences',
  // New explicit consent has no legacy, unscoped value to migrate.
  composerPreferences: '',
  selectedProvider: 'selected-provider',
};

const PREFERENCE_KEYS = Object.keys(LEGACY_STORAGE_KEYS) as UserPreferenceKey[];

export type PreferenceRecord = Partial<Record<UserPreferenceKey, unknown>>;

export type NodePreferencesStoreConfig = {
  storageKey: string;
  basePath: string;
  api: Pick<NodeApiClient, 'user'>;
  dispatchWindowEvent?: boolean;
  /**
   * When set (Unified Shell multi-node mode), SHELL_GLOBAL_PREFERENCE_KEYS share this mirror across nodes.
   * It takes a machine's value when it has none, and a choice made anywhere replaces it.
   */
  globalMirrorKey?: string;
  /** The shell's own store: this browser keeps it, no machine does. */
  localOnly?: boolean;
};

export type NodePreferencesStore = {
  read: <T>(key: UserPreferenceKey, fallback: T) => T;
  write: (key: UserPreferenceKey, value: unknown) => void;
  writeMany: (updates: PreferenceRecord) => void;
  subscribe: (listener: () => void) => () => void;
  hydrate: () => Promise<void>;
  hasHydrated: () => boolean;
  epoch: () => number;
  reset: () => void;
  dispose: () => void;
};

/** The stores sharing the shell-global values: a choice made through one reaches the readers of all. */
const globalValueStores = new Set<() => void>();

const isRecord = (value: unknown): value is Record<string, unknown> => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
);

function readStorageJson(key: string): PreferenceRecord {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? (parsed as PreferenceRecord) : {};
  } catch {
    return {};
  }
}

function writeStorageJson(key: string, value: PreferenceRecord): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // A full or unavailable localStorage costs the first-paint optimization,
    // not the setting itself — the server copy is authoritative.
  }
}

/**
 * Reads what a preference was stored under before this module existed.
 *
 * `claude-settings` held four settings in one blob, so `projectSortOrder` and
 * `claudePermissions` are pulled out of it separately.
 */
function readLegacyPreference(key: UserPreferenceKey): unknown {
  if (!LEGACY_STORAGE_KEYS[key]) return undefined;
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(LEGACY_STORAGE_KEYS[key]);
  } catch {
    return undefined;
  }

  if (raw === null) {
    return undefined;
  }

  if (key === 'theme' || key === 'userLanguage' || key === 'selectedProvider') {
    return raw;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }

  if (key === 'projectSortOrder') {
    return isRecord(parsed) ? parsed.projectSortOrder : undefined;
  }

  if (key === 'claudePermissions') {
    if (!isRecord(parsed)) {
      return undefined;
    }
    // The sort order rides along in the same legacy blob but is its own
    // preference now, so it is deliberately not copied into the permissions.
    const { allowedTools, disallowedTools, skipPermissions } = parsed;
    return { allowedTools, disallowedTools, skipPermissions };
  }

  return parsed;
}

/**
 * Reads the four code-editor settings, which never shared a single key.
 *
 * They were stored as four separate strings, so unlike every other legacy
 * value there is nothing to `JSON.parse` — hence the dedicated reader.
 */
function readLegacyCodeEditorSettings(): unknown {
  try {
    const wordWrap = localStorage.getItem(CODE_EDITOR_STORAGE_KEYS.wordWrap);
    const showMinimap = localStorage.getItem(CODE_EDITOR_STORAGE_KEYS.showMinimap);
    const lineNumbers = localStorage.getItem(CODE_EDITOR_STORAGE_KEYS.lineNumbers);
    const fontSize = localStorage.getItem(CODE_EDITOR_STORAGE_KEYS.fontSize);

    if (wordWrap === null && showMinimap === null && lineNumbers === null && fontSize === null) {
      return undefined;
    }

    const settings: Record<string, unknown> = {};
    if (wordWrap !== null) settings.wordWrap = wordWrap !== 'false';
    if (showMinimap !== null) settings.showMinimap = showMinimap !== 'false';
    if (lineNumbers !== null) settings.lineNumbers = lineNumbers !== 'false';
    if (fontSize !== null) settings.fontSize = fontSize;
    return settings;
  } catch {
    return undefined;
  }
}

/**
 * Creates a node-isolated preferences store with optional Shell-global
 * preference layering for `theme` and `userLanguage`.
 */
export function createNodePreferencesStore(config: NodePreferencesStoreConfig): NodePreferencesStore {
  const mirrorStorageKey = config.storageKey;
  const nodeApi = config.api;
  const dispatchWindowEvent = config.dispatchWindowEvent ?? false;
  const globalMirrorKey = config.globalMirrorKey;

  const listeners = new Set<() => void>();

  let preferences: PreferenceRecord = {};
  let pendingServerWrites: PreferenceRecord = {};
  let serverWriteTimer: ReturnType<typeof setTimeout> | null = null;
  let hasHydrated = false;
  // Invalidates a pending preference load when signing out or starting a newer load.
  let hydrationEpoch = 0;

  function readGlobalValue(key: UserPreferenceKey): unknown {
    if (!globalMirrorKey || !SHELL_GLOBAL_PREFERENCE_KEYS.has(key)) return undefined;
    if (typeof localStorage === 'undefined') return undefined;
    return readStorageJson(globalMirrorKey)[key];
  }

  /** Keeps the shell-global part of `updates`; tells whether there was one. */
  function writeGlobalValues(updates: PreferenceRecord): boolean {
    if (!globalMirrorKey || typeof localStorage === 'undefined') return false;
    const globalUpdates: PreferenceRecord = {};
    for (const [key, value] of Object.entries(updates) as Array<[UserPreferenceKey, unknown]>) {
      if (SHELL_GLOBAL_PREFERENCE_KEYS.has(key)) {
        globalUpdates[key] = value;
      }
    }
    if (Object.keys(globalUpdates).length === 0) return false;
    const current = readStorageJson(globalMirrorKey);
    writeStorageJson(globalMirrorKey, { ...current, ...globalUpdates });
    return true;
  }

  /** The shell-global values this machine has and the shell does not. */
  function unknownGlobalValues(): PreferenceRecord {
    if (!globalMirrorKey) return {};
    const known = readStorageJson(globalMirrorKey);
    return Object.fromEntries([...SHELL_GLOBAL_PREFERENCE_KEYS]
      .filter((key) => (known[key] ?? null) === null && (preferences[key] ?? null) !== null)
      .map((key) => [key, preferences[key]]));
  }

  /** Whether writing `value` would change nothing, here or in the shell. */
  function isCurrentValue(key: UserPreferenceKey, value: unknown): boolean {
    const wanted = JSON.stringify(value);
    if (JSON.stringify(preferences[key]) !== wanted) return false;
    return !globalMirrorKey || !SHELL_GLOBAL_PREFERENCE_KEYS.has(key)
      || JSON.stringify(readGlobalValue(key)) === wanted;
  }

  function readMirror(): PreferenceRecord {
    return readStorageJson(mirrorStorageKey);
  }

  function writeMirror(): void {
    writeStorageJson(mirrorStorageKey, preferences);
  }

  function notifyListeners(globalValuesChanged = false): void {
    if (globalValuesChanged) {
      for (const notifyStore of [...globalValueStores]) {
        notifyStore();
      }
      return;
    }
    for (const listener of listeners) {
      listener();
    }
    if (dispatchWindowEvent && typeof window !== 'undefined') {
      window.dispatchEvent(new Event(USER_PREFERENCES_CHANGED_EVENT));
    }
  }

  function flushServerWrites(): void {
    serverWriteTimer = null;
    const updates = pendingServerWrites;
    pendingServerWrites = {};

    if (Object.keys(updates).length === 0) {
      return;
    }

    // A save that fails must never surface as an unhandled rejection out of a
    // timer callback: the mirror already holds the value, and the next write
    // re-sends it.
    try {
      void nodeApi.user.savePreferences(updates as Record<string, unknown>).catch((error: unknown) => {
        console.error('Failed to save user preferences:', error);
      });
    } catch (error) {
      console.error('Failed to save user preferences:', error);
    }
  }

  function queueServerWrite(updates: PreferenceRecord): void {
    if (config.localOnly) {
      return;
    }
    pendingServerWrites = { ...pendingServerWrites, ...updates };

    if (serverWriteTimer !== null) {
      clearTimeout(serverWriteTimer);
    }
    serverWriteTimer = setTimeout(flushServerWrites, SERVER_WRITE_DEBOUNCE_MS);
  }

  function read<T>(key: UserPreferenceKey, fallback: T): T {
    if (globalMirrorKey && SHELL_GLOBAL_PREFERENCE_KEYS.has(key)) {
      const globalValue = readGlobalValue(key);
      if (globalValue !== undefined && globalValue !== null) {
        return globalValue as T;
      }
    }
    const value = preferences[key];
    return value === undefined || value === null ? fallback : (value as T);
  }

  function write(key: UserPreferenceKey, value: unknown): void {
    if (isCurrentValue(key, value)) {
      return;
    }

    preferences = { ...preferences, [key]: value };
    const globalValuesChanged = writeGlobalValues({ [key]: value });
    writeMirror();
    queueServerWrite({ [key]: value });
    notifyListeners(globalValuesChanged);
  }

  function writeMany(updates: PreferenceRecord): void {
    const changed: PreferenceRecord = {};
    for (const [key, value] of Object.entries(updates) as Array<[UserPreferenceKey, unknown]>) {
      if (!isCurrentValue(key, value)) {
        changed[key] = value;
      }
    }

    if (Object.keys(changed).length === 0) {
      return;
    }

    preferences = { ...preferences, ...changed };
    const globalValuesChanged = writeGlobalValues(changed);
    writeMirror();
    queueServerWrite(changed);
    notifyListeners(globalValuesChanged);
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  async function hydrate(): Promise<void> {
    if (config.localOnly) {
      return;
    }
    const currentEpoch = ++hydrationEpoch;
    let serverPreferences: PreferenceRecord = {};

    try {
      const response = await nodeApi.user.preferences();
      if (!response.ok || currentEpoch !== hydrationEpoch) return;
      const payload = (await response.json()) as { preferences?: unknown };
      if (isRecord(payload.preferences)) {
        serverPreferences = payload.preferences as PreferenceRecord;
      }
    } catch (error) {
      // Keep whatever the mirror holds; an offline load must still render the
      // user's own theme and language rather than snapping back to defaults.
      console.error('Failed to load user preferences:', error);
      return;
    }
    if (currentEpoch !== hydrationEpoch) return;

    const migrated: PreferenceRecord = {};
    for (const key of PREFERENCE_KEYS) {
      // Old unscoped keys do not identify a node. Leave them untouched and use
      // the node's authoritative server copy instead of guessing ownership.
      if (serverPreferences[key] !== undefined || config.basePath !== '/') {
        continue;
      }

      const legacyValue = key === 'codeEditorSettings'
        ? readLegacyCodeEditorSettings()
        : readLegacyPreference(key);

      if (legacyValue !== undefined) {
        migrated[key] = legacyValue;
      }
    }

    // Anything still queued for a key the server just answered for was computed
    // from pre-hydrate state and is now stale.
    for (const key of Object.keys(serverPreferences) as UserPreferenceKey[]) {
      delete pendingServerWrites[key];
    }

    preferences = { ...serverPreferences, ...migrated };
    hasHydrated = true;
    writeMirror();

    if (Object.keys(migrated).length > 0) {
      queueServerWrite(migrated);
    }

    notifyListeners(writeGlobalValues(unknownGlobalValues()));
  }

  function reset(): void {
    hydrationEpoch++;
    preferences = {};
    pendingServerWrites = {};
    hasHydrated = false;
    if (serverWriteTimer !== null) {
      clearTimeout(serverWriteTimer);
      serverWriteTimer = null;
    }
    try {
      localStorage.removeItem(mirrorStorageKey);
    } catch {
      // Nothing to do: the in-memory copy is already cleared.
    }
    notifyListeners();
  }

  function dispose(): void {
    hydrationEpoch++;
    if (serverWriteTimer !== null) {
      clearTimeout(serverWriteTimer);
      serverWriteTimer = null;
    }
    listeners.clear();
    globalValueStores.delete(notifyOwnListeners);
  }

  const notifyOwnListeners = () => notifyListeners();
  if (globalMirrorKey) {
    globalValueStores.add(notifyOwnListeners);
  }

  // The mirror is read at creation rather than on first use because the theme
  // and language readers run during module initialization, before any component
  // has mounted.
  if (typeof localStorage !== 'undefined') {
    preferences = readMirror();
  }

  return {
    read,
    write,
    writeMany,
    subscribe,
    hydrate,
    hasHydrated: () => hasHydrated,
    epoch: () => hydrationEpoch,
    reset,
    dispose,
  };
}

/**
 * The current deployment's settings, never another node's on the same origin:
 * the store of a page that serves one machine. In the Unified React Shell each
 * machine's transport has its own instead (`useNodeTransport().preferences`),
 * so helpers that read a preference take the store as a parameter; this one
 * then holds only the shell's language and theme.
 */
export const standalonePreferencesStore = createNodePreferencesStore({
  storageKey: deploymentStorageKey('user-preferences'),
  basePath: getDeploymentBasePath(),
  api,
  dispatchWindowEvent: true,
  ...(isUnifiedShell() ? { globalMirrorKey: SHELL_GLOBAL_PREFERENCES_STORAGE_KEY, localOnly: true } : {}),
});

/**
 * Reads one preference, or `fallback` when the user has never set it.
 *
 * Synchronous by design: callers include module-level initializers and
 * `useState` initial values that run before any fetch could resolve.
 */
export function readUserPreference<T>(key: UserPreferenceKey, fallback: T): T {
  return standalonePreferencesStore.read(key, fallback);
}

/** Writes one preference through to the mirror, the listeners and the server. */
export function writeUserPreference(key: UserPreferenceKey, value: unknown): void {
  standalonePreferencesStore.write(key, value);
}

/** Writes several preferences as one change, so listeners re-render once. */
export function writeUserPreferences(updates: PreferenceRecord): void {
  standalonePreferencesStore.writeMany(updates);
}

/** Subscribes to any preference change; returns the unsubscribe function. */
export function subscribeToUserPreferences(listener: () => void): () => void {
  return standalonePreferencesStore.subscribe(listener);
}

/**
 * Loads the server's copy and adopts it as the source of truth.
 */
export function hydrateUserPreferences(): Promise<void> {
  return standalonePreferencesStore.hydrate();
}

/** True once the server's copy has been read at least one time this session. */
export function hasHydratedUserPreferences(): boolean {
  return standalonePreferencesStore.hasHydrated();
}

/** Completion binds consent/configuration to this load epoch so an old login's state cannot authorize automatic requests. */
export function userPreferencesEpoch(): number {
  return standalonePreferencesStore.epoch();
}

/**
 * Drops the in-memory and mirrored copies on sign-out, so the next user on
 * this device does not start out looking at the previous user's settings.
 */
export function resetUserPreferences(): void {
  standalonePreferencesStore.reset();
}
