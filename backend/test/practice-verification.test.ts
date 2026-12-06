import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { practiceRouter } from '../src/routes/practice';
import { FirestoreService } from '../src/services/firestore';
import { _resetMemoryRateLimits } from '../src/middleware/rateLimit';
import { Env, Variables } from '../src/types/env';

vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => vi.fn()),
  jwtVerify: vi.fn(async (token: string) => {
    if (token === 'student.jwt.token') {
      return {
        payload: { sub: 'student-uid-100', email: 'student100@accamaster.com' },
        protectedHeader: { kid: 'key-1' },
      };
    }
    if (token === 'student2.jwt.token') {
      return {
        payload: { sub: 'student-uid-200', email: 'student200@accamaster.com' },
        protectedHeader: { kid: 'key-1' },
      };
    }
    throw new Error('Invalid token');
  }),
}));

describe('Subphase 3.3: Server-Verified Practice Questions & Rate Limiting', () => {
  const mockEnv: Env = {
    ENVIRONMENT: 'test',
    FIREBASE_PROJECT_ID: 'acca-master',
    CORS_ORIGINS: 'http://localhost:5173',
  };

  let mockFirestoreDocs: Record<string, any> = {};
  let mockCommits: any[] = [];
  let rollbackCalls: string[] = [];
  let beginTxCount = 0;

  beforeEach(() => {
    mockFirestoreDocs = {};
    mockCommits = [];
    rollbackCalls = [];
    beginTxCount = 0;
    _resetMemoryRateLimits();
    vi.restoreAllMocks();

    vi.spyOn(FirestoreService.prototype, 'getAccessToken').mockResolvedValue('mock-oauth-token');

    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const urlStr = url.toString();

      // Begin transaction
      if (urlStr.endsWith(':beginTransaction')) {
        beginTxCount++;
        return new Response(JSON.stringify({ transaction: `tx-${beginTxCount}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Rollback
      if (urlStr.endsWith(':rollback')) {
        const body = JSON.parse((init?.body as string) || '{}');
        rollbackCalls.push(body.transaction);
        return new Response('{}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Commit
      if (urlStr.endsWith(':commit')) {
        const body = JSON.parse((init?.body as string) || '{}');
        mockCommits.push(body);
        return new Response(JSON.stringify({ writeResults: [{ updateTime: '2026-11-25T12:00:00Z' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Document GET (transactional or standard)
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
    app.route('/api/practice', practiceRouter);
    return app;
  };

  it('rejects unauthenticated request with 401', async () => {
    const app = setupApp();
    const res = await app.request('/api/practice/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questionId: 'q1', selectedOptionId: 'A' }),
    }, mockEnv);

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.code).toBe('UNAUTHORIZED');
  });

  it('verifies a correct answer, returns explanation, and commits atomic attempt + points', async () => {
    // Setup question
    mockFirestoreDocs['questions/fa1-q-01'] = {
      id: { stringValue: 'fa1-q-01' },
      text: { stringValue: 'What is the accounting equation?' },
      options: {
        arrayValue: {
          values: [
            { mapValue: { fields: { id: { stringValue: 'A' }, text: { stringValue: 'Assets = Liabilities + Equity' } } } },
            { mapValue: { fields: { id: { stringValue: 'B' }, text: { stringValue: 'Assets = Equity - Liabilities' } } } },
          ],
        },
      },
      paperId: { stringValue: 'fa1' },
      topicId: { stringValue: 'fa1-01' },
      status: { stringValue: 'active' },
    };

    // Setup private answer
    mockFirestoreDocs['question_answers/fa1-q-01'] = {
      questionId: { stringValue: 'fa1-q-01' },
      correctOptionId: { stringValue: 'A' },
      explanation: { stringValue: 'Assets always equal total claims (Liabilities + Equity).' },
    };

    const app = setupApp();
    const res = await app.request('/api/practice/verify', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer student.jwt.token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        questionId: 'fa1-q-01',
        selectedOptionId: 'A',
        paperId: 'fa1',
        topicId: 'fa1-01',
        timeSpentSeconds: 25,
      }),
    }, mockEnv);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.isCorrect).toBe(true);
    expect(body.correctOptionId).toBe('A');
    expect(body.explanation).toBe('Assets always equal total claims (Liabilities + Equity).');
    expect(body.alreadyAttempted).toBe(false);

    // Verify atomic commit occurred
    expect(mockCommits.length).toBe(1);
    const writes = mockCommits[0].writes;
    expect(writes.length).toBe(2); // 1 question_attempts doc + 1 user_stats doc

    // Verify attempt record structure and precondition exists: false
    const attemptWrite = writes[0];
    expect(attemptWrite.update.name).toContain('question_attempts/student-uid-100_fa1-q-01');
    expect(attemptWrite.currentDocument.exists).toBe(false);
    expect(attemptWrite.update.fields.isCorrect.booleanValue).toBe(true);
    expect(attemptWrite.update.fields.selectedOptionId.stringValue).toBe('A');

    // Verify stats write awarded 5 points
    const statsWrite = writes[1];
    expect(statsWrite.update.name).toContain('user_stats/student-uid-100');
    expect(statsWrite.update.fields.totalPoints.integerValue).toBe('5');
    expect(statsWrite.update.fields.practiceQuestionsCorrect.integerValue).toBe('1');
  });

  it('verifies an incorrect answer without awarding score correctness, returns explanation', async () => {
    mockFirestoreDocs['questions/fa1-q-01'] = {
      id: { stringValue: 'fa1-q-01' },
      options: {
        arrayValue: {
          values: [
            { mapValue: { fields: { id: { stringValue: 'A' }, text: { stringValue: 'Option A' } } } },
            { mapValue: { fields: { id: { stringValue: 'B' }, text: { stringValue: 'Option B' } } } },
          ],
        },
      },
      status: { stringValue: 'active' },
    };

    mockFirestoreDocs['question_answers/fa1-q-01'] = {
      correctOptionId: { stringValue: 'A' },
      explanation: { stringValue: 'A is correct.' },
    };

    const app = setupApp();
    const res = await app.request('/api/practice/verify', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer student.jwt.token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        questionId: 'fa1-q-01',
        selectedOptionId: 'B', // Incorrect answer
      }),
    }, mockEnv);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.isCorrect).toBe(false);
    expect(body.correctOptionId).toBe('A');
    expect(body.explanation).toBe('A is correct.');

    const writes = mockCommits[0].writes;
    expect(writes[0].update.fields.isCorrect.booleanValue).toBe(false);
    expect(writes[1].update.fields.practiceQuestionsCorrect.integerValue).toBe('0');
  });

  it('rejects option ID that does not exist in question options with 400', async () => {
    mockFirestoreDocs['questions/fa1-q-01'] = {
      id: { stringValue: 'fa1-q-01' },
      options: {
        arrayValue: {
          values: [
            { mapValue: { fields: { id: { stringValue: 'A' }, text: { stringValue: 'Option A' } } } },
            { mapValue: { fields: { id: { stringValue: 'B' }, text: { stringValue: 'Option B' } } } },
          ],
        },
      },
      status: { stringValue: 'active' },
    };

    const app = setupApp();
    const res = await app.request('/api/practice/verify', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer student.jwt.token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        questionId: 'fa1-q-01',
        selectedOptionId: 'Z', // Option Z does not exist
      }),
    }, mockEnv);

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('INVALID_OPTION');
    expect(rollbackCalls.length).toBe(1);
  });

  it('returns 404 if question does not exist', async () => {
    const app = setupApp();
    const res = await app.request('/api/practice/verify', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer student.jwt.token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        questionId: 'non-existent-question',
        selectedOptionId: 'A',
      }),
    }, mockEnv);

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.code).toBe('QUESTION_NOT_FOUND');
    expect(rollbackCalls.length).toBe(1);
  });

  it('returns 400 if question is inactive or archived', async () => {
    mockFirestoreDocs['questions/inactive-q'] = {
      id: { stringValue: 'inactive-q' },
      status: { stringValue: 'inactive' },
    };

    const app = setupApp();
    const res = await app.request('/api/practice/verify', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer student.jwt.token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        questionId: 'inactive-q',
        selectedOptionId: 'A',
      }),
    }, mockEnv);

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('QUESTION_INACTIVE');
  });

  it('handles duplicate attempt gracefully and returns previous result without creating duplicate record', async () => {
    // Attempt already exists
    mockFirestoreDocs['question_attempts/student-uid-100_fa1-q-01'] = {
      id: { stringValue: 'student-uid-100_fa1-q-01' },
      userId: { stringValue: 'student-uid-100' },
      questionId: { stringValue: 'fa1-q-01' },
      selectedOptionId: { stringValue: 'A' },
      correctOptionId: { stringValue: 'A' },
      explanation: { stringValue: 'Original explanation' },
      isCorrect: { booleanValue: true },
    };

    const app = setupApp();
    const res = await app.request('/api/practice/verify', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer student.jwt.token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        questionId: 'fa1-q-01',
        selectedOptionId: 'B', // Attempting to change to B
      }),
    }, mockEnv);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.alreadyAttempted).toBe(true);
    expect(body.isCorrect).toBe(true); // Preserves original verified result
    expect(body.correctOptionId).toBe('A');
    expect(mockCommits.length).toBe(0); // No new writes committed
    expect(rollbackCalls.length).toBe(1);
  });

  it('handles concurrent duplicate requests (HTTP 409 conflict)', async () => {
    mockFirestoreDocs['questions/fa1-q-01'] = {
      id: { stringValue: 'fa1-q-01' },
      options: {
        arrayValue: {
          values: [{ mapValue: { fields: { id: { stringValue: 'A' } } } }],
        },
      },
      status: { stringValue: 'active' },
    };

    mockFirestoreDocs['question_answers/fa1-q-01'] = {
      correctOptionId: { stringValue: 'A' },
    };

    // Mock commitTransaction throwing a 409 conflict
    vi.spyOn(FirestoreService.prototype, 'commitTransaction').mockRejectedValue({
      status: 409,
      message: 'ABORTED: Document already exists',
    });

    const app = setupApp();
    const res = await app.request('/api/practice/verify', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer student.jwt.token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        questionId: 'fa1-q-01',
        selectedOptionId: 'A',
      }),
    }, mockEnv);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.alreadyAttempted).toBe(true);
  });

  it('enforces 30 requests per minute rate limit and returns 429 with Retry-After header', async () => {
    mockFirestoreDocs['questions/fa1-q-01'] = {
      id: { stringValue: 'fa1-q-01' },
      options: {
        arrayValue: {
          values: [{ mapValue: { fields: { id: { stringValue: 'A' } } } }],
        },
      },
      status: { stringValue: 'active' },
    };

    mockFirestoreDocs['question_answers/fa1-q-01'] = {
      correctOptionId: { stringValue: 'A' },
    };

    const app = setupApp();

    // Fire 30 allowed requests
    for (let i = 0; i < 30; i++) {
      // Mock existing attempt for loop to keep it fast
      mockFirestoreDocs[`question_attempts/student-uid-100_q-${i}`] = {
        isCorrect: { booleanValue: true },
      };
      const res = await app.request('/api/practice/verify', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer student.jwt.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ questionId: `q-${i}`, selectedOptionId: 'A' }),
      }, mockEnv);
      expect(res.status).toBe(200);
    }

    // 31st request must trigger 429 TOO_MANY_REQUESTS
    const limitedRes = await app.request('/api/practice/verify', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer student.jwt.token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ questionId: 'q-31', selectedOptionId: 'A' }),
    }, mockEnv);

    expect(limitedRes.status).toBe(429);
    const body = await limitedRes.json();
    expect(body.code).toBe('TOO_MANY_REQUESTS');
    expect(limitedRes.headers.get('Retry-After')).toBeTruthy();
  });
});
