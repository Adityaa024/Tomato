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

  it('returns 403 before 409 when a role is never authorized for the target status', () => {
    const unauthorizedCases = [
      { from: 'PLACED', to: 'ACCEPTED', role: 'customer' },
      { from: 'PLACED', to: 'READY', role: 'customer' },
      { from: 'PLACED', to: 'PICKED_UP', role: 'customer' },
      { from: 'PLACED', to: 'DELIVERED', role: 'customer' },
      { from: 'READY', to: 'ACCEPTED', role: 'customer' },
      { from: 'PLACED', to: 'PICKED_UP', role: 'restaurant' },
      { from: 'PLACED', to: 'DELIVERED', role: 'restaurant' },
      { from: 'PICKED_UP', to: 'ACCEPTED', role: 'rider' },
      { from: 'PICKED_UP', to: 'READY', role: 'rider' },
    ] as const;

    for (const tc of unauthorizedCases) {
      try {
        assertValidTransition({ ...tc, paymentStatus: 'PENDING' });
        expect.unreachable(`Expected 403 for ${tc.role} ${tc.from} -> ${tc.to}`);
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        const appErr = err as AppError;
        expect(appErr.statusCode).toBe(403);
        expect(appErr.code).toBe('FORBIDDEN_TRANSITION_ROLE');
        expect(appErr.details).not.toHaveProperty('allowed');
        expect(appErr.details).not.toHaveProperty('payment_status');
      }
    }

    // Authorized roles attempting illegal transitions still receive 409 INVALID_STATUS_TRANSITION
    for (const tc of [
      { from: 'PLACED', to: 'READY', role: 'restaurant' },
      { from: 'READY', to: 'DELIVERED', role: 'rider' },
      { from: 'DELIVERED', to: 'READY', role: 'admin' },
    ] as const) {
      try {
        assertValidTransition({ ...tc, paymentStatus: 'SUCCEEDED' });
        expect.unreachable(`Expected 409 for ${tc.role} ${tc.from} -> ${tc.to}`);
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(409);
        expect((err as AppError).code).toBe('INVALID_STATUS_TRANSITION');
      }
    }
  });

  it('reports empty allowed transitions for terminal states', () => {
    expect(getAllowedNextStatuses('DELIVERED')).toEqual([]);
    expect(getAllowedNextStatuses('CANCELLED')).toEqual([]);
  });
});
