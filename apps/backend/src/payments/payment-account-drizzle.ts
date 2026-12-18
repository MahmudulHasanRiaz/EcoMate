import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  COD_ALIASES,
  gatewaySettlementAccountSpec,
  ELIGIBLE_ACCOUNT_RULE,
  SURFACE_FLAG,
  SURFACE_LABEL,
  gatewayKey,
  type ConfiguredGateway,
  type EligibleAccount,
  type GatewaySurface,
} from './payment-account';

/**
 * Packet26-C — SQL InTx leaf twins of the payment-account.ts
 * gateway / asset-account READ helpers, JOINING the caller's
 * TenantTx (never opens its own tx, never splits the owning
 * exactly-once closure across pools). Prerequisite leaf for
 * 'orders.create' (PACKET-25-D design leg 19: staff partial
 * advance reads PaymentGateway + asset-account eligibility
 * inside the order tx); no closure key of its own and no live
 * caller yet — the owning closure's flag governs it, so flag
 * OFF is byte-identical Prisma today (packet25-B address-sync
 * precedent). POS sale-create's private gateway twins
 * (pos-sale-drizzle.repository gateway/resolveGatewayAccountId)
 * can dedupe onto these at integration.
 *
 * Scope: every READ helper in payment-account.ts —
 * findConfiguredGateway, requireConfiguredGateway,
 * assertEligibleAssetAccount, resolvePaymentAccountId,
 * normalizeAccountId, resolveConfiguredGatewayCode,
 * resolveGatewayAccountId, assertGatewayUsableOnSurface.
 * ensureGatewaySettlementAccount converted packet34-A as
 * standalone 'payments.settlement-account' below (its callers
 * run it as a separate post-create/bootstrap step, never in a
 * caller tx; credentials never selected).
 *
 * Parity: same inputs, same return shapes (ConfiguredGateway /
 * EligibleAccount select order), same exception types and
 * messages, same resolution order (exact → case-insensitive →
 * normalized code/name → COD alias), shared gatewayKey /
 * COD_ALIASES / surface maps imported from payment-account.ts
 * so the two paths cannot drift. The Prisma helpers'
 * unit-test-double convention (missing delegate → null / raw
 * passthrough) has NO SQL twin: a TenantTx always has query,
 * so the leaf always really reads — pinned, not a divergence
 * in production (production always has the delegate).
 *
 * Tenant isolation is defence-in-depth: every query carries
 * an explicit tenant_id = $1 predicate (the Prisma helpers
 * filter by code/id only and rely on RLS alone), so another
 * tenant's gateway code / account id reads as not-configured /
 * not-found here. Case-insensitive lookups use
 * lower(code) = lower($2) with ORDER BY id LIMIT 1 — Prisma's
 * mode:'insensitive' findFirst has no specified order when
 * several codes differ only by case; id order is the pinned
 * stabilisation (POS twin precedent). The normalized scan
 * (resolveConfiguredGatewayCode) reads the tenant's gateway
 * code/name/type/paymentOptionType list in id order; Prisma
 * findMany order was unspecified, first-match ties now
 * resolve deterministically by id.
 *
 * No Decimal column is read; no money arithmetic. Values are
 * bound parameters only — gateway codes / account ids never
 * reach SQL text.
 */

/** Caller TenantTx surface the leaf needs (structural, never a
 *  pool/session accessor; CustomerAddressTx precedent). */
export type PaymentAccountTx = {
  query: (
    sql: string,
    params?: unknown[],
  ) => Promise<Record<string, unknown>[]>;
};

const GATEWAY_COLS =
  'g.id, g.code, g.name, g.enabled, g.type, ' +
  'g."accountId" AS "accountId", ' +
  'g."showOnStorefront" AS "showOnStorefront", ' +
  'g."showOnAdmin" AS "showOnAdmin", g."showOnPos" AS "showOnPos"';

function mapGateway(row: Record<string, unknown>): ConfiguredGateway {
  return {
    id: row.id as string,
    code: row.code as string,
    name: row.name as string,
    enabled: row.enabled as boolean,
    type: row.type as string,
    accountId: (row.accountId as string | null) ?? null,
    showOnStorefront: row.showOnStorefront as boolean,
    showOnAdmin: row.showOnAdmin as boolean,
    showOnPos: row.showOnPos as boolean,
  };
}

/** findConfiguredGateway twin: exact-code lookup, null when the
 *  gateway is not configured for this tenant. */
