import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service';

import { TenantsService } from '../tenants/tenants.service';
import { PricingService } from '../pricing/pricing.service';

import { InjectPlatformDatabase, PlatformDatabaseService } from '../database';
import { getQuote as getQuoteRow, listQuotesForConsole as listQuoteRowsForConsole, listQuotesForTenant as listQuoteRowsForTenant, withBillingRead, type BillingActor, type BillingReadDeps } from './billing.drizzle';
import { QuoteNotExpirableError, createQuoteRow, declineQuoteRow, expireQuoteRow, listDueQuoteIds, runBillingWrite, sendQuoteRow } from './billing.writes.drizzle';
import {
  mintSystemContext,
  type PlatformPurpose,
} from '../database';
import { TenantRefreshService } from '../common/tenant-refresh.service';
import { acceptQuoteRow, runBillingMoney } from './billing.money.drizzle';
import { resolveChangePlanRow } from './change-plan-row';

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
    
    private readonly audit: AuditService,
    private readonly tenants: TenantsService,
    private readonly pricing: PricingService,
    // billing.reads dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs / unwired modules.
    
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
    // Post-commit entitlement refresh for the billing.money
    // accept path (global module; optional for direct specs).
    @Optional() private readonly refresh?: TenantRefreshService,
  ) {}

  private readDeps(): BillingReadDeps {
    return { platformDb: this.platformDb,  };
  }

  async create(
    tenantId: string,
    input: CreateQuoteInput,
    createdById?: string,
    actor?: BillingActor,
  ) {
    return runBillingWrite(
      this.readDeps(),
      { actor },
      (quote) => ({
        tenantId,
        action: 'billing.quote.created',
        entity: 'Quote',
        entityId: quote.id,
        after: { planId: quote.planId, planVersionId: quote.planVersionId },
      }),
      (tx) => createQuoteRow(tx, tenantId, input, createdById),
    );
  }

  async get(id: string, actor?: BillingActor) {
    const quote = await withBillingRead(
      this.readDeps(),
      actor,
      'quoteGet',
      (tx) => getQuoteRow(tx, id),
    );
    if (!quote) throw new NotFoundException('Quote not found');
    return quote;
  }

  async listForTenant(tenantId: string, actor?: BillingActor) {
    return withBillingRead(this.readDeps(), actor, 'quotesForTenant', (tx) =>
      listQuoteRowsForTenant(tx, tenantId),
    );
  }

  async listForConsole(status?: string, actor?: BillingActor) {
    if (status && !(QUOTE_STATUSES as readonly string[]).includes(status)) {
      throw new BadRequestException(`Unknown quote status "${status}"`);
    }
    return withBillingRead(this.readDeps(), actor, 'quotesForConsole', (tx) =>
      listQuoteRowsForConsole(tx, status),
    );
  }

  /** Send a draft quote to the client (DRAFT → SENT). */
  async send(id: string, actorId?: string, actor?: BillingActor) {
    return runBillingWrite(
      this.readDeps(),
      { actor },
      (sent) => ({
        tenantId: sent.tenantId,
        action: 'billing.quote.sent',
        entity: 'Quote',
        entityId: id,
      }),
      (tx) => sendQuoteRow(tx, id),
    );
  }

  /**
   * Accept a SENT, unexpired quote: the tailored package becomes the
   * tenant's plan. Overrides apply first, then the plan change; the
   * quote is marked ACCEPTED only after both succeed, so a failed
   * change never strands an ACCEPTED quote on the old plan.
   */
  async accept(id: string, actorId?: string, actor?: BillingActor) {
    // billing.money (P9-C): WHOLE accept on one tx — quote guard
    // FOR UPDATE + pricing overrides (pricing.writes tx forms) +
    // changePlanRow(tx) + ACCEPTED mark, D1 audit in-tx. Flag ON
    // without the tenants changePlanRow leg fails closed pre-tx
    // (resolveChangePlanRow) — never split around Prisma
    // changePlan/setOverride. Refresh push (once, vs Prisma's
    // per-override pushes) + changePlanRow afterCommit run after
    // COMMIT. Flag OFF = Prisma path below unchanged.
    const provider = resolveChangePlanRow(this.tenants);
    const effectiveActorId = actorId ?? actor?.id;
    let prepared: unknown;
    if (provider.prepareChangePlanRow) {
      // External prepare leg pre-tx; read-only pre-read feeds
      // it, the tx re-guards FOR UPDATE.
      const pre: any = await withBillingRead(this.readDeps(), actor, 'acceptQuotePre', (tx) => getQuoteRow(tx, id));
      if (!pre) throw new NotFoundException('Quote not found');
      if (pre.status !== 'SENT') {
        throw new ConflictException('Only a sent quote can be accepted');
      }
      if (pre.validUntil && pre.validUntil <= new Date()) {
        throw new ConflictException('This quote has expired');
      }
      prepared = await provider.prepareChangePlanRow(
        pre.tenantId,
        { planVersionId: pre.planVersionId!, effectiveAt: 'immediate' },
        effectiveActorId,
      );
    }
    const result = await runBillingMoney(
      this.readDeps(),
      { actor },
      (accepted) => ({
        tenantId: accepted.tenantId,
        action: 'billing.quote.accepted',
        entity: 'Quote',
        entityId: id,
        after: { planVersionId: accepted.planVersionId },
      }),
      (tx) =>
        acceptQuoteRow(
          tx,
          id,
          effectiveActorId,
          provider.changePlanRow,
          prepared,
        ),
    );
    await result.afterCommit?.();
    if (result.slug && this.refresh) {
      await this.refresh.pushRefresh(result.slug);
    }
    return result.quote;
  }

  async decline(
    id: string,
    reason: string,
    actorId?: string,
    actor?: BillingActor,
  ) {
    if (!reason?.trim()) {
      throw new BadRequestException('A decline reason is required');
    }
    return runBillingWrite(
      this.readDeps(),
      { actor },
      (declined) => ({
        tenantId: declined.tenantId,
        action: 'billing.quote.declined',
        entity: 'Quote',
        entityId: id,
        after: { reason: reason.trim() },
      }),
      (tx) => declineQuoteRow(tx, id, reason),
    );
  }

  /** Expire SENT quotes past validUntil (called by the billing jobs). */
  async expireDue(now = new Date()): Promise<number> {
    const due = await this.platformDb!.withPlatform(
      mintSystemContext({
        job: 'billing.quote-expire-list',
        purpose: 'billing.read' as PlatformPurpose,
        operationClass: 'read',
      }),
      (tx) => listDueQuoteIds(tx, now),
    );
    let expired = 0;
    for (const quote of due) {
      try {
        await runBillingWrite(
          this.readDeps(),
          { systemJob: 'billing.quote-expire' },
          {
            tenantId: quote.tenantId,
            action: 'billing.quote.expired',
            entity: 'Quote',
            entityId: quote.id,
          },
          (tx) => expireQuoteRow(tx, quote.id, now),
        );
        expired += 1;
      } catch (err) {
        if (!(err instanceof QuoteNotExpirableError)) throw err;
      }
    }
    return expired;
  }
}
