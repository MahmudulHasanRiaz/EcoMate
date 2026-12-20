import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { InjectPlatformDatabase, PlatformDatabaseService, mintOperatorContext, mintSystemContext, type PlatformClosureKey, type PlatformPurpose, type PlatformRole } from "../database";
import {
  emailBalanceView,
  emailInternalBalanceData,
  emailInternalTenant,
  emailOverviewData,
  emailTenantHeader,
  emailTopUpHistory,
} from "./email-balance.drizzle";
import { adjustBalanceRow, consumeEmailRow, countSendsInWindowRow, createTopUpRow, duplicateSendRow, emailMoneyEnabled, ensureEmailAccountForViewRow, expireLotsRow, grantFreeAllowanceRow, reconcileRow, recordSaasSendRow, relayGuardRow, runEmailMoney, spendableBalanceRow, warnTenantRow, type EmailMoneyDeps } from "./email-balance.money.drizzle";
import { expiringEmailLots, reminderExists, runJobsRead } from "../jobs/jobs.reads.drizzle";
import { ReminderAlreadyClaimedError, claimReminder, runJobsSweep } from "../jobs/jobs.sweeps.drizzle";
import { AuditService } from "../common/audit.service";
import { PlatformMailService } from "../common/platform-mail.service";
import { InvoiceService } from "../billing/invoice.service";

import { SettingsService } from "../settings/settings.service";
import { dhakaDateOnly } from "../usage/usage.limits";
import { isRateConfigured, minimumTopUpBDT, type SaasSmtpSettings } from "./email-balance.utils";

type Tx = never;

/** Authenticated operator identity for dual-path context minting. */
export interface EmailBalanceActor {
  id: string;
  role: string;
}

// Coordinator integration (P3-E): register 'email-balance.reads' in
// closure-flags.registry.ts + 'email-balance.read' in
// database.types.ts (PLATFORM_READ_ROLES, default 'read') +
// PLATFORM_DRIZZLE_CLOSURE_EMAIL_BALANCE_READS env companions,
// together. Until then the registry guard keeps every read on
// Prisma (flag OFF = byte-identical). Display reads only — every
// money/balance mutation pre-read and decision read stays Prisma
// (see email-balance.drizzle.ts header).
// Platform P7-A: email-balance.money dual-path (flag OFF =
// Prisma byte-identical; snapshot guard in emailMoneyEnabled
// until the coordinator registers the closure + purpose +
// env companions). Converted whole-ops: grantFreeAllowance,
// consume/drainLots, createTopUp (+ immediate credit),
// creditTopUpRow PlatformTx form for billing paid-effects,
// adjustBalance, expireLots, reconcile, getBalance
// ensure-account leg (audit only on actual creation).
// P11-B: relay guard reads, meter upsert, standalone
// spendable/countSends, consume duplicate-resolve and warn
// tenant read convert as decision legs (see decisionRead);
// mail sends stay external. PINNED: ensureAccount caller-tx
// primitive (Prisma fallback leg only).
const EMAIL_BALANCE_READS_CLOSURE = "email-balance.reads" as PlatformClosureKey;
const EMAIL_BALANCE_READ_PURPOSE = "email-balance.read" as PlatformPurpose;

const DAY_MS = 86_400_000;
/** UsageDaily metric for SaaS sends (§10.1). Read by the SMTP balance API, not the usage page. */
export const EMAILS_SENT_SAAS_METRIC = "emails_sent_saas";
/** InvoiceReminder kind for the once-per-lot expiry warning (§5.2). */
export const EMAIL_EXPIRY_WARNING_KIND = "EMAIL_EXPIRY_WARNING";

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

interface LockedLot {
  id: string;
  emailsRemaining: number;
}

/**
 * The SMTP email-balance system (smtp-balance-design.md). The balance is
 * a COUNT of sendable emails, never money — no tenant-facing response
 * from this service carries a BDT amount (asserted by the
 * money-visibility test).
 *
 * Invariants:
 * - Lots are the truth. `TenantEmailAccount.balanceCached` is Σ remaining
 *   over ALL lots (including lots past expiry that the expiry job has
 *   not zeroed yet); every writer adjusts it by delta, and the nightly
 *   reconcile job proves it matches Σ lots.
 * - The SPENDABLE balance is Σ remaining over UNEXPIRED lots only.
 *   Consume drains unexpired lots FEFO (earliest-expiring first), so an
 *   expired email can never be spent. Displayed balances read the live
 *   Σ-unexpired (one indexed aggregate) so an expired lot never
 *   overstates the balance between the expiry moment and the next job
 *   tick; the cache backs the overview scan + low-balance check.
 * - Every balance change writes a ledger row in the same transaction.
 *   Ledger rows are append-only; balanceAfter is the reconciliation anchor.
 */
