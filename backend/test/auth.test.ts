import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { requireAuth } from '../src/middleware/auth';
import { FirestoreService } from '../src/services/firestore';
import { Env, Variables } from '../src/types/env';

describe('Authentication Middleware (ID Token Validation)', () => {
  const testApp = new Hono<{ Bindings: Env; Variables: Variables }>();

  testApp.get('/protected', requireAuth(), (c) => {
    const user = c.get('user');
    return c.json({ success: true, user });
  });

  const testEnv = {
    ENVIRONMENT: 'production',
    FIREBASE_PROJECT_ID: 'acca-master',
    CORS_ORIGINS: '*',
  };

  it('rejects request with missing Authorization header', async () => {
    const res = await testApp.request('http://localhost/protected', {}, testEnv);

    expect(res.status).toBe(401);
    const data = await res.json();
    expect(data).toMatchObject({
      success: false,
      code: 'UNAUTHORIZED',
    });
  });

  it('rejects request with malformed Authorization format (Basic instead of Bearer)', async () => {
    const res = await testApp.request(
      'http://localhost/protected',
      {
        headers: { Authorization: 'Basic dXNlcjpwYXNz' },
      },
      testEnv
    );

    expect(res.status).toBe(401);
    const data = await res.json();
    expect(data).toMatchObject({
      success: false,
      code: 'UNAUTHORIZED',
    });
  });

  it('rejects malformed token structure (not 3 parts)', async () => {
    const res = await testApp.request(
      'http://localhost/protected',
      {
        headers: { Authorization: 'Bearer this-is-not-a-valid-jwt' },
      },
      testEnv
    );

    expect(res.status).toBe(401);
    const data = await res.json();
    expect(data).toEqual({
      success: false,
      error: 'Authentication failed: invalid token format.',
      code: 'INVALID_TOKEN',
    });
  });

  it('rejects forged/unverified JWT and returns generic message without leaking crypto trace', async () => {
    // 3-part base64 dummy JWT with forged signature
    const fakeToken =
      'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJhdHRhY2tlciIsImF1ZCI6ImFjY2EtbWFzdGVyIn0.InZhbGlkX3NpZ25hdHVyZQ';

    const res = await testApp.request(
      'http://localhost/protected',
      {
        headers: { Authorization: `Bearer ${fakeToken}` },
      },
      testEnv
    );

    expect(res.status).toBe(401);
    const data = await res.json();
    expect(data).toEqual({
      success: false,
      error: 'Authentication failed: invalid or expired token.',
      code: 'INVALID_TOKEN',
    });
  });

  it('does not leak raw tokens or sensitive details in diagnostic logging', async () => {
    const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const fakeToken =
      'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJhdHRhY2tlciIsImF1ZCI6ImFjY2EtbWFzdGVyIn0.InZhbGlkX3NpZ25hdHVyZQ';

    try {
      await testApp.request(
        'http://localhost/protected',
        {
          headers: { Authorization: `Bearer ${fakeToken}` },
        },
        testEnv
      );

      expect(consoleSpy).toHaveBeenCalled();
      const loggedMessage = consoleSpy.mock.calls[0]?.[0] || '';
      expect(loggedMessage).not.toContain(fakeToken);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('fails closed when FIREBASE_PROJECT_ID is unset and isolates auth/Firestore URLs per configured project ID', async () => {
    // Missing FIREBASE_PROJECT_ID (e.g. unconfigured staging environment) fails closed cleanly
    const unsetEnvRes = await testApp.request(
      'http://localhost/protected',
      {
        headers: { Authorization: 'Bearer header.payload.signature' },
      },
      {
        ENVIRONMENT: 'staging',
        FIREBASE_PROJECT_ID: '',
        CORS_ORIGINS: 'https://staging.accamaster.com',
      } as Env
    );
    expect(unsetEnvRes.status).toBe(500);
    expect((await unsetEnvRes.json()).code).toBe('SERVER_MISCONFIGURED');

    const stagingFirestore = new FirestoreService({
      ENVIRONMENT: 'staging',
      FIREBASE_PROJECT_ID: 'example-staging-project',
      CORS_ORIGINS: 'https://staging.accamaster.com',
    });
    const prodFirestore = new FirestoreService({
      ENVIRONMENT: 'production',
      FIREBASE_PROJECT_ID: 'acca-master',
      CORS_ORIGINS: 'https://accamaster.com',
    });

    expect(stagingFirestore.getDocumentUrl('questions', 'q-1')).toBe(
      'https://firestore.googleapis.com/v1/projects/example-staging-project/databases/(default)/documents/questions/q-1'
    );
    expect(prodFirestore.getDocumentUrl('questions', 'q-1')).toBe(
      'https://firestore.googleapis.com/v1/projects/acca-master/databases/(default)/documents/questions/q-1'
    );

    expect(() =>
      stagingFirestore.validateFirestoreUrl(
        'https://firestore.googleapis.com/v1/projects/acca-master/databases/(default)/documents/questions/q-1'
      )
    ).toThrow('URL path does not target the configured project "example-staging-project"');

    const unconfiguredFirestore = new FirestoreService({
      ENVIRONMENT: 'staging',
      FIREBASE_PROJECT_ID: '',
      CORS_ORIGINS: 'https://staging.accamaster.com',
    });
    expect(() => unconfiguredFirestore.getDocumentUrl('questions', 'q-1')).toThrow(
      'FIREBASE_PROJECT_ID is not set'
    );
  });
});
