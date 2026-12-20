import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for gateways (packet15-I, dual-path flag-off).
 * Covers ONLY admin/staff config reads in GatewayConfigController:
 * findAllOptions (options+gateways+account), findAllAdmin
 * (gateways+paymentOption+account+bankAccounts),
 * findProductOverrides/findComboOverrides (+paymentOption),
 * findAllBankAccounts (bank gateway existence id + accounts),
 * findOne(:code) (+bankAccounts).
 *
 * SECRET RULE — credentials VALUES are never selected. The only
 * credential-derived output is credentialKeys, computed inside
 * PostgreSQL (jsonb_each key filter mirroring the controller's
 * Object.entries mask: non-blank strings and non-null
 * non-strings); only key names cross the wire. No query below
 * references credentials in its select list except that
 * aggregate, and specs assert no secret value can appear.
 *
 * Writes (packet20b, 'gateways.writes'): ONLY the safe
 * config writes that never touch credential values or move
 * money — upsertOption (PaymentOption), product/combo
 * payment-option override upsert/delete (partial-amount
 * config bound as exact decimal strings, never float
 * arithmetic; the ensure-PaymentOption self-heal is folded
 * into the same tx), and bank-account create/update/delete
 * (customer-facing NPSB instructions, not secrets; bank
 * gateway existence selects id only). Each is ONE read-write
 * withTenant tx folding the Prisma path's pre-checks.
 * 23505 -> coded P2002, 23503 -> coded P2003, missing
 * override -> coded P2025 (controller maps to its exact
 * NotFound); bank guards throw the controller's exact
 * NotFound messages. id app-generated; createdAt=updatedAt
 * =(now() AT TIME ZONE 'UTC'), updatedAt bumped on update
 * incl. empty-data updates; undefined stripped, explicit
 * null binds NULL. Only allowlisted fields are written
 * (the Prisma override path spread the raw dto).
 *
 * EXCLUSIONS — deliberately PINNED on Prisma:
 * - Public findAll list: checkout visibility
 *   (money-adjacent) and gatewayVisible() needs the PipraPay
 *   configured check over credential values; public-route
 *   tenant-context proof is also still owed (CAUTIONS brands
 *   item). Flips only with that proof + a SQL-side configured
 *   boolean, never by selecting secrets. (Staff payment-form
 *   list converted packet49-C as
 *   'gateways.payment-form-presence', SQL-side configured
 *   boolean; still Prisma under THIS flag.)
 * - BkashPgw/PipraPay services+controllers: credential reads
 *   for provider API calls and payment write transactions
 *   (money movement, exactly-once claim/updateMany).
 * - createGateway/upsertGateway: converted packet41-C as
 *   'gateways.credential-merge' (gateway-credential-merge-
 *   drizzle.repository.ts, merge computed in SQL so stored
 *   values never leave PG); still Prisma under THIS flag.
 * - ensureStandardGateways bootstrap seed (writes the
 *   credentials column, settlement ensures, no request
 *   tenant closure) and the findAllOptions ensure self-heal
 *   (never atomic with the list read; stays Prisma).
 *
 * Parameterized pure SQL; $1 tenant id in every query/join
 * (defence in depth over withTenant RLS). Parent-first +
 * IN(...) assembly, no JOIN fan-out for bankAccounts.
 * ProductPaymentOption partial amounts DECIMAL pinned ::text
 * -> Prisma.Decimal exact. Enums ::text. TIMESTAMP(3) AT TIME
 * ZONE 'UTC'. Tiebreakers only order Prisma-unspecified ties.
 * Errors surface; no silent Prisma fallback.
 */

type Row = Record<string, unknown>;
const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowPgAsPrisma(err: unknown, table: string): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505')
    throw codedError('P2002', `Unique constraint failed (${table})`, err);
  if (code === '23503')
    throw codedError('P2003', `Foreign key constraint failed (${table})`, err);
  throw err;
}

/**
 * ensurePaymentOption defaults, mirrored from the controller
 * (create-only self-heal; folded into override write txs so
 * the closure never splits across pools). A defaults change
 * must land in both places; the golden diff guards it.
 */
const OPTION_DEFAULTS: Record<
  string,
  { name: string; description: string; sortOrder: number }
