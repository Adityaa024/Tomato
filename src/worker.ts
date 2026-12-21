import 'dotenv/config';
import { loadEnv } from './config/env.js';
import { closeDb } from './infra/db.js';
import { logger } from './infra/logger.js';
import { closeRedis } from './infra/redis.js';
import { startDispatchWorker } from './modules/dispatch/worker.js';

async function main() {
  loadEnv();
  const running = await startDispatchWorker();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down dispatch worker gracefully');
    try {
      await running.stop();
      await closeRedis();
      await closeDb();
      logger.info('Dispatch worker shutdown complete');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error during dispatch worker shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ err }, 'Fatal error starting dispatch worker');
  process.exit(1);
});
