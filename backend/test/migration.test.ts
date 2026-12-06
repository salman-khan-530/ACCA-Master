import { describe, it, expect, vi, beforeEach } from 'vitest';
import { executeMigration } from '../src/scripts/migrate-data';
import { FirestoreService } from '../src/services/firestore';
import { Env } from '../src/types/env';

describe('Subphase 3.8: Historical Data Migration Tool', () => {
  const mockEnv: Env = {
    ENVIRONMENT: 'test',
    FIREBASE_PROJECT_ID: 'acca-master',
    CORS_ORIGINS: 'http://localhost:5173',
  };

  let mockFirestoreDocs: Record<string, any> = {};
  let mockCommits: any[] = [];
  let mockQueries: Record<string, any[]> = {};

  beforeEach(() => {
    mockFirestoreDocs = {};
    mockCommits = [];
    mockQueries = {};
    vi.restoreAllMocks();

    vi.spyOn(FirestoreService.prototype, 'getAccessToken').mockResolvedValue('mock-oauth-token');

    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const urlStr = url.toString();

      if (urlStr.endsWith(':commit')) {
        const body = JSON.parse((init?.body as string) || '{}');
        mockCommits.push(body);
        return new Response(JSON.stringify({ writeResults: [{ updateTime: '2026-11-25T16:00:00Z' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (urlStr.endsWith(':runQuery')) {
        const body = JSON.parse((init?.body as string) || '{}');
        const colId = body.structuredQuery?.from?.[0]?.collectionId;
        const results = mockQueries[colId] || [];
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
              updateTime: '2026-11-25T16:00:00Z',
              createTime: '2026-11-25T16:00:00Z',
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

  it('runs in dry-run mode by default without executing any commits', async () => {
    mockQueries['questions'] = [
      {
        document: {
          name: 'projects/acca-master/databases/(default)/documents/questions/q-1',
          fields: {
            id: { stringValue: 'q-1' },
            text: { stringValue: 'Question 1' },
            correctOptionId: { stringValue: 'B' },
            explanation: { stringValue: 'Explanation B' },
          },
        },
      },
    ];

    mockQueries['users'] = [];

    const report = await executeMigration(mockEnv, { dryRun: true });

    expect(report.dryRun).toBe(true);
    expect(report.questionsChecked).toBe(1);
    expect(report.answersMigrated).toBe(1);
    expect(mockCommits.length).toBe(0); // Zero writes in dry-run!
  });

  it('migrates embedded answer keys to question_answers when dryRun is false', async () => {
    mockQueries['questions'] = [
      {
        document: {
          name: 'projects/acca-master/databases/(default)/documents/questions/q-1',
          fields: {
            id: { stringValue: 'q-1' },
            text: { stringValue: 'Question 1' },
            correctOptionId: { stringValue: 'C' },
            explanation: { stringValue: 'Explanation C' },
          },
        },
      },
    ];

    mockQueries['users'] = [];

    const report = await executeMigration(mockEnv, { dryRun: false });

    expect(report.dryRun).toBe(false);
    expect(report.answersMigrated).toBe(1);
    expect(mockCommits.length).toBe(1);

    const write = mockCommits[0].writes[0];
    expect(write.update.name).toContain('question_answers/q-1');
    expect(write.update.fields.correctOptionId.stringValue).toBe('C');
    expect(write.update.fields.explanation.stringValue).toBe('Explanation C');
  });

  it('detects conflicts when existing question_answers differs and preserves existing', async () => {
    mockQueries['questions'] = [
      {
        document: {
          name: 'projects/acca-master/databases/(default)/documents/questions/q-1',
          fields: {
            id: { stringValue: 'q-1' },
            correctOptionId: { stringValue: 'A' }, // Embedded says A
          },
        },
      },
    ];

    // Already present in question_answers says B
    mockFirestoreDocs['question_answers/q-1'] = {
      questionId: { stringValue: 'q-1' },
      correctOptionId: { stringValue: 'B' },
    };

    mockQueries['users'] = [];

    const report = await executeMigration(mockEnv, { dryRun: true });

    expect(report.conflictsDetected).toBe(1);
    expect(report.errors[0]).toContain('Conflict on question "q-1"');
    expect(report.answersMigrated).toBe(0);
  });

  it('materializes initial user_stats from historical practice and exam attempts', async () => {
    mockQueries['questions'] = [];
    mockQueries['users'] = [
      {
        document: {
          name: 'projects/acca-master/databases/(default)/documents/users/student-1',
          fields: { uid: { stringValue: 'student-1' } },
        },
      },
    ];

    mockQueries['question_attempts'] = [
      {
        document: {
          name: 'projects/acca-master/databases/(default)/documents/question_attempts/qa-1',
          fields: {
            questionId: { stringValue: 'q-1' },
            isCorrect: { booleanValue: true },
          },
        },
      },
      {
        document: {
          name: 'projects/acca-master/databases/(default)/documents/question_attempts/qa-2',
          fields: {
            questionId: { stringValue: 'q-2' },
            isCorrect: { booleanValue: false },
          },
        },
      },
    ];

    mockQueries['exam_attempts'] = [
      {
        document: {
          name: 'projects/acca-master/databases/(default)/documents/exam_attempts/ea-1',
          fields: {
            mockExamId: { stringValue: 'mock-1' },
            status: { stringValue: 'submitted' },
            percentage: { integerValue: '80' },
          },
        },
      },
    ];

    const report = await executeMigration(mockEnv, { dryRun: false });

    expect(report.userStatsMigrated).toBe(1);
    expect(mockCommits.length).toBe(1);

    const statsWrite = mockCommits[0].writes[0];
    expect(statsWrite.update.name).toContain('user_stats/student-1');
    // 2 unique practice questions (10 pts) + 1 unique mock exam (10 pts) = 20 total points
    expect(statsWrite.update.fields.totalPoints.integerValue).toBe('20');
    expect(statsWrite.update.fields.practiceQuestionsAttempted.integerValue).toBe('2');
    expect(statsWrite.update.fields.practiceQuestionsCorrect.integerValue).toBe('1');
    expect(statsWrite.update.fields.mockExamsAttempted.integerValue).toBe('1');
    expect(statsWrite.update.fields.averageExamScore.integerValue).toBe('80');
  });
});
