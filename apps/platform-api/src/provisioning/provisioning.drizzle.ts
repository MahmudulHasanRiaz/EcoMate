import { randomUUID } from "node:crypto";
import type { PlatformTx } from "../database";
import {
  mapTenant,
  TENANT_COLUMNS,
  type TenantRow,
} from "../tenants/tenants.drizzle";
import type { ProvisioningJobRow } from "../tenants/tenants.provisioning.drizzle";

/**
 * Drizzle/SQL-first provisioning legs (tenants.provisioning closure,
 * platform P10-A; follows tenants.provisioning P6-B pattern). Pure
 * functions on a PlatformTx minted via withPlatform under the
 * system-only `provisioning.write` purpose — no pool, no flag logic,
 * no Prisma fallback on error (flag OFF is the rollback;
 * ProvisioningService wires dual-path selection). Parameterized pure
 * SQL only ($1 placeholders, Rust/SQLx-shareable).
 *
 * Whole-op rule: every function is one complete DB leg between
 * external calls (central auth, tenant bootstrap fetch, registry
 * refresh, ready probe, welcome mail, balance grants stay outside
 * any tx). No leg splits a Prisma tx: createTenantRow replaces the
 * nested tenant+domain+subscription create (one implicit tx) with
 * one explicit tx; attach legs replace per-row autocommit upserts
 * with one tx (atomicity gain, noted); stamps mirror the per-update
 * autocommit grain exactly (unconditional by id, P2025 shape on a
 * missing row — a conditional stamp could refuse after a stale
 * sweep flipped the job FAILED and the caller's catch would roll
 * back a healthy seed, so parity wins over state guarding here;
 * the exactly-once claim/fail/retry legs keep their P6 guards).
 *
 * Secrets are never selected: SignupRequest is not read here at all
 * (its passwordHash leg stays pinned on Prisma in run()), and
 * TenantDomain.verificationToken is never selected (emitted null
 * to hold the Prisma include shape, tenants.reads precedent).
 *
 * PINNED on Prisma (P10-A census, 10 sites; P11 converts the
 * non-secret remainder): signup reads in startForSignup/run
 * (secret row; passwordHash feeds the bootstrap fetch) and
 * repairOwner tenant/signup/domain (operator + secret + external
 * flow, no actor threaded to this service) stay pinned.
 * CONVERTED P11: direct-purchase catalogue/coupon reads (SQL
 * reader in direct-purchase.drizzle.ts, caller-closure identity:
 * signup.reads public-capture / tenants.provisioning system) and
 * ensurePurchaseInvoice (billing.money whole-op composing the
 * existing internal primitives — no forked invoice minting).
 *
 * Dates: timestamp(3) wall time = UTC; binds use UTC text, reads
 * use AT TIME ZONE 'UTC' (P6-B convention).
 */

function wallTime(value: Date): string {
  return value.toISOString().replace(/Z$/, "");
}
function wallTimeOrNull(value: Date | null): string | null {
  return value ? wallTime(value) : null;
}
function toDateOrNull(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text);
  return new Date(naive ? `${text.replace(" ", "T")}Z` : text);
}
function notFoundRace(model: string): Error & { code: string } {
  const err = new Error(
    "An operation failed because it depends on one or more records " +
      `that were required but not found. (${model})`,
  ) as Error & { code: string };
  err.code = "P2025";
  return err;
}
function uniqueRace(target: string): Error & { code: string } {
  const err = new Error(
    `Unique constraint failed on the fields: (${target})`,
  ) as Error & { code: string };
  err.code = "P2002";
  return err;
}

const JOB_COLUMNS =
  'j.id AS "jobId", j."tenantId" AS "jobTenantId", j."signupId" AS "jobSignupId", ' +
  'j.status AS "jobStatus", j.step AS "jobStep", j.error AS "jobError", ' +
  'j.attempts AS "jobAttempts", ' +
  '(j."createdAt" AT TIME ZONE \'UTC\') AS "jobCreatedAt", ' +
  '(j."updatedAt" AT TIME ZONE \'UTC\') AS "jobUpdatedAt"';

