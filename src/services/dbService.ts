import {
  AccaPaper,
  Topic,
  Question,
  QuestionAttempt,
  SavedQuestion,
  MockExam,
  ExamAttempt,
  LearningResource,
  Announcement,
  LeaderboardEntry,
  UserProfile,
  PlatformSettings,
} from '../types';
import { ACCA_PAPERS } from '../data/papersData';
import { FA1_TOPICS } from '../data/fa1TopicsData';
import { SAMPLE_FA1_QUESTIONS } from '../data/sampleQuestionsData';
import { SAMPLE_MOCK_EXAMS } from '../data/mockExamsData';
import { SAMPLE_RESOURCES } from '../data/learningResourcesData';
import { SAMPLE_ANNOUNCEMENTS } from '../data/announcementsData';
import { firestore, auth, isFirebaseConfigured } from './firebase';
import { apiClient } from './apiClient';
import {
  collection,
  doc,
  getDocs,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  limit,
} from 'firebase/firestore';

// Storage keys for offline/local-fallback persistence
const STORAGE_KEYS = {
  PAPERS: 'acca_master_papers',
  TOPICS: 'acca_master_topics',
  QUESTIONS: 'acca_master_questions',
  QUESTION_ATTEMPTS: 'acca_master_question_attempts',
  SAVED_QUESTIONS: 'acca_master_saved_questions',
  MOCK_EXAMS: 'acca_master_mock_exams',
  EXAM_ATTEMPTS: 'acca_master_exam_attempts',
  RESOURCES: 'acca_master_resources',
  ANNOUNCEMENTS: 'acca_master_announcements',
  USERS: 'acca_master_users',
  SETTINGS: 'acca_master_settings',
};

export const DEFAULT_PLATFORM_SETTINGS: PlatformSettings = {
  officialEmail: 'support@accamaster.org',
  contactNumber: '+44 20 7946 0912',
  whatsAppGroupUrl: 'https://chat.whatsapp.com/invite/acca-master-community',
  whatsAppChannelUrl: 'https://whatsapp.com/channel/acca-master-updates',
  youTubeChannelUrl: 'https://youtube.com/@accamaster',
  facebookPageUrl: 'https://facebook.com/accamaster',
  telegramGroupUrl: 'https://t.me/accamaster',
};

