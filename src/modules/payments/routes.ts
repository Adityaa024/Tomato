import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';
import { paymentWebhookResponseSchema } from './schemas.js';
import { processPaymentWebhook } from './service.js';

/**
 * Encapsulated Fastify plugin that preserves exact raw request bytes ONLY for
 * the payment webhook route (zero memory overhead on the rest of the API).
 */
export const paymentWebhookRoutes: FastifyPluginAsyncZod = async (app) => {
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer', bodyLimit: 64 * 1024 },
    (_req, body, done) => {
      done(null, body);
    },
  );

  app.post(
    '/api/payments/webhook',
    {
      schema: {
        tags: ['Payments'],
        summary: 'Receive HMAC-SHA256 signed payment provider webhooks',
        description:
          'Verifies `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` over unmodified raw bytes. Body shape: `{"id":"evt_123","type":"payment.succeeded","data":{"order_id":"<uuid>","amount":499}}`.',
        headers: z.object({
          'x-signature': z.string().optional(),
        }),
        response: {
          200: paymentWebhookResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : '', 'utf8');
      const result = await processPaymentWebhook({
        rawBody,
        signatureHeader: req.headers['x-signature'],
      });
      return reply.status(200).send(result);
    },
  );
};
