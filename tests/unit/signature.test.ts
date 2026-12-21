import { describe, expect, it } from 'vitest';
import {
  parseSignatureHeader,
  signWebhookPayload,
  verifyWebhookSignature,
} from '../../src/modules/payments/signature.js';

const SECRET = 'whsec_aiopen_r2_test';

describe('payment webhook HMAC signature verification', () => {
  it('signs and verifies exact raw bytes within tolerance window', () => {
    const raw = '{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"o1","amount":499}}';
    const ts = 1_700_000_000;
    const { header, rawBodyBuffer } = signWebhookPayload(SECRET, raw, ts);

    const parsed = verifyWebhookSignature({
      header,
      rawBody: rawBodyBuffer,
      secret: SECRET,
      toleranceSeconds: 300,
      nowEpochSeconds: ts + 30,
    });
    expect(parsed.timestamp).toBe(ts);
  });

  it('rejects whitespace modification of raw JSON body', () => {
    const compact = '{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"o1","amount":499}}';
    const spaced = '{ "id": "evt_1", "type": "payment.succeeded", "data": { "order_id": "o1", "amount": 499 } }';
    const ts = 1_700_000_000;
    const { header } = signWebhookPayload(SECRET, compact, ts);

    expect(() =>
      verifyWebhookSignature({
        header,
        rawBody: Buffer.from(spaced, 'utf8'),
        secret: SECRET,
        toleranceSeconds: 300,
        nowEpochSeconds: ts,
      }),
    ).toThrow(/signature/i);
  });

  it('rejects wrong secret, stale timestamp, and excessively future timestamp', () => {
    const raw = Buffer.from('{"a":1}', 'utf8');
    const ts = 1_700_000_000;
    const { header } = signWebhookPayload(SECRET, raw, ts);

    expect(() =>
      verifyWebhookSignature({
        header,
        rawBody: raw,
        secret: 'wrong_secret',
        toleranceSeconds: 300,
        nowEpochSeconds: ts,
      }),
    ).toThrow(/signature/i);

    expect(() =>
      verifyWebhookSignature({
        header,
        rawBody: raw,
        secret: SECRET,
        toleranceSeconds: 300,
        nowEpochSeconds: ts + 301,
      }),
    ).toThrow(/tolerance|expired/i);

    expect(() =>
      verifyWebhookSignature({
        header,
        rawBody: raw,
        secret: SECRET,
        toleranceSeconds: 300,
        nowEpochSeconds: ts - 301,
      }),
    ).toThrow(/tolerance|expired/i);
  });

  it('strictly rejects missing, duplicate, non-hex, and truncated v1 digests', () => {
    expect(() => parseSignatureHeader(undefined)).toThrow();
    expect(() => parseSignatureHeader('')).toThrow();
    expect(() => parseSignatureHeader('t=123,v1=abcd')).toThrow();
    expect(() => parseSignatureHeader(`t=123,v1=${'a'.repeat(63)}z`)).toThrow();
    expect(() => parseSignatureHeader(`t=abc,v1=${'a'.repeat(64)}`)).toThrow();
    expect(() => parseSignatureHeader(`t=1,t=2,v1=${'a'.repeat(64)}`)).toThrow();
    expect(() =>
      parseSignatureHeader(`t=1,v1=${'a'.repeat(64)},v1=${'b'.repeat(64)}`),
    ).toThrow();
  });
});
