import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { getTenantContext } from '../tenancy/tenant-context';
import { TenantPrismaManager } from '../tenancy/tenant-prisma.manager';
import { createTenantPrismaProxy } from '../tenancy/tenant-prisma.proxy';

const FALLBACK_TENANT_ID = '00000000-0000-4000-8000-000000000000';

/**
 * Request-scoped tenant database facade.
 *
 * The object returned from the constructor is a Proxy over this instance:
 * model delegates and $transaction are resolved from TenantPrismaManager for
 * the current request's tenant. Every pooled connection carries
 * `app.tenant_id`, so PostgreSQL RLS is the final isolation boundary.
 *
 * DEFAULT_TENANT_ID is a development/maintenance bridge for requests that
 * intentionally have no tenant context (health, backup control, queued jobs
 * until the tenant fan-out lands). Production request paths must resolve a
 * tenant in TenantMiddleware. The hardcoded fallback tenant below is
 * TEST-ONLY: outside test env, a missing tenant context with no
 * DEFAULT_TENANT_ID fails closed instead of silently reading/writing the
 * fallback tenant's rows (same gating as tenant-job.ts).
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
    // context-less Prisma must fail closed instead of silently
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
    // The manager (when Nest-injected) disconnects its clients.
  }

  /** Raw SQL escape hatch used by maintenance/health checks. */
  async rawQuery<T = any>(sql: string): Promise<T> {
    return this.manager
      .getClient(this.effectiveTenantId())
      .$queryRawUnsafe<T>(sql);
  }

  /**
   * Context-free connection probe (health only). Uses the nil-tenant
   * client: RLS denies every tenant row under that GUC, so this can
   * only prove connectivity (SELECT 1), never read tenant data.
   * Never use for real queries.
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

// Declaration merge: services keep using PrismaClient's delegate types.
export interface PrismaService extends PrismaClient {}
