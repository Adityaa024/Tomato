import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from '../db/schema.js';
import { getEnv } from '../config/env.js';
import { logger } from './logger.js';

export type AppDb = NodePgDatabase<typeof schema>;
export type DbTransaction = Parameters<Parameters<AppDb['transaction']>[0]>[0];

let pool: pg.Pool | null = null;
let dbInstance: AppDb | null = null;

export function getPool(): pg.Pool {
  if (!pool) {
    const env = getEnv();
    pool = new pg.Pool({
      connectionString: env.DATABASE_URL,
      max: env.PG_POOL_MAX,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      application_name: 'tomato-live',
    });
    pool.on('error', (err) => {
      logger.error({ err }, 'Unexpected PostgreSQL pool error');
    });
  }
  return pool;
}

export function getDb(): AppDb {
  if (!dbInstance) {
    dbInstance = drizzle(getPool(), { schema });
  }
  return dbInstance;
}

export async function closeDb(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
    dbInstance = null;
  }
}

export async function checkDbHealth(): Promise<boolean> {
  try {
    const res = await getPool().query('SELECT 1 AS ok');
    return res.rows[0]?.ok === 1;
  } catch (err) {
    logger.warn({ err }, 'PostgreSQL health check failed');
    return false;
  }
}

const RETRYABLE_SQLSTATES = new Set(['40P01', '40001']);

function getSqlState(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === 'string') return direct;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    const nested = (cause as { code?: unknown }).code;
    if (typeof nested === 'string') return nested;
  }
  return undefined;
}

/**
 * Wraps a short transaction with bounded retry on PostgreSQL deadlock (40P01)
 * or serialization failure (40001). Primary deadlock freedom comes from strict
 * global row-lock ordering (orders -> riders -> dispatch_offers -> assignments).
 */
export async function withDeadlockRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 3,
): Promise<T> {
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await fn();
    } catch (err) {
      const code = getSqlState(err);
      if (code && RETRYABLE_SQLSTATES.has(code) && attempt < maxAttempts) {
        const delayMs = 15 * attempt + Math.floor(Math.random() * 45);
        logger.warn({ sqlState: code, attempt, delayMs }, 'Retrying transient DB lock error');
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }
  }
}

export { getSqlState };
