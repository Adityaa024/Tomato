import { z } from 'zod/v4';

export const riderOffersParamSchema = z.object({
  id: z.uuid(),
});

export const riderOfferActionParamSchema = z.object({
  id: z.uuid(),
  offerId: z.uuid(),
});

export const riderOffersResponseSchema = z.object({
  offers: z.array(
    z.object({
      offer_id: z.uuid(),
      order_id: z.uuid(),
      expires_at: z.string(),
      distance_km: z.number(),
      round: z.number().int(),
      attempt: z.number().int(),
      restaurant_name: z.string().optional(),
      pickup: z.object({ lat: z.number(), lng: z.number() }).optional(),
      dropoff: z
        .object({
          lat: z.number(),
          lng: z.number(),
          address: z.string().nullable(),
        })
        .optional(),
      delivery_distance_km: z.number().optional(),
      estimated_duration_seconds: z.number().int().optional(),
      is_batched: z.boolean().optional(),
      order_total: z.number().optional(),
      currency: z.string().optional(),
      note: z.string().nullable().optional(),
    }),
  ),
});

export const riderAvailabilityBodySchema = z.object({
  accepting_offers: z.boolean(),
});

export const dateRangeQueryFields = {
  preset: z.enum(['today', '7d', '30d', 'custom']).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  tz: z.enum(['Asia/Kolkata', 'UTC']).default('Asia/Kolkata'),
};

export const riderHistoryQuerySchema = z.object({
  filter: z.enum(['all', 'delivered', 'batched', 'cancelled', 'reassigned']).default('all'),
  search: z.string().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  ...dateRangeQueryFields,
});

export const riderPerformanceQuerySchema = z.object({
  ...dateRangeQueryFields,
});

export const acceptOfferResponseSchema = z.object({
  offer_id: z.uuid(),
  order_id: z.uuid(),
  rider_id: z.uuid(),
  assignment_id: z.uuid(),
  batch_id: z.uuid().optional(),
  order_status: z.string(),
  dispatch_status: z.literal('ASSIGNED'),
  accepted_at: z.string(),
});

export const declineOfferResponseSchema = z.object({
  offer_id: z.uuid(),
  order_id: z.uuid(),
  rider_id: z.uuid(),
  offer_state: z.literal('DECLINED'),
});

export type RiderOffersResponse = z.infer<typeof riderOffersResponseSchema>;
