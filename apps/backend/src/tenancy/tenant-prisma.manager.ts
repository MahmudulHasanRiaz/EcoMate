import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  laneDPinned,
  type LaneDPinnedClient,
} from '../common/lane-d-pinned-drizzle.repository';
import { parseDatabaseConfig } from '../database/database.config';
import { DATABASE_SERVICE } from '../database/database.module';
import { DatabaseService } from '../database/database.service';
import { runWithTenant } from './tenant-context';

export const TENANT_PRISMA_CLIENT_FACTORY = Symbol(
  'TENANT_PRISMA_CLIENT_FACTORY',
);

/**
 * Test-only fallback tenant (same value PrismaService/tenantCompound
 * gate on). DatabaseService refuses it in withTenant (banned id), so
 * the client for it is a read-only system-lookup probe client — see
 * createSystemProbeClient. It can never read/write tenant rows.
 */
export const FALLBACK_TENANT_ID = '00000000-0000-4000-8000-000000000000';

// Tenant ids are platform UUIDs. Anything else is rejected here, before
// the id reaches the tenant context / tx-local `app.tenant_id` GUC.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Delegate client for one tenant: the Lane-D pinned client surface
 * (model delegates, $transaction, $queryRaw/$executeRaw(+Unsafe),
 * rawQuery/rawSystemQuery/isRestoreWriteBlocked) plus the lifecycle
 * pair old PrismaClient consumers/specs may call. $connect/$disconnect
 * are no-ops on the default client: the pg pool is the shared
 * DatabaseService pool, owned by DatabaseService, never per-tenant.
 */
export interface TenantDatabaseClient extends LaneDPinnedClient {
  $connect(): Promise<void>;
  $disconnect(): Promise<void>;
}

export type TenantPrismaClientFactory = (
  tenantId: string,
) => TenantDatabaseClient;

interface TenantClientEntry {
  client: TenantDatabaseClient;
  lastUsed: number;
}

interface PendingDisconnect {
  entry: TenantClientEntry;
  timer: ReturnType<typeof setTimeout>;
}

/** Finite env number or fallback — NaN must never disable the client cap
 *  (`size >= NaN` is always false, i.e. unbounded clients). */
function envNumber(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  const value = raw === undefined ? fallback : Number(raw);
  return Number.isFinite(value) ? Math.max(min, value) : fallback;
}

/**
 * Per-tenant delegate-client registry (Prisma-removal chunk D).
 *
 * No PrismaClient and no per-tenant pg Pool any more: every client is
 * a Lane-D pinned client over the ONE shared DatabaseService pool.
 * DatabaseService.withTenant checks out a pooled connection, BEGINs,
 * and sets `app.tenant_id` tx-locally (set_config(..., true)), so RLS
 * remains the isolation boundary and the GUC dies with the tx — no
 * session-level `-c app.tenant_id=` startup option.
 *
 * The registry/cache/eviction surface (getClient/pruneIdle/getStats,
 * TENANT_PRISMA_* env names) is unchanged so existing specs and ops
 * tuning keep working; entries are now cheap wrapper objects, so
 * eviction/pruning only drops the wrapper ($disconnect is a no-op for
 * default clients, still honoured for factory-injected clients).
 *
 * Tenant pinning: laneDPinned resolves the tenant from the ALS tenant
 * context at call time. A manager client must instead serve the tenant
 * it was created for (DEFAULT_TENANT_ID bridge, jobs, rawSystemQuery),
 * so every delegate/raw/$transaction invocation is wrapped in
 * runWithTenant({ tenantId }) — laneDPinned reads the context
 * synchronously on invocation, and the $transaction callback inherits
 * the pinned tenant context. Callers already inside that tenant's
 * context see no change.
 */
