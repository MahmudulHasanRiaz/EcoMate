import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { TenantsService } from '../tenants/tenants.service';
import { PricingService } from '../pricing/pricing.service';
import { validatePricingDocument } from '../pricing/pricing-document';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
} from '../database';
import {
  billingReadsEnabled,
  getQuote as getQuoteRow,
  listQuotesForConsole as listQuoteRowsForConsole,
  listQuotesForTenant as listQuoteRowsForTenant,
  withBillingRead,
  type BillingActor,
  type BillingReadDeps,
} from './billing.drizzle';

/**
 * Formal quotes (F2): an operator builds a tailored package, sends it
 * to the client, the client accepts, and it becomes their plan.
 *
 * Lifecycle: DRAFT → SENT → ACCEPTED | DECLINED | EXPIRED. Only a
 * SENT, unexpired quote can be accepted — and acceptance IS the plan
 * change: it applies the quoted per-client overrides, then moves the
 * tenant to the quoted version via TenantsService.changePlan (so
 * proration, metered close-out and invoicing behave exactly like any
 * other operator-initiated change). A quote may be built from a
 * PRIVATE plan — quotes are operator-built, so private plans are
 * quotable even though they are never requestable.
 */
export interface CreateQuoteInput {
  planId: string;
  planVersionId?: string;
  /** Tailored package: { pricing?: PricingDocument, overrides?: [{key, value}] }. */
  pricing?: Record<string, unknown>;
  validDays?: number;
  note?: string;
}

const QUOTE_STATUSES = ['DRAFT', 'SENT', 'ACCEPTED', 'DECLINED', 'EXPIRED'] as const;

@Injectable()
export class QuotesService {
  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
    private readonly tenants: TenantsService,
    private readonly pricing: PricingService,
    // billing.reads dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs / unwired modules.
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private readDeps(): BillingReadDeps {
    return { platformDb: this.platformDb, closureFlags: this.closureFlags };
  }

