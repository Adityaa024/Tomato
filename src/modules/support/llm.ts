import { GoogleGenAI, Type, type Content, type FunctionDeclaration } from '@google/genai';
import { getEnv } from '../../config/env.js';
import type { SupportToolDeclaration } from './tools.js';

export interface LlmToolCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

export interface LlmTurnResult {
  text?: string;
  toolCalls?: LlmToolCall[];
  /** Preserves opaque provider turn metadata (e.g. Gemini 3.x thoughtSignature) for multi-turn tool calls. */
  rawProviderContent?: unknown;
}

export interface LlmMessage {
  role: 'user' | 'model' | 'tool';
  text?: string;
  toolCalls?: LlmToolCall[];
  rawProviderContent?: unknown;
  toolResponses?: Array<{ id?: string; name: string; result: Record<string, unknown> }>;
}

export interface LlmProvider {
  readonly name: string;
  isConfigured(): boolean;
  generate(params: {
    systemInstruction: string;
    messages: LlmMessage[];
    tools: SupportToolDeclaration[];
    signal: AbortSignal;
  }): Promise<LlmTurnResult>;
}

function toGeminiDeclarations(tools: SupportToolDeclaration[]): FunctionDeclaration[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: {
      type: Type.OBJECT,
      properties: Object.fromEntries(
        Object.entries(t.parameters.properties).map(([k, v]) => [
          k,
          { type: Type.STRING, description: v.description },
        ]),
      ),
    },
  }));
}

function toGeminiContents(messages: LlmMessage[]): Content[] {
  return messages.map((m) => {
    if (m.role === 'user') {
      return { role: 'user', parts: [{ text: m.text ?? '' }] };
    }
    if (m.role === 'model') {
      if (m.rawProviderContent && typeof m.rawProviderContent === 'object') {
        return m.rawProviderContent as Content;
      }
      const parts: Content['parts'] = [];
      if (m.text) parts.push({ text: m.text });
      if (m.toolCalls) {
        for (const call of m.toolCalls) {
          parts.push({
            functionCall: {
              ...(call.id ? { id: call.id } : {}),
              name: call.name,
              args: call.args,
            },
          });
        }
      }
      return { role: 'model', parts };
    }
    // Tool responses return under role 'user' with matching call.id
    return {
      role: 'user',
      parts: (m.toolResponses ?? []).map((r) => ({
        functionResponse: {
          ...(r.id ? { id: r.id } : {}),
          name: r.name,
          response: { result: r.result },
        },
      })),
    };
  });
}

type GeminiClientLike = Pick<GoogleGenAI, 'models'>;
type GeminiClientFactory = (apiKey: string) => GeminiClientLike;

const geminiClientCache = new Map<string, GeminiClientLike>();
const geminiKeyCooldownUntil = new Map<string, number>();
const GEMINI_RATE_LIMIT_DEFAULT_COOLDOWN_MS = 15_000;
const GEMINI_RATE_LIMIT_MIN_COOLDOWN_MS = 5_000;
const GEMINI_RATE_LIMIT_MAX_COOLDOWN_MS = 60_000;

let geminiClientFactoryOverride: GeminiClientFactory | null = null;

export function setGeminiClientFactoryForTests(factory: GeminiClientFactory | null): void {
  geminiClientFactoryOverride = factory;
  geminiClientCache.clear();
  geminiKeyCooldownUntil.clear();
}

export function resetGeminiKeyStateForTests(): void {
  geminiKeyCooldownUntil.clear();
  geminiClientCache.clear();
}

export function getGeminiKeyCooldownSnapshotForTests(): Record<string, number> {
  return Object.fromEntries(geminiKeyCooldownUntil.entries());
}

function getGeminiClient(apiKey: string): GeminiClientLike {
  if (geminiClientFactoryOverride) {
    let client = geminiClientCache.get(apiKey);
    if (!client) {
      client = geminiClientFactoryOverride(apiKey);
      geminiClientCache.set(apiKey, client);
    }
    return client;
  }
  let client = geminiClientCache.get(apiKey);
  if (!client) {
    client = new GoogleGenAI({ apiKey });
    geminiClientCache.set(apiKey, client);
  }
  return client;
}

function getConfiguredGeminiKeys(): Array<{ slot: 'primary' | 'backup'; key: string }> {
  const env = getEnv();
  const keys: Array<{ slot: 'primary' | 'backup'; key: string }> = [];
  const primary = env.GEMINI_API_KEY?.trim();
  const backup = env.GEMINI_API_KEY_BACKUP?.trim();
  if (primary) keys.push({ slot: 'primary', key: primary });
  if (backup && backup !== primary) keys.push({ slot: 'backup', key: backup });
  return keys;
}

