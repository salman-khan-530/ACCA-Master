import { auth, isFirebaseConfigured } from './firebase';

function getApiBaseUrl(): string {
  const envUrl = import.meta.env.VITE_BACKEND_API_URL;
  const isProd = Boolean(import.meta.env.PROD);

  if (isProd) {
    if (!envUrl || typeof envUrl !== 'string' || envUrl.trim().length === 0) {
      throw new Error(
        '[ACCA Master API Client] Configuration error: VITE_BACKEND_API_URL is missing or empty in production mode.'
      );
    }

    const trimmed = envUrl.trim();
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(
        `[ACCA Master API Client] Configuration error: VITE_BACKEND_API_URL is not a valid URL ("${trimmed}").`
      );
    }

    if (parsed.protocol !== 'https:') {
      throw new Error(
        `[ACCA Master API Client] Configuration error: VITE_BACKEND_API_URL must use the HTTPS protocol in production (received "${parsed.protocol}").`
      );
    }

    return trimmed.replace(/\/+$/, '');
  }

  if (envUrl && typeof envUrl === 'string' && envUrl.trim().length > 0) {
    return envUrl.trim().replace(/\/+$/, '');
  }

  return 'http://localhost:8787';
}

const API_BASE_URL = getApiBaseUrl();

/**
 * Helper to retrieve the current Firebase user ID token.
 */
async function getAuthToken(): Promise<string | null> {
  if (isFirebaseConfigured() && auth && auth.currentUser) {
    try {
      return await auth.currentUser.getIdToken();
    } catch (err) {
      console.warn('[ACCA Master API Client] Failed to retrieve Firebase ID token:', err);
      return null;
    }
  }
  return null;
}

/**
 * Authenticated API Request Wrapper.
 */
async function apiRequest<T = any>(
  endpoint: string,
  options: RequestInit = {}
): Promise<T> {
  const token = await getAuthToken();
  const headers = new Headers(options.headers || {});
  headers.set('Content-Type', 'application/json');

  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const url = endpoint.startsWith('http') ? endpoint : `${API_BASE_URL}${endpoint}`;

  let res: Response;
  try {
    res = await fetch(url, {
      ...options,
      headers,
    });
  } catch (err: any) {
    throw new Error(
      `Network error connecting to backend service (${endpoint}). Please verify your connection.`
    );
  }

  let data: any;
  try {
    data = await res.json();
  } catch {
    throw new Error(`Invalid JSON response from server (HTTP ${res.status}).`);
  }

  if (!res.ok) {
    const errorMsg = data?.error || `Request failed with HTTP ${res.status}.`;
    const error: any = new Error(errorMsg);
    error.status = res.status;
    error.code = data?.code;
    error.details = data;
    throw error;
  }

  return data as T;
}