// Initialize seed data if not present in localStorage
const initializeLocalStorage = () => {
  if (typeof window === 'undefined') return;

  if (!localStorage.getItem(STORAGE_KEYS.PAPERS)) {
    localStorage.setItem(STORAGE_KEYS.PAPERS, JSON.stringify(ACCA_PAPERS));
  }
  if (!localStorage.getItem(STORAGE_KEYS.TOPICS)) {
    localStorage.setItem(STORAGE_KEYS.TOPICS, JSON.stringify(FA1_TOPICS));
  }
  if (!localStorage.getItem(STORAGE_KEYS.QUESTIONS)) {
    localStorage.setItem(STORAGE_KEYS.QUESTIONS, JSON.stringify(SAMPLE_FA1_QUESTIONS));
  }
  if (!localStorage.getItem(STORAGE_KEYS.MOCK_EXAMS)) {
    localStorage.setItem(STORAGE_KEYS.MOCK_EXAMS, JSON.stringify(SAMPLE_MOCK_EXAMS));
  }
  if (!localStorage.getItem(STORAGE_KEYS.RESOURCES)) {
    localStorage.setItem(STORAGE_KEYS.RESOURCES, JSON.stringify(SAMPLE_RESOURCES));
  }
  if (!localStorage.getItem(STORAGE_KEYS.ANNOUNCEMENTS)) {
    localStorage.setItem(STORAGE_KEYS.ANNOUNCEMENTS, JSON.stringify(SAMPLE_ANNOUNCEMENTS));
  }
  if (!localStorage.getItem(STORAGE_KEYS.USERS)) {
    // Initial demo users for offline test-drive
    const initialUsers: UserProfile[] = [
      {
        uid: 'demo-student-id',
        email: 'student@accamaster.com',
        displayName: 'Alex Morgan',
        role: 'student',
        selectedPapers: ['fa1', 'pm'],
        createdAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
        updatedAt: new Date().toISOString(),
        leaderboardOptIn: true,
        status: 'active',
      },
      {
        uid: 'demo-admin-id',
        email: 'admin@accamaster.com',
        displayName: 'Senior Admin',
        role: 'admin',
        selectedPapers: ['fa1', 'pm', 'sbl'],
        createdAt: new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString(),
        updatedAt: new Date().toISOString(),
        leaderboardOptIn: false,
        status: 'active',
      },
      {
        uid: 'student-2-id',
        email: 'sarah.j@example.com',
        displayName: 'Sarah Jenkins',
        role: 'student',
        selectedPapers: ['fa1'],
        createdAt: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString(),
        updatedAt: new Date().toISOString(),
        leaderboardOptIn: true,
        status: 'active',
      },
      {
        uid: 'student-3-id',
        email: 'david.k@example.com',
        displayName: 'David Kim',
        role: 'student',
        selectedPapers: ['fa1', 'fr'],
        createdAt: new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString(),
        updatedAt: new Date().toISOString(),
        leaderboardOptIn: true,
        status: 'active',
      },
    ];
    localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(initialUsers));
  }

  // Pre-seed some realistic historical attempts for demo student
  if (!localStorage.getItem(STORAGE_KEYS.QUESTION_ATTEMPTS)) {
    const sampleAttempts: QuestionAttempt[] = [
      {
        id: 'att-1',
        userId: 'demo-student-id',
        paperId: 'fa1',
        topicId: 'fa1-t1',
        questionId: 'fa1-q01',
        selectedOptionId: 'C',
        isCorrect: true,
        timeSpentSeconds: 45,
        timestamp: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
        mode: 'practice',
      },
      {
        id: 'att-2',
        userId: 'demo-student-id',
        paperId: 'fa1',
        topicId: 'fa1-t1',
        questionId: 'fa1-q02',
        selectedOptionId: 'B',
        isCorrect: true,
        timeSpentSeconds: 38,
        timestamp: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
        mode: 'practice',
      },
      {
        id: 'att-3',
        userId: 'demo-student-id',
        paperId: 'fa1',
        topicId: 'fa1-t2',
        questionId: 'fa1-q05',
        selectedOptionId: 'B',
        isCorrect: true,
        timeSpentSeconds: 50,
        timestamp: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
        mode: 'practice',
      },
      {
        id: 'att-4',
        userId: 'demo-student-id',
        paperId: 'fa1',
        topicId: 'fa1-t2',
        questionId: 'fa1-q06',
        selectedOptionId: 'B',
        isCorrect: false,
        timeSpentSeconds: 85,
        timestamp: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
        mode: 'practice',
      },
      {
        id: 'att-5',
        userId: 'demo-student-id',
        paperId: 'fa1',
        topicId: 'fa1-t7',
        questionId: 'fa1-q22',
        selectedOptionId: 'A',
        isCorrect: true,
        timeSpentSeconds: 95,
        timestamp: new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString(),
        mode: 'practice',
      },
      // Student 2 attempts for leaderboard
      {
        id: 'att-s2-1',
        userId: 'student-2-id',
        paperId: 'fa1',
        topicId: 'fa1-t1',
        questionId: 'fa1-q01',
        selectedOptionId: 'C',
        isCorrect: true,
        timeSpentSeconds: 40,
        timestamp: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
        mode: 'practice',
      },
      {
        id: 'att-s2-2',
        userId: 'student-2-id',
        paperId: 'fa1',
        topicId: 'fa1-t2',
        questionId: 'fa1-q05',
        selectedOptionId: 'B',
        isCorrect: true,
        timeSpentSeconds: 30,
        timestamp: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
        mode: 'practice',
      },
    ];
    localStorage.setItem(STORAGE_KEYS.QUESTION_ATTEMPTS, JSON.stringify(sampleAttempts));
  }

  if (!localStorage.getItem(STORAGE_KEYS.EXAM_ATTEMPTS)) {
    const sampleExamAttempts: ExamAttempt[] = [
      {
        id: 'exam-att-demo-1',
        userId: 'demo-student-id',
        mockExamId: 'fa1-mock-1',
        paperId: 'fa1',
        examTitle: 'FA1 Comprehensive Standard Mock Exam 1',
        startedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
        submittedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000 + 48 * 60 * 1000).toISOString(),
        durationMinutes: 60,
        timeSpentSeconds: 2880,
        totalQuestions: 20,
        totalMarks: 40,
        obtainedMarks: 32,
        percentage: 80,
        isPassed: true,
        answers: {
          'fa1-q01': 'C',
          'fa1-q02': 'B',
          'fa1-q03': 'C',
          'fa1-q04': 'A',
          'fa1-q05': 'B',
          'fa1-q06': 'C',
          'fa1-q07': 'B',
          'fa1-q08': 'A',
          'fa1-q09': 'B',
          'fa1-q10': 'B',
          'fa1-q11': 'B',
          'fa1-q12': 'B',
          'fa1-q13': 'C',
          'fa1-q14': 'A',
          'fa1-q15': 'C',
          'fa1-q16': 'A', // Incorrect (correct is B)
          'fa1-q17': 'A',
          'fa1-q18': 'A', // Incorrect (correct is B)
          'fa1-q19': 'B',
          'fa1-q20': 'A', // Incorrect (correct is C)
        },
        markedForReview: ['fa1-q16', 'fa1-q18'],
        status: 'submitted',
      },
      {
        id: 'exam-att-s2-1',
        userId: 'student-2-id',
        mockExamId: 'fa1-mock-1',
        paperId: 'fa1',
        examTitle: 'FA1 Comprehensive Standard Mock Exam 1',
        startedAt: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(),
        submittedAt: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000 + 52 * 60 * 1000).toISOString(),
        durationMinutes: 60,
        timeSpentSeconds: 3120,
        totalQuestions: 20,
        totalMarks: 40,
        obtainedMarks: 36,
        percentage: 90,
        isPassed: true,
        answers: {},
        markedForReview: [],
        status: 'submitted',
      },
    ];
    localStorage.setItem(STORAGE_KEYS.EXAM_ATTEMPTS, JSON.stringify(sampleExamAttempts));
  }

  if (!localStorage.getItem(STORAGE_KEYS.SAVED_QUESTIONS)) {
    const sampleSaved: SavedQuestion[] = [
      {
        id: 'saved-1',
        userId: 'demo-student-id',
        questionId: 'fa1-q06',
        paperId: 'fa1',
        topicId: 'fa1-t2',
        savedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
        notes: 'Review non-current asset purchase ledger postings vs inventory purchase account',
      },
      {
        id: 'saved-2',
        userId: 'demo-student-id',
        questionId: 'fa1-q22',
        paperId: 'fa1',
        topicId: 'fa1-t7',
        savedAt: new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString(),
        notes: 'Transposition difference is always divisible by 9',
      },
    ];
    localStorage.setItem(STORAGE_KEYS.SAVED_QUESTIONS, JSON.stringify(sampleSaved));
  }
};

// Auto-seed on load
initializeLocalStorage();

// Helper to get local data
const getLocal = <T>(key: string, defaultValue: T): T => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : defaultValue;
  } catch {
    return defaultValue;
  }
};

const setLocal = <T>(key: string, value: T): void => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    console.error('LocalStorage write error:', err);
  }
};

