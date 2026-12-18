import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet57-C secret residue —
 * 'gateways.bank-gateway-presence' (flag OFF,
 * fail-to-Prisma): the requireBankGateway existence probe
 * behind the four bank-account routes
 * (GatewayConfigController.findAllBankAccounts /
 * createBankAccount / updateBankAccount /
 * deleteBankAccount). Today, when 'gateways.reads' /
 * 'gateways.writes' are OFF (their bank-account legs
 * already select id only), the Prisma probe is
 * findFirst({ where: { code: 'bank' } }) with no select,
 * so the full PaymentGateway row — the credentials JSON
 * included — loads into the process only to answer "does
 * the bank gateway exist, and what is its id?" (missing
 * -> the existing NotFoundException; present -> the
 * Prisma bankAccount leg, which consumes gateway.id
 * only). No caller consumes a credential value here.
 *
 * SECRET RULE (stricter than Prisma): credential values
 * are never selected. They appear only inside the
 * hasCredentials presence boolean computed in SQL
 * (mirrors the credentialKeys filtered rule: a JSON
 * object holding at least one non-blank string or
 * non-null non-string value); the projection is exactly
 * id + code + the boolean, kept internal (API responses
 * unchanged). Nothing logs; no error names a value.
 * Golden sentinel asserts the seeded credential secret
 * appears in no probe result or log; unit spec asserts
 * the SQL shape.
 *
 * Scope is exactly that probe: the gateway_manual
 * entitlement assert stays first and unchanged (a denied
 * tenant never consults the selector), and the Prisma
 * bankAccount list/create/update/delete legs stay
 * exactly as separate as the Prisma statements were
 * (the probe was never in a tx with them; a gateway
 * deleted between probe and leg races identically on
 * both paths). 'gateways.reads' / 'gateways.writes'
 * keep precedence — their whole-op legs return before
 * requireBankGateway is reached, so this flag only
 * converts the probe on the Prisma bank-account path.
 * PINNED remainder: public findAll (credentials loaded
 * for PipraPay visibility, public tenant-context proof
 * owed), provider credential reads (BkashPgw/PipraPay
 * need the real value), the bootstrap seed, and
 * findOne/upsert credential legs under their existing
 * closures stay as they are; no reveal path is widened.
 *
 * Parity: existing bank gateway -> same gateway.id into
 * the unchanged Prisma leg; missing / other-tenant
 * gateway -> same NotFoundException, bankAccount leg
 * never reached. Prisma's probe had no orderBy; the
 * (tenant_id, code) unique makes LIMIT 1 exact.
 * Context-less / flags-unwired stays Prisma (selector
 * null); enabled-but-unwired throws (after the
 * entitlement assert, on the probe leg only).
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant RLS;
 * Prisma relies on RLS + the code predicate), one short
 * read-only tx. Proposed registry entry packet57 +
 * DRIZZLE_CLOSURE_GATEWAYS_BANK_GATEWAY_PRESENCE
 * (+_TENANTS) companions OFF on all four surfaces
 * (coordinator-owned, not edited here). Default OFF.
 */

export const GATEWAYS_BANK_GATEWAY_PRESENCE_CLOSURE =
  'gateways.bank-gateway-presence';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const TRIM_CHARS = `E' \\t\\n\\r\\f\\v'`;

/** Presence boolean in SQL; credential values never a column. */
const EXISTENCE_COLUMNS = [
  'g.id',
  'g.code',
  `(jsonb_typeof(COALESCE(g.credentials, '{}'::jsonb)) = 'object' ` +
    `AND EXISTS (SELECT 1 FROM jsonb_each(g.credentials) AS e(key, value) ` +
    `WHERE (jsonb_typeof(e.value) = 'string' ` +
    `AND btrim(e.value #>> '{}', ${TRIM_CHARS}) <> '') ` +
    `OR jsonb_typeof(e.value) NOT IN ('string', 'null'))) ` +
    `AS "hasCredentials"`,
].join(', ');

export interface BankGatewayExistenceRow {
  id: string;
  code: string;
  hasCredentials: boolean;
}

type Row = Record<string, unknown>;

export function selectGatewayBankGatewayPresence(
  repository: GatewayBankGatewayPresenceDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: GatewayBankGatewayPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(GATEWAYS_BANK_GATEWAY_PRESENCE_CLOSURE, tenantId)
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "gateways.bank-gateway-presence" is enabled but ' +
        'DatabaseService is not wired into GatewayModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class GatewayBankGatewayPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** requireBankGateway probe, presence-only; null = no bank gateway. */
  async findBankGatewayExistence(
    tenantId: string,
  ): Promise<BankGatewayExistenceRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT ${EXISTENCE_COLUMNS} FROM "PaymentGateway" g ` +
            `WHERE g.tenant_id = $1 AND g.code = $2 LIMIT 1`,
          [tenantId, 'bank'],
        )) as Row[];
        if (rows.length === 0) return null;
        const row = rows[0];
        return {
          id: row.id as string,
          code: row.code as string,
          hasCredentials: row.hasCredentials === true,
        };
      },
      READ_OPTIONS,
    );
  }
}
