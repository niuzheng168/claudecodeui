import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';

//----------------- PROJECT MEMORY ARCHIVE CONTRACTS ------------
/** A successful chronological prefix of filtered transcript pieces, verified by its SHA-256 chain. */
export type MemoryCheckpoint = { count: number; digest: string };
/** Durable metadata only: main's worker never retains conversation text in this job record. */
export type ProjectMemoryJob = {
  jobId: string; owner: string; project: string;
  source: { nodeId: string; sessionId: string; nativeSessionId: string; provider: string; archiveRevision: string; contentRevision: string };
  status: 'queued' | 'working' | 'retrying' | 'done' | 'cancelled' | 'failed';
  nextAt: number; attempts: number; lastError?: string;
};
export type ProjectMemoryMaintenanceJob = {
  jobId: string; owner: string; project: string;
  trigger: 'weekly' | 'manual';
  deep?: boolean;
  status: 'queued' | 'working' | 'retrying' | 'done' | 'cancelled' | 'failed';
  nextAt: number; attempts: number; lastError?: string;
  runId?: string;
};
export type MemoryStaleWarning = {
  reason: string;
  evidence?: string;
  commit?: string;
  detectedAt: number;
};
export type MaintenanceRunChange = {
  memoryId: string;
  action: 'merge' | 'rollup' | 'correct' | 'archive' | 'compact' | 'flag_stale' | 'promote_branch' | 'core_update' | 'create';
  beforeVersion: number | null;
  afterVersion: number | null;
  beforeArchived: boolean | null;
  afterArchived: boolean | null;
  beforeStaleWarning?: MemoryStaleWarning | null;
  afterStaleWarning?: MemoryStaleWarning | null;
  beforeBranch?: string | null;
  afterBranch?: string | null;
  reason: string;
  evidence?: Record<string, unknown> | null;
};
export type MaintenanceRunRecord = {
  runId: string;
  trigger: 'weekly' | 'manual';
  status: 'running' | 'completed' | 'partial' | 'failed' | 'rolled_back';
  codeNodeId?: string | null;
  defaultBranch?: string | null;
  verifiedCommit?: string | null;
  summary: string;
  stats: {
    merged: number;
    rolledUp: number;
    corrected: number;
    archived: number;
    compacted: number;
    flaggedManual: number;
    promotedBranch: number;
    pruned: number;
    probed: number;
  };
  startedAt: number;
  finishedAt?: number | null;
  changes?: MaintenanceRunChange[];
};

//----------------- HTTP RESPONSE SHAPES ------------
/**
 * Canonical success envelope used by backend APIs that return a structured payload.
 *
 * Use this for route handlers that need a stable `success/data` shape so frontend
 * consumers can parse responses consistently across endpoints.
 */
export type ApiSuccessShape<TData = unknown> = {
  success: true;
  data: TData;
};

/**
 * Generic plain-object record used when parsing loosely typed JSON payloads.
 *
 * Use this only after runtime shape checks, not as a replacement for validated
 * domain models.
 */
export type AnyRecord = Record<string, any>;

//----------------- CODEX APP-SERVER RPC CONTRACTS ------------
/** JSON-RPC correlation ID from the node-owned Codex process, never a session ID. */
export type CodexRpcRequestId = number | string;

/** Exactly one response to a server request; errors must not include private stderr. */
export type CodexRpcServerReply =
  | { result: AnyRecord }
  | { error: { code: number; message: string } };

/**
 * Read-only state returned by the verified desktop peer for one conversation.
 * Unlike a foreign app-server's disk snapshot, this is the owner's live state.
 * A null activeTurnId is idle, not permission to resume or acquire its writer.
 * Used by the Codex peer transport and runtime observation/steering adapters.
 */
export type CodexDesktopThreadState = {
  activeTurnId: string | null;
  cwd?: string;
};

// ---------------------------
//----------------- WEBSOCKET TRANSPORT TYPES ------------
/**
 * Minimal websocket client contract used by backend broadcaster services.
 *
 * Any transport object added to `connectedClients` must implement these two
 * members so shared services can safely send JSON strings and check whether the
 * socket is still open before broadcasting.
 */
export type RealtimeClientConnection = {
  readyState: number;
  send(data: string): void;
};

/**
 * Authenticated user payload attached to websocket upgrade requests.
 *
 * Platform and OSS auth flows currently use either `id` or `userId`; both are
 * represented here so websocket handlers can resolve a stable writer user id.
 */
export type AuthenticatedWebSocketUser = {
  id?: string | number;
  userId?: string | number;
  username?: string;
  [key: string]: unknown;
};

/**
 * HTTP upgrade request shape after websocket authentication succeeds.
 *
 * `verifyClient` populates `request.user` with the authenticated payload, and
 * downstream websocket handlers rely on this extended request type.
 */
export type AuthenticatedWebSocketRequest = IncomingMessage & {
  user?: AuthenticatedWebSocketUser;
};

// ---------------------------
//----------------- QUEUED CHAT DELIVERY ------------
/**
 * An authenticated user's persisted queue receipt. The exact serialized
 * claimToken is used for compare-and-set removal, so edits or a dispatcher
 * claim that win the race cannot be delivered again by immediate steering.
 */
export type QueuedSessionMessageRecord = {
  userId: number;
  sessionId: string;
  queuedMessage: unknown;
  claimToken: string;
  /** FIFO position for list-backed queues; legacy single-slot receipts omit it. */
  queueIndex?: number;
  /** Earlier receipt identities keep restores ordered even if other entries were deleted in flight. */
  queuePredecessors?: string[];
};

/** Explicit per-message draft mutations. Append is idempotent by message id;
 * removal compares the entire receipt and never rewrites another device's queue. */
export type QueuedMessageOperation = {
  kind: 'append' | 'remove';
  message: Record<string, unknown>;
};

// ---------------------------
//----------------- PROVIDER MESSAGE MODEL ------------
/**
 * Core providers statically defined in the baseline capability and registry maps.
 */
export type CoreLLMProvider = 'claude' | 'codex' | 'cursor' | 'opencode' | 'antigravity' | 'copilot';

/**
 * Built-in providers including native adapters and built-in ACP CLI dialects.
 */
export type BuiltinLLMProvider = CoreLLMProvider | 'gemini' | 'kiro';

/**
 * User-registered custom ACP provider identifiers (`acp-<name>`).
 */
export type CustomAcpProvider = `acp-${string}`;

/**
 * Providers supported by the unified server runtime (built-in native adapters,
 * built-in ACP dialects `gemini`/`kiro`, and custom `acp-*` agents).
 * Uses template-literal widening for the dynamic ACP dialects so existing
 * `Record<LLMProvider, ...>` maps and control-flow narrowing stay strictly valid
 * while still rejecting arbitrary non-provider strings.
 */
export type LLMProvider =
  | CoreLLMProvider
  | `gemini${string}`
  | `kiro${string}`
  | CustomAcpProvider;

/**
 * Backend-owned description of what one provider integration supports.
 */
export type ProviderCapabilities = {
  provider: LLMProvider;
  /** Permission modes the provider runtime understands, in cycle order. */
  permissionModes: string[];
  defaultPermissionMode: string;
  /** Whether image attachments can be included in a chat.send. */
  supportsImages: boolean;
  /** Whether general file attachments can be included in a chat.send. */
  supportsFiles: boolean;
  /** Whether an in-flight run can be cancelled via chat.abort. */
  supportsAbort: boolean;
  /** Whether interactive tool permission prompts can reach the UI. */
  supportsPermissionRequests: boolean;
  /** Whether the token-usage endpoint has data for this provider. */
  supportsTokenUsage: boolean;
  /** Whether the provider runtime can accept model-level reasoning effort. */
  supportsEffort: boolean;
  /** Reasoning-effort levels the runtime can pass on, weakest first. */
  effortLevels: string[];
  /** Whether an already-sent message can be replaced. */
  supportsMessageEditing: boolean;
  /** Whether a session's transcript can be branched into an independent one. */
  supportsSessionForking: boolean;
  /** Whether the provider can answer a question on the side. */
  supportsSideQuestions: boolean;
  /** Whether a message can be sent into a running turn (`chat.steer`). */
  supportsSteering: boolean;
  /** Whether a message sent while only background work runs can proceed without stopping it. */
  supportsSendingOverBackgroundWork: boolean;
  /** Whether a session's context can be cleared while keeping earlier history readable. */
  supportsContextClearing: boolean;
};

/**
 * Usage snapshot shared by provider runtimes, history readers and the usage
 * endpoint. `used` is the latest request's context (prompt plus output);
 * `sessionTokens` is cumulative spend, including repeated/cached input.
 * Never substitute cumulative spend for context when occupancy is unknown.
 * `total` is a reported context capacity, not a session spending limit.
 */
export type ProviderTokenUsage = {
  used: number;
  total?: number;
  sessionTokens?: number;
  contextUsageAvailable?: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheTokens?: number;
  breakdown: { input: number; output: number };
  unsupported?: boolean;
  message?: string;
};

/**
 * One selectable model row in a provider model catalog.
 */
export type ProviderModelOption = {
  value: string;
  label: string;
  description?: string;
  /** Retired IDs this node replaces in new-chat preferences, never in session history or requests. */
  replaces?: string[];
  /** Stable SQLite row id used only by model-management actions. */
  recordId?: number;
  /** True for user-created rows; false for immutable CloudCLI defaults. */
  isCustom?: boolean;
  /** Tokens the model's context holds, when its catalog reports it. */
  contextWindow?: number;
  effort?: {
    default?: string;
    values: {
      value: string;
      description?: string;
    }[];
  };
};

/**
 * Provider model catalog returned by `GET /api/providers/:provider/models`.
 */
export type ProviderModelsDefinition = {
  OPTIONS: ProviderModelOption[];
  DEFAULT: string;
  /** Shared Workspace UI uses this capability to distinguish managed Claude API routes from legacy native-login catalogs. */
  modelApiManaged?: boolean;
  /**
   * Reasoning-effort levels a custom entry of this catalog may declare, weakest
   * first; empty for providers without effort support. The Providers service
   * sets it on merged catalogs from the capability matrix, so the model
   * library offers the same levels on every machine. Adapter catalogs omit it.
   */
  EFFORT_LEVELS?: string[];
  /**
   * The user's "use only my models" flag for this provider, set by the
   * Providers service on merged catalogs. While it is true and at least one
   * custom model exists, `OPTIONS` holds only custom models and `DEFAULT` is
   * the first of them; with no custom models the built-ins are listed anyway.
   * Adapter catalogs omit it.
   */
  CUSTOM_MODELS_ONLY?: boolean;
};

/**
 * One persisted custom-model row in the provider model library.
 *
 * Provider modules use this shape at the database boundary. Predefined models
 * never use this type because they remain source-controlled in provider
 * adapters. `modelId` is sent to the provider runtime, while `model` is the
 * user-supplied display name shown in pickers.
 */
export type CustomProviderModelRecord = {
  recordId: number;
  provider: LLMProvider;
  modelId: string;
  model: string;
  sortOrder: number;
  /** NULL for rows that never declared effort levels, including pre-existing rows. */
  effort: CustomProviderModelEffort | null;
};

/**
 * Reasoning-effort levels a user declared for one custom model.
 *
 * `values` holds unique, non-empty level ids drawn from the levels the
 * provider's predefined models declare, and is never empty (an empty
 * declaration is stored as NULL). `default`, when present, is one of `values`
 * and documents the level the provider applies when the composer sends
 * `Default`, mirroring `ProviderModelOption['effort'].default`.
 */
