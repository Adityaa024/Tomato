import { eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';
import { getEnv } from '../../config/env.js';
import { orders } from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { registerEmptyBodyParsers } from '../../infra/bodylessPost.js';
import { Errors } from '../../infra/errors.js';
import { logger } from '../../infra/logger.js';
import { requireRoles } from '../auth/guard.js';
import { minorToMajor } from '../orders/money.js';
import { processPaymentWebhook } from '../payments/service.js';
import { signWebhookPayload } from '../payments/signature.js';

interface SimRunState {
  running: boolean;
  startedAt: string | null;
  stoppedAt: string | null;
  config: {
    riders: number;
    orders: number;
    restaurants: number;
    capacity: number;
    deliverySimSec: number;
  } | null;
  stats: {
    ordersCreated: number;
    ordersPaid: number;
    ordersDelivered: number;
    locationPings: number;
    errors: number;
  };
  abortController: AbortController | null;
}

const simState: SimRunState = {
  running: false,
  startedAt: null,
  stoppedAt: null,
  config: null,
  stats: {
    ordersCreated: 0,
    ordersPaid: 0,
    ordersDelivered: 0,
    locationPings: 0,
    errors: 0,
  },
  abortController: null,
};

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

async function runControlledSimulator(config: NonNullable<SimRunState['config']>, signal: AbortSignal) {
  const env = getEnv();
  const baseUrl = `http://127.0.0.1:${env.PORT}`;
  const center = { lat: 28.6139, lng: 77.209 };

  try {
    const actorsRes = await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        riders: config.riders,
        restaurants: config.restaurants,
        customers: config.orders,
        near: center,
        rider_capacity: config.capacity,
      }),
      signal,
    });
    if (!actorsRes.ok) {
      simState.stats.errors += 1;
      logger.warn({ status: actorsRes.status }, 'Demo simulator failed to provision actors');
      return;
    }

    const actors = (await actorsRes.json()) as {
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    const riderData = actors.riders.map((r) => {
      const lat = center.lat + (Math.random() - 0.5) * 0.024;
      const lng = center.lng + (Math.random() - 0.5) * 0.024;
      return {
        ...r,
        lat,
        lng,
        targetLat: lat,
        targetLng: lng,
        active: [] as Array<{ orderId: string; pickedUp: boolean; pickupAt: number; deliverAt: number }>,
      };
    });

    // Staggered 5-second GPS loop
    const pingLoop = Promise.all(
      riderData.map(async (r, idx) => {
        await sleep((idx * 5000) / Math.max(1, riderData.length), signal);
        while (!signal.aborted) {
          r.lat += (r.targetLat - r.lat) * 0.25 + (Math.random() - 0.5) * 0.0005;
          r.lng += (r.targetLng - r.lng) * 0.25 + (Math.random() - 0.5) * 0.0005;
          try {
            const res = await fetch(`${baseUrl}/api/riders/${r.id}/location`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${r.token}`,
              },
              body: JSON.stringify({ lat: Number(r.lat.toFixed(6)), lng: Number(r.lng.toFixed(6)) }),
              signal,
            });
            if (res.ok) simState.stats.locationPings += 1;
          } catch {
            if (!signal.aborted) simState.stats.errors += 1;
          }
          await sleep(5000, signal);
        }
      }),
    );

    // Rider polling / accept / pickup / deliver loop
    const riderLoop = Promise.all(
      riderData.map(async (r, idx) => {
        await sleep((idx * 1200) / Math.max(1, riderData.length), signal);
        while (!signal.aborted) {
          const now = Date.now();
          for (const a of [...r.active]) {
            if (!a.pickedUp && now >= a.pickupAt) {
              try {
                const res = await fetch(`${baseUrl}/api/orders/${a.orderId}/status`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
                  body: JSON.stringify({ status: 'PICKED_UP' }),
                  signal,
                });
                if (res.ok) a.pickedUp = true;
              } catch {
                // ignore abort
              }
            } else if (a.pickedUp && now >= a.deliverAt) {
              try {
                const res = await fetch(`${baseUrl}/api/orders/${a.orderId}/status`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
                  body: JSON.stringify({ status: 'DELIVERED' }),
                  signal,
                });
                if (res.ok) {
                  simState.stats.ordersDelivered += 1;
                  r.active = r.active.filter((x) => x.orderId !== a.orderId);
                }
              } catch {
                // ignore abort
              }
            }
          }

          if (r.active.length < r.capacity && !signal.aborted) {
            try {
              const offersRes = await fetch(`${baseUrl}/api/riders/${r.id}/offers`, {
                headers: { authorization: `Bearer ${r.token}` },
                signal,
              });
              if (offersRes.ok) {
                const body = (await offersRes.json()) as {
                  offers: Array<{ offer_id: string; order_id: string }>;
                };
                for (const off of body.offers) {
                  const acc = await fetch(`${baseUrl}/api/riders/${r.id}/offers/${off.offer_id}/accept`, {
                    method: 'POST',
                    headers: { authorization: `Bearer ${r.token}` },
                    signal,
                  });
                  if (acc.ok) {
                    const t = Date.now();
                    r.targetLat = center.lat + (Math.random() - 0.5) * 0.02;
                    r.targetLng = center.lng + (Math.random() - 0.5) * 0.02;
                    r.active.push({
                      orderId: off.order_id,
                      pickedUp: false,
                      pickupAt: t + Math.max(2000, config.deliverySimSec * 350),
                      deliverAt: t + Math.max(5000, config.deliverySimSec * 1000),
                    });
                  }
                }
              }
            } catch {
              // ignore abort
            }
          }
          await sleep(1200, signal);
        }
      }),
    );

    // Order submission loop (real idempotent order -> signed webhook -> ACCEPTED -> READY)
    const submitDelayMs = Math.max(250, Math.round((Math.min(60, config.orders * 1.5) * 1000) / Math.max(1, config.orders)));
    for (let i = 0; i < config.orders; i++) {
      if (signal.aborted) break;
      const cust = actors.customers[i]!;
      const rest = actors.restaurants[i % actors.restaurants.length]!;
      const total = Math.round((199 + Math.random() * 500) * 100) / 100;
      try {
        const orderRes = await fetch(`${baseUrl}/api/orders`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${cust.token}`,
            'idempotency-key': `ctrl-sim-${Date.now()}-${i}`,
          },
          body: JSON.stringify({
            restaurant_id: rest.id,
            total,
            delivery: {
              lat: Number((center.lat + (Math.random() - 0.5) * 0.024).toFixed(6)),
              lng: Number((center.lng + (Math.random() - 0.5) * 0.024).toFixed(6)),
            },
          }),
          signal,
        });
        if (!orderRes.ok) {
          simState.stats.errors += 1;
          continue;
        }
        const order = (await orderRes.json()) as { id: string; total: number };
        simState.stats.ordersCreated += 1;

        const raw = JSON.stringify({
          id: `evt_ctrl_${Date.now()}_${i}`,
          type: 'payment.succeeded',
          data: { order_id: order.id, amount: order.total },
        });
        const signed = signWebhookPayload(env.PAYMENT_WEBHOOK_SECRET, raw);
        const payRes = await fetch(`${baseUrl}/api/payments/webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-signature': signed.header },
          body: raw,
          signal,
        });
        if (payRes.ok) simState.stats.ordersPaid += 1;

        await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
          body: JSON.stringify({ status: 'ACCEPTED' }),
          signal,
        });
        await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
          body: JSON.stringify({ status: 'READY' }),
          signal,
        });
      } catch {
        if (!signal.aborted) simState.stats.errors += 1;
      }
      await sleep(submitDelayMs, signal);
    }

    // Drain up to 60s until all orders complete or stop requested
    const deadline = Date.now() + 60_000;
    while (!signal.aborted && Date.now() < deadline && simState.stats.ordersDelivered < simState.stats.ordersCreated) {
      await sleep(1000, signal);
    }

    simState.abortController?.abort();
    await Promise.allSettled([pingLoop, riderLoop]);
  } finally {
    simState.running = false;
    simState.stoppedAt = new Date().toISOString();
    simState.abortController = null;
  }
}

export const adminDemoRoutes: FastifyPluginAsyncZod = async (app) => {
  /**
   * Fires a GENUINE HMAC-SHA256 signed payment webhook server-side for any order.
   * PAYMENT_WEBHOOK_SECRET NEVER leaves the server.
   */
  app.post(
    '/api/admin/demo/pay',
    {
      onRequest: requireRoles('admin'),
      schema: {
        tags: ['Admin'],
        summary: 'Sign and process a genuine mock payment webhook server-side (admin only)',
        security: [{ bearerAuth: [] }],
        body: z.object({
          order_id: z.uuid(),
          event_id: z.string().min(1).max(128).optional(),
        }),
      },
    },
    async (req) => {
      const env = getEnv();
      const [order] = await getDb()
        .select({ id: orders.id, totalMinor: orders.totalMinor })
        .from(orders)
        .where(eq(orders.id, req.body.order_id))
        .limit(1);

      if (!order) {
        throw Errors.notFound('ORDER_NOT_FOUND', `Order ${req.body.order_id} not found`);
      }

      const eventId = req.body.event_id ?? `evt_admin_demo_${Date.now()}`;
      const rawBody = JSON.stringify({
        id: eventId,
        type: 'payment.succeeded',
        data: {
          order_id: order.id,
          amount: minorToMajor(order.totalMinor),
        },
      });
      const signed = signWebhookPayload(env.PAYMENT_WEBHOOK_SECRET, rawBody);
      return processPaymentWebhook({
        rawBody: Buffer.from(rawBody, 'utf8'),
        signatureHeader: signed.header,
      });
    },
  );

  app.get(
    '/api/admin/demo/sim/status',
    {
      onRequest: requireRoles('admin'),
      schema: {
        tags: ['Admin'],
        summary: 'Inspect current live demo simulator status',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => ({
      running: simState.running,
      started_at: simState.startedAt,
      stopped_at: simState.stoppedAt,
      config: simState.config,
      stats: simState.stats,
    }),
  );

  await app.register(async (scoped) => {
    const bodyless = registerEmptyBodyParsers(scoped);

    bodyless.post(
      '/api/admin/demo/sim/start',
      {
        onRequest: requireRoles('admin'),
        schema: {
          tags: ['Admin'],
          summary: 'Start bounded live simulator driving real HTTP APIs (admin only)',
          security: [{ bearerAuth: [] }],
          body: z
            .object({
              riders: z.number().int().min(1).max(100).default(15),
              orders: z.number().int().min(1).max(200).default(12),
              restaurants: z.number().int().min(1).max(20).default(4),
              capacity: z.number().int().min(1).max(4).default(2),
              delivery_sim_sec: z.number().int().min(4).max(60).default(12),
            })
            .optional(),
        },
      },
      async (req) => {
        const env = getEnv();
        if (!env.ENABLE_EVAL_HOOKS) {
          throw Errors.forbidden('EVAL_HOOKS_DISABLED', 'Enable ENABLE_EVAL_HOOKS=true to start demo simulator');
        }
        if (simState.running) {
          throw Errors.conflict('SIM_ALREADY_RUNNING', 'A simulation run is already active');
        }

        const config = {
          riders: req.body?.riders ?? 15,
          orders: req.body?.orders ?? 12,
          restaurants: req.body?.restaurants ?? 4,
          capacity: req.body?.capacity ?? 2,
          deliverySimSec: req.body?.delivery_sim_sec ?? 12,
        };
        const controller = new AbortController();
        simState.running = true;
        simState.startedAt = new Date().toISOString();
        simState.stoppedAt = null;
        simState.config = config;
        simState.stats = {
          ordersCreated: 0,
          ordersPaid: 0,
          ordersDelivered: 0,
          locationPings: 0,
          errors: 0,
        };
        simState.abortController = controller;

        void runControlledSimulator(config, controller.signal);

        return {
          started: true,
          running: true,
          started_at: simState.startedAt,
          config,
        };
      },
    );

    bodyless.post(
      '/api/admin/demo/sim/stop',
      {
        onRequest: requireRoles('admin'),
        schema: {
          tags: ['Admin'],
          summary: 'Stop active demo simulator gracefully (admin only)',
          security: [{ bearerAuth: [] }],
        },
      },
      async () => {
        if (simState.abortController) {
          simState.abortController.abort();
        }
        return {
          stopping: true,
          running: simState.running,
          stats: simState.stats,
        };
      },
    );
  });
};
