import type { OrderStatus, PaymentStatus, UserRole } from '../../db/schema.js';
import { Errors } from '../../infra/errors.js';

export interface TransitionRule {
  from: OrderStatus;
  to: OrderStatus;
  allowedRoles: readonly UserRole[];
  requiresPaymentSucceeded?: boolean;
}

export const TERMINAL_STATUSES = new Set<OrderStatus>(['DELIVERED', 'CANCELLED']);

export const ALLOWED_TRANSITIONS: readonly TransitionRule[] = [
  { from: 'PLACED', to: 'ACCEPTED', allowedRoles: ['restaurant', 'admin'], requiresPaymentSucceeded: true },
  { from: 'ACCEPTED', to: 'READY', allowedRoles: ['restaurant', 'admin'] },
  { from: 'READY', to: 'PICKED_UP', allowedRoles: ['rider', 'admin'] },
  { from: 'PICKED_UP', to: 'DELIVERED', allowedRoles: ['rider', 'admin'] },
  { from: 'PLACED', to: 'CANCELLED', allowedRoles: ['customer', 'restaurant', 'admin'] },
  { from: 'ACCEPTED', to: 'CANCELLED', allowedRoles: ['restaurant', 'admin'] },
  { from: 'READY', to: 'CANCELLED', allowedRoles: ['restaurant', 'admin'] },
];

export function getAllowedNextStatuses(from: OrderStatus): OrderStatus[] {
  return ALLOWED_TRANSITIONS.filter((r) => r.from === from).map((r) => r.to);
}

export function assertValidTransition(params: {
  from: OrderStatus;
  to: OrderStatus;
  role: UserRole;
  paymentStatus: PaymentStatus;
}): TransitionRule {
  const { from, to, role, paymentStatus } = params;

  const rule = ALLOWED_TRANSITIONS.find((r) => r.from === from && r.to === to);
  if (!rule) {
    // Reject unauthorized roles before disclosing legal next statuses for `from`.
    const roleCanPerformTarget = ALLOWED_TRANSITIONS.some(
      (r) => r.to === to && r.allowedRoles.includes(role),
    );
    if (role !== 'admin' && !roleCanPerformTarget) {
      throw Errors.forbidden(
        'FORBIDDEN_TRANSITION_ROLE',
        `Role '${role}' is not authorized to transition orders to ${to}`,
        { to },
      );
    }
    throw Errors.conflict(
      'INVALID_STATUS_TRANSITION',
      `Cannot transition order from ${from} to ${to}`,
      { from, to, allowed: getAllowedNextStatuses(from) },
    );
  }

  if (!rule.allowedRoles.includes(role)) {
    throw Errors.forbidden(
      'FORBIDDEN_TRANSITION_ROLE',
      `Role '${role}' cannot transition order from ${from} to ${to}`,
      { from, to, allowed_roles: [...rule.allowedRoles] },
    );
  }

  if (rule.requiresPaymentSucceeded && paymentStatus !== 'SUCCEEDED') {
    throw Errors.conflict(
      'PAYMENT_REQUIRED',
      `Order cannot be accepted before payment succeeds (current payment_status: ${paymentStatus})`,
      { payment_status: paymentStatus },
    );
  }

  return rule;
}
