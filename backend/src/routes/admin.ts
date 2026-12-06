import { Hono, MiddlewareHandler } from 'hono';
import { Env, Variables } from '../types/env';
import { requireAuth } from '../middleware/auth';
import { requireAdmin } from '../middleware/admin';
import { buildRateLimitErrorResponse, checkRateLimit } from '../middleware/rateLimit';
import { FirestoreService } from '../services/firestore';
import { executeAdminBootstrap } from '../scripts/bootstrap-admin';
import { sanitizeForLogs } from '../middleware/errorHandler';

export const adminRouter = new Hono<{ Bindings: Env; Variables: Variables }>();

const createAdminRateLimitMiddleware = (
  policyPrefix: 'admin_general' | 'admin_sensitive',
  maxRequests: number,
  windowSeconds: number,
  exceededMessage: string
): MiddlewareHandler<{ Bindings: Env; Variables: Variables }> => {
  return async (c, next) => {
    const admin = c.get('admin');
    if (!admin || !admin.uid) {
      return c.json(
        {
          success: false,
          error: 'Authentication required.',
          code: 'UNAUTHORIZED',
        },
        401
      );
    }

    const rateLimitResult = await checkRateLimit(c, `${policyPrefix}:uid:${admin.uid}`, maxRequests, windowSeconds);
    const limitRes = buildRateLimitErrorResponse(c, rateLimitResult, exceededMessage);
    if (limitRes) return limitRes;

    await next();
  };
};

const enforceSensitiveAdminRateLimit = createAdminRateLimitMiddleware(
  'admin_sensitive',
  10,
  60,
  'Rate limit exceeded: Too many sensitive administrative operations. Please wait before retrying.'
);

// All admin management endpoints strictly require valid authentication, active admin registry status,
// and then general admin rate limiting (120 requests / 60s per authenticated admin UID).
adminRouter.use('*', requireAuth());
adminRouter.use('*', requireAdmin());
adminRouter.use(
  '*',
  createAdminRateLimitMiddleware(
    'admin_general',
    120,
    60,
    'Rate limit exceeded: Too many administrative requests. Please slow down.'
  )
);

const MAX_CSV_IMPORT_ITEMS = 100;

interface ValidatedQuestionOption {
  id: string;
  text: string;
  [key: string]: unknown;
}

function validateAndNormalizeOptions(
  rawOptions: unknown,
  itemLabel: string = 'Question'
):
  | { ok: true; options: ValidatedQuestionOption[]; optionIds: Set<string> }
  | { ok: false; error: string; code: 'VALIDATION_FAILED' | 'INVALID_OPTIONS' } {
  if (!Array.isArray(rawOptions) || rawOptions.length < 2) {
    return {
      ok: false,
      error: `${itemLabel} requires at least 2 options.`,
      code: 'VALIDATION_FAILED',
    };
  }

  const normalizedOptions: ValidatedQuestionOption[] = [];
  const optionIds = new Set<string>();

  for (let i = 0; i < rawOptions.length; i++) {
    const opt = rawOptions[i];
    if (
      !opt ||
      typeof opt !== 'object' ||
      Array.isArray(opt) ||
      typeof (opt as any).id !== 'string' ||
      (opt as any).id.trim().length === 0 ||
      typeof (opt as any).text !== 'string' ||
      (opt as any).text.trim().length === 0
    ) {
      return {
        ok: false,
        error: `${itemLabel}: option at index ${i} must include non-empty string "id" and "text" fields.`,
        code: 'INVALID_OPTIONS',
      };
    }

    const cleanId = (opt as any).id.trim().toUpperCase();
    if (optionIds.has(cleanId)) {
      return {
        ok: false,
        error: `${itemLabel}: duplicate option ID "${cleanId}" is not allowed.`,
        code: 'INVALID_OPTIONS',
      };
    }

    optionIds.add(cleanId);
    normalizedOptions.push({
      ...(opt as Record<string, unknown>),
      id: cleanId,
      text: (opt as any).text.trim(),
    });
  }

  return { ok: true, options: normalizedOptions, optionIds };
}

function validateAnswerKeySelection(
  rawCorrectOptionId: unknown,
  validOptionIds: Set<string>,
  itemLabel: string = 'Question'
):
  | { ok: true; correctOptionId: string }
  | { ok: false; error: string; code: 'MISSING_ANSWER_KEY' | 'INVALID_ANSWER_KEY' } {
  if (typeof rawCorrectOptionId !== 'string' || rawCorrectOptionId.trim().length === 0) {
    return {
      ok: false,
      error: `${itemLabel}: correctOptionId is required and cannot be empty.`,
      code: 'MISSING_ANSWER_KEY',
    };
  }

  const cleanCorrect = rawCorrectOptionId.trim().toUpperCase();
  if (!validOptionIds.has(cleanCorrect)) {
    return {
      ok: false,
      error: `${itemLabel}: correctOptionId "${cleanCorrect}" does not match any provided option ID.`,
      code: 'INVALID_ANSWER_KEY',
    };
  }

  return { ok: true, correctOptionId: cleanCorrect };
}

// --- 1. QUESTION MANAGEMENT ---

/**
 * POST /api/admin/questions
 * Creates a new question with private answer key stored securely in question_answers.
 */
