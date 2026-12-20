import { Processor } from '@nestjs/bullmq';
import { Inject, Logger, Optional } from '@nestjs/common';
import { Job } from 'bullmq';
import { PrismaService } from '../../prisma/prisma.service';
import {
  SecurityEventCategory,
  SecurityEventSeverity,
} from '../../database/shared-types';
import { dhakaDayKey, dhakaHourBucket } from '../../common/utils/dhaka-time';
import { TenantJobData, TenantWorkerHost } from '../../tenancy/tenant-job';
import { TenantRegistryService } from '../../tenancy/tenant-registry.service';
import { getTenantContext } from '../../tenancy/tenant-context';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../../database/flags';
import {
  SecurityDashboardDrizzleRepository,
  selectSecurityWrites,
} from '../services/security-dashboard-drizzle.repository';
import {
  laneDPinned,
  type LaneDPinnedClient,
} from '../../common/lane-d-pinned-drizzle.repository';

interface EventJobData extends TenantJobData {
  id: string;
  dedupKey: string;
  tenant?: string;
  eventType: string;
  severity: SecurityEventSeverity;
  category: SecurityEventCategory;
  source: string;
  timestamp?: string;
  actorType: string;
  ipAddress?: string | null;
  userId?: string | null;
  sessionId?: string | null;
  browserTrustId?: string | null;
  phone?: string | null;
  trustTier?: string | null;
  riskScore?: number | null;
  metadataVersion: number;
  metadata: Record<string, unknown>;
  correlationId?: string | null;
  parentCorrelationId?: string | null;
  description?: string | null;
  retentionOverride?: boolean;
}

@Processor('security-events')
export class SecurityEventProcessor extends TenantWorkerHost<EventJobData> {
  private readonly logger = new Logger(SecurityEventProcessor.name);

  private readonly drizzleWrites?: SecurityDashboardDrizzleRepository;

  private readonly db: LaneDPinnedClient;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() tenantRegistry?: TenantRegistryService,
    // Optional (appended last): flag-off / unwired boot keeps
    // the Prisma ingest tx (fail-to-Prisma, packet20e).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {

