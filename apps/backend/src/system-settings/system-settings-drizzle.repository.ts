import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle SAFE read path for system-settings (packet13-B,
 * dual-path flag-off, tags pattern).
 *
 * SECRET BOUNDARY — the reason this repository is shaped the
 * way it is: SystemSetting rows hold live credentials
 * (smtp_pass, storage_r2_secret_key, courier/marketing API
 * keys, tracking access tokens, …). This repository NEVER
 * reads a secret-bearing key:
 * - settingsByKeys / settingValue take an explicit key list
 *   and REFUSE (throw) any key matching the controller's
 *   secret pattern (isSecretSettingKey's regex, mirrored
 *   here so the repository cannot be wired to a secret even
 *   by a future caller) or the tracking-token keys the
 *   pattern alone would miss. Only the allowlisted branding/
 *   PWA keys, menu_config and inventory_enabled are wired.
 * - No "all settings" method exists here at all.
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma
 * with their existing redaction untouched:
 * - getAll (GET /system-settings): reads EVERY setting incl.
 *   secrets, redacts in the controller. Excluded HERE — packet43-C
 *   converts it presence-only in
 *   system-settings-secret-presence-drizzle.repository.ts
 *   ('system-settings.secret-presence'), where secret values are
 *   never selected. This repository still refuses secret keys.
 * - getStorefrontConfig's settings dump: same all-rows read,
 *   uses tracking_meta_access_token internally. Excluded.
 *   Only its non-secret sub-reads convert (shipping options/
 *   zones, payment options, footer refs below).
 * - getSmtpSettings / testSmtp: smtp_pass. Excluded.
 * - getStorageConfig: StorageService config carries the R2
 *   secret key (redacted in the response). Excluded, and it
 *   lives outside this module anyway.
 * - Secret-bearing writes and every read inside a write
 *   closure: set() legs for secret keys and
 *   updateSmtpSettings convert write-only under
 *   'system-settings.secret-write' (packet44-C, separate
 *   repository — this one still refuses secret keys);
 *   tracking_meta_destinations (embedded access tokens)
 *   converts presence/write-only in packet45-C
 *   ('system-settings.tracking-destination-secret',
 *   separate repository); loadFooterState's one-time
 *   footer-migration upsert (exactly-once write-in-read,
 *   best-effort) stay Prisma.
 *
 * Writes (packet20i, 'system-settings.writes'): ONLY the
 * set() final upsert leg for NON-secret config keys
 * (upsertSetting below; secret keys refused at repository
 * level by the same guard as reads). Controller-side
 * validation/authz/media-sync/indexing-guard/menu-ref
 * checks are unchanged on both paths and were never atomic
 * with the upsert on Prisma (no tx), so no closure splits.
 * Conflict target (tenant_id, key) is the PK — tenant-
 * scoped by construction. updatedAt bumped explicitly
 * (@updatedAt is client-side; no trigger yet).
 *
 * Converted reads:
 * - settingsByKeys: getPublicBranding (19 allowlisted keys),
 *   adminPwaBranding (7 allowlisted keys).
 * - settingValue: getFooterConfig's menu_config row,
 *   getInventoryEnabled's inventory_enabled row.
 * - footerPages / footerPagesByIds / footerCategoriesByIds /
 *   footerBrandsByIds: loadFooterState + getFooterConfig
 *   defaults (CmsPage/Category/Brand selects, no secrets).
 * - activeShippingOptions / activeShippingZones /
 *   paymentOptions: getStorefrontConfig sub-reads (amounts
 *   are Decimal, mapped via Prisma.Decimal from ::text,
 *   never a float; the controller's Number(amount) shaping
 *   is unchanged on both paths).
 *
 * Why parameterized pure SQL on tx.query instead of the
 * Drizzle query builder: Boss's SQL-first principle
 * (DECISIONS.md, PLAN-v3 §1.5) — $1-placeholder SQL is the
 * shared truth a future Rust/SQLx service reuses verbatim.
 * TIMESTAMP(3) without time zone is read with
 * `AT TIME ZONE 'UTC'` (Prisma's wall-time-as-UTC reading on
 * any host TZ); enum labels are pinned ::text; JSONB
 * (CmsPage.config, ShippingZoneGroup.districts) passes
 * through as pg parses it, the same JS values Prisma
 * returns. IN-lists bind as arrays (= ANY($n)); an empty
 * id/key list short-circuits to [] without a query (Prisma
 * `in: []` matches nothing — same result).
 *
 * Ordering: where Prisma specified none (settings by key,
 * footer pages/refs, shipping zones, payment options) an id
 * (or key, for settings) ASC order stabilises the result —
 * it can only order rows Prisma's order leaves unspecified;
 * every caller builds a map or resolves refs by id, except
 * footer starter/migration derivation, which is order-
 * sensitive only in previously-unspecified ways. Shipping
 * options keep Prisma's sortOrder asc + id tiebreaker.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation
 * policy) AND every query carries an explicit
 * tenant_id = $1 predicate. The tenantId argument must come
 * from requireTenantId() (validated request context), never
 * from request input. Note the Prisma path has NO tenant
 * filter in the query itself — it relies on RLS alone; the
 * explicit predicates here only narrow to the same rows.
 *
 * Failure contract: errors surface to the caller (the
 * controller's existing try/catch + safe() wrappers around
 * the storefront/footer sub-reads swallow query errors
 * exactly as they swallowed Prisma errors; selection/
 * misconfiguration errors are raised before those wrappers).
 * There is no silent fallback to Prisma on a Drizzle error —
 * flipping the 'system-settings.reads' closure flag off is
 * the rollback. Selection lives in SystemSettingsController
 * via ClosureFlagsService; this repository is flag-agnostic.
 */

