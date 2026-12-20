import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet28 batch C — provisioning tenant-bootstrap exactly-once
 * owning closure ('provisioning.tenant-bootstrap', flag OFF,
 * fail-to-Prisma). Census: 36 delegate sites (14 reads +
 * 22 writes) across TenantBootstrapService.bootstrap (35) and
 * TenantOwnerService.sendPasswordReset read (1).
 *
 * Why whole-op: Prisma today runs bootstrap as ~35 autocommit
 * find-first/create legs. A retry after a mid-seed failure, or
 * two provisioning jobs racing, can duplicate the legs that
 * have no tenant-scoped unique (StoreLocation name) and can
 * leave a half-seed visible. The Drizzle path runs the whole
 * bootstrap in ONE withTenant tx, first taking a tenant-scoped
 * pg_advisory_xact_lock: concurrent bootstraps for one tenant
 * serialise, the second sees the first's committed seed and
 * creates nothing (exactly-once, idempotent counts). Legs with
 * a tenant-scoped unique additionally use
 * INSERT ... ON CONFLICT DO NOTHING RETURNING, so an external
 * writer racing outside the lock still cannot duplicate them
 * or abort the seed with P2002. Rollback is likewise one tx:
 * advisory lock + SHARE locks on Order/Product/Employee (a
 * business row cannot land between the guard counts and the
 * deletes) + deletes in the Prisma order; any failure rolls
 * the whole rollback back instead of leaving partial deletes.
 *
 * External legs stay outside the tx (skill: no external calls
 * in tx): the central-auth owner lookup is precomputed by the
 * service before the tx (packet26-B pattern; a GET, failure
 * swallowed to null exactly as today), the password-reset
 * email fires after the read tx commits, and
 * CmsPagesService.ensureTemplatePages stays PINNED to Prisma
 * after commit, last, exactly as today (its own pin: module-
 * init/no-context caller + SystemSetting config migration).
 * A CMS failure therefore retries the whole bootstrap
 * idempotently, same as today.
 *
 * Secret legs pinned / never selected or logged:
 * - ProvisionTenantDto.passwordHash never enters this
 *   repository (input type has no such field; the profile
 *   stores no password since the identity collapse).
 * - PaymentGateway.credentials is written only as the literal
 *   '{}'::jsonb on create-if-missing and is never SELECTed,
 *   RETURNINGed, or logged; rollback deletes gateway rows
 *   RETURNING id only. An existing gateway's credentials are
 *   never read or overwritten (ON CONFLICT DO NOTHING).
 * - SystemSetting values are only the non-secret seed keys
 *   the service passes in; rollback deletes settings
 *   RETURNING key only, never value.
 * - Owner reads select id/email/betterAuthUserId only.
 *
 * Context-less callers stay Prisma even flag-ON (no tenant to
 * scope withTenant to; controller always runWithTenant).
 * Enabled-but-unwired throws, never silent fallback.
 *
 * NOT in this closure (pinned census): TenantDataService
 * export/purge raw-unsafe legs, ensureTemplatePages (above),
 * central-auth HTTP legs, and every credential column read.
 *
 * SQL-first: parameterized pure SQL on tx.query ($1
 * placeholders, Rust-shareable), explicit tenant_id = $1 on
 * every statement on top of RLS, TIMESTAMP(3) written
 * (now() AT TIME ZONE 'UTC') (Prisma wall-time-as-UTC),
 * @updatedAt bumped on the owner-link update exactly as
 * Prisma does, JSONB binds as text ::jsonb, text[] via
 * jsonb_array_elements_text, ids app-generated, DB defaults
 * left to the DB where Prisma omits the column. Error
 * parity: 23505 -> P2002, 23503 -> P2003. "User" is the
 * UserProfile @@map (packet27-A lesson).
 * Golden: src/provisioning/__tests__/
 * packet28-provisioning-bootstrap.golden.spec.ts (DEC-22).
 */

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

type Row = Record<string, unknown>;
type Tx = Pick<TenantTx, 'query'>;

export const ROLLBACK_BLOCKED_CODE = 'PROVISIONING_ROLLBACK_BLOCKED';

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowMapped(err: unknown, table: string): never {
  const code = (err as { code?: string })?.code;
  if (code === 'P2002' || code === ROLLBACK_BLOCKED_CODE) throw err;
  if (code === '23505') {
    throw codedError('P2002', `Unique constraint failed (${table})`, err);
  }
  if (code === '23503') {
    throw codedError('P2003', `Foreign key constraint failed (${table})`, err);
  }
  throw err;
}

