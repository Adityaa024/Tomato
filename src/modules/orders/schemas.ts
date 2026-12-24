import { z } from 'zod/v4';
import { REDIS_GEO_MAX_LAT, REDIS_GEO_MIN_LAT } from '../tracking/eta.js';

export const orderItemInputSchema = z.object({
  name: z.string().min(1).max(160),
  qty: z.number().int().min(1).max(100),
  price: z.number().finite().min(0).max(1_000_000),
});

export const geoPointSchema = z.object({
  lat: z.number().finite().min(REDIS_GEO_MIN_LAT).max(REDIS_GEO_MAX_LAT),
  lng: z.number().finite().min(-180).max(180),
});

export const createOrderRequestSchema = z.object({
  restaurant_id: z.uuid(),
  items: z.array(orderItemInputSchema).min(1).max(100).optional(),
  total: z.number().finite().min(0).max(10_000_000).optional(),
  currency: z.string().length(3).optional(),
  delivery: z
    .object({
      lat: z.number().finite().min(REDIS_GEO_MIN_LAT).max(REDIS_GEO_MAX_LAT),
      lng: z.number().finite().min(-180).max(180),
      address: z.string().max(500).optional(),
    })
    .optional(),
  delivery_lat: z.number().finite().min(REDIS_GEO_MIN_LAT).max(REDIS_GEO_MAX_LAT).optional(),
  delivery_lng: z.number().finite().min(-180).max(180).optional(),
  delivery_address: z.string().max(500).optional(),
  note: z.string().max(500).optional(),
});

export const orderStatusSchema = z.enum([
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
]);

export const paymentStatusSchema = z.enum([
  'PENDING',
  'SUCCEEDED',
  'FAILED',
  'REFUND_PENDING',
  'REFUNDED',
]);

export const dispatchStatusSchema = z.enum([
  'NOT_STARTED',
  'WAITING',
  'OFFERED',
  'ASSIGNED',
  'COMPLETED',
  'CANCELLED',
]);

export const updateOrderStatusRequestSchema = z.object({
  status: orderStatusSchema,
  reason: z.string().max(500).optional(),
});

export const orderResponseSchema = z.object({
  id: z.uuid(),
  status: orderStatusSchema,
  total: z.number(),
  total_minor: z.string(),
  currency: z.string(),
  payment_status: paymentStatusSchema,
  dispatch_status: dispatchStatusSchema,
  customer_id: z.uuid(),
  restaurant_id: z.uuid(),
  assigned_rider_id: z
    .uuid()
    .nullable()
    .describe(
      'Active or historical assigned rider UUID. On CANCELLED orders this field retains the prior rider assignment as audit history while active assignments and rider capacity are released.',
    ),
  batch_id: z.uuid().nullable(),
  items: z.array(orderItemInputSchema),
  delivery: z.object({
    lat: z.number(),
    lng: z.number(),
    address: z.string().nullable(),
  }),
  note: z.string().nullable(),
  version: z.number().int(),
  dispatch_round: z.number().int(),
  dispatch_attempt: z.number().int(),
  last_dispatch_reason: z.string().nullable(),
  placed_at: z.string(),
  accepted_at: z.string().nullable(),
  ready_at: z.string().nullable(),
  picked_up_at: z.string().nullable(),
  delivered_at: z.string().nullable(),
  cancelled_at: z.string().nullable(),
  updated_at: z.string(),
});

export const orderIdParamSchema = z.object({
  id: z.uuid(),
});

export type CreateOrderRequest = z.infer<typeof createOrderRequestSchema>;
export type UpdateOrderStatusRequest = z.infer<typeof updateOrderStatusRequestSchema>;
export type OrderResponse = z.infer<typeof orderResponseSchema>;
