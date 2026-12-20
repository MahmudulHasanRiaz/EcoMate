import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import {
  getTenantContext,
  requireTenantId,
  runWithTenant,
  type TenantContext,
} from '../tenancy/tenant-context';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { ActivityLogsDrizzleRepository } from './activity-logs-drizzle.repository';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';

export interface ActivityRecordInput {
  actorUserId?: string | null;
  actorName: string;
  actorEmail?: string | null;
  actorRole?: string | null;
  action: string;
  category: string;
  entityType?: string | null;
  entityId?: string | null;
  entityLabel?: string | null;
  summary: string;
  method?: string | null;
  path?: string | null;
  statusCode?: number | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface ActivityQuery {
  search?: string;
  actorUserId?: string;
  category?: string;
  entityType?: string;
  from?: string;
  to?: string;
  page?: number;
  perPage?: number;
}

/** Retention: rows older than this are pruned opportunistically on write. */
export const ACTIVITY_LOG_RETENTION_DAYS = 180;

const SENSITIVE_KEY =
  /(password|passwd|secret|token|otp|pin|cvv|card|api[-_]?key|authorization|cookie|credential|private)/i;

/** Redact + cap a request body before it is stored as log metadata. */
export function sanitizeMetadata(
  body: unknown,
  depth = 0,
): Record<string, unknown> | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (Object.keys(out).length >= 40) break;
    if (SENSITIVE_KEY.test(key)) {
      out[key] = '[redacted]';
    } else if (
      value === null ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      out[key] = value;
    } else if (typeof value === 'string') {
      out[key] = value.length > 200 ? `${value.slice(0, 200)}…` : value;
    } else if (Array.isArray(value)) {
      out[key] = `[${value.length} items]`;
    } else if (depth < 1) {
      out[key] = sanitizeMetadata(value, depth + 1);
    } else {
      out[key] = '[object]';
    }
  }
  return Object.keys(out).length ? out : null;
}

const CATEGORY_BY_SEGMENT: Record<string, string> = {
  orders: 'Orders',
  'order-status': 'Orders',
  products: 'Products',
  inventory: 'Inventory',
  warehouses: 'Inventory',
  settings: 'Settings',
  'system-settings': 'Settings',
  'smtp-settings': 'Settings',
  'auth-settings': 'Settings',
  users: 'Users',
  employees: 'HR',
  customers: 'Customers',
  payments: 'Payments',
  refunds: 'Payments',
  coupons: 'Marketing',
  marketing: 'Marketing',
  inbox: 'Inbox',
  dispatch: 'Dispatch',
  courier: 'Courier',
  stores: 'Sales Channels',
  'channel-entities': 'Sales Channels',
  auth: 'Auth',
};

