import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet46-C secret residue —
 * 'courier-manager.legacy-credential-secret' (flag OFF,
 * fail-to-Prisma): the legacy CourierCredentials masked CRUD
 * in CourierManagerController, pinned on Prisma in
 * packet37-D's header (the multi-account/Steadfast-set
 * masked CRUD converted there; this single-row-per-courier
 * legacy surface stayed). Three routes, 6 Prisma sites:
 * - listCredentials: findMany + create-missing-defaults +
 *   findMany, masked to fieldsPresent in JS after loading
 *   every secret value.
 * - upsertCredentials: findFirst + upsert; blank secret =
 *   keep stored, merged in JS from the loaded row, response
 *   masked from the saved row (secrets included).
 * - setCourierEnabled: narrow update (already secret-free
 *   projection; converts with the slice so the legacy row
 *   has one owning closure).
 *
 * SECRET RULE (stricter than Prisma): secret columns and
 * the legacy credentials JSON are never selected or
 * returned. Presence (fieldsPresent) is computed in SQL
 * from the columns + JSON string fields; the blank=keep
 * merge is computed in SQL (supplied non-blank wins, else
 * the stored column stays), so a stored secret never
 * leaves PostgreSQL. Supplied secrets cross only as bound
 * parameters on the write itself, exactly as they reach
 * Prisma today. RETURNING / SELECT carry only the masked
 * shape the controller already returns. Nothing logs;
 * guard errors name fields, never values. Golden sentinel
 * asserts seeded + supplied secrets appear in no result
 * or log; unit spec asserts the SQL shape.
 *
 * PINNED on Prisma (secret-returning by design, separate
 * Boss-gated design): revealCredentials (eye-toggle returns
 * one courier's values), generateWebhookSecret (returns
 * the generated secret), and every resolve/dispatch/
 * webhook credential read that needs the real value for
 * the provider call.
 *
 * Whole-op tx: list seeding + read is one tx (Prisma:
 * autocommit creates then re-read; ON CONFLICT DO NOTHING
 * also closes its concurrent-seed unique-violation race —
 * hardening, same rows). Upsert is one statement, so the
 * keep-stored merge cannot race a concurrent save the way
 * Prisma's findFirst-then-upsert can. Enabled toggle is
 * one statement; a missing row maps to coded P2025, the
 * shape GlobalExceptionFilter already maps to 404.
 *
 * Parity / pinned divergences (flag-ON only):
 * - Presence trim is btrim over ASCII whitespace vs JS
 *   trim (all Unicode whitespace) — pathological stored
 *   values only.
 * - Non-string dto.mode / non-object credentials corners:
 *   the controller plan builder keeps only the shapes
 *   Prisma would store (string mode, non-empty object
 *   credentials); other shapes fall back to keep-stored
 *   where Prisma raises a validation error. Error-shape
 *   divergence only, no stored-row difference.
 * - Concurrent upsert of a brand-new courier serialises
 *   on the (tenant_id, courier) conflict target instead
 *   of one side erroring.
 *
 * SQL-first: parameterized pure SQL, explicit tenant_id =
 * $1 on every statement (defence in depth over withTenant
 * RLS; Prisma relies on RLS alone), conflict target
 * (tenant_id, courier) is the unique index, updatedAt
 * bumped explicitly (@updatedAt is client-side), ids
 * app-generated. Registry entry +
 * DRIZZLE_CLOSURE_COURIER_MANAGER_LEGACY_CREDENTIAL_SECRET
 * (+_TENANTS) companions are coordinator-owned at
 * integration; the ClosureKey cast goes away then.
 * Default OFF.
 */

export const COURIER_LEGACY_CREDENTIAL_SECRET_CLOSURE =
  'courier-manager.legacy-credential-secret';

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

// Packet61-G shadow read leg only (seedCouriers empty):
// read-only tx, masked projection, secrets never selected.
const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/**
 * Secret fields, mirroring the controller's SECRET_FIELDS.
 * Fixed allowlist constants — the only identifiers ever
 * interpolated into SQL below; never caller input.
 */
