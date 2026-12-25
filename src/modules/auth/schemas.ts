import { z } from 'zod/v4';
import { REDIS_GEO_MAX_LAT, REDIS_GEO_MIN_LAT } from '../tracking/eta.js';

export const userRoleSchema = z.enum(['customer', 'restaurant', 'rider', 'admin']);

export const registerRequestSchema = z.object({
  email: z.email().max(255),
  password: z.string().min(8).max(128),
  name: z.string().min(1).max(120),
  role: z.enum(['customer', 'restaurant', 'rider']).default('customer'),
  // Optional profile defaults (lat/lng required for role === 'restaurant')
  restaurant_name: z.string().min(1).max(120).optional(),
  restaurant_address: z.string().min(1).max(500).optional(),
  restaurant_city: z.string().min(1).max(120).optional(),
  cuisines: z.array(z.string().min(1).max(40)).max(8).optional(),
  service_radius_km: z.number().finite().min(1).max(25).optional(),
  lat: z.number().min(REDIS_GEO_MIN_LAT).max(REDIS_GEO_MAX_LAT).optional(),
  lng: z.number().min(-180).max(180).optional(),
  rider_capacity: z.number().int().min(1).max(10).optional(),
});

export const loginRequestSchema = z.object({
  email: z.email().max(255),
  password: z.string().min(1).max(128),
});

export const authUserResponseSchema = z.object({
  id: z.uuid(),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin', 'demo_admin']),
  email: z.string().nullable(),
  name: z.string(),
  read_only: z.boolean().optional(),
  rider_id: z.uuid().optional(),
  restaurant_ids: z.array(z.uuid()).optional(),
});

export const authTokenResponseSchema = z.object({
  token: z.string(),
  user: authUserResponseSchema,
});

export type RegisterRequest = z.infer<typeof registerRequestSchema>;
export type LoginRequest = z.infer<typeof loginRequestSchema>;
