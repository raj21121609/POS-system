// Runtime configuration. All secrets come from the environment; development
// defaults are refused when NODE_ENV=production.
import { networkInterfaces } from 'node:os';

export type Config = {
  env: string;
  port: number;
  publicUrl: string;
  /** Base URL put into QR codes that a phone scans (LAN address in dev when PUBLIC_URL is unset). */
  phoneUrl: string;
  databaseUrl?: string; // postgres://… → PostgreSQL; otherwise embedded PGlite
  pgliteDir?: string; // undefined → in-memory
  gateway: 'mock' | 'razorpay';
  razorpayKeyId?: string;
  razorpayKeySecret?: string;
  webhookSecret: string;
  credentialPepper: string;
  rateLimitScale: number; // multiply all rate limits (load tests / automated tests)
  jobs: {
    enabled: boolean;
    expiryMs: number;
    noShowMs: number;
    outboxMs: number;
    reconcileMs: number;
    slotGenMs: number;
  };
};

/** First private IPv4 address of this machine, so phones on the same Wi-Fi can reach the dev server. */
function lanIp(): string | undefined {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) return a.address;
    }
  }
  return undefined;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const e = process.env;
  const port = Number(e.PORT ?? 8080);
  const cfg: Config = {
    env: e.NODE_ENV ?? 'development',
    port,
    publicUrl: e.PUBLIC_URL ?? `http://localhost:${port}`,
    phoneUrl: e.PUBLIC_URL ?? (lanIp() ? `http://${lanIp()}:${port}` : `http://localhost:${port}`),
    databaseUrl: e.DATABASE_URL,
    pgliteDir: e.PGLITE_DIR ?? './data/pg',
    gateway: (e.PAYMENT_GATEWAY as Config['gateway']) ?? 'mock',
    razorpayKeyId: e.RAZORPAY_KEY_ID,
    razorpayKeySecret: e.RAZORPAY_KEY_SECRET,
    webhookSecret: e.PAYMENT_WEBHOOK_SECRET ?? 'dev-webhook-secret',
    credentialPepper: e.CREDENTIAL_PEPPER ?? 'dev-credential-pepper',
    rateLimitScale: Number(e.RATE_LIMIT_SCALE ?? 1),
    jobs: {
      enabled: e.JOBS_ENABLED !== 'false',
      expiryMs: Number(e.JOB_EXPIRY_MS ?? 15_000),
      noShowMs: Number(e.JOB_NOSHOW_MS ?? 60_000),
      outboxMs: Number(e.JOB_OUTBOX_MS ?? 500),
      reconcileMs: Number(e.JOB_RECONCILE_MS ?? 120_000),
      slotGenMs: Number(e.JOB_SLOTGEN_MS ?? 15 * 60_000),
    },
    ...overrides,
  };
  if (cfg.env === 'production') {
    if (cfg.webhookSecret.startsWith('dev-') || cfg.credentialPepper.startsWith('dev-'))
      throw new Error('PAYMENT_WEBHOOK_SECRET and CREDENTIAL_PEPPER must be set in production');
    if (cfg.gateway === 'mock') throw new Error('The mock payment gateway cannot run in production');
    if (!cfg.databaseUrl) throw new Error('DATABASE_URL (PostgreSQL) is required in production');
  }
  if (cfg.gateway === 'razorpay' && (!cfg.razorpayKeyId || !cfg.razorpayKeySecret))
    throw new Error('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are required for the razorpay gateway');
  return cfg;
}
