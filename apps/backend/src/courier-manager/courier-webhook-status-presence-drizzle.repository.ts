import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet48-C secret residue —
 * 'courier-manager.webhook-status-presence' (flag OFF,
 * fail-to-Prisma): GET /couriers/webhook-status
 * (CourierManagerController.getWebhookStatus), excluded in
 * courier-manager-drizzle.repository.ts's header
 * ("webhook-status (webhookSecret presence) likewise stays
 * Prisma") and untouched by packet46-C's legacy masked
 * CRUD. Today it loads every legacy CourierCredentials
 * webhookSecret VALUE into the process, then reduces each
 * to !!value?.trim() for the settings banner. The response
 * is presence-only; the read behind it is not.
 *
 * SECRET RULE (stricter than Prisma): the secret value is
 * never selected. One statement returns courier + a
 * presence boolean computed in SQL (btrim non-empty
 * mirrors !!value?.trim(); NULL/''/whitespace = false).
 * No other credential column is referenced. Nothing logs;
 * no error names a value. Golden sentinel asserts the
 * seeded secret appears in no result or log; unit spec
 * asserts the SQL shape.
 *
 * Scope is exactly the legacy-row leg. The Steadfast
 * credential-set leg (listSets hasWebhook, already
 * presence-only under 'courier-manager.secret-accounts')
 * and the REDX_WEBHOOK_SECRET env fallback stay shared
 * controller logic on both paths. The legacy credentials
 * JSON is not consulted, exactly as today (column only).
 *
 * PINNED on Prisma (secret-returning by design, separate
 * Boss-gated design): revealCredentials (eye-toggle),
 * generateWebhookSecret (returns the generated secret),
 * and every resolve/dispatch/webhook-verify credential
 * read that needs the real value for the provider call.
 *
 * Parity / pinned divergence (flag-ON only): presence
 * trim is btrim over ASCII whitespace vs JS trim (all
 * Unicode whitespace) — pathological stored values only,
 * same pin as packet46-C. Unknown-courier rows return
 * presence rows the controller ignores, as today.
 * Context-less / flags-unwired stays Prisma (selector
 * null); enabled-but-unwired throws.
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant RLS;
 * Prisma relies on RLS alone), read-only tx. Registry
 * entry + DRIZZLE_CLOSURE_COURIER_MANAGER_WEBHOOK_STATUS_
 * PRESENCE (+_TENANTS) companions are coordinator-owned at
 * integration. Default OFF.
 */

export const COURIER_WEBHOOK_STATUS_PRESENCE_CLOSURE =
  'courier-manager.webhook-status-presence';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const TRIM_CHARS = `E' \\t\\n\\r\\f\\v'`;

export interface WebhookSecretPresenceRow {
  courier: string;
  hasSecret: boolean;
}

type Row = Record<string, unknown>;

export function selectCourierWebhookStatusPresence(
  repository: CourierWebhookStatusPresenceDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: CourierWebhookStatusPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(COURIER_WEBHOOK_STATUS_PRESENCE_CLOSURE, tenantId)
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "courier-manager.webhook-status-presence" is ' +
        'enabled but DatabaseService is not wired into ' +
        'CourierManagerModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class CourierWebhookStatusPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Presence-only legacy webhook-secret read: value never selected. */
  async webhookSecretPresence(
    tenantId: string,
  ): Promise<WebhookSecretPresenceRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT courier, ` +
            `(btrim(COALESCE("webhookSecret", ''), ${TRIM_CHARS}) <> '') ` +
            `AS "hasSecret" ` +
            `FROM "CourierCredentials" ` +
            `WHERE tenant_id = $1`,
          [tenantId],
        )) as Row[];
        return rows.map((r) => ({
          courier: r.courier as string,
          hasSecret: r.hasSecret === true,
        }));
      },
      READ_OPTIONS,
    );
  }
}
