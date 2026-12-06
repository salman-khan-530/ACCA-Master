import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { leaderboardRouter } from '../src/routes/leaderboard';
import { FirestoreService } from '../src/services/firestore';
import { Env, Variables } from '../src/types/env';

describe('Subphase 3.7: Verified Leaderboard & Student Statistics', () => {
  const mockEnv: Env = {
    ENVIRONMENT: 'test',
    FIREBASE_PROJECT_ID: 'acca-master',
    CORS_ORIGINS: 'http://localhost:5173',
  };

  let mockFirestoreDocs: Record<string, any> = {};
  let mockQueryResults: any[] = [];

  beforeEach(() => {
    mockFirestoreDocs = {};
    mockQueryResults = [];
    vi.restoreAllMocks();

    vi.spyOn(FirestoreService.prototype, 'getAccessToken').mockResolvedValue('mock-oauth-token');

    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const urlStr = url.toString();

      // runQuery endpoint
      if (urlStr.endsWith(':runQuery')) {
        return new Response(JSON.stringify(mockQueryResults), {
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

  const setupApp = () => {
    const app = new Hono<{ Bindings: Env; Variables: Variables }>();
    app.route('/api/leaderboard', leaderboardRouter);
    return app;
  };

  it('returns correctly ranked public leaderboard with deterministic tie-breaking', async () => {
    // 3 users in user_stats
    mockQueryResults = [
      {
        document: {
          name: 'projects/acca-master/databases/(default)/documents/user_stats/user-1',
          fields: {
            uid: { stringValue: 'user-1' },
            totalPoints: { integerValue: '150' },
            practiceQuestionsAttempted: { integerValue: '20' },
            mockExamsAttempted: { integerValue: '3' },
            averageExamScore: { integerValue: '85' },
          },
        },
      },
      {
        document: {
          name: 'projects/acca-master/databases/(default)/documents/user_stats/user-2',
          fields: {
            uid: { stringValue: 'user-2' },
            totalPoints: { integerValue: '150' }, // Tied on total points with user-1
            practiceQuestionsAttempted: { integerValue: '20' },
            mockExamsAttempted: { integerValue: '3' },
            averageExamScore: { integerValue: '92' }, // Higher average exam score breaks tie!
          },
        },
      },
      {
        document: {
          name: 'projects/acca-master/databases/(default)/documents/user_stats/user-3',
          fields: {
            uid: { stringValue: 'user-3' },
            totalPoints: { integerValue: '90' },
            practiceQuestionsAttempted: { integerValue: '10' },
            mockExamsAttempted: { integerValue: '1' },
            averageExamScore: { integerValue: '70' },
          },
        },
      },
    ];

    // User profiles in users collection
    mockFirestoreDocs['users/user-1'] = {
      uid: { stringValue: 'user-1' },
      email: { stringValue: 'user1@secret-email.com' },
      displayName: { stringValue: 'Scholar Alpha' },
      status: { stringValue: 'active' },
      leaderboardOptIn: { booleanValue: true },
    };

    mockFirestoreDocs['users/user-2'] = {
      uid: { stringValue: 'user-2' },
      email: { stringValue: 'user2@secret-email.com' },
      displayName: { stringValue: 'Scholar Beta' },
      status: { stringValue: 'active' },
      leaderboardOptIn: { booleanValue: true },
    };

    mockFirestoreDocs['users/user-3'] = {
      uid: { stringValue: 'user-3' },
      email: { stringValue: 'user3@secret-email.com' },
      displayName: { stringValue: 'Scholar Gamma' },
      status: { stringValue: 'active' },
      leaderboardOptIn: { booleanValue: true },
    };

    const app = setupApp();
    const res = await app.request('/api/leaderboard', {}, mockEnv);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.leaderboard.length).toBe(3);

    // Rank 1: user-2 (92% avg vs 85% avg on tie-break)
    expect(body.leaderboard[0].rank).toBe(1);
    expect(body.leaderboard[0].userId).toBe('user-2');
    expect(body.leaderboard[0].displayName).toBe('Scholar Beta');
    expect(body.leaderboard[0].totalPoints).toBe(150);

    // Rank 2: user-1
    expect(body.leaderboard[1].rank).toBe(2);
    expect(body.leaderboard[1].userId).toBe('user-1');
    expect(body.leaderboard[1].displayName).toBe('Scholar Alpha');

    // Rank 3: user-3
    expect(body.leaderboard[2].rank).toBe(3);
    expect(body.leaderboard[2].userId).toBe('user-3');

    // Strict privacy verification: NO emails exposed
    body.leaderboard.forEach((entry: any) => {
      expect(entry.email).toBeUndefined();
      expect(entry.password).toBeUndefined();
      expect(entry.selectedPapers).toBeUndefined();
    });
  });

  it('respects privacy opt-out and excludes users with leaderboardOptIn: false', async () => {
    mockQueryResults = [
      {
        document: {
          name: 'projects/acca-master/databases/(default)/documents/user_stats/private-user',
          fields: {
            uid: { stringValue: 'private-user' },
            totalPoints: { integerValue: '500' },
          },
        },
      },
    ];

    mockFirestoreDocs['users/private-user'] = {
      uid: { stringValue: 'private-user' },
      displayName: { stringValue: 'Private Scholar' },
      status: { stringValue: 'active' },
      leaderboardOptIn: { booleanValue: false }, // Opted OUT
    };

    const app = setupApp();
    const res = await app.request('/api/leaderboard', {}, mockEnv);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.leaderboard.length).toBe(0); // Excluded!
  });

  it('excludes deactivated users (status: inactive)', async () => {
    mockQueryResults = [
      {
        document: {
          name: 'projects/acca-master/databases/(default)/documents/user_stats/inactive-user',
          fields: {
            uid: { stringValue: 'inactive-user' },
            totalPoints: { integerValue: '200' },
          },
        },
      },
    ];

    mockFirestoreDocs['users/inactive-user'] = {
      uid: { stringValue: 'inactive-user' },
      displayName: { stringValue: 'Banned User' },
      status: { stringValue: 'inactive' }, // Deactivated
      leaderboardOptIn: { booleanValue: true },
    };

    const app = setupApp();
    const res = await app.request('/api/leaderboard', {}, mockEnv);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.leaderboard.length).toBe(0);
  });
});