/**
 * Mirror of the controller's SECRET_SETTING_KEY_RE
 * (system-settings.controller.ts) plus the tracking keys it
 * redacts separately. Keep in sync: this guard is the
 * repository-level guarantee that no secret value is ever
 * read on the Drizzle path.
 */
const SECRET_SETTING_KEY_RE =
  /(secret|password|passwd|_pass$|access_token|api_key|private_key|credential)/i;

const SECRET_SETTING_KEYS = new Set([
  'tracking_meta_access_token',
  'tracking_tiktok_access_token',
  'tracking_ga4_api_secret',
  'tracking_meta_destinations',
]);

/** True when a setting key must never be read by this repository. */
export function isSecretSettingKeyGuard(key: string): boolean {
  return SECRET_SETTING_KEY_RE.test(key) || SECRET_SETTING_KEYS.has(key);
}

function assertSafeKeys(keys: readonly string[]): void {
  for (const key of keys) {
    if (isSecretSettingKeyGuard(key)) {
      throw new Error(
        `Refusing to read secret-bearing system setting "${key}" ` +
          'on the Drizzle path; secret reads stay on Prisma',
      );
    }
  }
}

function assertSafeWriteKey(key: string): void {
  if (isSecretSettingKeyGuard(key)) {
    throw new Error(
      `Refusing to write secret-bearing system setting "${key}" ` +
        'on the Drizzle path; secret writes stay on Prisma',
    );
  }
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

/** Exact decimal string -> Prisma.Decimal, never via float. */
function toPrismaDecimal(value: unknown): Prisma.Decimal {
  if (value instanceof Prisma.Decimal) return value;
  if (typeof value !== 'string') {
    throw new Error(
      `Expected DECIMAL wire value as string, got ${typeof value}; ` +
        'refusing to map money through a non-string value',
    );
  }
  return new Prisma.Decimal(value);
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

type Row = Record<string, unknown>;

/** Full SystemSetting row shape, Prisma model order. */
export interface SystemSettingRow {
  tenantId: string;
  key: string;
  value: string;
  updatedAt: Date;
}

function mapSettingRow(row: Row): SystemSettingRow {
  return {
    tenantId: row.tenantId as string,
    key: row.key as string,
    value: row.value as string,
    updatedAt: toDate(row.updatedAt),
  };
}

const SETTING_COLUMNS =
  `tenant_id AS "tenantId", key, value, ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

/** Footer CmsPage select shape (controller pageSelect order). */
export interface FooterPageRow {
  id: string;
  slug: string;
  title: string;
  type: string;
  isActive: boolean;
  showInFooter: boolean;
  sortOrder: number;
  content: string;
  config: unknown;
}

const FOOTER_PAGE_COLUMNS =
  `id, slug, title, type, "isActive", "showInFooter", ` +
  `"sortOrder", content, config`;

function mapFooterPageRow(row: Row): FooterPageRow {
  return {
    id: row.id as string,
    slug: row.slug as string,
    title: row.title as string,
    type: row.type as string,
    isActive: row.isActive as boolean,
    showInFooter: row.showInFooter as boolean,
    sortOrder: row.sortOrder as number,
    content: row.content as string,
    config: row.config ?? null,
  };
}

/** Footer Category/Brand ref select shape. */
export interface FooterEntityRow {
  id: string;
  name: string;
  slug: string;
  isActive: boolean;
}

function mapFooterEntityRow(row: Row): FooterEntityRow {
  return {
    id: row.id as string,
    name: row.name as string,
    slug: row.slug as string,
    isActive: row.isActive as boolean,
  };
}

export class SystemSettingsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Allowlisted settings by key. Throws before any query if
   * a secret-bearing key is requested (see header).
   */
  async settingsByKeys(
    tenantId: string,
    keys: readonly string[],
  ): Promise<SystemSettingRow[]> {
    assertSafeKeys(keys);
    if (keys.length === 0) return [];
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${SETTING_COLUMNS} FROM "SystemSetting" ` +
            `WHERE tenant_id = $1 AND key = ANY($2::text[]) ` +
            `ORDER BY key ASC`,
          [tenantId, [...keys]],
        );
        return rows.map(mapSettingRow);
      },
      READ_OPTIONS,
    );
  }

  /** One allowlisted setting by key, or null. Secret keys throw. */
  async settingValue(
    tenantId: string,
    key: string,
  ): Promise<SystemSettingRow | null> {
    assertSafeKeys([key]);
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${SETTING_COLUMNS} FROM "SystemSetting" ` +
            `WHERE tenant_id = $1 AND key = $2 LIMIT 1`,
          [tenantId, key],
        );
        return rows.length > 0 ? mapSettingRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /** Every footer page ref (loadFooterState migration/defaults). */
  async footerPages(tenantId: string): Promise<FooterPageRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${FOOTER_PAGE_COLUMNS} FROM "CmsPage" ` +
            `WHERE tenant_id = $1 ORDER BY id ASC`,
          [tenantId],
        );
        return rows.map(mapFooterPageRow);
      },
      READ_OPTIONS,
    );
  }

  /** Footer page refs by id set. Empty set = no query, []. */
  async footerPagesByIds(
    tenantId: string,
    ids: readonly string[],
  ): Promise<FooterPageRow[]> {
    if (ids.length === 0) return [];
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${FOOTER_PAGE_COLUMNS} FROM "CmsPage" ` +
            `WHERE tenant_id = $1 AND id = ANY($2::text[]) ` +
            `ORDER BY id ASC`,
          [tenantId, [...ids]],
        );
        return rows.map(mapFooterPageRow);
      },
      READ_OPTIONS,
    );
  }

  /** Footer category refs by id set. Empty set = no query, []. */
  async footerCategoriesByIds(
    tenantId: string,
    ids: readonly string[],
  ): Promise<FooterEntityRow[]> {
    if (ids.length === 0) return [];
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id, name, slug, "isActive" FROM "Category" ` +
            `WHERE tenant_id = $1 AND id = ANY($2::text[]) ` +
            `ORDER BY id ASC`,
          [tenantId, [...ids]],
        );
        return rows.map(mapFooterEntityRow);
      },
      READ_OPTIONS,
    );
  }

  /** Footer brand refs by id set. Empty set = no query, []. */
  async footerBrandsByIds(
    tenantId: string,
    ids: readonly string[],
  ): Promise<FooterEntityRow[]> {
    if (ids.length === 0) return [];
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id, name, slug, "isActive" FROM "Brand" ` +
            `WHERE tenant_id = $1 AND id = ANY($2::text[]) ` +
            `ORDER BY id ASC`,
          [tenantId, [...ids]],
        );
        return rows.map(mapFooterEntityRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Active shipping options, sortOrder asc (storefront
   * config). amount stays Prisma.Decimal; the controller's
   * Number(amount) shaping is shared by both paths.
   */
  async activeShippingOptions(tenantId: string): Promise<
    {
      id: string;
      name: string;
      amount: Prisma.Decimal;
      sortOrder: number;
    }[]
  > {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id, name, amount::text AS amount, "sortOrder" ` +
            `FROM "ShippingOption" ` +
            `WHERE tenant_id = $1 AND "isActive" = $2 ` +
            `ORDER BY "sortOrder" ASC, id ASC`,
          [tenantId, true],
        );
        return rows.map((row) => ({
          id: row.id as string,
          name: row.name as string,
          amount: toPrismaDecimal(row.amount),
          sortOrder: row.sortOrder as number,
        }));
      },
      READ_OPTIONS,
    );
  }

  /** Active shipping zone groups (storefront config). */
  async activeShippingZones(tenantId: string): Promise<
    {
      id: string;
      type: string;
      amount: Prisma.Decimal | null;
      districts: unknown;
      label: string | null;
    }[]
  > {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id, type, amount::text AS amount, districts, label ` +
            `FROM "ShippingZoneGroup" ` +
            `WHERE tenant_id = $1 AND "isActive" = $2 ` +
            `ORDER BY id ASC`,
          [tenantId, true],
        );
        return rows.map((row) => ({
          id: row.id as string,
          type: row.type as string,
          amount:
            row.amount === null || row.amount === undefined
              ? null
              : toPrismaDecimal(row.amount),
          districts: row.districts ?? null,
          label: (row.label as string | null) ?? null,
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * Non-secret config upsert (packet20i write leg): INSERT
   * ... ON CONFLICT (tenant_id, key) DO UPDATE in one
   * read-write tx, RETURNING the full Prisma row shape.
   * Secret-bearing keys throw before any query — they stay
   * on Prisma even when 'system-settings.writes' is on.
   */
  async upsertSetting(
    tenantId: string,
    key: string,
    value: string,
  ): Promise<SystemSettingRow> {
    assertSafeWriteKey(key);
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `INSERT INTO "SystemSetting" AS s ` +
            `(tenant_id, key, value, "updatedAt") ` +
            `VALUES ($1, $2, $3, ${NOW_UTC}) ` +
            `ON CONFLICT (tenant_id, key) DO UPDATE ` +
            `SET value = EXCLUDED.value, "updatedAt" = ${NOW_UTC} ` +
            `WHERE s.tenant_id = $1 ` +
            `RETURNING s.tenant_id AS "tenantId", s.key, s.value, ` +
            `(s."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
          [tenantId, key, value],
        );
        return mapSettingRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /** Checkout payment options (storefront config). */
  async paymentOptions(
    tenantId: string,
  ): Promise<{ type: string; enabled: boolean }[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT type::text AS type, enabled FROM "PaymentOption" ` +
            `WHERE tenant_id = $1 ORDER BY id ASC`,
          [tenantId],
        );
        return rows.map((row) => ({
          type: row.type as string,
          enabled: row.enabled as boolean,
        }));
      },
      READ_OPTIONS,
    );
  }
}
