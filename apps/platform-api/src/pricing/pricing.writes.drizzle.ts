import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import BigNumber from 'bignumber.js';
import {
  mintOperatorContext,
  type ClosureFlagsService,
  type PlatformAuditDescriptor,
  type PlatformDatabaseService,
  type PlatformPurpose,
  type PlatformRole,
  type PlatformTx,
} from '../database';
import { Prisma } from '../generated/prisma/client';
import type { AddOnRow } from './add-ons.drizzle';
import type { CommercialConfigRow } from './commercial-config.drizzle';
import type { PricingActor } from './pricing-reads';
import type {
  BlockingTenantRow,
  PricingOverrideRow,
} from './pricing.drizzle';
import type { RateCardRow } from './rate-card.drizzle';

/**
 * Drizzle/SQL-first SAFE write path for pricing (platform P5-C;
 * follows the billing.writes P5-A / blog.writes P4 pattern). Pure
 * functions on a PlatformTx minted via withPlatform; parameterized
 * pure SQL only ($1 placeholders, Rust/SQLx-shareable), whole
 * logical operation per tx (guard reads, mutation, response shape
 * on the same handle), D1 audit descriptor inserted by the facade
 * in the same tx fail-closed. The Prisma path keeps its
 * post-commit AuditService.record() byte-identical; the SQL path
 * never calls it. External effects (tenant entitlement refresh
 * push) stay after commit in the services, never inside the tx.
 *
 * Two closures, split by controller write roles (defence-in-depth
 * purpose roles must never widen a SUPERADMIN-only surface):
 * - `pricing.writes` / purpose `pricing.write`
 *   (SUPERADMIN/BILLING): add-on catalogue create/update/archive,
 *   tenant pricing-override set/delete, tenant blocking-override
 *   set/delete.
 * - `pricing-config.writes` / purpose `pricing-config.write`
 *   (SUPERADMIN only): commercial-config propose (DRAFT insert) /
 *   cancel / reject, rate-card createVersion (DRAFT + entries) /
 *   publish-to-SCHEDULED branch, provider-basket recordPrice.
 *
 * COORDINATOR INTEGRATION (shared files, not edited here):
 * register both closures + env pass-throughs OFF
 * (PLATFORM_DRIZZLE_CLOSURE_PRICING_WRITES +
 * PLATFORM_DRIZZLE_CLOSURE_PRICING_CONFIG_WRITES + both keys in
 * PLATFORM_DRIZZLE_CLOSURES in compose/.env.example/platform
 * .env.example/portainer), purposes `pricing.write`
 * (SUPERADMIN/BILLING) and `pricing-config.write` (SUPERADMIN)
 * with default + allowlisted operationClass 'write' ONLY (money
 * stays pinned), and add exact `bignumber.js@11.1.5` to
 * apps/platform-api/package.json dependencies (DEC-13; present in
 * the workspace root tree today, not yet a platform-api dep —
 * billing.writes already imports it the same way). The casts
 * below compile pre-registration; pre-registration the flag check
 * fails to Prisma (snapshot guard) and the purpose mint throws.
 *
 * PINNED PRISMA (money posting / credit-debit / exactly-once /
 * entitlement effect, not provably safe in this batch): add-on
 * attach/confirm/detach/convertFromFeature (subscription
 * entitlement + proration invoices), purchases create/cancel
 * (invoice posting/void + effect claim), ceiling checkTenant
 * (mid-cycle invoice exactly-once), commercial-config
 * approve/activate/activateDue/previewCascade (cascade run rows +
 * global config activation/supersede), rate-card publish-to-
 * ACTIVE branch + activateDue (global rate activation/supersede),
 * max-held recordSnapshot/snapshotPricedLimits (system metering
 * gauge feeding priced-limit billing; no operator identity),
 * margin (read-only), basket sendStaleReminders (external mail;
 * audit-only write after send).
 *
 * Money: DTO amounts arrive as JS numbers. They enter exact
 * arithmetic via their shortest round-trip decimal text into
 * bignumber.js and are rounded ONCE, HALF_UP, at the persist
 * boundary to the column scale (price/amountBdt/overhead 2dp,
 * override value 4dp, pct/multiples 2dp, rate unit costs 6dp,
 * drift 4dp), then bound as text ::numeric — never float
 * arithmetic, never Number() on a DB decimal (returned via
 * Prisma.Decimal exactly like pricing.reads). Non-finite input
 * throws BadRequest (invalid-input-only divergence).
 *
 * Identity: operator writes require {id, role} threaded from the
 * guard-authenticated user; a bare actorId string fails closed
 * when the flag is on (domains.writes precedent). FLIP BLOCKER
 * outside this batch's scope: billing/quotes.service accept()
 * calls PricingService.setOverride with a bare actorId — thread
 * the operator actor there (or convert quotes-accept first)
 * before enabling pricing.writes, else quote acceptance fails
 * closed at the override step.
 *
 * Parity: same validation order/messages/exceptions as the
 * Prisma path; state transitions are conditional updates with
 * affected-count assertion where the Prisma path read-then-
 * updated (stronger, same errors); version allocation
 * (commercial-config/rate-card) is advisory-xact-lock + max+1
 * inside the tx (the Prisma path races the unique index);
 * SQLSTATE 23505/23503 rethrown P2002/P2003-shaped; ids are
 * randomUUID() inside the closure; createdAt/updatedAt bound as
 * one JS `now` wall-time text into timestamp(3).
 */

