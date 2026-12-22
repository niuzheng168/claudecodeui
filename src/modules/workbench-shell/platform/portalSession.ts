import { markAndroidExplicitLogout } from '@/modules/workbench-shell/platform/androidBridge';
import { returnToCodeyLogin } from '@/shared/utils';

/**
 * The Portal login behind the whole page: whether it still holds, signing out,
 * and what other tabs of this browser say about it.
 */

export type PortalSessionState = {
  userId?: string;
  username?: string;
  multiUser?: boolean;
  authenticated?: boolean;
};

const SESSION_URL = '/portal-auth/session';
const LOGOUT_URL = '/portal-auth/logout';
const CHECK_INTERVAL_MS = 60_000;
/** Shared with the login page and the classic Workbench. */
const CHANNEL_NAME = 'codey-auth';

function openChannel(): BroadcastChannel | null {
  return typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;
}

function fetchSession(): Promise<Response> {
  return fetch(SESSION_URL, { cache: 'no-store', credentials: 'same-origin' });
}

/** Tells the browser's other tabs that this login is over. */
export function broadcastPortalLogout(): void {
  try {
    const channel = openChannel();
    channel?.postMessage('logout');
    channel?.close();
  } catch {
    // The other tabs notice at their next check.
  }
}

/**
 * Checks the login now, every minute while the page is visible and when it
 * becomes visible. A login that ended goes to the login page; one that belongs
 * to another account by now reloads, so the page never mixes two accounts.
 */
export function startPortalSession({
  onChange,
}: {
  onChange?: (state: PortalSessionState) => void;
} = {}): () => void {
  if (typeof window === 'undefined') return () => {};
  let stopped = false;
  let currentUserId: string | undefined;

  const check = async () => {
    try {
      const response = await fetchSession();
      if (stopped) return;
      if (response.status === 401) {
        returnToCodeyLogin();
        return;
      }
      // Local portals without accounts do not answer here.
      if (!response.ok) return;
      const state = (await response.json()) as PortalSessionState;
      if (stopped) return;
      if (currentUserId && state.userId && currentUserId !== state.userId) {
        window.location.reload();
        return;
      }
      currentUserId = state.userId ?? currentUserId;
      onChange?.(state);
    } catch {
      // Being offline ends no login; the server still checks every request.
    }
  };
  const checkWhileVisible = () => {
    if (document.visibilityState === 'visible') void check();
  };
  // The browser may bring back a page that was left before the login changed.
  const handlePageShow = (event: PageTransitionEvent) => {
    if (event.persisted) window.location.reload();
  };

  const channel = openChannel();
  if (channel) {
    channel.onmessage = (event: MessageEvent) => {
      if (event.data === 'logout') returnToCodeyLogin();
      else if (event.data === 'account-changed') window.location.reload();
    };
  }
  const timer = window.setInterval(checkWhileVisible, CHECK_INTERVAL_MS);
  document.addEventListener('visibilitychange', checkWhileVisible);
  window.addEventListener('pageshow', handlePageShow);
  void check();

  return () => {
    stopped = true;
    channel?.close();
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', checkWhileVisible);
    window.removeEventListener('pageshow', handlePageShow);
  };
}

/** Signs out here and in the browser's other tabs, then goes to the login page. Throws when the Portal refuses. */
export async function logoutFromPortal(): Promise<void> {
  const response = await fetch(LOGOUT_URL, { method: 'POST', credentials: 'same-origin' });
  if (!response.ok && response.status !== 401) throw new Error('退出失败，请重试');
  // Otherwise the login page signs straight back in with the fingerprint.
  markAndroidExplicitLogout();
  broadcastPortalLogout();
  returnToCodeyLogin();
}

let confirming: Promise<void> | null = null;

/**
 * A request was answered 401. Changing how the account signs in replaces its
 * session, so a request sent just before may fail while the login still holds:
 * only the session itself says whether to go to the login page.
 */
export function confirmUnauthorized(): void {
  confirming ??= fetchSession()
    .then((response) => {
      if (response.status === 401) returnToCodeyLogin();
    })
    .catch(() => {
      // The request that failed reports the network error.
    })
    .finally(() => {
      confirming = null;
    });
}
