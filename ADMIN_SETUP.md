# ACCA Master — Authoritative Administrator Setup & Security Guide

This document describes the security architecture, initial provisioning process, administrative operations, and immediate revocation mechanisms for **ACCA Master**.

---

## 1. Authoritative Admin Architecture & Role-Based Access Control (RBAC)

ACCA Master implements an **authoritative database registry pattern** for administrator authorization:

- **Registry Collection (`/admins/{uid}`)**: The single source of truth for administrative rights is the `/admins/{uid}` document in Cloud Firestore.
- **Immediate Revocation**: Every protected admin request through the Cloudflare Worker backend verifies that `/admins/{uid}` exists and has `status === 'active'`. Privilege revocations take effect on the very next HTTP request without waiting for token refresh cycles.
- **Untrusted User Documents**: The `role` field on `users/{uid}` is strictly non-authoritative and is **never** trusted by the backend or Firestore rules to grant privileged access.
- **No Standalone Custom Claims**: Client tokens or custom claims alone can never bypass the authoritative database registry.
- **Zero Client Direct Writes**: In `firestore.rules`, `/admins/{adminUid}` enforces `allow write: if false;`. No client SDK can modify or elevate administrative privileges. All administrative mutations are executed server-side via Google OAuth2 service account credentials.

---

## 2. Secure Initial Admin Provisioning (Bootstrap CLI)

To provision the very first administrator without exposing secrets or embedding credentials in the codebase:

### Prerequisites
1. Ensure the administrator has registered an account in Firebase Authentication (e.g. via `/register` or Firebase Console) and you have their Firebase User ID (`UID`) and email.
2. In `backend/`, ensure `.dev.vars` (or your host environment) contains:
   ```env
   FIREBASE_PROJECT_ID=acca-master
   FIREBASE_CLIENT_EMAIL=your-service-account@acca-master.iam.gserviceaccount.com
   FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
   ```
   > **SECURITY NOTE**: `.dev.vars` is strictly excluded in `.gitignore` and must **never** be committed to version control.

### Provisioning Command
Run the bootstrap script from the `backend/` directory:

```bash
cd backend
npm run bootstrap:admin -- --uid <ADMIN_UID> --email <ADMIN_EMAIL> --confirm
```

**Optional parameters:**
- `--notes "Primary platform owner"`: Adds administrative provisioning audit notes.

### What the Bootstrap Script Does:
1. Obtains a short-lived OAuth2 bearer token from Google using the service account credentials.
2. Reads the current document at `/admins/<ADMIN_UID>`.
3. Commits an atomic write to `/admins/<ADMIN_UID>` with:
   ```json
   {
     "uid": "<ADMIN_UID>",
     "email": "<ADMIN_EMAIL>",
     "role": "admin",
     "status": "active",
     "createdAt": "<ISO_TIMESTAMP>",
     "updatedAt": "<ISO_TIMESTAMP>",
     "provisionedBy": "cli_bootstrap"
   }
   ```
4. Commits an immutable audit trail entry in `/audit_logs`:
   ```json
   {
     "action": "ADMIN_PROVISIONED",
     "targetUid": "<ADMIN_UID>",
     "performedBy": "cli_bootstrap",
     "timestamp": "<ISO_TIMESTAMP>"
   }
   ```

---

## 3. Immediate Privilege Revocation

When an administrator departs or privileges must be suspended:

### Via Bootstrap CLI:
```bash
cd backend
npm run bootstrap:admin -- --uid <ADMIN_UID> --email <ADMIN_EMAIL> --revoke --confirm
```

### Via Admin REST API:
An authenticated active administrator can revoke another administrator via:
```http
POST /api/admin/admins/:uid/revoke
Authorization: Bearer <ID_TOKEN>
Content-Type: application/json

{
  "notes": "Access terminated by Security Operations"
}
```

### Revocation Mechanics:
1. Sets `/admins/<ADMIN_UID>.status = "revoked"`.
2. Writes an `ADMIN_REVOKED` entry to `/audit_logs`.
3. Because `requireAdmin()` in `backend/src/middleware/admin.ts` checks `/admins/{uid}.status === 'active'` on every request, the user's admin access is instantly severed (HTTP 403 `FORBIDDEN`).

---

## 4. Admin Management APIs

All `/api/admin/*` routes require:
1. Valid Firebase Authentication ID token (`Authorization: Bearer <token>`).
2. Authoritative registry check (`/admins/{uid}.status === 'active'`).

### Available Endpoints:
| Route | Method | Purpose |
| :--- | :--- | :--- |
| `/api/admin/questions` | `POST` | Create question with private answer key |
| `/api/admin/questions/:id` | `PUT` | Update question & answer key |
| `/api/admin/questions/:id` | `DELETE`| Soft-archive question |
| `/api/admin/questions/import`| `POST` | Bulk import questions (max 100/batch) |
| `/api/admin/students/:uid/status` | `PUT` | Suspend or activate student (`active` / `inactive`) |
| `/api/admin/papers` | `GET`, `POST` | List and create ACCA papers |
| `/api/admin/papers/:id` | `PUT`, `DELETE` | Update and delete ACCA papers |
| `/api/admin/topics` | `GET`, `POST` | List and create syllabus topics |
| `/api/admin/topics/:id` | `PUT`, `DELETE` | Update and delete syllabus topics |
| `/api/admin/mock-exams` | `GET`, `POST` | List and create mock exams |
| `/api/admin/mock-exams/:id` | `PUT`, `DELETE` | Update and delete mock exams |
| `/api/admin/resources` | `GET`, `POST` | List and create learning resources |
| `/api/admin/resources/:id` | `PUT`, `DELETE` | Update and delete learning resources |
| `/api/admin/announcements` | `GET`, `POST` | List and create platform announcements |
| `/api/admin/announcements/:id`| `PUT`, `DELETE` | Update and delete announcements |
| `/api/admin/settings` | `GET`, `PUT` | Read and update platform settings & community links |
| `/api/admin/admins` | `POST` | Provision admin via REST |
| `/api/admin/admins/:uid/revoke` | `POST` | Revoke admin via REST |

---

## 5. Student Account Suspension (`SEC-03`)

When a student account is set to `status: 'inactive'` by an administrator:
1. The student profile in `users/{uid}` has `status: 'inactive'`.
2. The server-side middleware `requireActiveUser()` intercepts all practice and exam requests (`/api/practice/verify`, `/api/exams/start`, `/api/exams/:id/autosave`, `/api/exams/:id/submit`).
3. The server immediately returns HTTP 403 with code `ACCOUNT_INACTIVE`.
4. Active administrators in `admins/{uid}` are never locked out of testing by student status changes.

---

## 6. Audit Trail & Logging

All mutations performed through the Admin API or bootstrap CLI generate an immutable audit log record in `/audit_logs`:
- `action`: E.g. `PAPER_CREATED`, `QUESTION_UPDATED`, `STUDENT_STATUS_UPDATED`, `ADMIN_PROVISIONED`.
- `targetId` / `targetUid`: Target document identifier.
- `performedBy`: UID of administrator or `cli_bootstrap`.
- `timestamp`: ISO-8601 UTC timestamp.