export async function findConfiguredGatewayInTx(
  tx: PaymentAccountTx,
  tenantId: string,
  gatewayCode: string,
): Promise<ConfiguredGateway | null> {
  const rows = await tx.query(
    `SELECT ${GATEWAY_COLS} FROM "PaymentGateway" AS g ` +
      `WHERE g.tenant_id = $1 AND g.code = $2 LIMIT 1`,
    [tenantId, gatewayCode],
  );
  return rows[0] ? mapGateway(rows[0]) : null;
}

/** requireConfiguredGateway twin: blank code and unknown code
 *  are the same 400s, byte-identical messages. */
export async function requireConfiguredGatewayInTx(
  tx: PaymentAccountTx,
  tenantId: string,
  gatewayCode: string,
): Promise<ConfiguredGateway> {
  if (!gatewayCode || !String(gatewayCode).trim()) {
    throw new BadRequestException('Payment gateway is required');
  }
  const gateway = await findConfiguredGatewayInTx(tx, tenantId, gatewayCode);
  if (!gateway) {
    throw new BadRequestException(
      `Unknown payment gateway "${gatewayCode}". Configure it in Settings → Payment Gateways.`,
    );
  }
  return gateway;
}

/** assertEligibleAssetAccount twin: throws unless `accountId`
 *  is this tenant's eligible asset leaf. Returns the account. */
