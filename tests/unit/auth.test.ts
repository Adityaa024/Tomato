import { SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { signAccessToken, verifyAccessToken } from '../../src/modules/auth/jwt.js';
import { hashPassword, verifyPassword } from '../../src/modules/auth/password.js';

const TEST_SECRET = 'unit-test-secret-must-be-at-least-32-bytes-long-12345';

describe('JWT & password security', () => {
  beforeAll(() => {
    resetEnvCacheForTests();
    process.env.JWT_SECRET = TEST_SECRET;
    process.env.JWT_ISSUER = 'tomato-live';
    process.env.JWT_AUDIENCE = 'tomato-live-api';
    loadEnv();
  });

  it('signs and verifies valid tokens for all 4 roles', async () => {
    for (const role of ['customer', 'restaurant', 'rider', 'admin'] as const) {
      const token = await signAccessToken({
        actorId: `00000000-0000-4000-8000-000000000001`,
        role,
        ...(role === 'rider' ? { riderId: '00000000-0000-4000-8000-000000000002' } : {}),
        ...(role === 'restaurant'
          ? { restaurantIds: ['00000000-0000-4000-8000-000000000003'] }
          : {}),
      });
      const claims = await verifyAccessToken(token);
      expect(claims.role).toBe(role);
      expect(claims.actorId).toBe('00000000-0000-4000-8000-000000000001');
    }
  });

  it('rejects tampered signature', async () => {
    const token = await signAccessToken({ actorId: 'abc', role: 'customer' });
    const parts = token.split('.');
    const tampered = `${parts[0]}.${parts[1]}.${parts[2]!.slice(0, -2)}AA`;
    await expect(verifyAccessToken(tampered)).rejects.toThrow();
  });

  it('rejects expired tokens', async () => {
    const expired = await new SignJWT({ role: 'customer' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('user-1')
      .setIssuer('tomato-live')
      .setAudience('tomato-live-api')
      .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 10)
      .sign(new TextEncoder().encode(TEST_SECRET));
    await expect(verifyAccessToken(expired)).rejects.toThrow();
  });

  it('rejects invalid role and wrong issuer', async () => {
    const badRole = await new SignJWT({ role: 'superadmin' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('user-1')
      .setIssuer('tomato-live')
      .setAudience('tomato-live-api')
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(TEST_SECRET));
    await expect(verifyAccessToken(badRole)).rejects.toThrow();

    const badIss = await new SignJWT({ role: 'customer' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('user-1')
      .setIssuer('other-issuer')
      .setAudience('tomato-live-api')
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(TEST_SECRET));
    await expect(verifyAccessToken(badIss)).rejects.toThrow();
  });

  it('hashes and verifies passwords with scrypt safely', () => {
    const hash = hashPassword('Str0ng!Pass#2026');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(verifyPassword('Str0ng!Pass#2026', hash)).toBe(true);
    expect(verifyPassword('wrong-password', hash)).toBe(false);
    expect(verifyPassword('Str0ng!Pass#2026', 'malformed-hash')).toBe(false);
  });
});
