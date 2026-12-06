export interface VerifiedTokenUser {
  uid: string;
  email: string;
  name?: string;
  claims: Record<string, unknown>;
}

export interface AuthErrorResponse {
  success: false;
  error: string;
  code: 'UNAUTHORIZED' | 'FORBIDDEN' | 'INVALID_TOKEN' | 'EXPIRED_TOKEN';
}
