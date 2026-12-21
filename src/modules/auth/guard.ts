import type { FastifyRequest } from 'fastify';
import type { UserRole } from '../../db/schema.js';
import { Errors } from '../../infra/errors.js';
import { verifyAccessToken, type AuthClaims } from './jwt.js';

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthClaims;
  }
}

export function extractBearerToken(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const parts = header.split(' ');
  if (parts.length !== 2 || parts[0]?.toLowerCase() !== 'bearer' || !parts[1]) {
    return null;
  }
  return parts[1];
}

export async function authenticateRequest(req: FastifyRequest): Promise<AuthClaims> {
  const token = extractBearerToken(req);
  if (!token) {
    throw Errors.unauthorized('MISSING_TOKEN', 'Authorization: Bearer <token> header is required');
  }
  const claims = await verifyAccessToken(token);
  req.auth = claims;
  return claims;
}

export function requireRoles(...allowed: UserRole[]) {
  const set = new Set<UserRole>(allowed);
  return async (req: FastifyRequest): Promise<void> => {
    const claims = req.auth ?? (await authenticateRequest(req));
    if (!set.has(claims.role)) {
      throw Errors.forbidden('FORBIDDEN_ROLE', `Role '${claims.role}' is not permitted for this action`, {
        required_roles: allowed,
      });
    }
  };
}
