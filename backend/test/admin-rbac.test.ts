import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { requireAuth } from '../src/middleware/auth';
import { requireAdmin } from '../src/middleware/admin';
import { executeAdminBootstrap } from '../src/scripts/bootstrap-admin';
import { FirestoreService } from '../src/services/firestore';
import { Env, Variables } from '../src/types/env';

vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => vi.fn()),
  jwtVerify: vi.fn(async (token: string) => {
    if (token === 'valid.jwt.token') {
      return {
        payload: { sub: 'admin-uid-123', email: 'admin@accamaster.com' },
        protectedHeader: { kid: 'key-1' },
      };
    }
    if (token === 'student.jwt.token') {
      return {
        payload: { sub: 'student-uid-456', email: 'student@accamaster.com' },
        protectedHeader: { kid: 'key-1' },
      };
    }
    if (token === 'revoked.jwt.token') {
      return {
        payload: { sub: 'revoked-admin-uid', email: 'badadmin@accamaster.com' },
        protectedHeader: { kid: 'key-1' },
      };
    }
    if (token === 'forged.claims.token') {
      return {
        payload: { sub: 'sneaky-user-789', email: 'hacker@example.com', role: 'admin', admin: true },
        protectedHeader: { kid: 'key-1' },
      };
    }
    throw new Error('Invalid or expired token');
  }),
}));

