import { z } from 'zod/v4';

export const paymentWebhookBodySchema = z.object({
  id: z.string().min(1).max(160),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.object({
    order_id: z.uuid(),
    amount: z.union([
      z.number().finite().positive('Payment amount must be greater than 0').max(10_000_000),
      z.string().min(1).max(32),
    ]),
  }),
});

export const paymentWebhookResponseSchema = z.object({
  received: z.literal(true),
  event_id: z.string(),
  order_id: z.uuid(),
  duplicate: z.boolean(),
  already_paid: z.boolean().optional(),
  payment_status: z.string(),
  order_status: z.string().optional(),
});

export type PaymentWebhookBody = z.infer<typeof paymentWebhookBodySchema>;
export type PaymentWebhookResponse = z.infer<typeof paymentWebhookResponseSchema>;
