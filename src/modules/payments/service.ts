import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { getEnv } from '../../config/env.js';
import { orderEvents, orders, paymentEvents } from '../../db/schema.js';
import { getDb, withDeadlockRetry } from '../../infra/db.js';
import { Errors } from '../../infra/errors.js';
import { publishJson, RedisChannels } from '../../infra/redis.js';
import { majorToMinor } from '../orders/money.js';
import { paymentWebhookBodySchema, type PaymentWebhookResponse } from './schemas.js';
import { verifyWebhookSignature } from './signature.js';

function sha256Hex(raw: Buffer): string {
  return createHash('sha256').update(raw).digest('hex');
}

function handleExistingEvent(
  existing: typeof paymentEvents.$inferSelect,
  expectedHash: string,
  expectedOrderId: string,
  expectedType: string,
  expectedAmountMinor: bigint,
  authoritativePaymentStatus?: string,
): PaymentWebhookResponse {
  const isIdentical =
    existing.payloadHash === expectedHash &&
    existing.orderId === expectedOrderId &&
    existing.eventType === expectedType &&
    existing.amountMinor === expectedAmountMinor;

  if (!isIdentical) {
    throw Errors.conflict(
      'WEBHOOK_EVENT_CONFLICT',
      `Webhook event ID '${existing.providerEventId}' was already received with a different payload`,
    );
  }

  if (existing.status === 'REJECTED_AMOUNT') {
    throw Errors.unprocessable(
      'PAYMENT_AMOUNT_MISMATCH',
      `Webhook event '${existing.providerEventId}' was previously rejected for payment amount mismatch`,
      { duplicate: true, event_id: existing.providerEventId },
    );
  }

  return {
    received: true,
    event_id: existing.providerEventId,
    order_id: existing.orderId,
    duplicate: true,
    payment_status: authoritativePaymentStatus ?? existing.status,
  };
}

/**
 * Verifies exact raw-body HMAC signature, deduplicates events by provider_event_id
 * + raw payload hash, validates exact BigInt monetary match, and updates order
 * payment_status atomically WITHOUT skipping the restaurant's ACCEPTED transition.
 */
