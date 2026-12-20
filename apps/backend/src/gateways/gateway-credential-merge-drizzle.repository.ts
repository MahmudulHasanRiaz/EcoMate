import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  ensureGatewaySettlementAccountInTx,
  normalizeAccountIdInTx,
} from '../payments/payment-account-drizzle';
import { GATEWAY_COLS, mapGateway } from './gateways-drizzle.repository';

/**
 * Packet41-C secret/external residue — 'gateways.credential-merge'
 * (flag OFF, fail-to-Prisma): createGateway + upsertGateway, the
 * last gateways config writes pinned on Prisma since packet20b
 * because the credentials merge (blank=keep) reads AND writes
 * secret values and the settlement-account ensure is cross-module.
 *
 * SECRET RULE (stricter than the Prisma path): stored credential
 * VALUES never leave PostgreSQL. The merge is computed in SQL —
 * existing jsonb || supplied entries filtered to non-blank strings
 * / non-null non-strings (the controller's exact blank=keep rule)
 * — so no SELECT ever returns the credentials column to JS, and
 * RETURNING carries only the masked row + credentialKeys computed
 * in SQL (create: all keys, mirroring maskCreated's Object.keys;
 * upsert: non-blank keys, mirroring maskSaved). Supplied values
 * cross only as bound parameters on the write itself, exactly as
 * they reach Prisma today. Nothing here logs. Golden sentinel
 * asserts seeded secret values appear in no result.
 *
 * Whole-op tx (one withTenant, explicit tenant_id = $1 on every
 * statement, defence in depth over RLS): account eligibility
 * (normalizeAccountIdInTx twin), PaymentOption ensure, gateway
 * insert/upsert, and — for a genuinely new gateway with no chosen
 * account — the settlement-account ensure folded in via
 * ensureGatewaySettlementAccountInTx. Prisma runs these as
 * separate autocommits; folding is a pinned atomicity hardening
 * (flag-ON only): a settlement failure now rolls the gateway back
 * instead of leaving it created-but-unmapped behind a 500.
 * Concurrent upserts of one code serialise on a per-tenant+code
 * advisory xact lock (admin-volume op), so the existing-row probe
 * + merge cannot race a second creator into a unique violation.
 *
 * Parity notes: present-key discipline for accountId / overrides /
 * surface flags / logoUrl is preserved (absent = untouched on
 * update, defaults on create); undefined update fields are
 * stripped (Prisma semantics), explicit null binds NULL;
 * 23505 -> coded P2002, 23503 -> coded P2003. Malformed-input
 * corners diverge in error shape only (SQL NOT NULL / enum cast
 * vs Prisma validation) and a non-object credentials payload is
 * treated as {} here (Prisma would store it verbatim; the admin
 * form only ever sends an object). No provider/external call
 * exists in either op. Public findAll + payment-form, BkashPgw/
 * PipraPay provider credential reads + payment writes, and the
 * bootstrap seed stay PINNED on Prisma.
 */

export const GATEWAYS_CREDENTIAL_MERGE_CLOSURE =
  'gateways.credential-merge' as ClosureKey;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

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

export interface GatewayCredentialMergeInput {
  name?: unknown;
  type?: unknown;
  paymentOptionType?: unknown;
  enabled?: unknown;
  mode?: unknown;
  /** Already normalized by the controller (normalizePhone). */
  phoneNumber: string | null;
  /** Raw dto value: undefined = untouched, null/'' = clear. */
  accountId?: unknown;
  credentials?: unknown;
  sortOrder?: unknown;
  staffAutoVerifiedOverride?: unknown;
  editAllowedOverride?: unknown;
  showOnStorefront?: unknown;
  showOnAdmin?: unknown;
  showOnPos?: unknown;
  logoUrl?: unknown;
}

type Row = Record<string, unknown>;
type Tx = {
  query: (sql: string, params?: unknown[]) => Promise<Row[]>;
};

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowPgAsPrisma(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505')
    throw codedError('P2002', 'Unique constraint failed (PaymentGateway)', err);
  if (code === '23503')
    throw codedError(
      'P2003',
      'Foreign key constraint failed (PaymentGateway)',
      err,
    );
  throw err;
}

/** Plain-object credentials only; anything else is {} (see header). */
function suppliedCredentialsJson(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return JSON.stringify(value);
  return '{}';
}

/**
 * Blank=keep merge, computed entirely in PG: existing object
 * (non-object stored value reads as {}) overlaid with supplied
 * entries whose value is a non-blank string or a non-null
 * non-string — the controller's merge rule verbatim.
 */
