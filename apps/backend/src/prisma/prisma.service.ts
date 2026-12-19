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
    // Fail closed in production: compose defaults DEFAULT_TENANT_ID to
    // the placeholder fallback UUID, so honouring it there silently
    // targets an empty tenant instead of surfacing a missing context.
    // An explicitly configured REAL tenant id stays an operator bridge.
    const configuredDefault = process.env.DEFAULT_TENANT_ID;
    const defaultTenantId =
      process.env.NODE_ENV === 'production' &&
      configuredDefault === FALLBACK_TENANT_ID
        ? undefined
        : configuredDefault;
    const tenantId =
      getTenantContext()?.tenantId ||
      defaultTenantId ||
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
   * Context-free raw SQL for platform-level probes (pg_stat_activity,
   * ecomate_control.*) that must run before/without a tenant context —
   * e.g. the restore-maintenance hook in main.ts. The fallback tenant
   * client is only a connection here; callers must not read tenant rows
   * through it (RLS would scope them to the fallback tenant).
   */
  async rawSystemQuery<T = any>(sql: string): Promise<T> {
    return this.manager
      .getClient(FALLBACK_TENANT_ID)
      .$queryRawUnsafe<T>(sql);
  }

  private restoreMemo: { expiresAt: number; blocked: boolean } = {
    expiresAt: 0,
    blocked: false,
  };

  /**
   * True while a platform restore is running, so background jobs defer
   * writes exactly like HTTP writes do in main.ts. Same global signals
   * as the HTTP hook: the restore session in pg_stat_activity and the
   * durable backup_restore_operation phases. Memoised 5s (sweeps call
   * this per tenant). Probe failure fails CLOSED (blocked) — writing
   * into a DB being restored is worse than deferring one sweep.
   */
  async isRestoreWriteBlocked(): Promise<boolean> {
    if (this.restoreMemo.expiresAt > Date.now()) {
      return this.restoreMemo.blocked;
    }
    let blocked: boolean;
    try {
      const [tableRows, sessionRows] = await Promise.all([
        this.rawSystemQuery<{ exists: boolean }[]>(
          `SELECT to_regclass('ecomate_control.backup_restore_operation') IS NOT NULL AS "exists"`,
        ),
        this.rawSystemQuery<{ active: boolean }[]>(
          `SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database()
              AND application_name = 'ecomate-backup-restore'
          ) AS "active"`,
        ),
      ]);
      blocked = sessionRows[0]?.active === true;
      if (!blocked && tableRows[0]?.exists === true) {
        const restoreRows = await this.rawSystemQuery<{ active: boolean }[]>(
          `SELECT EXISTS (
            SELECT 1 FROM "ecomate_control"."backup_restore_operation"
            WHERE "phase" IN ('preparing','database_committed','failed_after_commit')
          ) AS "active"`,
        );
        blocked = restoreRows[0]?.active === true;
      }
    } catch (err) {
      this.logger.warn(
        `isRestoreWriteBlocked probe failed, deferring writes: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      blocked = true;
    }
    this.restoreMemo = { expiresAt: Date.now() + 5_000, blocked };
    return blocked;
  }
}

// Declaration merge: services keep using PrismaClient's delegate types.
export interface PrismaService extends PrismaClient {}
