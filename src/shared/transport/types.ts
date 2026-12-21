import type { ApiRequestOptions, NodeApiClient } from '@/shared/api';
import type { NodeDraftStore } from '@/shared/chatDrafts';
import type { ServerEvent } from '@/shared/types';
import type { NodePreferencesStore } from '@/shared/userSettings';
import type { NodeSessionHistoryCache } from '@/shared/utils';

export type NodeId = string;

export type NodeConnectionStatus = 'idle' | 'connecting' | 'connected' | 'disconnected';

export type WorkbenchRuntimePrincipal = {
  id: string;
  username: string;
  role: 'admin' | 'user';
  restricted?: boolean;
};

export type WorkbenchRuntimeConfig = {
  /** Portal API base path, typically "" (supports future reverse-proxy prefix). */
  portalApiBase: string;
  /** Node gateway prefix, currently "/cloudcli". */
  nodeGatewayPrefix: string;
  /** Shared session page prefix, currently "/shared-sessions". */
  sharedSessionPrefix: string;
  /** Logged-in principal summary injected by Portal runtime.js. */
  principal: WorkbenchRuntimePrincipal;
  /** Active immutable UI release identifier. */
  uiRelease: string;
  features: {
    automations: boolean;
    multiTabEditor: boolean;
    legacyFallbackUrl: string;
  };
};

export type NodeWebSocketHandle = {
  readonly nodeId: NodeId;
  getSocket: () => WebSocket | null;
  getStatus: () => NodeConnectionStatus;
  /** Synchronous dispatch per ServerEvent frame (never coalesced through React state). */
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  /** Subscribe to connection status & socket identity transitions. */
  subscribeStatus: (listener: (status: NodeConnectionStatus, ws: WebSocket | null) => void) => () => void;
  send: (message: unknown) => boolean;
  reconnect: () => void;
  /** Lease management for pooled connections. */
  acquire: () => () => void;
};

export type NodeSessionRunStatus = 'idle' | 'running' | 'waiting' | 'background';

export type NodeSessionRunSnapshot = {
  readonly sessionId: string;
  readonly revision: number;
  readonly status: NodeSessionRunStatus;
  readonly waitingForUser: boolean;
  readonly waitingKind?: 'permission' | 'question' | string;
  readonly outcome?: 'completed' | 'failed' | 'interrupted' | string;
  readonly lastActivityAt: number;
  readonly turnEndedAt?: number;
  readonly events: readonly ServerEvent[];
};

export type NodeSessionActivityUpdate = {
  nodeId: NodeId;
  sessionId: string;
  status: NodeSessionRunStatus;
  waitingForUser: boolean;
  waitingKind?: string;
  outcome?: string;
  lastActivityAt: number;
  turnEndedAt?: number;
};

export type NodeSessionRunBuffer = {
  readonly nodeId: NodeId;
  getSnapshot: (sessionId: string) => NodeSessionRunSnapshot;
  subscribe: (sessionId: string, listener: () => void) => () => void;
  pushEvent: (event: ServerEvent) => void;
  clear: (sessionId: string) => void;
  getActiveSessionIds: () => readonly string[];
  hasRunningOrWaiting: () => boolean;
  dispose: () => void;
};

export type NodeTransport = {
  readonly nodeId: NodeId;
  readonly nodeName: string;
  /** Normalized prefix ending in "/", e.g. "/cloudcli/linux-gpu/" or "/". */
  readonly basePath: string;
  /** Whether this transport runs under Portal Unified Shell SSO cookies. */
  readonly isPortalSso: boolean;

  /** Node-scoped replacement for global withDeploymentBasePath(). */
  resolveUrl: (path: string) => string;
  /** Builds an absolute ws(s):// URL for /ws, /shell, /plugin-ws/... */
  resolveWsUrl: (socketPath: string) => string | null;
  /** Node-scoped replacement for global deploymentStorageKey(). */
  storageKey: (key: string) => string;

  /** Fetch bound to this node; supports controlled cross-node options.apiBasePath or options.nodeId. */
  fetch: (url: string, options?: ApiRequestOptions) => Promise<Response>;
  /** Full typed CloudCLI API client bound to this node. */
  readonly api: NodeApiClient;

  /** Shared Chat WebSocket handle managed by NodeConnectionPool. */
  readonly chatSocket: NodeWebSocketHandle;
  /** Opens an independent Shell/PTY WebSocket (never shares the Chat socket). */
  openShellSocket: () => WebSocket | null;
  /** Opens a node-scoped EventSource (conversation search, git clone progress). */
  openEventSource: (path: string) => EventSource;

  /** Node-isolated persistence and streaming caches. */
  readonly drafts: NodeDraftStore;
  readonly preferences: NodePreferencesStore;
  readonly historyCache: NodeSessionHistoryCache;
  createHistoryCache: (owner: string | null) => NodeSessionHistoryCache;
  readonly runBuffer: NodeSessionRunBuffer;
  dispose: () => void;
};

export type NodeTransportMeta = {
  nodeName?: string;
};

export type NodeTransportRegistry = {
  getTransport: (nodeId: NodeId, meta?: NodeTransportMeta) => NodeTransport;
  hasTransport: (nodeId: NodeId) => boolean;
  listNodeIds: () => readonly NodeId[];
  setActiveNode: (nodeId: NodeId | null) => void;
  getActiveNode: () => NodeId | null;
  onEvent: (listener: (nodeId: NodeId, event: ServerEvent) => void) => () => void;
  dispose: () => void;
};
