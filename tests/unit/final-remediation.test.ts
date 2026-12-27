import { afterEach, describe, expect, it } from 'vitest';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { GeminiProvider, resetGeminiKeyStateForTests } from '../../src/modules/support/llm.js';
import { assertValidTransition } from '../../src/modules/orders/stateMachine.js';

const ORIG_ENV = { ...process.env };

describe('final remediation unit tests', () => {
  afterEach(() => {
    process.env = { ...ORIG_ENV };
    resetEnvCacheForTests();
    resetGeminiKeyStateForTests();
  });

  it('accepts optional GEMINI_API_KEY_BACKUP in env schema', () => {
    process.env.JWT_SECRET = 'test-jwt-secret-that-is-at-least-32-chars-long!!';
    process.env.GEMINI_API_KEY = 'primary-test-placeholder';
    process.env.GEMINI_API_KEY_BACKUP = 'backup-test-placeholder';
    resetEnvCacheForTests();
    const env = loadEnv();
    expect(env.GEMINI_API_KEY_BACKUP).toBe('backup-test-placeholder');
    expect(new GeminiProvider().isConfigured()).toBe(true);
  });

  it('considers GeminiProvider configured when only GEMINI_API_KEY_BACKUP is set', () => {
    process.env.JWT_SECRET = 'test-jwt-secret-that-is-at-least-32-chars-long!!';
    process.env.GEMINI_API_KEY = '';
    process.env.GEMINI_API_KEY_BACKUP = 'backup-only-placeholder';
    resetEnvCacheForTests();
    loadEnv();
    expect(new GeminiProvider().isConfigured()).toBe(true);
  });

  it('enforces exact cancellation policy matrix', () => {
    for (const role of ['customer', 'restaurant', 'admin'] as const) {
      expect(() =>
        assertValidTransition({ from: 'PLACED', to: 'CANCELLED', role, paymentStatus: 'PENDING' }),
      ).not.toThrow();
    }
    for (const from of ['ACCEPTED', 'READY'] as const) {
      expect(() =>
        assertValidTransition({ from, to: 'CANCELLED', role: 'customer', paymentStatus: 'SUCCEEDED' }),
      ).toThrow(/cannot transition/i);
      for (const role of ['restaurant', 'admin'] as const) {
        expect(() =>
          assertValidTransition({ from, to: 'CANCELLED', role, paymentStatus: 'SUCCEEDED' }),
        ).not.toThrow();
      }
    }
    for (const from of ['PICKED_UP', 'DELIVERED'] as const) {
      expect(() =>
        assertValidTransition({ from, to: 'CANCELLED', role: 'admin', paymentStatus: 'SUCCEEDED' }),
      ).toThrow(/Cannot transition order/i);
    }
  });
});
