import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { InjectPlatformDatabase, PlatformDatabaseService, mintOperatorContext, mintSystemContext, type PlatformClosureKey, type PlatformPurpose, type PlatformRole } from "../database";
import {
  smsBalanceView,
  smsInternalBalanceData,
  smsInternalTenant,
  smsOverviewData,
  smsTenantHeader,
  smsTopUpHistory,
} from "./sms-balance.drizzle";
import { SmsMoneyNoOpError, adjustSmsBalanceRow, consumeSmsRow, createSmsTopUpRow, expireSmsLotsScanRow, ensureSmsAccountForViewRow, expireSmsTenantLotsRow, grantFreeAllowanceRow, reconcileSmsScanRow, reconcileSmsTenantRow, refundConsumeRow, runSmsMoney, runSmsMoneyRead, smsDuplicateSendRow, smsRecordSaasSendRow, smsRelayGuardRow, smsAvailabilityRow, smsTopUpAmountText, spendableSmsBalanceRow, type SmsMoneyDeps } from "./sms-balance.money.drizzle";
import { AuditService } from "../common/audit.service";
import { PlatformMailService } from "../common/platform-mail.service";
import { InvoiceService } from "../billing/invoice.service";

import { SettingsService } from "../settings/settings.service";
import { SmsGatewayService } from "../sms-gateway/sms-gateway.service";
import { normalizeBdMobile } from "../sms-gateway/normalize";
import { smsSegments } from "../sms-gateway/sms-segments";
import { dhakaDateOnly } from "../usage/usage.limits";
import { smsForAmount, isRateConfigured, isValidTopUpAmount, minimumTopUpBDT, type SaasSmsSettings } from "./sms-balance.utils";

type Tx = never;

/** Authenticated operator identity for dual-path context minting. */
export interface SmsBalanceActor {
  id: string;
  role: string;
}

// Coordinator integration (P3-E): register 'sms-balance.reads' in
// closure-flags.registry.ts + 'sms-balance.read' in
// database.types.ts (PLATFORM_READ_ROLES, default 'read') +
// PLATFORM_DRIZZLE_CLOSURE_SMS_BALANCE_READS env companions,
// together. Until then the registry guard keeps every read on
// Prisma (flag OFF = byte-identical). Display reads only — every
// money/balance mutation pre-read and decision read (incl.
// getAvailability) stays Prisma (see sms-balance.drizzle.ts).
// Platform P7-B: sms-balance.money dual-path converts the
// money-posting whole-ops (grant/consume/refund/createTopUp/
// creditTopUp PlatformTx form/adjust/expire/reconcile +
// availability/spendable decision reads) flag OFF, fail-to-
// Prisma via the snapshot guard in sms-balance.money.drizzle.ts
// (coordinator registers closure/purpose/env). Relay/metered
// external send, UsageDaily meter upsert and low-balance mail
// stay external/pinned. Packet33-C: the getBalance lazy
// ensure-account upsert converts under sms-balance.money
// (audit only on creation; proposed system job
// 'sms-balance-ensure-account', guard below keeps Prisma
// until the coordinator registers it).
const SMS_BALANCE_READS_CLOSURE = "sms-balance.reads" as PlatformClosureKey;
const SMS_BALANCE_READ_PURPOSE = "sms-balance.read" as PlatformPurpose;

const DAY_MS = 86_400_000;
/** UsageDaily metric for SaaS sends (§10.1). Read by the SMS balance API, not the usage page. */
export const SMS_SENT_SAAS_METRIC = "sms_sent_saas";
function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

interface LockedLot {
  id: string;
  smsRemaining: number;
}

/** One metered SMS send (OTP relay or tenant order SMS). */
export interface SmsRelayInput {
  tenantId: string;
  /** Destination in E.164 (+880...) or local 01... form — normalized before consume. */
  to: string;
  /** Plain-text message. May contain Bengali Unicode. */
  message: string;
  /** Idempotency reference. A retry with the same reference never
   *  re-sends and never re-charges (partial unique index). */
  reference: string;
}

export interface SmsRelayResult {
  sent: boolean;
  reason?:
    | "sms_balance_exhausted"
    | "saas_sms_disabled"
    | "tenant_suspended"
    | "platform_sms_unconfigured"
    | "invalid_number"
    | "invalid_message"
    | "duplicate_reference"
    | "send_failed";
  remaining: number;
  /** Segments the message uses (1 for a short OTP / order update). */
  segments: number;
  messageId?: string;
  /** True when the reference was already consumed (no re-send, no re-charge). */
  duplicate?: boolean;
  /** On send_failed: whether the consumed segments were refunded. */
  refunded?: boolean;
}

