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
import { addInterval, wholeDaysBetween } from "../billing/billing-dates";
import { InvoiceService } from "../billing/invoice.service";
import { AuditService } from "../common/audit.service";
import { PlatformMailService } from "../common/platform-mail.service";
import { TenantRefreshService } from "../common/tenant-refresh.service";
import {
  DomainConfigService,
  RESERVED_SLUGS,
} from "../config/domain-config.service";
import { PlatformPrismaService } from "../prisma/prisma.service";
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
import {
  MAX_MEDIA_RETENTION_DAYS,
  MIN_MEDIA_RETENTION_DAYS,
} from "../retention/retention";
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PLATFORM_CLOSURE_REGISTRY,
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
  type PlatformClosureKey,
  type PlatformPurpose,
  type PlatformRole,
  type PlatformTx,
} from "../database";
import {
  detailTenant,
  latestProvisioningJob,
  listTenants,
  planVersionById,
  subscriptionByTenantId,
  tenantById,
  tenantBySlug,
} from "./tenants.drizzle";
import { updateTenantMediaRetention } from "./tenants.writes.drizzle";
import {
  changePlanAuditDescriptor,
  changePlanRow,
  insertChangePlanAudit,
  runTenantsMoney,
  tenantsMoneyEnabled,
  type ChangePlanCloseOut,
  type ChangePlanCloseOutSnapshot,
  type ChangePlanRowResult,
} from "./tenants.money.drizzle";
import {
  cancelTenantAuditDescriptor,
  cancelTenantRow,
  createTenantAuditDescriptor,
  createTenantRow,
  extendTenantTrialRow,
  extendTrialAuditDescriptor,
  insertUpdateTenantStatusAudit,
  runTenantsLifecycle,
  tenantsLifecycleEnabled,
  updateTenantStatusAuditDescriptor,
  updateTenantStatusRow,
  type CancelTenantResult,
  type ExtendTrialResult,
  type UpdateTenantStatusResult,
} from "./tenants.lifecycle.drizzle";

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
    private readonly prisma: PlatformPrismaService,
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
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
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
  private tenantsReadsEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags?.isEnabled("tenants.reads")
    );
  }

  private useSql(actor?: TenantActor): boolean {
    return !!(actor?.id && actor?.role && this.tenantsReadsEnabled());
  }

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

  /**
   * Platform P5-B dual-path writes (flag OFF = Prisma byte-identical
   * below). SAFE SUBSET ONLY: updateMediaRetention — see
   * tenants.writes.drizzle.ts header for the full census/pinned
   * list (create, lifecycle/status incl. PAYMENT_PENDING,
   * extendTrial, cancel, changePlan money, external/secret ops,
   * export/purge all stay Prisma).
   * COORDINATOR INTEGRATION (shared files, not edited here):
   * register closure 'tenants.writes' + env pass-throughs OFF
   * (PLATFORM_DRIZZLE_CLOSURE_TENANTS_WRITES), purpose
   * 'tenants.write' (roles SUPERADMIN/BILLING — the sole converted
   * endpoint's controller roles; widen only with a reviewed
   * conversion of a SUPPORT endpoint; default operationClass
   * 'write'; context.ts allowlist ['write']). The registry guard
   * keeps writes on Prisma until registration lands; the casts
   * below compile pre-registration and are removable once
   * registered.
   */
  private tenantsWritesEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags &&
      "tenants.writes" in PLATFORM_CLOSURE_REGISTRY &&
      this.closureFlags.isEnabled("tenants.writes" as PlatformClosureKey)
    );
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
    if (this.tenantsReadsEnabled()) {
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
    const search = query.search?.trim();

    // The console-inbox system tenant is not a customer: never listed.
    const where: any = { isSystem: false };
    if (status) where.status = status;
    if (search) {
      where.OR = [
        { name: { contains: search, mode: "insensitive" } },
        { slug: { contains: search, mode: "insensitive" } },
        { ownerEmail: { contains: search, mode: "insensitive" } },
      ];
    }

    const [data, total] = await this.prisma.$transaction([
      this.prisma.tenant.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
        include: {
          domains: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
          planVersion: true,
          subscription: { include: { planVersion: true } },
        },
      }),
      this.prisma.tenant.count({ where }),
    ]);

    return {
      data: data.map((tenant) => this.redactDomainTokens(tenant)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /** Overview dashboard: status counts + recent tenants in one call. */
  async summary() {
    const where = { isSystem: false };
    const [grouped, recent] = await Promise.all([
      this.prisma.tenant.groupBy({
        by: ["status"],
        where,
        _count: { _all: true },
      }),
      this.prisma.tenant.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 8,
        include: {
          domains: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
          planVersion: true,
          subscription: { include: { planVersion: true } },
        },
      }),
    ]);
    const counts: Record<string, number> = {};
    let total = 0;
    for (const row of grouped) {
      counts[row.status] = row._count._all;
      total += row._count._all;
    }
    return {
      total,
      counts,
      recent: recent.map((tenant) => this.redactDomainTokens(tenant)),
    };
  }

  async detail(id: string, actor?: TenantActor) {
    if (this.tenantsReadsEnabled()) {
      const tenant = await this.sqlRead(actor, (tx) => detailTenant(tx, id));
      if (!tenant) throw new NotFoundException("Tenant not found");
      return tenant;
    }
    const tenant = await this.prisma.tenant.findUnique({
      where: { id },
      include: {
        domains: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
        // External-store bindings drive the console's External Stores
        // panel (Phase 9 §6.2) — same shape as the domains include.
        externalStoreBindings: { orderBy: [{ createdAt: "asc" }, { storeId: "asc" }] },
        planVersion: true,
        subscription: { include: { planVersion: true } },
        invoices: { orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 20 },
        // The latest provisioning job drives the console's provisioning
        // status banner + retry button (F1).
        provisioningJobs: { orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 1 },
        _count: { select: { invoices: true, payments: true } },
      },
    });
    if (!tenant) throw new NotFoundException("Tenant not found");
    return this.redactDomainTokens(tenant);
  }

  async create(dto: CreateTenantDto, actorId?: string, actor?: TenantActor) {
    const slug = dto.slug.trim().toLowerCase();
    if (RESERVED_SLUGS.has(slug)) {
      throw new BadRequestException("This slug is reserved");
    }

    const existing = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => tenantBySlug(tx, slug))
      : await this.prisma.tenant.findUnique({ where: { slug } });
    if (existing) throw new ConflictException("Tenant slug already exists");

    const planVersion: any = dto.planVersionId
      ? this.useSql(actor)
        ? await this.sqlRead(actor, (tx) =>
            planVersionById(tx, dto.planVersionId as string),
          )
        : await this.prisma.planVersion.findUnique({
            where: { id: dto.planVersionId },
          })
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
      closureFlags: this.closureFlags,
    };
    const newTenantId = randomUUID();
    const tenant: any =
      actor?.id && actor?.role && tenantsLifecycleEnabled(lifecycleDeps)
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
        : await this.prismaCreateTenant(
            dto,
            slug,
            status,
            planVersion,
            trialEndsAt,
            primaryDomain,
            now,
          );
    if (!(actor?.id && actor?.role && tenantsLifecycleEnabled(lifecycleDeps))) {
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

  private async prismaCreateTenant(
    dto: CreateTenantDto,
    slug: string,
    status: string,
    planVersion: any,
    trialEndsAt: Date,
    primaryDomain: string,
    now: Date,
  ) {
    return this.prisma.tenant.create({
      data: {
        slug,
        name: dto.name,
        ownerEmail: dto.ownerEmail.trim().toLowerCase(),
        ownerPhone: dto.ownerPhone,
        status: status as any,
        planVersionId: planVersion?.id,
        trialEndsAt,
        currentPeriodStart: planVersion ? now : null,
        currentPeriodEnd: planVersion ? trialEndsAt : null,
        domains: {
          create: {
            host: `${slug}.${primaryDomain}`,
            type: "SUBDOMAIN",
            baseDomain: primaryDomain,
            isPrimary: true,
            status: "PENDING",
          },
        },
        ...(planVersion
          ? {
              subscription: {
                create: {
                  planVersionId: planVersion.id,
                  status: "TRIAL",
                  currentPeriodStart: now,
                  currentPeriodEnd: trialEndsAt,
                  trialEndsAt,
                  // Free months (§4.6): set from the version's freeMonths
                  // at provisioning; consumed by the renewal job after
                  // the trial ends. Trial expiry also honours the
                  // version value as a fallback.
                  freePeriodsRemaining:
                    parsePricingDocument(planVersion.pricing).freeMonths ?? 0,
                  entitlementsSnapshot: {
                    features: planVersion.features,
                    limits: planVersion.limits,
                    trialEndsAt,
                  } as any,
                },
              },
            }
          : {}),
      },
      include: {
        domains: true,
        planVersion: true,
        subscription: true,
      },
    });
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
      this.platformDb &&
      this.closureFlags &&
      "signup.secret" in PLATFORM_CLOSURE_REGISTRY &&
      this.closureFlags.isEnabled("signup.secret" as PlatformClosureKey)
        ? await this.platformDb.withPlatform(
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
          )
        : await this.prisma.signupRequest.create({
            data: {
              tenantName: tenant.name,
              slug,
              ownerEmail: tenant.ownerEmail,
              ownerPhone: tenant.ownerPhone ?? null,
              passwordHash,
              status: "VERIFIED",
              verifiedAt: now,
            },
          });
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
    const tenant = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => tenantById(tx, id))
      : await this.prisma.tenant.findUnique({ where: { id } });
    if (!tenant) throw new NotFoundException("Tenant not found");
    const job: any = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => latestProvisioningJob(tx, id))
      : await this.prisma.provisioningJob.findFirst({
          where: { tenantId: id },
          orderBy: { createdAt: "desc" },
        });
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
    if (
      tenantsLifecycleEnabled({
        platformDb: this.platformDb,
        closureFlags: this.closureFlags,
      })
    ) {
      const result = await runTenantsLifecycle(
        { platformDb: this.platformDb, closureFlags: this.closureFlags },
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
    const tenant: any = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => tenantById(tx, id))
      : await this.prisma.tenant.findUnique({ where: { id } });
    if (!tenant) throw new NotFoundException("Tenant not found");

    const now = new Date();
    const data: any = { status: dto.status as any };
    if (dto.status === "SUSPENDED") data.suspendedAt = now;
    if (dto.status === "ACTIVE" || dto.status === "TRIAL") {
      data.suspendedAt = null;
      data.graceEndsAt = null;
    }
    if (dto.status === "DELETED") data.deletedAt = now;

    const updated = await this.prisma.tenant.update({
      where: { id },
      data,
    });

    const subscription: any = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => subscriptionByTenantId(tx, id))
      : await this.prisma.subscription.findUnique({
          where: { tenantId: id },
        });
    if (subscription) {
      if (dto.status === "SUSPENDED" && subscription.status !== "CANCELLED") {
        await this.prisma.subscription.update({
          where: { id: subscription.id },
          data: { status: "SUSPENDED" },
        });
      } else if (
        dto.status === "PAST_DUE" &&
        subscription.status === "ACTIVE"
      ) {
        await this.prisma.subscription.update({
          where: { id: subscription.id },
          data: { status: "PAST_DUE" },
        });
      } else if (
        dto.status === "ACTIVE" &&
        subscription.status === "SUSPENDED"
      ) {
        await this.prisma.subscription.update({
          where: { id: subscription.id },
          data: { status: "ACTIVE" },
        });
      } else if (
        dto.status === "TRIAL" &&
        subscription.status === "SUSPENDED"
      ) {
        // Restoring a suspended trial tenant to TRIAL must restore its
        // subscription too — otherwise the tenant stays write-blocked
        // forever: the subscription guard blocks SUSPENDED subscriptions
        // regardless of tenant status, and no other operator path moves
        // a subscription out of SUSPENDED for a trial tenant.
        await this.prisma.subscription.update({
          where: { id: subscription.id },
          data: { status: "TRIAL" },
        });
      } else if (dto.status === "CANCELLED") {
        await this.prisma.subscription.update({
          where: { id: subscription.id },
          data: {
            status: "CANCELLED",
            cancelAtPeriodEnd: false,
            canceledAt: now,
            endedAt: now,
          },
        });
      }
    }

    await this.audit.record({
      actorId,
      tenantId: id,
      action: "tenant.status.update",
      entity: "Tenant",
      entityId: id,
      before: { status: tenant.status },
      after: { status: updated.status, reason: dto.reason },
    });

    await this.statusSideEffects(tenant, dto);

    return updated;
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
    if (this.tenantsWritesEnabled()) {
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
    const tenant: any = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => tenantById(tx, id))
      : await this.prisma.tenant.findUnique({ where: { id } });
    if (!tenant) throw new NotFoundException("Tenant not found");
    const days = dto.mediaRetentionDays ?? null;
    if (
      days !== null &&
      (!Number.isInteger(days) ||
        days < MIN_MEDIA_RETENTION_DAYS ||
        days > MAX_MEDIA_RETENTION_DAYS)
    ) {
      throw new BadRequestException(
        `mediaRetentionDays must be null or an integer between ${MIN_MEDIA_RETENTION_DAYS} and ${MAX_MEDIA_RETENTION_DAYS}`,
      );
    }
    const updated = await this.prisma.tenant.update({
      where: { id },
      data: { mediaRetentionDays: days },
    });
    await this.audit.record({
      actorId,
      tenantId: id,
      action: "tenant.media-retention.update",
      entity: "Tenant",
      entityId: id,
      before: { mediaRetentionDays: tenant.mediaRetentionDays ?? null },
      after: { mediaRetentionDays: updated.mediaRetentionDays ?? null },
    });
    return updated;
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
      closureFlags: this.closureFlags,
    };
    if (actor?.id && actor?.role && tenantsLifecycleEnabled(lifecycleDeps)) {
      return runTenantsLifecycle(
        lifecycleDeps,
        { actor, tenantId: id },
        (r: CancelTenantResult) => cancelTenantAuditDescriptor(r),
        (tx) => cancelTenantRow(tx, id, dto.atPeriodEnd ?? true),
      );
    }
    const tenant: any = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => tenantById(tx, id))
      : await this.prisma.tenant.findUnique({ where: { id } });
    if (!tenant) throw new NotFoundException("Tenant not found");
    const subscription: any = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => subscriptionByTenantId(tx, id))
      : await this.prisma.subscription.findUnique({
          where: { tenantId: id },
        });
    if (!subscription) {
      throw new BadRequestException(
        "This tenant has no subscription to cancel",
      );
    }
    if (subscription.status === "CANCELLED") {
      throw new ConflictException("This subscription is already cancelled");
    }

    const atPeriodEnd = dto.atPeriodEnd ?? true;
    if (atPeriodEnd) {
      await this.prisma.subscription.update({
        where: { id: subscription.id },
        data: { cancelAtPeriodEnd: true },
      });
    } else {
      const now = new Date();
      await this.prisma.$transaction([
        this.prisma.subscription.update({
          where: { id: subscription.id },
          data: {
            status: "CANCELLED",
            cancelAtPeriodEnd: false,
            canceledAt: now,
            endedAt: now,
          },
        }),
        this.prisma.tenant.update({
          where: { id },
          data: { status: "CANCELLED" },
        }),
      ]);
    }

    await this.audit.record({
      actorId,
      tenantId: id,
      action: "tenant.cancel",
      entity: "Tenant",
      entityId: id,
      after: { atPeriodEnd },
    });
    return { tenantId: id, atPeriodEnd };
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
      closureFlags: this.closureFlags,
    };
    if (actor?.id && actor?.role && tenantsLifecycleEnabled(lifecycleDeps)) {
      const result = await runTenantsLifecycle(
        lifecycleDeps,
        { actor, tenantId: id },
        (r: ExtendTrialResult) => extendTrialAuditDescriptor(r),
        (tx) => extendTenantTrialRow(tx, id, days),
      );
      return result.tenant;
    }
    const tenant: any = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => tenantById(tx, id))
      : await this.prisma.tenant.findUnique({ where: { id } });
    if (!tenant) throw new NotFoundException("Tenant not found");

    const now = new Date();
    const base =
      tenant.trialEndsAt && tenant.trialEndsAt > now ? tenant.trialEndsAt : now;
    const trialEndsAt = new Date(base.getTime() + days * 86_400_000);

    const updated = await this.prisma.tenant.update({
      where: { id },
      data: { trialEndsAt },
    });

    const subscription: any = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => subscriptionByTenantId(tx, id))
      : await this.prisma.subscription.findUnique({
          where: { tenantId: id },
        });
    if (subscription) {
      await this.prisma.subscription.updateMany({
        where: { tenantId: id },
        data: { trialEndsAt, currentPeriodEnd: trialEndsAt },
      });
    }

    await this.audit.record({
      actorId,
      tenantId: id,
      action: "tenant.trial.extend",
      entity: "Tenant",
      entityId: id,
      before: { trialEndsAt: tenant.trialEndsAt },
      after: { trialEndsAt, days },
    });

    return updated;
  }

  /**
   * Money-integrity guard for changePlan: lock the subscription (or
   * tenant, when there is no subscription) row inside the caller's
   * transaction and verify the snapshot the proration / close-out was
   * computed from is still current. Concurrent plan changes serialise
   * on the lock; the loser re-reads a changed snapshot and conflicts
   * instead of issuing a second proration credit + invoice.
   */
  private async lockForPlanChange(
    tx: any,
    tenant: { id: string; planVersionId?: string | null },
    subscription: any,
  ): Promise<void> {
    if (tx && typeof tx.$queryRawUnsafe === "function") {
      if (subscription) {
        await tx.$queryRawUnsafe(
          'SELECT id FROM "Subscription" WHERE id = $1 FOR UPDATE',
          subscription.id,
        );
      } else {
        await tx.$queryRawUnsafe(
          'SELECT id FROM "Tenant" WHERE id = $1 FOR UPDATE',
          tenant.id,
        );
      }
    }
    if (subscription) {
      const fresh = await tx.subscription.findUnique({
        where: { tenantId: tenant.id },
      });
      const sameDate = (a: any, b: any) =>
        !a || !b || new Date(a).getTime() === new Date(b).getTime();
      if (
        !fresh ||
        fresh.id !== subscription.id ||
        (fresh.planVersionId ?? null) !==
          (subscription.planVersionId ?? null) ||
        fresh.status !== subscription.status ||
        !sameDate(fresh.currentPeriodStart, subscription.currentPeriodStart) ||
        !sameDate(fresh.currentPeriodEnd, subscription.currentPeriodEnd)
      ) {
        throw new ConflictException(
          "Subscription changed while the plan change was being prepared — please retry",
        );
      }
    } else {
      const fresh = await tx.tenant.findUnique({ where: { id: tenant.id } });
      if (
        !fresh ||
        (fresh.planVersionId ?? null) !== (tenant.planVersionId ?? null)
      ) {
        throw new ConflictException(
          "Tenant changed while the plan change was being prepared — please retry",
        );
      }
    }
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
    if (
      tenantsMoneyEnabled({
        platformDb: this.platformDb,
        closureFlags: this.closureFlags,
      })
    ) {
      return this.changePlanSql(id, dto, actor ?? { id: actorId ?? "", role: "" });
    }
    const tenant = await this.prisma.tenant.findUnique({ where: { id } });
    if (!tenant) throw new NotFoundException("Tenant not found");

    const planVersion = await this.prisma.planVersion.findUnique({
      where: { id: dto.planVersionId },
      include: { plan: { select: { name: true } } },
    });
    if (!planVersion) throw new NotFoundException("Plan version not found");
    if (planVersion.archivedAt) {
      throw new BadRequestException("This plan version is archived");
    }

    const subscription = await this.prisma.subscription.findUnique({
      where: { tenantId: id },
      include: {
        planVersion: { include: { plan: { select: { name: true } } } },
      },
    });
    const now = new Date();
    const effectiveAt = dto.effectiveAt ?? "immediate";

    if (effectiveAt === "next_period" && dto.couponCode) {
      // The deferred renewal has nowhere to carry the coupon; apply
      // immediately so the discount lands on the plan invoice.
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
      const scheduledSelection = await this.prisma.$transaction(async (tx) => {
        await this.lockForPlanChange(tx, tenant, subscription);
        await tx.subscription.update({
          where: { id: subscription.id },
          data: {
            pendingPlanVersionId: planVersion.id,
            pendingPlanEffectiveAt: subscription.currentPeriodEnd,
          },
        });
        // Trial conversion: the add-on choice is recorded now even though
        // the plan switch defers — kept add-ons bill from the deferred
        // renewal, dropped ones end now (the tenant is still on the trial
        // plan version, whose features cover everything, so dropping
        // removes no features until the new plan starts).
        const selection =
          dto.keepAddOnIds !== undefined
            ? await this.applyTrialAddOnSelection(
                id,
                subscription.id,
                dto.keepAddOnIds,
                now,
                tx,
              )
            : null;
        return selection;
      });
      if (scheduledSelection) {
        await this.audit.record({
          tenantId: id,
          action: "tenant.addon.trial-selection",
          entity: "Subscription",
          entityId: subscription.id,
          after: {
            keptAddOnIds: scheduledSelection.kept.map((a) => a.id),
            droppedAddOnIds: scheduledSelection.dropped,
          },
        });
      }
      await this.audit.record({
        actorId,
        tenantId: id,
        action: "tenant.plan.change.scheduled",
        entity: "Tenant",
        entityId: id,
        before: { planVersionId: tenant.planVersionId },
        after: {
          planVersionId: planVersion.id,
          effectiveAt: subscription.currentPeriodEnd.toISOString(),
          keptAddOnIds: scheduledSelection?.kept.map((a) => a.id) ?? null,
          droppedAddOnIds: scheduledSelection?.dropped ?? null,
        },
      });
      return {
        ...tenant,
        pendingPlanVersionId: planVersion.id,
        pendingPlanEffectiveAt: subscription.currentPeriodEnd,
        keptAddOns: scheduledSelection?.kept ?? [],
      };
    }

    // Immediate change.
    let prorationCredit = 0;
    // Assigned inside the transaction closure below; `any` avoids TS
    // narrowing them to null at the post-commit reads.
    let invoice: any = null;
    let usageInvoice: any = null;

    // Metered close-out (§4.5): an old metered plan closes out with a
    // metered invoice for usage-to-date (minimum pro-rata by days used).
    // The usage read + compute happen FIRST, before any write, so a
    // failed usage fetch aborts the change cleanly instead of leaving a
    // half-switched subscription. The close-out bills USAGE ONLY — the
    // base fee's unused portion is the proration credit below, and the
    // add-ons stay attached (their base fees bill at the next renewal).
    // freePeriodsRemaining survives the change untouched (it belongs to
    // the subscription, not the version); the new version's freeMonths
    // does NOT re-grant.
    const oldPricing = subscription
      ? parsePricingDocument(subscription.planVersion.pricing)
      : null;
    let closeOut: {
      lines: Array<{
        description: string;
        quantity: number;
        unitPrice: number;
      }>;
      total: number;
      trace: Record<string, unknown>;
    } | null = null;
    if (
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
      }
    }

    // Trial conversion (trial-end design 2026-11-22): apply the tenant's
    // add-on choice AFTER the metered close-out is computed, so the
    // close-out never bills a just-confirmed add-on's trial usage. The
    // kept add-ons' fees join the conversion invoice below. Idempotent:
    // a retry re-applies the same selection (confirmed stays confirmed,
    // ended stays ended).
    // Money-integrity: the whole immediate change is ONE transaction —
    // trial add-on selection, proration credit, tenant + subscription
    // switch, new-plan invoice and metered close-out invoice commit or
    // roll back together. The old sequence committed each step
    // separately, so a mid-sequence failure (or a retry after one) left
    // a credit without a switch, a switch without an invoice, or
    // duplicated both. Audit + refresh run after commit, below.
    const {
      updated,
      trialSelection,
    }: {
      updated: any;
      trialSelection: {
        kept: Array<{
          id: string;
          name: string;
          price: number;
          currency: string;
        }>;
        dropped: string[];
      } | null;
    } = await this.prisma.$transaction(async (tx) => {
      await this.lockForPlanChange(tx, tenant, subscription);
      const trialSelection: {
        kept: Array<{
          id: string;
          name: string;
          price: number;
          currency: string;
        }>;
        dropped: string[];
      } | null =
        dto.keepAddOnIds !== undefined && subscription
          ? await this.applyTrialAddOnSelection(
              id,
              subscription.id,
              dto.keepAddOnIds,
              now,
              tx,
            )
          : null;

      const oldPrice =
        subscription && subscription.status !== "TRIAL"
          ? Number(subscription.planVersion.price)
          : 0;
      if (subscription && oldPrice > 0 && subscription.currentPeriodEnd > now) {
        const totalDays = Math.max(
          1,
          wholeDaysBetween(
            subscription.currentPeriodStart,
            subscription.currentPeriodEnd,
          ),
        );
        const unusedDays = wholeDaysBetween(now, subscription.currentPeriodEnd);
        prorationCredit =
          Math.round(
            (oldPrice * (unusedDays / totalDays) + Number.EPSILON) * 100,
          ) / 100;
        if (prorationCredit > 0) {
          await tx.creditNote.create({
            data: {
              tenantId: id,
              amount: prorationCredit,
              currency: subscription.planVersion.currency,
              reason: `Proration credit — plan change from ${subscription.planVersion.plan.name} to ${planVersion.plan.name}`,
              appliedInvoiceId: null,
            },
          });
        }
      }

      const updated = await tx.tenant.update({
        where: { id },
        data: { planVersionId: planVersion.id },
      });

      if (subscription) {
        const snapshot = {
          features: planVersion.features,
          limits: planVersion.limits,
          changedAt: now.toISOString(),
        } as any;
        if (subscription.status === "TRIAL") {
          // Trial: switch the version, keep the trial dates, no money moves.
          await tx.subscription.update({
            where: { id: subscription.id },
            data: {
              planVersionId: planVersion.id,
              pendingPlanVersionId: null,
              pendingPlanEffectiveAt: null,
              entitlementsSnapshot: snapshot,
            },
          });
        } else {
          const periodStart = now;
          const periodEnd = addInterval(
            periodStart,
            planVersion.interval,
            planVersion.intervalDays,
          );
          await tx.subscription.update({
            where: { id: subscription.id },
            data: {
              planVersionId: planVersion.id,
              pendingPlanVersionId: null,
              pendingPlanEffectiveAt: null,
              currentPeriodStart: periodStart,
              currentPeriodEnd: periodEnd,
              entitlementsSnapshot: snapshot,
            },
          });
          const newPrice = Number(planVersion.price);
          // Trial conversion: the invoice is exactly what the tenant
          // reviewed — base fee + kept add-on fees. A ৳0 base with priced
          // kept add-ons still needs an invoice; a ৳0 base with no priced
          // kept add-ons needs none.
          const lines: Array<{
            description: string;
            quantity: number;
            unitPrice: number;
          }> = [];
          if (newPrice > 0) {
            lines.push({
              description: `${planVersion.plan.name} subscription — plan change`,
              quantity: 1,
              unitPrice: newPrice,
            });
          }
          for (const addOn of trialSelection?.kept ?? []) {
            if (addOn.price > 0) {
              lines.push({
                description: `${addOn.name} add-on — monthly`,
                quantity: 1,
                unitPrice: addOn.price,
              });
            }
          }
          if (lines.length > 0) {
            // Plan-checkout coupon: re-validate at redemption time
            // (it may have expired since filing), discount at invoice
            // creation so open credit then applies to the remainder,
            // and record the redemption in this same transaction. A
            // 100% coupon yields a zero-total invoice that settles
            // PAID at creation — the switch above already activated
            // the new period, no payment proof is needed.
            let couponDiscount = 0;
            let couponId: string | null = null;
            if (dto.couponCode) {
              if (!this.offers) {
                throw new BadRequestException(
                  "Coupons are not available right now",
                );
              }
              // Filed at checkout and validated then — honour it even
              // if it expired while the request waited for approval.
              const coupon = await this.offers.validateCoupon(
                dto.couponCode,
                id,
                planVersion.planId,
                { allowExpired: true },
              );
              couponId = coupon.id;
              const subtotal = lines.reduce(
                (sum, line) => sum + line.quantity * line.unitPrice,
                0,
              );
              couponDiscount = this.offers.discountFor(coupon, subtotal);
            }
            invoice = await this.invoices.createInvoice(
              {
                tenantId: id,
                subscriptionId: subscription.id,
                lines,
                kind: "SUBSCRIPTION",
                discount: couponDiscount || undefined,
                metadata: dto.couponCode
                  ? { couponCode: dto.couponCode.trim().toUpperCase() }
                  : undefined,
                periodStart,
                periodEnd,
              },
              actorId,
              tx,
            );
            if (couponId && this.offers) {
              await this.offers.recordRedemption(tx, couponId, id, invoice.id);
            }
          }
        }
      }

      // The usage invoice stands alone (kind METERED, NO subscriptionId):
      // paying it must not move the subscription's new period, and it does
      // not clear PAST_DUE. The proration credit auto-applies to the
      // new-plan invoice as today — never to this invoice.
      if (closeOut && subscription) {
        usageInvoice = await this.invoices.createInvoice(
          {
            tenantId: id,
            lines: closeOut.lines,
            kind: "METERED",
            metadata: closeOut.trace,
            periodStart: subscription.currentPeriodStart,
            periodEnd: now,
            notes: `Metered close-out — plan change from ${subscription.planVersion.plan.name} to ${planVersion.plan.name}`,
          },
          actorId,
          tx,
        );
      }
      return { updated, trialSelection };
    });

    if (trialSelection && subscription) {
      await this.audit.record({
        tenantId: id,
        action: "tenant.addon.trial-selection",
        entity: "Subscription",
        entityId: subscription.id,
        after: {
          keptAddOnIds: trialSelection.kept.map((a) => a.id),
          droppedAddOnIds: trialSelection.dropped,
        },
      });
    }
    await this.audit.record({
      actorId,
      tenantId: id,
      action: "tenant.plan.change",
      entity: "Tenant",
      entityId: id,
      before: { planVersionId: tenant.planVersionId },
      after: {
        planVersionId: planVersion.id,
        prorationCredit,
        invoiceId: invoice?.id ?? null,
        usageInvoiceId: usageInvoice?.id ?? null,
        keptAddOnIds: trialSelection?.kept.map((a) => a.id) ?? null,
        droppedAddOnIds: trialSelection?.dropped ?? null,
      },
    });
    const pushed = await this.refresh.pushRefresh(tenant.slug);
    if (!pushed.ok) {
      this.logger.warn(
        `Entitlement refresh push failed for ${tenant.slug}: ${pushed.error}`,
      );
    }
    return {
      ...updated,
      prorationCredit,
      invoice,
      usageInvoice,
      keptAddOns: trialSelection?.kept ?? [],
    };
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
        closureFlags: this.closureFlags,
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
    const tenant = await this.prisma.tenant.findUnique({ where: { id } });
    if (!tenant) throw new NotFoundException("Tenant not found");
    const planVersion = await this.prisma.planVersion.findUnique({
      where: { id: dto.planVersionId },
      include: { plan: { select: { name: true } } },
    });
    if (!planVersion) throw new NotFoundException("Plan version not found");
    if (planVersion.archivedAt) {
      throw new BadRequestException("This plan version is archived");
    }
    const subscription = await this.prisma.subscription.findUnique({
      where: { tenantId: id },
      include: {
        planVersion: { include: { plan: { select: { name: true } } } },
      },
    });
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

  /**
   * Apply a trial conversion's add-on choice (trial-end design
   * 2026-11-22). Only trial-granted rows are touched: kept ones are
   * confirmed (billable from now on — the renewal job picks them up
   * via resolveForSubscription), dropped ones end now (the tenant's
   * explicit choice; while still on the trial plan version no features
   * are lost, per the registry's plan-features union). Operator-
   * attached rows are never touched. Ids that are not attached trial
   * add-ons are ignored. Idempotent: re-applying the same selection is
   * a no-op (confirmedAt/endedAt guards).
   *
   * Returns the kept add-ons (for the conversion invoice) and the
   * dropped add-on ids (for the audit trail).
   */
  private async applyTrialAddOnSelection(
    tenantId: string,
    subscriptionId: string,
    keepAddOnIds: string[],
    now: Date,
    tx?: any,
  ): Promise<{
    kept: Array<{ id: string; name: string; price: number; currency: string }>;
    dropped: string[];
  }> {
    const client = tx ?? this.prisma;
    const rows = await client.subscriptionAddOn.findMany({
      where: { subscriptionId, trialGranted: true, endedAt: null },
      include: {
        addOn: {
          select: { id: true, name: true, price: true, currency: true },
        },
      },
    });
    const keep = new Set(keepAddOnIds);
    const keptRows = rows.filter((row) => keep.has(row.addOnId));
    const droppedRows = rows.filter((row) => !keep.has(row.addOnId));
    const toConfirm = keptRows.filter((row) => !row.confirmedAt);
    if (toConfirm.length > 0) {
      await client.subscriptionAddOn.updateMany({
        where: {
          subscriptionId,
          addOnId: { in: toConfirm.map((row) => row.addOnId) },
          confirmedAt: null,
        },
        data: { confirmedAt: now },
      });
    }
    if (droppedRows.length > 0) {
      await client.subscriptionAddOn.updateMany({
        where: {
          subscriptionId,
          addOnId: { in: droppedRows.map((row) => row.addOnId) },
          endedAt: null,
        },
        data: { endedAt: now },
      });
    }
    if (!tx)
      await this.audit.record({
        tenantId,
        action: "tenant.addon.trial-selection",
        entity: "Subscription",
        entityId: subscriptionId,
        after: {
          keptAddOnIds: keptRows.map((row) => row.addOnId),
          droppedAddOnIds: droppedRows.map((row) => row.addOnId),
        },
      });
    return {
      kept: keptRows.map((row) => ({
        id: row.addOn.id,
        name: row.addOn.name,
        price: Number(row.addOn.price),
        currency: row.addOn.currency,
      })),
      dropped: droppedRows.map((row) => row.addOnId),
    };
  }
}
