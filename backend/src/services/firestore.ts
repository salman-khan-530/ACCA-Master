import { Env } from '../types/env';
import {
  FirestorePrecondition,
  FirestoreDocumentField,
  FirestoreDocument,
  FirestoreWrite,
  FirestoreCommitResponse,
  FirestoreBeginTransactionResponse,
} from '../types/firestore';

/**
 * Encodes a JavaScript value to a Firestore REST v1 typed DocumentField.
 * Explicitly supports all 11 Firestore REST types:
 * stringValue, integerValue, doubleValue, booleanValue, nullValue, timestampValue,
 * mapValue, arrayValue, referenceValue, bytesValue, geoPointValue.
 * Rejects unsupported types (function, symbol, bigint, NaN) with descriptive errors.
 */
export function encodeFirestoreValue(val: any): FirestoreDocumentField {
  if (val === null || val === undefined) {
    return { nullValue: null };
  }
  if (typeof val === 'boolean') {
    return { booleanValue: val };
  }
  if (typeof val === 'number') {
    if (Number.isNaN(val) || !Number.isFinite(val)) {
      throw new Error('Cannot encode NaN or non-finite number to Firestore value');
    }
    if (Number.isInteger(val)) {
      return { integerValue: val.toString() };
    }
    return { doubleValue: val };
  }
  if (typeof val === 'string') {
    return { stringValue: val };
  }
  if (val instanceof Date) {
    return { timestampValue: val.toISOString() };
  }
  if (Array.isArray(val)) {
    return {
      arrayValue: {
        values: val.map(encodeFirestoreValue),
      },
    };
  }
  if (typeof val === 'object') {
    // Direct or wrapped Firestore typed objects
    if ('referenceValue' in val && typeof val.referenceValue === 'string') {
      return { referenceValue: val.referenceValue };
    }
    if ('bytesValue' in val && typeof val.bytesValue === 'string') {
      return { bytesValue: val.bytesValue };
    }
    if ('timestampValue' in val && typeof val.timestampValue === 'string') {
      return { timestampValue: val.timestampValue };
    }
    if ('geoPointValue' in val && val.geoPointValue && typeof val.geoPointValue === 'object') {
      return {
        geoPointValue: {
          latitude: Number(val.geoPointValue.latitude),
          longitude: Number(val.geoPointValue.longitude),
        },
      };
    }
    // Typed sentinel object patterns
    if ('_type' in val) {
      if (val._type === 'reference' && typeof val.reference === 'string') {
        return { referenceValue: val.reference };
      }
      if (val._type === 'bytes' && typeof val.bytes === 'string') {
        return { bytesValue: val.bytes };
      }
      if (val._type === 'geoPoint' && typeof val.latitude === 'number' && typeof val.longitude === 'number') {
        return { geoPointValue: { latitude: val.latitude, longitude: val.longitude } };
      }
      if (val._type === 'timestamp' && typeof val.timestamp === 'string') {
        return { timestampValue: val.timestamp };
      }
    }

    // Standard map/object
    const fields: Record<string, FirestoreDocumentField> = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) {
        fields[k] = encodeFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }

  // Explicitly reject unsupported types
  throw new Error(`Unsupported Firestore value type: ${typeof val}`);
}

/**
 * Decodes a Firestore REST v1 DocumentField back into a standard JavaScript value.
 * Explicitly supports all 11 Firestore REST types:
 * stringValue, integerValue, doubleValue, booleanValue, nullValue, timestampValue,
 * mapValue, arrayValue, referenceValue, bytesValue, geoPointValue.
 * Throws on unsupported or unrecognized document fields.
 */
