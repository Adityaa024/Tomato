import 'dotenv/config';
import { eq } from 'drizzle-orm';
import { loadEnv } from '../src/config/env.js';
import { users } from '../src/db/schema.js';
import { closeDb, getDb } from '../src/infra/db.js';
import { hashPassword } from '../src/modules/auth/password.js';

/**
 * Secure CLI admin provisioning script (public /api/auth/register forbids role='admin').
 *
 * Usage:
 *   ADMIN_EMAIL=ops@tomato.local ADMIN_PASSWORD=<strong-password> pnpm exec tsx scripts/create-admin.ts
 */
async function main() {
  loadEnv();
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  const name = process.env.ADMIN_NAME?.trim() || 'Tomato Admin';

  if (!email || !password || password.length < 12) {
    console.error('Provide ADMIN_EMAIL and ADMIN_PASSWORD (min 12 chars).');
    process.exit(1);
  }

  const db = getDb();
  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
  if (existing) {
    console.error(`Admin account already exists for ${email} (id=${existing.id}).`);
    await closeDb();
    process.exit(1);
  }

  const [created] = await db
    .insert(users)
    .values({
      email,
      passwordHash: hashPassword(password),
      role: 'admin',
      name,
    })
    .returning({ id: users.id, email: users.email, role: users.role });

  console.log(`Created admin user: id=${created!.id} email=${created!.email} role=${created!.role}`);
  await closeDb();
}

main().catch(async (err) => {
  console.error(err);
  await closeDb().catch(() => {});
  process.exit(1);
});
