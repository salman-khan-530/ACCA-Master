# ACCA Master — Cloudflare Workers Edge Backend

This directory contains the Cloudflare Worker backend API for **ACCA Master**, built with **Hono**, **TypeScript**, **jose**, Firestore REST transactions, and **SQLite-backed Durable Objects** for distributed rate limiting.

---

## 1. Project Structure

```text
backend/
├── .dev.vars.example                    # Local secrets template (never commit .dev.vars)
├── .gitignore                           # Excludes node_modules, .dev.vars, .wrangler, keys
├── package.json                         # Backend dependencies (hono, jose, wrangler, vitest, tsx)
├── package-lock.json                    # Dependency lockfile
├── tsconfig.json                        # TypeScript configuration (@cloudflare/workers-types)
├── wrangler.toml                        # Worker environments, Durable Object bindings, & SQLite migrations
├── README.md                            # Backend architecture & operations guide
├── test/
│   ├── rate-limiter-do.test.ts          # RateLimiterDO SQLite, fail-closed middleware & route policy tests
│   ├── rate-limiter-miniflare.test.ts   # Worker bundle + local workerd/Miniflare SQLite DO integration test
│   ├── exam-lifecycle.test.ts           # Exam start, snapshot locking, autosave, submit, & timeout tests
│   ├── practice-verification.test.ts    # Server-verified practice MCQ & rate limit tests
│   ├── admin-rbac.test.ts               # Authoritative /admins/{uid} RBAC & bootstrap tests
│   ├── admin-management.test.ts         # Admin CRUD & soft-archival tests
│   ├── phase4-security-admin.test.ts    # Phase 4 admin APIs, suspension & body size limit tests
│   ├── leaderboard.test.ts              # Verified leaderboard ranking & privacy tests
│   ├── firestore-transactions.test.ts   # Firestore REST transaction & precondition tests
│   ├── firestore.test.ts                # Firestore REST encoding & URL validation tests
│   ├── migration.test.ts                # Historical data migration dry-run & backfill tests
│   ├── auth.test.ts                     # Firebase ID token verification tests
│   ├── cors.test.ts                     # CORS origin validation tests
│   ├── error.test.ts                    # Error sanitization tests
│   └── health.test.ts                   # /api/health endpoint tests
└── src/
    ├── index.ts                         # Hono entrypoint, body limit, routes, & RateLimiterDO export
    ├── durable-objects/
    │   └── RateLimiterDO.ts             # SQLite-backed Durable Object fixed-window rate limiter
    ├── middleware/
    │   ├── auth.ts                      # Firebase ID Token verification via Google JWKS
    │   ├── admin.ts                     # Authoritative /admins/{uid} RBAC verification
    │   ├── activeUser.ts                # Server-side user suspension check (SEC-03)
    │   ├── rateLimit.ts                 # Fail-closed Durable Object rate limit client + dev fallback
    │   ├── cors.ts                      # Strict origin validation & preflight handling
    │   └── errorHandler.ts              # Sanitized error handling & log scrubbing
    ├── routes/
    │   ├── health.ts                    # /api/health diagnostic endpoint
    │   ├── practice.ts                  # /api/practice/verify endpoint
    │   ├── exams.ts                     # /api/exams/* session lifecycle endpoints
    │   ├── admin.ts                     # /api/admin/* management endpoints
    │   └── leaderboard.ts               # /api/leaderboard endpoint
    ├── services/
    │   └── firestore.ts                 # Firestore REST v1 client + transactions
    ├── scripts/
    │   ├── bootstrap-admin.ts           # CLI admin provisioning & revocation tool
    │   └── migrate-data.ts              # Historical migration script
    └── types/
        ├── env.ts                       # Worker bindings (RATE_LIMITER_DO, Firebase vars)
        ├── auth.ts
        ├── admin.ts
        └── firestore.ts
```

---

## 2. Distributed Rate Limiting Architecture (`RateLimiterDO`)

Rate limiting is enforced across all Cloudflare edge locations using the **SQLite-backed Durable Object** class `RateLimiterDO` (`backend/src/durable-objects/RateLimiterDO.ts`).

