import 'dotenv/config';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getDb } from '../src/infra/db.js';
import { batches } from '../src/db/schema.js';

/**
 * Safe, idempotent repair script for historical orphaned ACTIVE batches
 * (created before commit f6999f9 when re-batching a surviving order left
 * its superseded previous batch with zero active assignments and state='ACTIVE').
 *
 * Usage:
 *   pnpm exec tsx scripts/repair-orphaned-batches.ts            # dry-run (default)
 *   pnpm exec tsx scripts/repair-orphaned-batches.ts --apply    # apply repairs atomically
 */
async function main() {
  const apply = process.argv.includes('--apply');
  const db = getDb();

  const orphans = await db.execute<{
    id: string;
    rider_id: string;
    created_at: string;
    active_assignments: number;
    nonterminal_orders: number;
  }>(sql`
    SELECT
      b.id,
      b.rider_id,
      b.created_at::text,
      COALESCE(a.cnt, 0)::int AS active_assignments,
      COALESCE(o.cnt, 0)::int AS nonterminal_orders
    FROM batches b
    LEFT JOIN (
      SELECT batch_id, count(*)::int AS cnt
      FROM assignments
      WHERE state = 'ACTIVE' AND batch_id IS NOT NULL
      GROUP BY batch_id
    ) a ON a.batch_id = b.id
    LEFT JOIN (
      SELECT batch_id, count(*)::int AS cnt
      FROM orders
      WHERE status NOT IN ('DELIVERED', 'CANCELLED') AND batch_id IS NOT NULL
      GROUP BY batch_id
    ) o ON o.batch_id = b.id
    WHERE b.state = 'ACTIVE'
      AND COALESCE(a.cnt, 0) = 0
      AND COALESCE(o.cnt, 0) = 0
    ORDER BY b.created_at
  `);

  console.log(`[repair-orphaned-batches] mode=${apply ? 'APPLY' : 'DRY_RUN'} found=${orphans.rows.length}`);
  if (orphans.rows.length === 0) {
    await closeDb();
    return;
  }

  for (const row of orphans.rows.slice(0, 10)) {
    console.log(`  - batch=${row.id} rider=${row.rider_id} created_at=${row.created_at}`);
  }
  if (orphans.rows.length > 10) {
    console.log(`  ... and ${orphans.rows.length - 10} more`);
  }

  if (!apply) {
    console.log('[repair-orphaned-batches] Dry run complete. Re-run with --apply to repair.');
    await closeDb();
    return;
  }

  const now = new Date();
  let repaired = 0;
  await db.transaction(async (tx) => {
    for (const row of orphans.rows) {
      await tx.execute(sql`SELECT id FROM batches WHERE id = ${row.id} FOR UPDATE`);
      // Double-check inside transaction so genuinely active batches can never be modified.
      const recheck = await tx.execute<{ act: number; nt: number }>(sql`
        SELECT
          (SELECT count(*)::int FROM assignments WHERE batch_id = ${row.id} AND state = 'ACTIVE') AS act,
          (SELECT count(*)::int FROM orders WHERE batch_id = ${row.id} AND status NOT IN ('DELIVERED', 'CANCELLED')) AS nt
      `);
      const rc = recheck.rows[0];
      if (!rc || rc.act > 0 || rc.nt > 0) continue;

      await tx
        .update(batches)
        .set({ state: 'COMPLETED', routeStopsJson: [], updatedAt: now })
        .where(eq(batches.id, row.id));
      repaired += 1;
    }
  });

  console.log(`[repair-orphaned-batches] Repaired ${repaired} orphaned batch(es) to COMPLETED.`);
  await closeDb();
}

main().catch(async (err) => {
  console.error(err);
  await closeDb().catch(() => {});
  process.exit(1);
});
