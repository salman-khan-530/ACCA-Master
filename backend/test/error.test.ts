import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { errorHandler, AppError } from '../src/middleware/errorHandler';
import { Env, Variables } from '../src/types/env';

describe('Error Handling Middleware', () => {
  it('returns generic 500 without stack trace or internal message in production', async () => {
    const testApp = new Hono<{ Bindings: Env; Variables: Variables }>();
    testApp.onError(errorHandler);

    testApp.get('/crash', () => {
      throw new Error('Sensitive database connection string leaked here: postgresql://...');
    });

    const res = await testApp.request('http://localhost/crash', {}, {
      ENVIRONMENT: 'production',
      FIREBASE_PROJECT_ID: 'acca-master',
      CORS_ORIGINS: '*',
    });

    expect(res.status).toBe(500);
    const data = await res.json();
    expect(data).toEqual({
      success: false,
      error: 'Internal Server Error',
      code: 'INTERNAL_ERROR',
    });
    // Ensure sensitive message and stack are NOT leaked
    expect(JSON.stringify(data)).not.toContain('postgresql');
    expect(data.stack).toBeUndefined();
  });

  it('includes debug message in development mode', async () => {
    const testApp = new Hono<{ Bindings: Env; Variables: Variables }>();
    testApp.onError(errorHandler);

    testApp.get('/dev-crash', () => {
      throw new Error('Test debug exception');
    });

    const res = await testApp.request('http://localhost/dev-crash', {}, {
      ENVIRONMENT: 'development',
      FIREBASE_PROJECT_ID: 'acca-master',
      CORS_ORIGINS: '*',
    });

    expect(res.status).toBe(500);
    const data = await res.json();
    expect(data.error).toBe('Test debug exception');
    expect(data.stack).toBeDefined();
  });

  it('masks internal messages for unknown 400 client errors', async () => {
    const testApp = new Hono<{ Bindings: Env; Variables: Variables }>();
    testApp.onError(errorHandler);

    testApp.get('/unknown-400', () => {
      const err: any = new Error('Sensitive database syntax error: SELECT * FROM admin_secrets');
      err.status = 400;
      throw err;
    });

    const res = await testApp.request('http://localhost/unknown-400', {}, {
      ENVIRONMENT: 'production',
      FIREBASE_PROJECT_ID: 'acca-master',
      CORS_ORIGINS: '*',
    });

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data).toEqual({
      success: false,
      error: 'Bad Request',
      code: 'BAD_REQUEST',
    });
    expect(JSON.stringify(data)).not.toContain('admin_secrets');
  });

  it('masks internal messages for unknown 404 client errors', async () => {
    const testApp = new Hono<{ Bindings: Env; Variables: Variables }>();
    testApp.onError(errorHandler);

    testApp.get('/unknown-404', () => {
      const err: any = new Error('File /var/secrets/internal_config.json does not exist');
      err.status = 404;
      throw err;
    });

    const res = await testApp.request('http://localhost/unknown-404', {}, {
      ENVIRONMENT: 'production',
      FIREBASE_PROJECT_ID: 'acca-master',
      CORS_ORIGINS: '*',
    });

    expect(res.status).toBe(404);
    const data = await res.json();
    expect(data).toEqual({
      success: false,
      error: 'Not Found',
      code: 'NOT_FOUND',
    });
    expect(JSON.stringify(data)).not.toContain('/var/secrets');
  });

  it('safely exposes message and status code from trusted AppError (404)', async () => {
    const testApp = new Hono<{ Bindings: Env; Variables: Variables }>();
    testApp.onError(errorHandler);

    testApp.get('/trusted-404', () => {
      throw new AppError(404, 'The requested ACCA topic was not found.', 'TOPIC_NOT_FOUND');
    });

    const res = await testApp.request('http://localhost/trusted-404', {}, {
      ENVIRONMENT: 'production',
      FIREBASE_PROJECT_ID: 'acca-master',
      CORS_ORIGINS: '*',
    });

    expect(res.status).toBe(404);
    const data = await res.json();
    expect(data).toEqual({
      success: false,
      error: 'The requested ACCA topic was not found.',
      code: 'TOPIC_NOT_FOUND',
    });
  });

  it('safely exposes message and status code from trusted AppError (400)', async () => {
    const testApp = new Hono<{ Bindings: Env; Variables: Variables }>();
    testApp.onError(errorHandler);

    testApp.get('/trusted-400', () => {
      throw new AppError(400, 'Invalid exam duration specified.', 'INVALID_EXAM_DURATION');
    });

    const res = await testApp.request('http://localhost/trusted-400', {}, {
      ENVIRONMENT: 'production',
      FIREBASE_PROJECT_ID: 'acca-master',
      CORS_ORIGINS: '*',
    });

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data).toEqual({
      success: false,
      error: 'Invalid exam duration specified.',
      code: 'INVALID_EXAM_DURATION',
    });
  });

  it('rejects plain object pretending to be AppError with isAppError: true', async () => {
    const testApp = new Hono<{ Bindings: Env; Variables: Variables }>();
    testApp.use('*', async (c, next) => {
      try {
        await next();
      } catch (err) {
        return errorHandler(err as any, c);
      }
    });
    testApp.onError(errorHandler);

    testApp.get('/spoofed-app-error', () => {
      throw {
        isAppError: true,
        status: 400,
        code: 'SPOOFED_UNAUTHORIZED_LEAK',
        message: 'Internal table credentials: postgres://admin:secret@db:5432/main',
      };
    });

    const res = await testApp.request('http://localhost/spoofed-app-error', {}, {
      ENVIRONMENT: 'production',
      FIREBASE_PROJECT_ID: 'acca-master',
      CORS_ORIGINS: '*',
    });

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data).toEqual({
      success: false,
      error: 'Bad Request',
      code: 'BAD_REQUEST',
    });
    // Ensure none of the plain object's custom properties or sensitive messages leaked
    expect(JSON.stringify(data)).not.toContain('postgres://');
    expect(JSON.stringify(data)).not.toContain('SPOOFED_UNAUTHORIZED_LEAK');
    expect(JSON.stringify(data)).not.toContain('isAppError');
  });

  it('rejects ordinary Error instance with isAppError: true property', async () => {
    const testApp = new Hono<{ Bindings: Env; Variables: Variables }>();
    testApp.onError(errorHandler);

    testApp.get('/spoofed-error-instance', () => {
      const err: any = new Error('Sensitive internal error message in Error instance');
      err.isAppError = true;
      err.status = 400;
      err.code = 'SPOOFED_INSTANCE_CODE';
      throw err;
    });

    const res = await testApp.request('http://localhost/spoofed-error-instance', {}, {
      ENVIRONMENT: 'production',
      FIREBASE_PROJECT_ID: 'acca-master',
      CORS_ORIGINS: '*',
    });

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data).toEqual({
      success: false,
      error: 'Bad Request',
      code: 'BAD_REQUEST',
    });
    expect(JSON.stringify(data)).not.toContain('Sensitive internal error message');
    expect(JSON.stringify(data)).not.toContain('SPOOFED_INSTANCE_CODE');
  });

  it('handles string thrown in development mode safely', async () => {
    const testApp = new Hono<{ Bindings: Env; Variables: Variables }>();
    testApp.use('*', async (c, next) => {
      try {
        await next();
      } catch (err) {
        return errorHandler(err as any, c);
      }
    });
    testApp.onError(errorHandler);

    testApp.get('/string-error', () => {
      throw 'Raw string error in dev mode';
    });

    const res = await testApp.request('http://localhost/string-error', {}, {
      ENVIRONMENT: 'development',
      FIREBASE_PROJECT_ID: 'acca-master',
      CORS_ORIGINS: '*',
    });

    expect(res.status).toBe(500);
    const data = await res.json();
    expect(data).toEqual({
      success: false,
      error: 'Raw string error in dev mode',
      code: 'INTERNAL_ERROR',
    });
    expect(data.stack).toBeUndefined();
  });

  it('handles null thrown in development mode safely with fallback message', async () => {
    const testApp = new Hono<{ Bindings: Env; Variables: Variables }>();
    testApp.use('*', async (c, next) => {
      try {
        await next();
      } catch (err) {
        return errorHandler(err as any, c);
      }
    });
    testApp.onError(errorHandler);

    testApp.get('/null-error', () => {
      throw null;
    });

    const res = await testApp.request('http://localhost/null-error', {}, {
      ENVIRONMENT: 'development',
      FIREBASE_PROJECT_ID: 'acca-master',
      CORS_ORIGINS: '*',
    });

    expect(res.status).toBe(500);
    const data = await res.json();
    expect(data).toEqual({
      success: false,
      error: 'Internal Server Error',
      code: 'INTERNAL_ERROR',
    });
    expect(data.stack).toBeUndefined();
  });

  it('handles undefined thrown in development mode safely with fallback message', async () => {
    const testApp = new Hono<{ Bindings: Env; Variables: Variables }>();
    testApp.use('*', async (c, next) => {
      try {
        await next();
      } catch (err) {
        return errorHandler(err as any, c);
      }
    });
    testApp.onError(errorHandler);

    testApp.get('/undefined-error', () => {
      throw undefined;
    });

    const res = await testApp.request('http://localhost/undefined-error', {}, {
      ENVIRONMENT: 'development',
      FIREBASE_PROJECT_ID: 'acca-master',
      CORS_ORIGINS: '*',
    });

    expect(res.status).toBe(500);
    const data = await res.json();
    expect(data).toEqual({
      success: false,
      error: 'Internal Server Error',
      code: 'INTERNAL_ERROR',
    });
    expect(data.stack).toBeUndefined();
  });

  it('handles number thrown in development mode safely', async () => {
    const testApp = new Hono<{ Bindings: Env; Variables: Variables }>();
    testApp.use('*', async (c, next) => {
      try {
        await next();
      } catch (err) {
        return errorHandler(err as any, c);
      }
    });
    testApp.onError(errorHandler);

    testApp.get('/number-error', () => {
      throw 503;
    });

    const res = await testApp.request('http://localhost/number-error', {}, {
      ENVIRONMENT: 'development',
      FIREBASE_PROJECT_ID: 'acca-master',
      CORS_ORIGINS: '*',
    });

    expect(res.status).toBe(500);
    const data = await res.json();
    expect(data).toEqual({
      success: false,
      error: '503',
      code: 'INTERNAL_ERROR',
    });
    expect(data.stack).toBeUndefined();
  });
});
