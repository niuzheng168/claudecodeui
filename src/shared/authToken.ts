import { deploymentStorageKey, isCodeyPortalSso, isUnifiedShell, returnToCodeyLogin } from '@/shared/utils';

/**
 * The client's half of the JWT session: parsing, expiry, storage and the two
 * events the auth context listens to.
 *
 * Extracted from api.ts, which is meant to be the endpoint map plus its request
 * helpers. This is the security-sensitive part and it is what WebSocketContext,
 * AuthContext, the shell socket and the file-tree uploader actually import.
 */

export const AUTH_TOKEN_REFRESHED_EVENT = 'auth-token-refreshed';
export const AUTH_SESSION_EXPIRED_EVENT = 'auth-session-expired';

/** Storage key for this deployment's JWT; Codey subpaths receive distinct keys. */
export const AUTH_TOKEN_STORAGE_KEY = deploymentStorageKey('auth-token');

// Only accept a refreshed token that has this app's issued JWT shape
// (three base64url segments). An attacker-injected/malformed header value
// must never overwrite the stored auth token.
export const isValidRefreshedToken = (token: unknown): token is string =>
  typeof token === 'string' &&
  /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token);

type TokenClaims = {
  issuedAt: number;
  expiresAt: number;
};

const readTokenClaims = (token: unknown): TokenClaims | null => {
  if (!isValidRefreshedToken(token)) {
    return null;
  }

  try {
    const encodedPayload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const paddedPayload = encodedPayload.padEnd(
      encodedPayload.length + ((4 - (encodedPayload.length % 4)) % 4),
      '=',
    );
    const payload = JSON.parse(atob(paddedPayload)) as { iat?: unknown; exp?: unknown };

    if (
      typeof payload.iat !== 'number' ||
      !Number.isFinite(payload.iat) ||
      typeof payload.exp !== 'number' ||
      !Number.isFinite(payload.exp)
    ) {
      return null;
    }

    return { issuedAt: payload.iat * 1000, expiresAt: payload.exp * 1000 };
  } catch {
    return null;
  }
};

// Tolerance for client/server clock skew. The server's own jwt.verify is the
// real authority; this check only decides whether the client should discard a
// token locally. Without an allowance, a browser clock running slightly ahead
// reads a still-server-valid token as expired and drops the session.
export const TOKEN_EXPIRY_SKEW_MS = 60_000;

export const isAuthTokenExpired = (token: unknown): boolean => {
  const claims = readTokenClaims(token);
  return claims ? Date.now() >= claims.expiresAt + TOKEN_EXPIRY_SKEW_MS : false;
};

export const getAuthTokenRefreshDelay = (token: unknown): number | null => {
  const claims = readTokenClaims(token);
  if (!claims) {
    return null;
  }

  const refreshAt = claims.issuedAt + ((claims.expiresAt - claims.issuedAt) / 2);
  return Math.max(0, refreshAt - Date.now());
};

export const expireAuthSession = (): void => {
  localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(AUTH_SESSION_EXPIRED_EVENT));
    if (isCodeyPortalSso()) returnToCodeyLogin();
  }
};

let confirmingLogin: Promise<void> | null = null;

/**
 * A node answered that the login is over. On the Workbench page that takes the
 * Portal's word too: one login serves all its machines there, and a request
 * sent while the account's session was being replaced fails with the login
 * still good.
 */
export const handleRejectedSession = (): void => {
  if (!isUnifiedShell()) {
    expireAuthSession();
    return;
  }
  confirmingLogin ??= fetch('/portal-auth/session', { cache: 'no-store', credentials: 'same-origin' })
    .then((response) => {
      if (response.status === 401) expireAuthSession();
    })
    .catch(() => {
      // Offline: the request that was rejected reports it.
    })
    .finally(() => {
      confirmingLogin = null;
    });
};

export const getStoredAuthToken = (): string | null => {
  if (isCodeyPortalSso()) return null;
  const token = localStorage.getItem(AUTH_TOKEN_STORAGE_KEY);
  if (token && isAuthTokenExpired(token)) {
    expireAuthSession();
    return null;
  }
  return token;
};

export const storeAuthToken = (token: unknown): boolean => {
  if (isCodeyPortalSso()) return false;
  if (!isValidRefreshedToken(token)) {
    return false;
  }

  // Never let an expired token replace the stored one. A 304 replays the
  // headers of the cached response, so a stale X-Refreshed-Token from an
  // earlier session arrives again on every start; overwriting with it makes
  // the next getStoredAuthToken() discard a sign-in that was seconds old.
  if (isAuthTokenExpired(token)) {
    return false;
  }

  localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, token);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AUTH_TOKEN_REFRESHED_EVENT, { detail: token }));
  }
  return true;
};