### A. Design, Bounded Sharding & Storage Cleanup
- **Bounded Sharded Routing**: `checkRateLimit()` avoids unbounded Durable Object creation by hashing each full rate-limit key with deterministic FNV-1a 32-bit into a fixed, configurable shard ring (`RATE_LIMIT_SHARDS`, default `16` per policy per environment, max `256`), deriving `c.env.RATE_LIMITER_DO.idFromName("${env}:${policy}:shard:${shardIndex}")`.
  - **Key Isolation Inside Shards**: Each DO instance stores the complete original `policy_key` (`TEXT PRIMARY KEY`) in SQLite (`rate_limits(policy_key, window_start_ms, count, expires_at_ms)`), so multiple users, IPs, and policies sharing or adjacent to a shard never collide or share quota counters.
  - **Contention Trade-off**: Bounding DOs to `policies × RATE_LIMIT_SHARDS` per environment caps object proliferation as unique identities grow, at the trade-off of increased single-DO serialization contention (higher tail latency within a shard under heavy concurrent load). Tuning `RATE_LIMIT_SHARDS` adjusts this balance without external services.
- **SQLite Fixed-Window Counter**:
  - The first request (or first request after `expires_at_ms <= nowMs`) initializes `window_start_ms = nowMs`, `count = 1`, `expires_at_ms = nowMs + windowSeconds * 1000`.
  - All evaluations execute synchronously inside `state.storage.transactionSync(...)`, preventing concurrent burst requests from bypassing `maxRequests`.
  - When `count >= maxRequests` within the active window, the counter is not incremented and the window expiration is not extended; `retryAfter = Math.max(1, Math.ceil((expires_at_ms - nowMs) / 1000))`.
- **Reliable Storage Cleanup (Active Deletes + DO Alarms)**: Expired counters (`expires_at_ms <= nowMs`) are deleted during active `evaluateLimit()` transactions AND cleaned up on inactive shards via Cloudflare Durable Object `alarm()`. After updating a shard, `RateLimiterDO` schedules an alarm at the earliest remaining `MIN(expires_at_ms)` (only when no earlier alarm is pending); when `alarm()` runs, it purges expired rows, reschedules if unexpired rows remain, and stops cleanly once a shard becomes empty.
- **Internal-Only Access**: `RateLimiterDO` is NOT mounted on any public HTTP worker route. Requests arrive only via Worker `DurableObjectNamespace` stub fetches to `https://rate-limiter.internal/check` with strict JSON field validation.

### B. Configured Policies
Each operation uses its own independent policy key prefix so limits do not collide:

| Operation / Route | Key Scope | Limit | Window | Notes |
| :--- | :--- | ---: | ---: | :--- |
| Exam Start (`POST /api/exams/start`) | `exam_start:uid:<uid>` | 15 | 600s (10 min) | Authenticated active student UID |
| Practice Verify (`POST /api/practice/verify`) | `practice_verify:uid:<uid>` | 30 | 60s | Authenticated active student UID |
| Public Leaderboard (`GET /api/leaderboard`) | `leaderboard:uid:<uid>` or `leaderboard:ip:<ip>` | 60 | 60s | Trusts `CF-Connecting-IP` (ignores `X-Forwarded-For` in staging/prod) |
| General Admin API (`/api/admin/*`) | `admin_general:uid:<uid>` | 120 | 60s | Runs **after** `requireAuth()` and `requireAdmin()` |
| Sensitive Admin Operations | `admin_sensitive:uid:<uid>` | 10 | 60s | Independent key; protects `POST /admins`, `POST /admins/:uid/revoke`, `PUT /students/:uid/status`, `POST /questions/import`, `DELETE /papers/:id`, `DELETE /mock-exams/:id`, `PUT /settings` |

### C. Fail-Closed Behavior (Staging & Production)
- In `production`, `staging`, or any non-local environment (`ENVIRONMENT` other than `"development"` / `"test"`):
  - `RATE_LIMITER_DO` is **mandatory** and `RATE_LIMIT_SHARDS` (when set) must be an integer `1..256`.
  - There is **NO** fallback to in-memory Maps.
  - `isValidDurableObjectResponse()` strictly validates `success === true`, boolean `allowed`, positive integer `limit`, nonnegative integer `remaining <= limit`, nonnegative finite `retryAfter`, and valid finite positive timestamp `resetAt`.
  - If `RATE_LIMITER_DO` is missing, `RATE_LIMIT_SHARDS` is invalid, the DO times out (`> 2500ms`), throws an error, returns non-2xx HTTP status, or returns a malformed payload, `checkRateLimit()` returns `{ allowed: false, unavailable: true, retryAfter: 5 }`.
  - Route handlers return **HTTP 503 Service Unavailable** (`code: "RATE_LIMITER_UNAVAILABLE"`) with a `Retry-After` header — outage states are never masked as HTTP 429 (`TOO_MANY_REQUESTS`).
- In `development` and `test` environments:
  - Uses `RATE_LIMITER_DO` when bound (e.g. `wrangler dev` or Miniflare).
  - Retains the in-memory fixed-window fallback (`_resetMemoryRateLimits()`) strictly when no Durable Object binding is attached (unit test isolation).

---