export function decodeFirestoreValue(field: FirestoreDocumentField): any {
  if (!field || typeof field !== 'object') {
    throw new Error('Invalid Firestore DocumentField: expected non-null object');
  }
  if ('stringValue' in field) return field.stringValue;
  if ('integerValue' in field) return parseInt(String(field.integerValue), 10);
  if ('doubleValue' in field) return Number(field.doubleValue);
  if ('booleanValue' in field) return Boolean(field.booleanValue);
  if ('timestampValue' in field) return field.timestampValue;
  if ('nullValue' in field) return null;
  if ('referenceValue' in field) return field.referenceValue;
  if ('bytesValue' in field) return field.bytesValue;
  if ('geoPointValue' in field) return field.geoPointValue;
  if ('mapValue' in field) {
    const res: Record<string, any> = {};
    const fields = field.mapValue?.fields || {};
    for (const [k, v] of Object.entries(fields)) {
      res[k] = decodeFirestoreValue(v);
    }
    return res;
  }
  if ('arrayValue' in field) {
    return (field.arrayValue?.values || []).map(decodeFirestoreValue);
  }

  throw new Error(`Unsupported or unrecognized Firestore DocumentField: ${JSON.stringify(field)}`);
}

/**
 * Decodes a Firestore REST v1 document response into clean ID, data, and metadata.
 */
export function decodeFirestoreDocument<T = Record<string, any>>(
  doc: FirestoreDocument
): { id: string; data: T; updateTime?: string; createTime?: string } {
  const parts = (doc.name || '').split('/');
  const id = parts[parts.length - 1] || '';
  const data: Record<string, any> = {};
  if (doc.fields) {
    for (const [k, v] of Object.entries(doc.fields)) {
      data[k] = decodeFirestoreValue(v);
    }
  }
  return {
    id,
    data: data as T,
    updateTime: doc.updateTime,
    createTime: doc.createTime,
  };
}

/**
 * Server-side Firestore REST API Service Foundation for Cloudflare Workers.
 * Uses Google Service Account OAuth2 assertion to authenticate with Firestore REST API v1.
 *
 * Current Phase Limitation:
 * Credentials and writes are intentionally unconfigured during Phase 2 setup.
 * Real Firestore queries and atomic transactions are scheduled for Phase 3 and Phase 4.
 */
export class FirestoreService {
  private env: Env;
  private cachedToken: { accessToken: string; expiresAtEpochMs: number } | null = null;

  constructor(env: Env) {
    this.env = env;
  }

  /**
   * Validates and sanitizes a Firestore path segment (collection or document ID).
   * Prevents directory traversal ('..') and invalid character injections.
   */
  sanitizePathSegment(segment: string, segmentName: string = 'path'): string {
    if (!segment || typeof segment !== 'string') {
      throw new Error(`Invalid ${segmentName}: segment must be a non-empty string.`);
    }

    const trimmed = segment.trim();

    // Disallow path traversal, slashes, or non-alphanumeric/standard symbols
    if (
      trimmed.includes('..') ||
      trimmed.includes('/') ||
      trimmed.includes('\\') ||
      !/^[a-zA-Z0-9_\-\.]+$/.test(trimmed)
    ) {
      throw new Error(`Security validation failed: ${segmentName} contains invalid characters.`);
    }

    return encodeURIComponent(trimmed);
  }

  /**
   * Helper to format document path in Firestore REST format with path segment validation.
   */
  getDocumentUrl(collection: string, documentId?: string): string {
    const projectId = this.env.FIREBASE_PROJECT_ID;
    if (!projectId || typeof projectId !== 'string' || projectId.trim().length === 0) {
      throw new Error('Firestore configuration error: FIREBASE_PROJECT_ID is not set.');
    }

    const cleanProject = this.sanitizePathSegment(projectId, 'projectId');
    const cleanCollection = this.sanitizePathSegment(collection, 'collection');

    const base = `https://firestore.googleapis.com/v1/projects/${cleanProject}/databases/(default)/documents/${cleanCollection}`;

    if (documentId) {
      const cleanDoc = this.sanitizePathSegment(documentId, 'documentId');
      return `${base}/${cleanDoc}`;
    }

    return base;
  }

