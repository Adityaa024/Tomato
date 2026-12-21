import 'dotenv/config';
import { buildApp } from './app.js';
import { loadEnv } from './config/env.js';
import { closeDb } from './infra/db.js';
import { logger } from './infra/logger.js';
import { getDispatchQueue } from './infra/queue.js';
import { closeRedis, getRedis } from './infra/redis.js';

async function main() {
  const env = loadEnv();
  const queue = getDispatchQueue();

  // Warm connections & ensure pg-boss queues exist before accepting traffic.
  await queue.start();
  getRedis();

  const app = await buildApp();
  await app.listen({ port: env.PORT, host: env.HOST });
  logger.info(
    { port: env.PORT, host: env.HOST, evalHooks: env.ENABLE_EVAL_HOOKS },
    'Tomato Live API started',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down API gracefully');
    try {
      await app.close();
      await queue.stop();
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
