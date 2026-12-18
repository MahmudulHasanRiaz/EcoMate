import {
  ConflictException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { BillingService } from '../billing/billing.service';
import {
  TenantWarmupService,
  type TenantWarmupResult,
} from '../common/tenant-warmup.service';
import { InvoiceService } from '../billing/invoice.service';
import { OffersService } from '../billing/offers.service';
import { DomainConfigService } from '../config/domain-config.service';
import { PlatformMailService } from '../common/platform-mail.service';
import { EmailBalanceService } from '../email-balance/email-balance.service';
import { SmsBalanceService } from '../sms-balance/sms-balance.service';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { parsePricingDocument } from '../pricing/pricing-document';
import { SettingsService } from '../settings/settings.service';
import { CentralAuthClient } from '../auth/central-auth.client';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PLATFORM_CLOSURE_REGISTRY,
  PlatformDatabaseService,
  mintSystemContext,
  type PlatformClosureKey,
  type PlatformPurpose,
} from '../database';
import {
  claimProvisioningJob,
  failProvisioningJob,
  hasStaleProvisioningJob,
  resetProvisioningJobForRetry,
  sweepStaleProvisioningJobs,
  type ProvisioningJobRow,
} from '../tenants/tenants.provisioning.drizzle';
import {
  activatePrimaryDomain,
  applyFinalTenantStatus,
  attachPurchaseModulesRow,
  attachTrialAddOnsRow,
  completeProvisioningJob,
  createProvisioningJobRow,
  createTenantRowSql,
  provisioningJobById,
  provisioningJobForSignup,
  provisioningJobWithTenant,
  provisioningTenantById,
  stampProvisioningJobStep,
  tenantBySlugWithDomains,
  type TenantWithDomains,
} from './provisioning.drizzle';

/** Sentinel: SQL closure made no write, so no D1 audit row may land. */
class NoWrite<T = ProvisioningJobRow> extends Error {
  constructor(readonly row?: T) {
    super('no write');
    this.name = 'NoWrite';
  }
}
import { correlationHeaders } from '../observability/request-context';
import {
  provisioningSignupById,
  provisioningSignupHashForRepair,
} from './provisioning.secret.drizzle';
import {
  buildPurchaseInvoice,
  ResolvedPurchase,
  resolvePurchaseSelection,
  resolvePurchaseSelectionSql,
  resolveTrialPlanVersion,
  resolveTrialPlanVersionSql,
  round2,
  couponDiscountFor,
} from './direct-purchase';
import {
  billingMoneyEnabled,
  ensurePurchaseInvoiceRow,
  runBillingMoney,
} from '../billing/billing.money.drizzle';

/** Slug of the seeded trial package (prisma/seed.ts). Trial is a
 * normal free package — console-configurable features/limits/duration
 * like any plan, chosen at signup and never forced (Boss 2026-12-13).
 * The billing jobs share this slug: a free-package trial never
 * auto-renews into ACTIVE at trial end. */
export const TRIAL_PLAN_SLUG = 'trial';

const TRIAL_DAYS_FALLBACK = 14;
const FETCH_TIMEOUT_MS = 15_000;
const STALE_JOB_MS = 10 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;

function staleAfterMs(): number {
  const raw = Number(process.env.PROVISIONING_STALE_MS);
  return Number.isFinite(raw) && raw >= 60_000 ? raw : STALE_JOB_MS;
}

function apiBase(): string {
  const configured = (
    process.env.TENANT_BACKEND_URL || 'http://tenant-api:4000/api'
  ).replace(/\/+$/, '');
  return configured.endsWith('/api') ? configured : `${configured}/api`;
}

/**
 * Orchestrates tenant provisioning after email verification.
 *
 * Platform rows (tenant, subdomain, subscription, entitlement snapshot)
 * are created first; the tenant database is then seeded through the tenant
 * backend's internal endpoint, which runs under an explicit tenant context.
 * The job is idempotent per signup (unique signupId) and every step is
 * resumable: a failed run leaves the tenant in PROVISIONING and the job FAILED
 * with the error, ready for a retry.
 *
 * Platform P6-D: sweep/retry-reset/run-claim/fail dual-path under
 * tenants.provisioning (see provisioningEnabled). P10-A converts
 * the remaining pure-DB whole-op legs under the same closure (see
 * provisioning.drizzle.ts header): job/tenant reads, exactly-once
 * job create, tenant+domain+subscription create, add-on attach
 * legs, run step stamps, final-status whole-op, primary-domain
 * activation, completion stamp — each one tx between external
 * calls, D1 audit in-tx, secrets never selected. P11 converts
 * the direct-purchase catalogue/coupon re-resolution (same
 * tenants.provisioning closure, system read) and
 * ensurePurchaseInvoice as a billing.money whole-op (SYSTEM job
 * identity, advisory-locked exactly-once; see
 * billing.money.drizzle.ts). Platform P12-C (Boss-approved
 * secret design): signup reads in startForSignup/run and
 * repairOwner's signup-hash read convert under a new
 * provisioning.secret closure / 'provisioning.secret.read'
 * purpose (registered P12-D; system jobs provisioning-bootstrap/
 * -repair-owner; closure unregistered — registry guard keeps
 * Prisma); repairOwner's tenant read + domain activation ride
 * provisioning.secret.read/.write. The
 * passwordHash feeds only the bootstrap fetch body, never
 * logged/audited/returned; externals stay outside txs.
 * sweepStaleJobs uses the gated-audit policy (read gate; audit
 * only on a non-empty sweep).
 */
