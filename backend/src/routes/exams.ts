import { Hono } from 'hono';
import { Env, Variables } from '../types/env';
import { requireAuth } from '../middleware/auth';
import { requireActiveUser } from '../middleware/activeUser';
import { buildRateLimitErrorResponse, checkRateLimit } from '../middleware/rateLimit';
import { FirestoreService } from '../services/firestore';
import { FirestoreWrite } from '../types/firestore';
import { sanitizeForLogs } from '../middleware/errorHandler';

export const examsRouter = new Hono<{ Bindings: Env; Variables: Variables }>();

// All exam lifecycle endpoints require authentication and an active, non-suspended account (SEC-03)
examsRouter.use('*', requireAuth());
examsRouter.use('*', requireActiveUser());

const NETWORK_GRACE_PERIOD_MS = 60 * 1000; // 60-second network submission grace period
const ACTIVE_SESSION_COLLECTION = 'exam_active_sessions';

export interface ActiveExamSessionLock {
  attemptId: string;
  userId: string;
  mockExamId: string;
  status: 'in_progress' | 'submitted' | 'timed_out';
  startedAt: string;
  deadlineAt: string;
  updatedAt: string;
}

export interface FrozenQuestion {
  id: string;
  text: string;
  options: Array<{ id: string; text: string }>;
  marks: number;
  topicId?: string;
  correctOptionId: string;
  explanation: string;
}

export interface ExamSnapshot {
  attemptId: string;
  mockExamId: string;
  createdAt: string;
  questions: FrozenQuestion[];
}

export interface ServerExamAttempt {
  id: string;
  userId: string;
  mockExamId: string;
  paperId: string;
  examTitle: string;
  status: 'in_progress' | 'submitted' | 'timed_out';
  startedAt: string;
  deadlineAt: string;
  durationMinutes: number;
  passPercentage: number;
  totalQuestions: number;
  totalMarks?: number;
  obtainedMarks?: number;
  percentage?: number;
  isPassed?: boolean;
  submittedAt?: string;
  isLate?: boolean;
  timeSpentSeconds?: number;
  answers: Record<string, string>;
  markedForReview: string[];
  lastAutosaveAt?: string;
  autosaveVersion: number;
}

/**
 * Helper: Sanitizes questions for student view (removes answers and explanations).
 */
function sanitizeQuestionsForStudent(questions: FrozenQuestion[]) {
  return questions.map((q) => ({
    id: q.id,
    text: q.text,
    options: q.options,
    marks: q.marks,
    topicId: q.topicId,
  }));
}

/**
 * Helper: Builds a deterministic active session lock document ID for a user + mock exam pair.
 */
function getActiveSessionLockId(userId: string, mockExamId: string, firestore: FirestoreService): string {
  return firestore.sanitizePathSegment(`active_${userId}_${mockExamId}`, 'activeSessionId');
}

/**
 * Helper: Safe transaction rollback that never throws to mask primary error handling.
 */
async function safeRollback(firestore: FirestoreService, txId: string | null): Promise<void> {
  if (!txId) return;
  try {
    await firestore.rollbackTransaction(txId);
  } catch (rollbackErr) {
    console.warn('[ACCA Master Exam Rollback Warning]:', rollbackErr);
  }
}

/**
 * Helper: Maps frozen snapshot question IDs to their valid uppercase option IDs.
 */
function buildValidSnapshotQuestionsMap(questions: FrozenQuestion[]): Map<string, Set<string>> {
  return new Map(
    questions.map((q) => [
      q.id,
      new Set(
        (Array.isArray(q.options) ? q.options : [])
          .map((o) => (o && typeof o.id === 'string' ? o.id.trim().toUpperCase() : ''))
          .filter((id) => id.length > 0)
      ),
    ])
  );
}

/**
 * Helper: Sanitizes answers strictly against the frozen snapshot questions and option IDs.
 * Preserves valid base answers (e.g. previously autosaved answers) and overlays valid incoming answers.
 * Never accepts answers for question IDs or option IDs absent from the frozen snapshot.
 */
function sanitizeAnswersAgainstSnapshot(
  baseAnswers: unknown,
  incomingAnswers: unknown,
  validQuestionsMap: Map<string, Set<string>>
): Record<string, string> {
  const sanitized: Record<string, string> = {};

  const applyEntries = (source: unknown) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return;
    for (const [qId, optId] of Object.entries(source as Record<string, unknown>)) {
      const validOptions = validQuestionsMap.get(qId);
      if (!validOptions || typeof optId !== 'string') continue;
      const upperOpt = optId.trim().toUpperCase();
      if (upperOpt.length > 0 && validOptions.has(upperOpt)) {
        sanitized[qId] = upperOpt;
      }
    }
  };

  applyEntries(baseAnswers);
  applyEntries(incomingAnswers);

  return sanitized;
}

/**
 * Helper: Computes authoritative exam score strictly from the frozen snapshot and validated answers.
 */
function scoreFrozenExam(
  questions: FrozenQuestion[],
  validatedAnswers: Record<string, string>,
  passPercentage: number
): { totalMarks: number; obtainedMarks: number; percentage: number; isPassed: boolean } {
  let totalMarks = 0;
  let obtainedMarks = 0;

  for (const q of questions) {
    const marks = Number(q.marks) || 0;
    totalMarks += marks;
    const studentOption = validatedAnswers[q.id];
    if (
      studentOption &&
      q.correctOptionId &&
      studentOption.toUpperCase() === q.correctOptionId.trim().toUpperCase()
    ) {
      obtainedMarks += marks;
    }
  }

  const percentage = totalMarks > 0 ? Math.round((obtainedMarks / totalMarks) * 100) : 0;
  const isPassed = percentage >= passPercentage;
  return { totalMarks, obtainedMarks, percentage, isPassed };
}

