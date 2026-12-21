import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/infra/errors.js';
import {
  assertValidTransition,
  getAllowedNextStatuses,
} from '../../src/modules/orders/stateMachine.js';

describe('order state machine', () => {
  it('allows legal lifecycle transitions with correct roles and payment', () => {
    expect(() =>
      assertValidTransition({
        from: 'PLACED',
        to: 'ACCEPTED',
        role: 'restaurant',
        paymentStatus: 'SUCCEEDED',
      }),
    ).not.toThrow();

    expect(() =>
      assertValidTransition({
        from: 'ACCEPTED',
        to: 'READY',
        role: 'restaurant',
        paymentStatus: 'SUCCEEDED',
      }),
    ).not.toThrow();

    expect(() =>
      assertValidTransition({
        from: 'READY',
        to: 'PICKED_UP',
        role: 'rider',
        paymentStatus: 'SUCCEEDED',
      }),
    ).not.toThrow();

    expect(() =>
      assertValidTransition({
        from: 'PICKED_UP',
        to: 'DELIVERED',
        role: 'rider',
        paymentStatus: 'SUCCEEDED',
      }),
    ).not.toThrow();
  });

  it('blocks restaurant acceptance before payment succeeds', () => {
    for (const status of ['PENDING', 'FAILED', 'REFUND_PENDING', 'REFUNDED'] as const) {
      try {
        assertValidTransition({
          from: 'PLACED',
          to: 'ACCEPTED',
          role: 'restaurant',
          paymentStatus: status,
        });
        expect.unreachable(`Should have rejected paymentStatus=${status}`);
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(409);
        expect((err as AppError).code).toBe('PAYMENT_REQUIRED');
      }
    }
  });

  it('rejects skipped and backward transitions', () => {
    const illegalPairs = [
      ['PLACED', 'READY'],
      ['PLACED', 'PICKED_UP'],
      ['PLACED', 'DELIVERED'],
      ['ACCEPTED', 'DELIVERED'],
      ['READY', 'ACCEPTED'],
      ['PICKED_UP', 'READY'],
      ['DELIVERED', 'READY'],
      ['DELIVERED', 'CANCELLED'],
      ['CANCELLED', 'PLACED'],
      ['CANCELLED', 'ACCEPTED'],
    ] as const;

    for (const [from, to] of illegalPairs) {
      try {
        assertValidTransition({ from, to, role: 'admin', paymentStatus: 'SUCCEEDED' });
        expect.unreachable(`Expected ${from} -> ${to} to fail`);
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(409);
        expect((err as AppError).code).toBe('INVALID_STATUS_TRANSITION');
      }
    }
  });

  it('enforces cancellation rules per role and state', () => {
    expect(() =>
      assertValidTransition({ from: 'PLACED', to: 'CANCELLED', role: 'customer', paymentStatus: 'PENDING' }),
    ).not.toThrow();

    expect(() =>
      assertValidTransition({ from: 'ACCEPTED', to: 'CANCELLED', role: 'restaurant', paymentStatus: 'SUCCEEDED' }),
    ).not.toThrow();

    expect(() =>
      assertValidTransition({ from: 'READY', to: 'CANCELLED', role: 'admin', paymentStatus: 'SUCCEEDED' }),
    ).not.toThrow();

    // Customer cannot cancel after ACCEPTED
    expect(() =>
      assertValidTransition({ from: 'ACCEPTED', to: 'CANCELLED', role: 'customer', paymentStatus: 'SUCCEEDED' }),
    ).toThrowError(/Role 'customer'/);

    // Nobody can cancel after PICKED_UP
    expect(() =>
      assertValidTransition({ from: 'PICKED_UP', to: 'CANCELLED', role: 'admin', paymentStatus: 'SUCCEEDED' }),
    ).toThrowError(/Cannot transition/);
  });

  it('reports empty allowed transitions for terminal states', () => {
    expect(getAllowedNextStatuses('DELIVERED')).toEqual([]);
    expect(getAllowedNextStatuses('CANCELLED')).toEqual([]);
  });
});