export async function assertEligibleAssetAccountInTx(
  tx: PaymentAccountTx,
  tenantId: string,
  accountId: string,
  label = 'Account',
): Promise<EligibleAccount> {
  const rows = await tx.query(
    `SELECT a.id, a.code, a.name, a.type::text AS type, ` +
      `a."isGroup" AS "isGroup", a."isActive" AS "isActive" ` +
      `FROM "Account" AS a WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
    [tenantId, accountId],
  );
  const account = rows[0]
    ? {
        id: rows[0].id as string,
        code: rows[0].code as string,
        name: rows[0].name as string,
        type: rows[0].type as string,
        isGroup: rows[0].isGroup as boolean,
        isActive: rows[0].isActive as boolean,
      }
    : null;
  if (!account) {
    throw new NotFoundException(`${label} ${accountId} not found`);
  }
  if (
    account.type !== 'asset' ||
    account.isGroup !== false ||
    account.isActive !== true
  ) {
    throw new BadRequestException(
      `${label} "${account.name}" is not ${ELIGIBLE_ACCOUNT_RULE}`,
    );
  }
  return account;
}

/** normalizeAccountId twin: undefined → undefined, null/'' →
 *  null, string → validated eligible account id. */
export async function normalizeAccountIdInTx(
  tx: PaymentAccountTx,
  tenantId: string,
  value: unknown,
  label = 'Account',
): Promise<string | null | undefined> {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new BadRequestException(`${label} must be an account id`);
  }
  await assertEligibleAssetAccountInTx(tx, tenantId, value, label);
  return value;
}

/** resolvePaymentAccountId twin: client-supplied eligible
 *  account wins (ineligible = 400/404, never silently
 *  replaced); otherwise the gateway's mapped account. */
export async function resolvePaymentAccountIdInTx(
  tx: PaymentAccountTx,
  tenantId: string,
  opts: { accountId?: string | null; gatewayAccountId?: string | null },
): Promise<string | null> {
  if (opts.accountId) {
    await assertEligibleAssetAccountInTx(tx, tenantId, opts.accountId);
    return opts.accountId;
  }
  return opts.gatewayAccountId ?? null;
}

/** resolveConfiguredGatewayCode twin: exact → case-insensitive
 *  exact → normalized code/name → COD alias → null. */
export async function resolveConfiguredGatewayCodeInTx(
  tx: PaymentAccountTx,
  tenantId: string,
  raw: string,
): Promise<string | null> {
  const value = String(raw ?? '').trim();
  if (!value) return null;

  const exact = await findConfiguredGatewayInTx(tx, tenantId, value);
  if (exact) return exact.code;

  const ci = await tx.query(
    `SELECT g.code FROM "PaymentGateway" AS g ` +
      `WHERE g.tenant_id = $1 AND lower(g.code) = lower($2) ` +
      `ORDER BY g.id ASC LIMIT 1`,
    [tenantId, value],
  );
  if (ci[0]?.code) return ci[0].code as string;

  const all = await tx.query(
    `SELECT g.code, g.name, g.type, ` +
      `g."paymentOptionType"::text AS "paymentOptionType" ` +
      `FROM "PaymentGateway" AS g WHERE g.tenant_id = $1 ` +
      `ORDER BY g.id ASC`,
    [tenantId],
  );
  const key = gatewayKey(value);
  if (key) {
    const normalized = all.find(
      (g) =>
        gatewayKey(g.code as string) === key ||
        gatewayKey(g.name as string) === key,
    );
    if (normalized?.code) return normalized.code as string;

    if (COD_ALIASES.has(key)) {
      const cod =
        all.find((g) => g.paymentOptionType === 'CASH_ON_DELIVERY') ??
        all.find((g) => g.type === 'cash');
      if (cod?.code) return cod.code as string;
    }
  }
  return null;
}

/** resolveGatewayAccountId twin: exact code first, then the
 *  case-insensitive legacy-casing fallback. */
export async function resolveGatewayAccountIdInTx(
  tx: PaymentAccountTx,
  tenantId: string,
  gatewayCode: string,
): Promise<string | null> {
  const exact = await findConfiguredGatewayInTx(tx, tenantId, gatewayCode);
  if (exact) return exact.accountId;
  if (!gatewayCode) return null;
  const legacy = await tx.query(
    `SELECT g."accountId" AS "accountId" FROM "PaymentGateway" AS g ` +
      `WHERE g.tenant_id = $1 AND lower(g.code) = lower($2) ` +
      `ORDER BY g.id ASC LIMIT 1`,
    [tenantId, gatewayCode],
  );
  return (legacy[0]?.accountId as string | null) ?? null;
}

/** assertGatewayUsableOnSurface twin: unknown legacy codes
 *  pass; disabled / surface-hidden gateways are the same 400s. */
export async function assertGatewayUsableOnSurfaceInTx(
  tx: PaymentAccountTx,
  tenantId: string,
  gatewayCode: string,
  surface: GatewaySurface,
): Promise<void> {
  let gateway = await findConfiguredGatewayInTx(tx, tenantId, gatewayCode);
  if (!gateway) {
    const ci = await tx.query(
      `SELECT ${GATEWAY_COLS} FROM "PaymentGateway" AS g ` +
        `WHERE g.tenant_id = $1 AND lower(g.code) = lower($2) ` +
        `ORDER BY g.id ASC LIMIT 1`,
      [tenantId, gatewayCode],
    );
    gateway = ci[0] ? mapGateway(ci[0]) : null;
  }
  if (!gateway) return;
  if (gateway.enabled === false) {
    throw new BadRequestException(
      `Payment gateway "${gateway.name}" is disabled.`,
    );
  }
  if (gateway[SURFACE_FLAG[surface]] === false) {
    throw new BadRequestException(
      `Payment gateway "${gateway.name}" is not available on ${SURFACE_LABEL[surface]}.`,
    );
  }
}

/**
 * Packet34-A 'payments.settlement-account' (flag OFF; registry
 * + env companions coordinator-owned): standalone SQL twin of
 * ensureGatewaySettlementAccount in ONE withTenant tx.
 * Semantics identical: existing account untouched; mapping
 * written ONLY on the creating pass when eligible and gateway
 * unmapped; ineligible existing account skipped silently.
 * Race: INSERT ... ON CONFLICT (tenant_id, code) DO NOTHING —
 * a concurrent creator wins, this pass re-reads and does NOT
 * map (Prisma P2002 path parity: created=false). Pinned
 * hardening: tenant_id = $1 on account + gateway update
 * (Prisma matched code/id under RLS alone); gateway
 * credentials column never selected or returned. Context-less
 * callers (boot seed) stay Prisma via the selector.
 */
export function selectPaymentsSettlementAccount(
  flags: ClosureFlagsService | undefined,
  database: Pick<DatabaseService, 'withTenant'> | undefined,
): {
  database: Pick<DatabaseService, 'withTenant'>;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(
      'payments.settlement-account' as ClosureKey,
      tenantId,
    )
  )
    return null;
  if (!database) {
    throw new Error(
      'Closure "payments.settlement-account" is enabled but ' +
        'DatabaseService is not wired into GatewayModule; refusing ' +
        'to silently fall back to Prisma',
    );
  }
  return { database, tenantId };
}

export interface SettlementAccountProbe {
  id: string;
  code: string;
  type: string;
  isActive: boolean;
  isGroup: boolean;
  isSystem: boolean;
}

/**
 * Packet66-G shadow probe (OFF): existing settlement
 * account read leg only — NO insert, NO gateway
 * mapping update. Ensure create/mapping are never
 * dual-executed; credentials never selected.
 */
export async function findSettlementAccountProbeSql(
  database: Pick<DatabaseService, 'withTenant'>,
  tenantId: string,
  gateway: { code: string; name: string },
): Promise<SettlementAccountProbe | null> {
  const spec = gatewaySettlementAccountSpec(gateway);
  return database.withTenant(
    tenantId,
    async (tx) => {
      const rows = await tx.query(
        `SELECT id, code, type::text AS type, "isActive", ` +
          `"isGroup", "isSystem" FROM "Account" ` +
          `WHERE tenant_id = $1 AND code = $2 LIMIT 1`,
        [tenantId, spec.code],
      );
      return rows[0]
        ? (rows[0] as unknown as SettlementAccountProbe)
        : null;
    },
    { accessMode: 'read-only', operationClass: 'read' } as const,
  );
}

export async function ensureGatewaySettlementAccountSql(
  database: Pick<DatabaseService, 'withTenant'>,
  tenantId: string,
  gateway: { id: string; code: string; name: string; accountId?: string | null },
): Promise<{ accountId: string | null; created: boolean; mapped: boolean }> {
  return database.withTenant(
    tenantId,
    (tx) => ensureGatewaySettlementAccountInTx(tx, tenantId, gateway),
    { accessMode: 'read-write', operationClass: 'write' } as const,
  );
}

/**
 * Packet41-C: InTx form of the settlement ensure, joining the
 * caller's tx so 'gateways.credential-merge' folds gateway
 * create/upsert + namesake-account mapping into ONE tx instead
 * of splitting across pools. Semantics identical to the
 * standalone form above (which now delegates here).
 */
export async function ensureGatewaySettlementAccountInTx(
  tx: PaymentAccountTx,
  tenantId: string,
  gateway: { id: string; code: string; name: string; accountId?: string | null },
): Promise<{ accountId: string | null; created: boolean; mapped: boolean }> {
  const current = gateway.accountId ?? null;
  const spec = gatewaySettlementAccountSpec(gateway);
  {
      const cols =
        'id, code, name, type::text AS type, "isActive", "isGroup", "isSystem"';
      let rows = await tx.query(
        `SELECT ${cols} FROM "Account" ` +
          `WHERE tenant_id = $1 AND code = $2 LIMIT 1`,
        [tenantId, spec.code],
      );
      let created = false;
      if (!rows[0]) {
        rows = await tx.query(
          // Packet41-C golden catch: "updatedAt" is NOT NULL with
          // no DB default (Prisma @updatedAt is client-side), so
          // both stamps must be written explicitly or this insert
          // fails flag-ON.
          `INSERT INTO "Account" AS a (tenant_id, id, code, name, type, ` +
            `"isGroup", "isActive", "isSystem", description, ` +
            `"createdAt", "updatedAt") ` +
            `VALUES ($1, gen_random_uuid()::text, $2, $3, ` +
            `'asset'::"AccountType", false, true, true, $4, ` +
            `(now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) ` +
            `ON CONFLICT (tenant_id, code) DO NOTHING ` +
            `RETURNING a.id, a.code, a.name, a.type::text AS type, ` +
            `a."isActive", a."isGroup", a."isSystem"`,
          [
            tenantId,
            spec.code,
            spec.name,
            `Auto-created settlement account for the ${gateway.name} gateway.`,
          ],
        );
        if (rows[0]) {
          created = true;
        } else {
          // Unique-code race: re-read, created stays false.
          rows = await tx.query(
            `SELECT ${cols} FROM "Account" ` +
              `WHERE tenant_id = $1 AND code = $2 LIMIT 1`,
            [tenantId, spec.code],
          );
          if (!rows[0]) {
            throw new Error(
              `Settlement account ${spec.code} vanished after conflict`,
            );
          }
        }
      }
      const account = rows[0];
      const eligible =
        account.type === 'asset' &&
        account.isGroup === false &&
        account.isActive === true;
      let mapped = false;
      if (created && eligible && !current) {
        const updated = await tx.query(
          `UPDATE "PaymentGateway" SET "accountId" = $3, ` +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
            `WHERE tenant_id = $1 AND id = $2 RETURNING id`,
          [tenantId, gateway.id, account.id],
        );
        mapped = updated.length > 0;
      }
      return {
        accountId: mapped ? (account.id as string) : current,
        created,
        mapped,
      };
  }
}