function mapJobPrefixed(row: Record<string, unknown>): ProvisioningJobRow {
  return {
    id: String(row.jobId),
    tenantId: String(row.jobTenantId),
    signupId: (row.jobSignupId as string | null) ?? null,
    status: String(row.jobStatus),
    step: String(row.jobStep),
    error: (row.jobError as string | null) ?? null,
    attempts: Number(row.jobAttempts),
    createdAt: toDateOrNull(row.jobCreatedAt),
    updatedAt: toDateOrNull(row.jobUpdatedAt),
  };
}

const JOB_RETURNING =
  'id AS "jobId", "tenantId" AS "jobTenantId", "signupId" AS "jobSignupId", ' +
  'status AS "jobStatus", step AS "jobStep", error AS "jobError", ' +
  'attempts AS "jobAttempts", ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "jobCreatedAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "jobUpdatedAt"';

export type JobWithTenant = ProvisioningJobRow & { tenant: TenantRow };

async function jobWithTenantWhere(
  tx: PlatformTx,
  whereSql: string,
  param: string,
): Promise<JobWithTenant | null> {
  const rows = await tx.query(
    `SELECT ${JOB_COLUMNS}, ${TENANT_COLUMNS} FROM "ProvisioningJob" j ` +
      `JOIN "Tenant" t ON t.id = j."tenantId" WHERE ${whereSql} LIMIT 1`,
    [param],
  );
  if (rows.length === 0) return null;
  return { ...mapJobPrefixed(rows[0]), tenant: mapTenant(rows[0]) };
}

export function provisioningJobById(
  tx: PlatformTx,
  jobId: string,
): Promise<ProvisioningJobRow | null> {
  return tx
    .query(
      `SELECT ${JOB_RETURNING} FROM "ProvisioningJob" WHERE id = $1 LIMIT 1`,
      [jobId],
    )
    .then((rows) => (rows.length ? mapJobPrefixed(rows[0]) : null));
}

export function provisioningJobWithTenant(
  tx: PlatformTx,
  jobId: string,
): Promise<JobWithTenant | null> {
  return jobWithTenantWhere(tx, "j.id = $1", jobId);
}

export function provisioningJobForSignup(
  tx: PlatformTx,
  signupId: string,
): Promise<JobWithTenant | null> {
  return jobWithTenantWhere(tx, 'j."signupId" = $1', signupId);
}

/**
 * Exactly-once job create (unique signupId). A concurrent creator
 * wins; the loser re-reads the winner's job (raced=true, caller
 * gates the audit) instead of Prisma's uncaught P2002 — divergence,
 * safer: run()'s claim still admits exactly one runner.
 */
export async function createProvisioningJobRow(
  tx: PlatformTx,
  input: { tenantId: string; signupId: string; now: Date },
): Promise<{ job: JobWithTenant; raced: boolean }> {
  const rows = await tx.query(
    'INSERT INTO "ProvisioningJob" (id, "tenantId", "signupId", status, step, ' +
      'error, attempts, "createdAt", "updatedAt") VALUES ' +
      "($1, $2, $3, 'PENDING', 'tenant_created', NULL, 0, $4, $4) " +
      'ON CONFLICT ("signupId") DO NOTHING RETURNING id',
    [randomUUID(), input.tenantId, input.signupId, wallTime(input.now)],
  );
  const job = await provisioningJobForSignup(tx, input.signupId);
  if (!job) throw notFoundRace("ProvisioningJob");
  return { job, raced: rows.length === 0 };
}

/** Step stamp, Prisma autocommit grain (see header). */
export async function stampProvisioningJobStep(
  tx: PlatformTx,
  jobId: string,
  step: string,
  now: Date,
): Promise<ProvisioningJobRow> {
  const rows = await tx.query(
    `UPDATE "ProvisioningJob" SET step = $2, "updatedAt" = $3 ` +
      `WHERE id = $1 RETURNING ${JOB_RETURNING}`,
    [jobId, step, wallTime(now)],
  );
  if (rows.length === 0) throw notFoundRace("ProvisioningJob");
  return mapJobPrefixed(rows[0]);
}

