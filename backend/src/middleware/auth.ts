import { MiddlewareHandler } from 'hono';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { Env, Variables } from '../types/env';
import { sanitizeForLogs } from './errorHandler';

// Google's official JWKS endpoint for Firebase Authentication ID tokens (RFC 7517)
const GOOGLE_JWKS_URL = new URL(
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
);

// Cached remote key set with automatic HTTP Cache-Control header respect
let remoteJWKSet: ReturnType<typeof createRemoteJWKSet> | null = null;

function getRemoteJWKSet() {
  if (!remoteJWKSet) {
    remoteJWKSet = createRemoteJWKSet(GOOGLE_JWKS_URL);
  }
  return remoteJWKSet;
}

/**
 * Verifies a Firebase Authentication ID token cryptographically.
 * Validates issuer, audience, RS256 algorithm, expiry, and subject.
 */
export async function verifyFirebaseIdToken(
  token: string,
  projectId: string
): Promise<{ uid: string; email: string; name?: string; claims: Record<string, unknown> }> {
  // Basic structural check for 3-part JWT
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed token structure');
  }

  const JWKS = getRemoteJWKSet();

  const { payload, protectedHeader } = await jwtVerify(token, JWKS, {
    issuer: `https://securetoken.google.com/${projectId}`,
    audience: projectId,
    algorithms: ['RS256'],
  });

  if (!protectedHeader.kid) {
    throw new Error('Token header missing key ID (kid)');
  }

  if (!payload.sub || typeof payload.sub !== 'string' || payload.sub.trim().length === 0) {
    throw new Error('Token payload missing valid subject (sub)');
  }

  return {
    uid: payload.sub,
    email: (payload.email as string) || '',
    name: (payload.name as string) || undefined,
    claims: payload as Record<string, unknown>,
  };
}

/**
 * Authentication middleware for protected endpoints.
 * Validates 'Authorization: Bearer <idToken>' and sets verified user on context.
 * Returns generic, non-leaking authentication error messages to clients.
 */
export const requireAuth = (): MiddlewareHandler<{ Bindings: Env; Variables: Variables }> => {
  return async (c, next) => {
    const authHeader = c.req.header('Authorization');

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return c.json(
        {
          success: false,
          error: 'Authentication required. Missing or malformed Authorization header.',
          code: 'UNAUTHORIZED',
        },
        401
      );
    }

    const token = authHeader.substring(7).trim();

    // Early validation of token format
    if (!token || token.split('.').length !== 3) {
      return c.json(
        {
          success: false,
          error: 'Authentication failed: invalid token format.',
          code: 'INVALID_TOKEN',
        },
        401
      );
    }

    const projectId = c.env.FIREBASE_PROJECT_ID;

    if (!projectId) {
      console.error('[ACCA Master Auth] FIREBASE_PROJECT_ID binding is missing in environment.');
      return c.json(
        {
          success: false,
          error: 'Internal Server Error',
          code: 'SERVER_MISCONFIGURED',
        },
        500
      );
    }

    try {
      const verified = await verifyFirebaseIdToken(token, projectId);

      c.set('user', {
        uid: verified.uid,
        email: verified.email,
        name: verified.name,
      });

      await next();
    } catch (err: any) {
      // Server-side diagnostic log with credential/token sanitization
      const safeReason = sanitizeForLogs(err?.message || 'Unknown reason');
      console.warn(`[ACCA Master Auth] ID Token verification failed: ${safeReason}`);

      // Generic client response (no internal JWT error leakage)
      return c.json(
        {
          success: false,
          error: 'Authentication failed: invalid or expired token.',
          code: 'INVALID_TOKEN',
        },
        401
      );
    }
  };
};
