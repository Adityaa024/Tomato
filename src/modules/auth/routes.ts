import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';
import { requireRoles } from './guard.js';
import {
  authTokenResponseSchema,
  authUserResponseSchema,
  loginRequestSchema,
  registerRequestSchema,
} from './schemas.js';
import { loginUser, registerUser } from './service.js';
import { eq } from 'drizzle-orm';
import { getDb } from '../../infra/db.js';
import { restaurants, riders, users } from '../../db/schema.js';
import { Errors } from '../../infra/errors.js';

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/api/auth/register',
    {
      config: {
        rateLimit: { max: 30, timeWindow: '1 minute' },
      },
      schema: {
        tags: ['Auth'],
        summary: 'Register a customer, restaurant, or rider account',
        body: registerRequestSchema,
        response: {
          201: authTokenResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const result = await registerUser(req.body);
      return reply.status(201).send(result);
    },
  );

  app.post(
    '/api/auth/login',
    {
      config: {
        rateLimit: { max: 30, timeWindow: '1 minute' },
      },
      schema: {
        tags: ['Auth'],
        summary: 'Authenticate and receive a signed HS256 JWT',
        body: loginRequestSchema,
        response: {
          200: authTokenResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const result = await loginUser(req.body);
      return reply.status(200).send(result);
    },
  );

  app.get(
    '/api/auth/me',
    {
      onRequest: requireRoles('customer', 'restaurant', 'rider', 'admin', 'demo_admin'),
      schema: {
        tags: ['Auth'],
        summary: 'Inspect the authenticated actor profile',
        security: [{ bearerAuth: [] }],
        response: {
          200: authUserResponseSchema,
        },
      },
    },
    async (req) => {
      const claims = req.auth!;
      if (claims.role === 'demo_admin') {
        return {
          id: claims.actorId,
          role: 'demo_admin' as const,
          email: null,
          name: 'Admin Demo Viewer',
          read_only: true,
        };
      }
      const db = getDb();
      const [user] = await db
        .select({
          id: users.id,
          role: users.role,
          email: users.email,
          name: users.name,
        })
        .from(users)
        .where(eq(users.id, claims.actorId))
        .limit(1);

      if (!user) {
        throw Errors.notFound('USER_NOT_FOUND', 'Authenticated user no longer exists');
      }

      let riderId: string | undefined;
      let restaurantIds: string[] | undefined;

      if (user.role === 'rider') {
        const [rider] = await db
          .select({ id: riders.id })
          .from(riders)
          .where(eq(riders.userId, user.id))
          .limit(1);
        riderId = rider?.id;
      } else if (user.role === 'restaurant') {
        const owned = await db
          .select({ id: restaurants.id })
          .from(restaurants)
          .where(eq(restaurants.ownerUserId, user.id));
        restaurantIds = owned.map((r) => r.id);
      }

      return {
        ...user,
        ...(riderId ? { rider_id: riderId } : {}),
        ...(restaurantIds ? { restaurant_ids: restaurantIds } : {}),
      };
    },
  );
};
