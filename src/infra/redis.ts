import { Redis } from 'ioredis';
import { getEnv } from '../config/env.js';
import { logger } from './logger.js';

let cmdClient: Redis | null = null;
let subClient: Redis | null = null;

function createRedisClient(name: string, maxRetriesPerRequest: number | null): Redis {
  const env = getEnv();
  const client = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest,
    enableReadyCheck: name !== 'sub',
    connectionName: `tomato-live:${name}`,
    retryStrategy(times) {
      if (times > 20) return 5_000;
      return Math.min(times * 200, 2_000);
    },
    lazyConnect: false,
  });
  client.on('error', (err) => {
    logger.warn({ err: err.message, client: name }, 'Valkey/Redis client error');
  });
  return client;
}

export function getRedis(): Redis {
  if (!cmdClient) {
    cmdClient = createRedisClient('cmd', 2);
  }
  return cmdClient;
}

export function getRedisSubscriber(): Redis {
  if (!subClient) {
    subClient = createRedisClient('sub', null);
  }
  return subClient;
}

export async function checkRedisHealth(): Promise<boolean> {
  try {
    const res = await getRedis().ping();
    return res === 'PONG';
  } catch (err) {
    logger.warn({ err }, 'Valkey/Redis health check failed');
    return false;
  }
}

export async function closeRedis(): Promise<void> {
  const closers: Promise<unknown>[] = [];
  if (cmdClient) {
    const c = cmdClient;
    cmdClient = null;
    closers.push(c.quit().catch(() => c.disconnect()));
  }
  if (subClient) {
    const s = subClient;
    subClient = null;
    closers.push(s.quit().catch(() => s.disconnect()));
  }
  await Promise.all(closers);
}

export const RedisChannels = {
  order: (orderId: string) => `channel:order:${orderId}`,
  rider: (riderId: string) => `channel:rider:${riderId}`,
  opsDispatch: () => 'channel:ops:dispatch',
  restaurantOrders: (restaurantId: string) => `channel:restaurant:${restaurantId}`,
  userNotifications: (userId: string) => `channel:notif:user:${userId}`,
  adminNotifications: () => 'channel:notif:admin',
};

export const RedisKeys = {
  ridersGeo: 'riders:geo',
  ridersHeartbeat: 'riders:heartbeat',
  riderMeta: (riderId: string) => `riders:meta:${riderId}`,
  riderDbFlush: (riderId: string) => `riders:last_db_flush:${riderId}`,
  riderActiveOrders: (riderId: string) => `riders:active_orders:${riderId}`,
  sseTicket: (ticket: string) => `sse:ticket:${ticket}`,
  restaurantSseTicket: (ticket: string) => `sse:restaurant_ticket:${ticket}`,
  notifTicket: (ticket: string) => `notif:ticket:${ticket}`,
  surgeZone: (zoneId: string) => `surge:zone:${zoneId}`,
  demandHeatmap: (windowMin: number) => `demand:heatmap:v1:${windowMin}`,
  recoveryFlag: (orderId: string, riderId: string) => `recovery:in_transit_flag:${orderId}:${riderId}`,
  incidentCooldown: (key: string) => `incident:cooldown:${key}`,
  workerHeartbeat: 'worker:heartbeat',
};

export async function publishJson(channel: string, payload: unknown): Promise<void> {
  try {
    await getRedis().publish(channel, JSON.stringify(payload));
  } catch (err) {
    // Non-fatal: durable state is already committed in PostgreSQL; SSE clients resync on reconnect.
    logger.warn({ err, channel }, 'Failed to publish realtime event to Valkey/Redis');
  }
}
