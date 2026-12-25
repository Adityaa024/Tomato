import 'dotenv/config';
import { loadEnv } from '../src/config/env.js';
import { closeDb } from '../src/infra/db.js';
import { seedDemoMarketplace } from '../src/modules/marketplace/seed.js';

async function main() {
  loadEnv();
  const result = await seedDemoMarketplace();
  console.log(JSON.stringify({ ok: true, ...result }));
  await closeDb();
}

main().catch(async (err) => {
  console.error(err);
  await closeDb().catch(() => {});
  process.exit(1);
});