export class GeminiCooldownError extends Error {
  public readonly status = 429;
  public readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super(`All configured Gemini credentials are cooling down (retry after ${Math.ceil(retryAfterMs / 1000)}s)`);
    this.name = 'GeminiCooldownError';
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfterMs(err: unknown): number {
  if (!err || typeof err !== 'object') return GEMINI_RATE_LIMIT_DEFAULT_COOLDOWN_MS;
  const e = err as {
    retryAfterMs?: number;
    headers?: { get?: (k: string) => string | null } | Record<string, string | undefined>;
    message?: string;
  };
  if (typeof e.retryAfterMs === 'number' && Number.isFinite(e.retryAfterMs) && e.retryAfterMs > 0) {
    return Math.min(GEMINI_RATE_LIMIT_MAX_COOLDOWN_MS, Math.max(GEMINI_RATE_LIMIT_MIN_COOLDOWN_MS, e.retryAfterMs));
  }
  // Check HTTP Retry-After header (seconds)
  let rawRetryAfter: string | null | undefined;
  if (e.headers) {
    if (typeof (e.headers as { get?: unknown }).get === 'function') {
      rawRetryAfter = (e.headers as { get: (k: string) => string | null }).get('retry-after');
    } else {
      const h = e.headers as Record<string, string | undefined>;
      rawRetryAfter = h['retry-after'] ?? h['Retry-After'];
    }
  }
  if (rawRetryAfter) {
    const secs = Number(rawRetryAfter.trim());
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(GEMINI_RATE_LIMIT_MAX_COOLDOWN_MS, Math.max(GEMINI_RATE_LIMIT_MIN_COOLDOWN_MS, secs * 1000));
    }
  }
  // Check Gemini JSON error hint e.g. retryDelay: "23s" or "retry in 23s"
  const msg = String(e.message ?? '');
  const m = msg.match(/retryDelay["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)s/i) ?? msg.match(/retry\s+in\s+(\d+(?:\.\d+)?)s/i);
  if (m) {
    const secs = Number(m[1]);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(GEMINI_RATE_LIMIT_MAX_COOLDOWN_MS, Math.max(GEMINI_RATE_LIMIT_MIN_COOLDOWN_MS, secs * 1000));
    }
  }
  return GEMINI_RATE_LIMIT_DEFAULT_COOLDOWN_MS;
}

function isRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: number; message?: string };
  if (e.status === 429) return true;
  const msg = String(e.message ?? '').toLowerCase();
  return msg.includes('429') || msg.includes('resource_exhausted') || msg.includes('rate limit');
}

function isTransientGeminiError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: number; code?: string | number; message?: string; name?: string };
  if (e.name === 'AbortError') return false;
  if (e.status === 429 || e.status === 503 || e.status === 502 || e.status === 504) return true;
  const msg = String(e.message ?? '').toLowerCase();
  return (
    msg.includes('429') ||
    msg.includes('resource_exhausted') ||
    msg.includes('rate limit') ||
    msg.includes('503') ||
    msg.includes('unavailable') ||
    msg.includes('overloaded') ||
    msg.includes('econnreset')
  );
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class GeminiProvider implements LlmProvider {
  public readonly name = 'gemini';

  isConfigured(): boolean {
    return getConfiguredGeminiKeys().length > 0;
  }

  async generate(params: {
    systemInstruction: string;
    messages: LlmMessage[];
    tools: SupportToolDeclaration[];
    signal: AbortSignal;
  }): Promise<LlmTurnResult> {
    const env = getEnv();
    const configured = getConfiguredGeminiKeys();
    if (configured.length === 0) {
      throw new Error('GEMINI_API_KEY is not configured');
    }

    // Fail fast when ALL configured credentials are in active 429 cooldown —
    // never hammer exhausted provider quotas! Caller falls back to grounded deterministic tools.
    const now = Date.now();
    const ready = configured.filter((k) => (geminiKeyCooldownUntil.get(k.slot) ?? 0) <= now);
    if (ready.length === 0) {
      const soonestUntil = Math.min(...configured.map((k) => geminiKeyCooldownUntil.get(k.slot) ?? now));
      throw new GeminiCooldownError(Math.max(1000, soonestUntil - now));
    }

    let response: Awaited<ReturnType<GoogleGenAI['models']['generateContent']>> | null = null;
    let lastErr: unknown;

    outer: for (let kIdx = 0; kIdx < ready.length; kIdx++) {
      const { slot, key } = ready[kIdx]!;
      const ai = getGeminiClient(key);
      const hasBackupAfter = kIdx < ready.length - 1;
      const maxAttempts = hasBackupAfter ? 1 : 2;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          response = await ai.models.generateContent({
            model: env.GEMINI_MODEL,
            contents: toGeminiContents(params.messages),
            config: {
              systemInstruction: params.systemInstruction,
              temperature: 0.1,
              tools: [{ functionDeclarations: toGeminiDeclarations(params.tools) }],
              abortSignal: params.signal,
            },
          });
          // Clear cooldown on successful call
          geminiKeyCooldownUntil.delete(slot);
          break outer;
        } catch (err) {
          lastErr = err;
          if (isRateLimitError(err)) {
            const cooldownMs = parseRetryAfterMs(err);
            geminiKeyCooldownUntil.set(slot, Date.now() + cooldownMs);
            // Do not immediately retry a 429-exhausted credential on the same slot.
            if (hasBackupAfter) {
              break;
            }
            throw err;
          }
          if (params.signal.aborted || !isTransientGeminiError(err)) {
            throw err;
          }
          if (hasBackupAfter) {
            // Immediately fail over to backup key without sleeping.
            break;
          }
          if (attempt >= maxAttempts) {
            throw err;
          }
          const jitterMs = 350 + Math.floor(Math.random() * 300);
          await sleepAbortable(jitterMs, params.signal);
        }
      }
    }

    if (!response) {
      throw lastErr instanceof Error ? lastErr : new Error('Gemini provider failed');
    }

    const fnCalls = response.functionCalls;
    if (fnCalls && fnCalls.length > 0) {
      return {
        rawProviderContent: response.candidates?.[0]?.content,
        toolCalls: fnCalls.map((fc) => ({
          id: fc.id,
          name: fc.name ?? '',
          args: (fc.args ?? {}) as Record<string, unknown>,
        })),
      };
    }

    return { text: response.text ?? '' };
  }
}

