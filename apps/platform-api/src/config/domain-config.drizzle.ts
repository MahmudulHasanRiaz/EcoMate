import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for domain config (config.reads
 * closure, P3-D; blog.reads pattern). Parameterized pure SQL only.
 *
 * Converted: the boot-time `domains` PlatformSetting load — hosts,
 * base domains, edge IPs, health flags; the stored shape carries
 * no credential material. The update() upsert is the config.writes
 * closure at the bottom of this file (P4-D).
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

/**
 * Write path (config.writes, P4-D): the PlatformSetting.domains
 * upsert behind DomainConfigService.update(). The stored shape is
 * hosts/base domains/edge IPs/health flags — no credential
 * material (same proof as the read path). Key is fixed in SQL so
 * this surface can never write another setting. `updatedAt` bound
 * explicitly (Prisma @updatedAt is client-side).
 */
export async function upsertDomainConfigSetting(
  tx: PlatformTx,
  value: unknown,
  now: Date,
): Promise<void> {
  await tx.query(
    'INSERT INTO "PlatformSetting" (key, value, "updatedAt") ' +
      "VALUES ('domains', $1::jsonb, $2) " +
      'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, ' +
      '"updatedAt" = EXCLUDED."updatedAt"',
    [JSON.stringify(value ?? null), now.toISOString().replace('Z', '')],
  );
}
