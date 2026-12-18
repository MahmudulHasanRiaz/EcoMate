import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first own-tracking secret legs (settings.secret
 * closure, platform P12-C; Boss-approved secret design, P10-C).
 * Pure functions on a PlatformTx minted via withPlatform — no
 * pool, no flag logic, no Prisma fallback. Parameterized pure
 * SQL only ($1 placeholders).
 *
 * Strict purposes (registered P12-D; closure unregistered —
 * flag fails to Prisma until the coordinator registers it):
 *  - 'settings.secret.read'  system job 'own-tracking'
 *    (boot load; the stored value carries the encrypted GA4
 *    apiSecret — decrypted app-side into the in-memory cache,
 *    never logged/returned, exactly the Prisma posture)
 *  - 'settings.secret.write' SUPERADMIN operator (update;
 *    D1 audit in-tx carries the public before/after views only)
 * The setting key is fixed in this file: no caller can aim
 * these legs at another PlatformSetting row.
 */

export const OWN_TRACKING_KEY = 'own_tracking';

function wallTime(value: Date): string {
  return value.toISOString().replace(/Z$/, '');
}

/** Stored own_tracking value (secret-bearing), or null. */
export async function ownTrackingSettingValue(
  tx: PlatformTx,
): Promise<unknown> {
  const rows = await tx.query(
    'SELECT value FROM "PlatformSetting" WHERE key = $1 LIMIT 1',
    [OWN_TRACKING_KEY],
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

/** Upsert behind OwnTrackingService.update() (value pre-encrypted). */
export async function upsertOwnTrackingSetting(
  tx: PlatformTx,
  value: unknown,
  now: Date,
): Promise<void> {
  await tx.query(
    'INSERT INTO "PlatformSetting" (key, value, "updatedAt") ' +
      'VALUES ($1, $2::jsonb, $3) ' +
      'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, ' +
      '"updatedAt" = EXCLUDED."updatedAt"',
    [OWN_TRACKING_KEY, JSON.stringify(value ?? null), wallTime(now)],
  );
}
