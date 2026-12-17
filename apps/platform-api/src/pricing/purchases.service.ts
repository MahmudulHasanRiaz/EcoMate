import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
} from '../database';
import { tenantExists, tenantPurchases } from './pricing.drizzle';
import { PricingReads, type PricingActor } from './pricing-reads';
import { AuditService } from '../common/audit.service';
import { TenantRefreshService } from '../common/tenant-refresh.service';
import { BillingService } from '../billing/billing.service';
import { InvoiceService } from '../billing/invoice.service';
import { PurchaseStatus, PurchaseType } from '../generated/prisma/client';
import { PlatformPrismaService } from '../prisma/prisma.service';
import {
  OneTimeFeeEffect,
  parsePricingDocument,
  validateOneTimeFeeEffect,
} from './pricing-document';
import { CreatePurchaseDto } from './dto/create-purchase.dto';
import {
  PRICING_MONEY_CLOSURE,
  PRICING_MONEY_PURPOSE,
  cancelPurchaseRows,
  pricingMoneyEnabled,
  purchaseWithInvoice,
  runPricingMoney,
} from './pricing.money.drizzle';

const EFFECT_TO_PURCHASE_TYPE: Record<string, PurchaseType> = {
  setup: 'SETUP_FEE',
  limit_increase: 'LIMIT_INCREASE',
  rate_tier: 'RATE_TIER',
  feature_unlock: 'FEATURE_UNLOCK',
};

/**
 * One-time purchases (design §6). A purchase is a fee from the tenant's
 * version oneTimeFees[] (or a custom one-off) + a ONE_TIME invoice. The
 * effect is applied when the invoice becomes PAID: by
 * BillingService.approveProof for proof payments, and HERE when open
 * credit settles the invoice at creation (it is already PAID, so no
 * proof will ever arrive — leaving the effect unapplied would strand
 * the purchase PENDING forever). Paying a one-time invoice does not
 * extend the subscription and does not clear PAST_DUE.
 */
@Injectable()
export class PurchasesService {
  private readonly logger = new Logger(PurchasesService.name);

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
    private readonly invoices: InvoiceService,
    private readonly billing: BillingService,
    private readonly refresh: TenantRefreshService,
    // P2-D dual-path (pricing.reads; flag OFF = Prisma
    // byte-identical). Optional for direct-construction specs; Nest
    // injects once the coordinator wires the database/flags modules
    // (leads stance). Purchase money writes stay Prisma-pinned.
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {
    this.reads = new PricingReads(platformDb, closureFlags);
  }

  private moneyEnabled(): boolean {
    return pricingMoneyEnabled(
      { platformDb: this.platformDb, closureFlags: this.closureFlags },
      PRICING_MONEY_CLOSURE,
    );
  }

  private readonly reads: PricingReads;

