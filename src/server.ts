import 'dotenv/config';
import { buildApp } from './app.js';
import { loadEnv } from './config/env.js';
import { closeDb } from './infra/db.js';
import { logger } from './infra/logger.js';
import { getDispatchQueue } from './infra/queue.js';
import { closeRedis, getRedis } from './infra/redis.js';
import { startDispatchWorker, type RunningWorker } from './modules/dispatch/worker.js';
import { flushPendingRiderSnapshots } from './modules/locations/service.js';

async function main() {
  const env = loadEnv();
  const queue = getDispatchQueue();

  // Warm connections & ensure pg-boss queues exist before accepting traffic.
  let runningWorker: RunningWorker | null = null;
  if (env.RUN_WORKER_IN_API) {
    runningWorker = await startDispatchWorker();
  } else {
    await queue.start();
  }
  getRedis();

  const app = await buildApp();
  await app.listen({ port: env.PORT, host: env.HOST });
  logger.info(
    {
      port: env.PORT,
      host: env.HOST,
      evalHooks: env.ENABLE_EVAL_HOOKS,
      embeddedWorker: env.RUN_WORKER_IN_API,
    },
    'Tomato Live API started',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down API gracefully');
    try {
      await app.close();
      // Drain buffered GPS fallback snapshots and reconnect sessions before closing PostgreSQL.
      for (let i = 0; i < 8; i++) {
        const flushed = await flushPendingRiderSnapshots();
        if (flushed === 0) break;
      }
      if (runningWorker) {
        await runningWorker.stop();
      } else {
        await queue.stop();
      }
      await closeRedis();
      await closeDb();
      logger.info('API shutdown complete');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error during graceful shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ err }, 'Fatal error starting API');
  process.exit(1);
});
