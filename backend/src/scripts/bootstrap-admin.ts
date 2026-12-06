import { FirestoreService } from '../services/firestore';
import { AdminRegistryEntry } from '../types/admin';
import { Env } from '../types/env';

declare const process: any;

export interface BootstrapAdminOptions {
  uid: string;
  email: string;
  confirm: boolean;
  revoke?: boolean;
  notes?: string;
  operatorId?: string;
}

export interface BootstrapResult {
  success: boolean;
  action: 'PROVISIONED' | 'REVOKED' | 'ALREADY_ACTIVE' | 'ALREADY_REVOKED';
  uid: string;
  email: string;
  message: string;
}

/**
 * Validates and provisions or revokes an administrator in the authoritative registry (`admins/{uid}`).
 * Requires explicit confirmation to prevent accidental provisioning.
 */
export async function executeAdminBootstrap(
  options: BootstrapAdminOptions,
  env: Env
): Promise<BootstrapResult> {
  const { uid, email, confirm, revoke = false, notes, operatorId = 'bootstrap-cli' } = options;

  if (!confirm) {
    throw new Error(
      'Deliberate operator confirmation required: must pass confirm=true to proceed with admin provisioning or revocation.'
    );
  }

  if (!uid || typeof uid !== 'string' || uid.trim().length === 0 || uid.length > 128) {
    throw new Error('Invalid UID: must be a non-empty string under 128 characters.');
  }

  const cleanUid = uid.trim();
  const cleanEmail = (email || '').trim().toLowerCase();

  if (!cleanEmail || !cleanEmail.includes('@')) {
    throw new Error('Invalid email: must provide a valid email address.');
  }

  const firestore = new FirestoreService(env);
  const existing = await firestore.getDocument<AdminRegistryEntry>('admins', cleanUid);
  const now = new Date().toISOString();

  if (revoke) {
    if (!existing || !existing.data) {
      throw new Error(`Cannot revoke admin: UID "${cleanUid}" does not exist in the admins registry.`);
    }

    if (existing.data.status === 'revoked') {
      return {
        success: true,
        action: 'ALREADY_REVOKED',
        uid: cleanUid,
        email: cleanEmail,
        message: `Admin UID "${cleanUid}" is already revoked.`,
      };
    }

    const revokedEntry: AdminRegistryEntry = {
      ...existing.data,
      status: 'revoked',
      updatedAt: now,
      revokedAt: now,
      notes: notes || existing.data.notes,
    };

    const write = firestore.buildWrite({
      collection: 'admins',
      documentId: cleanUid,
      data: revokedEntry,
    });

    const auditWrite = firestore.buildWrite({
      collection: 'audit_logs',
      documentId: `audit_admin_revoke_${cleanUid}_${Date.now()}`,
      data: {
        action: 'ADMIN_REVOKED',
        targetUid: cleanUid,
        targetEmail: cleanEmail,
        performedBy: operatorId,
        timestamp: now,
        notes: notes || '',
      },
    });

    await firestore.commitWrites([write, auditWrite]);

    return {
      success: true,
      action: 'REVOKED',
      uid: cleanUid,
      email: cleanEmail,
      message: `Successfully revoked admin privileges for UID "${cleanUid}".`,
    };
  }

  // Provisioning
  if (existing && existing.data && existing.data.status === 'active') {
    return {
      success: true,
      action: 'ALREADY_ACTIVE',
      uid: cleanUid,
      email: cleanEmail,
      message: `Admin UID "${cleanUid}" is already active in the authoritative registry.`,
    };
  }

  const adminEntry: AdminRegistryEntry = {
    uid: cleanUid,
    email: cleanEmail,
    status: 'active',
    createdAt: existing?.data?.createdAt || now,
    createdBy: existing?.data?.createdBy || operatorId,
    updatedAt: now,
    notes: notes || existing?.data?.notes,
  };

  const adminWrite = firestore.buildWrite({
    collection: 'admins',
    documentId: cleanUid,
    data: adminEntry,
  });

  const auditWrite = firestore.buildWrite({
    collection: 'audit_logs',
    documentId: `audit_admin_provision_${cleanUid}_${Date.now()}`,
    data: {
      action: 'ADMIN_PROVISIONED',
      targetUid: cleanUid,
      targetEmail: cleanEmail,
      performedBy: operatorId,
      timestamp: now,
      notes: notes || '',
    },
  });

  await firestore.commitWrites([adminWrite, auditWrite]);

  return {
    success: true,
    action: 'PROVISIONED',
    uid: cleanUid,
    email: cleanEmail,
    message: `Successfully provisioned active administrator for UID "${cleanUid}".`,
  };
}

// CLI entry point when executed directly
if (typeof process !== 'undefined' && process.argv && process.argv[1]?.includes('bootstrap-admin')) {
  const args = process.argv.slice(2);
  const getArg = (flag: string) => {
    const idx = args.indexOf(flag);
    return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : undefined;
  };

  const uid = getArg('--uid');
  const email = getArg('--email');
  const confirm = args.includes('--confirm');
  const revoke = args.includes('--revoke');
  const notes = getArg('--notes');

  const env: Env = {
    ENVIRONMENT: process.env.ENVIRONMENT || 'development',
    FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID || 'acca-master',
    CORS_ORIGINS: process.env.CORS_ORIGINS || '*',
    FIREBASE_CLIENT_EMAIL: process.env.FIREBASE_CLIENT_EMAIL,
    FIREBASE_PRIVATE_KEY: process.env.FIREBASE_PRIVATE_KEY,
  };

  if (!uid || !email) {
    console.error('Usage: tsx backend/src/scripts/bootstrap-admin.ts --uid <UID> --email <EMAIL> --confirm [--revoke] [--notes "<NOTES>"]');
    process.exit(1);
  }

  executeAdminBootstrap({ uid, email, confirm, revoke, notes }, env)
    .then((res) => {
      console.log(`[ACCA Master CLI] ${res.message}`);
      process.exit(0);
    })
    .catch((err) => {
      console.error(`[ACCA Master CLI Error] ${err.message}`);
      process.exit(1);
    });
}
