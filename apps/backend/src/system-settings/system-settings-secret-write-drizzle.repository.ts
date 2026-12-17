import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet44-C secret residue — 'system-settings.secret-write'
 * (flag OFF, fail-to-Prisma): the secret WRITE legs pinned on
 * Prisma in packet43-C's header, the write twin of
 * 'system-settings.secret-presence' (packet43-C reads):
 * - set() for a secret-pattern key: a non-empty value is a
 *   write-only upsert; an empty / '********' submission means
 *   "keep the stored one" (the masked-secret convention) and
 *   the keep-merge is computed IN SQL (CASE on the stored row),
 *   so the stored secret is never selected into JS the way the
 *   Prisma leg loads it (findFirst, then re-upserts it, then
 *   returns it in the {key, value} response).
 * - updateSmtpSettings: the allowlisted smtp_* upsert loop
 *   (smtp_pass included) as ONE read-write tx, values bound
 *   write-only, {success:true} result unchanged.
 *
 * SECRET RULE (stricter than Prisma): no statement here
 * selects or returns a secret value — RETURNING carries only
 * the key and a presence boolean (value <> ''). Supplied
 * values cross only as bound parameters on the write itself,
 * exactly as they reach Prisma today. Nothing logs; guard
 * errors name the key, never a value. Golden sentinel asserts
 * seeded + supplied secrets appear in no result; unit spec
 * asserts no SELECT / RETURNING value projection.
 *
 * Parity / pinned divergences (flag-ON only):
 * - set() response value is redacted here ('' for secret keys,
 *   '********' for smtp_pass when present — the getAll /
 *   getSmtpSettings conventions). Prisma returns the submitted
 *   secret, and the STORED secret on a keep-stored submission.
 *   Admin editors round-trip the GET map, not this response.
 * - Keep-stored quirk preserved exactly: mask submitted with
 *   no (or empty) stored row stores the literal '********',
 *   empty submitted stores '' — the CASE falls through to
 *   EXCLUDED.value just as the Prisma leg falls through to
 *   the submitted value.
 * - updateSmtpSettings is one tx (Prisma: per-key autocommit
 *   loop); a mid-loop failure now rolls every key back
 *   instead of leaving earlier keys saved — atomicity
 *   hardening, success result unchanged.
 * - Non-string values (malformed body) throw before any
 *   query here; Prisma raises its validation error after
 *   earlier smtp keys may already have saved. Error shape /
 *   partial-write divergence only.
 * tracking_meta_destinations set() merge converts
 * presence/write-only in packet45-C
 * ('system-settings.tracking-destination-secret').
 * PINNED on Prisma: testSmtp + getStorefrontConfig dump (need the real
 * secret internally for the provider call), getStorageConfig
 * (storage.external-config already serves its config read),
 * footer-migration upsert.
 *
 * SQL-first: parameterized pure SQL, explicit tenant_id = $1
 * (defence in depth over withTenant RLS; Prisma relies on RLS
 * alone), conflict target (tenant_id, key) is the PK,
 * updatedAt bumped explicitly (@updatedAt is client-side).
 * Registry entry + DRIZZLE_CLOSURE_SYSTEM_SETTINGS_SECRET_
 * WRITE (+_TENANTS) companions added with this batch;
 * default OFF.
 */

export const SYSTEM_SETTINGS_SECRET_WRITE_CLOSURE =
  'system-settings.secret-write' as ClosureKey;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/** Mirror of the controller's SECRET_SETTING_KEY_RE. */
const SECRET_SETTING_KEY_RE =
  /(secret|password|passwd|_pass$|access_token|api_key|private_key|credential)/i;

/** updateSmtpSettings allowlist, controller order. */
export const SMTP_SETTING_KEYS = [
  'smtp_host',
  'smtp_port',
  'smtp_user',
  'smtp_pass',
  'smtp_from_email',
  'smtp_from_name',
] as const;

type Row = Record<string, unknown>;

export function systemSettingsDrizzleSecretWrite(
  flags: ClosureFlagsService | undefined,
  repository: SystemSettingsSecretWriteDrizzleRepository | undefined,
): {
  repository: SystemSettingsSecretWriteDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(SYSTEM_SETTINGS_SECRET_WRITE_CLOSURE, tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "system-settings.secret-write" is enabled but ' +
        'DatabaseService is not wired into SystemSettingsModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class SystemSettingsSecretWriteDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * set() secret leg: write-only upsert. keepStored (empty /
   * mask submission) merges in SQL — a non-empty stored value
   * wins, otherwise the submitted value lands verbatim
   * (header quirk). Returns presence only.
   */
  async upsertSecretSetting(
    tenantId: string,
    key: string,
    value: string,
    keepStored: boolean,
  ): Promise<{ present: boolean }> {
    if (!SECRET_SETTING_KEY_RE.test(key)) {
      throw new Error(
        `Refusing non-secret system setting "${key}" on the ` +
          'secret-write path; non-secret writes belong to ' +
          'system-settings.writes',
      );
    }
    if (typeof value !== 'string') {
      throw new Error(
        `Refusing non-string value for secret system setting "${key}"`,
      );
    }
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `INSERT INTO "SystemSetting" AS s ` +
            `(tenant_id, key, value, "updatedAt") ` +
            `VALUES ($1, $2, $3, ${NOW_UTC}) ` +
            `ON CONFLICT (tenant_id, key) DO UPDATE ` +
            `SET value = CASE WHEN $4 AND s.value <> '' ` +
            `THEN s.value ELSE EXCLUDED.value END, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE s.tenant_id = $1 ` +
            `RETURNING s.key, (s.value <> '') AS present`,
          [tenantId, key, value, keepStored],
        )) as Row[];
        return { present: rows[0]?.present === true };
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * updateSmtpSettings leg: allowlisted entries upserted
   * write-only in one tx, in the caller's (allowlist) order.
   * No value is ever returned.
   */
  async upsertSmtpSettings(
    tenantId: string,
    entries: readonly (readonly [string, string])[],
  ): Promise<void> {
    for (const [key, value] of entries) {
      if (!(SMTP_SETTING_KEYS as readonly string[]).includes(key)) {
        throw new Error(
          `Refusing non-SMTP system setting "${key}" on the ` +
            'secret-write SMTP path',
        );
      }
      if (typeof value !== 'string') {
        throw new Error(
          `Refusing non-string value for SMTP system setting "${key}"`,
        );
      }
    }
    if (entries.length === 0) return;
    await this.database.withTenant(
      tenantId,
      async (tx) => {
        for (const [key, value] of entries) {
          await tx.query(
            `INSERT INTO "SystemSetting" AS s ` +
              `(tenant_id, key, value, "updatedAt") ` +
              `VALUES ($1, $2, $3, ${NOW_UTC}) ` +
              `ON CONFLICT (tenant_id, key) DO UPDATE ` +
              `SET value = EXCLUDED.value, ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE s.tenant_id = $1 ` +
              `RETURNING s.key`,
            [tenantId, key, value],
          );
        }
      },
      WRITE_OPTIONS,
    );
  }
}
