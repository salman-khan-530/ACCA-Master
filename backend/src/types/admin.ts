export interface AdminRegistryEntry {
  uid: string;
  email: string;
  status: 'active' | 'revoked';
  createdAt: string;
  createdBy?: string;
  updatedAt: string;
  revokedAt?: string;
  notes?: string;
}
