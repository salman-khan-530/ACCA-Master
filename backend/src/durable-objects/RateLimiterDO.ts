import { Env } from '../types/env';

export interface RateLimitCheckPayload {
  key: string;
  maxRequests: number;
  windowSeconds: number;
}

export interface RateLimitCheckResult {
  success: true;
  allowed: boolean;
  remaining: number;
  limit: number;
  resetAt: number;
  retryAfter: number;
}

interface RateLimitRow extends Record<string, ArrayBuffer | string | number | null> {
  policy_key: string;
  window_start_ms: number;
  count: number;
  expires_at_ms: number;
}

interface ExpiryAggregateRow extends Record<string, ArrayBuffer | string | number | null> {
  next_expiry: number | null;
}

const MAX_KEY_LENGTH = 256;
const MAX_REQUESTS_CEILING = 100_000;
const MAX_WINDOW_SECONDS_CEILING = 86_400; // 24 hours

/**
 * RateLimiterDO — SQLite-backed Cloudflare Durable Object implementing atomic
 * fixed-window rate limiting within bounded shards.
 *
 * Semantics:
 * - Bounded sharding: Worker middleware routes full rate-limit keys deterministically
 *   into a fixed shard (`<env>:<policy>:shard:<index>`), while SQLite stores the full
 *   `policy_key` (`TEXT PRIMARY KEY`) so users and policies sharing a shard stay isolated.
 * - Fixed-window counter anchored at `window_start_ms` when the first request of a
 *   window arrives (`expires_at_ms = window_start_ms + windowSeconds * 1000`).
 * - Concurrency safety: All state transitions execute inside `state.storage.transactionSync()`,
 *   serializing reads and SQL upserts so concurrent requests cannot overshoot `maxRequests`.
 * - Storage cleanup: Expired counters (`expires_at_ms <= nowMs`) are purged both on active
 *   requests and via Durable Object `alarm()` for inactive shards. Alarms reschedule to the
 *   earliest remaining `expires_at_ms` and stop automatically once a shard becomes empty.
 * - Security: This class is bound only via Worker `DurableObjectNamespace` (`RATE_LIMITER_DO`)
 *   and accepts only validated internal `POST /check` requests (never exposed publicly).
 */
