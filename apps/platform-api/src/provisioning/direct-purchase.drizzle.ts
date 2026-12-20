import type { PlatformTx } from "../database";

/**
 * Drizzle/SQL-first direct-purchase catalogue reads (platform P11;
 * the three delegate sites P10-A pinned in direct-purchase.ts:
 * planVersion.findFirst latest-usable, addOn.findMany by id/slug,
 * coupon.findUnique by code). Pure functions on a PlatformTx the
 * caller minted via withPlatform — no pool, no flag logic, no
 * Prisma fallback on error (flag OFF is the rollback; the callers
 * wire dual-path selection). Parameterized pure SQL only ($1
 * placeholders, Rust/SQLx-shareable).
 *
 * Identity is the CALLER's existing closure, no new purpose:
 * public signup validation/quote runs under `signup.reads` /
 * `signup.public-capture` (public-capture, read), provisioning
 * re-resolution under `tenants.provisioning` /
 * `provisioning.write` (system, read). The catalogue rows are the
 * same console config the public plans surface already exposes;
 * the coupon row is the one non-public read — it is never returned
 * to the buyer (only the computed discount is, exactly as Prisma),
 * and the public leg stays rate-limited outside the tx.
 *
 * Shape contract: exact Prisma shapes of the reads replaced —
 * PlanVersion all scalars + plan {id, slug, name, isActive,
 * isPublic, isFree} (VERSION_INCLUDE), AddOn all scalars, Coupon
 * all scalars. Decimals: pg numeric arrives as text; the mapper
 * applies String(Number(v)) (plans.drizzle precedent) so the shape
 * matches Prisma's Decimal JSON form and every consumer's
 * Number(price/value) is unchanged (Decimal(12,2) fits a double;
 * no arithmetic happens here). Dates: timestamp(3) wall time =
 * UTC, read via AT TIME ZONE 'UTC' (P6 convention). String[]
 * (features/planIds) and Json (limits/pricing/metering) arrive
 * parsed from pg, as Prisma returned them.
 *
 * Secrets: none exist on Plan/PlanVersion/AddOn/Coupon; nothing
 * secret is selected. SignupRequest is not read here.
 */

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(" ", "T")}Z` : text);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

/** Prisma Decimal JSON-string form (see header). */
function decimalString(value: unknown): string {
  return String(Number(value));
}

function wallTime(value: Date): string {
  return value.toISOString().replace(/Z$/, "");
}

const VERSION_COLUMNS =
  'pv.id, pv."planId", pv.version, pv.price, pv.currency, pv.interval, ' +
  'pv."intervalDays", pv."trialDays", pv.features, pv.limits, pv.pricing, ' +
  'pv."graceDays", pv."isDefault", ' +
  '(pv."effectiveFrom" AT TIME ZONE \'UTC\') AS "effectiveFrom", ' +
  '(pv."archivedAt" AT TIME ZONE \'UTC\') AS "archivedAt", ' +
  '(pv."createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '(pv."updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt", ' +
  'p.id AS "plan_id", p.slug AS "plan_slug", p.name AS "plan_name", ' +
  'p."isActive" AS "plan_isActive", p."isPublic" AS "plan_isPublic", ' +
  'p."isFree" AS "plan_isFree"';

function mapVersion(row: Record<string, unknown>) {
  return {
    id: row.id,
    planId: row.planId,
    version: row.version,
    price: decimalString(row.price),
    currency: row.currency,
    interval: row.interval,
    intervalDays: row.intervalDays,
    trialDays: row.trialDays,
    features: row.features,
    limits: row.limits,
    pricing: row.pricing,
    graceDays: row.graceDays,
    effectiveFrom: toDate(row.effectiveFrom),
    archivedAt: toDateOrNull(row.archivedAt),
    isDefault: row.isDefault,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    plan: {
      id: row.plan_id,
      slug: row.plan_slug,
      name: row.plan_name,
      isActive: row.plan_isActive,
      isPublic: row.plan_isPublic,
      isFree: row.plan_isFree,
    },
  };
}

/**
 * Latest usable version of a plan slug (direct-purchase
 * resolveLatestPlanVersion): not archived, already effective,
 * plan active, highest version number. version is unique per
 * plan, so the id tiebreaker never fires (belt-and-braces,
 * plans.drizzle precedent).
 */
export async function latestPlanVersionRow(
  tx: PlatformTx,
  planSlug: string,
  now: Date,
) {
  const rows = await tx.query(
    `SELECT ${VERSION_COLUMNS} FROM "PlanVersion" pv ` +
      'JOIN "Plan" p ON p.id = pv."planId" ' +
      'WHERE pv."archivedAt" IS NULL AND pv."effectiveFrom" <= $2::timestamp ' +
      'AND p.slug = $1 AND p."isActive" = true ' +
      "ORDER BY pv.version DESC, pv.id DESC LIMIT 1",
    [planSlug, wallTime(now)],
  );
  return rows.length ? mapVersion(rows[0]) : null;
}

const ADDON_COLUMNS =
  'id, slug, name, description, price, currency, interval, ' +
  '"intervalDays", features, limits, "isActive", "isPublic", ' +
  '"sortOrder", metering, ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function mapAddOn(row: Record<string, unknown>) {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    price: decimalString(row.price),
    currency: row.currency,
    interval: row.interval,
    intervalDays: row.intervalDays,
    features: row.features,
    limits: row.limits,
    isActive: row.isActive,
    isPublic: row.isPublic,
    sortOrder: row.sortOrder,
    metering: row.metering,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/**
 * Purchasable modules by id OR slug (direct-purchase
 * resolvePurchaseSelection): active + public only. Prisma left
 * the order unspecified; ORDER BY id is deterministic and the
 * caller's byKey map makes order immaterial (an id/slug collision
 * across two rows was unspecified on Prisma too).
 */
export async function addOnsByKeysRow(tx: PlatformTx, ids: string[]) {
  if (ids.length === 0) return [];
  const rows = await tx.query(
    `SELECT ${ADDON_COLUMNS} FROM "AddOn" ` +
      'WHERE "isActive" = true AND "isPublic" = true ' +
      "AND (id = ANY($1::text[]) OR slug = ANY($1::text[])) " +
      "ORDER BY id ASC",
    [ids],
  );
  return rows.map(mapAddOn);
}

const COUPON_COLUMNS =
  'id, code, type, value, duration, "durationMonths", "planIds", ' +
  '"maxRedemptions", "redeemedCount", "isActive", ' +
  '("expiresAt" AT TIME ZONE \'UTC\') AS "expiresAt", ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function mapCoupon(row: Record<string, unknown>) {
  return {
    id: row.id,
    code: row.code,
    type: row.type,
    value: decimalString(row.value),
    duration: row.duration,
    durationMonths: row.durationMonths,
    planIds: row.planIds,
    maxRedemptions: row.maxRedemptions,
    redeemedCount: row.redeemedCount,
    expiresAt: toDateOrNull(row.expiresAt),
    isActive: row.isActive,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Coupon by exact (already normalised) code; null when absent. */
export async function couponByCodeRow(tx: PlatformTx, code: string) {
  const rows = await tx.query(
    `SELECT ${COUPON_COLUMNS} FROM "Coupon" WHERE code = $1 LIMIT 1`,
    [code],
  );
  return rows.length ? mapCoupon(rows[0]) : null;
}
