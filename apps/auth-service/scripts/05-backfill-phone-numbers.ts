/**
 * Script 05 — backfill central `User.phoneNumber` from the tenant DB.
 *
 * Reads: ONE tenant DB's `UserProfile` rows (`User` table: email,
 * phoneNumber, betterAuthUserId) — TENANT_DATABASE_URL points at that
 * tenant's DB for this run; run once per tenant DB.
 * Writes (central DB only): `user.phoneNumber` (+880 E.164) on the
 * matching central user.
 *
 * Matching: `betterAuthUserId` first (exact central user id — script 01
 * made the central id the canonical betterAuthUser id where unique);
 * falls back to normalized email when the profile has no linked id.
 * No match -> exception `user_not_found` (the profile's user was never
 * migrated — run script 01 first, or the user signed up centrally
 * without a phone).
 *
 * Normalization: `normalizeBdPhoneNumber` (scripts/lib/
 * migration-common.ts) — `01…` / `8801…` / `+8801…` -> `+8801…`;
 * anything else -> exception `phone_invalid`, never backfilled.
 *
 * Safety:
 *  - Only fills a NULL phoneNumber — a central user that already has
 *    one is counted `alreadyPresent` and never overwritten.
 *  - Same normalized number on two different users -> the earliest
 *    createdAt wins; the other is exception `phone_conflict` (the
 *    central column is @unique — the second write would P2002).
 *  - Backfilled numbers are `phoneNumberVerified: false`. Legacy login
 *    never verified phones, so claiming "verified" would be a lie; the
 *    user proves the number once via phone OTP, which flips it true.
 *  - Idempotent: re-runs find the filled number and count it as
 *    alreadyPresent.
 *
 * Usage:
 *   npx tsx scripts/05-backfill-phone-numbers.ts [--apply] [--out <dir>]
 * Env: TENANT_DATABASE_URL, PLATFORM_DATABASE_URL, AUTH_DB_URL
 *   (loadMigrationEnv requires all three, like scripts 01-04).
 */
import { makeClients } from './lib/clients.js';
import {
  addException,
  bump,
  flagValue,
  hasFlag,
  loadMigrationEnv,
  newReport,
  normalizeBdPhoneNumber,
  normalizeEmail,
  writeReport,
  type ReconcileReport,
} from './lib/migration-common.js';

const SCRIPT = '05-backfill-phone-numbers';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const APPLY = hasFlag(argv, '--apply');
  const outDir = flagValue(argv, '--out') ?? 'central-auth-phase2-verify';
  const env = loadMigrationEnv();
  const clients = makeClients(env);
  const report: ReconcileReport = newReport(SCRIPT, APPLY);
  report.notes.push(
    'Dry-run is the default; --apply writes to the central DB only.',
    'One tenant DB per run (TENANT_DATABASE_URL); run once per tenant.',
    'Only NULL phoneNumbers are filled; existing numbers are never overwritten.',
    'Backfilled numbers are phoneNumberVerified:false — the user proves the number once via phone OTP.',
  );

  try {
    const { tenant, auth } = clients;

    const profiles = await tenant.userProfile.findMany({
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    report.source['userProfiles'] = profiles.length;

    // Numbers already claimed in this run (earliest createdAt wins).
    const claimed = new Map<string, { profileId: string; centralId: string }>();

    for (const profile of profiles) {
      const normalized = normalizeBdPhoneNumber(profile.phoneNumber);
      if (!normalized) {
        addException(
          report,
          'phone_invalid',
          profile.id,
          `phoneNumber ${JSON.stringify(profile.phoneNumber)} is not a valid BD mobile`,
        );
        continue;
      }

      // Resolve the central user: linked id first, email fallback.
      let centralId: string | null = profile.betterAuthUserId ?? null;
      if (!centralId) {
        const byEmail = await auth.user.findFirst({
          where: { email: normalizeEmail(profile.email) },
          select: { id: true },
        });
        centralId = byEmail?.id ?? null;
      }
      if (!centralId) {
        addException(
          report,
          'user_not_found',
          profile.id,
          `no central user for betterAuthUserId=${profile.betterAuthUserId ?? 'null'} email=${normalizeEmail(profile.email)}`,
        );
        continue;
      }

      const existing = await auth.user.findUnique({
        where: { id: centralId },
        select: { phoneNumber: true },
      });
      if (!existing) {
        addException(
          report,
          'user_not_found',
          profile.id,
          `central user ${centralId} no longer exists`,
        );
        continue;
      }
      if (existing.phoneNumber) {
        // Same number = idempotent alreadyPresent. A DIFFERENT number is a
        // tenant-vs-central mismatch: surface it, never count as success.
        if (normalizeBdPhoneNumber(existing.phoneNumber) === normalized) {
          bump(report.alreadyPresent, 'phoneNumbers');
        } else {
          addException(
            report,
            'mismatch_central',
            profile.id,
            `central user holds ${existing.phoneNumber}, tenant profile says ${normalized}; never auto-overwritten`,
          );
        }
        continue;
      }

      const firstClaimant = claimed.get(normalized);
      if (firstClaimant && firstClaimant.profileId !== profile.id) {
        if (firstClaimant.centralId === centralId) {
          bump(report.alreadyPresent, 'phoneNumbers'); // benign duplicate
        } else {
          addException(
            report,
            'phone_conflict',
            profile.id,
            `number ${normalized} already claimed by profile ${firstClaimant.profileId} in this run`,
          );
        }
        continue;
      }
      claimed.set(normalized, { profileId: profile.id, centralId });

      if (!APPLY) {
        bump(report.migrated, 'phoneNumbers');
        continue;
      }
      try {
        // Guard phoneNumber: null in the WHERE so a number the user
        // verified between our read and this write is never overwritten
        // (and never flipped back to unverified).
        const res = await auth.user.updateMany({
          where: { id: centralId, phoneNumber: null },
          data: { phoneNumber: normalized, phoneNumberVerified: false },
        });
        if (res.count === 0) {
          addException(
            report,
            'mismatch_central',
            profile.id,
            `central user ${centralId} gained a phoneNumber concurrently; left untouched`,
          );
          continue;
        }
        bump(report.migrated, 'phoneNumbers');
      } catch (error) {
        // P2002: the number was claimed by another central user outside
        // this run (e.g. a user who attached it via verify first).
        addException(
          report,
          'phone_conflict',
          profile.id,
          `number ${normalized} already claimed by another central user: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } finally {
    await clients.close();
  }

  const { jsonPath, summaryPath } = await writeReport(
    report,
    outDir,
    'backfill-phone-numbers',
  );
  console.log(`[${SCRIPT}] mode=${report.mode}`);
  console.log(`  report: ${jsonPath}\n  summary: ${summaryPath}`);
  console.log(
    `  phoneNumbers backfilled=${report.migrated['phoneNumbers'] ?? 0} already=${report.alreadyPresent['phoneNumbers'] ?? 0} | ` +
      `exceptions=${report.exceptions.length}`,
  );
}

main().catch((error: unknown) => {
  console.error(`[${SCRIPT}] FAILED:`, error);
  process.exit(1);
});
