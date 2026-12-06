# ACCA Master — Phase 3 Architecture & Operational Specification

This document details the backend security architecture, exam integrity engine, authoritative RBAC system, and production verification procedures established in Phase 3.

---

## 1. Backend Architecture
The backend is built as an edge-native API running on **Cloudflare Workers** using **Hono** framework and TypeScript.
- **Runtime**: Cloudflare Workers (V8 isolates).
- **Database Connection**: Firestore REST API v1 using Google OAuth assertion tokens generated via native Web Crypto API (`RS256` PKCS#8).
- **JWT Verification**: Cryptographic validation using `jose` with automatic caching of Google's public JWKS.
- **Error Handling**: `AppError` controlled error propagation with production credential masking, generic status codes, and server-side log sanitization (`sanitizeForLogs`).

---

## 2. Authentication Flow
- Clients authenticate with Firebase Authentication in the frontend.
- On protected requests, the frontend sends `Authorization: Bearer <Firebase_ID_Token>`.
- The backend `requireAuth()` middleware verifies:
  - Header structure (`Bearer <token>`).
  - Token signature against Google's public certs (`RS256`).
  - Audience matches configured `FIREBASE_PROJECT_ID`.
  - Issuer matches `https://securetoken.google.com/<FIREBASE_PROJECT_ID>`.
  - Expiration time (`exp`) and subject UID (`sub`).
- Upon success, verified `{ uid, email, name }` is attached to request context `c.get('user')`.

---

## 3. Admin Authorization (Authoritative RBAC)
- **Sole Source of Authority**: `admins/{uid}` collection in Firestore.
- `requireAdmin()` middleware queries `admins/{uid}` on every administrative request.
- **Immediate Revocation**: If an admin document has `status !== 'active'`, access is immediately denied with HTTP 403 `FORBIDDEN` regardless of JWT token expiry.
- **Zero Client Trust**:
  - `users/{uid}.role` is never trusted for authorization.
  - JWT claims or client-supplied roles are strictly ignored.
  - Client state in `localStorage` is never trusted.

---

## 4. Secure Admin Bootstrap Procedure
Administrators are provisioned via the secure CLI utility:
```bash
cd backend
npx tsx src/scripts/bootstrap-admin.ts --uid <FIREBASE_UID> --email <ADMIN_EMAIL> --confirm [--notes "<NOTES>"]
```
- **Operator Confirmation**: `--confirm` is mandatory to avoid accidental provisioning.
- **Revocation**:
  ```bash
  npx tsx src/scripts/bootstrap-admin.ts --uid <FIREBASE_UID> --email <ADMIN_EMAIL> --confirm --revoke
  ```
- **Audit Logging**: Every provisioning and revocation writes an immutable audit record to `audit_logs/`.

---

## 5. Practice Verification Flow
- Endpoint: `POST /api/practice/verify`
- Enforces:
  1. Rate limiting: 30 requests/minute per authenticated UID.
  2. One verified attempt per question (first-attempt policy): Enforced atomically via Firestore transaction with write precondition `currentDocument.exists = false`.
  3. Option validation: Ensures `selectedOptionId` exists in the frozen question options.
  4. Returns single verified result and explanation. Complete answer keys are never delivered to the client.
  5. Materialized stats update: Atomically awards +5 points to `user_stats/{uid}` on the first verified attempt.

---

## 6. Exam Lifecycle
1. **Start Exam (`POST /api/exams/start`)**:
   - Freezes questions, options, marks, correct answer keys, and explanations into an immutable `exam_snapshots/{attemptId}` document.
   - Calculates official server start time and deadline (`startedAt + durationMinutes * 60s`).
   - Creates `exam_attempts/{attemptId}` with `status: 'in_progress'` and `autosaveVersion: 1`.
   - Returns client-sanitized questions (answers and explanations omitted).
2. **Session Retrieval (`GET /api/exams/:attemptId`)**:
   - Verifies attempt ownership.
   - Checks if deadline + 60s grace period expired; if expired, automatically finalizes attempt as `timed_out`.
3. **Autosave (`PUT /api/exams/:attemptId/autosave`)**:
   - Validates question and option IDs against `exam_snapshots/{attemptId}`.
   - Rejects writes if attempt is already `submitted` or `timed_out` (409 conflict).
   - Detects stale autosaves using `autosaveVersion`.
4. **Submit Exam (`POST /api/exams/:attemptId/submit`)**:
   - Scored entirely on the server against the frozen snapshot.
   - Enforces a 60-second network submission grace period:
     - Received before deadline: `status: 'submitted'`, `isLate: false`.
     - Received during grace period: `status: 'submitted'`, `isLate: true`.
     - Received after grace period: `status: 'timed_out'`.
   - Idempotent: Duplicate submission retries return existing verified result without duplicate points or scoring.
5. **Result & Review (`GET /api/exams/:attemptId/result`)**:
   - Accessible only after submission or timeout.
   - Returns full score summary and review questions with explanations.

---

## 7. Leaderboard & Materialized Statistics
- Materialized Document: `user_stats/{uid}`
- **Scoring Formula**:
  - 5 points per unique verified practice question.
  - 10 points per unique mock exam attempted (best score percentage recorded).
- **Public Leaderboard (`GET /api/leaderboard`)**:
  - Queries `user_stats` ordered by `totalPoints` descending.
  - Multi-tier deterministic tie-breaking: `totalPoints` desc > `averageExamScore` desc > `practiceQuestionsAttempted` desc.
  - Privacy: Strictly filters out users with `leaderboardOptIn === false` or `status === 'inactive'`.
  - Sanitized: Never exposes emails, passwords, or private profile fields.

---

## 8. Firestore Collection Structure & Security Model

| Collection | Client Read | Client Write | Purpose |
| :--- | :--- | :--- | :--- |
| `admins` | Admin only | Denied | Authoritative admin registry |
| `audit_logs` | Admin only | Denied | Audit trail for sensitive operations |
| `users` | Owner / Admin | Owner (restricted fields) | User profiles |
| `papers` | Public | Admin only | ACCA paper syllabus catalog |
| `topics` | Public | Admin only | Paper syllabus topics |
| `questions` | Public | Admin only | Public question text and options |
| `question_answers`| Admin only | Admin only | Authoritative answer keys & explanations |
| `question_attempts`| Owner / Admin | Admin only (Server) | Practice attempt records |
| `saved_questions` | Owner / Admin | Owner only | Bookmarked questions |
| `mock_exams` | Public | Admin only | Exam syllabus configuration |
| `exam_attempts` | Owner / Admin | Admin only (Server) | Authoritative exam attempts |
| `exam_snapshots`| Admin only | Admin only (Server) | Frozen question snapshots per exam attempt |
| `user_stats` | Authenticated | Admin only (Server) | Materialized student statistics |
| `leaderboard` | Public | Admin only (Server) | Public leaderboard cache |
| `resources` | Public | Admin only | Learning materials |
| `announcements` | Public | Admin only | Platform announcements |
| `settings` | Public | Admin only | Contact details & platform config |

---

## 9. Historical Data Migration Tooling
- Utility: `backend/src/scripts/migrate-data.ts`
- **Capabilities**:
  - Dry-run mode (`dryRun: true` default): executes full discovery and validation without writing changes.
  - Idempotent: Skips already migrated documents without re-writing.
  - Conflict detection: Compares embedded answer keys with existing `question_answers` and alerts if conflicts exist without overwriting.
  - Materializes initial `user_stats` from historical practice and exam attempts.
  - Never deletes historical records.

---

## 10. Verification Commands
1. **Backend TypeScript Typecheck**:
   ```bash
   cd backend && npm run typecheck
   ```
2. **Backend Complete Unit Test Suite (12 files, 102 tests)**:
   ```bash
   cd backend && npm test
   ```
3. **Root Comprehensive Test Suite (20 files, 154 tests)**:
   ```bash
   npm test
   ```
4. **Root Production Build**:
   ```bash
   npm run build
   ```

---

## 11. Known Environment Limitations
- **Firestore Emulator Java Runtime**: Running `firebase emulators:start --only firestore` requires Java Runtime Environment (`cloud-firestore-emulator.jar`), which is not present on this host PATH. The rules test harness (`src/tests/firestore-rules-emulator.test.ts`) structurally verifies all 16 collections and policy declarations, and is fully configured to execute live assertions via `@firebase/rules-unit-testing` whenever Java is available or in CI.
- **Sandbox Loopback Sockets for Miniflare**: In restricted OS sandboxes blocking localhost TCP binds (`EACCES`/`EPERM`), `backend/test/rate-limiter-miniflare.test.ts` verifies the `esbuild` `workerd` bundle & `RateLimiterDO` export and skips live `Miniflare` TCP dispatch cleanly; running `npm test` on a standard developer host executes the live `Miniflare`/`workerd` SQLite Durable Object test end-to-end.

---

## 12. Production Distributed Rate Limiting (SQLite Durable Objects)
- **Durable Object Class**: `RateLimiterDO` (`backend/src/durable-objects/RateLimiterDO.ts`), bound via `RATE_LIMITER_DO` and initialized with Wrangler SQLite migration `v1` (`new_sqlite_classes = ["RateLimiterDO"]`).
- **Bounded Sharding & Atomicity**: Deterministic environment- and policy-scoped shard IDs (`${env}:${policy}:shard:${fnv1a32(key) % RATE_LIMIT_SHARDS}`, default `16` shards per policy per environment) cap total Durable Objects as unique users/IPs grow. SQLite stores the full `policy_key` (`PRIMARY KEY`) inside `state.storage.transactionSync()` so identities sharing a shard remain strictly isolated. Increasing/decreasing `RATE_LIMIT_SHARDS` trades DO count for per-shard contention.
- **Storage Cleanup**: Expired counters are purged both on active requests and on inactive shards via Durable Object `alarm()`, rescheduling only to the earliest remaining `expires_at_ms` and stopping once the shard table is empty.
- **Policies**:
  - Practice verify: `30 / 60s` per authenticated UID (`practice_verify:uid:<uid>`).
  - Exam start: `15 / 600s` per authenticated UID (`exam_start:uid:<uid>`).
  - Leaderboard: `60 / 60s` per UID or `CF-Connecting-IP` (`X-Forwarded-For` is ignored in staging/production).
  - General admin API: `120 / 60s` per verified active admin UID (`admin_general:uid:<uid>`).
  - Sensitive admin operations (`/admins`, `/admins/:uid/revoke`, `/students/:uid/status`, `/questions/import`, `DELETE /papers/:id`, `DELETE /mock-exams/:id`, `PUT /settings`): `10 / 60s` per verified active admin UID (`admin_sensitive:uid:<uid>`), enforced strictly after `requireAuth()` and `requireAdmin()`.
- **Fail-Closed Policy & Strict Validation**: Staging and production never fall back to in-memory counters. Middleware validates `success === true`, boolean `allowed`, positive integer `limit`, nonnegative integer `remaining <= limit`, nonnegative finite `retryAfter`, and finite positive `resetAt`; malformed responses or limiter outages return HTTP `503 RATE_LIMITER_UNAVAILABLE` with `Retry-After`, distinct from HTTP `429 TOO_MANY_REQUESTS`.
