import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle read path for referrals (packet12-B, dual-path flag-off,
 * pos pattern). READ-ONLY cluster ONLY — 10 Prisma sites:
 * getSettings SystemSetting row (1, pre-transaction settings read —
 * callers read it before any write tx on the Prisma path too, so
 * no atomicity changes); getOrCreateReferral referral+rewards
 * include + pending/converted lead counts (3); validateCode
 * isActive select (1); findAll list+count (2); findOne detail (1);
 * findLeads list+count (2).
 *
 * EXCLUSIONS — stay on Prisma: every write and every read inside
 * a write closure (claimReferral code/referrer-phone/existing-lead/
 * prior-customer/rate-limit guard reads, convertLead $transaction
 * reads, convertForOrder lead lookup feeding the mint, setActive
 * guard, generateUniqueCode + uniqueCouponCode existence reads,
 * referral create in getOrCreateReferral). No coupon minting, no
 * money movement; totalReward/rewardAmount/order total are
 * Decimal reads pinned ::text -> Prisma.Decimal exact (service
 * String()s them as today), never float.
 *
 * SQL-first: parameterized pure SQL on tx.query, tenant_id = $1
 * explicit on every query/join plus withTenant RLS GUC.
 * TIMESTAMP(3) via AT TIME ZONE 'UTC'. Deliberate stabilisations:
 * id tiebreakers inside previously unspecified Prisma order
 * (createdAt/givenAt lists). Failure contract: errors surface;
 * flag-off is the rollback.
 */

type Kind = 'date' | 'date?' | 'dec' | 'dec?';
type Col = [field: string, expr?: string, kind?: Kind];
type Row = Record<string, unknown>;

function cols(alias: string, spec: Col[], prefix = ''): string {
  return spec
    .map(([f, e, k]) => {
      const base = e ? e.replaceAll('@', alias) : `${alias}."${f}"`;
      const sql =
        k === 'date' || k === 'date?'
          ? `(${base} AT TIME ZONE 'UTC')`
          : k === 'dec' || k === 'dec?'
            ? `${base}::text`
            : base;
      return `${sql} AS "${prefix}${f}"`;
    })
    .join(', ');
}

function mapRow(row: Row, spec: Col[], prefix = ''): any {
  const out: Row = {};
  for (const [f, , k] of spec) {
    const v = row[`${prefix}${f}`];
    out[f] =
      v === null || v === undefined
        ? null
        : k === 'date' || k === 'date?'
          ? v instanceof Date
            ? v
            : new Date(v as string)
          : k === 'dec' || k === 'dec?'
            ? new Prisma.Decimal(v as string)
            : v;
  }
  return out;
}

const REFERRAL: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['code'],
  ['referrerId'],
  ['totalReferrals'],
  ['totalReward', undefined, 'dec'],
  ['isActive'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];

const REWARD: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['referralId'],
  ['type'],
  ['amount', undefined, 'dec'],
  ['description'],
  ['givenAt', undefined, 'date'],
];

const LEAD: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['referralId'],
  ['phone'],
  ['name'],
  ['status'],
  ['orderId'],
  ['rewardAmount', undefined, 'dec?'],
  ['rewardGiven'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];

const REFERRER: Col[] = [
  ['id'],
  ['firstName'],
  ['lastName'],
  ['email'],
  ['phoneNumber'],
];

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

// Coordinator registers 'referrals.reads' in the shared
// registry/env (packet12 integration); the cast keeps this worker
// slice compiling until then. Unknown keys fail-to-Prisma in
// production and throw in dev/test, so registration must land in
// the same packet before merge.
const CLOSURE_KEY = 'referrals.reads' as ClosureKey;

