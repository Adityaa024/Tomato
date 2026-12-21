import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { decodeJwt } from 'jose';
import { getEnv } from '../config/env.js';
import { formatErrorResponse } from './errors.js';
import { getRedis } from './redis.js';

const EXEMPT_PREFIXES = ['/health', '/ready', '/docs', '/openapi.json', '/metrics', '/api/payments/webhook'];

/**
 * Extracts a quota key that isolates authenticated actors even when hundreds of
 * riders/customers share one source IP (such as an automated evaluator).
 *
 * Security note: decodeJwt() is used ONLY to bucket rate-limit counters — it does
 * NOT grant authorization (which is always verified via jwtVerify() in guards).
 * Unverified tokens with malformed subjects fall back to req.ip, and invalid JWTs
 * are still rejected 401 by route auth guards.
 */
export function resolveRateLimitKey(req: FastifyRequest): string {
  const auth = req.headers.authorization;
  if (auth && auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    try {
      const payload = decodeJwt(token);
      if (typeof payload.sub === 'string' && payload.sub.length > 0 && payload.sub.length <= 128) {
        return `actor:${payload.sub}`;
      }
    } catch {
      // Fall through to IP bucket for malformed tokens.
    }
  }
  return `ip:${req.ip}`;
}

export async function registerRateLimiting(app: FastifyInstance): Promise<void> {
  const env = getEnv();
  if (!env.ENABLE_RATE_LIMIT) return;

  await app.register(rateLimit, {
    global: true,
    max: 300,
    timeWindow: '1 minute',
    redis: getRedis(),
    nameSpace: 'rl:tomato:',
    skipOnError: true,
    keyGenerator: resolveRateLimitKey,
    addHeadersOnExceeding: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
    },
    addHeaders: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
      'retry-after': true,
    },
    allowList: (req) => {
      const url = req.url.split('?')[0] ?? req.url;
      return EXEMPT_PREFIXES.some((prefix) => url === prefix || url.startsWith(`${prefix}/`));
    },
    errorResponseBuilder: (req, context) => ({
      statusCode: 429,
      ...formatErrorResponse(
        'RATE_LIMIT_EXCEEDED',
        `Rate limit exceeded. Retry in ${Math.ceil(context.ttl / 1000)} second(s).`,
        req.id,
        {
          limit: context.max,
          retry_after_seconds: Math.max(1, Math.ceil(context.ttl / 1000)),
        },
      ),
    }),
  });
}
