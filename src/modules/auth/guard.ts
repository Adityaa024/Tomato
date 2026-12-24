import type { FastifyRequest } from 'fastify';
import { Errors } from '../../infra/errors.js';
import { verifyAccessToken, type AuthClaims, type TokenRole } from './jwt.js';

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

async function verifyAndAttach(
  req: FastifyRequest,
  allowDemoAdmin: boolean,
): Promise<AuthClaims> {
  const token = extractBearerToken(req);
  if (!token) {
    throw Errors.unauthorized('MISSING_TOKEN', 'Authorization: Bearer <token> header is required');
  }
  const claims = await verifyAccessToken(token);
  if (claims.role === 'demo_admin' && !allowDemoAdmin) {
    throw Errors.forbidden(
      'DEMO_READ_ONLY',
      'Read-only demo viewer tokens may only access /api/demo-admin/* and /api/auth/me',
    );
  }
  req.auth = claims;
  return claims;
}

export async function authenticateRequest(req: FastifyRequest): Promise<AuthClaims> {
  return verifyAndAttach(req, false);
}

export function requireRoles(...allowed: TokenRole[]) {
  const set = new Set<TokenRole>(allowed);
  const allowsDemo = set.has('demo_admin');
  return async (req: FastifyRequest): Promise<void> => {
    const claims = req.auth ?? (await verifyAndAttach(req, allowsDemo));
    if (!set.has(claims.role)) {
      throw Errors.forbidden('FORBIDDEN_ROLE', `Role '${claims.role}' is not permitted for this action`, {
        required_roles: allowed,
      });
    }
  };
}