/**
 * Helper: Builds atomic materialized user_stats update write for a finalized mock exam.
 */
function buildUserStatsWrite(
  firestore: FirestoreService,
  userId: string,
  mockExamId: string,
  percentage: number,
  timestamp: string,
  statsDoc?: { data?: any; updateTime?: string } | null
): FirestoreWrite {
  const existingStats = statsDoc?.data || {
    uid: userId,
    totalPoints: 0,
    practiceQuestionsAttempted: 0,
    practiceQuestionsCorrect: 0,
    mockExamsAttempted: 0,
    bestMockPercentages: {},
    averageExamScore: 0,
  };

  const bestMap: Record<string, number> = { ...(existingStats.bestMockPercentages || {}) };
  const prevBest = bestMap[mockExamId] || 0;
  bestMap[mockExamId] = Math.max(prevBest, percentage);

  // 10 points awarded on first finalized attempt of a unique mock exam
  const pointDelta = prevBest === 0 ? 10 : 0;

  const allBestPercentages = Object.values(bestMap) as number[];
  const avgScore =
    allBestPercentages.length > 0
      ? Math.round(allBestPercentages.reduce((a, b) => a + b, 0) / allBestPercentages.length)
      : 0;

  const updatedStats = {
    ...existingStats,
    uid: userId,
    totalPoints: (existingStats.totalPoints || 0) + pointDelta,
    mockExamsAttempted: (existingStats.mockExamsAttempted || 0) + 1,
    bestMockPercentages: bestMap,
    averageExamScore: avgScore,
    updatedAt: timestamp,
  };

  return firestore.buildWrite({
    collection: 'user_stats',
    documentId: userId,
    data: updatedStats,
    precondition: statsDoc?.updateTime ? { updateTime: statsDoc.updateTime } : { exists: false },
  });
}

/**
 * Helper: Safely builds an active session lock finalization write when the lock exists,
 * targets this exact attempt, and has not already been finalized.
 */
function buildLockFinalizationWrite(
  firestore: FirestoreService,
  lockId: string | null,
  lockDoc: { data?: ActiveExamSessionLock; updateTime?: string } | null,
  attemptId: string,
  finalStatus: 'submitted' | 'timed_out',
  timestamp: string
): FirestoreWrite | null {
  if (!lockId || !lockDoc || !lockDoc.data) return null;
  if (lockDoc.data.attemptId !== attemptId) return null;
  if (lockDoc.data.status !== 'in_progress') return null;

  return firestore.buildWrite({
    collection: ACTIVE_SESSION_COLLECTION,
    documentId: lockId,
    data: {
      ...lockDoc.data,
      status: finalStatus,
      updatedAt: timestamp,
    },
    precondition: lockDoc.updateTime ? { updateTime: lockDoc.updateTime } : undefined,
  });
}

/**
 * Helper: Attempts to load an existing in-progress exam session for recovery on concurrent start conflict.
 */
async function loadActiveSessionForResume(
  firestore: FirestoreService,
  lockId: string,
  userId: string,
  mockExamId: string,
  nowMs: number
): Promise<{ attempt: ServerExamAttempt; questions: ReturnType<typeof sanitizeQuestionsForStudent> } | null> {
  const lockDoc = await firestore.getDocument<ActiveExamSessionLock>(ACTIVE_SESSION_COLLECTION, lockId);
  let targetAttemptId = lockDoc?.data?.attemptId;

  if (!targetAttemptId) {
    const queryResults = await firestore.runQuery<ServerExamAttempt>({
      from: [{ collectionId: 'exam_attempts' }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'userId' },
          op: 'EQUAL',
          value: { stringValue: userId },
        },
      },
      orderBy: [{ field: { fieldPath: 'startedAt' }, direction: 'DESCENDING' }],
      limit: 25,
    });
    const match = queryResults.find(
      (r) => r.data && r.data.mockExamId === mockExamId && r.data.status === 'in_progress'
    );
    targetAttemptId = match?.data?.id || match?.id;
  }

  if (!targetAttemptId) return null;

  const attemptDoc = await firestore.getDocument<ServerExamAttempt>('exam_attempts', targetAttemptId);
  if (!attemptDoc?.data || attemptDoc.data.status !== 'in_progress') {
    return null;
  }

  const deadlineMs = new Date(attemptDoc.data.deadlineAt).getTime();
  if (nowMs > deadlineMs + NETWORK_GRACE_PERIOD_MS) {
    return null;
  }

  const snapshot = await firestore.getDocument<ExamSnapshot>('exam_snapshots', targetAttemptId);
  return {
    attempt: attemptDoc.data,
    questions: snapshot?.data ? sanitizeQuestionsForStudent(snapshot.data.questions) : [],
  };
}

/**
 * POST /api/exams/start
 * Authoritative exam start endpoint.
 * Enforces single concurrent active attempt per user + mock exam via transactional session locking,
 * resumes existing active attempts (including legacy IDs), and validates all frozen question answer keys.
 */
