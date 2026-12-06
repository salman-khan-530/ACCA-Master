// Cloudflare Worker Environment Bindings
export interface Env {
  ENVIRONMENT: string;
  FIREBASE_PROJECT_ID: string;
  CORS_ORIGINS: string;

  // Secrets injected via `wrangler secret put` or `.dev.vars`
  FIREBASE_CLIENT_EMAIL?: string;
  FIREBASE_PRIVATE_KEY?: string;

  // SQLite-backed Durable Object Namespace for distributed rate limiting
  RATE_LIMITER_DO?: DurableObjectNamespace;

  // Bounded number of Durable Object shards per environment and policy (default: 16)
  RATE_LIMIT_SHARDS?: string;
}

// Variables attached to Hono Context
export interface Variables {
  user: {
    uid: string;
    email: string;
    name?: string;
    role?: string;
  };
  admin?: {
    uid: string;
    email: string;
    status: 'active' | 'revoked';
  };
}
