/**
 * Firestore REST API v1 Type Definitions for Cloudflare Workers.
 */

export interface FirestorePrecondition {
  exists?: boolean;
  updateTime?: string;
}

export interface FirestoreDocumentField {
  stringValue?: string;
  integerValue?: string | number;
  doubleValue?: number;
  booleanValue?: boolean;
  timestampValue?: string;
  nullValue?: null;
  mapValue?: { fields: Record<string, FirestoreDocumentField> };
  arrayValue?: { values?: FirestoreDocumentField[] };
  referenceValue?: string;
  bytesValue?: string;
  geoPointValue?: { latitude: number; longitude: number };
}

export interface FirestoreDocument<T = Record<string, any>> {
  name: string;
  fields?: Record<string, FirestoreDocumentField>;
  createTime?: string;
  updateTime?: string;
}

export interface FirestoreWrite {
  update?: {
    name: string;
    fields: Record<string, FirestoreDocumentField>;
  };
  delete?: string; // Resource name of document to delete
  currentDocument?: FirestorePrecondition;
  updateMask?: {
    fieldPaths: string[];
  };
}

export interface FirestoreCommitResponse {
  commitTime: string;
  writeResults: Array<{
    updateTime?: string;
  }>;
}

export interface FirestoreBeginTransactionResponse {
  transaction: string;
}
