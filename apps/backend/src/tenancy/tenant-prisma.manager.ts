import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';

export const TENANT_PRISMA_CLIENT_FACTORY = Symbol(
  'TENANT_PRISMA_CLIENT_FACTORY',
);

// Tenant ids are platform UUIDs. Anything else is rejected here, before the
// id reaches the pg Pool `options` string (`-c app.tenant_id=<id>`), where a
// crafted value containing spaces could inject arbitrary `-c` settings.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type TenantPrismaClientFactory = (tenantId: string) => PrismaClient;

interface TenantClientEntry {
  client: PrismaClient;
  lastUsed: number;
}

interface PendingDisconnect {
  entry: TenantClientEntry;
  timer: ReturnType<typeof setTimeout>;
}

/** Finite env number or fallback — NaN must never disable the client cap
 *  (`size >= NaN` is always false, i.e. unbounded clients/connections). */
function envNumber(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  const value = raw === undefined ? fallback : Number(raw);
  return Number.isFinite(value) ? Math.max(min, value) : fallback;
}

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

  constructor(
    @Optional()
    @Inject(TENANT_PRISMA_CLIENT_FACTORY)
    private readonly factory?: TenantPrismaClientFactory,
  ) {
    // Default 30 matches docker-compose (30 clients x pool max 2 = 60
    // connections per process; measured ceiling). The old code default of
    // 100 (200 conns) silently applied whenever the env var was missing.
    this.maxClients = envNumber('TENANT_PRISMA_MAX_CLIENTS', 30, 1);
    this.idleMs = envNumber('TENANT_PRISMA_IDLE_MS', 10 * 60_000, 10_000);
    // Evicted/pruned clients are disconnected only after this grace so a
    // query already in flight on the client is not cut mid-request.
    // 35s > the 30s Postgres statement_timeout, so any in-flight statement
    // has finished (or timed out) before disconnect. 0 = immediate.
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
  }

  getClient(tenantId: string): PrismaClient {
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
    // building a second pool for the same tenant.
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

  private createDefaultClient(tenantId: string): PrismaClient {
    const connectionString =
      process.env.TENANT_DATABASE_URL || process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error(
        'TENANT_DATABASE_URL (or DATABASE_URL) is required for the tenant runtime',
      );
    }

    const pool = new Pool({
      connectionString,
      max: 2,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      options: `-c app.tenant_id=${tenantId}`,
    });
    return new PrismaClient({ adapter: new PrismaPg(pool) });
  }
}