  async listPurchases(
    tenantId: string,
    status?: string,
    actor?: PricingActor,
  ) {
    // Status validation stays after the tenant check (original
    // error order: unknown tenant 404s before unknown status 400s).
    const parseStatus = (): PurchaseStatus | undefined => {
      if (!status) return undefined;
      const upper = status.toUpperCase();
      if (!['PENDING', 'PAID', 'APPLIED', 'CANCELLED'].includes(upper)) {
        throw new BadRequestException('Unknown purchase status');
      }
      return upper as PurchaseStatus;
    };
    if (this.reads.enabled()) {
      const { tenant, rows } = await this.reads.read(actor, async (tx) => {
        const tenant = await tenantExists(tx, tenantId);
        const rows = tenant
          ? await tenantPurchases(tx, tenantId, parseStatus())
          : [];
        return { tenant, rows };
      });
      if (!tenant) throw new NotFoundException('Tenant not found');
      return rows;
    }
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');
    const upperStatus = parseStatus();
    const where: { tenantId: string; status?: PurchaseStatus } = {
      tenantId,
      ...(upperStatus ? { status: upperStatus } : {}),
    };
    return this.prisma.tenantPurchase.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        invoice: {
          select: {
            id: true,
            number: true,
            status: true,
            total: true,
            currency: true,
          },
        },
      },
    });
  }

  async createPurchase(
    tenantId: string,
    dto: CreatePurchaseDto,
    actorId?: string,
  ) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        slug: true,
        subscription: {
          select: {
            id: true,
            planVersion: { select: { id: true, pricing: true } },
          },
        },
      },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');

    const hasFeeKey = !!dto.feeKey;
    const hasCustom = !!dto.custom;
    if (hasFeeKey === hasCustom) {
      throw new BadRequestException(
        'Provide exactly one of feeKey or custom',
      );
    }

    let feeKey: string;
    let label: string;
    let amount: number;
    let effect: OneTimeFeeEffect;

    if (hasFeeKey) {
      const pricing = parsePricingDocument(
        tenant.subscription?.planVersion?.pricing,
      );
      const fee = pricing.oneTimeFees?.find((item) => item.key === dto.feeKey);
      if (!fee) {
        throw new BadRequestException(
          `No one-time fee "${dto.feeKey}" on the tenant's plan version`,
        );
      }
      feeKey = fee.key;
      label = fee.label;
      amount = fee.amount;
      effect = fee.effect;
    } else {
      const custom = dto.custom!;
      const errors = validateOneTimeFeeEffect(custom.effect);
      if (errors.length > 0) {
        throw new BadRequestException(errors.join('; '));
      }
      feeKey = `custom-${Date.now().toString(36)}`;
      label = custom.label.trim();
      amount = custom.amount;
      effect = custom.effect as OneTimeFeeEffect;
    }

    const type = EFFECT_TO_PURCHASE_TYPE[effect.type];
    if (!type) {
      throw new BadRequestException(`Unknown fee effect "${effect.type}"`);
    }
    const purchaseType: PurchaseType = type;

    // Purchase first, then the invoice, then link them: if invoice
    // creation fails the PENDING purchase (no invoice) is visible to the
    // operator and cancellable, instead of an orphan invoice.
    const purchase = await this.prisma.tenantPurchase.create({
      data: {
        tenantId,
        subscriptionId: tenant.subscription?.id ?? null,
        type: purchaseType,
        feeKey,
        label,
        amount,
        effect: effect as any,
        status: 'PENDING',
        createdBy: actorId ?? null,
      },
    });

    const invoice = await this.invoices.createInvoice(
      {
        tenantId,
        subscriptionId: tenant.subscription?.id ?? undefined,
        lines: [
          {
            description: `One-time purchase — ${label}`,
            quantity: 1,
            unitPrice: amount,
          },
        ],
        kind: 'ONE_TIME',
        metadata: {
          purchaseId: purchase.id,
          feeKey,
          effectType: effect.type,
        },
        notes: `One-time purchase ${label} (${feeKey})`,
      },
      actorId,
    );

    // Link + (when open credit already settled the invoice PAID at
    // creation) apply the effect in ONE transaction. The effect claim
    // is status-guarded in BillingService, so this is idempotent even
    // if a later proof/credit path calls it again.
    const { linked, purchaseApplied } = await this.prisma.$transaction(
      async (tx) => {
        const linked = await tx.tenantPurchase.update({
          where: { id: purchase.id },
          data: { invoiceId: invoice.id },
          include: {
            invoice: {
              select: {
                id: true,
                number: true,
                status: true,
                total: true,
                currency: true,
              },
            },
          },
        });
        let purchaseApplied: { id: string; type: string } | null = null;
        if ((invoice as { status?: string }).status === 'PAID') {
          purchaseApplied = await this.billing.applyOneTimePurchaseEffect(
            tx,
            invoice.id,
            new Date(),
          );
          if (purchaseApplied) {
            // The claim flipped the row to APPLIED after `linked` was
            // read; reflect that instead of returning a stale PENDING.
            (linked as { status: string }).status = 'APPLIED';
          }
        }
        return { linked, purchaseApplied };
      },
    );

    await this.audit.record({
      actorId,
      tenantId,
      action: 'tenant.purchase.create',
      entity: 'TenantPurchase',
      entityId: purchase.id,
      after: {
        feeKey,
        label,
        amount,
        type,
        invoiceId: invoice.id,
        purchaseApplied,
      },
    });
    if (purchaseApplied && tenant.slug) {
      const pushed = await this.refresh.pushRefresh(tenant.slug);
      if (!pushed.ok) {
        this.logger.warn(
          `Entitlement refresh push failed for ${tenant.slug}: ${pushed.error}`,
        );
      }
    }
    return linked;
  }

  /**
   * Cancel a PENDING purchase: void its OPEN invoice, mark CANCELLED. A
   * PAID/APPLIED purchase is never auto-reversed — reversing a limit
   * increase or rate tier is a manual operator action (delete the
   * override row, audited).
   */
  async cancelPurchase(
    tenantId: string,
    purchaseId: string,
    actorId?: string,
    actor?: PricingActor,
  ) {
    // pricing.money: conditional invoice-void + purchase-cancel
    // in one tx, audit in-tx. Create stays Prisma-pinned
    // (invoice + credit settle + effect claim across services).
    if (this.moneyEnabled()) {
      return runPricingMoney(
        { platformDb: this.platformDb, closureFlags: this.closureFlags },
        PRICING_MONEY_PURPOSE,
        actor,
        ({ before }) => ({
          tenantId,
          action: 'tenant.purchase.cancel',
          entity: 'TenantPurchase',
          entityId: purchaseId,
          before: { status: before.status, invoiceId: before.invoiceId },
          after: { status: 'CANCELLED' },
        }),
        async (tx) => {
          const found = await purchaseWithInvoice(tx, purchaseId);
          if (!found || found.purchase.tenantId !== tenantId) {
            throw new NotFoundException('Purchase not found');
          }
          const { purchase, invoice } = found;
          if (purchase.status !== 'PENDING') {
            throw new ConflictException(
              `Only a PENDING purchase can be cancelled (this one is ${purchase.status})`,
            );
          }
          if (invoice && invoice.status !== 'OPEN') {
            throw new ConflictException(
              `The purchase invoice is ${invoice.status} and cannot be voided`,
            );
          }
          const cancelled = await cancelPurchaseRows(
            tx,
            purchaseId,
            purchase.invoiceId,
            new Date(),
          );
          if (!cancelled) {
            throw new ConflictException(
              'Only a PENDING purchase with an OPEN invoice can be cancelled',
            );
          }
          return { before: purchase, cancelled };
        },
      ).then(({ cancelled }) => cancelled);
    }
    const purchase = await this.prisma.tenantPurchase.findUnique({
      where: { id: purchaseId },
      include: {
        invoice: { select: { id: true, status: true, number: true } },
      },
    });
    if (!purchase || purchase.tenantId !== tenantId) {
      throw new NotFoundException('Purchase not found');
    }
    if (purchase.status !== 'PENDING') {
      throw new ConflictException(
        `Only a PENDING purchase can be cancelled (this one is ${purchase.status})`,
      );
    }
    if (purchase.invoice && purchase.invoice.status !== 'OPEN') {
      throw new ConflictException(
        `The purchase invoice is ${purchase.invoice.status} and cannot be voided`,
      );
    }

    const result = await this.prisma.$transaction(async (tx) => {
      if (purchase.invoiceId) {
        await tx.invoice.update({
          where: { id: purchase.invoiceId },
          data: { status: 'VOID' },
        });
      }
      return tx.tenantPurchase.update({
        where: { id: purchase.id },
        data: { status: 'CANCELLED' },
      });
    });

    await this.audit.record({
      actorId,
      tenantId,
      action: 'tenant.purchase.cancel',
      entity: 'TenantPurchase',
      entityId: purchase.id,
      before: { status: 'PENDING', invoiceId: purchase.invoiceId },
      after: { status: 'CANCELLED' },
    });
    return result;
  }
}
