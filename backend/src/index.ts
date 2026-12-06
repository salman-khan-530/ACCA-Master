import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { Env, Variables } from './types/env';
import { corsMiddleware } from './middleware/cors';
import { errorHandler } from './middleware/errorHandler';
import { healthRouter } from './routes/health';
import { practiceRouter } from './routes/practice';
import { examsRouter } from './routes/exams';
import { adminRouter } from './routes/admin';
import { leaderboardRouter } from './routes/leaderboard';
export { RateLimiterDO } from './durable-objects/RateLimiterDO';

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

// Global Middleware
app.use('*', corsMiddleware());

// Request Body Size Protection (SEC-05): Rejects payloads > 512KB with HTTP 413
app.use(
  '*',
  bodyLimit({
    maxSize: 512 * 1024, // 512KB payload ceiling
    onError: (c) => {
      return c.json(
        {
          success: false,
          error: 'Payload Too Large: Request body exceeds maximum allowed limit of 512KB.',
          code: 'PAYLOAD_TOO_LARGE',
        },
        413
      );
    },
  })
);

app.use('*', async (c, next) => {
  try {
    await next();
  } catch (err) {
    return errorHandler(err as any, c);
  }
});
app.onError(errorHandler);

// Health & Status Routes
app.route('/health', healthRouter);
app.route('/api/health', healthRouter);

// Practice Routes
app.route('/practice', practiceRouter);
app.route('/api/practice', practiceRouter);

// Exam Lifecycle Routes
app.route('/exams', examsRouter);
app.route('/api/exams', examsRouter);

// Admin Management Routes
app.route('/admin', adminRouter);
app.route('/api/admin', adminRouter);

// Leaderboard Routes
app.route('/leaderboard', leaderboardRouter);
app.route('/api/leaderboard', leaderboardRouter);

// Root Index Route
app.get('/', (c) => {
  return c.json({
    service: 'ACCA Master Edge API',
    status: 'online',
    version: '1.0.0',
    documentation: '/health',
  });
});

// 404 Fallback for unmapped routes
app.notFound((c) => {
  return c.json(
    {
      success: false,
      error: `Route not found: ${c.req.method} ${c.req.path}`,
      code: 'NOT_FOUND',
    },
    404
  );
});

export default app;
