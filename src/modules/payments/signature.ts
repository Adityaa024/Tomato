import { createHmac, timingSafeEqual } from 'node:crypto';
import { Errors } from '../../infra/errors.js';

const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const DIGITS_RE = /^\d{1,16}$/;

export interface ParsedSignatureHeader {
  timestamp: number;
  timestampRaw: string;
  v1Hex: string;
}

/**
 * Strictly parses `X-Signature: t=<unix seconds>,v1=<64-char hex HMAC-SHA256>`.
 * Rejects duplicate fields, non-integer timestamps, and malformed/truncated hex digests.
 */
export function parseSignatureHeader(header: string | undefined): ParsedSignatureHeader {
  if (!header || header.trim().length === 0) {
    throw Errors.unauthorized('MISSING_WEBHOOK_SIGNATURE', 'X-Signature header is required');
  }

  let timestampRaw: string | undefined;
  let v1Hex: string | undefined;

  for (const part of header.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) {
      throw Errors.unauthorized('INVALID_WEBHOOK_SIGNATURE', 'Malformed X-Signature header format');
    }
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();

    if (key === 't') {
      if (timestampRaw !== undefined) {
        throw Errors.unauthorized('INVALID_WEBHOOK_SIGNATURE', 'Duplicate timestamp in X-Signature');
      }
      timestampRaw = val;
    } else if (key === 'v1') {
      if (v1Hex !== undefined) {
        throw Errors.unauthorized('INVALID_WEBHOOK_SIGNATURE', 'Duplicate v1 signature in X-Signature');
      }
      v1Hex = val;
    }
  }

  if (!timestampRaw || !DIGITS_RE.test(timestampRaw)) {
    throw Errors.unauthorized('INVALID_WEBHOOK_SIGNATURE', 'X-Signature timestamp must be a Unix epoch integer');
  }
  if (!v1Hex || !HEX_SHA256_RE.test(v1Hex)) {
    throw Errors.unauthorized('INVALID_WEBHOOK_SIGNATURE', 'X-Signature v1 must be a 64-character hex SHA-256 digest');
  }

  return {
    timestamp: Number(timestampRaw),
    timestampRaw,
    v1Hex: v1Hex.toLowerCase(),
  };
}

/**
 * Computes hex HMAC-SHA256(secret, "<t>.<rawBodyBytes>").
 */
export function computeWebhookHmacHex(
  secret: string,
  timestampRaw: string,
  rawBody: Buffer,
): string {
  const signedPayload = Buffer.concat([Buffer.from(`${timestampRaw}.`, 'ascii'), rawBody]);
  return createHmac('sha256', secret).update(signedPayload).digest('hex');
}

/**
 * Generates an X-Signature header for mock payment senders and automated tests.
 */
export function signWebhookPayload(
  secret: string,
  rawBody: string | Buffer,
  timestampSeconds?: number,
): { header: string; timestamp: number; rawBodyBuffer: Buffer } {
  const ts = timestampSeconds ?? Math.floor(Date.now() / 1000);
  const rawBodyBuffer = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  const v1 = computeWebhookHmacHex(secret, String(ts), rawBodyBuffer);
  return {
    header: `t=${ts},v1=${v1}`,
    timestamp: ts,
    rawBodyBuffer,
  };
}

/**
 * Verifies exact raw request bytes, replay-window timestamp tolerance,
 * and constant-time HMAC-SHA256 equality.
 */
export function verifyWebhookSignature(params: {
  header: string | undefined;
  rawBody: Buffer;
  secret: string;
  toleranceSeconds: number;
  nowEpochSeconds?: number;
}): ParsedSignatureHeader {
  const parsed = parseSignatureHeader(params.header);
  const nowSec = params.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
  const skew = Math.abs(nowSec - parsed.timestamp);

  if (!Number.isSafeInteger(parsed.timestamp) || skew > params.toleranceSeconds) {
    throw Errors.unauthorized(
      'WEBHOOK_TIMESTAMP_EXPIRED',
      'Webhook timestamp is outside the allowed replay tolerance window',
      { tolerance_seconds: params.toleranceSeconds, skew_seconds: skew },
    );
  }

  const expectedHex = computeWebhookHmacHex(params.secret, parsed.timestampRaw, params.rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = Buffer.from(parsed.v1Hex, 'hex');

  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
    throw Errors.unauthorized('INVALID_WEBHOOK_SIGNATURE', 'Webhook HMAC signature verification failed');
  }

  return parsed;
}
