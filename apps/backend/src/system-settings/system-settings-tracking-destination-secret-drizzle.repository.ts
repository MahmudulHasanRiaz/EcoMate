import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet45-C secret residue —
 * 'system-settings.tracking-destination-secret' (flag OFF,
 * fail-to-Prisma): the tracking_meta_destinations set() leg
 * pinned on Prisma in packet44-C's header. The setting is a
 * JSON array of Meta destinations, each embedding a secret
 * accessToken; the editor submits an EMPTY token for an
 * unchanged destination, meaning "keep the stored one".
 * Prisma loads the stored blob into JS, merges tokens in
 * memory, validates, upserts, and returns the merged blob
 * (tokens included) in the {key, value} response.
 *
 * This path is one read-write tx, whole-op:
 * 1. Presence read: ids of stored destinations carrying a
 *    non-empty token — computed in SQL, token values never
 *    selected. The stored-blob normalisation mirrors
 *    resolveMetaDestinations(stored, null, null) exactly:
 *    malformed / non-array / empty blob = no destinations,
 *    object entries with a trimmed slug id only, first
 *    occurrence wins on duplicate id, cap 10.
 * 2. The caller's prepare(presenceIds) runs the unchanged
 *    validateMetaDestinations in JS (presence is all it
 *    checks for tokens) and returns the validated array
 *    with keep-stored tokens blanked + their ids. A throw
 *    (BadRequest) rolls the tx back — no partial write,
 *    same observable result as Prisma validating before
 *    its upsert.
 * 3. Merge + upsert in SQL: keep-stored entries take the
 *    stored token inside PostgreSQL (jsonb rewrite), so a
 *    stored token never leaves the DB. Submitted tokens
 *    cross only as bound parameters on the write itself,
 *    exactly as they reach Prisma today. RETURNING carries
 *    the key only. Nothing logs; guard errors name ids,
 *    never values.
 *
 * SECRET RULE (stricter than Prisma): no statement selects
 * or returns a token value; the set() response on this path
 * is the redacted array (accessToken '' + hasAccessToken,
 * the GET convention) where Prisma returns the merged blob
 * with tokens. Admin editor round-trips the GET map, not
 * this response. Golden sentinel asserts seeded + supplied
 * tokens appear in no result or log; unit spec asserts the
 * SQL shape.
 *
 * Parity / pinned divergences (flag-ON only):
 * - Response value redacted (above); '' clear stays ''.
 * - Stored-id trim is btrim (spaces) vs JS trim (all
 *   whitespace) — pathological stored ids only, never
 *   written by the validated set() path.
 * - Presence + merge are one tx snapshot; Prisma races its
 *   findFirst against a concurrent save. Hardening only.
 * - Stored blob is jsonb-rendered (key order/spacing may
 *   differ from JSON.stringify; every consumer JSON.parses
 *   via resolveMetaDestinations — same pin as packet43-C).
 *   Golden zero-diff is semantic for the blob, exact for
 *   '' / '[]'.
 * PINNED on Prisma: testSmtp + getStorefrontConfig dump
 * (need the real secret internally for the provider call),
 * getStorageConfig, footer-migration upsert.
 *
 * SQL-first: parameterized pure SQL, explicit tenant_id =
 * $1 (defence in depth over withTenant RLS; Prisma relies
 * on RLS alone), conflict target (tenant_id, key) is the
 * PK, updatedAt bumped explicitly (@updatedAt is
 * client-side). pg_input_is_valid needs PostgreSQL 16+
 * (compose pins postgres:16-alpine). Registry entry +
 * DRIZZLE_CLOSURE_SYSTEM_SETTINGS_TRACKING_DESTINATION_
 * SECRET (+_TENANTS) companions added with this batch;
 * default OFF.
 */

export const SYSTEM_SETTINGS_TRACKING_DESTINATION_SECRET_CLOSURE =
  'system-settings.tracking-destination-secret' as ClosureKey;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
const SETTING_KEY = 'tracking_meta_destinations';

/**
 * Stored destinations after resolveMetaDestinations
 * normalisation (header), as (id, token) pairs. The token
 * column exists only inside SQL expressions — callers
 * select id / presence from it, never the token itself.
 */
