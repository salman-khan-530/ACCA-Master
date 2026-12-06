import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { examsRouter } from '../src/routes/exams';
import { FirestoreService } from '../src/services/firestore';
import { Env, Variables } from '../src/types/env';

vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => vi.fn()),
  jwtVerify: vi.fn(async (token: string) => {
    if (token === 'student.jwt.token') {
      return {
        payload: { sub: 'student-exam-uid-1', email: 'student1@exam.com' },
        protectedHeader: { kid: 'key-1' },
      };
    }
    if (token === 'student2.jwt.token') {
      return {
        payload: { sub: 'student-exam-uid-2', email: 'student2@exam.com' },
        protectedHeader: { kid: 'key-1' },
      };
    }
    throw new Error('Invalid token');
  }),
}));

describe('Subphase 3.4: Authoritative Mock Exam Lifecycle', () => {
  const mockEnv: Env = {
    ENVIRONMENT: 'test',
    FIREBASE_PROJECT_ID: 'acca-master',
    CORS_ORIGINS: 'http://localhost:5173',
  };

  let mockFirestoreDocs: Record<string, any> = {};
  let docUpdateTimes: Record<string, string> = {};
  let mockCommits: any[] = [];
  let rollbackCalls: string[] = [];
  let txCounter = 0;
  let commitSeq = 0;

  beforeEach(() => {
    mockFirestoreDocs = {};
    docUpdateTimes = {};
    mockCommits = [];
    rollbackCalls = [];
    txCounter = 0;
    commitSeq = 0;
    vi.restoreAllMocks();

    vi.spyOn(FirestoreService.prototype, 'getAccessToken').mockResolvedValue('mock-oauth-token');

    const getDocUpdateTime = (key: string) => {
      if (!docUpdateTimes[key]) {
        docUpdateTimes[key] = '2026-11-25T14:00:00Z';
      }
      return docUpdateTimes[key];
    };

    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const urlStr = url.toString();

      // Begin transaction
      if (urlStr.endsWith(':beginTransaction')) {
        txCounter++;
        return new Response(JSON.stringify({ transaction: `tx-exam-${txCounter}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Rollback
      if (urlStr.endsWith(':rollback')) {
        const body = JSON.parse((init?.body as string) || '{}');
        rollbackCalls.push(body.transaction);
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      // Commit (with stateful Firestore precondition, updateTime & persistence simulation)
      if (urlStr.endsWith(':commit')) {
        const body = JSON.parse((init?.body as string) || '{}');
        const writes = Array.isArray(body.writes) ? body.writes : [];

        // Check preconditions before committing batch/transaction atomically
        for (const w of writes) {
          const resourceName = w.update?.name || w.delete || '';
          const docRel = resourceName.split('/databases/(default)/documents/')[1];
          if (!docRel) continue;
          const existsNow = Boolean(mockFirestoreDocs[docRel]);

          if (w.currentDocument?.exists === false && existsNow) {
            return new Response(
              JSON.stringify({ error: { status: 'ALREADY_EXISTS', message: `Document ${docRel} already exists` } }),
              { status: 409, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (w.currentDocument?.exists === true && !existsNow) {
            return new Response(
              JSON.stringify({ error: { status: 'NOT_FOUND', message: `Document ${docRel} not found` } }),
              { status: 404, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (w.currentDocument?.updateTime) {
            const currentTs = existsNow ? getDocUpdateTime(docRel) : '';
            if (w.currentDocument.updateTime !== currentTs) {
              return new Response(
                JSON.stringify({ error: { status: 'ABORTED', message: `updateTime mismatch for ${docRel}` } }),
                { status: 409, headers: { 'Content-Type': 'application/json' } }
              );
            }
          }
        }

        // Apply writes atomically to mock Firestore store
        commitSeq++;
        const newUpdateTime = `2026-11-25T14:00:${String(commitSeq).padStart(2, '0')}Z`;
        for (const w of writes) {
          if (w.update?.name) {
            const docRel = w.update.name.split('/databases/(default)/documents/')[1];
            if (docRel) {
              mockFirestoreDocs[docRel] = w.update.fields || {};
              docUpdateTimes[docRel] = newUpdateTime;
            }
          } else if (w.delete) {
            const docRel = w.delete.split('/databases/(default)/documents/')[1];
            if (docRel) {
              delete mockFirestoreDocs[docRel];
              delete docUpdateTimes[docRel];
            }
          }
        }

        mockCommits.push(body);
        return new Response(JSON.stringify({ writeResults: writes.map(() => ({ updateTime: newUpdateTime })) }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Structured Query (:runQuery)
      if (urlStr.endsWith(':runQuery')) {
        const body = JSON.parse((init?.body as string) || '{}');
        const sq = body.structuredQuery || {};
        const collectionId = sq.from?.[0]?.collectionId;
        const fieldFilter = sq.where?.fieldFilter;

        const results: any[] = [];
        for (const [key, fields] of Object.entries(mockFirestoreDocs)) {
          if (!key.startsWith(`${collectionId}/`)) continue;
          if (fieldFilter) {
            const fPath = fieldFilter.field?.fieldPath;
            const targetVal = fieldFilter.value?.stringValue;
            if (fields[fPath]?.stringValue !== targetVal) continue;
          }
          results.push({
            document: {
              name: `projects/acca-master/databases/(default)/documents/${key}`,
              fields,
              updateTime: getDocUpdateTime(key),
              createTime: '2026-11-25T14:00:00Z',
            },
          });
        }

        return new Response(JSON.stringify(results), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Document GET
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
              updateTime: getDocUpdateTime(key),
              createTime: '2026-11-25T14:00:00Z',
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
    app.route('/api/exams', examsRouter);
    return app;
  };

  describe('1. Exam Start (/api/exams/start)', () => {
    it('starts an exam, freezes question snapshot, sets official deadline, and hides answers from client', async () => {
      mockFirestoreDocs['mock_exams/mock-fa1-01'] = {
        id: { stringValue: 'mock-fa1-01' },
        title: { stringValue: 'FA1 Specimen Exam' },
        paperId: { stringValue: 'fa1' },
        durationMinutes: { integerValue: '45' },
        passPercentage: { integerValue: '50' },
        status: { stringValue: 'active' },
        questionIds: {
          arrayValue: {
            values: [{ stringValue: 'q-101' }, { stringValue: 'q-102' }],
          },
        },
      };

      mockFirestoreDocs['questions/q-101'] = {
        id: { stringValue: 'q-101' },
        text: { stringValue: 'Question 1' },
        options: {
          arrayValue: {
            values: [
              { mapValue: { fields: { id: { stringValue: 'A' }, text: { stringValue: 'Opt A' } } } },
              { mapValue: { fields: { id: { stringValue: 'B' }, text: { stringValue: 'Opt B' } } } },
            ],
          },
        },
        marks: { integerValue: '2' },
      };
      mockFirestoreDocs['question_answers/q-101'] = {
        correctOptionId: { stringValue: 'A' },
        explanation: { stringValue: 'Explanation 1' },
      };

      mockFirestoreDocs['questions/q-102'] = {
        id: { stringValue: 'q-102' },
        text: { stringValue: 'Question 2' },
        options: {
          arrayValue: {
            values: [
              { mapValue: { fields: { id: { stringValue: 'C' }, text: { stringValue: 'Opt C' } } } },
              { mapValue: { fields: { id: { stringValue: 'D' }, text: { stringValue: 'Opt D' } } } },
            ],
          },
        },
        marks: { integerValue: '2' },
      };
      mockFirestoreDocs['question_answers/q-102'] = {
        correctOptionId: { stringValue: 'D' },
        explanation: { stringValue: 'Explanation 2' },
      };

      const app = setupApp();
      const res = await app.request('/api/exams/start', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mockExamId: 'mock-fa1-01' }),
      }, mockEnv);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.attempt.status).toBe('in_progress');
      expect(body.attempt.durationMinutes).toBe(45);
      expect(body.attempt.totalQuestions).toBe(2);
      expect(body.attempt.deadlineAt).toBeTruthy();

      // Client questions must be sanitized (no answers!)
      expect(body.questions.length).toBe(2);
      expect(body.questions[0].correctOptionId).toBeUndefined();
      expect(body.questions[0].explanation).toBeUndefined();

      // Verify transactional commit occurred with attempt, frozen snapshot, and active session lock
      expect(mockCommits.length).toBe(1);
      const writes = mockCommits[0].writes;
      expect(writes.length).toBe(3);
      expect(writes[0].update.name).toContain('exam_attempts/');
      expect(writes[1].update.name).toContain('exam_snapshots/');
      expect(writes[2].update.name).toContain('exam_active_sessions/');

      // Frozen snapshot holds the answers securely on the server
      const snapshotFields = writes[1].update.fields;
      expect(snapshotFields.questions.arrayValue.values.length).toBe(2);
      const q1Frozen = snapshotFields.questions.arrayValue.values[0].mapValue.fields;
      expect(q1Frozen.correctOptionId.stringValue).toBe('A');
      expect(q1Frozen.explanation.stringValue).toBe('Explanation 1');
    });

    it('prevents duplicate active attempts by resuming existing timestamp-based active attempt', async () => {
      mockFirestoreDocs['mock_exams/mock-fa1-01'] = {
        id: { stringValue: 'mock-fa1-01' },
        title: { stringValue: 'FA1 Specimen Exam' },
        paperId: { stringValue: 'fa1' },
        durationMinutes: { integerValue: '45' },
        passPercentage: { integerValue: '50' },
        status: { stringValue: 'active' },
        questionIds: {
          arrayValue: {
            values: [{ stringValue: 'q-101' }],
          },
        },
      };

      mockFirestoreDocs['questions/q-101'] = {
        id: { stringValue: 'q-101' },
        text: { stringValue: 'Question 1' },
        options: {
          arrayValue: {
            values: [
              { mapValue: { fields: { id: { stringValue: 'A' }, text: { stringValue: 'Opt A' } } } },
              { mapValue: { fields: { id: { stringValue: 'B' }, text: { stringValue: 'Opt B' } } } },
            ],
          },
        },
        marks: { integerValue: '2' },
      };
      mockFirestoreDocs['question_answers/q-101'] = {
        correctOptionId: { stringValue: 'B' },
        explanation: { stringValue: 'Explanation 1' },
      };

      const app = setupApp();

      // First start creates a timestamp-based attempt and session lock
      const firstRes = await app.request('/api/exams/start', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mockExamId: 'mock-fa1-01' }),
      }, mockEnv);

      expect(firstRes.status).toBe(200);
      const firstBody = await firstRes.json();
      expect(firstBody.attempt.id).toMatch(/^attempt_student-exam-uid-1_mock-fa1-01_\d+$/);
      expect(mockCommits.length).toBe(1);

      // Second start for same student + mock exam must resume existing attempt with zero new commits
      const secondRes = await app.request('/api/exams/start', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mockExamId: 'mock-fa1-01' }),
      }, mockEnv);

      expect(secondRes.status).toBe(200);
      const secondBody = await secondRes.json();
      expect(secondBody.resumed).toBe(true);
      expect(secondBody.attempt.id).toBe(firstBody.attempt.id);
      expect(secondBody.questions.length).toBe(1);
      expect(secondBody.questions[0].correctOptionId).toBeUndefined();
      expect(mockCommits.length).toBe(1);
    });

    it('discovers and resumes legacy timestamp-based in_progress attempt even without session lock', async () => {
      const legacyTsId = `attempt_student-exam-uid-1_mock-fa1-01_${Date.now() - 10000}`;
      mockFirestoreDocs['mock_exams/mock-fa1-01'] = {
        id: { stringValue: 'mock-fa1-01' },
        title: { stringValue: 'FA1 Specimen Exam' },
        durationMinutes: { integerValue: '45' },
        status: { stringValue: 'active' },
        questionIds: { arrayValue: { values: [{ stringValue: 'q-101' }] } },
      };
      mockFirestoreDocs[`exam_attempts/${legacyTsId}`] = {
        id: { stringValue: legacyTsId },
        userId: { stringValue: 'student-exam-uid-1' },
        mockExamId: { stringValue: 'mock-fa1-01' },
        status: { stringValue: 'in_progress' },
        startedAt: { stringValue: new Date(Date.now() - 10000).toISOString() },
        deadlineAt: { stringValue: new Date(Date.now() + 30 * 60 * 1000).toISOString() },
      };
      mockFirestoreDocs[`exam_snapshots/${legacyTsId}`] = {
        questions: {
          arrayValue: {
            values: [
              {
                mapValue: {
                  fields: {
                    id: { stringValue: 'q-101' },
                    text: { stringValue: 'Question 1' },
                    correctOptionId: { stringValue: 'B' },
                  },
                },
              },
            ],
          },
        },
      };

      const app = setupApp();
      const res = await app.request('/api/exams/start', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mockExamId: 'mock-fa1-01' }),
      }, mockEnv);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.resumed).toBe(true);
      expect(body.attempt.id).toBe(legacyTsId);
      expect(mockCommits.length).toBe(0);
    });

    it('handles concurrent exam-start requests safely without creating multiple active attempts', async () => {
      mockFirestoreDocs['mock_exams/mock-fa1-01'] = {
        id: { stringValue: 'mock-fa1-01' },
        title: { stringValue: 'FA1 Specimen Exam' },
        paperId: { stringValue: 'fa1' },
        durationMinutes: { integerValue: '45' },
        passPercentage: { integerValue: '50' },
        status: { stringValue: 'active' },
        questionIds: { arrayValue: { values: [{ stringValue: 'q-101' }] } },
      };
      mockFirestoreDocs['questions/q-101'] = {
        id: { stringValue: 'q-101' },
        text: { stringValue: 'Question 1' },
        options: {
          arrayValue: {
            values: [
              { mapValue: { fields: { id: { stringValue: 'A' }, text: { stringValue: 'Opt A' } } } },
              { mapValue: { fields: { id: { stringValue: 'B' }, text: { stringValue: 'Opt B' } } } },
            ],
          },
        },
        marks: { integerValue: '2' },
      };
      mockFirestoreDocs['question_answers/q-101'] = {
        correctOptionId: { stringValue: 'B' },
        explanation: { stringValue: 'Explanation 1' },
      };

      const app = setupApp();
      const reqPayload = () =>
        app.request('/api/exams/start', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer student.jwt.token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ mockExamId: 'mock-fa1-01' }),
        }, mockEnv);

      // Issue two simultaneous start requests
      const [res1, res2] = await Promise.all([reqPayload(), reqPayload()]);

      expect(res1.status).toBe(200);
      expect(res2.status).toBe(200);

      const body1 = await res1.json();
      const body2 = await res2.json();

      // Both callers receive the exact same active attempt ID and only 1 commit created an attempt
      expect(body1.attempt.id).toBe(body2.attempt.id);
      expect(mockCommits.length).toBe(1);
    });

    it('allows starting a new attempt cleanly once the previous attempt has been submitted', async () => {
      mockFirestoreDocs['mock_exams/mock-fa1-01'] = {
        id: { stringValue: 'mock-fa1-01' },
        title: { stringValue: 'FA1 Specimen Exam' },
        durationMinutes: { integerValue: '45' },
        status: { stringValue: 'active' },
        questionIds: { arrayValue: { values: [{ stringValue: 'q-101' }] } },
      };
      mockFirestoreDocs['questions/q-101'] = {
        id: { stringValue: 'q-101' },
        text: { stringValue: 'Question 1' },
        options: {
          arrayValue: {
            values: [
              { mapValue: { fields: { id: { stringValue: 'A' }, text: { stringValue: 'Opt A' } } } },
              { mapValue: { fields: { id: { stringValue: 'B' }, text: { stringValue: 'Opt B' } } } },
            ],
          },
        },
        marks: { integerValue: '2' },
      };
      mockFirestoreDocs['question_answers/q-101'] = {
        correctOptionId: { stringValue: 'B' },
      };

      const app = setupApp();
      const start1 = await app.request('/api/exams/start', {
        method: 'POST',
        headers: { Authorization: 'Bearer student.jwt.token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ mockExamId: 'mock-fa1-01' }),
      }, mockEnv);
      const body1 = await start1.json();

      const submit1 = await app.request(`/api/exams/${body1.attempt.id}/submit`, {
        method: 'POST',
        headers: { Authorization: 'Bearer student.jwt.token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ answers: { 'q-101': 'B' } }),
      }, mockEnv);
      expect(submit1.status).toBe(200);

      // Starting again after submission starts a fresh attempt
      await new Promise((r) => setTimeout(r, 5));
      const start2 = await app.request('/api/exams/start', {
        method: 'POST',
        headers: { Authorization: 'Bearer student.jwt.token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ mockExamId: 'mock-fa1-01' }),
      }, mockEnv);
      expect(start2.status).toBe(200);
      const body2 = await start2.json();
      expect(body2.resumed).toBeUndefined();
      expect(body2.attempt.id).not.toBe(body1.attempt.id);
    });

    it('rejects exam start when a question has no authoritative answer key (never defaults to A)', async () => {
      mockFirestoreDocs['mock_exams/mock-missing-key'] = {
        id: { stringValue: 'mock-missing-key' },
        title: { stringValue: 'Broken Exam' },
        durationMinutes: { integerValue: '45' },
        status: { stringValue: 'active' },
        questionIds: { arrayValue: { values: [{ stringValue: 'q-no-key' }] } },
      };
      mockFirestoreDocs['questions/q-no-key'] = {
        id: { stringValue: 'q-no-key' },
        text: { stringValue: 'Question without answer key' },
        options: {
          arrayValue: {
            values: [
              { mapValue: { fields: { id: { stringValue: 'A' }, text: { stringValue: 'Opt A' } } } },
              { mapValue: { fields: { id: { stringValue: 'B' }, text: { stringValue: 'Opt B' } } } },
            ],
          },
        },
        marks: { integerValue: '2' },
      };
      // Note: no question_answers/q-no-key and no correctOptionId on question document

      const app = setupApp();
      const res = await app.request('/api/exams/start', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mockExamId: 'mock-missing-key' }),
      }, mockEnv);

      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.code).toBe('MISSING_ANSWER_KEY');
      expect(mockCommits.length).toBe(0);
      expect(rollbackCalls.length).toBe(1);
    });

    it('rejects exam start when a question answer key does not match its options or question is missing', async () => {
      mockFirestoreDocs['mock_exams/mock-invalid-key'] = {
        id: { stringValue: 'mock-invalid-key' },
        title: { stringValue: 'Invalid Key Exam' },
        durationMinutes: { integerValue: '45' },
        status: { stringValue: 'active' },
        questionIds: { arrayValue: { values: [{ stringValue: 'q-bad-key' }] } },
      };
      mockFirestoreDocs['questions/q-bad-key'] = {
        id: { stringValue: 'q-bad-key' },
        text: { stringValue: 'Question with out-of-range answer key' },
        options: {
          arrayValue: {
            values: [
              { mapValue: { fields: { id: { stringValue: 'A' }, text: { stringValue: 'Opt A' } } } },
              { mapValue: { fields: { id: { stringValue: 'B' }, text: { stringValue: 'Opt B' } } } },
            ],
          },
        },
      };
      mockFirestoreDocs['question_answers/q-bad-key'] = {
        correctOptionId: { stringValue: 'Z' },
      };

      const app = setupApp();
      const res = await app.request('/api/exams/start', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mockExamId: 'mock-invalid-key' }),
      }, mockEnv);

      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.code).toBe('INVALID_ANSWER_KEY');
      expect(mockCommits.length).toBe(0);

      // Missing question doc prevents creating an incomplete snapshot
      mockFirestoreDocs['mock_exams/mock-missing-q'] = {
        id: { stringValue: 'mock-missing-q' },
        status: { stringValue: 'active' },
        questionIds: { arrayValue: { values: [{ stringValue: 'q-does-not-exist' }] } },
      };
      const resMissingQ = await app.request('/api/exams/start', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mockExamId: 'mock-missing-q' }),
      }, mockEnv);

      expect(resMissingQ.status).toBe(500);
      const missingQBody = await resMissingQ.json();
      expect(missingQBody.code).toBe('SERVER_MISCONFIGURED');
      expect(mockCommits.length).toBe(0);
    });

    it('returns 400 if mock exam is inactive', async () => {
      mockFirestoreDocs['mock_exams/inactive-mock'] = {
        id: { stringValue: 'inactive-mock' },
        status: { stringValue: 'inactive' },
      };

      const app = setupApp();
      const res = await app.request('/api/exams/start', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mockExamId: 'inactive-mock' }),
      }, mockEnv);

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.code).toBe('EXAM_INACTIVE');
    });
  });

  describe('2. Autosave (/api/exams/:attemptId/autosave)', () => {
    it('autosaves valid answers and increments autosaveVersion', async () => {
      const now = Date.now();
      mockFirestoreDocs['exam_attempts/attempt-1'] = {
        id: { stringValue: 'attempt-1' },
        userId: { stringValue: 'student-exam-uid-1' },
        status: { stringValue: 'in_progress' },
        deadlineAt: { stringValue: new Date(now + 30 * 60 * 1000).toISOString() },
        autosaveVersion: { integerValue: '1' },
        answers: { mapValue: { fields: {} } },
        markedForReview: { arrayValue: { values: [] } },
      };

      mockFirestoreDocs['exam_snapshots/attempt-1'] = {
        questions: {
          arrayValue: {
            values: [
              {
                mapValue: {
                  fields: {
                    id: { stringValue: 'q-101' },
                    options: {
                      arrayValue: {
                        values: [
                          { mapValue: { fields: { id: { stringValue: 'A' } } } },
                          { mapValue: { fields: { id: { stringValue: 'B' } } } },
                        ],
                      },
                    },
                  },
                },
              },
            ],
          },
        },
      };

      const app = setupApp();
      const res = await app.request('/api/exams/attempt-1/autosave', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          answers: { 'q-101': 'A' },
          markedForReview: ['q-101'],
          clientVersion: 1,
        }),
      }, mockEnv);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.autosaveVersion).toBe(2);

      expect(mockCommits.length).toBe(1);
      const write = mockCommits[0].writes[0];
      expect(write.update.fields.autosaveVersion.integerValue).toBe('2');
      expect(write.update.fields.answers.mapValue.fields['q-101'].stringValue).toBe('A');
    });

    it('rejects autosave if exam is already submitted with 409', async () => {
      mockFirestoreDocs['exam_attempts/attempt-submitted'] = {
        id: { stringValue: 'attempt-submitted' },
        userId: { stringValue: 'student-exam-uid-1' },
        status: { stringValue: 'submitted' },
      };

      const app = setupApp();
      const res = await app.request('/api/exams/attempt-submitted/autosave', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ answers: { 'q-1': 'A' } }),
      }, mockEnv);

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('EXAM_ALREADY_COMPLETED');
    });

    it('rejects cross-user autosave attempt with 403', async () => {
      mockFirestoreDocs['exam_attempts/attempt-other'] = {
        id: { stringValue: 'attempt-other' },
        userId: { stringValue: 'different-user-uid' },
        status: { stringValue: 'in_progress' },
      };

      const app = setupApp();
      const res = await app.request('/api/exams/attempt-other/autosave', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ answers: { 'q-1': 'A' } }),
      }, mockEnv);

      expect(res.status).toBe(403);
    });
  });

  describe('3. Exam Submission (/api/exams/:attemptId/submit)', () => {
    it('scores exam atomically on server against frozen snapshot and awards score', async () => {
      const now = Date.now();
      mockFirestoreDocs['exam_attempts/attempt-submit-1'] = {
        id: { stringValue: 'attempt-submit-1' },
        userId: { stringValue: 'student-exam-uid-1' },
        mockExamId: { stringValue: 'mock-fa1-01' },
        status: { stringValue: 'in_progress' },
        deadlineAt: { stringValue: new Date(now + 10 * 60 * 1000).toISOString() },
        passPercentage: { integerValue: '50' },
        answers: { mapValue: { fields: {} } },
      };

      mockFirestoreDocs['exam_snapshots/attempt-submit-1'] = {
        questions: {
          arrayValue: {
            values: [
              {
                mapValue: {
                  fields: {
                    id: { stringValue: 'q-1' },
                    options: {
                      arrayValue: {
                        values: [
                          { mapValue: { fields: { id: { stringValue: 'A' }, text: { stringValue: 'Opt A' } } } },
                          { mapValue: { fields: { id: { stringValue: 'B' }, text: { stringValue: 'Opt B' } } } },
                        ],
                      },
                    },
                    marks: { integerValue: '2' },
                    correctOptionId: { stringValue: 'A' },
                    explanation: { stringValue: 'Exp 1' },
                  },
                },
              },
              {
                mapValue: {
                  fields: {
                    id: { stringValue: 'q-2' },
                    options: {
                      arrayValue: {
                        values: [
                          { mapValue: { fields: { id: { stringValue: 'B' }, text: { stringValue: 'Opt B' } } } },
                          { mapValue: { fields: { id: { stringValue: 'C' }, text: { stringValue: 'Opt C' } } } },
                        ],
                      },
                    },
                    marks: { integerValue: '2' },
                    correctOptionId: { stringValue: 'C' },
                    explanation: { stringValue: 'Exp 2' },
                  },
                },
              },
            ],
          },
        },
      };

      const app = setupApp();
      const res = await app.request('/api/exams/attempt-submit-1/submit', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          answers: { 'q-1': 'A', 'q-2': 'B' }, // 1 correct (A), 1 incorrect (B vs C)
        }),
      }, mockEnv);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.status).toBe('submitted');
      expect(body.isLate).toBe(false);
      expect(body.totalMarks).toBe(4);
      expect(body.obtainedMarks).toBe(2);
      expect(body.percentage).toBe(50);
      expect(body.isPassed).toBe(true);

      // Verify atomic write: attempt update + user_stats update
      expect(mockCommits.length).toBe(1);
      const writes = mockCommits[0].writes;
      expect(writes.length).toBe(2);
      expect(writes[0].update.fields.status.stringValue).toBe('submitted');
      expect(writes[1].update.fields.totalPoints.integerValue).toBe('10'); // 10 points for unique mock exam
    });

    it('validates submitted answers against frozen snapshot, ignores invalid questions/options, and preserves valid autosaved answers', async () => {
      const now = Date.now();
      mockFirestoreDocs['exam_attempts/attempt-validate-submit'] = {
        id: { stringValue: 'attempt-validate-submit' },
        userId: { stringValue: 'student-exam-uid-1' },
        mockExamId: { stringValue: 'mock-fa1-01' },
        status: { stringValue: 'in_progress' },
        deadlineAt: { stringValue: new Date(now + 10 * 60 * 1000).toISOString() },
        passPercentage: { integerValue: '50' },
        answers: {
          mapValue: {
            fields: {
              'q-1': { stringValue: 'A' }, // Valid previously autosaved answer (correct)
              'stale-q': { stringValue: 'A' }, // Not in frozen snapshot -> must be stripped
            },
          },
        },
        markedForReview: { arrayValue: { values: [] } },
      };

      mockFirestoreDocs['exam_snapshots/attempt-validate-submit'] = {
        questions: {
          arrayValue: {
            values: [
              {
                mapValue: {
                  fields: {
                    id: { stringValue: 'q-1' },
                    options: {
                      arrayValue: {
                        values: [
                          { mapValue: { fields: { id: { stringValue: 'A' }, text: { stringValue: 'Opt A' } } } },
                          { mapValue: { fields: { id: { stringValue: 'B' }, text: { stringValue: 'Opt B' } } } },
                        ],
                      },
                    },
                    marks: { integerValue: '2' },
                    correctOptionId: { stringValue: 'A' },
                  },
                },
              },
              {
                mapValue: {
                  fields: {
                    id: { stringValue: 'q-2' },
                    options: {
                      arrayValue: {
                        values: [
                          { mapValue: { fields: { id: { stringValue: 'C' }, text: { stringValue: 'Opt C' } } } },
                          { mapValue: { fields: { id: { stringValue: 'D' }, text: { stringValue: 'Opt D' } } } },
                        ],
                      },
                    },
                    marks: { integerValue: '2' },
                    correctOptionId: { stringValue: 'D' },
                  },
                },
              },
            ],
          },
        },
      };

      const app = setupApp();
      const res = await app.request('/api/exams/attempt-validate-submit/submit', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          answers: {
            'q-1': 'INVALID_OPTION', // Invalid option for q-1 -> must NOT overwrite valid autosaved 'A'
            'q-2': 'd',               // Valid lowercase option in snapshot -> normalized to 'D' (correct)
            'non-existent-q': 'A',    // Question not in snapshot -> must NOT be stored
          },
          markedForReview: ['q-2', 'non-existent-q'],
        }),
      }, mockEnv);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.obtainedMarks).toBe(4);
      expect(body.totalMarks).toBe(4);
      expect(body.percentage).toBe(100);

      const persistedAttemptFields = mockCommits[0].writes[0].update.fields;
      const savedAnswers = persistedAttemptFields.answers.mapValue.fields;
      expect(savedAnswers['q-1'].stringValue).toBe('A'); // Valid autosaved answer preserved!
      expect(savedAnswers['q-2'].stringValue).toBe('D');
      expect(savedAnswers['non-existent-q']).toBeUndefined();
      expect(savedAnswers['stale-q']).toBeUndefined();

      const savedMarked = persistedAttemptFields.markedForReview.arrayValue.values.map((v: any) => v.stringValue);
      expect(savedMarked).toEqual(['q-2']);
    });

    it('marks submission as isLate: true when received within 60s grace period', async () => {
      const now = Date.now();
      mockFirestoreDocs['exam_attempts/attempt-late-1'] = {
        id: { stringValue: 'attempt-late-1' },
        userId: { stringValue: 'student-exam-uid-1' },
        mockExamId: { stringValue: 'mock-fa1-01' },
        status: { stringValue: 'in_progress' },
        // Deadline was 20 seconds ago (well within 60s grace period)
        deadlineAt: { stringValue: new Date(now - 20 * 1000).toISOString() },
        passPercentage: { integerValue: '50' },
        answers: { mapValue: { fields: {} } },
      };

      mockFirestoreDocs['exam_snapshots/attempt-late-1'] = {
        questions: {
          arrayValue: {
            values: [
              {
                mapValue: {
                  fields: {
                    id: { stringValue: 'q-1' },
                    options: {
                      arrayValue: {
                        values: [
                          { mapValue: { fields: { id: { stringValue: 'A' }, text: { stringValue: 'Opt A' } } } },
                          { mapValue: { fields: { id: { stringValue: 'B' }, text: { stringValue: 'Opt B' } } } },
                        ],
                      },
                    },
                    marks: { integerValue: '2' },
                    correctOptionId: { stringValue: 'A' },
                  },
                },
              },
            ],
          },
        },
      };

      const app = setupApp();
      const res = await app.request('/api/exams/attempt-late-1/submit', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ answers: { 'q-1': 'A' } }),
      }, mockEnv);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('submitted');
      expect(body.isLate).toBe(true);
    });

    it('marks submission as timed_out when received beyond 60s grace period', async () => {
      const now = Date.now();
      mockFirestoreDocs['exam_attempts/attempt-overdue'] = {
        id: { stringValue: 'attempt-overdue' },
        userId: { stringValue: 'student-exam-uid-1' },
        mockExamId: { stringValue: 'mock-fa1-01' },
        status: { stringValue: 'in_progress' },
        // Deadline was 120 seconds ago (beyond 60s grace period)
        deadlineAt: { stringValue: new Date(now - 120 * 1000).toISOString() },
        passPercentage: { integerValue: '50' },
        answers: { mapValue: { fields: {} } },
      };

      mockFirestoreDocs['exam_snapshots/attempt-overdue'] = {
        questions: { arrayValue: { values: [] } },
      };

      const app = setupApp();
      const res = await app.request('/api/exams/attempt-overdue/submit', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ answers: {} }),
      }, mockEnv);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('timed_out');
    });

    it('idempotently returns previous score on duplicate submission replay', async () => {
      mockFirestoreDocs['exam_attempts/attempt-already-done'] = {
        id: { stringValue: 'attempt-already-done' },
        userId: { stringValue: 'student-exam-uid-1' },
        status: { stringValue: 'submitted' },
        obtainedMarks: { integerValue: '48' },
        totalMarks: { integerValue: '50' },
        percentage: { integerValue: '96' },
        isPassed: { booleanValue: true },
        submittedAt: { stringValue: '2026-11-25T12:00:00Z' },
      };

      const app = setupApp();
      const res = await app.request('/api/exams/attempt-already-done/submit', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ answers: {} }),
      }, mockEnv);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.alreadySubmitted).toBe(true);
      expect(body.percentage).toBe(96);
      expect(mockCommits.length).toBe(0); // No extra commit or duplicate score
      expect(rollbackCalls.length).toBe(1);
    });
  });

  describe('4. Exam Result & Review (/api/exams/:attemptId/result)', () => {
    it('returns verified results and review questions with explanations after submission', async () => {
      mockFirestoreDocs['exam_attempts/attempt-review-1'] = {
        id: { stringValue: 'attempt-review-1' },
        userId: { stringValue: 'student-exam-uid-1' },
        status: { stringValue: 'submitted' },
        percentage: { integerValue: '80' },
      };

      mockFirestoreDocs['exam_snapshots/attempt-review-1'] = {
        questions: {
          arrayValue: {
            values: [
              {
                mapValue: {
                  fields: {
                    id: { stringValue: 'q-1' },
                    correctOptionId: { stringValue: 'B' },
                    explanation: { stringValue: 'Full explanation here.' },
                  },
                },
              },
            ],
          },
        },
      };

      const app = setupApp();
      const res = await app.request('/api/exams/attempt-review-1/result', {
        headers: { Authorization: 'Bearer student.jwt.token' },
      }, mockEnv);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.reviewQuestions.length).toBe(1);
      expect(body.reviewQuestions[0].correctOptionId).toBe('B');
      expect(body.reviewQuestions[0].explanation).toBe('Full explanation here.');
    });

    it('rejects review request before exam submission with 400', async () => {
      mockFirestoreDocs['exam_attempts/attempt-still-active'] = {
        id: { stringValue: 'attempt-still-active' },
        userId: { stringValue: 'student-exam-uid-1' },
        status: { stringValue: 'in_progress' },
      };

      const app = setupApp();
      const res = await app.request('/api/exams/attempt-still-active/result', {
        headers: { Authorization: 'Bearer student.jwt.token' },
      }, mockEnv);

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.code).toBe('EXAM_NOT_COMPLETED');
    });
  });

  describe('5. GET-Triggered Exam Timeout Consistency (GET /api/exams/:attemptId)', () => {
    it('atomically updates attempt, active-session lock, and user statistics on GET timeout', async () => {
      const now = Date.now();
      const attemptId = 'attempt-get-timeout-1';
      mockFirestoreDocs[`exam_attempts/${attemptId}`] = {
        id: { stringValue: attemptId },
        userId: { stringValue: 'student-exam-uid-1' },
        mockExamId: { stringValue: 'mock-fa1-01' },
        status: { stringValue: 'in_progress' },
        deadlineAt: { stringValue: new Date(now - 120 * 1000).toISOString() },
        passPercentage: { integerValue: '50' },
        answers: {
          mapValue: {
            fields: {
              'q-1': { stringValue: 'A' },
              'non-existent-q': { stringValue: 'B' },
            },
          },
        },
      };

      mockFirestoreDocs['exam_active_sessions/active_student-exam-uid-1_mock-fa1-01'] = {
        attemptId: { stringValue: attemptId },
        userId: { stringValue: 'student-exam-uid-1' },
        mockExamId: { stringValue: 'mock-fa1-01' },
        status: { stringValue: 'in_progress' },
      };

      mockFirestoreDocs[`exam_snapshots/${attemptId}`] = {
        questions: {
          arrayValue: {
            values: [
              {
                mapValue: {
                  fields: {
                    id: { stringValue: 'q-1' },
                    options: {
                      arrayValue: {
                        values: [
                          { mapValue: { fields: { id: { stringValue: 'A' }, text: { stringValue: 'Opt A' } } } },
                          { mapValue: { fields: { id: { stringValue: 'B' }, text: { stringValue: 'Opt B' } } } },
                        ],
                      },
                    },
                    marks: { integerValue: '2' },
                    correctOptionId: { stringValue: 'A' },
                  },
                },
              },
              {
                mapValue: {
                  fields: {
                    id: { stringValue: 'q-2' },
                    options: {
                      arrayValue: {
                        values: [
                          { mapValue: { fields: { id: { stringValue: 'C' }, text: { stringValue: 'Opt C' } } } },
                          { mapValue: { fields: { id: { stringValue: 'D' }, text: { stringValue: 'Opt D' } } } },
                        ],
                      },
                    },
                    marks: { integerValue: '2' },
                    correctOptionId: { stringValue: 'D' },
                  },
                },
              },
            ],
          },
        },
      };

      const app = setupApp();
      const res = await app.request(`/api/exams/${attemptId}`, {
        headers: { Authorization: 'Bearer student.jwt.token' },
      }, mockEnv);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.attempt.status).toBe('timed_out');
      expect(body.attempt.obtainedMarks).toBe(2);
      expect(body.attempt.totalMarks).toBe(4);
      expect(body.attempt.percentage).toBe(50);
      expect(body.attempt.isPassed).toBe(true);
      expect(body.attempt.answers).toEqual({ 'q-1': 'A' });
      expect(body.message).toContain('timed_out');

      // Verify single atomic transaction updated attempt, user_stats, and session lock
      expect(mockCommits.length).toBe(1);
      const writes = mockCommits[0].writes;
      expect(writes.length).toBe(3);
      expect(writes.some((w: any) => w.update.name.includes(`exam_attempts/${attemptId}`))).toBe(true);
      expect(writes.some((w: any) => w.update.name.includes('user_stats/student-exam-uid-1'))).toBe(true);
      expect(
        writes.some((w: any) => w.update.name.includes('exam_active_sessions/active_student-exam-uid-1_mock-fa1-01'))
      ).toBe(true);

      // Verify persisted lock and user_stats
      expect(mockFirestoreDocs['exam_active_sessions/active_student-exam-uid-1_mock-fa1-01'].status.stringValue).toBe(
        'timed_out'
      );
      expect(mockFirestoreDocs['user_stats/student-exam-uid-1'].mockExamsAttempted.integerValue).toBe('1');
      expect(mockFirestoreDocs['user_stats/student-exam-uid-1'].totalPoints.integerValue).toBe('10');

      // Repeated GET requests must not duplicate statistics or perform extra commits
      const repeatRes = await app.request(`/api/exams/${attemptId}`, {
        headers: { Authorization: 'Bearer student.jwt.token' },
      }, mockEnv);
      expect(repeatRes.status).toBe(200);
      const repeatBody = await repeatRes.json();
      expect(repeatBody.attempt.status).toBe('timed_out');
      expect(repeatBody.questions.length).toBe(2);
      expect(repeatBody.questions[0].correctOptionId).toBeUndefined();
      expect(mockCommits.length).toBe(1);
      expect(mockFirestoreDocs['user_stats/student-exam-uid-1'].mockExamsAttempted.integerValue).toBe('1');
      expect(mockFirestoreDocs['user_stats/student-exam-uid-1'].totalPoints.integerValue).toBe('10');
    });

    it('handles concurrent GET timeout requests safely without duplicating user statistics', async () => {
      const now = Date.now();
      const attemptId = 'attempt-get-concurrent-1';
      mockFirestoreDocs[`exam_attempts/${attemptId}`] = {
        id: { stringValue: attemptId },
        userId: { stringValue: 'student-exam-uid-1' },
        mockExamId: { stringValue: 'mock-fa1-01' },
        status: { stringValue: 'in_progress' },
        deadlineAt: { stringValue: new Date(now - 120 * 1000).toISOString() },
        passPercentage: { integerValue: '50' },
        answers: {
          mapValue: {
            fields: {
              'q-1': { stringValue: 'A' },
            },
          },
        },
      };

      mockFirestoreDocs['exam_active_sessions/active_student-exam-uid-1_mock-fa1-01'] = {
        attemptId: { stringValue: attemptId },
        userId: { stringValue: 'student-exam-uid-1' },
        mockExamId: { stringValue: 'mock-fa1-01' },
        status: { stringValue: 'in_progress' },
      };

      mockFirestoreDocs[`exam_snapshots/${attemptId}`] = {
        questions: {
          arrayValue: {
            values: [
              {
                mapValue: {
                  fields: {
                    id: { stringValue: 'q-1' },
                    options: {
                      arrayValue: {
                        values: [{ mapValue: { fields: { id: { stringValue: 'A' }, text: { stringValue: 'Opt A' } } } }],
                      },
                    },
                    marks: { integerValue: '2' },
                    correctOptionId: { stringValue: 'A' },
                  },
                },
              },
            ],
          },
        },
      };

      const app = setupApp();
      const reqGet = () =>
        app.request(`/api/exams/${attemptId}`, {
          headers: { Authorization: 'Bearer student.jwt.token' },
        }, mockEnv);

      const [res1, res2] = await Promise.all([reqGet(), reqGet()]);
      expect(res1.status).toBe(200);
      expect(res2.status).toBe(200);

      const body1 = await res1.json();
      const body2 = await res2.json();
      expect(body1.attempt.status).toBe('timed_out');
      expect(body2.attempt.status).toBe('timed_out');
      expect(body1.attempt.obtainedMarks).toBe(2);
      expect(body2.attempt.obtainedMarks).toBe(2);

      // Strictly ONE commit succeeded; stats updated exactly once
      expect(mockCommits.length).toBe(1);
      expect(mockFirestoreDocs['user_stats/student-exam-uid-1'].mockExamsAttempted.integerValue).toBe('1');
      expect(mockFirestoreDocs['user_stats/student-exam-uid-1'].totalPoints.integerValue).toBe('10');
      expect(mockFirestoreDocs['exam_active_sessions/active_student-exam-uid-1_mock-fa1-01'].status.stringValue).toBe(
        'timed_out'
      );
    });

    it('handles missing or already-updated session locks safely on GET timeout', async () => {
      const now = Date.now();
      const attemptNoLock = 'attempt-get-no-lock';
      mockFirestoreDocs[`exam_attempts/${attemptNoLock}`] = {
        id: { stringValue: attemptNoLock },
        userId: { stringValue: 'student-exam-uid-1' },
        mockExamId: { stringValue: 'mock-fa1-01' },
        status: { stringValue: 'in_progress' },
        deadlineAt: { stringValue: new Date(now - 120 * 1000).toISOString() },
        passPercentage: { integerValue: '50' },
        answers: { mapValue: { fields: {} } },
      };
      mockFirestoreDocs[`exam_snapshots/${attemptNoLock}`] = {
        questions: { arrayValue: { values: [] } },
      };

      const app = setupApp();
      const resNoLock = await app.request(`/api/exams/${attemptNoLock}`, {
        headers: { Authorization: 'Bearer student.jwt.token' },
      }, mockEnv);

      expect(resNoLock.status).toBe(200);
      expect(mockCommits.length).toBe(1);
      expect(mockCommits[0].writes.length).toBe(2); // Attempt + user_stats only (no lock doc touched)
      expect(mockFirestoreDocs['exam_active_sessions/active_student-exam-uid-1_mock-fa1-01']).toBeUndefined();

      // Case B: Existing lock belongs to a DIFFERENT newer attempt -> must NOT be overwritten
      const attemptOtherLock = 'attempt-get-stale-lock';
      mockFirestoreDocs[`exam_attempts/${attemptOtherLock}`] = {
        id: { stringValue: attemptOtherLock },
        userId: { stringValue: 'student-exam-uid-1' },
        mockExamId: { stringValue: 'mock-fa1-01' },
        status: { stringValue: 'in_progress' },
        deadlineAt: { stringValue: new Date(now - 120 * 1000).toISOString() },
        passPercentage: { integerValue: '50' },
        answers: { mapValue: { fields: {} } },
      };
      mockFirestoreDocs[`exam_snapshots/${attemptOtherLock}`] = {
        questions: { arrayValue: { values: [] } },
      };
      mockFirestoreDocs['exam_active_sessions/active_student-exam-uid-1_mock-fa1-01'] = {
        attemptId: { stringValue: 'attempt-newer-active' },
        userId: { stringValue: 'student-exam-uid-1' },
        mockExamId: { stringValue: 'mock-fa1-01' },
        status: { stringValue: 'in_progress' },
      };

      const resOtherLock = await app.request(`/api/exams/${attemptOtherLock}`, {
        headers: { Authorization: 'Bearer student.jwt.token' },
      }, mockEnv);

      expect(resOtherLock.status).toBe(200);
      expect(mockCommits.length).toBe(2);
      expect(mockCommits[1].writes.length).toBe(2);
      expect(mockFirestoreDocs['exam_active_sessions/active_student-exam-uid-1_mock-fa1-01'].attemptId.stringValue).toBe(
        'attempt-newer-active'
      );
      expect(mockFirestoreDocs['exam_active_sessions/active_student-exam-uid-1_mock-fa1-01'].status.stringValue).toBe(
        'in_progress'
      );
    });
  });
});
