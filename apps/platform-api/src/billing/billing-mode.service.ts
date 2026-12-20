import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { AuditService } from '../common/audit.service';

import { isMeterKey } from '../pricing/pricing-document';
import { InjectPlatformDatabase, PLATFORM_PURPOSE_SYSTEM_JOBS, PlatformDatabaseService } from '../database';
import { hasActivePostpaidGrant, listPostpaidGrants, registryBillingRows, trustedStatusRows, withBillingRead, type BillingActor, type BillingReadDeps } from './billing.drizzle';
import { disableTrustedWholeOpRow, grantPostpaidWholeOpRow, revokePostpaidWholeOpRow, runBillingWrite } from './billing.writes.drizzle';
import { NoDepositApplyError, TrustedNotEnabledError, applyPaidDepositWholeOpRow, applyUnappliedPaidDepositsRow, enableTrustedWholeOpRow, monthEndTopUpWholeOpRow, runBillingMoney, type ApplyPaidDepositWholeOpResult, type BillingMoneyIdentity, type MissingGrantApply } from './billing.money.drizzle';
import { InvoiceService } from './invoice.service';
import { round2 } from './trusted-postpaid';

export interface TrustedPostpaidStatus {
  /** True only with an ACTIVE '*' grant — console-enabled, never self-service. */
  enabled: boolean;
  /** Deposit actually paid and currently held. */
  depositHeld: number;
  /** Highest monthly bill so far (seeded by the initial deposit). */
  peakMonthly: number;
  /** Deposit that must be held: the peak. */
  requiredDeposit: number;
  /** Deposit invoiced on OPEN invoices, not yet paid/applied. */
  unpaidDepositDue: number;
  currency: 'BDT';
  reason: string | null;
  grantedAt: Date | null;
}

/** Per-tenant billing state the tenant registry publishes. */
export interface RegistryBillingState {
  /** ACTIVE postpaid grant for the requested meter (or '*'). */
  postpaid: boolean;
  trusted: TrustedPostpaidStatus;
}

/**
 * Prepaid/postpaid billing mode (amendment §3.0, 2C).
 *
 * ALL pricing is PREPAID by default — the customer pays first and uses
 * against paid quota; when quota ends, they pay again to use more.
 * Postpaid (use first, invoice later) is a SPECIAL EXCEPTION, granted
 * per-tenant/per-metric by an operator for specific clients only.
 *
 * A PostpaidGrant row is the only thing that makes a meter postpaid:
 * no row — or a revoked row — means prepaid. The grant is the single
 * read path for every postpaid decision (mid-cycle invoices, the
 * recovery ladder, the ceiling check); nothing else in the codebase
 * may decide "postpaid" on its own.
 */
@Injectable()
export class BillingModeService {
  private readonly logger = new Logger(BillingModeService.name);

  constructor(
    
    private readonly audit: AuditService,
    // Same module, acyclic: InvoiceService depends only on prisma /
    // audit / settings. @Optional so older specs constructing this
    // service with (prisma, audit) keep working; BillingModule
    // always provides it in the app.
    @Optional() private readonly invoices?: InvoiceService,
    // billing.reads dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs / unwired modules.
    
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
  ) {}

  private readDeps(): BillingReadDeps {
    return { platformDb: this.platformDb,  };
  }

  /**
   * Packet44-E: standalone (no caller tx) dual-path gate, same
   * registration guard as InvoiceService.moneyIdentity — operator
   * actor, or a system job already registered for billing.money
   * (unregistered jobs keep Prisma, never a mint throw).
   */
  private moneyIdentity(
    identity?: BillingMoneyIdentity,
  ): BillingMoneyIdentity {
    if (!identity) return { systemJob: 'billing-paid-effects' };
    if ('systemJob' in identity) {
      const jobs = PLATFORM_PURPOSE_SYSTEM_JOBS[
        'billing.money'
      ] as readonly string[];
      return jobs.includes(identity.systemJob)
        ? identity
        : { systemJob: 'billing-paid-effects' };
    }
    return identity.actor?.id && identity.actor?.role
      ? identity
      : { systemJob: 'billing-paid-effects' };
  }

