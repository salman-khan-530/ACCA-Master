import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import app from '../src/index';
import { adminRouter } from '../src/routes/admin';
import { practiceRouter } from '../src/routes/practice';
import { examsRouter } from '../src/routes/exams';
import { leaderboardRouter } from '../src/routes/leaderboard';
import { FirestoreService } from '../src/services/firestore';
import { _resetMemoryRateLimits } from '../src/middleware/rateLimit';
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
    if (token === 'active-student.jwt.token') {
      return {
        payload: { sub: 'student-active-uid', email: 'active@accamaster.com' },
        protectedHeader: { kid: 'key-1' },
      };
    }
    if (token === 'inactive-student.jwt.token') {
      return {
        payload: { sub: 'student-inactive-uid', email: 'inactive@accamaster.com' },
        protectedHeader: { kid: 'key-1' },
      };
    }
    throw new Error('Invalid token');
  }),
}));

describe('Phase 4: Admin APIs, Security Hardening & Rate Limiting', () => {
  const mockEnv: Env = {
    ENVIRONMENT: 'test',
    FIREBASE_PROJECT_ID: 'acca-master',
    CORS_ORIGINS: 'http://localhost:5173',
  };

  let mockFirestoreDocs: Record<string, any> = {};
  let mockCommits: any[] = [];
  let mockQueries: any[] = [];

  beforeEach(() => {
    mockFirestoreDocs = {};
    mockCommits = [];
    mockQueries = [];
    _resetMemoryRateLimits();
    vi.restoreAllMocks();

    vi.spyOn(FirestoreService.prototype, 'getAccessToken').mockResolvedValue('mock-oauth-token');

    // Register active admin in authoritative registry
    mockFirestoreDocs['admins/super-admin-uid'] = {
      uid: { stringValue: 'super-admin-uid' },
      email: { stringValue: 'admin@accamaster.com' },
      status: { stringValue: 'active' },
    };

    // Register active student
    mockFirestoreDocs['users/student-active-uid'] = {
      uid: { stringValue: 'student-active-uid' },
      email: { stringValue: 'active@accamaster.com' },
      status: { stringValue: 'active' },
    };

    // Register inactive student (suspended)
    mockFirestoreDocs['users/student-inactive-uid'] = {
      uid: { stringValue: 'student-inactive-uid' },
      email: { stringValue: 'inactive@accamaster.com' },
      status: { stringValue: 'inactive' },
    };

    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const urlStr = url.toString();

      if (urlStr.endsWith(':commit')) {
        const body = JSON.parse((init?.body as string) || '{}');
        mockCommits.push(body);
        return new Response(JSON.stringify({ writeResults: [{ updateTime: '2026-11-29T15:00:00Z' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (urlStr.endsWith(':beginTransaction')) {
        return new Response(JSON.stringify({ transaction: 'mock-tx-123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (urlStr.endsWith(':rollback')) {
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (urlStr.endsWith(':runQuery')) {
        const body = JSON.parse((init?.body as string) || '{}');
        mockQueries.push(body);
        const collectionId = body.structuredQuery?.from?.[0]?.collectionId;

        const results: any[] = [];
        for (const [key, fields] of Object.entries(mockFirestoreDocs)) {
          if (key.startsWith(`${collectionId}/`)) {
            results.push({
              document: {
                name: `projects/acca-master/databases/(default)/documents/${key}`,
                fields,
                createTime: '2026-11-29T15:00:00Z',
                updateTime: '2026-11-29T15:00:00Z',
              },
            });
          }
        }

        return new Response(JSON.stringify(results), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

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
              updateTime: '2026-11-29T15:00:00Z',
              createTime: '2026-11-29T15:00:00Z',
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

  const setupAdminApp = () => {
    const subApp = new Hono<{ Bindings: Env; Variables: Variables }>();
    subApp.route('/api/admin', adminRouter);
    return subApp;
  };

  // ============================================================================
  // 1. SEC-01: ADMIN PAPERS API
  // ============================================================================
  describe('Admin Papers API (SEC-01)', () => {
    it('creates, reads, updates, and deletes an ACCA paper with audit logs', async () => {
      const subApp = setupAdminApp();

      // POST create paper
      const postRes = await subApp.request('/api/admin/papers', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: 'pm',
          code: 'PM',
          name: 'Performance Management',
          category: 'skills',
          level: 'Applied Skills',
          order: 5,
        }),
      }, mockEnv);

      expect(postRes.status).toBe(200);
      const postData = await postRes.json();
      expect(postData.success).toBe(true);
      expect(postData.id).toBe('pm');

      // Verify audit log write
      const lastCommit = mockCommits[mockCommits.length - 1];
      expect(lastCommit.writes.some((w: any) => w.update?.name.includes('audit_logs'))).toBe(true);

      // GET papers
      mockFirestoreDocs['papers/pm'] = {
        id: { stringValue: 'pm' },
        code: { stringValue: 'PM' },
        name: { stringValue: 'Performance Management' },
        order: { integerValue: '5' },
      };

      const getRes = await subApp.request('/api/admin/papers', {
        method: 'GET',
        headers: { Authorization: 'Bearer admin.jwt.token' },
      }, mockEnv);

      expect(getRes.status).toBe(200);
      const getData = await getRes.json();
      expect(getData.success).toBe(true);
      expect(getData.papers.length).toBeGreaterThan(0);

      // PUT update paper
      const putRes = await subApp.request('/api/admin/papers/pm', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'Performance Management (Updated)' }),
      }, mockEnv);

      expect(putRes.status).toBe(200);
      const putData = await putRes.json();
      expect(putData.success).toBe(true);

      // DELETE paper
      const delRes = await subApp.request('/api/admin/papers/pm', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer admin.jwt.token' },
      }, mockEnv);

      expect(delRes.status).toBe(200);
      const delData = await delRes.json();
      expect(delData.success).toBe(true);
    });
  });

  // ============================================================================
  // 2. SEC-01: ADMIN TOPICS API
  // ============================================================================
  describe('Admin Topics API (SEC-01)', () => {
    it('creates, reads, updates, and deletes topics with audit logs', async () => {
      const subApp = setupAdminApp();

      const postRes = await subApp.request('/api/admin/topics', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: 'fa1-t1',
          paperId: 'fa1',
          name: 'Types of Business Transactions',
          order: 1,
        }),
      }, mockEnv);

      expect(postRes.status).toBe(200);
      const postData = await postRes.json();
      expect(postData.success).toBe(true);

      mockFirestoreDocs['topics/fa1-t1'] = {
        id: { stringValue: 'fa1-t1' },
        paperId: { stringValue: 'fa1' },
        name: { stringValue: 'Types of Business Transactions' },
      };

      const putRes = await subApp.request('/api/admin/topics/fa1-t1', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'Business Transactions & Documents' }),
      }, mockEnv);

      expect(putRes.status).toBe(200);

      const delRes = await subApp.request('/api/admin/topics/fa1-t1', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer admin.jwt.token' },
      }, mockEnv);

      expect(delRes.status).toBe(200);
    });
  });

  // ============================================================================
  // 3. SEC-01: ADMIN MOCK EXAMS API
  // ============================================================================
  describe('Admin Mock Exams API (SEC-01)', () => {
    it('creates, reads, updates, and deletes mock examinations', async () => {
      const subApp = setupAdminApp();

      const postRes = await subApp.request('/api/admin/mock-exams', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: 'fa1-mock-1',
          paperId: 'fa1',
          title: 'FA1 Specimen CBE Mock Exam',
          durationMinutes: 120,
          totalQuestions: 50,
          passPercentage: 50,
        }),
      }, mockEnv);

      expect(postRes.status).toBe(200);

      mockFirestoreDocs['mock_exams/fa1-mock-1'] = {
        id: { stringValue: 'fa1-mock-1' },
        paperId: { stringValue: 'fa1' },
        title: { stringValue: 'FA1 Specimen CBE Mock Exam' },
      };

      const putRes = await subApp.request('/api/admin/mock-exams/fa1-mock-1', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ isPublished: false }),
      }, mockEnv);

      expect(putRes.status).toBe(200);

      const delRes = await subApp.request('/api/admin/mock-exams/fa1-mock-1', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer admin.jwt.token' },
      }, mockEnv);

      expect(delRes.status).toBe(200);
    });
  });

  // ============================================================================
  // 4. SEC-01: ADMIN LEARNING RESOURCES, ANNOUNCEMENTS & SETTINGS APIs
  // ============================================================================
  describe('Admin Resources, Announcements & Settings APIs (SEC-01)', () => {
    it('manages learning resources', async () => {
      const subApp = setupAdminApp();

      const postRes = await subApp.request('/api/admin/resources', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: 'res-fa1-notes',
          title: 'Complete FA1 Study Text Notes',
          category: 'study_notes',
          paperId: 'fa1',
        }),
      }, mockEnv);

      expect(postRes.status).toBe(200);

      mockFirestoreDocs['resources/res-fa1-notes'] = {
        id: { stringValue: 'res-fa1-notes' },
        title: { stringValue: 'Complete FA1 Study Text Notes' },
      };

      const delRes = await subApp.request('/api/admin/resources/res-fa1-notes', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer admin.jwt.token' },
      }, mockEnv);

      expect(delRes.status).toBe(200);
    });

    it('manages announcements', async () => {
      const subApp = setupAdminApp();

      const postRes = await subApp.request('/api/admin/announcements', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: 'ann-exam-alert',
          title: 'December Exam Window Scheduled',
          content: 'Registration deadline is approaching.',
          priority: 'important',
        }),
      }, mockEnv);

      expect(postRes.status).toBe(200);

      mockFirestoreDocs['announcements/ann-exam-alert'] = {
        id: { stringValue: 'ann-exam-alert' },
        title: { stringValue: 'December Exam Window Scheduled' },
      };

      const delRes = await subApp.request('/api/admin/announcements/ann-exam-alert', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer admin.jwt.token' },
      }, mockEnv);

      expect(delRes.status).toBe(200);
    });

    it('reads and updates platform settings', async () => {
      const subApp = setupAdminApp();

      const getRes = await subApp.request('/api/admin/settings', {
        method: 'GET',
        headers: { Authorization: 'Bearer admin.jwt.token' },
      }, mockEnv);

      expect(getRes.status).toBe(200);
      const getData = await getRes.json();
      expect(getData.success).toBe(true);
      expect(getData.settings.officialEmail).toBeDefined();

      const putRes = await subApp.request('/api/admin/settings', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          officialEmail: 'dean@accamaster.com',
          whatsAppChannelUrl: 'https://whatsapp.com/channel/accamaster-official',
        }),
      }, mockEnv);

      expect(putRes.status).toBe(200);
      const putData = await putRes.json();
      expect(putData.success).toBe(true);
      expect(putData.settings.officialEmail).toBe('dean@accamaster.com');
    });
  });

  // ============================================================================
  // 5. SEC-03: ACCOUNT SUSPENSION ENFORCEMENT
  // ============================================================================
  describe('Account Suspension Server-Side Enforcement (SEC-03)', () => {
    it('blocks suspended student from verifying practice questions with 403 ACCOUNT_INACTIVE', async () => {
      const practiceApp = new Hono<{ Bindings: Env; Variables: Variables }>();
      practiceApp.route('/api/practice', practiceRouter);

      const res = await practiceApp.request('/api/practice/verify', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer inactive-student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          questionId: 'fa1-q1',
          selectedOptionId: 'A',
        }),
      }, mockEnv);

      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.success).toBe(false);
      expect(data.code).toBe('ACCOUNT_INACTIVE');
    });

    it('blocks suspended student from starting mock exams with 403 ACCOUNT_INACTIVE', async () => {
      const examApp = new Hono<{ Bindings: Env; Variables: Variables }>();
      examApp.route('/api/exams', examsRouter);

      const res = await examApp.request('/api/exams/start', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer inactive-student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mockExamId: 'fa1-mock-1',
        }),
      }, mockEnv);

      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.success).toBe(false);
      expect(data.code).toBe('ACCOUNT_INACTIVE');
    });

    it('allows active student to proceed past account status check', async () => {
      const practiceApp = new Hono<{ Bindings: Env; Variables: Variables }>();
      practiceApp.route('/api/practice', practiceRouter);

      mockFirestoreDocs['questions/fa1-q1'] = {
        id: { stringValue: 'fa1-q1' },
        status: { stringValue: 'active' },
        isArchived: { booleanValue: false },
        options: {
          arrayValue: {
            values: [{ mapValue: { fields: { id: { stringValue: 'A' }, text: { stringValue: 'Debit' } } } }],
          },
        },
      };
      mockFirestoreDocs['question_answers/fa1-q1'] = {
        questionId: { stringValue: 'fa1-q1' },
        correctOptionId: { stringValue: 'A' },
        explanation: { stringValue: 'Standard double entry rule.' },
      };

      const res = await practiceApp.request('/api/practice/verify', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer active-student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          questionId: 'fa1-q1',
          selectedOptionId: 'A',
        }),
      }, mockEnv);

      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);
      expect(data.isCorrect).toBe(true);
    });
  });

  // ============================================================================
  // 6. SEC-04: RATE LIMITING HARDENING
  // ============================================================================
  describe('Rate Limiting Hardening (SEC-04)', () => {
    it('enforces rate limit on /api/exams/start and returns 429 when limit exceeded', async () => {
      const examApp = new Hono<{ Bindings: Env; Variables: Variables }>();
      examApp.route('/api/exams', examsRouter);

      // Rapidly simulate 15 allowed requests, then 16th should fail with 429
      for (let i = 0; i < 15; i++) {
        // Will fail with 400 (missing mockExamId) after passing rate limiter
        const r = await examApp.request('/api/exams/start', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer active-student.jwt.token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        }, mockEnv);
        expect(r.status).toBe(400); // Reached validation, rate limit passed
      }

      // 16th request triggers rate limiter
      const blockedRes = await examApp.request('/api/exams/start', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer active-student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      }, mockEnv);

      expect(blockedRes.status).toBe(429);
      const data = await blockedRes.json();
      expect(data.code).toBe('TOO_MANY_REQUESTS');
      expect(blockedRes.headers.get('Retry-After')).toBeDefined();
    });

    it('enforces rate limit on /api/leaderboard and returns 429 when limit exceeded', async () => {
      const lbApp = new Hono<{ Bindings: Env; Variables: Variables }>();
      lbApp.route('/api/leaderboard', leaderboardRouter);

      // Simulate 60 allowed requests
      for (let i = 0; i < 60; i++) {
        const r = await lbApp.request('/api/leaderboard', {
          method: 'GET',
          headers: { 'cf-connecting-ip': '203.0.113.42' },
        }, mockEnv);
        expect(r.status).toBe(200);
      }

      // 61st request from same IP is rate limited
      const blockedRes = await lbApp.request('/api/leaderboard', {
        method: 'GET',
        headers: { 'cf-connecting-ip': '203.0.113.42' },
      }, mockEnv);

      expect(blockedRes.status).toBe(429);
      const data = await blockedRes.json();
      expect(data.code).toBe('TOO_MANY_REQUESTS');
    });
  });

  // ============================================================================
  // 7. SEC-05: REQUEST BODY SIZE PROTECTION
  // ============================================================================
  describe('Request Body Size Protection (SEC-05)', () => {
    it('rejects payloads exceeding 512KB with HTTP 413 PAYLOAD_TOO_LARGE', async () => {
      const oversizedPayload = 'x'.repeat(550 * 1024); // 550KB string

      const res = await app.request('/api/practice/verify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(oversizedPayload.length),
        },
        body: oversizedPayload,
      }, mockEnv);

      expect(res.status).toBe(413);
      const data = await res.json();
      expect(data.success).toBe(false);
      expect(data.code).toBe('PAYLOAD_TOO_LARGE');
    });
  });
});