export const PRICING_WRITES_CLOSURE = 'pricing.writes' as const;
export const PRICING_WRITE_PURPOSE = 'pricing.write' as const;
export const PRICING_CONFIG_WRITES_CLOSURE =
  'pricing-config.writes' as const;
export const PRICING_CONFIG_WRITE_PURPOSE =
  'pricing-config.write' as const;

export interface PricingWriteDeps {
  platformDb?: PlatformDatabaseService;
  closureFlags?: ClosureFlagsService;
}

/** Flag check, fail-to-Prisma (billing.writes snapshot guard). */
export function pricingWritesEnabled(
  deps: PricingWriteDeps,
  closure: string,
): boolean {
  if (!deps.platformDb || !deps.closureFlags) return false;
  const known = deps.closureFlags
    .snapshot()
    .some((state) => state.key === closure);
  return known && deps.closureFlags.isEnabled(closure as never);
}

/** Run one pricing write closure with its D1 audit descriptor. */
export function runPricingWrite<T>(
  deps: PricingWriteDeps,
  purpose: string,
  actor: PricingActor | undefined,
  audit:
    | PlatformAuditDescriptor
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    | ((result: any) => PlatformAuditDescriptor),
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  if (!actor?.id || !actor?.role) {
    throw new BadRequestException(
      'Operator identity with role is required for this write',
    );
  }
  const ctx = mintOperatorContext({
    operatorId: actor.id,
    role: actor.role as PlatformRole,
    purpose: purpose as PlatformPurpose,
    operationClass: 'write',
  });
  return deps.platformDb!.withPlatform(ctx, fn, {
    audit: audit as PlatformAuditDescriptor | ((result: T) => PlatformAuditDescriptor),
  });
}

/**
 * Exact decimal text for a numeric bind: bignumber from the
 * number's decimal text, rounded once HALF_UP to the column
 * scale (DEC-13).
 */
export function decimalText(value: number, decimalPlaces: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new BadRequestException('Amount must be a finite number');
  }
  return new BigNumber(String(value))
    .decimalPlaces(decimalPlaces, BigNumber.ROUND_HALF_UP)
    .toFixed(decimalPlaces);
}

function decimalTextOrNull(
  value: number | null | undefined,
  decimalPlaces: number,
): string | null {
  return value === null || value === undefined
    ? null
    : decimalText(value, decimalPlaces);
}

/** Wall-time text for timestamp(3) binds (blog.writes convention). */
function wallTime(value: Date): string {
  return value.toISOString().replace('Z', '');
}

function mapPgError(err: unknown): unknown {
  if (!err || typeof err !== 'object') return err;
  const code = (err as { code?: unknown }).code;
  if (code !== '23505' && code !== '23503') return err;
  const constraint = (err as { constraint?: unknown }).constraint;
  const shaped = new Error(
    code === '23505'
      ? 'Unique constraint failed'
      : 'Foreign key constraint failed',
  ) as Error & { code: string; meta: { target?: string } };
  shaped.code = code === '23505' ? 'P2002' : 'P2003';
  shaped.meta = typeof constraint === 'string' ? { target: constraint } : {};
  return shaped;
}

