import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet43-C secret/external residue — 'system-settings.secret-presence'
 * (flag OFF, fail-to-Prisma): the two presence-only settings reads
 * excluded since packet13-B because the Prisma form loads secret
 * VALUES into JS and redacts afterwards:
 * - getAll (GET /system-settings): every SystemSetting row, then
 *   smtp_pass masked, pattern-matched secret keys blanked with a
 *   `<key>_set` presence marker, tracking tokens blanked, and
 *   tracking_meta_destinations entries stripped of accessToken
 *   with hasAccessToken presence.
 * - getSmtpSettings (GET /system-settings/smtp): 6 smtp keys,
 *   smtp_pass masked.
 *
 * SECRET RULE (stricter than Prisma): presence-only, computed in
 * SQL. A secret-bearing value never leaves PostgreSQL — the CASE
 * below returns only the mask / '' / presence boolean for such
 * keys, and the destinations blob is rewritten by jsonb inside
 * the query (accessToken -> '' + hasAccessToken), so no stored
 * secret is ever selected into JS, logged, or returned. The
 * secret-key regex mirrors the controller's SECRET_SETTING_KEY_RE
 * (case-insensitive, `_set` suffix exempt, smtp_pass keeps its
 * historical '********' mask); the tracking token keys are
 * already covered by the pattern (access_token / secret), which
 * is why one SQL rule reproduces both JS redaction passes.
 * Golden sentinel asserts seeded secret values appear in no
 * result; unit spec asserts the SQL shape.
 *
 * Parity / pinned divergences (flag-ON only):
 * - Empty secret value: no `_set` marker, value '' (JS truthiness).
 * - A stored `<x>_set` key passes through verbatim (JS exempt).
 * - tracking_meta_destinations: valid JSON array -> same entries
 *   semantically (jsonb key order/spacing may differ from
 *   JSON.stringify; consumers JSON.parse). Malformed or non-array
 *   blob -> '' here, where Prisma returns the raw blob untouched:
 *   deliberate safety hardening, the raw blob may embed tokens
 *   and must never be selected. Array-typed entries keep their
 *   raw form (JS spreads them to index keys — pathological,
 *   never written by the set() merge path).
 * - Row order key ASC stabilises Prisma's unspecified order;
 *   callers build a map.
 * PINNED on Prisma: getStorefrontConfig dump (uses the tracking
 * token internally), testSmtp (needs the real password for the
 * external verify), getStorageConfig. updateSmtpSettings +
 * set() secret legs convert write-only in packet44-C
 * ('system-settings.secret-write').
 *
 * SQL-first: parameterized pure SQL, explicit tenant_id = $1
 * (defence in depth over withTenant RLS; Prisma relies on RLS
 * alone). pg_input_is_valid needs PostgreSQL 16+ (compose pins
 * postgres:16-alpine). Registry entry + DRIZZLE_CLOSURE_
 * SYSTEM_SETTINGS_SECRET_PRESENCE (+_TENANTS) companions added
 * with this batch; default OFF.
 */

export const SYSTEM_SETTINGS_SECRET_PRESENCE_CLOSURE =
  'system-settings.secret-presence' as ClosureKey;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/** Mirror of controller SECRET_SETTING_KEY_RE, PG regex dialect. */
const SECRET_KEY_SQL =
  `key ~* '(secret|password|passwd|_pass$|access_token|api_key|` +
  `private_key|credential)'`;

/**
 * Presence-only value projection. Secret branches return literals
 * only; `value` is selected solely for non-secret keys (and the
 * destinations blob only after the in-SQL jsonb token strip).
 */
const PRESENCE_VALUE_SQL = `
  CASE
    WHEN key = 'smtp_pass' THEN
      CASE WHEN value <> '' THEN '********' ELSE '' END
    WHEN key = 'tracking_meta_destinations' THEN
      CASE
        WHEN value <> '' AND pg_input_is_valid(value, 'jsonb')
             AND jsonb_typeof(value::jsonb) = 'array' THEN
          COALESCE((
            SELECT jsonb_agg(
              CASE
                WHEN jsonb_typeof(elem) = 'object' THEN
                  elem || jsonb_build_object(
                    'hasAccessToken',
                    jsonb_typeof(elem -> 'accessToken') = 'string'
                      AND elem ->> 'accessToken' <> '',
                    'accessToken', '')
                ELSE elem
              END ORDER BY ord)
            FROM jsonb_array_elements(value::jsonb)
              WITH ORDINALITY AS t(elem, ord)
          ), '[]'::jsonb)::text
        ELSE ''
      END
    WHEN ${SECRET_KEY_SQL} AND right(key, 4) <> '_set' THEN ''
    ELSE value
  END`;

const IS_SET_SQL = `
  (${SECRET_KEY_SQL} AND key <> 'smtp_pass'
   AND right(key, 4) <> '_set' AND value <> '')`;

type Row = Record<string, unknown>;

export function systemSettingsDrizzleSecretPresence(
  flags: ClosureFlagsService | undefined,
  repository: SystemSettingsSecretPresenceDrizzleRepository | undefined,
): {
  repository: SystemSettingsSecretPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(SYSTEM_SETTINGS_SECRET_PRESENCE_CLOSURE, tenantId)
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "system-settings.secret-presence" is enabled but ' +
        'DatabaseService is not wired into SystemSettingsModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class SystemSettingsSecretPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** getAll map: every setting, secrets presence-only (header). */
  async allSettingsPresence(
    tenantId: string,
  ): Promise<Record<string, string>> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT key, ${PRESENCE_VALUE_SQL} AS value, ` +
            `${IS_SET_SQL} AS "isSet" FROM "SystemSetting" ` +
            `WHERE tenant_id = $1 ORDER BY key ASC`,
          [tenantId],
        )) as Row[];
        const map: Record<string, string> = {};
        for (const r of rows) {
          map[r.key as string] = r.value as string;
          if (r.isSet === true) map[`${r.key as string}_set`] = 'true';
        }
        return map;
      },
      READ_OPTIONS,
    );
  }

  /** getSmtpSettings map: allowlisted keys, smtp_pass masked. */
  async smtpSettingsPresence(
    tenantId: string,
    keys: readonly string[],
  ): Promise<Record<string, string>> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT key, ${PRESENCE_VALUE_SQL} AS value ` +
            `FROM "SystemSetting" ` +
            `WHERE tenant_id = $1 AND key = ANY($2) ORDER BY key ASC`,
          [tenantId, [...keys]],
        )) as Row[];
        const map: Record<string, string> = {};
        for (const r of rows) map[r.key as string] = r.value as string;
        return map;
      },
      READ_OPTIONS,
    );
  }
}
