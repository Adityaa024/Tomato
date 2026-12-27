import { z } from 'zod/v4';

const booleanString = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const csvNumbers = (fallback: number[]) =>
  z
    .string()
    .optional()
    .transform((raw) => {
      if (!raw || raw.trim() === '') return fallback;
      const parsed = raw
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n > 0);
      return parsed.length > 0 ? parsed : fallback;
    });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  RUN_WORKER_IN_API: booleanString.default(false),
  CHECK_WORKER_HEALTH: booleanString.default(false),

  DATABASE_URL: z.string().url().default('postgres://tomato:tomato@localhost:5432/tomato_live'),
  DATABASE_DIRECT_URL: z.string().url().optional(),
  PG_POOL_MAX: z.coerce.number().int().min(2).max(200).default(20),
  PG_BOSS_USE_LISTEN_NOTIFY: booleanString.default(true),

  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),

  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters long'),
  JWT_ISSUER: z.string().min(1).default('tomato-live'),
  JWT_AUDIENCE: z.string().min(1).default('tomato-live-api'),
  JWT_EXPIRES_IN: z.string().min(1).default('24h'),

  ENABLE_EVAL_HOOKS: booleanString.default(false),
  PAYMENT_WEBHOOK_SECRET: z.string().min(8).default('whsec_aiopen_r2_test'),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(10).max(3600).default(300),

  OFFER_TTL_SECONDS: z.coerce.number().int().min(1).max(300).default(30),
  RIDER_OFFLINE_SECONDS: z.coerce.number().int().min(5).max(600).default(60),
  REQUIRE_FRESH_ON_ACCEPT: booleanString.default(true),
  DISPATCH_RADII_KM: csvNumbers([2, 4, 7, 10]),
  MAX_DELIVERY_DISTANCE_KM: z.coerce.number().min(1).max(500).default(50),
  DEFAULT_SERVICE_RADIUS_KM: z.coerce.number().min(1).max(50).default(8),
  DEFAULT_DELIVERY_FEE_MINOR: z.coerce.number().int().min(0).max(50000).default(3000),
  DISPATCH_BACKOFF_SECONDS: csvNumbers([5, 10, 20, 30]),
  RECONCILER_INTERVAL_SECONDS: z.coerce.number().int().min(2).max(300).default(15),
  WORKER_DISPATCH_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  WORKER_DISPATCH_BATCH_SIZE: z.coerce.number().int().min(1).max(50).default(1),
  WORKER_EXPIRE_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  WORKER_WAKE_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(1),
  DEFAULT_PREP_SLA_SECONDS: z.coerce.number().int().min(60).max(7200).default(900),

  ETA_ROAD_FACTOR: z.coerce.number().min(1).max(3).default(1.25),
  ETA_SPEED_KMH: z.coerce.number().min(5).max(80).default(20),
  ETA_PICKUP_BUFFER_SECONDS: z.coerce.number().int().min(0).max(1800).default(180),
  ETA_DROPOFF_BUFFER_SECONDS: z.coerce.number().int().min(0).max(1800).default(60),

  LLM_PROVIDER: z.enum(['gemini', 'openai-compatible', 'none']).default('gemini'),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_API_KEY_BACKUP: z.string().optional(),
  GEMINI_MODEL: z.string().min(1).default('gemini-3.5-flash-lite'),
  OPENAI_COMPAT_BASE_URL: z.string().optional(),
  OPENAI_COMPAT_API_KEY: z.string().optional(),
  OPENAI_COMPAT_MODEL: z.string().optional(),
  AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(12000),
  AI_MAX_TOOL_ITERATIONS: z.coerce.number().int().min(1).max(8).default(4),

  ENABLE_RATE_LIMIT: booleanString.default(true),
  ENABLE_SURGE: booleanString.default(true),
  ENABLE_BATCHING: booleanString.default(true),
  ENABLE_DEMAND_HEATMAP: booleanString.default(true),
  ENABLE_AUTO_RECOVERY: booleanString.default(true),
  ENABLE_PROACTIVE_INCIDENTS: booleanString.default(true),
  INCIDENT_READY_WAIT_SECONDS: z.coerce.number().int().min(30).max(1800).default(120),
  INCIDENT_STATIONARY_SECONDS: z.coerce.number().int().min(60).max(1800).default(180),
  INCIDENT_REPEATED_EXPIRY_COUNT: z.coerce.number().int().min(1).max(10).default(2),
  DEMAND_WINDOW_MINUTES: z.coerce.number().int().min(5).max(120).default(30),
  DEMAND_CACHE_SECONDS: z.coerce.number().int().min(5).max(60).default(10),
  GPS_STALE_SECONDS: z.coerce.number().int().min(5).max(300).default(30),
  BATCH_MAX_PICKUP_KM: z.coerce.number().min(0.1).max(5).default(0.5),
  BATCH_MAX_DETOUR_RATIO: z.coerce.number().min(1).max(2.5).default(1.35),
  BATCH_MAX_EXTRA_DELAY_SECONDS: z.coerce.number().int().min(60).max(1800).default(600),

  CORS_ORIGINS: z.string().default('*'),
  DEFAULT_CURRENCY: z.string().length(3).default('INR'),
  METRICS_TOKEN: z.string().optional(),
  METRICS_PUBLIC: booleanString.default(false),
  GIT_SHA: z.string().max(64).optional(),

  EVIDENCE_STORAGE_DIR: z.string().min(1).default('data/evidence'),
  EVIDENCE_MAX_BYTES: z.coerce.number().int().min(10240).max(10_485_760).default(5_242_880),
  REFUND_AUTO_APPROVE_MAX_MINOR: z.coerce.number().int().min(0).max(500_000).default(40_000),
  REFUND_COMPLAINT_WINDOW_HOURS: z.coerce.number().int().min(1).max(720).default(48),
});

export type AppEnv = z.infer<typeof envSchema> & {
  readonly effectiveDirectDatabaseUrl: string;
};

let cachedEnv: AppEnv | null = null;

export function loadEnv(overrides?: Partial<Record<string, string | undefined>>): AppEnv {
  const source = overrides ? { ...process.env, ...overrides } : process.env;
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const formatted = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${formatted}`);
  }
  const env: AppEnv = {
    ...parsed.data,
    effectiveDirectDatabaseUrl: parsed.data.DATABASE_DIRECT_URL ?? parsed.data.DATABASE_URL,
  };
  if (!overrides) {
    cachedEnv = env;
  }
  return env;
}

export function getEnv(): AppEnv {
  return cachedEnv ?? loadEnv();
}

export function resetEnvCacheForTests(): void {
  cachedEnv = null;
}
