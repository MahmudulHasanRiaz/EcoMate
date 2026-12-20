import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { OffersService } from "../billing/offers.service";
import * as bcrypt from "bcryptjs";
import { wholeDaysBetween } from "../billing/billing-dates";
import { InvoiceService } from "../billing/invoice.service";
import { AuditService } from "../common/audit.service";
import { PlatformMailService } from "../common/platform-mail.service";
import { TenantRefreshService } from "../common/tenant-refresh.service";
import {
  DomainConfigService,
  RESERVED_SLUGS,
} from "../config/domain-config.service";

import { EmailBalanceService } from "../email-balance/email-balance.service";
import { SmsBalanceService } from "../sms-balance/sms-balance.service";
import { parsePricingDocument } from "../pricing/pricing-document";
import { PricingEngine } from "../pricing/pricing-engine";
import { PricingService } from "../pricing/pricing.service";
import { ProvisioningService } from "../provisioning/provisioning.service";
import {
  DEFAULT_TRIAL_DAYS,
  SettingsService,
} from "../settings/settings.service";
import { formatDhakaDate } from "../usage/usage.limits";
import { randomUUID } from "node:crypto";
import { insertSignupRow } from "../signup/signup.secret.drizzle";
import { CancelTenantDto } from "./dto/cancel-tenant.dto";
import { ChangePlanDto } from "./dto/change-plan.dto";
import { CreateTenantDto } from "./dto/create-tenant.dto";
import { UpdateTenantMediaRetentionDto } from "./dto/update-tenant-media-retention.dto";
import {
  TENANT_STATUSES,
  UpdateTenantStatusDto,
} from "./dto/update-tenant-status.dto";

import { InjectPlatformDatabase, PlatformDatabaseService, mintOperatorContext, mintSystemContext, type PlatformPurpose, type PlatformRole, type PlatformTx } from "../database";
import { changePlanPrepareRows, detailTenant, latestProvisioningJob, listTenants, planVersionById, tenantById, tenantBySlug, tenantStatusCounts } from "./tenants.drizzle";
import { updateTenantMediaRetention } from "./tenants.writes.drizzle";
import { changePlanAuditDescriptor, changePlanRow, insertChangePlanAudit, runTenantsMoney, type ChangePlanCloseOut, type ChangePlanCloseOutSnapshot, type ChangePlanRowResult } from "./tenants.money.drizzle";
import { cancelTenantAuditDescriptor, cancelTenantRow, createTenantAuditDescriptor, createTenantRow, extendTenantTrialRow, extendTrialAuditDescriptor, insertUpdateTenantStatusAudit, runTenantsLifecycle, updateTenantStatusAuditDescriptor, updateTenantStatusRow, type CancelTenantResult, type ExtendTrialResult, type UpdateTenantStatusResult } from "./tenants.lifecycle.drizzle";

/** Authenticated operator identity for dual-path context minting. */
export interface TenantActor {
  id: string;
  role: string;
}

/**
 * Opaque prepare result for the P9-C changePlanRow adapter
 * (billing/change-plan-row.ts): metered close-out + the
 * subscription snapshot it was computed from, the operation
 * instant, and the tax snapshot. Callers pass it back unread.
 */
export interface PreparedChangePlanRow {
  closeOut: ChangePlanCloseOut | null;
  closeOutFor: ChangePlanCloseOutSnapshot | null;
  now: Date;
  tax: { ratePercent: number; inclusive: boolean };
}

@Injectable()
export class TenantsService {
  private readonly logger = new Logger(TenantsService.name);

  constructor(
    
    private readonly domainConfig: DomainConfigService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly invoices: InvoiceService,
    private readonly mail: PlatformMailService,
    private readonly refresh: TenantRefreshService,
    // ProvisioningModule is @Global(), so no module wiring is needed.
    private readonly provisioning: ProvisioningService,
    private readonly pricing: PricingService,
    private readonly emailBalance: EmailBalanceService,
    private readonly smsBalance: SmsBalanceService,
    // @Optional: older specs construct without offers; a couponCode
    // then fails closed instead of being silently ignored.
    // BillingModule (already imported by TenantsModule) provides it.
    @Optional() private readonly offers?: OffersService,
    // Platform P2-A dual-path (see tenantsReadsEnabled). Optional for
    // direct-construction specs; Nest injects once the coordinator
    // wires the database/flags modules into TenantsModule.
    
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
  ) {}