  async create(
    tenantId: string,
    input: CreateQuoteInput,
    createdById?: string,
  ) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');
    const plan = await this.prisma.plan.findUnique({
      where: { id: input.planId },
      select: { id: true, isActive: true },
    });
    if (!plan || !plan.isActive) {
      throw new BadRequestException('Plan not found or inactive');
    }
    let versionId = input.planVersionId ?? null;
    if (versionId) {
      const version = await this.prisma.planVersion.findUnique({
        where: { id: versionId },
        select: { id: true, planId: true, archivedAt: true },
      });
      if (!version || version.planId !== plan.id || version.archivedAt) {
        throw new BadRequestException('Plan version not found or archived');
      }
    } else {
      const version = await this.prisma.planVersion.findFirst({
        where: { planId: plan.id, archivedAt: null },
        orderBy: { version: 'desc' },
        select: { id: true },
      });
      if (!version) {
        throw new BadRequestException('This plan has no active version');
      }
      versionId = version.id;
    }
    const pricing = (input.pricing ?? {}) as {
      pricing?: unknown;
      overrides?: unknown;
    };
    if (pricing.pricing !== undefined) {
      const errors = validatePricingDocument(pricing.pricing);
      if (errors.length > 0) {
        throw new BadRequestException(
          `Quoted pricing is invalid: ${errors.join('; ')}`,
        );
      }
    }
    if (pricing.overrides !== undefined && !Array.isArray(pricing.overrides)) {
      throw new BadRequestException('Quoted overrides must be an array');
    }
    const validDays = input.validDays ?? 30;
    if (!Number.isInteger(validDays) || validDays < 1 || validDays > 365) {
      throw new BadRequestException('validDays must be an integer between 1 and 365');
    }
    const quote = await this.prisma.quote.create({
      data: {
        tenantId,
        planId: plan.id,
        planVersionId: versionId,
        pricing: pricing as never,
        status: 'DRAFT',
        validUntil: new Date(Date.now() + validDays * 86_400_000),
        note: input.note ?? null,
        createdById: createdById ?? null,
      },
    });
    await this.audit.record({
      actorId: createdById,
      tenantId,
      action: 'billing.quote.created',
      entity: 'Quote',
      entityId: quote.id,
      after: { planId: plan.id, planVersionId: versionId },
    });
    return quote;
  }

  async get(id: string, actor?: BillingActor) {
    if (billingReadsEnabled(this.readDeps())) {
      const quote = await withBillingRead(
        this.readDeps(),
        actor,
        'quoteGet',
        (tx) => getQuoteRow(tx, id),
      );
      if (!quote) throw new NotFoundException('Quote not found');
      return quote;
    }
    const quote = await this.prisma.quote.findUnique({ where: { id } });
    if (!quote) throw new NotFoundException('Quote not found');
    return quote;
  }

  async listForTenant(tenantId: string, actor?: BillingActor) {
    if (billingReadsEnabled(this.readDeps())) {
      return withBillingRead(this.readDeps(), actor, 'quotesForTenant', (tx) =>
        listQuoteRowsForTenant(tx, tenantId),
      );
    }
    return this.prisma.quote.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async listForConsole(status?: string, actor?: BillingActor) {
    if (status && !(QUOTE_STATUSES as readonly string[]).includes(status)) {
      throw new BadRequestException(`Unknown quote status "${status}"`);
    }
    if (billingReadsEnabled(this.readDeps())) {
      return withBillingRead(this.readDeps(), actor, 'quotesForConsole', (tx) =>
        listQuoteRowsForConsole(tx, status),
      );
    }
    return this.prisma.quote.findMany({
      where: status ? { status } : {},
      orderBy: { createdAt: 'desc' },
    });
  }

  /** Send a draft quote to the client (DRAFT → SENT). */
  async send(id: string, actorId?: string) {
    const quote = await this.get(id);
    if (quote.status !== 'DRAFT') {
      throw new ConflictException('Only a draft quote can be sent');
    }
    const sent = await this.prisma.quote.update({
      where: { id },
      data: { status: 'SENT', sentAt: new Date() },
    });
    await this.audit.record({
      actorId,
      tenantId: quote.tenantId,
      action: 'billing.quote.sent',
      entity: 'Quote',
      entityId: id,
    });
    return sent;
  }

  /**
   * Accept a SENT, unexpired quote: the tailored package becomes the
   * tenant's plan. Overrides apply first, then the plan change; the
   * quote is marked ACCEPTED only after both succeed, so a failed
   * change never strands an ACCEPTED quote on the old plan.
   */
  async accept(id: string, actorId?: string) {
    const quote = await this.get(id);
    if (quote.status !== 'SENT') {
      throw new ConflictException('Only a sent quote can be accepted');
    }
    if (quote.validUntil && quote.validUntil <= new Date()) {
      throw new ConflictException('This quote has expired');
    }
    const pricing = (quote.pricing ?? {}) as {
      overrides?: Array<{ key: string; value: number }>;
    };
    for (const override of pricing.overrides ?? []) {
      await this.pricing.setOverride(
        quote.tenantId,
        { key: override.key, value: override.value, note: `Quote ${quote.id}` },
        actorId,
      );
    }
    await this.tenants.changePlan(
      quote.tenantId,
      { planVersionId: quote.planVersionId!, effectiveAt: 'immediate' },
      actorId,
    );
    const accepted = await this.prisma.quote.update({
      where: { id },
      data: { status: 'ACCEPTED', decidedAt: new Date() },
    });
    await this.audit.record({
      actorId,
      tenantId: quote.tenantId,
      action: 'billing.quote.accepted',
      entity: 'Quote',
      entityId: id,
      after: { planVersionId: quote.planVersionId },
    });
    return accepted;
  }

  async decline(id: string, reason: string, actorId?: string) {
    if (!reason?.trim()) {
      throw new BadRequestException('A decline reason is required');
    }
    const quote = await this.get(id);
    if (quote.status !== 'SENT' && quote.status !== 'DRAFT') {
      throw new ConflictException('This quote has already been decided');
    }
    const declined = await this.prisma.quote.update({
      where: { id },
      data: {
        status: 'DECLINED',
        declineReason: reason.trim(),
        decidedAt: new Date(),
      },
    });
    await this.audit.record({
      actorId,
      tenantId: quote.tenantId,
      action: 'billing.quote.declined',
      entity: 'Quote',
      entityId: id,
      after: { reason: reason.trim() },
    });
    return declined;
  }

  /** Expire SENT quotes past validUntil (called by the billing jobs). */
  async expireDue(now = new Date()): Promise<number> {
    const due = await this.prisma.quote.findMany({
      where: { status: 'SENT', validUntil: { lte: now } },
      select: { id: true, tenantId: true },
    });
    for (const quote of due) {
      await this.prisma.quote.update({
        where: { id: quote.id },
        data: { status: 'EXPIRED' },
      });
      await this.audit.record({
        tenantId: quote.tenantId,
        action: 'billing.quote.expired',
        entity: 'Quote',
        entityId: quote.id,
      });
    }
    return due.length;
  }
}