export type CustomProviderModelEffort = {
  values: string[];
  default?: string;
};

/**
 * User-editable values accepted when creating or changing a custom model.
 *
 * `id` must be the exact provider-facing model identifier and cannot contain
 * whitespace. `model` is a concise display name. The provider is supplied by
 * the route path so a row can never be moved across providers accidentally.
 */
export type CustomProviderModelInput = {
  id: string;
  model: string;
  /**
   * Optional reasoning-effort declaration. `undefined` leaves stored metadata
   * untouched on update (and stores none on create) so clients that predate
   * effort metadata keep working; `null` clears it.
   */
  effort?: CustomProviderModelEffort | null;
};

// ---------------------------
//----------------- PROVIDER ACTIVE MODEL TYPES ------------
/**
 * Provider-neutral result for the model that is actively driving a session or
 * provider runtime at the time of lookup.
 *
 * `model` must always be populated. Provider adapters should use the
 * provider-specific lookup method requested by the caller, and only fall back
 * to the provider catalog `DEFAULT` value when the active model cannot be read.
 * `isFallback` marks that case, so a session really running on the catalog
 * default can be told apart from a lookup that found nothing.
 */
export type ProviderCurrentActiveModel = {
  model: string;
  isFallback?: boolean;
};

/**
 * Where a resolved session model came from.
 *
 * `session` means the app has recorded a model for this session (the user
 * picked one, or the session has been sent on at least once) and that value is
 * authoritative. `provider` means the session predates any app-recorded model
 * and the value was read back from the provider's own session state — the case
 * for sessions started directly in a provider CLI. `default` means neither was
 * available and the catalog default is standing in.
 *
 * Routes surface this so the frontend can tell a real selection apart from a
 * placeholder without re-deriving the precedence chain.
 */
export type ProviderSessionModelSource = 'session' | 'provider' | 'default';

/**
 * The model one session runs with, its persisted reasoning effort when one has
 * been recorded, and where the model answer came from.
 *
 * Returned by `providerModelsService.resolveSessionModel` and used by the
 * `/models`, `/cost` and `/status` commands, the active-model route, and the
 * composer's model picker so every surface agrees on one answer.
 */
export type ProviderSessionModel = {
  provider: LLMProvider;
  sessionId: string | null;
  model: string;
  /** NULL means this session has not recorded an effort choice yet. */
  effort: string | null;
  source: ProviderSessionModelSource;
};

/**
 * Message/event variants emitted by provider adapters and normalized transports.
 *
 * Keep this union in sync with event kinds produced by provider session adapters.
 */
export type MessageKind =
  | 'text'
  | 'tool_use'
  | 'tool_result'
  | 'thinking'
  | 'stream_delta'
  | 'stream_end'
  | 'error'
  | 'complete'
  | 'status'
  | 'permission_request'
  | 'permission_resolved'
  | 'permission_cancelled'
  | 'session_created'
  | 'history_truncated'
  | 'task_notification'
  | 'task_status';

/**
 * Event kinds added by the chat gateway layer on top of provider message kinds.
 *
 * These are app-level realtime events (subscription acks, sidebar deltas,
 * project loading progress, protocol failures, scheduled-message changes) that
 * are not produced by any provider adapter. Together with `MessageKind` they
 * form the complete set of `kind` values a websocket client can receive, so
 * the frontend only ever needs one kind-based switch.
 */
export type GatewayEventKind =
  | 'chat_subscribed'
  | 'chat_steer_result'
  | 'session_upserted'
  | 'loading_progress'
  | 'protocol_error'
  | 'side_question'
  | 'scheduled_messages_changed'
  | 'pr_auto_drive_changed';

/**
 * Complete set of `kind` values emitted to websocket clients.
 *
 * Every server-to-client websocket frame carries a `kind` from this union.
 * Provider runtimes emit `MessageKind` values; gateway services emit
 * `GatewayEventKind` values.
 */
export type ServerEventKind = MessageKind | GatewayEventKind;

// ---------------------------
//----------------- SIDE QUESTION TYPES ------------
/**
 * Status of a side question being answered on the side in parallel.
 */
export type SideQuestionStatus = 'running' | 'done' | 'error';

/**
 * A question asked while a session runs, with its answer accumulated as it streams.
 *
 * Side questions run independently on the provider's runtime and are never
 * part of the main conversation history. The client can inspect their state
 * in real time and dismiss them if needed.
 */
export type SideQuestion = {
  id: string;
  sessionId: string;        // app session id
  question: string;
  answer: string;           // '' until text arrives; partial while running
  status: SideQuestionStatus;
  error: string | null;
  model: string | null;
  createdAt: string;        // ISO
  finishedAt: string | null;
};

/**
 * Real-time event for side question state changes, broadcast to all chat clients.
 *
 * `started` and `done` include the whole row; `delta` carries incremental text;
 * `error` marks failure and may carry the existing row on a duplicate id or null
 * on other refusals. `dismissed` is sent when a side question is dismissed,
 * running or not, so every tab drops the id instead of leaving it pending
 * until a full reload. Every event is broadcast to every connected chat client
 * so side-by-side tabs stay in sync.
 */
export type SideQuestionEvent = {
  kind: 'side_question';
  sessionId: string;            // app session id
  sideQuestionId: string;
  phase: 'started' | 'delta' | 'done' | 'error' | 'dismissed';
  text?: string;                // delta only: the next piece of the answer
  error?: string;               // error only
  sideQuestion?: SideQuestion;  // started, done, and error when a row exists: the whole row
  timestamp: string;            // ISO, when the server sent it
};

/**
 * Request payload for asking a side question on the provider runtime.
 *
 * `appSessionId` is the user-facing session being asked about; `providerSessionId`
 * is the provider's own native session id needed for context (or null). `projectPath`
 * is the working directory for read-only tools. `model` is what the client asked for.
 */
export type SideQuestionRequest = {
  appSessionId: string;
  providerSessionId: string | null;
  projectPath: string | null;
  question: string;
  model: string | null;     // what the client asked for
  signal: AbortSignal;
};

/**
 * Output callbacks of a side question.
 *
 * Implementations call `delta(text)` each time a piece of the answer arrives,
 * and `forked(providerSessionId)` once if they answer on a copy of the
 * conversation, with the copy's own provider-native id.
 */
export type SideQuestionSink = {
  delta(text: string): void;
  forked?(providerSessionId: string): void;
};

/**
 * Result of asking a side question on the provider runtime.
 *
 * `status: 'done'` carries the complete final answer; `status: 'error'` carries
 * what text was delivered before failure plus the error message.
 */
export type SideQuestionOutcome =
  | { status: 'done'; answer: string }
  | { status: 'error'; error: string; answer: string };

/**
 * Side-question capability of a provider runtime.
 *
 * The service layer calls this method on the runtime to ask a question on the
 * side while a session is active, using whatever path the provider's own
 * runtime implements. It never rejects: all failures are returned as error
 * outcomes.
 */
export type SideQuestionRuntime = {
  askSideQuestion(provider: LLMProvider, request: SideQuestionRequest, sink: SideQuestionSink): Promise<SideQuestionOutcome>;
};

/**
 * The one place a side question's mutable state lives.
 *
 * It holds `SideQuestion` objects directly, so the service, the history
 * route and the websocket handler all read and write the same object and no
 * row-to-wire mapping is needed. Side questions are deliberately in memory
 * only: a CloudCLI restart is a clean slate, and `createdAt`/`finishedAt` are
 * ISO strings, not database timestamps. Used by
 * `server/modules/providers/services/side-questions.store.ts` (the only
 * implementation) and `side-questions.service.ts` (the only consumer).
 */
export type InMemorySideQuestionsStore = {
  /** Inserts a fresh question as `running` and returns it. */
  create(input: {
    id: string;
    sessionId: string;
    question: string;
    model: string | null;
  }): SideQuestion;
  /** The whole question, whatever its status, or null once deleted. */
  getById(id: string): SideQuestion | null;
  /** Appends streamed text to the answer; a no-op once deleted. */
  appendAnswer(id: string, text: string): void;
  /** Settles a running question; a no-op once deleted. */
  finish(id: string, outcome: SideQuestionOutcome): void;
  /** The session's questions, oldest first. */
  listForSession(sessionId: string): SideQuestion[];
  /** Deletes one question of one session. Reports whether anything went. */
  delete(sessionId: string, id: string): boolean;
};

/** The owning project as it appears inside a `session_upserted` delta. */
export type SessionUpsertedProject = {
  projectId: string;
  path: string;
  fullPath: string;
  displayName: string;
  isStarred: boolean;
};

/**
 * The `session_upserted` sidebar delta, built only by
 * `modules/websocket/services/session-upsert-broadcast.service.ts`.
 *
 * Typed rather than assembled as an untyped object literal because the payload
 * used to be built in two places and silently drifted apart: one copy set
 * `providerSessionId` and the other did not, and nothing could detect it.
 *
 * `providerSessionId` is how a client recognises that a row it is currently
 * showing has been merged into its canonical app-session row, so it is always
 * present — `null` only while the provider has not reported an id yet.
 */
export type SessionUpsertedEvent = {
  kind: 'session_upserted';
  sessionId: string;
  providerSessionId: string | null;
  provider: LLMProvider;
  session: {
    id: string;
    summary: string;
    messageCount: number;
    lastActivity: string;
    parentSessionId: string | null;
    /** App-facing parent id; null for a session without a recorded fork source. */
    forkedFromSessionId?: string | null;
    /** Active ancestors outside the current page, for the Projects tree only. */
    forkAncestors?: SessionForkAncestor[];
    /** True while an Antigravity session is still owned by Antigravity Desktop; false once detached into Codey SDK. */
    desktopOwned?: boolean;
  };
  project: SessionUpsertedProject | null;
  timestamp: string;
};

/**
 * Minimal ancestor context for the Projects sidebar, shared by the database,
 * projects and WebSocket modules. IDs are canonical app IDs. Only active
 * ancestors in the same project and provider are included. These rows do not
 * belong to the paginated session slice and must not advance its offset.
 */
export type SessionForkAncestor = {
  id: string;
  provider: LLMProvider;
  summary: string;
  lastActivity: string;
  forkedFromSessionId: string | null;
};

//----------------- SESSION PINS ------------

/**
 * A visible pinned session joined to its owning project by the Database module.
 * Providers converts it to a sidebar summary without reading transcripts or
 * depending on project pagination. IDs are stable app IDs. The database returns
 * these records in newest-pin-first order, independently of session activity.
 * Nullable project fields support sessions whose project was removed.
 */
export type SessionPinRecord = {
  session_id: string;
  /** Canonical app parent id, used with bounded active ancestry in pin summaries. */
  forked_from_session_id: string | null;
  parent_session_id: string | null;
  provider: LLMProvider;
  project_id: string | null;
  project_path: string | null;
  jsonl_path?: string | null;
  custom_project_name: string | null;
  custom_name: string | null;
  last_activity: string | null;
};

// ---------------------------

/**
 * One earlier part of a conversation whose context was cleared, shared by the
 * database module (which records it) and the providers module (which reads it
 * back as history). `providerSessionId` and `jsonlPath` address the provider
 * transcript the session ran on before the clear; `jsonlPath` is null when the
 * provider keeps no per-session file. `clearedAt` is an ISO timestamp and is
 * where the "context cleared" marker sits in the stitched history. Segments
 * are read-only: nothing resumes, edits or forks from them.
 */
