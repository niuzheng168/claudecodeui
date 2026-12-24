// Auth uses the deployment flag; WebSocket uses the shared authenticated request contract.
export { IS_PLATFORM } from './utils.js';
export type { AuthenticatedWebSocketRequest } from './types.js';
// Azure DevOps routes and their reader share a credential-free, validated target.
export type { AzureDevOpsTarget } from './types.js';
// Project-memory storage, source pagination and main workers share content-bound checkpoints.
export type {
  MemoryCheckpoint, ProjectMemoryJob, ProjectMemoryMaintenanceJob,
  MemoryStaleWarning, MaintenanceRunRecord, MaintenanceRunChange,
} from './types.js';
export { redactProjectMemoryText } from './utils.js';
// Projects, Providers and Settings consume shared validation/error contracts through this barrel.
export { AppError, normalizeProjectPath, validateWorkspacePath } from './utils.js';
// Projects resolves existing file roots through the database's path-registration contracts.
export type { CreateProjectPathResult, ProjectRepositoryRow } from './types.js';
// Queued delivery uses exact persistence receipts and safe JSON parsing across module boundaries.
export type { QueuedMessageOperation, QueuedSessionMessageRecord } from './types.js';
export { readObjectRecord } from './utils.js';
// Providers' managed model API adapter uses the shared catalog contracts.
export type { ProviderModelOption, ProviderModelsDefinition } from './types.js';
// Provider usage endpoints, history and runtimes share context/spend semantics.
export type { ProviderTokenUsage } from './types.js';
export { getOpenCodeDatabasePath } from './utils.js';
// WebSocket acceptance assigns one persisted input identity per native submission.
export { generateMessageId } from './utils.js';
// Codex provider transports/runtime share the RPC, message and attachment contracts.
export type { ICodexRpcClient, ICodexDesktopThreadOwner, IProvider, IProviderRuntime } from './interfaces.js';
export type {
  AnyRecord, CodexRpcRequestId, CodexRpcServerReply, CodexDesktopThreadState, ProviderRuntimeContext,
  ProviderRuntimeWriter, ProviderPermissionDecision, ProviderRuntimePermissionGateway,
  NewSessionTitleRequest, ProviderRunFunction,
  LLMProvider, NativeTranscriptPosition, ProviderAbortOptions, ProviderRuntimeObservation,
  ProviderSteerReceipt, CodexGoal, CodexGoalCommand, CodexGoalCommandResult,
  AntigravitySwarmMemberStatus, AntigravitySwarmMember, AntigravitySwarmPost,
  AntigravitySwarmOverview, AntigravitySwarmSnapshot, AntigravitySwarmMemberMessage,
  AntigravitySwarmQueryResult,
} from './types.js';
export {
  createCompleteMessage, createNormalizedMessage, resolveCodexHomeDirectory,
} from './utils.js';
// Codex and Claude automatic session titles share one prompt, output schema and validator.
export {
  SESSION_TITLE_INSTRUCTIONS, SESSION_TITLE_SCHEMA, parseSessionTitle, readBoundedJsonResponse,
} from './utils.js';
// The Codex title generator and Activity's session summaries read Responses API answers alike.
export { readResponsesOutputText } from './utils.js';
// Project-memory and Projects routes use the shared Express adapter and response envelopes.
export { asyncHandler, createApiSuccessResponse } from './utils.js';
// Activity writes one-line session summaries for the Codey Portal: prompt, schema, validator and fallback.
export {
  SESSION_SUMMARY_INSTRUCTIONS, SESSION_SUMMARY_SCHEMA, fallbackSessionSummary, parseSessionSummary,
} from './utils.js';
export type { SessionSummary, SessionSummaryRequest } from './types.js';
export { appendFilesInputTag, buildCodexInputItems, normalizeImageDescriptors } from './image-attachments.js';
// Commands resolves application metadata and parses local custom command frontmatter.
export { findApplicationRoot, getModuleDirectory } from './utils.js';
export { parseFrontMatter } from './frontmatter.js';
// Providers use the shared session/history contracts and projections through this barrel.
export type { IProviderSessions, IProviderSessionSynchronizer, IProviderFork } from './interfaces.js';
export type {
  BackgroundTaskSummary, ClearedContextSegment, CodexHistoryPageRequest, FetchHistoryOptions, FetchHistoryResult, MemoryCitation,
  NormalizedMessage, ScheduledTaskSummary, SessionForkAncestor, SessionPinRecord, SubagentActivity, SubagentInfo, WorkflowAgentActivity,
  BackgroundTaskOutput, SubagentTranscript, SubagentTranscriptPageRequest, SubagentTranscriptStatus,
} from './types.js';
export type {
  CustomProviderModelEffort, CustomProviderModelInput, McpTransport, ProviderSkillCreateFile, ProviderSkillCreateInput,
} from './types.js';
export {
  buildLookupMap, extractFirstValidJsonlData, findFilesRecursivelyCreatedAfter,
  normalizeSessionName, readFileTimestamps, SIDE_QUESTION_ID_PATTERN, sliceTailPage,
  truncateSubagentActivity, normalizedMessagesToSubagentActivity, pageSubagentTranscript,
  DEFAULT_SUBAGENT_TRANSCRIPT_PAGE, MAX_SUBAGENT_TRANSCRIPT_PAGE,
} from './utils.js';
export { parseFilesInputTag, toImageAttachments } from './image-attachments.js';
export { prepareTranscriptMessages } from './message-unification.js';
// File Tree and Worktrees share filesystem scope checks and injected capabilities.
export {
  FORBIDDEN_WORKSPACE_PATHS, WORKSPACES_ROOT, isPathInsideDirectory, resolveReadOnlyRootPath,
} from './utils.js';
export type {
  FileTreeDirectoryEntry, FileTreeFileSystem, FileTreeGitGateway, FileTreeLogger, FileTreeNode,
  FileTreeProjectGateway, FileTreeServiceDependencies, FileTreeServices, FileTreeTranscriptImageGateway,
  FileTreeStats, FileTreeUploadedFile, FileTreeWorkspaceGateway, FileTreeWorktreeGateway,
  GitCommandResult, GitCommandRunner, WorkspacePathValidationResult, WorktreeFileSystem, WorktreePorcelainEntry,
  WorktreeProjectGateway, WorktreeServices,
} from './types.js';