  /** True when the tenant has an ACTIVE (unrevoked) postpaid grant for the meter (or '*'). */
  async isPostpaid(
    tenantId: string,
    metric: string,
    actor?: BillingActor,
  ): Promise<boolean> {
    return withBillingRead(this.readDeps(), actor, 'isPostpaid', (tx) =>
      hasActivePostpaidGrant(tx, tenantId, metric),
    );
  }

  async listGrants(tenantId?: string, actor?: BillingActor) {
    return withBillingRead(this.readDeps(), actor, 'listGrants', (tx) =>
      listPostpaidGrants(tx, tenantId),
    );
  }

  /**
   * Grant a postpaid exception for one tenant + one meter. A revoked
   * grant for the same pair is reactivated (not duplicated — the
   * [tenantId, metric] pair is unique). An already-active grant is a
   * 409: granting twice must never create a second live exception.
   */
  async grant(
    tenantId: string,
    metric: string,
    grantedById?: string,
    reason?: string,
    actor?: BillingActor,
  ) {
    if (metric !== '*' && !isMeterKey(metric)) {
      throw new BadRequestException(
        `Unknown meter "${metric}" — grant a known meter key or "*"`,
      );
    }
    const { grant } = await runBillingWrite(
      this.readDeps(),
      { actor },
      (result) => ({
        tenantId,
        action: 'billing.postpaid.granted',
        entity: 'PostpaidGrant',
        entityId: result.grant.id,
        before: {
          metric,
          active: false,
          reactivated: result.reactivated,
          depositHeldAmount: result.depositHeldText,
          peakMonthlyAmount: result.peakMonthlyText,
        },
        after: {
          metric,
          reason: reason ?? null,
          active: true,
          reactivated: result.reactivated,
          depositHeldAmount: result.depositHeldText,
          peakMonthlyAmount: result.peakMonthlyText,
        },
      }),
      (tx) =>
        grantPostpaidWholeOpRow(tx, tenantId, metric, grantedById, reason),
    );
    return grant;
  }

  /** Revoke a postpaid grant — the meter returns to prepaid at once. */
  async revoke(
    tenantId: string,
    metric: string,
    revokedById?: string,
    actor?: BillingActor,
  ) {
    const { grant } = await runBillingWrite(
      this.readDeps(),
      { actor },
      (result) => ({
        tenantId,
        action: 'billing.postpaid.revoked',
        entity: 'PostpaidGrant',
        entityId: result.grant.id,
        before: {
          metric,
          active: true,
          depositHeldAmount: result.depositHeldText,
          peakMonthlyAmount: result.peakMonthlyText,
        },
        after: {
          metric,
          active: false,
          depositHeldAmount: result.depositHeldText,
          peakMonthlyAmount: result.peakMonthlyText,
        },
      }),
      (tx) => revokePostpaidWholeOpRow(tx, tenantId, metric, revokedById),
    );
    return grant;
  }

  // --- Trusted-tenant postpaid + security deposit (Boss 2026-12-16) ---
  //
  // Trusted = an ACTIVE '*' grant, enabled by the console only; the
  // tenant can never self-enable. The tenant pays month-end usage,
  // and a security deposit is held at all times equal to the highest
  // monthly bill so far (see trusted-postpaid.ts for the worked
  // example). Deposit money is held, not revenue: never taxed,
  // refundable on closure after all dues are settled.


  

