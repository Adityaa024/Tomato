import { SignJWT, jwtVerify } from 'jose';
import { randomUUID } from 'node:crypto';
import { getEnv } from '../../config/env.js';
import type { UserRole } from '../../db/schema.js';
import { Errors } from '../../infra/errors.js';

export interface AuthClaims {
  actorId: string;
  role: UserRole;
  riderId?: string;
  restaurantIds?: string[];
  exp?: number;
}

function getSecretKey(): Uint8Array {
  return new TextEncoder().encode(getEnv().JWT_SECRET);
}

export async function signAccessToken(
  claims: AuthClaims,
  expiresInOverride?: string,
): Promise<string> {
  const env = getEnv();
  const payload: Record<string, unknown> = {
    role: claims.role,
    ...(claims.riderId ? { rider_id: claims.riderId } : {}),
    ...(claims.restaurantIds ? { restaurant_ids: claims.restaurantIds } : {}),
  };

  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(claims.actorId)
    .setIssuer(env.JWT_ISSUER)
    .setAudience(env.JWT_AUDIENCE)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(expiresInOverride ?? env.JWT_EXPIRES_IN)
    .sign(getSecretKey());
}

const VALID_ROLES = new Set<UserRole>(['customer', 'restaurant', 'rider', 'admin']);

export async function verifyAccessToken(token: string): Promise<AuthClaims> {
  const env = getEnv();
  try {
    const { payload } = await jwtVerify(token, getSecretKey(), {
      algorithms: ['HS256'],
      issuer: env.JWT_ISSUER,
      audience: env.JWT_AUDIENCE,
    });

    const sub = payload.sub;
    const role = payload.role;
    if (typeof sub !== 'string' || sub.length === 0) {
      throw Errors.unauthorized('INVALID_TOKEN', 'Token subject is missing');
    }
    if (typeof role !== 'string' || !VALID_ROLES.has(role as UserRole)) {
      throw Errors.unauthorized('INVALID_TOKEN', 'Token role is invalid');
    }

    const riderId = typeof payload.rider_id === 'string' ? payload.rider_id : undefined;
    const restaurantIds = Array.isArray(payload.restaurant_ids)
      ? payload.restaurant_ids.filter((x): x is string => typeof x === 'string')
      : undefined;

    return {
      actorId: sub,
      role: role as UserRole,
      riderId,
      restaurantIds,
      ...(typeof payload.exp === 'number' ? { exp: payload.exp } : {}),
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AppError') throw err;
    throw Errors.unauthorized('INVALID_TOKEN', 'Authentication token is invalid or expired');
  }
}
