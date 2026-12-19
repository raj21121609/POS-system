// Database access. PostgreSQL is the source of truth (TDR §2).
// Production: node-postgres pool against DATABASE_URL.
// Local dev / tests: PGlite — real PostgreSQL compiled to WASM, so the same
// SQL, constraints, conditional updates and row locks are exercised.

import { readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config.ts';

// Rows are untyped at the driver boundary; modules read named columns explicitly.
export type Row = any;
export type Q = { query: <T = Row>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }> };
export type Db = Q & {
  tx: <T>(fn: (q: Q) => Promise<T>) => Promise<T>;
  exec: (sql: string) => Promise<void>;
  close: () => Promise<void>;
  kind: 'pg' | 'pglite';
};

const RETRYABLE = new Set(['40001', '40P01']); // serialization failure, deadlock

export async function openDb(cfg: Pick<Config, 'databaseUrl' | 'pgliteDir'>): Promise<Db> {
  if (cfg.databaseUrl?.startsWith('postgres')) {
    const pg = (await import('pg')).default;
    const pool = new pg.Pool({ connectionString: cfg.databaseUrl, max: 10 });
    return {
      kind: 'pg',
      query: (sql, params) => pool.query(sql, params as any[]) as any,
      exec: async (sql) => {
        // One dedicated connection so multi-statement scripts (BEGIN…COMMIT) stay together.
        const client = await pool.connect();
        try { await client.query(sql); }
        catch (err) { await client.query('ROLLBACK').catch(() => {}); throw err; }
        finally { client.release(); }
      },
      close: () => pool.end(),
      tx: async (fn) => {
        for (let attempt = 1; ; attempt++) {
          const client = await pool.connect();
          try {
            await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
            const out = await fn({ query: (s, p) => client.query(s, p as any[]) as any });
            await client.query('COMMIT');
            return out;
          } catch (err: any) {
            await client.query('ROLLBACK').catch(() => {});
            if (RETRYABLE.has(err?.code) && attempt < 4) continue;
            throw err;
          } finally {
            client.release();
          }
        }
      },
    };
  }
  const { PGlite } = await import('@electric-sql/pglite');
  if (cfg.pgliteDir) mkdirSync(cfg.pgliteDir, { recursive: true });
  const db = cfg.pgliteDir ? new PGlite(cfg.pgliteDir) : new PGlite();
  await db.waitReady;
  return {
    kind: 'pglite',
    query: (sql, params) => db.query(sql, params as any[]) as any,
    exec: async (sql) => { await db.exec(sql); },
    close: () => db.close(),
    // PGlite runs one transaction at a time, which gives serial execution locally.
    tx: (fn) => db.transaction((t) => fn({ query: (s, p) => t.query(s, p as any[]) as any })),
  };
}

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

export async function migrate(db: Db): Promise<string[]> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const done = new Set((await db.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  const applied: string[] = [];
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(file)) continue;
    if (!/^[\w.-]+$/.test(file)) throw new Error(`Bad migration file name ${file}`);
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    try {
      await db.exec(`BEGIN;\n${sql}\n;INSERT INTO schema_migrations(name) VALUES ('${file}');\nCOMMIT;`);
    } catch (err: any) {
      await db.exec('ROLLBACK').catch(() => {});
      throw new Error(`Migration ${file} failed: ${err.message}`);
    }
    applied.push(file);
  }
  return applied;
}
