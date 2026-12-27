import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { jwtVerify } from 'jose';
import { getEnv } from '../config/env.js';
import { formatErrorResponse } from './errors.js';
import { getRedis } from './redis.js';

const EXEMPT_PREFIXES = ['/health', '/ready', '/docs', '/openapi.json', '/metrics', '/api/payments/webhook'];
const ACTOR_KEY_CACHE_MAX = 5000;
const verifiedActorKeyCache = new Map<string, { key: string; expMs: number }>();

/**
 * Extracts a quota key that isolates authenticated actors even when hundreds of
 * riders/customers share one source IP (such as an automated evaluator).
 *
 * Security: verifies the HS256 JWT signature before trusting payload.sub so an
 * attacker sending forged tokens with random sub claims cannot bypass rate limits
 * or create unbounded Valkey keys; unverified/malformed tokens fall back to req.ip.
 */
export async function resolveRateLimitKey(req: FastifyRequest): Promise<string> {
  const auth = req.headers.authorization;
  if (auth && auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    const nowMs = Date.now();
    const cached = verifiedActorKeyCache.get(token);
    if (cached && cached.expMs > nowMs) {
      return cached.key;
    }
    try {
      const env = getEnv();
      const secret = new TextEncoder().encode(env.JWT_SECRET);
      const { payload } = await jwtVerify(token, secret, {
        algorithms: ['HS256'],
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
      });
      if (typeof payload.sub === 'string' && payload.sub.length > 0 && payload.sub.length <= 128) {
        const key = `actor:${payload.sub}`;
        const expMs = typeof payload.exp === 'number' ? Math.min(payload.exp * 1000, nowMs + 60_000) : nowMs + 60_000;
        if (verifiedActorKeyCache.size >= ACTOR_KEY_CACHE_MAX) {
          const oldest = verifiedActorKeyCache.keys().next().value;
          if (oldest) verifiedActorKeyCache.delete(oldest);
        }
        verifiedActorKeyCache.set(token, { key, expMs });
        return key;
      }
    } catch {
      // Fall through to IP bucket for invalid/forged/expired tokens.
    }
  }
  return `ip:${req.ip}`;
}

export async function registerRateLimiting(app: FastifyInstance): Promise<void> {
  const env = getEnv();
  if (!env.ENABLE_RATE_LIMIT) return;

  await app.register(rateLimit, {
    global: true,
    max: 600,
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
