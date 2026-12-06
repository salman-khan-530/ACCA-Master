import { MiddlewareHandler } from 'hono';
import { Env, Variables } from '../types/env';
import { FirestoreService } from '../services/firestore';
import { sanitizeForLogs } from './errorHandler';

/**
 * Account Status Middleware (SEC-03).
 * Enforces that:
 * 1. The user is authenticated (c.get('user') is present from requireAuth).
 * 2. The user account in `users/{uid}` does not have status === 'inactive'.
 *
 * If the user's account is suspended / inactive, denies access with HTTP 403 ACCOUNT_INACTIVE.
 * Active administrators in `admins/{uid}` are never blocked by student deactivations.
 */
export const requireActiveUser = (): MiddlewareHandler<{ Bindings: Env; Variables: Variables }> => {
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
      const userDoc = await firestore.getDocument<any>('users', user.uid);

      if (userDoc?.data?.status === 'inactive') {
        // Check if user is an active admin bypass
        const adminDoc = await firestore.getDocument<any>('admins', user.uid);
        if (adminDoc?.data?.status === 'active') {
          return await next();
        }

        console.warn(
          `[ACCA Master RBAC] Inactive account blocked: UID "${sanitizeForLogs(user.uid)}" status is "inactive".`
        );
        return c.json(
          {
            success: false,
            error: 'Account suspended: Your student account is inactive. Please contact administration.',
            code: 'ACCOUNT_INACTIVE',
          },
          403
        );
      }

      await next();
    } catch (err: any) {
      // If user document is simply not found (404), allow continuation (e.g. initial onboarding)
      if (err?.status === 404) {
        return await next();
      }
      console.error(
        `[ACCA Master RBAC] Error checking account status for UID "${sanitizeForLogs(user.uid)}": ${sanitizeForLogs(err?.message || 'Unknown error')}`
      );
      // For standard operational resilience, if Firestore is reachable but an error was thrown, pass to error handler
      throw err;
    }
  };
};