examsRouter.post('/start', async (c) => {
  const user = c.get('user');
  if (!user || !user.uid) {
    return c.json({ success: false, error: 'Authentication required.', code: 'UNAUTHORIZED' }, 401);
  }

  // Abuse protection: 15 exam starts per 10 minutes per UID (SEC-04)
  const rateLimitResult = await checkRateLimit(c, `exam_start:uid:${user.uid}`, 15, 600);
  const limitRes = buildRateLimitErrorResponse(
    c,
    rateLimitResult,
    'Rate limit exceeded: Too many exam start requests. Please wait before attempting another exam.'
  );
  if (limitRes) return limitRes;

  let body: { mockExamId?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON request payload.', code: 'BAD_REQUEST' }, 400);
  }

  const { mockExamId } = body;
  if (!mockExamId || typeof mockExamId !== 'string' || mockExamId.trim().length === 0) {
    return c.json({ success: false, error: 'Valid mockExamId is required.', code: 'INVALID_MOCK_EXAM_ID' }, 400);
  }

  const cleanMockId = mockExamId.trim();
  const firestore = new FirestoreService(c.env);
  const lockId = getActiveSessionLockId(user.uid, cleanMockId, firestore);
  let txId: string | null = null;

  try {
    txId = await firestore.beginTransaction();

    // 1. Fetch mock exam definition inside transaction
    const mockExamDoc = await firestore.getDocumentInTransaction<any>('mock_exams', cleanMockId, txId);
    if (!mockExamDoc || !mockExamDoc.data) {
      await safeRollback(firestore, txId);
      txId = null;
      return c.json({ success: false, error: 'Mock exam not found.', code: 'MOCK_EXAM_NOT_FOUND' }, 404);
    }

    const mockData = mockExamDoc.data;
    if (mockData.status === 'inactive' || mockData.isArchived === true) {
      await safeRollback(firestore, txId);
      txId = null;
      return c.json({ success: false, error: 'This mock exam is currently inactive.', code: 'EXAM_INACTIVE' }, 400);
    }

    const now = new Date();
    const nowMs = now.getTime();
    const durationMinutes = Number(mockData.durationMinutes) || 45;
    const passPercentage = Number(mockData.passPercentage) || 50;

    // 2. Check deterministic active session lock (plus fallback lookup for legacy attempts)
    const lockDoc = await firestore.getDocumentInTransaction<ActiveExamSessionLock>(
      ACTIVE_SESSION_COLLECTION,
      lockId,
      txId
    );

    let existingAttemptDoc: {
      id: string;
      data: ServerExamAttempt;
      updateTime?: string;
    } | null = null;

    if (lockDoc?.data?.attemptId) {
      existingAttemptDoc = await firestore.getDocumentInTransaction<ServerExamAttempt>(
        'exam_attempts',
        lockDoc.data.attemptId,
        txId
      );
    }

    if (!existingAttemptDoc) {
      const legacyId = firestore.sanitizePathSegment(`attempt_${user.uid}_${cleanMockId}`, 'attemptId');
      existingAttemptDoc = await firestore.getDocumentInTransaction<ServerExamAttempt>(
        'exam_attempts',
        legacyId,
        txId
      );
    }

    if (!existingAttemptDoc) {
      const userAttempts = await firestore.runQuery<ServerExamAttempt>({
        from: [{ collectionId: 'exam_attempts' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'userId' },
            op: 'EQUAL',
            value: { stringValue: user.uid },
          },
        },
        orderBy: [{ field: { fieldPath: 'startedAt' }, direction: 'DESCENDING' }],
        limit: 25,
      });

      const activeCandidate = userAttempts.find(
        (item) => item.data && item.data.mockExamId === cleanMockId && item.data.status === 'in_progress'
      );

      if (activeCandidate) {
        const candidateId = activeCandidate.data.id || activeCandidate.id;
        existingAttemptDoc = await firestore.getDocumentInTransaction<ServerExamAttempt>(
          'exam_attempts',
          candidateId,
          txId
        );
      }
    }

    const transactionalWrites: FirestoreWrite[] = [];

    if (existingAttemptDoc && existingAttemptDoc.data && existingAttemptDoc.data.status === 'in_progress') {
      const existingAttempt = existingAttemptDoc.data;
      const existingDeadlineMs = new Date(existingAttempt.deadlineAt).getTime();

      if (nowMs <= existingDeadlineMs + NETWORK_GRACE_PERIOD_MS) {
        // Active attempt still within deadline + grace period -> resume without creating duplicate
        const snapshot = await firestore.getDocumentInTransaction<ExamSnapshot>(
          'exam_snapshots',
          existingAttempt.id,
          txId
        );
        await safeRollback(firestore, txId);
        txId = null;

        return c.json({
          success: true,
          resumed: true,
          attempt: existingAttempt,
          questions: snapshot?.data ? sanitizeQuestionsForStudent(snapshot.data.questions) : [],
          message: 'Resuming existing active exam session.',
        });
      }

      // Previous active attempt expired past grace period -> auto-finalize it atomically before starting a new one
      const [oldSnapshotDoc, statsDoc] = await Promise.all([
        firestore.getDocumentInTransaction<ExamSnapshot>('exam_snapshots', existingAttempt.id, txId),
        firestore.getDocumentInTransaction<any>('user_stats', user.uid, txId),
      ]);

      const oldQuestions = oldSnapshotDoc?.data?.questions || [];
      const oldValidMap = buildValidSnapshotQuestionsMap(oldQuestions);
      const oldValidatedAnswers = sanitizeAnswersAgainstSnapshot(existingAttempt.answers, undefined, oldValidMap);
      const oldScore = scoreFrozenExam(oldQuestions, oldValidatedAnswers, existingAttempt.passPercentage);
      const expiredTimestamp = now.toISOString();

      const expiredAttemptUpdate: ServerExamAttempt = {
        ...existingAttempt,
        status: 'timed_out',
        submittedAt: expiredTimestamp,
        isLate: true,
        totalMarks: oldScore.totalMarks,
        obtainedMarks: oldScore.obtainedMarks,
        percentage: oldScore.percentage,
        isPassed: oldScore.isPassed,
        answers: oldValidatedAnswers,
      };

      transactionalWrites.push(
        firestore.buildWrite({
          collection: 'exam_attempts',
          documentId: existingAttempt.id,
          data: expiredAttemptUpdate,
          precondition: existingAttemptDoc.updateTime ? { updateTime: existingAttemptDoc.updateTime } : undefined,
        }),
        buildUserStatsWrite(firestore, user.uid, existingAttempt.mockExamId, oldScore.percentage, expiredTimestamp, statsDoc)
      );
    }

    // 3. Validate and freeze question snapshot with authoritative answer keys
    const rawQuestionIds: string[] = Array.isArray(mockData.questionIds)
      ? mockData.questionIds.filter((qId: unknown): qId is string => typeof qId === 'string' && qId.trim().length > 0)
      : [];

    if (rawQuestionIds.length === 0) {
      await safeRollback(firestore, txId);
      txId = null;
      console.error(
        `[ACCA Master Exam Start Error] Mock exam "${sanitizeForLogs(cleanMockId)}" has no valid questions.`
      );
      return c.json(
        {
          success: false,
          error: 'Exam configuration error: mock exam does not contain any questions.',
          code: 'SERVER_MISCONFIGURED',
        },
        500
      );
    }

    const questionPairs = await Promise.all(
      rawQuestionIds.map(async (rawQId) => {
        const cleanQId = rawQId.trim();
        const [qDoc, ansDoc] = await Promise.all([
          firestore.getDocumentInTransaction<any>('questions', cleanQId, txId!),
          firestore.getDocumentInTransaction<any>('question_answers', cleanQId, txId!),
        ]);
        return { qId: cleanQId, qDoc, ansDoc };
      })
    );

    const frozenQuestions: FrozenQuestion[] = [];

    for (const { qId, qDoc, ansDoc } of questionPairs) {
      if (!qDoc || !qDoc.data) {
        await safeRollback(firestore, txId);
        txId = null;
        console.error(
          `[ACCA Master Exam Start Error] Missing question document "${sanitizeForLogs(qId)}" for mock "${sanitizeForLogs(cleanMockId)}".`
        );
        return c.json(
          {
            success: false,
            error: 'Exam configuration error: one or more exam questions could not be loaded.',
            code: 'SERVER_MISCONFIGURED',
          },
          500
        );
      }

      const rawCorrectOpt = ansDoc?.data?.correctOptionId ?? qDoc.data.correctOptionId;
      if (typeof rawCorrectOpt !== 'string' || rawCorrectOpt.trim().length === 0) {
        await safeRollback(firestore, txId);
        txId = null;
        console.error(
          `[ACCA Master Exam Start Error] Missing authoritative answer key for question "${sanitizeForLogs(qId)}".`
        );
        return c.json(
          {
            success: false,
            error: 'Exam configuration error: one or more questions are missing a valid authoritative answer key.',
            code: 'MISSING_ANSWER_KEY',
          },
          500
        );
      }

      const cleanCorrectOpt = rawCorrectOpt.trim().toUpperCase();
      const options = Array.isArray(qDoc.data.options) ? qDoc.data.options : [];
      const hasMatchingOption = options.some(
        (opt: any) => opt && typeof opt.id === 'string' && opt.id.trim().toUpperCase() === cleanCorrectOpt
      );

      if (options.length === 0 || !hasMatchingOption) {
        await safeRollback(firestore, txId);
        txId = null;
        console.error(
          `[ACCA Master Exam Start Error] Invalid answer key "${sanitizeForLogs(cleanCorrectOpt)}" for question "${sanitizeForLogs(qId)}".`
        );
        return c.json(
          {
            success: false,
            error: 'Exam configuration error: one or more questions have an invalid authoritative answer key.',
            code: 'INVALID_ANSWER_KEY',
          },
          500
        );
      }

      const explanation = ansDoc?.data?.explanation ?? qDoc.data.explanation ?? '';
      frozenQuestions.push({
        id: qDoc.data.id || qId,
        text: qDoc.data.text || '',
        options,
        marks: Number(qDoc.data.marks) || 2,
        topicId: qDoc.data.topicId || '',
        correctOptionId: cleanCorrectOpt,
        explanation: String(explanation),
      });
    }

    // 4. Calculate server-side official deadline & create unique attempt ID
    const deadline = new Date(nowMs + durationMinutes * 60 * 1000);
    const attemptId = `attempt_${user.uid}_${cleanMockId}_${nowMs}`;

    const newAttempt: ServerExamAttempt = {
      id: attemptId,
      userId: user.uid,
      mockExamId: cleanMockId,
      paperId: mockData.paperId || '',
      examTitle: mockData.title || 'ACCA Mock Examination',
      status: 'in_progress',
      startedAt: now.toISOString(),
      deadlineAt: deadline.toISOString(),
      durationMinutes,
      passPercentage,
      totalQuestions: frozenQuestions.length,
      answers: {},
      markedForReview: [],
      autosaveVersion: 1,
      lastAutosaveAt: now.toISOString(),
    };

    const newSnapshot: ExamSnapshot = {
      attemptId,
      mockExamId: cleanMockId,
      createdAt: now.toISOString(),
      questions: frozenQuestions,
    };

    const newLock: ActiveExamSessionLock = {
      attemptId,
      userId: user.uid,
      mockExamId: cleanMockId,
      status: 'in_progress',
      startedAt: newAttempt.startedAt,
      deadlineAt: newAttempt.deadlineAt,
      updatedAt: now.toISOString(),
    };

    // 5. Commit attempt, frozen snapshot, and active session lock atomically in one transaction
    const attemptWrite = firestore.buildWrite({
      collection: 'exam_attempts',
      documentId: attemptId,
      data: newAttempt,
      precondition: { exists: false },
    });

    const snapshotWrite = firestore.buildWrite({
      collection: 'exam_snapshots',
      documentId: attemptId,
      data: newSnapshot,
      precondition: { exists: false },
    });

    const lockWrite = firestore.buildWrite({
      collection: ACTIVE_SESSION_COLLECTION,
      documentId: lockId,
      data: newLock,
      precondition: lockDoc?.updateTime ? { updateTime: lockDoc.updateTime } : { exists: false },
    });

    transactionalWrites.push(attemptWrite, snapshotWrite, lockWrite);
    await firestore.commitTransaction(txId, transactionalWrites);
    txId = null;

    return c.json({
      success: true,
      attempt: newAttempt,
      questions: sanitizeQuestionsForStudent(frozenQuestions),
    });
  } catch (err: any) {
    await safeRollback(firestore, txId);
    txId = null;

    if (err && typeof err === 'object' && err.status === 409) {
      console.warn(
        `[ACCA Master Exam Start] Concurrent exam start conflict for uid="${sanitizeForLogs(user.uid)}" mock="${sanitizeForLogs(cleanMockId)}".`
      );
      try {
        const resumable = await loadActiveSessionForResume(firestore, lockId, user.uid, cleanMockId, Date.now());
        if (resumable) {
          return c.json({
            success: true,
            resumed: true,
            attempt: resumable.attempt,
            questions: resumable.questions,
            message: 'Resuming existing active exam session.',
          });
        }
      } catch (recoveryErr: any) {
        console.warn(`[ACCA Master Exam Start] Conflict recovery failed: ${sanitizeForLogs(recoveryErr?.message || '')}`);
      }

      return c.json(
        {
          success: false,
          error: 'Concurrent exam start detected. Please retry.',
          code: 'CONFLICT',
        },
        409
      );
    }

    console.error(`[ACCA Master Exam Start Error]: ${sanitizeForLogs(err?.message || 'Unknown error')}`);
    return c.json({ success: false, error: 'Failed to start mock examination.', code: 'EXAM_START_FAILED' }, 500);
  }
});

