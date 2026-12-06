import { Hono } from 'hono';
import { Env, Variables } from '../types/env';

const startTime = Date.now();

export const healthRouter = new Hono<{ Bindings: Env; Variables: Variables }>();

healthRouter.get('/', (c) => {
  const uptimeSeconds = Math.round((Date.now() - startTime) / 1000);

  return c.json({
    status: 'ok',
    service: 'acca-master-backend',
    version: '1.0.0',
    environment: c.env.ENVIRONMENT || 'development',
    timestamp: new Date().toISOString(),
    uptimeSeconds,
  });
});