export interface BootstrapPresetInput {
  name: string;
  description: string;
  permissions: string[];
  isSystem: boolean;
}
export interface BootstrapStatusInput {
  name: string;
  color: string;
  isInitial: boolean;
  isFinal: boolean;
  sortOrder: number;
}
export interface BootstrapPaymentOptionInput {
  type: string;
  name: string;
  description: string;
  sortOrder: number;
}
export interface BootstrapEmailTemplateInput {
  name: string;
  subject: string;
  body: string;
  variables: string[];
}

/**
 * Everything the bootstrap tx needs, precomputed by the
 * service. Deliberately NO passwordHash field: the secret
 * never crosses into the SQL layer.
 */
export interface TenantBootstrapInput {
  ownerEmail: string;
  ownerPhone: string;
  firstName: string;
  lastName: string;
  baseUsername: string;
  /** Central user id from the precomputed lookup, or null. */
  centralUserId: string | null;
  presets: BootstrapPresetInput[];
  orderStatuses: BootstrapStatusInput[];
  orderTransitions: Record<string, string[]>;
  /** Non-secret seed settings only (service-built allowlist). */
  settings: Record<string, string>;
  paymentOptions: BootstrapPaymentOptionInput[];
  emailTemplates: BootstrapEmailTemplateInput[];
}

export interface TenantBootstrapResult {
  ownerUserId: string;
  presetsCreated: number;
  orderStatusesCreated: number;
  settingsCreated: number;
  warehousesCreated: number;
  storeLocationsCreated: number;
  emailTemplatesCreated: number;
}

export interface TenantRollbackResult {
  cmsPages: number;
  emailTemplates: number;
  accessPresets: number;
  paymentGateways: number;
  orderStatusTransitions: number;
  orderStatuses: number;
  systemSettings: number;
  storeLocations: number;
  warehouses: number;
  userSettings: number;
  users: number;
}