@Injectable()
export class EmailBalanceService {
  private readonly logger = new Logger(EmailBalanceService.name);

  constructor(
    
    private readonly settings: SettingsService,
    private readonly mail: PlatformMailService,
    private readonly audit: AuditService,
    private readonly invoices: InvoiceService,
    // email-balance.reads dual-path (flag OFF = Prisma).
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
  ) {}

  private moneyDeps(): EmailMoneyDeps {
    return { platformDb: this.platformDb,  };
  }

  

  

  private operatorCtx(actor: EmailBalanceActor | undefined) {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException('Operator identity is required');
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: EMAIL_BALANCE_READ_PURPOSE,
      operationClass: "read",
    });
  }

  /** Internal tenant-admin summary: no operator — system identity. */
  private systemCtx() {
    return mintSystemContext({
      job: "internal-email-balance",
      purpose: EMAIL_BALANCE_READ_PURPOSE,
      operationClass: "read",
    });
  }

  /**
   * P11-B decision read leg: email-balance.reads SYSTEM when on,
   * else money sentinel read leg when only money is on, else the
   * Prisma fallback (both flags OFF = byte-identical). Returns
   * null when neither flag is on (caller runs Prisma).
   */
  private async decisionRead<T>(
    job: string,
    fn: (tx: never) => Promise<T>,
  ): Promise<T> {
    return this.platformDb!.withPlatform(this.systemCtx(), (tx) =>
      fn(tx as never),
    );
  }

  // ── Settings ────────────────────────────────────────────────────────

  getSmtpSettings(): SaasSmtpSettings {
    return this.settings.getSaasSmtp();
  }

  // ── Reads (counts only — no money fields anywhere) ──────────────────

  /** Spendable balance: Σ remaining over unexpired lots. */
  async spendableBalance(tenantId: string): Promise<number> {
    const sql = await this.decisionRead("email-spendable-balance", (tx) =>
      spendableBalanceRow(tx, tenantId, new Date()),
    );
    return sql;
  }

  /**
   * U3 email meter (D3): count of SaaS emails sent in [from, to).
   * THE LEDGER IS THE COUNTER — one SEND row per send. Retries share
   * one reference (unique index on (tenantId, reference) WHERE
   * kind='SEND'), so a retried send never double-counts; ADJUSTMENT
   * rows are grants/corrections, never sends. This is the authoritative
   * count for billing; the daily `emails_sent_saas` UsageDaily counter
   * (recordSaasSend) is a best-effort relay diagnostic only.
   */
  async countSendsInWindow(
    tenantId: string,
    from: Date,
    to: Date,
  ): Promise<number> {
    const sql = await this.decisionRead("email-count-sends", (tx) =>
      countSendsInWindowRow(tx, tenantId, from, to),
    );
    return sql;
  }

  /**
   * Full balance view for the console tenant Email tab. Counts only —
   * the embedded recent top-ups carry no amount (the operator top-up
   * history endpoint is the only place money appears).
   */
  async getBalance(
    tenantId: string,
    query?: { ledgerPage?: string; ledgerLimit?: string },
    actor?: EmailBalanceActor,
  ) {
    const sqlReads = (actor) ? actor : undefined;
    const tenant = (await this.platformDb!.withPlatform(this.operatorCtx(sqlReads), (tx) =>
          emailTenantHeader(tx, tenantId),
        ));
    if (!tenant) throw new NotFoundException("Tenant not found");
    const settings = this.settings.getSaasSmtp();
    const page = Math.max(1, Number(query?.ledgerPage) || 1);
    const limit = Math.min(100, Math.max(1, Number(query?.ledgerLimit) || 20));
    const now = new Date();
    const warnHorizon = new Date(
      now.getTime() + settings.expiry.warnDays * DAY_MS,
    );

    // The account upsert is a write (ensure-account): money closure
    // when enabled (audit only on actual creation, no-op sentinel
    // otherwise), Prisma upsert flag OFF.
    const ensuredAccount = (await runEmailMoney(
          this.moneyDeps(),
          { systemJob: "email-balance-ensure-account" },
          {
            tenantId,
            action: "email.account.ensure",
            entity: "TenantEmailAccount",
            entityId: tenantId,
            after: {},
          },
          (tx) => ensureEmailAccountForViewRow(tx, tenantId, now),
        ));
    const ensureAccountPrisma = () =>
      (Promise.resolve(ensuredAccount));
    const [account, balance, lots, ledger, ledgerTotal, topUps] = (await Promise.all([
          ensureAccountPrisma(),
          this.platformDb!.withPlatform(this.operatorCtx(sqlReads), (tx) =>
            emailBalanceView(tx, tenantId, { page, limit, now }),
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
          lot.emailsRemaining > 0 &&
          lot.expiresAt !== null &&
          lot.expiresAt > now &&
          lot.expiresAt <= warnHorizon,
      )
      .map((lot) => ({
        lotId: lot.id,
        emailsRemaining: lot.emailsRemaining,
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
   * Balance summary for the backend to proxy to the tenant admin
   * (GET /internal/email-balance). Counts only, plus the public rate
   * info the tenant top-up screen needs to preview "amount → emails"
   * (a price list, not a balance — money never appears as a balance).
   */
  async getInternalBalance(tenantId: string) {
    const settings = this.settings.getSaasSmtp();
    const now = new Date();
    const warnHorizon = new Date(
      now.getTime() + settings.expiry.warnDays * DAY_MS,
    );
    const data = await this.platformDb!.withPlatform(
      this.systemCtx(),
      async (tx) => {
        const tenant = await emailInternalTenant(tx, tenantId);
        if (!tenant) return null;
        return emailInternalBalanceData(tx, tenantId, now, warnHorizon);
      },
    );
    if (!data) throw new NotFoundException("Tenant not found");
    return this.internalBalanceWire(settings, data.balance, data.expiring);
  }

  private internalBalanceWire(
    settings: SaasSmtpSettings,
    balance: number,
    expiring: Array<{
      id: string;
      emailsRemaining: number;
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
        emailsRemaining: lot.emailsRemaining,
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
    actor?: EmailBalanceActor,
  ) {
    const sqlReads = (actor) ? actor : undefined;
    const tenant = (await this.platformDb!.withPlatform(this.operatorCtx(sqlReads), (tx) =>
          emailTenantHeader(tx, tenantId),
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
          emailTopUpHistory(tx, tenantId, {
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
  async overview(actor?: EmailBalanceActor) {
    const settings = this.settings.getSaasSmtp();
    const threshold = settings.lowBalanceThreshold;
    const now = new Date();
    const weekOut = new Date(now.getTime() + 7 * DAY_MS);
    const sqlReads = (actor) ? actor : undefined;
    const [lowAccounts, expiring, volume] = (await this.platformDb!.withPlatform(this.operatorCtx(sqlReads), (tx) =>
          emailOverviewData(tx, { threshold, now, weekOut }),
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
        emailsRemaining: lot.emailsRemaining,
        expiresAt: lot.expiresAt,
      })),
      // Operator-only revenue totals (never any tenant's balance).
      topUpVolume: {
        count: volume._count.id,
        emailsGranted: volume._sum.emailsGranted ?? 0,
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
  ): Promise<{ granted: boolean; emails: number }> {
    const settings = this.settings.getSaasSmtp();
    const emails = settings.freeAllowance;
    return runEmailMoney(
      this.moneyDeps(),
      { systemJob: "email-balance-free-grant" },
      (result) => ({
        tenantId,
        action: "email.balance.free_grant",
        entity: "TenantEmailAccount",
        entityId: tenantId,
        after: { emails: result.emails },
      }),
      (tx) =>
        grantFreeAllowanceRow(tx, { tenantId, settings, now: new Date() }),
    );
  }

  // ── Consume (§4.4) ──────────────────────────────────────────────────

  /**
   * Atomically consume `count` emails FEFO (earliest-expiring lot
   * first). All-or-nothing: a short balance consumes nothing.
   * Idempotent on `reference` (the BullMQ job id): a retried job finds
   * its prior SEND ledger row and returns the current balance instead
   * of double-charging (the partial unique index is the backstop — a
   * P2002 from a concurrent retry is caught and re-resolved the same
   * way). A low-balance threshold crossing sends one warning email to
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
          "email-consume-duplicate",
          (tx) => duplicateSendRow(tx, tenantId, reference),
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
  ): Promise<{ allowed: boolean; remaining: number; duplicate?: boolean }> {
    const settings = this.settings.getSaasSmtp();
    const sqlResult = await runEmailMoney(
      this.moneyDeps(),
      { systemJob: "email-balance-consume" },
      (result) => ({
        tenantId,
        action: "email.balance.consume",
        entity: "TenantEmailAccount",
        entityId: tenantId,
        after: { count, remaining: result.remaining, reference },
      }),
      (tx) =>
        consumeEmailRow(tx, {
          tenantId,
          count,
          reference,
          settings,
          now: new Date(),
        }),
    );
    if (sqlResult.crossedLowBalance && sqlResult.allowed) {
      await this.sendLowBalanceWarning(tenantId, sqlResult.remaining, settings);
    }
    return {
      allowed: sqlResult.allowed,
      remaining: sqlResult.remaining,
      ...(sqlResult.duplicate ? { duplicate: true } : {}),
    };
  }

  // Best-effort, after commit: a mail failure must never fail the
  // send that already consumed. The flag is set, so a failed mail
  // is not retried — the tenant still sees the in-app banner, and
  // the failure is logged loudly.
  private async sendLowBalanceWarning(
    tenantId: string,
    remaining: number,
    settings: SaasSmtpSettings,
  ): Promise<void> {
    try {
      const sqlTenant = await this.decisionRead(
        "email-low-balance-warn",
        (tx) => warnTenantRow(tx, tenantId),
      );
      const tenant =
        (sqlTenant);
      if (tenant) {
        await this.mail.sendLowBalance({
          to: tenant.ownerEmail,
          tenantName: tenant.name,
          remaining,
          threshold: settings.lowBalanceThreshold,
        });
      }
    } catch (error) {
      this.logger.error(
        `Low-balance email failed for tenant ${tenantId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  

  // ── Top-up (§7) ─────────────────────────────────────────────────────

  /**
   * Create a top-up purchase: a TOPUP invoice + a PENDING EmailTopUp
   * with the rate snapshotted. The returned expiresAt is the preview
   * for the top-up screen ("these emails expire on …"); the lot's real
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
    actor?: EmailBalanceActor,
  ): Promise<{
    topUpId: string;
    invoiceId: string;
    invoiceNumber: string;
    emailsGranted: number;
    expiresAt: Date | null;
  }> {
    const settings = this.settings.getSaasSmtp();
    const result = await runEmailMoney(
      this.moneyDeps(),
      actor?.role
        ? { actor }
        : actorId
          ? { actor: undefined }
          : { systemJob: "internal-email-topup" },
      (r) => ({
        tenantId,
        action: "email.topup.create",
        entity: "EmailTopUp",
        entityId: r.topUpId,
        after: {
          invoiceId: r.invoiceId,
          invoiceNumber: r.invoiceNumber,
          emailsGranted: r.emailsGranted,
          amountBDT: Number(r.amountText),
        },
      }),
      (tx) =>
        createTopUpRow(tx, {
          tenantId,
          amountBDT,
          settings,
          actorId,
          actorType: actor?.role ? "PLATFORM" : "SYSTEM",
          now: new Date(),
        }),
    );
    return {
      topUpId: result.topUpId,
      invoiceId: result.invoiceId,
      invoiceNumber: result.invoiceNumber,
      emailsGranted: result.emailsGranted,
      expiresAt: result.expiresAt,
    };
  }

  /**
   * SUPERADMIN-only manual adjustment (operator error only — the console
   * labels it as such and requires a reason). A positive delta creates
   * a never-expiring ADJUSTMENT lot; a negative delta consumes FEFO
   * lots and cannot take the balance below zero. Adjusts the email
   * COUNT, never money — there is no refund path.
   */
  async adjustBalance(
    tenantId: string,
    delta: number,
    reason: string,
    actorId?: string,
    actor?: EmailBalanceActor,
  ): Promise<{ balance: number; delta: number; lotId: string | null }> {
    if (!Number.isInteger(delta) || delta === 0) {
      throw new BadRequestException("delta must be a non-zero integer");
    }
    if (!reason?.trim() || reason.trim().length > 500) {
      throw new BadRequestException(
        "reason is required (at most 500 characters)",
      );
    }
    const settings = this.settings.getSaasSmtp();
    const note = reason.trim();
    const sqlResult = await runEmailMoney(
      this.moneyDeps(),
      { actor: actor?.role ? actor : undefined },
      (r) => ({
        tenantId,
        action: "email.balance.adjust",
        entity: "TenantEmailAccount",
        entityId: tenantId,
        before: { balance: r.before },
        after: { balance: r.balance, delta, reason: note },
      }),
      (tx) =>
        adjustBalanceRow(tx, {
          tenantId,
          delta,
          note,
          settings,
          now: new Date(),
        }),
    );
    return { balance: sqlResult.balance, delta, lotId: sqlResult.lotId };
  }

  // ── Platform relay (§8.2) ───────────────────────────────────────────

  /**
   * Send one tenant email through the shared platform transport.
   * Consume + send in one flow: the balance is consumed first, then the
   * mail is sent from the shared EcoMate address with the tenant's store
   * name as the display name (own-domain sending is BYO-only — SPF/DKIM
   * would fail on the shared transport). A post-consume send failure is
   * NOT refunded (§8.2): the ledger shows the SEND and the failure is
   * logged; the operator adjustment path covers genuine platform-side
   * failures. Unconfigured platform SMTP is checked BEFORE consuming, so
   * it never eats balance.
   */
  async relaySend(input: {
    tenantId: string;
    to: string;
    subject: string;
    html?: string;
    text?: string;
    reference: string;
    replyTo?: string;
  }): Promise<{
    sent: boolean;
    reason?:
      | "email_balance_exhausted"
      | "saas_smtp_disabled"
      | "tenant_suspended"
      | "platform_smtp_unconfigured"
      | "send_failed";
    remaining: number;
  }> {
    const sqlGuard = await this.decisionRead("email-relay-guard", (tx) =>
      relayGuardRow(tx, input.tenantId, "saas_smtp"),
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
      };
    }
    // Platform-side kill switch: the saas_smtp setting must exist. (The
    // settings cache falls back to defaults when the row is missing, so
    // the row itself is checked here, not the cached value.)
    const settingExists =
      (sqlGuard.settingExists);
    if (!settingExists) {
      return {
        sent: false,
        reason: "saas_smtp_disabled",
        remaining: await this.spendableBalance(input.tenantId),
      };
    }
    if (!this.mail.isConfigured()) {
      return {
        sent: false,
        reason: "platform_smtp_unconfigured",
        remaining: await this.spendableBalance(input.tenantId),
      };
    }

    const consumed = await this.consume(input.tenantId, 1, input.reference);
    if (!consumed.allowed) {
      return {
        sent: false,
        reason: "email_balance_exhausted",
        remaining: consumed.remaining,
      };
    }

    try {
      await this.mail.sendRelay({
        to: input.to,
        subject: input.subject,
        html: input.html,
        text: input.text,
        fromName: tenant.name,
        replyTo: input.replyTo,
      });
    } catch (error) {
      this.logger.error(
        `SaaS relay send failed after consume for tenant ${input.tenantId} (ref ${input.reference}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return {
        sent: false,
        reason: "send_failed",
        remaining: consumed.remaining,
      };
    }

    // Metering is best-effort: a metering failure must never fail a
    // send that already went out.
    try {
      await this.recordSaasSend(input.tenantId);
    } catch (error) {
      this.logger.warn(
        `SaaS send metering failed for tenant ${input.tenantId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return { sent: true, remaining: consumed.remaining };
  }

  private async recordSaasSend(tenantId: string): Promise<void> {
    const date = dhakaDateOnly(new Date());
    await runEmailMoney(
      this.moneyDeps(),
      { systemJob: "email-record-saas-send" },
      {
        tenantId,
        action: "email.balance.meter",
        entity: "UsageDaily",
        entityId: tenantId,
        after: { metric: EMAILS_SENT_SAAS_METRIC, increment: 1 },
      },
      (tx) =>
        recordSaasSendRow(tx, {
          tenantId,
          date,
          metric: EMAILS_SENT_SAAS_METRIC,
          increment: 1,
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
    emailsExpired: number;
    tenantsAffected: number;
  }> {
    const result = await runEmailMoney(
      this.moneyDeps(),
      { systemJob: "email-balance-expire" },
      (r) => {
        const last = r.perTenant[r.perTenant.length - 1];
        return {
          tenantId: last.tenantId,
          action: "email.balance.expire",
          entity: "TenantEmailAccount",
          entityId: last.tenantId,
          after: {
            lotsExpired: last.lotsExpired,
            emailsExpired: last.emailsExpired,
          },
        };
      },
      (tx) => expireLotsRow(tx, { now, batchSize }),
    );
    return {
      lotsExpired: result.lotsExpired,
      emailsExpired: result.emailsExpired,
      tenantsAffected: result.tenantsAffected,
    };
  }

  /**
   * Warn tenants about lots expiring within warnDays — one warning
   * email per lot, deduped by an InvoiceReminder row (same
   * once-per-reference mechanism as invoice reminders). A failed mail
   * leaves no reminder row, so the next tick retries it.
   */
  async warnExpiringLots(
    now = new Date(),
    batchSize = 500,
  ): Promise<{ warningsSent: number }> {
    const settings = this.settings.getSaasSmtp();
    const warnDays = settings.expiry.warnDays;
    if (warnDays <= 0) return { warningsSent: 0 };
    const horizon = new Date(now.getTime() + warnDays * DAY_MS);
    // Platform P9-A: scan + dedupe + claim dual-path under
    // jobs.reads/jobs.sweeps (this is a billing-job sweep leg;
    // closures registered, flags OFF = Prisma byte-identical,
    // snapshot guards fail to Prisma).
    const jobsDeps = {
      platformDb: this.platformDb,
      
    };
    const lots = (await runJobsRead(jobsDeps, "email-balance-expiry", (tx) =>
          expiringEmailLots(tx, now, horizon, batchSize),
        ));
    let warningsSent = 0;
    for (const lot of lots) {
      if (lot.tenant.status === "DELETED" || !lot.expiresAt) continue;
      const sent = (await runJobsRead(jobsDeps, "email-balance-expiry", (tx) =>
            reminderExists(tx, lot.tenantId, EMAIL_EXPIRY_WARNING_KIND, lot.id),
          ));
      if (sent) continue;
      try {
        await this.mail.sendEmailExpiryWarning({
          to: lot.tenant.ownerEmail,
          tenantName: lot.tenant.name,
          emails: lot.emailsRemaining,
          expiresAt: lot.expiresAt,
        });
      } catch (error) {
        this.logger.warn(
          `Email expiry warning failed for lot ${lot.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      try {
        await runJobsSweep(
          jobsDeps,
          "email-balance-expiry",
          {
            tenantId: lot.tenantId,
            action: "billing.job.reminder",
            entity: "InvoiceReminder",
            entityId: null,
            after: { kind: EMAIL_EXPIRY_WARNING_KIND, referenceId: lot.id },
          },
          async (tx) => {
            const claimed = await claimReminder(tx, {
              tenantId: lot.tenantId,
              kind: EMAIL_EXPIRY_WARNING_KIND,
              referenceId: lot.id,
              now: new Date(),
            });
            if (!claimed) throw new ReminderAlreadyClaimedError();
            return true;
          },
        );
      } catch (error: any) {
        if (error instanceof ReminderAlreadyClaimedError) continue;
        // A concurrent tick warned first — the mail went out once
        // (or twice in the race window); the row now dedupes the rest.
        if (error?.code !== "P2002") throw error;
        continue;
      }
      warningsSent += 1;
    }
    return { warningsSent };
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
    const result = await runEmailMoney(
      this.moneyDeps(),
      { systemJob: "email-balance-reconcile" },
      (r) => ({
        action: "email.balance.reconcile",
        entity: "TenantEmailAccount",
        entityId: null,
        after: { checked: r.checked, drifted: r.drifted, drifts: r.drifts },
      }),
      (tx) => reconcileRow(tx, { batchSize, now: new Date() }),
    );
    for (const drift of result.drifts) {
      this.logger.error(
        `Email balance drift for tenant ${drift.tenantId}: cached ${drift.cached}, actual ${drift.actual} (delta ${drift.delta}); fixing the cache`,
      );
    }
    return { checked: result.checked, drifted: result.drifted };
  }
}
