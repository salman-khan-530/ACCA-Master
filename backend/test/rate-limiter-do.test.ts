import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { RateLimiterDO } from '../src/durable-objects/RateLimiterDO';
import {
  checkRateLimit,
  getClientRateLimitIdentifier,
  buildRateLimitErrorResponse,
  getDurableObjectShardName,
  getShardIndex,
  resolveShardCount,
  _resetMemoryRateLimits,
} from '../src/middleware/rateLimit';
import { practiceRouter } from '../src/routes/practice';
import { examsRouter } from '../src/routes/exams';
import { leaderboardRouter } from '../src/routes/leaderboard';
import { adminRouter } from '../src/routes/admin';
import { FirestoreService } from '../src/services/firestore';
import { Env, Variables } from '../src/types/env';

vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => vi.fn()),
  jwtVerify: vi.fn(async (token: string) => {
    if (token === 'admin.jwt.token') {
      return {
        payload: { sub: 'super-admin-uid', email: 'admin@accamaster.com' },
        protectedHeader: { kid: 'key-1' },
      };
    }
    if (token === 'student.jwt.token') {
      return {
        payload: { sub: 'student-uid-1', email: 'student1@accamaster.com' },
        protectedHeader: { kid: 'key-1' },
      };
    }
    if (token === 'student2.jwt.token') {
      return {
        payload: { sub: 'student-uid-2', email: 'student2@accamaster.com' },
        protectedHeader: { kid: 'key-1' },
      };
    }
    throw new Error('Invalid token');
  }),
}));

/**
 * Node SQLite adapter matching Cloudflare Workers `DurableObjectState` + `SqlStorage`
 * so `RateLimiterDO` executes real SQLite statements, transactions, and queries in tests.
 */