export const dbService = {
  // --- ACCA PAPERS ---
  async getPapers(): Promise<AccaPaper[]> {
    if (isFirebaseConfigured() && firestore) {
      try {
        const snap = await getDocs(collection(firestore, 'papers'));
        if (!snap.empty) {
          return snap.docs.map((d) => d.data() as AccaPaper).sort((a, b) => a.order - b.order);
        }
      } catch (err) {
        console.warn('Firestore getPapers fallback:', err);
      }
    }
    return getLocal<AccaPaper[]>(STORAGE_KEYS.PAPERS, ACCA_PAPERS).sort((a, b) => a.order - b.order);
  },

  async getPaperById(id: string): Promise<AccaPaper | undefined> {
    const papers = await this.getPapers();
    return papers.find((p) => p.id.toLowerCase() === id.toLowerCase());
  },

  async updatePaper(id: string, updates: Partial<AccaPaper>): Promise<void> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        await apiClient.adminUpdatePaper(id, updates);
      } catch (err: any) {
        console.error('[ACCA Master dbService] adminUpdatePaper error:', err);
        throw new Error(err?.message || 'Failed to update paper via admin API.');
      }
    }
    const papers = getLocal<AccaPaper[]>(STORAGE_KEYS.PAPERS, ACCA_PAPERS);
    const idx = papers.findIndex((p) => p.id === id);
    if (idx !== -1) {
      papers[idx] = { ...papers[idx], ...updates };
      setLocal(STORAGE_KEYS.PAPERS, papers);
    }
  },

  async addPaper(paper: AccaPaper): Promise<void> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        await apiClient.adminAddPaper(paper);
      } catch (err: any) {
        console.error('[ACCA Master dbService] adminAddPaper error:', err);
        throw new Error(err?.message || 'Failed to create paper via admin API.');
      }
    }
    const papers = getLocal<AccaPaper[]>(STORAGE_KEYS.PAPERS, ACCA_PAPERS);
    papers.push(paper);
    setLocal(STORAGE_KEYS.PAPERS, papers);
  },

  async deletePaper(id: string): Promise<void> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        await apiClient.adminDeletePaper(id);
      } catch (err: any) {
        console.error('[ACCA Master dbService] adminDeletePaper error:', err);
        throw new Error(err?.message || 'Failed to delete paper via admin API.');
      }
    }
    const papers = getLocal<AccaPaper[]>(STORAGE_KEYS.PAPERS, ACCA_PAPERS);
    setLocal(STORAGE_KEYS.PAPERS, papers.filter((p) => p.id !== id));
  },

  // --- TOPICS ---
  async getTopics(paperId: string): Promise<Topic[]> {
    if (isFirebaseConfigured() && firestore) {
      try {
        const q = query(
          collection(firestore, 'topics'),
          where('paperId', '==', paperId),
          orderBy('order', 'asc')
        );
        const snap = await getDocs(q);
        if (!snap.empty) {
          return snap.docs.map((d) => d.data() as Topic);
        }
      } catch (err) {
        console.warn('Firestore getTopics fallback:', err);
      }
    }
    const allTopics = getLocal<Topic[]>(STORAGE_KEYS.TOPICS, FA1_TOPICS);
    return allTopics
      .filter((t) => t.paperId.toLowerCase() === paperId.toLowerCase())
      .sort((a, b) => a.order - b.order);
  },

  async getTopicById(topicId: string): Promise<Topic | undefined> {
    const allTopics = getLocal<Topic[]>(STORAGE_KEYS.TOPICS, FA1_TOPICS);
    return allTopics.find((t) => t.id === topicId);
  },

  async addTopic(topic: Topic): Promise<void> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        await apiClient.adminAddTopic(topic);
      } catch (err: any) {
        console.error('[ACCA Master dbService] adminAddTopic error:', err);
        throw new Error(err?.message || 'Failed to create topic via admin API.');
      }
    }
    const topics = getLocal<Topic[]>(STORAGE_KEYS.TOPICS, FA1_TOPICS);
    topics.push(topic);
    setLocal(STORAGE_KEYS.TOPICS, topics);
  },

  async updateTopic(topicId: string, updates: Partial<Topic>): Promise<void> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        await apiClient.adminUpdateTopic(topicId, updates);
      } catch (err: any) {
        console.error('[ACCA Master dbService] adminUpdateTopic error:', err);
        throw new Error(err?.message || 'Failed to update topic via admin API.');
      }
    }
    const topics = getLocal<Topic[]>(STORAGE_KEYS.TOPICS, FA1_TOPICS);
    const idx = topics.findIndex((t) => t.id === topicId);
    if (idx !== -1) {
      topics[idx] = { ...topics[idx], ...updates };
      setLocal(STORAGE_KEYS.TOPICS, topics);
    }
  },

  async deleteTopic(topicId: string): Promise<void> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        await apiClient.adminDeleteTopic(topicId);
      } catch (err: any) {
        console.error('[ACCA Master dbService] adminDeleteTopic error:', err);
        throw new Error(err?.message || 'Failed to delete topic via admin API.');
      }
    }
    const topics = getLocal<Topic[]>(STORAGE_KEYS.TOPICS, FA1_TOPICS);
    setLocal(
      STORAGE_KEYS.TOPICS,
      topics.filter((t) => t.id !== topicId)
    );
  },

  // --- QUESTIONS ---
  async getQuestions(
    paperId?: string,
    topicId?: string,
    includeAnswers: boolean = false
  ): Promise<Question[]> {
    if (isFirebaseConfigured() && firestore) {
      try {
        let q = collection(firestore, 'questions') as any;
        if (paperId && topicId) {
          q = query(
            collection(firestore, 'questions'),
            where('paperId', '==', paperId),
            where('topicId', '==', topicId)
          );
        } else if (paperId) {
          q = query(collection(firestore, 'questions'), where('paperId', '==', paperId));
        }
        const snap = await getDocs(q);
        if (!snap.empty) {
          const publicQuestions = snap.docs.map((d) => {
            const data = d.data() as Question;
            // Ensure answers are strictly sanitized unless admin request
            if (!includeAnswers) {
              return {
                ...data,
                correctOptionId: '',
                explanation: '',
              };
            }
            return data;
          });

          // If admin requested full answer data, attempt merge if permitted
          if (includeAnswers) {
            try {
              const answerSnaps = await getDocs(collection(firestore, 'question_answers'));
              const answerMap = new Map<string, { correctOptionId: string; explanation: string }>();
              answerSnaps.forEach((docSnap) => {
                const ansData = docSnap.data();
                answerMap.set(docSnap.id, {
                  correctOptionId: ansData.correctOptionId || '',
                  explanation: ansData.explanation || '',
                });
              });

              return publicQuestions.map((pq) => {
                const ans = answerMap.get(pq.id);
                return ans
                  ? { ...pq, correctOptionId: ans.correctOptionId, explanation: ans.explanation }
                  : pq;
              });
            } catch {
              // question_answers direct reads are forbidden by security rules; falls through to public questions
            }
          }

          return publicQuestions;
        }
      } catch (err) {
        console.warn('Firestore getQuestions fallback:', err);
      }
    }

    let questions = getLocal<Question[]>(STORAGE_KEYS.QUESTIONS, SAMPLE_FA1_QUESTIONS);
    if (paperId) {
      questions = questions.filter((q) => q.paperId.toLowerCase() === paperId.toLowerCase());
    }
    if (topicId) {
      questions = questions.filter((q) => q.topicId.toLowerCase() === topicId.toLowerCase());
    }

    if (!includeAnswers) {
      // In student practice/exam mode, strip out correct answer keys from question list
      return questions.map((q) => ({
        ...q,
        correctOptionId: '',
        explanation: '',
      }));
    }

    return questions;
  },

  async getQuestionById(id: string, includeAnswers: boolean = false): Promise<Question | undefined> {
    const questions = await this.getQuestions(undefined, undefined, includeAnswers);
    return questions.find((q) => q.id === id);
  },

  async addQuestion(question: Question): Promise<void> {
    try {
      await apiClient.adminAddQuestion(question);
    } catch (err) {
      console.warn('Backend adminAddQuestion fallback:', err);
    }
    const questions = getLocal<Question[]>(STORAGE_KEYS.QUESTIONS, SAMPLE_FA1_QUESTIONS);
    questions.push(question);
    setLocal(STORAGE_KEYS.QUESTIONS, questions);
  },

  async updateQuestion(id: string, updates: Partial<Question>): Promise<void> {
    try {
      await apiClient.adminUpdateQuestion(id, updates);
    } catch (err) {
      console.warn('Backend adminUpdateQuestion fallback:', err);
    }
    const questions = getLocal<Question[]>(STORAGE_KEYS.QUESTIONS, SAMPLE_FA1_QUESTIONS);
    const idx = questions.findIndex((q) => q.id === id);
    if (idx !== -1) {
      questions[idx] = { ...questions[idx], ...updates };
      setLocal(STORAGE_KEYS.QUESTIONS, questions);
    }
  },

  async deleteQuestion(id: string): Promise<void> {
    try {
      await apiClient.adminDeleteQuestion(id);
    } catch (err) {
      console.warn('Backend adminDeleteQuestion fallback:', err);
    }
    const questions = getLocal<Question[]>(STORAGE_KEYS.QUESTIONS, SAMPLE_FA1_QUESTIONS);
    setLocal(
      STORAGE_KEYS.QUESTIONS,
      questions.filter((q) => q.id !== id)
    );
  },

  async importQuestions(newQuestions: Question[]): Promise<number> {
    try {
      await apiClient.adminImportQuestions(newQuestions);
    } catch (err) {
      console.warn('Backend adminImportQuestions fallback:', err);
    }
    const questions = getLocal<Question[]>(STORAGE_KEYS.QUESTIONS, SAMPLE_FA1_QUESTIONS);
    const existingIds = new Set(questions.map((q) => q.id));
    let addedCount = 0;
    for (const q of newQuestions) {
      if (!existingIds.has(q.id)) {
        questions.push(q);
        addedCount++;
      } else {
        const idx = questions.findIndex((item) => item.id === q.id);
        if (idx !== -1) {
          questions[idx] = q;
        }
      }
    }
    setLocal(STORAGE_KEYS.QUESTIONS, questions);
    return addedCount;
  },

  // --- SECURE MCQ ANSWER VERIFICATION & PRACTICE ATTEMPTS ---
  async verifyAndRecordQuestionAttempt(input: {
    userId: string;
    paperId: string;
    topicId: string;
    questionId: string;
    selectedOptionId: string;
    timeSpentSeconds: number;
    mode: 'practice' | 'mock_exam';
  }): Promise<{ isCorrect: boolean; correctOptionId: string; explanation: string }> {
    const attemptId = `${input.userId}_${input.questionId}`;

    // 1. Authenticated Backend Verification
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        const res = await apiClient.verifyPracticeAnswer({
          questionId: input.questionId,
          selectedOptionId: input.selectedOptionId,
          paperId: input.paperId,
          topicId: input.topicId,
          timeSpentSeconds: input.timeSpentSeconds,
        });

        // Store in local cache for instant session recall
        const attempt: QuestionAttempt = {
          id: attemptId,
          userId: input.userId,
          paperId: input.paperId,
          topicId: input.topicId,
          questionId: input.questionId,
          selectedOptionId: input.selectedOptionId,
          isCorrect: res.isCorrect,
          timeSpentSeconds: input.timeSpentSeconds,
          timestamp: new Date().toISOString(),
          mode: input.mode,
        };
        const attempts = getLocal<QuestionAttempt[]>(STORAGE_KEYS.QUESTION_ATTEMPTS, []);
        const existingIdx = attempts.findIndex((a) => a.id === attemptId);
        if (existingIdx !== -1) {
          attempts[existingIdx] = attempt;
        } else {
          attempts.push(attempt);
        }
        setLocal(STORAGE_KEYS.QUESTION_ATTEMPTS, attempts);

        return {
          isCorrect: res.isCorrect,
          correctOptionId: res.correctOptionId,
          explanation: res.explanation,
        };
      } catch (err: any) {
        // Enforce security rule: never silently fake success in localStorage if backend fails
        console.error('[ACCA Master Verification Error]:', err);
        throw new Error(err?.message || 'Answer verification service unavailable. Please retry.');
      }
    }

    // 2. Local Demo Mode (only when Firebase is genuinely unconfigured)
    let isCorrect = false;
    let correctOptionId = 'A';
    let explanation = '';

    const allLocal = getLocal<Question[]>(STORAGE_KEYS.QUESTIONS, SAMPLE_FA1_QUESTIONS);
    const matched = allLocal.find((q) => q.id === input.questionId);
    if (matched) {
      correctOptionId = matched.correctOptionId;
      explanation = matched.explanation;
      isCorrect = input.selectedOptionId.toUpperCase() === correctOptionId.toUpperCase();
    }

    const attempt: QuestionAttempt = {
      id: attemptId,
      userId: input.userId,
      paperId: input.paperId,
      topicId: input.topicId,
      questionId: input.questionId,
      selectedOptionId: input.selectedOptionId,
      isCorrect,
      timeSpentSeconds: input.timeSpentSeconds,
      timestamp: new Date().toISOString(),
      mode: input.mode,
    };
    const attempts = getLocal<QuestionAttempt[]>(STORAGE_KEYS.QUESTION_ATTEMPTS, []);
    const existingIdx = attempts.findIndex((a) => a.id === attemptId);
    if (existingIdx !== -1) {
      attempts[existingIdx] = attempt;
    } else {
      attempts.push(attempt);
    }
    setLocal(STORAGE_KEYS.QUESTION_ATTEMPTS, attempts);

    return { isCorrect, correctOptionId, explanation };
  },

  // --- QUESTION ATTEMPTS ---
  async recordQuestionAttempt(attempt: QuestionAttempt): Promise<void> {
    if (isFirebaseConfigured() && firestore) {
      try {
        await setDoc(doc(firestore, 'question_attempts', attempt.id), attempt);
      } catch (err) {
        console.warn('Firestore recordQuestionAttempt fallback:', err);
      }
    }
    const attempts = getLocal<QuestionAttempt[]>(STORAGE_KEYS.QUESTION_ATTEMPTS, []);
    attempts.push(attempt);
    setLocal(STORAGE_KEYS.QUESTION_ATTEMPTS, attempts);
  },

  async getUserQuestionAttempts(userId: string, paperId?: string): Promise<QuestionAttempt[]> {
    if (isFirebaseConfigured() && firestore) {
      try {
        let q = query(
          collection(firestore, 'question_attempts'),
          where('userId', '==', userId),
          orderBy('timestamp', 'desc')
        );
        const snap = await getDocs(q);
        if (!snap.empty) {
          const list = snap.docs.map((d) => d.data() as QuestionAttempt);
          return paperId ? list.filter((a) => a.paperId === paperId) : list;
        }
      } catch (err) {
        console.warn('Firestore getUserQuestionAttempts fallback:', err);
      }
    }
    const all = getLocal<QuestionAttempt[]>(STORAGE_KEYS.QUESTION_ATTEMPTS, []);
    return all
      .filter((a) => a.userId === userId && (!paperId || a.paperId === paperId))
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  },

  // --- SAVED QUESTIONS ---
  async getSavedQuestions(userId: string, paperId?: string): Promise<SavedQuestion[]> {
    if (isFirebaseConfigured() && firestore) {
      try {
        const q = query(collection(firestore, 'saved_questions'), where('userId', '==', userId));
        const snap = await getDocs(q);
        if (!snap.empty) {
          const list = snap.docs.map((d) => d.data() as SavedQuestion);
          return paperId ? list.filter((s) => s.paperId === paperId) : list;
        }
      } catch (err) {
        console.warn('Firestore getSavedQuestions fallback:', err);
      }
    }
    const list = getLocal<SavedQuestion[]>(STORAGE_KEYS.SAVED_QUESTIONS, []);
    return list.filter((s) => s.userId === userId && (!paperId || s.paperId === paperId));
  },

  async saveQuestion(saved: SavedQuestion): Promise<void> {
    if (isFirebaseConfigured() && firestore) {
      try {
        await setDoc(doc(firestore, 'saved_questions', saved.id), saved);
      } catch (err) {
        console.warn('Firestore saveQuestion fallback:', err);
      }
    }
    const list = getLocal<SavedQuestion[]>(STORAGE_KEYS.SAVED_QUESTIONS, []);
    if (!list.some((s) => s.userId === saved.userId && s.questionId === saved.questionId)) {
      list.push(saved);
      setLocal(STORAGE_KEYS.SAVED_QUESTIONS, list);
    }
  },

  async removeSavedQuestion(userId: string, questionId: string): Promise<void> {
    const list = getLocal<SavedQuestion[]>(STORAGE_KEYS.SAVED_QUESTIONS, []);
    const target = list.find((s) => s.userId === userId && s.questionId === questionId);
    if (target && isFirebaseConfigured() && firestore) {
      try {
        await deleteDoc(doc(firestore, 'saved_questions', target.id));
      } catch (err) {
        console.warn('Firestore removeSavedQuestion fallback:', err);
      }
    }
    setLocal(
      STORAGE_KEYS.SAVED_QUESTIONS,
      list.filter((s) => !(s.userId === userId && s.questionId === questionId))
    );
  },

  async isQuestionSaved(userId: string, questionId: string): Promise<boolean> {
    const list = await this.getSavedQuestions(userId);
    return list.some((s) => s.questionId === questionId);
  },

  // --- MOCK EXAMS ---
  async getMockExams(paperId?: string): Promise<MockExam[]> {
    if (isFirebaseConfigured() && firestore) {
      try {
        let q = collection(firestore, 'mock_exams') as any;
        if (paperId) {
          q = query(collection(firestore, 'mock_exams'), where('paperId', '==', paperId));
        }
        const snap = await getDocs(q);
        if (!snap.empty) {
          return snap.docs.map((d) => d.data() as MockExam);
        }
      } catch (err) {
        console.warn('Firestore getMockExams fallback:', err);
      }
    }
    const exams = getLocal<MockExam[]>(STORAGE_KEYS.MOCK_EXAMS, SAMPLE_MOCK_EXAMS);
    return paperId ? exams.filter((e) => e.paperId === paperId) : exams;
  },

  async getMockExamById(id: string): Promise<MockExam | undefined> {
    const exams = await this.getMockExams();
    return exams.find((e) => e.id === id);
  },

  async addMockExam(exam: MockExam): Promise<void> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        await apiClient.adminAddMockExam(exam);
      } catch (err: any) {
        console.error('[ACCA Master dbService] adminAddMockExam error:', err);
        throw new Error(err?.message || 'Failed to create mock exam via admin API.');
      }
    }
    const exams = getLocal<MockExam[]>(STORAGE_KEYS.MOCK_EXAMS, SAMPLE_MOCK_EXAMS);
    exams.push(exam);
    setLocal(STORAGE_KEYS.MOCK_EXAMS, exams);
  },

  async updateMockExam(id: string, updates: Partial<MockExam>): Promise<void> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        await apiClient.adminUpdateMockExam(id, updates);
      } catch (err: any) {
        console.error('[ACCA Master dbService] adminUpdateMockExam error:', err);
        throw new Error(err?.message || 'Failed to update mock exam via admin API.');
      }
    }
    const exams = getLocal<MockExam[]>(STORAGE_KEYS.MOCK_EXAMS, SAMPLE_MOCK_EXAMS);
    const idx = exams.findIndex((e) => e.id === id);
    if (idx !== -1) {
      exams[idx] = { ...exams[idx], ...updates };
      setLocal(STORAGE_KEYS.MOCK_EXAMS, exams);
    }
  },

  async deleteMockExam(id: string): Promise<void> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        await apiClient.adminDeleteMockExam(id);
      } catch (err: any) {
        console.error('[ACCA Master dbService] adminDeleteMockExam error:', err);
        throw new Error(err?.message || 'Failed to delete mock exam via admin API.');
      }
    }
    const exams = getLocal<MockExam[]>(STORAGE_KEYS.MOCK_EXAMS, SAMPLE_MOCK_EXAMS);
    const updated = exams.filter((e) => e.id !== id);
    setLocal(STORAGE_KEYS.MOCK_EXAMS, updated);
  },

  // --- EXAM ATTEMPTS ---
  async recordExamAttempt(attempt: ExamAttempt): Promise<void> {
    if (isFirebaseConfigured() && firestore) {
      try {
        await setDoc(doc(firestore, 'exam_attempts', attempt.id), attempt);
      } catch (err) {
        console.warn('Firestore recordExamAttempt fallback:', err);
      }
    }
    const list = getLocal<ExamAttempt[]>(STORAGE_KEYS.EXAM_ATTEMPTS, []);
    const idx = list.findIndex((a) => a.id === attempt.id);
    if (idx !== -1) {
      list[idx] = attempt;
    } else {
      list.push(attempt);
    }
    setLocal(STORAGE_KEYS.EXAM_ATTEMPTS, list);
  },

  async startExamSession(mockExamId: string): Promise<{ attempt: any; questions: Question[] }> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        const res = await apiClient.startExam(mockExamId);
        return { attempt: res.attempt, questions: res.questions };
      } catch (err: any) {
        console.error('[ACCA Master] Failed to start exam session on backend:', err);
        throw new Error(err?.message || 'Failed to start exam session. Please retry.');
      }
    }

    // Local demo fallback when Firebase is not configured
    const exam = await this.getMockExamById(mockExamId);
    if (!exam) throw new Error('Mock exam not found.');
    const allQuestions = await this.getQuestions(exam.paperId);
    let examQuestions: Question[] = [];
    if (exam.questionIds && exam.questionIds.length > 0) {
      const qMap = new Map(allQuestions.map((q) => [q.id, q]));
      examQuestions = exam.questionIds
        .map((id) => qMap.get(id))
        .filter((q): q is Question => Boolean(q));
    }
    if (examQuestions.length === 0) {
      examQuestions = allQuestions.slice(0, exam.totalQuestions);
    }
    const attemptId = `attempt-demo-${Date.now()}`;
    return {
      attempt: {
        id: attemptId,
        mockExamId: exam.id,
        paperId: exam.paperId,
        examTitle: exam.title,
        durationMinutes: exam.durationMinutes,
        totalQuestions: examQuestions.length,
        status: 'in_progress',
        startedAt: new Date().toISOString(),
        deadlineAt: new Date(Date.now() + exam.durationMinutes * 60 * 1000).toISOString(),
      },
      questions: examQuestions,
    };
  },

  async autosaveExamSession(
    attemptId: string,
    payload: {
      answers: Record<string, string>;
      markedForReview: string[];
      clientVersion?: number;
      timeSpentSeconds?: number;
    }
  ): Promise<{ autosaveVersion: number; savedAt: string }> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      const res = await apiClient.autosaveExam(attemptId, payload);
      return { autosaveVersion: res.autosaveVersion, savedAt: res.savedAt };
    }
    return { autosaveVersion: 1, savedAt: new Date().toISOString() };
  },

  async scoreAndRecordExamAttempt(input: {
    id: string;
    userId: string;
    mockExamId: string;
    paperId: string;
    examTitle: string;
    startedAt: string;
    durationMinutes: number;
    timeSpentSeconds: number;
    totalQuestions: number;
    passPercentage: number;
    answers: Record<string, string>;
    markedForReview: string[];
    status: 'submitted' | 'timed_out';
  }): Promise<ExamAttempt> {
    // 1. Authenticated Backend Submission
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        const res = await apiClient.submitExam(input.id, {
          answers: input.answers,
          markedForReview: input.markedForReview,
        });

        const attemptRecord: ExamAttempt = {
          id: input.id,
          userId: input.userId,
          mockExamId: input.mockExamId,
          paperId: input.paperId,
          examTitle: input.examTitle,
          startedAt: input.startedAt,
          submittedAt: res.submittedAt,
          durationMinutes: input.durationMinutes,
          timeSpentSeconds: input.timeSpentSeconds,
          totalQuestions: input.totalQuestions,
          totalMarks: res.totalMarks,
          obtainedMarks: res.obtainedMarks,
          percentage: res.percentage,
          isPassed: res.isPassed,
          answers: input.answers,
          markedForReview: input.markedForReview,
          status: res.status,
        };

        const list = getLocal<ExamAttempt[]>(STORAGE_KEYS.EXAM_ATTEMPTS, []);
        const idx = list.findIndex((a) => a.id === input.id);
        if (idx !== -1) list[idx] = attemptRecord;
        else list.push(attemptRecord);
        setLocal(STORAGE_KEYS.EXAM_ATTEMPTS, list);

        return attemptRecord;
      } catch (err: any) {
        console.error('[ACCA Master Exam Submit Error]:', err);
        throw new Error(err?.message || 'Exam submission service unavailable. Please retry.');
      }
    }

    // 2. Local Demo Mode (only when Firebase is genuinely unconfigured)
    const fullQuestions = await this.getQuestions(input.paperId, undefined, true);
    const qMap = new Map(fullQuestions.map((q) => [q.id, q]));

    let obtainedMarks = 0;
    let totalMarks = 0;

    fullQuestions.forEach((q) => {
      totalMarks += q.marks;
      const studentAns = input.answers[q.id];
      if (studentAns && studentAns.toUpperCase() === q.correctOptionId?.toUpperCase()) {
        obtainedMarks += q.marks;
      }
    });

    const percentage = totalMarks > 0 ? Math.round((obtainedMarks / totalMarks) * 100) : 0;
    const isPassed = percentage >= input.passPercentage;

    const attemptRecord: ExamAttempt = {
      id: input.id,
      userId: input.userId,
      mockExamId: input.mockExamId,
      paperId: input.paperId,
      examTitle: input.examTitle,
      startedAt: input.startedAt,
      submittedAt: new Date().toISOString(),
      durationMinutes: input.durationMinutes,
      timeSpentSeconds: input.timeSpentSeconds,
      totalQuestions: input.totalQuestions,
      totalMarks,
      obtainedMarks,
      percentage,
      isPassed,
      answers: input.answers,
      markedForReview: input.markedForReview,
      status: input.status,
    };

    await this.recordExamAttempt(attemptRecord);
    return attemptRecord;
  },

  async getUserExamAttempts(userId: string, paperId?: string): Promise<ExamAttempt[]> {
    if (isFirebaseConfigured() && firestore) {
      try {
        const q = query(
          collection(firestore, 'exam_attempts'),
          where('userId', '==', userId),
          orderBy('startedAt', 'desc')
        );
        const snap = await getDocs(q);
        if (!snap.empty) {
          const list = snap.docs.map((d) => d.data() as ExamAttempt);
          return paperId ? list.filter((a) => a.paperId === paperId) : list;
        }
      } catch (err) {
        console.warn('Firestore getUserExamAttempts fallback:', err);
      }
    }
    const all = getLocal<ExamAttempt[]>(STORAGE_KEYS.EXAM_ATTEMPTS, []);
    return all
      .filter((a) => a.userId === userId && (!paperId || a.paperId === paperId))
      .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
  },

  async getExamAttemptById(attemptId: string): Promise<ExamAttempt | undefined> {
    if (isFirebaseConfigured() && firestore) {
      try {
        const snap = await getDoc(doc(firestore, 'exam_attempts', attemptId));
        if (snap.exists()) {
          return snap.data() as ExamAttempt;
        }
      } catch (err) {
        console.warn('Firestore getExamAttemptById fallback:', err);
      }
    }
    const list = getLocal<ExamAttempt[]>(STORAGE_KEYS.EXAM_ATTEMPTS, []);
    return list.find((a) => a.id === attemptId);
  },

  async getQuestionsForReview(paperId: string, attemptId: string): Promise<Question[]> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        const res = await apiClient.getExamResult(attemptId);
        if (res && res.reviewQuestions && res.reviewQuestions.length > 0) {
          return res.reviewQuestions;
        }
      } catch (err) {
        console.warn('[ACCA Master] Failed to fetch review questions from backend:', err);
      }
    }
    const attempt = await this.getExamAttemptById(attemptId);
    if (!attempt || (attempt.status !== 'submitted' && attempt.status !== 'timed_out')) {
      return this.getQuestions(paperId, undefined, false);
    }
    return this.getQuestions(paperId, undefined, true);
  },

  // --- LEADERBOARD ---
  async getLeaderboard(paperId?: string): Promise<LeaderboardEntry[]> {
    if (isFirebaseConfigured()) {
      try {
        const res = await apiClient.getLeaderboard(paperId);
        if (res && res.leaderboard && res.leaderboard.length > 0) {
          return res.leaderboard.map((e: any) => ({
            userId: e.userId,
            displayName: e.displayName,
            totalPoints: e.totalPoints,
            completedExams: e.mockExamsAttempted,
            averageScore: e.averageExamScore,
            totalQuestionsAttempted: e.practiceQuestionsAttempted,
            correctAnswers: 0,
            lastActive: new Date().toISOString(),
          }));
        }
      } catch (err) {
        console.warn('[ACCA Master] Failed to fetch verified leaderboard from backend:', err);
      }
    }

    const users = getLocal<UserProfile[]>(STORAGE_KEYS.USERS, []);
    const examAttempts = getLocal<ExamAttempt[]>(STORAGE_KEYS.EXAM_ATTEMPTS, []);
    const qAttempts = getLocal<QuestionAttempt[]>(STORAGE_KEYS.QUESTION_ATTEMPTS, []);

    const eligibleUsers = users.filter((u) => u.leaderboardOptIn !== false && u.status === 'active');

    const leaderboard: LeaderboardEntry[] = eligibleUsers.map((user) => {
      const userExams = examAttempts.filter(
        (ea) => ea.userId === user.uid && ea.status === 'submitted' && (!paperId || ea.paperId === paperId)
      );
      const userQAttempts = qAttempts.filter(
        (qa) => qa.userId === user.uid && (!paperId || qa.paperId === paperId)
      );

      const correctQ = userQAttempts.filter((q) => q.isCorrect).length;
      const totalQ = userQAttempts.length;

      // Points formula: 10 pts per correct MCQ + 50 pts per passed Mock Exam + obtained exam marks
      let points = correctQ * 10;
      let totalExamMarks = 0;
      userExams.forEach((e) => {
        totalExamMarks += e.obtainedMarks;
        if (e.isPassed) points += 50;
      });
      points += totalExamMarks;

      const avgScore = userExams.length > 0
        ? Math.round(userExams.reduce((acc, curr) => acc + curr.percentage, 0) / userExams.length)
        : totalQ > 0 ? Math.round((correctQ / totalQ) * 100) : 0;

      return {
        userId: user.uid,
        displayName: user.displayName || 'ACCA Scholar',
        photoURL: user.photoURL,
        totalPoints: points,
        completedExams: userExams.length,
        averageScore: avgScore,
        totalQuestionsAttempted: totalQ,
        correctAnswers: correctQ,
        lastActive: user.updatedAt || user.createdAt,
      };
    });

    // Sort descending by points, then by average score
    leaderboard.sort((a, b) => b.totalPoints - a.totalPoints || b.averageScore - a.averageScore);

    return leaderboard.map((entry, index) => ({
      ...entry,
      rank: index + 1,
    }));
  },

  // --- LEARNING RESOURCES ---
  async getResources(paperId?: string, category?: string): Promise<LearningResource[]> {
    if (isFirebaseConfigured() && firestore) {
      try {
        const snap = await getDocs(collection(firestore, 'resources'));
        if (!snap.empty) {
          let list = snap.docs.map((d) => d.data() as LearningResource);
          if (paperId) list = list.filter((r) => r.paperId === paperId);
          if (category) list = list.filter((r) => r.category === category);
          return list;
        }
      } catch (err) {
        console.warn('Firestore getResources fallback:', err);
      }
    }
    let list = getLocal<LearningResource[]>(STORAGE_KEYS.RESOURCES, SAMPLE_RESOURCES);
    if (paperId) list = list.filter((r) => r.paperId === paperId);
    if (category) list = list.filter((r) => r.category === category);
    return list;
  },

  async addResource(resource: LearningResource): Promise<void> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        await apiClient.adminAddResource(resource);
      } catch (err: any) {
        console.error('[ACCA Master dbService] adminAddResource error:', err);
        throw new Error(err?.message || 'Failed to add learning resource via admin API.');
      }
    }
    const list = getLocal<LearningResource[]>(STORAGE_KEYS.RESOURCES, SAMPLE_RESOURCES);
    list.push(resource);
    setLocal(STORAGE_KEYS.RESOURCES, list);
  },

  async updateResource(id: string, updates: Partial<LearningResource>): Promise<void> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        await apiClient.adminUpdateResource(id, updates);
      } catch (err: any) {
        console.error('[ACCA Master dbService] adminUpdateResource error:', err);
        throw new Error(err?.message || 'Failed to update learning resource via admin API.');
      }
    }
    const list = getLocal<LearningResource[]>(STORAGE_KEYS.RESOURCES, SAMPLE_RESOURCES);
    const idx = list.findIndex((r) => r.id === id);
    if (idx !== -1) {
      list[idx] = { ...list[idx], ...updates };
      setLocal(STORAGE_KEYS.RESOURCES, list);
    }
  },

  async deleteResource(id: string): Promise<void> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        await apiClient.adminDeleteResource(id);
      } catch (err: any) {
        console.error('[ACCA Master dbService] adminDeleteResource error:', err);
        throw new Error(err?.message || 'Failed to delete learning resource via admin API.');
      }
    }
    const list = getLocal<LearningResource[]>(STORAGE_KEYS.RESOURCES, SAMPLE_RESOURCES);
    setLocal(
      STORAGE_KEYS.RESOURCES,
      list.filter((r) => r.id !== id)
    );
  },

  // --- ANNOUNCEMENTS ---
  async getAnnouncements(): Promise<Announcement[]> {
    if (isFirebaseConfigured() && firestore) {
      try {
        const snap = await getDocs(collection(firestore, 'announcements'));
        if (!snap.empty) {
          return snap.docs
            .map((d) => d.data() as Announcement)
            .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        }
      } catch (err) {
        console.warn('Firestore getAnnouncements fallback:', err);
      }
    }
    return getLocal<Announcement[]>(STORAGE_KEYS.ANNOUNCEMENTS, SAMPLE_ANNOUNCEMENTS).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
  },

  async addAnnouncement(announcement: Announcement): Promise<void> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        await apiClient.adminAddAnnouncement(announcement);
      } catch (err: any) {
        console.error('[ACCA Master dbService] adminAddAnnouncement error:', err);
        throw new Error(err?.message || 'Failed to create announcement via admin API.');
      }
    }
    const list = getLocal<Announcement[]>(STORAGE_KEYS.ANNOUNCEMENTS, SAMPLE_ANNOUNCEMENTS);
    list.unshift(announcement);
    setLocal(STORAGE_KEYS.ANNOUNCEMENTS, list);
  },

  async updateAnnouncement(id: string, updates: Partial<Announcement>): Promise<void> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        await apiClient.adminUpdateAnnouncement(id, updates);
      } catch (err: any) {
        console.error('[ACCA Master dbService] adminUpdateAnnouncement error:', err);
        throw new Error(err?.message || 'Failed to update announcement via admin API.');
      }
    }
    const list = getLocal<Announcement[]>(STORAGE_KEYS.ANNOUNCEMENTS, SAMPLE_ANNOUNCEMENTS);
    const idx = list.findIndex((a) => a.id === id);
    if (idx !== -1) {
      list[idx] = { ...list[idx], ...updates };
      setLocal(STORAGE_KEYS.ANNOUNCEMENTS, list);
    }
  },

  async deleteAnnouncement(id: string): Promise<void> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        await apiClient.adminDeleteAnnouncement(id);
      } catch (err: any) {
        console.error('[ACCA Master dbService] adminDeleteAnnouncement error:', err);
        throw new Error(err?.message || 'Failed to delete announcement via admin API.');
      }
    }
    const list = getLocal<Announcement[]>(STORAGE_KEYS.ANNOUNCEMENTS, SAMPLE_ANNOUNCEMENTS);
    setLocal(STORAGE_KEYS.ANNOUNCEMENTS, list.filter((a) => a.id !== id));
  },

  // --- USERS MANAGEMENT (Admin) ---
  async getAllUsers(): Promise<UserProfile[]> {
    if (isFirebaseConfigured() && firestore) {
      try {
        const snap = await getDocs(collection(firestore, 'users'));
        if (!snap.empty) {
          return snap.docs.map((d) => d.data() as UserProfile);
        }
      } catch (err) {
        console.warn('Firestore getAllUsers fallback:', err);
      }
    }
    return getLocal<UserProfile[]>(STORAGE_KEYS.USERS, []);
  },

  async updateUserStatus(uid: string, status: 'active' | 'inactive'): Promise<void> {
    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        await apiClient.adminUpdateStudentStatus(uid, status);
      } catch (err: any) {
        console.error('[ACCA Master dbService] adminUpdateStudentStatus error:', err);
        throw new Error(err?.message || 'Failed to update student status via admin API.');
      }
    }
    const users = getLocal<UserProfile[]>(STORAGE_KEYS.USERS, []);
    const idx = users.findIndex((u) => u.uid === uid);
    if (idx !== -1) {
      users[idx].status = status;
      users[idx].updatedAt = new Date().toISOString();
      setLocal(STORAGE_KEYS.USERS, users);
    }
  },

  async updateUserProfile(uid: string, updates: Partial<UserProfile>): Promise<void> {
    if (isFirebaseConfigured() && firestore) {
      try {
        await updateDoc(doc(firestore, 'users', uid), updates);
      } catch (err) {
        console.warn('Firestore updateUserProfile fallback:', err);
      }
    }
    const users = getLocal<UserProfile[]>(STORAGE_KEYS.USERS, []);
    const idx = users.findIndex((u) => u.uid === uid);
    if (idx !== -1) {
      users[idx] = { ...users[idx], ...updates, updatedAt: new Date().toISOString() };
      setLocal(STORAGE_KEYS.USERS, users);
    }
  },

  // --- PLATFORM SETTINGS & COMMUNITY LINKS ---
  async getPlatformSettings(): Promise<PlatformSettings> {
    if (isFirebaseConfigured() && firestore) {
      try {
        const snap = await getDoc(doc(firestore, 'settings', 'general'));
        if (snap.exists()) {
          return { ...DEFAULT_PLATFORM_SETTINGS, ...(snap.data() as PlatformSettings) };
        }
      } catch (err) {
        console.warn('Firestore getPlatformSettings fallback:', err);
      }
    }
    return getLocal<PlatformSettings>(STORAGE_KEYS.SETTINGS, DEFAULT_PLATFORM_SETTINGS);
  },

  async updatePlatformSettings(settings: Partial<PlatformSettings>): Promise<PlatformSettings> {
    const current = await this.getPlatformSettings();
    const updated: PlatformSettings = {
      ...current,
      ...settings,
      updatedAt: new Date().toISOString(),
    };

    if (isFirebaseConfigured() && auth && auth.currentUser) {
      try {
        const res = await apiClient.adminUpdateSettings(updated);
        if (res && res.settings) {
          setLocal(STORAGE_KEYS.SETTINGS, res.settings);
          return res.settings;
        }
      } catch (err: any) {
        console.error('[ACCA Master dbService] adminUpdateSettings error:', err);
        throw new Error(err?.message || 'Failed to update platform settings via admin API.');
      }
    }
    setLocal(STORAGE_KEYS.SETTINGS, updated);
    return updated;
  },
};
