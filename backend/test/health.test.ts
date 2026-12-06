import { describe, it, expect } from 'vitest';
import app from '../src/index';

describe('ACCA Master Backend — Health Endpoint & Router', () => {
  it('GET / responds with online status and service metadata', async () => {
    const res = await app.request('http://localhost/', {}, {
      ENVIRONMENT: 'test',
      FIREBASE_PROJECT_ID: 'acca-master-test',
      CORS_ORIGINS: 'http://localhost:5173',
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toMatchObject({
      service: 'ACCA Master Edge API',
      status: 'online',
      version: '1.0.0',
    });
  });

  it('GET /api/health responds with 200 OK and no credential diagnostics', async () => {
    const res = await app.request('http://localhost/api/health', {}, {
      ENVIRONMENT: 'development',
      FIREBASE_PROJECT_ID: 'acca-master',
      CORS_ORIGINS: 'http://localhost:5173',
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('ok');
    expect(data.service).toBe('acca-master-backend');
    expect(data.version).toBe('1.0.0');
    expect(data.environment).toBe('development');
    expect(typeof data.timestamp).toBe('string');
    expect(typeof data.uptimeSeconds).toBe('number');

    // Security assertion: Never expose credential configuration or internal config keys
    expect(data.config).toBeUndefined();
    expect(data.hasServiceAccount).toBeUndefined();
  });

  it('GET /undefined-route returns standard structured 404', async () => {
    const res = await app.request('http://localhost/some-unknown-path', {}, {
      ENVIRONMENT: 'development',
      FIREBASE_PROJECT_ID: 'acca-master',
      CORS_ORIGINS: 'http://localhost:5173',
    });

    expect(res.status).toBe(404);
    const data = await res.json();
    expect(data).toMatchObject({
      success: false,
      code: 'NOT_FOUND',
    });
  });
});