export type ClearedContextSegment = {
  providerSessionId: string;
  jsonlPath: string | null;
  clearedAt: string;
};

/**
 * Provider-neutral message envelope used in REST responses and realtime channels.
 *
 * Every provider-specific message must be converted into this shape before being
 * emitted outside provider-specific modules.
 */
/**
 * A compaction, as the transcript records it.
 *
 * `running` is the status the CLI sends when it starts compacting, `done` the
 * boundary it sends when it has, `failed` a compaction that did not finish.
 * The token counts and duration only come with a boundary.
 */
export type CompactionInfo = {
  phase: 'running' | 'done' | 'failed';
  /** Whether the user asked for it or the context window did. */
  trigger?: 'manual' | 'auto';
  /** Tokens the conversation held before and after, when the boundary reports them. */
  preTokens?: number;
  postTokens?: number;
  durationMs?: number;
  error?: string | null;
};

export type NormalizedMessage = {
  id: string;
  /** Opaque identity of one submitted user input, preserved from native clientId for exact live/history reconciliation. Scoped to this provider/session; grants no edit, retry or execution ownership. */
  clientMessageId?: string;
  /** Native transcript position, independent of websocket arrival time and synthetic history timestamps. Not an edit anchor. */
  nativePosition?: NativeTranscriptPosition;
  /**
   * The provider's own identifier for the transcript row this message came
   * from, when the provider has stable per-row identity (today: Claude's
   * `uuid`). It is what "edit this message" and "fork from here" address, so it
   * has to survive a reload — never a value this app synthesized.
   */
  transcriptAnchorId?: string;
  /** Fork-only cut point; does not imply that the source supports editing/rewinding. */
  forkAnchorId?: string;
  sessionId: string;
  timestamp: string;
  provider: LLMProvider;
  kind: MessageKind;
  /**
   * Monotonic per-run sequence number assigned by the chat run registry when a
   * live event is forwarded to the websocket. History messages loaded over
   * REST do not carry it. Clients use it with `chat.subscribe` to replay only
   * the live events they missed across websocket reconnects.
   */
  seq?: number;
  /** Opaque gateway run identity, used to bind in-flight corrections to the run the user saw. */
  runId?: string;
  role?: 'user' | 'assistant';
  content?: string;
  /**
   * The model that produced this assistant message, as the provider reported
   * it on the transcript row (today: Claude's `message.model`, e.g.
   * `claude-opus-5`). Absent on user turns — no provider records which model a
   * request went out with — and absent when the provider named a placeholder
   * such as `<synthetic>`, so a locally-fabricated notice is never labelled
   * with a model it did not run on.
   */
  model?: string;
  /**
   * Optional display-oriented metadata used by providers that need to expose
   * richer transcript artifacts without introducing a brand-new message kind.
   *
   * Current Claude usage:
   * - local slash commands expose parsed command fields
   * - compact summaries are flagged so the UI can treat them differently later
   */
  displayText?: string;
  commandName?: string;
  commandMessage?: string;
  commandArgs?: string;
  isLocalCommand?: boolean;
  isLocalCommandStdout?: boolean;
  isCompactSummary?: boolean;
  /** Set on the row that stands in for a compaction, so the UI can draw it as one. */
  compact?: CompactionInfo;
  /**
   * Set on the row marking where the session's context was cleared: the model
   * remembers nothing above it. Synthesized by the sessions service between
   * two parts of a conversation, never read from a provider transcript.
   */
  contextCleared?: boolean;
  images?: unknown;
  /** Non-image files attached to a user turn after provider history normalization. */
  files?: unknown;
  toolName?: string;
  toolInput?: unknown;
  toolId?: string;
  toolResult?: {
    content?: string;
    isError?: boolean;
    toolUseResult?: unknown;
  };
  isError?: boolean;
  text?: string;
  tokens?: number;
  canInterrupt?: boolean;
  /** Whether the owning runtime can accept input in this same running turn. */
  canSteer?: boolean;
  /** The gateway can atomically consume a queued message before steering this run. */
  canSteerQueued?: boolean;
  requestId?: string;
  input?: unknown;
  context?: unknown;
  reason?: string;
  newSessionId?: string;
  status?: string;
  summary?: string;
  tokenBudget?: unknown;
  /**
   * Timeline of everything a subagent did, attached to the `tool_use` that
   * spawned it. Present for Claude `Agent`/`Task` calls and Codex
   * `spawn_agent` calls; absent for every other tool.
   */
  subagentTools?: SubagentActivity[];
  /** Identity and lifecycle of the subagent this `tool_use` spawned. */
  subagent?: SubagentInfo;
  /** The workflow run this `tool_use` launched, read from its journal on disk. */
  workflow?: WorkflowInfo;
  /** Stored memory the reply drew on, when the provider reports it. */
  memoryCitations?: MemoryCitation[];
  toolUseResult?: unknown;
  sequence?: number;
  rowid?: number;
  /**
   * `task_status` fields: one lifecycle event of a background task the live
   * run is tracking. `taskId` is the provider's task handle; `toolUseId` names
   * the call that launched it and is absent on `updated`, which the SDK keys by
   * task id alone. `status` and `summary` above carry the event's own.
   */
  event?: 'started' | 'progress' | 'updated' | 'notification';
  taskId?: string;
  toolUseId?: string;
  taskType?: string;
  workflowName?: string;
  description?: string;
  usage?: TaskUsage;
  outputFile?: string;
  /** A workflow's `progress` only: where each agent the run spawned stands. */
  agents?: WorkflowAgentProgress[];
  [key: string]: unknown;
};

/**
 * Codex's canonical item order within one native turn, shared by its history
 * reader and live observer. `itemIndex` counts all native items, including
 * those not rendered. `turnStartedAt` is an ISO timestamp used only to order
 * different turns; same-turn items must never be ordered by their display
 * timestamps. The position is scoped to one provider/session and grants no
 * mutation or execution ownership.
 */
export type NativeTranscriptPosition = {
  turnId: string;
  turnStartedAt: string;
  itemIndex: number;
  /** Native item identity and the opaque cursor immediately before it, for inclusive replay. */
  itemId?: string;
  /** Undefined on older backends without item pagination; null identifies the first item. */
  cursor?: string | null;
  /** Page-local native ordering domain; negative indexes are valid within this signed cursor chain. */
  orderScope?: string;
};

/** Internal native page request, reconstructed from a server-signed cursor rather than query JSON. */
export type CodexHistoryPageRequest = {
  direction: 'asc' | 'desc';
  cursor: string | null;
  index: number;
  orderScope: string;
  limit: number;
};

/**
 * What a background task has spent so far, as the CLI reports it on
 * `task_progress` and `task_notification`.
 */
export type TaskUsage = {
  totalTokens: number;
  toolUses: number;
  durationMs: number;
};

/**
 * One background task a live session still has outstanding — a spawned
 * agent, a workflow run or a backgrounded command — as the runtime tracks it
 * from the stream's `task_started` until the event that settles it.
 *
 * `taskId` is the handle a stop request names; `toolUseId` is the call that
 * launched it, which is how the client pairs the task with its card.
 * `startedAt` is the server clock at `task_started`, so a session whose turn
 * has ended can still report how long its work has been going.
 */
export type BackgroundTaskSummary = {
  taskId: string;
  toolUseId: string;
  taskType: string;
  description: string;
  workflowName?: string;
  startedAt: number;
  /**
   * The task was launched by a subagent or workflow agent, not by the
   * session's own turn: its `toolUseId` names a call in that agent's
   * transcript, so no card in this session's transcript matches it. Listed so
   * it can still be stopped; not counted as the session's own work.
   */
  nested?: boolean;
  /**
   * False when the task lives in a foreign process (Claude Desktop or a
   * terminal CLI) that CloudCLI cannot stop via the SDK. Omitted for CloudCLI's
   * own SDK-owned tasks, which are stoppable by default.
   */
  canStop?: boolean;
};

/**
 * A task a live session scheduled for itself — CronCreate, ScheduleWakeup or
 * /loop — as the Claude Code process serving it reports at the end of every
 * turn. The task lives in that process: it starts a turn of its own when it
 * is due, and ends with the process.
 *
 * `since` is the server clock when the process first reported the task.
 */
export type ScheduledTaskSummary = {
  id: string;
  /** Cron expression in the node's local time, e.g. "3-59/10 * * * *". */
  schedule: string;
  /** False for a one-shot, which fires once and is gone. */
  recurring: boolean;
  /** What the task submits when it fires, clipped. */
  prompt: string;
  since: number;
};

/**
 * Where one agent of a running workflow stands, as the SDK reports it on the
 * run's `task_progress` events.
 *
 * An entry the script has queued but not yet started has no `agentId` and is
 * identified by `index` alone; once the agent runs, `agentId` names the
 * transcript it writes. `lastToolName` and `lastToolSummary` are the agent's
 * own latest tool call — unlike the event's task-level `last_tool_name`, which
 * for a workflow is the current agent's label.
 */
export type WorkflowAgentProgress = {
  index: number;
  label?: string;
  /** The title of the script phase the agent runs under, when it has one. */
  phase?: string;
  agentId?: string;
  model?: string;
  state: 'queued' | 'running' | 'done' | 'failed';
  startedAt?: number;
  lastToolName?: string;
  lastToolSummary?: string;
  promptPreview?: string;
  tokens?: number;
  toolCalls?: number;
  durationMs?: number;
  resultPreview?: string;
};

/**
 * One workflow agent's recorded timeline, read from its transcript on demand
 * when the card is opened — the SDK never streams an agent's own rows to the
 * parent session, so this is the only way to see what it did.
 *
 * `activityCount` is the full length of the timeline; `activity` is capped
 * for transport like a subagent's `subagentTools`.
 */
export type WorkflowAgentActivity = {
  agent: {
    id: string;
    label?: string;
    model?: string;
    status: 'running' | 'completed' | 'failed' | 'stopped';
  };
  activity: SubagentActivity[];
  activityCount: number;
};

/**
 * One agent a workflow run spawned, as its journal records it.
 *
 * `label` and `phase` are whatever the script passed when it spawned the
 * agent; older scripts passed neither. An agent with a `started` record and no
 * `result` or `failed` one is still running as far as the journal knows.
 */
export type WorkflowAgentInfo = {
  id: string;
  label?: string;
  phase?: string;
  /** `stopped` is an agent the journal never settled although the run itself has — abandoned by a stop or a resume that re-ran the step. */
  status: 'running' | 'completed' | 'failed' | 'stopped';
};

/**
 * A `Workflow` tool call's run, attached to the `tool_use` that launched it.
 *
 * `status` follows the same rule as a background agent's: the task
 * notification's word when one exists, else `running` only while the process
 * that launched it is still up, else `stopped`. The agent list and counts come
 * from `<transcriptDir>/journal.jsonl`; both are empty when the run left no
 * journal behind (a fork copies only the parent's transcript).
 */
export type WorkflowInfo = {
  runId: string;
  name: string;
  description?: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  agents: WorkflowAgentInfo[];
  agentCounts: { total: number; completed: number; failed: number; running: number; stopped: number };
  scriptPath?: string;
};

/**
 * One stored memory an assistant reply drew on.
 *
 * Codex appends these to a reply that used its memory files, naming the file
 * and line range it read plus a short note on what it took from there. The
 * transcript shows them as a footnote so a memory-derived claim is traceable
 * rather than arriving as an unattributed assertion.
 */
