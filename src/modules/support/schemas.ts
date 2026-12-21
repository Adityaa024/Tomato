import { z } from 'zod/v4';

export const supportAskRequestSchema = z.object({
  order_id: z.uuid(),
  question: z.string().trim().min(1).max(500),
});

export const supportAskResponseSchema = z.object({
  answer: z.string(),
  order_id: z.uuid(),
  order_status: z.string(),
  payment_status: z.string(),
  dispatch_status: z.string(),
  assigned_rider_id: z.uuid().nullable(),
  eta_seconds: z.number().int().nullable(),
  eta_status: z.string(),
  delay_reason: z.object({
    code: z.string(),
    severity: z.enum(['none', 'low', 'medium', 'high']),
    evidence: z.string(),
    elapsed_seconds: z.number().int().nullable(),
    threshold_seconds: z.number().int().nullable(),
  }),
  facts: z.record(z.string(), z.unknown()),
  tool_calls: z.array(
    z.object({
      name: z.string(),
      ok: z.boolean(),
      summary: z.record(z.string(), z.unknown()),
    }),
  ),
  provider: z.string(),
  grounded: z.boolean(),
  grounding_override: z.boolean(),
  fallback_reason: z.string().optional(),
});

export type SupportAskRequest = z.infer<typeof supportAskRequestSchema>;
export type SupportAskResponse = z.infer<typeof supportAskResponseSchema>;