/**
 * GET /api/exams/:attemptId
 * Retrieves an active exam session.
 * Handles automatic timeout if deadline + grace period has expired.
 */
examsRouter.get('/:attemptId', async (c) => {
  const user = c.get('user');
  const attemptId = c.req.param('attemptId');
  const firestore = new FirestoreService(c.env);

  try {
    const attemptDoc = await firestore.getDocument<ServerExamAttempt>('exam_attempts', attemptId);
    if (!attemptDoc || !attemptDoc.data) {
      return c.json({ success: false, error: 'Exam attempt not found.', code: 'NOT_FOUND' }, 404);
    }

    if (attemptDoc.data.userId !== user.uid) {
      return c.json({ success: false, error: 'Forbidden: Access denied to this attempt.', code: 'FORBIDDEN' }, 403);
    }

    const attempt = attemptDoc.data;
    const now = Date.now();
    const deadline = new Date(attempt.deadlineAt).getTime();

    // Check if session has timed out beyond the 60s grace period
    if (attempt.status === 'in_progress' && now > deadline + NETWORK_GRACE_PERIOD_MS) {
      let txId: string | null = null;
      try {
        txId = await firestore.beginTransaction();

        const txAttemptDoc = await firestore.getDocumentInTransaction<ServerExamAttempt>(
          'exam_attempts',
          attemptId,
          txId
        );

        if (!txAttemptDoc || !txAttemptDoc.data) {
          await safeRollback(firestore, txId);
          txId = null;
          return c.json({ success: false, error: 'Exam attempt not found.', code: 'NOT_FOUND' }, 404);
        }

        if (txAttemptDoc.data.userId !== user.uid) {
          await safeRollback(firestore, txId);
          txId = null;
          return c.json({ success: false, error: 'Forbidden: Access denied to this attempt.', code: 'FORBIDDEN' }, 403);
        }

        const txAttempt = txAttemptDoc.data;

        // Idempotency check: another request already finalized this attempt before transaction began
        if (txAttempt.status !== 'in_progress') {
          const snapshot = await firestore.getDocumentInTransaction<ExamSnapshot>('exam_snapshots', attemptId, txId);
          await safeRollback(firestore, txId);
          txId = null;
          return c.json({
            success: true,
            attempt: txAttempt,
            questions: snapshot?.data ? sanitizeQuestionsForStudent(snapshot.data.questions) : [],
          });
        }

        const txNow = Date.now();
        const txDeadline = new Date(txAttempt.deadlineAt).getTime();
        if (txNow <= txDeadline + NETWORK_GRACE_PERIOD_MS) {
          const snapshot = await firestore.getDocumentInTransaction<ExamSnapshot>('exam_snapshots', attemptId, txId);
          await safeRollback(firestore, txId);
          txId = null;
          return c.json({
            success: true,
            attempt: txAttempt,
            questions: snapshot?.data ? sanitizeQuestionsForStudent(snapshot.data.questions) : [],
          });
        }

        // Read snapshot, user_stats, and optional active session lock in the same transaction
        const lockId = txAttempt.mockExamId
          ? getActiveSessionLockId(user.uid, txAttempt.mockExamId, firestore)
          : null;

        const [snapshotDoc, statsDoc, lockDoc] = await Promise.all([
          firestore.getDocumentInTransaction<ExamSnapshot>('exam_snapshots', attemptId, txId),
          firestore.getDocumentInTransaction<any>('user_stats', user.uid, txId),
          lockId
            ? firestore.getDocumentInTransaction<ActiveExamSessionLock>(ACTIVE_SESSION_COLLECTION, lockId, txId)
            : Promise.resolve(null),
        ]);

        const questions = snapshotDoc?.data?.questions || [];
        const validQuestionsMap = buildValidSnapshotQuestionsMap(questions);
        const validatedAnswers = sanitizeAnswersAgainstSnapshot(txAttempt.answers, undefined, validQuestionsMap);
        const { totalMarks, obtainedMarks, percentage, isPassed } = scoreFrozenExam(
          questions,
          validatedAnswers,
          txAttempt.passPercentage
        );

        const timedOutTimestamp = new Date(txNow).toISOString();
        const timedOutUpdate: ServerExamAttempt = {
          ...txAttempt,
          status: 'timed_out',
          submittedAt: timedOutTimestamp,
          totalMarks,
          obtainedMarks,
          percentage,
          isPassed,
          answers: validatedAnswers,
        };

        const attemptWrite = firestore.buildWrite({
          collection: 'exam_attempts',
          documentId: attemptId,
          data: timedOutUpdate,
          precondition: txAttemptDoc.updateTime ? { updateTime: txAttemptDoc.updateTime } : undefined,
        });

        const statsWrite = buildUserStatsWrite(
          firestore,
          user.uid,
          txAttempt.mockExamId,
          percentage,
          timedOutTimestamp,
          statsDoc
        );

        const commitWritesList: FirestoreWrite[] = [attemptWrite, statsWrite];

        const lockWrite = buildLockFinalizationWrite(
          firestore,
          lockId,
          lockDoc,
          attemptId,
          'timed_out',
          timedOutTimestamp
        );
        if (lockWrite) {
          commitWritesList.push(lockWrite);
        }

        await firestore.commitTransaction(txId, commitWritesList);
        txId = null;

        return c.json({
          success: true,
          attempt: timedOutUpdate,
          message: 'Exam duration and grace period expired. Attempt finalized as timed_out.',
        });
      } catch (txErr: any) {
        await safeRollback(firestore, txId);
        txId = null;

        if (txErr && typeof txErr === 'object' && txErr.status === 409) {
          console.warn(`[ACCA Master Exam Session] Concurrent timeout finalization race for attempt "${attemptId}".`);
          const latestAttemptDoc = await firestore.getDocument<ServerExamAttempt>('exam_attempts', attemptId);
          if (latestAttemptDoc?.data && latestAttemptDoc.data.userId === user.uid && latestAttemptDoc.data.status !== 'in_progress') {
            return c.json({
              success: true,
              attempt: latestAttemptDoc.data,
              message:
                latestAttemptDoc.data.status === 'timed_out'
                  ? 'Exam duration and grace period expired. Attempt finalized as timed_out.'
                  : 'Exam session has already been finalized.',
            });
          }
          return c.json(
            {
              success: false,
              error: 'Concurrent exam session update detected. Please retry.',
              code: 'CONFLICT',
            },
            409
          );
        }

        throw txErr;
      }
    }

    const snapshot = await firestore.getDocument<ExamSnapshot>('exam_snapshots', attemptId);
    return c.json({
      success: true,
      attempt,
      questions: snapshot?.data ? sanitizeQuestionsForStudent(snapshot.data.questions) : [],
    });
  } catch (err: any) {
    console.error(`[ACCA Master Exam Session Error]: ${sanitizeForLogs(err?.message || 'Unknown error')}`);
    return c.json({ success: false, error: 'Failed to retrieve exam session.', code: 'SESSION_RETRIEVAL_FAILED' }, 500);
  }
});