adminRouter.post('/questions', async (c) => {
  const admin = c.get('admin');
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  const { id, paperId, topicId, text, options, marks, difficulty, correctOptionId, explanation } = body;

  if (
    typeof paperId !== 'string' ||
    paperId.trim().length === 0 ||
    typeof text !== 'string' ||
    text.trim().length === 0
  ) {
    return c.json(
      {
        success: false,
        error: 'Question requires paperId, text, and at least 2 options.',
        code: 'VALIDATION_FAILED',
      },
      400
    );
  }

  const optionsValidation = validateAndNormalizeOptions(options, 'Question');
  if (!optionsValidation.ok) {
    return c.json(
      {
        success: false,
        error: optionsValidation.error,
        code: optionsValidation.code,
      },
      400
    );
  }

  const answerValidation = validateAnswerKeySelection(
    correctOptionId,
    optionsValidation.optionIds,
    'Question'
  );
  if (!answerValidation.ok) {
    return c.json(
      {
        success: false,
        error: answerValidation.error,
        code: answerValidation.code,
      },
      400
    );
  }

  const firestore = new FirestoreService(c.env);
  const qId = id && typeof id === 'string' && id.trim().length > 0
    ? firestore.sanitizePathSegment(id.trim(), 'questionId')
    : `q_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

  const now = new Date().toISOString();

  // Public question data (no answers)
  const publicQuestion = {
    id: qId,
    paperId: paperId.trim(),
    topicId: typeof topicId === 'string' ? topicId.trim() : '',
    text: text.trim(),
    options: optionsValidation.options,
    marks: Number(marks) || 2,
    difficulty: difficulty || 'medium',
    status: 'active',
    isArchived: false,
    createdAt: now,
    updatedAt: now,
  };

  // Private answer document
  const answerRecord = {
    questionId: qId,
    correctOptionId: answerValidation.correctOptionId,
    explanation: typeof explanation === 'string' ? explanation.trim() : '',
    updatedAt: now,
  };

  const qWrite = firestore.buildWrite({
    collection: 'questions',
    documentId: qId,
    data: publicQuestion,
  });

  const aWrite = firestore.buildWrite({
    collection: 'question_answers',
    documentId: qId,
    data: answerRecord,
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_q_create_${qId}_${Date.now()}`,
    data: {
      action: 'QUESTION_CREATED',
      targetId: qId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([qWrite, aWrite, auditWrite]);

  return c.json({ success: true, id: qId, message: 'Question created successfully.' });
});

/**
 * PUT /api/admin/questions/:id
 * Updates question fields and answer keys without mutating frozen historical snapshots.
 */
adminRouter.put('/questions/:id', async (c) => {
  const admin = c.get('admin');
  const id = c.req.param('id');
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  if (body.paperId !== undefined && (typeof body.paperId !== 'string' || body.paperId.trim().length === 0)) {
    return c.json({ success: false, error: 'paperId must be a non-empty string.', code: 'VALIDATION_FAILED' }, 400);
  }

  if (body.text !== undefined && (typeof body.text !== 'string' || body.text.trim().length === 0)) {
    return c.json({ success: false, error: 'text must be a non-empty string.', code: 'VALIDATION_FAILED' }, 400);
  }

  let validatedOptions: ValidatedQuestionOption[] | undefined;
  let updatedOptionIds: Set<string> | undefined;
  if (body.options !== undefined) {
    const optionsValidation = validateAndNormalizeOptions(body.options, 'Question');
    if (!optionsValidation.ok) {
      return c.json(
        {
          success: false,
          error: optionsValidation.error,
          code: optionsValidation.code,
        },
        400
      );
    }
    validatedOptions = optionsValidation.options;
    updatedOptionIds = optionsValidation.optionIds;
  }

  const firestore = new FirestoreService(c.env);
  const cleanId = firestore.sanitizePathSegment(id, 'questionId');

  const existingQ = await firestore.getDocument<any>('questions', cleanId);
  if (!existingQ || !existingQ.data) {
    return c.json({ success: false, error: 'Question not found.', code: 'NOT_FOUND' }, 404);
  }

  const effectiveOptionIds =
    updatedOptionIds ??
    new Set(
      (Array.isArray(existingQ.data.options) ? existingQ.data.options : [])
        .filter((opt: any) => opt && typeof opt.id === 'string' && opt.id.trim().length > 0)
        .map((opt: any) => opt.id.trim().toUpperCase())
    );

  const now = new Date().toISOString();
  const writes = [];

  const publicUpdates: any = { ...body, updatedAt: now };
  delete publicUpdates.correctOptionId;
  delete publicUpdates.explanation;
  delete publicUpdates.id;
  if (validatedOptions !== undefined) {
    publicUpdates.options = validatedOptions;
  }
  if (typeof publicUpdates.paperId === 'string') {
    publicUpdates.paperId = publicUpdates.paperId.trim();
  }
  if (typeof publicUpdates.text === 'string') {
    publicUpdates.text = publicUpdates.text.trim();
  }

  const qWrite = firestore.buildWrite({
    collection: 'questions',
    documentId: cleanId,
    data: { ...existingQ.data, ...publicUpdates },
    precondition: { updateTime: existingQ.updateTime },
  });
  writes.push(qWrite);

  if (body.options !== undefined || body.correctOptionId !== undefined || body.explanation !== undefined) {
    const existingAns = await firestore.getDocument<any>('question_answers', cleanId);
    const candidateCorrect =
      body.correctOptionId !== undefined
        ? body.correctOptionId
        : existingAns?.data?.correctOptionId;

    const answerValidation = validateAnswerKeySelection(
      candidateCorrect,
      effectiveOptionIds,
      'Question'
    );
    if (!answerValidation.ok) {
      return c.json(
        {
          success: false,
          error: answerValidation.error,
          code: answerValidation.code,
        },
        400
      );
    }

    if (body.correctOptionId !== undefined || body.explanation !== undefined) {
      const ansUpdates = {
        questionId: cleanId,
        correctOptionId: answerValidation.correctOptionId,
        explanation:
          body.explanation !== undefined
            ? typeof body.explanation === 'string'
              ? body.explanation.trim()
              : ''
            : existingAns?.data?.explanation || '',
        updatedAt: now,
      };

      const aWrite = firestore.buildWrite({
        collection: 'question_answers',
        documentId: cleanId,
        data: ansUpdates,
        ...(existingAns?.updateTime ? { precondition: { updateTime: existingAns.updateTime } } : {}),
      });
      writes.push(aWrite);
    }
  }

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_q_update_${cleanId}_${Date.now()}`,
    data: {
      action: 'QUESTION_UPDATED',
      targetId: cleanId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });
  writes.push(auditWrite);

  await firestore.commitWrites(writes);

  return c.json({ success: true, id: cleanId, message: 'Question updated successfully.' });
});

/**
 * DELETE /api/admin/questions/:id
 * Soft Deletion / Archival:
 * Marks question as archived/inactive so historical exam snapshots and attempts remain fully intact.
 */
adminRouter.delete('/questions/:id', enforceSensitiveAdminRateLimit, async (c) => {
  const admin = c.get('admin');
  const id = c.req.param('id');
  const firestore = new FirestoreService(c.env);
  const cleanId = firestore.sanitizePathSegment(id, 'questionId');

  const existingQ = await firestore.getDocument<any>('questions', cleanId);
  if (!existingQ || !existingQ.data) {
    return c.json({ success: false, error: 'Question not found.', code: 'NOT_FOUND' }, 404);
  }

  const now = new Date().toISOString();

  // Soft deletion: marks isArchived: true, status: 'inactive'
  const archiveUpdate = {
    ...existingQ.data,
    isArchived: true,
    status: 'inactive',
    archivedAt: now,
    archivedBy: admin?.uid || 'admin',
    updatedAt: now,
  };

  const qWrite = firestore.buildWrite({
    collection: 'questions',
    documentId: cleanId,
    data: archiveUpdate,
    precondition: { updateTime: existingQ.updateTime },
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_q_archive_${cleanId}_${Date.now()}`,
    data: {
      action: 'QUESTION_ARCHIVED',
      targetId: cleanId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([qWrite, auditWrite]);

  return c.json({
    success: true,
    id: cleanId,
    message: 'Question archived successfully. Historical attempts and snapshots preserved.',
  });
});

/**
 * POST /api/admin/questions/import
 * Server-side validated bulk import of questions.
 * Rejects oversized batches, malformed options, or missing fields.
 */
adminRouter.post('/questions/import', enforceSensitiveAdminRateLimit, async (c) => {
  const admin = c.get('admin');
  let body: { questions?: any[] };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  const rawQuestions = body.questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    return c.json({ success: false, error: 'questions array is required.', code: 'VALIDATION_FAILED' }, 400);
  }

  if (rawQuestions.length > MAX_CSV_IMPORT_ITEMS) {
    return c.json(
      {
        success: false,
        error: `Import exceeds maximum limit of ${MAX_CSV_IMPORT_ITEMS} questions per batch.`,
        code: 'PAYLOAD_TOO_LARGE',
      },
      413
    );
  }

  const firestore = new FirestoreService(c.env);
  const now = new Date().toISOString();
  const writes = [];

  for (let i = 0; i < rawQuestions.length; i++) {
    const q = rawQuestions[i];
    const itemLabel = `Question at index ${i}`;
    if (
      !q ||
      typeof q !== 'object' ||
      Array.isArray(q) ||
      typeof q.text !== 'string' ||
      q.text.trim().length === 0 ||
      typeof q.paperId !== 'string' ||
      q.paperId.trim().length === 0
    ) {
      return c.json(
        {
          success: false,
          error: `${itemLabel} is invalid (requires non-empty text, paperId, and at least 2 options).`,
          code: 'VALIDATION_FAILED',
        },
        400
      );
    }

    const optionsValidation = validateAndNormalizeOptions(q.options, itemLabel);
    if (!optionsValidation.ok) {
      return c.json(
        {
          success: false,
          error: optionsValidation.error,
          code: optionsValidation.code,
        },
        400
      );
    }

    const answerValidation = validateAnswerKeySelection(
      q.correctOptionId,
      optionsValidation.optionIds,
      itemLabel
    );
    if (!answerValidation.ok) {
      return c.json(
        {
          success: false,
          error: answerValidation.error,
          code: answerValidation.code,
        },
        400
      );
    }

    const qId = q.id && typeof q.id === 'string' && q.id.trim().length > 0
      ? firestore.sanitizePathSegment(q.id.trim(), 'questionId')
      : `q_imp_${Date.now()}_${i}`;

    const publicQ = {
      id: qId,
      paperId: q.paperId.trim(),
      topicId: typeof q.topicId === 'string' ? q.topicId.trim() : '',
      text: q.text.trim(),
      options: optionsValidation.options,
      marks: Number(q.marks) || 2,
      difficulty: q.difficulty || 'medium',
      status: 'active',
      isArchived: false,
      createdAt: now,
      updatedAt: now,
    };

    const ansQ = {
      questionId: qId,
      correctOptionId: answerValidation.correctOptionId,
      explanation: typeof q.explanation === 'string' ? q.explanation.trim() : '',
      updatedAt: now,
    };

    writes.push(
      firestore.buildWrite({ collection: 'questions', documentId: qId, data: publicQ }),
      firestore.buildWrite({ collection: 'question_answers', documentId: qId, data: ansQ })
    );
  }

  writes.push(
    firestore.buildWrite({
      collection: 'audit_logs',
      documentId: `audit_import_${Date.now()}`,
      data: {
        action: 'QUESTIONS_IMPORTED',
        count: rawQuestions.length,
        performedBy: admin?.uid || 'admin',
        timestamp: now,
      },
    })
  );

  await firestore.commitWrites(writes);

  return c.json({
    success: true,
    importedCount: rawQuestions.length,
    message: `Successfully imported ${rawQuestions.length} questions.`,
  });
});

// --- 2. STUDENT STATUS MANAGEMENT ---

/**
 * PUT /api/admin/students/:uid/status
 * Updates student account status (active | inactive).
 */
adminRouter.put('/students/:uid/status', enforceSensitiveAdminRateLimit, async (c) => {
  const admin = c.get('admin');
  const uid = c.req.param('uid');
  let body: { status?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  const { status } = body;
  if (status !== 'active' && status !== 'inactive') {
    return c.json(
      {
        success: false,
        error: 'Status must be "active" or "inactive".',
        code: 'INVALID_STATUS',
      },
      400
    );
  }

  const firestore = new FirestoreService(c.env);
  const cleanUid = firestore.sanitizePathSegment(uid, 'userId');
  const userDoc = await firestore.getDocument<any>('users', cleanUid);

  if (!userDoc || !userDoc.data) {
    return c.json({ success: false, error: 'Student account not found.', code: 'NOT_FOUND' }, 404);
  }

  const now = new Date().toISOString();
  const updatedUser = {
    ...userDoc.data,
    status,
    updatedAt: now,
  };

  const userWrite = firestore.buildWrite({
    collection: 'users',
    documentId: cleanUid,
    data: updatedUser,
    precondition: { updateTime: userDoc.updateTime },
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_user_status_${cleanUid}_${Date.now()}`,
    data: {
      action: 'STUDENT_STATUS_UPDATED',
      targetUid: cleanUid,
      newStatus: status,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([userWrite, auditWrite]);

  return c.json({
    success: true,
    uid: cleanUid,
    status,
    message: `Student account status updated to ${status}.`,
  });
});

// --- 3. ADMIN REGISTRY MANAGEMENT ---

/**
 * POST /api/admin/admins
 * Provisions a new administrator via the authoritative registry.
 */
adminRouter.post('/admins', enforceSensitiveAdminRateLimit, async (c) => {
  const admin = c.get('admin');
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  const { uid, email, notes } = body;
  try {
    const result = await executeAdminBootstrap(
      {
        uid,
        email,
        confirm: true,
        notes,
        operatorId: admin?.uid || 'admin',
      },
      c.env
    );

    return c.json({
      success: true,
      result,
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message, code: 'BOOTSTRAP_FAILED' }, 400);
  }
});

/**
 * POST /api/admin/admins/:uid/revoke
 * Revokes administrator privileges immediately in the authoritative registry.
 */
adminRouter.post('/admins/:uid/revoke', enforceSensitiveAdminRateLimit, async (c) => {
  const admin = c.get('admin');
  const uid = c.req.param('uid');
  let body: any = {};
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }

  try {
    const result = await executeAdminBootstrap(
      {
        uid,
        email: 'revocation@accamaster.com',
        confirm: true,
        revoke: true,
        notes: body.notes,
        operatorId: admin?.uid || 'admin',
      },
      c.env
    );

    return c.json({
      success: true,
      result,
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message, code: 'REVOCATION_FAILED' }, 400);
  }
});

// --- 4. ACCA PAPERS MANAGEMENT (SEC-01) ---

/**
 * GET /api/admin/papers
 * Retrieves all ACCA papers from authoritative Firestore catalog.
 */
adminRouter.get('/papers', async (c) => {
  const firestore = new FirestoreService(c.env);
  try {
    const results = await firestore.runQuery<any>({
      from: [{ collectionId: 'papers' }],
    });
    const papers = results
      .map((r) => r.data)
      .filter(Boolean)
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));

    return c.json({ success: true, papers });
  } catch (err: any) {
    console.error(`[Admin Papers GET Error]: ${sanitizeForLogs(err?.message || 'Unknown error')}`);
    return c.json({ success: false, error: 'Failed to retrieve papers catalog.', code: 'QUERY_FAILED' }, 500);
  }
});

/**
 * POST /api/admin/papers
 * Creates a new ACCA paper with audit logging.
 */
adminRouter.post('/papers', async (c) => {
  const admin = c.get('admin');
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  const { id, code, name, category, level, shortDescription, fullDescription, iconName, totalTopics, totalQuestions, examDurationMinutes, passPercentage, isActive, order } = body;

  if (!id || !code || !name) {
    return c.json({ success: false, error: 'Paper requires id, code, and name.', code: 'VALIDATION_FAILED' }, 400);
  }

  const firestore = new FirestoreService(c.env);
  const cleanId = firestore.sanitizePathSegment(String(id).trim().toLowerCase(), 'paperId');
  const now = new Date().toISOString();

  const paperData = {
    id: cleanId,
    code: String(code).trim().toUpperCase(),
    name: String(name).trim(),
    category: category || 'foundation',
    level: level || 'Foundations in Accountancy',
    shortDescription: String(shortDescription || '').trim(),
    fullDescription: String(fullDescription || '').trim(),
    iconName: String(iconName || 'BookOpen').trim(),
    totalTopics: Number(totalTopics) || 0,
    totalQuestions: Number(totalQuestions) || 0,
    examDurationMinutes: Number(examDurationMinutes) || 120,
    passPercentage: Number(passPercentage) || 50,
    isActive: isActive !== false,
    order: Number(order) || 1,
    createdAt: now,
    updatedAt: now,
  };

  const paperWrite = firestore.buildWrite({
    collection: 'papers',
    documentId: cleanId,
    data: paperData,
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_paper_create_${cleanId}_${Date.now()}`,
    data: {
      action: 'PAPER_CREATED',
      targetId: cleanId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([paperWrite, auditWrite]);

  return c.json({ success: true, id: cleanId, message: 'Paper created successfully.' });
});

/**
 * PUT /api/admin/papers/:id
 * Updates an existing ACCA paper with updateTime precondition and audit logging.
 */
adminRouter.put('/papers/:id', async (c) => {
  const admin = c.get('admin');
  const id = c.req.param('id');
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  const firestore = new FirestoreService(c.env);
  const cleanId = firestore.sanitizePathSegment(id, 'paperId');
  const existingDoc = await firestore.getDocument<any>('papers', cleanId);

  if (!existingDoc || !existingDoc.data) {
    return c.json({ success: false, error: 'Paper not found.', code: 'NOT_FOUND' }, 404);
  }

  const now = new Date().toISOString();
  const updates = { ...existingDoc.data, ...body, id: cleanId, updatedAt: now };

  const paperWrite = firestore.buildWrite({
    collection: 'papers',
    documentId: cleanId,
    data: updates,
    precondition: { updateTime: existingDoc.updateTime },
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_paper_update_${cleanId}_${Date.now()}`,
    data: {
      action: 'PAPER_UPDATED',
      targetId: cleanId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([paperWrite, auditWrite]);

  return c.json({ success: true, id: cleanId, message: 'Paper updated successfully.' });
});

/**
 * DELETE /api/admin/papers/:id
 * Deletes an ACCA paper from catalog.
 */
adminRouter.delete('/papers/:id', enforceSensitiveAdminRateLimit, async (c) => {
  const admin = c.get('admin');
  const id = c.req.param('id');
  const firestore = new FirestoreService(c.env);
  const cleanId = firestore.sanitizePathSegment(id, 'paperId');

  const existingDoc = await firestore.getDocument<any>('papers', cleanId);
  if (!existingDoc || !existingDoc.data) {
    return c.json({ success: false, error: 'Paper not found.', code: 'NOT_FOUND' }, 404);
  }

  const now = new Date().toISOString();
  const deleteWrite = firestore.buildDeleteWrite({
    collection: 'papers',
    documentId: cleanId,
    precondition: { updateTime: existingDoc.updateTime },
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_paper_delete_${cleanId}_${Date.now()}`,
    data: {
      action: 'PAPER_DELETED',
      targetId: cleanId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([deleteWrite, auditWrite]);

  return c.json({ success: true, id: cleanId, message: 'Paper deleted successfully.' });
});

// --- 5. TOPICS MANAGEMENT (SEC-01) ---

/**
 * GET /api/admin/topics
 * Retrieves syllabus topics, optionally filtered by paperId.
 */
adminRouter.get('/topics', async (c) => {
  const firestore = new FirestoreService(c.env);
  const paperId = c.req.query('paperId');

  try {
    const query: any = { from: [{ collectionId: 'topics' }] };
    if (paperId && paperId.trim().length > 0) {
      query.where = {
        fieldFilter: {
          field: { fieldPath: 'paperId' },
          op: 'EQUAL',
          value: { stringValue: paperId.trim().toLowerCase() },
        },
      };
    }

    const results = await firestore.runQuery<any>(query);
    const topics = results
      .map((r) => r.data)
      .filter(Boolean)
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));

    return c.json({ success: true, topics });
  } catch (err: any) {
    console.error(`[Admin Topics GET Error]: ${sanitizeForLogs(err?.message || 'Unknown error')}`);
    return c.json({ success: false, error: 'Failed to retrieve topics.', code: 'QUERY_FAILED' }, 500);
  }
});

/**
 * POST /api/admin/topics
 * Creates a new syllabus topic.
 */
adminRouter.post('/topics', async (c) => {
  const admin = c.get('admin');
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  const { id, paperId, name, code, description, order, difficultyLevel, questionCount, isActive } = body;

  if (!paperId || !name) {
    return c.json({ success: false, error: 'Topic requires paperId and name.', code: 'VALIDATION_FAILED' }, 400);
  }

  const firestore = new FirestoreService(c.env);
  const topicId = id && typeof id === 'string' && id.trim().length > 0
    ? firestore.sanitizePathSegment(id.trim(), 'topicId')
    : `${String(paperId).trim().toLowerCase()}-t${Date.now().toString(36)}`;

  const now = new Date().toISOString();
  const topicData = {
    id: topicId,
    paperId: String(paperId).trim().toLowerCase(),
    name: String(name).trim(),
    code: String(code || `TOPIC-${Date.now().toString(36)}`).trim(),
    description: String(description || '').trim(),
    order: Number(order) || 1,
    difficultyLevel: difficultyLevel || 'introductory',
    questionCount: Number(questionCount) || 0,
    isActive: isActive !== false,
    createdAt: now,
    updatedAt: now,
  };

  const topicWrite = firestore.buildWrite({
    collection: 'topics',
    documentId: topicId,
    data: topicData,
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_topic_create_${topicId}_${Date.now()}`,
    data: {
      action: 'TOPIC_CREATED',
      targetId: topicId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([topicWrite, auditWrite]);

  return c.json({ success: true, id: topicId, message: 'Topic created successfully.' });
});

/**
 * PUT /api/admin/topics/:id
 * Updates an existing syllabus topic with updateTime precondition.
 */
adminRouter.put('/topics/:id', async (c) => {
  const admin = c.get('admin');
  const id = c.req.param('id');
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  const firestore = new FirestoreService(c.env);
  const cleanId = firestore.sanitizePathSegment(id, 'topicId');
  const existingDoc = await firestore.getDocument<any>('topics', cleanId);

  if (!existingDoc || !existingDoc.data) {
    return c.json({ success: false, error: 'Topic not found.', code: 'NOT_FOUND' }, 404);
  }

  const now = new Date().toISOString();
  const updates = { ...existingDoc.data, ...body, id: cleanId, updatedAt: now };

  const topicWrite = firestore.buildWrite({
    collection: 'topics',
    documentId: cleanId,
    data: updates,
    precondition: { updateTime: existingDoc.updateTime },
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_topic_update_${cleanId}_${Date.now()}`,
    data: {
      action: 'TOPIC_UPDATED',
      targetId: cleanId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([topicWrite, auditWrite]);

  return c.json({ success: true, id: cleanId, message: 'Topic updated successfully.' });
});

/**
 * DELETE /api/admin/topics/:id
 * Deletes a syllabus topic.
 */
adminRouter.delete('/topics/:id', enforceSensitiveAdminRateLimit, async (c) => {
  const admin = c.get('admin');
  const id = c.req.param('id');
  const firestore = new FirestoreService(c.env);
  const cleanId = firestore.sanitizePathSegment(id, 'topicId');

  const existingDoc = await firestore.getDocument<any>('topics', cleanId);
  if (!existingDoc || !existingDoc.data) {
    return c.json({ success: false, error: 'Topic not found.', code: 'NOT_FOUND' }, 404);
  }

  const now = new Date().toISOString();
  const deleteWrite = firestore.buildDeleteWrite({
    collection: 'topics',
    documentId: cleanId,
    precondition: { updateTime: existingDoc.updateTime },
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_topic_delete_${cleanId}_${Date.now()}`,
    data: {
      action: 'TOPIC_DELETED',
      targetId: cleanId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([deleteWrite, auditWrite]);

  return c.json({ success: true, id: cleanId, message: 'Topic deleted successfully.' });
});

// --- 6. MOCK EXAMS MANAGEMENT (SEC-01) ---

/**
 * GET /api/admin/mock-exams
 * Retrieves mock examinations, optionally filtered by paperId.
 */
adminRouter.get('/mock-exams', async (c) => {
  const firestore = new FirestoreService(c.env);
  const paperId = c.req.query('paperId');

  try {
    const query: any = { from: [{ collectionId: 'mock_exams' }] };
    if (paperId && paperId.trim().length > 0) {
      query.where = {
        fieldFilter: {
          field: { fieldPath: 'paperId' },
          op: 'EQUAL',
          value: { stringValue: paperId.trim().toLowerCase() },
        },
      };
    }

    const results = await firestore.runQuery<any>(query);
    const mockExams = results.map((r) => r.data).filter(Boolean);

    return c.json({ success: true, mockExams });
  } catch (err: any) {
    console.error(`[Admin MockExams GET Error]: ${sanitizeForLogs(err?.message || 'Unknown error')}`);
    return c.json({ success: false, error: 'Failed to retrieve mock exams.', code: 'QUERY_FAILED' }, 500);
  }
});

/**
 * POST /api/admin/mock-exams
 * Creates and publishes a new mock examination.
 */
adminRouter.post('/mock-exams', async (c) => {
  const admin = c.get('admin');
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  const { id, paperId, title, description, durationMinutes, totalMarks, passMarks, passPercentage, totalQuestions, questionIds, isPublished, difficulty } = body;

  if (!paperId || !title) {
    return c.json({ success: false, error: 'Mock exam requires paperId and title.', code: 'VALIDATION_FAILED' }, 400);
  }

  const firestore = new FirestoreService(c.env);
  const examId = id && typeof id === 'string' && id.trim().length > 0
    ? firestore.sanitizePathSegment(id.trim(), 'mockExamId')
    : `${String(paperId).trim().toLowerCase()}-mock-${Date.now().toString(36)}`;

  const now = new Date().toISOString();
  const qList = Array.isArray(questionIds) ? questionIds : [];
  const totQ = Number(totalQuestions) || qList.length || 10;
  const totM = Number(totalMarks) || totQ * 2;
  const passPct = Number(passPercentage) || 50;
  const passM = Number(passMarks) || Math.round(totM * (passPct / 100));

  const mockData = {
    id: examId,
    paperId: String(paperId).trim().toLowerCase(),
    title: String(title).trim(),
    description: String(description || 'Full-scope timed examination simulation.').trim(),
    durationMinutes: Number(durationMinutes) || 60,
    totalQuestions: totQ,
    totalMarks: totM,
    passMarks: passM,
    passPercentage: passPct,
    questionIds: qList,
    isPublished: isPublished !== false,
    difficulty: difficulty || 'standard',
    createdAt: now,
    updatedAt: now,
  };

  const mockWrite = firestore.buildWrite({
    collection: 'mock_exams',
    documentId: examId,
    data: mockData,
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_mock_create_${examId}_${Date.now()}`,
    data: {
      action: 'MOCK_EXAM_CREATED',
      targetId: examId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([mockWrite, auditWrite]);

  return c.json({ success: true, id: examId, message: 'Mock exam created successfully.' });
});

/**
 * PUT /api/admin/mock-exams/:id
 * Updates an existing mock examination with updateTime precondition.
 */
adminRouter.put('/mock-exams/:id', async (c) => {
  const admin = c.get('admin');
  const id = c.req.param('id');
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  const firestore = new FirestoreService(c.env);
  const cleanId = firestore.sanitizePathSegment(id, 'mockExamId');
  const existingDoc = await firestore.getDocument<any>('mock_exams', cleanId);

  if (!existingDoc || !existingDoc.data) {
    return c.json({ success: false, error: 'Mock exam not found.', code: 'NOT_FOUND' }, 404);
  }

  const now = new Date().toISOString();
  const updates = { ...existingDoc.data, ...body, id: cleanId, updatedAt: now };

  const mockWrite = firestore.buildWrite({
    collection: 'mock_exams',
    documentId: cleanId,
    data: updates,
    precondition: { updateTime: existingDoc.updateTime },
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_mock_update_${cleanId}_${Date.now()}`,
    data: {
      action: 'MOCK_EXAM_UPDATED',
      targetId: cleanId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([mockWrite, auditWrite]);

  return c.json({ success: true, id: cleanId, message: 'Mock exam updated successfully.' });
});

/**
 * DELETE /api/admin/mock-exams/:id
 * Deletes a mock examination.
 */
adminRouter.delete('/mock-exams/:id', enforceSensitiveAdminRateLimit, async (c) => {
  const admin = c.get('admin');
  const id = c.req.param('id');
  const firestore = new FirestoreService(c.env);
  const cleanId = firestore.sanitizePathSegment(id, 'mockExamId');

  const existingDoc = await firestore.getDocument<any>('mock_exams', cleanId);
  if (!existingDoc || !existingDoc.data) {
    return c.json({ success: false, error: 'Mock exam not found.', code: 'NOT_FOUND' }, 404);
  }

  const now = new Date().toISOString();
  const deleteWrite = firestore.buildDeleteWrite({
    collection: 'mock_exams',
    documentId: cleanId,
    precondition: { updateTime: existingDoc.updateTime },
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_mock_delete_${cleanId}_${Date.now()}`,
    data: {
      action: 'MOCK_EXAM_DELETED',
      targetId: cleanId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([deleteWrite, auditWrite]);

  return c.json({ success: true, id: cleanId, message: 'Mock exam deleted successfully.' });
});

// --- 7. LEARNING RESOURCES MANAGEMENT (SEC-01) ---

/**
 * GET /api/admin/resources
 * Retrieves learning resources, optionally filtered by paperId or category.
 */
adminRouter.get('/resources', async (c) => {
  const firestore = new FirestoreService(c.env);
  const paperId = c.req.query('paperId');
  const category = c.req.query('category');

  try {
    const results = await firestore.runQuery<any>({
      from: [{ collectionId: 'resources' }],
    });
    let resources = results.map((r) => r.data).filter(Boolean);

    if (paperId && paperId.trim().length > 0) {
      resources = resources.filter((r) => String(r.paperId).toLowerCase() === paperId.trim().toLowerCase());
    }
    if (category && category.trim().length > 0) {
      resources = resources.filter((r) => String(r.category) === category.trim());
    }

    return c.json({ success: true, resources });
  } catch (err: any) {
    console.error(`[Admin Resources GET Error]: ${sanitizeForLogs(err?.message || 'Unknown error')}`);
    return c.json({ success: false, error: 'Failed to retrieve learning resources.', code: 'QUERY_FAILED' }, 500);
  }
});

/**
 * POST /api/admin/resources
 * Creates a new learning resource.
 */
adminRouter.post('/resources', async (c) => {
  const admin = c.get('admin');
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  const { id, title, category, paperId, topicId, description, fileUrl, externalUrl, authorOrPublisher, fileType, fileSize, isAuthorized } = body;

  if (!title || !category || !paperId) {
    return c.json({ success: false, error: 'Resource requires title, category, and paperId.', code: 'VALIDATION_FAILED' }, 400);
  }

  const firestore = new FirestoreService(c.env);
  const resourceId = id && typeof id === 'string' && id.trim().length > 0
    ? firestore.sanitizePathSegment(id.trim(), 'resourceId')
    : `${String(paperId).trim().toLowerCase()}-${category}-${Date.now().toString(36)}`;

  const now = new Date().toISOString();
  const resourceData = {
    id: resourceId,
    title: String(title).trim(),
    category: String(category).trim(),
    paperId: String(paperId).trim().toLowerCase(),
    topicId: topicId ? String(topicId).trim() : '',
    description: String(description || 'Comprehensive ACCA examination preparation resource.').trim(),
    fileUrl: fileUrl ? String(fileUrl).trim() : '',
    externalUrl: externalUrl ? String(externalUrl).trim() : '',
    authorOrPublisher: String(authorOrPublisher || 'ACCA Master Faculty').trim(),
    fileType: fileType ? String(fileType).trim() : 'PDF',
    fileSize: fileSize ? String(fileSize).trim() : '',
    isAuthorized: isAuthorized !== false,
    createdAt: now,
    updatedAt: now,
  };

  const resourceWrite = firestore.buildWrite({
    collection: 'resources',
    documentId: resourceId,
    data: resourceData,
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_resource_create_${resourceId}_${Date.now()}`,
    data: {
      action: 'RESOURCE_CREATED',
      targetId: resourceId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([resourceWrite, auditWrite]);

  return c.json({ success: true, id: resourceId, message: 'Resource created successfully.' });
});

/**
 * PUT /api/admin/resources/:id
 * Updates an existing learning resource with updateTime precondition.
 */
adminRouter.put('/resources/:id', async (c) => {
  const admin = c.get('admin');
  const id = c.req.param('id');
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  const firestore = new FirestoreService(c.env);
  const cleanId = firestore.sanitizePathSegment(id, 'resourceId');
  const existingDoc = await firestore.getDocument<any>('resources', cleanId);

  if (!existingDoc || !existingDoc.data) {
    return c.json({ success: false, error: 'Resource not found.', code: 'NOT_FOUND' }, 404);
  }

  const now = new Date().toISOString();
  const updates = { ...existingDoc.data, ...body, id: cleanId, updatedAt: now };

  const resourceWrite = firestore.buildWrite({
    collection: 'resources',
    documentId: cleanId,
    data: updates,
    precondition: { updateTime: existingDoc.updateTime },
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_resource_update_${cleanId}_${Date.now()}`,
    data: {
      action: 'RESOURCE_UPDATED',
      targetId: cleanId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([resourceWrite, auditWrite]);

  return c.json({ success: true, id: cleanId, message: 'Resource updated successfully.' });
});

/**
 * DELETE /api/admin/resources/:id
 * Deletes a learning resource.
 */
adminRouter.delete('/resources/:id', enforceSensitiveAdminRateLimit, async (c) => {
  const admin = c.get('admin');
  const id = c.req.param('id');
  const firestore = new FirestoreService(c.env);
  const cleanId = firestore.sanitizePathSegment(id, 'resourceId');

  const existingDoc = await firestore.getDocument<any>('resources', cleanId);
  if (!existingDoc || !existingDoc.data) {
    return c.json({ success: false, error: 'Resource not found.', code: 'NOT_FOUND' }, 404);
  }

  const now = new Date().toISOString();
  const deleteWrite = firestore.buildDeleteWrite({
    collection: 'resources',
    documentId: cleanId,
    precondition: { updateTime: existingDoc.updateTime },
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_resource_delete_${cleanId}_${Date.now()}`,
    data: {
      action: 'RESOURCE_DELETED',
      targetId: cleanId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([deleteWrite, auditWrite]);

  return c.json({ success: true, id: cleanId, message: 'Resource deleted successfully.' });
});

// --- 8. ANNOUNCEMENTS MANAGEMENT (SEC-01) ---

/**
 * GET /api/admin/announcements
 * Retrieves all platform announcements.
 */
adminRouter.get('/announcements', async (c) => {
  const firestore = new FirestoreService(c.env);
  try {
    const results = await firestore.runQuery<any>({
      from: [{ collectionId: 'announcements' }],
    });
    const announcements = results
      .map((r) => r.data)
      .filter(Boolean)
      .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

    return c.json({ success: true, announcements });
  } catch (err: any) {
    console.error(`[Admin Announcements GET Error]: ${sanitizeForLogs(err?.message || 'Unknown error')}`);
    return c.json({ success: false, error: 'Failed to retrieve announcements.', code: 'QUERY_FAILED' }, 500);
  }
});

/**
 * POST /api/admin/announcements
 * Creates and broadcasts a new platform announcement.
 */
adminRouter.post('/announcements', async (c) => {
  const admin = c.get('admin');
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  const { id, title, content, priority, targetPaperId, isPublished } = body;

  if (!title || !content) {
    return c.json({ success: false, error: 'Announcement requires title and content.', code: 'VALIDATION_FAILED' }, 400);
  }

  const firestore = new FirestoreService(c.env);
  const annId = id && typeof id === 'string' && id.trim().length > 0
    ? firestore.sanitizePathSegment(id.trim(), 'announcementId')
    : `ann-${Date.now()}`;

  const now = new Date().toISOString();
  const annData = {
    id: annId,
    title: String(title).trim(),
    content: String(content).trim(),
    priority: priority || 'normal',
    targetPaperId: targetPaperId ? String(targetPaperId).trim().toLowerCase() : '',
    isPublished: isPublished !== false,
    createdAt: now,
    updatedAt: now,
  };

  const annWrite = firestore.buildWrite({
    collection: 'announcements',
    documentId: annId,
    data: annData,
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_ann_create_${annId}_${Date.now()}`,
    data: {
      action: 'ANNOUNCEMENT_CREATED',
      targetId: annId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([annWrite, auditWrite]);

  return c.json({ success: true, id: annId, message: 'Announcement created successfully.' });
});

/**
 * PUT /api/admin/announcements/:id
 * Updates an announcement with updateTime precondition.
 */
adminRouter.put('/announcements/:id', async (c) => {
  const admin = c.get('admin');
  const id = c.req.param('id');
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  const firestore = new FirestoreService(c.env);
  const cleanId = firestore.sanitizePathSegment(id, 'announcementId');
  const existingDoc = await firestore.getDocument<any>('announcements', cleanId);

  if (!existingDoc || !existingDoc.data) {
    return c.json({ success: false, error: 'Announcement not found.', code: 'NOT_FOUND' }, 404);
  }

  const now = new Date().toISOString();
  const updates = { ...existingDoc.data, ...body, id: cleanId, updatedAt: now };

  const annWrite = firestore.buildWrite({
    collection: 'announcements',
    documentId: cleanId,
    data: updates,
    precondition: { updateTime: existingDoc.updateTime },
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_ann_update_${cleanId}_${Date.now()}`,
    data: {
      action: 'ANNOUNCEMENT_UPDATED',
      targetId: cleanId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([annWrite, auditWrite]);

  return c.json({ success: true, id: cleanId, message: 'Announcement updated successfully.' });
});

/**
 * DELETE /api/admin/announcements/:id
 * Deletes an announcement.
 */
adminRouter.delete('/announcements/:id', enforceSensitiveAdminRateLimit, async (c) => {
  const admin = c.get('admin');
  const id = c.req.param('id');
  const firestore = new FirestoreService(c.env);
  const cleanId = firestore.sanitizePathSegment(id, 'announcementId');

  const existingDoc = await firestore.getDocument<any>('announcements', cleanId);
  if (!existingDoc || !existingDoc.data) {
    return c.json({ success: false, error: 'Announcement not found.', code: 'NOT_FOUND' }, 404);
  }

  const now = new Date().toISOString();
  const deleteWrite = firestore.buildDeleteWrite({
    collection: 'announcements',
    documentId: cleanId,
    precondition: { updateTime: existingDoc.updateTime },
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_ann_delete_${cleanId}_${Date.now()}`,
    data: {
      action: 'ANNOUNCEMENT_DELETED',
      targetId: cleanId,
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([deleteWrite, auditWrite]);

  return c.json({ success: true, id: cleanId, message: 'Announcement deleted successfully.' });
});

// --- 9. PLATFORM SETTINGS & COMMUNITY LINKS (SEC-01) ---

const DEFAULT_SETTINGS = {
  officialEmail: 'info@accamaster.com',
  contactNumber: '+44 20 7946 0958',
  whatsAppGroupUrl: 'https://chat.whatsapp.com/sample-group',
  whatsAppChannelUrl: 'https://whatsapp.com/channel/sample-channel',
  youTubeChannelUrl: 'https://youtube.com/@accamaster',
  facebookPageUrl: 'https://facebook.com/accamasterofficial',
  telegramGroupUrl: 'https://t.me/accamaster',
};

/**
 * GET /api/admin/settings
 * Retrieves authoritative global platform settings.
 */
adminRouter.get('/settings', async (c) => {
  const firestore = new FirestoreService(c.env);
  try {
    const doc = await firestore.getDocument<any>('settings', 'general');
    const settings = doc?.data ? { ...DEFAULT_SETTINGS, ...doc.data } : DEFAULT_SETTINGS;
    return c.json({ success: true, settings });
  } catch (err: any) {
    console.error(`[Admin Settings GET Error]: ${sanitizeForLogs(err?.message || 'Unknown error')}`);
    return c.json({ success: false, error: 'Failed to retrieve platform settings.', code: 'QUERY_FAILED' }, 500);
  }
});

/**
 * PUT /api/admin/settings
 * Updates global platform settings with audit logging.
 */
adminRouter.put('/settings', enforceSensitiveAdminRateLimit, async (c) => {
  const admin = c.get('admin');
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload.', code: 'BAD_REQUEST' }, 400);
  }

  const firestore = new FirestoreService(c.env);
  const existingDoc = await firestore.getDocument<any>('settings', 'general');

  const now = new Date().toISOString();
  const updatedSettings = {
    ...DEFAULT_SETTINGS,
    ...(existingDoc?.data || {}),
    ...body,
    updatedAt: now,
  };

  const settingsWrite = firestore.buildWrite({
    collection: 'settings',
    documentId: 'general',
    data: updatedSettings,
    ...(existingDoc?.updateTime ? { precondition: { updateTime: existingDoc.updateTime } } : {}),
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_settings_update_${Date.now()}`,
    data: {
      action: 'SETTINGS_UPDATED',
      targetId: 'general',
      performedBy: admin?.uid || 'admin',
      timestamp: now,
    },
  });

  await firestore.commitWrites([settingsWrite, auditWrite]);

  return c.json({ success: true, settings: updatedSettings, message: 'Platform settings updated successfully.' });
});