@Injectable()
export class ProvisioningService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ProvisioningService.name);
  private sweepTimer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly domainConfig: DomainConfigService,
    private readonly mail: PlatformMailService,
    private readonly emailBalance: EmailBalanceService,
    private readonly smsBalance: SmsBalanceService,
    // @Optional: older specs construct this service without settings.
    // In production SettingsModule is @Global, so this is always
    // present. No settings = no console-listed trial add-ons attach
    // (the trial package config alone decides entitlements).
    @Optional() private readonly settings?: SettingsService,
    // Direct-purchase invoicing. @Optional for unit specs; the real
    // module graph always provides them (ProvisioningModule imports
    // BillingModule). A purchase signup without them fails loudly
    // rather than provisioning an unpaid-but-active tenant.
    @Optional() private readonly billing?: BillingService,
    @Optional() private readonly invoices?: InvoiceService,
    @Optional() private readonly offers?: OffersService,
    // Central identity (owner user + org id === tenant id). @Optional
    // for unit specs; AuthModule is @Global in production.
    @Optional() private readonly centralAuth?: CentralAuthClient,
    // Platform P6-D dual-path (tenants.provisioning closure, P6-B
    // prepared functions; flag OFF/unregistered = Prisma below).
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
    // Honest-ready warm-up (global TenantRefreshModule in production;
    // @Optional + local fallback keeps direct-construction specs
    // working). Last param: positional spec construction is stable.
    @Optional() warmup?: TenantWarmupService,
  ) {
    this.warmup = warmup ?? new TenantWarmupService(domainConfig);
  }

  private readonly warmup: TenantWarmupService;

  /**
   * P6-D wiring of the P6-B prepared provisioning steps under the
   * 'tenants.provisioning' closure / 'provisioning.write' purpose
   * (system-only, allowlist ['read','write'] for the sweep gate;
   * coordinator registers closure+purpose+env OFF — registry guard
   * keeps Prisma until then). Converted: sweepStaleJobs (gated
   * audit), retry reset (one tx), run() claim (conditional,
   * exactly-once), fail() stamp. Everything interleaved with
   * external calls/secrets/money stays Prisma (header census).
   */
  private provisioningEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags &&
      'tenants.provisioning' in PLATFORM_CLOSURE_REGISTRY &&
      this.closureFlags.isEnabled(
        'tenants.provisioning' as PlatformClosureKey,
      )
    );
  }

  private provisioningCtx(operationClass: 'read' | 'write') {
    return mintSystemContext({
      job: 'provisioning',
      purpose: 'provisioning.write' as PlatformPurpose,
      operationClass,
    });
  }

  private provisioningSecretEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags &&
      'provisioning.secret' in PLATFORM_CLOSURE_REGISTRY &&
      this.closureFlags.isEnabled(
        'provisioning.secret' as PlatformClosureKey,
      )
    );
  }

  private provisioningSecretCtx(job: string) {
    return mintSystemContext({
      job,
      purpose: 'provisioning.secret.read' as PlatformPurpose,
      operationClass: 'read',
    });
  }

  /** P12-C signup read (passwordHash leg), dual-path. */
  private async signupForProvisioning(signupId: string): Promise<any> {
    return this.provisioningSecretEnabled()
      ? this.platformDb!.withPlatform(
          this.provisioningSecretCtx('provisioning-bootstrap'),
          (tx) => provisioningSignupById(tx, signupId),
        )
      : this.prisma.signupRequest.findUnique({ where: { id: signupId } });
  }

  /** P11: catalogue re-resolution, dual-path (see header). */
  private async resolvePurchase(signup: any): Promise<ResolvedPurchase> {
    return this.provisioningEnabled()
      ? this.platformDb!.withPlatform(this.provisioningCtx('read'), (tx) =>
          resolvePurchaseSelectionSql(tx, signup),
        )
      : resolvePurchaseSelection(this.prisma, signup);
  }

  private async resolveTrial(planSlug?: string | null): Promise<any> {
    return this.provisioningEnabled()
      ? this.platformDb!.withPlatform(this.provisioningCtx('read'), (tx) =>
          resolveTrialPlanVersionSql(tx, planSlug),
        )
      : resolveTrialPlanVersion(this.prisma, planSlug);
  }

  /** P10-A: exactly-once job create; raced winner = no audit (gated). */
  private async createJobSql(tenantId: string, signupId: string) {
    try {
      const result = await this.platformDb!.withPlatform(
        this.provisioningCtx('write'),
        async (tx) => {
          const created = await createProvisioningJobRow(tx, {
            tenantId,
            signupId,
            now: new Date(),
          });
          if (created.raced) throw new NoWrite(created.job);
          return created.job;
        },
        {
          audit: (job) => ({
            action: 'provisioning.job_create',
            entity: 'ProvisioningJob',
            entityId: job.id,
            tenantId: job.tenantId,
            after: { status: job.status, step: job.step },
          }),
        },
      );
      return result;
    } catch (err) {
      if (err instanceof NoWrite && err.row) return err.row;
      throw err;
    }
  }

  /** P10-A: run step stamp (seeded/preparing), audit in-tx. */
  private async stampStep(jobId: string, tenantId: string, step: string) {
    if (this.provisioningEnabled()) {
      await this.platformDb!.withPlatform(
        this.provisioningCtx('write'),
        (tx) => stampProvisioningJobStep(tx, jobId, step, new Date()),
        {
          audit: (r) => ({
            action: 'provisioning.step',
            entity: 'ProvisioningJob',
            entityId: jobId,
            tenantId,
            after: { step: r.step },
          }),
        },
      );
      return;
    }
    await this.prisma.provisioningJob.update({
      where: { id: jobId },
      data: { step },
    });
  }

  onModuleInit() {
    void this.sweepStaleJobs().catch(() => undefined);
    this.sweepTimer = setInterval(() => {
      void this.sweepStaleJobs().catch(() => undefined);
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
  }

  /**
   * A platform restart mid-run would leave a job RUNNING forever. Mark it
   * FAILED once it is older than the stale window so the owner can retry.
   */
  async sweepStaleJobs(now = Date.now()): Promise<number> {
    const cutoff = new Date(now - staleAfterMs());
    if (this.provisioningEnabled()) {
      const stale = await this.platformDb!.withPlatform(
        this.provisioningCtx('read'),
        (tx) => hasStaleProvisioningJob(tx, cutoff),
      );
      if (!stale) return 0;
      const result = await this.platformDb!.withPlatform(
        this.provisioningCtx('write'),
        (tx) => sweepStaleProvisioningJobs(tx, cutoff, new Date(now)),
        {
          audit: (r) => ({
            action: 'provisioning.sweep_stale',
            entity: 'ProvisioningJob',
            entityId: null,
            after: { failed: r.failed },
          }),
        },
      );
      return result.failed;
    }
    const result = await this.prisma.provisioningJob.updateMany({
      where: { status: 'RUNNING', updatedAt: { lt: cutoff } },
      data: {
        status: 'FAILED',
        step: 'failed',
        error:
          'Provisioning was interrupted. Retry to resume; your workspace data is safe.',
      },
    });
    return result.count;
  }

  async startForSignup(signupId: string, ownerPassword?: string) {
    const signup = await this.signupForProvisioning(signupId);
    if (!signup || signup.status !== 'VERIFIED') return null;

    const existingJob: any = this.provisioningEnabled()
      ? await this.platformDb!.withPlatform(this.provisioningCtx('read'), (tx) =>
          provisioningJobForSignup(tx, signupId),
        )
      : await this.prisma.provisioningJob.findUnique({
          where: { signupId },
          include: { tenant: true },
        });
    if (existingJob?.status === 'SUCCEEDED' || existingJob?.status === 'RUNNING') {
      return existingJob;
    }

    let job = existingJob;
    if (!job) {
      const tenant = await this.ensureTenant(signup);
      job = this.provisioningEnabled()
        ? await this.createJobSql(tenant.id, signupId)
        : await this.prisma.provisioningJob.create({
            data: {
              tenantId: tenant.id,
              signupId,
              status: 'PENDING',
              step: 'tenant_created',
            },
            include: { tenant: true },
          });
    }

    return this.run(job.id, ownerPassword);
  }

  async retry(jobId: string) {
    const job: any = this.provisioningEnabled()
      ? await this.platformDb!.withPlatform(this.provisioningCtx('read'), (tx) =>
          provisioningJobById(tx, jobId),
        )
      : await this.prisma.provisioningJob.findUnique({
          where: { id: jobId },
        });
    if (!job) throw new ConflictException('Provisioning job not found');
    if (job.status === 'SUCCEEDED') return job;
    if (this.provisioningEnabled()) {
      try {
        await this.platformDb!.withPlatform(
          this.provisioningCtx('write'),
          async (tx) => {
            const reset = await resetProvisioningJobForRetry(
              tx,
              jobId,
              job.tenantId,
              new Date(),
            );
            if (!reset) throw new NoWrite();
            return reset;
          },
          {
            audit: (r) => ({
              action: 'provisioning.retry_reset',
              entity: 'ProvisioningJob',
              entityId: jobId,
              tenantId: job.tenantId,
              after: { domainsReset: r.domainsReset },
            }),
          },
        );
      } catch (err) {
        if (err instanceof NoWrite) {
          // RUNNING (or raced terminal): Prisma reset it anyway;
          // SQL refuses and the current job is returned (P6-B
          // divergence, Boss call at flip).
          return this.platformDb!.withPlatform(
            this.provisioningCtx('read'),
            (tx) => provisioningJobById(tx, jobId),
          );
        }
        throw err;
      }
      return this.run(jobId);
    }
    await this.prisma.tenantDomain.updateMany({
      where: { tenantId: job.tenantId, isPrimary: true },
      data: { status: 'PENDING' },
    });
    await this.prisma.provisioningJob.update({
      where: { id: jobId },
      data: { status: 'PENDING', step: 'retrying', error: null },
    });
    return this.run(jobId);
  }

  private async run(jobId: string, ownerPassword?: string) {
    if (this.provisioningEnabled()) {
      try {
        await this.platformDb!.withPlatform(
          this.provisioningCtx('write'),
          async (tx) => {
            const claim = await claimProvisioningJob(tx, jobId, new Date());
            if (!claim.claimed) throw new NoWrite();
            return claim;
          },
          {
            audit: (r) => ({
              action: 'provisioning.claim',
              entity: 'ProvisioningJob',
              entityId: jobId,
              tenantId: r.job?.tenantId ?? null,
              after: { attempts: r.job?.attempts },
            }),
          },
        );
      } catch (err) {
        if (err instanceof NoWrite) {
          return this.platformDb!.withPlatform(
            this.provisioningCtx('read'),
            (tx) => provisioningJobById(tx, jobId),
          );
        }
        throw err;
      }
    } else {
    const claimed = await this.prisma.provisioningJob.updateMany({
      where: { id: jobId, status: { in: ['PENDING', 'FAILED'] } },
      data: {
        status: 'RUNNING',
        step: 'seeding',
        error: null,
        attempts: { increment: 1 },
      },
    });
    if (claimed.count === 0) {
      return this.prisma.provisioningJob.findUnique({ where: { id: jobId } });
    }
    }

    const job: any = this.provisioningEnabled()
      ? await this.platformDb!.withPlatform(this.provisioningCtx('read'), (tx) =>
          provisioningJobWithTenant(tx, jobId),
        )
      : await this.prisma.provisioningJob.findUnique({
          where: { id: jobId },
          include: { tenant: true },
        });
    if (!job) return null;

    const signup = job.signupId
      ? await this.signupForProvisioning(job.signupId)
      : null;
    if (!signup) {
      return this.fail(jobId, 'Signup request is missing for this job');
    }

    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!secret) {
      return this.fail(
        jobId,
        'INTERNAL_SERVICE_SECRET is not configured; tenant bootstrap is unavailable',
      );
    }

    const host = this.domainConfig.canonicalHost(job.tenant.slug);
    try {
      // Owner identity FIRST: central user + org (id === tenant id) +
      // owner member. Without this the tenant seeds fine but nobody
      // can sign in (ZAMMAM 2026-12-14: staff 0, impersonate
      // tenant_not_found). Failure fails the job retryably.
      await this.ensureOwnerIdentity(
        job.tenant,
        signup.ownerEmail,
        ownerPassword,
      );
      const response = await fetch(`${apiBase()}/internal/provisioning`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-platform-service-token': secret,
          ...correlationHeaders(),
        },
        body: JSON.stringify({
          tenantId: job.tenant.id,
          slug: job.tenant.slug,
          name: job.tenant.name,
          ownerEmail: signup.ownerEmail,
          ownerPhone: signup.ownerPhone ?? undefined,
          ownerName: `${job.tenant.name} Owner`,
          passwordHash: signup.passwordHash,
          canonicalDomain: `https://${host}`,
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(
          `tenant bootstrap HTTP ${response.status}${text ? `: ${text.slice(0, 300)}` : ''}`,
        );
      }

      await this.stampStep(jobId, job.tenantId, 'seeded');

      // Final status follows the signup intent: trial package ->
      // TRIAL; direct purchase -> ACTIVE only when the purchase
      // invoice already settled (100% coupon / zero total), else
      // PAYMENT_PENDING (Boss policy 2026-12-14): account/address
      // reserved, login + basic setup + billing open, storefront NOT
      // public and no full features until manual/cash payment is
      // approved; approval activates instantly (registry refresh +
      // workspace already seeded/probed warm here). Never a fake
      // trial, and distinct from renewal PAST_DUE/grace so billing
      // jobs never auto-suspend a brand-new unpaid buyer.
      if (this.provisioningEnabled()) {
        await this.platformDb!.withPlatform(
          this.provisioningCtx('write'),
          (tx) =>
            applyFinalTenantStatus(tx, {
              tenantId: job.tenantId,
              intent: signup.intent,
              now: new Date(),
            }),
          {
            audit: (r) => ({
              action: 'provisioning.final_status',
              entity: 'Tenant',
              entityId: job.tenantId,
              tenantId: job.tenantId,
              before: { status: r.beforeStatus },
              after: { status: r.status },
            }),
          },
        );
      } else {
        const finalStatus = await this.finalTenantStatus(signup, job.tenantId);
        await this.prisma.tenant.update({
          where: { id: job.tenantId },
          data: finalStatus,
        });
      }

      // Free email starter grant (§6): once per tenant, idempotent — the
      // admin-create path calls the same grant, so a tenant created with
      // a password is granted at create time and this call is a no-op.
      // Best-effort with a loud log: a grant failure must never fail a
      // provisioning run that already seeded the workspace (the operator
      // can grant the same count via the console balance adjustment).
      try {
        await this.emailBalance.grantFreeAllowance(job.tenantId);
      } catch (err) {
        this.logger.error(
          `Free email grant failed for tenant ${job.tenant.slug}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      // Free SMS starter grant: same idempotency + best-effort posture.
      try {
        await this.smsBalance.grantFreeAllowance(job.tenantId);
      } catch (err) {
        this.logger.error(
          `Free SMS grant failed for tenant ${job.tenant.slug}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }

      // The host becomes routable only after the workspace is fully seeded and
      // the welcome mail has been attempted.
      if (this.provisioningEnabled()) {
        await this.platformDb!.withPlatform(
          this.provisioningCtx('write'),
          (tx) => activatePrimaryDomain(tx, job.tenantId, new Date()),
          {
            audit: (r) => ({
              action: 'provisioning.domain_active',
              entity: 'TenantDomain',
              entityId: null,
              tenantId: job.tenantId,
              after: { activated: r.activated },
            }),
          },
        );
      } else {
        await this.prisma.tenantDomain.updateMany({
          where: { tenantId: job.tenantId, isPrimary: true },
          data: { status: 'ACTIVE' },
        });
      }

      // Registry push BEFORE the ready probe: without it the new host
      // 403s for up to a minute (60s poll).
      await this.notifyBackendRegistryRefresh(secret, job.tenant.slug);

      // Ready means ready (Boss 2026-12-14): probe the public
      // storefront + admin over HTTPS — this also triggers/warms
      // on-demand TLS issuance and cold routes — before success or
      // the welcome email. Until then the job honestly stays
      // 'preparing'; a probe failure fails retryably WITHOUT seed
      // rollback (the workspace is fine, the edge is warming).
      await this.stampStep(jobId, job.tenantId, 'preparing');
      const warmup = await this.probeTenantReady(host);

      let welcomeDelivered = true;
      try {
        await this.mail.sendWelcome({
          to: signup.ownerEmail,
          tenantName: job.tenant.name,
          adminUrl: this.domainConfig.absoluteUrl(job.tenant.slug, '/admin/'),
          storefrontUrl: this.domainConfig.absoluteUrl(job.tenant.slug, '/'),
        });
      } catch (err) {
        welcomeDelivered = false;
        this.logger.warn(
          `Tenant ${job.tenant.slug} provisioned, but the welcome email failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }

      const completedStep = welcomeDelivered
        ? 'completed'
        : 'completed_without_welcome_email';
      if (this.provisioningEnabled()) {
        return await this.platformDb!.withPlatform(
          this.provisioningCtx('write'),
          (tx) => completeProvisioningJob(tx, jobId, completedStep, new Date()),
          {
            audit: (r) => ({
              action: 'provisioning.completed',
              entity: 'ProvisioningJob',
              entityId: jobId,
              tenantId: job.tenantId,
              after: {
                status: r.status,
                step: r.step,
                warmup: {
                  ready: warmup.ready,
                  skipped: warmup.skipped,
                  attempts: warmup.attempts,
                  durationMs: warmup.durationMs,
                },
              },
            }),
          },
        );
      }
      const completed = await this.prisma.provisioningJob.update({
        where: { id: jobId },
        data: {
          status: 'SUCCEEDED',
          step: completedStep,
        },
      });
      return completed;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Provisioning ${job.tenant.slug} failed: ${message}`);
      if ((err as { code?: string })?.code === 'TENANT_NOT_READY') {
        return this.fail(
          jobId,
          `${message}; workspace seeded, retry to finish preparing`,
        );
      }
      const rollbackError = await this.rollbackTenant(job.tenant, secret);
      return this.fail(
        jobId,
        rollbackError
          ? `${message}; tenant rollback failed: ${rollbackError}`
          : `${message}; partial tenant seed rolled back`,
      );
    }
  }

  /**
   * Best-effort cleanup of the tenant database after a failed bootstrap. The
   * platform rows stay (tenant PROVISIONING, domain PENDING, job FAILED) so a
   * retry can reuse them; only the partial seed is removed.
   */
  /**
   * Ensure the owner's central identity: BA user (by email) + org
   * whose id IS the tenant id + owner member row. The tenant guard
   * resolves staff role from membership in org === tenantId, and
   * impersonation looks the org up by tenant id — provisioning that
   * skips this seeds a store nobody can sign into.
   * Password: only set when creating the user, or when an operator
   * explicitly supplies one via repair (never silently overwrite an
   * existing account's password during signup provisioning).
   */
  async ensureOwnerIdentity(
    tenant: { id: string; slug: string; name: string },
    ownerEmail: string,
    ownerPassword?: string,
    setPasswordIfExists = false,
  ): Promise<{ userId: string; organizationId: string }> {
    if (!this.centralAuth) {
      throw new Error('Central auth client is not configured');
    }
    const email = ownerEmail.trim().toLowerCase();
    let user = await this.centralAuth.getCentralUserByEmail(email);
    if (!user) {
      user = await this.centralAuth.createCentralUser({
        email,
        name: `${tenant.name} Owner`,
        password: ownerPassword,
        emailVerified: true,
      });
    } else if (ownerPassword && setPasswordIfExists) {
      user = await this.centralAuth.updateCentralUser(user.id, {
        password: ownerPassword,
        emailVerified: true,
      });
    } else if (!user.emailVerified) {
      user = await this.centralAuth.updateCentralUser(user.id, {
        emailVerified: true,
      });
    }
    const org = await this.centralAuth.provisionOrganization({
      organizationId: tenant.id,
      userId: user.id,
      name: tenant.name,
      slug: tenant.slug,
    });
    return { userId: user.id, organizationId: org.id };
  }

  /**
   * Operator repair for a tenant provisioned without owner identity
   * (ZAMMAM 2026-12-14): ensure central user/org/member, re-run the
   * idempotent tenant bootstrap so the owner profile links to the
   * central user, reactivate the domain, refresh registry, probe.
   */
  async repairOwner(tenantId: string, ownerPassword?: string) {
    // P12-C safe legs: tenant read + signup hash ride
    // provisioning.secret.read, domain activation
    // provisioning.secret.write (job provisioning-repair-owner).
    // Central identity, bootstrap fetch, registry refresh and
    // probe stay outside every tx. The operator audit row is
    // the caller's (tenants.service), unchanged on both paths.
    const tenant: any = this.provisioningSecretEnabled()
      ? await this.platformDb!.withPlatform(
          this.provisioningSecretCtx('provisioning-repair-owner'),
          (tx) => provisioningTenantById(tx, tenantId),
        )
      : await this.prisma.tenant.findUnique({
          where: { id: tenantId },
        });
    if (!tenant) throw new ConflictException('Tenant not found');
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!secret) {
      throw new ConflictException(
        'INTERNAL_SERVICE_SECRET is not configured',
      );
    }
    const identity = await this.ensureOwnerIdentity(
      tenant,
      tenant.ownerEmail,
      ownerPassword,
      !!ownerPassword,
    );
    const signup = this.provisioningSecretEnabled()
      ? await this.platformDb!.withPlatform(
          this.provisioningSecretCtx('provisioning-repair-owner'),
          (tx) =>
            provisioningSignupHashForRepair(
              tx,
              tenant.slug,
              tenant.ownerEmail,
            ),
        )
      : await this.prisma.signupRequest.findFirst({
          where: { slug: tenant.slug, ownerEmail: tenant.ownerEmail },
          orderBy: { createdAt: 'desc' },
        });
    const host = this.domainConfig.canonicalHost(tenant.slug);
    const response = await fetch(`${apiBase()}/internal/provisioning`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-platform-service-token': secret,
        ...correlationHeaders(),
      },
      body: JSON.stringify({
        tenantId: tenant.id,
        slug: tenant.slug,
        name: tenant.name,
        ownerEmail: tenant.ownerEmail,
        ownerPhone: tenant.ownerPhone ?? undefined,
        ownerName: `${tenant.name} Owner`,
        // Bootstrap ignores the hash (identity is central); the DTO
        // requires bcrypt shape, reuse the signup hash when present.
        passwordHash:
          signup?.passwordHash ??
          '$2b$12$repairrepairrepairrepairrepairrepairrepairrepairrepai',
        canonicalDomain: `https://${host}`,
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new ConflictException(
        `tenant bootstrap HTTP ${response.status}${text ? `: ${text.slice(0, 300)}` : ''}`,
      );
    }
    if (this.provisioningSecretEnabled()) {
      await this.platformDb!.withPlatform(
        mintSystemContext({
          job: 'provisioning-repair-owner',
          purpose: 'provisioning.secret.write' as PlatformPurpose,
          operationClass: 'write',
        }),
        (tx) => activatePrimaryDomain(tx, tenant.id, new Date()),
        {
          audit: (r) => ({
            action: 'provisioning.domain_active',
            entity: 'TenantDomain',
            entityId: null,
            tenantId: tenant.id,
            after: { activated: r.activated, repair: true },
          }),
        },
      );
    } else {
      await this.prisma.tenantDomain.updateMany({
        where: { tenantId: tenant.id, isPrimary: true },
        data: { status: 'ACTIVE' },
      });
    }
    await this.notifyBackendRegistryRefresh(secret, tenant.slug);
    const warmup = await this.probeTenantReady(host);
    return {
      tenantId: tenant.id,
      slug: tenant.slug,
      ...identity,
      ready: warmup.ready,
      warmup: {
        skipped: warmup.skipped,
        attempts: warmup.attempts,
        durationMs: warmup.durationMs,
      },
    };
  }

  /**
   * Honest-ready warm-up: registry resolve names this host, storefront
   * + admin answer for real (full body consumed, assets fetched,
   * second warm pass timed). See TenantWarmupService — any-status<500
   * no longer counts as ready. Throws TENANT_NOT_READY after the
   * window; the caller fails retryably without seed rollback.
   */
  async probeTenantReady(host: string): Promise<TenantWarmupResult> {
    return this.warmup.probeTenantReady(host);
  }

  /**
   * Asks the tenant backend to refresh its registry immediately so the new
   * tenant's host is routable without waiting for the 60s poll. Never
   * throws: a failed push only costs the wait until the next poll.
   */
  private async notifyBackendRegistryRefresh(
    secret: string,
    slug: string,
  ): Promise<void> {
    try {
      const response = await fetch(
        `${apiBase()}/internal/tenants/registry/refresh`,
        {
          method: 'POST',
          headers: { 'x-platform-service-token': secret, ...correlationHeaders() },
          signal: AbortSignal.timeout(5_000),
        },
      );
      if (!response.ok) {
        this.logger.warn(
          `Backend registry refresh for ${slug} returned HTTP ${response.status}; the next 60s poll will pick it up`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `Backend registry refresh for ${slug} failed (${err instanceof Error ? err.message : String(err)}); the next 60s poll will pick it up`,
      );
    }
  }

  private async rollbackTenant(
    tenant: { id: string; slug: string },
    secret: string,
  ): Promise<string | null> {
    try {
      const response = await fetch(`${apiBase()}/internal/provisioning/rollback`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-platform-service-token': secret,
          ...correlationHeaders(),
        },
        body: JSON.stringify({ tenantId: tenant.id, slug: tenant.slug }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        return `HTTP ${response.status}`;
      }
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  private async fail(jobId: string, message: string) {
    if (this.provisioningEnabled()) {
      try {
        return await this.platformDb!.withPlatform(
          this.provisioningCtx('write'),
          async (tx) => {
            const row = await failProvisioningJob(
              tx,
              jobId,
              message,
              new Date(),
            );
            // SUCCEEDED is returned unchanged (P6-B divergence):
            // no write happened, so no audit row may land.
            if (row.status === 'SUCCEEDED') throw new NoWrite(row);
            return row;
          },
          {
            audit: (r) => ({
              action: 'provisioning.fail',
              entity: 'ProvisioningJob',
              entityId: jobId,
              tenantId: r.tenantId,
              after: { step: r.step },
            }),
          },
        );
      } catch (err) {
        if (err instanceof NoWrite && err.row) return err.row;
        throw err;
      }
    }
    return this.prisma.provisioningJob.update({
      where: { id: jobId },
      data: { status: 'FAILED', step: 'failed', error: message.slice(0, 2_000) },
    });
  }

  private async finalTenantStatus(
    signup: { intent?: string | null },
    tenantId: string,
  ): Promise<{
    status: 'TRIAL' | 'ACTIVE' | 'PAYMENT_PENDING';
    graceEndsAt?: null;
    currentPeriodStart?: Date;
    currentPeriodEnd?: Date;
  }> {
    if (signup.intent !== 'purchase') return { status: 'TRIAL' };
    const subscription = await this.prisma.subscription.findUnique({
      where: { tenantId },
      select: {
        status: true,
        currentPeriodStart: true,
        currentPeriodEnd: true,
      },
    });
    return subscription?.status === 'ACTIVE'
      ? {
          status: 'ACTIVE',
          graceEndsAt: null,
          currentPeriodStart: subscription.currentPeriodStart,
          currentPeriodEnd: subscription.currentPeriodEnd,
        }
      : { status: 'PAYMENT_PENDING', graceEndsAt: null };
  }

  /**
   * Create (or reuse, on retry) the tenant + subscription for a
   * verified signup, resolving the chosen package from the console
   * catalogue:
   * - trial: the chosen free package's latest version — features,
   *   limits and duration exactly as configured; console-listed trial
   *   add-ons only.
   * - purchase: the chosen paid plan's latest version, chosen modules
   *   attached confirmed with quantity, subscription PAYMENT_PENDING pending
   *   payment, and the purchase invoice (advance discount + coupon;
   *   zero-total settles PAID and activates immediately).
   */
  private async ensureTenant(signup: any) {
    const existing: any = this.provisioningEnabled()
      ? await this.platformDb!.withPlatform(this.provisioningCtx('read'), (tx) =>
          tenantBySlugWithDomains(tx, signup.slug),
        )
      : await this.prisma.tenant.findUnique({
          where: { slug: signup.slug },
          include: { domains: true },
        });
    if (existing) {
      if (existing.ownerEmail.toLowerCase() !== signup.ownerEmail.toLowerCase()) {
        throw new ConflictException(
          'This store address was provisioned for another owner',
        );
      }
      // Retry path: rows exist already; re-run the idempotent attach /
      // invoice steps so a failure between tenant-create and invoice
      // creation heals instead of stranding a purchase without an
      // invoice (or a trial without its console-listed add-ons).
      if (signup.intent === 'purchase') {
        const resolved = await this.resolvePurchase(signup);
        await this.attachPurchaseModules(existing.id, resolved);
        await this.ensurePurchaseInvoice(signup, existing, resolved);
      } else {
        await this.attachTrialAddOns(existing.id);
      }
      return existing;
    }

    const primaryDomain = this.domainConfig.getConfig().primaryDomain;
    const host = `${signup.slug}.${primaryDomain}`;
    const now = new Date();

    if (signup.intent === 'purchase') {
      const resolved = await this.resolvePurchase(signup);
      const planVersion = resolved.planVersion;
      const invoicePlan = buildPurchaseInvoice(resolved);
      const created = await this.createTenantRow(signup, host, primaryDomain, {
        planVersionId: planVersion.id,
        trialEndsAt: null,
        currentPeriodStart: now,
        // Pending payment: the paid period starts when the invoice
        // settles (applyPaidInvoiceEffects), not at signup.
        currentPeriodEnd: now,
        subscription: {
          planVersionId: planVersion.id,
          status: 'PAYMENT_PENDING',
          currentPeriodStart: now,
          currentPeriodEnd: now,
          trialEndsAt: null,
          freePeriodsRemaining: invoicePlan.freePeriodsRemaining,
          entitlementsSnapshot: {
            features: planVersion.features,
            limits: planVersion.limits,
            planName: planVersion.plan.name,
            directPurchase: {
              billingMonths: resolved.billingMonths,
              modules: resolved.modules.map(({ addOn, quantity }) => ({
                id: addOn.id,
                slug: addOn.slug,
                quantity,
              })),
              couponCode: resolved.couponCode,
            },
          } as any,
        },
      });
      await this.attachPurchaseModules(created.id, resolved);
      await this.ensurePurchaseInvoice(signup, created, resolved);
      return created;
    }

    const planVersion = await this.resolveTrial(signup.planSlug);
    const trialDays =
      planVersion.trialDays ||
      this.settings?.getTrialDefaults().trialDays ||
      TRIAL_DAYS_FALLBACK;
    const trialEndsAt = new Date(now.getTime() + trialDays * 86_400_000);
    const created = await this.createTenantRow(signup, host, primaryDomain, {
      planVersionId: planVersion.id,
      trialEndsAt,
      currentPeriodStart: now,
      currentPeriodEnd: trialEndsAt,
      subscription: {
        planVersionId: planVersion.id,
        status: 'TRIAL',
        currentPeriodStart: now,
        currentPeriodEnd: trialEndsAt,
        trialEndsAt,
        // Free months (§4.6): set from the version's freeMonths at
        // provisioning; consumed by the renewal job after the trial.
        freePeriodsRemaining:
          parsePricingDocument(planVersion.pricing).freeMonths ?? 0,
        entitlementsSnapshot: {
          features: planVersion.features,
          limits: planVersion.limits,
          planName: planVersion.plan.name,
          trialEndsAt: trialEndsAt.toISOString(),
        } as any,
      },
    });
    await this.attachTrialAddOns(created.id);
    return created;
  }

  private async createTenantRow(
    signup: any,
    host: string,
    primaryDomain: string,
    fields: {
      planVersionId: string;
      trialEndsAt: Date | null;
      currentPeriodStart: Date;
      currentPeriodEnd: Date;
      subscription: Record<string, unknown>;
    },
  ) {
    if (this.provisioningEnabled()) {
      const sub: any = fields.subscription;
      try {
        return await this.platformDb!.withPlatform(
          this.provisioningCtx('write'),
          async (tx) => {
            const created = await createTenantRowSql(tx, {
              slug: signup.slug,
              name: signup.tenantName,
              ownerEmail: signup.ownerEmail,
              ownerPhone: signup.ownerPhone ?? null,
              host,
              baseDomain: primaryDomain,
              planVersionId: fields.planVersionId,
              trialEndsAt: fields.trialEndsAt,
              currentPeriodStart: fields.currentPeriodStart,
              currentPeriodEnd: fields.currentPeriodEnd,
              subscription: {
                planVersionId: sub.planVersionId,
                status: sub.status,
                currentPeriodStart: sub.currentPeriodStart,
                currentPeriodEnd: sub.currentPeriodEnd,
                trialEndsAt: sub.trialEndsAt ?? null,
                freePeriodsRemaining: sub.freePeriodsRemaining ?? 0,
                entitlementsSnapshot: sub.entitlementsSnapshot ?? {},
              },
              now: new Date(),
            });
            // Slug race: winner's rows, we wrote nothing — no audit.
            if (created.raced) throw new NoWrite<TenantWithDomains>(created.tenant);
            return created.tenant;
          },
          {
            audit: (tenant) => ({
              action: 'provisioning.tenant_create',
              entity: 'Tenant',
              entityId: tenant.id,
              tenantId: tenant.id,
              after: { slug: tenant.slug, status: tenant.status },
            }),
          },
        );
      } catch (err) {
        if (err instanceof NoWrite && err.row) return err.row;
        throw err;
      }
    }
    try {
      return await this.prisma.tenant.create({
        data: {
          slug: signup.slug,
          name: signup.tenantName,
          ownerEmail: signup.ownerEmail,
          ownerPhone: signup.ownerPhone,
          status: 'PROVISIONING',
          planVersionId: fields.planVersionId,
          trialEndsAt: fields.trialEndsAt,
          currentPeriodStart: fields.currentPeriodStart,
          currentPeriodEnd: fields.currentPeriodEnd,
          domains: {
            create: {
              host,
              type: 'SUBDOMAIN',
              baseDomain: primaryDomain,
              isPrimary: true,
              status: 'PENDING',
            },
          },
          subscription: { create: fields.subscription as any },
        },
        include: { domains: true, subscription: true },
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        const raced = await this.prisma.tenant.findUnique({
          where: { slug: signup.slug },
          include: { domains: true },
        });
        if (raced) return raced;
      }
      throw err;
    }
  }

  /**
   * Attach the purchased modules confirmed (never trial-granted) with
   * their bought quantity. Idempotent: existing rows keep their row
   * and get the quantity refreshed to the signup basket.
   */
  private async attachPurchaseModules(
    tenantId: string,
    resolved: ResolvedPurchase,
  ): Promise<void> {
    if (resolved.modules.length === 0) return;
    if (this.provisioningEnabled()) {
      await this.platformDb!.withPlatform(
        this.provisioningCtx('write'),
        (tx) =>
          attachPurchaseModulesRow(tx, {
            tenantId,
            modules: resolved.modules.map(({ addOn, quantity }) => ({
              addOnId: addOn.id,
              quantity,
            })),
            now: new Date(),
          }),
        {
          audit: (r) => ({
            action: 'provisioning.attach_purchase_modules',
            entity: 'Subscription',
            entityId: r.subscriptionId,
            tenantId,
            after: { attached: r.attached },
          }),
        },
      );
      return;
    }
    const subscription = await this.prisma.subscription.findUnique({
      where: { tenantId },
      select: { id: true },
    });
    if (!subscription) {
      throw new Error('Purchase tenant has no subscription to attach modules to');
    }
    const now = new Date();
    for (const { addOn, quantity } of resolved.modules) {
      await this.prisma.subscriptionAddOn.upsert({
        where: {
          subscriptionId_addOnId: {
            subscriptionId: subscription.id,
            addOnId: addOn.id,
          },
        },
        create: {
          subscriptionId: subscription.id,
          addOnId: addOn.id,
          startedAt: now,
          trialGranted: false,
          confirmedAt: now,
          quantity,
        },
        update: { quantity, confirmedAt: now, endedAt: null },
      });
    }
  }

  /**
   * Create the direct-purchase invoice exactly once per signup
   * (metadata.directPurchaseSignupId is the idempotency key the retry
   * path checks). One transaction: invoice (gross lines, advance +
   * coupon discount), coupon redemption, and — when the total settles
   * to zero (100% coupon) — the same paid-invoice effects a manual
   * proof approval runs, so the plan activates with no proof. An
   * OPEN invoice is paid later through the existing manual-proof
   * flow, whose approveProof activates the PAYMENT_PENDING subscription.
   */
  private async ensurePurchaseInvoice(
    signup: any,
    tenant: { id: string; slug: string; status: string },
    resolved: ResolvedPurchase,
  ): Promise<void> {
    if (!this.billing || !this.invoices || !this.offers) {
      throw new Error(
        'Direct-purchase billing is not configured on this server',
      );
    }
    // P11 dual-path: billing.money whole-op (SYSTEM job identity,
    // D1 audit in-tx, gated no-audit when the invoice already
    // exists). Settings snapshots are required on this path —
    // fail loud rather than guess tax/top-up config (flag OFF is
    // unaffected; production always provides SettingsService).
    if (
      billingMoneyEnabled({
        platformDb: this.platformDb,
        closureFlags: this.closureFlags,
      })
    ) {
      if (!this.settings) {
        throw new Error(
          'Direct-purchase billing settings are not configured on this server',
        );
      }
      const settings = this.settings;
      const invoicePlan = buildPurchaseInvoice(resolved);
      try {
        await runBillingMoney(
          { platformDb: this.platformDb, closureFlags: this.closureFlags },
          { systemJob: 'provisioning.purchase-invoice' },
          (r) => ({
            action: 'provisioning.purchase_invoice',
            entity: 'Invoice',
            entityId: r.invoiceId,
            tenantId: tenant.id,
            after: {
              number: r.number,
              status: r.status,
              total: r.total,
              discount: r.discount,
              couponDiscount: r.couponDiscount,
            },
          }),
          async (tx) => {
            const result = await ensurePurchaseInvoiceRow(tx, {
              tenantId: tenant.id,
              signupId: signup.id,
              planId: resolved.planVersion.plan.id,
              couponCode: resolved.couponCode,
              lines: invoicePlan.lines,
              advanceDiscount: invoicePlan.advanceDiscount,
              subtotal: invoicePlan.subtotal,
              billingMonths: resolved.billingMonths,
              modules: resolved.modules.map(({ addOn, quantity }) => ({
                id: addOn.id,
                slug: addOn.slug,
                quantity,
              })),
              planName: resolved.planVersion.plan.name,
              tax: settings.getTax(),
              settings: {
                email: settings.getSaasSmtp(),
                sms: settings.getSaasSms(),
              },
            });
            // Already existed: no write happened, so no audit row
            // may land (sentinel rollback; the advisory lock and
            // reads roll back with it).
            if (!result.created) throw new NoWrite(result as never);
            return result;
          },
        );
      } catch (err) {
        if (!(err instanceof NoWrite)) throw err;
      }
      return;
    }
    const existing = await this.prisma.invoice.findFirst({
      where: {
        tenantId: tenant.id,
        metadata: {
          path: ['directPurchaseSignupId'],
          equals: signup.id,
        },
      },
      select: { id: true },
    });
    if (existing) return;

    const subscription = await this.prisma.subscription.findUnique({
      where: { tenantId: tenant.id },
      select: { id: true },
    });
    if (!subscription) {
      throw new Error('Purchase tenant has no subscription to invoice');
    }
    const invoicePlan = buildPurchaseInvoice(resolved);
    const now = new Date();

    // Coupon: full validation incl. already-redeemed-by-this-tenant.
    // A code that expired between signup and provisioning fails the
    // provisioning loudly (retryable) instead of silently billing
    // full price for a basket the buyer saw discounted.
    let coupon: any = null;
    let couponDiscount = 0;
    if (resolved.couponCode) {
      coupon = await this.offers.validateCoupon(
        resolved.couponCode,
        tenant.id,
        resolved.planVersion.plan.id,
      );
      // Coupon applies to the amount after the advance discount.
      couponDiscount = couponDiscountFor(
        coupon,
        round2(invoicePlan.subtotal - invoicePlan.advanceDiscount),
      );
    }
    const discount = round2(invoicePlan.advanceDiscount + couponDiscount);

    await this.prisma.$transaction(async (tx: any) => {
      const invoice: any = await this.invoices!.createInvoice(
        {
          tenantId: tenant.id,
          subscriptionId: subscription.id,
          lines: invoicePlan.lines,
          discount,
          kind: 'SUBSCRIPTION',
          dueAt: now,
          // Period starts at settlement: with no invoice period and
          // a pending (already-ended) subscription period,
          // applyPaidInvoiceEffects opens the first paid period from
          // the payment date; prepaid months ride freePeriodsRemaining.
          metadata: {
            directPurchaseSignupId: signup.id,
            directPurchaseBillingMonths: resolved.billingMonths,
            advanceDiscount: invoicePlan.advanceDiscount,
            couponCode: resolved.couponCode,
            couponDiscount,
            modules: resolved.modules.map(({ addOn, quantity }) => ({
              id: addOn.id,
              slug: addOn.slug,
              quantity,
            })),
          },
          notes: `Direct purchase at signup — ${resolved.planVersion.plan.name}, ${resolved.billingMonths} month(s)`,
        },
        undefined,
        tx,
      );
      if (coupon) {
        await this.offers!.recordRedemption(
          tx,
          coupon.id,
          tenant.id,
          invoice.id,
        );
      }
      if (invoice.status === 'PAID') {
        await this.billing!.applyPaidInvoiceEffects(
          tx,
          {
            id: invoice.id,
            number: invoice.number,
            kind: invoice.kind,
            subscriptionId: subscription.id,
            periodStart: null,
            periodEnd: null,
          },
          tenant,
          now,
          true,
        );
      }
    });
  }

  /**
   * Attach ONLY the trial add-ons the console trial settings
   * explicitly list (Settings → Trial, `trialAddOnSlugs`), free for
   * the trial period, trial-granted (never billed until confirmed at
   * conversion). Trial is a normal free package (Boss 2026-12-13):
   * its plan-version features/limits are the entitlement truth, so
   * an unconfigured list (null) or an empty list attaches NOTHING —
   * no hardcoded full-product attach overriding the package config.
   * An explicit list is honoured exactly (active rows only; unknown
   * slugs ignored). Best-effort with a loud log: a failed attach must
   * never fail provisioning — the operator can attach from the
   * console. Idempotent (skipDuplicates) for the retry path.
   */
  private async attachTrialAddOns(tenantId: string): Promise<void> {
    try {
      const configuredSlugs =
        this.settings?.getTrialDefaults().trialAddOnSlugs ?? null;
      if (!configuredSlugs || configuredSlugs.length === 0) return;
      if (this.provisioningEnabled()) {
        try {
          await this.platformDb!.withPlatform(
            this.provisioningCtx('write'),
            async (tx) => {
              const result = await attachTrialAddOnsRow(tx, {
                tenantId,
                slugs: configuredSlugs,
                now: new Date(),
              });
              // No-write (not TRIAL / none active / all attached):
              // sentinel rollback so no audit row lands.
              if (result.inserted === 0) throw new NoWrite();
              return result;
            },
            {
              audit: (r) => ({
                action: 'provisioning.attach_trial_addons',
                entity: 'Subscription',
                entityId: null,
                tenantId,
                after: { inserted: r.inserted },
              }),
            },
          );
        } catch (err) {
          if (!(err instanceof NoWrite)) throw err;
        }
        return;
      }
      const subscription = await this.prisma.subscription.findUnique({
        where: { tenantId },
        select: { id: true, status: true },
      });
      if (!subscription || subscription.status !== 'TRIAL') return;
      const addOns = await this.prisma.addOn.findMany({
        where: { isActive: true, slug: { in: configuredSlugs } },
        select: { id: true },
      });
      if (addOns.length === 0) return;
      await this.prisma.subscriptionAddOn.createMany({
        data: addOns.map((addOn: any) => ({
          subscriptionId: subscription.id,
          addOnId: addOn.id,
          startedAt: new Date(),
          trialGranted: true,
        })),
        skipDuplicates: true,
      });
    } catch (err) {
      this.logger.error(
        `Trial add-on attach failed for tenant ${tenantId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
