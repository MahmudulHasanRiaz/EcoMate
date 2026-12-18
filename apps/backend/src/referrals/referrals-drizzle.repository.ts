import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle path for referrals (packet12-B reads, packet18-D
 * writes 'referrals.writes', dual-path flag-off, pos pattern).
 * Reads — 10 Prisma sites:
 * getSettings SystemSetting row (1, pre-transaction settings read —
 * callers read it before any write tx on the Prisma path too, so
 * no atomicity changes); getOrCreateReferral referral+rewards
 * include + pending/converted lead counts (3); validateCode
 * isActive select (1); findAll list+count (2); findOne detail (1);
 * findLeads list+count (2).
 *
 * Writes (packet18-D): settings upsert, getOrCreateReferral
 * create leg, claimReferral (guards folded in), setActive.
 * PINNED Prisma: convertLead + convertForOrder — atomic claim,
 * coupon/reward minting and totalReward money arithmetic are an
 * exactly-once money closure, incl. uniqueCouponCode reads; no
 * coupon minting or money movement on this path. totalReward /
 * rewardAmount / order total are Decimal pinned ::text ->
 * Prisma.Decimal exact (service String()s them as today), never
 * float; settings poisha ints pass through in JSON. 23505 ->
 * P2002, 23503 -> P2003 raw as Prisma surfaced them.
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

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

// Coordinator registers 'referrals.writes' + env companions in the
// packet18 integration packet (not touched here; cast goes away
// then) — until registered, production warns + fails to Prisma
// and dev/test throw on the unknown key.
const WRITES_CLOSURE_KEY = 'referrals.writes' as ClosureKey;