  async getTrustedStatus(
    tenantId: string,
    actor?: BillingActor,
  ): Promise<TrustedPostpaidStatus> {
    const { grant, openMetadata } = await withBillingRead(
      this.readDeps(),
      actor,
      'getTrustedStatus',
      (tx) => trustedStatusRows(tx, tenantId),
    );
    const peakMonthly = round2(Number(grant?.peakMonthlyAmount ?? 0));
    return {
      enabled: !!grant && !grant.revokedAt,
      depositHeld: round2(Number(grant?.depositHeldAmount ?? 0)),
      peakMonthly,
      requiredDeposit: peakMonthly,
      // Same arithmetic as unpaidDepositDue, on the rows fetched
      // in the read tx above.
      unpaidDepositDue: grant
        ? round2(
            openMetadata.reduce((sum: number, metadata: unknown) => {
              const meta = (metadata ?? {}) as Record<string, unknown>;
              if (meta.trustedDepositAppliedAt) return sum;
              return (
                sum + Math.max(0, Number(meta.trustedDepositAmount) || 0)
              );
            }, 0),
          )
        : 0,
      currency: 'BDT',
      reason: grant?.reason ?? null,
      grantedAt: grant?.createdAt ?? null,
    };
  }

  /**
   * Batched registry billing state (audit P1 N+1, 2026-12-20): the
   * tenant registry polls every 60 s and used to call isPostpaid +
   * getTrustedStatus per tenant (2-3 queries x N tenants). This is
   * a constant 2 queries total (grants for all tenants, then OPEN
   * trusted-deposit invoices for tenants holding a '*' grant; 1
   * query when none do, 0 for an empty tenant list) with identical
   * per-tenant semantics: postpaid = ACTIVE grant for the meter or
   * '*'; trusted = the '*' grant status exactly as getTrustedStatus.
   */
  async registryBillingState(
    tenantIds: string[],
    metric: string,
  ): Promise<Map<string, RegistryBillingState>> {
    const ids = [...new Set(tenantIds)];
    if (ids.length === 0) return new Map();
    const { grants, openInvoices } = await withBillingRead(
      this.readDeps(),
      undefined,
      'registryBillingState',
      (tx) => registryBillingRows(tx, ids, metric),
    );
    return this.buildRegistryBillingState(ids, metric, grants, openInvoices);
  }

  private buildRegistryBillingState(
    ids: string[],
    metric: string,
    grants: any[],
    openInvoices: Array<{ tenantId: string; metadata: unknown }>,
  ): Map<string, RegistryBillingState> {
    const unpaidByTenant = new Map<string, number>();
    for (const row of openInvoices) {
      const meta = (row.metadata ?? {}) as Record<string, unknown>;
      if (meta.trustedDepositAppliedAt) continue;
      unpaidByTenant.set(
        row.tenantId,
        (unpaidByTenant.get(row.tenantId) ?? 0) +
          Math.max(0, Number(meta.trustedDepositAmount) || 0),
      );
    }
    const result = new Map<string, RegistryBillingState>();
    for (const tenantId of ids) {
      const own = grants.filter((g) => g.tenantId === tenantId);
      const star = own.find((g) => g.metric === '*') ?? null;
      const peakMonthly = round2(Number(star?.peakMonthlyAmount ?? 0));
      result.set(tenantId, {
        postpaid: own.some(
          (g) => !g.revokedAt && (g.metric === metric || g.metric === '*'),
        ),
        trusted: {
          enabled: !!star && !star.revokedAt,
          depositHeld: round2(Number(star?.depositHeldAmount ?? 0)),
          peakMonthly,
          requiredDeposit: peakMonthly,
          unpaidDepositDue: star
            ? round2(unpaidByTenant.get(tenantId) ?? 0)
            : 0,
          currency: 'BDT',
          reason: star?.reason ?? null,
          grantedAt: star?.createdAt ?? null,
        },
      });
    }
    return result;
  }

