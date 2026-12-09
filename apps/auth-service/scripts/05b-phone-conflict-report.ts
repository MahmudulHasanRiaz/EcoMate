/**
 * Script 05b — READ-ONLY phone conflict report (run before script 05).
 *
 * Script 05's dry-run under-reports conflicts (see
 * scripts/lib/phone-conflict.ts): cross-user central conflicts only
 * surface as P2002 mid-`--apply`, tenant-vs-central mismatches are
 * silently counted `alreadyPresent`, and cross-tenant duplicates are
 * invisible because 05 runs once per tenant DB.
 *
 * This script writes NOTHING to any DB (no --apply flag exists; passing
 * it throws). It emits one decision row per tenant profile so reports
 * from every tenant DB can be merged and cross-tenant conflicts computed
 * before any real run of script 05. The real `--apply` of 05 stays a
 * separate, later approval after the conflict report is reviewed.
 *
 * Usage (once per tenant DB, same env contract as scripts 01-05):
 *   npx tsx scripts/05b-phone-conflict-report.ts [--out <dir>] [--tenant-label <slug>]
 * Env: TENANT_DATABASE_URL, PLATFORM_DATABASE_URL, AUTH_DB_URL.
 *
 * Decision kinds: would_backfill, already_same, mismatch_central,
 * conflict_central, conflict_in_run, phone_invalid, user_not_found
 * (see lib/phone-conflict.ts).
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { makeClients } from './lib/clients.js';
import { flagValue, loadMigrationEnv } from './lib/migration-common.js';
import {
  classifyPhoneDecisions,
  countPhoneDecisions,
} from './lib/phone-conflict.js';

const SCRIPT = '05b-phone-conflict-report';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--apply')) {
    throw new Error(`${SCRIPT} is read-only by design; --apply does not exist.`);
  }
  const outDir = flagValue(argv, '--out') ?? 'phone-conflict-report';
  // Label is operator-supplied and lands in a filename: keep it a slug.
  const tenantLabel = (flagValue(argv, '--tenant-label') ?? 'unlabeled-tenant')
    .replace(/[^A-Za-z0-9._-]/g, '-');
  const env = loadMigrationEnv();
  const clients = makeClients(env);

  let decisions;
  try {
    const { tenant, auth } = clients;
    const profiles = await tenant.userProfile.findMany({
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        tenantId: true,
        status: true,
        createdAt: true,
        email: true,
        phoneNumber: true,
        betterAuthUserId: true,
      },
    });
    // Load every central user once (id/email/phone only): the classifier
    // needs existence + email fallback + phone claims. Central user count
    // is staff-scale; if it ever grows past ~100k, switch to targeted
    // lookups by linked id / email / phone.
    const centralUsers = await auth.user.findMany({
      select: { id: true, email: true, phoneNumber: true },
    });
    decisions = classifyPhoneDecisions(tenantLabel, profiles, centralUsers);
  } finally {
    await clients.close();
  }

  const counts = countPhoneDecisions(decisions);
  // The tenant DB is ONE shared DB (tenant_id column, FORCE RLS), not one
  // DB per tenant. With a superuser DSN this run read EVERY tenant; with
  // the app role and no app.tenant_id it read ZERO rows. Both must be
  // loud, never a silently clean/mislabelled report.
  const tenantIds = [...new Set(decisions.map((d) => d.tenantId))];
  const warnings: string[] = [];
  if (decisions.length === 0)
    warnings.push('ZERO profiles read — possible RLS silent-zero (app role + FORCE RLS + no app.tenant_id), not a clean tenant');
  if (tenantIds.length > 1)
    warnings.push(`rows span ${tenantIds.length} real tenantIds under label "${tenantLabel}" — this is a global run, not one tenant; do not merge it with other labels of the same DB (05c duplicate_report_rows will flag it)`);
  for (const w of warnings) console.log(`  WARNING: ${w}`);
  await fs.mkdir(outDir, { recursive: true });
  const jsonPath = path.join(outDir, `phone-conflicts.${tenantLabel}.json`);
  await fs.writeFile(
    jsonPath,
    JSON.stringify(
      {
        script: SCRIPT,
        mode: 'read-only',
        tenantLabel,
        runAt: new Date().toISOString(),
        counts,
        tenantIds,
        warnings,
        decisions,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  console.log(`[${SCRIPT}] tenant=${tenantLabel} profiles=${decisions.length}`);
  console.log(`  counts=${JSON.stringify(counts)}`);
  console.log(`  report: ${jsonPath}`);
  console.log(
    '  NOTE: merge every tenant report and check would_backfill rows for the same normalizedPhone across tenants before any --apply of script 05.',
  );
}

main().catch((error: unknown) => {
  console.error(`[${SCRIPT}] FAILED:`, error);
  process.exit(1);
});
