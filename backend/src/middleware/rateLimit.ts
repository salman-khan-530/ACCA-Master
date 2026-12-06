import { Context } from 'hono';
import { Env, Variables } from '../types/env';

// In-memory fixed-window fallback strictly limited to local development & unit tests
interface RateLimitWindow {
  count: number;
  resetAt: number;
}
const memoryRateLimits = new Map<string, RateLimitWindow>();

const DO_CHECK_URL = 'https://rate-limiter.internal/check';
const DO_TIMEOUT_MS = 2500;
const UNAVAILABLE_RETRY_AFTER_SECONDS = 5;

export const DEFAULT_RATE_LIMIT_SHARDS = 16;
export const MAX_RATE_LIMIT_SHARDS = 256;

const FNV_OFFSET_BASIS_32 = 2166136261;
const FNV_PRIME_32 = 16777619;

/**
 * Deterministic unsigned 32-bit FNV-1a hash used to distribute rate-limit keys
 * evenly across a bounded shard ring without external dependencies.
 */
export function fnv1a32(input: string): number {
  let hash = FNV_OFFSET_BASIS_32;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, FNV_PRIME_32) >>> 0;
  }
  return hash >>> 0;
}

export function extractRateLimitPolicy(key: string): string {
  const colonIdx = key.indexOf(':');
  const rawPolicy = colonIdx > 0 ? key.slice(0, colonIdx) : key;
  const sanitized = rawPolicy.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  return sanitized.length > 0 ? sanitized.slice(0, 48) : 'default';
}

export function resolveShardCount(
  rawValue: unknown
): { ok: true; count: number } | { ok: false; error: string } {
  if (rawValue === undefined || rawValue === null) {
    return { ok: true, count: DEFAULT_RATE_LIMIT_SHARDS };
  }

  if (typeof rawValue === 'number') {
    if (Number.isInteger(rawValue) && rawValue >= 1 && rawValue <= MAX_RATE_LIMIT_SHARDS) {
      return { ok: true, count: rawValue };
    }
    return {
      ok: false,
      error: `RATE_LIMIT_SHARDS must be an integer between 1 and ${MAX_RATE_LIMIT_SHARDS}.`,
    };
  }

  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (trimmed === '') {
      return { ok: true, count: DEFAULT_RATE_LIMIT_SHARDS };
    }
    if (!/^\d+$/.test(trimmed)) {
      return {
        ok: false,
        error: `RATE_LIMIT_SHARDS must be an integer between 1 and ${MAX_RATE_LIMIT_SHARDS}.`,
      };
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_RATE_LIMIT_SHARDS) {
      return { ok: true, count: parsed };
    }
  }

  return {
    ok: false,
    error: `RATE_LIMIT_SHARDS must be an integer between 1 and ${MAX_RATE_LIMIT_SHARDS}.`,
  };
}

export function getShardIndex(key: string, shardCount: number): number {
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new RangeError(`Invalid shardCount: ${shardCount}`);
  }
  return fnv1a32(key) % shardCount;
}

/**
 * Computes the bounded Durable Object shard name for a given environment and full
 * rate-limit key (`<env>:<policy>:shard:<index>`). The full `key` is still sent in
 * the DO SQLite payload so identities sharing a shard never share counters.
 */
export function getDurableObjectShardName(
  envName: string,
  key: string,
  shardCount: number = DEFAULT_RATE_LIMIT_SHARDS
): string {
  const normalizedEnv = envName.trim() || 'default';
  const policy = extractRateLimitPolicy(key);
  const shardIndex = getShardIndex(key, shardCount);
  return `${normalizedEnv}:${policy}:shard:${shardIndex}`;
}

export interface RateLimitResult {
  allowed: boolean;
  unavailable?: boolean;
  retryAfter?: number;
  remaining?: number;
  limit?: number;
  resetAt?: number;
}

function getNormalizedEnv(c: Context<{ Bindings: Env; Variables: Variables }>): string {
  return String(c.env?.ENVIRONMENT || '').trim().toLowerCase();
}

function isLocalMemoryFallbackAllowed(envName: string): boolean {
  return envName === 'development' || envName === 'test';
}

function sanitizeIpSegment(raw: string): string {
  return raw.trim().slice(0, 64);
}

