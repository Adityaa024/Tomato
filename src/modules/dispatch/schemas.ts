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
    }),
  ),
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
