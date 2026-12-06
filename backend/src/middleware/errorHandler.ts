import { ErrorHandler } from 'hono';
import { Env, Variables } from '../types/env';

/**
 * Strips sensitive patterns (bearer tokens, JWTs, private keys, secrets) before server logging.
 */
export function sanitizeForLogs(text: string): string {
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/ey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g, '[REDACTED_JWT]')
    .replace(/-----BEGIN[A-Z\s]+KEY-----[^-]+-----END[A-Z\s]+KEY-----/gs, '[REDACTED_KEY]');
}

/**
 * Safe, explicitly controlled application error class.
 * Only errors instantiated from this class (or explicitly flagged) are allowed
 * to return customized messages and status codes to clients.
 */
export class AppError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, message: string, code: string = 'REQUEST_ERROR') {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

/**
 * Safely extracts an error message string from any arbitrary thrown value
 * (Error instance, plain object, string, number, null, or undefined).
 * Never accesses properties on null or undefined.
 */
export function extractErrorMessage(err: unknown, fallback: string = 'Internal Server Error'): string {
  if (err === null || err === undefined) {
    return fallback;
  }

  if (typeof err === 'object') {
    if ('message' in err && typeof (err as any).message === 'string' && (err as any).message.trim().length > 0) {
      return (err as any).message;
    }
    return fallback;
  }

  if (typeof err === 'string') {
    const trimmed = err.trim();
    return trimmed.length > 0 ? trimmed : fallback;
  }

  if (typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint') {
    return String(err);
  }

  return fallback;
}

/**
 * Safely extracts a stack trace string only if the thrown value is a non-null object
 * and contains a string property named 'stack'.
 */
export function extractErrorStack(err: unknown): string | undefined {
  if (err !== null && typeof err === 'object' && 'stack' in err && typeof (err as any).stack === 'string') {
    return (err as any).stack;
  }
  return undefined;
}

/**
 * Safely extracts an HTTP status code if present and valid.
 */
function extractErrorStatus(err: unknown, fallback: number = 500): number {
  if (
    err !== null &&
    typeof err === 'object' &&
    'status' in err &&
    typeof (err as any).status === 'number' &&
    (err as any).status >= 400 &&
    (err as any).status < 600
  ) {
    return (err as any).status;
  }
  return fallback;
}

/**
 * Maps standard HTTP status codes to generic, safe error payloads for unknown errors.
 */
function getGenericClientError(status: number): { error: string; code: string } {
  switch (status) {
    case 400:
      return { error: 'Bad Request', code: 'BAD_REQUEST' };
    case 401:
      return { error: 'Unauthorized', code: 'UNAUTHORIZED' };
    case 403:
      return { error: 'Forbidden', code: 'FORBIDDEN' };
    case 404:
      return { error: 'Not Found', code: 'NOT_FOUND' };
    case 405:
      return { error: 'Method Not Allowed', code: 'METHOD_NOT_ALLOWED' };
    case 409:
      return { error: 'Conflict', code: 'CONFLICT' };
    case 429:
      return { error: 'Too Many Requests', code: 'TOO_MANY_REQUESTS' };
    default:
      return { error: 'Bad Request', code: 'BAD_REQUEST' };
  }
}

/**
 * Production-Safe Centralized Error Handler.
 * Returns generic, non-leaking responses for all unknown errors,
 * while allowing trusted AppError instances to convey safe user-facing feedback.
 * Safely handles any possible thrown value in development and production modes.
 */
export const errorHandler: ErrorHandler<{ Bindings: Env; Variables: Variables }> = (err, c) => {
  const isDev = c.env.ENVIRONMENT === 'development';
  const status = extractErrorStatus(err, 500);

  // Server-side logging with credential and token sanitization
  const rawMessage = extractErrorMessage(err, 'Unknown error');
  const logMessage = sanitizeForLogs(rawMessage);
  console.error(`[ACCA Master Server Error] HTTP ${status}: ${logMessage}`);

  // 1. Trusted Application Errors: strictly only instances of AppError may expose custom details
  if (err instanceof AppError) {
    const appStatus =
      typeof err.status === 'number' && err.status >= 400 && err.status < 600
        ? err.status
        : 400;
    const appCode = typeof err.code === 'string' ? err.code : 'REQUEST_ERROR';

    return c.json(
      {
        success: false,
        error: err.message,
        code: appCode,
      },
      appStatus as any
    );
  }

  // 2. Unknown Client Errors (4xx): mask internal message, return generic structured error
  if (status >= 400 && status < 500) {
    const generic = getGenericClientError(status);
    return c.json(
      {
        success: false,
        error: generic.error,
        code: generic.code,
      },
      status as any
    );
  }

  // 3. Unknown Server Errors (5xx)
  if (!isDev) {
    // Production/Staging: Strictly generic error payload
    return c.json(
      {
        success: false,
        error: 'Internal Server Error',
        code: 'INTERNAL_ERROR',
      },
      500
    );
  }

  // Development mode: Safely extract debug details for any thrown value without leaking secrets
  const devMessage = sanitizeForLogs(extractErrorMessage(err, 'Internal Server Error'));
  const devStack = extractErrorStack(err);

  return c.json(
    {
      success: false,
      error: devMessage,
      code: 'INTERNAL_ERROR',
      stack: devStack ? sanitizeForLogs(devStack) : undefined,
    },
    500
  );
};
