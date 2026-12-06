import { MiddlewareHandler } from 'hono';
import { Env, Variables } from '../types/env';

/**
 * Strict CORS Middleware for Cloudflare Workers.
 * Only permits requests from explicitly configured origins.
 * Never reflects arbitrary origins and never uses wildcard '*' with credentials.
 */
export const corsMiddleware = (): MiddlewareHandler<{ Bindings: Env; Variables: Variables }> => {
  return async (c, next) => {
    const origin = c.req.header('Origin') || '';
    const configuredOrigins = (c.env.CORS_ORIGINS || '')
      .split(',')
      .map((o) => o.trim())
      .filter((o) => o.length > 0 && o !== '*');

    const isOriginAllowed = origin.length > 0 && configuredOrigins.includes(origin);

    // Preflight OPTIONS requests
    if (c.req.method === 'OPTIONS') {
      if (!isOriginAllowed) {
        return c.json(
          {
            success: false,
            error: 'Origin not allowed by CORS policy.',
            code: 'CORS_ORIGIN_DENIED',
          },
          403
        );
      }

      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With, Idempotency-Key',
          'Access-Control-Max-Age': '86400',
          'Access-Control-Allow-Credentials': 'true',
          'Vary': 'Origin',
        },
      });
    }

    await next();

    // Attach CORS headers only if the origin is explicitly allowed
    if (isOriginAllowed) {
      c.res.headers.set('Access-Control-Allow-Origin', origin);
      c.res.headers.set('Access-Control-Allow-Credentials', 'true');
      c.res.headers.set('Vary', 'Origin');
    }
  };
};
