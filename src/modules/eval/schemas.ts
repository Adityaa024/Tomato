import { z } from 'zod/v4';
import { REDIS_GEO_MAX_LAT, REDIS_GEO_MIN_LAT } from '../tracking/eta.js';

export const evalActorsRequestSchema = z.object({
  riders: z.number().int().min(0).max(500),
  restaurants: z.number().int().min(0).max(100),
  customers: z.number().int().min(0).max(1000),
  near: z.object({
    lat: z.number().finite().min(REDIS_GEO_MIN_LAT).max(REDIS_GEO_MAX_LAT),
    lng: z.number().finite().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

export const evalActorsResponseSchema = z.object({
  riders: z.array(
    z.object({
      id: z.string(),
      token: z.string(),
      capacity: z.number().int(),
    }),
  ),
  restaurants: z.array(
    z.object({
      id: z.string(),
      token: z.string(),
    }),
  ),
  customers: z.array(
    z.object({
      id: z.string(),
      token: z.string(),
    }),
  ),
});

export type EvalActorsRequest = z.infer<typeof evalActorsRequestSchema>;
export type EvalActorsResponse = z.infer<typeof evalActorsResponseSchema>;