/**
 * The SMS sms-balance system (sms-balance-design.md). The balance is
 * a COUNT of sendable SMS, never money — no tenant-facing response
 * from this service carries a BDT amount (asserted by the
 * money-visibility test).
 *
 * Invariants:
 * - Lots are the truth. `TenantSmsAccount.balanceCached` is Σ remaining
 *   over ALL lots (including lots past expiry that the expiry job has
 *   not zeroed yet); every writer adjusts it by delta, and the nightly
 *   reconcile job proves it matches Σ lots.
 * - The SPENDABLE balance is Σ remaining over UNEXPIRED lots only.
 *   Consume drains unexpired lots FEFO (earliest-expiring first), so an
 *   expired sms can never be spent. Displayed balances read the live
 *   Σ-unexpired (one indexed aggregate) so an expired lot never
 *   overstates the balance between the expiry moment and the next job
 *   tick; the cache backs the overview scan + low-balance check.
 * - Every balance change writes a ledger row in the same transaction.
 *   Ledger rows are append-only; balanceAfter is the reconciliation anchor.
 */
@Injectable()
export class SmsBalanceService {
  private readonly logger = new Logger(SmsBalanceService.name);

  constructor(
    
    private readonly settings: SettingsService,
    private readonly mail: PlatformMailService,
    private readonly audit: AuditService,
    private readonly invoices: InvoiceService,
    private readonly gateway: SmsGatewayService,
    // sms-balance.reads dual-path (flag OFF = Prisma).
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
  ) {}

  private moneyDeps(): SmsMoneyDeps {
    return { platformDb: this.platformDb,  };
  }

  

  

  