const MERGE_CREDENTIALS = (existingExpr: string, suppliedParam: string) =>
  `(CASE WHEN jsonb_typeof(COALESCE(${existingExpr}, '{}'::jsonb)) = 'object' ` +
  `THEN COALESCE(${existingExpr}, '{}'::jsonb) ELSE '{}'::jsonb END) || ` +
  `COALESCE((SELECT jsonb_object_agg(k, v) FROM ` +
  `jsonb_each(${suppliedParam}::jsonb) AS e(k, v) ` +
  `WHERE (jsonb_typeof(v) = 'string' AND v #>> '{}' ~ '\\S') ` +
  `OR jsonb_typeof(v) NOT IN ('string', 'null')), '{}'::jsonb)`;

async function ensurePaymentOptionInTx(
  tx: Tx,
  tenantId: string,
  type: unknown,
): Promise<void> {
  const def =
    typeof type === 'string' ? OPTION_DEFAULTS[type] : undefined;
  if (!def) return; // unknown type: Prisma path also skips, then errors on write
  await tx.query(
    `INSERT INTO "PaymentOption" AS o (tenant_id, id, type, name, ` +
      `description, enabled, "sortOrder", "createdAt", "updatedAt") ` +
      `VALUES ($1, $2, $3::"PaymentOptionType", $4, $5, true, $6, ` +
      `${NOW_UTC}, ${NOW_UTC}) ` +
      `ON CONFLICT (tenant_id, type) DO NOTHING RETURNING o.id`,
    [tenantId, randomUUID(), type, def.name, def.description, def.sortOrder],
  );
}

export function selectGatewayCredentialMerge(
  flags: ClosureFlagsService | undefined,
  database: DatabaseService | undefined,
): { repository: GatewayCredentialMergeDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(GATEWAYS_CREDENTIAL_MERGE_CLOSURE, tenantId))
    return null;
  if (!database) {
    throw new Error(
      'Closure "gateways.credential-merge" is enabled but ' +
        'DatabaseService is not wired into GatewayModule; refusing ' +
        'to silently fall back to Prisma',
    );
  }
  return {
    repository: new GatewayCredentialMergeDrizzleRepository(database),
    tenantId,
  };
}

export class GatewayCredentialMergeDrizzleRepository {
  constructor(private readonly database: DatabaseService) {}

  /** createGateway twin: masked row out, secrets never selected. */
  async createGateway(
    tenantId: string,
    code: unknown,
    input: GatewayCredentialMergeInput,
  ) {
    try {
      return await this.database.withTenant(
        tenantId,
        async (tx) => {
          const accountId = await normalizeAccountIdInTx(
            tx,
            tenantId,
            input.accountId,
            'Settlement account',
          );
          await ensurePaymentOptionInTx(tx, tenantId, input.paymentOptionType);
          const rows = await tx.query(
            `INSERT INTO "PaymentGateway" AS g (tenant_id, id, code, name, ` +
              `type, "paymentOptionType", enabled, "showOnStorefront", ` +
              `"showOnAdmin", "showOnPos", "logoUrl", mode, "phoneNumber", ` +
              `"accountId", credentials, "sortOrder", "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6::"PaymentOptionType", $7, $8, ` +
              `$9, $10, $11, $12, $13, $14, $15::jsonb, $16, ${NOW_UTC}, ` +
              `${NOW_UTC}) RETURNING ${GATEWAY_COLS('g', false)}`,
            [
              tenantId,
              randomUUID(),
              code ?? null,
              input.name ?? null,
              input.type ?? null,
              input.paymentOptionType ?? null,
              input.enabled ?? false,
              input.showOnStorefront !== false,
              input.showOnAdmin !== false,
              input.showOnPos !== false,
              input.logoUrl || null,
              input.mode || 'personal',
              input.phoneNumber,
              accountId ?? null,
              suppliedCredentialsJson(input.credentials),
              input.sortOrder || 0,
            ],
          );
          const created = mapGateway(rows[0]);
          if (!created.accountId) {
            const ensured = await ensureGatewaySettlementAccountInTx(
              tx,
              tenantId,
              created,
            );
            if (ensured.mapped) created.accountId = ensured.accountId;
          }
          return created;
        },
        WRITE_OPTIONS,
      );
    } catch (err) {
      rethrowPgAsPrisma(err);
    }
  }