/**
 * Extracts a trusted identifier for rate limiting:
 * - Authenticated requests always key by verified Firebase UID.
 * - Unauthenticated requests in production/staging strictly trust Cloudflare's
 *   `CF-Connecting-IP` header and never trust arbitrary `X-Forwarded-For` headers.
 * - Local development/test environments may fall back to `X-Forwarded-For` when
 *   `CF-Connecting-IP` is absent.
 */
export function getClientRateLimitIdentifier(
  c: Context<{ Bindings: Env; Variables: Variables }>,
  prefix: string = 'rate'
): string {
  const user = c.get('user');
  if (user && user.uid) {
    return `${prefix}:uid:${user.uid}`;
  }

  const cfIp = c.req.header('cf-connecting-ip');
  if (cfIp && cfIp.trim().length > 0) {
    return `${prefix}:ip:${sanitizeIpSegment(cfIp)}`;
  }

  const envName = getNormalizedEnv(c);
  if (isLocalMemoryFallbackAllowed(envName)) {
    const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
    if (forwarded && forwarded.length > 0) {
      return `${prefix}:ip:${sanitizeIpSegment(forwarded)}`;
    }
  }

  return `${prefix}:ip:anon`;
}

function isValidDurableObjectResponse(data: unknown): data is {
  success: true;
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
  retryAfter: number;
} {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const record = data as Record<string, unknown>;
  return (
    record.success === true &&
    typeof record.allowed === 'boolean' &&
    typeof record.limit === 'number' &&
    Number.isInteger(record.limit) &&
    record.limit >= 1 &&
    typeof record.remaining === 'number' &&
    Number.isInteger(record.remaining) &&
    record.remaining >= 0 &&
    record.remaining <= record.limit &&
    typeof record.retryAfter === 'number' &&
    Number.isFinite(record.retryAfter) &&
    record.retryAfter >= 0 &&
    typeof record.resetAt === 'number' &&
    Number.isFinite(record.resetAt) &&
    record.resetAt > 0
  );
}

/**
 * Evaluates a rate limit policy using the SQLite-backed Durable Object (`RATE_LIMITER_DO`).
 *
 * Security behavior:
 * - Production & staging: ALWAYS requires `RATE_LIMITER_DO` and fails closed with
 *   `{ allowed: false, unavailable: true }` if the binding is missing, errors, times out,
 *   or returns malformed data. Never falls back to in-memory counters.
 * - Development & test: Uses `RATE_LIMITER_DO` when bound; falls back to an in-memory
 *   fixed-window counter only when no Durable Object binding is present.
 */