export function categorizePath(path: string): string {
  const seg = path.replace(/^\/api\//, '').split('/')[0] ?? '';
  return CATEGORY_BY_SEGMENT[seg] ?? 'Admin';
}

const VERB: Record<string, string> = {
  POST: 'Created',
  PATCH: 'Updated',
  PUT: 'Updated',
  DELETE: 'Deleted',
};

/** Human summary like "Updated orders · status → Delivered". */
export function summarize(
  method: string,
  path: string,
  body: unknown,
): {
  action: string;
  category: string;
  entityType: string;
  entityId: string | null;
  summary: string;
} {
  const clean = path.replace(/^\/api\//, '').split('?')[0];
  const parts = clean.split('/').filter(Boolean);
  const entityType = parts[0] ?? 'admin';
  const entityId =
    parts.find((p) => /^[0-9a-f-]{8,}$/i.test(p) || /^\d+$/.test(p)) ?? null;
  const category = categorizePath(path);
  const verb = VERB[method] ?? method;
  const sub = parts.filter((p) => p !== entityType && p !== entityId).join(' ');
  let detail = '';
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const b = body as Record<string, unknown>;
    const interesting = [
      'status',
      'toStatus',
      'price',
      'regularPrice',
      'salePrice',
      'quantity',
      'stock',
      'name',
      'title',
      'enabled',
    ];
    const bits = interesting
      .filter((k) => b[k] !== undefined && !SENSITIVE_KEY.test(k))
      .slice(0, 3)
      .map((k) => `${k} → ${String(b[k]).slice(0, 60)}`);
    if (bits.length) detail = ` · ${bits.join(', ')}`;
  }
  const action = `${entityType}.${method.toLowerCase()}${sub ? `.${sub.replace(/\s+/g, '-')}` : ''}`;
  const summary = `${verb} ${entityType.replace(/-/g, ' ')}${sub ? ` ${sub.replace(/-/g, ' ')}` : ''}${detail}`;
  return { action, category, entityType, entityId, summary };
}

/**
 * Recording architecture (multi-tenant launch scale):
 * NestJS/Fastify + Postgres, NOT Go/Rust. The write path is an
 * append-only DB insert (DB-bound, not CPU/network-shaped like webhook
 * intake), and the read path is index-bound. A Go/Rust hop would add a
 * network round-trip and a second RLS-context boundary for zero gain;
 * the optimisation that matters is batching: mutations enqueue in
 * memory (never awaited by the business request, never inside its
 * transaction) and flush as one createMany per tenant every 2s or
 * 200 rows. Buffer is bounded (10k rows); overflow drops + counts
 * rather than slowing or OOM-ing the API. Query/search is served by
 * (tenant, createdAt/actor/category) B-trees + pg_trgm GIN on
 * summary/actorName. Retention 180d opportunistic prune; monthly
 * partitioning is the documented next step past ~50M rows (Prisma +
 * RLS trigger make it a deliberate migration, not day-one complexity).
 */
@Injectable()
export class ActivityLogsService implements OnModuleDestroy {
  private readonly logger = new Logger(ActivityLogsService.name);
  private writesSincePrune = 0;
  private buffer = new Map<
    string,
    { context: TenantContext; rows: Record<string, unknown>[] }
  >();
  private buffered = 0;
  private dropped = 0;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private flushing = false;
  private readonly drizzleReads?: ActivityLogsDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). ActivityLogsModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new ActivityLogsDrizzleRepository(database)
      : undefined;
    this.flushTimer = setInterval(() => void this.flush(), 2000);
    this.flushTimer.unref?.();
  }

  /**
   * Dual-path read selection (packet6, tags pattern): the
   * closure-flag system is the only enable path —
   * 'activity-logs.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_ACTIVITY_LOGS_READS (+ optional tenant cohort),
   * gated by the DRIZZLE_DATABASE_ENABLED master switch. Anything
   * else — flags unwired, default off, master off, cohort mismatch —
   * is the Prisma path. Rollback is flipping the closure flag off.
   *
   * Reads ONLY (list/actors/categories). record/flush/prune/
   * recordSession stay on Prisma regardless of the flag.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per closure-flag
   * semantics); requireTenantId() runs only once Drizzle is selected,
   * for the query itself, so the Prisma path never gains a tenant-
   * context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws — silently
   * serving Prisma would mask it, and a Drizzle error likewise
   * surfaces instead of falling back.
   *
   * 'activity-logs.reads' registry entry + env companions land in
   * the integration packet (coordinator); defaults off.
   */
  private drizzleRead(): {
    repository: ActivityLogsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('activity-logs.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "activity-logs.reads" is enabled but DatabaseService ' +
          'is not wired into ActivityLogsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet20e): 'activity-logs.writes'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_ACTIVITY_LOGS_WRITES
   * (+ cohort), gated by DRIZZLE_DATABASE_ENABLED. Covers flush
   * createMany, retention prune and the recordSession dedupe leg
   * as one closure; buffering/redaction/retention counters stay
   * shared service logic. Anything else is Prisma; rollback is
   * flipping the flag off. Enabled but unwired throws (flush/
   * prune catch + warn exactly as a Prisma failure there).
   * Registry entry + env companions land at integration.
   */
  private drizzleWrite(tenantId: string): ActivityLogsDrizzleRepository | null {
    if (
      !this.flags?.isClosureEnabled(
        'activity-logs.writes' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "activity-logs.writes" is enabled but DatabaseService ' +
          'is not wired into ActivityLogsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return this.drizzleReads;
  }

  async onModuleDestroy(): Promise<void> {
    if (this.flushTimer) clearInterval(this.flushTimer);
    await this.flush();
  }

  /** Sync enqueue only — recording never slows the business request. */
  async record(input: ActivityRecordInput): Promise<void> {
    const context = getTenantContext();
    if (!context?.tenantId) return;
    const tenantId = context.tenantId;
    if (this.buffered >= 10_000) {
      if (++this.dropped % 1000 === 1) {
        this.logger.warn(`activity log buffer full, dropped=${this.dropped}`);
      }
      return;
    }
    const entry = this.buffer.get(tenantId) ?? { context, rows: [] };
    const rows = entry.rows;
    rows.push({
      actorUserId: input.actorUserId ?? null,
      actorName: input.actorName || 'Unknown',
      actorEmail: input.actorEmail ?? null,
      actorRole: input.actorRole ?? null,
      action: input.action,
      category: input.category,
      entityType: input.entityType ?? null,
      entityId: input.entityId ?? null,
      entityLabel: input.entityLabel ?? null,
      summary: input.summary.slice(0, 500),
      method: input.method ?? null,
      path: input.path?.slice(0, 500) ?? null,
      statusCode: input.statusCode ?? null,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent?.slice(0, 300) ?? null,
      metadata: input.metadata ?? undefined,
    });
    this.buffer.set(tenantId, entry);
    this.buffered++;
    if (rows.length >= 200) void this.flush();
  }

  async flush(): Promise<void> {
    if (this.flushing || this.buffered === 0) return;
    this.flushing = true;
    const batch = this.buffer;
    this.buffer = new Map();
    this.buffered = 0;
    try {
      for (const [tenantId, { context, rows }] of batch) {
        try {
          const repo = this.drizzleWrite(tenantId);
          if (repo) {
            await repo.insertBatch(tenantId, rows as never);
          } else {
            await runWithTenant(context, async () => {
              await (this.prisma as any).adminActivityLog.createMany({
                data: rows,
              });
            });
          }
          this.writesSincePrune += rows.length;
        } catch (err) {
          this.logger.warn(
            `activity log flush failed tenant=${tenantId} rows=${rows.length}: ${(err as Error).message}`,
          );
        }
      }
      if (this.writesSincePrune >= 5000) {
        this.writesSincePrune = 0;
        // Prune inside any one tenant context is RLS-scoped to it; run
        // per flushed tenant so retention covers active tenants.
        for (const { context } of batch.values()) {
          await runWithTenant(context, () => this.prune());
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  async prune(): Promise<void> {
    const cutoff = new Date(
      Date.now() - ACTIVITY_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    );
    try {
      const tenantId = getTenantContext()?.tenantId;
      const repo = tenantId ? this.drizzleWrite(tenantId) : null;
      if (repo && tenantId) {
        await repo.prune(tenantId, cutoff);
      } else {
        await (this.prisma as any).adminActivityLog.deleteMany({
          where: { createdAt: { lt: cutoff } },
        });
      }
    } catch (err) {
      this.logger.warn(`activity log prune failed: ${(err as Error).message}`);
    }
  }

  /** Login/session event, deduped per session within 12h. */
  async recordSession(actor: {
    userId: string;
    name: string;
    email?: string | null;
    role?: string | null;
    sessionId: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{ recorded: boolean }> {
    const since = new Date(Date.now() - 12 * 60 * 60 * 1000);
    const tenantId = getTenantContext()?.tenantId;
    const repo = tenantId ? this.drizzleWrite(tenantId) : null;
    if (repo && tenantId) {
      const exists = await repo.sessionExists(
        tenantId,
        actor.userId,
        actor.sessionId,
        since,
      );
      if (exists) return { recorded: false };
    } else {
      const existing = await (this.prisma as any).adminActivityLog.findFirst({
        where: {
          actorUserId: actor.userId,
          action: 'auth.login',
          createdAt: { gte: since },
          metadata: { path: ['sessionId'], equals: actor.sessionId },
        },
        select: { id: true },
      });
      if (existing) return { recorded: false };
    }
    await this.record({
      actorUserId: actor.userId,
      actorName: actor.name,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: 'auth.login',
      category: 'Auth',
      entityType: 'session',
      summary: 'Signed in to admin',
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
      metadata: { sessionId: actor.sessionId },
    });
    return { recorded: true };
  }

  async list(query: ActivityQuery) {
    const page = Math.max(1, query.page ?? 1);
    const perPage = Math.min(100, Math.max(1, query.perPage ?? 25));
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.list(drizzle.tenantId, query, page, perPage);
    }
    // Packet46-G shadow dual-read (activity-logs.reads), OFF
    // default; record/flush/prune writes never shadowed.
    const prismaRead = async () => {
      const where: Record<string, unknown> = {};
      if (query.actorUserId) where.actorUserId = query.actorUserId;
      if (query.category) where.category = query.category;
      if (query.entityType) where.entityType = query.entityType;
      if (query.from || query.to) {
        where.createdAt = {
          ...(query.from ? { gte: new Date(query.from) } : {}),
          ...(query.to ? { lte: new Date(query.to) } : {}),
        };
      }
      if (query.search?.trim()) {
        const q = query.search.trim();
        where.OR = [
          { summary: { contains: q, mode: 'insensitive' } },
          { actorName: { contains: q, mode: 'insensitive' } },
          { actorEmail: { contains: q, mode: 'insensitive' } },
          { entityLabel: { contains: q, mode: 'insensitive' } },
          { entityId: { contains: q, mode: 'insensitive' } },
          { action: { contains: q, mode: 'insensitive' } },
        ];
      }
      const [total, items] = await Promise.all([
        (this.prisma as any).adminActivityLog.count({ where }),
        (this.prisma as any).adminActivityLog.findMany({
          where,
          // id tiebreaker matches Drizzle list: batch-flushed rows
          // share createdAt ms, unspecified tie order shifted items
          // between paths (shadow diff on metadata, 2026-12-19).
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: (page - 1) * perPage,
          take: perPage,
        }),
      ]);
      return {
        items,
        total,
        page,
        perPage,
        totalPages: Math.ceil(total / perPage),
      };
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'activity-logs.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? () => repo.list(tenantId, query, page, perPage)
          : null,
      ) ?? prismaRead()
    );
  }

  async actors() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.actors(drizzle.tenantId);
    }
    const prismaRead = async () => {
      const rows = await (this.prisma as any).adminActivityLog.groupBy({
        by: ['actorUserId', 'actorName', 'actorEmail'],
        where: { actorUserId: { not: null } },
        _count: { _all: true },
        orderBy: { _count: { actorUserId: 'desc' } },
        take: 200,
      });
      return rows.map((r: any) => ({
        userId: r.actorUserId,
        name: r.actorName,
        email: r.actorEmail,
        count: r._count._all,
      }));
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'activity-logs.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.actors(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  async categories() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.categories(drizzle.tenantId);
    }
    const prismaRead = async () => {
      const rows = await (this.prisma as any).adminActivityLog.groupBy({
        by: ['category'],
        _count: { _all: true },
        orderBy: { _count: { category: 'desc' } },
      });
      return rows.map((r: any) => ({
        category: r.category,
        count: r._count._all,
      }));
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'activity-logs.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.categories(tenantId) : null,
      ) ?? prismaRead()
    );
  }
}