export class RateLimiterDO implements DurableObject {
  private schemaInitialized = false;

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
    private readonly nowProvider: () => number = () => Date.now()
  ) {
    this.state.blockConcurrencyWhile(async () => {
      this.ensureSchema();
    });
  }

  private ensureSchema(): void {
    if (this.schemaInitialized) return;
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS rate_limits (
        policy_key TEXT PRIMARY KEY,
        window_start_ms INTEGER NOT NULL,
        count INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rate_limits_expires_at
        ON rate_limits(expires_at_ms);
    `);
    this.schemaInitialized = true;
  }

  private validatePayload(raw: unknown): { ok: true; value: RateLimitCheckPayload } | { ok: false; error: string } {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'Request payload must be a JSON object.' };
    }

    const record = raw as Record<string, unknown>;
    const { key, maxRequests, windowSeconds } = record;

    if (typeof key !== 'string' || key.trim().length === 0 || key.trim().length > MAX_KEY_LENGTH) {
      return {
        ok: false,
        error: `Field "key" must be a non-empty string up to ${MAX_KEY_LENGTH} characters.`,
      };
    }

    if (
      typeof maxRequests !== 'number' ||
      !Number.isInteger(maxRequests) ||
      maxRequests < 1 ||
      maxRequests > MAX_REQUESTS_CEILING
    ) {
      return {
        ok: false,
        error: `Field "maxRequests" must be an integer between 1 and ${MAX_REQUESTS_CEILING}.`,
      };
    }

    if (
      typeof windowSeconds !== 'number' ||
      !Number.isInteger(windowSeconds) ||
      windowSeconds < 1 ||
      windowSeconds > MAX_WINDOW_SECONDS_CEILING
    ) {
      return {
        ok: false,
        error: `Field "windowSeconds" must be an integer between 1 and ${MAX_WINDOW_SECONDS_CEILING}.`,
      };
    }

    return {
      ok: true,
      value: {
        key: key.trim(),
        maxRequests,
        windowSeconds,
      },
    };
  }

  private getNextExpiryMsInTx(): number | null {
    const rows = this.state.storage.sql
      .exec<ExpiryAggregateRow>('SELECT MIN(expires_at_ms) AS next_expiry FROM rate_limits')
      .toArray();
    const raw = rows[0]?.next_expiry;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  }

  /**
   * Removes expired rows inside an atomic SQLite transaction and returns the
   * earliest remaining expiration timestamp (if any active rows remain).
   */
  public purgeExpired(nowMs: number = this.nowProvider()): { nextExpiryMs: number | null } {
    this.ensureSchema();
    return this.state.storage.transactionSync(() => {
      this.state.storage.sql.exec('DELETE FROM rate_limits WHERE expires_at_ms <= ?', nowMs);
      return { nextExpiryMs: this.getNextExpiryMsInTx() };
    });
  }

  private async scheduleCleanupAlarm(nextExpiryMs: number | null, nowMs: number): Promise<void> {
    if (
      nextExpiryMs === null ||
      typeof this.state.storage.getAlarm !== 'function' ||
      typeof this.state.storage.setAlarm !== 'function'
    ) {
      return;
    }

    const targetAlarmMs = Math.max(nextExpiryMs, nowMs + 1);
    const currentAlarm = await this.state.storage.getAlarm();
    if (currentAlarm === null || currentAlarm <= nowMs || targetAlarmMs < currentAlarm) {
      await this.state.storage.setAlarm(targetAlarmMs);
    }
  }

  private evaluateLimitInternal(payload: RateLimitCheckPayload): {
    result: RateLimitCheckResult;
    nextExpiryMs: number | null;
    nowMs: number;
  } {
    this.ensureSchema();

    const nowMs = this.nowProvider();
    const windowMs = payload.windowSeconds * 1000;
    const nextExpiresAtMs = nowMs + windowMs;

    return this.state.storage.transactionSync(() => {
      // Remove any expired rows first so active shard storage stays clean
      this.state.storage.sql.exec('DELETE FROM rate_limits WHERE expires_at_ms <= ?', nowMs);

      const rows = this.state.storage.sql
        .exec<RateLimitRow>(
          'SELECT policy_key, window_start_ms, count, expires_at_ms FROM rate_limits WHERE policy_key = ?',
          payload.key
        )
        .toArray();

      const existing = rows[0];
      let result: RateLimitCheckResult;

      if (!existing || existing.expires_at_ms <= nowMs) {
        this.state.storage.sql.exec(
          `INSERT INTO rate_limits (policy_key, window_start_ms, count, expires_at_ms)
           VALUES (?, ?, 1, ?)
           ON CONFLICT(policy_key) DO UPDATE SET
             window_start_ms = excluded.window_start_ms,
             count = excluded.count,
             expires_at_ms = excluded.expires_at_ms`,
          payload.key,
          nowMs,
          nextExpiresAtMs
        );

        result = {
          success: true,
          allowed: true,
          remaining: Math.max(0, payload.maxRequests - 1),
          limit: payload.maxRequests,
          resetAt: nextExpiresAtMs,
          retryAfter: 0,
        };
      } else if (existing.count >= payload.maxRequests) {
        const retryAfter = Math.max(1, Math.ceil((existing.expires_at_ms - nowMs) / 1000));
        result = {
          success: true,
          allowed: false,
          remaining: 0,
          limit: payload.maxRequests,
          resetAt: existing.expires_at_ms,
          retryAfter,
        };
      } else {
        const updatedCount = existing.count + 1;
        this.state.storage.sql.exec(
          'UPDATE rate_limits SET count = ? WHERE policy_key = ?',
          updatedCount,
          payload.key
        );

        result = {
          success: true,
          allowed: true,
          remaining: Math.max(0, payload.maxRequests - updatedCount),
          limit: payload.maxRequests,
          resetAt: existing.expires_at_ms,
          retryAfter: 0,
        };
      }

      return {
        result,
        nextExpiryMs: this.getNextExpiryMsInTx(),
        nowMs,
      };
    });
  }

  /**
   * Evaluates and atomically updates the fixed-window counter in SQLite.
   */
  public evaluateLimit(payload: RateLimitCheckPayload): RateLimitCheckResult {
    return this.evaluateLimitInternal(payload).result;
  }

  /**
   * Durable Object alarm handler for cleaning up expired rate-limit rows in
   * inactive shards. Reschedules only while unexpired rows remain.
   */
  async alarm(): Promise<void> {
    const nowMs = this.nowProvider();
    const { nextExpiryMs } = this.purgeExpired(nowMs);
    if (nextExpiryMs !== null && typeof this.state.storage.setAlarm === 'function') {
      await this.state.storage.setAlarm(Math.max(nextExpiryMs, nowMs + 1));
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/check') {
      return Response.json(
        { success: false, error: 'Not Found', code: 'NOT_FOUND' },
        { status: 404 }
      );
    }

    if (request.method !== 'POST') {
      return Response.json(
        { success: false, error: 'Method Not Allowed', code: 'METHOD_NOT_ALLOWED' },
        { status: 405 }
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return Response.json(
        { success: false, error: 'Invalid JSON payload.', code: 'INVALID_RATE_LIMIT_REQUEST' },
        { status: 400 }
      );
    }

    const validation = this.validatePayload(rawBody);
    if (!validation.ok) {
      return Response.json(
        { success: false, error: validation.error, code: 'INVALID_RATE_LIMIT_REQUEST' },
        { status: 400 }
      );
    }

    const { result, nextExpiryMs, nowMs } = this.evaluateLimitInternal(validation.value);
    try {
      await this.scheduleCleanupAlarm(nextExpiryMs, nowMs);
    } catch (error) {
      console.error('Failed to schedule rate limiter cleanup alarm:', error);
    }
    return Response.json(result, { status: 200 });
  }
}