> = {
  FULL_PAYMENT: {
    name: 'Full Payment',
    description: 'Pay the full order amount online',
    sortOrder: 1,
  },
  PARTIAL_PAYMENT: {
    name: 'Partial Payment',
    description: 'Pay a partial amount online, rest on delivery',
    sortOrder: 2,
  },
  CASH_ON_DELIVERY: {
    name: 'Cash on Delivery',
    description: 'Pay in cash when order is delivered',
    sortOrder: 3,
  },
};

export interface UpsertOptionInput {
  name?: string;
  description?: string | null;
  enabled?: boolean;
  sortOrder?: number;
}

export interface OverrideInput {
  enabled?: boolean;
  partialFixedAmount?: number | null;
  partialPercentage?: number | null;
}

export interface BankAccountInput {
  bankName?: string;
  accountHolderName?: string;
  accountNumber?: string;
  branchName?: string;
  routingNumber?: string;
  accountType?: string;
  isActive?: boolean;
  sortOrder?: number;
}

const toDate = (v: unknown): Date =>
  v instanceof Date ? v : new Date(v as string);
function toNullableDecimal(v: unknown): Prisma.Decimal | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string')
    throw new Error(
      `Expected DECIMAL wire string, got ${typeof v}; refusing float money path`,
    );
  return new Prisma.Decimal(v);
}

/**
 * Key names only; values are evaluated inside PG and never
 * selected. filtered=false returns every key (createGateway's
 * maskCreated Object.keys parity, packet41-C); the default keeps
 * only non-blank keys (maskSaved / admin-list parity).
 */
export const CREDENTIAL_KEYS = (alias: string, filtered = true) =>
  `CASE WHEN jsonb_typeof(COALESCE(${alias}.credentials, '{}'::jsonb)) = 'object' THEN ` +
  `COALESCE((SELECT array_agg(k ORDER BY ord) FROM (` +
  `SELECT key AS k, row_number() OVER () AS ord ` +
  `FROM jsonb_each(${alias}.credentials) AS e(key, value) ` +
  (filtered
    ? `WHERE (jsonb_typeof(value) = 'string' AND btrim(value #>> '{}') <> '') ` +
      `OR jsonb_typeof(value) NOT IN ('string', 'null') `
    : ``) +
  `) s), ARRAY[]::text[]) ` +
  `ELSE ARRAY[]::text[] END AS "credentialKeys"`;

