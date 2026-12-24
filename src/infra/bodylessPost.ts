import type { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { AppError } from './errors.js';

/**
 * Registers content-type parsers inside an encapsulated Fastify plugin scope so
 * bodyless and optional-body POST endpoints accept:
 * - No Content-Type with no body (Fastify native behavior)
 * - `application/json` with `{}` or an empty/whitespace body
 * - `application/octet-stream` strictly with 0 bytes (e.g., Python aiohttp default when data=None)
 *
 * Returns a `ZodTypeProvider`-typed Fastify instance for the child scope.
 * Non-empty `application/octet-stream` bodies fail with 415 `UNSUPPORTED_MEDIA_TYPE`,
 * and malformed JSON fails with 400 `BAD_REQUEST`. JSON-required endpoints and payment
 * raw-body HMAC verification remain strictly isolated outside this scope.
 */
export function registerEmptyBodyParsers(app: FastifyInstance) {
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string', bodyLimit: 1024 * 1024 },
    (_req, body, done) => {
      const text = typeof body === 'string' ? body.trim() : '';
      if (text.length === 0) {
        return done(null, undefined);
      }
      try {
        return done(null, JSON.parse(text));
      } catch (err) {
        const parseErr = err as Error & { statusCode?: number };
        parseErr.statusCode = 400;
        return done(parseErr, undefined);
      }
    },
  );

  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: 64 * 1024 },
    (_req, body, done) => {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body ?? '');
      if (buf.length > 0) {
        return done(
          new AppError(
            415,
            'UNSUPPORTED_MEDIA_TYPE',
            'Non-empty application/octet-stream bodies are not supported; omit the body or send application/json.',
          ),
          undefined,
        );
      }
      return done(null, undefined);
    },
  );

  return app.withTypeProvider<ZodTypeProvider>();
}
