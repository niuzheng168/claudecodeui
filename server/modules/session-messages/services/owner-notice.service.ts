import { notificationPreferencesDb, sessionsDb } from '@/modules/database/index.js';
import { createNotificationEvent, notifyUserIfEnabled } from '@/modules/notifications/index.js';
import { reviewNotifierService } from '@/modules/providers/index.js';

/** The orchestrator is JavaScript, whose inferred types take only its defaults. */
const notificationEvent = createNotificationEvent as (event: any) => unknown;

/**
 * Tells the owner that something the Portal carries out waits for them, such
 * as a session of a plan's run: through this machine's notifications (push,
 * desktop) and as a note in their own chat where the operator's notifier has
 * one (`CODEY_REVIEW_NOTIFIER`, `tell`); neither when they turned off being
 * told about what needs them.
 */
export function sendOwnerNotice({ userId, title, text, url, sessionId }: {
  userId: number; title: string; text: string; url: string | null; sessionId: string | null;
}): { sent: true } {
  const session = sessionId ? sessionsDb.getSessionById(sessionId) : null;
  notifyUserIfEnabled({
    userId,
    event: notificationEvent({
      provider: session?.provider ?? 'system', sessionId: session?.session_id ?? null, kind: 'action_required', code: 'agent.notification',
      meta: { message: `${title}：${text}` }, severity: 'warning', requiresUserAction: true, dedupeKey: `owner-notice:${title}:${text}`,
    }),
  });
  // The chat may take a minute to answer; the notifications above are out already.
  if (reviewNotifierService.isConfigured() && notificationPreferencesDb.getPreferences(userId).events.actionRequired) {
    void reviewNotifierService.tell({ title, text, url }).catch((error: unknown) => {
      console.warn('[Notice] The note in the user\'s chat was not sent:', error instanceof Error ? error.message : error);
    });
  }
  return { sent: true };
}
