// @ts-nocheck -- JWT request augmentation is narrowed by Auth route contracts.
import jwt from 'jsonwebtoken';

import { appConfigDb, getConnection, userDb } from '@/modules/database/index.js';
import { IS_PLATFORM, secretsMatch } from '@/shared/utils.js';

import { portalSso } from './portal-sso.module.js';

// Use env var if set, otherwise lazily load or generate a unique secret per installation.
// Resolved on first use rather than at module import time so importing auth or downstream
// modules never opens the SQLite database before DATABASE_PATH is configured.
let cachedJwtSecretDb = null;
let cachedJwtSecret = null;

function resolveJwtSecret() {
  if (portalSso.enabled) return '';
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  const db = getConnection();
  if (cachedJwtSecret && cachedJwtSecretDb === db) {
    return cachedJwtSecret;
  }
  const secret = appConfigDb.getOrCreateJwtSecret();
  cachedJwtSecretDb = db;
  cachedJwtSecret = secret;
  return secret;
}

// Optional API key middleware
export const validateApiKey = (req, res, next) => {
  if (portalSso.enabled) return next(); // The mandatory global SSO guard has already authenticated this request.
  // Skip API key validation if not configured
  if (!process.env.API_KEY) {
    return next();
  }
  
  if (!secretsMatch(req.headers['x-api-key'], process.env.API_KEY)) {
    return res.status(401).json({ error: 'Invalid API key' });
  }
  next();
};
// JWT authentication middleware
export const authenticateToken = async (req, res, next) => {
  if (portalSso.enabled) {
    const user = portalSso.authenticatedUser(req);
    if (!user) return res.status(401).json({ error: 'Codey portal authentication required' });
    req.user = user;
    return next();
  }
  // Platform mode:  use single database user
  if (IS_PLATFORM) {
    try {
      const user = userDb.getFirstUser();
      if (!user) {
        return res.status(500).json({ error: 'Platform mode: No user found in database' });
      }
      req.user = user;
      return next();
    } catch (error) {
      console.error('Platform mode error:', error);
      return res.status(500).json({ error: 'Platform mode: Failed to fetch user' });
    }
  }

  // Normal OSS JWT validation
  const authHeader = req.headers['authorization'];
  let token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN

  // Also check query param for SSE endpoints (EventSource can't set headers)
  if (!token && req.query.token) {
    token = req.query.token;
  }

  if (!token) {
    res.setHeader('X-Auth-Error', 'invalid-token');
    return res.status(401).json({
      error: 'Access denied. No token provided.',
      code: 'AUTH_TOKEN_INVALID',
    });
  }

  try {
    const decoded = jwt.verify(token, resolveJwtSecret());

    // Verify user still exists and is active
    const user = userDb.getUserById(decoded.userId);
    if (!user) {
      res.setHeader('X-Auth-Error', 'invalid-token');
      return res.status(401).json({
        error: 'Invalid token. User not found.',
        code: 'AUTH_TOKEN_INVALID',
      });
    }

    // Auto-refresh: if token is past halfway through its lifetime, issue a new one
    if (decoded.exp && decoded.iat) {
      const now = Math.floor(Date.now() / 1000);
      const halfLife = (decoded.exp - decoded.iat) / 2;
      if (now > decoded.iat + halfLife) {
        const newToken = generateToken(user);
        res.setHeader('X-Refreshed-Token', newToken);
      }
    }

    req.user = user;
    next();
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      res.setHeader('X-Auth-Error', 'session-expired');
      return res.status(401).json({
        error: 'Session expired. Please log in again.',
        code: 'AUTH_TOKEN_EXPIRED',
      });
    }

    console.warn(
      'Token verification failed:',
      error instanceof Error ? error.message : String(error),
    );
    res.setHeader('X-Auth-Error', 'invalid-token');
    return res.status(401).json({
      error: 'Invalid token',
      code: 'AUTH_TOKEN_INVALID',
    });
  }
};

// Generate JWT token
export const generateToken = (user) => {
  if (portalSso.enabled) throw new Error('Local JWT issuance is disabled in Codey SSO mode');
  return jwt.sign(
    {
      userId: user.id,
      username: user.username
    },
    resolveJwtSecret(),
    { expiresIn: '7d' }
  );
};

// WebSocket authentication function
export const authenticateWebSocket = (token) => {
  if (portalSso.enabled) return null;
  // Platform mode: bypass token validation, return first user
  if (IS_PLATFORM) {
    try {
      const user = userDb.getFirstUser();
      if (user) {
        return { id: user.id, userId: user.id, username: user.username };
      }
      return null;
    } catch (error) {
      console.error('Platform mode WebSocket error:', error);
      return null;
    }
  }

  // Normal OSS JWT validation
  if (!token) {
    return null;
  }

  try {
    const decoded = jwt.verify(token, resolveJwtSecret());
    // Verify user actually exists in database (matches REST authenticateToken behavior)
    const user = userDb.getUserById(decoded.userId);
    if (!user) {
      return null;
    }
    return { userId: user.id, username: user.username };
  } catch (error) {
    if (!(error instanceof jwt.TokenExpiredError)) {
      console.warn(
        'WebSocket token verification failed:',
        error instanceof Error ? error.message : String(error),
      );
    }
    return null;
  }
};
