import { randomUUID } from 'node:crypto';
import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first console-inbox system-tenant ensure
 * (console-inbox.writes closure, platform P12-C). Pure function
 * on a PlatformTx minted via withPlatform — no pool, no flag
 * logic, no Prisma fallback. Parameterized pure SQL only.
 *
 * Census (P12-C): the module's only DB leg is this ensure
 * (existence/status read guarding create/reactivate). The
 * channel-app secrets named in the P11 residue live in the
 * settings inbox_channel_apps row (settings.secret, P12-C), not
 * here; the internal service token is env, read outside any tx.
 * No secret column is selected here.
 *
 * Strict purpose (unregistered — coordinator lines in the P12-C
 * report): 'console-inbox.write', system job
 * 'console-inbox-ensure', write. Whole-op in one tx behind an
 * advisory xact lock on the slug, so concurrent first use across
 * replicas creates exactly once (Prisma relied on the slug
 * unique + P2002 re-read). D1 audit in-tx only when a row was
 * created/reactivated — the caller gates the audit with a
 * sentinel rollback on the no-write/conflict outcomes, so a
 * healthy ensure writes no audit row (Prisma wrote none).
 */

export interface EnsureSystemTenantResult {
  id: string;
  slug: string;
  /** 'created' | 'reactivated' when this call wrote; null = no-op. */
  wrote: 'created' | 'reactivated' | null;
  /** Slug owned by a non-system tenant: caller fails closed. */
  conflict: boolean;
  /** Status found before reactivation (log line parity). */
  previousStatus?: string;
}

function wallTime(value: Date): string {
  return value.toISOString().replace(/Z$/, '');
}

export async function ensureSystemTenantRow(
  tx: PlatformTx,
  input: { slug: string; name: string; ownerEmail: string; now: Date },
): Promise<EnsureSystemTenantResult> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    `console-inbox:${input.slug}`,
  ]);
  const existing = await tx.query(
    'SELECT id, slug, "isSystem", status FROM "Tenant" WHERE slug = $1 LIMIT 1',
    [input.slug],
  );
  if (existing.length > 0) {
    const row = existing[0];
    if (row.isSystem !== true) {
      return {
        id: String(row.id),
        slug: String(row.slug),
        wrote: null,
        conflict: true,
      };
    }
    if (String(row.status) !== 'ACTIVE') {
      const updated = await tx.query(
        'UPDATE "Tenant" SET status = \'ACTIVE\'::"TenantStatus", ' +
          '"deletedAt" = NULL, "suspendedAt" = NULL, "updatedAt" = $2 ' +
          'WHERE id = $1 AND status <> \'ACTIVE\'::"TenantStatus" RETURNING id',
        [String(row.id), wallTime(input.now)],
      );
      return {
        id: String(row.id),
        slug: String(row.slug),
        wrote: updated.length > 0 ? 'reactivated' : null,
        conflict: false,
        previousStatus: String(row.status),
      };
    }
    return {
      id: String(row.id),
      slug: String(row.slug),
      wrote: null,
      conflict: false,
    };
  }
  const created = await tx.query(
    'INSERT INTO "Tenant" (id, slug, name, status, "isSystem", ' +
      '"ownerEmail", "createdAt", "updatedAt") VALUES ' +
      '($1,$2,$3,\'ACTIVE\'::"TenantStatus",true,$4,$5,$5) ' +
      'ON CONFLICT (slug) DO NOTHING RETURNING id, slug',
    [
      randomUUID(),
      input.slug,
      input.name,
      input.ownerEmail,
      wallTime(input.now),
    ],
  );
  if (created.length > 0) {
    return {
      id: String(created[0].id),
      slug: String(created[0].slug),
      wrote: 'created',
      conflict: false,
    };
  }
  // Raced creator outside the advisory lock (e.g. Prisma path on
  // another replica during rollout): re-read the winner.
  const winner = await tx.query(
    'SELECT id, slug, "isSystem", status FROM "Tenant" WHERE slug = $1 LIMIT 1',
    [input.slug],
  );
  const row = winner[0];
  return {
    id: String(row.id),
    slug: String(row.slug),
    wrote: null,
    conflict: row.isSystem !== true,
  };
}
