export { initializeDatabase } from '@/modules/database/init-db.js';
export { closeConnection, getConnection, getDatabasePath } from '@/modules/database/connection.js';
// activityChangesDb: used by Activity to tell the Portal of sessions archived, restored or deleted here.
export { activityChangesDb } from '@/modules/database/repositories/activity-changes.db.js';
export type { ActivitySessionChange, ActivitySessionChangeKind } from '@/modules/database/repositories/activity-changes.db.js';
export { apiKeysDb } from '@/modules/database/repositories/api-keys.js';
export { appConfigDb } from '@/modules/database/repositories/app-config.js';
// claudeDesktopArchiveDb: used by Providers to carry Claude Desktop's archive into Codey once per change.
export { claudeDesktopArchiveDb } from '@/modules/database/repositories/claude-desktop-archive.db.js';
export type { PendingClaudeDesktopArchive } from '@/modules/database/repositories/claude-desktop-archive.db.js';
export { codeyInboundMessagesDb } from '@/modules/database/repositories/codey-inbound-messages.db.js';
export { credentialsDb } from '@/modules/database/repositories/credentials.js';
export { githubTokensDb } from '@/modules/database/repositories/github-tokens.js';
export { notificationChannelEndpointsDb } from '@/modules/database/repositories/notification-channel-endpoints.js';
export { notificationPreferencesDb } from '@/modules/database/repositories/notification-preferences.js';
// providerModelsDb: used by Providers to persist user-managed custom model rows.
export { providerModelsDb } from '@/modules/database/repositories/provider-models.js';
// projectsDb: used by Projects, Worktrees, Git, WebSocket, and notification modules to persist and resolve project records.
export { projectsDb } from '@/modules/database/repositories/projects.db.js';
export { pushSubscriptionsDb } from '@/modules/database/repositories/push-subscriptions.js';
export { scanStateDb } from '@/modules/database/repositories/scan-state.db.js';
// sessionDraftsDb: User persists drafts; WebSocket and Scheduled Messages claim queued input.
export { sessionDraftsDb } from '@/modules/database/repositories/session-drafts.db.js';
export type { SessionDraftRecord } from '@/modules/database/repositories/session-drafts.db.js';
export type { QueuedSessionMessageRecord } from '@/shared/index.js';
export { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
// Project-memory records native and Codey archive transitions durably.
export { memoryArchiveDb } from './repositories/memory-archive.db.js';
export { sessionPinsDb } from '@/modules/database/repositories/session-pins.db.js';
export { userDb } from '@/modules/database/repositories/users.js';
// userPreferencesDb: used by the User module to persist the settings that used to live in browser localStorage.
export { userPreferencesDb } from '@/modules/database/repositories/user-preferences.db.js';
export { vapidKeysDb } from '@/modules/database/repositories/vapid-keys.js';
export { scheduledMessagesDb } from './repositories/scheduled-messages.db.js';
export type { ScheduledMessageRow, ScheduledMessageStatus } from './repositories/scheduled-messages.db.js';
// prAutoDrivesDb: used by Providers to persist per-session PR auto-drive monitoring state.
export { prAutoDrivesDb } from './repositories/pr-auto-drives.db.js';
export type { PrAutoDriveRow, PrReviewRequestRowState } from './repositories/pr-auto-drives.db.js';
// sessionPrLinksDb / sessionPrIndexDb: used by Providers for PRs linked by hand and the per-session PR index.
export { sessionPrLinksDb } from './repositories/session-pr-links.db.js';
export type { SessionPrLinkRow } from './repositories/session-pr-links.db.js';
export { sessionPrIndexDb } from './repositories/session-pr-index.db.js';
export type { StoredPullRequestState } from './repositories/session-pr-index.db.js';
export { prRegistryDb, prReportOutboxDb } from './repositories/pr-reports.db.js';
export type { PrRegistrySessionRow, PrRegistrySourceRow, PrReportOutboxRow } from './repositories/pr-reports.db.js';
