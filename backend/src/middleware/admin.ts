import { MiddlewareHandler } from 'hono';
import { Env, Variables } from '../types/env';
import { FirestoreService } from '../services/firestore';
import { AdminRegistryEntry } from '../types/admin';
import { sanitizeForLogs } from './errorHandler';

/**
 * Authoritative Admin Authorization Middleware.
 * Enforces that:
 * 1. The user is authenticated (c.get('user') is present from requireAuth).
 * 2. An authoritative record exists in `admins/{uid}` in Firestore.
 * 3. The admin record has status === 'active'.
 *
 * Never trusts users/{uid}.role or client claims or request bodies.
 */
export const requireAdmin = (): MiddlewareHandler<{ Bindings: Env; Variables: Variables }> => {
  return async (c, next) => {
    const user = c.get('user');

    if (!user || !user.uid) {
      return c.json(
        {
          success: false,
          error: 'Authentication required. Missing user context.',
          code: 'UNAUTHORIZED',
        },
        401
      );
    }

    try {
      const firestore = new FirestoreService(c.env);
      const adminDoc = await firestore.getDocument<AdminRegistryEntry>('admins', user.uid);

      if (!adminDoc || !adminDoc.data) {
        console.warn(
          `[ACCA Master RBAC] Admin access denied: UID "${sanitizeForLogs(user.uid)}" not registered in admins collection.`
        );
        return c.json(
          {
            success: false,
            error: 'Forbidden: Authoritative administrator privileges required.',
            code: 'FORBIDDEN',
          },
          403
        );
      }

      if (adminDoc.data.status !== 'active') {
        console.warn(
          `[ACCA Master RBAC] Admin access denied: UID "${sanitizeForLogs(user.uid)}" status is "${sanitizeForLogs(String(adminDoc.data.status))}".`
        );
        return c.json(
          {
            success: false,
            error: 'Forbidden: Administrator access has been revoked or deactivated.',
            code: 'FORBIDDEN',
          },
          403
        );
      }

      // Attach authoritative admin data to request context
      c.set('admin', {
        uid: user.uid,
        email: adminDoc.data.email || user.email,
        status: adminDoc.data.status,
      });

      await next();
    } catch (err: any) {
      console.error(
        `[ACCA Master RBAC Error] Verification failed: ${sanitizeForLogs(err?.message || 'Unknown error')}`
      );
      return c.json(
        {
          success: false,
          error: 'Forbidden: Authoritative administrator privileges required.',
          code: 'FORBIDDEN',
        },
        403
      );
    }
  };
};