// Providers' read-only side questions and File Tree scope checks use these shared contracts.
export type { SideQuestionOutcome, SideQuestionRequest, SideQuestionSink } from './types.js';
export {
  resolvePathUnderRoots, SIDE_CONVERSATION_BOUNDARY_PROMPT,
  SIDE_CONVERSATION_DEVELOPER_INSTRUCTIONS, SIDE_QUESTION_ANSWER_SEPARATOR,
} from './utils.js';

// Claude's runtime uses the same shared CLI, content and error boundaries as the other adapters.
export { buildClaudeUserContent } from './image-attachments.js';
// Antigravity validates uploaded/workspace attachments before giving paths to the SDK.
export { normalizeAttachmentDescriptors, resolveImageAbsolutePath, isAllowedImageSourcePath } from './image-attachments.js';
export { resolveClaudeCodeExecutablePath } from './claude-cli-path.js';
export { errorMessage } from './utils.js';
// Provider auth adapters report the configured CLI's version through the shared probe contract.
export type { IProviderAuth } from './interfaces.js';
export type { CliVersionProbe, ProviderAuthStatus } from './types.js';
export { probeCliVersion, readOptionalString } from './utils.js';
// Antigravity's SDK facets use the existing shared model, MCP and skills contracts.
export type { IProviderModels } from './interfaces.js';
export type { McpScope, ProviderMcpServer, UpsertProviderMcpServerInput, ProviderSkillSource } from './types.js';
export { readJsonConfig, writeJsonConfig, readStringArray, readStringRecord } from './utils.js';
export { readCodeyModelApiConfiguration } from './utils.js';
// Providers extract and expose pull requests created during a session, and manage PR auto-drive loops.
export type {
  PrAutoDriveConfig,
  PrAutoDriveState,
  PrAutoDriveStatus,
  PrAutoDriveSummary,
  PrDeployE2eState,
  PrDeployReport,
  PrDeployStage,
  PrDeployStageState,
  PrDeployState,
  PrDeployStatus,
  PrDriveProgress,
  PrReviewChat,
  PrReviewRequestState,
  PullRequestDetail,
  PullRequestLiveStatus,
  PullRequestPlatform,
  PullRequestReviewer,
  SessionPlan,
  SessionPullRequest,
  SessionPullRequestsLookup,
} from './types.js';
// The workspace header lists the sessions started under the open one.
export type { ChildSessionSummary } from './types.js';
// Provider runtimes and PTY shells strip CloudCLI/Codey server-internal env vars before spawning children.
export {
  SERVER_INTERNAL_ENV_KEYS,
  SERVER_INTERNAL_ENV_PREFIXES,
  isServerInternalEnvKey,
  stripServerInternalEnv,
} from './utils.js';
// The Codex and Copilot history readers draw one edit per file of an `apply_patch` call.
export type { PatchFileChange } from './types.js';
export { parseApplyPatch, unifiedDiffToTexts } from './utils.js';
// The Claude and Copilot runtimes put MCP forms and side chats before the person the same way.
export { MCP_ELICITATION_TOOL_NAME, sideChatNote, toElicitationResult } from './utils.js';
// The Copilot runtime writes what a slash command printed into the conversation.
export { stripAnsiSequences } from './utils.js';