  /**
   * Console-enable trusted postpaid with an initial estimated
   * deposit. Creates/reactivates the '*' grant, seeds the peak with
   * the estimate, and invoices whatever part of the estimate is not
   * already held or already invoiced-unpaid as a MANUAL, untaxed
   * deposit invoice (no subscription — paying it must not extend
   * anything). Re-enabling an already-trusted tenant with a higher
   * estimate simply invoices the difference; the same estimate
   * again invoices nothing.
   */
  async enableTrusted(
    tenantId: string,
    initialDeposit: number,
    actorId?: string,
    reason?: string,
    actor?: BillingActor,
  ) {
    if (!Number.isFinite(initialDeposit) || initialDeposit < 0) {
      throw new BadRequestException(
        'Initial deposit must be a number of 0 or more',
      );
    }
    // Packet65-E whole-op: grant FOR UPDATE narrowed cols (no
    // grantedById/reason/revokedById pre-read; COALESCE
    // fallbacks in the UPDATE), exact initialDeposit/
    // depositDue texts shared by grant/invoice rows and the
    // D1 audit in one tx (fail-closed). Prisma leg below
    // unchanged.
    const result = await runBillingMoney(
      this.readDeps(),
      { actor },
      (result) => ({
        tenantId,
        action: 'billing.trusted_postpaid.enabled',
        entity: 'PostpaidGrant',
        entityId: result.grantId,
        after: {
          initialDeposit: result.initialDepositText,
          depositDue: result.depositDueText,
          invoiceId: result.invoice?.id ?? null,
          reason: reason ?? null,
        },
      }),
      (tx) =>
        enableTrustedWholeOpRow(tx, {
          tenantId,
          initialDeposit,
          actorId,
          reason,
        }),
    );
    this.logMissingGrantApplies(result.missingGrantApplies);
    return {
      status: result.status,
      depositDue: result.depositDue,
      invoice: result.invoice,
    };
  }

  /**
   * Disable trusted postpaid: the '*' grant is revoked (every meter
   * returns to prepaid at once). The held deposit and peak stay
   * recorded on the row — disabling never silently releases held
   * money; refund/settlement is a separate operator action.
   */
  async disableTrusted(
    tenantId: string,
    actorId?: string,
    actor?: BillingActor,
  ) {
    const result = await runBillingWrite(
      this.readDeps(),
      { actor },
      (r) => ({
        tenantId,
        action: 'billing.trusted_postpaid.disabled',
        entity: 'PostpaidGrant',
        entityId: r.grant.id,
        after: {
          depositHeld: Number(r.depositHeldText),
          peakMonthly: Number(r.peakMonthlyText),
        },
      }),
      (tx) => disableTrustedWholeOpRow(tx, tenantId, actorId),
    );
    return result.status;
  }

  /** SQL-path parity for applyPaidDeposit's no-grant error log. */
  private logMissingGrantApplies(missing: MissingGrantApply[]): void {
    for (const item of missing) {
      this.logger.error(
        `Trusted deposit ${Number(item.amountText)} on invoice ${item.invoiceId} has no '*' grant for tenant ${item.tenantId} — flagged applied without a held increment`,
      );
    }
  }

  /**
   * Move a PAID invoice's deposit amount into `depositHeldAmount`,
   * exactly once. Idempotent via the invoice metadata flag
   * `trustedDepositAppliedAt`: a second call (proof re-approval,
   * job retry, sweep) is a no-op. Runs in the caller's transaction
   * so the flag and the held increment commit or roll back together
   * with the payment that caused them.
   */
  async applyPaidDeposit(
    tx: any | null,
    invoiceId: string,
    identity?: BillingMoneyIdentity,
  ): Promise<{ applied: number }> {
    // Packet44-E standalone whole-op (tx=null): billing.money
    // dual-path when identity threaded + flag ON (gated audit,
    // no-apply sentinel = no audit row); flag OFF / no identity
    // = Prisma $transaction, audit post-commit only when a
    // deposit was actually applied. The standalone audit row is
    // new on BOTH paths alike (jobs' inline SQL leg already
    // audited; its Prisma leg did not). Caller-tx legs (tx
    // non-null, e.g. approveProof/enableTrusted) keep the Prisma
    // primitive byte-identical — never split across pools;
    // converted SQL callers compose applyPaidDepositRow.
    if (!tx) {
      const money = this.moneyIdentity(identity);
      try {
        const result = await runBillingMoney(
          this.readDeps(),
          money,
          (r: ApplyPaidDepositWholeOpResult) => ({
            action: 'billing.trusted_postpaid.deposit_applied',
            entity: 'Invoice',
            entityId: invoiceId,
            tenantId: r.tenantId ?? undefined,
            after: { applied: r.applied },
          }),
          (sqlTx) => applyPaidDepositWholeOpRow(sqlTx, invoiceId),
        );
        this.logMissingGrantApplies(result.missingGrantApplies);
        return { applied: result.applied };
      } catch (err) {
        if (err instanceof NoDepositApplyError) return { applied: 0 };
        throw err;
      }
    }
    throw new Error('caller-tx Prisma primitive removed; compose applyPaidDepositRow');
  }

