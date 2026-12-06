import { FirestoreService } from '../services/firestore';
import { Env } from '../types/env';

declare const process: any;

export interface MigrationOptions {
  dryRun?: boolean;
  backupPath?: string;
  force?: boolean;
}

export interface MigrationReport {
  timestamp: string;
  dryRun: boolean;
  questionsChecked: number;
  answersMigrated: number;
  answersSkipped: number;
  conflictsDetected: number;
  usersProcessed: number;
  userStatsMigrated: number;
  userStatsSkipped: number;
  errors: string[];
}

/**
 * Historical Data Migration Service.
 * Safely extracts embedded answer keys from `questions` into protected `question_answers`
 * and computes initial materialized `user_stats` from historical attempts.
 */
export async function executeMigration(
  env: Env,
  options: MigrationOptions = { dryRun: true }
): Promise<MigrationReport> {
  const firestore = new FirestoreService(env);
  const now = new Date().toISOString();

  const report: MigrationReport = {
    timestamp: now,
    dryRun: options.dryRun ?? true,
    questionsChecked: 0,
    answersMigrated: 0,
    answersSkipped: 0,
    conflictsDetected: 0,
    usersProcessed: 0,
    userStatsMigrated: 0,
    userStatsSkipped: 0,
    errors: [],
  };

  const backupData: Record<string, any> = {
    meta: {
      migratedAt: now,
      dryRun: report.dryRun,
    },
    questions: [],
    question_answers: [],
    user_stats: [],
  };

  try {
    // 1. Query all questions to find embedded answer keys
    const questionQuery = {
      from: [{ collectionId: 'questions' }],
      limit: 500,
    };
    const questionDocs = await firestore.runQuery<any>(questionQuery);
    report.questionsChecked = questionDocs.length;

    const answerWrites = [];

    for (const qItem of questionDocs) {
      const q = qItem.data;
      if (!q || !q.id) continue;

      backupData.questions.push(q);

      // Check if embedded answer key exists
      if (q.correctOptionId || q.explanation) {
        // Check if question_answers document already exists
        const existingAns = await firestore.getDocument<any>('question_answers', q.id);

        if (existingAns && existingAns.data) {
          backupData.question_answers.push(existingAns.data);
          // Conflict detection
          if (
            existingAns.data.correctOptionId &&
            existingAns.data.correctOptionId !== q.correctOptionId
          ) {
            report.conflictsDetected++;
            report.errors.push(
              `Conflict on question "${q.id}": existing answer "${existingAns.data.correctOptionId}" differs from question embedded "${q.correctOptionId}". Preserving existing.`
            );
          } else {
            report.answersSkipped++;
          }
          continue;
        }

        // Prepare new answer key record
        const newAns = {
          questionId: q.id,
          correctOptionId: String(q.correctOptionId || 'A').trim().toUpperCase(),
          explanation: String(q.explanation || ''),
          updatedAt: now,
          migratedFrom: 'questions_collection',
        };

        const aWrite = firestore.buildWrite({
          collection: 'question_answers',
          documentId: q.id,
          data: newAns,
          precondition: { exists: false }, // Idempotent: only creates if missing
        });

        answerWrites.push(aWrite);
        report.answersMigrated++;
      } else {
        report.answersSkipped++;
      }
    }

    // 2. Query historical attempts to populate materialized user_stats
    const usersQuery = {
      from: [{ collectionId: 'users' }],
      limit: 500,
    };
    const userDocs = await firestore.runQuery<any>(usersQuery);
    report.usersProcessed = userDocs.length;

    const statsWrites = [];

    for (const uItem of userDocs) {
      const u = uItem.data;
      if (!u || !u.uid) continue;

      const existingStats = await firestore.getDocument<any>('user_stats', u.uid);
      if (existingStats && existingStats.data && !options.force) {
        backupData.user_stats.push(existingStats.data);
        report.userStatsSkipped++;
        continue;
      }

      // Query user's historical practice attempts
      const qAttemptsQuery = {
        from: [{ collectionId: 'question_attempts' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'userId' },
            op: 'EQUAL',
            value: { stringValue: u.uid },
          },
        },
      };
      const userQAttempts = await firestore.runQuery<any>(qAttemptsQuery);

      const uniquePracticeQuestions = new Set<string>();
      let practiceCorrect = 0;

      for (const qa of userQAttempts) {
        if (qa.data?.questionId) {
          uniquePracticeQuestions.add(qa.data.questionId);
          if (qa.data.isCorrect) practiceCorrect++;
        }
      }

      // Query user's historical exam attempts
      const examAttemptsQuery = {
        from: [{ collectionId: 'exam_attempts' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'userId' },
            op: 'EQUAL',
            value: { stringValue: u.uid },
          },
        },
      };
      const userExamAttempts = await firestore.runQuery<any>(examAttemptsQuery);

      const bestMockPercentages: Record<string, number> = {};
      let totalExams = 0;

      for (const ea of userExamAttempts) {
        if (ea.data && ea.data.status === 'submitted') {
          totalExams++;
          const mId = ea.data.mockExamId || 'default-exam';
          const pct = Number(ea.data.percentage) || 0;
          bestMockPercentages[mId] = Math.max(bestMockPercentages[mId] || 0, pct);
        }
      }

      // Formula: 5 pts per unique practice question + 10 pts per unique mock exam attempted
      const uniqueMockCount = Object.keys(bestMockPercentages).length;
      const totalPoints = uniquePracticeQuestions.size * 5 + uniqueMockCount * 10;

      const allPercentages = Object.values(bestMockPercentages);
      const avgScore =
        allPercentages.length > 0
          ? Math.round(allPercentages.reduce((a, b) => a + b, 0) / allPercentages.length)
          : 0;

      const userStatsRecord = {
        uid: u.uid,
        totalPoints,
        practiceQuestionsAttempted: uniquePracticeQuestions.size,
        practiceQuestionsCorrect: practiceCorrect,
        mockExamsAttempted: totalExams,
        bestMockPercentages,
        averageExamScore: avgScore,
        updatedAt: now,
        migratedAt: now,
      };

      const sWrite = firestore.buildWrite({
        collection: 'user_stats',
        documentId: u.uid,
        data: userStatsRecord,
      });

      statsWrites.push(sWrite);
      report.userStatsMigrated++;
    }

    // 3. Commit changes only if NOT in dry-run mode
    if (!report.dryRun) {
      const allWrites = [...answerWrites, ...statsWrites];
      if (allWrites.length > 0) {
        // Chunk writes in batches of 100 to avoid Firestore REST commit limits
        const chunkSize = 100;
        for (let i = 0; i < allWrites.length; i += chunkSize) {
          const chunk = allWrites.slice(i, i + chunkSize);
          await firestore.commitWrites(chunk);
        }
      }
    }
  } catch (err: any) {
    report.errors.push(`Migration exception: ${err?.message || 'Unknown error'}`);
  }

  return report;
}
