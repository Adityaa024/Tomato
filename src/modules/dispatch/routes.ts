import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { authenticateRequest } from '../auth/guard.js';
import {
  acceptOfferResponseSchema,
  declineOfferResponseSchema,
  riderOfferActionParamSchema,
  riderOffersParamSchema,
  riderOffersResponseSchema,
} from './schemas.js';
import { acceptOffer, declineOffer, listPendingOffersForRider } from './service.js';

export const dispatchRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/api/riders/:id/offers',
    {
      preHandler: authenticateRequest,
      schema: {
        tags: ['Dispatch'],
        summary: 'List live unexpired pending offers for a rider',
        security: [{ bearerAuth: [] }],
        params: riderOffersParamSchema,
        response: {
          200: riderOffersResponseSchema,
        },
      },
    },
    async (req) => {
      return listPendingOffersForRider(req.auth!, req.params.id);
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: authenticateRequest,
      schema: {
        tags: ['Dispatch'],
        summary: 'Atomically accept a pending unexpired offer',
        security: [{ bearerAuth: [] }],
        params: riderOfferActionParamSchema,
        response: {
          200: acceptOfferResponseSchema,
        },
      },
    },
    async (req) => {
      return acceptOffer({
        claims: req.auth!,
        riderId: req.params.id,
        offerId: req.params.offerId,
      });
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/decline',
    {
      preHandler: authenticateRequest,
      schema: {
        tags: ['Dispatch'],
        summary: 'Decline a pending offer and immediately re-dispatch',
        security: [{ bearerAuth: [] }],
        params: riderOfferActionParamSchema,
        response: {
          200: declineOfferResponseSchema,
        },
      },
    },
    async (req) => {
      return declineOffer({
        claims: req.auth!,
        riderId: req.params.id,
        offerId: req.params.offerId,
      });
    },
  );
};
