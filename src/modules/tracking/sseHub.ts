import { randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import { logger } from '../../infra/logger.js';
import { getRedis, getRedisSubscriber, RedisKeys } from '../../infra/redis.js';

export type ChannelListener = (payload: Record<string, unknown>) => void;
export type ResyncListener = () => void;

export interface SubscriptionHandle {
  unsubscribe(): Promise<void>;
}

interface ChannelBucket {
  listeners: Set<ChannelListener>;
  resyncListeners: Set<ResyncListener>;
  subscribePromise?: Promise<void>;
}

/**
 * Shared single-connection Valkey/Redis Pub/Sub fanout hub for SSE clients.
 * Reference-counts SUBSCRIBE / UNSUBSCRIBE so 1,000 SSE clients share 1 Redis TCP socket.
 * Automatically re-subscribes and triggers snapshot resync after Pub/Sub reconnects.
 */
class SseHub {
  private readonly channels = new Map<string, ChannelBucket>();
  private initialized = false;
  private hasConnectedOnce = false;
  private sub: Redis | null = null;

  private ensureInitialized(): Redis {
    if (this.initialized && this.sub) return this.sub;
    const sub = getRedisSubscriber();
    this.sub = sub;
    this.initialized = true;
    // Handle cold-start race where Redis became ready before first subscribe() call.
    if (sub.status === 'ready') {
      this.hasConnectedOnce = true;
    }

    sub.on('message', (channel, rawMessage) => {
      const bucket = this.channels.get(channel);
      if (!bucket || bucket.listeners.size === 0) return;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawMessage) as Record<string, unknown>;
      } catch {
        return;
      }

      for (const fn of bucket.listeners) {
        try {
          fn(parsed);
        } catch (err) {
          logger.warn({ err, channel }, 'SSE listener callback threw');
        }
      }
    });

    sub.on('ready', () => {
      if (!this.hasConnectedOnce) {
        this.hasConnectedOnce = true;
        return;
      }
      // After a Pub/Sub disconnect/reconnect, re-subscribe active channels and trigger snapshot resync.
      const activeChannels = Array.from(this.channels.keys());
      if (activeChannels.length > 0) {
        void sub
          .subscribe(...activeChannels)
          .then(() => {
            for (const bucket of this.channels.values()) {
              for (const resync of bucket.resyncListeners) {
                try {
                  resync();
                } catch {
                  // ignore individual client errors
                }
              }
            }
          })
          .catch((err) => {
            logger.warn({ err }, 'Failed to resubscribe SSE channels after reconnect');
          });
      }
    });

    return sub;
  }

  async subscribe(
    channel: string,
    onMessage: ChannelListener,
    onResync?: ResyncListener,
  ): Promise<SubscriptionHandle> {
    const sub = this.ensureInitialized();
    let bucket = this.channels.get(channel);
    const needsRedisSub = !bucket;

    if (!bucket) {
      bucket = { listeners: new Set(), resyncListeners: new Set() };
      this.channels.set(channel, bucket);
    }
    bucket.listeners.add(onMessage);
    if (onResync) bucket.resyncListeners.add(onResync);

    if (needsRedisSub) {
      bucket.subscribePromise = sub.subscribe(channel).then(() => undefined);
    }

    try {
      if (bucket.subscribePromise) {
        await bucket.subscribePromise;
      }
    } catch (err) {
      // Clean up listener/bucket if subscribe failed so caller falls back honestly.
      bucket.listeners.delete(onMessage);
      if (onResync) bucket.resyncListeners.delete(onResync);
      if (bucket.listeners.size === 0 && this.channels.get(channel) === bucket) {
        this.channels.delete(channel);
      }
      throw err;
    }

    let unsubscribed = false;
    return {
      unsubscribe: async () => {
        if (unsubscribed) return;
        unsubscribed = true;
        const current = this.channels.get(channel);
        if (!current) return;
        current.listeners.delete(onMessage);
        if (onResync) current.resyncListeners.delete(onResync);
        if (current.listeners.size === 0) {
          this.channels.delete(channel);
          try {
            await this.sub?.unsubscribe(channel);
          } catch {
            // ignore shutdown unsubscribe errors
          }
        }
      },
    };
  }

  getActiveChannelCount(): number {
    return this.channels.size;
  }

  getActiveListenerCount(): number {
    let total = 0;
    for (const bucket of this.channels.values()) {
      total += bucket.listeners.size;
    }
    return total;
  }
}

export const sseHub = new SseHub();

export interface SseTicketRecord {
  orderId: string;
  actorId: string;
  role: string;
  riderId?: string;
  restaurantIds?: string[];
  expEpochSec: number;
}

/**
 * Issues a single-use, 20-second opaque ticket for browser native EventSource clients
 * that cannot attach Authorization: Bearer headers (prevents JWT leakage in URLs/logs).
 */
export async function issueSseTicket(record: Omit<SseTicketRecord, 'expEpochSec'>): Promise<{
  ticket: string;
  expires_in_seconds: number;
}> {
  const ttlSec = 20;
  const ticket = randomBytes(24).toString('base64url');
  const payload: SseTicketRecord = {
    ...record,
    expEpochSec: Math.floor(Date.now() / 1000) + ttlSec,
  };
  await getRedis().set(RedisKeys.sseTicket(ticket), JSON.stringify(payload), 'EX', ttlSec);
  return { ticket, expires_in_seconds: ttlSec };
}

/**
 * Atomically consumes a single-use SSE ticket via GETDEL.
 */
export async function consumeSseTicket(ticket: string): Promise<SseTicketRecord | null> {
  if (!ticket || ticket.length < 16 || ticket.length > 128) return null;
  const raw = await getRedis().getdel(RedisKeys.sseTicket(ticket));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as SseTicketRecord;
  } catch {
    return null;
  }
}