  private operatorCtx(actor: SmsBalanceActor | undefined) {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException('Operator identity is required');
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: SMS_BALANCE_READ_PURPOSE,
      operationClass: "read",
    });
  }

  /** Internal tenant-admin summary: no operator — system identity. */
  private systemCtx() {
    return mintSystemContext({
      job: "internal-sms-balance",
      purpose: SMS_BALANCE_READ_PURPOSE,
      operationClass: "read",
    });
  }

  /**
   * P11-B decision read leg: sms money read class when money is
   * on, else sms-balance.reads SYSTEM, else null (Prisma
   * fallback, both flags OFF byte-identical).
   */
  private async decisionRead<T>(
    job: string,
    fn: (tx: never) => Promise<T>,
  ): Promise<T> {
    return runSmsMoneyRead(this.moneyDeps(), job, (tx) =>
      fn(tx as never),
    );
  }

  // ── Settings ────────────────────────────────────────────────────────

  getSmsSettings(): SaasSmsSettings {
    return this.settings.getSaasSms();
  }

  // ── Reads (counts only — no money fields anywhere) ──────────────────

  /** Spendable balance: Σ remaining over unexpired lots. */
  async spendableBalance(tenantId: string): Promise<number> {
    const sql = await this.decisionRead("sms-spendable-balance", (tx) =>
      spendableSmsBalanceRow(tx, tenantId),
    );
    return sql;
  }

  /**
   * Full balance view for the console tenant SMS tab. Counts only —
   * the embedded recent top-ups carry no amount (the operator top-up
   * history endpoint is the only place money appears).
   */
  async getBalance(
    tenantId: string,
    query?: { ledgerPage?: string; ledgerLimit?: string },
    actor?: SmsBalanceActor,
  ) {
    const sqlReads = (actor) ? actor : undefined;
    const tenant = (await this.platformDb!.withPlatform(this.operatorCtx(sqlReads), (tx) =>
          smsTenantHeader(tx, tenantId),
        ));
    if (!tenant) throw new NotFoundException("Tenant not found");
    const settings = this.settings.getSaasSms();
    const page = Math.max(1, Number(query?.ledgerPage) || 1);
    const limit = Math.min(100, Math.max(1, Number(query?.ledgerLimit) || 20));
    const now = new Date();
    const warnHorizon = new Date(
      now.getTime() + settings.expiry.warnDays * DAY_MS,
    );

    // Packet33-C: the ensure-account upsert dual-paths under
    // sms-balance.money (audit only on actual creation, no-op
    // sentinel otherwise — email precedent); Prisma upsert
    // flag OFF / job unregistered, byte-identical.
    let ensuredAccount: { freeGrantClaimed: boolean } | undefined;
    try {
      ensuredAccount = await runSmsMoney(
        this.moneyDeps(),
        { systemJob: "sms-balance-ensure-account" },
        {
          tenantId,
          action: "sms.account.ensure",
          entity: "TenantSmsAccount",
          entityId: tenantId,
          after: {},
        },
        (tx) => ensureSmsAccountForViewRow(tx, tenantId, now),
      );
    } catch (err) {
      if (err instanceof SmsMoneyNoOpError) {
        ensuredAccount = err.result as { freeGrantClaimed: boolean };
      } else {
        throw err;
      }
    }
    const ensureAccountPrisma = () =>
      (Promise.resolve(ensuredAccount));
    const [account, balance, lots, ledger, ledgerTotal, topUps] = (await Promise.all([
          ensureAccountPrisma(),
          this.platformDb!.withPlatform(this.operatorCtx(sqlReads), (tx) =>
            smsBalanceView(tx, tenantId, { page, limit, now }),
          ),
        ]).then(
          ([account, view]) =>
            [
              account,
              view.balance,
              view.lots,
              view.ledger,
              view.ledgerTotal,
              view.topUps,
            ] as const,
        ));

    // Prisma sorts NULL expiresAt first on ASC; FEFO order is
    // earliest-expiring first with never-expiring last.
    const fefoLots = [...lots].sort((a, b) => {
      if (a.expiresAt === null && b.expiresAt === null) return 0;
      if (a.expiresAt === null) return 1;
      if (b.expiresAt === null) return -1;
      return a.expiresAt.getTime() - b.expiresAt.getTime();
    });
    const expiringSoon = fefoLots
      .filter(
        (lot) =>
          lot.smsRemaining > 0 &&
          lot.expiresAt !== null &&
          lot.expiresAt > now &&
          lot.expiresAt <= warnHorizon,
      )
      .map((lot) => ({
        lotId: lot.id,
        smsRemaining: lot.smsRemaining,
        expiresAt: lot.expiresAt,
      }));

    return {
      tenantId: tenant.id,
      tenantName: tenant.name,
      tenantSlug: tenant.slug,
      tenantStatus: tenant.status,
      balance,
      threshold: settings.lowBalanceThreshold,
      lowBalance: balance < settings.lowBalanceThreshold,
      freeGrantClaimed: account.freeGrantClaimed,
      lots: fefoLots,
      expiringSoon,
      ledger: {
        data: ledger,
        meta: {
          page,
          limit,
          total: ledgerTotal,
          totalPages: Math.ceil(ledgerTotal / limit),
        },
      },
      topUps,
    };
  }

  /**
   * Phone-OTP availability for the tenant backend (GET
   * /internal/sms-availability): the switch the backend's
   * loginMethods() reads. Available only when a usable gateway is
   * configured AND the tenant has spendable balance AND the saas_sms
   * rate row exists (the relay's kill switch — without the row the
   * relay refuses every send, so availability must say so too).
   * Fail-closed: any error reads as unavailable.
   */
  async getAvailability(tenantId: string): Promise<{
    gatewayConfigured: boolean;
    balance: number;
    available: boolean;
  }> {
    try {
      const data = await runSmsMoneyRead(
        this.moneyDeps(),
        "sms-availability",
        (tx) => smsAvailabilityRow(tx, tenantId),
      );
      if (!data.tenantExists) throw new NotFoundException("Tenant not found");
      const gatewayConfigured = this.gateway.getEffectiveConfig().configured;
      return {
        gatewayConfigured,
        balance: data.balance,
        available: gatewayConfigured && data.balance > 0 && data.settingExists,
      };
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
      this.logger.warn(
        `SMS availability check failed for tenant ${tenantId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { gatewayConfigured: false, balance: 0, available: false };
    }
  }

  /**
   * Balance summary for the backend to proxy to the tenant admin
   * (GET /internal/sms-balance). Counts only, plus the public rate
   * info the tenant top-up screen needs to preview "amount → SMS"
   * (a price list, not a balance — money never appears as a balance).
   */
  async getInternalBalance(tenantId: string) {
    const settings = this.settings.getSaasSms();
    const now = new Date();
    const warnHorizon = new Date(
      now.getTime() + settings.expiry.warnDays * DAY_MS,
    );
    const data = await this.platformDb!.withPlatform(
      this.systemCtx(),
      async (tx) => {
        const tenant = await smsInternalTenant(tx, tenantId);
        if (!tenant) return null;
        return smsInternalBalanceData(tx, tenantId, now, warnHorizon);
      },
    );
    if (!data) throw new NotFoundException("Tenant not found");
    return this.internalBalanceWire(settings, data.balance, data.expiring);
  }

  private internalBalanceWire(
    settings: SaasSmsSettings,
    balance: number,
    expiring: Array<{
      id: string;
      smsRemaining: number;
      expiresAt: Date | null;
    }>,
  ) {
    const rateConfigured = isRateConfigured(settings);
    return {
      balance,
      lowBalance: balance < settings.lowBalanceThreshold,
      threshold: settings.lowBalanceThreshold,
      expiringSoon: expiring.map((lot) => ({
        lotId: lot.id,
        smsRemaining: lot.smsRemaining,
        expiresAt: lot.expiresAt,
      })),
      topUp: {
        rateConfigured,
        unit: settings.unit,
        pricePerUnit: rateConfigured ? settings.pricePerUnit : null,
        minimumBDT: rateConfigured ? minimumTopUpBDT(settings) : null,
        expiryMode: settings.expiry.mode,
        expiryDays:
          settings.expiry.mode === "FIXED_DAYS" ? settings.expiry.days : null,
      },
    };
  }

  /** Operator top-up history (console only — money appears here, labelled as the payment amount). */
  async topUpHistory(
    tenantId: string,
    query?: { status?: string; page?: string; limit?: string },
    actor?: SmsBalanceActor,
  ) {
    const sqlReads = (actor) ? actor : undefined;
    const tenant = (await this.platformDb!.withPlatform(this.operatorCtx(sqlReads), (tx) =>
          smsTenantHeader(tx, tenantId),
        ));
    if (!tenant) throw new NotFoundException("Tenant not found");
    const status = (query?.status ?? "").toUpperCase();
    if (status && !["PENDING", "PAID", "VOID"].includes(status)) {
      throw new BadRequestException("Unknown top-up status");
    }
    const page = Math.max(1, Number(query?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query?.limit) || 20));
    const where: { tenantId: string; status?: "PENDING" | "PAID" | "VOID" } = {
      tenantId,
    };
    if (status) where.status = status as "PENDING" | "PAID" | "VOID";
    const [data, total] = (await this.platformDb!.withPlatform(this.operatorCtx(sqlReads), (tx) =>
          smsTopUpHistory(tx, tenantId, {
            status: status || undefined,
            page,
            limit,
          }),
        ).then((r) => [r.data, r.total] as const));
    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /** Console overview widget data: tenants at/near zero, lots expiring in 7 days, top-up volume. */
  async overview(actor?: SmsBalanceActor) {
    const settings = this.settings.getSaasSms();
    const threshold = settings.lowBalanceThreshold;
    const now = new Date();
    const weekOut = new Date(now.getTime() + 7 * DAY_MS);
    const sqlReads = (actor) ? actor : undefined;
    const [lowAccounts, expiring, volume] = (await this.platformDb!.withPlatform(this.operatorCtx(sqlReads), (tx) =>
          smsOverviewData(tx, { threshold, now, weekOut }),
        ).then((r) => [r.lowAccounts, r.expiring, r.volume] as const));
    return {
      threshold,
      lowBalanceTenants: lowAccounts
        .filter((a) => a.tenant.status !== "DELETED")
        .map((a) => ({
          tenantId: a.tenant.id,
          slug: a.tenant.slug,
          name: a.tenant.name,
          status: a.tenant.status,
          balance: a.balanceCached,
        })),
      expiringLots: expiring.map((lot) => ({
        tenantId: lot.tenant.id,
        slug: lot.tenant.slug,
        name: lot.tenant.name,
        lotId: lot.id,
        smsRemaining: lot.smsRemaining,
        expiresAt: lot.expiresAt,
      })),
      // Operator-only revenue totals (never any tenant's balance).
      topUpVolume: {
        count: volume._count.id,
        smsGranted: volume._sum.smsGranted ?? 0,
        revenueBDT: Number(volume._sum.amountBDT ?? 0),
      },
    };
  }

  // ── Free grant (§6) ─────────────────────────────────────────────────

  /**
   * Grant the free starter allowance once per tenant, at provisioning.
   * Idempotent: freeGrantClaimed is checked + set in the same
   * transaction (with a status-guard claim), so a second provisioning
   * attempt — or a race between tenant-create and provisioning — cannot
   * double-grant. A freeAllowance of 0 consumes the claim without
   * creating a lot.
   */
  async grantFreeAllowance(
    tenantId: string,
  ): Promise<{ granted: boolean; SMS: number }> {
    const settings = this.settings.getSaasSms();
    const SMS = settings.freeAllowance;
    try {
      const result = await runSmsMoney(
        this.moneyDeps(),
        { systemJob: "sms-free-grant" },
        (r) => ({
          tenantId,
          action: "sms.free_grant",
          entity: "TenantSmsAccount",
          entityId: tenantId,
          after: { SMS: r.SMS, balanceAfter: r.balanceAfter },
        }),
        (tx) => grantFreeAllowanceRow(tx, { tenantId, settings }),
      );
      return { granted: result.granted, SMS: result.SMS };
    } catch (err) {
      if (err instanceof SmsMoneyNoOpError) {
        const r = err.result as { granted: boolean; SMS: number };
        return { granted: r.granted, SMS: r.SMS };
      }
      throw err;
    }
  }

  // ── Consume (§4.4) ──────────────────────────────────────────────────

  /**
   * Atomically consume `count` SMS FEFO (earliest-expiring lot
   * first). All-or-nothing: a short balance consumes nothing.
   * Idempotent on `reference` (the BullMQ job id): a retried job finds
   * its prior SEND ledger row and returns the current balance instead
   * of double-charging (the partial unique index is the backstop — a
   * P2002 from a concurrent retry is caught and re-resolved the same
   * way). A low-balance threshold crossing sends one warning sms to
   * the tenant owner after the transaction commits.
   */
  async consume(
    tenantId: string,
    count: number,
    reference: string,
  ): Promise<{
    allowed: boolean;
    remaining: number;
    duplicate?: boolean;
  }> {
    const { allocations: _allocations, ...result } = await this.consumeForSend(
      tenantId,
      count,
      reference,
    );
    return result;
  }

  /**
   * consume() plus the exact lot allocations drained, so a provider
   * failure can refund the SAME lots (same expiry) instead of minting
   * a fresh never-expiring lot. Relay-internal.
   */
  private async consumeForSend(
    tenantId: string,
    count: number,
    reference: string,
  ): Promise<{
    allowed: boolean;
    remaining: number;
    duplicate?: boolean;
    allocations?: Array<{ lotId: string; taken: number }>;
  }> {
    if (!Number.isInteger(count) || count <= 0) {
      throw new BadRequestException("count must be a positive integer");
    }
    try {
      return await this.consumeOnce(tenantId, count, reference);
    } catch (error: any) {
      // A concurrent retry slipped past the idempotency check and hit
      // the partial unique index — resolve it as the duplicate it is.
      if (error?.code === "P2002") {
        const sqlExisting = await this.decisionRead(
          "sms-consume-duplicate",
          (tx) => smsDuplicateSendRow(tx, tenantId, reference),
        );
        const existing =
          (sqlExisting);
        if (existing) {
          return {
            allowed: true,
            remaining: await this.spendableBalance(tenantId),
            duplicate: true,
          };
        }
      }
      throw error;
    }
  }

  private async consumeOnce(
    tenantId: string,
    count: number,
    reference: string,
  ): Promise<{
    allowed: boolean;
    remaining: number;
    duplicate?: boolean;
    allocations?: Array<{ lotId: string; taken: number }>;
  }> {
    const settings = this.settings.getSaasSms();
    let crossedLowBalance = false;
    let sqlResult;
    try {
      sqlResult = await runSmsMoney(
        this.moneyDeps(),
        { systemJob: "sms-consume" },
        (r) => ({
          tenantId,
          action: "sms.consume",
          entity: "TenantSmsAccount",
          entityId: tenantId,
          after: { count, reference, remaining: r.remaining },
        }),
        (tx) => consumeSmsRow(tx, { tenantId, count, reference, settings }),
      );
    } catch (err) {
      if (err instanceof SmsMoneyNoOpError) {
        sqlResult = err.result as typeof sqlResult;
      } else {
        throw err;
      }
    }
    crossedLowBalance = sqlResult!.crossedLowBalance;
    const { crossedLowBalance: _crossed, ...result } = sqlResult!;
    if (crossedLowBalance && result.allowed) {
      await this.sendLowBalanceWarning(tenantId, result.remaining, settings);
    }
    return result;
  }

  

  

  /**
   * Refund a consume whose provider send failed: restore the exact
   * lots drained (expiry unchanged — a refund never extends life),
   * write ADJUSTMENT ledger rows referencing `refund:<reference>`,
   * and restore the cached counter, all in one transaction. Delta
   * increments are atomic, so a concurrent consume cannot lose the
   * refund. Idempotent on the refund reference: a second call for the
   * same send refunds nothing again. Returns the spendable balance
   * after the refund.
   */
  private async refundConsume(
    tenantId: string,
    allocations: Array<{ lotId: string; taken: number }>,
    reference: string,
  ): Promise<number> {
    const refundReference = `refund:${reference}`;
    const total = allocations.reduce((sum, a) => sum + a.taken, 0);
    const settings = this.settings.getSaasSms();
    const result = await runSmsMoney(
      this.moneyDeps(),
      { systemJob: "sms-refund" },
      (r) => ({
        tenantId,
        action: "sms.consume.refund",
        entity: "TenantSmsAccount",
        entityId: tenantId,
        after: {
          reference,
          refundedTotal: r.refundedTotal,
          remaining: r.remaining,
          alreadyRefunded: r.alreadyRefunded,
        },
      }),
      (tx) =>
        refundConsumeRow(tx, { tenantId, allocations, reference, settings }),
    );
    return result.remaining;
  }

  private async sendLowBalanceWarning(
    tenantId: string,
    remaining: number,
    settings: SaasSmsSettings,
  ): Promise<void> {
    try {
      const tenant = await this.decisionRead("sms-low-balance-warn", (tx) =>
        smsTenantHeader(tx, tenantId),
      );
      if (tenant) {
        await (this.mail as any).sendSmsLowBalance({
          to: (tenant as any).ownerEmail,
          tenantName: (tenant as any).name,
          remaining,
          threshold: settings.lowBalanceThreshold,
        });
      }
    } catch (error) {
      this.logger.error(
        `Low-balance SMS email failed for tenant ${tenantId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // ── Top-up (§7) ─────────────────────────────────────────────────────

  /**
   * Create a top-up purchase: a TOPUP invoice + a PENDING SmsTopUp
   * with the rate snapshotted. The returned expiresAt is the preview
   * for the top-up screen ("these SMS expire on …"); the lot's real
   * expiry is computed at credit time (approveProof) from the grant
   * moment and can only be later than the preview. The invoice is
   * tax-exclusive (taxRatePercent 0): the entered amount IS the payment
   * amount, so amountBDT always equals the invoice total. When open
   * credit already covers the invoice, it settles PAID at creation and
   * the lot is credited immediately — no proof will ever arrive for it.
   */
  async createTopUp(
    tenantId: string,
    amountBDT: number,
    actorId?: string,
    actor?: SmsBalanceActor,
  ): Promise<{
    topUpId: string;
    invoiceId: string;
    invoiceNumber: string;
    smsGranted: number;
    expiresAt: Date | null;
  }> {
    const tenant = await this.decisionRead("internal-sms-topup", (tx) =>
      smsTenantHeader(tx, tenantId),
    );
    if (!tenant) throw new NotFoundException("Tenant not found");
    if (tenant.status === "DELETED" || tenant.status === "CANCELLED") {
      throw new BadRequestException(
        "Cannot create a top-up for a deleted or cancelled tenant",
      );
    }
    const settings = this.settings.getSaasSms();
    if (!isRateConfigured(settings)) {
      throw new BadRequestException(
        "SaaS SMS rate is not configured — set the rate before creating a top-up",
      );
    }
    // Money path: exact bignumber rounding-once (DEC-13); the
    // Prisma path keeps float round2 byte-identical.
    const amountText = (Number.isFinite(amountBDT)
        ? smsTopUpAmountText(amountBDT)
        : null);
    const amount = amountText !== null ? Number(amountText) : round2(amountBDT);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException("amountBDT must be a positive number");
    }
    if (!isValidTopUpAmount(amount, settings)) {
      const minimum = minimumTopUpBDT(settings);
      throw new BadRequestException(
        `Minimum top-up is ৳${minimum} (the price of 1 sms)`,
      );
    }
    const smsGranted = smsForAmount(amount, settings);
    if (amountText !== null) {
      // Whole op in one tx — sms-balance.money dual-path (P7-B).
      // Console callers thread the operator (SUPERADMIN/BILLING);
      // the internal tenant top-up has no operator and runs as
      // system. An actorId without a role fails closed rather
      // than losing operator attribution on money audit.
      if (actorId && !actor?.role) {
        throw new BadRequestException(
          "Operator identity with role is required for this write",
        );
      }
      const result = await runSmsMoney(
        this.moneyDeps(),
        actor?.role ? { actor } : { systemJob: "internal-sms-topup" },
        (r) => ({
          tenantId,
          action: "sms.topup.create",
          entity: "SmsTopUp",
          entityId: r.topUpId,
          after: {
            invoiceId: r.invoiceId,
            invoiceNumber: r.invoiceNumber,
            smsGranted,
            amountBDT: amount,
          },
        }),
        (tx) =>
          createSmsTopUpRow(tx, { tenantId, amountText, smsGranted, settings }),
      );
      return {
        topUpId: result.topUpId,
        invoiceId: result.invoiceId,
        invoiceNumber: result.invoiceNumber,
        smsGranted,
        expiresAt: result.expiresAt,
      };
    }
    throw new BadRequestException("amountBDT must be a positive number");
  }

  // ── Operator adjustment (§7.6) ──────────────────────────────────────

  /**
   * SUPERADMIN-only manual adjustment (operator error only — the console
   * labels it as such and requires a reason). A positive delta creates
   * a never-expiring ADJUSTMENT lot; a negative delta consumes FEFO
   * lots and cannot take the balance below zero. Adjusts the sms
   * COUNT, never money — there is no refund path.
   */
  async adjustBalance(
    tenantId: string,
    delta: number,
    reason: string,
    actorId?: string,
    actor?: SmsBalanceActor,
  ): Promise<{ balance: number; delta: number; lotId: string | null }> {
    if (!Number.isInteger(delta) || delta === 0) {
      throw new BadRequestException("delta must be a non-zero integer");
    }
    if (!reason?.trim() || reason.trim().length > 500) {
      throw new BadRequestException(
        "reason is required (at most 500 characters)",
      );
    }
    const tenant = await this.decisionRead("sms-low-balance-warn", (tx) =>
      smsTenantHeader(tx, tenantId),
    );
    if (!tenant) throw new NotFoundException("Tenant not found");
    const settings = this.settings.getSaasSms();
    const note = reason.trim();

    const result = await runSmsMoney(
      this.moneyDeps(),
      { actor },
      (r) => ({
        tenantId,
        action: "sms.balance.adjust",
        entity: "TenantSmsAccount",
        entityId: tenantId,
        before: { balance: r.before },
        after: { balance: r.balance, delta, reason: note },
      }),
      (tx) => adjustSmsBalanceRow(tx, { tenantId, delta, note, settings }),
    );
    return { balance: result.balance, delta, lotId: result.lotId };
  }

  // ── Platform relay (§8.2) ───────────────────────────────────────────

  /**
   * Send one tenant SMS through the shared platform SMS gateway
   * (auth-service phone-OTP relay). See meteredSend for the contract.
   * The ledger reference is the caller's reference verbatim (OTP
   * request id) — historical behaviour the auth flow already relies on.
   */
  async relaySend(input: SmsRelayInput): Promise<SmsRelayResult> {
    return this.meteredSend(input, input.reference);
  }

  /**
   * Send one tenant ORDER SMS (order confirmation / status update to
   * the customer) through the shared platform gateway, metered from
   * the same prepaid balance. The ledger reference is namespaced
   * `order-sms:<reference>` so an order reference can never collide
   * with an OTP reference (a collision would read as a duplicate and
   * silently drop the send). The caller (tenant backend) must pass a
   * DETERMINISTIC reference per order event (e.g. `<orderId>:confirmed`)
   * so a retried job is idempotent; after a `send_failed` result the
   * segments are refunded and a retry must use a NEW reference (the
   * original reference stays consumed in the ledger as the audit
   * anchor, so reusing it returns `duplicate_reference`).
   */
  async tenantOrderSend(input: SmsRelayInput): Promise<SmsRelayResult> {
    return this.meteredSend(input, `order-sms:${input.reference}`);
  }

  /**
   * Consume + send in one flow: the balance is consumed atomically
   * first (FEFO lot drain under row locks, all-or-nothing), then the
   * message goes out via the console-configured provider. Consumption
   * is per SEGMENT, not per message — Bengali Unicode SMS is 70
   * chars/segment (67 concatenated) and GSM-7 is 160 (153
   * concatenated); see smsSegments. Honest-result contract:
   * - `sent:true` ONLY when the provider explicitly confirmed
   *   acceptance (adapters throw on any unconfirmed response).
   * - A provider failure after consume REFUNDS the exact lots drained
   *   in one transaction and returns
   *   `{ sent:false, reason:'send_failed', refunded:true }` with the
   *   post-refund balance. (A provider timeout is ambiguous — the SMS
   *   may still arrive; the tenant is refunded regardless and the
   *   caller decides whether to retry under a new reference.)
   * - A duplicate reference never re-sends and never re-charges:
   *   `{ sent:false, reason:'duplicate_reference', duplicate:true }`.
   * - Invalid number / empty message / unconfigured gateway /
   *   suspended tenant / exhausted balance all fail BEFORE consuming.
   * BTRC note: only machine-generated SMS (OTP, transactional order
   * updates) may be English — promotional SMS must be Bengali Unicode;
   * the adapters set the provider's Unicode flag when needed and no
   * promotional text is hardcoded anywhere in this flow.
   */
  private async meteredSend(
    input: SmsRelayInput,
    ledgerReference: string,
  ): Promise<SmsRelayResult> {
    const sqlGuard = await this.decisionRead("sms-relay-guard", (tx) =>
      smsRelayGuardRow(tx, input.tenantId, "saas_sms"),
    );
    const tenant =
      (sqlGuard.tenant);
    if (!tenant) throw new NotFoundException("Tenant not found");
    if (
      tenant.status === "SUSPENDED" ||
      tenant.status === "CANCELLED" ||
      tenant.status === "DELETED"
    ) {
      return {
        sent: false,
        reason: "tenant_suspended",
        remaining: await this.spendableBalance(input.tenantId),
        segments: 0,
      };
    }
    // Validate before consuming: a bad number or empty message must
    // never eat balance (the gateway would only reject it afterwards).
    let to: string;
    try {
      to = normalizeBdMobile(input.to);
    } catch {
      return {
        sent: false,
        reason: "invalid_number",
        remaining: await this.spendableBalance(input.tenantId),
        segments: 0,
      };
    }
    const segments = smsSegments(input.message);
    if (!input.message.trim() || segments === 0) {
      return {
        sent: false,
        reason: "invalid_message",
        remaining: await this.spendableBalance(input.tenantId),
        segments: 0,
      };
    }
    // Platform-side kill switch: the saas_sms setting must exist. (The
    // settings cache falls back to defaults when the row is missing, so
    // the row itself is checked here, not the cached value.)
    const settingExists =
      (sqlGuard.settingExists);
    if (!settingExists) {
      return {
        sent: false,
        reason: "saas_sms_disabled",
        remaining: await this.spendableBalance(input.tenantId),
        segments: 0,
      };
    }
    const gatewayConfig = this.gateway.getEffectiveConfig();
    if (!gatewayConfig.configured) {
      return {
        sent: false,
        reason: "platform_sms_unconfigured",
        remaining: await this.spendableBalance(input.tenantId),
        segments: 0,
      };
    }

    const consumed = await this.consumeForSend(
      input.tenantId,
      segments,
      ledgerReference,
    );
    if (!consumed.allowed) {
      return {
        sent: false,
        reason: "sms_balance_exhausted",
        remaining: consumed.remaining,
        segments,
      };
    }
    if (consumed.duplicate) {
      // Idempotent retry: the first attempt already consumed (and may
      // or may not have delivered). Never send a second copy and
      // never claim this call sent anything.
      return {
        sent: false,
        reason: "duplicate_reference",
        duplicate: true,
        remaining: consumed.remaining,
        segments,
      };
    }

    let messageId: string | undefined;
    try {
      const result = await this.gateway.send({ to, message: input.message });
      messageId = result.messageId;
    } catch (error) {
      this.logger.error(
        `SaaS SMS relay send failed after consume for tenant ${input.tenantId} (ref ${ledgerReference}): ${error instanceof Error ? error.message : String(error)}`,
      );
      try {
        const remaining = await this.refundConsume(
          input.tenantId,
          consumed.allocations ?? [],
          ledgerReference,
        );
        return {
          sent: false,
          reason: "send_failed",
          refunded: true,
          remaining,
          segments,
        };
      } catch (refundError) {
        // The refund itself failed — say so honestly instead of
        // claiming the tenant was made whole; the SEND ledger row is
        // the anchor for a manual operator adjustment.
        this.logger.error(
          `SaaS SMS refund FAILED for tenant ${input.tenantId} (ref ${ledgerReference}): ${refundError instanceof Error ? refundError.message : String(refundError)}`,
        );
        return {
          sent: false,
          reason: "send_failed",
          refunded: false,
          remaining: consumed.remaining,
          segments,
        };
      }
    }

    // Metering is best-effort: a metering failure must never fail a
    // send that already went out.
    try {
      await this.recordSaasSend(input.tenantId, segments);
    } catch (error) {
      this.logger.warn(
        `SaaS SMS send metering failed for tenant ${input.tenantId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return {
      sent: true,
      remaining: consumed.remaining,
      segments,
      messageId,
    };
  }

  private async recordSaasSend(
    tenantId: string,
    segments: number,
  ): Promise<void> {
    const date = dhakaDateOnly(new Date());
    await runSmsMoney(
      this.moneyDeps(),
      { systemJob: "sms-record-saas-send" },
      {
        tenantId,
        action: "sms.balance.meter",
        entity: "UsageDaily",
        entityId: tenantId,
        after: { metric: SMS_SENT_SAAS_METRIC, increment: segments },
      },
      (tx) =>
        smsRecordSaasSendRow(tx, {
          tenantId,
          date,
          metric: SMS_SENT_SAAS_METRIC,
          increment: segments,
          now: new Date(),
        }),
    );
    return;
  }

  // ── Jobs (§14) ──────────────────────────────────────────────────────

  /**
   * Expire lots past expiresAt: zero the remaining, write EXPIRE ledger
   * rows, decrement the cache, audit per tenant. Idempotent: a lot
   * already zeroed (by a concurrent tick) is skipped via optimistic
   * locking on the exact remaining value, so a raced consume can never
   * make the ledger lie about the expired amount.
   */
  async expireLots(
    now = new Date(),
    batchSize = 500,
  ): Promise<{
    lotsExpired: number;
    smsExpired: number;
    tenantsAffected: number;
  }> {
    const lots = await runSmsMoneyRead(
      this.moneyDeps(),
      "sms-expire-lots-scan",
      (tx) => expireSmsLotsScanRow(tx, { now, batchSize }),
    );
    const byTenant = new Map<string, typeof lots>();
    for (const lot of lots) {
      const list = byTenant.get(lot.tenantId) ?? [];
      list.push(lot);
      byTenant.set(lot.tenantId, list);
    }
    let lotsExpired = 0;
    let smsExpired = 0;
    let tenantsAffected = 0;
    for (const [tenantId, tenantLots] of byTenant) {
      try {
        const expired = await runSmsMoney(
          this.moneyDeps(),
          { systemJob: "sms-expire-lots" },
          (r) => ({
            tenantId,
            action: "sms.balance.expire",
            entity: "TenantSmsAccount",
            entityId: tenantId,
            after: {
              lotsExpired: r.lotsExpired,
              smsExpired: r.smsExpired,
            },
          }),
          (tx) =>
            expireSmsTenantLotsRow(tx, { tenantId, lots: tenantLots }),
        );
        lotsExpired += expired.lotsExpired;
        smsExpired += expired.smsExpired;
        tenantsAffected += 1;
      } catch (err) {
        if (!(err instanceof SmsMoneyNoOpError)) throw err;
      }
    }
    return { lotsExpired, smsExpired, tenantsAffected };
  }

  /**
   * Nightly reconciliation: recompute Σ lots vs balanceCached for each
   * tenant; on drift, fix the cache, write an ADJUSTMENT ledger row
   * noting the correction, and log an error (drift indicates a bug —
   * the job is the safety net, not the mechanism).
   */
  async reconcile(
    batchSize = 500,
  ): Promise<{ checked: number; drifted: number }> {
    const accounts = await runSmsMoneyRead(
      this.moneyDeps(),
      "sms-reconcile-scan",
      (tx) => reconcileSmsScanRow(tx, batchSize),
    );
    let drifted = 0;
    for (const account of accounts) {
      if (account.actual === account.balanceCached) continue;
      try {
        const fixed = await runSmsMoney(
          this.moneyDeps(),
          { systemJob: "sms-reconcile" },
          (r) => ({
            tenantId: account.tenantId,
            action: "sms.balance.reconcile",
            entity: "TenantSmsAccount",
            entityId: account.tenantId,
            after: { cached: r.cached, actual: r.actual, delta: r.delta },
          }),
          (tx) => reconcileSmsTenantRow(tx, account.tenantId),
        );
        drifted += 1;
        this.logger.error(
          `Sms balance drift for tenant ${fixed.tenantId}: cached ${fixed.cached}, actual ${fixed.actual} (delta ${fixed.delta}); fixing the cache`,
        );
      } catch (err) {
        if (!(err instanceof SmsMoneyNoOpError)) throw err;
      }
    }
    return { checked: accounts.length, drifted };
  }
}