export async function completeProvisioningJob(
  tx: PlatformTx,
  jobId: string,
  step: string,
  now: Date,
): Promise<ProvisioningJobRow> {
  const rows = await tx.query(
    `UPDATE "ProvisioningJob" SET status = 'SUCCEEDED', step = $2, ` +
      `"updatedAt" = $3 WHERE id = $1 RETURNING ${JOB_RETURNING}`,
    [jobId, step, wallTime(now)],
  );
  if (rows.length === 0) throw notFoundRace("ProvisioningJob");
  return mapJobPrefixed(rows[0]);
}

/** Primary domain routable (run() leg only; repairOwner stays pinned). */
export async function activatePrimaryDomain(
  tx: PlatformTx,
  tenantId: string,
  now: Date,
): Promise<{ activated: number }> {
  const rows = await tx.query(
    'UPDATE "TenantDomain" SET status = \'ACTIVE\', "updatedAt" = $2 ' +
      'WHERE "tenantId" = $1 AND "isPrimary" = true RETURNING id',
    [tenantId, wallTime(now)],
  );
  return { activated: rows.length };
}

/**
 * finalTenantStatus + tenant update as ONE statement (Prisma: read
 * then unconditional update, two autocommits). Trial intent touches
 * status only, exactly as Prisma's {status:'TRIAL'} data. Purchase:
 * ACTIVE + subscription period iff the subscription already settled
 * ACTIVE, else PAYMENT_PENDING; graceEndsAt cleared both ways.
 */
export async function applyFinalTenantStatus(
  tx: PlatformTx,
  input: { tenantId: string; intent?: string | null; now: Date },
): Promise<{ status: string; beforeStatus: string }> {
  const rows =
    input.intent !== "purchase"
      ? await tx.query(
          'WITH prev AS (SELECT status AS "prevStatus" FROM "Tenant" ' +
            'WHERE id = $1 FOR UPDATE) ' +
            "UPDATE \"Tenant\" t SET status = 'TRIAL', \"updatedAt\" = $2 " +
            'FROM prev WHERE t.id = $1 ' +
            'RETURNING t.status AS status, prev."prevStatus" AS "beforeStatus"',
          [input.tenantId, wallTime(input.now)],
        )
      : await tx.query(
          'WITH prev AS (SELECT status AS "prevStatus" FROM "Tenant" ' +
            'WHERE id = $1 FOR UPDATE), ' +
            'sub AS (SELECT status, "currentPeriodStart", "currentPeriodEnd" ' +
            'FROM "Subscription" WHERE "tenantId" = $1) ' +
            'UPDATE "Tenant" t SET ' +
            "status = (CASE WHEN sub.status = 'ACTIVE' THEN 'ACTIVE' " +
            "ELSE 'PAYMENT_PENDING' END)::\"TenantStatus\", " +
            '"graceEndsAt" = NULL, ' +
            '"currentPeriodStart" = CASE WHEN sub.status = \'ACTIVE\' ' +
            'THEN sub."currentPeriodStart" ELSE t."currentPeriodStart" END, ' +
            '"currentPeriodEnd" = CASE WHEN sub.status = \'ACTIVE\' ' +
            'THEN sub."currentPeriodEnd" ELSE t."currentPeriodEnd" END, ' +
            '"updatedAt" = $2 FROM prev LEFT JOIN sub ON true WHERE t.id = $1 ' +
            'RETURNING t.status AS status, prev."prevStatus" AS "beforeStatus"',
          [input.tenantId, wallTime(input.now)],
        );
  if (rows.length === 0) throw notFoundRace("Tenant");
  return {
    status: String(rows[0].status),
    beforeStatus: String(rows[0].beforeStatus),
  };
}

// ---------------------------------------------------------------------
// Tenant + domain + subscription creation / lookup
// ---------------------------------------------------------------------

