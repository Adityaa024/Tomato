import 'dotenv/config';
import { closeDb } from '../src/infra/db.js';
import { checkExtendedDispatchInvariants } from '../src/modules/dispatch/service.js';

/**
 * Standalone SQL dispatch invariant auditor covering live counters,
 * lifecycle consistency, payment gates, and provable historical overlaps.
 * Exits non-zero if any invariant violation is detected.
 */
async function main() {
  const report = await checkExtendedDispatchInvariants();
  const totalViolations = Object.values(report).reduce((sum, n) => sum + n, 0);

  const output = {
    audited_at: new Date().toISOString(),
    passed: totalViolations === 0,
    total_violations: totalViolations,
    invariants: report,
    non_retrospective_limits: [
      'Transient Valkey riders:geo positions prior to last 15s PG snapshot cannot be reconstructed retrospectively.',
      'In-flight HTTP timeouts where client dropped connection before response cannot be distinguished from DB rows alone.',
      'Exact momentary surge multiplier at every historical tick is only preserved on orders.surge_multiplier at offer time.',
    ],
  };

  console.log(JSON.stringify(output, null, 2));
  await closeDb();
  if (totalViolations > 0) {
    process.exit(1);
  }
}

main().catch(async (err) => {
  console.error('Invariant audit failed:', err);
  await closeDb().catch(() => {});
  process.exit(2);
});
