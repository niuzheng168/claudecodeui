export { sessionSynchronizerService } from './services/session-synchronizer.service.js';
export { providerSkillsService } from './services/skills.service.js';
export { providerMcpService } from './services/mcp.service.js';
export { providerCapabilitiesService } from './services/provider-capabilities.service.js';
export { providerRuntimeService } from './services/provider-runtime.service.js';

// providerModelsService: used by Commands to list models and resolve the active session model.
export { providerModelsService } from './services/provider-models.service.js';
// Commands uses the provider-owned native goal control path and session mapping.
export { codexCommandsService } from './services/codex-commands.service.js';
// Commands reads live Antigravity native swarm board state and worker transcripts.
export { antigravitySwarmService } from './list/antigravity/antigravity-swarm.service.js';
// Commands lists Claude Code's own slash commands for Claude chats.
export { claudeNativeCommandsService } from './list/claude/claude-commands.provider.js';

// sessionsService: used by the websocket module's chat gateway to resolve an
// edited message's resume point, which only the providers module can read, by
// Projects to keep a permanent delete away from native Codex history, and by
// Activity to report the busy sessions to the Codey Portal.
export { sessionsService } from './services/sessions.service.js';

export { providerRegistry } from './provider.registry.js';
export {
  acpDialectRegistry,
  acpModelCatalogCache,
  acpSharedServerPool,
  acpTranscriptStore,
  acpUsageStore,
  reapOrphanedAcpServers,
} from './acp/index.js';

// reapOrphanedOpenCodeServers: kept for legacy compatibility; startup now uses reapOrphanedAcpServers.
export { reapOrphanedOpenCodeServers } from './list/opencode/opencode-runtime.provider.js';

// resolveCodexCommandLine: used by the websocket module's Shell tab to start
// the same Codex install that chats run.
export { resolveCodexCommandLine } from './list/codex/codex-cli.js';

export { initializeSessionsWatcher } from './services/sessions-watcher.service.js';
// codexThreadStatus: what the local Codex daemon says about every thread, for
// the running list and Activity; started and closed with the server.
export { codexThreadStatus } from './list/codex/codex-thread-status.service.js';
// codeyClaudeGateway: Activity writes session summaries through the node's own
// model API (`responsesRequest`), with the endpoint and key the harnesses use.
export { codeyClaudeGateway } from './services/codey-claude-gateway.service.js';
export { closeSessionsWatcher } from './services/sessions-watcher.service.js';

// Session messages: the default permission mode of a turn they start, and the
// Claude Desktop or terminal process that holds a Claude session open.
export {
  findForeignSessionProcess,
  readLastPermissionMode,
} from './list/claude/claude-session-owner.service.js';
// applyClaudeArchiveChanges: used by Session messages' `/api/codey/v1` for an
// archive Claude Desktop made on another of the owner's machines.
export { applyClaudeArchiveChanges } from './list/claude/claude-desktop-archive.service.js';
// Project-memory wakeups and catch-up verify native archive metadata.
export { synchronizeMemoryArchives } from './services/memory-archive-sync.service.js';
// sideQuestionsService: used by the websocket module's `chat.side_question` handler and
// the provider routes' side-question endpoints. State is in memory; a new
// service instance starts empty, as after a CloudCLI restart.
export {
  createSideQuestionsService,
  MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION,
  MAX_SIDE_QUESTIONS_PER_SESSION,
  sideQuestionsService,
} from './services/side-questions.service.js';
// reviewNotifierService: Session messages leaves the user a note in their own chat with it.
export { reviewNotifierService } from './services/review-notifier.service.js';
// prAutoDrive monitor: periodically watches user-enabled session PRs and wakes the session on blockers.
export {
  closePrAutoDriveMonitor,
  initializePrAutoDriveMonitor,
} from './services/pr-auto-drive.service.js';
// PR reports: every node reports its sessions' PRs to the owner's main node
// (through the Portal), whose registry answers a project's PR list.
export { closePrReporter, initializePrReporter } from './services/pr-reporter.service.js';
export { createPrRegistryRoutes } from './pr-registry.routes.js';
// isDesktopTranscriptPath: used by Projects and WebSocket to flag Antigravity Desktop-owned sessions.
export { isDesktopTranscriptPath } from './list/antigravity/antigravity-desktop-store.service.js';

