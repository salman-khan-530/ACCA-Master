import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { adminRouter } from '../src/routes/admin';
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
    if (token === 'student.jwt.token') {
      return {
        payload: { sub: 'student-uid-regular', email: 'student@accamaster.com' },
        protectedHeader: { kid: 'key-1' },
      };
    }
    throw new Error('Invalid token');
  }),
}));

describe('Subphase 3.6: Secure Admin Management', () => {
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
    _resetMemoryRateLimits();
    vi.restoreAllMocks();

    vi.spyOn(FirestoreService.prototype, 'getAccessToken').mockResolvedValue('mock-oauth-token');

    // Register active admin in authoritative registry
    mockFirestoreDocs['admins/super-admin-uid'] = {
      uid: { stringValue: 'super-admin-uid' },
      email: { stringValue: 'admin@accamaster.com' },
      status: { stringValue: 'active' },
    };

    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const urlStr = url.toString();

      if (urlStr.endsWith(':commit')) {
        const body = JSON.parse((init?.body as string) || '{}');
        mockCommits.push(body);
        return new Response(JSON.stringify({ writeResults: [{ updateTime: '2026-11-25T15:00:00Z' }] }), {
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
              updateTime: '2026-11-25T15:00:00Z',
              createTime: '2026-11-25T15:00:00Z',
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
    app.route('/api/admin', adminRouter);
    return app;
  };

  describe('1. Question Management', () => {
    it('creates a question with separate public question and private answer documents', async () => {
      const app = setupApp();
      const res = await app.request('/api/admin/questions', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          paperId: 'fa1',
          topicId: 'fa1-01',
          text: 'What is the double-entry for cash sales?',
          options: [
            { id: 'A', text: 'Dr Cash, Cr Sales' },
            { id: 'B', text: 'Dr Sales, Cr Cash' },
          ],
          marks: 2,
          difficulty: 'medium',
          correctOptionId: 'A',
          explanation: 'Cash increases (Dr), Sales revenue increases (Cr).',
        }),
      }, mockEnv);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.id).toBeTruthy();

      expect(mockCommits.length).toBe(1);
      const writes = mockCommits[0].writes;
      expect(writes.length).toBe(3); // public question, private answer, audit log

      expect(writes[0].update.name).toContain('questions/');
      expect(writes[0].update.fields.correctOptionId).toBeUndefined(); // Answer not in public doc

      expect(writes[1].update.name).toContain('question_answers/');
      expect(writes[1].update.fields.correctOptionId.stringValue).toBe('A');

      expect(writes[2].update.name).toContain('audit_logs/');
      expect(writes[2].update.fields.action.stringValue).toBe('QUESTION_CREATED');
    });

    it('rejects question creation if correctOptionId does not match any option', async () => {
      const app = setupApp();
      const res = await app.request('/api/admin/questions', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          paperId: 'fa1',
          text: 'Question text',
          options: [{ id: 'A', text: 'Opt A' }, { id: 'B', text: 'Opt B' }],
          correctOptionId: 'Z', // Invalid
        }),
      }, mockEnv);

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.code).toBe('INVALID_ANSWER_KEY');
    });

    it('rejects question creation by non-admin student with 403', async () => {
      const app = setupApp();
      const res = await app.request('/api/admin/questions', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          paperId: 'fa1',
          text: 'Attempt by student',
          options: [{ id: 'A', text: 'A' }, { id: 'B', text: 'B' }],
          correctOptionId: 'A',
        }),
      }, mockEnv);

      expect(res.status).toBe(403);
    });

    it('soft deletes / archives question without deleting historical question_answers', async () => {
      mockFirestoreDocs['questions/target-q'] = {
        id: { stringValue: 'target-q' },
        text: { stringValue: 'Target Question' },
        status: { stringValue: 'active' },
        isArchived: { booleanValue: false },
      };

      const app = setupApp();
      const res = await app.request('/api/admin/questions/target-q', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer admin.jwt.token' },
      }, mockEnv);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);

      expect(mockCommits.length).toBe(1);
      const writes = mockCommits[0].writes;
      expect(writes.length).toBe(2); // qWrite + auditWrite
      expect(writes[0].update.fields.isArchived.booleanValue).toBe(true);
      expect(writes[0].update.fields.status.stringValue).toBe('inactive');
      expect(writes[1].update.fields.action.stringValue).toBe('QUESTION_ARCHIVED');
    });

    it('rejects bulk import exceeding 100 questions with 413 Payload Too Large', async () => {
      const oversized = Array.from({ length: 101 }, (_, i) => ({
        text: `Q ${i}`,
        paperId: 'fa1',
        options: [{ id: 'A', text: 'A' }, { id: 'B', text: 'B' }],
        correctOptionId: 'A',
      }));

      const app = setupApp();
      const res = await app.request('/api/admin/questions/import', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ questions: oversized }),
      }, mockEnv);

      expect(res.status).toBe(413);
      const body = await res.json();
      expect(body.code).toBe('PAYLOAD_TOO_LARGE');
    });

    it('rejects POST /questions when correctOptionId is missing or options are malformed/duplicated', async () => {
      const app = setupApp();

      // Missing correctOptionId even when option A exists (must NEVER default to 'A')
      const missingKeyRes = await app.request('/api/admin/questions', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          paperId: 'fa1',
          text: 'Question without explicit key',
          options: [{ id: 'A', text: 'Opt A' }, { id: 'B', text: 'Opt B' }],
        }),
      }, mockEnv);
      expect(missingKeyRes.status).toBe(400);
      expect((await missingKeyRes.json()).code).toBe('MISSING_ANSWER_KEY');

      // Duplicate option IDs
      const dupOptionsRes = await app.request('/api/admin/questions', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          paperId: 'fa1',
          text: 'Duplicate options',
          options: [{ id: 'A', text: 'Opt 1' }, { id: 'a', text: 'Opt 2' }],
          correctOptionId: 'A',
        }),
      }, mockEnv);
      expect(dupOptionsRes.status).toBe(400);
      expect((await dupOptionsRes.json()).code).toBe('INVALID_OPTIONS');

      expect(mockCommits.length).toBe(0);
    });

    it('validates answer keys and option consistency on PUT /questions/:id without writing inconsistent state', async () => {
      mockFirestoreDocs['questions/q-edit-1'] = {
        id: { stringValue: 'q-edit-1' },
        paperId: { stringValue: 'fa1' },
        text: { stringValue: 'Original question' },
        options: {
          arrayValue: {
            values: [
              { mapValue: { fields: { id: { stringValue: 'A' }, text: { stringValue: 'Opt A' } } } },
              { mapValue: { fields: { id: { stringValue: 'B' }, text: { stringValue: 'Opt B' } } } },
            ],
          },
        },
      };
      mockFirestoreDocs['question_answers/q-edit-1'] = {
        questionId: { stringValue: 'q-edit-1' },
        correctOptionId: { stringValue: 'B' },
        explanation: { stringValue: 'Original explanation' },
      };

      const app = setupApp();

      // 1. Empty correctOptionId rejected
      const emptyRes = await app.request('/api/admin/questions/q-edit-1', {
        method: 'PUT',
        headers: { Authorization: 'Bearer admin.jwt.token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ correctOptionId: '' }),
      }, mockEnv);
      expect(emptyRes.status).toBe(400);
      expect((await emptyRes.json()).code).toBe('MISSING_ANSWER_KEY');

      // 2. Non-matching correctOptionId rejected
      const mismatchRes = await app.request('/api/admin/questions/q-edit-1', {
        method: 'PUT',
        headers: { Authorization: 'Bearer admin.jwt.token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ correctOptionId: 'D' }),
      }, mockEnv);
      expect(mismatchRes.status).toBe(400);
      expect((await mismatchRes.json()).code).toBe('INVALID_ANSWER_KEY');

      // 3. Updating options so existing stored key 'B' disappears without providing new correctOptionId
      const orphanKeyRes = await app.request('/api/admin/questions/q-edit-1', {
        method: 'PUT',
        headers: { Authorization: 'Bearer admin.jwt.token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          options: [{ id: 'A', text: 'Only A' }, { id: 'C', text: 'And C' }],
        }),
      }, mockEnv);
      expect(orphanKeyRes.status).toBe(400);
      expect((await orphanKeyRes.json()).code).toBe('INVALID_ANSWER_KEY');

      expect(mockCommits.length).toBe(0);

      // 4. Valid update with new options + matching correctOptionId succeeds cleanly
      const validRes = await app.request('/api/admin/questions/q-edit-1', {
        method: 'PUT',
        headers: { Authorization: 'Bearer admin.jwt.token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          options: [{ id: 'A', text: 'New A' }, { id: 'C', text: 'New C' }],
          correctOptionId: 'c',
          explanation: 'Updated explanation',
        }),
      }, mockEnv);
      expect(validRes.status).toBe(200);
      expect((await validRes.json()).success).toBe(true);

      expect(mockCommits.length).toBe(1);
      const writes = mockCommits[0].writes;
      expect(writes.length).toBe(3); // questions, question_answers, audit_logs
      expect(writes[0].update.fields.correctOptionId).toBeUndefined();
      expect(writes[1].update.name).toContain('question_answers/q-edit-1');
      expect(writes[1].update.fields.correctOptionId.stringValue).toBe('C');
      expect(writes[2].update.fields.action.stringValue).toBe('QUESTION_UPDATED');
    });

    it('rejects missing or invalid answer keys on POST /questions/import and imports valid batches cleanly', async () => {
      const app = setupApp();

      // Missing correctOptionId on second item must reject whole batch (never defaults to 'A')
      const missingImportRes = await app.request('/api/admin/questions/import', {
        method: 'POST',
        headers: { Authorization: 'Bearer admin.jwt.token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          questions: [
            {
              paperId: 'fa1',
              text: 'Valid first question',
              options: [{ id: 'A', text: 'Opt A' }, { id: 'B', text: 'Opt B' }],
              correctOptionId: 'B',
            },
            {
              paperId: 'fa1',
              text: 'Second question missing answer key',
              options: [{ id: 'A', text: 'Opt A' }, { id: 'B', text: 'Opt B' }],
            },
          ],
        }),
      }, mockEnv);
      expect(missingImportRes.status).toBe(400);
      expect((await missingImportRes.json()).code).toBe('MISSING_ANSWER_KEY');

      // Mismatched correctOptionId in import rejected
      const invalidKeyImportRes = await app.request('/api/admin/questions/import', {
        method: 'POST',
        headers: { Authorization: 'Bearer admin.jwt.token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          questions: [
            {
              paperId: 'fa1',
              text: 'Question with nonexistent key',
              options: [{ id: 'A', text: 'Opt A' }, { id: 'B', text: 'Opt B' }],
              correctOptionId: 'Z',
            },
          ],
        }),
      }, mockEnv);
      expect(invalidKeyImportRes.status).toBe(400);
      expect((await invalidKeyImportRes.json()).code).toBe('INVALID_ANSWER_KEY');

      expect(mockCommits.length).toBe(0);

      // Valid batch commits public questions, private answer keys, and audit log
      const validImportRes = await app.request('/api/admin/questions/import', {
        method: 'POST',
        headers: { Authorization: 'Bearer admin.jwt.token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          questions: [
            {
              id: 'q-imp-valid-1',
              paperId: 'fa1',
              text: 'Imported Q1',
              options: [{ id: 'a', text: 'Choice A' }, { id: 'b', text: 'Choice B' }],
              correctOptionId: 'b',
              explanation: 'B is correct',
            },
          ],
        }),
      }, mockEnv);
      expect(validImportRes.status).toBe(200);
      const validBody = await validImportRes.json();
      expect(validBody.success).toBe(true);
      expect(validBody.importedCount).toBe(1);

      expect(mockCommits.length).toBe(1);
      const writes = mockCommits[0].writes;
      expect(writes.length).toBe(3); // questions, question_answers, audit_logs
      expect(writes[0].update.fields.correctOptionId).toBeUndefined();
      expect(writes[1].update.name).toContain('question_answers/q-imp-valid-1');
      expect(writes[1].update.fields.correctOptionId.stringValue).toBe('B');
      expect(writes[2].update.fields.action.stringValue).toBe('QUESTIONS_IMPORTED');
    });
  });

  describe('2. Student Management', () => {
    it('updates student status and writes audit log', async () => {
      mockFirestoreDocs['users/student-target-uid'] = {
        uid: { stringValue: 'student-target-uid' },
        status: { stringValue: 'active' },
      };

      const app = setupApp();
      const res = await app.request('/api/admin/students/student-target-uid/status', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ status: 'inactive' }),
      }, mockEnv);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.status).toBe('inactive');

      expect(mockCommits.length).toBe(1);
      const writes = mockCommits[0].writes;
      expect(writes[0].update.fields.status.stringValue).toBe('inactive');
      expect(writes[1].update.fields.action.stringValue).toBe('STUDENT_STATUS_UPDATED');
    });

    it('rejects invalid status values with 400', async () => {
      const app = setupApp();
      const res = await app.request('/api/admin/students/student-target-uid/status', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ status: 'superuser' }), // Invalid
      }, mockEnv);

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.code).toBe('INVALID_STATUS');
    });
  });

  describe('3. Admin Registry Management', () => {
    it('provisions an administrator and revokes with immediate effect', async () => {
      const app = setupApp();

      // Provision
      const provisionRes = await app.request('/api/admin/admins', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          uid: 'new-co-admin-uid',
          email: 'coadmin@accamaster.com',
          notes: 'Added for review',
        }),
      }, mockEnv);

      expect(provisionRes.status).toBe(200);
      const provBody = await provisionRes.json();
      expect(provBody.success).toBe(true);
      expect(provBody.result.action).toBe('PROVISIONED');

      // Setup document in mock registry for revocation
      mockFirestoreDocs['admins/new-co-admin-uid'] = {
        uid: { stringValue: 'new-co-admin-uid' },
        email: { stringValue: 'coadmin@accamaster.com' },
        status: { stringValue: 'active' },
      };

      // Revoke
      const revokeRes = await app.request('/api/admin/admins/new-co-admin-uid/revoke', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ notes: 'Departed team' }),
      }, mockEnv);

      expect(revokeRes.status).toBe(200);
      const revBody = await revokeRes.json();
      expect(revBody.success).toBe(true);
      expect(revBody.result.action).toBe('REVOKED');
    });
  });
});