/**
 * PUT /api/exams/:attemptId/autosave
 * Authoritative Autosave endpoint.
 * Enforces:
 * - User ownership
 * - Attempt is in_progress
 * - Duration + grace period not exceeded
 * - Answers match frozen snapshot question IDs and option IDs
 * - Stale write prevention via version check
 */
examsRouter.put('/:attemptId/autosave', async (c) => {
  const user = c.get('user');
  const attemptId = c.req.param('attemptId');

  let body: {
    answers?: Record<string, string>;
    markedForReview?: string[];
    clientVersion?: number;
    timeSpentSeconds?: number;
  };

  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  const firestore = new FirestoreService(c.env);

  try {
    const attemptDoc = await firestore.getDocument<ServerExamAttempt>('exam_attempts', attemptId);
    if (!attemptDoc || !attemptDoc.data) {
      return c.json({ success: false, error: 'Exam attempt not found.', code: 'NOT_FOUND' }, 404);
    }

    const attempt = attemptDoc.data;

    // 1. Verify ownership
    if (attempt.userId !== user.uid) {
      return c.json({ success: false, error: 'Forbidden.', code: 'FORBIDDEN' }, 403);
    }

    // 2. Reject changes if already submitted or timed out
    if (attempt.status === 'submitted' || attempt.status === 'timed_out') {
      return c.json(
        {
          success: false,
          error: `Cannot autosave: Exam is already ${attempt.status}.`,
          code: 'EXAM_ALREADY_COMPLETED',
        },
        409
      );
    }

    // 3. Timing check: within official deadline + grace period
    const now = Date.now();
    const deadline = new Date(attempt.deadlineAt).getTime();
    if (now > deadline + NETWORK_GRACE_PERIOD_MS) {
      return c.json(
        {
          success: false,
          error: 'Autosave rejected: Examination time limit has expired.',
          code: 'EXAM_EXPIRED',
        },
        400
      );
    }

    // 4. Stale autosave detection
    const clientVersion = body.clientVersion || 0;
    if (clientVersion > 0 && clientVersion < attempt.autosaveVersion) {
      return c.json(
        {
          success: false,
          error: 'Conflict: Stale autosave payload detected.',
          code: 'STALE_AUTOSAVE',
          currentVersion: attempt.autosaveVersion,
        },
        409
      );
    }

    // 5. Read snapshot to validate question IDs and option IDs
    const snapshotDoc = await firestore.getDocument<ExamSnapshot>('exam_snapshots', attemptId);
    const validQuestionsMap = buildValidSnapshotQuestionsMap(snapshotDoc?.data?.questions || []);

    const safeAnswers = sanitizeAnswersAgainstSnapshot(attempt.answers, body.answers, validQuestionsMap);

    const safeMarked = Array.isArray(body.markedForReview)
      ? body.markedForReview.filter((id) => typeof id === 'string' && validQuestionsMap.has(id))
      : Array.isArray(attempt.markedForReview)
        ? attempt.markedForReview.filter((id) => typeof id === 'string' && validQuestionsMap.has(id))
        : [];

    const newVersion = attempt.autosaveVersion + 1;
    const saveTime = new Date(now).toISOString();

    const updatedAttempt: ServerExamAttempt = {
      ...attempt,
      answers: safeAnswers,
      markedForReview: safeMarked,
      timeSpentSeconds: typeof body.timeSpentSeconds === 'number' ? Math.max(0, body.timeSpentSeconds) : attempt.timeSpentSeconds,
      autosaveVersion: newVersion,
      lastAutosaveAt: saveTime,
    };

    const write = firestore.buildWrite({
      collection: 'exam_attempts',
      documentId: attemptId,
      data: updatedAttempt,
      precondition: { updateTime: attemptDoc.updateTime },
    });

    await firestore.commitWrites([write]);

    return c.json({
      success: true,
      autosaveVersion: newVersion,
      savedAt: saveTime,
    });
  } catch (err: any) {
    if (err && typeof err === 'object' && err.status === 409) {
      return c.json({ success: false, error: 'Concurrent write conflict.', code: 'CONFLICT' }, 409);
    }
    console.error(`[ACCA Master Autosave Error]: ${sanitizeForLogs(err?.message || 'Unknown error')}`);
    return c.json({ success: false, error: 'Failed to autosave answers.', code: 'AUTOSAVE_FAILED' }, 500);
  }
});