  // Platform P2-A dual-path (tenants.reads; flag OFF = Prisma
  // byte-identical). Optional deps: direct-construction specs and
  // the current module wiring leave them undefined, so Prisma serves
  // everything until the coordinator imports PlatformDatabaseModule +
  // ClosureFlagsModule (leads stance) and registers the
  // 'tenants.reads' closure + 'tenants.read' purpose (registry /
  // purposes / env are coordinator-owned; casts below are the TODO
  // markers). Pure read endpoints (list/detail) fail closed without
  // an operator actor when the flag is on (leads pattern); mixed-
  // caller pre-write reads (jobs call updateStatus with no actor)
  // stay on Prisma when no actor is present rather than breaking
  // system callers — coordinator may add a system purpose later.
  

  

  private operatorCtx(actor: TenantActor | undefined) {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException(
        "Operator identity is required for this read",
      );
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: "tenants.read",
      operationClass: "read",
    });
  }

  private sqlRead<T>(
    actor: TenantActor | undefined,
    fn: (tx: PlatformTx) => Promise<T>,
  ): Promise<T> {
    return this.platformDb!.withPlatform(this.operatorCtx(actor), fn);
  }

  

  private writeCtx(actor: TenantActor | undefined) {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException(
        "Operator identity is required for this write",
      );
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: "tenants.write" as PlatformPurpose,
      operationClass: "write",
    });
  }

  /**
   * TenantDomain.verificationToken is a secret: the Drizzle
   * tenants.reads leg never selects it (emits null), so the Prisma
   * leg redacts it to null too — parity without exposure
   * (shadow-replay run94 detail.domains[*].verificationToken
   * null!=string). The console DNS-token UI reads the domains
   * endpoints (domains.secret), never list/detail/summary.
   */
  private redactDomainTokens<T extends { domains?: unknown }>(tenant: T): T {
    if (!Array.isArray(tenant.domains)) return tenant;
    return {
      ...tenant,
      domains: tenant.domains.map((domain) =>
        domain && typeof domain === "object"
          ? { ...(domain as Record<string, unknown>), verificationToken: null }
          : domain,
      ),
    };
  }

  async list(
    query: {
      page?: string;
      limit?: string;
      status?: string;
      search?: string;
    },
    actor?: TenantActor,
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    // Raw enum query param: validate against the allowlist before
    // either path (billing.service pattern), never a Prisma/PG 500.
    let status: string | undefined;
    if (query.status) {
      status = query.status.toUpperCase();
      if (!(TENANT_STATUSES as readonly string[]).includes(status)) {
        throw new BadRequestException("Unknown tenant status");
      }
    }
    const { data, total } = await this.sqlRead(actor, (tx) =>
      listTenants(tx, {
        page,
        limit,
        status,
        search: query.search,
      }),
    );
    return {
      data,
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  /** Overview dashboard: status counts + recent tenants in one call. */
  async summary(actor?: TenantActor) {
    const { grouped, recent } = await this.sqlRead(actor, async (tx) => {
      const grouped = await tenantStatusCounts(tx);
      const { data } = await listTenants(tx, { page: 1, limit: 8 });
      return { grouped, recent: data };
    });
    const counts: Record<string, number> = {};
    let total = 0;
    for (const row of grouped) {
      counts[row.status] = row.count;
      total += row.count;
    }
    return {
      total,
      counts,
      recent: recent.map((tenant) => this.redactDomainTokens(tenant as any)),
    };
  }
  async detail(id: string, actor?: TenantActor) {
    const tenant = await this.sqlRead(actor, (tx) => detailTenant(tx, id));
    if (!tenant) throw new NotFoundException("Tenant not found");
    return tenant;
  }

  async create(dto: CreateTenantDto, actorId?: string, actor?: TenantActor) {
    const slug = dto.slug.trim().toLowerCase();
    if (RESERVED_SLUGS.has(slug)) {
      throw new BadRequestException("This slug is reserved");
    }

    const existing = (await this.sqlRead(actor, (tx) => tenantBySlug(tx, slug)));
    if (existing) throw new ConflictException("Tenant slug already exists");

    const planVersion: any = dto.planVersionId
      ? (await this.sqlRead(actor, (tx) =>
            planVersionById(tx, dto.planVersionId as string),
          ))
      : null;
    if (dto.planVersionId && !planVersion) {
      throw new NotFoundException("Plan version not found");
    }

    const primaryDomain = this.domainConfig.getConfig().primaryDomain;
    const now = new Date();
    let defaultTrialDays = DEFAULT_TRIAL_DAYS;
    try {
      defaultTrialDays = this.settings.getTrialDefaults().trialDays;
    } catch {
      // Settings unavailable: fall back to the hardcoded default.
    }
    const trialDays =
      dto.trialDays ?? planVersion?.trialDays ?? defaultTrialDays;
    const trialEndsAt = new Date(now.getTime() + trialDays * 86_400_000);
    // With an owner password the tenant is provisioned immediately (below):
    // it starts PROVISIONING and the provisioning run flips it to TRIAL on
    // success — or leaves it PROVISIONING with a FAILED job on failure, so
    // the operator can retry. Without a password the old behaviour stands
    // (TRIAL/PENDING_VERIFICATION, unprovisioned).
    const shouldProvision = !!dto.ownerPassword;
    const status = shouldProvision
      ? "PROVISIONING"
      : planVersion
        ? "TRIAL"
        : "PENDING_VERIFICATION";

    // Packet32-D dual-path (tenants.lifecycle; flag OFF or no
    // operator actor = Prisma byte-identical below). Tenant +
    // domain + subscription in one tx, D1 tenant.create audit
    // in-tx; grants/provisioning post-commit as today.
    const lifecycleDeps = {
      platformDb: this.platformDb,
      
    };
    const newTenantId = randomUUID();
    const tenant: any =
      (actor?.id && actor?.role)
        ? await runTenantsLifecycle(
            lifecycleDeps,
            { actor, tenantId: newTenantId },
            (t: Record<string, unknown>) => createTenantAuditDescriptor(t),
            (tx) =>
              createTenantRow(tx, {
                id: newTenantId,
                slug,
                name: dto.name,
                ownerEmail: dto.ownerEmail.trim().toLowerCase(),
                ownerPhone: dto.ownerPhone,
                status,
                planVersionId: planVersion?.id ?? null,
                trialEndsAt,
                currentPeriodStart: planVersion ? now : null,
                currentPeriodEnd: planVersion ? trialEndsAt : null,
                host: `${slug}.${primaryDomain}`,
                baseDomain: primaryDomain,
                subscription: planVersion
                  ? {
                      planVersionId: planVersion.id,
                      currentPeriodStart: now,
                      currentPeriodEnd: trialEndsAt,
                      trialEndsAt,
                      freePeriodsRemaining:
                        parsePricingDocument(planVersion.pricing)
                          .freeMonths ?? 0,
                      entitlementsSnapshot: {
                        features: planVersion.features,
                        limits: planVersion.limits,
                        trialEndsAt: trialEndsAt.toISOString(),
                      },
                    }
                  : null,
                now,
              }),
          )
        : (() => { throw new BadRequestException("Operator identity is required"); })();
    if (!((actor?.id && actor?.role))) {
      await this.audit.record({
        actorId,
        tenantId: tenant.id,
        action: "tenant.create",
        entity: "Tenant",
        entityId: tenant.id,
        after: { slug, name: tenant.name, status: tenant.status },
      });
    }
    return this.afterTenantCreate(tenant, dto, slug, shouldProvision, actorId, actor, now);
  }

  private async afterTenantCreate(
    tenant: any,
    dto: CreateTenantDto,
    slug: string,
    shouldProvision: boolean,
    actorId: string | undefined,
    actor: TenantActor | undefined,
    now: Date,
  ) {
    // Free email starter grant (§6): once per tenant, idempotent — the
    // provisioning run calls the same grant, so a tenant created with a
    // password is granted here and the provisioning call is a no-op.
    // Best-effort with a loud log: a grant failure must never fail the
    // tenant create (the operator can grant the same count via the
    // console balance adjustment).
    try {
      await this.emailBalance.grantFreeAllowance(tenant.id);
    } catch (err) {
      this.logger.error(
        `Free email grant failed for tenant ${slug}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    // Free SMS starter grant: same idempotency + best-effort posture.
    try {
      await this.smsBalance.grantFreeAllowance(tenant.id);
    } catch (err) {
      this.logger.error(
        `Free SMS grant failed for tenant ${slug}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    if (!shouldProvision) return tenant;

    // Provision through the SAME path as a verified public signup: create a
    // synthetic VERIFIED signup request (the operator has already verified
    // the owner by creating the tenant) and run the provisioning job
    // synchronously so the operator gets the definitive outcome. The job's
    // ensureTenant reuses this tenant (same slug + owner email), and run()
    // flips the tenant to TRIAL + the primary domain to ACTIVE on success.
    // The welcome email is best-effort inside run() — provisioning still
    // succeeds when SMTP is unconfigured.
    const passwordHash = await bcrypt.hash(dto.ownerPassword as string, 12);
    // Packet32-D: synthetic VERIFIED signup carries passwordHash,
    // so it converts under signup.secret (job signup-create,
    // D1 presence-only audit), never tenants.lifecycle. Separate
    // commit, same atomicity as Prisma. Flag OFF = Prisma.
    const signup: { id: string } =
      (await this.platformDb!.withPlatform(
            mintSystemContext({
              job: "signup-create",
              purpose: "signup.secret.write" as PlatformPurpose,
              operationClass: "write",
            }),
            (tx) =>
              insertSignupRow(tx, {
                tenantName: tenant.name,
                slug,
                ownerEmail: tenant.ownerEmail,
                ownerPhone: tenant.ownerPhone ?? null,
                intent: "trial",
                planSlug: null,
                billingMonths: null,
                modules: [],
                couponCode: null,
                passwordHash,
                status: "VERIFIED",
                verificationTokenHash: null,
                verificationExpiresAt: null,
                verifiedAt: now,
                ipAddress: null,
                userAgent: null,
                now,
              }),
            {
              audit: (r: { id: string }) => ({
                action: "signup.create",
                entity: "SignupRequest",
                entityId: r.id,
                tenantId: tenant.id,
                after: { slug, status: "VERIFIED", synthetic: true },
              }),
            },
          ));
    const job = await this.provisioning.startForSignup(
      signup.id,
      dto.ownerPassword,
    );
    await this.audit.record({
      actorId,
      tenantId: tenant.id,
      action: "tenant.provisioning",
      entity: "Tenant",
      entityId: tenant.id,
      after: job
        ? {
            jobId: job.id,
            status: job.status,
            step: job.step,
            error: job.error ?? null,
          }
        : { status: "NOT_STARTED" },
    });

    // Re-fetch so the caller sees the post-run status (TRIAL on success,
    // PROVISIONING with the FAILED job on failure) instead of the
    // pre-provisioning snapshot.
    return this.detail(tenant.id, actor);
  }

  /**
   * Retry the tenant's latest provisioning job (F1). Only FAILED/PENDING
   * jobs re-run — a SUCCEEDED job is returned as-is, and a tenant with no
   * job (created without a password) gets a clear 400 instead of a silent
   * no-op.
   */
  /** Repair owner identity (central user/org/member) + relink + probe. */
  async repairOwner(id: string, ownerPassword?: string, actorId?: string) {
    const result = await this.provisioning.repairOwner(id, ownerPassword);
    await this.audit.record({
      actorId,
      tenantId: id,
      action: "tenant.owner.repair",
      entity: "Tenant",
      entityId: id,
      after: { slug: result.slug, ready: result.ready },
    });
    return result;
  }

  async retryProvisioning(id: string, actorId?: string, actor?: TenantActor) {
    const tenant = (await this.sqlRead(actor, (tx) => tenantById(tx, id)));
    if (!tenant) throw new NotFoundException("Tenant not found");
    const job: any = (await this.sqlRead(actor, (tx) => latestProvisioningJob(tx, id)));
    if (!job) {
      throw new BadRequestException(
        "This tenant has no provisioning job to retry",
      );
    }
    if (job.status === "SUCCEEDED") return job;
    const retried = await this.provisioning.retry(job.id);
    await this.audit.record({
      actorId,
      tenantId: id,
      action: "tenant.provisioning.retry",
      entity: "Tenant",
      entityId: id,
      after: {
        jobId: job.id,
        status: retried?.status ?? null,
        step: retried?.step ?? null,
      },
    });
    return retried;
  }

  /**
   * Operator (or job) status change. The subscription follows the tenant:
   * SUSPENDED/CANCELLED/PAST_DUE move both, and reactivating a suspended
   * tenant restores a suspended subscription to ACTIVE. Suspension and
   * reactivation emails go out here, so the jobs get them for free by
   * calling this method. A status change is pushed to the tenant backend
   * (best-effort) because the backend's subscription guard reads it.
   */
  async updateStatus(
    id: string,
    dto: UpdateTenantStatusDto,
    actorId?: string,
    actor?: TenantActor,
    systemJob?: string,
  ) {
    // Platform P10-D dual-path (tenants.lifecycle; flag OFF =
    // Prisma byte-identical below). Whole-op in one withPlatform
    // tx via updateTenantStatusRow — the Tx form whose absence
    // pinned the billing-job callers (grace suspend/cancel,
    // trial-plan suspend). Operator identity when threaded;
    // SYSTEM identity naming the job otherwise. D1 audit in-tx;
    // mail + refresh post-commit. See
    // tenants.lifecycle.drizzle.ts header for coordinator
    // registration (closure + purpose + env, shared files).
    const result = await runTenantsLifecycle(
      { platformDb: this.platformDb,  },
      { actor, job: systemJob, tenantId: id },
      (r: UpdateTenantStatusResult) =>
        updateTenantStatusAuditDescriptor(r),
      (tx) =>
        updateTenantStatusRow(tx, id, {
          status: dto.status,
          reason: dto.reason,
        }),
    );
    await this.statusSideEffects(
      {
        status: result.beforeStatus,
        slug: result.slug,
        name: result.name,
        ownerEmail: result.ownerEmail,
      },
      dto,
    );
    return result.tenant;
  }

  /** Post-commit status mail + entitlement refresh (both paths). */
  private async statusSideEffects(
    tenant: {
      status: string;
      slug: string;
      name: string;
      ownerEmail: string;
    },
    dto: UpdateTenantStatusDto,
  ): Promise<void> {
    try {
      if (dto.status === "SUSPENDED" && tenant.status !== "SUSPENDED") {
        await this.mail.sendSuspension({
          to: tenant.ownerEmail,
          tenantName: tenant.name,
          reason: dto.reason,
        });
      } else if (
        dto.status === "ACTIVE" &&
        (tenant.status === "SUSPENDED" || tenant.status === "PAST_DUE")
      ) {
        await this.mail.sendReactivation({
          to: tenant.ownerEmail,
          tenantName: tenant.name,
        });
      }
    } catch (error) {
      this.logger.warn(
        `Status email failed for ${tenant.slug}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const pushed = await this.refresh.pushRefresh(tenant.slug);
    if (!pushed.ok) {
      this.logger.warn(
        `Entitlement refresh push failed for ${tenant.slug}: ${pushed.error}`,
      );
    }
  }

  /**
   * P10-D Tx-form adapter: whole status transition on the
   * CALLER's PlatformTx (composition inside a job sweep tx).
   * The audit descriptor lands as an extra in-tx row; mail +
   * refresh return as afterCommit for the caller to run
   * post-commit (external legs never run inside a tx).
   */
  async updateStatusRow(
    tx: PlatformTx,
    id: string,
    dto: UpdateTenantStatusDto,
    actorId?: string,
  ): Promise<{
    result: UpdateTenantStatusResult;
    afterCommit: () => Promise<void>;
  }> {
    const result = await updateTenantStatusRow(tx, id, {
      status: dto.status,
      reason: dto.reason,
    });
    await insertUpdateTenantStatusAudit(tx, result, actorId);
    return {
      result,
      afterCommit: () =>
        this.statusSideEffects(
          {
            status: result.beforeStatus,
            slug: result.slug,
            name: result.name,
            ownerEmail: result.ownerEmail,
          },
          dto,
        ),
    };
  }

  /**
   * Per-tenant media retention override (Slice 3). Null clears the
   * override (inherit plan > 30-day default). A set value must extend
   * retention (30–3650 days); the DTO enforces the range, this method
   * re-checks so direct callers cannot shorten retention below the
   * default either. Takes effect on the backend's next cleanup run —
   * the backend resolves it per tenant through the internal endpoint,
   * so no refresh push is needed.
   */
  async updateMediaRetention(
    id: string,
    dto: UpdateTenantMediaRetentionDto,
    actorId?: string,
    actor?: TenantActor,
  ) {
    const { tenant } = await this.platformDb!.withPlatform(
      this.writeCtx(actor),
      (tx) =>
        updateTenantMediaRetention(tx, id, dto.mediaRetentionDays ?? null),
      {
        // D1: facade inserts this in-tx; no audit.record here.
        audit: (result) => ({
          action: "tenant.media-retention.update",
          entity: "Tenant",
          entityId: id,
          tenantId: id,
          before: result.before,
          after: {
            mediaRetentionDays: result.tenant.mediaRetentionDays ?? null,
          },
        }),
      },
    );
    return tenant;
  }

  /**
   * Cancel a tenant. At period end (default): access continues until the
   * current period ends, then the cancel-at-period-end job cancels it.
   * Immediate: tenant + subscription are CANCELLED now.
   */
  async cancel(
    id: string,
    dto: CancelTenantDto,
    actorId?: string,
    actor?: TenantActor,
  ) {
    // Packet33-C dual-path (tenants.lifecycle; flag OFF or no
    // operator actor = Prisma byte-identical below). Whole-op
    // in one tx, D1 tenant.cancel audit in-tx.
    const lifecycleDeps = {
      platformDb: this.platformDb,
      
    };
    return runTenantsLifecycle(
      lifecycleDeps,
      { actor, tenantId: id },
      (r: CancelTenantResult) => cancelTenantAuditDescriptor(r),
      (tx) => cancelTenantRow(tx, id, dto.atPeriodEnd ?? true),
    );
  }

  async extendTrial(
    id: string,
    days: number,
    actorId?: string,
    actor?: TenantActor,
  ) {
    // Packet33-C dual-path (tenants.lifecycle; flag OFF or no
    // operator actor = Prisma byte-identical below). Tenant +
    // subscription trial dates in one tx, D1 audit in-tx.
    const lifecycleDeps = {
      platformDb: this.platformDb,
      
    };
    const result = await runTenantsLifecycle(
      lifecycleDeps,
      { actor, tenantId: id },
      (r: ExtendTrialResult) => extendTrialAuditDescriptor(r),
      (tx) => extendTenantTrialRow(tx, id, days),
    );
    return result.tenant;
  }

  

  /**
   * Plan change with effective dates and proration (manual credit first).
   *
   * immediate: the unused portion of the current paid period becomes a
   * credit note (no automatic refunds — the credit applies to the next
   * invoice), the version switches now, a new period starts, and the new
   * plan is invoiced (the credit applies to that invoice). Trial
   * subscriptions switch version with no proration and no invoice.
   *
   * next_period: nothing switches yet — the change is recorded as pending
   * and the renewal job applies it at period end.
   */
  async changePlan(
    id: string,
    dto: ChangePlanDto,
    actorId?: string,
    actor?: TenantActor,
  ) {
    // Platform P9-B dual-path (tenants.money; flag OFF = Prisma
    // byte-identical below). Whole-op in one withPlatform tx via
    // changePlanRow; the metered close-out (external usage fetch)
    // is prepared before the tx. See tenants.money.drizzle.ts
    // header for coordinator registration + flip gates (PCR apply
    // / quotes accept actor threading).
    return this.changePlanSql(id, dto, actor ?? { id: actorId ?? "", role: "" });
  }

  /**
   * tenants.money whole-op (P9-B): validation-order pre-reads +
   * metered close-out preparation (external usage fetch, outside
   * any tx — a failed fetch aborts before writes, as on Prisma),
   * then ONE withPlatform money tx running changePlanRow with the
   * D1 audit descriptor. Refresh push post-commit (immediate
   * only, Prisma parity). Return shapes match the Prisma path.
   */
  private async changePlanSql(
    id: string,
    dto: ChangePlanDto,
    actor: TenantActor,
  ) {
    const prepared = await this.prepareChangePlan(id, dto);
    const result = await runTenantsMoney(
      {
        platformDb: this.platformDb,
        
      },
      actor,
      (r: ChangePlanRowResult) => changePlanAuditDescriptor(r),
      (tx) =>
        changePlanRow(
          tx,
          id,
          {
            planVersionId: dto.planVersionId,
            effectiveAt: dto.effectiveAt,
            keepAddOnIds: dto.keepAddOnIds,
            couponCode: dto.couponCode,
            couponsAvailable: !!this.offers,
            tax: prepared.tax,
            closeOut: prepared.closeOut,
            closeOutFor: prepared.closeOutFor,
            now: prepared.now,
          },
          actor,
        ),
    );

    if (result.effectiveAt === "next_period") {
      return {
        ...result.tenant,
        pendingPlanVersionId: result.pendingPlanVersionId,
        pendingPlanEffectiveAt: result.pendingPlanEffectiveAt,
        keptAddOns: result.keptAddOns,
      };
    }
    const pushed = await this.refresh.pushRefresh(result.slug);
    if (!pushed.ok) {
      this.logger.warn(
        `Entitlement refresh push failed for ${result.slug}: ${pushed.error}`,
      );
    }
    return {
      ...result.tenant,
      prorationCredit: result.prorationCredit,
      invoice: result.invoice,
      usageInvoice: result.usageInvoice,
      keptAddOns: result.keptAddOns,
    };
  }

  /**
   * P9-C adapter, prepare leg (billing/change-plan-row.ts):
   * PCR apply / quotes accept run this BEFORE opening their
   * money tx. Validation-order pre-reads (same errors/messages
   * as changePlan) + metered close-out external fetch + tax
   * snapshot; the returned opaque value is passed back into
   * changePlanRow(tx, ...) inside the caller's tx, which
   * re-validates everything against the locked rows — a drift
   * between prepare and tx conflicts, never bills stale usage.
   */
  async prepareChangePlanRow(
    tenantId: string,
    input: {
      planVersionId: string;
      effectiveAt?: "immediate" | "next_period";
      keepAddOnIds?: string[];
      couponCode?: string;
    },
    _actorId?: string,
  ): Promise<PreparedChangePlanRow> {
    return this.prepareChangePlan(tenantId, input);
  }

  /**
   * P9-C adapter, tx leg (billing/change-plan-row.ts): the
   * whole plan change on the CALLER's PlatformTx — no own tx,
   * no Prisma, no external call, no tx-split. Batch B's free
   * changePlanRow does the money work; its main audit descriptor
   * lands as an extra in-tx AuditLog row (the caller's facade
   * descriptor covers the PCR-applied / quote-accepted row);
   * the entitlement refresh returns as afterCommit for the
   * caller to run post-COMMIT (immediate only, Prisma parity;
   * non-throwing). Without `prepared`, a metered close-out that
   * turns out to be required fails closed in-tx (Conflict,
   * retry) — usage is never fetched inside the tx and never
   * silently skipped. Actor attribution is actorId (PLATFORM);
   * identity/role were proven by the caller's operator money
   * context mint.
   */
  async changePlanRow(
    tx: PlatformTx,
    tenantId: string,
    input: {
      planVersionId: string;
      effectiveAt?: "immediate" | "next_period";
      keepAddOnIds?: string[];
      couponCode?: string;
    },
    actorId?: string,
    prepared?: unknown,
  ): Promise<ChangePlanRowResult & { afterCommit?: () => Promise<void> }> {
    const prep = prepared as PreparedChangePlanRow | undefined;
    const tax = prep?.tax ?? this.settings.getTax();
    const result = await changePlanRow(
      tx,
      tenantId,
      {
        planVersionId: input.planVersionId,
        effectiveAt: input.effectiveAt,
        keepAddOnIds: input.keepAddOnIds,
        couponCode: input.couponCode,
        couponsAvailable: !!this.offers,
        tax: { ratePercent: tax.ratePercent, inclusive: tax.inclusive },
        // Prepared: null = prepared/none needed. Unprepared:
        // undefined, so batch B fails closed if a close-out is
        // required (see header).
        closeOut: prep ? prep.closeOut : undefined,
        closeOutFor: prep?.closeOutFor ?? null,
        now: prep?.now,
      },
      { id: actorId ?? null },
    );
    await insertChangePlanAudit(tx, result, { id: actorId ?? null });
    return {
      ...result,
      afterCommit:
        result.effectiveAt === "immediate"
          ? async () => {
              try {
                const pushed = await this.refresh.pushRefresh(result.slug);
                if (!pushed.ok) {
                  this.logger.warn(
                    `Entitlement refresh push failed for ${result.slug}: ${pushed.error}`,
                  );
                }
              } catch (err) {
                this.logger.warn(
                  `Entitlement refresh push failed for ${result.slug}: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
          : undefined,
    };
  }

  /**
   * Shared prepare recipe for changePlanSql + the P9-C adapter:
   * validation-order pre-reads, then the metered close-out
   * (external usage fetch) computed from the pre-read snapshot.
   * One `now` for the whole op, as Prisma's single instant.
   */
  private async prepareChangePlan(
    id: string,
    dto: {
      planVersionId: string;
      effectiveAt?: "immediate" | "next_period";
      keepAddOnIds?: string[];
      couponCode?: string;
    },
  ): Promise<PreparedChangePlanRow> {
    const { tenant, planVersion, subscription } = (await this.platformDb!.withPlatform(
      mintSystemContext({
        job: "change-plan-prepare",
        purpose: "tenants.read",
        operationClass: "read",
      }),
      (tx) => changePlanPrepareRows(tx, id, dto.planVersionId),
    )) as any;
    if (!tenant) throw new NotFoundException("Tenant not found");
    if (!planVersion) throw new NotFoundException("Plan version not found");
    if (planVersion.archivedAt) {
      throw new BadRequestException("This plan version is archived");
    }
    const now = new Date();
    const effectiveAt = dto.effectiveAt ?? "immediate";
    if (effectiveAt === "next_period" && dto.couponCode) {
      throw new BadRequestException(
        "A coupon plan change must apply immediately, not next period",
      );
    }
    if (effectiveAt === "next_period") {
      if (!subscription) {
        throw new BadRequestException(
          "This tenant has no subscription to schedule a plan change for",
        );
      }
      if (subscription.status === "CANCELLED") {
        throw new BadRequestException("This subscription is cancelled");
      }
    }

    let closeOut: ChangePlanCloseOut | null = null;
    let closeOutFor: ChangePlanCloseOutSnapshot | null = null;
    const oldPricing = subscription
      ? parsePricingDocument(subscription.planVersion.pricing)
      : null;
    if (
      effectiveAt === "immediate" &&
      subscription &&
      oldPricing?.metering &&
      subscription.status !== "TRIAL" &&
      subscription.currentPeriodEnd > now
    ) {
      const resolved = await this.pricing.resolveForSubscription(
        subscription.id,
        subscription.planVersion,
      );
      const usage = await this.pricing.fetchPeriodUsage(
        id,
        tenant.slug,
        subscription.currentPeriodStart,
        now,
      );
      const totalDays = Math.max(
        1,
        wholeDaysBetween(
          subscription.currentPeriodStart,
          subscription.currentPeriodEnd,
        ),
      );
      const usedDays = wholeDaysBetween(subscription.currentPeriodStart, now);
      const computed = PricingEngine.compute({
        pricing: {
          ...resolved.pricing,
          baseFee: { amount: 0, currency: "BDT" },
        },
        sources: resolved.sources,
        addOns: resolved.addOns.map((addOn) => ({
          ...addOn,
          baseFee: 0,
        })),
        usage,
        period: { start: subscription.currentPeriodStart, end: now },
        planName: subscription.planVersion.plan.name,
        intervalLabel: "metered usage",
        periodLabel: `${formatDhakaDate(subscription.currentPeriodStart)} to ${formatDhakaDate(now)}`,
        minimumProrationFactor: usedDays / totalDays,
      });
      if (computed.total > 0) {
        closeOut = {
          lines: computed.lines,
          total: computed.total,
          trace: computed.trace as unknown as Record<string, unknown>,
        };
        closeOutFor = {
          subscriptionId: subscription.id,
          planVersionId: subscription.planVersionId,
          currentPeriodStart: subscription.currentPeriodStart,
          currentPeriodEnd: subscription.currentPeriodEnd,
        };
      }
    }

    const tax = this.settings.getTax();
    return {
      closeOut,
      closeOutFor,
      now,
      tax: { ratePercent: tax.ratePercent, inclusive: tax.inclusive },
    };
  }

  
}
