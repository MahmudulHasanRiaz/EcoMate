import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for domain config (config.reads
 * closure, P3-D; blog.reads pattern). Parameterized pure SQL only.
 *
 * Converted: the boot-time `domains` PlatformSetting load — hosts,
 * base domains, edge IPs, health flags; the stored shape carries
 * no credential material. The update() upsert stays Prisma-pinned
 * (write closure).
 *
 * Identity: boot load, no operator — the service mints a SYSTEM
 * context (job 'domain-config-load'), never a fake operator.
 * Shape parity: Prisma returned row?.value; SQL returns the same
 * JSON value or null. Errors keep load()'s env-bootstrap fallback.
 */

/** The stored `domains` setting value, or null when absent. */
export async function domainConfigSettingValue(
  tx: PlatformTx,
): Promise<unknown> {
  const rows = await tx.query(
    `SELECT value FROM "PlatformSetting" WHERE key = $1 LIMIT 1`,
    ['domains'],
  );
  if (rows.length === 0) return null;
  const value = rows[0].value;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return value;
    }
  }
  return value ?? null;
}