/**
 * POST /api/exams/:attemptId/submit
 * Authoritative Exam Submission & Scoring endpoint.
 * Enforces:
 * - Single atomic submission via Firestore transaction
 * - Idempotency (re-submitting returns existing verified score)
 * - Strict validation of submitted answers against frozen exam snapshot (preserving valid autosaved answers)
 * - Server calculated score against frozen snapshot
 * - 60s network grace period (isLate: true if received within grace, timed_out if past grace)
 * - Atomically updates materialized user statistics (Subphase 3.7)
 */
examsRouter.post('/:attemptId/submit', async (c) => {
  const user = c.get('user');
  const attemptId = c.req.param('attemptId');

  let body: { answers?: Record<string, string>; markedForReview?: string[] };
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }

  const firestore = new FirestoreService(c.env);
  let txId: string | null = null;

  try {
    txId = await firestore.beginTransaction();

    // 1. Read attempt in transaction
    const attemptDoc = await firestore.getDocumentInTransaction<ServerExamAttempt>(
      'exam_attempts',
      attemptId,
      txId
    );

    if (!attemptDoc || !attemptDoc.data) {
      await safeRollback(firestore, txId);
      txId = null;
      return c.json({ success: false, error: 'Exam attempt not found.', code: 'NOT_FOUND' }, 404);
    }

    const attempt = attemptDoc.data;

    // 2. Verify ownership
    if (attempt.userId !== user.uid) {
      await safeRollback(firestore, txId);
      txId = null;
      return c.json({ success: false, error: 'Forbidden.', code: 'FORBIDDEN' }, 403);
    }

    // 3. Idempotent retry: if already submitted, return the existing authoritative result
    if (attempt.status === 'submitted' || attempt.status === 'timed_out') {
      await safeRollback(firestore, txId);
      txId = null;
      return c.json({
        success: true,
        alreadySubmitted: true,
        status: attempt.status,
        isLate: attempt.isLate || false,
        totalMarks: attempt.totalMarks,
        obtainedMarks: attempt.obtainedMarks,
        percentage: attempt.percentage,
        isPassed: attempt.isPassed,
        submittedAt: attempt.submittedAt,
        message: 'This exam was already submitted. Returning verified score.',
      });
    }

    // 4. Timing verification
    const serverReceiptTime = Date.now();
    const deadlineTime = new Date(attempt.deadlineAt).getTime();
    const isLate = serverReceiptTime > deadlineTime && serverReceiptTime <= deadlineTime + NETWORK_GRACE_PERIOD_MS;
    const isPastGrace = serverReceiptTime > deadlineTime + NETWORK_GRACE_PERIOD_MS;

    const finalStatus: 'submitted' | 'timed_out' = isPastGrace ? 'timed_out' : 'submitted';

    // 5. Read all transactional documents (snapshot, user_stats, optional session lock) BEFORE writing
    const lockId = attempt.mockExamId
      ? getActiveSessionLockId(user.uid, attempt.mockExamId, firestore)
      : null;

    const [snapshotDoc, statsDoc, lockDoc] = await Promise.all([
      firestore.getDocumentInTransaction<ExamSnapshot>('exam_snapshots', attemptId, txId),
      firestore.getDocumentInTransaction<any>('user_stats', user.uid, txId),
      lockId
        ? firestore.getDocumentInTransaction<ActiveExamSessionLock>(ACTIVE_SESSION_COLLECTION, lockId, txId)
        : Promise.resolve(null),
    ]);

    if (!snapshotDoc || !snapshotDoc.data) {
      await safeRollback(firestore, txId);
      txId = null;
      return c.json(
        {
          success: false,
          error: 'Frozen exam question snapshot is missing.',
          code: 'SNAPSHOT_MISSING',
        },
        500
      );
    }

    const questions = snapshotDoc.data.questions || [];
    const validQuestionsMap = buildValidSnapshotQuestionsMap(questions);

    // 6. Validate both existing autosaved answers and submitted body answers against frozen snapshot.
    // Preserves valid previously autosaved answers; rejects unknown question IDs and invalid option IDs.
    const finalAnswers = sanitizeAnswersAgainstSnapshot(
      attempt.answers,
      isPastGrace ? undefined : body.answers,
      validQuestionsMap
    );

    const safeMarkedForReview = !isPastGrace && Array.isArray(body.markedForReview)
      ? body.markedForReview.filter((id) => typeof id === 'string' && validQuestionsMap.has(id))
      : Array.isArray(attempt.markedForReview)
        ? attempt.markedForReview.filter((id) => typeof id === 'string' && validQuestionsMap.has(id))
        : [];

    // 7. Server-side authoritative scoring
    const { totalMarks, obtainedMarks, percentage, isPassed } = scoreFrozenExam(
      questions,
      finalAnswers,
      attempt.passPercentage
    );
    const submissionTimestamp = new Date(serverReceiptTime).toISOString();

    const finalizedAttempt: ServerExamAttempt = {
      ...attempt,
      status: finalStatus,
      submittedAt: submissionTimestamp,
      isLate,
      totalMarks,
      obtainedMarks,
      percentage,
      isPassed,
      answers: finalAnswers,
      markedForReview: safeMarkedForReview,
    };

    const attemptWrite = firestore.buildWrite({
      collection: 'exam_attempts',
      documentId: attemptId,
      data: finalizedAttempt,
      precondition: { updateTime: attemptDoc.updateTime },
    });

    const statsWrite = buildUserStatsWrite(
      firestore,
      user.uid,
      attempt.mockExamId,
      percentage,
      submissionTimestamp,
      statsDoc
    );

    const commitWritesList: FirestoreWrite[] = [attemptWrite, statsWrite];

    const lockWrite = buildLockFinalizationWrite(
      firestore,
      lockId,
      lockDoc,
      attemptId,
      finalStatus,
      submissionTimestamp
    );
    if (lockWrite) {
      commitWritesList.push(lockWrite);
    }

    // 8. Commit transaction atomically
    await firestore.commitTransaction(txId, commitWritesList);
    txId = null;

    return c.json({
      success: true,
      status: finalStatus,
      isLate,
      totalMarks,
      obtainedMarks,
      percentage,
      isPassed,
      submittedAt: submissionTimestamp,
    });
  } catch (err: any) {
    await safeRollback(firestore, txId);
    txId = null;

    if (err && typeof err === 'object' && err.status === 409) {
      console.warn(`[ACCA Master Exam Submit] Concurrent submission race for attempt "${attemptId}".`);
      return c.json({ success: true, message: 'Submission already processed.' });
    }

    console.error(`[ACCA Master Exam Submit Error]: ${sanitizeForLogs(err?.message || 'Unknown error')}`);
    return c.json({ success: false, error: 'Exam submission failed.', code: 'SUBMISSION_FAILED' }, 500);
  }
});