export function selectReferralsReads(
  flags: ClosureFlagsService | undefined,
  repository: ReferralsDrizzleRepository | undefined,
): { repository: ReferralsDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(CLOSURE_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "referrals.reads" is enabled but DatabaseService is not ' +
        'wired into ReferralsModule; refusing to silently fall back ' +
        'to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export class ReferralsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async settingsValue(tenantId: string, key: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT s.value FROM "SystemSetting" s ` +
            `WHERE s.tenant_id = $1 AND s.key = $2 LIMIT 1`,
          [tenantId, key],
        );
        return rows[0] ? { value: rows[0].value as string } : null;
      },
      READ_OPTIONS,
    );
  }

  async referralWithRewards(tenantId: string, userId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${cols('r', REFERRAL)} FROM "Referral" r ` +
            `WHERE r.tenant_id = $1 AND r."referrerId" = $2 ` +
            `ORDER BY r.id ASC LIMIT 1`,
          [tenantId, userId],
        );
        if (!rows[0]) return null;
        const rewards = await tx.query(
          `SELECT ${cols('w', REWARD)} FROM "ReferralReward" w ` +
            `WHERE w.tenant_id = $1 AND w."referralId" = $2 ` +
            `ORDER BY w."givenAt" DESC, w.id DESC LIMIT 20`,
          [tenantId, rows[0].id as string],
        );
        return {
          ...mapRow(rows[0], REFERRAL),
          rewards: rewards.map((r) => mapRow(r, REWARD)),
        };
      },
      READ_OPTIONS,
    );
  }

  async leadCounts(tenantId: string, referralId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT COUNT(*) FILTER (WHERE l.status = 'pending')::int ` +
            `AS pending, COUNT(*) FILTER ` +
            `(WHERE l.status = 'converted')::int AS converted ` +
            `FROM "ReferralLead" l WHERE l.tenant_id = $1 ` +
            `AND l."referralId" = $2`,
          [tenantId, referralId],
        );
        return {
          pending: rows[0].pending as number,
          converted: rows[0].converted as number,
        };
      },
      READ_OPTIONS,
    );
  }

  async referralActiveByCode(tenantId: string, code: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT r."isActive" AS "isActive" FROM "Referral" r ` +
            `WHERE r.tenant_id = $1 AND r.code = $2 LIMIT 1`,
          [tenantId, code],
        );
        return rows[0] ? { isActive: rows[0].isActive as boolean } : null;
      },
      READ_OPTIONS,
    );
  }

  async listReferrals(tenantId: string, skip: number, take: number) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${cols('r', REFERRAL)}, ` +
            `${cols('u', REFERRER, 'u__')}, ` +
            `(SELECT COUNT(*)::int FROM "ReferralLead" l ` +
            `WHERE l.tenant_id = $1 AND l."referralId" = r.id) ` +
            `AS "leadsCount" FROM "Referral" r ` +
            `LEFT JOIN "User" u ON u.id = r."referrerId" ` +
            `AND u.tenant_id = $1 WHERE r.tenant_id = $1 ` +
            `ORDER BY r."createdAt" DESC, r.id DESC ` +
            `LIMIT $2 OFFSET $3`,
          [tenantId, take, skip],
        );
        const countRows = await tx.query(
          `SELECT COUNT(*)::int AS total FROM "Referral" r ` +
            `WHERE r.tenant_id = $1`,
          [tenantId],
        );
        return {
          data: rows.map((r) => ({
            ...mapRow(r, REFERRAL),
            referrer: r['u__id'] == null ? null : mapRow(r, REFERRER, 'u__'),
            _count: { leads: r.leadsCount as number },
          })),
          total: countRows[0].total as number,
        };
      },
      READ_OPTIONS,
    );
  }

  async referralDetail(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${cols('r', REFERRAL)}, ${cols('u', REFERRER, 'u__')} ` +
            `FROM "Referral" r LEFT JOIN "User" u ` +
            `ON u.id = r."referrerId" AND u.tenant_id = $1 ` +
            `WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (!rows[0]) return null;
        const leads = await tx.query(
          `SELECT ${cols('l', LEAD)} FROM "ReferralLead" l ` +
            `WHERE l.tenant_id = $1 AND l."referralId" = $2 ` +
            `ORDER BY l."createdAt" DESC, l.id DESC LIMIT 50`,
          [tenantId, id],
        );
        return {
          ...mapRow(rows[0], REFERRAL),
          referrer:
            rows[0]['u__id'] == null ? null : mapRow(rows[0], REFERRER, 'u__'),
          leads: leads.map((l) => mapRow(l, LEAD)),
        };
      },
      READ_OPTIONS,
    );
  }

  async listLeads(
    tenantId: string,
    referralId: string,
    skip: number,
    take: number,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${cols('l', LEAD)}, o.id AS "o__id", ` +
            `o."displayId" AS "o__displayId", o.total::text AS ` +
            `"o__total", o."statusId" AS "o__statusId", ` +
            `(o."createdAt" AT TIME ZONE 'UTC') AS "o__createdAt" ` +
            `FROM "ReferralLead" l LEFT JOIN "Order" o ` +
            `ON o.id = l."orderId" AND o.tenant_id = $1 ` +
            `WHERE l.tenant_id = $1 AND l."referralId" = $2 ` +
            `ORDER BY l."createdAt" DESC, l.id DESC ` +
            `LIMIT $3 OFFSET $4`,
          [tenantId, referralId, take, skip],
        );
        const countRows = await tx.query(
          `SELECT COUNT(*)::int AS total FROM "ReferralLead" l ` +
            `WHERE l.tenant_id = $1 AND l."referralId" = $2`,
          [tenantId, referralId],
        );
        return {
          data: rows.map((r) => ({
            ...mapRow(r, LEAD),
            order:
              r['o__id'] == null
                ? null
                : {
                    id: r['o__id'] as string,
                    displayId: r['o__displayId'] as string,
                    total: new Prisma.Decimal(r['o__total'] as string),
                    statusId: r['o__statusId'] as string,
                    createdAt:
                      r['o__createdAt'] instanceof Date
                        ? (r['o__createdAt'] as Date)
                        : new Date(r['o__createdAt'] as string),
                  },
          })),
          total: countRows[0].total as number,
        };
      },
      READ_OPTIONS,
    );
  }
}
