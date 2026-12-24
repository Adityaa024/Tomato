import { eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { getEnv } from '../../config/env.js';
import { orders } from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { registerEmptyBodyParsers } from '../../infra/bodylessPost.js';
import { Errors } from '../../infra/errors.js';
import { authenticateRequest } from '../auth/guard.js';
import { minorToMajor } from '../orders/money.js';
import { orderIdParamSchema } from '../orders/schemas.js';
import { processPaymentWebhook } from '../payments/service.js';
import { signWebhookPayload } from '../payments/signature.js';
import { evalActorsRequestSchema, evalActorsResponseSchema } from './schemas.js';
import { provisionEvalActors } from './service.js';

/**
 * Exact automated evaluator actor provisioning hook.
 * Mounted ONLY when ENABLE_EVAL_HOOKS=true.
 */
export const evalRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/api/eval/actors',
    {
      config: {
        rateLimit: { max: 60, timeWindow: '1 minute' },
      },
      schema: {
        tags: ['Evaluation'],
        summary: 'Provision test riders, restaurants, and customers with valid JWTs',
        body: evalActorsRequestSchema,
        response: {
          200: evalActorsResponseSchema,
        },
      },
    },
    async (req) => {
      return provisionEvalActors(req.body);
    },
  );

  await app.register(async (scoped) => {
    const bodyless = registerEmptyBodyParsers(scoped);

    /**
     * Evaluation-mode helper: signs a real HMAC-SHA256 payment webhook server-side
     * strictly for the owning customer (or admin). PAYMENT_WEBHOOK_SECRET never leaves the server.
     */
    bodyless.post(
      '/api/eval/orders/:id/pay',
      {
        onRequest: authenticateRequest,
        schema: {
          tags: ['Evaluation'],
          summary: 'Sign and process a genuine mock payment webhook for own order (eval flag gated)',
          security: [{ bearerAuth: [] }],
          params: orderIdParamSchema,
        },
      },
      async (req) => {
        const claims = req.auth!;
        const [order] = await getDb()
          .select({
            id: orders.id,
            customerId: orders.customerId,
            totalMinor: orders.totalMinor,
          })
          .from(orders)
          .where(eq(orders.id, req.params.id))
          .limit(1);

        if (!order) {
          throw Errors.notFound('ORDER_NOT_FOUND', `Order ${req.params.id} not found`);
        }
        if (claims.role !== 'admin' && (claims.role !== 'customer' || order.customerId !== claims.actorId)) {
          throw Errors.forbidden('FORBIDDEN_ORDER_PAYMENT', 'Only the owning customer or admin may trigger eval payment');
        }

        const env = getEnv();
        const rawBody = JSON.stringify({
          id: `evt_eval_ui_${Date.now()}`,
          type: 'payment.succeeded',
          data: { order_id: order.id, amount: minorToMajor(order.totalMinor) },
        });
        const signed = signWebhookPayload(env.PAYMENT_WEBHOOK_SECRET, rawBody);
        return processPaymentWebhook({
          rawBody: Buffer.from(rawBody, 'utf8'),
          signatureHeader: signed.header,
        });
      },
    );
  });
};