  /**
   * Generates a short-lived Google OAuth2 Bearer Access Token using Service Account credentials.
   * Utilizes the standard Web Crypto API (supported natively in Cloudflare Workers).
   */
  async getAccessToken(): Promise<string> {
    const now = Date.now();

    // Reuse cached token if valid for at least 5 more minutes
    if (this.cachedToken && this.cachedToken.expiresAtEpochMs - now > 5 * 60 * 1000) {
      return this.cachedToken.accessToken;
    }

    const clientEmail = this.env.FIREBASE_CLIENT_EMAIL;
    const rawPrivateKey = this.env.FIREBASE_PRIVATE_KEY;

    // Strict validation of required service account configuration
    if (!clientEmail || typeof clientEmail !== 'string' || clientEmail.trim().length === 0) {
      throw new Error('Firestore Service Account configuration error: FIREBASE_CLIENT_EMAIL is missing.');
    }

    if (!rawPrivateKey || typeof rawPrivateKey !== 'string' || rawPrivateKey.trim().length === 0) {
      throw new Error('Firestore Service Account configuration error: FIREBASE_PRIVATE_KEY is missing.');
    }

    // Standardize newline format in PEM key
    const pemKey = rawPrivateKey.replace(/\\n/g, '\n').trim();
    const pemHeader = '-----BEGIN PRIVATE KEY-----';
    const pemFooter = '-----END PRIVATE KEY-----';

    // Strict PEM format validation
    if (!pemKey.startsWith(pemHeader) || !pemKey.endsWith(pemFooter)) {
      throw new Error('Firestore Service Account error: Malformed private key format (missing PEM header or footer).');
    }

    const pemContents = pemKey
      .substring(pemHeader.length, pemKey.length - pemFooter.length)
      .replace(/\s+/g, '');

    if (pemContents.length === 0) {
      throw new Error('Firestore Service Account error: Private key payload is empty.');
    }

    let binaryKey: Uint8Array;
    try {
      binaryKey = Uint8Array.from(atob(pemContents), (c) => c.charCodeAt(0));
    } catch {
      throw new Error('Firestore Service Account error: Failed to decode base64 private key.');
    }

    let cryptoKey: CryptoKey;
    try {
      cryptoKey = await crypto.subtle.importKey(
        'pkcs8',
        binaryKey,
        {
          name: 'RSASSA-PKCS1-v1_5',
          hash: 'SHA-256',
        },
        false,
        ['sign']
      );
    } catch (err: any) {
      throw new Error('Firestore Service Account error: Invalid RSA PKCS#8 private key.');
    }

    const nowSeconds = Math.floor(now / 1000);
    const expSeconds = nowSeconds + 3600; // 1 hour validity

    const header = { alg: 'RS256', typ: 'JWT' };
    const claimSet = {
      iss: clientEmail,
      scope: 'https://www.googleapis.com/auth/datastore', // Minimal Datastore/Firestore scope
      aud: 'https://oauth2.googleapis.com/token',
      exp: expSeconds,
      iat: nowSeconds,
    };

    const encodeBase64Url = (str: string) =>
      btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

    const unsignedToken = `${encodeBase64Url(JSON.stringify(header))}.${encodeBase64Url(JSON.stringify(claimSet))}`;
    const encoder = new TextEncoder();
    const signature = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      cryptoKey,
      encoder.encode(unsignedToken)
    );