export type MemoryCitation = {
  /** File and line range that was read, e.g. `MEMORY.md:137-142`. */
  source: string;
  /** What the reply took from that range, when the provider states it. */
  note?: string;
};

/**
 * One entry in a subagent's recorded timeline.
 *
 * Providers store a subagent's work in a separate transcript (Claude:
 * `<session>/subagents/agent-<id>.jsonl`; Codex: a sibling rollout keyed by
 * `agent_thread_id`). Both are flattened into this shape so the transcript can
 * replay a subagent's run with the same renderers the main thread uses.
 *
 * `kind` decides which fields matter: `tool` uses the tool fields, `text`,
 * `thinking` and `user` use `content`. Consumers must not assume tool fields
 * exist on the text kinds. `user` is a turn the agent was sent — its task, or a
 * follow-up from the agent that spawned it — and only the full-transcript
 * reader emits it; the timeline history attaches is the agent's own work.
 */
export type SubagentActivity = {
  kind: 'tool' | 'text' | 'thinking' | 'user';
  timestamp?: string;
  /** Tool-call identity; only set when `kind` is `tool`. */
  toolId?: string;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: { content?: string; isError?: boolean } | null;
  /**
   * The agent this tool call spawned, when it spawned one: the id its own
   * transcript is read by, so a nested agent can be opened from its parent's.
   */
  agentId?: string;
  /** Message body; only set when `kind` is `text`, `thinking` or `user`. */
  content?: string;
};

/**
 * Where an agent stands as its full-transcript reader can tell. `unknown` is
 * an agent whose transcript exists but nothing says whether it is still
 * going — no launch row, no notification, no live process to ask.
 */
export type SubagentTranscriptStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'unknown';

/** Which slice of an agent's transcript to read: from `offset`, or the newest `tail` entries. */
export type SubagentTranscriptPageRequest = {
  offset: number;
  limit: number;
  tail?: number;
};

/**
 * One page of a subagent's full transcript, read on demand when its viewer
 * opens. Unlike the `subagentTools` preview history attaches, nothing is left
 * out: the viewer pages through every entry, `nextOffset` naming the next page
 * (null once the page reaches the end), and each entry is cut only at a cap
 * far above the preview's.
 */
export type SubagentTranscript = {
  agentId: string;
  status: SubagentTranscriptStatus;
  activity: SubagentActivity[];
  total: number;
  offset: number;
  nextOffset: number | null;
  /** The task the agent was given, when the transcript records it. */
  prompt?: string;
  description?: string;
  model?: string;
  /** Agent type (Claude) or nickname (Codex), when the provider records one. */
  name?: string;
};

/**
 * The tail of a backgrounded command's output file, read for the viewer that
 * follows it. `size` is the file's whole length, `truncated` says `content`
 * starts partway into it, and `status` is the command's own as the session's
 * transcript reports it.
 */
export type BackgroundTaskOutput = {
  taskId: string;
  status: SubagentTranscriptStatus;
  outputFile: string;
  content: string;
  truncated: boolean;
  size: number;
};

/**
 * Identity and lifecycle of one spawned subagent, normalized across providers.
 *
 * `status` is `running` until the call that spawned the agent resolves. After
 * that it is whatever the provider reported — Claude's task notification
 * carries one — and `completed` when the provider reported nothing. A failed
 * tool call *inside* the agent is not a failed agent, so it is never inferred
 * from the transcript. A background agent whose session process ended before
 * it reported is `stopped`: no outcome exists and none is coming.
 */
export type SubagentInfo = {
  /** Provider-native agent id — Claude `agentId`, Codex `agent_thread_id`. */
  id: string;
  /** Human-facing label: Claude's agent type, or Codex's assigned nickname. */
  name?: string;
  /** Agent type/preset when the provider records one (Claude `agentType`). */
  type?: string;
  /** One-line task summary shown in the collapsed header. */
  description?: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  /** Model the subagent ran on, when the provider records it. */
  model?: string;
  /**
   * How many activities the agent actually recorded. It exceeds
   * `subagentTools.length` when a long run was truncated for transport, which
   * lets the UI say so instead of silently showing a partial timeline.
   */
  activityCount?: number;
};

//----------------- PATCH FILE CHANGES ------------
/**
 * What one `apply_patch` call does to one file, as before/after text rebuilt
 * from its hunks. Both sides hold only the patched regions and their context,
 * never the whole file. Produced by `parseApplyPatch` in `shared/utils.ts` for
 * the Codex and Copilot history readers.
 */
export type PatchFileChange = {
  filePath: string;
  /** `add` and `delete` are rendered as a whole-file write/removal. */
  changeType: 'add' | 'update' | 'delete';
  oldText: string;
  newText: string;
};

// ---------------------------
//----------------- CODEX GOAL COMMANDS ------------

/**
 * Native persisted goal returned by Codex app-server. Usage and status are
 * authoritative; Codey must not invent a budget or implement its own retry loop.
 * The native thread id stays inside the providers module.
 */
export type CodexGoal = {
  threadId: string;
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
};

/**
 * Parsed explicit /goal operation. Only set/resume may start work and must go
 * through the chat run registry. Read/control operations never submit a prompt.
 */
export type CodexGoalCommand =
  | { action: 'get' | 'help' | 'edit' | 'pause' | 'resume' | 'clear' }
  | { action: 'set'; objective: string; tokenBudget?: number }
  | { action: 'budget'; tokenBudget: number | null };

/**
 * Result of the authenticated goal-control endpoint, addressed by an app
 * session id. An optional draft fills the composer without submitting work.
 */
export type CodexGoalCommandResult = {
  goal: Omit<CodexGoal, 'threadId'> | null;
  message: string;
  draft?: string;
};

export type AntigravitySwarmMemberStatus = 'working' | 'waiting' | 'stopped' | 'killed';

export type AntigravitySwarmMember = {
  name: string;
  role: string;
  model: string;
  status: AntigravitySwarmMemberStatus;
  wakeMode: string;
  lastReadSeq: number;
  unreadCount: number;
  killed: boolean;
  stepCount: number;
  lastActivity?: string;
  lastError?: string;
  channels?: string[];
};

export type AntigravitySwarmPost = {
  seq: number;
  agent: string;
  text: string;
  time: string;
  kind?: string;
  channel?: string;
  mentions: string[];
};

export type AntigravitySwarmOverview = {
  headline?: string;
  phase?: { label: string; index?: number; total?: number };
  workstreams?: Array<{
    id: string;
    title: string;
    owners?: string[];
    state: string;
    note?: string;
  }>;
  attention?: Array<{
    id: string;
    kind: string;
    severity: string;
    title: string;
    why?: string;
  }>;
};

export type AntigravitySwarmSnapshot = {
  title: string;
  source: 'sdk' | 'desktop';
  boardHead: number;
  channels: string[];
  members: AntigravitySwarmMember[];
  posts: AntigravitySwarmPost[];
  overview?: AntigravitySwarmOverview | null;
};

export type AntigravitySwarmMemberMessage = {
  stepIndex: number;
  source: string;
  type: string;
  status: string;
  createdAt?: string;
  content: string;
  toolNames?: string[];
};

export type AntigravitySwarmQueryResult = {
  swarm: AntigravitySwarmSnapshot | null;
  memberName?: string;
  memberMessages?: AntigravitySwarmMemberMessage[];
};

// ---------------------------

/**
 * Output gateway shared by WebSocket and SSE provider runs.
 *
 * Runtime adapters only depend on this structural surface, which keeps them
 * independent from the transport that ultimately delivers normalized events.
 */
export type ProviderRuntimeWriter = {
  send(data: unknown): void;
  setSessionId?(sessionId: string): void;
  userId?: string | number | null;
  isWebSocketWriter?: boolean;
  /** Still read by the Codex transports, which send objects unserialized to object-accepting writers. */
  isSSEStreamWriter?: boolean;
};

// ---------------------------
//----------------- NEW SESSION NAMING ------------
/**
 * Provider-runtime notification that one newly allocated Codey conversation
 * has acquired its first native Codex thread or Claude session ID. Background
 * naming consumes only the original user text; attachments, tool output and
 * conversation history must not be read or injected into the title request.
 * Not used for resumes, imported native sessions, forks or passive observations.
 */
export type NewSessionTitleRequest = {
  sessionId: string;
  providerSessionId: string;
  initialMessage: string;
};

// ---------------------------
export type ProviderPermissionDecision = {
  allow: boolean;
  updatedInput?: unknown;
  message?: string;
  rememberEntry?: unknown;
};

export type ProviderRuntimePermissionGateway = {
  resolve(requestId: string, decision: ProviderPermissionDecision): void;
  listPending(sessionId: string): unknown[];
};

/**
 * Provider-scoped application capabilities supplied to a runtime for one run.
 *
 * Keeping these lookups outside concrete SDK/CLI adapters prevents the
 * adapters from importing services that resolve back through providerRegistry.
 */
export type ProviderRuntimeContext = {
  resolveProviderSessionId(sessionId: string | null | undefined): string | null;
  resolveResumeModel(
    sessionId: string | undefined,
    requestedModel?: string | null,
  ): Promise<string | undefined>;
  getProviderModels(): Promise<ProviderModelsDefinition>;
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[];
  isProviderInstalled(): Promise<boolean>;
  /**
   * Opens a run for a turn the provider started on its own, without a send —
   * the Claude CLI relaying what a background task reported — so the session
   * shows as busy while it runs. Returns the writer the turn's events go
   * through, or null when the session already has a run in progress. Unset
   * when a test drives a runtime directly; the runtime then keeps sending
   * through the writer of the last turn.
   */
  startFollowUpRun?(
    sessionId: string,
    providerSessionId: string | null,
    userId: string | number | null,
  ): ProviderRuntimeWriter | null;
  /** The ID (`codey://<node>/<session>`) of the session a side chat was opened beside; null for any other session. */
  sideChatOf?(sessionId: string): string | null;
  /**
   * Builds the SDK query for a run. Production leaves this unset and the
   * runtime uses the SDK's own; tests supply a scripted stream so the hold
   * and background-work paths can be driven without a CLI process.
   */
  // `interrupt()`'s return type is `unknown` rather than the SDK's own
  // `SDKControlInterruptResponse | undefined` (@anthropic-ai/claude-agent-sdk
  // 0.3.311): no caller here reads the resolved value, and widening it keeps
  // this structural type assignable from both the real `query()` (whose
  // return type is the SDK's own `Query`) and a test's scripted stand-in.
  createQuery?: (input: { prompt: AsyncIterable<unknown>; options: AnyRecord }) => AsyncIterable<unknown> & {
    interrupt(): Promise<unknown>;
    stopTask?(taskId: string): Promise<void>;
  };
};

/**
 * Interruption intent supplied by the authenticated gateway, never copied
 * from arbitrary run options. External desktop turns may be stopped only by
 * an explicit user action bound to the current gateway run; automatic queue
 * dispatch and cleanup must leave them running.
 */
export type ProviderAbortOptions = {
  allowExternalTurn?: boolean;
};

/**
 * Returned by a steering runtime that names the native input itself, so the
 * accepted echo carries the identity its persisted history row reports.
 */
export type ProviderSteerReceipt = {
  clientMessageId?: string;
};

/**
 * A read-only, verified external run prepared by a provider for the websocket
 * gateway. Preparation must not submit input, start/resume an idle task or
 * change settings. The gateway atomically reserves its app-session run before
 * calling `start`; if another run wins, it must call `dispose` instead.
 * `start` follows only the verified turn and owns connection cleanup.
 */