export async function processPaymentWebhook(params: {
  rawBody: Buffer;
  signatureHeader: string | undefined;
}): Promise<PaymentWebhookResponse> {
  const env = getEnv();

  // 1. Authenticate exact raw request bytes + replay window BEFORE parsing JSON.
  const verifiedSig = verifyWebhookSignature({
    header: params.signatureHeader,
    rawBody: params.rawBody,
    secret: env.PAYMENT_WEBHOOK_SECRET,
    toleranceSeconds: env.WEBHOOK_TOLERANCE_SECONDS,
  });

  // 2. Parse JSON & validate schema.
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(params.rawBody.toString('utf8'));
  } catch {
    throw Errors.badRequest('INVALID_JSON', 'Webhook body must be valid JSON');
  }

  const parsed = paymentWebhookBodySchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw Errors.unprocessable(
      'UNSUPPORTED_OR_INVALID_WEBHOOK',
      'Webhook payload failed validation or uses an unsupported event type',
      {
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      },
    );
  }

  const event = parsed.data;
  const payloadHash = sha256Hex(params.rawBody);
  const amountMinor = majorToMinor(event.data.amount);
  if (amountMinor <= 0n) {
    throw Errors.unprocessable(
      'INVALID_PAYMENT_AMOUNT',
      'Payment amount must be greater than 0',
      { amount: event.data.amount },
    );
  }
  const signedAt = new Date(verifiedSig.timestamp * 1000);
  const db = getDb();

  // 3. Atomic transactional deduplication + exact-amount verification + order payment update.
  const txResult = await withDeadlockRetry(() =>
    db.transaction(async (tx) => {
      // Fast idempotency check before locking order row.
      const [existingBeforeLock] = await tx
        .select()
        .from(paymentEvents)
        .where(eq(paymentEvents.providerEventId, event.id))
        .limit(1);

      if (existingBeforeLock) {
        const [existingOrder] = await tx
          .select({ paymentStatus: orders.paymentStatus })
          .from(orders)
          .where(eq(orders.id, existingBeforeLock.orderId))
          .limit(1);
        return {
          kind: 'done' as const,
          response: handleExistingEvent(
            existingBeforeLock,
            payloadHash,
            event.data.order_id,
            event.type,
            amountMinor,
            existingOrder?.paymentStatus,
          ),
        };
      }

      // Lock order row to serialize concurrent distinct payment events and cancel races.
      const [order] = await tx
        .select()
        .from(orders)
        .where(eq(orders.id, event.data.order_id))
        .for('update');

      if (!order) {
        throw Errors.notFound('ORDER_NOT_FOUND', `Order ${event.data.order_id} not found`);
      }

      // Atomically claim provider_event_id (blocks/no-ops under concurrent identical deliveries).
      const claimed = await tx
        .insert(paymentEvents)
        .values({
          providerEventId: event.id,
          orderId: order.id,
          eventType: event.type,
          amountMinor,
          payloadHash,
          status: 'PROCESSING',
          signedAt,
        })
        .onConflictDoNothing({ target: paymentEvents.providerEventId })
        .returning({ id: paymentEvents.id });

      if (claimed.length === 0) {
        const [existing] = await tx
          .select()
          .from(paymentEvents)
          .where(eq(paymentEvents.providerEventId, event.id))
          .limit(1);
        if (!existing) {
          throw Errors.conflict('WEBHOOK_RACE', 'Please retry webhook delivery');
        }
        return {
          kind: 'done' as const,
          response: handleExistingEvent(
            existing,
            payloadHash,
            event.data.order_id,
            event.type,
            amountMinor,
            order.paymentStatus,
          ),
        };
      }

      const eventRowId = claimed[0]!.id;
      const nowRes = await tx.execute(sql`SELECT clock_timestamp() AS ts`);
      const now = new Date(String((nowRes.rows[0] as { ts: unknown }).ts));

      // Exact BigInt monetary match check (audit mismatch before rejecting outside tx).
      if (amountMinor !== order.totalMinor) {
        await tx
          .update(paymentEvents)
          .set({ status: 'REJECTED_AMOUNT', processedAt: now })
          .where(eq(paymentEvents.id, eventRowId));

        await tx.insert(orderEvents).values({
          orderId: order.id,
          eventType: 'PAYMENT_AMOUNT_MISMATCH',
          fromStatus: order.status,
          toStatus: order.status,
          actorRole: 'payment_provider',
          orderVersion: order.version,
          metadataJson: {
            provider_event_id: event.id,
            expected_minor: order.totalMinor.toString(),
            received_minor: amountMinor.toString(),
          },
        });

        return {
          kind: 'amount_mismatch' as const,
          expectedMinor: order.totalMinor.toString(),
          receivedMinor: amountMinor.toString(),
        };
      }

      // Case: payment.succeeded
      if (event.type === 'payment.succeeded') {
        // Never resurrect a cancelled order -> mark REFUND_PENDING for ops.
        if (order.status === 'CANCELLED') {
          const nextPaymentStatus =
            order.paymentStatus === 'REFUNDED' ? 'REFUNDED' : 'REFUND_PENDING';

          await tx
            .update(orders)
            .set({ paymentStatus: nextPaymentStatus, version: order.version + 1, updatedAt: now })
            .where(eq(orders.id, order.id));

          await tx
            .update(paymentEvents)
            .set({ status: nextPaymentStatus, processedAt: now })
            .where(eq(paymentEvents.id, eventRowId));

          await tx.insert(orderEvents).values({
            orderId: order.id,
            eventType: 'PAYMENT_RECEIVED_AFTER_CANCEL',
            fromStatus: 'CANCELLED',
            toStatus: 'CANCELLED',
            actorRole: 'payment_provider',
            orderVersion: order.version + 1,
            metadataJson: {
              provider_event_id: event.id,
              amount_minor: amountMinor.toString(),
              refund_status: nextPaymentStatus,
            },
          });

          return {
            kind: 'publish' as const,
            restaurantId: order.restaurantId,
            orderVersion: order.version + 1,
            orderStatus: 'CANCELLED',
            dispatchStatus: order.dispatchStatus,
            paymentStatus: nextPaymentStatus,
            response: {
              received: true as const,
              event_id: event.id,
              order_id: order.id,
              duplicate: false,
              payment_status: nextPaymentStatus,
              order_status: 'CANCELLED',
            },
          };
        }

        // Distinct event ID for an already-paid order -> record idempotently without double effects.
        if (
          order.paymentStatus === 'SUCCEEDED' ||
          order.paymentStatus === 'REFUND_PENDING' ||
          order.paymentStatus === 'REFUNDED'
        ) {
          await tx
            .update(paymentEvents)
            .set({ status: 'DUPLICATE_ORDER_PAYMENT', processedAt: now })
            .where(eq(paymentEvents.id, eventRowId));

          await tx.insert(orderEvents).values({
            orderId: order.id,
            eventType: 'PAYMENT_DUPLICATE_IGNORED',
            fromStatus: order.status,
            toStatus: order.status,
            actorRole: 'payment_provider',
            orderVersion: order.version,
            metadataJson: {
              provider_event_id: event.id,
              current_payment_status: order.paymentStatus,
            },
          });

          return {
            kind: 'done' as const,
            response: {
              received: true as const,
              event_id: event.id,
              order_id: order.id,
              duplicate: true,
              already_paid: true,
              payment_status: order.paymentStatus,
              order_status: order.status,
            },
          };
        }

        // Normal paid transition: update payment_status ONLY (order stays PLACED until restaurant accepts!).
        const nextVersion = order.version + 1;
        await tx
          .update(orders)
          .set({ paymentStatus: 'SUCCEEDED', version: nextVersion, updatedAt: now })
          .where(eq(orders.id, order.id));

        await tx
          .update(paymentEvents)
          .set({ status: 'SUCCEEDED', processedAt: now })
          .where(eq(paymentEvents.id, eventRowId));

        await tx.insert(orderEvents).values({
          orderId: order.id,
          eventType: 'PAYMENT_SUCCEEDED',
          fromStatus: order.status,
          toStatus: order.status,
          actorRole: 'payment_provider',
          orderVersion: nextVersion,
          metadataJson: {
            provider_event_id: event.id,
            amount_minor: amountMinor.toString(),
            currency: order.currency,
          },
        });

        return {
          kind: 'publish' as const,
          restaurantId: order.restaurantId,
          orderVersion: nextVersion,
          orderStatus: order.status,
          dispatchStatus: order.dispatchStatus,
          paymentStatus: 'SUCCEEDED',
          response: {
            received: true as const,
            event_id: event.id,
            order_id: order.id,
            duplicate: false,
            payment_status: 'SUCCEEDED',
            order_status: order.status,
          },
        };
      }

      // Case: payment.failed (never downgrade an already-succeeded/refunded payment or terminal order)
      if (order.paymentStatus === 'PENDING' && order.status === 'PLACED') {
        const nextVersion = order.version + 1;
        await tx
          .update(orders)
          .set({ paymentStatus: 'FAILED', version: nextVersion, updatedAt: now })
          .where(eq(orders.id, order.id));

        await tx
          .update(paymentEvents)
          .set({ status: 'FAILED', processedAt: now })
          .where(eq(paymentEvents.id, eventRowId));

        await tx.insert(orderEvents).values({
          orderId: order.id,
          eventType: 'PAYMENT_FAILED',
          fromStatus: order.status,
          toStatus: order.status,
          actorRole: 'payment_provider',
          orderVersion: nextVersion,
          metadataJson: { provider_event_id: event.id, amount_minor: amountMinor.toString() },
        });

        return {
          kind: 'publish' as const,
          restaurantId: order.restaurantId,
          orderVersion: nextVersion,
          orderStatus: order.status,
          dispatchStatus: order.dispatchStatus,
          paymentStatus: 'FAILED',
          response: {
            received: true as const,
            event_id: event.id,
            order_id: order.id,
            duplicate: false,
            payment_status: 'FAILED',
            order_status: order.status,
          },
        };
      }

      await tx
        .update(paymentEvents)
        .set({ status: 'IGNORED_STATE', processedAt: now })
        .where(eq(paymentEvents.id, eventRowId));

      return {
        kind: 'done' as const,
        response: {
          received: true as const,
          event_id: event.id,
          order_id: order.id,
          duplicate: false,
          payment_status: order.paymentStatus,
          order_status: order.status,
        },
      };
    }),
  );

  if (txResult.kind === 'amount_mismatch') {
    throw Errors.unprocessable(
      'PAYMENT_AMOUNT_MISMATCH',
      'Payment amount does not exactly match the order total',
      {
        expected_minor: txResult.expectedMinor,
        received_minor: txResult.receivedMinor,
      },
    );
  }

  if (txResult.kind === 'publish') {
    const payEvt = {
      type: 'status',
      order_id: txResult.response.order_id,
      restaurant_id: txResult.restaurantId,
      status: txResult.orderStatus,
      payment_status: txResult.paymentStatus,
      dispatch_status: txResult.dispatchStatus,
      version: txResult.orderVersion,
      timestamp: new Date().toISOString(),
    };
    await Promise.all([
      publishJson(RedisChannels.order(txResult.response.order_id), payEvt),
      publishJson(RedisChannels.restaurantOrders(txResult.restaurantId), {
        ...payEvt,
        type: 'order_updated',
      }),
    ]);
  }

  return txResult.response;
}
