import { Hono } from 'hono';
import { Env, Variables } from '../types/env';
import { requireAuth } from '../middleware/auth';
import { requireActiveUser } from '../middleware/activeUser';
import { buildRateLimitErrorResponse, checkRateLimit } from '../middleware/rateLimit';
import { FirestoreService } from '../services/firestore';
import { sanitizeForLogs } from '../middleware/errorHandler';

export const practiceRouter = new Hono<{ Bindings: Env; Variables: Variables }>();

// All practice endpoints require authentication and an active, non-suspended account (SEC-03)
practiceRouter.use('*', requireAuth());
practiceRouter.use('*', requireActiveUser());

interface PracticeVerifyInput {
  questionId: string;
  selectedOptionId: string;
  paperId?: string;
  topicId?: string;
  timeSpentSeconds?: number;
}

/**
 * POST /verify
 * Verifies a student's practice question answer securely on the server.
 * Enforces:
 * - 30 req/min rate limit per UID
 * - First-attempt policy (atomic write precondition exists: false)
 * - Option ID validation against frozen question options
 * - Inactive / archived question rejection
 * - Atomic materialized stats increment (+5 points for first attempt)
 * - Returns only the single result and explanation, never bulk answers
 */
practiceRouter.post('/verify', async (c) => {
  const user = c.get('user');
  if (!user || !user.uid) {
    return c.json(
      {
        success: false,
        error: 'Authentication required.',
        code: 'UNAUTHORIZED',
      },
      401
    );
  }

  // 1. Abuse protection: 30 requests / minute per authenticated user
  const rateLimitResult = await checkRateLimit(c, `practice_verify:uid:${user.uid}`, 30, 60);
  const limitRes = buildRateLimitErrorResponse(
    c,
    rateLimitResult,
    'Rate limit exceeded: Please wait before submitting another practice answer.'
  );
  if (limitRes) return limitRes;

  // 2. Validate payload
  let body: PracticeVerifyInput;
  try {
    body = await c.req.json();
  } catch {
    return c.json(
      {
        success: false,
        error: 'Invalid JSON request payload.',
        code: 'BAD_REQUEST',
      },
      400
    );
  }

  const { questionId, selectedOptionId, paperId, topicId, timeSpentSeconds } = body;

  if (
    !questionId ||
    typeof questionId !== 'string' ||
    questionId.trim().length === 0 ||
    questionId.length > 128
  ) {
    return c.json(
      {
        success: false,
        error: 'Invalid question ID.',
        code: 'INVALID_QUESTION_ID',
      },
      400
    );
  }

  if (
    !selectedOptionId ||
    typeof selectedOptionId !== 'string' ||
    selectedOptionId.trim().length === 0 ||
    selectedOptionId.length > 16
  ) {
    return c.json(
      {
        success: false,
        error: 'Invalid selected option ID.',
        code: 'INVALID_OPTION_ID',
      },
      400
    );
  }

  const cleanQuestionId = questionId.trim();
  const cleanSelectedOption = selectedOptionId.trim().toUpperCase();
  const attemptDocId = `${user.uid}_${cleanQuestionId}`;

  const firestore = new FirestoreService(c.env);
  let txId: string | null = null;

  try {
    txId = await firestore.beginTransaction();

    // 3. Check if attempt already exists in question_attempts
    const existingAttempt = await firestore.getDocumentInTransaction<any>(
      'question_attempts',
      attemptDocId,
      txId
    );

    if (existingAttempt && existingAttempt.data) {
      // Rollback transaction to release locks early
      await firestore.rollbackTransaction(txId);
      txId = null;

      return c.json({
        success: true,
        alreadyAttempted: true,
        isCorrect: Boolean(existingAttempt.data.isCorrect),
        correctOptionId: existingAttempt.data.correctOptionId || '',
        explanation: existingAttempt.data.explanation || '',
        message: 'This question was already attempted. Returning previous verified result.',
      });
    }

    // 4. Retrieve question server-side
    const questionDoc = await firestore.getDocumentInTransaction<any>(
      'questions',
      cleanQuestionId,
      txId
    );

    if (!questionDoc || !questionDoc.data) {
      if (txId) await firestore.rollbackTransaction(txId);
      txId = null;
      return c.json(
        {
          success: false,
          error: 'Question not found.',
          code: 'QUESTION_NOT_FOUND',
        },
        404
      );
    }

    const questionData = questionDoc.data;

    // Check if question is active
    if (questionData.status === 'inactive' || questionData.isArchived === true) {
      if (txId) await firestore.rollbackTransaction(txId);
      txId = null;
      return c.json(
        {
          success: false,
          error: 'This question is inactive or archived.',
          code: 'QUESTION_INACTIVE',
        },
        400
      );
    }

    // Validate that selected option exists in question options
    const options = Array.isArray(questionData.options) ? questionData.options : [];
    const validOption = options.some(
      (opt: any) =>
        opt &&
        typeof opt.id === 'string' &&
        opt.id.trim().toUpperCase() === cleanSelectedOption
    );

    if (!validOption && options.length > 0) {
      if (txId) await firestore.rollbackTransaction(txId);
      txId = null;
      return c.json(
        {
          success: false,
          error: `Invalid option "${cleanSelectedOption}". Option does not exist for this question.`,
          code: 'INVALID_OPTION',
        },
        400
      );
    }

    // 5. Retrieve authoritative correct answer record
    const answerDoc = await firestore.getDocumentInTransaction<any>(
      'question_answers',
      cleanQuestionId,
      txId
    );

    let authoritativeCorrectOption = '';
    let authoritativeExplanation = '';

    if (answerDoc && answerDoc.data && answerDoc.data.correctOptionId) {
      authoritativeCorrectOption = String(answerDoc.data.correctOptionId).trim().toUpperCase();
      authoritativeExplanation = String(answerDoc.data.explanation || '');
    } else if (questionData.correctOptionId) {
      // Historical fallback if answer was stored on question document
      authoritativeCorrectOption = String(questionData.correctOptionId).trim().toUpperCase();
      authoritativeExplanation = String(questionData.explanation || '');
    } else {
      if (txId) await firestore.rollbackTransaction(txId);
      txId = null;
      console.error(`[ACCA Master Practice Error] Missing answer key for question "${cleanQuestionId}".`);
      return c.json(
        {
          success: false,
          error: 'Question answer key configuration error.',
          code: 'SERVER_MISCONFIGURED',
        },
        500
      );
    }

    // 6. Compute correctness server-side
    const isCorrect = cleanSelectedOption === authoritativeCorrectOption;
    const now = new Date().toISOString();

    // 7. Atomic attempt record with precondition exists: false
    const attemptRecord = {
      id: attemptDocId,
      userId: user.uid,
      questionId: cleanQuestionId,
      paperId: questionData.paperId || paperId || '',
      topicId: questionData.topicId || topicId || '',
      selectedOptionId: cleanSelectedOption,
      correctOptionId: authoritativeCorrectOption,
      explanation: authoritativeExplanation,
      isCorrect,
      timeSpentSeconds: typeof timeSpentSeconds === 'number' ? Math.max(0, timeSpentSeconds) : 0,
      timestamp: now,
      mode: 'practice',
      verifiedBy: 'backend',
    };

    const attemptWrite = firestore.buildWrite({
      collection: 'question_attempts',
      documentId: attemptDocId,
      data: attemptRecord,
      precondition: { exists: false }, // Enforces atomic single first attempt
    });

    // 8. Update materialized student statistics: +5 points for each unique verified practice question
    const statsDoc = await firestore.getDocumentInTransaction<any>('user_stats', user.uid, txId);
    const existingStats = statsDoc?.data || {
      uid: user.uid,
      totalPoints: 0,
      practiceQuestionsAttempted: 0,
      practiceQuestionsCorrect: 0,
      mockExamsAttempted: 0,
      bestMockPercentages: {},
      averageExamScore: 0,
    };

    const updatedStats = {
      ...existingStats,
      uid: user.uid,
      totalPoints: (existingStats.totalPoints || 0) + 5,
      practiceQuestionsAttempted: (existingStats.practiceQuestionsAttempted || 0) + 1,
      practiceQuestionsCorrect:
        (existingStats.practiceQuestionsCorrect || 0) + (isCorrect ? 1 : 0),
      updatedAt: now,
    };

    const statsWrite = firestore.buildWrite({
      collection: 'user_stats',
      documentId: user.uid,
      data: updatedStats,
    });

    // 9. Atomic transaction commit
    await firestore.commitTransaction(txId, [attemptWrite, statsWrite]);
    txId = null; // Successfully committed

    // 10. Return verified result
    return c.json({
      success: true,
      alreadyAttempted: false,
      isCorrect,
      correctOptionId: authoritativeCorrectOption,
      explanation: authoritativeExplanation,
    });
  } catch (err: any) {
    if (txId) {
      try {
        await firestore.rollbackTransaction(txId);
      } catch (rollbackErr) {
        console.warn('[ACCA Master Practice Rollback Error]:', rollbackErr);
      }
    }

    // Handle Firestore 409 conflict: concurrent first attempt race condition
    if (err && typeof err === 'object' && (err.status === 409 || err.message?.includes('409'))) {
      console.warn(`[ACCA Master Practice] Concurrent attempt conflict detected for "${attemptDocId}".`);
      return c.json({
        success: true,
        alreadyAttempted: true,
        message: 'Concurrent attempt recorded. First attempt preserved.',
      });
    }

    console.error(`[ACCA Master Practice Error]: ${sanitizeForLogs(err?.message || 'Unknown error')}`);
    return c.json(
      {
        success: false,
        error: 'Practice answer verification failed. Please try again.',
        code: 'VERIFICATION_FAILED',
      },
      500
    );
  }
});
