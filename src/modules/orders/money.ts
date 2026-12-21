import { Errors } from './../../infra/errors.js';

const DECIMAL_RE = /^\d{1,12}(?:\.(\d{1,2}))?$/;

/**
 * Converts a non-negative major currency amount (e.g. 499, 499.5, "499.50")
 * into exact integer minor units (paise/cents) using BigInt — zero IEEE-754 float drift.
 */
export function majorToMinor(input: number | string): bigint {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) {
      throw Errors.unprocessable('INVALID_AMOUNT', 'Amount must be a non-negative finite number');
    }
    // Avoid scientific notation for integers/decimals up to 2 fraction digits.
    const raw = input.toFixed(2);
    const trimmed = raw.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
    if (Math.abs(Number(raw) - input) > 1e-9) {
      throw Errors.unprocessable(
        'INVALID_AMOUNT_PRECISION',
        'Amount supports at most 2 decimal places',
        { amount: input },
      );
    }
    return majorToMinor(trimmed);
  }

  const normalized = input.trim();
  const match = DECIMAL_RE.exec(normalized);
  if (!match) {
    throw Errors.unprocessable(
      'INVALID_AMOUNT',
      'Amount must be a non-negative decimal with at most 2 decimal places',
      { amount: input },
    );
  }
  const [wholePart = '0', fracPart = ''] = normalized.split('.');
  const paddedFrac = fracPart.padEnd(2, '0');
  return BigInt(wholePart) * 100n + BigInt(paddedFrac);
}

/**
 * Formats integer minor units back into an exact major-unit JS number (safe up to 9e13 INR).
 */
export function minorToMajor(minor: bigint | number | string): number {
  const value = typeof minor === 'bigint' ? minor : BigInt(minor);
  const sign = value < 0n ? '-' : '';
  const abs = value < 0n ? -value : value;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return Number(`${sign}${whole}.${frac}`);
}