  /**
   * Self-healing sweep: apply every PAID-but-unapplied deposit
   * invoice for the tenant. The normal path applies in the payment
   * transaction; this covers an interrupted apply so held money is
   * never invoiced twice.
   */
  async applyUnappliedPaidDeposits(tenantId: string): Promise<number> {
    // billing.money standalone sweep (P9-D): one tx, SYSTEM
    // identity, gated audit (nothing applied = no audit, return 0).
    // Flag OFF = Prisma per-invoice txs byte-identical.
    try {
      const result = await runBillingMoney(
        this.readDeps(),
        { systemJob: 'billing.trusted-deposit-sweep' },
        (r) => ({
          tenantId,
          action: 'billing.trusted_postpaid.deposit_applied',
          entity: 'Tenant',
          entityId: tenantId,
          after: { applied: r.applied },
        }),
        (tx) => applyUnappliedPaidDepositsRow(tx, tenantId),
      );
      this.logMissingGrantApplies(result.missingGrantApplies);
      return result.applied;
    } catch (err) {
      if (err instanceof NoDepositApplyError) return 0;
      throw err;
    }
  }

  /**
   * Month-end trusted calculation for a usage bill. Returns null
   * when the tenant is not trusted-enabled. Persists the new peak
   * (highest monthly bill so far) — callers must call this only
   * when the month's final invoice is actually being created (or
   * the month is being settled without one), never on a retry that
   * finds the invoice already exists, so a recomputed bill can
   * never raise the peak without an invoice behind it.
   */
  async monthEndTopUp(tenantId: string, monthBill: number) {
    // Packet66-E whole-op: grant FOR UPDATE narrowed after the
    // paid-deposit sweep, exact amount texts shared by the peak
    // row and the D1 audit in one tx (fail-closed), system
    // identity (billing-jobs caller). No active grant rolls back
    // via sentinel and returns null with no audit row, as Prisma.
    // Prisma leg below unchanged.
    try {
      const result = await runBillingMoney(
        this.readDeps(),
        { systemJob: 'billing-trusted-month-end' },
        (result) => ({
          tenantId,
          action: 'billing.trusted_postpaid.month_end',
          entity: 'PostpaidGrant',
          entityId: result.grantId,
          after: {
            monthBill: result.monthBillText,
            requiredDeposit: result.requiredDepositText,
            depositTopUpDue: result.depositTopUpDueText,
            newPeak: result.requiredDepositText,
            depositHeld: result.depositHeldText,
            unpaidDepositDue: result.unpaidDepositDueText,
          },
        }),
        (tx) => monthEndTopUpWholeOpRow(tx, tenantId, monthBill),
      );
      this.logMissingGrantApplies(result.missingGrantApplies);
      const {
        grantId: _grantId,
        missingGrantApplies: _missing,
        monthBillText: _monthBillText,
        requiredDepositText: _requiredDepositText,
        depositTopUpDueText: _depositTopUpDueText,
        totalDueText: _totalDueText,
        depositHeldText: _depositHeldText,
        unpaidDepositDueText: _unpaidDepositDueText,
        ...calc
      } = result;
      return calc;
    } catch (err) {
      if (err instanceof TrustedNotEnabledError) return null;
      throw err;
    }
  }
}
