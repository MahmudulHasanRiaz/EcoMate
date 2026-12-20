import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectPlatformDatabase, PlatformDatabaseService } from '../database';
import { tenantExists, tenantPurchases } from './pricing.drizzle';
import { PricingReads, type PricingActor } from './pricing-reads';
import { AuditService } from '../common/audit.service';
import { TenantRefreshService } from '../common/tenant-refresh.service';
import { BillingService } from '../billing/billing.service';
import { InvoiceService } from '../billing/invoice.service';
type PurchaseType =
  | 'SETUP_FEE'
  | 'LIMIT_INCREASE'
  | 'RATE_TIER'
  | 'FEATURE_UNLOCK';
type PurchaseStatus = 'PENDING' | 'PAID' | 'APPLIED' | 'CANCELLED';

import {
  OneTimeFeeEffect,
  parsePricingDocument,
  validateOneTimeFeeEffect,
} from './pricing-document';
import { CreatePurchaseDto } from './dto/create-purchase.dto';
import { PRICING_MONEY_PURPOSE, applyOneTimePurchaseEffectRow, cancelPurchaseRows, insertPurchaseRow, linkPurchaseInvoiceRow, mintInvoiceRow, pricingMoneyTextFromNumber, purchaseTenantGuard, purchaseWithInvoice, runPricingMoney } from './pricing.money.drizzle';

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
    
    private readonly audit: AuditService,
    private readonly invoices: InvoiceService,
    private readonly billing: BillingService,
    private readonly refresh: TenantRefreshService,
    // P2-D dual-path (pricing.reads; flag OFF = Prisma
    // byte-identical). Optional for direct-construction specs; Nest
    // injects once the coordinator wires the database/flags modules
    // (leads stance). Purchase money writes stay Prisma-pinned.
    
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
  ) {
    this.reads = new PricingReads(platformDb);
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

  async createPurchase(
    tenantId: string,
    dto: CreatePurchaseDto,
    actorId?: string,
    actor?: PricingActor,
  ) {
    // pricing.money P8-C: whole-op one tx — purchase + ONE_TIME
    // invoice mint (open-credit/settle) + link + effect claim/
    // apply. Prisma ran three steps and left a visible
    // PENDING-no-invoice purchase on mint failure; here the
    // whole op rolls back (atomicity gain, Boss call at flip).
    // One D1 audit row (tenant.purchase.create, Prisma after
    // shape); the separate billing.invoice.create audit row is
    // not duplicated. COORDINATOR: pricing.controller must
    // thread the operator (user with role) as `actor`.
    const result = await runPricingMoney(
      { platformDb: this.platformDb,  },
      PRICING_MONEY_PURPOSE,
      actor,
      ({ purchase, invoice, purchaseApplied, feeKey, label, amount, type }) => ({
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
          purchaseApplied: purchaseApplied
            ? { id: purchaseApplied.id, type: purchaseApplied.type }
            : null,
        },
      }),
      async (tx) => {
        const tenant = await purchaseTenantGuard(tx, tenantId);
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
            tenant.planVersionPricing,
          );
          const fee = pricing.oneTimeFees?.find(
            (item) => item.key === dto.feeKey,
          );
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
          throw new BadRequestException(
            `Unknown fee effect "${effect.type}"`,
          );
        }
        const now = new Date();
        const amountText = pricingMoneyTextFromNumber(amount);
        const purchase = await insertPurchaseRow(tx, {
          tenantId,
          subscriptionId: tenant.subscriptionId,
          type,
          feeKey,
          label,
          amountText,
          effect,
          createdBy: actorId ?? null,
          now,
        });
        const invoice = await mintInvoiceRow(tx, {
          tenantId,
          subscriptionId: tenant.subscriptionId,
          lines: [
            {
              description: `One-time purchase — ${label}`,
              quantity: 1,
              unitPriceText: amountText,
            },
          ],
          kind: 'ONE_TIME',
          metadata: {
            purchaseId: purchase.id,
            feeKey,
            effectType: effect.type,
          },
          notes: `One-time purchase ${label} (${feeKey})`,
          now,
        });
        const linkedRow = await linkPurchaseInvoiceRow(
          tx,
          purchase.id,
          invoice.id,
          now,
        );
        let purchaseApplied: {
          id: string;
          type: string;
          skippedLimits: string[];
        } | null = null;
        if (invoice.status === 'PAID') {
          purchaseApplied = await applyOneTimePurchaseEffectRow(
            tx,
            invoice.id,
            new Date(),
          );
          if (purchaseApplied) {
            linkedRow.status = 'APPLIED';
          }
        }
        const linked = {
          ...linkedRow,
          invoice: {
            id: invoice.id,
            number: invoice.number,
            status: invoice.status,
            total: invoice.total,
            currency: invoice.currency,
          },
        };
        return {
          purchase,
          invoice,
          linked,
          purchaseApplied,
          feeKey,
          label,
          amount,
          type,
          slug: tenant.slug,
        };
      },
    );
    for (const key of result.purchaseApplied?.skippedLimits ?? []) {
      this.logger.warn(
        `Purchase ${result.purchase.id}: limit "${key}" is unlimited on the plan; skipping the increase`,
      );
    }
    if (result.purchaseApplied && result.slug) {
      const pushed = await this.refresh.pushRefresh(result.slug);
      if (!pushed.ok) {
        this.logger.warn(
          `Entitlement refresh push failed for ${result.slug}: ${pushed.error}`,
        );
      }
    }
    return result.linked;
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
    // in one tx, audit in-tx.
    return runPricingMoney(
      { platformDb: this.platformDb,  },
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
}