const STORED_TOKENS_CTE = `
  stored AS (
    SELECT value FROM "SystemSetting"
    WHERE tenant_id = $1 AND key = '${SETTING_KEY}'
  ),
  elems AS (
    SELECT elem, ord
    FROM stored,
      LATERAL jsonb_array_elements(
        CASE
          WHEN value <> '' AND pg_input_is_valid(value, 'jsonb')
               AND jsonb_typeof(value::jsonb) = 'array'
          THEN value::jsonb ELSE '[]'::jsonb
        END
      ) WITH ORDINALITY AS t(elem, ord)
    WHERE jsonb_typeof(elem) = 'object'
      AND jsonb_typeof(elem -> 'id') = 'string'
      AND btrim(elem ->> 'id') ~ '^[a-z0-9][a-z0-9_-]{0,63}$'
  ),
  dedup AS (
    SELECT DISTINCT ON (btrim(elem ->> 'id'))
      btrim(elem ->> 'id') AS id, elem, ord
    FROM elems
    ORDER BY btrim(elem ->> 'id'), ord
  ),
  stored_tokens AS (
    SELECT id,
      CASE
        WHEN jsonb_typeof(elem -> 'accessToken') = 'string'
        THEN elem ->> 'accessToken' ELSE ''
      END AS token
    FROM dedup ORDER BY ord LIMIT 10
  )`;

type Row = Record<string, unknown>;

/** What prepare() hands back for the merge + upsert. */
export interface TrackingDestinationWritePlan {
  /**
   * Validated destinations JSON (submitted tokens present,
   * keep-stored tokens blanked), or '' for the legitimate
   * "no destinations configured" clear.
   */
  value: string;
  /** Ids whose blanked token keeps the stored one. */
  keepTokenIds: readonly string[];
}

export function systemSettingsDrizzleTrackingDestinationSecret(
  flags: ClosureFlagsService | undefined,
  repository:
    SystemSettingsTrackingDestinationSecretDrizzleRepository | undefined,
): {
  repository: SystemSettingsTrackingDestinationSecretDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(
      SYSTEM_SETTINGS_TRACKING_DESTINATION_SECRET_CLOSURE,
      tenantId,
    )
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "system-settings.tracking-destination-secret" ' +
        'is enabled but DatabaseService is not wired into ' +
        'SystemSettingsModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class SystemSettingsTrackingDestinationSecretDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Whole-op set() leg: presence read -> prepare (validate)
   * -> merge-in-SQL upsert, one read-write tx (header).
   */
  async upsertTrackingDestinations(
    tenantId: string,
    prepare: (
      storedTokenPresenceIds: ReadonlySet<string>,
    ) => TrackingDestinationWritePlan,
  ): Promise<void> {
    await this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `WITH ${STORED_TOKENS_CTE} ` +
            `SELECT id FROM stored_tokens WHERE token <> ''`,
          [tenantId],
        )) as Row[];
        const presenceIds = new Set(rows.map((r) => r.id as string));

        const plan = prepare(presenceIds);
        if (typeof plan.value !== 'string') {
          throw new Error(
            'Refusing non-string tracking_meta_destinations ' +
              'value on the tracking-destination-secret path',
          );
        }
        for (const id of plan.keepTokenIds) {
          if (!presenceIds.has(id)) {
            throw new Error(
              `Refusing keep-stored token for destination ` +
                `"${id}" with no stored token present`,
            );
          }
        }

        if (plan.value === '') {
          if (plan.keepTokenIds.length > 0) {
            throw new Error(
              'Refusing keep-stored tokens on an empty ' +
                'tracking_meta_destinations clear',
            );
          }
          await tx.query(
            `INSERT INTO "SystemSetting" AS s ` +
              `(tenant_id, key, value, "updatedAt") ` +
              `VALUES ($1, '${SETTING_KEY}', '', ${NOW_UTC}) ` +
              `ON CONFLICT (tenant_id, key) DO UPDATE ` +
              `SET value = EXCLUDED.value, ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE s.tenant_id = $1 ` +
              `RETURNING s.key`,
            [tenantId],
          );
          return;
        }

        await tx.query(
          `WITH ${STORED_TOKENS_CTE}, ` +
            `merged AS (` +
            `SELECT COALESCE(jsonb_agg(` +
            `CASE WHEN elem ->> 'id' = ANY($3::text[]) ` +
            `THEN elem || jsonb_build_object(` +
            `'accessToken', COALESCE(st.token, '')) ` +
            `ELSE elem END ORDER BY ord), '[]'::jsonb)::text ` +
            `AS value ` +
            `FROM jsonb_array_elements($2::jsonb) ` +
            `WITH ORDINALITY AS t(elem, ord) ` +
            `LEFT JOIN stored_tokens st ` +
            `ON st.id = elem ->> 'id'` +
            `) ` +
            `INSERT INTO "SystemSetting" AS s ` +
            `(tenant_id, key, value, "updatedAt") ` +
            `SELECT $1, '${SETTING_KEY}', value, ${NOW_UTC} ` +
            `FROM merged ` +
            `ON CONFLICT (tenant_id, key) DO UPDATE ` +
            `SET value = EXCLUDED.value, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE s.tenant_id = $1 ` +
            `RETURNING s.key`,
          [tenantId, plan.value, [...plan.keepTokenIds]],
        );
      },
      WRITE_OPTIONS,
    );
  }
}