@Injectable()
export class TenantPrismaManager implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TenantPrismaManager.name);
  private readonly clients = new Map<string, TenantClientEntry>();
  private readonly pendingDisconnect = new Map<string, PendingDisconnect>();
  private readonly maxClients: number;
  private readonly idleMs: number;
  private readonly evictGraceMs: number;
  private evictions = 0;
  private pruned = 0;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private ownedDatabase?: DatabaseService;

  constructor(
    @Optional()
    @Inject(TENANT_PRISMA_CLIENT_FACTORY)
    private readonly factory?: TenantPrismaClientFactory,
    // Wired in production via TenancyModule -> DatabaseModule. Optional
    // so unit constructions (`new TenantPrismaManager(factory)`) and
    // manual `new PrismaService()` keep working without Nest.
    @Optional()
    @Inject(DATABASE_SERVICE)
    private readonly injectedDatabase?: DatabaseService,
  ) {
    // Env names/defaults kept from the per-tenant-pool era for ops
    // compatibility; the cap now bounds cached wrapper objects, not
    // connections (the shared pool ceiling is TENANT_DB_POOL_MAX).
    this.maxClients = envNumber('TENANT_PRISMA_MAX_CLIENTS', 30, 1);
    this.idleMs = envNumber('TENANT_PRISMA_IDLE_MS', 10 * 60_000, 10_000);
    // Evicted/pruned clients are disconnected only after this grace so
    // a query already in flight is not cut mid-request (factory
    // clients); default clients disconnect as a no-op. 0 = immediate.
    this.evictGraceMs = envNumber('TENANT_PRISMA_EVICT_GRACE_MS', 35_000, 0);
  }

  onModuleInit(): void {
    this.cleanupTimer = setInterval(() => this.pruneIdle(), 60_000);
    this.cleanupTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    for (const entry of this.clients.values()) {
      void entry.client.$disconnect().catch(() => undefined);
    }
    this.clients.clear();
    for (const pending of this.pendingDisconnect.values()) {
      clearTimeout(pending.timer);
      void pending.entry.client.$disconnect().catch(() => undefined);
    }
    this.pendingDisconnect.clear();
    // Only a self-created DatabaseService is ours to drain; the
    // injected shared pool is owned by DatabaseModule/DatabaseService.
    if (this.ownedDatabase) {
      const owned = this.ownedDatabase;
      this.ownedDatabase = undefined;
      void owned.onModuleDestroy().catch(() => undefined);
    }
  }

  getClient(tenantId: string): TenantDatabaseClient {
    if (!tenantId) {
      throw new Error('TenantPrismaManager requires a tenantId');
    }
    if (!UUID_RE.test(tenantId)) {
      throw new Error(
        `TenantPrismaManager requires a UUID tenantId, got ${JSON.stringify(tenantId)}`,
      );
    }

    const existing = this.clients.get(tenantId);
    if (existing) {
      existing.lastUsed = Date.now();
      return existing.client;
    }

    // Resurrect a client still inside its eviction grace instead of
    // building a second wrapper for the same tenant.
    const pending = this.pendingDisconnect.get(tenantId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingDisconnect.delete(tenantId);
      pending.entry.lastUsed = Date.now();
      this.clients.set(tenantId, pending.entry);
      if (this.clients.size > this.maxClients) {
        this.evictLeastRecentlyUsed(tenantId);
      }
      return pending.entry.client;
    }

    if (this.clients.size >= this.maxClients) {
      this.evictLeastRecentlyUsed();
    }

    const client = this.factory
      ? this.factory(tenantId)
      : this.createDefaultClient(tenantId);
    this.clients.set(tenantId, { client, lastUsed: Date.now() });
    return client;
  }

  pruneIdle(now = Date.now()): number {
    let removed = 0;
    for (const [tenantId, entry] of this.clients.entries()) {
      if (now - entry.lastUsed >= this.idleMs) {
        this.clients.delete(tenantId);
        this.scheduleDisconnect(tenantId, entry);
        removed += 1;
      }
    }
    this.pruned += removed;
    if (removed > 0) {
      this.logger.log(`Pruned ${removed} idle tenant database client(s)`);
    }
    return removed;
  }

  getStats(): {
    tenants: number;
    maxClients: number;
    idleMs: number;
    evictions: number;
    pruned: number;
    pendingDisconnect: number;
  } {
    return {
      tenants: this.clients.size,
      maxClients: this.maxClients,
      idleMs: this.idleMs,
      evictions: this.evictions,
      pruned: this.pruned,
      pendingDisconnect: this.pendingDisconnect.size,
    };
  }

  private scheduleDisconnect(
    tenantId: string,
    entry: TenantClientEntry,
  ): void {
    if (this.evictGraceMs <= 0) {
      void entry.client.$disconnect().catch(() => undefined);
      return;
    }
    const timer = setTimeout(() => {
      this.pendingDisconnect.delete(tenantId);
      void entry.client.$disconnect().catch(() => undefined);
    }, this.evictGraceMs);
    timer.unref?.();
    this.pendingDisconnect.set(tenantId, { entry, timer });
  }

  private evictLeastRecentlyUsed(exceptTenantId?: string): void {
    let oldestTenant: string | undefined;
    let oldestUsed = Number.POSITIVE_INFINITY;

    for (const [tenantId, entry] of this.clients.entries()) {
      if (tenantId === exceptTenantId) continue;
      if (entry.lastUsed < oldestUsed) {
        oldestUsed = entry.lastUsed;
        oldestTenant = tenantId;
      }
    }
    if (!oldestTenant) return;

    const entry = this.clients.get(oldestTenant);
    this.clients.delete(oldestTenant);
    if (entry) this.scheduleDisconnect(oldestTenant, entry);
    this.evictions += 1;
    this.logger.log(`Evicted LRU tenant database client: ${oldestTenant}`);
  }

  private database(): DatabaseService {
    if (this.injectedDatabase) return this.injectedDatabase;
    if (!this.ownedDatabase) {
      // Manual construction (no Nest): the caller explicitly built
      // this manager, matching the old always-connectable PrismaClient
      // semantics, so force-enable instead of honouring
      // DRIZZLE_DATABASE_ENABLED. Pool stays lazy inside
      // DatabaseService (pre-warm is fire-and-forget, non-fatal).
      // Production always takes the injected shared pool above.
      this.ownedDatabase = new DatabaseService({
        config: { ...parseDatabaseConfig(), enabled: true },
      });
    }
    return this.ownedDatabase;
  }

  private createDefaultClient(tenantId: string): TenantDatabaseClient {
    const database = this.database();
    if (tenantId === FALLBACK_TENANT_ID) {
      return this.createSystemProbeClient(database);
    }
    // Fallback arg is only used by laneDPinned when no DatabaseService
    // is wired; here it always is, so delegate/raw calls are SQL-only
    // and a Drizzle error never falls back to another client.
    const base = laneDPinned(database, undefined);
    return pinClientToTenant(base, tenantId);
  }

  /**
   * Fallback-tenant client: read-only system-lookup probe only.
   * withSystemLookup sets no app.tenant_id, so tenant tables stay
   * fail-closed under RLS — this can prove connectivity and read
   * catalog/control-plane state (health, restore probe), never
   * tenant rows. Delegate/$transaction/raw-write calls throw instead
   * of silently targeting the empty fallback tenant (the old
   * PrismaClient behaviour); delegate *access* still returns a stub
   * so access-only probes do not throw.
   */
  private createSystemProbeClient(
    database: DatabaseService,
  ): TenantDatabaseClient {
    const systemQuery = async (
      text: string,
      params: unknown[] = [],
    ): Promise<unknown> =>
      database.withSystemLookup('tenant-status-check', (tx) =>
        tx.query(text, params),
      );
    const failClosed = (): never => {
      throw new Error(
        'Tenant context is required (fallback/system client is a read-only probe; no tenant delegate or write access)',
      );
    };
    const tagged =
      () =>
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        let text = strings[0];
        values.forEach((value, i) => {
          text += `$${i + 1}${strings[i + 1]}`;
        });
        return systemQuery(text, values);
      };
    const client: Record<string, unknown> = {
      $connect: async () => undefined,
      $disconnect: async () => undefined,
      $transaction: async () => failClosed(),
      $queryRawUnsafe: (text: string, ...params: unknown[]) =>
        systemQuery(text, params),
      $executeRawUnsafe: async () => failClosed(),
      $queryRaw: tagged(),
      $executeRaw: async () => failClosed(),
      rawQuery: (text: string) => systemQuery(text),
      rawSystemQuery: (text: string) => systemQuery(text),
      isRestoreWriteBlocked: () => database.isRestoreWriteBlocked(),
    };
    return new Proxy(client, {
      get(target, property) {
        if (typeof property !== 'string') {
          return (target as Record<symbol, unknown>)[property];
        }
        if (property in target) return target[property];
        // Model-delegate access: stub whose methods fail closed.
        return new Proxy(
          {},
          {
            get(_delegate, method) {
              if (typeof method !== 'string') return undefined;
              return async () => failClosed();
            },
          },
        );
      },
    }) as TenantDatabaseClient;
  }
}