export const GATEWAY_COLS = (a: string, filteredKeys = true) =>
  [
    `${a}.tenant_id AS "tenantId"`,
    `${a}.id`,
    `${a}.code`,
    `${a}.name`,
    `${a}.type`,
    `${a}."paymentOptionType"::text AS "paymentOptionType"`,
    `${a}.enabled`,
    `${a}.mode`,
    `${a}."phoneNumber"`,
    `${a}."accountId"`,
    `${a}."sortOrder"`,
    `${a}."staffAutoVerifiedOverride"`,
    `${a}."editAllowedOverride"`,
    `${a}."showOnStorefront"`,
    `${a}."showOnAdmin"`,
    `${a}."showOnPos"`,
    `${a}."logoUrl"`,
    `(${a}."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
    `(${a}."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
    CREDENTIAL_KEYS(a, filteredKeys),
  ].join(', ');

const OPTION_COLS = (a: string, prefix = '') =>
  [
    `${a}.tenant_id AS "${prefix}tenantId"`,
    `${a}.id AS "${prefix}id"`,
    `${a}.type::text AS "${prefix}type"`,
    `${a}.name AS "${prefix}name"`,
    `${a}.description AS "${prefix}description"`,
    `${a}.enabled AS "${prefix}enabled"`,
    `${a}."sortOrder" AS "${prefix}sortOrder"`,
    `(${a}."createdAt" AT TIME ZONE 'UTC') AS "${prefix}createdAt"`,
    `(${a}."updatedAt" AT TIME ZONE 'UTC') AS "${prefix}updatedAt"`,
  ].join(', ');

function mapOption(r: Row, prefix = '') {
  const g = (k: string) => r[`${prefix}${k}`];
  return {
    tenantId: g('tenantId') as string,
    id: g('id') as string,
    type: g('type') as string,
    name: g('name') as string,
    description: g('description') as string | null,
    enabled: g('enabled') as boolean,
    sortOrder: g('sortOrder') as number,
    createdAt: toDate(g('createdAt')),
    updatedAt: toDate(g('updatedAt')),
  };
}

export function mapGateway(r: Row) {
  return {
    tenantId: r.tenantId as string,
    id: r.id as string,
    code: r.code as string,
    name: r.name as string,
    type: r.type as string,
    paymentOptionType: r.paymentOptionType as string,
    enabled: r.enabled as boolean,
    mode: r.mode as string,
    phoneNumber: r.phoneNumber as string | null,
    accountId: r.accountId as string | null,
    sortOrder: r.sortOrder as number,
    staffAutoVerifiedOverride: r.staffAutoVerifiedOverride as boolean | null,
    editAllowedOverride: r.editAllowedOverride as boolean | null,
    showOnStorefront: r.showOnStorefront as boolean,
    showOnAdmin: r.showOnAdmin as boolean,
    showOnPos: r.showOnPos as boolean,
    logoUrl: r.logoUrl as string | null,
    createdAt: toDate(r.createdAt),
    updatedAt: toDate(r.updatedAt),
    credentialKeys: (r.credentialKeys as string[] | null) ?? [],
  };
}

function mapBankAccount(r: Row) {
  return {
    tenantId: r.tenantId as string,
    id: r.id as string,
    gatewayId: r.gatewayId as string,
    bankName: r.bankName as string,
    accountHolderName: r.accountHolderName as string,
    accountNumber: r.accountNumber as string,
    branchName: r.branchName as string,
    routingNumber: r.routingNumber as string,
    accountType: r.accountType as string,
    isActive: r.isActive as boolean,
    sortOrder: r.sortOrder as number,
    createdAt: toDate(r.createdAt),
    updatedAt: toDate(r.updatedAt),
  };
}

const BANK_COLS =
  `b.tenant_id AS "tenantId", b.id, b."gatewayId", b."bankName", ` +
  `b."accountHolderName", b."accountNumber", b."branchName", ` +
  `b."routingNumber", b."accountType"::text AS "accountType", b."isActive", ` +
  `b."sortOrder", (b."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `(b."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

export class GatewaysDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private async accountsById(tx: any, tenantId: string, ids: string[]) {
    const uniq = [...new Set(ids.filter(Boolean))];
    const rows: Row[] = uniq.length
      ? await tx.query(
          `SELECT a.id, a.code, a.name, a.type::text AS type FROM "Account" a ` +
            `WHERE a.tenant_id = $1 AND a.id = ANY($2::text[])`,
          [tenantId, uniq],
        )
      : [];
    return new Map(
      rows.map((a) => [
        a.id as string,
        {
          id: a.id as string,
          code: a.code as string,
          name: a.name as string,
          type: a.type as string,
        },
      ]),
    );
  }

  private async bankAccountsByGateway(
    tx: any,
    tenantId: string,
    gatewayIds: string[],
  ) {
    const rows: Row[] = gatewayIds.length
      ? await tx.query(
          `SELECT ${BANK_COLS} FROM "BankAccount" b ` +
            `WHERE b.tenant_id = $1 AND b."gatewayId" = ANY($2::text[]) ` +
            `ORDER BY b."sortOrder" ASC, b.id ASC`,
          [tenantId, gatewayIds],
        )
      : [];
    const byGateway = new Map<string, ReturnType<typeof mapBankAccount>[]>();
    for (const r of rows) {
      const list = byGateway.get(r.gatewayId as string) ?? [];
      list.push(mapBankAccount(r));
      byGateway.set(r.gatewayId as string, list);
    }
    return byGateway;
  }

  /** Options with nested gateways+account, Prisma include shape. */
  async findAllOptions(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const options = await tx.query(
          `SELECT ${OPTION_COLS('o')} FROM "PaymentOption" o ` +
            `WHERE o.tenant_id = $1 ORDER BY o."sortOrder" ASC, o.type ASC`,
          [tenantId],
        );
        const gateways = await tx.query(
          `SELECT ${GATEWAY_COLS('g')} FROM "PaymentGateway" g ` +
            `WHERE g.tenant_id = $1 ORDER BY g."sortOrder" ASC, g.id ASC`,
          [tenantId],
        );
        const accounts = await this.accountsById(
          tx,
          tenantId,
          gateways.map((g: Row) => g.accountId as string),
        );
        return options.map((o: Row) => {
          const option = mapOption(o);
          return {
            ...option,
            gateways: gateways
              .filter((g: Row) => g.paymentOptionType === option.type)
              .map((g: Row) => {
                const { credentialKeys, ...rest } = mapGateway(g);
                return {
                  ...rest,
                  account: g.accountId
                    ? (accounts.get(g.accountId as string) ?? null)
                    : null,
                  credentialKeys,
                };
              }),
          };
        });
      },
      READ_OPTIONS,
    );
  }

  /** Gateways + paymentOption + account + bankAccounts (admin list). */
  async findAllAdmin(tenantId: string, optionType?: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        let where = 'g.tenant_id = $1';
        if (optionType) {
          params.push(optionType);
          where += ` AND g."paymentOptionType" = $2::"PaymentOptionType"`;
        }
        const rows = await tx.query(
          `SELECT ${GATEWAY_COLS('g')}, ${OPTION_COLS('o', 'option_')} ` +
            `FROM "PaymentGateway" g ` +
            `LEFT JOIN "PaymentOption" o ON o.tenant_id = $1 AND o.type = g."paymentOptionType" ` +
            `WHERE ${where} ORDER BY g."paymentOptionType" ASC, g."sortOrder" ASC, g.id ASC`,
          params,
        );
        const accounts = await this.accountsById(
          tx,
          tenantId,
          rows.map((g: Row) => g.accountId as string),
        );
        const banks = await this.bankAccountsByGateway(
          tx,
          tenantId,
          rows.map((g: Row) => g.id as string),
        );
        return rows.map((r: Row) => ({
          ...mapGateway(r),
          paymentOption: r.option_id ? mapOption(r, 'option_') : null,
          account: r.accountId
            ? (accounts.get(r.accountId as string) ?? null)
            : null,
          bankAccounts: banks.get(r.id as string) ?? [],
        }));
      },
      READ_OPTIONS,
    );
  }

  private async overrides(
    tenantId: string,
    column: 'productId' | 'comboId',
    id: string,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT p.tenant_id AS "tenantId", p.id, p."productId", p."comboId", ` +
            `p."paymentOptionType"::text AS "paymentOptionType", p.enabled, ` +
            `p."partialFixedAmount"::text AS "partialFixedAmount", ` +
            `p."partialPercentage"::text AS "partialPercentage", ` +
            `(p."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `(p."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", ` +
            `${OPTION_COLS('o', 'option_')} ` +
            `FROM "ProductPaymentOption" p ` +
            `LEFT JOIN "PaymentOption" o ON o.tenant_id = $1 AND o.type = p."paymentOptionType" ` +
            `WHERE p.tenant_id = $1 AND p."${column}" = $2 ORDER BY p.id ASC`,
          [tenantId, id],
        );
        return rows.map((r: Row) => ({
          tenantId: r.tenantId as string,
          id: r.id as string,
          productId: r.productId as string | null,
          comboId: r.comboId as string | null,
          paymentOptionType: r.paymentOptionType as string,
          enabled: r.enabled as boolean,
          partialFixedAmount: toNullableDecimal(r.partialFixedAmount),
          partialPercentage: toNullableDecimal(r.partialPercentage),
          createdAt: toDate(r.createdAt),
          updatedAt: toDate(r.updatedAt),
          paymentOption: r.option_id ? mapOption(r, 'option_') : null,
        }));
      },
      READ_OPTIONS,
    );
  }

  findProductOverrides(tenantId: string, productId: string) {
    return this.overrides(tenantId, 'productId', productId);
  }
  findComboOverrides(tenantId: string, comboId: string) {
    return this.overrides(tenantId, 'comboId', comboId);
  }

  /** Bank gateway existence (id only — never credentials) + accounts. */
  async findAllBankAccounts(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const gw = await tx.query(
          `SELECT g.id FROM "PaymentGateway" g ` +
            `WHERE g.tenant_id = $1 AND g.code = 'bank' LIMIT 1`,
          [tenantId],
        );
        if (gw.length === 0) return null;
        const banks = await this.bankAccountsByGateway(tx, tenantId, [
          gw[0].id as string,
        ]);
        return banks.get(gw[0].id as string) ?? [];
      },
      READ_OPTIONS,
    );
  }

  async findOneByCode(tenantId: string, code: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${GATEWAY_COLS('g')} FROM "PaymentGateway" g ` +
            `WHERE g.tenant_id = $1 AND g.code = $2 LIMIT 1`,
          [tenantId, code],
        );
        if (rows.length === 0) return null;
        const banks = await this.bankAccountsByGateway(tx, tenantId, [
          rows[0].id as string,
        ]);
        return {
          ...mapGateway(rows[0]),
          bankAccounts: banks.get(rows[0].id as string) ?? [],
        };
      },
      READ_OPTIONS,
    );
  }

  // ================= writes ('gateways.writes') =================

  /**
   * upsertOption leg: INSERT ... ON CONFLICT (tenant_id, type)
   * DO UPDATE provided fields only (+updatedAt bump incl.
   * empty data), one tx. Create defaults mirror the Prisma
   * create payload (display name, enabled/sortOrder schema
   * defaults when absent).
   */
  async upsertOption(
    tenantId: string,
    type: string,
    data: UpsertOptionInput,
    createName: string,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [
          tenantId,
          randomUUID(),
          type,
          data.name ?? createName,
          data.description ?? null,
          data.enabled ?? true,
          data.sortOrder ?? 0,
        ];
        const sets: string[] = [];
        const fields: Array<[keyof UpsertOptionInput, string]> = [
          ['name', 'name'],
          ['description', 'description'],
          ['enabled', 'enabled'],
          ['sortOrder', '"sortOrder"'],
        ];
        for (const [key, column] of fields) {
          if (data[key] !== undefined) {
            params.push(data[key]);
            sets.push(`${column} = $${params.length}`);
          }
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        try {
          const rows = await tx.query(
            `INSERT INTO "PaymentOption" AS o ` +
              `(tenant_id, id, type, name, description, enabled, ` +
              `"sortOrder", "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3::"PaymentOptionType", $4, $5, $6, $7, ` +
              `${NOW_UTC}, ${NOW_UTC}) ` +
              `ON CONFLICT (tenant_id, type) DO UPDATE SET ${sets.join(', ')} ` +
              `RETURNING ${OPTION_COLS('o')}`,
            params,
          );
          return mapOption(rows[0]);
        } catch (err) {
          rethrowPgAsPrisma(err, 'PaymentOption');
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** Create-only PaymentOption self-heal inside a write tx. */
  private async ensureOption(tx: any, tenantId: string, type: string) {
    const def = OPTION_DEFAULTS[type];
    if (!def) return;
    await tx.query(
      `INSERT INTO "PaymentOption" AS o ` +
        `(tenant_id, id, type, name, description, enabled, ` +
        `"sortOrder", "createdAt", "updatedAt") ` +
        `VALUES ($1, $2, $3::"PaymentOptionType", $4, $5, true, $6, ` +
        `${NOW_UTC}, ${NOW_UTC}) ` +
        `ON CONFLICT (tenant_id, type) DO NOTHING`,
      [tenantId, randomUUID(), type, def.name, def.description, def.sortOrder],
    );
  }

  private overrideCols(a: string) {
    return (
      `${a}.tenant_id AS "tenantId", ${a}.id, ${a}."productId", ` +
      `${a}."comboId", ${a}."paymentOptionType"::text AS "paymentOptionType", ` +
      `${a}.enabled, ${a}."partialFixedAmount"::text AS "partialFixedAmount", ` +
      `${a}."partialPercentage"::text AS "partialPercentage", ` +
      `(${a}."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
      `(${a}."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`
    );
  }

  private mapOverride(r: Row) {
    return {
      tenantId: r.tenantId as string,
      id: r.id as string,
      productId: r.productId as string | null,
      comboId: r.comboId as string | null,
      paymentOptionType: r.paymentOptionType as string,
      enabled: r.enabled as boolean,
      partialFixedAmount: toNullableDecimal(r.partialFixedAmount),
      partialPercentage: toNullableDecimal(r.partialPercentage),
      createdAt: toDate(r.createdAt),
      updatedAt: toDate(r.updatedAt),
    };
  }

  /**
   * Override upsert leg (product or combo): ensure option ->
   * existing-row lookup -> UPDATE or INSERT, one tx.
   * DIVERGENCE (golden-proven, packet20b): the Prisma path's
   * compound unique (productId, comboId, type) always carries
   * a NULL leg, and the generated client rejects it
   * ("Argument `comboId`/`productId` must not be null") —
   * override upsert/delete are broken on the Prisma path
   * today. This path implements the intended upsert; row
   * shape is zero-diff vs Prisma create/update/delete by id.
   * Flag-on therefore FIXES these endpoints; Boss/parent
   * must approve that behavior change at flip time, or fix
   * the Prisma path first. Partial amounts
   * bind as exact decimal strings (String(number)), never
   * float arithmetic; RETURNING pins ::text -> Decimal.
   */
  async upsertOverride(
    tenantId: string,
    kind: 'product' | 'combo',
    targetId: string,
    type: string,
    dto: OverrideInput,
  ) {
    const targetCol = kind === 'product' ? 'productId' : 'comboId';
    const otherCol = kind === 'product' ? 'comboId' : 'productId';
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await this.ensureOption(tx, tenantId, type);
        const existing = await tx.query(
          `SELECT p.id FROM "ProductPaymentOption" p ` +
            `WHERE p.tenant_id = $1 AND p."${targetCol}" = $2 ` +
            `AND p."${otherCol}" IS NULL ` +
            `AND p."paymentOptionType" = $3::"PaymentOptionType" ` +
            `ORDER BY p."createdAt" ASC, p.id ASC LIMIT 1`,
          [tenantId, targetId, type],
        );
        const decimal = (v: number | null | undefined) =>
          v === undefined || v === null ? null : String(v);
        try {
          if (existing.length > 0) {
            const sets: string[] = [];
            const params: unknown[] = [tenantId, existing[0].id];
            if (dto.enabled !== undefined) {
              params.push(dto.enabled);
              sets.push(`enabled = $${params.length}`);
            }
            if (dto.partialFixedAmount !== undefined) {
              params.push(decimal(dto.partialFixedAmount));
              sets.push(
                `"partialFixedAmount" = $${params.length}::numeric(10,2)`,
              );
            }
            if (dto.partialPercentage !== undefined) {
              params.push(decimal(dto.partialPercentage));
              sets.push(
                `"partialPercentage" = $${params.length}::numeric(5,2)`,
              );
            }
            sets.push(`"updatedAt" = ${NOW_UTC}`);
            const rows = await tx.query(
              `UPDATE "ProductPaymentOption" AS p SET ${sets.join(', ')} ` +
                `WHERE p.tenant_id = $1 AND p.id = $2 ` +
                `RETURNING ${this.overrideCols('p')}`,
              params,
            );
            if (rows.length === 0)
              throw codedError(
                'P2025',
                'Record to update not found (ProductPaymentOption)',
              );
            return this.mapOverride(rows[0]);
          }
          const rows = await tx.query(
            `INSERT INTO "ProductPaymentOption" AS p ` +
              `(tenant_id, id, "productId", "comboId", "paymentOptionType", ` +
              `enabled, "partialFixedAmount", "partialPercentage", ` +
              `"createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5::"PaymentOptionType", $6, ` +
              `$7::numeric(10,2), $8::numeric(5,2), ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${this.overrideCols('p')}`,
            [
              tenantId,
              randomUUID(),
              kind === 'product' ? targetId : null,
              kind === 'combo' ? targetId : null,
              type,
              dto.enabled ?? true,
              decimal(dto.partialFixedAmount),
              decimal(dto.partialPercentage),
            ],
          );
          return this.mapOverride(rows[0]);
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowPgAsPrisma(err, 'ProductPaymentOption');
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Override delete leg: single-row DELETE (oldest match if
   * legacy duplicates exist) RETURNING; 0 rows -> coded
   * P2025, controller maps to its exact NotFound.
   */
  async deleteOverride(
    tenantId: string,
    kind: 'product' | 'combo',
    targetId: string,
    type: string,
  ) {
    const targetCol = kind === 'product' ? 'productId' : 'comboId';
    const otherCol = kind === 'product' ? 'comboId' : 'productId';
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `DELETE FROM "ProductPaymentOption" AS p ` +
            `WHERE p.tenant_id = $1 AND p.id = (` +
            `SELECT q.id FROM "ProductPaymentOption" q ` +
            `WHERE q.tenant_id = $1 AND q."${targetCol}" = $2 ` +
            `AND q."${otherCol}" IS NULL ` +
            `AND q."paymentOptionType" = $3::"PaymentOptionType" ` +
            `ORDER BY q."createdAt" ASC, q.id ASC LIMIT 1) ` +
            `RETURNING ${this.overrideCols('p')}`,
          [tenantId, targetId, type],
        );
        if (rows.length === 0)
          throw codedError(
            'P2025',
            'Record to delete not found (ProductPaymentOption)',
          );
        return this.mapOverride(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /** Bank gateway existence (id only — never credentials). */
  private async requireBankGatewayId(tx: any, tenantId: string) {
    const gw = await tx.query(
      `SELECT g.id FROM "PaymentGateway" g ` +
        `WHERE g.tenant_id = $1 AND g.code = 'bank' LIMIT 1`,
      [tenantId],
    );
    if (gw.length === 0)
      throw new NotFoundException(
        'Bank gateway is not configured yet (run the gateway seed)',
      );
    return gw[0].id as string;
  }

  /** Bank-account create leg: gateway guard + INSERT, one tx. */
  async createBankAccount(
    tenantId: string,
    dto: BankAccountInput &
      Required<
        Pick<
          BankAccountInput,
          | 'bankName'
          | 'accountHolderName'
          | 'accountNumber'
          | 'branchName'
          | 'routingNumber'
          | 'accountType'
        >
      >,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const gatewayId = await this.requireBankGatewayId(tx, tenantId);
        try {
          const rows = await tx.query(
            `INSERT INTO "BankAccount" AS b ` +
              `(tenant_id, id, "gatewayId", "bankName", "accountHolderName", ` +
              `"accountNumber", "branchName", "routingNumber", "accountType", ` +
              `"isActive", "sortOrder", "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ` +
              `$9::"BankAccountType", $10, $11, ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${BANK_COLS}`,
            [
              tenantId,
              randomUUID(),
              gatewayId,
              dto.bankName,
              dto.accountHolderName,
              dto.accountNumber,
              dto.branchName,
              dto.routingNumber,
              dto.accountType,
              dto.isActive ?? true,
              dto.sortOrder ?? 0,
            ],
          );
          return mapBankAccount(rows[0]);
        } catch (err) {
          rethrowPgAsPrisma(err, 'BankAccount');
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Bank-account update leg: gateway guard -> scoped
   * existence (404) -> UPDATE provided fields, one tx.
   */
  async updateBankAccount(tenantId: string, id: string, dto: BankAccountInput) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const gatewayId = await this.requireBankGatewayId(tx, tenantId);
        const existing = await tx.query(
          `SELECT b.id FROM "BankAccount" b ` +
            `WHERE b.tenant_id = $1 AND b.id = $2 AND b."gatewayId" = $3 ` +
            `LIMIT 1`,
          [tenantId, id, gatewayId],
        );
        if (existing.length === 0)
          throw new NotFoundException(`Bank account "${id}" not found`);
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const fields: Array<[keyof BankAccountInput, string]> = [
          ['bankName', '"bankName"'],
          ['accountHolderName', '"accountHolderName"'],
          ['accountNumber', '"accountNumber"'],
          ['branchName', '"branchName"'],
          ['routingNumber', '"routingNumber"'],
          ['accountType', '"accountType"'],
          ['isActive', '"isActive"'],
          ['sortOrder', '"sortOrder"'],
        ];
        for (const [key, column] of fields) {
          if (dto[key] !== undefined) {
            params.push(dto[key]);
            sets.push(
              key === 'accountType'
                ? `${column} = $${params.length}::"BankAccountType"`
                : `${column} = $${params.length}`,
            );
          }
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        try {
          const rows = await tx.query(
            `UPDATE "BankAccount" AS b SET ${sets.join(', ')} ` +
              `WHERE b.tenant_id = $1 AND b.id = $2 ` +
              `RETURNING ${BANK_COLS}`,
            params,
          );
          if (rows.length === 0)
            throw new NotFoundException(`Bank account "${id}" not found`);
          return mapBankAccount(rows[0]);
        } catch (err) {
          if (err instanceof NotFoundException) throw err;
          rethrowPgAsPrisma(err, 'BankAccount');
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** Bank-account delete leg: gateway + scoped guards + DELETE. */
  async deleteBankAccount(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const gatewayId = await this.requireBankGatewayId(tx, tenantId);
        const existing = await tx.query(
          `SELECT b.id FROM "BankAccount" b ` +
            `WHERE b.tenant_id = $1 AND b.id = $2 AND b."gatewayId" = $3 ` +
            `LIMIT 1`,
          [tenantId, id, gatewayId],
        );
        if (existing.length === 0)
          throw new NotFoundException(`Bank account "${id}" not found`);
        const rows = await tx.query(
          `DELETE FROM "BankAccount" AS b ` +
            `WHERE b.tenant_id = $1 AND b.id = $2 ` +
            `RETURNING ${BANK_COLS}`,
          [tenantId, id],
        );
        if (rows.length === 0)
          throw new NotFoundException(`Bank account "${id}" not found`);
        return mapBankAccount(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }
}
