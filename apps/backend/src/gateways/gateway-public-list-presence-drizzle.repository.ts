import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet64-C secret residue —
 * 'gateways.public-list-presence' (flag OFF,
 * fail-to-Prisma): GET /gateways (GatewayConfigController
 * .findAll), the public storefront/POS gateway list pinned
 * on Prisma by packet49-C ("Public findAll stays PINNED
 * ... it also needs paymentOption + bankAccounts"). Today
 * Prisma `include` loads every enabled gateway's full row
 * — credentials JSON (PipraPay apiKey, bKash appSecret,
 * every provider secret) included — into the process on
 * a public checkout route, then gatewayVisible() reduces
 * it to the isPipraPayConfigured boolean and the map
 * strips everything else. The response is presence-only;
 * the read behind it is not.
 *
 * SECRET RULE (stricter than Prisma): credential values
 * are never selected. One read-only tx returns exactly
 * the public projection + paymentOption name + active
 * bank accounts (customer-facing payment instructions,
 * same trust level as phoneNumber) + a
 * pipraPayConfigured boolean computed in SQL mirroring
 * isPipraPayConfigured (same expression as packet49-C:
 * credentials object, string baseUrl/apiKey, btrim
 * non-empty, http(s) URL shape). baseUrl is only
 * pattern-matched inside PG; neither it nor any other
 * credential value is a projection. Nothing logs; no
 * error names a value. Golden sentinel asserts the
 * seeded apiKey/appSecret appear in no presence-path
 * result or log; unit spec asserts the SQL shape.
 *
 * Scope is exactly the public list leg (both surfaces:
 * storefront narrows by showOnStorefront +
 * paymentOption.enabled, POS by showOnPos only — D6/D7
 * unchanged). Entitlement filtering (gatewayEntitled)
 * stays shared controller logic on both paths. Provider
 * credential reads (BkashPgw/PipraPay services), admin/
 * payment-form lists and every gateway write stay as
 * they are; no reveal path exists and none is widened.
 *
 * Parity / pinned divergences (flag-ON only): (1) the
 * SQL URL shape requires scheme://host[:port] where JS
 * `new URL` also accepts pathological forms (https:host,
 * embedded tabs/backslashes, >65535 ports, unicode
 * hosts) — a merchant baseUrl in those shapes reads
 * unconfigured (fail-closed, hidden) instead of
 * configured; trim is btrim over ASCII whitespace vs JS
 * trim, same pin as packet49-C. (2) Ordering adds id
 * tiebreaker only where Prisma left sortOrder ties
 * unspecified (gateways and bank accounts). (3)
 * paymentOption via LEFT JOIN on (tenant_id, type): a
 * missing option row reads paymentOptionName undefined
 * and is excluded on storefront / included on POS,
 * exactly as Prisma's relation filter + include read.
 * (4) Public-route tenant context: context-less /
 * flags-unwired stays Prisma (selector null), so flag
 * OFF and any context-less public hit are byte-identical
 * to today; enabling the flag still requires the
 * public-route tenant-context proof (C-P2) before it is
 * turned on anywhere. Enabled-but-unwired throws.
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 on every table (defence in depth over
 * withTenant RLS; Prisma relies on RLS alone), one
 * short read-only tx (gateway rows, then active bank
 * accounts for those gateways). Registry entry packet64
 * + DRIZZLE_CLOSURE_GATEWAYS_PUBLIC_LIST_PRESENCE
 * (+_TENANTS) companions OFF on all four surfaces.
 * Default OFF.
 */

export const GATEWAYS_PUBLIC_LIST_PRESENCE_CLOSURE =
  'gateways.public-list-presence';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const TRIM_CHARS = `E' \\t\\n\\r\\f\\v'`;

/**
 * isPipraPayConfigured as a SQL boolean (packet49-C
 * expression): credentials must be a JSON object whose
 * baseUrl/apiKey are strings, non-blank after btrim,
 * baseUrl an http(s)://host URL. Values are evaluated
 * inside PG, never projected.
 */
const PIPRAPAY_CONFIGURED =
  `(jsonb_typeof(g.credentials) = 'object' ` +
  `AND jsonb_typeof(g.credentials -> 'apiKey') = 'string' ` +
  `AND btrim(g.credentials ->> 'apiKey', ${TRIM_CHARS}) <> '' ` +
  `AND jsonb_typeof(g.credentials -> 'baseUrl') = 'string' ` +
  `AND btrim(g.credentials ->> 'baseUrl', ${TRIM_CHARS}) ~* ` +
  `'^https?://([^[:space:]/?#@]+@)?(\\[[0-9a-f:]+\\]|[a-z0-9._-]+)(:[0-9]{1,5})?([/?#][^[:space:]]*)?$')`;

export interface PublicGatewayBankAccountRow {
  id: string;
  bankName: string;
  accountHolderName: string;
  accountNumber: string;
  branchName: string;
  routingNumber: string;
  accountType: string;
  isActive: boolean;
  sortOrder: number;
}

export interface PublicGatewayRow {
  id: string;
  code: string;
  name: string;
  type: string;
  paymentOptionType: string;
  paymentOptionName: string | undefined;
  enabled: boolean;
  mode: string;
  phoneNumber: string | null;
  logoUrl: string | null;
  pipraPayConfigured: boolean;
  bankAccounts: PublicGatewayBankAccountRow[];
}

type Row = Record<string, unknown>;

export function selectGatewayPublicListPresence(
  repository: GatewayPublicListPresenceDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: GatewayPublicListPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(GATEWAYS_PUBLIC_LIST_PRESENCE_CLOSURE, tenantId)
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "gateways.public-list-presence" is ' +
        'enabled but DatabaseService is not wired into ' +
        'GatewayModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class GatewayPublicListPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Public gateway list, configured-presence only. */
  async findAllPublic(
    tenantId: string,
    isPos: boolean,
  ): Promise<PublicGatewayRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT g.id, g.code, g.name, g.type, ` +
            `g."paymentOptionType"::text AS "paymentOptionType", ` +
            `o.name AS "paymentOptionName", g.enabled, g.mode, ` +
            `g."phoneNumber", g."logoUrl", ` +
            `${PIPRAPAY_CONFIGURED} AS "pipraPayConfigured" ` +
            `FROM "PaymentGateway" g ` +
            `LEFT JOIN "PaymentOption" o ` +
            `ON o.tenant_id = $1 AND o.type = g."paymentOptionType" ` +
            `WHERE g.tenant_id = $1 AND g.enabled = true ` +
            `AND g.${isPos ? '"showOnPos"' : '"showOnStorefront"'} = true ` +
            (isPos ? `` : `AND o.enabled = true `) +
            `ORDER BY g."sortOrder" ASC, g.id ASC`,
          [tenantId],
        )) as Row[];
        const gateways: PublicGatewayRow[] = rows.map((r) => ({
          id: r.id as string,
          code: r.code as string,
          name: r.name as string,
          type: r.type as string,
          paymentOptionType: r.paymentOptionType as string,
          paymentOptionName:
            (r.paymentOptionName as string | null) ?? undefined,
          enabled: r.enabled === true,
          mode: r.mode as string,
          phoneNumber: (r.phoneNumber as string | null) ?? null,
          logoUrl: (r.logoUrl as string | null) ?? null,
          pipraPayConfigured: r.pipraPayConfigured === true,
          bankAccounts: [],
        }));
        if (gateways.length === 0) return gateways;
        const accounts = (await tx.query(
          `SELECT id, "gatewayId", "bankName", "accountHolderName", ` +
            `"accountNumber", "branchName", "routingNumber", ` +
            `"accountType"::text AS "accountType", "isActive", "sortOrder" ` +
            `FROM "BankAccount" ` +
            `WHERE tenant_id = $1 AND "isActive" = true ` +
            `AND "gatewayId" = ANY($2) ` +
            `ORDER BY "sortOrder" ASC, id ASC`,
          [tenantId, gateways.map((g) => g.id)],
        )) as Row[];
        const byId = new Map(gateways.map((g) => [g.id, g]));
        for (const a of accounts) {
          byId.get(a.gatewayId as string)?.bankAccounts.push({
            id: a.id as string,
            bankName: a.bankName as string,
            accountHolderName: a.accountHolderName as string,
            accountNumber: a.accountNumber as string,
            branchName: a.branchName as string,
            routingNumber: a.routingNumber as string,
            accountType: a.accountType as string,
            isActive: a.isActive === true,
            sortOrder: a.sortOrder as number,
          });
        }
        return gateways;
      },
      READ_OPTIONS,
    );
  }
}