const DOMAIN_COLUMNS =
  'd.id AS "domId", d."tenantId" AS "domTenantId", d.host AS "domHost", ' +
  'd.type AS "domType", d."baseDomain" AS "domBaseDomain", ' +
  'd."isPrimary" AS "domIsPrimary", d.role AS "domRole", ' +
  'd."isApex" AS "domIsApex", d."makePrimaryOnVerify" AS "domMakePrimaryOnVerify", ' +
  'd.status AS "domStatus", d."tlsStatus" AS "domTlsStatus", ' +
  '(d."verifiedAt" AT TIME ZONE \'UTC\') AS "domVerifiedAt", ' +
  '(d."lastCheckedAt" AT TIME ZONE \'UTC\') AS "domLastCheckedAt", ' +
  '(d."createdAt" AT TIME ZONE \'UTC\') AS "domCreatedAt", ' +
  '(d."updatedAt" AT TIME ZONE \'UTC\') AS "domUpdatedAt"';

function mapDomainPrefixed(row: Record<string, unknown>) {
  return {
    id: row.domId,
    tenantId: row.domTenantId,
    host: row.domHost,
    type: row.domType,
    baseDomain: row.domBaseDomain,
    isPrimary: row.domIsPrimary,
    role: row.domRole,
    isApex: row.domIsApex,
    makePrimaryOnVerify: row.domMakePrimaryOnVerify,
    verificationToken: null, // never selected (see header)
    status: row.domStatus,
    tlsStatus: row.domTlsStatus,
    verifiedAt: toDateOrNull(row.domVerifiedAt),
    lastCheckedAt: toDateOrNull(row.domLastCheckedAt),
    createdAt: toDateOrNull(row.domCreatedAt),
    updatedAt: toDateOrNull(row.domUpdatedAt),
  };
}

export type TenantWithDomains = TenantRow & {
  domains: ReturnType<typeof mapDomainPrefixed>[];
  subscription?: Record<string, unknown> | null;
};

export async function tenantBySlugWithDomains(
  tx: PlatformTx,
  slug: string,
): Promise<TenantWithDomains | null> {
  const tenants = await tx.query(
    `SELECT ${TENANT_COLUMNS} FROM "Tenant" t WHERE t.slug = $1 LIMIT 1`,
    [slug],
  );
  if (tenants.length === 0) return null;
  const tenant = mapTenant(tenants[0]);
  const domains = await tx.query(
    `SELECT ${DOMAIN_COLUMNS} FROM "TenantDomain" d ` +
      'WHERE d."tenantId" = $1 ORDER BY d."createdAt" ASC, d.id ASC',
    [tenant.id],
  );
  return { ...tenant, domains: domains.map(mapDomainPrefixed) };
}

export interface CreateTenantRowInput {
  slug: string;
  name: string;
  ownerEmail: string;
  ownerPhone: string | null;
  host: string;
  baseDomain: string;
  planVersionId: string;
  trialEndsAt: Date | null;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  subscription: {
    planVersionId: string;
    status: string;
    currentPeriodStart: Date;
    currentPeriodEnd: Date;
    trialEndsAt: Date | null;
    freePeriodsRemaining: number;
    entitlementsSnapshot: unknown;
  };
  now: Date;
}

/**
 * Tenant + primary domain + subscription in one tx (Prisma nested
 * create). Slug race mirrors Prisma's P2002 re-read: the winner's
 * tenant+domains return with raced=true (caller gates the audit;
 * no partial rows of ours survive — the conflict insert wrote
 * nothing). A host owned by another tenant throws the P2002 shape
 * and rolls the whole tx back, as the nested create did.
 */
