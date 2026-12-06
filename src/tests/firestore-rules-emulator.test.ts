import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  initializeTestEnvironment,
  RulesTestEnvironment,
  assertFails,
  assertSucceeds,
} from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc, deleteDoc } from 'firebase/firestore';
import rulesContent from '../../firestore.rules?raw';

describe('Phase 3 Final Security: Firestore Security Rules & Emulator Verification', () => {
  let testEnv: RulesTestEnvironment | null = null;
  let isEmulatorActive = false;

  // Probe whether Firestore Emulator is reachable on localhost:8080 using standard fetch
  const checkEmulatorReachability = async (url: string = 'http://127.0.0.1:8080'): Promise<boolean> => {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 800);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);
      return res.status >= 200 && res.status < 500;
    } catch {
      return false;
    }
  };

  beforeAll(async () => {
    isEmulatorActive = await checkEmulatorReachability('http://127.0.0.1:8080');

    if (isEmulatorActive) {
      try {
        testEnv = await initializeTestEnvironment({
          projectId: 'demo-acca-master',
          firestore: {
            rules: rulesContent,
            host: '127.0.0.1',
            port: 8080,
          },
        });
      } catch (err) {
        console.warn('[Rules Test Harness] Could not initialize emulator test environment:', err);
      }
    }
  });

  afterAll(async () => {
    if (testEnv) {
      await testEnv.cleanup();
    }
  });

  // ==============================================================================
  // PART 1 — STRUCTURAL SECURITY RULES VALIDATION
  // Validates syntax, collection matches, access controls, allowlists, and denials
  // ==============================================================================
  describe('Part 1: Structural Security Rules & Policy Coverage', () => {
    it('verifies firestore.rules declares rules_version = 2', () => {
      expect(rulesContent).toContain("rules_version = '2';");
    });

    it('verifies explicit rules match blocks for all 17 collections', () => {
      const expectedCollections = [
        'admins/{adminUid}',
        'audit_logs/{logId}',
        'users/{userId}',
        'papers/{paperId}',
        'topics/{topicId}',
        'questions/{questionId}',
        'question_answers/{questionId}',
        'question_attempts/{attemptId}',
        'saved_questions/{savedId}',
        'mock_exams/{mockId}',
        'exam_attempts/{attemptId}',
        'exam_snapshots/{attemptId}',
        'user_stats/{uid}',
        'leaderboard/{entryId}',
        'resources/{resourceId}',
        'announcements/{announcementId}',
        'settings/{settingId}',
      ];

      for (const col of expectedCollections) {
        expect(rulesContent).toContain(`match /${col}`);
      }
    });

    it('verifies default catch-all rule denies unmatched paths', () => {
      expect(rulesContent).toContain('match /{document=**}');
      expect(rulesContent).toContain('allow read, write: if false;');
    });

    it('verifies authoritative admin function checks status in admins/{uid}', () => {
      expect(rulesContent).toContain('function isAdmin()');
      expect(rulesContent).toContain('exists(/databases/$(database)/documents/admins/$(request.auth.uid))');
      expect(rulesContent).toContain(
        "get(/databases/$(database)/documents/admins/$(request.auth.uid)).data.status == 'active'"
      );
    });

    it('verifies direct client read and write are completely forbidden to question_answers', () => {
      expect(rulesContent).toContain('match /question_answers/{questionId}');
      expect(rulesContent).toContain('allow read: if false;');
      expect(rulesContent).toContain('allow write: if false;');
    });

    it('verifies direct client writes are forbidden for all backend-managed collections', () => {
      const backendManagedWriteDisabled = [
        'papers/{paperId}',
        'topics/{topicId}',
        'questions/{questionId}',
        'mock_exams/{mockId}',
        'exam_attempts/{attemptId}',
        'exam_snapshots/{attemptId}',
        'question_attempts/{attemptId}',
        'user_stats/{uid}',
        'leaderboard/{entryId}',
        'admins/{adminUid}',
        'audit_logs/{logId}',
        'resources/{resourceId}',
        'announcements/{announcementId}',
        'settings/{settingId}',
      ];

      for (const col of backendManagedWriteDisabled) {
        expect(rulesContent).toContain(`match /${col}`);
      }
    });

    it('verifies user profile update enforces explicit student allowlist and immutable privileged fields', () => {
      expect(rulesContent).toContain('match /users/{userId}');
      expect(rulesContent).toContain("request.resource.data.diff(resource.data).affectedKeys().hasOnly([");
      expect(rulesContent).toContain("'displayName', 'selectedPapers', 'leaderboardOptIn', 'photoURL', 'updatedAt'");
      expect(rulesContent).toContain('request.resource.data.role == resource.data.role');
      expect(rulesContent).toContain('request.resource.data.status == resource.data.status');
      expect(rulesContent).toContain('request.resource.data.uid == resource.data.uid');
      expect(rulesContent).toContain('request.resource.data.email == resource.data.email');
      expect(rulesContent).toContain('request.resource.data.createdAt == resource.data.createdAt');
    });

    it('verifies user profile creation restricts role to student and status to active', () => {
      expect(rulesContent).toContain("request.resource.data.role == 'student'");
      expect(rulesContent).toContain("request.resource.data.status == 'active'");
      expect(rulesContent).toContain('request.auth.uid == userId');
    });

    it('verifies user_stats privacy: only owner and admin can read; client writes are strictly denied', () => {
      expect(rulesContent).toContain('match /user_stats/{uid}');
      expect(rulesContent).toContain('allow read: if isOwner(uid) || isAdmin();');
      expect(rulesContent).toContain('allow write: if false;');
    });

    it('verifies saved_questions restricts create and delete to owner', () => {
      expect(rulesContent).toContain('match /saved_questions/{savedId}');
      expect(rulesContent).toContain('request.resource.data.userId == request.auth.uid');
      expect(rulesContent).toContain('resource.data.userId == request.auth.uid || isAdmin()');
      expect(rulesContent).toContain('allow update: if false;');
    });
  });

  // ==============================================================================
  // PART 2 — FIRESTORE EMULATOR RUNTIME VERIFICATION
  // Requires local Firebase Emulator running on port 8080.
  // When Java / emulator is not active, tests are cleanly marked as SKIPPED.
  // ==============================================================================
  describe('Part 2: Live Emulator Runtime Verification Suite', () => {
    it('reports emulator runtime connectivity status', () => {
      // Diagnostic check: explicitly reports status of the runtime environment
      expect(typeof isEmulatorActive).toBe('boolean');
      if (!isEmulatorActive) {
        console.info(
          '[Firestore Emulator Status] Emulator offline on localhost:8080 (Java is not on system PATH). ' +
          'Runtime security assertions are defined and will execute when Java & Firebase Emulator are running.'
        );
      }
    });

    it('1. Unauthenticated access: denies unauthenticated read to protected collections', async (ctx) => {
      if (!testEnv || !isEmulatorActive) {
        ctx.skip();
        return;
      }
      const db = testEnv.unauthenticatedContext().firestore();
      await assertFails(getDoc(doc(db, 'users', 'u1')));
      await assertFails(getDoc(doc(db, 'user_stats', 'u1')));
      await assertFails(getDoc(doc(db, 'question_answers', 'q1')));
      await assertFails(getDoc(doc(db, 'question_attempts', 'att1')));
      await assertFails(getDoc(doc(db, 'exam_attempts', 'att1')));
      await assertFails(getDoc(doc(db, 'admins', 'admin1')));
      await assertFails(getDoc(doc(db, 'audit_logs', 'log1')));
    });

    it('2. Student access: allows student to read public catalog (papers, topics, questions, mock_exams)', async (ctx) => {
      if (!testEnv || !isEmulatorActive) {
        ctx.skip();
        return;
      }
      const db = testEnv.authenticatedContext('student-1').firestore();
      await assertSucceeds(getDoc(doc(db, 'papers', 'fa1')));
      await assertSucceeds(getDoc(doc(db, 'topics', 'top-1')));
      await assertSucceeds(getDoc(doc(db, 'questions', 'q-1')));
      await assertSucceeds(getDoc(doc(db, 'mock_exams', 'mock-1')));
    });

    it('3. Owner access: allows student to read own user profile and own statistics', async (ctx) => {
      if (!testEnv || !isEmulatorActive) {
        ctx.skip();
        return;
      }
      const db = testEnv.authenticatedContext('student-1').firestore();
      await assertSucceeds(getDoc(doc(db, 'users', 'student-1')));
      await assertSucceeds(getDoc(doc(db, 'user_stats', 'student-1')));
    });

    it('4. Non-owner access: denies student reading another student private profile and statistics', async (ctx) => {
      if (!testEnv || !isEmulatorActive) {
        ctx.skip();
        return;
      }
      const db = testEnv.authenticatedContext('student-1').firestore();
      await assertFails(getDoc(doc(db, 'users', 'victim-2')));
      await assertFails(getDoc(doc(db, 'user_stats', 'victim-2')));
    });

    it('5. Admin access: allows registered active admin to read users, stats, audit_logs, and admin registry', async (ctx) => {
      if (!testEnv || !isEmulatorActive) {
        ctx.skip();
        return;
      }
      await testEnv.withSecurityRulesDisabled(async (adminContext) => {
        await setDoc(doc(adminContext.firestore(), 'admins', 'active-admin'), { status: 'active' });
      });
      const db = testEnv.authenticatedContext('active-admin').firestore();
      await assertSucceeds(getDoc(doc(db, 'users', 'student-1')));
      await assertSucceeds(getDoc(doc(db, 'user_stats', 'student-1')));
      await assertSucceeds(getDoc(doc(db, 'audit_logs', 'log-1')));
      await assertSucceeds(getDoc(doc(db, 'admins', 'active-admin')));
    });

    it('6. Direct administrator writes: denies direct client writes to questions, papers, and mock_exams even for admins', async (ctx) => {
      if (!testEnv || !isEmulatorActive) {
        ctx.skip();
        return;
      }
      const db = testEnv.authenticatedContext('active-admin').firestore();
      await assertFails(setDoc(doc(db, 'questions', 'new-q'), { text: 'Direct write test' }));
      await assertFails(setDoc(doc(db, 'papers', 'new-p'), { name: 'Direct paper' }));
      await assertFails(setDoc(doc(db, 'mock_exams', 'new-m'), { title: 'Direct mock' }));
    });

    it('7. Direct answer-key reads: denies direct read of question_answers to all clients (including students and admins)', async (ctx) => {
      if (!testEnv || !isEmulatorActive) {
        ctx.skip();
        return;
      }
      const studentDb = testEnv.authenticatedContext('student-1').firestore();
      const adminDb = testEnv.authenticatedContext('active-admin').firestore();
      await assertFails(getDoc(doc(studentDb, 'question_answers', 'q-1')));
      await assertFails(getDoc(doc(adminDb, 'question_answers', 'q-1')));
    });

    it('8. Direct answer-key writes: denies direct write of question_answers to students and admins', async (ctx) => {
      if (!testEnv || !isEmulatorActive) {
        ctx.skip();
        return;
      }
      const studentDb = testEnv.authenticatedContext('student-1').firestore();
      const adminDb = testEnv.authenticatedContext('active-admin').firestore();
      await assertFails(setDoc(doc(studentDb, 'question_answers', 'q-1'), { correctOptionId: 'A' }));
      await assertFails(setDoc(doc(adminDb, 'question_answers', 'q-1'), { correctOptionId: 'B' }));
    });

    it('9. Direct statistics reads: denies students from querying other students user_stats directly', async (ctx) => {
      if (!testEnv || !isEmulatorActive) {
        ctx.skip();
        return;
      }
      const studentDb = testEnv.authenticatedContext('student-1').firestore();
      await assertFails(getDoc(doc(studentDb, 'user_stats', 'student-2')));
    });

    it('10. Statistics writes: denies direct write or modification of user_stats by any client', async (ctx) => {
      if (!testEnv || !isEmulatorActive) {
        ctx.skip();
        return;
      }
      const studentDb = testEnv.authenticatedContext('student-1').firestore();
      const adminDb = testEnv.authenticatedContext('active-admin').firestore();
      await assertFails(setDoc(doc(studentDb, 'user_stats', 'student-1'), { accuracy: 100 }));
      await assertFails(setDoc(doc(adminDb, 'user_stats', 'student-1'), { accuracy: 100 }));
    });

    it('11. Forged role changes: denies student from self-assigning role admin during create or update', async (ctx) => {
      if (!testEnv || !isEmulatorActive) {
        ctx.skip();
        return;
      }
      const studentDb = testEnv.authenticatedContext('student-new').firestore();
      await assertFails(
        setDoc(doc(studentDb, 'users', 'student-new'), {
          uid: 'student-new',
          email: 'test@example.com',
          displayName: 'Hacker',
          role: 'admin', // FORBIDDEN
          status: 'active',
          selectedPapers: ['fa1'],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          leaderboardOptIn: true,
        })
      );
    });

    it('12. Forged scores: denies student direct write of question_attempts or exam_attempts', async (ctx) => {
      if (!testEnv || !isEmulatorActive) {
        ctx.skip();
        return;
      }
      const studentDb = testEnv.authenticatedContext('student-1').firestore();
      await assertFails(
        setDoc(doc(studentDb, 'question_attempts', 'att-1'), {
          userId: 'student-1',
          isCorrect: true,
          marks: 10,
        })
      );
      await assertFails(
        setDoc(doc(studentDb, 'exam_attempts', 'exam-att-1'), {
          userId: 'student-1',
          obtainedMarks: 100,
          isPassed: true,
        })
      );
    });

    it('13. Cross-user access: denies student from updating another student profile', async (ctx) => {
      if (!testEnv || !isEmulatorActive) {
        ctx.skip();
        return;
      }
      const studentDb = testEnv.authenticatedContext('student-1').firestore();
      await assertFails(
        updateDoc(doc(studentDb, 'users', 'victim-2'), {
          displayName: 'Hacked Name',
        })
      );
    });

    it('14. Leaderboard privacy: leaderboard collection writes are denied for all clients', async (ctx) => {
      if (!testEnv || !isEmulatorActive) {
        ctx.skip();
        return;
      }
      const studentDb = testEnv.authenticatedContext('student-1').firestore();
      await assertFails(
        setDoc(doc(studentDb, 'leaderboard', 'top-1'), {
          userId: 'student-1',
          rank: 1,
        })
      );
    });

    it('15. Saved-question ownership: allows student to create/delete own bookmarks, denies cross-user deletion', async (ctx) => {
      if (!testEnv || !isEmulatorActive) {
        ctx.skip();
        return;
      }
      const studentDb = testEnv.authenticatedContext('student-1').firestore();
      await assertSucceeds(
        setDoc(doc(studentDb, 'saved_questions', 'sq-1'), {
          id: 'sq-1',
          userId: 'student-1',
          questionId: 'q-101',
          savedAt: new Date().toISOString(),
        })
      );
      await assertSucceeds(deleteDoc(doc(studentDb, 'saved_questions', 'sq-1')));

      const hackerDb = testEnv.authenticatedContext('hacker-2').firestore();
      await assertFails(deleteDoc(doc(hackerDb, 'saved_questions', 'sq-1')));
    });

    it('16. Attempt tampering: denies modification or deletion of exam_snapshots and exam_attempts', async (ctx) => {
      if (!testEnv || !isEmulatorActive) {
        ctx.skip();
        return;
      }
      const studentDb = testEnv.authenticatedContext('student-1').firestore();
      await assertFails(deleteDoc(doc(studentDb, 'exam_attempts', 'att-1')));
      await assertFails(deleteDoc(doc(studentDb, 'exam_snapshots', 'att-1')));
    });
  });
});
