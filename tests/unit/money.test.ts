import { describe, expect, it } from 'vitest';
import { majorToMinor, minorToMajor } from '../../src/modules/orders/money.js';

describe('money arithmetic (exact minor units)', () => {
  it('converts integer and decimal major values exactly', () => {
    expect(majorToMinor(499)).toBe(49900n);
    expect(majorToMinor(499.5)).toBe(49950n);
    expect(majorToMinor(499.99)).toBe(49999n);
    expect(majorToMinor('499.10')).toBe(49910n);
    expect(majorToMinor('0.01')).toBe(1n);
    expect(majorToMinor(0)).toBe(0n);
  });

  it('avoids IEEE-754 floating point drift on classic traps', () => {
    expect(majorToMinor(0.1) + majorToMinor(0.2)).toBe(30n);
    expect(minorToMajor(majorToMinor(19.99) * 3n)).toBe(59.97);
    expect(() => majorToMinor(1.005)).toThrow();
  });

  it('rejects negative values, NaN, Infinity, and >2 decimal precision', () => {
    expect(() => majorToMinor(-1)).toThrow();
    expect(() => majorToMinor(Number.NaN)).toThrow();
    expect(() => majorToMinor(Number.POSITIVE_INFINITY)).toThrow();
    expect(() => majorToMinor('12.345')).toThrow();
    expect(() => majorToMinor(12.345)).toThrow();
    expect(() => majorToMinor('abc')).toThrow();
  });

  it('round-trips minorToMajor accurately', () => {
    expect(minorToMajor(49900n)).toBe(499);
    expect(minorToMajor(49950n)).toBe(499.5);
    expect(minorToMajor(1n)).toBe(0.01);
    expect(minorToMajor(0n)).toBe(0);
  });
});
