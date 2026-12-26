import { SignJWT, jwtVerify } from 'jose';
import { randomUUID } from 'node:crypto';
import { getEnv } from '../../config/env.js';
import type { UserRole } from '../../db/schema.js';
import { Errors } from '../../infra/errors.js';

export type TokenRole = UserRole | 'demo_admin';

export interface AuthClaims {
  actorId: string;
  role: TokenRole;
  riderId?: string;
  restaurantIds?: string[];
  demoReadOnly?: boolean;
  exp?: number;
}

let cachedSecretStr: string | null = null;
let cachedSecretBytes: Uint8Array | null = null;

function getSecretKey(): Uint8Array {
  const secret = getEnv().JWT_SECRET;
  if (cachedSecretStr !== secret || !cachedSecretBytes) {
    cachedSecretStr = secret;
    cachedSecretBytes = new TextEncoder().encode(secret);
  }
  return cachedSecretBytes;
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
    ...(claims.demoReadOnly ? { demo_readonly: true } : {}),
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

/**
 * Mints a short-lived (15m), strictly read-only demonstration token using
 * distinct role 'demo_admin' so EVERY existing requireRoles('admin') route
 * rejects it fail-closed with 403 FORBIDDEN_ROLE.
 */
export async function signDemoAdminToken(expiresIn = '15m'): Promise<{
  token: string;
  actorId: string;
  expiresInSeconds: number;
}> {
  const actorId = randomUUID();
  const token = await signAccessToken(
    { actorId, role: 'demo_admin', demoReadOnly: true },
    expiresIn,
  );
  return { token, actorId, expiresInSeconds: 900 };
}

const VALID_ROLES = new Set<TokenRole>(['customer', 'restaurant', 'rider', 'admin', 'demo_admin']);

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
    if (typeof role !== 'string' || !VALID_ROLES.has(role as TokenRole)) {
      throw Errors.unauthorized('INVALID_TOKEN', 'Token role is invalid');
    }

    const riderId = typeof payload.rider_id === 'string' ? payload.rider_id : undefined;
    const restaurantIds = Array.isArray(payload.restaurant_ids)
      ? payload.restaurant_ids.filter((x): x is string => typeof x === 'string')
      : undefined;
    const demoReadOnly = payload.demo_readonly === true || role === 'demo_admin';

    return {
      actorId: sub,
      role: role as TokenRole,
      riderId,
      restaurantIds,
      ...(demoReadOnly ? { demoReadOnly: true } : {}),
      ...(typeof payload.exp === 'number' ? { exp: payload.exp } : {}),
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AppError') throw err;
    throw Errors.unauthorized('INVALID_TOKEN', 'Authentication token is invalid or expired');
  }
}