    super(tenantRegistry);
    this.db = laneDPinned(database, prisma);
    this.drizzleWrites = database
      ? new SecurityDashboardDrizzleRepository(database)
      : undefined;
  }

  protected async handle(job: Job<EventJobData>): Promise<void> {
    const data = job.data;
    // Timestamp is set by the emitter, but tolerate jobs that omit it (e.g.
    // ones enqueued before this default existed) instead of hard-failing.
    const eventTimestamp = data.timestamp
      ? new Date(data.timestamp)
      : new Date();

    // New jobs carry the tenant UUID, which is also the aggregate dimension
    // (the security aggregate unique keys are [tenant, ...]). Legacy jobs with
    // the literal 'default' remain readable for the single-tenant migration.
    const eventTenant = data.tenantId || data.tenant || 'default';
    // Aggregate unique keys include tenant_id (HIGH fix 2026-12-17): the
    // upsert target must carry the real tenant UUID, not only the legacy
    // "tenant" string, or two tenants sharing tenant='default' collide.
    const tenantId = getTenantContext()?.tenantId || data.tenantId;

    try {
      // packet20e 'security.writes': dedupe + event + aggregates
      // in ONE withTenant tx; P2002 mapping feeds the catch
      // below exactly as the Prisma tx did. Aggregator recalc /
      // retention cleanup stay pinned on Prisma.
      const writeRepo = tenantId
        ? selectSecurityWrites(this.flags, this.drizzleWrites, tenantId)
        : null;
      if (writeRepo && tenantId) {
        const isBlock =
          data.eventType === 'auto_block_created' ||
          data.eventType === 'block_created_manual' ||
          data.eventType === 'block_unblocked';
        const result = await writeRepo.processEventWrite(tenantId, {
          id: data.id,
          dedupKey: data.dedupKey,
          tenant: eventTenant,
          eventType: data.eventType,
          severity: data.severity,
          category: data.category,
          source: data.source,
          timestamp: eventTimestamp,
          actorType: data.actorType,
          ipAddress: data.ipAddress ?? null,
          userId: data.userId ?? null,
          sessionId: data.sessionId ?? null,
          browserTrustId: data.browserTrustId ?? null,
          phone: data.phone ?? null,
          trustTier: data.trustTier ?? null,
          riskScore: data.riskScore ?? null,
          metadataVersion: data.metadataVersion,
          metadata: data.metadata,
          correlationId: data.correlationId ?? null,
          parentCorrelationId: data.parentCorrelationId ?? null,
          description: data.description ?? null,
          retentionOverride: data.retentionOverride ?? false,
          hourBucket: dhakaHourBucket(eventTimestamp),
          dayKey: dhakaDayKey(eventTimestamp),
          block: isBlock
            ? {
                blockSource:
                  data.eventType === 'auto_block_created' ? 'auto' : 'manual',
                targetType: data.ipAddress ? 'ip' : 'phone',
                increment: data.eventType !== 'block_unblocked',
              }
            : null,
        });
        if (!result.processed) {
          this.logger.debug(
            `DedupKey already processed (no-op): ${data.dedupKey}`,
          );
        } else {
          this.logger.debug(`Processed event ${data.id}: ${data.eventType}`);
        }
        return;
      }
      // Fast-path retry check: a retry after a committed run must not touch
      // the aggregates again. (Inside the transaction the create would abort
      // the whole tx on P2002, which is the race safety net below.)
      const alreadyProcessed = await this.db.securityEvent.findFirst({
        where: { dedupKey: data.dedupKey },
        select: { id: true },
      });
      if (alreadyProcessed) {
        this.logger.debug(
          `DedupKey already processed (no-op): ${data.dedupKey}`,
        );
        return;
      }

      // ── Raw event + ALL aggregates commit atomically ──
      // A BullMQ retry after a partial failure therefore rolls back and
      // re-runs the whole unit, instead of incrementing the hourly/daily/block
      // counters for an event that was already counted.
      await this.db.$transaction(async (tx) => {
        // ── Step 1: Insert raw event (dedupKey constraint handles retry duplicates) ──
        await tx.securityEvent.create({
          data: {
            id: data.id,
            dedupKey: data.dedupKey,
            tenant: eventTenant,
            eventType: data.eventType,
            severity: data.severity,
            category: data.category,
            source: data.source,
            timestamp: eventTimestamp,
            actorType: data.actorType as any,
            ipAddress: data.ipAddress ?? null,
            userId: data.userId ?? null,
            sessionId: data.sessionId ?? null,
            browserTrustId: data.browserTrustId ?? null,
            phone: data.phone ?? null,
            trustTier: data.trustTier ?? null,
            riskScore: data.riskScore ?? null,
            metadataVersion: data.metadataVersion,
            metadata: data.metadata as any,
            correlationId: data.correlationId ?? null,
            parentCorrelationId: data.parentCorrelationId ?? null,
            description: data.description ?? null,
            retentionOverride: data.retentionOverride ?? false,
          },
        });

        // ── Step 2: Update hourly aggregate (Dhaka-hour bucket) ──
        const hour = dhakaHourBucket(eventTimestamp);

        await tx.securityEventHourly.upsert({
          where: {
            tenantId_tenant_bucket_eventType_severity_category: {
              tenantId,
              tenant: eventTenant,
              bucket: hour,
              eventType: data.eventType,
              severity: data.severity,
              category: data.category,
            },
          },
          create: {
            tenantId,
            tenant: eventTenant,
            bucket: hour,
            eventType: data.eventType,
            severity: data.severity,
            category: data.category,
            count: 1,
          },
          update: { count: { increment: 1 } },
        });

        // ── Step 3: Update daily aggregate (Dhaka calendar date) ──
        // `@db.Date` is stored via the Date's UTC components — build a UTC-midnight
        // instant carrying the Dhaka date label so write and read sides agree.
        const day = new Date(`${dhakaDayKey(eventTimestamp)}T00:00:00.000Z`);

        await tx.securityEventDaily.upsert({
          where: {
            tenantId_tenant_date_eventType_severity_category: {
              tenantId,
              tenant: eventTenant,
              date: day,
              eventType: data.eventType,
              severity: data.severity,
              category: data.category,
            },
          },
          create: {
            tenantId,
            tenant: eventTenant,
            date: day,
            eventType: data.eventType,
            severity: data.severity,
            category: data.category,
            count: 1,
          },
          update: { count: { increment: 1 } },
        });

        // ── Step 4: Update block daily summary (only for block-related events) ──
        if (
          data.eventType === 'auto_block_created' ||
          data.eventType === 'block_created_manual' ||
          data.eventType === 'block_unblocked'
        ) {
          const blockSource =
            data.eventType === 'auto_block_created' ? 'auto' : 'manual';
          const targetType = data.ipAddress ? 'ip' : 'phone';

          const isIncrement = data.eventType !== 'block_unblocked';

          await tx.securityBlockDaily.upsert({
            where: {
              tenantId_tenant_date_blockSource_targetType: {
                tenantId,
                tenant: eventTenant,
                date: day,
                blockSource,
                targetType,
              },
            },
            create: {
              tenantId,
              tenant: eventTenant,
              date: day,
              blockSource,
              targetType,
              count: isIncrement ? 1 : 0,
            },
            update: {
              count: isIncrement ? { increment: 1 } : { decrement: 1 },
            },
          });
        }
      });

      this.logger.debug(`Processed event ${data.id}: ${data.eventType}`);
    } catch (err: unknown) {
      // P2002 = unique constraint violation (dedupKey collision) — expected when
      // a concurrent worker processed the same event first: nothing was applied
      // (the transaction aborted), so this is a clean no-op.
      if ((err as any)?.code === 'P2002') {
        this.logger.debug(
          `DedupKey collision — event already processed: ${data.dedupKey}`,
        );
        return;
      }
      const message = err instanceof Error ? err.message : 'Unknown error';
      this.logger.error(
        `Failed to process security event ${data.id}: ${message}`,
      );
      // Re-throw to trigger BullMQ retry/DLQ
      throw err;
    }
  }
}
