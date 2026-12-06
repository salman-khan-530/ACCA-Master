import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  FirestoreService,
  encodeFirestoreValue,
  decodeFirestoreValue,
  decodeFirestoreDocument,
} from '../src/services/firestore';
import { Env } from '../src/types/env';

describe('Firestore REST Transactions & Preconditions', () => {
  const baseEnv: Env = {
    ENVIRONMENT: 'development',
    FIREBASE_PROJECT_ID: 'acca-master',
    CORS_ORIGINS: 'http://localhost:5173',
  };

  let service: FirestoreService;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    service = new FirestoreService(baseEnv);
    vi.spyOn(service, 'getAccessToken').mockResolvedValue('test-oauth-token');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe('Value Encoding & Decoding', () => {
    it('encodes primitive and complex JavaScript values into Firestore REST format', () => {
      expect(encodeFirestoreValue('hello')).toEqual({ stringValue: 'hello' });
      expect(encodeFirestoreValue(42)).toEqual({ integerValue: '42' });
      expect(encodeFirestoreValue(3.14)).toEqual({ doubleValue: 3.14 });
      expect(encodeFirestoreValue(true)).toEqual({ booleanValue: true });
      expect(encodeFirestoreValue(null)).toEqual({ nullValue: null });
      expect(encodeFirestoreValue(undefined)).toEqual({ nullValue: null });
      expect(encodeFirestoreValue(['a', 1])).toEqual({
        arrayValue: { values: [{ stringValue: 'a' }, { integerValue: '1' }] },
      });
      expect(encodeFirestoreValue({ key: 'val' })).toEqual({
        mapValue: { fields: { key: { stringValue: 'val' } } },
      });
    });

    it('encodes Date, references, bytes, and geopoints into REST v1 types', () => {
      const date = new Date('2026-11-26T12:00:00.000Z');
      expect(encodeFirestoreValue(date)).toEqual({ timestampValue: '2026-11-26T12:00:00.000Z' });

      // Explicit wrapped types
      expect(
        encodeFirestoreValue({ referenceValue: 'projects/acca-master/databases/(default)/documents/users/u1' })
      ).toEqual({ referenceValue: 'projects/acca-master/databases/(default)/documents/users/u1' });

      expect(encodeFirestoreValue({ bytesValue: 'dGVzdA==' })).toEqual({ bytesValue: 'dGVzdA==' });

      expect(encodeFirestoreValue({ geoPointValue: { latitude: 51.5, longitude: -0.12 } })).toEqual({
        geoPointValue: { latitude: 51.5, longitude: -0.12 },
      });

      // Sentinel _type pattern
      expect(encodeFirestoreValue({ _type: 'reference', reference: 'projects/.../users/u2' })).toEqual({
        referenceValue: 'projects/.../users/u2',
      });
      expect(encodeFirestoreValue({ _type: 'bytes', bytes: 'AQIDBA==' })).toEqual({
        bytesValue: 'AQIDBA==',
      });
      expect(encodeFirestoreValue({ _type: 'geoPoint', latitude: 24.86, longitude: 67.0 })).toEqual({
        geoPointValue: { latitude: 24.86, longitude: 67.0 },
      });
      expect(encodeFirestoreValue({ _type: 'timestamp', timestamp: '2026-01-01T00:00:00Z' })).toEqual({
        timestampValue: '2026-01-01T00:00:00Z',
      });
    });

    it('rejects unsupported types and invalid numbers on encode', () => {
      expect(() => encodeFirestoreValue(NaN)).toThrow('Cannot encode NaN');
      expect(() => encodeFirestoreValue(Infinity)).toThrow('Cannot encode NaN or non-finite');
      expect(() => encodeFirestoreValue(Symbol('test'))).toThrow('Unsupported Firestore value type: symbol');
      expect(() => encodeFirestoreValue(() => {})).toThrow('Unsupported Firestore value type: function');
      expect(() => encodeFirestoreValue(BigInt(100))).toThrow('Unsupported Firestore value type: bigint');
    });

    it('decodes Firestore REST DocumentFields back to JavaScript values across all 11 types', () => {
      expect(decodeFirestoreValue({ stringValue: 'hello' })).toBe('hello');
      expect(decodeFirestoreValue({ integerValue: '42' })).toBe(42);
      expect(decodeFirestoreValue({ doubleValue: 3.14 })).toBe(3.14);
      expect(decodeFirestoreValue({ booleanValue: false })).toBe(false);
      expect(decodeFirestoreValue({ nullValue: null })).toBeNull();
      expect(decodeFirestoreValue({ timestampValue: '2026-11-26T12:00:00Z' })).toBe('2026-11-26T12:00:00Z');
      expect(decodeFirestoreValue({ referenceValue: 'projects/.../users/u1' })).toBe('projects/.../users/u1');
      expect(decodeFirestoreValue({ bytesValue: 'dGVzdA==' })).toBe('dGVzdA==');
      expect(decodeFirestoreValue({ geoPointValue: { latitude: 51.5, longitude: -0.12 } })).toEqual({
        latitude: 51.5,
        longitude: -0.12,
      });
      expect(
        decodeFirestoreValue({
          arrayValue: { values: [{ stringValue: 'a' }, { integerValue: '1' }] },
        })
      ).toEqual(['a', 1]);
      expect(
        decodeFirestoreValue({
          mapValue: { fields: { key: { stringValue: 'val' } } },
        })
      ).toEqual({ key: 'val' });
    });

    it('rejects invalid or unrecognized DocumentFields on decode', () => {
      expect(() => decodeFirestoreValue(null as any)).toThrow('Invalid Firestore DocumentField');
      expect(() => decodeFirestoreValue(undefined as any)).toThrow('Invalid Firestore DocumentField');
      expect(() => decodeFirestoreValue({ unknownField: 'test' } as any)).toThrow(
        'Unsupported or unrecognized Firestore DocumentField'
      );
    });

    it('decodes complete Firestore REST document response with metadata', () => {
      const doc = {
        name: 'projects/acca-master/databases/(default)/documents/exam_attempts/att-123',
        fields: {
          status: { stringValue: 'in_progress' },
          marks: { integerValue: '50' },
          passed: { booleanValue: true },
        },
        createTime: '2026-01-01T10:00:00.000000Z',
        updateTime: '2026-01-01T10:05:00.000000Z',
      };

      const decoded = decodeFirestoreDocument(doc);
      expect(decoded.id).toBe('att-123');
      expect(decoded.data).toEqual({
        status: 'in_progress',
        marks: 50,
        passed: true,
      });
      expect(decoded.createTime).toBe('2026-01-01T10:00:00.000000Z');
      expect(decoded.updateTime).toBe('2026-01-01T10:05:00.000000Z');
    });
  });

  describe('beginTransaction()', () => {
    it('begins a read-write transaction and returns transaction ID', async () => {
      let capturedUrl = '';
      let capturedBody: any;

      globalThis.fetch = vi.fn().mockImplementation(async (input: any, init: any) => {
        capturedUrl = input.toString();
        capturedBody = JSON.parse(init.body);
        return new Response(JSON.stringify({ transaction: 'tx-base64-token-abc123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const txId = await service.beginTransaction();

      expect(txId).toBe('tx-base64-token-abc123');
      expect(capturedUrl).toBe(
        'https://firestore.googleapis.com/v1/projects/acca-master/databases/(default)/documents:beginTransaction'
      );
      expect(capturedBody).toEqual({
        options: {
          readWrite: {},
        },
      });
    });

    it('passes retryTransaction ID when retrying a transaction', async () => {
      let capturedBody: any;
      globalThis.fetch = vi.fn().mockImplementation(async (input: any, init: any) => {
        capturedBody = JSON.parse(init.body);
        return new Response(JSON.stringify({ transaction: 'tx-new-id' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const txId = await service.beginTransaction('tx-old-id');

      expect(txId).toBe('tx-new-id');
      expect(capturedBody).toEqual({
        options: {
          readWrite: {
            retryTransaction: 'tx-old-id',
          },
        },
      });
    });

    it('throws error if beginTransaction response is missing transaction ID', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async () => {
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      await expect(service.beginTransaction()).rejects.toThrow('missing transaction ID');
    });
  });

  describe('getDocumentInTransaction()', () => {
    it('sends transaction ID in URL query parameter and returns decoded document', async () => {
      let capturedUrl = '';

      globalThis.fetch = vi.fn().mockImplementation(async (input: any) => {
        capturedUrl = input.toString();
        return new Response(
          JSON.stringify({
            name: 'projects/acca-master/databases/(default)/documents/exam_attempts/att-1',
            fields: {
              status: { stringValue: 'in_progress' },
              totalQuestions: { integerValue: '20' },
            },
            createTime: '2026-01-01T10:00:00.000Z',
            updateTime: '2026-01-01T10:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      const result = await service.getDocumentInTransaction(
        'exam_attempts',
        'att-1',
        'tx-base64-token-abc123'
      );

      expect(result).not.toBeNull();
      expect(result!.id).toBe('att-1');
      expect(result!.data).toEqual({ status: 'in_progress', totalQuestions: 20 });
      expect(result!.updateTime).toBe('2026-01-01T10:00:00.000Z');
      expect(capturedUrl).toContain('transaction=tx-base64-token-abc123');
    });

    it('returns null when document does not exist (HTTP 404)', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async () => {
        return new Response(
          JSON.stringify({ error: { code: 404, message: 'Document not found' } }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        );
      });

      const result = await service.getDocumentInTransaction(
        'exam_attempts',
        'nonexistent-doc',
        'tx-id-123'
      );

      expect(result).toBeNull();
    });

    it('throws error when transactionId is empty or missing', async () => {
      await expect(
        service.getDocumentInTransaction('exam_attempts', 'att-1', '')
      ).rejects.toThrow('transactionId must be a non-empty string');
    });
  });

  describe('commitTransaction() & Preconditions', () => {
    it('commits transaction writes and returns write results', async () => {
      let capturedUrl = '';
      let capturedBody: any;

      globalThis.fetch = vi.fn().mockImplementation(async (input: any, init: any) => {
        capturedUrl = input.toString();
        capturedBody = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            commitTime: '2026-01-01T10:05:00.000Z',
            writeResults: [{ updateTime: '2026-01-01T10:05:00.000Z' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      const write = service.buildWrite({
        collection: 'exam_attempts',
        documentId: 'att-1',
        data: { status: 'submitted', percentage: 85 },
      });

      const res = await service.commitTransaction('tx-active-id', [write]);

      expect(res.commitTime).toBe('2026-01-01T10:05:00.000Z');
      expect(res.writeResults.length).toBe(1);
      expect(capturedUrl).toBe(
        'https://firestore.googleapis.com/v1/projects/acca-master/databases/(default)/documents:commit'
      );
      expect(capturedBody.transaction).toBe('tx-active-id');
      expect(capturedBody.writes[0].update.name).toBe(
        'projects/acca-master/databases/(default)/documents/exam_attempts/att-1'
      );
      expect(capturedBody.writes[0].update.fields.status).toEqual({ stringValue: 'submitted' });
      expect(capturedBody.writes[0].update.fields.percentage).toEqual({ integerValue: '85' });
    });

    it('supports currentDocument.updateTime precondition to detect concurrent update conflicts', async () => {
      let capturedBody: any;

      globalThis.fetch = vi.fn().mockImplementation(async (input: any, init: any) => {
        capturedBody = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            commitTime: '2026-01-01T10:10:00.000Z',
            writeResults: [{ updateTime: '2026-01-01T10:10:00.000Z' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      const writeWithPrecondition = service.buildWrite({
        collection: 'exam_attempts',
        documentId: 'att-1',
        data: { status: 'submitted' },
        precondition: {
          updateTime: '2026-01-01T10:00:00.000Z',
        },
      });

      await service.commitTransaction('tx-123', [writeWithPrecondition]);

      expect(capturedBody.writes[0].currentDocument).toEqual({
        updateTime: '2026-01-01T10:00:00.000Z',
      });
    });

    it('rejects commit and propagates error when updateTime precondition fails (HTTP 409 conflict)', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async () => {
        return new Response(
          JSON.stringify({ error: { code: 409, message: 'ABORTED: Document was modified concurrently' } }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        );
      });

      const write = service.buildWrite({
        collection: 'exam_attempts',
        documentId: 'att-1',
        data: { status: 'submitted' },
        precondition: { updateTime: '2026-01-01T09:00:00.000Z' },
      });

      await expect(service.commitTransaction('tx-123', [write])).rejects.toThrow(
        'Database request failed with HTTP 409'
      );
    });

    it('supports currentDocument.exists = false precondition for atomic conditional creation', async () => {
      let capturedBody: any;

      globalThis.fetch = vi.fn().mockImplementation(async (input: any, init: any) => {
        capturedBody = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            commitTime: '2026-01-01T10:00:00.000Z',
            writeResults: [{ updateTime: '2026-01-01T10:00:00.000Z' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      const conditionalCreate = service.buildWrite({
        collection: 'question_attempts',
        documentId: 'user1_q1',
        data: { selectedOptionId: 'A', isCorrect: true },
        precondition: { exists: false },
      });

      await service.commitTransaction('tx-123', [conditionalCreate]);

      expect(capturedBody.writes[0].currentDocument).toEqual({
        exists: false,
      });
    });
  });

  describe('rollbackTransaction()', () => {
    it('sends transaction rollback request with transaction ID', async () => {
      let capturedUrl = '';
      let capturedBody: any;

      globalThis.fetch = vi.fn().mockImplementation(async (input: any, init: any) => {
        capturedUrl = input.toString();
        capturedBody = JSON.parse(init.body);
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      await service.rollbackTransaction('tx-to-abort');

      expect(capturedUrl).toBe(
        'https://firestore.googleapis.com/v1/projects/acca-master/databases/(default)/documents:rollback'
      );
      expect(capturedBody).toEqual({ transaction: 'tx-to-abort' });
    });

    it('throws error when transactionId is missing or empty', async () => {
      await expect(service.rollbackTransaction('')).rejects.toThrow(
        'transactionId must be a non-empty string'
      );
    });
  });
});