function createSqliteDurableObjectState(): {
  state: DurableObjectState;
  db: DatabaseSync;
  getScheduledAlarm: () => number | null;
} {
  const db = new DatabaseSync(':memory:');
  let scheduledAlarm: number | null = null;

  const sql = {
    exec<T extends Record<string, any>>(query: string, ...bindings: any[]) {
      const trimmed = query.trim();
      const upper = trimmed.toUpperCase();

      // Multi-statement DDL support (for schema initialization)
      if (!bindings.length && upper.startsWith('CREATE') && trimmed.includes(';')) {
        db.exec(trimmed);
        return {
          toArray: () => [] as T[],
          one: () => undefined as any,
          raw: () => [][Symbol.iterator](),
          columnNames: [],
          rowsRead: 0,
          rowsWritten: 0,
          next: () => ({ done: true as const, value: undefined as never }),
          [Symbol.iterator]: () => [][Symbol.iterator](),
        };
      }

      const stmt = db.prepare(trimmed);
      let rows: T[] = [];
      if (upper.startsWith('SELECT') || upper.includes('RETURNING')) {
        rows = stmt.all(...bindings) as T[];
      } else {
        stmt.run(...bindings);
      }

      return {
        toArray: () => rows,
        one: () => rows[0],
        raw: () => rows.map((r) => Object.values(r))[Symbol.iterator](),
        columnNames: rows[0] ? Object.keys(rows[0]) : [],
        rowsRead: rows.length,
        rowsWritten: upper.startsWith('SELECT') ? 0 : 1,
        next: () =>
          rows.length > 0
            ? { done: false as const, value: rows[0] }
            : { done: true as const, value: undefined as never },
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    },
    get databaseSize() {
      return 4096;
    },
  } as unknown as SqlStorage;

  const storage = {
    sql,
    async getAlarm() {
      return scheduledAlarm;
    },
    async setAlarm(scheduledTime: number | Date) {
      scheduledAlarm =
        scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
    },
    async deleteAlarm() {
      scheduledAlarm = null;
    },
    transactionSync<T>(closure: () => T): T {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = closure();
        db.exec('COMMIT');
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  } as unknown as DurableObjectStorage;

  const state = {
    id: { toString: () => 'test-do-id', equals: () => true },
    storage,
    blockConcurrencyWhile: async <T>(cb: () => Promise<T>) => await cb(),
    waitUntil: () => {},
  } as unknown as DurableObjectState;

  return { state, db, getScheduledAlarm: () => scheduledAlarm };
}

/**
 * Simulates a Cloudflare `DurableObjectNamespace` routing deterministic object IDs
 * to persistent `RateLimiterDO` instances backed by in-memory SQLite databases.
 */
function createMockDurableObjectNamespace(
  nowProvider: () => number = () => Date.now()
): {
  namespace: DurableObjectNamespace;
  requestedNames: string[];
  instances: Map<string, RateLimiterDO>;
} {
  const instances = new Map<string, RateLimiterDO>();
  const requestedNames: string[] = [];

  const namespace = {
    idFromName(name: string) {
      requestedNames.push(name);
      return {
        name,
        toString: () => `do:${name}`,
        equals: (other: DurableObjectId) => other.toString() === `do:${name}`,
      } as DurableObjectId;
    },
    get(id: DurableObjectId) {
      const key = id.toString();
      let instance = instances.get(key);
      if (!instance) {
        const { state } = createSqliteDurableObjectState();
        instance = new RateLimiterDO(state, {} as Env, nowProvider);
        instances.set(key, instance);
      }
      return {
        id,
        fetch(input: RequestInfo | URL, init?: RequestInit) {
          const req = input instanceof Request ? input : new Request(input.toString(), init);
          return instance!.fetch(req);
        },
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;

  return { namespace, requestedNames, instances };
}

describe('RateLimiterDO & Distributed Rate Limiting', () => {
  const baseEnv: Env = {
    ENVIRONMENT: 'test',
    FIREBASE_PROJECT_ID: 'acca-master',
    CORS_ORIGINS: 'http://localhost:5173',
  };

  let mockFirestoreDocs: Record<string, any> = {};

  beforeEach(() => {
    mockFirestoreDocs = {
      'admins/super-admin-uid': {
        uid: { stringValue: 'super-admin-uid' },
        email: { stringValue: 'admin@accamaster.com' },
        status: { stringValue: 'active' },
      },
      'users/student-uid-1': {
        uid: { stringValue: 'student-uid-1' },
        email: { stringValue: 'student1@accamaster.com' },
        status: { stringValue: 'active' },
      },
      'users/student-uid-2': {
        uid: { stringValue: 'student-uid-2' },
        email: { stringValue: 'student2@accamaster.com' },
        status: { stringValue: 'active' },
      },
      'questions/q-1': {
        id: { stringValue: 'q-1' },
        status: { stringValue: 'active' },
        isArchived: { booleanValue: false },
        options: {
          arrayValue: {
            values: [{ mapValue: { fields: { id: { stringValue: 'A' }, text: { stringValue: 'Opt A' } } } }],
          },
        },
      },
      'question_answers/q-1': {
        questionId: { stringValue: 'q-1' },
        correctOptionId: { stringValue: 'A' },
        explanation: { stringValue: 'Explanation 1' },
      },
    };
    _resetMemoryRateLimits();
    vi.restoreAllMocks();
    vi.spyOn(FirestoreService.prototype, 'getAccessToken').mockResolvedValue('mock-oauth-token');

    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const urlStr = url.toString();

      if (urlStr.endsWith(':beginTransaction')) {
        return new Response(JSON.stringify({ transaction: 'tx-rl-1' }), { status: 200 });
      }
      if (urlStr.endsWith(':rollback')) {
        return new Response('{}', { status: 200 });
      }
      if (urlStr.endsWith(':commit')) {
        return new Response(JSON.stringify({ writeResults: [{ updateTime: '2026-12-01T12:00:00Z' }] }), {
          status: 200,
        });
      }
      if (urlStr.endsWith(':runQuery')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (urlStr.includes('/databases/(default)/documents/')) {
        const parts = urlStr.split('/databases/(default)/documents/')[1].split('?')[0].split('/');
        const key = `${parts[0]}/${parts[1]}`;
        if (mockFirestoreDocs[key]) {
          return new Response(
            JSON.stringify({
              name: `projects/acca-master/databases/(default)/documents/${key}`,
              fields: mockFirestoreDocs[key],
              updateTime: '2026-12-01T12:00:00Z',
              createTime: '2026-12-01T12:00:00Z',
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ error: { message: 'Not found' } }), { status: 404 });
      }
      return new Response('Not Found', { status: 404 });
    }));
  });

  // ============================================================================
  // 1. DURABLE OBJECT SQLITE UNIT TESTS
  // ============================================================================
  describe('1. RateLimiterDO SQLite Storage & Semantics', () => {
    it('allows first request, tracks remaining quota, and rejects requests exceeding limit with retryAfter', async () => {
      let currentTime = 1_700_000_000_000;
      const { state } = createSqliteDurableObjectState();
      const doInstance = new RateLimiterDO(state, baseEnv, () => currentTime);

      const postCheck = (payload: any) =>
        doInstance.fetch(
          new Request('https://rate-limiter.internal/check', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
        );

      // 1st request allowed (limit 3 in 60s)
      const res1 = await (await postCheck({ key: 'practice_verify:uid:u1', maxRequests: 3, windowSeconds: 60 })).json();
      expect(res1).toMatchObject({ allowed: true, remaining: 2, limit: 3, retryAfter: 0 });

      // 2nd & 3rd within limit
      currentTime += 10_000;
      const res2 = await (await postCheck({ key: 'practice_verify:uid:u1', maxRequests: 3, windowSeconds: 60 })).json();
      expect(res2).toMatchObject({ allowed: true, remaining: 1, limit: 3, retryAfter: 0 });

      const res3 = await (await postCheck({ key: 'practice_verify:uid:u1', maxRequests: 3, windowSeconds: 60 })).json();
      expect(res3).toMatchObject({ allowed: true, remaining: 0, limit: 3, retryAfter: 0 });

      // 4th request exceeds limit (50s left in 60s window)
      const res4 = await (await postCheck({ key: 'practice_verify:uid:u1', maxRequests: 3, windowSeconds: 60 })).json();
      expect(res4).toMatchObject({
        allowed: false,
        remaining: 0,
        limit: 3,
        retryAfter: 50,
      });

      // Partial seconds ceil correctly (Advance 49.4s -> 0.6s left -> Retry-After = 1)
      currentTime += 49_400;
      const res5 = await (await postCheck({ key: 'practice_verify:uid:u1', maxRequests: 3, windowSeconds: 60 })).json();
      expect(res5.allowed).toBe(false);
      expect(res5.retryAfter).toBe(1);

      // Window expires at >= 60s -> counter resets cleanly
      currentTime += 600;
      const res6 = await (await postCheck({ key: 'practice_verify:uid:u1', maxRequests: 3, windowSeconds: 60 })).json();
      expect(res6).toMatchObject({ allowed: true, remaining: 2, limit: 3, retryAfter: 0 });
    });

    it('enforces atomic SQL limits under concurrent burst requests', async () => {
      const currentTime = 1_700_000_000_000;
      const { state } = createSqliteDurableObjectState();
      const doInstance = new RateLimiterDO(state, baseEnv, () => currentTime);

      const calls = Array.from({ length: 12 }, () =>
        doInstance
          .fetch(
            new Request('https://rate-limiter.internal/check', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ key: 'exam_start:uid:burst', maxRequests: 5, windowSeconds: 600 }),
            })
          )
          .then((r) => r.json())
      );

      const results = await Promise.all(calls);
      const allowedCount = results.filter((r: any) => r.allowed).length;
      const rejectedCount = results.filter((r: any) => !r.allowed).length;

      expect(allowedCount).toBe(5);
      expect(rejectedCount).toBe(7);
    });

    it('isolates different keys and policies and purges expired rows without unbounded growth', async () => {
      let currentTime = 1_700_000_000_000;
      const { state, db } = createSqliteDurableObjectState();
      const doInstance = new RateLimiterDO(state, baseEnv, () => currentTime);

      const check = (key: string, maxRequests: number, windowSeconds: number) =>
        doInstance
          .fetch(
            new Request('https://rate-limiter.internal/check', {
              method: 'POST',
              body: JSON.stringify({ key, maxRequests, windowSeconds }),
            })
          )
          .then((r) => r.json());

      // Same UID, different policies must have separate counters
      await check('exam_start:uid:u1', 1, 60);
      const examBlocked = await check('exam_start:uid:u1', 1, 60);
      const practiceAllowed = await check('practice_verify:uid:u1', 2, 60);
      const otherUserAllowed = await check('exam_start:uid:u2', 1, 60);

      expect(examBlocked.allowed).toBe(false);
      expect(practiceAllowed.allowed).toBe(true);
      expect(otherUserAllowed.allowed).toBe(true);

      // Advance past expiration -> expired rows get cleaned up
      currentTime += 61_000;
      await check('fresh:uid:u3', 5, 60);

      const countRow = db.prepare('SELECT COUNT(*) as total FROM rate_limits').get() as { total: number };
      expect(countRow.total).toBe(1);
    });

    it('rejects invalid payloads, wrong HTTP methods, and unknown paths cleanly', async () => {
      const { state } = createSqliteDurableObjectState();
      const doInstance = new RateLimiterDO(state, baseEnv);

      // Wrong path
      const notFoundRes = await doInstance.fetch(new Request('https://rate-limiter.internal/other', { method: 'POST' }));
      expect(notFoundRes.status).toBe(404);

      // Wrong method
      const methodRes = await doInstance.fetch(new Request('https://rate-limiter.internal/check', { method: 'GET' }));
      expect(methodRes.status).toBe(405);

      // Invalid JSON
      const badJsonRes = await doInstance.fetch(
        new Request('https://rate-limiter.internal/check', { method: 'POST', body: '{bad json' })
      );
      expect(badJsonRes.status).toBe(400);

      // Invalid fields (empty key, non-integer limit, negative window)
      const invalidCases = [
        { key: '', maxRequests: 10, windowSeconds: 60 },
        { key: 'k'.repeat(300), maxRequests: 10, windowSeconds: 60 },
        { key: 'valid', maxRequests: 0, windowSeconds: 60 },
        { key: 'valid', maxRequests: 1.5, windowSeconds: 60 },
        { key: 'valid', maxRequests: 10, windowSeconds: -5 },
      ];

      for (const payload of invalidCases) {
        const res = await doInstance.fetch(
          new Request('https://rate-limiter.internal/check', {
            method: 'POST',
            body: JSON.stringify(payload),
          })
        );
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.code).toBe('INVALID_RATE_LIMIT_REQUEST');
      }
    });
  });

  // ============================================================================
  // 2. MIDDLEWARE FAIL-CLOSED & ENVIRONMENT ISOLATION TESTS
  // ============================================================================
  describe('2. RateLimit Middleware & Fail-Closed Behavior', () => {
    it('routes deterministic keys to the Durable Object binding in production & staging', async () => {
      const { namespace, requestedNames } = createMockDurableObjectNamespace();
      const app = new Hono<{ Bindings: Env; Variables: Variables }>();

      app.get('/probe', async (c) => {
        const result = await checkRateLimit(c, 'practice_verify:uid:u123', 2, 60);
        return c.json(result);
      });

      const prodRes = await app.request('/probe', {}, { ...baseEnv, ENVIRONMENT: 'production', RATE_LIMITER_DO: namespace });
      expect(prodRes.status).toBe(200);
      expect(await prodRes.json()).toMatchObject({ allowed: true, unavailable: false, remaining: 1 });

      const stagingRes = await app.request('/probe', {}, { ...baseEnv, ENVIRONMENT: 'staging', RATE_LIMITER_DO: namespace });
      expect(stagingRes.status).toBe(200);
      expect(await stagingRes.json()).toMatchObject({ allowed: true, unavailable: false, remaining: 1 });

      expect(requestedNames).toEqual([
        getDurableObjectShardName('production', 'practice_verify:uid:u123'),
        getDurableObjectShardName('staging', 'practice_verify:uid:u123'),
      ]);
    });

    it('fails closed (unavailable: true, never in-memory) in production & staging when binding is missing, throws, or returns malformed data', async () => {
      const app = new Hono<{ Bindings: Env; Variables: Variables }>();
      app.get('/check', async (c) => {
        const result = await checkRateLimit(c, 'k1', 10, 60);
        return c.json(result);
      });

      // Missing binding in production & staging
      for (const envName of ['production', 'staging', '']) {
        const res = await app.request('/check', {}, { ...baseEnv, ENVIRONMENT: envName });
        const body = await res.json();
        expect(body).toMatchObject({ allowed: false, unavailable: true });
      }

      // Throwing DO stub in production
      const throwingDo = {
        idFromName: () => ({ toString: () => 'id' } as DurableObjectId),
        get: () =>
          ({
            fetch: async () => {
              throw new Error('DO network error');
            },
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace;

      const throwRes = await app.request('/check', {}, { ...baseEnv, ENVIRONMENT: 'production', RATE_LIMITER_DO: throwingDo });
      expect(await throwRes.json()).toMatchObject({ allowed: false, unavailable: true });

      // Non-200 response from DO
      const errorStatusDo = {
        idFromName: () => ({ toString: () => 'id' } as DurableObjectId),
        get: () =>
          ({
            fetch: async () => new Response('Internal Error', { status: 500 }),
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace;

      const errRes = await app.request('/check', {}, { ...baseEnv, ENVIRONMENT: 'staging', RATE_LIMITER_DO: errorStatusDo });
      expect(await errRes.json()).toMatchObject({ allowed: false, unavailable: true });

      // Malformed JSON payload from DO
      const malformedDo = {
        idFromName: () => ({ toString: () => 'id' } as DurableObjectId),
        get: () =>
          ({
            fetch: async () => new Response(JSON.stringify({ allowed: 'yes' }), { status: 200 }),
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace;

      const malRes = await app.request('/check', {}, { ...baseEnv, ENVIRONMENT: 'production', RATE_LIMITER_DO: malformedDo });
      expect(await malRes.json()).toMatchObject({ allowed: false, unavailable: true });

      // Timeout from DO stub fails closed (unavailable: true)
      vi.useFakeTimers();
      try {
        const hangingDo = {
          idFromName: () => ({ toString: () => 'id' } as DurableObjectId),
          get: () =>
            ({
              fetch: () => new Promise<Response>(() => {}),
            }) as unknown as DurableObjectStub,
        } as unknown as DurableObjectNamespace;

        const pendingPromise = app.request('/check', {}, { ...baseEnv, ENVIRONMENT: 'production', RATE_LIMITER_DO: hangingDo });
        await vi.advanceTimersByTimeAsync(2600);
        const timeoutRes = await pendingPromise;
        expect(await timeoutRes.json()).toMatchObject({ allowed: false, unavailable: true });
      } finally {
        vi.useRealTimers();
      }
    });

    it('retains in-memory fallback in development & test when binding is absent, while never falling back in production/staging', async () => {
      const app = new Hono<{ Bindings: Env; Variables: Variables }>();
      app.get('/check', async (c) => c.json(await checkRateLimit(c, 'dev_key', 2, 60)));

      // Development without DO binding uses working in-memory counter
      const d1 = await (await app.request('/check', {}, { ...baseEnv, ENVIRONMENT: 'development' })).json();
      const d2 = await (await app.request('/check', {}, { ...baseEnv, ENVIRONMENT: 'development' })).json();
      const d3 = await (await app.request('/check', {}, { ...baseEnv, ENVIRONMENT: 'development' })).json();
      expect(d1.allowed).toBe(true);
      expect(d2.allowed).toBe(true);
      expect(d3.allowed).toBe(false);
      expect(d3.unavailable).toBe(false);

      // Production without DO binding must NEVER use memory fallback
      const p1 = await (await app.request('/check', {}, { ...baseEnv, ENVIRONMENT: 'production' })).json();
      expect(p1).toMatchObject({ allowed: false, unavailable: true });
    });

    it('ignores arbitrary X-Forwarded-For in production/staging and trusts CF-Connecting-IP or verified UID', async () => {
      const app = new Hono<{ Bindings: Env; Variables: Variables }>();
      app.get('/ident', (c) => c.json({ id: getClientRateLimitIdentifier(c, 'leaderboard') }));

      // Spoofed X-Forwarded-For in production falls back to anon when CF-Connecting-IP is absent
      const resSpoofed = await app.request(
        '/ident',
        { headers: { 'x-forwarded-for': '198.51.100.99' } },
        { ...baseEnv, ENVIRONMENT: 'production' }
      );
      expect((await resSpoofed.json()).id).toBe('leaderboard:ip:anon');

      // CF-Connecting-IP is trusted over X-Forwarded-For
      const resCfIp = await app.request(
        '/ident',
        { headers: { 'cf-connecting-ip': '203.0.113.10', 'x-forwarded-for': '198.51.100.99' } },
        { ...baseEnv, ENVIRONMENT: 'production' }
      );
      expect((await resCfIp.json()).id).toBe('leaderboard:ip:203.0.113.10');
    });
  });

  // ============================================================================
  // 3. ROUTE-LEVEL POLICIES, ADMIN PROTECTION & 503 OUTAGE RESPONSES
  // ============================================================================
  describe('3. Route Rate-Limit Policies, Admin Separation & 503 Handling', () => {
    it('returns HTTP 503 RATE_LIMITER_UNAVAILABLE (not 429) on production limiter outage across routes', async () => {
      const app = new Hono<{ Bindings: Env; Variables: Variables }>();
      app.route('/api/practice', practiceRouter);
      app.route('/api/exams', examsRouter);
      app.route('/api/leaderboard', leaderboardRouter);
      app.route('/api/admin', adminRouter);

      const prodOutageEnv: Env = {
        ...baseEnv,
        ENVIRONMENT: 'production',
        // RATE_LIMITER_DO intentionally omitted -> outage
      };

      const routesToCheck = [
        app.request('/api/leaderboard', { method: 'GET' }, prodOutageEnv),
        app.request(
          '/api/practice/verify',
          {
            method: 'POST',
            headers: { Authorization: 'Bearer student.jwt.token', 'Content-Type': 'application/json' },
            body: JSON.stringify({ questionId: 'q-1', selectedOptionId: 'A' }),
          },
          prodOutageEnv
        ),
        app.request(
          '/api/exams/start',
          {
            method: 'POST',
            headers: { Authorization: 'Bearer student.jwt.token', 'Content-Type': 'application/json' },
            body: JSON.stringify({ mockExamId: 'm1' }),
          },
          prodOutageEnv
        ),
        app.request(
          '/api/admin/papers',
          {
            method: 'GET',
            headers: { Authorization: 'Bearer admin.jwt.token' },
          },
          prodOutageEnv
        ),
      ];

      const responses = await Promise.all(routesToCheck);
      for (const res of responses) {
        expect(res.status).toBe(503);
        expect(res.headers.get('Retry-After')).toBeTruthy();
        const body = await res.json();
        expect(body.code).toBe('RATE_LIMITER_UNAVAILABLE');
      }
    });

    it('enforces 120/60s general admin limit and separate 10/60s sensitive admin limit only after admin verification', async () => {
      const { namespace } = createMockDurableObjectNamespace();
      const prodEnv: Env = {
        ...baseEnv,
        ENVIRONMENT: 'production',
        RATE_LIMITER_DO: namespace,
      };

      const app = new Hono<{ Bindings: Env; Variables: Variables }>();
      app.route('/api/admin', adminRouter);

      // Unauthenticated (401) and non-admin (403) must fail BEFORE admin rate limiting
      const unauthRes = await app.request('/api/admin/papers', { method: 'GET' }, prodEnv);
      expect(unauthRes.status).toBe(401);

      const nonAdminRes = await app.request(
        '/api/admin/papers',
        { method: 'GET', headers: { Authorization: 'Bearer student.jwt.token' } },
        prodEnv
      );
      expect(nonAdminRes.status).toBe(403);

      // Sensitive endpoint limit: 10 requests allowed, 11th returns 429 TOO_MANY_REQUESTS
      for (let i = 0; i < 10; i++) {
        const res = await app.request(
          '/api/admin/students/student-uid-1/status',
          {
            method: 'PUT',
            headers: { Authorization: 'Bearer admin.jwt.token', 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: 'active' }),
          },
          prodEnv
        );
        expect(res.status).toBe(200);
      }

      const sensitiveBlocked = await app.request(
        '/api/admin/admins',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer admin.jwt.token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ uid: 'new-admin', email: 'a@b.com' }),
        },
        prodEnv
      );
      expect(sensitiveBlocked.status).toBe(429);
      expect(sensitiveBlocked.headers.get('Retry-After')).toBeTruthy();
      expect((await sensitiveBlocked.json()).code).toBe('TOO_MANY_REQUESTS');

      // General admin endpoint uses a separate key, so it MUST still be allowed (up to 120/60s)
      // Total general requests so far = 11 (from the 11 calls above); remaining general quota = 109.
      for (let i = 0; i < 109; i++) {
        const res = await app.request(
          '/api/admin/papers',
          { method: 'GET', headers: { Authorization: 'Bearer admin.jwt.token' } },
          prodEnv
        );
        expect(res.status).toBe(200);
      }

      // 121st general request triggers 429 TOO_MANY_REQUESTS
      const generalBlocked = await app.request(
        '/api/admin/papers',
        { method: 'GET', headers: { Authorization: 'Bearer admin.jwt.token' } },
        prodEnv
      );
      expect(generalBlocked.status).toBe(429);
      expect(generalBlocked.headers.get('Retry-After')).toBeTruthy();
      expect((await generalBlocked.json()).code).toBe('TOO_MANY_REQUESTS');
    });

    it('enforces 10/60s sensitive admin limit across DELETE /questions, /topics, /resources, and /announcements', async () => {
      mockFirestoreDocs['topics/topic-1'] = {
        id: { stringValue: 'topic-1' },
        title: { stringValue: 'Topic 1' },
      };
      mockFirestoreDocs['resources/res-1'] = {
        id: { stringValue: 'res-1' },
        title: { stringValue: 'Resource 1' },
      };
      mockFirestoreDocs['announcements/ann-1'] = {
        id: { stringValue: 'ann-1' },
        title: { stringValue: 'Announcement 1' },
      };

      const { namespace } = createMockDurableObjectNamespace();
      const prodEnv: Env = {
        ...baseEnv,
        ENVIRONMENT: 'production',
        RATE_LIMITER_DO: namespace,
      };

      const app = new Hono<{ Bindings: Env; Variables: Variables }>();
      app.route('/api/admin', adminRouter);

      const deletePaths = [
        '/api/admin/topics/topic-1',
        '/api/admin/resources/res-1',
        '/api/admin/announcements/ann-1',
        '/api/admin/questions/q-1',
      ];

      // Auth & admin checks still run first on all 4 endpoints
      for (const path of deletePaths) {
        const unauth = await app.request(path, { method: 'DELETE' }, prodEnv);
        expect(unauth.status).toBe(401);

        const nonAdmin = await app.request(
          path,
          { method: 'DELETE', headers: { Authorization: 'Bearer student.jwt.token' } },
          prodEnv
        );
        expect(nonAdmin.status).toBe(403);
      }

      // 10 sensitive requests across all 4 DELETE endpoints are permitted
      for (let i = 0; i < 10; i++) {
        const path = deletePaths[i % deletePaths.length];
        const res = await app.request(
          path,
          { method: 'DELETE', headers: { Authorization: 'Bearer admin.jwt.token' } },
          prodEnv
        );
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.success).toBe(true);
      }

      // Every single one of the 4 DELETE endpoints now rejects with 429 TOO_MANY_REQUESTS
      for (const path of deletePaths) {
        const blocked = await app.request(
          path,
          { method: 'DELETE', headers: { Authorization: 'Bearer admin.jwt.token' } },
          prodEnv
        );
        expect(blocked.status).toBe(429);
        expect(blocked.headers.get('Retry-After')).toBeTruthy();
        const body = await blocked.json();
        expect(body.code).toBe('TOO_MANY_REQUESTS');
      }

      // General admin read quota remains available
      const generalRes = await app.request(
        '/api/admin/papers',
        { method: 'GET', headers: { Authorization: 'Bearer admin.jwt.token' } },
        prodEnv
      );
      expect(generalRes.status).toBe(200);
    });

    it('enforces exact practice (30/60s), exam start (15/600s), and leaderboard (60/60s) limits via RateLimiterDO', async () => {
      const { namespace } = createMockDurableObjectNamespace();
      const prodEnv: Env = {
        ...baseEnv,
        ENVIRONMENT: 'production',
        RATE_LIMITER_DO: namespace,
      };

      const app = new Hono<{ Bindings: Env; Variables: Variables }>();
      app.route('/api/practice', practiceRouter);
      app.route('/api/exams', examsRouter);
      app.route('/api/leaderboard', leaderboardRouter);

      // Practice: 30 allowed, 31st -> 429
      for (let i = 0; i < 30; i++) {
        const r = await app.request(
          '/api/practice/verify',
          {
            method: 'POST',
            headers: { Authorization: 'Bearer student.jwt.token', 'Content-Type': 'application/json' },
            body: JSON.stringify({ questionId: 'q-1', selectedOptionId: 'A' }),
          },
          prodEnv
        );
        expect(r.status).toBe(200);
      }
      const practiceBlocked = await app.request(
        '/api/practice/verify',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer student.jwt.token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ questionId: 'q-1', selectedOptionId: 'A' }),
        },
        prodEnv
      );
      expect(practiceBlocked.status).toBe(429);
      expect(practiceBlocked.headers.get('Retry-After')).toBeTruthy();
      expect((await practiceBlocked.json()).code).toBe('TOO_MANY_REQUESTS');

      // Exam start (same student!): separate policy key -> 15 allowed, 16th -> 429
      for (let i = 0; i < 15; i++) {
        const r = await app.request(
          '/api/exams/start',
          {
            method: 'POST',
            headers: { Authorization: 'Bearer student.jwt.token', 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          },
          prodEnv
        );
        expect(r.status).toBe(400); // Passed rate limit, reached payload validation
      }
      const examBlocked = await app.request(
        '/api/exams/start',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer student.jwt.token', 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
        prodEnv
      );
      expect(examBlocked.status).toBe(429);
      expect(examBlocked.headers.get('Retry-After')).toBeTruthy();
      expect((await examBlocked.json()).code).toBe('TOO_MANY_REQUESTS');

      // Leaderboard: 60 allowed per IP, 61st -> 429
      for (let i = 0; i < 60; i++) {
        const r = await app.request(
          '/api/leaderboard',
          { method: 'GET', headers: { 'cf-connecting-ip': '203.0.113.55' } },
          prodEnv
        );
        expect(r.status).toBe(200);
      }
      const lbBlocked = await app.request(
        '/api/leaderboard',
        { method: 'GET', headers: { 'cf-connecting-ip': '203.0.113.55' } },
        prodEnv
      );
      expect(lbBlocked.status).toBe(429);
      expect(lbBlocked.headers.get('Retry-After')).toBeTruthy();
      expect((await lbBlocked.json()).code).toBe('TOO_MANY_REQUESTS');

      // Concurrent route-level burst on leaderboard (distinct IP) strictly respects 60/60s cap
      const burstResponses = await Promise.all(
        Array.from({ length: 70 }, () =>
          app.request(
            '/api/leaderboard',
            { method: 'GET', headers: { 'cf-connecting-ip': '203.0.113.99' } },
            prodEnv
          )
        )
      );
      expect(burstResponses.filter((r) => r.status === 200).length).toBe(60);
      expect(burstResponses.filter((r) => r.status === 429).length).toBe(10);
    });
  });

  describe('Bounded Sharding, Storage Alarm Cleanup & Strict Response Validation', () => {
    it('routes keys deterministically with bounded shards across users, policies, and environments', async () => {
      const mockDo = createMockDurableObjectNamespace();
      const prodShardedEnv: Env = {
        ...baseEnv,
        ENVIRONMENT: 'production',
        RATE_LIMIT_SHARDS: '4',
        RATE_LIMITER_DO: mockDo.namespace,
      };
      const stagingShardedEnv: Env = {
        ...baseEnv,
        ENVIRONMENT: 'staging',
        RATE_LIMIT_SHARDS: '4',
        RATE_LIMITER_DO: mockDo.namespace,
      };

      const shardA = getShardIndex('exam_start:uid:student-1', 4);
      const shardB = getShardIndex('exam_start:uid:student-1', 4);
      expect(shardA).toBe(shardB);
      expect(shardA).toBeGreaterThanOrEqual(0);
      expect(shardA).toBeLessThan(4);

      expect(getDurableObjectShardName('production', 'exam_start:uid:student-1', 4)).toBe(
        `production:exam_start:shard:${shardA}`
      );
      expect(getDurableObjectShardName('staging', 'exam_start:uid:student-1', 4)).toBe(
        `staging:exam_start:shard:${shardA}`
      );

      // 60 unique users under a single policy must never create more than 4 DO shards
      const shardCounts = new Map<string, number>();
      for (let i = 0; i < 60; i++) {
        const key = `practice_verify:uid:user-${i}`;
        const shardName = getDurableObjectShardName('production', key, 4);
        shardCounts.set(shardName, (shardCounts.get(shardName) ?? 0) + 1);

        const c = {
          env: prodShardedEnv,
          req: { header: () => undefined },
          get: () => undefined,
        } as any;
        const res = await checkRateLimit(c, key, 30, 60);
        expect(res.allowed).toBe(true);
      }

      // Bounded count check + non-degenerate distribution across all 4 shards
      expect(mockDo.instances.size).toBeLessThanOrEqual(4);
      expect(shardCounts.size).toBe(4);
      for (const count of shardCounts.values()) {
        expect(count).toBeGreaterThan(5);
      }

      // Staging must maintain separate DO shards even for identical keys
      const stagingRes = await checkRateLimit(
        { env: stagingShardedEnv, req: { header: () => undefined }, get: () => undefined } as any,
        'practice_verify:uid:user-0',
        1,
        60
      );
      expect(stagingRes.allowed).toBe(true);
      expect(mockDo.requestedNames.some((n) => n.startsWith('staging:practice_verify:shard:'))).toBe(
        true
      );
    });

    it('keeps multiple users and policies isolated when forced onto the exact same DO shard', async () => {
      const mockDo = createMockDurableObjectNamespace();
      const singleShardEnv: Env = {
        ...baseEnv,
        ENVIRONMENT: 'production',
        RATE_LIMIT_SHARDS: '1',
        RATE_LIMITER_DO: mockDo.namespace,
      };
      const mkCtx = () =>
        ({
          env: singleShardEnv,
          req: { header: () => undefined },
          get: () => undefined,
        }) as any;

      // Exhaust user-1 on policy A
      expect((await checkRateLimit(mkCtx(), 'exam_start:uid:user-1', 2, 600)).allowed).toBe(true);
      expect((await checkRateLimit(mkCtx(), 'exam_start:uid:user-1', 2, 600)).allowed).toBe(true);
      expect((await checkRateLimit(mkCtx(), 'exam_start:uid:user-1', 2, 600)).allowed).toBe(false);

      // user-2 on the exact same policy shard still has full quota
      const user2Res = await checkRateLimit(mkCtx(), 'exam_start:uid:user-2', 2, 600);
      expect(user2Res.allowed).toBe(true);
      expect(user2Res.remaining).toBe(1);

      // user-1 on a different policy remains isolated even if policies shared shard 0
      const practiceRes = await checkRateLimit(mkCtx(), 'practice_verify:uid:user-1', 5, 60);
      expect(practiceRes.allowed).toBe(true);
      expect(practiceRes.remaining).toBe(4);

      expect(mockDo.instances.size).toBe(2); // 1 shard for exam_start, 1 shard for practice_verify
    });

    it('purges expired inactive shard rows via Durable Object alarm() and stops alarms once empty', async () => {
      let now = 1_700_000_000_000;
      const { state, db, getScheduledAlarm } = createSqliteDurableObjectState();
      const doInstance = new RateLimiterDO(state, baseEnv, () => now);

      // Insert a short-lived entry (10s) and a longer-lived entry (120s) in the same shard
      const res1 = await doInstance.fetch(
        new Request('https://rate-limiter.internal/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: 'practice_verify:uid:short', maxRequests: 5, windowSeconds: 10 }),
        })
      );
      expect(res1.status).toBe(200);
      expect(getScheduledAlarm()).toBe(now + 10_000);

      const res2 = await doInstance.fetch(
        new Request('https://rate-limiter.internal/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: 'exam_start:uid:long', maxRequests: 5, windowSeconds: 120 }),
        })
      );
      expect(res2.status).toBe(200);
      // Alarm stays at earliest expiration (10s), not pushed out to 120s
      expect(getScheduledAlarm()).toBe(1_700_000_000_000 + 10_000);

      // Advance past short TTL (without any new requests for short key) and invoke alarm()
      now += 15_000;
      await doInstance.alarm();

      const remainingAfterFirstAlarm = db
        .prepare('SELECT policy_key FROM rate_limits')
        .all() as Array<{ policy_key: string }>;
      expect(remainingAfterFirstAlarm).toEqual([{ policy_key: 'exam_start:uid:long' }]);
      // Alarm rescheduled for remaining long key expiration
      expect(getScheduledAlarm()).toBe(1_700_000_000_000 + 120_000);

      // Advance past long TTL and clear alarm manually to simulate firing
      now = 1_700_000_000_000 + 120_000;
      await state.storage.deleteAlarm();
      await doInstance.alarm();

      const remainingAfterSecondAlarm = db.prepare('SELECT policy_key FROM rate_limits').all();
      expect(remainingAfterSecondAlarm).toEqual([]);
      // Empty shard must leave no pending alarm
      expect(getScheduledAlarm()).toBeNull();
    });

    it('rejects malformed RATE_LIMIT_SHARDS and malformed DO responses with 503 RATE_LIMITER_UNAVAILABLE', async () => {
      expect(resolveShardCount(undefined)).toEqual({ ok: true, count: 16 });
      expect(resolveShardCount('8')).toEqual({ ok: true, count: 8 });
      expect(resolveShardCount('0').ok).toBe(false);
      expect(resolveShardCount('257').ok).toBe(false);
      expect(resolveShardCount('abc').ok).toBe(false);

      const mockDo = createMockDurableObjectNamespace();
      const invalidShardEnv: Env = {
        ...baseEnv,
        ENVIRONMENT: 'production',
        RATE_LIMIT_SHARDS: 'invalid',
        RATE_LIMITER_DO: mockDo.namespace,
      };
      const badShardResult = await checkRateLimit(
        { env: invalidShardEnv, req: { header: () => undefined }, get: () => undefined } as any,
        'practice_verify:uid:u1',
        30,
        60
      );
      expect(badShardResult).toMatchObject({ allowed: false, unavailable: true });

      const malformedPayloads: unknown[] = [
        { success: false, allowed: true, limit: 10, remaining: 9, resetAt: Date.now() + 1000, retryAfter: 0 },
        { allowed: true, limit: 10, remaining: 9, resetAt: Date.now() + 1000, retryAfter: 0 },
        { success: true, allowed: 'yes', limit: 10, remaining: 9, resetAt: Date.now() + 1000, retryAfter: 0 },
        { success: true, allowed: true, limit: 0, remaining: 0, resetAt: Date.now() + 1000, retryAfter: 0 },
        { success: true, allowed: true, limit: 10.5, remaining: 5, resetAt: Date.now() + 1000, retryAfter: 0 },
        { success: true, allowed: true, limit: 10, remaining: -1, resetAt: Date.now() + 1000, retryAfter: 0 },
        { success: true, allowed: true, limit: 10, remaining: 11, resetAt: Date.now() + 1000, retryAfter: 0 },
        { success: true, allowed: true, limit: 10, remaining: 5, resetAt: Date.now() + 1000, retryAfter: -1 },
        { success: true, allowed: true, limit: 10, remaining: 5, resetAt: 0, retryAfter: 0 },
        { success: true, allowed: true, limit: 10, remaining: 5, resetAt: -500, retryAfter: 0 },
        null,
        [],
      ];

      for (const badPayload of malformedPayloads) {
        const badNamespace = {
          idFromName: () => ({ toString: () => 'bad-id' }),
          get: () => ({
            fetch: async () =>
              new Response(JSON.stringify(badPayload), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
          }),
        } as unknown as DurableObjectNamespace;

        const app = new Hono<{ Bindings: Env; Variables: Variables }>();
        let capturedResult: Awaited<ReturnType<typeof checkRateLimit>> | undefined;
        app.get('/probe', async (c) => {
          capturedResult = await checkRateLimit(c, 'practice_verify:uid:u1', 30, 60);
          return buildRateLimitErrorResponse(c, capturedResult);
        });

        const httpRes = await app.request(
          '/probe',
          {},
          { ...baseEnv, ENVIRONMENT: 'staging', RATE_LIMITER_DO: badNamespace }
        );
        expect(capturedResult?.allowed).toBe(false);
        expect(capturedResult?.unavailable).toBe(true);
        expect(httpRes.status).toBe(503);
        const body = await httpRes.json();
        expect(body.code).toBe('RATE_LIMITER_UNAVAILABLE');
        expect(httpRes.headers.get('Retry-After')).toBeTruthy();
      }
    });
  });
});
