import 'dotenv/config';
import { signWebhookPayload } from '../src/modules/payments/signature.js';

/**
 * Server-side mock payment sender CLI.
 * Signs exact raw JSON bytes with HMAC-SHA256 and posts to POST /api/payments/webhook.
 *
 * Usage:
 *   pnpm exec tsx scripts/mock-pay.ts <order_id> <amount> [event_id] [base_url]
 */
async function main() {
  const [, , orderId, amountArg, eventIdArg, baseUrlArg] = process.argv;
  if (!orderId || !amountArg) {
    console.error('Usage: tsx scripts/mock-pay.ts <order_id> <amount> [event_id] [base_url]');
    process.exit(1);
  }

  const secret = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
  const baseUrl = (baseUrlArg ?? `http://127.0.0.1:${process.env.PORT ?? 3000}`).replace(/\/$/, '');
  const eventId = eventIdArg ?? `evt_mock_${Date.now()}`;
  const amount = Number(amountArg);

  const rawBody = JSON.stringify({
    id: eventId,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  });

  const { header } = signWebhookPayload(secret, rawBody);

  const res = await fetch(`${baseUrl}/api/payments/webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-signature': header,
    },
    body: rawBody,
  });

  const text = await res.text();
  console.log(`HTTP ${res.status}: ${text}`);
  if (!res.ok) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
