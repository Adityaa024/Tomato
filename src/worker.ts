import 'dotenv/config';
import { loadEnv } from './config/env.js';
import { closeDb } from './infra/db.js';
import { logger } from './infra/logger.js';
import { getDispatchQueue } from './infra/queue.js';
import { closeRedis, getRedis, RedisKeys } from './infra/redis.js';

/**
 * Standalone Dispatch Worker entrypoint.
 * Phase 1 initializes PostgreSQL, Valkey, pg-boss queues, and worker heartbeat.
 * Phase 2 registers the dispatch.order, dispatch.offer-expire, dispatch.wake-nearby
 * consumers and the 15s reconciler loop.
 */
async function main() {
  const env = loadEnv();
  const queue = getDispatchQueue();
  await queue.start();
  const redis = getRedis();

  const beat = async () => {
    try {
      await redis.set(RedisKeys.workerHeartbeat, new Date().toISOString(), 'EX', 30);
    } catch (err) {
      logger.warn({ err }, 'Worker heartbeat write failed');
    }
  };

  await beat();
  const timer = setInterval(() => void beat(), 10_000);
  timer.unref();

  logger.info(
    { notify: env.PG_BOSS_USE_LISTEN_NOTIFY },
    'Tomato Live Worker initialized (Phase 1 lifecycle ready; dispatch handlers arrive in Phase 2)',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(timer);
    logger.info({ signal }, 'Shutting down worker gracefully');
    try {
      await queue.stop();
      await closeRedis();
      await closeDb();
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error during worker shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ err }, 'Fatal error starting worker');
  process.exit(1);
});