export type ProviderRuntimeObservation = {
  start(writer: ProviderRuntimeWriter): Promise<void>;
  dispose(): void | Promise<void>;
};

/** Providers and WebSocket use this dispatcher signature for one user-requested runtime turn. */
export type ProviderRunFunction = (
  command: string,
  options: AnyRecord,
  writer: ProviderRuntimeWriter,
) => Promise<unknown>;

/**
 * Shared options used to fetch historical provider messages.
 *
 * Consumers should pass provider-specific lookup hints (`projectPath`) only
 * when the selected provider requires them.
 *
 * `providerSessionId` is the provider-native session id from the sessions
 * index (transcript file name / provider database key). Provider adapters
 * must use it — never the app-facing session id they were called with — when
 * matching transcript rows on disk, because app-created sessions use an
 * app-allocated id that the provider has never seen.
 *
 * `transcriptPath` reads that transcript file instead of the one the session
 * row points at. It is how an earlier part of a conversation — one its context
 * was cleared off — is read back, and must be paired with that part's own
 * `providerSessionId`. Only readers that parse a per-session file honour it.
 */
export type FetchHistoryOptions = {
  projectPath?: string;
  limit?: number | null;
  offset?: number;
  providerSessionId?: string;
  /** Optional node-local immutable snapshot; always checked against the authenticated session. */
  snapshotId?: string;
  /** Persisted oldest row ID. Reconstructs an evicted snapshot without skipping older rows. */
  before?: string;
  /** Replay this persisted row inclusively and read forward in bounded pages. */
  after?: string;
  /** Server-signed native resume position; remains usable after snapshot LRU/TTL eviction. */
  syncCursor?: string;
  /** Internal native reader boundary, resolved from a session-scoped server snapshot, never from query JSON. */
  afterPosition?: NativeTranscriptPosition;
  /** Native first/older page; never materializes a full snapshot. */
  nativePage?: CodexHistoryPageRequest;
  /** Server-signed exclusive older-page boundary. */
  beforeCursor?: string;
  transcriptPath?: string;
};

/**
 * Standardized response payload returned from provider history readers.
 *
 * Use this as the contract for APIs that return paginated conversation history.
 */
export type FetchHistoryResult = {
  messages: NormalizedMessage[];
  total: number;
  hasMore: boolean;
  offset: number;
  limit: number | null;
  tokenUsage?: unknown;
  /** Snapshot handle for subsequent older pages; not an authorization credential. */
  snapshotId?: string;
  /** Echoes the persisted boundary only when the server found and paged before it. */
  before?: string;
  /** Echoed only when the forward boundary was found and replayed. */
  after?: string;
  /** More newer rows remain after a forward page, independent of older-history hasMore. */
  hasNewer?: boolean;
  /** Server-signed resume checkpoint for the final native item in this page. */
  syncCursor?: string;
  /** Server-signed exclusive older-page boundary. */
  beforeCursor?: string;
  /** False when total is only the number discovered by bounded native paging. */
  totalIsExact?: boolean;
};

// ---------------------------
//----------------- PROVIDER SKILL TYPES ------------
/**
 * Scope where a provider skill definition was discovered.
 *
 * Provider skill adapters should use this to describe the origin of each
 * skill markdown file without leaking provider-specific folder names into route
 * contracts. `repo` is used for Codex repository lookup locations, while
 * `project` is used for providers that treat workspace-local skills as project
 * scoped.
 */
export type ProviderSkillScope = 'user' | 'project' | 'plugin' | 'repo' | 'admin' | 'system';

/**
 * Shared input accepted by provider skill listing operations.
 *
 * Routes pass `workspacePath` when a caller wants project/repository skills for
 * a specific folder. Providers should fall back to the backend process cwd when
 * this option is omitted.
 */
export type ProviderSkillListOptions = {
  workspacePath?: string;
};

/**
 * One supporting file bundled with an uploaded provider skill.
 *
 * `relativePath` is resolved below the installed skill directory and must never
 * be absolute or contain traversal segments. Text files may use `utf8`; binary
 * scripts and assets should use `base64` so JSON transport does not corrupt
 * their bytes.
 */
export type ProviderSkillCreateFile = {
  relativePath: string;
  content: string;
  encoding: 'utf8' | 'base64';
};

/**
 * One skill markdown payload submitted for provider-managed installation.
 *
 * `content` is the raw markdown body that will be written to `SKILL.md`.
 * `directoryName` lets callers control the target folder name explicitly when
 * they want stable filesystem paths that differ from the markdown front matter
 * `name` field. `fileName` is optional upload metadata used only as a final
 * fallback when no directory name or front matter name is present. `files`
 * carries scripts, references, and other files from a complete skill folder.
 */
export type ProviderSkillCreateEntry = {
  content: string;
  directoryName?: string;
  fileName?: string;
  files?: ProviderSkillCreateFile[];
};

/**
 * Shared input accepted by provider skill creation operations.
 *
 * The service layer batches multiple skill definitions in one request. Each
 * entry can contain only markdown or a complete skill folder.
 */
export type ProviderSkillCreateInput = {
  entries: ProviderSkillCreateEntry[];
};

export type ProviderSkillRemoveInput = {
  directoryName: string;
};

/**
 * Normalized skill record returned by provider skill adapters.
 *
 * The `command` value is the exact invocation text the selected provider expects
 * for this skill. Claude plugin skills use a namespaced command such as
 * `/plugin-name:skill-name`, while Codex skills use the `$skill-name` form.
 * `sourcePath` points to the skill markdown file that produced the record so
 * callers can distinguish duplicate skill names across scopes.
 */
export type ProviderSkill = {
  provider: LLMProvider;
  name: string;
  description: string;
  command: string;
  scope: ProviderSkillScope;
  sourcePath: string;
  pluginName?: string;
  pluginId?: string;
};

/**
 * Internal source descriptor consumed by shared provider skill discovery logic.
 *
 * Concrete provider adapters build these records from their native lookup rules.
 * The shared skills provider then scans `rootDir` for child skill markdown files
 * and uses `commandForSkill` or `commandPrefix` to produce the provider-specific
 * invocation command. Set `recursive` only when a provider stores skills under
 * arbitrary nested folders below the source root.
 */
export type ProviderSkillSource = {
  scope: ProviderSkillScope;
  rootDir: string;
  recursive?: boolean;
  commandPrefix?: '/' | '$';
  commandForSkill?: (skillName: string) => string;
  pluginName?: string;
  pluginId?: string;
};

// ---------------------------
//----------------- SHARED ERROR TYPES ------------
/**
 * Optional metadata used when constructing application-level errors.
 *
 * `statusCode` should reflect the HTTP response status, while `code` identifies
 * the stable machine-readable error category.
 */
export type AppErrorOptions = {
  code?: string;
  statusCode?: number;
  details?: unknown;
};

// ---------------------------
//----------------- MCP TYPES ------------
/**
 * Scope where an MCP server definition is stored and resolved.
 *
 * `user` is global for a user account, `local` is provider-local, and `project`
 * is tied to a specific project path.
 */
export type McpScope = 'user' | 'local' | 'project';

/**
 * Transport protocol used by an MCP server definition.
 */
export type McpTransport = 'stdio' | 'http' | 'sse';

/**
 * Normalized MCP server model exposed to frontend and route handlers.
 *
 * Provider adapters should map provider-native config to this structure before
 * returning results.
 */
export type ProviderMcpServer = {
  provider: LLMProvider;
  name: string;
  scope: McpScope;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: Record<string, string>;
};

/**
 * Payload for create/update MCP server operations.
 *
 * Routes and services should accept this type, validate it, and then persist it
 * through provider-specific MCP repositories.
 */
export type UpsertProviderMcpServerInput = {
  name: string;
  scope?: McpScope;
  transport: McpTransport;
  workspacePath?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: Record<string, string>;
};

// ---------------------------
//----------------- PROVIDER AUTH TYPES ------------
/**
 * Records that an API-key style credential is taking precedence over a
 * still-valid subscription login in `~/.claude/.credentials.json`.
 *
 * Claude Code always prefers `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` over
 * the OAuth login written by `claude /login`, so when both exist every request
 * is billed to the key (pay-as-you-go) rather than the subscription — usually
 * without the user realising it. The Claude auth provider fills this in so the
 * settings UI can say which variable won and where it was found; the fix
 * differs per source (unset the variable and restart the server for
 * `process_env`, edit the `env` block of `~/.claude/settings.json` for
 * `settings_file`). It is never set when the login in the credentials file is
 * missing or expired, because then nothing is being bypassed.
 */
export type ProviderAuthSubscriptionOverride = {
  /** The environment variable Claude Code is using instead of the login. */
  variable: 'ANTHROPIC_API_KEY' | 'ANTHROPIC_AUTH_TOKEN';
  /** Where that variable was found: the server process env or the settings.json env block. */
  source: 'process_env' | 'settings_file';
  /** Email recorded in the credentials file for the bypassed login, when known. */
  subscriptionEmail: string | null;
};

/**
 * Authentication status result returned by provider health checks.
 *
 * This shape is consumed by settings/status endpoints to report installation and
 * credential state for each provider.
 */
export type ProviderAuthStatus = {
  installed: boolean;
  provider: LLMProvider;
  /**
   * Version of the CLI the provider runs, as its `--version` printed it
   * (`2.1.295`, `2026.07.20-8cc9c0b`), or null when it is not installed or
   * printed no version.
   */
  installedVersion: string | null;
  authenticated: boolean;
  email: string | null;
  method: string | null;
  error?: string;
  /**
   * Present only when `method` is `api_key` and a valid subscription login is
   * being bypassed; see ProviderAuthSubscriptionOverride. Omitted otherwise so
   * existing consumers that never look for it are unaffected.
   */
  subscriptionOverride?: ProviderAuthSubscriptionOverride;
};

/**
 * What running a CLI's `--version` revealed, as returned by `probeCliVersion`.
 *
 * `installed` says only that the command could be started (or started and was
 * too slow to answer); it ignores the exit code, which is reported separately
 * for callers that also require a clean exit. `version` is null whenever the
 * command did not exit 0 or printed nothing that looks like a version.
 */
export type CliVersionProbe = {
  installed: boolean;
  exitCode: number | null;
  version: string | null;
};

// ---------------------------
//----------------- SHARED DATABASE CREDENTIAL TYPES ------------
/**
 * Safe credential view returned by credential listing APIs.
 *
 * This intentionally excludes the raw credential secret while still exposing
 * metadata needed for UI rendering and management operations.
 */
export type CredentialPublicRow = {
  id: number;
  credential_name: string;
  credential_type: string;
  description: string | null;
  created_at: string;
  is_active: number;
};

/**
 * Result returned after creating a credential record.
 *
 * Use this return shape when callers need the created id and display metadata,
 * but must never receive the stored secret value.
 */
export type CreateCredentialResult = {
  id: number | bigint;
  credentialName: string;
  credentialType: string;
};

// ---------------------------
//----------------- CHAT DRAFT QUEUE TYPES ------------
/**
 * The sendable part of one queued chat message, as the Scheduled Messages
 * dispatcher reads a FIFO entry of `session_drafts.queued_message` (through
 * `readQueuedChatMessage`) before sending it as a turn of its own.
 *
 * `content` is the message text, `attachments` the JSON-safe descriptors
 * returned by POST /api/assets/files, and `options` the composer's send options
 * (model, effort, permission mode, ...) captured when it was queued. Stored
 * entries also carry their receipt `id` and any `steerHold`; those belong to
 * `QueuedSessionMessageRecord` handling and are not part of what is sent.
 */