export function selectReferralsWrites(
  flags: ClosureFlagsService | undefined,
  repository: ReferralsDrizzleRepository | undefined,
): { repository: ReferralsDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled(WRITES_CLOSURE_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "referrals.writes" is enabled but DatabaseService is not ' +
        'wired into ReferralsModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

type Tx = {
  query: (
    text: string,
    params?: unknown[],
  ) => Promise<Record<string, unknown>[]>;
};

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') {
    throw codedError('P2002', 'Unique constraint failed (referrals)', err);
  }
  if (code === '23503') {
    throw codedError('P2003', 'Foreign key constraint failed (referrals)', err);
  }
  throw err;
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

  // ── Writes (packet18-D, 'referrals.writes', flag-off) ──
  // PINNED Prisma: convertLead / convertForOrder — atomic claim +
  // coupon/reward minting + totalReward money arithmetic is an
  // exactly-once money closure; never split across pools.
  // Converted below: settings upsert (poisha ints pass through in
  // JSON, validated/capped in the service), referral create
  // (totalReward Decimal default pass-through ::text), lead claim
  // (guard reads folded in), setActive.

  /**
   * Settings read-modify-write in ONE tx (Prisma path read then
   * upserted non-atomically; folding only removes the lost-update
   * window). `merge` is the service's pure parse+merge; it
   * receives the stored value (or null) and returns the JSON to
   * store. Upsert on the (tenant_id, key) primary key.
   */
  async upsertSettings(
    tenantId: string,
    key: string,
    merge: (currentValue: string | null) => string,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT s.value FROM "SystemSetting" s ` +
            `WHERE s.tenant_id = $1 AND s.key = $2 LIMIT 1`,
          [tenantId, key],
        );
        const value = merge(rows.length > 0 ? (rows[0].value as string) : null);
        await tx.query(
          `INSERT INTO "SystemSetting" AS s ` +
            `(tenant_id, key, value, "updatedAt") ` +
            `VALUES ($1, $2, $3, ${NOW_UTC}) ` +
            `ON CONFLICT (tenant_id, key) DO UPDATE ` +
            `SET value = EXCLUDED.value, "updatedAt" = ${NOW_UTC} ` +
            `RETURNING s.key`,
          [tenantId, key, value],
        );
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Existing referral (+ latest 20 rewards, read-path shape) or
   * create with the first free candidate code — existence check,
   * code-uniqueness loop and INSERT in one tx. Candidate codes
   * are generated by the service (random, 5 attempts, exact
   * Prisma-path error when all clash). Create race on the
   * (tenant_id, code) unique surfaces as coded P2002, as Prisma.
   */
  async getOrCreateReferral(
    tenantId: string,
    userId: string,
    candidateCodes: string[],
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const existing = await tx.query(
          `SELECT ${cols('r', REFERRAL)} FROM "Referral" r ` +
            `WHERE r.tenant_id = $1 AND r."referrerId" = $2 ` +
            `ORDER BY r.id ASC LIMIT 1`,
          [tenantId, userId],
        );
        if (existing.length > 0) {
          const rewards = await tx.query(
            `SELECT ${cols('w', REWARD)} FROM "ReferralReward" w ` +
              `WHERE w.tenant_id = $1 AND w."referralId" = $2 ` +
              `ORDER BY w."givenAt" DESC, w.id DESC LIMIT 20`,
            [tenantId, existing[0].id as string],
          );
          return {
            ...mapRow(existing[0], REFERRAL),
            rewards: rewards.map((r) => mapRow(r, REWARD)),
          };
        }
        for (const code of candidateCodes) {
          const clash = await tx.query(
            `SELECT r.id FROM "Referral" r ` +
              `WHERE r.tenant_id = $1 AND r.code = $2 LIMIT 1`,
            [tenantId, code],
          );
          if (clash.length > 0) continue;
          try {
            const rows = await tx.query(
              `INSERT INTO "Referral" AS r ` +
                `(tenant_id, id, code, "referrerId", "totalReferrals", ` +
                `"totalReward", "isActive", "createdAt", "updatedAt") ` +
                `VALUES ($1, $2, $3, $4, $5, $6::numeric, $7, ` +
                `${NOW_UTC}, ${NOW_UTC}) ` +
                `RETURNING ${cols('r', REFERRAL)}`,
              [tenantId, randomUUID(), code, userId, 0, '0', true],
            );
            return { ...mapRow(rows[0], REFERRAL), rewards: [] };
          } catch (err) {
            rethrowMapped(err);
          }
        }
        throw new Error(
          'Unable to generate unique referral code after 5 attempts',
        );
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Lead claim: every Prisma guard read (code/referrer phone,
   * existing lead, prior-customer orders, daily rate limit) +
   * INSERT in one tx, exact Prisma error order/messages. The
   * referrer phone is selected for the self-referral check only
   * and never returned. `isSelfPhone` is the service's pure
   * phone-variant check.
   */
  async claimReferral(
    tenantId: string,
    input: {
      code: string;
      phone: string;
      variants: string[];
      name: string | null;
      since: Date;
      maxLeadsPerDay: number;
      isSelfPhone: (referrerPhoneNumber: string) => boolean;
    },
  ): Promise<{ id: string; status: string }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const referrals = await tx.query(
          `SELECT r.id, r."isActive" AS "isActive", ` +
            `u."phoneNumber" AS "referrerPhoneNumber" ` +
            `FROM "Referral" r LEFT JOIN "User" u ` +
            `ON u.id = r."referrerId" AND u.tenant_id = $1 ` +
            `WHERE r.tenant_id = $1 AND r.code = $2 LIMIT 1`,
          [tenantId, input.code],
        );
        if (referrals.length === 0) {
          throw new NotFoundException('Invalid referral code');
        }
        const referral = referrals[0];
        if (!referral.isActive) {
          throw new BadRequestException('Referral code is inactive');
        }
        if (input.isSelfPhone(referral.referrerPhoneNumber as string)) {
          throw new BadRequestException(
            'You cannot use your own referral code',
          );
        }
        const existingLead = await tx.query(
          `SELECT l.id FROM "ReferralLead" l ` +
            `WHERE l.tenant_id = $1 AND l.phone = ANY($2::text[]) LIMIT 1`,
          [tenantId, input.variants],
        );
        if (existingLead.length > 0) {
          throw new ConflictException(
            'This number has already used a referral code',
          );
        }
        const priorCustomer = await tx.query(
          `SELECT c.id, (SELECT COUNT(*)::int FROM "Order" o ` +
            `WHERE o.tenant_id = $1 AND o."customerId" = c.id) ` +
            `AS "ordersCount" FROM "CustomerProfile" c ` +
            `WHERE c.tenant_id = $1 AND c.phone = ANY($2::text[]) ` +
            `ORDER BY c.id ASC LIMIT 1`,
          [tenantId, input.variants],
        );
        if (
          priorCustomer.length > 0 &&
          (priorCustomer[0].ordersCount as number) > 0
        ) {
          throw new ConflictException('This number is already a customer');
        }
        const recent = await tx.query(
          `SELECT COUNT(*)::int AS n FROM "ReferralLead" l ` +
            `WHERE l.tenant_id = $1 AND l."referralId" = $2 ` +
            `AND l."createdAt" >= ($3::timestamptz AT TIME ZONE 'UTC')`,
          [tenantId, referral.id as string, input.since.toISOString()],
        );
        if ((recent[0].n as number) >= input.maxLeadsPerDay) {
          throw new BadRequestException('Referral limit reached for today');
        }
        try {
          const rows = await tx.query(
            `INSERT INTO "ReferralLead" AS l ` +
              `(tenant_id, id, "referralId", phone, name, status, ` +
              `"orderId", "rewardAmount", "rewardGiven", ` +
              `"createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL, $7, ` +
              `${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${cols('l', LEAD)}`,
            [
              tenantId,
              randomUUID(),
              referral.id as string,
              input.phone,
              input.name,
              'pending',
              false,
            ],
          );
          const lead = mapRow(rows[0], LEAD);
          return { id: lead.id as string, status: lead.status as string };
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** Guard + isActive update; totalReward Decimal exact ::text. */
  async setActive(tenantId: string, id: string, isActive: boolean) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const existing = await tx.query(
          `SELECT r.id FROM "Referral" r ` +
            `WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (existing.length === 0) {
          throw new NotFoundException('Referral not found');
        }
        const rows = await tx.query(
          `UPDATE "Referral" AS r SET "isActive" = $3, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE r.tenant_id = $1 AND r.id = $2 ` +
            `RETURNING ${cols('r', REFERRAL)}`,
          [tenantId, id, isActive],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (Referral)');
        }
        return mapRow(rows[0], REFERRAL);
      },
      WRITE_OPTIONS,
    );
  }
}
