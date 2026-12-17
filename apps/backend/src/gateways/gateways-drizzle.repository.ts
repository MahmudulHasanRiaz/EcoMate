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
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma:
 * - Public findAll + payment-form list: checkout visibility
 *   (money-adjacent) and gatewayVisible() needs the PipraPay
 *   configured check over credential values; public-route
 *   tenant-context proof is also still owed (CAUTIONS brands
 *   item). Flips only with that proof + a SQL-side configured
 *   boolean, never by selecting secrets.
 * - BkashPgw/PipraPay services+controllers: credential reads
 *   for provider API calls and payment write transactions.
 * - ensureStandardGateways/ensurePaymentOption self-heal writes
 *   (findAllOptions still runs its Prisma ensure first; it was
 *   never atomic with the list read), create/upsert/delete
 *   writes, requireBankGateway full-row load in write paths.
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
const READ_OPTIONS = { accessMode: 'read-only', operationClass: 'read' } as const;

const toDate = (v: unknown): Date => (v instanceof Date ? v : new Date(v as string));
function toNullableDecimal(v: unknown): Prisma.Decimal | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string')
    throw new Error(`Expected DECIMAL wire string, got ${typeof v}; refusing float money path`);
  return new Prisma.Decimal(v);
}

/** Key names only; values are evaluated inside PG and never selected. */
const CREDENTIAL_KEYS = (alias: string) =>
  `CASE WHEN jsonb_typeof(COALESCE(${alias}.credentials, '{}'::jsonb)) = 'object' THEN ` +
  `COALESCE((SELECT array_agg(k ORDER BY ord) FROM (` +
  `SELECT key AS k, row_number() OVER () AS ord ` +
  `FROM jsonb_each(${alias}.credentials) AS e(key, value) ` +
  `WHERE (jsonb_typeof(value) = 'string' AND btrim(value #>> '{}') <> '') ` +
  `OR jsonb_typeof(value) NOT IN ('string', 'null')) s), ARRAY[]::text[]) ` +
  `ELSE ARRAY[]::text[] END AS "credentialKeys"`;

const GATEWAY_COLS = (a: string) =>
  [
    `${a}.tenant_id AS "tenantId"`, `${a}.id`, `${a}.code`, `${a}.name`,
    `${a}.type`, `${a}."paymentOptionType"::text AS "paymentOptionType"`,
    `${a}.enabled`, `${a}.mode`, `${a}."phoneNumber"`, `${a}."accountId"`,
    `${a}."sortOrder"`, `${a}."staffAutoVerifiedOverride"`,
    `${a}."editAllowedOverride"`, `${a}."showOnStorefront"`,
    `${a}."showOnAdmin"`, `${a}."showOnPos"`, `${a}."logoUrl"`,
    `(${a}."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
    `(${a}."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
    CREDENTIAL_KEYS(a),
  ].join(', ');

const OPTION_COLS = (a: string, prefix = '') =>
  [
    `${a}.tenant_id AS "${prefix}tenantId"`, `${a}.id AS "${prefix}id"`,
    `${a}.type::text AS "${prefix}type"`, `${a}.name AS "${prefix}name"`,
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
        { id: a.id as string, code: a.code as string, name: a.name as string, type: a.type as string },
      ]),
    );
  }

  private async bankAccountsByGateway(tx: any, tenantId: string, gatewayIds: string[]) {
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
          tx, tenantId, gateways.map((g: Row) => g.accountId as string),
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
                    ? accounts.get(g.accountId as string) ?? null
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
          tx, tenantId, rows.map((g: Row) => g.accountId as string),
        );
        const banks = await this.bankAccountsByGateway(
          tx, tenantId, rows.map((g: Row) => g.id as string),
        );
        return rows.map((r: Row) => ({
          ...mapGateway(r),
          paymentOption: r.option_id ? mapOption(r, 'option_') : null,
          account: r.accountId ? accounts.get(r.accountId as string) ?? null : null,
          bankAccounts: banks.get(r.id as string) ?? [],
        }));
      },
      READ_OPTIONS,
    );
  }

  private async overrides(tenantId: string, column: 'productId' | 'comboId', id: string) {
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
        const banks = await this.bankAccountsByGateway(tx, tenantId, [gw[0].id as string]);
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
        const banks = await this.bankAccountsByGateway(tx, tenantId, [rows[0].id as string]);
        return {
          ...mapGateway(rows[0]),
          bankAccounts: banks.get(rows[0].id as string) ?? [],
        };
      },
      READ_OPTIONS,
    );
  }
}