export type QueuedChatMessage = {
  content: string;
  options?: Record<string, unknown>;
  attachments: unknown[];
};

// ---------------------------
//----------------- PROJECT PERSISTENCE TYPES ------------
/**
 * Canonical project row shape returned by the projects repository.
 *
 * Use this type whenever backend services need to pass around one database
 * project record without leaking raw SQL row typing across modules.
 */
export type ProjectRepositoryRow = {
  project_id: string;
  project_path: string;
  custom_project_name: string | null;
  isStarred: number;
  isArchived: number;
};

/**
 * Result category returned by `projectsDb.createProjectPath`.
 *
 * `created` means a fresh row was inserted, `reactivated_archived` means an
 * existing archived path was accepted and updated, and `active_conflict` means
 * an already-active path blocked project creation.
 */
export type CreateProjectPathOutcome =
  | 'created'
  | 'reactivated_archived'
  | 'active_conflict';

/**
 * Structured result returned by project-path upsert operations.
 *
 * Services should use this result to decide whether a request succeeded,
 * should return a conflict, or needs follow-up retrieval of row metadata.
 */
export type CreateProjectPathResult = {
  outcome: CreateProjectPathOutcome;
  project: ProjectRepositoryRow | null;
};

/**
 * Validation result for user-supplied workspace/project paths.
 *
 * `resolvedPath` is present only when validation succeeds. `error` is present
 * only when validation fails and is suitable for user-facing diagnostics.
 */
export type WorkspacePathValidationResult = {
  valid: boolean;
  resolvedPath?: string;
  error?: string;
};

// ---------------------------
//----------------- GIT COMMAND EXECUTION AND WORKTREE MANAGEMENT ------------
/**
 * Captured output of one completed `git` invocation.
 *
 * Returned by `GitCommandRunner` and `GitProcessRunner` implementations so the
 * git and worktree services can read both streams without caring about
 * process plumbing.
 */
export type GitCommandResult = {
  stdout: string;
  stderr: string;
};

/**
 * Executes `git <args>` inside `cwd` and resolves with the captured output.
 *
 * All worktree services receive their git access through this contract so
 * tests can inject a fake runner instead of spawning real processes. The
 * promise must reject (with `stderr` attached when available) on a non-zero
 * exit code.
 */
export type GitCommandRunner = (args: string[], cwd: string) => Promise<GitCommandResult>;

/**
 * Executes `command args...` inside `options.cwd` and resolves with the captured output.
 *
 * This is the `spawnAsync` shape the Git routes module injects into its typed
 * services (branch deletion, branch compare) so their tests can substitute a
 * fake runner. Like `GitCommandRunner`, the promise must reject on a non-zero
 * exit code, with `stderr` attached to the error when available.
 */
export type GitProcessRunner = (
  command: string,
  args: string[],
  options: { cwd: string },
) => Promise<GitCommandResult>;

/**
 * One entry parsed from `git worktree list --porcelain`.
 *
 * This is the raw repository-level view (path/HEAD/branch/flags) before any
 * enrichment with project links or ahead/behind counts. `branch` is null for
 * detached-HEAD worktrees.
 */
export type WorktreePorcelainEntry = {
  path: string;
  headSha: string | null;
  branch: string | null;
  isDetached: boolean;
  isLocked: boolean;
  isPrunable: boolean;
};

/**
 * Fully enriched worktree row served to the UI.
 *
 * Extends the porcelain entry with everything the Worktrees panel renders:
 * dirty-file count, ahead/behind relative to the base branch (the branch
 * checked out in the main worktree), last-commit metadata, and the CloudCLI
 * project row linked to the worktree directory (if one was registered).
 */
export type WorktreeDescriptor = {
  path: string;
  branch: string | null;
  headSha: string | null;
  isMain: boolean;
  isCurrent: boolean;
  isLocked: boolean;
  isDetached: boolean;
  changedFileCount: number;
  ahead: number;
  behind: number;
  lastCommitSubject: string | null;
  lastCommitDate: string | null;
  linkedProjectId: string | null;
  linkedProjectArchived: boolean;
};

/**
 * Response payload of `GET /api/worktrees`.
 *
 * `baseBranch` is the branch checked out in the main worktree — the merge
 * target offered by the UI. `worktrees` always lists the main worktree first.
 */
export type WorktreeListResult = {
  repositoryRoot: string;
  baseBranch: string | null;
  worktrees: WorktreeDescriptor[];
};

// ---------------------------
//----------------- WORKTREE SERVICE INPUTS AND RESULTS ------------
/**
 * Input accepted by the worktree-listing workflow.
 *
 * `projectPath` may point at the main checkout or any linked worktree. The
 * service uses Git to resolve the complete repository-level worktree list.
 */
export type ListWorktreesInput = {
  projectPath: string;
};

/**
 * Input accepted when creating a linked Git worktree.
 *
 * `branch` is checked out when it already exists, otherwise it is created from
 * `baseBranch`. When `baseBranch` is omitted, the main worktree branch is used.
 */
export type CreateWorktreeInput = {
  projectPath: string;
  branch: string;
  baseBranch?: string | null;
};

/**
 * Result of successfully creating a linked Git worktree.
 *
 * `createdBranch` distinguishes a new branch from an existing branch checkout,
 * allowing API clients to accurately describe what Git changed.
 */
export type CreateWorktreeResult = {
  worktreePath: string;
  branch: string;
  createdBranch: boolean;
};

/**
 * Result of atomically creating and registering a worktree for project use.
 *
 * The Worktrees application service compensates the Git creation if project
 * registration fails, so routes only receive this shape after both steps pass.
 */
export type CreateAndOpenWorktreeResult = CreateWorktreeResult & {
  project: WorktreeProjectView;
};

/**
 * Input accepted when registering an existing worktree as a CloudCLI project.
 *
 * The service verifies that `worktreePath` belongs to the repository containing
 * `projectPath` before it creates or restores any project record.
 */
export type OpenWorktreeInput = {
  projectPath: string;
  worktreePath: string;
};

/**
 * Project view returned after a worktree is opened in CloudCLI.
 *
 * This deliberately mirrors the project-selection payload used by the Projects
 * module so the frontend can switch to the worktree without another lookup.
 */
export type WorktreeProjectView = {
  projectId: string;
  path: string;
  fullPath: string;
  displayName: string;
  isStarred: boolean;
  sessions: [];
  sessionMeta: { hasMore: false; total: 0 };
};

/**
 * Input accepted when removing a linked Git worktree.
 *
 * `force` permits removal with local changes. `deleteBranch` requests
 * best-effort branch cleanup after the worktree directory is removed.
 */
export type RemoveWorktreeInput = {
  projectPath: string;
  worktreePath: string;
  force?: boolean;
  deleteBranch?: boolean;
};

/**
 * Result of removing a linked Git worktree.
 *
 * `archivalError` reports best-effort project archival failure after Git has
 * already removed the worktree, allowing callers to represent partial success.
 */
export type RemoveWorktreeResult = {
  removedPath: string;
  branch: string | null;
  branchDeleted: boolean;
  archivedProjectId: string | null;
  archivalError: string | null;
};

/**
 * Input accepted when merging a linked worktree into the main worktree branch.
 *
 * The service verifies both worktrees are clean, supports squash and regular
 * merges, and may remove the source worktree after a successful merge.
 */
export type MergeWorktreeInput = {
  projectPath: string;
  worktreePath: string;
  squash?: boolean;
  message?: string | null;
  removeAfterMerge?: boolean;
};

/**
 * Result of a completed worktree merge.
 *
 * `removedWorktree` is populated only when post-merge removal succeeds.
 * `cleanupError` reports failed optional removal without misrepresenting the
 * already-completed merge as a failure.
 */
export type MergeWorktreeResult = {
  mergedBranch: string;
  targetBranch: string;
  squash: boolean;
  removedWorktree: RemoveWorktreeResult | null;
  cleanupError: string | null;
};

// ---------------------------
//----------------- WORKTREE MODULE DEPENDENCY CONTRACTS ------------
/**
 * Filesystem capability required by the Worktrees module.
 *
 * Production wiring checks the real filesystem; unit tests provide a small
 * deterministic fake so worktree creation never touches developer directories.
 */
export type WorktreeFileSystem = {
  pathExists(candidatePath: string): Promise<boolean>;
};

/**
 * Project-management boundary consumed by Worktrees workflows.
 *
 * The Worktrees module uses this contract instead of importing Database or
 * Projects internals. Production adapters delegate through those modules'
 * `index.ts` barrels, while unit tests supply in-memory functions.
 */
export type WorktreeProjectGateway = {
  getProjectPathById(projectId: string): string | null;
  getProjectByPath(projectPath: string): ProjectRepositoryRow | null;
  createProject(input: {
    projectPath: string;
    customName: string;
  }): Promise<{
    outcome: 'created' | 'reactivated_archived';
    project: { projectId: string };
  }>;
  restoreProject(projectId: string): void | Promise<void>;
  archiveProject(projectId: string): void | Promise<void>;
};

/**
 * Complete application-service surface used by the Worktrees HTTP router.
 *
 * Routes parse transport values and call these functions; they do not import
 * repositories, filesystem adapters, Git runners, or individual service files.
 */
export type WorktreeServices = {
  resolveProjectPath(projectId: string): string;
  list(input: ListWorktreesInput): Promise<WorktreeListResult>;
  /** Read-only checkout discovery for an absolute, possibly unregistered path. */
  directories(projectPath: string): Promise<{ paths: string[] }>;
  create(input: CreateWorktreeInput): Promise<CreateWorktreeResult>;
  createAndOpen(input: CreateWorktreeInput): Promise<CreateAndOpenWorktreeResult>;
  open(input: OpenWorktreeInput): Promise<WorktreeProjectView>;
  merge(input: MergeWorktreeInput): Promise<MergeWorktreeResult>;
  remove(input: RemoveWorktreeInput): Promise<RemoveWorktreeResult>;
};

// ---------------------------
//----------------- FILE TREE MODULE CONTRACTS ------------
/**
 * One filesystem item returned by the File Tree API.
 *
 * The service populates metadata without following symlinks and recursively
 * attaches `children` only while the requested depth permits traversal. The
 * frontend uses the absolute `path` as the stable identifier for editor and
 * file-operation requests.
 */
export type FileTreeNode = {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size: number;
  modified: string | null;
  permissions: string;
  permissionsRwx: string;
  isSymlink?: boolean;
  children?: FileTreeNode[];
};

/**
 * Minimal directory-entry shape required during File Tree traversal.
 *
 * Production adapts Node `Dirent` objects to this structural contract. Tests
 * provide small handwritten entries and therefore never read real directories.
 */
export type FileTreeDirectoryEntry = {
  name: string;
  isDirectory(): boolean;
};

/**
 * Minimal file-stat shape used for tree metadata and delete decisions.
 *
 * The numeric mode is converted to octal and rwx strings for the UI. `lstat`
 * supplies symlink state while `stat` is used when deciding file versus folder
 * deletion behavior.
 */
export type FileTreeStats = {
  size: number;
  mtime: Date;
  mode: number;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
};

/**
 * Complete filesystem capability injected into File Tree services.
 *
 * The production composition root delegates these operations to Node's fs
 * APIs. Unit tests provide deterministic path-keyed fakes so service tests
 * cannot inspect, write, rename, or delete developer files.
 */
