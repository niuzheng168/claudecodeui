import { api, authenticatedFetch, createAuthenticatedFetch, createNodeApi } from '@/shared/api';
import { expireAuthSession, getStoredAuthToken, isAuthTokenExpired } from '@/shared/authToken';
import {
  clearQueuedMessage,
  createNodeDraftStore,
  enqueueQueuedMessage,
  flushChatDraft,
  forgetQueuedMessage,
  holdQueuedMessage,
  hydrateChatDrafts,
  readDraftText,
  readQueuedMessage,
  readQueuedMessages,
  resetChatDrafts,
  subscribeToChatDrafts,
  writeDraftText,
  writeQueuedMessage,
} from '@/shared/chatDrafts';
import type { NodeDraftStore } from '@/shared/chatDrafts';
import { NodeConnectionPool } from '@/shared/transport/NodeConnectionPool';
import type { NodeConnectionPoolOptions } from '@/shared/transport/NodeConnectionPool';
import { createNodeSessionRunBuffer } from '@/shared/transport/NodeSessionRunBuffer';
import type {
  NodeId,
  NodeSessionActivityUpdate,
  NodeTransport,
  NodeTransportMeta,
  NodeTransportRegistry,
  NodeWebSocketHandle,
} from '@/shared/transport/types';
import type { ServerEvent } from '@/shared/types';
import {
  SHELL_GLOBAL_PREFERENCES_STORAGE_KEY,
  createNodePreferencesStore,
  hasHydratedUserPreferences,
  hydrateUserPreferences,
  readUserPreference,
  resetUserPreferences,
  subscribeToUserPreferences,
  userPreferencesEpoch,
  writeUserPreference,
  writeUserPreferences,
} from '@/shared/userSettings';
import type { NodePreferencesStore } from '@/shared/userSettings';
import {
  IS_PLATFORM,
  createSessionHistoryCache,
  deploymentStorageKey,
  getDeploymentBasePath,
  isCodeyPortalSso,
  normalizeDeploymentBasePath,
  resolveBasePathUrl,
  scopedStorageKey,
  setActiveNodeBasePath,
  withDeploymentBasePath,
} from '@/shared/utils';

const VALID_NODE_ID = /^[a-zA-Z0-9_-]+$/;

/**
 * Resolves the canonical gateway base path for a Portal node ID (e.g. `"/cloudcli/linux-gpu/"`).
 * Throws if `nodeId` contains path traversal or invalid characters.
 */
export function resolveNodeBasePath(nodeId: NodeId, gatewayPrefix = '/cloudcli'): string {
  if (!VALID_NODE_ID.test(nodeId)) {
    throw new Error(`Invalid nodeId: ${nodeId}`);
  }
  const cleanPrefix = gatewayPrefix.replace(/\/+$/, '') || '/cloudcli';
  return normalizeDeploymentBasePath(`${cleanPrefix}/${nodeId}`);
}

/**
 * Builds an absolute `ws://` or `wss://` URL for a node-scoped socket path (`/ws`, `/shell`, etc.).
 */
export function resolveNodeWsUrl(
  basePath: string,
  socketPath: string,
  isPortalSso: boolean,
): string | null {
  if (typeof window === 'undefined') return null;
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const resolvedPath = resolveBasePathUrl(basePath, socketPath);
  if (IS_PLATFORM || isPortalSso) {
    return `${protocol}//${window.location.host}${resolvedPath}`;
  }
  const token = getStoredAuthToken();
  if (!token) return null;
  if (isAuthTokenExpired(token)) {
    expireAuthSession();
    return null;
  }
  return `${protocol}//${window.location.host}${resolvedPath}?token=${encodeURIComponent(token)}`;
}

export type CreateNodeTransportOptions = {
  nodeId: NodeId;
  nodeName?: string;
  basePath?: string;
  gatewayPrefix?: string;
  isPortalSso?: boolean;
  owner?: string | null;
  pool?: NodeConnectionPool;
  registry?: Pick<NodeTransportRegistry, 'getTransport'>;
  onActivityUpdate?: (update: NodeSessionActivityUpdate) => void;
};

/**
 * Creates a node-scoped transport bundling HTTP fetch, typed API client,
 * pooled Chat WS handle, independent Shell WS opener, SSE opener,
 * and node-isolated drafts / preferences / historyCache / runBuffer.
 */
