import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import type { LaneDPinnedClient } from '../common/lane-d-pinned-drizzle.repository';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  FALLBACK_TENANT_ID,
  TenantPrismaManager,
} from '../tenancy/tenant-prisma.manager';
import { createTenantPrismaProxy } from '../tenancy/tenant-prisma.proxy';

/**
 * Request-scoped tenant database facade (Prisma-removal chunk D).
 *
 * DI token/name unchanged (PrismaService, provided by PrismaModule),
 * but there is no PrismaClient underneath any more: the object
 * returned from the constructor is a Proxy over this instance whose
 * model delegates and $transaction/$queryRaw/$executeRaw surface are
 * resolved from TenantPrismaManager for the current request's tenant.
 * That client is a Lane-D pinned client over the shared
 * DatabaseService pg pool; every transaction sets `app.tenant_id`
 * tx-locally, so PostgreSQL RLS is the final isolation boundary.
 *
 * DEFAULT_TENANT_ID is a development/maintenance bridge for requests that
 * intentionally have no tenant context (health, backup control, queued jobs
 * until the tenant fan-out lands). Production request paths must resolve a
 * tenant in TenantMiddleware. The hardcoded fallback tenant is
 * TEST-ONLY: outside test env, a missing tenant context with no
 * DEFAULT_TENANT_ID fails closed instead of silently reading/writing the
 * fallback tenant's rows (same gating as tenant-job.ts). In test env
 * the fallback client is a read-only system-lookup probe (see
 * TenantPrismaManager), so delegate/write calls through it throw
 * rather than touching fallback-tenant rows.
 */
@Injectable()
export class PrismaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  private readonly manager: TenantPrismaManager;

  constructor(@Optional() manager?: TenantPrismaManager) {
    this.manager = manager ?? new TenantPrismaManager();
    return createTenantPrismaProxy(this, this.manager, () =>
      this.effectiveTenantId(),
    ) as unknown as PrismaService;
  }

  private effectiveTenantId(): string {
    // Same placeholder rule as tenantCompound(): compose defaults
    // DEFAULT_TENANT_ID to the fallback UUID, so in production that
    // value is "not configured", not an operator maintenance bridge —
    // context-less access must fail closed instead of silently
    // reading/writing the empty fallback tenant (audit P1-4).
    const configuredDefault = process.env.DEFAULT_TENANT_ID;
    const tenantId =
      getTenantContext()?.tenantId ||
      (process.env.NODE_ENV === 'production' &&
      configuredDefault === FALLBACK_TENANT_ID
        ? undefined
        : configuredDefault) ||
      (process.env.NODE_ENV === 'test' ? FALLBACK_TENANT_ID : undefined);
    if (!tenantId) {
      throw new Error(
        'Tenant context is required (no tenant in context and no DEFAULT_TENANT_ID configured)',
      );
    }
    return tenantId;
  }

  onModuleInit(): void {
    // Tenant clients are created lazily; the manager owns their lifecycle.
  }

  onModuleDestroy(): void {
    // The manager (when Nest-injected) releases its clients; the
    // shared DatabaseService pool is owned by DatabaseService.
  }

  /** Shared-pool client: nothing per-service to connect. */
  async $connect(): Promise<void> {
    return undefined;
  }

  /** Shared-pool client: never drain the pool from here. */
  async $disconnect(): Promise<void> {
    return undefined;
  }

  /**
   * Raw SQL escape hatch used by maintenance/health checks. Runs on
   * the effective tenant's pinned client: a read-only withTenant tx
   * with the tx-local app.tenant_id GUC (RLS applies). Raw writes
   * must use $executeRawUnsafe instead.
   */
  async rawQuery<T = any>(sql: string): Promise<T> {
    return this.manager
      .getClient(this.effectiveTenantId())
      .$queryRawUnsafe<T>(sql);
  }

  /**
   * Context-free connection probe (health only). Uses the fallback
   * system-probe client: a read-only system-lookup tx with no tenant
   * GUC, so tenant tables stay fail-closed under RLS and this can
   * only prove connectivity / read catalog+control state, never
   * tenant data. Never use for real queries.
   */
  async rawSystemQuery<T = any>(sql: string): Promise<T> {
    return this.manager.getClient(FALLBACK_TENANT_ID).$queryRawUnsafe<T>(sql);
  }

  private restoreProbeMemo: { expiresAt: number; blocked: boolean } = {
    expiresAt: 0,
    blocked: false,
  };

  /**
   * True while a platform restore is running (audit P1-8).
   *
   * HTTP writes are blocked by the maintenance hook in main.ts, but
   * background jobs (retention, feed, security aggregation, courier
   * tracking, page-view buffer, ...) call this before writing — it
   * used to be a stub returning false, so worker/scheduler writes
   * landed in a database being restored. This probes the same
   * authoritative signals as the HTTP hook: a live
   * `ecomate-backup-restore` session, or a durable
   * backup_restore_operation in a blocking phase. Memoised 5s so a
   * sweep of per-tenant callers costs one probe. Probe failure
   * fails closed (blocked) for the memo window, mirroring main.ts:
   * during restore DDL the catalog can be momentarily unavailable,
   * and deferring a background write is always safe.
   *
   * Kept on PrismaService (rather than delegating to
   * DatabaseService.isRestoreWriteBlocked) so injected consumers and
   * specs that substitute the manager keep the exact probe sequence;
   * the underlying connection is the same shared pool either way.
   */
  async isRestoreWriteBlocked(): Promise<boolean> {
    const now = Date.now();
    if (this.restoreProbeMemo.expiresAt > now) {
      return this.restoreProbeMemo.blocked;
    }
    let blocked = false;
    try {
      const [tableRows, sessionRows] = await Promise.all([
        this.rawSystemQuery<{ exists: boolean }>(
          `SELECT to_regclass('ecomate_control.backup_restore_operation') IS NOT NULL AS "exists"`,
        ),
        this.rawSystemQuery<{ active: boolean }>(
          `SELECT EXISTS (
            SELECT 1
            FROM pg_stat_activity
            WHERE datname = current_database()
              AND application_name = 'ecomate-backup-restore'
          ) AS "active"`,
        ),
      ]);
      blocked = sessionRows[0]?.active === true;
      if (!blocked && tableRows[0]?.exists === true) {
        const restoreRows = await this.rawSystemQuery<{ active: boolean }>(
          `SELECT EXISTS (
            SELECT 1
            FROM "ecomate_control"."backup_restore_operation"
            WHERE "phase" IN ('preparing','database_committed','failed_after_commit')
          ) AS "active"`,
        );
        blocked = restoreRows[0]?.active === true;
      }
    } catch (err) {
      blocked = true;
      this.logger.warn(
        `Restore probe failed; deferring background writes: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    this.restoreProbeMemo = { expiresAt: now + 5_000, blocked };
    return blocked;
  }
}

// Declaration merge: injected consumers keep the delegate surface
// (model delegates any-typed, $transaction/$queryRaw/$executeRaw
// explicit) without @prisma/client types. The runtime surface is
// served by the tenant proxy above via the Lane-D pinned client.
export interface PrismaService extends LaneDPinnedClient {}