/**
 * GET /api/exams/:attemptId/result
 * Retrieves full verified results and review questions (including explanations and correct answers).
 * Only accessible after submission or timeout.
 */
examsRouter.get('/:attemptId/result', async (c) => {
  const user = c.get('user');
  const attemptId = c.req.param('attemptId');
  const firestore = new FirestoreService(c.env);

  try {
    const attemptDoc = await firestore.getDocument<ServerExamAttempt>('exam_attempts', attemptId);
    if (!attemptDoc || !attemptDoc.data) {
      return c.json({ success: false, error: 'Exam attempt not found.', code: 'NOT_FOUND' }, 404);
    }

    const attempt = attemptDoc.data;
    if (attempt.userId !== user.uid) {
      return c.json({ success: false, error: 'Forbidden.', code: 'FORBIDDEN' }, 403);
    }

    if (attempt.status !== 'submitted' && attempt.status !== 'timed_out') {
      return c.json(
        {
          success: false,
          error: 'Review is only available after final submission or timeout.',
          code: 'EXAM_NOT_COMPLETED',
        },
        400
      );
    }

    const snapshotDoc = await firestore.getDocument<ExamSnapshot>('exam_snapshots', attemptId);
    return c.json({
      success: true,
      attempt,
      reviewQuestions: snapshotDoc?.data?.questions || [],
    });
  } catch (err: any) {
    console.error(`[ACCA Master Exam Result Error]: ${sanitizeForLogs(err?.message || 'Unknown error')}`);
    return c.json({ success: false, error: 'Failed to retrieve exam results.', code: 'RESULT_FAILED' }, 500);
  }
});