export type FileTreeFileSystem = {
  access(candidatePath: string): Promise<void>;
  stat(candidatePath: string): Promise<FileTreeStats>;
  lstat(candidatePath: string): Promise<FileTreeStats>;
  // Streamed rather than returned as an array so a directory with millions of
  // children is abandoned at the entry limit instead of being materialized.
  openDirectory(directoryPath: string): AsyncIterable<FileTreeDirectoryEntry>;
  realpath(candidatePath: string): Promise<string>;
  readTextFile(filePath: string): Promise<string>;
  writeTextFile(filePath: string, content: string): Promise<void>;
  makeDirectory(directoryPath: string, recursive: boolean): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  removeDirectory(directoryPath: string): Promise<void>;
  unlink(filePath: string): Promise<void>;
  copyFile(sourcePath: string, destinationPath: string): Promise<void>;
  createReadStream(filePath: string): Readable;
};

/**
 * Project lookup boundary consumed by File Tree workflows.
 *
 * File Tree services resolve DB-assigned project ids through this contract and
 * never import the Database module or its repositories directly.
 */
export type FileTreeProjectGateway = {
  getProjectPathById(projectId: string): string | null | Promise<string | null>;
};

/**
 * Git-backed scope lookup used by File Tree's single-file reads and edits.
 *
 * Returns only a verified related worktree root containing the absolute file
 * path, preserving a subdirectory project's scope in the other checkout.
 * Unknown, stale, or unrelated checkouts return null. This does not register a
 * project or grant access outside the separately enforced workspace policy.
 */
export type FileTreeWorktreeGateway = {
  resolveRoot(projectPath: string, filePath: string): Promise<string | null>;
};

/**
 * Git-backed file listing used by File Tree's project file search.
 *
 * Lists the files git shows in a project: tracked ones, including those of
 * checked-out submodules, and untracked ones it does not ignore, as
 * `/`-separated paths relative to the project root, at most `maximumFiles`.
 * Null when the project is not in a Git work tree or git cannot run there.
 */
export type FileTreeGitGateway = {
  listFiles(projectRoot: string, maximumFiles: number): Promise<{ paths: string[]; truncated: boolean } | null>;
};

/**
 * Read-only transcript image capability used by File Tree's raw-content path.
 *
 * Implementations must verify the native session's ownership of the selected
 * project, canonical containment in its artifact directory, and raster-image
 * bytes. Null means no additional access is granted. This capability must not
 * be used by text reads, saves, listing, uploads or filesystem mutations.
 */
export type FileTreeTranscriptImageGateway = {
  openImage(projectPath: string, filePath: string): Promise<{
    contentType: string;
    stream: Readable;
  } | null>;
};

/**
 * Workspace validation boundary used by browsing, creation, and related worktrees.
 *
 * The injected validator enforces the configured workspace root and resolves
 * symlinks before the File Tree service exposes or mutates paths.
 */
export type FileTreeWorkspaceGateway = {
  rootPath: string;
  validatePath(candidatePath: string): Promise<WorkspacePathValidationResult>;
  /**
   * Resolves a path readable outside the workspace root — the system temp
   * directory and the Claude projects directory — or `null` when it is not
   * one. Read-only: the write policy is `validatePath` and it does not consult
   * this.
   */
  resolveReadOnlyRootPath(candidatePath: string): Promise<string | null>;
};

/**
 * Uploaded-file record passed from the Multer transport adapter into the File
 * Tree service.
 *
 * Transport-specific field names are normalized so upload workflows do not
 * depend on Express or Multer types.
 */
export type FileTreeUploadedFile = {
  originalName: string;
  temporaryPath: string;
  size: number;
  mimeType: string;
};

/**
 * Logger boundary for expected File Tree diagnostics.
 *
 * Production delegates to the server console. Unit tests use no-op or captured
 * loggers and never patch the global console singleton.
 */
export type FileTreeLogger = {
  error(message: string, error?: unknown): void;
};

/**
 * Required production dependencies for the File Tree application service.
 *
 * Filesystem, project lookup, related-worktree lookup, git file listing,
 * transcript images, workspace policy, MIME detection, concurrency, and
 * logging are all explicit
 * so service construction has no hidden process or machine-wide defaults.
 */
export type FileTreeServiceDependencies = {
  fileSystem: FileTreeFileSystem;
  projects: FileTreeProjectGateway;
  worktrees: FileTreeWorktreeGateway;
  git: FileTreeGitGateway;
  transcriptImages: FileTreeTranscriptImageGateway;
  workspace: FileTreeWorkspaceGateway;
  resolveMimeType(filePath: string): string;
  fileSystemConcurrency: number;
  logger: FileTreeLogger;
};

/**
 * Complete File Tree application-service surface consumed by HTTP routes.
 *
 * Routes parse transport inputs and call these methods; they never resolve
 * project repositories, validate filesystem ownership, or perform filesystem
 * mutations themselves.
 */
export type FileTreeServices = {
  browseWorkspace(inputPath: string | null): Promise<{
    path: string;
    suggestions: Array<{ path: string; name: string; type: 'directory' }>;
  }>;
  createWorkspaceFolder(folderPath: string): Promise<{ success: true; path: string }>;
  readTextFile(projectId: string, filePath: string): Promise<{ content: string; path: string }>;
  openFile(projectId: string, filePath: string): Promise<{ contentType: string; stream: Readable }>;
  saveTextFile(projectId: string, filePath: string, content: string): Promise<{
    success: true;
    path: string;
    message: string;
  }>;
  listProjectFiles(
    projectId: string,
    options?: { respectGitignore: boolean },
  ): Promise<FileTreeNode[]>;
  /**
   * The entries of one folder of the project (its root when `path` is null),
   * without their `children`, for the file tree that loads a folder when it
   * is opened. Filtered like `listProjectFiles`; a folder of more than 10,000
   * entries lists that many and is `truncated`.
   */
  listDirectory(projectId: string, options: { path: string | null; respectGitignore: boolean }): Promise<{
    entries: FileTreeNode[];
    truncated: boolean;
  }>;
  /**
   * Files whose path relative to the project contains `query`, ignoring case,
   * best matches first, for the chat composer's `@` list and the file tree's
   * search. Unlike `listProjectFiles` it has no 10,000 entry limit. `refresh`
   * lists the project again instead of reusing the list from its last search.
   */
  searchProjectFiles(projectId: string, options: { query: string; limit: number; refresh: boolean }): Promise<{
    /** `path` is relative to the project, `/`-separated; `absolutePath` is the path the file tree knows the file by. */
    files: Array<{ name: string; path: string; absolutePath: string }>;
    /** The project had more files than are searched, so a match may be missing. */
    truncated: boolean;
  }>;
  createEntry(input: {
    projectId: string;
    parentPath: string;
    type: 'file' | 'directory';
    name: string;
  }): Promise<{ success: true; path: string; name: string; type: 'file' | 'directory'; message: string }>;
  renameEntry(input: { projectId: string; oldPath: string; newName: string }): Promise<{
    success: true;
    oldPath: string;
    newPath: string;
    newName: string;
    message: string;
  }>;
  deleteEntry(input: { projectId: string; targetPath: string }): Promise<{
    success: true;
    path: string;
    type: 'file' | 'directory';
    message: string;
  }>;
  storeUploadedFiles(input: {
    projectId: string;
    targetPath: string;
    relativePaths: string[];
    requestedFileCount: number;
    files: FileTreeUploadedFile[];
  }): Promise<{
    success: true;
    files: Array<{ name: string; path: string; size: number; mimeType: string }>;
    uploadedCount: number;
    requestedFileCount: number;
    targetPath: string;
    message: string;
  }>;
};

// ---------------------------
//----------------- VOICE MODULE CONTRACTS ------------
/**
 * Per-request voice settings parsed from authenticated HTTP headers.
 *
 * The Voice routes create this value from the optional `x-voice-*` headers and
 * pass it to the Voice service. Empty values mean "use the server-configured
 * default"; the backend base URL is intentionally absent because clients must
 * never control the server's outbound destination.
 */
export type VoiceRequestOverrides = {
  apiKey?: string;
  sttModel?: string;
  ttsModel?: string;
  ttsVoice?: string;
  ttsFormat?: string;
};

/**
 * Uploaded audio accepted by the Voice transcription service.
 *
 * Routes translate Multer's transport-specific file object into this minimal
 * shape so the service does not depend on Express or Multer types.
 */
export type VoiceAudioUpload = {
  bytes: Buffer;
  mimeType: string;
  fileName: string;
};

/**
 * Successful speech payload returned by the Voice service.
 *
 * The route copies `contentType` to the client response and pipes `body`
 * without buffering the complete synthesized audio in application memory.
 */
export type VoiceSpeechPayload = {
  contentType: string;
  body: ReadableStream<Uint8Array> | null;
};

/**
 * Explicit service result used by Voice routes instead of transport-aware
 * exceptions.
 *
 * Services return `ok: false` with the exact client status/message for expected
 * backend, validation, and timeout failures. Routes only translate the result
 * into HTTP output, while unexpected programming errors still reject normally.
 */
export type VoiceServiceResult<TValue> =
  | { ok: true; value: TValue }
  | { ok: false; status: number; error: string };

/**
 * Complete application-service surface consumed by the Voice HTTP router.
 *
 * The composition root supplies a concrete implementation with environment
 * configuration and an injected outbound HTTP adapter. Unit tests use the same
 * contract with handwritten fetch fakes and never patch global state.
 */
export type VoiceService = {
  getHealth(): { configured: boolean };
  transcribe(input: {
    audio: VoiceAudioUpload;
    overrides: VoiceRequestOverrides;
  }): Promise<VoiceServiceResult<{ text: string }>>;
  synthesizeSpeech(input: {
    text: string;
    overrides: VoiceRequestOverrides;
  }): Promise<VoiceServiceResult<VoiceSpeechPayload>>;
};

// ---------------------------
//----------------- CLI MODULE CONTRACTS ------------
/**
 * Output boundary used by the CLI and Sandbox services.
 *
 * Production wiring delegates to the real console. Unit tests collect these
 * calls in arrays, which keeps command assertions deterministic and avoids
 * monkey-patching the global console singleton.
 */
export type CliOutput = {
  log(message?: string): void;
  error(message?: string): void;
};

/**
 * Minimal synchronous filesystem surface shared by CLI status reporting and
 * sandbox workspace validation.
 *
 * The production composition root adapts Node's filesystem module. Tests supply
 * path-keyed fakes, so service tests never inspect or modify the real machine.
 */
export type CliFileSystem = {
  pathExists(filePath: string): boolean;
  getFileStats(filePath: string): { size: number; modifiedAt: Date };
};

/**
 * Mutable environment view owned by the CLI application.
 *
 * CLI options update this object before the server starts. Production passes
 * `process.env`; tests pass a plain record to verify option precedence without
 * changing process-wide environment state.
 */
export type CliEnvironment = Record<string, string | undefined>;

/**
 * Package metadata displayed by CLI help, status, version, and update commands.
 *
 * The composition root reads this once from the application package file and
 * injects only the fields the service needs.
 */
export type CliPackageMetadata = {
  version: string;
  homepage?: string;
  bugsUrl?: string;
};

/**
 * Executable CLI application returned by the CLI composition root.
 *
 * The thin executable entrypoint passes `process.argv` arguments to `run` and
 * copies the returned code to `process.exitCode`. Tests invoke the same method
 * directly with isolated dependencies.
 */
export type CliApplication = {
  run(argumentsList: string[]): Promise<number>;
};

