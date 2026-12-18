import { runPerTenant } from '../tenancy/tenant-job';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';
import { Injectable, Optional, Logger, OnModuleInit, OnModuleDestroy, Inject } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  CourierManagerDrizzleRepository,
  selectCourierManagerDrizzle,
} from './courier-manager-drizzle.repository';
import { PrismaService } from '../prisma/prisma.service';
import { schedulersEnabled } from '../common/worker-mode';
import { WebhookAttemptOutcome, WebhookAttemptStage } from '@prisma/client';

const RETENTION_DAYS = 30;
const MAX_RECENT_ATTEMPTS = 50;

export interface LogAttemptParams {
  courier: string;
  method?: string;
  path: string;
  responseStatus?: number;
  outcome: WebhookAttemptOutcome;
  failureStage?: WebhookAttemptStage;
  correlationId?: string;
  sourceIp?: string;
  authResult?: string;
  notificationType?: string;
  consignmentId?: string;
  invoice?: string;
  courierEvent?: string;
  message?: string;
  isDuplicate?: boolean;
  durationMs?: number;
  idempotencyKey?: string;
}

export interface WebhookAttemptSummary {
  lastReceivedAt: Date | null;
  lastSuccessAt: Date | null;
  lastFailureAt: Date | null;
  lastHttpStatus: number | null;
  lastFailureReason: string | null;
}