export async function checkRateLimit(
  c: Context<{ Bindings: Env; Variables: Variables }>,
  key: string,
  maxRequests: number = 30,
  windowSeconds: number = 60
): Promise<RateLimitResult> {
  const cleanKey = typeof key === 'string' ? key.trim() : '';
  if (!cleanKey || !Number.isInteger(maxRequests) || maxRequests < 1 || !Number.isInteger(windowSeconds) || windowSeconds < 1) {
    console.error('[ACCA Master RateLimiter] Invalid rate limit parameters.');
    return {
      allowed: false,
      unavailable: true,
      retryAfter: UNAVAILABLE_RETRY_AFTER_SECONDS,
    };
  }

  const envName = getNormalizedEnv(c);
  const localAllowed = isLocalMemoryFallbackAllowed(envName);
  const doNamespace = c.env?.RATE_LIMITER_DO;

  const hasValidDoNamespace = Boolean(
    doNamespace &&
      typeof doNamespace.idFromName === 'function' &&
      typeof doNamespace.get === 'function'
  );

  // Distributed Durable Object path (mandatory for production/staging and any non-local env)
  if (!localAllowed || hasValidDoNamespace) {
    if (!hasValidDoNamespace || !doNamespace) {
      console.error('[ACCA Master RateLimiter] Durable Object binding is missing in distributed environment.');
      return {
        allowed: false,
        unavailable: true,
        retryAfter: UNAVAILABLE_RETRY_AFTER_SECONDS,
      };
    }

    const shardConfig = resolveShardCount(c.env?.RATE_LIMIT_SHARDS);
    if (!shardConfig.ok) {
      console.error(`[ACCA Master RateLimiter] ${shardConfig.error}`);
      return {
        allowed: false,
        unavailable: true,
        retryAfter: UNAVAILABLE_RETRY_AFTER_SECONDS,
      };
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    try {
      const scopedObjectName = getDurableObjectShardName(envName, cleanKey, shardConfig.count);
      const doId = doNamespace.idFromName(scopedObjectName);
      const stub = doNamespace.get(doId);

      const fetchPromise = stub.fetch(DO_CHECK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: cleanKey,
          maxRequests,
          windowSeconds,
        }),
      });

      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error('Durable Object rate limiter timeout'));
        }, DO_TIMEOUT_MS);
      });

      const response = await Promise.race([fetchPromise, timeoutPromise]);

      if (!response || !response.ok) {
        console.error('[ACCA Master RateLimiter] Durable Object returned non-OK status.');
        return {
          allowed: false,
          unavailable: true,
          retryAfter: UNAVAILABLE_RETRY_AFTER_SECONDS,
        };
      }

      const payload: unknown = await response.json();
      if (!isValidDurableObjectResponse(payload)) {
        console.error('[ACCA Master RateLimiter] Durable Object returned malformed payload.');
        return {
          allowed: false,
          unavailable: true,
          retryAfter: UNAVAILABLE_RETRY_AFTER_SECONDS,
        };
      }

      if (!payload.allowed) {
        return {
          allowed: false,
          unavailable: false,
          retryAfter: Math.max(1, Math.ceil(payload.retryAfter)),
          remaining: 0,
          limit: payload.limit,
          resetAt: payload.resetAt,
        };
      }

      return {
        allowed: true,
        unavailable: false,
        retryAfter: 0,
        remaining: Math.max(0, payload.remaining),
        limit: payload.limit,
        resetAt: payload.resetAt,
      };
    } catch {
      console.error('[ACCA Master RateLimiter] Distributed rate limiter request failed.');
      return {
        allowed: false,
        unavailable: true,
        retryAfter: UNAVAILABLE_RETRY_AFTER_SECONDS,
      };
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }
  }

  // Local development / unit-test in-memory fixed-window fallback
  const now = Date.now();
  const existing = memoryRateLimits.get(cleanKey);

  if (!existing || now >= existing.resetAt) {
    const resetAt = now + windowSeconds * 1000;
    memoryRateLimits.set(cleanKey, {
      count: 1,
      resetAt,
    });
    return {
      allowed: true,
      unavailable: false,
      remaining: Math.max(0, maxRequests - 1),
      limit: maxRequests,
      resetAt,
      retryAfter: 0,
    };
  }

  if (existing.count >= maxRequests) {
    const retryAfter = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
    return {
      allowed: false,
      unavailable: false,
      retryAfter,
      remaining: 0,
      limit: maxRequests,
      resetAt: existing.resetAt,
    };
  }

  existing.count += 1;
  return {
    allowed: true,
    unavailable: false,
    remaining: Math.max(0, maxRequests - existing.count),
    limit: maxRequests,
    resetAt: existing.resetAt,
    retryAfter: 0,
  };
}

/**
 * Formats standardized HTTP 429 or HTTP 503 responses with Retry-After headers.
 * Returns null if the request is allowed.
 */
export function buildRateLimitErrorResponse(
  c: Context<{ Bindings: Env; Variables: Variables }>,
  result: RateLimitResult,
  limitExceededMessage: string
): Response | null {
  if (result.unavailable) {
    c.header('Retry-After', String(result.retryAfter || UNAVAILABLE_RETRY_AFTER_SECONDS));
    return c.json(
      {
        success: false,
        error: 'Rate limiting service is temporarily unavailable. Please retry in a few seconds.',
        code: 'RATE_LIMITER_UNAVAILABLE',
      },
      503
    );
  }

  if (!result.allowed) {
    c.header('Retry-After', String(result.retryAfter || 60));
    return c.json(
      {
        success: false,
        error: limitExceededMessage,
        code: 'TOO_MANY_REQUESTS',
      },
      429
    );
  }

  return null;
}

// Utility to clear memory rate limits in unit tests
export function _resetMemoryRateLimits() {
  memoryRateLimits.clear();
}
