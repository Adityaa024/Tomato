import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';
import { INCIDENT_SEVERITIES, INCIDENT_STATES } from '../../db/schema.js';
import { Errors } from '../../infra/errors.js';
import { registerEmptyBodyParsers } from '../../infra/bodylessPost.js';
import { RedisChannels } from '../../infra/redis.js';
import { authenticateRequest, extractBearerToken, requireRoles } from '../auth/guard.js';
import { verifyAccessToken } from '../auth/jwt.js';
import { orderIdParamSchema } from '../orders/schemas.js';
import { askOrderSupport } from '../support/service.js';
import { sseHub } from '../tracking/sseHub.js';
import {
  consumeNotificationTicket,
  issueNotificationTicket,
  listNotificationsForActor,
  markAllNotificationsRead,
  markNotificationRead,
} from './notifications.js';
import {
  addIncidentNote,
  createIncident,
  getIncidentDetail,
  listIncidents,
  listOrderIncidents,
  transitionIncidentState,
  triggerIncidentReassignment,
} from './service.js';

const incidentIdParamSchema = z.object({ id: z.uuid() });

export const incidentRoutes: FastifyPluginAsyncZod = async (app) => {
  // === INCIDENTS ===
  app.post(
    '/api/incidents',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Incidents'],
        summary: 'Report a delivery issue (role-specific category, ownership checked)',
        security: [{ bearerAuth: [] }],
        body: z.object({
          order_id: z.uuid(),
          category: z.string().min(2).max(60),
          description: z.string().trim().min(5).max(1000),
          severity: z.enum(INCIDENT_SEVERITIES).optional(),
        }),
      },
    },
    async (req, reply) => {
      const created = await createIncident({
        claims: req.auth!,
        orderId: req.body.order_id,
        category: req.body.category,
        description: req.body.description,
        severity: req.body.severity,
      });
      return reply.status(201).send(created);
    },
  );

  app.get(
    '/api/incidents',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Incidents'],
        summary: 'List incidents (admin sees all filtered; other roles see own reports)',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          state: z.enum(INCIDENT_STATES).optional(),
          severity: z.enum(INCIDENT_SEVERITIES).optional(),
          category: z.string().max(60).optional(),
          search: z.string().max(120).optional(),
          from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
      },
    },
    async (req) => {
      return listIncidents({
        claims: req.auth!,
        state: req.query.state,
        severity: req.query.severity,
        category: req.query.category,
        search: req.query.search,
        from: req.query.from,
        to: req.query.to,
        limit: req.query.limit,
      });
    },
  );

  app.get(
    '/api/orders/:id/incidents',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Incidents'],
        summary: 'List incidents linked to an authorized order',
        security: [{ bearerAuth: [] }],
        params: orderIdParamSchema,
      },
    },
    async (req) => listOrderIncidents(req.auth!, req.params.id),
  );

  app.get(
    '/api/incidents/:id',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Incidents'],
        summary: 'Inspect incident detail, order context, and audit timeline',
        security: [{ bearerAuth: [] }],
        params: incidentIdParamSchema,
      },
    },
    async (req) => getIncidentDetail(req.auth!, req.params.id),
  );

  app.post(
    '/api/incidents/:id/transition',
    {
      onRequest: requireRoles('admin'),
      schema: {
        tags: ['Incidents'],
        summary: 'Transition incident state legally (admin only)',
        security: [{ bearerAuth: [] }],
        params: incidentIdParamSchema,
        body: z.object({
          state: z.enum(INCIDENT_STATES),
          note: z.string().trim().max(500).optional(),
        }),
      },
    },
    async (req) =>
      transitionIncidentState({
        claims: req.auth!,
        incidentId: req.params.id,
        toState: req.body.state,
        note: req.body.note,
      }),
  );

  app.post(
    '/api/incidents/:id/notes',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Incidents'],
        summary: 'Add an operational note or update to an authorized incident',
        security: [{ bearerAuth: [] }],
        params: incidentIdParamSchema,
        body: z.object({
          message: z.string().trim().min(1).max(1000),
        }),
      },
    },
    async (req, reply) => {
      const ev = await addIncidentNote({
        claims: req.auth!,
        incidentId: req.params.id,
        message: req.body.message,
      });
      return reply.status(201).send(ev);
    },
  );

  await app.register(async (scoped) => {
    const bodyless = registerEmptyBodyParsers(scoped);

    bodyless.post(
      '/api/incidents/:id/reassign',
      {
        onRequest: requireRoles('admin'),
        schema: {
          tags: ['Incidents'],
          summary: 'Safely trigger pre-pickup READY reassignment from an incident (blocks PICKED_UP)',
          security: [{ bearerAuth: [] }],
          params: incidentIdParamSchema,
          body: z.object({ reason: z.string().trim().max(200).optional() }).optional(),
        },
      },
      async (req) =>
        triggerIncidentReassignment({
          claims: req.auth!,
          incidentId: req.params.id,
          reason: req.body?.reason,
        }),
    );

    bodyless.post(
      '/api/admin/incidents/:id/analyze',
      {
        onRequest: requireRoles('admin'),
        schema: {
          tags: ['Admin'],
          summary: 'Grounded read-only AI incident analysis (cannot mutate state)',
          security: [{ bearerAuth: [] }],
          params: incidentIdParamSchema,
          body: z.object({ question: z.string().trim().min(1).max(400).optional() }).optional(),
        },
      },
      async (req) => {
        const detail = await getIncidentDetail(req.auth!, req.params.id);
        const q =
          req.body?.question ||
          `What happened to this order, why is it delayed or flagged (${detail.incident.category}), and what safe recovery action is available?`;
        const supportRes = await askOrderSupport({
          claims: req.auth!,
          input: { order_id: detail.incident.order_id, question: q },
        });

        const orderStatus = supportRes.order_status;
        const suggestedNextAction =
          orderStatus === 'READY' && !supportRes.assigned_rider_id
            ? 'Monitor nearby supply or wait for rider acceptance; pre-pickup reassignment is available if needed.'
            : orderStatus === 'READY' && supportRes.assigned_rider_id
              ? 'Verify rider GPS freshness; pre-pickup reassignment is allowed if rider remains offline.'
              : orderStatus === 'PICKED_UP'
                ? 'Do NOT auto-reassign after pickup. Review telemetry, add an operational note, and coordinate manual support.'
                : orderStatus === 'PLACED' && supportRes.payment_status !== 'SUCCEEDED'
                  ? 'Wait for valid payment confirmation webhook before kitchen acceptance.'
                  : orderStatus === 'DELIVERED' || orderStatus === 'CANCELLED'
                    ? 'Order is terminal; resolve and close this incident after recording findings.'
                    : 'Monitor preparation progress and confirm with the restaurant if SLA is exceeded.';

        return {
          ...supportRes,
          incident_id: detail.incident.id,
          classified_issue: detail.incident.category,
          observation_type: detail.incident.observation_type,
          suspected_cause: detail.incident.suspected_cause ?? null,
          uncertain_info:
            supportRes.eta_seconds === null
              ? 'Live ETA unavailable; exact traffic conditions and rider intent cannot be verified from telemetry.'
              : 'Exact traffic conditions, weather, and rider intent are not directly observed.',
          suggested_next_action: suggestedNextAction,
        };
      },
    );
  });

  // === REALTIME NOTIFICATIONS (Actor-Scoped In-App Alerts) ===
  app.get(
    '/api/notifications',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Incidents'],
        summary: 'List in-app notifications scoped strictly to authenticated actor',
        security: [{ bearerAuth: [] }],
        querystring: z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }),
      },
    },
    async (req) => listNotificationsForActor(req.auth!, req.query.limit),
  );

  await app.register(async (scoped) => {
    const bodyless = registerEmptyBodyParsers(scoped);

    bodyless.post(
      '/api/notifications/:id/read',
      {
        onRequest: authenticateRequest,
        schema: {
          tags: ['Incidents'],
          summary: 'Mark one notification as read',
          security: [{ bearerAuth: [] }],
          params: incidentIdParamSchema,
        },
      },
      async (req) => {
        const ok = await markNotificationRead(req.auth!, req.params.id);
        if (!ok) throw Errors.notFound('NOTIFICATION_NOT_FOUND', 'Notification not found');
        return { ok: true };
      },
    );

    bodyless.post(
      '/api/notifications/read-all',
      {
        onRequest: authenticateRequest,
        schema: {
          tags: ['Incidents'],
          summary: 'Mark all notifications for the authenticated actor as read',
          security: [{ bearerAuth: [] }],
        },
      },
      async (req) => {
        const count = await markAllNotificationsRead(req.auth!);
        return { ok: true, marked: count };
      },
    );

    bodyless.post(
      '/api/notifications/ticket',
      {
        onRequest: authenticateRequest,
        schema: {
          tags: ['Incidents'],
          summary: 'Issue single-use 20-second SSE ticket for notifications stream',
          security: [{ bearerAuth: [] }],
        },
      },
      async (req) => issueNotificationTicket(req.auth!),
    );
  });

  app.get(
    '/api/notifications/stream',
    {
      onRequest: async (req) => {
        const bearer = extractBearerToken(req);
        if (bearer) {
          const parsed = await verifyAccessToken(bearer);
          if (parsed.role === 'demo_admin') {
            throw Errors.forbidden(
              'DEMO_READ_ONLY',
              'Read-only demo viewer tokens may only access /api/demo-admin/* and /api/auth/me',
            );
          }
          return;
        }
        const qIndex = req.url.indexOf('?');
        const ticket =
          qIndex >= 0 ? new URLSearchParams(req.url.slice(qIndex + 1)).get('ticket') : null;
        if (!ticket) {
          throw Errors.unauthorized(
            'MISSING_TOKEN',
            'Valid Bearer token or notification SSE ticket required',
          );
        }
      },
      schema: {
        tags: ['Incidents'],
        summary: 'Actor-scoped SSE stream for live in-app incident and delivery alerts',
        querystring: z.object({ ticket: z.string().optional() }),
      },
    },
    async (req, reply) => {
      const bearer = extractBearerToken(req);
      let claims = null;
      if (bearer) {
        claims = await verifyAccessToken(bearer);
      } else if (req.query.ticket) {
        claims = await consumeNotificationTicket(req.query.ticket);
      }
      if (!claims) {
        throw Errors.unauthorized('MISSING_TOKEN', 'Valid Bearer token or notification SSE ticket required');
      }
      if (claims.role === 'demo_admin') {
        throw Errors.forbidden(
          'DEMO_READ_ONLY',
          'Read-only demo viewer tokens may only access /api/demo-admin/* and /api/auth/me',
        );
      }

      reply.hijack();
      const rawRes = reply.raw;
      const corsHeaders: Record<string, string | string[] | number> = {};
      for (const [k, v] of Object.entries(reply.getHeaders())) {
        if (v !== undefined) corsHeaders[k] = v;
      }
      rawRes.writeHead(200, {
        ...corsHeaders,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      rawRes.flushHeaders();

      let closed = false;
      let seq = 0;
      const expEpochSec = typeof claims.exp === 'number' ? claims.exp : null;

      const write = (event: string, data: unknown) => {
        if (closed || rawRes.writableEnded || rawRes.destroyed) return;
        if (expEpochSec !== null && Math.floor(Date.now() / 1000) >= expEpochSec) {
          try {
            rawRes.write(`event: auth_expired\ndata: ${JSON.stringify({ reason: 'TOKEN_EXPIRED' })}\n\n`);
          } catch {
            // ignore write error on closing socket
          }
          cleanup();
          return;
        }
        if (rawRes.writableLength > 256 * 1024) {
          cleanup();
          return;
        }
        seq += 1;
        try {
          rawRes.write(`id: ${seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch {
          cleanup();
        }
      };

      const channel =
        claims.role === 'admin'
          ? RedisChannels.adminNotifications()
          : RedisChannels.userNotifications(claims.actorId);
      const sub = await sseHub.subscribe(channel, (msg) => write('notification', msg));

      const keepalive = setInterval(() => {
        if (closed || rawRes.writableEnded) { cleanup(); return; }
        try { rawRes.write(': keepalive\n\n'); } catch { cleanup(); }
      }, 15_000);
      keepalive.unref();

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(keepalive);
        void sub.unsubscribe();
        try { if (!rawRes.writableEnded) rawRes.end(); } catch { /* ignore */ }
      };

      req.raw.on('close', cleanup);
      rawRes.on('error', cleanup);

      const snapshot = await listNotificationsForActor(claims, 20);
      write('snapshot', snapshot);
    },
  );
};