    const signedJwt = `${unsignedToken}.${btoa(
      String.fromCharCode(...new Uint8Array(signature))
    )
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')}`;

    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: signedJwt,
      }),
    });

    if (!tokenResponse.ok) {
      const errStatus = tokenResponse.status;
      // Log details server-side only; avoid leaking raw Google error bodies to callers
      console.error(`[ACCA Master Google OAuth Error] HTTP ${errStatus}`);
      throw new Error(`Google OAuth2 authentication failed with status ${errStatus}.`);
    }

    const tokenData = (await tokenResponse.json()) as any;

    // Strict validation of OAuth response before caching
    if (
      !tokenData ||
      typeof tokenData.access_token !== 'string' ||
      tokenData.access_token.length === 0 ||
      typeof tokenData.expires_in !== 'number' ||
      tokenData.expires_in <= 0
    ) {
      throw new Error('Google OAuth2 response validation failed: missing or invalid access token.');
    }

    this.cachedToken = {
      accessToken: tokenData.access_token,
      expiresAtEpochMs: now + tokenData.expires_in * 1000,
    };

    return this.cachedToken.accessToken;
  }

  /**
   * Validates that a target URL strictly targets Google Firestore REST API
   * for the configured project ID, rejecting foreign domains, protocols, or unexpected paths.
   */
  validateFirestoreUrl(url: string): void {
    if (!url || typeof url !== 'string') {
      throw new Error('Security validation failed: Target URL must be a non-empty string.');
    }

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('Security validation failed: Target URL is malformed.');
    }

    if (parsed.protocol !== 'https:') {
      throw new Error(`Security validation failed: Invalid protocol "${parsed.protocol}". Only HTTPS is permitted.`);
    }

    if (parsed.hostname !== 'firestore.googleapis.com') {
      throw new Error(`Security validation failed: Invalid host "${parsed.hostname}". Only firestore.googleapis.com is permitted.`);
    }

    if (parsed.port && parsed.port !== '443') {
      throw new Error('Security validation failed: Non-standard HTTPS port is not permitted.');
    }

    const projectId = this.env.FIREBASE_PROJECT_ID;
    if (!projectId || typeof projectId !== 'string' || projectId.trim().length === 0) {
      throw new Error('Firestore configuration error: FIREBASE_PROJECT_ID is not configured.');
    }

    const cleanProject = this.sanitizePathSegment(projectId, 'projectId');
    const expectedPrefix = `/v1/projects/${cleanProject}/databases/(default)/documents`;

    if (!parsed.pathname.startsWith(expectedPrefix)) {
      throw new Error(
        `Security validation failed: URL path does not target the configured project "${cleanProject}" or database.`
      );
    }

    // Supported Firestore document collection / transaction methods
    const ALLOWED_DOCUMENTS_SUFFIXES = new Set([
      ':runQuery',
      ':commit',
      ':batchGet',
      ':beginTransaction',
      ':rollback',
    ]);

    const remainder = parsed.pathname.slice(expectedPrefix.length);
    if (remainder.length > 0) {
      if (remainder.startsWith(':')) {
        // Enforce strict whitelist of allowed Firestore method suffixes
        if (!ALLOWED_DOCUMENTS_SUFFIXES.has(remainder)) {
          throw new Error(
            `Security validation failed: Unsupported Firestore method suffix "${remainder}".`
          );
        }
      } else if (remainder.startsWith('/')) {
        // For subpaths (collections/documents), ensure no traversal or unsupported colon methods
        if (remainder.includes('..') || remainder.includes('//')) {
          throw new Error('Security validation failed: Unexpected Firestore URL path structure.');
        }
        if (remainder.includes(':')) {
          const colonIndex = remainder.indexOf(':');
          const methodSuffix = remainder.slice(colonIndex);
          if (!ALLOWED_DOCUMENTS_SUFFIXES.has(methodSuffix)) {
            throw new Error(
              `Security validation failed: Unsupported Firestore method suffix "${methodSuffix}".`
            );
          }
        }
      } else {
        throw new Error('Security validation failed: Unexpected Firestore URL path structure.');
      }
    }
  }

  /**
   * Executes an authenticated Firestore REST call with sanitized error reporting.
   */
  async request<T = any>(url: string, options: RequestInit = {}): Promise<T> {
    // 1. Strict validation of target URL before touching service account credentials
    this.validateFirestoreUrl(url);

    // 2. Obtain short-lived OAuth bearer token
    const token = await this.getAccessToken();

    // 3. Prepare options - strip caller headers and redirect option to prevent overrides
    const { headers: callerHeaders, redirect: _callerRedirect, ...safeOptions } = options;

    const headers = new Headers(callerHeaders || {});
    // Server-controlled headers strictly overwrite any caller-supplied values
    headers.set('Authorization', `Bearer ${token}`);
    headers.set('Content-Type', 'application/json');

    // 4. Force redirect: 'manual' and explicitly reject redirects to prevent
    // credential leakage while remaining compatible with Cloudflare workerd
    // (which rejects redirect: 'error' at runtime).
    const res = await fetch(url, {
      ...safeOptions,
      headers,
      redirect: 'manual',
    });

    if ((res.type as string) === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      console.error(`[ACCA Master Firestore REST Error] Unexpected HTTP redirect (${res.status})`);
      const error: any = new Error('Database request failed: unexpected HTTP redirect.');
      error.status = res.status || 302;
      throw error;
    }

    if (!res.ok) {
      // Log internal status server-side without leaking document bodies or auth headers
      console.error(`[ACCA Master Firestore REST Error] HTTP ${res.status}`);
      const error: any = new Error(`Database request failed with HTTP ${res.status}.`);
      error.status = res.status;
      throw error;
    }

    return (await res.json()) as T;
  }

  /**
   * Helper returning base documents URL for database (default).
   */
  getBaseDocumentsUrl(): string {
    const projectId = this.env.FIREBASE_PROJECT_ID;
    if (!projectId || typeof projectId !== 'string' || projectId.trim().length === 0) {
      throw new Error('Firestore configuration error: FIREBASE_PROJECT_ID is not configured.');
    }
    const cleanProject = this.sanitizePathSegment(projectId, 'projectId');
    return `https://firestore.googleapis.com/v1/projects/${cleanProject}/databases/(default)/documents`;
  }

  /**
   * Constructs the full resource name for a document in Firestore REST format.
   * Format: projects/{projectId}/databases/(default)/documents/{collection}/{documentId}
   */
  getDocumentResourceName(collection: string, documentId: string): string {
    const projectId = this.env.FIREBASE_PROJECT_ID;
    if (!projectId || typeof projectId !== 'string' || projectId.trim().length === 0) {
      throw new Error('Firestore configuration error: FIREBASE_PROJECT_ID is not configured.');
    }
    const cleanProject = this.sanitizePathSegment(projectId, 'projectId');
    const cleanCollection = this.sanitizePathSegment(collection, 'collection');
    const cleanDoc = this.sanitizePathSegment(documentId, 'documentId');
    return `projects/${cleanProject}/databases/(default)/documents/${cleanCollection}/${cleanDoc}`;
  }

  /**
   * Begins a new Firestore read-write transaction.
   * Returns a base64-encoded transaction ID.
   */
  async beginTransaction(retryTransactionId?: string): Promise<string> {
    const url = `${this.getBaseDocumentsUrl()}:beginTransaction`;
    const body: Record<string, any> = {
      options: {
        readWrite: retryTransactionId ? { retryTransaction: retryTransactionId } : {},
      },
    };

    const res = await this.request<FirestoreBeginTransactionResponse>(url, {
      method: 'POST',
      body: JSON.stringify(body),
    });

    if (!res || typeof res.transaction !== 'string' || res.transaction.trim().length === 0) {
      throw new Error('Firestore transaction error: Invalid beginTransaction response (missing transaction ID).');
    }

    return res.transaction;
  }

  /**
   * Reads a document inside an active transaction using the transaction ID.
   * Returns decoded document with updateTime and createTime, or null if document does not exist (404).
   */
  async getDocumentInTransaction<T = Record<string, any>>(
    collection: string,
    documentId: string,
    transactionId: string
  ): Promise<{ id: string; data: T; updateTime?: string; createTime?: string } | null> {
    if (!transactionId || typeof transactionId !== 'string' || transactionId.trim().length === 0) {
      throw new Error('Firestore transaction error: transactionId must be a non-empty string.');
    }

    const baseDocUrl = this.getDocumentUrl(collection, documentId);
    const url = `${baseDocUrl}?transaction=${encodeURIComponent(transactionId.trim())}`;

    try {
      const doc = await this.request<FirestoreDocument>(url, { method: 'GET' });
      return decodeFirestoreDocument<T>(doc);
    } catch (err: any) {
      if (err && typeof err === 'object' && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Reads a document non-transactionally.
   * Returns decoded document with updateTime and createTime, or null if document does not exist (404).
   */
  async getDocument<T = Record<string, any>>(
    collection: string,
    documentId: string
  ): Promise<{ id: string; data: T; updateTime?: string; createTime?: string } | null> {
    const url = this.getDocumentUrl(collection, documentId);
    try {
      const doc = await this.request<FirestoreDocument>(url, { method: 'GET' });
      return decodeFirestoreDocument<T>(doc);
    } catch (err: any) {
      if (err && typeof err === 'object' && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Commits atomic writes non-transactionally (batch commit).
   */
  async commitWrites(writes: FirestoreWrite[]): Promise<FirestoreCommitResponse> {
    if (!Array.isArray(writes) || writes.length === 0) {
      throw new Error('Firestore write error: writes must be a non-empty array.');
    }
    const url = `${this.getBaseDocumentsUrl()}:commit`;
    const body = { writes };
    return await this.request<FirestoreCommitResponse>(url, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /**
   * Runs a structured query against Firestore REST API (:runQuery).
   */
  async runQuery<T = Record<string, any>>(
    structuredQuery: Record<string, any>
  ): Promise<Array<{ id: string; data: T; readTime?: string }>> {
    const url = `${this.getBaseDocumentsUrl()}:runQuery`;
    const body = { structuredQuery };
    const rawResults = await this.request<Array<{ document?: FirestoreDocument; readTime?: string }>>(url, {
      method: 'POST',
      body: JSON.stringify(body),
    });

    if (!Array.isArray(rawResults)) {
      return [];
    }

    const results: Array<{ id: string; data: T; readTime?: string }> = [];
    for (const item of rawResults) {
      if (item.document) {
        const decoded = decodeFirestoreDocument<T>(item.document);
        results.push({
          id: decoded.id,
          data: decoded.data,
          readTime: item.readTime,
        });
      }
    }
    return results;
  }

  /**
   * Commits all writes in a transaction, enforcing individual write preconditions.
   * Supports currentDocument.updateTime and currentDocument.exists preconditions.
   */
  async commitTransaction(
    transactionId: string,
    writes: FirestoreWrite[]
  ): Promise<FirestoreCommitResponse> {
    if (!transactionId || typeof transactionId !== 'string' || transactionId.trim().length === 0) {
      throw new Error('Firestore transaction error: transactionId must be a non-empty string.');
    }
    if (!Array.isArray(writes) || writes.length === 0) {
      throw new Error('Firestore transaction error: writes must be a non-empty array.');
    }

    const url = `${this.getBaseDocumentsUrl()}:commit`;
    const body = {
      transaction: transactionId.trim(),
      writes,
    };

    return await this.request<FirestoreCommitResponse>(url, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /**
   * Rolls back an active transaction, releasing all document locks.
   */
  async rollbackTransaction(transactionId: string): Promise<void> {
    if (!transactionId || typeof transactionId !== 'string' || transactionId.trim().length === 0) {
      throw new Error('Firestore transaction error: transactionId must be a non-empty string.');
    }

    const url = `${this.getBaseDocumentsUrl()}:rollback`;
    const body = {
      transaction: transactionId.trim(),
    };

    await this.request<Record<string, never>>(url, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /**
   * Helper to construct a typed FirestoreWrite with optional preconditions and updateMask.
   */
  buildWrite(options: {
    collection: string;
    documentId: string;
    data: Record<string, any>;
    precondition?: FirestorePrecondition;
    updateMaskFieldPaths?: string[];
  }): FirestoreWrite {
    const resourceName = this.getDocumentResourceName(options.collection, options.documentId);
    const fields: Record<string, FirestoreDocumentField> = {};
    for (const [key, value] of Object.entries(options.data)) {
      if (value !== undefined) {
        fields[key] = encodeFirestoreValue(value);
      }
    }

    const write: FirestoreWrite = {
      update: {
        name: resourceName,
        fields,
      },
    };

    if (options.precondition) {
      write.currentDocument = options.precondition;
    }

    if (options.updateMaskFieldPaths && options.updateMaskFieldPaths.length > 0) {
      write.updateMask = {
        fieldPaths: options.updateMaskFieldPaths,
      };
    }

    return write;
  }

  /**
   * Helper to construct a typed Firestore delete write with optional precondition.
   */
  buildDeleteWrite(options: {
    collection: string;
    documentId: string;
    precondition?: FirestorePrecondition;
  }): FirestoreWrite {
    const resourceName = this.getDocumentResourceName(options.collection, options.documentId);
    const write: FirestoreWrite = {
      delete: resourceName,
    };

    if (options.precondition) {
      write.currentDocument = options.precondition;
    }

    return write;
  }
}