export function createNodeTransport(options: CreateNodeTransportOptions): NodeTransport {
  const { nodeId } = options;
  const nodeName = options.nodeName || nodeId;
  const basePath = options.basePath
    ? normalizeDeploymentBasePath(options.basePath)
    : resolveNodeBasePath(nodeId, options.gatewayPrefix);
  const isPortalSso = options.isPortalSso ?? true;

  const resolveUrl = (path: string): string => resolveBasePathUrl(basePath, path);
  const resolveWsUrl = (socketPath: string): string | null =>
    resolveNodeWsUrl(basePath, socketPath, isPortalSso);
  const storageKey = (key: string): string => scopedStorageKey(basePath, key);

  const nodeFetch = createAuthenticatedFetch({
    resolveUrl,
    isPortalSso,
    resolveNodeFetch: options.registry
      ? (targetNodeId) => options.registry!.getTransport(targetNodeId).fetch
      : undefined,
  });

  const nodeApi = createNodeApi(nodeFetch, resolveUrl, { isPortalSso });

  const ownsPool = !options.pool;
  const pool = options.pool ?? new NodeConnectionPool();
  const chatSocket = pool.getHandle(nodeId, () => resolveWsUrl('/ws'));

  const runBuffer = createNodeSessionRunBuffer({
    nodeId,
    chatSocket,
    onActivityUpdate: options.onActivityUpdate,
    onActiveRunsChange: (hasActive) => pool.setNodeActiveRuns(nodeId, hasActive),
  });

  const drafts = createNodeDraftStore({
    storageKey: storageKey('chat-drafts'),
    api: nodeApi,
    dispatchWindowEvent: false,
  });

  const preferences = createNodePreferencesStore({
    storageKey: storageKey('user-preferences'),
    basePath,
    api: nodeApi,
    dispatchWindowEvent: false,
    globalMirrorKey: isPortalSso ? SHELL_GLOBAL_PREFERENCES_STORAGE_KEY : undefined,
  });

  const createHistoryCache = (owner: string | null) =>
    createSessionHistoryCache(owner, { nodeId, basePath });

  const historyCache = createHistoryCache(options.owner ?? null);

  const openShellSocket = (): WebSocket | null => {
    const wsUrl = resolveWsUrl('/shell');
    if (!wsUrl) return null;
    return new WebSocket(wsUrl);
  };

  const openEventSource = (path: string): EventSource => {
    return new EventSource(resolveUrl(path));
  };

  const dispose = (): void => {
    runBuffer.dispose();
    drafts.dispose();
    preferences.dispose();
    historyCache.dispose();
    if (ownsPool) {
      pool.dispose();
    }
  };

  return {
    nodeId,
    nodeName,
    basePath,
    isPortalSso,
    resolveUrl,
    resolveWsUrl,
    storageKey,
    fetch: nodeFetch,
    api: nodeApi,
    chatSocket,
    openShellSocket,
    openEventSource,
    drafts,
    preferences,
    historyCache,
    createHistoryCache,
    runBuffer,
    dispose,
  };
}

export type CreateNodeTransportRegistryOptions = {
  gatewayPrefix?: string;
  isPortalSso?: boolean;
  owner?: string | null;
  poolOptions?: NodeConnectionPoolOptions;
  onActivityUpdate?: (update: NodeSessionActivityUpdate) => void;
};

/**
 * Registry caching one `NodeTransport` per `nodeId` backed by a single shared
 * `NodeConnectionPool` across the entire Unified React Shell.
 */