  /** upsertGateway twin: blank=keep merge in SQL, masked row out. */
  async upsertGateway(
    tenantId: string,
    code: string,
    input: GatewayCredentialMergeInput,
  ) {
    try {
      return await this.database.withTenant(
        tenantId,
        async (tx) => {
          const accountId = await normalizeAccountIdInTx(
            tx,
            tenantId,
            input.accountId,
            'Settlement account',
          );
          await ensurePaymentOptionInTx(tx, tenantId, input.paymentOptionType);
          // Serialise same-code upserts so probe+merge cannot race.
          await tx.query(
            `SELECT pg_advisory_xact_lock(hashtext($1))`,
            [`gateways.credential-merge:${tenantId}:${code}`],
          );
          const existing = await tx.query(
            `SELECT g.id FROM "PaymentGateway" AS g ` +
              `WHERE g.tenant_id = $1 AND g.code = $2 LIMIT 1`,
            [tenantId, code],
          );
          const supplied = suppliedCredentialsJson(input.credentials);
          if (!existing[0]) {
            const rows = await tx.query(
              `INSERT INTO "PaymentGateway" AS g (tenant_id, id, code, name, ` +
                `type, "paymentOptionType", enabled, "showOnStorefront", ` +
                `"showOnAdmin", "showOnPos", "logoUrl", mode, "phoneNumber", ` +
                `"accountId", credentials, "sortOrder", ` +
                `"staffAutoVerifiedOverride", "editAllowedOverride", ` +
                `"createdAt", "updatedAt") ` +
                `VALUES ($1, $2, $3, $4, $5, $6::"PaymentOptionType", $7, $8, ` +
                `$9, $10, $11, $12, $13, $14, ${MERGE_CREDENTIALS("'{}'::jsonb", '$15')}, ` +
                `$16, $17, $18, ${NOW_UTC}, ${NOW_UTC}) ` +
                `RETURNING ${GATEWAY_COLS('g')}`,
              [
                tenantId,
                randomUUID(),
                code,
                input.name ?? null,
                input.type ?? null,
                input.paymentOptionType ?? null,
                input.enabled ?? false,
                input.showOnStorefront !== false,
                input.showOnAdmin !== false,
                input.showOnPos !== false,
                input.logoUrl || null,
                input.mode || 'personal',
                input.phoneNumber,
                accountId ?? null,
                supplied,
                input.sortOrder || 0,
                'staffAutoVerifiedOverride' in input
                  ? input.staffAutoVerifiedOverride === null
                    ? null
                    : input.staffAutoVerifiedOverride === true
                  : null,
                'editAllowedOverride' in input
                  ? input.editAllowedOverride === null
                    ? null
                    : input.editAllowedOverride === true
                  : null,
              ],
            );
            const saved = mapGateway(rows[0]);
            if (!saved.accountId) {
              const ensured = await ensureGatewaySettlementAccountInTx(
                tx,
                tenantId,
                saved,
              );
              if (ensured.mapped) saved.accountId = ensured.accountId;
            }
            return saved;
          }

          // Update: allowlisted SET, undefined stripped (Prisma
          // semantics), present-key tri-states preserved.
          const sets: string[] = [];
          const params: unknown[] = [tenantId, code];
          const bind = (column: string, value: unknown, cast = '') => {
            params.push(value);
            sets.push(`"${column}" = $${params.length}${cast}`);
          };
          if (input.name !== undefined) bind('name', input.name);
          if (input.type !== undefined) bind('type', input.type);
          if (input.paymentOptionType !== undefined)
            bind(
              'paymentOptionType',
              input.paymentOptionType,
              '::"PaymentOptionType"',
            );
          if (input.enabled !== undefined) bind('enabled', input.enabled);
          if (input.mode !== undefined) bind('mode', input.mode);
          bind('phoneNumber', input.phoneNumber);
          if (accountId !== undefined) bind('accountId', accountId);
          params.push(supplied);
          sets.push(
            `credentials = ${MERGE_CREDENTIALS(
              'g.credentials',
              `$${params.length}`,
            )}`,
          );
          if (input.sortOrder !== undefined)
            bind('sortOrder', input.sortOrder);
          if ('staffAutoVerifiedOverride' in input)
            bind(
              'staffAutoVerifiedOverride',
              input.staffAutoVerifiedOverride === null
                ? null
                : input.staffAutoVerifiedOverride === true,
            );
          if ('editAllowedOverride' in input)
            bind(
              'editAllowedOverride',
              input.editAllowedOverride === null
                ? null
                : input.editAllowedOverride === true,
            );
          for (const key of [
            'showOnStorefront',
            'showOnAdmin',
            'showOnPos',
          ] as const) {
            if (key in input) bind(key, input[key] === true);
          }
          if ('logoUrl' in input) bind('logoUrl', input.logoUrl || null);
          sets.push(`"updatedAt" = ${NOW_UTC}`);
          const rows = await tx.query(
            `UPDATE "PaymentGateway" AS g SET ${sets.join(', ')} ` +
              `WHERE g.tenant_id = $1 AND g.code = $2 ` +
              `RETURNING ${GATEWAY_COLS('g')}`,
            params,
          );
          return mapGateway(rows[0]);
        },
        WRITE_OPTIONS,
      );
    } catch (err) {
      rethrowPgAsPrisma(err);
    }
  }
}