export function provisioningTenantBootstrap(
  flags: ClosureFlagsService | undefined,
  repository: ProvisioningBootstrapDrizzleRepository | undefined,
): {
  repository: ProvisioningBootstrapDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (see header).
  if (!tenantId) return null;
  if (!flags.isClosureEnabled('provisioning.tenant-bootstrap', tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "provisioning.tenant-bootstrap" is enabled but ' +
        'DatabaseService is not wired into ProvisioningModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class ProvisioningBootstrapDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private write<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, WRITE_OPTIONS);
  }
  private read<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, READ_OPTIONS);
  }

  /** Serialise bootstrap/rollback per tenant for the whole tx. */
  private async lockTenant(tx: Tx, tenantId: string): Promise<void> {
    await tx.query(
      `SELECT pg_advisory_xact_lock(` +
        `hashtextextended('provisioning.tenant-bootstrap:' || $1, 0))`,
      [tenantId],
    );
  }

  /**
   * Whole bootstrap seed in one tx (35 Prisma sites). Every
   * leg create-only; retrying creates nothing twice and never
   * overwrites owner-changed rows.
   */
  async bootstrap(
    tenantId: string,
    input: TenantBootstrapInput,
  ): Promise<TenantBootstrapResult> {
    return this.write(tenantId, async (tx) => {
      await this.lockTenant(tx, tenantId);
      const ownerUserId = await this.ensureOwner(tx, tenantId, input);
      const presetsCreated = await this.ensurePresets(tx, tenantId, input);
      const orderStatusesCreated = await this.ensureOrderStatuses(
        tx,
        tenantId,
        input,
      );
      const settingsCreated = await this.ensureSettings(tx, tenantId, input);
      const warehousesCreated = await this.ensureWarehouse(tx, tenantId);
      const storeLocationsCreated = await this.ensureStoreLocation(
        tx,
        tenantId,
      );
      await this.ensurePayment(tx, tenantId, input);
      const emailTemplatesCreated = await this.ensureEmailTemplates(
        tx,
        tenantId,
        input,
      );
      return {
        ownerUserId,
        presetsCreated,
        orderStatusesCreated,
        settingsCreated,
        warehousesCreated,
        storeLocationsCreated,
        emailTemplatesCreated,
      };
    });
  }

  private async ensureOwner(
    tx: Tx,
    tenantId: string,
    input: TenantBootstrapInput,
  ): Promise<string> {
    try {
      const existing = await tx.query(
        `SELECT id, "betterAuthUserId" FROM "User" ` +
          `WHERE tenant_id = $1 AND email = $2 LIMIT 1`,
        [tenantId, input.ownerEmail],
      );
      if (existing.length > 0) {
        const owner = existing[0] as Row;
        // Repair path: link a profile seeded before the central
        // user existed (precomputed lookup; see header).
        if (!owner.betterAuthUserId && input.centralUserId) {
          await tx.query(
            `UPDATE "User" SET "betterAuthUserId" = $3, ` +
              `"emailVerified" = true, "updatedAt" = ${NOW_UTC} ` +
              `WHERE tenant_id = $1 AND id = $2 RETURNING id`,
            [tenantId, owner.id, input.centralUserId],
          );
        }
        return owner.id as string;
      }

      let username = input.baseUsername;
      let suffix = 1;
      for (;;) {
        const taken = await tx.query(
          `SELECT id FROM "User" WHERE tenant_id = $1 AND username = $2 LIMIT 1`,
          [tenantId, username],
        );
        if (taken.length === 0) break;
        username = `${input.baseUsername}-${suffix++}`;
      }

      const rows = await tx.query(
        `INSERT INTO "User" (tenant_id, id, "firstName", "lastName", ` +
          `username, email, "phoneNumber", "emailVerified", ` +
          `"betterAuthUserId", status, "createdAt", "updatedAt") ` +
          `VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, ` +
          `'active'::"UserStatus", ${NOW_UTC}, ${NOW_UTC}) RETURNING id`,
        [
          tenantId,
          randomUUID(),
          input.firstName,
          input.lastName,
          username,
          input.ownerEmail,
          input.ownerPhone,
          input.centralUserId,
        ],
      );
      return (rows[0] as Row).id as string;
    } catch (err) {
      rethrowMapped(err, 'User');
    }
  }

  private async ensurePresets(
    tx: Tx,
    tenantId: string,
    input: TenantBootstrapInput,
  ): Promise<number> {
    let created = 0;
    for (const preset of input.presets) {
      try {
        const rows = await tx.query(
          `INSERT INTO "AccessPreset" (tenant_id, id, name, description, ` +
            `permissions, "isSystem", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, ` +
            `ARRAY(SELECT jsonb_array_elements_text($5::jsonb)), $6, ` +
            `${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT (tenant_id, name) DO NOTHING RETURNING id`,
          [
            tenantId,
            randomUUID(),
            preset.name,
            preset.description,
            JSON.stringify(preset.permissions),
            preset.isSystem,
          ],
        );
        if (rows.length > 0) created++;
      } catch (err) {
        rethrowMapped(err, 'AccessPreset');
      }
    }
    return created;
  }

  private async ensureOrderStatuses(
    tx: Tx,
    tenantId: string,
    input: TenantBootstrapInput,
  ): Promise<number> {
    const map: Record<string, string> = {};
    const created = new Set<string>();
    for (const status of input.orderStatuses) {
      try {
        const rows = await tx.query(
          `INSERT INTO "OrderStatus" (tenant_id, id, name, color, ` +
            `"nextStatuses", "isInitial", "isFinal", "sortOrder", "createdAt") ` +
            `VALUES ($1, $2, $3, $4, '[]'::jsonb, $5, $6, $7, ${NOW_UTC}) ` +
            `ON CONFLICT (tenant_id, name) DO NOTHING RETURNING id`,
          [
            tenantId,
            randomUUID(),
            status.name,
            status.color,
            status.isInitial,
            status.isFinal,
            status.sortOrder,
          ],
        );
        if (rows.length > 0) {
          map[status.name] = (rows[0] as Row).id as string;
          created.add(status.name);
        } else {
          const existing = await tx.query(
            `SELECT id FROM "OrderStatus" ` +
              `WHERE tenant_id = $1 AND name = $2 LIMIT 1`,
            [tenantId, status.name],
          );
          map[status.name] = (existing[0] as Row).id as string;
        }
      } catch (err) {
        rethrowMapped(err, 'OrderStatus');
      }
    }

    // Transitions only for statuses this run created, never
    // overwriting an installation's configured rules.
    for (const [name, nextNames] of Object.entries(input.orderTransitions)) {
      if (!created.has(name)) continue;
      const ids = nextNames.map((next) => map[next]).filter(Boolean);
      if (ids.length === 0) continue;
      await tx.query(
        `UPDATE "OrderStatus" SET "nextStatuses" = $3::jsonb ` +
          `WHERE tenant_id = $1 AND id = $2 RETURNING id`,
        [tenantId, map[name], JSON.stringify(ids)],
      );
    }
    return created.size;
  }

  private async ensureSettings(
    tx: Tx,
    tenantId: string,
    input: TenantBootstrapInput,
  ): Promise<number> {
    let created = 0;
    for (const [key, value] of Object.entries(input.settings)) {
      const rows = await tx.query(
        `INSERT INTO "SystemSetting" (tenant_id, key, value, "updatedAt") ` +
          `VALUES ($1, $2, $3, ${NOW_UTC}) ` +
          `ON CONFLICT (tenant_id, key) DO NOTHING RETURNING key`,
        [tenantId, key, value],
      );
      if (rows.length > 0) created++;
    }
    return created;
  }

  private async ensureWarehouse(tx: Tx, tenantId: string): Promise<number> {
    try {
      const rows = await tx.query(
        `INSERT INTO "Warehouse" (tenant_id, id, name, slug, type, ` +
          `address, city, "isActive", "createdAt", "updatedAt") ` +
          `VALUES ($1, $2, 'Main Showroom', 'main-showroom', ` +
          `'showroom'::"WarehouseType", 'Main Store Address', 'Dhaka', ` +
          `true, ${NOW_UTC}, ${NOW_UTC}) ` +
          `ON CONFLICT (tenant_id, slug) DO NOTHING RETURNING id`,
        [tenantId, randomUUID()],
      );
      return rows.length > 0 ? 1 : 0;
    } catch (err) {
      rethrowMapped(err, 'Warehouse');
    }
  }

  private async ensureStoreLocation(
    tx: Tx,
    tenantId: string,
  ): Promise<number> {
    // No tenant-scoped unique on name: exactly-once here is
    // the advisory lock held for the whole bootstrap tx.
    const existing = await tx.query(
      `SELECT id FROM "StoreLocation" ` +
        `WHERE tenant_id = $1 AND name = 'Main Store' LIMIT 1`,
      [tenantId],
    );
    if (existing.length > 0) return 0;
    try {
      await tx.query(
        `INSERT INTO "StoreLocation" (tenant_id, id, name, type, address, ` +
          `city, "isActive", "sortOrder", "createdAt", "updatedAt") ` +
          `VALUES ($1, $2, 'Main Store', 'SHOWROOM', 'Main Store Address', ` +
          `'Dhaka', true, 0, ${NOW_UTC}, ${NOW_UTC}) RETURNING id`,
        [tenantId, randomUUID()],
      );
      return 1;
    } catch (err) {
      rethrowMapped(err, 'StoreLocation');
    }
  }

  private async ensurePayment(
    tx: Tx,
    tenantId: string,
    input: TenantBootstrapInput,
  ): Promise<void> {
    for (const option of input.paymentOptions) {
      try {
        await tx.query(
          `INSERT INTO "PaymentOption" (tenant_id, id, type, name, ` +
            `description, enabled, "sortOrder", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3::"PaymentOptionType", $4, $5, true, $6, ` +
            `${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT (tenant_id, type) DO NOTHING RETURNING id`,
          [
            tenantId,
            randomUUID(),
            option.type,
            option.name,
            option.description,
            option.sortOrder,
          ],
        );
      } catch (err) {
        rethrowMapped(err, 'PaymentOption');
      }
    }

    // Secret leg: credentials written only as literal '{}',
    // never selected/returned/logged; existing row untouched.
    try {
      await tx.query(
        `INSERT INTO "PaymentGateway" (tenant_id, id, code, name, type, ` +
          `"paymentOptionType", enabled, mode, credentials, "sortOrder", ` +
          `"createdAt", "updatedAt") ` +
          `VALUES ($1, $2, 'cash', 'Cash', 'cash', ` +
          `'CASH_ON_DELIVERY'::"PaymentOptionType", true, 'personal', ` +
          `'{}'::jsonb, 1, ${NOW_UTC}, ${NOW_UTC}) ` +
          `ON CONFLICT (tenant_id, code) DO NOTHING RETURNING id`,
        [tenantId, randomUUID()],
      );
    } catch (err) {
      rethrowMapped(err, 'PaymentGateway');
    }
  }

  private async ensureEmailTemplates(
    tx: Tx,
    tenantId: string,
    input: TenantBootstrapInput,
  ): Promise<number> {
    let created = 0;
    for (const template of input.emailTemplates) {
      try {
        const rows = await tx.query(
          `INSERT INTO "EmailTemplate" (tenant_id, id, name, subject, ` +
            `body, variables, "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6::jsonb, ` +
            `${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT (tenant_id, name) DO NOTHING RETURNING id`,
          [
            tenantId,
            randomUUID(),
            template.name,
            template.subject,
            template.body,
            JSON.stringify(template.variables),
          ],
        );
        if (rows.length > 0) created++;
      } catch (err) {
        rethrowMapped(err, 'EmailTemplate');
      }
    }
    return created;
  }

  /**
   * Whole rollback in one tx (14 Prisma sites: 3 guard counts
   * + user list + 11 deleteMany, userSettings conditional).
   * Throws coded ROLLBACK_BLOCKED_CODE when business data
   * exists; the service maps it to ConflictException.
   */
  async rollback(tenantId: string): Promise<TenantRollbackResult> {
    return this.write(tenantId, async (tx) => {
      await this.lockTenant(tx, tenantId);
      // A business row cannot land between guard and deletes:
      // SHARE conflicts with the ROW EXCLUSIVE lock of INSERT.
      await tx.query(
        `LOCK TABLE "Order", "Product", "Employee" IN SHARE MODE`,
      );
      const counts = await tx.query(
        `SELECT ` +
          `(SELECT count(*)::int FROM "Order" WHERE tenant_id = $1) AS orders, ` +
          `(SELECT count(*)::int FROM "Product" WHERE tenant_id = $1) AS products, ` +
          `(SELECT count(*)::int FROM "Employee" WHERE tenant_id = $1) AS employees`,
        [tenantId],
      );
      const guard = counts[0] as Row;
      if (
        (guard.orders as number) > 0 ||
        (guard.products as number) > 0 ||
        (guard.employees as number) > 0
      ) {
        throw codedError(
          ROLLBACK_BLOCKED_CODE,
          'Tenant already contains business data; refusing to roll back the bootstrap seed',
        );
      }

      // Deletes in the Prisma order, RETURNING id/key only —
      // never credentials or setting values (secret legs).
      const del = async (sql: string): Promise<number> => {
        try {
          const rows = await tx.query(sql, [tenantId]);
          return rows.length;
        } catch (err) {
          rethrowMapped(err, 'rollback');
        }
      };
      const cmsPages = await del(
        `DELETE FROM "CmsPage" WHERE tenant_id = $1 RETURNING id`,
      );
      const emailTemplates = await del(
        `DELETE FROM "EmailTemplate" WHERE tenant_id = $1 RETURNING id`,
      );
      const accessPresets = await del(
        `DELETE FROM "AccessPreset" WHERE tenant_id = $1 RETURNING id`,
      );
      const paymentGateways = await del(
        `DELETE FROM "PaymentGateway" WHERE tenant_id = $1 RETURNING id`,
      );
      const orderStatusTransitions = await del(
        `DELETE FROM "OrderStatusTransition" WHERE tenant_id = $1 RETURNING id`,
      );
      const orderStatuses = await del(
        `DELETE FROM "OrderStatus" WHERE tenant_id = $1 RETURNING id`,
      );
      const systemSettings = await del(
        `DELETE FROM "SystemSetting" WHERE tenant_id = $1 RETURNING key`,
      );
      const storeLocations = await del(
        `DELETE FROM "StoreLocation" WHERE tenant_id = $1 RETURNING id`,
      );
      const warehouses = await del(
        `DELETE FROM "Warehouse" WHERE tenant_id = $1 RETURNING id`,
      );
      const userSettings = await del(
        `DELETE FROM "UserSettings" WHERE tenant_id = $1 AND "userId" IN ` +
          `(SELECT id FROM "User" WHERE tenant_id = $1) RETURNING id`,
      );
      const users = await del(
        `DELETE FROM "User" WHERE tenant_id = $1 RETURNING id`,
      );
      return {
        cmsPages,
        emailTemplates,
        accessPresets,
        paymentGateways,
        orderStatusTransitions,
        orderStatuses,
        systemSettings,
        storeLocations,
        warehouses,
        userSettings,
        users,
      };
    });
  }

  /** Owner read for password reset: id/email only, read-only tx. */
  async findOwnerByEmail(
    tenantId: string,
    email: string,
  ): Promise<{ id: string; email: string } | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id, email FROM "User" ` +
          `WHERE tenant_id = $1 AND email = $2 LIMIT 1`,
        [tenantId, email],
      );
      if (rows.length === 0) return null;
      const row = rows[0] as Row;
      return { id: row.id as string, email: row.email as string };
    });
  }
}