describe('Subphase 3.2: Authoritative Admin RBAC & Secure Admin Provisioning', () => {
  const mockEnv: Env = {
    ENVIRONMENT: 'test',
    FIREBASE_PROJECT_ID: 'acca-master',
    CORS_ORIGINS: 'http://localhost:5173',
  };

  let mockFirestoreDocs: Record<string, any> = {};
  let mockCommits: any[] = [];

  beforeEach(() => {
    mockFirestoreDocs = {};
    mockCommits = [];
    vi.restoreAllMocks();

    vi.spyOn(FirestoreService.prototype, 'getAccessToken').mockResolvedValue('mock-oauth-token');

    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const urlStr = url.toString();

      // Firestore REST Commit
      if (urlStr.endsWith(':commit')) {
        const body = JSON.parse((init?.body as string) || '{}');
        mockCommits.push(body);
        return new Response(JSON.stringify({ writeResults: [{ updateTime: '2026-11-25T12:00:00Z' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Firestore REST Document GET
      if (urlStr.includes('/databases/(default)/documents/')) {
        const parts = urlStr.split('/databases/(default)/documents/')[1].split('?')[0].split('/');
        const collection = parts[0];
        const docId = parts[1];
        const key = `${collection}/${docId}`;

        if (mockFirestoreDocs[key]) {
          return new Response(
            JSON.stringify({
              name: `projects/acca-master/databases/(default)/documents/${key}`,
              fields: mockFirestoreDocs[key],
              updateTime: '2026-11-25T12:00:00Z',
              createTime: '2026-11-25T12:00:00Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        return new Response(JSON.stringify({ error: { message: 'Document not found' } }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response('Not Found', { status: 404 });
    }));
  });

  const setupApp = () => {
    const app = new Hono<{ Bindings: Env; Variables: Variables }>();
    app.use('/admin/*', requireAuth());
    app.use('/admin/*', requireAdmin());
    app.get('/admin/dashboard', (c) => {
      const admin = c.get('admin');
      return c.json({ success: true, message: 'Welcome Admin', admin });
    });
    return app;
  };

  it('allows valid administrator access when registered and active in admins/{uid}', async () => {
    mockFirestoreDocs['admins/admin-uid-123'] = {
      uid: { stringValue: 'admin-uid-123' },
      email: { stringValue: 'admin@accamaster.com' },
      status: { stringValue: 'active' },
      createdAt: { stringValue: '2026-01-01T00:00:00Z' },
    };

    const app = setupApp();
    const res = await app.request('/admin/dashboard', {
      headers: { Authorization: 'Bearer valid.jwt.token' },
    }, mockEnv);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.admin.uid).toBe('admin-uid-123');
    expect(body.admin.status).toBe('active');
  });

  it('rejects request with 403 when user is authenticated but not in admins/{uid}', async () => {
    const app = setupApp();
    const res = await app.request('/admin/dashboard', {
      headers: { Authorization: 'Bearer student.jwt.token' },
    }, mockEnv);

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.code).toBe('FORBIDDEN');
    expect(body.error).toContain('Authoritative administrator privileges required');
  });

  it('rejects request with 403 when admin status is revoked', async () => {
    mockFirestoreDocs['admins/revoked-admin-uid'] = {
      uid: { stringValue: 'revoked-admin-uid' },
      email: { stringValue: 'badadmin@accamaster.com' },
      status: { stringValue: 'revoked' },
    };

    const app = setupApp();
    const res = await app.request('/admin/dashboard', {
      headers: { Authorization: 'Bearer revoked.jwt.token' },
    }, mockEnv);

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.code).toBe('FORBIDDEN');
    expect(body.error).toContain('revoked or deactivated');
  });

  it('never trusts client claims or role spoofing when not in admins registry', async () => {
    const app = setupApp();
    const res = await app.request('/admin/dashboard', {
      headers: { Authorization: 'Bearer forged.claims.token' },
    }, mockEnv);

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.code).toBe('FORBIDDEN');
  });

  it('rejects unauthenticated requests with 401', async () => {
    const app = setupApp();
    const res = await app.request('/admin/dashboard', {}, mockEnv);

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.code).toBe('UNAUTHORIZED');
  });

  it('rejects expired or invalid token with 401', async () => {
    const app = setupApp();
    const res = await app.request('/admin/dashboard', {
      headers: { Authorization: 'Bearer some.invalid.token' },
    }, mockEnv);

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.code).toBe('INVALID_TOKEN');
  });

  describe('Secure Bootstrap CLI (executeAdminBootstrap)', () => {
    it('fails if operator confirmation is false', async () => {
      await expect(
        executeAdminBootstrap(
          { uid: 'new-admin-uid', email: 'admin@accamaster.com', confirm: false },
          mockEnv
        )
      ).rejects.toThrow('Deliberate operator confirmation required');
    });

    it('fails if UID is empty or invalid', async () => {
      await expect(
        executeAdminBootstrap(
          { uid: '   ', email: 'admin@accamaster.com', confirm: true },
          mockEnv
        )
      ).rejects.toThrow('Invalid UID');
    });

    it('fails if email is invalid', async () => {
      await expect(
        executeAdminBootstrap(
          { uid: 'valid-uid', email: 'not-an-email', confirm: true },
          mockEnv
        )
      ).rejects.toThrow('Invalid email');
    });

    it('successfully provisions active administrator and logs audit event', async () => {
      const result = await executeAdminBootstrap(
        { uid: 'new-admin-123', email: 'lead@accamaster.com', confirm: true, notes: 'Initial setup' },
        mockEnv
      );

      expect(result.success).toBe(true);
      expect(result.action).toBe('PROVISIONED');
      expect(mockCommits.length).toBe(1);
      const writes = mockCommits[0].writes;
      expect(writes.length).toBe(2); // 1 admin doc + 1 audit log doc
      expect(writes[0].update.name).toContain('admins/new-admin-123');
      expect(writes[0].update.fields.status.stringValue).toBe('active');
      expect(writes[1].update.name).toContain('audit_logs/');
      expect(writes[1].update.fields.action.stringValue).toBe('ADMIN_PROVISIONED');
    });

    it('returns ALREADY_ACTIVE if admin is already active', async () => {
      mockFirestoreDocs['admins/existing-admin-123'] = {
        uid: { stringValue: 'existing-admin-123' },
        email: { stringValue: 'lead@accamaster.com' },
        status: { stringValue: 'active' },
      };

      const result = await executeAdminBootstrap(
        { uid: 'existing-admin-123', email: 'lead@accamaster.com', confirm: true },
        mockEnv
      );

      expect(result.success).toBe(true);
      expect(result.action).toBe('ALREADY_ACTIVE');
      expect(mockCommits.length).toBe(0);
    });

    it('successfully revokes an active administrator and logs audit event', async () => {
      mockFirestoreDocs['admins/target-to-revoke'] = {
        uid: { stringValue: 'target-to-revoke' },
        email: { stringValue: 'departed@accamaster.com' },
        status: { stringValue: 'active' },
      };

      const result = await executeAdminBootstrap(
        { uid: 'target-to-revoke', email: 'departed@accamaster.com', confirm: true, revoke: true },
        mockEnv
      );

      expect(result.success).toBe(true);
      expect(result.action).toBe('REVOKED');
      expect(mockCommits.length).toBe(1);
      const writes = mockCommits[0].writes;
      expect(writes[0].update.fields.status.stringValue).toBe('revoked');
      expect(writes[1].update.fields.action.stringValue).toBe('ADMIN_REVOKED');
    });

    it('fails revocation if user does not exist in registry', async () => {
      await expect(
        executeAdminBootstrap(
          { uid: 'non-existent-uid', email: 'none@accamaster.com', confirm: true, revoke: true },
          mockEnv
        )
      ).rejects.toThrow('does not exist in the admins registry');
    });
  });
});
