import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendDir = path.resolve(__dirname, '..');

describe('Worker Bundle & Local Cloudflare Workerd Integration', () => {
  it('bundles the Worker cleanly for workerd and exports RateLimiterDO', async () => {
    const script = `
      import { createRequire } from 'node:module';
      import path from 'node:path';
      import assert from 'node:assert/strict';

      const backendDir = ${JSON.stringify(backendDir)};
      const require = createRequire(path.join(backendDir, 'package.json'));
      const esbuild = require('esbuild');

      const buildResult = await esbuild.build({
        entryPoints: [path.join(backendDir, 'src', 'index.ts')],
        bundle: true,
        write: false,
        format: 'esm',
        target: 'es2022',
        platform: 'neutral',
        conditions: ['workerd', 'worker', 'browser', 'module'],
        mainFields: ['browser', 'module', 'main'],
        external: ['node:*'],
      });

      const code = buildResult.outputFiles[0].text;
      assert.ok(code.length > 0, 'Worker bundle output should be non-empty');
      assert.ok(code.includes('RateLimiterDO'), 'Worker bundle must export RateLimiterDO');
      console.log('BUNDLE_OK');
    `;

    const { stdout } = await execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', script],
      { cwd: backendDir, timeout: 15000 }
    );
    expect(stdout).toContain('BUNDLE_OK');
  }, 20000);

  it('executes the bundled Worker and SQLite-backed RateLimiterDO inside Miniflare/workerd when loopback sockets are permitted', async (ctx) => {
    const script = `
      import { createRequire } from 'node:module';
      import { generateKeyPairSync } from 'node:crypto';
      import path from 'node:path';
      import assert from 'node:assert/strict';

      const backendDir = ${JSON.stringify(backendDir)};
      const require = createRequire(path.join(backendDir, 'package.json'));
      const esbuild = require('esbuild');
      const { Miniflare } = require('miniflare');

      // Generate an ephemeral test-only RSA PKCS#8 keypair so FirestoreService
      // executes genuine RS256 Web Crypto JWT signing inside workerd without any real secret.
      const { privateKey: testPrivateKeyPem } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      });

      const buildResult = await esbuild.build({
        entryPoints: [path.join(backendDir, 'src', 'index.ts')],
        bundle: true,
        write: false,
        format: 'esm',
        target: 'es2022',
        platform: 'neutral',
        conditions: ['workerd', 'worker', 'browser', 'module'],
        mainFields: ['browser', 'module', 'main'],
        external: ['node:*'],
      });

      const mf = new Miniflare({
        modules: [
          {
            type: 'ESModule',
            path: 'worker.mjs',
            contents: buildResult.outputFiles[0].text,
          },
        ],
        compatibilityDate: '2024-09-23',
        compatibilityFlags: ['nodejs_compat'],
        durableObjects: {
          RATE_LIMITER_DO: {
            className: 'RateLimiterDO',
            useSQLite: true,
          },
        },
        bindings: {
          ENVIRONMENT: 'production',
          FIREBASE_PROJECT_ID: 'acca-master',
          CORS_ORIGINS: 'https://accamaster.com',
          FIREBASE_CLIENT_EMAIL: 'mock@acca-master.iam.gserviceaccount.com',
          FIREBASE_PRIVATE_KEY: testPrivateKeyPem,
          RATE_LIMIT_SHARDS: '1',
        },
        outboundService(request) {
          if (request.url === 'https://oauth2.googleapis.com/token' && request.method === 'POST') {
            return new Response(
              JSON.stringify({
                access_token: 'mock-miniflare-test-access-token',
                expires_in: 3600,
                token_type: 'Bearer',
              }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }
            );
          }
          if (request.url.includes('firestore.googleapis.com')) {
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response('Not Found', { status: 404 });
        },
      });

      try {
        const directRes = await mf.dispatchFetch('http://localhost/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: 'test', maxRequests: 1, windowSeconds: 60 }),
        });
        assert.equal(directRes.status, 404);

        const burst = await Promise.all(
          Array.from({ length: 20 }, () =>
            mf.dispatchFetch('http://localhost/api/leaderboard', {
              headers: { 'cf-connecting-ip': '203.0.113.77' },
            })
          )
        );
        for (const r of burst) assert.equal(r.status, 200);

        for (let i = 0; i < 40; i++) {
          const r = await mf.dispatchFetch('http://localhost/api/leaderboard', {
            headers: { 'cf-connecting-ip': '203.0.113.77' },
          });
          assert.equal(r.status, 200);
        }

        const blockedRes = await mf.dispatchFetch('http://localhost/api/leaderboard', {
          headers: { 'cf-connecting-ip': '203.0.113.77' },
        });
        assert.equal(blockedRes.status, 429);
        assert.ok(blockedRes.headers.get('Retry-After'));
        const blockedBody = await blockedRes.json();
        assert.equal(blockedBody.code, 'TOO_MANY_REQUESTS');

        const otherIpRes = await mf.dispatchFetch('http://localhost/api/leaderboard', {
          headers: { 'cf-connecting-ip': '203.0.113.88' },
        });
        assert.equal(otherIpRes.status, 200);
        const otherIpBody = await otherIpRes.json();
        assert.equal(otherIpBody.success, true);

        const otherIpSecondRes = await mf.dispatchFetch('http://localhost/api/leaderboard', {
          headers: { 'cf-connecting-ip': '203.0.113.88' },
        });
        assert.equal(otherIpSecondRes.status, 200);

        // First IP remains blocked on the same shared shard (RATE_LIMIT_SHARDS=1)
        const stillBlockedRes = await mf.dispatchFetch('http://localhost/api/leaderboard', {
          headers: { 'cf-connecting-ip': '203.0.113.77' },
        });
        assert.equal(stillBlockedRes.status, 429);

        console.log('MINIFLARE_DO_INTEGRATION_OK');
      } finally {
        await mf.dispose();
      }
    `;

    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        ['--input-type=module', '-e', script],
        { cwd: backendDir, timeout: 25000 }
      );
      expect(stdout).toContain('MINIFLARE_DO_INTEGRATION_OK');
    } catch (err: any) {
      const msg = String(err?.stderr || err?.message || '');
      if (msg.includes('EACCES') || msg.includes('EPERM')) {
        console.info(
          '[Miniflare DO Status] workerd loopback TCP sockets blocked by sandbox (EACCES/EPERM); skipping live workerd dispatch check.'
        );
        ctx.skip();
        return;
      }
      throw err;
    }
  }, 30000);
});
