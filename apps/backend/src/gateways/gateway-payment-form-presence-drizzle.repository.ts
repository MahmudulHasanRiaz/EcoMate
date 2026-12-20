import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet49-C secret residue —
 * 'gateways.payment-form-presence' (flag OFF,
 * fail-to-Prisma): GET /gateways/payment-form
 * (GatewayConfigController.findAllForPaymentForm), the
 * staff-safe gateway list excluded in
 * gateways-drizzle.repository.ts's header ("Public findAll
 * + payment-form list ... Flips only with ... a SQL-side
 * configured boolean, never by selecting secrets").
 * Today Prisma `include` loads every enabled gateway's
 * credentials JSON (PipraPay apiKey included) into the
 * process, then gatewayVisible() reduces it to the
 * isPipraPayConfigured boolean. The response is
 * presence-only; the read behind it is not.
 *
 * SECRET RULE (stricter than Prisma): credential values
 * are never selected. One statement returns exactly the
 * payment-form projection + the mapped account + a
 * pipraPayConfigured boolean computed in SQL mirroring
 * isPipraPayConfigured (credentials object, string
 * baseUrl/apiKey, btrim non-empty, http(s) URL shape).
 * baseUrl is only pattern-matched inside PG; neither it
 * nor apiKey is a projection. Nothing logs; no error
 * names a value. Golden sentinel asserts the seeded
 * apiKey appears in no result or log; unit spec asserts
 * the SQL shape.
 *
 * Scope is exactly the staff payment-form leg. Public
 * findAll stays PINNED on Prisma (public-route
 * tenant-context proof still owed, CAUTIONS brands item;
 * it also needs paymentOption + bankAccounts). Provider
 * credential reads (BkashPgw/PipraPay services) stay
 * Prisma by design — they need the real value.
 * Entitlement filtering (gatewayEntitled) stays shared
 * controller logic on both paths.
 *
 * Parity / pinned divergence (flag-ON only): the SQL URL
 * shape requires scheme://host[:port] where JS `new URL`
 * also accepts pathological forms (https:host, embedded
 * tabs/backslashes, >65535 ports, unicode hosts) — a
 * merchant baseUrl in those shapes reads unconfigured
 * (fail-closed, hidden) instead of configured; trim is
 * btrim over ASCII whitespace vs JS trim (all Unicode
 * whitespace), same pin as packet46/48-C. Ordering adds
 * id tiebreaker only where Prisma left ties unspecified.
 * Account join carries explicit tenant_id = $1 (RLS
 * mirror); a cross-tenant accountId reads unmapped.
 * Context-less / flags-unwired stays Prisma (selector
 * null); enabled-but-unwired throws.
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant RLS;
 * Prisma relies on RLS alone), read-only tx. Registry
 * entry + DRIZZLE_CLOSURE_GATEWAYS_PAYMENT_FORM_PRESENCE
 * (+_TENANTS) companions OFF on all four surfaces.
 * Default OFF.
 */

export const GATEWAYS_PAYMENT_FORM_PRESENCE_CLOSURE =
  'gateways.payment-form-presence';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const TRIM_CHARS = `E' \\t\\n\\r\\f\\v'`;

/**
 * isPipraPayConfigured as a SQL boolean: credentials must
 * be a JSON object whose baseUrl/apiKey are strings,
 * non-blank after btrim, baseUrl an http(s)://host URL.
 * Values are evaluated inside PG, never projected.
 */
const PIPRAPAY_CONFIGURED =
  `(jsonb_typeof(g.credentials) = 'object' ` +
  `AND jsonb_typeof(g.credentials -> 'apiKey') = 'string' ` +
  `AND btrim(g.credentials ->> 'apiKey', ${TRIM_CHARS}) <> '' ` +
  `AND jsonb_typeof(g.credentials -> 'baseUrl') = 'string' ` +
  `AND btrim(g.credentials ->> 'baseUrl', ${TRIM_CHARS}) ~* ` +
  `'^https?://([^[:space:]/?#@]+@)?(\\[[0-9a-f:]+\\]|[a-z0-9._-]+)(:[0-9]{1,5})?([/?#][^[:space:]]*)?$')`;

export interface PaymentFormGatewayRow {
  id: string;
  code: string;
  name: string;
  type: string;
  paymentOptionType: string;
  enabled: boolean;
  showOnAdmin: boolean;
  logoUrl: string | null;
  phoneNumber: string | null;
  accountId: string | null;
  pipraPayConfigured: boolean;
  account: {
    id: string;
    code: string;
    name: string;
    type: string;
    isActive: boolean;
  } | null;
}

type Row = Record<string, unknown>;

export function selectGatewayPaymentFormPresence(
  repository: GatewayPaymentFormPresenceDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: GatewayPaymentFormPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(GATEWAYS_PAYMENT_FORM_PRESENCE_CLOSURE, tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "gateways.payment-form-presence" is ' +
        'enabled but DatabaseService is not wired into ' +
        'GatewayModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class GatewayPaymentFormPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Enabled gateways + account, configured-presence only. */
  async findAllForPaymentForm(
    tenantId: string,
  ): Promise<PaymentFormGatewayRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT g.id, g.code, g.name, g.type, ` +
            `g."paymentOptionType"::text AS "paymentOptionType", ` +
            `g.enabled, g."showOnAdmin", g."logoUrl", ` +
            `g."phoneNumber", g."accountId", ` +
            `${PIPRAPAY_CONFIGURED} AS "pipraPayConfigured", ` +
            `a.id AS "account_id", a.code AS "account_code", ` +
            `a.name AS "account_name", a.type::text AS "account_type", ` +
            `a."isActive" AS "account_isActive" ` +
            `FROM "PaymentGateway" g ` +
            `LEFT JOIN "Account" a ` +
            `ON a.tenant_id = $1 AND a.id = g."accountId" ` +
            `WHERE g.tenant_id = $1 AND g.enabled = true ` +
            `ORDER BY g."paymentOptionType" ASC, g."sortOrder" ASC, g.id ASC`,
          [tenantId],
        )) as Row[];
        return rows.map((r) => ({
          id: r.id as string,
          code: r.code as string,
          name: r.name as string,
          type: r.type as string,
          paymentOptionType: r.paymentOptionType as string,
          enabled: r.enabled === true,
          showOnAdmin: r.showOnAdmin === true,
          logoUrl: (r.logoUrl as string | null) ?? null,
          phoneNumber: (r.phoneNumber as string | null) ?? null,
          accountId: (r.accountId as string | null) ?? null,
          pipraPayConfigured: r.pipraPayConfigured === true,
          account: r.account_id
            ? {
                id: r.account_id as string,
                code: r.account_code as string,
                name: r.account_name as string,
                type: r.account_type as string,
                isActive: r.account_isActive === true,
              }
            : null,
        }));
      },
      READ_OPTIONS,
    );
  }
}