## 3. Cloudflare Binding, Namespace Isolation & Free-Plan Notes

### A. `wrangler.toml` Setup
In Wrangler 3 (`durable_objects` is `notInheritable` across named environments while `migrations` is inheritable):
- Top-level default targets `acca-master-backend-dev` (`ENVIRONMENT = "development"`), preventing bare `wrangler deploy` without `--env` from overwriting the live production Worker. It defines `[durable_objects]` (`RATE_LIMITER_DO` -> `RateLimiterDO`) and `[[migrations]]` (`tag = "v1"`, `new_sqlite_classes = ["RateLimiterDO"]`).
- `[env.staging.durable_objects]` explicitly binds `RATE_LIMITER_DO` to `RateLimiterDO` for Worker name `acca-master-backend-staging`. `FIREBASE_PROJECT_ID` is intentionally omitted in `[env.staging.vars]` because no staging Firebase project exists in this repository yet — staging fails closed until you create a dedicated staging Firebase project, deploy rules/indexes to it, set `FIREBASE_PROJECT_ID`, and upload staging service account secrets (`wrangler secret put ... --env staging`).
- `[env.production.durable_objects]` explicitly binds `RATE_LIMITER_DO` to `RateLimiterDO` for Worker name `acca-master-backend` (`FIREBASE_PROJECT_ID = "acca-master"`).
- Distinct Worker names (`acca-master-backend-dev`, `acca-master-backend-staging`, `acca-master-backend`) plus environment-prefixed DO names (`staging:...` vs `production:...`) and dedicated Firebase project IDs guarantee complete environment isolation.

### B. Free-Plan Usage Limits & Monitoring
- SQLite-backed Durable Objects (`new_sqlite_classes`) are supported on the **Cloudflare Workers Free Plan**, subject to Cloudflare's daily Free Plan Worker/Durable Object request, SQLite rows read/written, and storage quotas configured on the target Cloudflare account.
- Each rate-limited HTTP request performs 1 Durable Object `POST /check` subrequest and 1–3 lightweight single-key SQLite statements (expired cleanup + point lookup/upsert).
- Before cutting production traffic over, verify in the **Cloudflare Dashboard**:
  1. Durable Objects and SQLite migrations (`v1`) are enabled on the target Cloudflare account.
  2. Monitor Worker HTTP `503` responses (`RATE_LIMITER_UNAVAILABLE`), DO request volume, and SQLite row metrics against Cloudflare's published Workers Free Plan quotas.

---

## 4. Local Development & Testing

### A. Prerequisites
- Node.js v20+ (Node v26 recommended; `node:sqlite` is used by SQLite DO unit tests)
- npm v9+

### B. Verification Commands
1. **Install dependencies:**
   ```bash
   cd backend
   npm install
   ```
2. **TypeScript typecheck:**
   ```bash
   npm run typecheck
   ```
3. **Run complete backend test suite:**
   ```bash
   npm test
   ```
   - `test/rate-limiter-do.test.ts` tests `RateLimiterDO` with a real SQLite engine (`node:sqlite`), concurrent bursts, window resets, row cleanup, fail-closed middleware behavior, and route-level 429/503 policies.
   - `test/rate-limiter-miniflare.test.ts` verifies the `esbuild` Cloudflare Worker bundle exports `RateLimiterDO` and attempts live `Miniflare` (`workerd`) SQLite Durable Object dispatch (if the host permits local loopback TCP sockets; skips cleanly if loopback sockets are restricted by an OS sandbox).
4. **Validate Wrangler configuration (without deploying):**
   ```bash
   npx wrangler deploy --dry-run
   npx wrangler deploy --dry-run --env staging
   npx wrangler deploy --dry-run --env production
   ```
5. **Run local Worker + local SQLite Durable Object emulation:**
   ```bash
   npm run dev
   ```
   Starts the local Wrangler server at `http://localhost:8787` with `RATE_LIMITER_DO` backed by local SQLite DO persistence in `.wrangler/`.

---

## 5. Security Configuration

- **CORS Restrictions**: Only explicitly listed origins in `CORS_ORIGINS` are allowed; wildcard `*` with credentials is never permitted.
- **Payload Size Limit**: Global `bodyLimit` rejects payloads exceeding 512KB with HTTP `413 PAYLOAD_TOO_LARGE`.
- **Error & Log Hygiene**: Tokens, private keys, full user identifiers, and internal SQL details are never logged or returned to clients.
- **Credential Isolation**: Service account credentials are injected exclusively via `wrangler secret put FIREBASE_CLIENT_EMAIL` / `FIREBASE_PRIVATE_KEY` (or local `.dev.vars`, excluded by `.gitignore`).