export async function createTenantRowSql(
  tx: PlatformTx,
  input: CreateTenantRowInput,
): Promise<{ tenant: TenantWithDomains; raced: boolean }> {
  const tenantId = randomUUID();
  const now = wallTime(input.now);
  const inserted = await tx.query(
    'INSERT INTO "Tenant" (id, slug, name, status, "isSystem", "ownerEmail", ' +
      '"ownerPhone", "mediaRetentionDays", "planVersionId", "trialEndsAt", ' +
      '"currentPeriodStart", "currentPeriodEnd", "graceEndsAt", "suspendedAt", ' +
      '"deletedAt", "createdAt", "updatedAt") VALUES ' +
      "($1, $2, $3, 'PROVISIONING', false, $4, $5, NULL, $6, $7, $8, $9, " +
      'NULL, NULL, NULL, $10, $10) ON CONFLICT (slug) DO NOTHING RETURNING id',
    [
      tenantId,
      input.slug,
      input.name,
      input.ownerEmail,
      input.ownerPhone,
      input.planVersionId,
      wallTimeOrNull(input.trialEndsAt),
      wallTime(input.currentPeriodStart),
      wallTime(input.currentPeriodEnd),
      now,
    ],
  );
  if (inserted.length === 0) {
    const raced = await tenantBySlugWithDomains(tx, input.slug);
    if (!raced) throw uniqueRace("slug");
    return { tenant: raced, raced: true };
  }
  const domain = await tx.query(
    'INSERT INTO "TenantDomain" (id, "tenantId", host, type, "baseDomain", ' +
      '"isPrimary", role, "isApex", "makePrimaryOnVerify", "verificationToken", ' +
      'status, "tlsStatus", "verifiedAt", "lastCheckedAt", "createdAt", "updatedAt") ' +
      "VALUES ($1, $2, $3, 'SUBDOMAIN', $4, true, 'STANDARD', false, false, " +
      "NULL, 'PENDING', NULL, NULL, NULL, $5, $5) " +
      'ON CONFLICT (host) DO NOTHING RETURNING id',
    [randomUUID(), tenantId, input.host, input.baseDomain, now],
  );
  if (domain.length === 0) throw uniqueRace("host");
  const sub = input.subscription;
  const subscriptionId = randomUUID();
  await tx.query(
    'INSERT INTO "Subscription" (id, "tenantId", "planVersionId", status, ' +
      '"startedAt", "currentPeriodStart", "currentPeriodEnd", "trialEndsAt", ' +
      '"cancelAtPeriodEnd", "canceledAt", "endedAt", "pendingPlanVersionId", ' +
      '"pendingPlanEffectiveAt", "entitlementsSnapshot", "freePeriodsRemaining", ' +
      '"createdAt", "updatedAt") VALUES ' +
      '($1, $2, $3, $4::"SubscriptionStatus", $5, $6, $7, $8, false, NULL, ' +
      'NULL, NULL, NULL, $9::jsonb, $10, $5, $5)',
    [
      subscriptionId,
      tenantId,
      sub.planVersionId,
      sub.status,
      now,
      wallTime(sub.currentPeriodStart),
      wallTime(sub.currentPeriodEnd),
      wallTimeOrNull(sub.trialEndsAt),
      JSON.stringify(sub.entitlementsSnapshot ?? {}),
      sub.freePeriodsRemaining,
    ],
  );
  const tenant = await tenantBySlugWithDomains(tx, input.slug);
  if (!tenant) throw notFoundRace("Tenant");
  tenant.subscription = {
    id: subscriptionId,
    tenantId,
    planVersionId: sub.planVersionId,
    status: sub.status,
    currentPeriodStart: sub.currentPeriodStart,
    currentPeriodEnd: sub.currentPeriodEnd,
    trialEndsAt: sub.trialEndsAt,
    freePeriodsRemaining: sub.freePeriodsRemaining,
    entitlementsSnapshot: sub.entitlementsSnapshot,
  };
  return { tenant, raced: false };
}

// ---------------------------------------------------------------------
// Subscription add-on attach legs (entitlements)
// ---------------------------------------------------------------------

