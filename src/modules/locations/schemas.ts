import { z } from 'zod/v4';
import { REDIS_GEO_MAX_LAT, REDIS_GEO_MIN_LAT } from '../tracking/eta.js';

export const riderIdParamSchema = z.object({
  id: z.uuid(),
});

export const riderLocationBodySchema = z.object({
  lat: z.number().finite().min(REDIS_GEO_MIN_LAT).max(REDIS_GEO_MAX_LAT),
  lng: z.number().finite().min(-180).max(180),
  speed_mps: z.number().finite().min(0).max(60).optional(),
  heading: z.number().finite().min(0).max(360).optional(),
  accuracy_m: z.number().finite().min(0).max(5000).optional(),
  /** Optional client timestamp (epoch ms) used atomically for stale/out-of-order gating; never replaces server TIME. */
  client_timestamp_ms: z.number().int().positive().max(4_102_444_800_000).optional(),
});

export const riderLocationIgnoredReasonSchema = z.enum([
  'OUT_OF_ORDER',
  'DUPLICATE_TIMESTAMP',
  'EXPIRED_CLIENT_TIMESTAMP',
]);

export const riderLocationResponseSchema = z.object({
  ok: z.literal(true),
  rider_id: z.uuid(),
  received_at_ms: z.number().int(),
  is_online: z.boolean(),
  reconnected: z.boolean(),
  accepted: z.boolean(),
  ignored_reason: riderLocationIgnoredReasonSchema.nullable().optional(),
});

export type RiderLocationBody = z.infer<typeof riderLocationBodySchema>;
export type RiderLocationIgnoredReason = z.infer<typeof riderLocationIgnoredReasonSchema>;
export type RiderLocationResponse = z.infer<typeof riderLocationResponseSchema>;