export const apiClient = {
  // --- PRACTICE VERIFICATION ---
  async verifyPracticeAnswer(input: {
    questionId: string;
    selectedOptionId: string;
    paperId?: string;
    topicId?: string;
    timeSpentSeconds?: number;
  }): Promise<{
    success: boolean;
    isCorrect: boolean;
    correctOptionId: string;
    explanation: string;
    alreadyAttempted: boolean;
  }> {
    return await apiRequest('/api/practice/verify', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  // --- MOCK EXAM LIFECYCLE ---
  async startExam(mockExamId: string): Promise<{
    success: boolean;
    attempt: any;
    questions: any[];
    message?: string;
  }> {
    return await apiRequest('/api/exams/start', {
      method: 'POST',
      body: JSON.stringify({ mockExamId }),
    });
  },

  async getExamSession(attemptId: string): Promise<{
    success: boolean;
    attempt: any;
    questions: any[];
  }> {
    return await apiRequest(`/api/exams/${encodeURIComponent(attemptId)}`, {
      method: 'GET',
    });
  },

  async autosaveExam(
    attemptId: string,
    payload: {
      answers: Record<string, string>;
      markedForReview: string[];
      clientVersion?: number;
      timeSpentSeconds?: number;
    }
  ): Promise<{
    success: boolean;
    autosaveVersion: number;
    savedAt: string;
  }> {
    return await apiRequest(`/api/exams/${encodeURIComponent(attemptId)}/autosave`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  async submitExam(
    attemptId: string,
    payload: {
      answers?: Record<string, string>;
      markedForReview?: string[];
    }
  ): Promise<{
    success: boolean;
    status: 'submitted' | 'timed_out';
    isLate: boolean;
    totalMarks: number;
    obtainedMarks: number;
    percentage: number;
    isPassed: boolean;
    submittedAt: string;
  }> {
    return await apiRequest(`/api/exams/${encodeURIComponent(attemptId)}/submit`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async getExamResult(attemptId: string): Promise<{
    success: boolean;
    attempt: any;
    reviewQuestions: any[];
  }> {
    return await apiRequest(`/api/exams/${encodeURIComponent(attemptId)}/result`, {
      method: 'GET',
    });
  },

  // --- LEADERBOARD & STATS ---
  async getLeaderboard(paperId?: string): Promise<{
    success: boolean;
    leaderboard: any[];
  }> {
    const query = paperId ? `?paperId=${encodeURIComponent(paperId)}` : '';
    return await apiRequest(`/api/leaderboard${query}`, {
      method: 'GET',
    });
  },

  // --- ADMIN MANAGEMENT ---
  async adminAddQuestion(question: any): Promise<{ success: boolean; id: string }> {
    return await apiRequest('/api/admin/questions', {
      method: 'POST',
      body: JSON.stringify(question),
    });
  },

  async adminUpdateQuestion(id: string, updates: any): Promise<{ success: boolean }> {
    return await apiRequest(`/api/admin/questions/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
  },

  async adminDeleteQuestion(id: string): Promise<{ success: boolean }> {
    return await apiRequest(`/api/admin/questions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async adminImportQuestions(questions: any[]): Promise<{ success: boolean; importedCount: number }> {
    return await apiRequest('/api/admin/questions/import', {
      method: 'POST',
      body: JSON.stringify({ questions }),
    });
  },

  async adminUpdateStudentStatus(
    uid: string,
    status: 'active' | 'inactive'
  ): Promise<{ success: boolean }> {
    return await apiRequest(`/api/admin/students/${encodeURIComponent(uid)}/status`, {
      method: 'PUT',
      body: JSON.stringify({ status }),
    });
  },

  // --- ADMIN PAPERS (SEC-01) ---
  async adminGetPapers(): Promise<{ success: boolean; papers: any[] }> {
    return await apiRequest('/api/admin/papers', { method: 'GET' });
  },

  async adminAddPaper(paper: any): Promise<{ success: boolean; id: string }> {
    return await apiRequest('/api/admin/papers', {
      method: 'POST',
      body: JSON.stringify(paper),
    });
  },

  async adminUpdatePaper(id: string, updates: any): Promise<{ success: boolean }> {
    return await apiRequest(`/api/admin/papers/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
  },

  async adminDeletePaper(id: string): Promise<{ success: boolean }> {
    return await apiRequest(`/api/admin/papers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // --- ADMIN TOPICS (SEC-01) ---
  async adminGetTopics(paperId?: string): Promise<{ success: boolean; topics: any[] }> {
    const q = paperId ? `?paperId=${encodeURIComponent(paperId)}` : '';
    return await apiRequest(`/api/admin/topics${q}`, { method: 'GET' });
  },

  async adminAddTopic(topic: any): Promise<{ success: boolean; id: string }> {
    return await apiRequest('/api/admin/topics', {
      method: 'POST',
      body: JSON.stringify(topic),
    });
  },

  async adminUpdateTopic(id: string, updates: any): Promise<{ success: boolean }> {
    return await apiRequest(`/api/admin/topics/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
  },

  async adminDeleteTopic(id: string): Promise<{ success: boolean }> {
    return await apiRequest(`/api/admin/topics/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // --- ADMIN MOCK EXAMS (SEC-01) ---
  async adminGetMockExams(paperId?: string): Promise<{ success: boolean; mockExams: any[] }> {
    const q = paperId ? `?paperId=${encodeURIComponent(paperId)}` : '';
    return await apiRequest(`/api/admin/mock-exams${q}`, { method: 'GET' });
  },

  async adminAddMockExam(mock: any): Promise<{ success: boolean; id: string }> {
    return await apiRequest('/api/admin/mock-exams', {
      method: 'POST',
      body: JSON.stringify(mock),
    });
  },

  async adminUpdateMockExam(id: string, updates: any): Promise<{ success: boolean }> {
    return await apiRequest(`/api/admin/mock-exams/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
  },

  async adminDeleteMockExam(id: string): Promise<{ success: boolean }> {
    return await apiRequest(`/api/admin/mock-exams/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // --- ADMIN LEARNING RESOURCES (SEC-01) ---
  async adminGetResources(paperId?: string, category?: string): Promise<{ success: boolean; resources: any[] }> {
    const params = new URLSearchParams();
    if (paperId) params.set('paperId', paperId);
    if (category) params.set('category', category);
    const qs = params.toString() ? `?${params.toString()}` : '';
    return await apiRequest(`/api/admin/resources${qs}`, { method: 'GET' });
  },

  async adminAddResource(resource: any): Promise<{ success: boolean; id: string }> {
    return await apiRequest('/api/admin/resources', {
      method: 'POST',
      body: JSON.stringify(resource),
    });
  },

  async adminUpdateResource(id: string, updates: any): Promise<{ success: boolean }> {
    return await apiRequest(`/api/admin/resources/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
  },

  async adminDeleteResource(id: string): Promise<{ success: boolean }> {
    return await apiRequest(`/api/admin/resources/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // --- ADMIN ANNOUNCEMENTS (SEC-01) ---
  async adminGetAnnouncements(): Promise<{ success: boolean; announcements: any[] }> {
    return await apiRequest('/api/admin/announcements', { method: 'GET' });
  },

  async adminAddAnnouncement(announcement: any): Promise<{ success: boolean; id: string }> {
    return await apiRequest('/api/admin/announcements', {
      method: 'POST',
      body: JSON.stringify(announcement),
    });
  },

  async adminUpdateAnnouncement(id: string, updates: any): Promise<{ success: boolean }> {
    return await apiRequest(`/api/admin/announcements/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
  },

  async adminDeleteAnnouncement(id: string): Promise<{ success: boolean }> {
    return await apiRequest(`/api/admin/announcements/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // --- ADMIN PLATFORM SETTINGS (SEC-01) ---
  async adminGetSettings(): Promise<{ success: boolean; settings: any }> {
    return await apiRequest('/api/admin/settings', { method: 'GET' });
  },

  async adminUpdateSettings(settings: any): Promise<{ success: boolean; settings: any }> {
    return await apiRequest('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify(settings),
    });
  },
};