async function query<T extends Record<string, unknown>>(
  tx: PlatformTx,
  text: string,
  params: readonly unknown[] = [],
): Promise<T[]> {
  try {
    return await tx.query<T>(text, params);
  } catch (err) {
    throw mapPgError(err);
  }
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

function decOrNull(value: unknown): Prisma.Decimal | null {
  return value === null || value === undefined
    ? null
    : new Prisma.Decimal(value as string);
}

/** Tenant {id, slug} guard read inside the write tx. */
export async function tenantSlugById(
  tx: PlatformTx,
  tenantId: string,
): Promise<{ id: string; slug: string } | null> {
  const rows = await query(
    tx,
    'SELECT id, slug FROM "Tenant" WHERE id = $1 LIMIT 1',
    [tenantId],
  );
  return rows.length > 0
    ? { id: rows[0].id as string, slug: rows[0].slug as string }
    : null;
}

// ── Add-ons (catalogue only; attach/detach pinned) ─────────────

const ADDON_RETURNING =
  'id, slug, name, description, price::text AS price, currency, ' +
  'interval, "intervalDays", features, limits, "isActive", ' +
  '"isPublic", "sortOrder", metering, ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function mapAddOn(row: Record<string, unknown>): AddOnRow {
  return {
    id: row.id as string,
    slug: row.slug as string,
    name: row.name as string,
    description: row.description as string | null,
    price: new Prisma.Decimal(row.price as string),
    currency: row.currency as string,
    interval: row.interval as string,
    intervalDays: row.intervalDays as number | null,
    features: (row.features as string[]) ?? [],
    limits: row.limits,
    isActive: row.isActive as boolean,
    isPublic: row.isPublic as boolean,
    sortOrder: row.sortOrder as number,
    metering: row.metering ?? null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export async function addOnBySlug(
  tx: PlatformTx,
  slug: string,
): Promise<AddOnRow | null> {
  const rows = await query(
    tx,
    `SELECT ${ADDON_RETURNING} FROM "AddOn" WHERE slug = $1 LIMIT 1`,
    [slug],
  );
  return rows.length > 0 ? mapAddOn(rows[0]) : null;
}

export interface AddOnCreateData {
  slug: string;
  name: string;
  description: string | null;
  price: number;
  currency: string;
  interval: string;
  intervalDays: number | null;
  features: string[];
  limits: unknown;
  isPublic: boolean;
  sortOrder: number;
  metering: unknown;
}

export async function insertAddOn(
  tx: PlatformTx,
  data: AddOnCreateData,
): Promise<AddOnRow> {
  const now = wallTime(new Date());
  const rows = await query(
    tx,
    'INSERT INTO "AddOn" (id, slug, name, description, price, ' +
      'currency, interval, "intervalDays", features, limits, ' +
      '"isActive", "isPublic", "sortOrder", metering, ' +
      '"createdAt", "updatedAt") VALUES ' +
      '($1, $2, $3, $4, $5::numeric, $6, $7::"BillingInterval", ' +
      '$8, $9, $10::jsonb, true, $11, $12, $13::jsonb, ' +
      `$14::timestamp, $15::timestamp) RETURNING ${ADDON_RETURNING}`,
    [
      randomUUID(),
      data.slug,
      data.name,
      data.description,
      decimalText(data.price, 2),
      data.currency,
      data.interval,
      data.intervalDays,
      data.features,
      JSON.stringify(data.limits ?? {}),
      data.isPublic,
      data.sortOrder,
      data.metering === null || data.metering === undefined
        ? null
        : JSON.stringify(data.metering),
      now,
      now,
    ],
  );
  return mapAddOn(rows[0]);
}

/** Whitelist patch; undefined = untouched (plans.writes shape). */
export interface AddOnPatch {
  name?: string;
  description?: string | null;
  price?: number;
  currency?: string;
  interval?: string;
  intervalDays?: number | null;
  features?: string[];
  limits?: unknown;
  isPublic?: boolean;
  isActive?: boolean;
  sortOrder?: number;
  metering?: unknown;
}

export async function updateAddOn(
  tx: PlatformTx,
  id: string,
  patch: AddOnPatch,
): Promise<AddOnRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const bind = (column: string, value: unknown, cast = '') => {
    params.push(value);
    sets.push(`"${column}" = $${params.length}${cast}`);
  };
  if (patch.name !== undefined) bind('name', patch.name);
  if (patch.description !== undefined) bind('description', patch.description);
  if (patch.price !== undefined)
    bind('price', decimalText(patch.price, 2), '::numeric');
  if (patch.currency !== undefined) bind('currency', patch.currency);
  if (patch.interval !== undefined)
    bind('interval', patch.interval, '::"BillingInterval"');
  if (patch.intervalDays !== undefined)
    bind('intervalDays', patch.intervalDays);
  if (patch.features !== undefined) bind('features', patch.features);
  if (patch.limits !== undefined)
    bind('limits', JSON.stringify(patch.limits), '::jsonb');
  if (patch.isPublic !== undefined) bind('isPublic', patch.isPublic);
  if (patch.isActive !== undefined) bind('isActive', patch.isActive);
  if (patch.sortOrder !== undefined) bind('sortOrder', patch.sortOrder);
  if (patch.metering !== undefined)
    bind(
      'metering',
      patch.metering === null ? null : JSON.stringify(patch.metering),
      '::jsonb',
    );
  bind('updatedAt', wallTime(new Date()), '::timestamp');
  params.push(id);
  const rows = await query(
    tx,
    `UPDATE "AddOn" SET ${sets.join(', ')} WHERE id = $${params.length} ` +
      `RETURNING ${ADDON_RETURNING}`,
    params,
  );
  return rows.length > 0 ? mapAddOn(rows[0]) : null;
}

// ── Tenant pricing / blocking overrides ────────────────────────

const OVERRIDE_RETURNING =
  'id, "tenantId", key, value::text AS value, note, "createdBy", ' +
  '"updatedBy", ("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function mapOverride(row: Record<string, unknown>): PricingOverrideRow {
  return {
    id: row.id as string,
    tenantId: row.tenantId as string,
    key: row.key as string,
    value: new Prisma.Decimal(row.value as string),
    note: row.note as string | null,
    createdBy: row.createdBy as string | null,
    updatedBy: row.updatedBy as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export async function pricingOverrideByKey(
  tx: PlatformTx,
  tenantId: string,
  key: string,
): Promise<PricingOverrideRow | null> {
  const rows = await query(
    tx,
    `SELECT ${OVERRIDE_RETURNING} FROM "TenantPricingOverride" ` +
      'WHERE "tenantId" = $1 AND key = $2 LIMIT 1',
    [tenantId, key],
  );
  return rows.length > 0 ? mapOverride(rows[0]) : null;
}

/** Prisma upsert parity: createdBy on insert only, updatedBy on update only. */
export async function upsertPricingOverride(
  tx: PlatformTx,
  data: {
    tenantId: string;
    key: string;
    value: number;
    note: string | null;
    actorId: string | null;
  },
): Promise<PricingOverrideRow> {
  const now = wallTime(new Date());
  const rows = await query(
    tx,
    'INSERT INTO "TenantPricingOverride" (id, "tenantId", key, ' +
      'value, note, "createdBy", "updatedBy", "createdAt", ' +
      '"updatedAt") VALUES ($1, $2, $3, $4::numeric, $5, $6, ' +
      'NULL, $7::timestamp, $8::timestamp) ' +
      'ON CONFLICT ("tenantId", key) DO UPDATE SET ' +
      'value = EXCLUDED.value, note = EXCLUDED.note, ' +
      '"updatedBy" = $9, "updatedAt" = EXCLUDED."updatedAt" ' +
      `RETURNING ${OVERRIDE_RETURNING}`,
    [
      randomUUID(),
      data.tenantId,
      data.key,
      decimalText(data.value, 4),
      data.note,
      data.actorId,
      now,
      now,
      data.actorId,
    ],
  );
  return mapOverride(rows[0]);
}

export async function deletePricingOverride(
  tx: PlatformTx,
  tenantId: string,
  key: string,
): Promise<boolean> {
  const rows = await query(
    tx,
    'DELETE FROM "TenantPricingOverride" ' +
      'WHERE "tenantId" = $1 AND key = $2 RETURNING id',
    [tenantId, key],
  );
  return rows.length > 0;
}

export type BlockingOverrideRow = NonNullable<
  BlockingTenantRow['blockingOverride']
>;

const BLOCKING_RETURNING =
  '"tenantId", mode, "blockedAreas", note, "createdBy", ' +
  '"updatedBy", ("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function mapBlocking(row: Record<string, unknown>): BlockingOverrideRow {
  return {
    tenantId: row.tenantId as string,
    mode: row.mode as string,
    blockedAreas: (row.blockedAreas as string[]) ?? [],
    note: row.note as string | null,
    createdBy: row.createdBy as string | null,
    updatedBy: row.updatedBy as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export async function blockingOverrideByTenant(
  tx: PlatformTx,
  tenantId: string,
): Promise<BlockingOverrideRow | null> {
  const rows = await query(
    tx,
    `SELECT ${BLOCKING_RETURNING} FROM "TenantBlockingOverride" ` +
      'WHERE "tenantId" = $1 LIMIT 1',
    [tenantId],
  );
  return rows.length > 0 ? mapBlocking(rows[0]) : null;
}

export async function upsertBlockingOverride(
  tx: PlatformTx,
  data: {
    tenantId: string;
    mode: string;
    blockedAreas: string[];
    note: string | null;
    actorId: string | null;
  },
): Promise<BlockingOverrideRow> {
  const now = wallTime(new Date());
  const rows = await query(
    tx,
    'INSERT INTO "TenantBlockingOverride" ("tenantId", mode, ' +
      '"blockedAreas", note, "createdBy", "updatedBy", ' +
      '"createdAt", "updatedAt") VALUES ' +
      '($1, $2, $3, $4, $5, NULL, $6::timestamp, $7::timestamp) ' +
      'ON CONFLICT ("tenantId") DO UPDATE SET ' +
      'mode = EXCLUDED.mode, "blockedAreas" = EXCLUDED."blockedAreas", ' +
      'note = EXCLUDED.note, "updatedBy" = $8, ' +
      '"updatedAt" = EXCLUDED."updatedAt" ' +
      `RETURNING ${BLOCKING_RETURNING}`,
    [
      data.tenantId,
      data.mode,
      data.blockedAreas,
      data.note,
      data.actorId,
      now,
      now,
      data.actorId,
    ],
  );
  return mapBlocking(rows[0]);
}

export async function deleteBlockingOverride(
  tx: PlatformTx,
  tenantId: string,
): Promise<boolean> {
  const rows = await query(
    tx,
    'DELETE FROM "TenantBlockingOverride" WHERE "tenantId" = $1 ' +
      'RETURNING "tenantId"',
    [tenantId],
  );
  return rows.length > 0;
}

// ── Commercial config (propose/cancel/reject only) ─────────────

const CONFIG_RETURNING =
  'id, version, status, ' +
  '("effectiveFrom" AT TIME ZONE \'UTC\') AS "effectiveFrom", ' +
  '("effectiveTo" AT TIME ZONE \'UTC\') AS "effectiveTo", ' +
  '"changeReason", immediate, "emergencyReason", "selfApproved", ' +
  '"supersedesVersion", "createdById", "approvedById", ' +
  '"minimumMarginPct"::text AS "minimumMarginPct", ' +
  '"safetyBufferPct"::text AS "safetyBufferPct", ' +
  '"tierMarginPct"::text AS "tierMarginPct", ' +
  '"absoluteMarginFloorPct"::text AS "absoluteMarginFloorPct", ' +
  '"defaultOverageMode", ' +
  '"defaultSoftCeilingMultiple"::text AS "defaultSoftCeilingMultiple", ' +
  '"defaultHardCeilingMultiple"::text AS "defaultHardCeilingMultiple", ' +
  '"consistencyDivergencePct"::text AS "consistencyDivergencePct", ' +
  '"overrideDefaultExpiryDays", ' +
  '"paygIdleRatioAssumptionPct"::text AS "paygIdleRatioAssumptionPct", ' +
  '"paygDormancyDays", "configChangeGraceDays", "vatMode", ' +
  '"vatRatePct"::text AS "vatRatePct", ' +
  '"overheadBudgetBdt"::text AS "overheadBudgetBdt", ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function mapConfig(row: Record<string, unknown>): CommercialConfigRow {
  const dec = (name: string) => new Prisma.Decimal(row[name] as string);
  return {
    id: row.id as string,
    version: row.version as number,
    status: row.status as string,
    effectiveFrom: toDate(row.effectiveFrom),
    effectiveTo: toDateOrNull(row.effectiveTo),
    changeReason: row.changeReason as string | null,
    immediate: row.immediate as boolean,
    emergencyReason: row.emergencyReason as string | null,
    selfApproved: row.selfApproved as boolean,
    supersedesVersion: row.supersedesVersion as number | null,
    createdById: row.createdById as string | null,
    approvedById: row.approvedById as string | null,
    minimumMarginPct: dec('minimumMarginPct'),
    safetyBufferPct: dec('safetyBufferPct'),
    tierMarginPct: dec('tierMarginPct'),
    absoluteMarginFloorPct: dec('absoluteMarginFloorPct'),
    defaultOverageMode: row.defaultOverageMode as string,
    defaultSoftCeilingMultiple: dec('defaultSoftCeilingMultiple'),
    defaultHardCeilingMultiple: dec('defaultHardCeilingMultiple'),
    consistencyDivergencePct: dec('consistencyDivergencePct'),
    overrideDefaultExpiryDays: row.overrideDefaultExpiryDays as number,
    paygIdleRatioAssumptionPct: dec('paygIdleRatioAssumptionPct'),
    paygDormancyDays: row.paygDormancyDays as number,
    configChangeGraceDays: row.configChangeGraceDays as number,
    vatMode: row.vatMode as string,
    vatRatePct: decOrNull(row.vatRatePct),
    overheadBudgetBdt: decOrNull(row.overheadBudgetBdt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export async function commercialConfigById(
  tx: PlatformTx,
  id: string,
): Promise<CommercialConfigRow | null> {
  const rows = await query(
    tx,
    `SELECT ${CONFIG_RETURNING} FROM "CommercialConfig" WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows.length > 0 ? mapConfig(rows[0]) : null;
}

export interface CommercialConfigCreateData {
  effectiveFrom: Date;
  effectiveTo: Date | null;
  changeReason: string;
  immediate: boolean;
  emergencyReason: string | null;
  createdById: string;
  minimumMarginPct: number;
  safetyBufferPct: number;
  tierMarginPct: number;
  absoluteMarginFloorPct: number;
  defaultOverageMode: string;
  defaultSoftCeilingMultiple: number;
  defaultHardCeilingMultiple: number;
  consistencyDivergencePct: number;
  overrideDefaultExpiryDays: number;
  paygIdleRatioAssumptionPct: number;
  paygDormancyDays: number;
  configChangeGraceDays: number;
  vatMode: string;
  vatRatePct: number | null;
  overheadBudgetBdt: number | null;
}

/** DRAFT insert; version = max+1 under an advisory xact lock. */
export async function insertCommercialConfig(
  tx: PlatformTx,
  data: CommercialConfigCreateData,
): Promise<CommercialConfigRow> {
  await query(
    tx,
    "SELECT pg_advisory_xact_lock(hashtext('ecomate:commercial-config-version'))",
  );
  const maxRows = await query(
    tx,
    'SELECT COALESCE(MAX(version), 0)::int AS "maxVersion" FROM "CommercialConfig"',
  );
  const version = (maxRows[0].maxVersion as number) + 1;
  const now = wallTime(new Date());
  const rows = await query(
    tx,
    'INSERT INTO "CommercialConfig" (id, version, status, ' +
      '"effectiveFrom", "effectiveTo", "changeReason", immediate, ' +
      '"emergencyReason", "selfApproved", "supersedesVersion", ' +
      '"createdById", "approvedById", "minimumMarginPct", ' +
      '"safetyBufferPct", "tierMarginPct", ' +
      '"absoluteMarginFloorPct", "defaultOverageMode", ' +
      '"defaultSoftCeilingMultiple", "defaultHardCeilingMultiple", ' +
      '"consistencyDivergencePct", "overrideDefaultExpiryDays", ' +
      '"paygIdleRatioAssumptionPct", "paygDormancyDays", ' +
      '"configChangeGraceDays", "vatMode", "vatRatePct", ' +
      '"overheadBudgetBdt", "createdAt", "updatedAt") VALUES ' +
      '($1, $2, $3::"CommercialConfigStatus", $4::timestamp, ' +
      '$5::timestamp, $6, $7, $8, false, NULL, $9, NULL, ' +
      '$10::numeric, $11::numeric, $12::numeric, $13::numeric, ' +
      '$14::"OverageMode", $15::numeric, $16::numeric, ' +
      '$17::numeric, $18, $19::numeric, $20, $21, ' +
      '$22::"VatMode", $23::numeric, $24::numeric, ' +
      `$25::timestamp, $26::timestamp) RETURNING ${CONFIG_RETURNING}`,
    [
      randomUUID(),
      version,
      'DRAFT',
      wallTime(data.effectiveFrom),
      data.effectiveTo ? wallTime(data.effectiveTo) : null,
      data.changeReason,
      data.immediate,
      data.emergencyReason,
      data.createdById,
      decimalText(data.minimumMarginPct, 2),
      decimalText(data.safetyBufferPct, 2),
      decimalText(data.tierMarginPct, 2),
      decimalText(data.absoluteMarginFloorPct, 2),
      data.defaultOverageMode,
      decimalText(data.defaultSoftCeilingMultiple, 2),
      decimalText(data.defaultHardCeilingMultiple, 2),
      decimalText(data.consistencyDivergencePct, 2),
      data.overrideDefaultExpiryDays,
      decimalText(data.paygIdleRatioAssumptionPct, 2),
      data.paygDormancyDays,
      data.configChangeGraceDays,
      data.vatMode,
      decimalTextOrNull(data.vatRatePct, 2),
      decimalTextOrNull(data.overheadBudgetBdt, 2),
      now,
      now,
    ],
  );
  return mapConfig(rows[0]);
}

/**
 * Conditional status transition (cancel/reject): null when the
 * row is no longer in an allowed from-status (caller re-reads
 * for the exact Conflict message, or throws it from its guard
 * read — the count assertion is the race backstop).
 */
export async function transitionCommercialConfig(
  tx: PlatformTx,
  id: string,
  fromStatuses: readonly string[],
  toStatus: string,
): Promise<CommercialConfigRow | null> {
  const params: unknown[] = [toStatus, wallTime(new Date()), id];
  const from = fromStatuses
    .map((status) => {
      params.push(status);
      return `$${params.length}::"CommercialConfigStatus"`;
    })
    .join(', ');
  const rows = await query(
    tx,
    'UPDATE "CommercialConfig" SET ' +
      'status = $1::"CommercialConfigStatus", ' +
      '"updatedAt" = $2::timestamp ' +
      `WHERE id = $3 AND status IN (${from}) ` +
      `RETURNING ${CONFIG_RETURNING}`,
    params,
  );
  return rows.length > 0 ? mapConfig(rows[0]) : null;
}

// ── Rate card (create DRAFT + publish-to-SCHEDULED only) ───────

const CARD_RETURNING =
  'id, version, status, ' +
  '("effectiveFrom" AT TIME ZONE \'UTC\') AS "effectiveFrom", ' +
  '("effectiveTo" AT TIME ZONE \'UTC\') AS "effectiveTo", ' +
  'source, "createdById", ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

const ENTRY_RETURNING =
  'id, "rateCardId", "meterKey", "unitCost"::text AS "unitCost", ' +
  '"mcIdle"::text AS "mcIdle", "mcSat"::text AS "mcSat", ' +
  '"variableSharePct"::text AS "variableSharePct", "bindingPool", ' +
  '"utilisationBand", "stepCostBdt"::text AS "stepCostBdt", ' +
  '"stepCapacity", "derivationMethod", "poolRef", ' +
  '"retryFactorApplied", confidence, "window", ' +
  '"derivedValue"::text AS "derivedValue", drift::text AS drift, ' +
  '"phasingSchedule", ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function mapCard(
  row: Record<string, unknown>,
  entries: RateCardRow['entries'],
): RateCardRow {
  return {
    id: row.id as string,
    version: row.version as number,
    status: row.status as string,
    effectiveFrom: toDate(row.effectiveFrom),
    effectiveTo: toDateOrNull(row.effectiveTo),
    source: row.source as string,
    createdById: row.createdById as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    entries,
  };
}

function mapEntry(row: Record<string, unknown>): RateCardRow['entries'][number] {
  return {
    id: row.id as string,
    rateCardId: row.rateCardId as string,
    meterKey: row.meterKey as string,
    unitCost: new Prisma.Decimal(row.unitCost as string),
    mcIdle: decOrNull(row.mcIdle),
    mcSat: decOrNull(row.mcSat),
    variableSharePct: decOrNull(row.variableSharePct),
    bindingPool: row.bindingPool as string | null,
    utilisationBand: row.utilisationBand as string | null,
    stepCostBdt: decOrNull(row.stepCostBdt),
    stepCapacity: row.stepCapacity as number | null,
    derivationMethod: row.derivationMethod as string,
    poolRef: row.poolRef as string | null,
    retryFactorApplied: row.retryFactorApplied as boolean,
    confidence: row.confidence as string,
    window: row.window as string | null,
    derivedValue: decOrNull(row.derivedValue),
    drift: decOrNull(row.drift),
    phasingSchedule: row.phasingSchedule ?? null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export async function rateCardEntries(
  tx: PlatformTx,
  rateCardId: string,
): Promise<RateCardRow['entries']> {
  const rows = await query(
    tx,
    `SELECT ${ENTRY_RETURNING} FROM "RateCardEntry" ` +
      'WHERE "rateCardId" = $1 ORDER BY "createdAt" ASC, id ASC',
    [rateCardId],
  );
  return rows.map(mapEntry);
}

export async function rateCardById(
  tx: PlatformTx,
  id: string,
): Promise<RateCardRow | null> {
  const rows = await query(
    tx,
    `SELECT ${CARD_RETURNING} FROM "RateCard" WHERE id = $1 LIMIT 1`,
    [id],
  );
  if (rows.length === 0) return null;
  return mapCard(rows[0], await rateCardEntries(tx, id));
}

export interface RateCardEntryCreateData {
  meterKey: string;
  unitCost: number;
  mcIdle: number | null;
  mcSat: number | null;
  variableSharePct: number | null;
  bindingPool: string | null;
  utilisationBand: string | null;
  stepCostBdt: number | null;
  stepCapacity: number | null;
  derivationMethod: string;
  poolRef: string | null;
  retryFactorApplied: boolean;
  confidence: string;
  window: string | null;
  derivedValue: number | null;
  drift: number | null;
  phasingSchedule: unknown;
}

/** DRAFT card + entries in one tx; version under advisory lock. */
export async function insertRateCard(
  tx: PlatformTx,
  data: {
    effectiveFrom: Date;
    effectiveTo: Date | null;
    source: string;
    createdById: string;
    entries: RateCardEntryCreateData[];
  },
): Promise<RateCardRow> {
  await query(
    tx,
    "SELECT pg_advisory_xact_lock(hashtext('ecomate:rate-card-version'))",
  );
  const maxRows = await query(
    tx,
    'SELECT COALESCE(MAX(version), 0)::int AS "maxVersion" FROM "RateCard"',
  );
  const version = (maxRows[0].maxVersion as number) + 1;
  const now = wallTime(new Date());
  const cardId = randomUUID();
  const cardRows = await query(
    tx,
    'INSERT INTO "RateCard" (id, version, status, ' +
      '"effectiveFrom", "effectiveTo", source, "createdById", ' +
      '"createdAt", "updatedAt") VALUES ' +
      '($1, $2, $3::"RateCardStatus", $4::timestamp, ' +
      '$5::timestamp, $6, $7, $8::timestamp, $9::timestamp) ' +
      `RETURNING ${CARD_RETURNING}`,
    [
      cardId,
      version,
      'DRAFT',
      wallTime(data.effectiveFrom),
      data.effectiveTo ? wallTime(data.effectiveTo) : null,
      data.source,
      data.createdById,
      now,
      now,
    ],
  );
  const entries: RateCardRow['entries'] = [];
  for (const entry of data.entries) {
    const rows = await query(
      tx,
      'INSERT INTO "RateCardEntry" (id, "rateCardId", "meterKey", ' +
        '"unitCost", "mcIdle", "mcSat", "variableSharePct", ' +
        '"bindingPool", "utilisationBand", "stepCostBdt", ' +
        '"stepCapacity", "derivationMethod", "poolRef", ' +
        '"retryFactorApplied", confidence, "window", ' +
        '"derivedValue", drift, "phasingSchedule", "createdAt", ' +
        '"updatedAt") VALUES ' +
        '($1, $2, $3, $4::numeric, $5::numeric, $6::numeric, ' +
        '$7::numeric, $8, $9, $10::numeric, $11, $12, $13, $14, ' +
        '$15::"RateConfidence", $16, $17::numeric, $18::numeric, ' +
        '$19::jsonb, $20::timestamp, $21::timestamp) ' +
        `RETURNING ${ENTRY_RETURNING}`,
      [
        randomUUID(),
        cardId,
        entry.meterKey,
        decimalText(entry.unitCost, 6),
        decimalTextOrNull(entry.mcIdle, 6),
        decimalTextOrNull(entry.mcSat, 6),
        decimalTextOrNull(entry.variableSharePct, 2),
        entry.bindingPool,
        entry.utilisationBand,
        decimalTextOrNull(entry.stepCostBdt, 2),
        entry.stepCapacity,
        entry.derivationMethod,
        entry.poolRef,
        entry.retryFactorApplied,
        entry.confidence,
        entry.window,
        decimalTextOrNull(entry.derivedValue, 6),
        decimalTextOrNull(entry.drift, 4),
        entry.phasingSchedule === null ||
        entry.phasingSchedule === undefined
          ? null
          : JSON.stringify(entry.phasingSchedule),
        now,
        now,
      ],
    );
    entries.push(mapEntry(rows[0]));
  }
  return mapCard(cardRows[0], entries);
}

/** Conditional DRAFT → SCHEDULED (publish future branch only). */
export async function scheduleRateCard(
  tx: PlatformTx,
  id: string,
): Promise<RateCardRow | null> {
  const rows = await query(
    tx,
    'UPDATE "RateCard" SET status = $1::"RateCardStatus", ' +
      '"updatedAt" = $2::timestamp ' +
      'WHERE id = $3 AND status = $4::"RateCardStatus" ' +
      `RETURNING ${CARD_RETURNING}`,
    ['SCHEDULED', wallTime(new Date()), id, 'DRAFT'],
  );
  if (rows.length === 0) return null;
  return mapCard(rows[0], await rateCardEntries(tx, id));
}

// ── Provider basket (recordPrice only) ─────────────────────────

export interface ProviderPriceRow {
  id: string;
  provider: string;
  specKey: string;
  amountBdt: Prisma.Decimal;
  currency: string;
  source: string;
  fetchedAt: Date | null;
  isRenewalPrice: boolean;
  notes: string | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export async function insertProviderPrice(
  tx: PlatformTx,
  data: {
    provider: string;
    specKey: string;
    amountBdt: number;
    currency: string;
    source: string;
    notes: string | null;
    createdById: string | null;
  },
): Promise<ProviderPriceRow> {
  const now = wallTime(new Date());
  const rows = await query(
    tx,
    'INSERT INTO "ProviderPrice" (id, provider, "specKey", ' +
      '"amountBdt", currency, source, "fetchedAt", ' +
      '"isRenewalPrice", notes, "createdById", "createdAt", ' +
      '"updatedAt") VALUES ' +
      '($1, $2, $3, $4::numeric, $5, $6::"ProviderPriceSource", ' +
      'NULL, true, $7, $8, $9::timestamp, $10::timestamp) ' +
      'RETURNING id, provider, "specKey", ' +
      '"amountBdt"::text AS "amountBdt", currency, source, ' +
      '("fetchedAt" AT TIME ZONE \'UTC\') AS "fetchedAt", ' +
      '"isRenewalPrice", notes, "createdById", ' +
      '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
      '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"',
    [
      randomUUID(),
      data.provider,
      data.specKey,
      decimalText(data.amountBdt, 2),
      data.currency,
      data.source,
      data.notes,
      data.createdById,
      now,
      now,
    ],
  );
  const row = rows[0];
  return {
    id: row.id as string,
    provider: row.provider as string,
    specKey: row.specKey as string,
    amountBdt: new Prisma.Decimal(row.amountBdt as string),
    currency: row.currency as string,
    source: row.source as string,
    fetchedAt: toDateOrNull(row.fetchedAt),
    isRenewalPrice: row.isRenewalPrice as boolean,
    notes: row.notes as string | null,
    createdById: row.createdById as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}
