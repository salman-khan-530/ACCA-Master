import { describe, it, expect } from 'vitest';
import app from '../src/index';

const testEnv = {
  ENVIRONMENT: 'production',
  FIREBASE_PROJECT_ID: 'acca-master-test',
  CORS_ORIGINS: 'https://accamaster.com,http://localhost:5173',
};

describe('CORS Security Middleware', () => {
  it('grants CORS headers to explicitly allowed origin', async () => {
    const res = await app.request(
      'http://localhost/api/health',
      {
        headers: { Origin: 'https://accamaster.com' },
      },
      testEnv
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://accamaster.com');
    expect(res.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    expect(res.headers.get('Vary')).toBe('Origin');
  });

  it('rejects unapproved origin by omitting CORS headers on standard requests', async () => {
    const res = await app.request(
      'http://localhost/api/health',
      {
        headers: { Origin: 'https://unauthorized-attacker.com' },
      },
      testEnv
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(res.headers.get('Access-Control-Allow-Credentials')).toBeNull();
  });

  it('returns 204 with CORS headers on OPTIONS preflight for allowed origin', async () => {
    const res = await app.request(
      'http://localhost/api/health',
      {
        method: 'OPTIONS',
        headers: { Origin: 'http://localhost:5173' },
      },
      testEnv
    );

    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
    expect(res.headers.get('Access-Control-Allow-Methods')).toContain('POST');
  });

  it('returns 403 on OPTIONS preflight for unapproved origin', async () => {
    const res = await app.request(
      'http://localhost/api/health',
      {
        method: 'OPTIONS',
        headers: { Origin: 'https://unauthorized-attacker.com' },
      },
      testEnv
    );

    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data).toMatchObject({
      success: false,
      code: 'CORS_ORIGIN_DENIED',
    });
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});