/**
 * Sandbox command service consumed by the top-level CLI command dispatcher.
 *
 * Keeping this behind one required dependency lets CLI tests use a tiny fake,
 * while focused Sandbox tests exercise subprocess and filesystem behavior with
 * their own handwritten adapters.
 */
export type SandboxCommandService = {
  execute(argumentsList: string[]): Promise<number>;
};

// ---------------------------
//----------------- SESSION ACTIVITY SUMMARY TYPES ------------
/**
 * Why the Activity module summarized a session
 * (docs/codey-project-overview-design.md §9.2): it began waiting for its user
 * (`waiting`), a turn ended on an error (`failed`), no new turn followed the
 * last one within `settleMs` (`settled`), or it kept starting turn after turn
 * and `summaryTurns` turns or `summaryMs` passed since its last summary
 * (`continuous`). The value travels unchanged in `POST /api/v1/activity`.
 */
export type SessionSummaryReason = 'waiting' | 'failed' | 'settled' | 'continuous';

/**
 * One generated session summary, as a session in an activity report carries
 * it to the Portal. `text` is one line of 1–200 characters without control
 * characters, written in the session's own language; `at` is when it was
 * triggered, in milliseconds. The node keeps a summary only until a report
 * carrying it is accepted: the Portal stores them, the node does not.
 */
export type SessionSummary = {
  text: string;
  reason: SessionSummaryReason;
  at: number;
};

/**
 * What the Activity summary scheduler asks the summary generator to write.
 * Times are this machine's observations. `segmentStartedAt` and `turnEndedAt`
 * bound the turns the summary covers, which picks the user messages it reads
 * and tells a short turn (summarized without a model call) from a long one.
 */
export type SessionSummaryRequest = {
  sessionId: string;
  provider: LLMProvider;
  reason: SessionSummaryReason;
  /** When it was triggered; becomes the summary's `at`. */
  at: number;
  /** What a `waiting` session waits for, when known. */
  waitingKind?: 'permission' | 'question';
  /** When the first turn the summary covers began. */
  segmentStartedAt: number;
  /** When the last turn it covers ended; absent for `waiting`, whose turn is still going. */
  turnEndedAt?: number;
};
// ---------------------------
//----------------- AZURE DEVOPS READ-ONLY INTEGRATION ------------
/**
 * Validated target passed from the owner-only ADO route to its reader.
 * The host is always dev.azure.com; organization/project are single path segments,
 * and id is a saved-query UUID or positive int32 work-item ID. No tokens or API URLs.
 */
export type AzureDevOpsTarget = {
  organization: string;
  project: string;
  kind: 'query' | 'item';
  id: string;
};
// ---------------------------
//----------------- CHILD SESSIONS ------------
/** One session started under another, from `GET /api/providers/sessions/:sessionId/children`. */
export type ChildSessionSummary = {
  sessionId: string;
  provider: LLMProvider;
  /** The session's title; empty when it has none yet. */
  summary: string;
  createdAt: string | null;
  lastActivity: string | null;
};
// ---------------------------
//----------------- SESSION PULL REQUESTS ------------
/** Hosting platform for a pull request created during a session. */
export type PullRequestPlatform = 'github' | 'ado';

/**
 * Live PR status fetched from GitHub / Azure DevOps or derived from an active PR auto-drive snapshot.
 */
export type PullRequestLiveStatus = {
  state: 'open' | 'merged' | 'closed' | 'unknown';
  isDraft: boolean;
  hasConflicts: boolean;
  ciPending: number;
  ciFailed: number;
  ciPassed: number;
  unresolvedComments: number;
  approvalSatisfied: boolean;
  approvalDetail?: string;
  autoMergeEnabled: boolean;
  mergeStatusDetail?: string;
  /** The branch it merges, which tells the PRs of one session apart that were opened for different work items. */
  sourceBranch?: string;
  checkedAt?: string;
};

/**
 * Pull request created by an agent session, extracted from its normalized transcript.
 * `url` is always a normalized http(s) browser URL suitable for opening directly.
 */
export type SessionPullRequest = {
  url: string;
  platform: PullRequestPlatform;
  number: number;
  title?: string;
  repository?: string;
  isDraft?: boolean;
  createdAt?: string;
  status?: PullRequestLiveStatus;
  /** `linked` when the user linked it to the session by hand; absent or `created` when the session made it. */
  source?: 'created' | 'linked';
};

/** A plan the session made in Azure DevOps with codey-ado-plan (统筹规划): a tree of work items, by its root; `organization` in lower case. */
export type SessionPlan = { organization: string; id: number };

/** One reviewer of a PR and where their review stands; `waiting` also covers one asked again after new commits. */
export type PullRequestReviewer = {
  name: string;
  vote: 'approved' | 'rejected' | 'commented' | 'waiting';
  /** Azure DevOps: the PR cannot complete without this reviewer. */
  required?: boolean;
};

/**
 * One PR in detail, from `GET /api/providers/sessions/:sessionId/pull-requests/detail`:
 * the checks (failed first), unresolved threads and reviewers behind the
 * counts in its live status. Links open on the platform's own pages.
 */
export type PullRequestDetail = {
  url: string;
  title?: string;
  status: PullRequestLiveStatus;
  sourceBranch?: string;
  targetBranch?: string;
  headSha?: string;
  canMergeNow: boolean;
  checks: Array<{ name: string; state: 'passed' | 'failed' | 'pending'; isBlocking: boolean; url?: string }>;
  threads: Array<{
    id: string;
    excerpt: string;
    filePath?: string;
    line?: number;
    author?: string;
    updatedAt?: string;
    isBot?: boolean;
    url?: string;
  }>;
  reviewers: PullRequestReviewer[];
};

/** Lifecycle state of a backend-monitored PR auto-drive loop attached to a session. */
export type PrAutoDriveStatus =
  | 'watching'
  | 'driving'
  | 'waiting_approval'
  | 'merged'
  | 'closed'
  | 'stopped'
  | 'error';

/** Configuration flags for a PR auto-drive loop. */
export type PrAutoDriveConfig = {
  fixCi: boolean;
  addressComments: boolean;
  resolveConflicts: boolean;
  autoMerge: boolean;
  /** 深化落实: after the merge, follow the rollout ring by ring and run E2E checks in each. */
  trackDeployment: boolean;
  /** Once the PR only waits for approval, ask for a review in the user's Teams review chat (when one is set). */
  requestReview: boolean;
};

/** The Teams group chat a user's ready PRs are posted to for review. */
export type PrReviewChat = {
  chatId: string;
  topic: string;
};

/** What became of a drive's Teams review request. */
export type PrReviewRequestState = {
  /** `already_posted`: the PR was in the chat already (posted by hand or by another drive), so nothing was sent. */
  state: 'sent' | 'already_posted' | 'failed';
  at: string | null;
  chatTopic?: string;
  /** Opens the message in Teams. */
  messageUrl?: string;
  error?: string;
  attempts?: number;
  /** It asked again for a later commit, after an earlier request. */
  again?: boolean;
  /** When the chat was reminded that this commit still has no approval. */
  remindedAt?: string;
};

/** Deployment tracking (深化落实) after a drive's PR merged; `tracking` keeps the drive active. */
export type PrDeployStatus = 'tracking' | 'succeeded' | 'failed' | 'needs_human' | 'stopped' | 'error';

export type PrDeployStageState = 'pending' | 'in_progress' | 'blocked' | 'deployed' | 'succeeded' | 'failed' | 'skipped';

export type PrDeployE2eState = 'pending' | 'running' | 'passed' | 'failed' | 'skipped' | 'n/a';

/** One deployment ring (TIP, Canary, a production wave…) as the background worker last reported it. */
export type PrDeployStage = {
  name: string;
  state: PrDeployStageState;
  e2e?: PrDeployE2eState;
  detail?: string;
  url?: string;
};

/** The background worker's latest `<codey-deploy-status>` report. */
export type PrDeployReport = {
  state: 'tracking' | 'succeeded' | 'failed' | 'needs_human';
  summary?: string;
  stages: PrDeployStage[];
  /** How this repository deploys and is verified, handed to its next deployment check. */
  map?: string;
  nextCheckMinutes?: number;
  reportedAt: string;
};

export type PrDeployState = {
  status: PrDeployStatus;
  report: PrDeployReport | null;
  mergeCommitSha: string | null;
  startedAt: string | null;
  /** When tracking stops: a week after it started. */
  endsAt: string | null;
  nextCheckAt: string | null;
  checks: number;
  /** Set when the user marked the rollout done themselves; `status` is then `succeeded`, the rings stay as last reported. */
  markedDoneAt?: string;
};

/** Compact snapshot of a monitored pull request's latest check, comment, conflict, and approval signals. */
export type PrAutoDriveSummary = {
  prState: 'open' | 'merged' | 'closed' | 'unknown';
  isDraft: boolean;
  hasConflicts: boolean;
  ciPending: number;
  ciFailed: number;
  ciPassed: number;
  unresolvedComments: number;
  approvalSatisfied: boolean;
  autoMergeEnabled: boolean;
  failingChecks: string[];
  pendingChecks: string[];
  sourceBranch?: string;
  detail?: string;
};

/** Persisted PR auto-drive state returned by provider PR routes and refreshed over WebSocket. */
export type PrAutoDriveState = {
  id: string;
  sessionId: string;
  prUrl: string;
  platform: PullRequestPlatform;
  prNumber: number;
  repository?: string;
  title?: string;
  status: PrAutoDriveStatus;
  config: PrAutoDriveConfig;
  wakeups: number;
  maxWakeups: number;
  lastCheckedAt: string | null;
  lastWakeupAt: string | null;
  lastSummary: PrAutoDriveSummary | null;
  lastError: string | null;
  /** The child session that does the drive's work in the background, once it has started one. */
  workerSessionId: string | null;
  /** Whether that session is running a turn right now. */
  workerBusy: boolean;
  /** Deployment tracking, once the PR merged with `trackDeployment` on. */
  deploy: PrDeployState | null;
  /** The Teams review request, once one was attempted. */
  reviewRequest: PrReviewRequestState | null;
  createdAt: string;
  updatedAt: string;
};

/** One session's PRs as `POST /api/providers/pull-requests/lookup` returns them for a project's PR list. */
export type SessionPullRequestsLookup = {
  sessionId: string;
  /** False when this node has no such session. */
  found: boolean;
  /** Its transcript was still being read when the answer went out; only hand-made links are listed. */
  pending?: boolean;
  pullRequests: SessionPullRequest[];
  /** The session's drives, so a PR can also list the background session that drives it. */
  drives: Array<{ prUrl: string; status: PrAutoDriveStatus; workerSessionId: string | null; progress?: PrDriveProgress }>;
};

/**
 * Where a drive stands, as a project's PR list shows it: Auto-Land rounds and
 * its latest word, the Teams review request, and deployment tracking. Nothing
 * that changes on every look (check times, a busy worker), so reports only go
 * out when it moves.
 */
export type PrDriveProgress = {
  wakeups: number;
  maxWakeups: number;
  /** The drive's error, or else what it is waiting for. */
  detail?: string;
  failed?: boolean;
  reviewRequest?: Pick<PrReviewRequestState, 'state' | 'at' | 'chatTopic' | 'messageUrl' | 'again' | 'remindedAt'>;
  deploy?: {
    status: PrDeployStatus;
    summary?: string;
    stages: PrDeployStage[];
    reportedAt?: string;
    endsAt?: string;
    nextCheckAt: string | null;
    checks: number;
    markedDoneAt?: string;
  };
};