/**
 * Wrap a Lane-D pinned client so every invocation resolves to
 * `tenantId`, regardless of the caller's ALS tenant context.
 * laneDPinned reads getTenantContext() synchronously inside each
 * delegate/raw/$transaction call, so running the invocation inside
 * runWithTenant is sufficient; async continuations (including the
 * $transaction callback) inherit the pinned context via ALS.
 */
function pinClientToTenant(
  base: LaneDPinnedClient,
  tenantId: string,
): TenantDatabaseClient {
  const context = { tenantId, slug: '' };
  const invoke = <T>(fn: () => T): T => runWithTenant(context, fn);
  return new Proxy(base, {
    get(target, property) {
      if (property === '$connect' || property === '$disconnect') {
        // Shared DatabaseService pool: not this client's to open/close.
        return async () => undefined;
      }
      const value = Reflect.get(target, property, target);
      if (typeof value === 'function') {
        return (...args: unknown[]) =>
          invoke(() =>
            (value as (...a: unknown[]) => unknown).apply(target, args),
          );
      }
      if (value && typeof value === 'object') {
        // Model delegate: wrap each method invocation the same way.
        return new Proxy(value, {
          get(delegate, method) {
            const member = Reflect.get(delegate, method, delegate);
            if (typeof member !== 'function') return member;
            return (...args: unknown[]) =>
              invoke(() =>
                (member as (...a: unknown[]) => unknown).apply(
                  delegate,
                  args,
                ),
              );
          },
        });
      }
      return value;
    },
  }) as TenantDatabaseClient;
}