export const LEGACY_CREDENTIAL_SECRET_FIELDS = [
  'apiKey',
  'secretKey',
  'username',
  'password',
  'clientId',
  'clientSecret',
  'clientContext',
  'storeId',
  'shopId',
  'webhookSecret',
  'pathaoIntegrationSecret',
] as const;
export type LegacyCredentialSecretField =
  (typeof LEGACY_CREDENTIAL_SECRET_FIELDS)[number];

const TRIM_CHARS = `E' \\t\\n\\r\\f\\v'`;

/** Presence of one field: column or legacy-JSON string, non-blank. */
const presentExpr = (field: string): string =>
  `(btrim(COALESCE(c."${field}", ''), ${TRIM_CHARS}) <> '' OR ` +
  `(jsonb_typeof(c.credentials) = 'object' AND ` +
  `jsonb_typeof(c.credentials -> '${field}') = 'string' AND ` +
  `btrim(c.credentials ->> '${field}', ${TRIM_CHARS}) <> ''))`;

/** Masked projection: exactly maskCredentials' shape, in SQL. */
const MASKED_COLS =
  `c.id, c.courier, c.enabled, c.mode, ` +
  `ARRAY_REMOVE(ARRAY[` +
  LEGACY_CREDENTIAL_SECRET_FIELDS.map(
    (f) => `CASE WHEN ${presentExpr(f)} THEN '${f}' END`,
  ).join(', ') +
  `], NULL) AS "fieldsPresent", ` +
  `(c."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `(c."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

type Row = Record<string, unknown>;

export interface MaskedLegacyCredential {
  id: string;
  courier: string;
  enabled: boolean;
  mode: string;
  fieldsPresent: string[];
  createdAt: Date;
  updatedAt: Date;
}

/**
 * What the controller hands over for upsertCredentials:
 * only the values Prisma would store. Absent secret =
 * blank submission = keep stored; absent credentials =
 * keep stored JSON; absent enabled/mode = keep stored
 * (defaults on create).
 */
export interface LegacyCredentialUpsertPlan {
  enabled?: boolean;
  mode?: string;
  secrets: Partial<Record<LegacyCredentialSecretField, string>>;
  credentials?: unknown;
}

const toDate = (v: unknown): Date =>
  v instanceof Date ? v : new Date(v as string);

function mapMasked(r: Row): MaskedLegacyCredential {
  return {
    id: r.id as string,
    courier: r.courier as string,
    enabled: r.enabled as boolean,
    mode: r.mode as string,
    fieldsPresent: (r.fieldsPresent as string[] | null) ?? [],
    createdAt: toDate(r.createdAt),
    updatedAt: toDate(r.updatedAt),
  };
}

export function selectCourierLegacyCredentialSecret(
  repository: CourierLegacyCredentialSecretDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: CourierLegacyCredentialSecretDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(COURIER_LEGACY_CREDENTIAL_SECRET_CLOSURE, tenantId)
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "courier-manager.legacy-credential-secret" is ' +
        'enabled but DatabaseService is not wired into ' +
        'CourierManagerModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class CourierLegacyCredentialSecretDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * listCredentials whole-op: seed missing entitled
   * defaults, then the masked list ordered by courier
   * (entitlement filtering stays in the controller, as
   * today). One read-write tx.
   */
  async listMasked(
    tenantId: string,
    seedCouriers: readonly string[],
  ): Promise<MaskedLegacyCredential[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        if (seedCouriers.length > 0) {
          await tx.query(
            `INSERT INTO "CourierCredentials" AS c ` +
              `(tenant_id, id, courier, enabled, mode, credentials, ` +
              `"createdAt", "updatedAt") ` +
              `SELECT $1, seed.id, seed.courier, false, 'sandbox', ` +
              `'{}'::jsonb, ${NOW_UTC}, ${NOW_UTC} ` +
              `FROM unnest($2::text[], $3::text[]) AS seed(courier, id) ` +
              `ON CONFLICT (tenant_id, courier) DO NOTHING`,
            [tenantId, [...seedCouriers], seedCouriers.map(() => randomUUID())],
          );
        }
        const rows = (await tx.query(
          `SELECT ${MASKED_COLS} FROM "CourierCredentials" AS c ` +
            `WHERE c.tenant_id = $1 ORDER BY c.courier ASC`,
          [tenantId],
        )) as Row[];
        return rows.map(mapMasked);
      },
      // Empty seed list = pure masked read (packet61-G
      // shadow leg); seeding stays a write tx.
      seedCouriers.length > 0 ? WRITE_OPTIONS : READ_OPTIONS,
    );
  }

  /**
   * upsertCredentials whole-op: blank=keep merge in SQL,
   * masked RETURNING. Supplied secrets are write-only
   * bound parameters (header).
   */
  async upsertMasked(
    tenantId: string,
    courier: string,
    plan: LegacyCredentialUpsertPlan,
  ): Promise<MaskedLegacyCredential> {
    for (const [field, value] of Object.entries(plan.secrets)) {
      if (
        !(LEGACY_CREDENTIAL_SECRET_FIELDS as readonly string[]).includes(field)
      ) {
        throw new Error(
          `Refusing unknown legacy credential field "${field}" ` +
            'on the legacy-credential-secret path',
        );
      }
      if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(
          `Refusing blank/non-string supplied value for legacy ` +
            `credential field "${field}"; blank means keep-stored ` +
            'and must be omitted from the plan',
        );
      }
    }
    if (plan.enabled !== undefined && typeof plan.enabled !== 'boolean') {
      throw new Error(
        'Refusing non-boolean enabled on the ' +
          'legacy-credential-secret path',
      );
    }
    if (plan.mode !== undefined && typeof plan.mode !== 'string') {
      throw new Error(
        'Refusing non-string mode on the legacy-credential-secret path',
      );
    }

    const params: unknown[] = [
      tenantId,
      randomUUID(),
      courier,
      plan.enabled ?? null,
      plan.mode || null,
      plan.credentials === undefined ? null : JSON.stringify(plan.credentials),
    ];
    const secretParams = LEGACY_CREDENTIAL_SECRET_FIELDS.map((field) => {
      params.push(plan.secrets[field] ?? null);
      return `$${params.length}`;
    });
    const secretCols = LEGACY_CREDENTIAL_SECRET_FIELDS.map(
      (f) => `"${f}"`,
    ).join(', ');
    const secretUpdate = LEGACY_CREDENTIAL_SECRET_FIELDS.map(
      (f, i) => `"${f}" = COALESCE(${secretParams[i]}, c."${f}")`,
    ).join(', ');

    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `INSERT INTO "CourierCredentials" AS c ` +
            `(tenant_id, id, courier, enabled, mode, credentials, ` +
            `${secretCols}, "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, COALESCE($4, false), ` +
            `COALESCE($5, 'sandbox'), COALESCE($6::jsonb, '{}'::jsonb), ` +
            `${secretParams.join(', ')}, ${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT (tenant_id, courier) DO UPDATE SET ` +
            `enabled = COALESCE($4, c.enabled), ` +
            `mode = COALESCE($5, c.mode), ` +
            `credentials = CASE WHEN $6 IS NOT NULL THEN $6::jsonb ` +
            `WHEN c.credentials IS NULL OR c.credentials = 'null'::jsonb ` +
            `THEN '{}'::jsonb ELSE c.credentials END, ` +
            `${secretUpdate}, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE c.tenant_id = $1 ` +
            `RETURNING ${MASKED_COLS}`,
          params,
        )) as Row[];
        return mapMasked(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /** setCourierEnabled: narrow write, coded P2025 on missing row. */
  async setEnabled(
    tenantId: string,
    courier: string,
    enabled: boolean,
  ): Promise<{ courier: string; enabled: boolean }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `UPDATE "CourierCredentials" AS c ` +
            `SET enabled = $3, "updatedAt" = ${NOW_UTC} ` +
            `WHERE c.tenant_id = $1 AND c.courier = $2 ` +
            `RETURNING c.courier, c.enabled`,
          [tenantId, courier, enabled],
        )) as Row[];
        if (rows.length === 0) {
          const err = new Error('Record to update not found.') as Error & {
            code: string;
          };
          err.code = 'P2025';
          throw err;
        }
        return {
          courier: rows[0].courier as string,
          enabled: rows[0].enabled as boolean,
        };
      },
      WRITE_OPTIONS,
    );
  }
}
