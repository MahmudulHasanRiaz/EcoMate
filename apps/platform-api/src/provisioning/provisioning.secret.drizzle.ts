import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first provisioning SECRET reads (provisioning.secret
 * closure, platform P12-C; Boss-approved secret design, P10-C).
 * Pure functions on a PlatformTx minted via withPlatform — no
 * pool, no flag logic, no Prisma fallback. Parameterized pure
 * SQL only ($1 placeholders).
 *
 * Strict purpose 'provisioning.secret.read' (registered
 * P12-D; closure unregistered — flag fails to Prisma until the
 * coordinator registers it), system jobs 'provisioning-bootstrap'
 * (startForSignup/run) and 'provisioning-repair-owner' (repairOwner),
 * read-only. This is the ONLY SQL path that selects
 * SignupRequest."passwordHash": it feeds the tenant-bootstrap
 * fetch body exactly as the Prisma row did, held in memory,
 * never logged/audited/returned. verificationTokenHash is never
 * selected. External legs (central identity, bootstrap fetch,
 * registry refresh, probe) stay outside the read tx, unchanged.
 * repairOwner's tenant read rides this purpose and its
 * primary-domain activation 'provisioning.secret.write'
 * (same repair job; function in provisioning.drizzle.ts).
 */

export interface ProvisioningSignupRow {
  id: string;
  tenantName: string;
  slug: string;
  ownerEmail: string;
  ownerPhone: string | null;
  /** Secret: bootstrap fetch body only. Never log/audit/return. */
  passwordHash: string;
  intent: string | null;
  planSlug: string | null;
  billingMonths: number | null;
  modules: unknown;
  couponCode: string | null;
  status: string;
}

const SIGNUP_COLUMNS =
  'id, "tenantName", slug, "ownerEmail", "ownerPhone", "passwordHash", ' +
  'intent, "planSlug", "billingMonths", modules, "couponCode", status';

function mapSignup(row: Record<string, unknown>): ProvisioningSignupRow {
  return {
    id: String(row.id),
    tenantName: String(row.tenantName),
    slug: String(row.slug),
    ownerEmail: String(row.ownerEmail),
    ownerPhone: (row.ownerPhone as string | null) ?? null,
    passwordHash: String(row.passwordHash),
    intent: (row.intent as string | null) ?? null,
    planSlug: (row.planSlug as string | null) ?? null,
    billingMonths:
      row.billingMonths === null || row.billingMonths === undefined
        ? null
        : Number(row.billingMonths),
    modules: row.modules ?? [],
    couponCode: (row.couponCode as string | null) ?? null,
    status: String(row.status),
  };
}

/** startForSignup / run signup read by id (Prisma findUnique). */
export async function provisioningSignupById(
  tx: PlatformTx,
  signupId: string,
): Promise<ProvisioningSignupRow | null> {
  const rows = await tx.query(
    `SELECT ${SIGNUP_COLUMNS} FROM "SignupRequest" WHERE id = $1 LIMIT 1`,
    [signupId],
  );
  return rows.length ? mapSignup(rows[0]) : null;
}

/**
 * repairOwner signup lookup: latest row for slug+ownerEmail
 * (id DESC tiebreak where Prisma left ties unspecified),
 * passwordHash only — the bootstrap DTO's bcrypt-shape field.
 */
export async function provisioningSignupHashForRepair(
  tx: PlatformTx,
  slug: string,
  ownerEmail: string,
): Promise<{ id: string; passwordHash: string } | null> {
  const rows = await tx.query(
    'SELECT id, "passwordHash" FROM "SignupRequest" ' +
      'WHERE slug = $1 AND "ownerEmail" = $2 ' +
      'ORDER BY "createdAt" DESC, id DESC LIMIT 1',
    [slug, ownerEmail],
  );
  if (rows.length === 0) return null;
  return {
    id: String(rows[0].id),
    passwordHash: String(rows[0].passwordHash),
  };
}