export class OpenAiCompatProvider implements LlmProvider {
  public readonly name = 'openai-compatible';

  isConfigured(): boolean {
    const env = getEnv();
    return Boolean(env.OPENAI_COMPAT_BASE_URL && env.OPENAI_COMPAT_API_KEY && env.OPENAI_COMPAT_MODEL);
  }

  async generate(params: {
    systemInstruction: string;
    messages: LlmMessage[];
    tools: SupportToolDeclaration[];
    signal: AbortSignal;
  }): Promise<LlmTurnResult> {
    const env = getEnv();
    const url = `${env.OPENAI_COMPAT_BASE_URL!.replace(/\/$/, '')}/chat/completions`;

    const msgs: Array<Record<string, unknown>> = [
      { role: 'system', content: params.systemInstruction },
    ];
    for (const m of params.messages) {
      if (m.role === 'user') {
        msgs.push({ role: 'user', content: m.text ?? '' });
      } else if (m.role === 'model') {
        msgs.push({
          role: 'assistant',
          content: m.text ?? null,
          ...(m.toolCalls
            ? {
                tool_calls: m.toolCalls.map((c, idx) => ({
                  id: c.id ?? `call_${idx}`,
                  type: 'function',
                  function: { name: c.name, arguments: JSON.stringify(c.args) },
                })),
              }
            : {}),
        });
      } else {
        for (const r of m.toolResponses ?? []) {
          msgs.push({
            role: 'tool',
            tool_call_id: r.id ?? r.name,
            content: JSON.stringify(r.result),
          });
        }
      }
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${env.OPENAI_COMPAT_API_KEY}`,
      },
      body: JSON.stringify({
        model: env.OPENAI_COMPAT_MODEL,
        temperature: 0.1,
        messages: msgs,
        tools: params.tools.map((t) => ({
          type: 'function',
          function: {
            name: t.name,
            description: t.description,
            parameters: {
              type: 'object',
              properties: Object.fromEntries(
                Object.entries(t.parameters.properties).map(([k, v]) => [
                  k,
                  { type: v.type.toLowerCase(), description: v.description },
                ]),
              ),
            },
          },
        })),
      }),
      signal: params.signal,
    });

    if (!res.ok) {
      throw new Error(`OpenAI-compatible provider returned HTTP ${res.status}`);
    }

    const json = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
        };
      }>;
    };
    const msg = json.choices?.[0]?.message;
    if (msg?.tool_calls && msg.tool_calls.length > 0) {
      return {
        toolCalls: msg.tool_calls.map((tc) => {
          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = JSON.parse(tc.function?.arguments ?? '{}') as Record<string, unknown>;
          } catch {
            parsedArgs = {};
          }
          return {
            id: tc.id,
            name: tc.function?.name ?? '',
            args: parsedArgs,
          };
        }),
      };
    }
    return { text: msg?.content ?? '' };
  }
}

let providerOverride: LlmProvider | null = null;

export function setLlmProviderForTests(provider: LlmProvider | null): void {
  providerOverride = provider;
}

export function getActiveLlmProvider(): LlmProvider | null {
  if (providerOverride) return providerOverride;
  const env = getEnv();
  if (env.LLM_PROVIDER === 'none') return null;
  if (env.LLM_PROVIDER === 'openai-compatible') {
    const p = new OpenAiCompatProvider();
    return p.isConfigured() ? p : null;
  }
  const gemini = new GeminiProvider();
  return gemini.isConfigured() ? gemini : null;
}
