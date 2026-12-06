import { Hono } from 'hono';
import { Env, Variables } from '../types/env';
import { FirestoreService } from '../services/firestore';
import {
  buildRateLimitErrorResponse,
  checkRateLimit,
  getClientRateLimitIdentifier,
} from '../middleware/rateLimit';
import { sanitizeForLogs } from '../middleware/errorHandler';

export const leaderboardRouter = new Hono<{ Bindings: Env; Variables: Variables }>();

export interface PublicLeaderboardEntry {
  rank: number;
  userId: string;
  displayName: string;
  totalPoints: number;
  practiceQuestionsAttempted: number;
  mockExamsAttempted: number;
  averageExamScore: number;
}

/**
 * GET /api/leaderboard
 * Returns authoritative, verified student leaderboard based on materialized user_stats.
 * Enforces:
 * - Rate limiting: 60 req/min per IP / UID (SEC-04)
 * - Privacy opt-out (leaderboardOptIn !== false)
 * - Sanitized public fields only (no emails or sensitive profile info)
 * - Deterministic ranking and tie-breaking:
 *   1. totalPoints descending
 *   2. averageExamScore descending
 *   3. practiceQuestionsAttempted descending
 */
leaderboardRouter.get('/', async (c) => {
  // 1. Abuse & Scrape Protection: 60 requests/minute per client IP / UID (SEC-04)
  const rateLimitKey = getClientRateLimitIdentifier(c, 'leaderboard');
  const rateLimitResult = await checkRateLimit(c, rateLimitKey, 60, 60);
  const limitRes = buildRateLimitErrorResponse(
    c,
    rateLimitResult,
    'Rate limit exceeded: Too many leaderboard requests. Please slow down.'
  );
  if (limitRes) return limitRes;

  const firestore = new FirestoreService(c.env);
  const limitParam = Math.min(100, Math.max(1, parseInt(c.req.query('limit') || '50', 10)));

  try {
    // 1. Query materialized user_stats ordered by totalPoints desc
    const structuredQuery = {
      from: [{ collectionId: 'user_stats' }],
      orderBy: [{ field: { fieldPath: 'totalPoints' }, direction: 'DESCENDING' }],
      limit: limitParam * 2, // Margin for opt-out filtering
    };

    const statsResults = await firestore.runQuery<any>(structuredQuery);

    if (statsResults.length === 0) {
      return c.json({ success: true, leaderboard: [] });
    }

    const leaderboard: PublicLeaderboardEntry[] = [];

    for (const item of statsResults) {
      const stats = item.data;
      if (!stats || !stats.uid) continue;

      // 2. Fetch user profile for privacy opt-out check and display name
      const userDoc = await firestore.getDocument<any>('users', stats.uid);
      const userData = userDoc?.data;

      // Privacy and active account check
      if (userData) {
        if (userData.status === 'inactive') continue;
        if (userData.leaderboardOptIn === false) continue;
      }

      leaderboard.push({
        rank: 0, // Assigned after final sort
        userId: stats.uid,
        displayName: userData?.displayName ? String(userData.displayName).trim() : 'ACCA Scholar',
        totalPoints: Number(stats.totalPoints) || 0,
        practiceQuestionsAttempted: Number(stats.practiceQuestionsAttempted) || 0,
        mockExamsAttempted: Number(stats.mockExamsAttempted) || 0,
        averageExamScore: Number(stats.averageExamScore) || 0,
      });

      if (leaderboard.length >= limitParam) break;
    }

    // 3. Deterministic multi-tier sort & tie breaking
    leaderboard.sort((a, b) => {
      if (b.totalPoints !== a.totalPoints) return b.totalPoints - a.totalPoints;
      if (b.averageExamScore !== a.averageExamScore) return b.averageExamScore - a.averageExamScore;
      return b.practiceQuestionsAttempted - a.practiceQuestionsAttempted;
    });

    // 4. Assign ranks
    leaderboard.forEach((entry, idx) => {
      entry.rank = idx + 1;
    });

    return c.json({
      success: true,
      leaderboard,
    });
  } catch (err: any) {
    console.error(`[ACCA Master Leaderboard Error]: ${sanitizeForLogs(err?.message || 'Unknown error')}`);
    return c.json({ success: false, error: 'Failed to retrieve leaderboard.', code: 'LEADERBOARD_FAILED' }, 500);
  }
});