export function createNodeTransportRegistry(
  options: CreateNodeTransportRegistryOptions = {},
): NodeTransportRegistry & { readonly pool: NodeConnectionPool } {
  const pool = new NodeConnectionPool(options.poolOptions);
  const transports = new Map<NodeId, NodeTransport>();

  const registry: NodeTransportRegistry & { readonly pool: NodeConnectionPool } = {
    pool,
    getTransport(nodeId: NodeId, meta?: NodeTransportMeta): NodeTransport {
      const existing = transports.get(nodeId);
      if (existing) return existing;
      const created = createNodeTransport({
        nodeId,
        nodeName: meta?.nodeName,
        gatewayPrefix: options.gatewayPrefix,
        isPortalSso: options.isPortalSso ?? true,
        owner: options.owner ?? null,
        pool,
        registry,
        onActivityUpdate: options.onActivityUpdate,
      });
      transports.set(nodeId, created);
      return created;
    },
    hasTransport(nodeId: NodeId): boolean {
      return transports.has(nodeId);
    },
    listNodeIds(): readonly NodeId[] {
      return [...transports.keys()];
    },
    setActiveNode(nodeId: NodeId | null): void {
      pool.setActiveNode(nodeId);
      if (!nodeId) {
        setActiveNodeBasePath(null);
      } else {
        const existing = transports.get(nodeId);
        setActiveNodeBasePath(
          existing ? existing.basePath : resolveNodeBasePath(nodeId, options.gatewayPrefix),
        );
      }
    },
    getActiveNode(): NodeId | null {
      return pool.getActiveNode();
    },
    onEvent(listener: (nodeId: NodeId, event: ServerEvent) => void): () => void {
      return pool.onEvent(listener);
    },
    dispose(): void {
      setActiveNodeBasePath(null);
      for (const transport of transports.values()) {
        transport.dispose();
      }
      transports.clear();
      pool.dispose();
    },
  };

  return registry;
}

let standaloneTransportInstance: NodeTransport | null = null;

/**
 * Fallback transport used in standalone CloudCLI (`/`, `/cloudcli/<nodeId>/` popout,
 * legacy iframe) and legacy Vitest tests that do not wrap components in `NodeTransportProvider`.
 * Reads `getDeploymentBasePath()` dynamically so tests mutating `window.__CLOUDCLI_BASE_PATH__`
 * continue to behave identically.
 */
export function getStandaloneNodeTransport(): NodeTransport {
  if (standaloneTransportInstance) {
    return standaloneTransportInstance;
  }

  const noop = () => {};
  const standaloneChatSocket: NodeWebSocketHandle = {
    nodeId: 'standalone',
    getSocket: () => null,
    getStatus: () => 'idle',
    subscribe: () => noop,
    subscribeStatus: () => noop,
    send: () => false,
    reconnect: noop,
    acquire: () => noop,
  };

  const standaloneDrafts: NodeDraftStore = {
    readDraftText,
    writeDraftText,
    readQueuedMessage,
    readQueuedMessages,
    enqueueQueuedMessage,
    writeQueuedMessage,
    clearQueuedMessage,
    flushChatDraft,
    forgetQueuedMessage,
    holdQueuedMessage,
    subscribe: subscribeToChatDrafts,
    hydrate: hydrateChatDrafts,
    reset: resetChatDrafts,
    dispose: noop,
  };

  const standalonePreferences: NodePreferencesStore = {
    read: readUserPreference,
    write: writeUserPreference,
    writeMany: writeUserPreferences,
    subscribe: subscribeToUserPreferences,
    hydrate: hydrateUserPreferences,
    hasHydrated: hasHydratedUserPreferences,
    epoch: userPreferencesEpoch,
    reset: resetUserPreferences,
    dispose: noop,
  };

  const standaloneRunBuffer = createNodeSessionRunBuffer({ nodeId: 'standalone' });
  const standaloneHistoryCache = createSessionHistoryCache(null);

  const resolveUrl = (path: string) => withDeploymentBasePath(path);
  const resolveWsUrl = (socketPath: string) =>
    resolveNodeWsUrl(getDeploymentBasePath(), socketPath, isCodeyPortalSso());

  standaloneTransportInstance = {
    nodeId: 'standalone',
    nodeName: 'standalone',
    get basePath() {
      return getDeploymentBasePath();
    },
    get isPortalSso() {
      return isCodeyPortalSso();
    },
    resolveUrl,
    resolveWsUrl,
    storageKey: deploymentStorageKey,
    get fetch() {
      return authenticatedFetch;
    },
    get api() {
      return api;
    },
    chatSocket: standaloneChatSocket,
    openShellSocket: () => {
      const wsUrl = resolveWsUrl('/shell');
      return wsUrl ? new WebSocket(wsUrl) : null;
    },
    openEventSource: (path: string) => new EventSource(resolveUrl(path)),
    drafts: standaloneDrafts,
    preferences: standalonePreferences,
    historyCache: standaloneHistoryCache,
    createHistoryCache: (owner: string | null) => createSessionHistoryCache(owner),
    runBuffer: standaloneRunBuffer,
    dispose: noop,
  };

  return standaloneTransportInstance;
}
