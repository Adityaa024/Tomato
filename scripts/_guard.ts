/**
 * Fail-closed disposable-environment safety guard for destructive benchmark scripts.
 * Refuses TRUNCATE, FLUSHDB, SIGKILL fault injection, or synthetic bulk seeding
 * unless targeting an explicitly local, non-production test/bench database.
 */
const FORBIDDEN_HOST_FRAGMENTS = [
  'tomato-live.centralindia.cloudapp.azure.com',
  'cloudapp.azure.com',
  'azure.com',
  'amazonaws.com',
  'neon.tech',
  'supabase.co',
  'render.com',
  'railway.app',
];

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'postgres', 'valkey', 'redis']);

export function assertDisposableEnvironment(params: {
  databaseUrl: string;
  redisUrl?: string;
  scriptName: string;
}): void {
  const db = new URL(params.databaseUrl);
  const dbHost = db.hostname.toLowerCase();
  const dbName = db.pathname.replace(/^\//, '').toLowerCase();

  for (const bad of FORBIDDEN_HOST_FRAGMENTS) {
    if (dbHost.includes(bad)) {
      throw new Error(
        `[${params.scriptName}] REFUSED: database host "${dbHost}" matches forbidden production pattern "${bad}".`,
      );
    }
  }

  const isLocalDb = LOCAL_HOSTS.has(dbHost);
  const hasDisposableName =
    dbName.endsWith('_test') || dbName.endsWith('_bench') || dbName.endsWith('_ci');

  if (!isLocalDb || !hasDisposableName) {
    if (process.env.ALLOW_DESTRUCTIVE_BENCH !== '1') {
      throw new Error(
        `[${params.scriptName}] REFUSED: database "${dbHost}/${dbName}" must be local with _test/_bench/_ci suffix (or set ALLOW_DESTRUCTIVE_BENCH=1).`,
      );
    }
  }

  if (params.redisUrl) {
    const r = new URL(params.redisUrl);
    const rHost = r.hostname.toLowerCase();
    for (const bad of FORBIDDEN_HOST_FRAGMENTS) {
      if (rHost.includes(bad)) {
        throw new Error(
          `[${params.scriptName}] REFUSED: redis host "${rHost}" matches forbidden production pattern "${bad}".`,
        );
      }
    }
    if (!LOCAL_HOSTS.has(rHost) && process.env.ALLOW_DESTRUCTIVE_BENCH !== '1') {
      throw new Error(
        `[${params.scriptName}] REFUSED: redis host "${rHost}" must be local (or set ALLOW_DESTRUCTIVE_BENCH=1).`,
      );
    }
  }
}
