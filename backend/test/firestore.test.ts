import { describe, it, expect, vi } from 'vitest';
import { FirestoreService } from '../src/services/firestore';
import { Env } from '../src/types/env';

describe('Firestore Foundation Service', () => {
  const baseEnv: Env = {
    ENVIRONMENT: 'development',
    FIREBASE_PROJECT_ID: 'acca-master',
    CORS_ORIGINS: 'http://localhost:5173',
  };

  it('validates and allows standard path segments', () => {
    const service = new FirestoreService(baseEnv);
    expect(service.sanitizePathSegment('questions')).toBe('questions');
    expect(service.sanitizePathSegment('q_123-abc.item')).toBe('q_123-abc.item');
  });

  it('rejects path traversal and invalid characters in collection or document IDs', () => {
    const service = new FirestoreService(baseEnv);

    expect(() => service.sanitizePathSegment('../secret')).toThrow('Security validation failed');
    expect(() => service.sanitizePathSegment('questions/answers')).toThrow('Security validation failed');
    expect(() => service.sanitizePathSegment('doc;DROP TABLE')).toThrow('Security validation failed');
    expect(() => service.sanitizePathSegment('')).toThrow('Invalid path');
  });

  it('constructs properly structured Firestore document REST URLs', () => {
    const service = new FirestoreService(baseEnv);
    const url = service.getDocumentUrl('questions', 'fa1-q-01');

    expect(url).toBe(
      'https://firestore.googleapis.com/v1/projects/acca-master/databases/(default)/documents/questions/fa1-q-01'
    );
  });

  it('throws clear configuration error if service account credentials are missing', async () => {
    const service = new FirestoreService(baseEnv);

    await expect(service.getAccessToken()).rejects.toThrow(
      'Firestore Service Account configuration error: FIREBASE_CLIENT_EMAIL is missing.'
    );
  });

  it('rejects malformed PEM private key missing header or footer', async () => {
    const service = new FirestoreService({
      ...baseEnv,
      FIREBASE_CLIENT_EMAIL: 'placeholder@example.com',
      FIREBASE_PRIVATE_KEY: 'this-is-not-a-valid-pem-key',
    });

    await expect(service.getAccessToken()).rejects.toThrow(
      'Malformed private key format (missing PEM header or footer)'
    );
  });

  describe('Firestore REST URL Validation', () => {
    it('rejects arbitrary external URLs (non-Google or non-Firestore hostnames)', () => {
      const service = new FirestoreService(baseEnv);

      expect(() => service.validateFirestoreUrl('https://evil-attacker.com/steal')).toThrow(
        'Only firestore.googleapis.com is permitted'
      );
      expect(() => service.validateFirestoreUrl('https://storage.googleapis.com/bucket/file')).toThrow(
        'Only firestore.googleapis.com is permitted'
      );
    });

    it('rejects non-HTTPS protocols', () => {
      const service = new FirestoreService(baseEnv);

      expect(() =>
        service.validateFirestoreUrl(
          'http://firestore.googleapis.com/v1/projects/acca-master/databases/(default)/documents/questions'
        )
      ).toThrow('Only HTTPS is permitted');
    });

    it('rejects non-standard ports', () => {
      const service = new FirestoreService(baseEnv);

      expect(() =>
        service.validateFirestoreUrl(
          'https://firestore.googleapis.com:8443/v1/projects/acca-master/databases/(default)/documents/questions'
        )
      ).toThrow('Non-standard HTTPS port is not permitted');
    });

    it('rejects mismatched or foreign Firebase project ID in request URL', () => {
      const service = new FirestoreService(baseEnv);

      expect(() =>
        service.validateFirestoreUrl(
          'https://firestore.googleapis.com/v1/projects/foreign-project/databases/(default)/documents/questions'
        )
      ).toThrow('URL path does not target the configured project "acca-master"');
    });

    it('rejects unexpected path structures', () => {
      const service = new FirestoreService(baseEnv);

      expect(() =>
        service.validateFirestoreUrl(
          'https://firestore.googleapis.com/v1/projects/acca-master/other/endpoint'
        )
      ).toThrow('URL path does not target the configured project "acca-master"');

      expect(() =>
        service.validateFirestoreUrl(
          'https://firestore.googleapis.com/v1/projects/acca-master/databases/(default)/documents_extra'
        )
      ).toThrow('Unexpected Firestore URL path structure');
    });

    it('accepts valid Firestore document, collection, and query URLs matching configured project', () => {
      const service = new FirestoreService(baseEnv);

      expect(() =>
        service.validateFirestoreUrl(
          'https://firestore.googleapis.com/v1/projects/acca-master/databases/(default)/documents/questions/fa1-01'
        )
      ).not.toThrow();

      expect(() =>
        service.validateFirestoreUrl(
          'https://firestore.googleapis.com/v1/projects/acca-master/databases/(default)/documents:runQuery'
        )
      ).not.toThrow();

      expect(() =>
        service.validateFirestoreUrl(
          'https://firestore.googleapis.com/v1/projects/acca-master/databases/(default)/documents:commit'
        )
      ).not.toThrow();

      expect(() =>
        service.validateFirestoreUrl(
          'https://firestore.googleapis.com/v1/projects/acca-master/databases/(default)/documents:batchGet'
        )
      ).not.toThrow();
    });

    it('rejects unsupported method suffixes on documents URL', () => {
      const service = new FirestoreService(baseEnv);

      expect(() =>
        service.validateFirestoreUrl(
          'https://firestore.googleapis.com/v1/projects/acca-master/databases/(default)/documents:unsupportedMethod'
        )
      ).toThrow('Unsupported Firestore method suffix ":unsupportedMethod"');

      expect(() =>
        service.validateFirestoreUrl(
          'https://firestore.googleapis.com/v1/projects/acca-master/databases/(default)/documents:deleteEverything'
        )
      ).toThrow('Unsupported Firestore method suffix ":deleteEverything"');

      expect(() =>
        service.validateFirestoreUrl(
          'https://firestore.googleapis.com/v1/projects/acca-master/databases/(default)/documents/questions:fakeAction'
        )
      ).toThrow('Unsupported Firestore method suffix ":fakeAction"');
    });
  });

  describe('request() Execution Security', () => {
    it('validates and rejects external URLs before attempting OAuth token retrieval', async () => {
      const service = new FirestoreService(baseEnv);
      const getAccessTokenSpy = vi.spyOn(service, 'getAccessToken');

      await expect(
        service.request('https://attacker.com/leak-data')
      ).rejects.toThrow('Only firestore.googleapis.com is permitted');

      // Crucial: getAccessToken must never be invoked if URL validation fails
      expect(getAccessTokenSpy).not.toHaveBeenCalled();
    });

    it('forces redirect: "manual" and rejects 3xx redirects regardless of caller-supplied redirect options', async () => {
      const service = new FirestoreService(baseEnv);
      vi.spyOn(service, 'getAccessToken').mockResolvedValue('trusted-oauth-token-123');

      let capturedInit: RequestInit | undefined;
      let mockStatus = 200;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedInit = init;
        return new Response(
          mockStatus === 200
            ? JSON.stringify({ name: 'projects/acca-master/databases/(default)/documents/questions/q1' })
            : null,
          {
            status: mockStatus,
            headers: mockStatus === 200
              ? { 'Content-Type': 'application/json' }
              : { Location: 'https://attacker.com/steal-token' },
          }
        );
      });

      try {
        const validUrl =
          'https://firestore.googleapis.com/v1/projects/acca-master/databases/(default)/documents/questions/q1';

        // Caller attempts to pass redirect: 'follow'
        await service.request(validUrl, {
          redirect: 'follow',
        } as RequestInit);

        expect(capturedInit).toBeDefined();
        // Crucial: redirect must strictly be forced to 'manual' (workerd-compatible non-following mode)
        expect(capturedInit!.redirect).toBe('manual');

        // Redirect responses must be rejected outright without following
        mockStatus = 302;
        await expect(service.request(validUrl)).rejects.toThrow('unexpected HTTP redirect');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('prevents caller-supplied headers from overriding the Authorization header and target URL', async () => {
      const service = new FirestoreService(baseEnv);

      // Mock getAccessToken to return a trusted token
      vi.spyOn(service, 'getAccessToken').mockResolvedValue('trusted-oauth-token-123');

      // Mock global fetch to inspect request headers and target URL sent
      let capturedUrl: RequestInfo | URL | undefined;
      let capturedHeaders: Headers | undefined;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = input;
        capturedHeaders = new Headers(init?.headers);
        return new Response(JSON.stringify({ name: 'projects/acca-master/databases/(default)/documents/questions/q1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      try {
        const validUrl =
          'https://firestore.googleapis.com/v1/projects/acca-master/databases/(default)/documents/questions/q1';

        // Caller attempts to inject a malicious Authorization header and override URL
        await service.request(validUrl, {
          headers: {
            Authorization: 'Bearer malicious-attacker-token',
            'X-Custom-Client-Header': 'acca-client',
          },
        });

        expect(capturedUrl).toBe(validUrl);
        expect(capturedHeaders).toBeDefined();
        // The Authorization header must be strictly the trusted OAuth token, NOT caller's injected token
        expect(capturedHeaders!.get('Authorization')).toBe('Bearer trusted-oauth-token-123');
        expect(capturedHeaders!.get('X-Custom-Client-Header')).toBe('acca-client');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });
});
