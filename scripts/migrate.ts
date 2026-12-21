import 'dotenv/config';
import fs from 'node:fs';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../src/config/env.js';
import { closeDb, getDb, getPool } from '../src/infra/db.js';
import { logger } from '../src/infra/logger.js';
import { PgBossQueueAdapter } from '../src/infra/queue.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationCandidates = [
  path.resolve(__dirname, '..', 'src', 'db', 'migrations'),
  path.resolve(__dirname, '..', '..', 'src', 'db', 'migrations'),
  path.resolve(process.cwd(), 'src', 'db', 'migrations'),
];
const migrationsFolder =
  migrationCandidates.find((dir) => fs.existsSync(path.join(dir, 'meta', '_journal.json'))) ??
  migrationCandidates[0]!;

async function main() {
  const env = loadEnv();
  logger.info({ migrationsFolder }, 'Running Drizzle PostgreSQL migrations');

  await migrate(getDb(), { migrationsFolder });
  logger.info('Drizzle migrations applied successfully');

  logger.info('Initializing pg-boss schema and queues');
  const queue = new PgBossQueueAdapter(env.effectiveDirectDatabaseUrl, env.PG_BOSS_USE_LISTEN_NOTIFY);
  await queue.start();

  // Tune autovacuum on pg-boss job leaf partitions (pg-boss v12 partitions pgboss.job,
  // and PostgreSQL only allows storage parameters on leaf partitions, not the parent table).
  const pool = getPool();
  const partitions = await pool.query<{ part_name: string }>(`
    SELECT format('%I.%I', n.nspname, c.relname) AS part_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r'
      AND (
        (n.nspname = 'pgboss' AND c.relname = 'job')
        OR EXISTS (
          SELECT 1
          FROM pg_inherits i
          JOIN pg_class p ON p.oid = i.inhparent
          JOIN pg_namespace pn ON pn.oid = p.relnamespace
          WHERE i.inhrelid = c.oid
            AND pn.nspname = 'pgboss'
            AND p.relname = 'job'
        )
      )
  `);

  for (const row of partitions.rows) {
    await pool.query(`
      ALTER TABLE ${row.part_name} SET (
        autovacuum_vacuum_scale_factor = 0.05,
        autovacuum_vacuum_threshold = 200,
        autovacuum_analyze_scale_factor = 0.02,
        autovacuum_analyze_threshold = 100
      );
    `);
  }
  logger.info({ partitionCount: partitions.rowCount }, 'Applied autovacuum tuning to pg-boss job table(s)');

  await queue.stop();
  await closeDb();
  logger.info('Migration runner complete');
}

main().catch(async (err) => {
  logger.fatal({ err }, 'Migration failed');
  await closeDb().catch(() => {});
  process.exit(1);
});