@Injectable()
export class WebhookAttemptService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhookAttemptService.name);
  private readonly CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000; // every 24 hours
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  private readonly drizzleRepo?: CourierManagerDrizzleRepository;

  /**
   * DatabaseService/ClosureFlagsService optional (appended) so hand
   * constructions keep working on Prisma (fail-to-Prisma). Module
   * imports both; construction never connects (lazy pool).
   * 'courier-manager.reads' closure: see
   * courier-manager-drizzle.repository.ts header for scope.
   */
  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    private readonly tenantRegistry?: TenantRegistryService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleRepo = database
      ? new CourierManagerDrizzleRepository(database)
      : undefined;
  }

  private drizzle() {
    return selectCourierManagerDrizzle(this.drizzleRepo, this.flags);
  }

  onModuleInit() {
    // Worker split (WORKER_MODE): the retention cleanup sweep is scheduler
    // work — the api process owns it. In `worker` mode this process only
    // consumes jobs. (The sweep is idempotent, so this is about single
    // ownership, not correctness.)
    if (!schedulersEnabled()) {
      this.logger.log(
        'Webhook attempt cleanup skipped (WORKER_MODE=worker — api owns scheduling)',
      );
      return;
    }
    // First cleanup after 1 hour (gives system time to start)
    setTimeout(() => this.runCleanup(), 3600_000);
    this.cleanupTimer = setInterval(() => this.runCleanup(), this.CLEANUP_INTERVAL_MS);
    this.logger.log(`Webhook attempt retention cleanup scheduled: every 24 hours (${RETENTION_DAYS} day retention)`);
  }

  private async runCleanup(): Promise<void> {
    try {
      const deleted = await this.cleanupOldAttempts();
      if (deleted > 0) {
        this.logger.log(`Webhook attempt cleanup: removed ${deleted} attempts older than ${RETENTION_DAYS} days`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      this.logger.error(`Webhook attempt cleanup failed: ${msg}`);
    }
  }

  async onModuleDestroy() {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
  }

  async logAttempt(params: LogAttemptParams): Promise<string> {
    const drizzle = this.drizzle();
    if (drizzle) {
      return drizzle.repository.logAttempt(drizzle.tenantId, {
        courier: params.courier,
        method: params.method ?? 'POST',
        path: params.path,
        responseStatus: params.responseStatus,
        outcome: params.outcome,
        failureStage: params.failureStage,
        correlationId: params.correlationId,
        sourceIp: params.sourceIp,
        authResult: params.authResult,
        notificationType: params.notificationType,
        consignmentId: params.consignmentId,
        invoice: params.invoice,
        courierEvent: params.courierEvent,
        message: params.message,
        isDuplicate: params.isDuplicate ?? false,
        idempotencyKey: params.idempotencyKey,
        completedAt: new Date(),
        durationMs: params.durationMs,
      });
    }
    const attempt = await this.prisma.webhookAttempt.create({
      data: {
        courier: params.courier,
        method: params.method ?? 'POST',
        path: params.path,
        responseStatus: params.responseStatus,
        outcome: params.outcome,
        failureStage: params.failureStage,
        correlationId: params.correlationId,
        sourceIp: params.sourceIp,
        authResult: params.authResult,
        notificationType: params.notificationType,
        consignmentId: params.consignmentId,
        invoice: params.invoice,
        courierEvent: params.courierEvent,
        message: params.message,
        isDuplicate: params.isDuplicate ?? false,
        idempotencyKey: params.idempotencyKey,
        completedAt: new Date(),
        durationMs: params.durationMs,
      },
    });
    return attempt.id;
  }

  /**
   * Task 4: open an attempt AND claim the sender's Idempotency-Key in one
   * row. A replayed key violates UNIQUE(courier, idempotencyKey) (P2002) —
   * the controller maps that to a 2xx no-reprocess. Pass undefined when the
   * sender sent no key (NULLs never collide).
   */
  async startAttempt(
    courier: string,
    path: string,
    correlationId?: string,
    sourceIp?: string,
    idempotencyKey?: string,
  ): Promise<{ id: string; receivedAt: Date }> {
    const drizzle = this.drizzle();
    if (drizzle) {
      return drizzle.repository.startAttempt(
        drizzle.tenantId, courier, path, correlationId, sourceIp,
        idempotencyKey,
      );
    }
    const attempt = await this.prisma.webhookAttempt.create({
      data: {
        courier,
        path,
        correlationId,
        sourceIp,
        idempotencyKey,
        outcome: WebhookAttemptOutcome.UNKNOWN_ERROR,
      },
    });
    return { id: attempt.id, receivedAt: attempt.receivedAt };
  }

  async completeAttempt(
    id: string,
    params: {
      responseStatus?: number;
      outcome: WebhookAttemptOutcome;
      failureStage?: WebhookAttemptStage;
      authResult?: string;
      notificationType?: string;
      consignmentId?: string;
      invoice?: string;
      courierEvent?: string;
      message?: string;
      isDuplicate?: boolean;
      durationMs?: number;
    },
  ): Promise<void> {
    const drizzle = this.drizzle();
    if (drizzle) {
      return drizzle.repository.completeAttempt(drizzle.tenantId, id, {
        responseStatus: params.responseStatus,
        outcome: params.outcome,
        failureStage: params.failureStage,
        authResult: params.authResult,
        notificationType: params.notificationType,
        consignmentId: params.consignmentId,
        invoice: params.invoice,
        courierEvent: params.courierEvent,
        message: params.message,
        isDuplicate: params.isDuplicate ?? false,
        completedAt: new Date(),
        durationMs: params.durationMs,
      });
    }
    await this.prisma.webhookAttempt.update({
      where: { id },
      data: {
        responseStatus: params.responseStatus,
        outcome: params.outcome,
        failureStage: params.failureStage,
        authResult: params.authResult,
        notificationType: params.notificationType,
        consignmentId: params.consignmentId,
        invoice: params.invoice,
        courierEvent: params.courierEvent,
        message: params.message,
        isDuplicate: params.isDuplicate ?? false,
        completedAt: new Date(),
        durationMs: params.durationMs,
      },
    });
  }

  async getSummary(courier: string): Promise<WebhookAttemptSummary> {
    const drizzle = this.drizzle();
    if (drizzle) {
      const { lastReceived, lastSuccess, lastFailure } =
        await drizzle.repository.attemptSummaryRows(drizzle.tenantId, courier);
      return {
        lastReceivedAt: lastReceived?.receivedAt ?? null,
        lastSuccessAt: lastSuccess?.receivedAt ?? null,
        lastFailureAt: lastFailure?.receivedAt ?? null,
        lastHttpStatus: lastReceived?.responseStatus ?? null,
        lastFailureReason: lastFailure
          ? `${lastFailure.outcome}${lastFailure.message ? `: ${lastFailure.message}` : ''}`
          : null,
      };
    }
    const [lastReceived, lastSuccess, lastFailure] = await Promise.all([
      this.prisma.webhookAttempt.findFirst({
        where: { courier },
        orderBy: { receivedAt: 'desc' },
        select: { receivedAt: true, responseStatus: true },
      }),
      this.prisma.webhookAttempt.findFirst({
        where: { courier, outcome: 'SUCCESS' },
        orderBy: { receivedAt: 'desc' },
        select: { receivedAt: true },
      }),
      this.prisma.webhookAttempt.findFirst({
        where: { courier, outcome: { not: 'SUCCESS' } },
        orderBy: { receivedAt: 'desc' },
        select: { receivedAt: true, outcome: true, message: true, responseStatus: true },
      }),
    ]);

    return {
      lastReceivedAt: lastReceived?.receivedAt ?? null,
      lastSuccessAt: lastSuccess?.receivedAt ?? null,
      lastFailureAt: lastFailure?.receivedAt ?? null,
      lastHttpStatus: lastReceived?.responseStatus ?? null,
      lastFailureReason: lastFailure
        ? `${lastFailure.outcome}${lastFailure.message ? `: ${lastFailure.message}` : ''}`
        : null,
    };
  }

  async getRecentAttempts(
    courier: string,
    opts?: { outcome?: WebhookAttemptOutcome; limit?: number },
  ): Promise<unknown[]> {
    const limit = Math.min(opts?.limit ?? 20, MAX_RECENT_ATTEMPTS);
    const drizzle = this.drizzle();
    if (drizzle) {
      return drizzle.repository.recentAttempts(
        drizzle.tenantId, courier, opts?.outcome, limit,
      );
    }
    return this.prisma.webhookAttempt.findMany({
      where: {
        courier,
        ...(opts?.outcome ? { outcome: opts.outcome } : {}),
      },
      orderBy: { receivedAt: 'desc' },
      take: limit,
      select: {
        id: true,
        receivedAt: true,
        completedAt: true,
        durationMs: true,
        responseStatus: true,
        outcome: true,
        failureStage: true,
        correlationId: true,
        notificationType: true,
        consignmentId: true,
        invoice: true,
        courierEvent: true,
        message: true,
        isDuplicate: true,
        idempotencyKey: true,
        authResult: true,
      },
    });
  }

  async getAttemptDetail(id: string): Promise<unknown> {
    const drizzle = this.drizzle();
    if (drizzle) {
      return drizzle.repository.attemptDetail(drizzle.tenantId, id);
    }
    return this.prisma.webhookAttempt.findFirst({
      where: { id },
      select: {
        id: true,
        courier: true,
        receivedAt: true,
        completedAt: true,
        durationMs: true,
        method: true,
        path: true,
        responseStatus: true,
        outcome: true,
        failureStage: true,
        correlationId: true,
        sourceIp: true,
        authResult: true,
        notificationType: true,
        consignmentId: true,
        invoice: true,
        courierEvent: true,
        message: true,
        isDuplicate: true,
        idempotencyKey: true,
      },
    });
  }

  async cleanupOldAttempts(): Promise<number> {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - RETENTION_DAYS);
    let total = 0;

    await runPerTenant(this.tenantRegistry, async (tenant) => {
      // Selection inside the per-tenant context: cohort + tenant id
      // are this tenant's, evaluated once per tenant sweep.
      const drizzle = this.drizzle();
      if (drizzle) {
        total += await drizzle.repository.deleteAttemptsBefore(
          tenant.id, cutoff,
        );
        return;
      }
      const result = await this.prisma.webhookAttempt.deleteMany({
        where: { receivedAt: { lt: cutoff } },
      });
      total += result.count;
    });

    if (total > 0) {
      this.logger.log(`Cleaned up ${total} webhook attempts older than ${RETENTION_DAYS} days`);
    }
    return total;
  }
}