async function subscriptionForTenant(
  tx: PlatformTx,
  tenantId: string,
): Promise<{ id: string; status: string } | null> {
  const rows = await tx.query(
    'SELECT id, status FROM "Subscription" WHERE "tenantId" = $1 LIMIT 1',
    [tenantId],
  );
  return rows.length
    ? { id: String(rows[0].id), status: String(rows[0].status) }
    : null;
}

/**
 * Purchased modules confirmed with quantity, one tx (Prisma: a
 * subscription read + per-module autocommit upserts). Upsert update
 * touches quantity/confirmedAt/endedAt only, as Prisma did.
 */
export async function attachPurchaseModulesRow(
  tx: PlatformTx,
  input: {
    tenantId: string;
    modules: Array<{ addOnId: string; quantity: number }>;
    now: Date;
  },
): Promise<{ subscriptionId: string; attached: number }> {
  const subscription = await subscriptionForTenant(tx, input.tenantId);
  if (!subscription) {
    throw new Error(
      "Purchase tenant has no subscription to attach modules to",
    );
  }
  const now = wallTime(input.now);
  for (const { addOnId, quantity } of input.modules) {
    await tx.query(
      'INSERT INTO "SubscriptionAddOn" (id, "subscriptionId", "addOnId", ' +
        '"startedAt", "endedAt", "trialGranted", quantity, "confirmedAt") ' +
        'VALUES ($1, $2, $3, $4, NULL, false, $5, $4) ' +
        'ON CONFLICT ("subscriptionId", "addOnId") DO UPDATE SET ' +
        'quantity = EXCLUDED.quantity, "confirmedAt" = EXCLUDED."confirmedAt", ' +
        '"endedAt" = NULL',
      [randomUUID(), subscription.id, addOnId, now, quantity],
    );
  }
  return { subscriptionId: subscription.id, attached: input.modules.length };
}

/**
 * Console-listed trial add-ons, one tx (Prisma: subscription read +
 * add-on read + createMany skipDuplicates, three autocommits).
 * inserted=0 (no subscription / not TRIAL / no active slugs / all
 * already attached) is a no-write result — caller gates the audit
 * with the sentinel-rollback pattern.
 */
export async function attachTrialAddOnsRow(
  tx: PlatformTx,
  input: { tenantId: string; slugs: string[]; now: Date },
): Promise<{ inserted: number }> {
  const subscription = await subscriptionForTenant(tx, input.tenantId);
  if (!subscription || subscription.status !== "TRIAL") return { inserted: 0 };
  const addOns = await tx.query(
    'SELECT id FROM "AddOn" WHERE "isActive" = true AND slug = ANY($1::text[])',
    [input.slugs],
  );
  let inserted = 0;
  for (const addOn of addOns) {
    const rows = await tx.query(
      'INSERT INTO "SubscriptionAddOn" (id, "subscriptionId", "addOnId", ' +
        '"startedAt", "endedAt", "trialGranted", quantity, "confirmedAt") ' +
        'VALUES ($1, $2, $3, $4, NULL, true, 1, NULL) ' +
        'ON CONFLICT ("subscriptionId", "addOnId") DO NOTHING RETURNING id',
      [randomUUID(), subscription.id, String(addOn.id), wallTime(input.now)],
    );
    inserted += rows.length;
  }
  return { inserted };
}

/**
 * repairOwner tenant read (P12-C safe leg, tenants.provisioning
 * closure / provisioning.write read): safe columns only — the
 * signup passwordHash leg rides provisioning.secret, central
 * identity + bootstrap fetch + probe stay outside any tx.
 */
export async function provisioningTenantById(
  tx: PlatformTx,
  tenantId: string,
): Promise<{
  id: string;
  slug: string;
  name: string;
  ownerEmail: string;
  ownerPhone: string | null;
  status: string;
} | null> {
  const rows = await tx.query(
    'SELECT id, slug, name, "ownerEmail", "ownerPhone", status ' +
      'FROM "Tenant" WHERE id = $1 LIMIT 1',
    [tenantId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    ownerEmail: String(row.ownerEmail),
    ownerPhone: (row.ownerPhone as string | null) ?? null,
    status: String(row.status),
  };
}
