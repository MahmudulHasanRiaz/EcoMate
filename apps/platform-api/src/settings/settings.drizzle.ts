import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for platform settings (settings.reads
 * closure, P3-D; blog.reads pattern). Parameterized pure SQL only.
 *
 * SECRET RULE (the whole design of this file): PlatformSetting
 * values are JSON blobs and most keys carry credentials — smtp
 * (pass), sms_gateway (apiKey), oauth
 * (clientSecrets), shopify_oauth (clientSecret),
 * inbox_channel_apps (appSecrets/verifyToken),
 * marketing_attribution_apps (secrets/developerToken), ad_tracking
 * (accessTokens). Those rows are PINNED on Prisma: the SQL path
 * must never select a secret value, and their shapes need the
 * secret (decrypt-at-load caches), so there is no safe SQL shape.
 *
 * Converted: ONLY the allowlisted non-secret keys below, whose
 * stored shapes contain no credential material (landing locale/
 * indexing, trial defaults, billing enforcement numbers, tax,
 * branding, maintenance banner, organization limit, retention
 * months, saas_smtp/saas_sms pricing — unit/price/allowance/expiry
 * only, verified against their store() shapes). readStored() checks the allowlist before choosing the
 * SQL path; every other key — including any future key not yet
 * reviewed — stays Prisma. Adding a key here requires proving its
 * stored shape is secret-free.
 *
 * Identity: settings load at boot / reload after operator updates,
 * with no operator identity on the load path — the service mints a
 * SYSTEM context (job 'settings-load'), never a fake operator.
 * Shape parity: Prisma returned row?.value ?? null; SQL returns
 * the same JSON value or null. Errors keep readStored's
 * catch-to-defaults behaviour in the service.
 */

export const NON_SECRET_SETTING_KEYS: ReadonlySet<string> = new Set([
  'landing',
  'trial_defaults',
  'billing_settings',
  'tax',
  'branding',
  'maintenance',
  'organization_limit',
  'retention_settings',
  'saas_smtp',
  'saas_sms',
]);

/** One allowlisted PlatformSetting value, or null when absent. */
export async function nonSecretSettingValue(
  tx: PlatformTx,
  key: string,
): Promise<unknown> {
  if (!NON_SECRET_SETTING_KEYS.has(key)) {
    // Defence in depth: even a mis-wired caller cannot make the SQL
    // path select a secret-bearing row.
    throw new Error(
      `Setting "${key}" is not allowlisted for the SQL read path`,
    );
  }
  const rows = await tx.query(
    `SELECT value FROM "PlatformSetting" WHERE key = $1 LIMIT 1`,
    [key],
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
 * Write path (settings.writes, P4-D): the single PlatformSetting
 * upsert behind SettingsService.store(), for allowlisted non-secret
 * keys ONLY. Secret-bearing keys (smtp/sms_gateway/oauth/…) stay
 * Prisma-pinned — store() encrypts their secrets and the SQL path
 * must never write credential material. The allowlist check here is
 * defence in depth, mirroring the read path. `updatedAt` bound
 * explicitly (Prisma @updatedAt is client-side).
 */
export async function upsertNonSecretSetting(
  tx: PlatformTx,
  key: string,
  value: unknown,
  now: Date,
): Promise<void> {
  if (!NON_SECRET_SETTING_KEYS.has(key)) {
    throw new Error(
      `Setting "${key}" is not allowlisted for the SQL write path`,
    );
  }
  await tx.query(
    'INSERT INTO "PlatformSetting" (key, value, "updatedAt") ' +
      'VALUES ($1, $2::jsonb, $3) ' +
      'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, ' +
      '"updatedAt" = EXCLUDED."updatedAt"',
    [key, JSON.stringify(value ?? null), now.toISOString().replace('Z', '')],
  );
}
