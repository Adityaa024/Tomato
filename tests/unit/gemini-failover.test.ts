import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import {
  GeminiCooldownError,
  GeminiProvider,
  getGeminiKeyCooldownSnapshotForTests,
  resetGeminiKeyStateForTests,
  setGeminiClientFactoryForTests,
} from '../../src/modules/support/llm.js';

const ORIG_ENV = { ...process.env };

function makeOkResponse(text: string) {
  return {
    text,
    functionCalls: undefined,
    candidates: [{ content: { role: 'model', parts: [{ text }] } }],
  };
}

function make429(retryAfterSec?: number, retryDelayHint?: string) {
  const err = new Error(
    retryDelayHint
      ? `RESOURCE_EXHAUSTED: quota exceeded, retryDelay: "${retryDelayHint}"`
      : '429 RESOURCE_EXHAUSTED: rate limit exceeded',
  ) as Error & { status: number; headers?: Record<string, string> };
  err.status = 429;
  if (retryAfterSec !== undefined) {
    err.headers = { 'retry-after': String(retryAfterSec) };
  }
  return err;
}

describe('GeminiProvider primary/backup failover, Retry-After cooldown & recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T14:00:00Z'));
    process.env.JWT_SECRET = 'test-jwt-secret-that-is-at-least-32-chars-long!!';
    process.env.GEMINI_API_KEY = 'key-primary-mock';
    process.env.GEMINI_API_KEY_BACKUP = 'key-backup-mock';
    resetEnvCacheForTests();
    loadEnv();
    resetGeminiKeyStateForTests();
  });

  afterEach(() => {
    setGeminiClientFactoryForTests(null);
    resetGeminiKeyStateForTests();
    process.env = { ...ORIG_ENV };
    resetEnvCacheForTests();
    vi.useRealTimers();
  });

  const baseParams = () => ({
    systemInstruction: 'sys',
    messages: [{ role: 'user' as const, text: 'Where is my order?' }],
    tools: [],
    signal: new AbortController().signal,
  });

  it('uses primary when healthy and does not call backup', async () => {
    const calls: string[] = [];
    setGeminiClientFactoryForTests((key) => ({
      models: {
        generateContent: async () => {
          calls.push(key);
          return makeOkResponse('from-primary') as never;
        },
      },
    } as never));

    const res = await new GeminiProvider().generate(baseParams());
    expect(res.text).toBe('from-primary');
    expect(calls).toEqual(['key-primary-mock']);
  });

  it('fails over immediately to backup on primary 429 and skips cooling primary on next request', async () => {
    const calls: string[] = [];
    setGeminiClientFactoryForTests((key) => ({
      models: {
        generateContent: async () => {
          calls.push(key);
          if (key === 'key-primary-mock') throw make429(20);
          return makeOkResponse('from-backup') as never;
        },
      },
    } as never));

    const provider = new GeminiProvider();
    const r1 = await provider.generate(baseParams());
    expect(r1.text).toBe('from-backup');
    expect(calls).toEqual(['key-primary-mock', 'key-backup-mock']);

    // Primary should now be in cooldown for 20s (Retry-After)
    const snap = getGeminiKeyCooldownSnapshotForTests();
    expect(snap.primary).toBeGreaterThanOrEqual(Date.now() + 19_000);
    expect(snap.backup).toBeUndefined();

    // Next call must skip primary entirely!
    calls.length = 0;
    const r2 = await provider.generate(baseParams());
    expect(r2.text).toBe('from-backup');
    expect(calls).toEqual(['key-backup-mock']);
  });

  it('fails fast with GeminiCooldownError (zero upstream calls) when ALL keys are cooling down, then recovers', async () => {
    const calls: string[] = [];
    let recoverPrimary = false;
    setGeminiClientFactoryForTests((key) => ({
      models: {
        generateContent: async () => {
          calls.push(key);
          if (key === 'key-primary-mock' && recoverPrimary) {
            return makeOkResponse('recovered-primary') as never;
          }
          throw make429(undefined, '12s');
        },
      },
    } as never));

    const provider = new GeminiProvider();

    // First call hits primary (429 -> 12s cooldown) then backup (429 -> 12s cooldown)
    await expect(provider.generate(baseParams())).rejects.toThrow(/429|RESOURCE_EXHAUSTED/i);
    expect(calls).toEqual(['key-primary-mock', 'key-backup-mock']);

    // Immediate subsequent call MUST NOT touch either exhausted key!
    calls.length = 0;
    await expect(provider.generate(baseParams())).rejects.toBeInstanceOf(GeminiCooldownError);
    expect(calls).toEqual([]);

    // Advance clock past the 12s retryDelay cooldown -> automatic recovery!
    recoverPrimary = true;
    vi.advanceTimersByTime(12_500);
    const recovered = await provider.generate(baseParams());
    expect(recovered.text).toBe('recovered-primary');
    expect(calls).toEqual(['key-primary-mock']);
    expect(getGeminiKeyCooldownSnapshotForTests().primary).toBeUndefined();
  });

  it('does not fail over on non-transient 400 errors', async () => {
    const calls: string[] = [];
    setGeminiClientFactoryForTests((key) => ({
      models: {
        generateContent: async () => {
          calls.push(key);
          const err = new Error('Invalid argument') as Error & { status: number };
          err.status = 400;
          throw err;
        },
      },
    } as never));

    await expect(new GeminiProvider().generate(baseParams())).rejects.toThrow(/Invalid argument/);
    expect(calls).toEqual(['key-primary-mock']);
  });
});
