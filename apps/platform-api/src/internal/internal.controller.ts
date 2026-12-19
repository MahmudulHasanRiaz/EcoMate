import {
  BadGatewayException,
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Header,
  HttpCode,
  Logger,
  NotFoundException,
  Optional,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  ServiceUnavailableException,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { BillingModeService } from '../billing/billing-mode.service';
import { BillingService } from '../billing/billing.service';
import { SubmitProofDto } from '../billing/dto/submit-proof.dto';
import { InvoiceService } from '../billing/invoice.service';
import { OffersService } from '../billing/offers.service';
import { AuditService } from '../common/audit.service';
import {
  PlatformMailService,
  sanitizeMailErrorMessage,
} from '../common/platform-mail.service';
import { RedisRateLimitService } from '../common/rate-limit/redis-rate-limit.service';
import {
  DomainConfigService,
  RESERVED_SLUGS,
  type DomainConfig,
} from '../config/domain-config.service';
import { CreateTopUpDto } from '../email-balance/dto/create-top-up.dto';
import { CreateTopUpDto as CreateSmsTopUpDto } from '../sms-balance/dto/create-top-up.dto';
import { EmailBalanceService } from '../email-balance/email-balance.service';
import { SmsBalanceService } from '../sms-balance/sms-balance.service';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
  mintSystemContext,
  type PlatformClosureKey,
  type PlatformPurpose,
} from '../database';
import { PlatformPrismaService } from '../prisma/prisma.service';
import {
  domainByHostForResolve,
  inboxBindingForResolve,
  invoiceOwner,
  listPublicPaymentMethods,
  listRegistryTenants,
  listTenantInvoices,
  platformSettingValue,
  tenantBySlugForResolve,
  tenantEntitlements,
} from './internal.drizzle';
import {
  ImpersonationAlreadyRecordedError,
  claimInboxBinding as claimInboxBindingSql,
  recordImpersonationConsumed as recordImpersonationConsumedSql,
  releaseInboxBinding as releaseInboxBindingSql,
} from './internal.writes.drizzle';
import { RetentionService } from '../retention/retention.service';
import { SettingsService } from '../settings/settings.service';
import { resolveBlockedAreas, resolveBlockingConfig } from '../pricing/blocking';
import {
  parsePricingDocument,
  resolveVersionPricing,
} from '../pricing/pricing-document';
import { resolveEffectivePricing } from '../pricing/pricing-engine';
import {
  activeAddOnWhere,
  addOnFeaturesOf,
  effectiveTenantFeatures,
  unlockFeaturesOf,
} from '../features/effective-features';
import {
  mergeAddOnLimits,
  mergePlanLimitsWithOverrides,
} from '../usage/usage.limits';
import { ImpersonationConsumedDto } from './dto/impersonation-consumed.dto';
import {
  ORGANIZATION_LIMIT_SETTING_KEY,
  parseOrganizationLimitSetting,
} from './organization-limit';
import {
  assertValidAuthMailRequest,
  AuthMailSendDto,
} from './dto/auth-mail-send.dto';
import {
  ClaimInboxBindingDto,
  ReleaseInboxBindingDto,
} from './dto/inbox-binding.dto';
import { SaasSmsSendDto } from './dto/saas-sms-send.dto';
import { TenantSmsSendDto } from './dto/tenant-sms-send.dto';
import { normalizeBdMobile } from '../sms-gateway/normalize';
import { SaasSmtpSendDto } from './dto/saas-smtp-send.dto';
import { InternalServiceGuard } from './internal-service.guard';

/**
 * Auth-mail rate limits (Option 2, 2026-11-27) — sliding 60 s windows
 * on the shared Redis limiter (in-memory fallback per replica when Redis
 * is down). Per-recipient 20/min stops one mailbox being flooded;
 * global 200/min bounds the endpoint's total volume. 429 beyond.
 * These sit BEHIND the InternalServiceGuard: the only legitimate caller
 * is the auth service, so a limit hit means a bug or a leaked service
 * token, never a normal user. The limits are deliberately tighter than
 * the auth service's own OTP request limits — this endpoint is the
 * last hop before real mail leaves the platform.
 */
const AUTH_MAIL_PER_RECIPIENT_LIMIT = 20;
const AUTH_MAIL_GLOBAL_LIMIT = 200;
const AUTH_MAIL_WINDOW_MS = 60_000;

/**
 * Tenant order-SMS rate limits (sliding 60 s windows, behind the
 * InternalServiceGuard). Order SMS is prepaid per segment, so the
 * balance is the real spend limiter; these bounds stop a buggy tenant
 * backend loop (or a leaked service token) from draining one tenant's
 * balance or flooding one customer: 10/min to the same recipient for
 * one tenant (order events to one customer are a handful), 180/min
 * per tenant (a large store's order burst), 900/min global (provider
 * throughput headroom across tenants). 429 beyond — the caller should
 * retry with backoff under the SAME reference (idempotent).
 */
const TENANT_SMS_PER_RECIPIENT_LIMIT = 10;
const TENANT_SMS_PER_TENANT_LIMIT = 180;
const TENANT_SMS_GLOBAL_LIMIT = 900;
const TENANT_SMS_WINDOW_MS = 60_000;

/**
 * Rate-limit key for a recipient: the normalized 880... form, so
 * 01.../+880.../880... spellings of one number share one bucket
 * instead of multiplying the limit. Unparseable numbers fall back to
 * the raw lowercased value (the send itself then fails invalid_number
 * without consuming).
 */
function smsRecipientKey(to: string): string {
  try {
    return normalizeBdMobile(to);
  } catch {
    return to.trim().toLowerCase();
  }
}

function normaliseResolveHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '');
}

/**
 * Host classification for resolve-host, mirroring the tenant backend's
 * resolveTenantHost (apps/backend/src/tenancy/tenant-host.ts) exactly —
 * including trying the next, more-specific base domain when a suffix match
 * leaves a dotted slug, and treating a base-suffix host with no valid slug
 * as unknown rather than custom. Keep the two in sync.
 */
export function classifyResolveHost(
  rawHost: string,
  config: DomainConfig,
):
  | { kind: 'platform' | 'unknown'; host: string }
  | { kind: 'tenant'; host: string; slug: string }
  | { kind: 'custom'; host: string } {
  const host = normaliseResolveHost(rawHost);
  if (!host) return { kind: 'unknown', host };
  for (const platformHost of Object.values(config.platformHosts)) {
    if (host === platformHost) return { kind: 'platform', host };
  }
  if (
    host === 'saas.em.commercians.com' &&
    config.platformHosts.platformAdmin === 'console.em.commercians.com'
  ) {
    return { kind: 'platform', host };
  }
  let matchedBase = false;
  for (const baseDomain of config.baseDomains) {
    if (host === baseDomain) return { kind: 'platform', host };
    const suffix = `.${baseDomain}`;
    if (!host.endsWith(suffix)) continue;
    matchedBase = true;
    const slug = host.slice(0, -suffix.length);
    if (!slug || slug.includes('.')) continue;
    if (RESERVED_SLUGS.has(slug)) return { kind: 'unknown', host };
    return { kind: 'tenant', host, slug };
  }
  if (matchedBase) return { kind: 'unknown', host };
  if (host === config.customDomainCname) return { kind: 'platform', host };
  return { kind: 'custom', host };
}

class ApplyCouponDto {
  @IsString()
  @MinLength(1)
  @MaxLength(30)
  code!: string;
}

@Controller('internal')
@UseGuards(InternalServiceGuard)
export class InternalController {
  private readonly logger = new Logger(InternalController.name);

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly billing: BillingService,
    private readonly billingMode: BillingModeService,
    private readonly invoices: InvoiceService,
    private readonly emailBalance: EmailBalanceService,
    private readonly smsBalance: SmsBalanceService,
    private readonly domainConfig: DomainConfigService,
    private readonly audit: AuditService,
    private readonly platformMail: PlatformMailService,
    private readonly rateLimit: RedisRateLimitService,
    private readonly settings: SettingsService,
    // @Optional: older specs construct this controller without the
    // retention service; only the media-retention endpoint uses it.
    @Optional() private readonly retention?: RetentionService,
    // @Optional: older specs construct without offers; only the
    // tenant coupon endpoint uses it (BillingModule provides it).
    @Optional() private readonly offers?: OffersService,
    // Platform P3-D dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs; Nest injects once the
    // coordinator registers the 'internal.reads' closure /
    // 'internal.read' purpose (registry + purpose tables + env).
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private readsEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags?.isEnabled('internal.reads' as never)
    );
  }

  // Coordinator integration (P5-D): register 'internal.writes' +
  // PLATFORM_DRIZZLE_CLOSURE_INTERNAL_WRITES env pass-throughs OFF
  // and purpose 'internal.write' (NO operator roles — system-only;
  // default operationClass 'write'; context.ts allowlist
  // ['write']). Casts drop once registered; pre-registration the
  // flag fails to Prisma in production and the purpose mint throws.
  private writesEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags?.isEnabled(
        'internal.writes' as PlatformClosureKey,
      )
    );
  }

  private systemWriteCtx() {
    return mintSystemContext({
      job: 'internal-service',
      purpose: 'internal.write' as PlatformPurpose,
      operationClass: 'write',
    });
  }

  /** Internal-service surface: no operator — system identity (D2). */
  private systemCtx() {
    return mintSystemContext({
      job: 'internal-service',
      purpose: 'internal.read' as never,
      operationClass: 'read',
    });
  }

  @Get('tenants/registry')
  async registry() {
    const now = new Date();
    const tenants = this.readsEnabled()
      ? await this.platformDb!.withPlatform(this.systemCtx(), (tx) =>
          listRegistryTenants(tx, now),
        )
      : await this.prisma.tenant.findMany({
      where: { status: { not: 'DELETED' } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        slug: true,
        // Console-inbox system tenant: published like any tenant so
        // the backend can scope the support inbox, but with forced
        // features / no quota / no blocking below.
        isSystem: true,
        // Display name for the no-storefront placeholder on the tenant's
        // main domain (Boss domain model 2026-12-09).
        name: true,
        status: true,
        trialEndsAt: true,
        graceEndsAt: true,
        domains: {
          orderBy: { id: 'asc' },
          select: {
            host: true,
            type: true,
            status: true,
            isPrimary: true,
            role: true,
          },
        },
        subscription: {
          select: {
            status: true,
            trialEndsAt: true,
            currentPeriodStart: true,
            currentPeriodEnd: true,
            addOns: {
              where: activeAddOnWhere(now),
              orderBy: { id: 'asc' },
              select: {
                quantity: true,
                addOn: { select: { slug: true, features: true, limits: true } },
              },
            },
          },
        },
        planVersion: {
          select: {
            price: true,
            currency: true,
            features: true,
            limits: true,
            pricing: true,
            plan: { select: { name: true } },
          },
        },
        limitOverrides: {
          orderBy: [{ key: 'asc' }, { id: 'asc' }],
          select: { key: true, value: true },
        },
        blockingOverride: {
          select: { mode: true, blockedAreas: true },
        },
        pricingOverrides: {
          orderBy: [{ key: 'asc' }, { id: 'asc' }],
          select: { key: true, value: true },
        },
        purchases: {
          where: {
            status: 'APPLIED',
            type: { in: ['RATE_TIER', 'FEATURE_UNLOCK'] },
          },
          orderBy: [
            { appliedAt: { sort: 'asc', nulls: 'last' } },
            { id: 'asc' },
          ],
          select: { type: true, feeKey: true, effect: true },
        },
      },
    });

    // Batched billing state (audit P1 N+1): ONE constant-query call
    // for every tenant instead of isPostpaid + getTrustedStatus per
    // tenant on this 60 s-polled endpoint.
    const billingState = await this.billingMode.registryBillingState(
      tenants.map((tenant) => tenant.id),
      'orders_per_month',
    );

    return {
      generatedAt: new Date().toISOString(),
      // Live domain config: the tenant backend resolves hosts from this
      // (synced every TENANT_REGISTRY_REFRESH_MS) instead of its own env,
      // so a console domain change reaches backend resolution without a
      // backend restart. The backend falls back to env when absent.
      domains: this.domainConfig.getConfig() satisfies DomainConfig,
      tenants: tenants.map((tenant) => {
        const planPricing = parsePricingDocument(
          tenant.planVersion?.pricing,
        );
        // Strict blocking (§9): the platform computes blockedAreas here;
        // the backend only enforces what the registry says.
        const blockingConfig = resolveBlockingConfig({
          planBlocking: planPricing.blocking ?? null,
          override: tenant.blockingOverride ?? null,
        });
        // The system tenant is never blocked: it has no subscription
        // to lapse, and blocking it would kill the support inbox.
        const blockedAreas = tenant.isSystem
          ? []
          : resolveBlockedAreas({
              subscriptionStatus: tenant.subscription?.status ?? null,
              tenantStatus: tenant.status,
              graceEndsAt: tenant.graceEndsAt,
              config: blockingConfig,
              now,
            });

        // Features: plan + active add-ons + applied feature-unlock
        // purchases (§10.3 step 4) — the ONE union in
        // features/effective-features.ts, shared with the platform's own
        // entitlement gates so a gate can never deny what the registry
        // grants (custom-domain bug 2026-12-04).
        const unlockFeatures = unlockFeaturesOf(tenant.purchases);
        const rateTierPurchases: Array<{
          feeKey: string;
          perOrderRate: number;
        }> = [];
        for (const purchase of tenant.purchases ?? []) {
          const effect = (purchase.effect ?? {}) as {
            perOrderRate?: unknown;
          };
          if (
            purchase.type === 'RATE_TIER' &&
            typeof effect.perOrderRate === 'number'
          ) {
            rateTierPurchases.push({
              feeKey: purchase.feeKey,
              perOrderRate: effect.perOrderRate,
            });
          }
        }
        const addOnFeatures = addOnFeaturesOf(tenant.subscription?.addOns);
        const effectiveFeatures = effectiveTenantFeatures({
          planFeatures: tenant.planVersion?.features,
          addOnFeatures,
          unlockFeatures,
        });
        // System tenant: explicit INTERNAL entitlements, published as
        // its synthetic plan below so every tenant gate (connect,
        // enable, list, send, reactions) works uniformly — the
        // console inbox is treated like a tenant, never special-cased
        // at call sites. No plan row / subscription / billing: this
        // list is the auditable grant, applied automatically on each
        // registry sync (existing production system tenant included,
        // no migration or manual DB edit). storefront is required
        // because Website Live Chat depends on it; each inbox_*
        // channel micro-feature must be listed or that channel's
        // connect gate denies it (2026-12-13 production bug).
        // Payment-pending (Boss 2026-12-14): unpaid manual/cash buyer
        // gets NO plan/add-on features and no public storefront
        // (storefrontEnabled resolves false from this empty list)
        // until approval; login/basic setup/billing are guard-level
        // allowances in the tenant backend, not features.
        const paymentPending =
          tenant.status === 'PAYMENT_PENDING' ||
          tenant.subscription?.status === 'PAYMENT_PENDING';
        const features = paymentPending
          ? []
          : tenant.isSystem
          ? [
              ...new Set([
                ...effectiveFeatures,
                'admin_unified_inbox',
                'storefront',
                'inbox_facebook',
                'inbox_instagram',
                'inbox_whatsapp',
                'inbox_tiktok',
                'inbox_website_chat',
              ]),
            ]
          : effectiveFeatures;
        // Add-on grants only RAISE a finite cap: an absent plan key is
        // unlimited and a finite grant must never cap it (mergeAddOnLimits).
        const limits = mergeAddOnLimits(
          mergePlanLimitsWithOverrides(
            tenant.planVersion?.limits,
            tenant.limitOverrides,
          ),
          (tenant.subscription?.addOns ?? []).map((row) => ({
            limits: row.addOn.limits,
            quantity: row.quantity,
          })),
        );

        // Effective pricing for the tenant plan page (display only —
        // the backend never computes money).
        const { pricing: effectivePricing } = resolveEffectivePricing({
          versionPricing: tenant.planVersion
            ? resolveVersionPricing(tenant.planVersion)
            : {},
          overrides: (tenant.pricingOverrides ?? []).map((row) => ({
            key: row.key,
            value: Number(row.value),
          })),
          rateTierPurchases,
        });

        // C2b quota state (2C): the backend enforces the prepaid pause
        // from this — the platform owns the numbers (included, period,
        // grace, postpaid); the backend only counts live orders against
        // them. `included: null` = no metering, no quota. `postpaid:
        // true` = a postpaid exception for orders — use first, invoice
        // later, never quota-paused.
        const metering = planPricing.metering ?? null;
        // System tenant: no metering, no quota block, ever.
        const quotaState = tenant.isSystem
          ? {
              included: null,
              periodStart: null,
              periodEnd: null,
              posGraceOrders:
                this.settings.getBillingSettings().posGraceOrders,
              postpaid: true,
            }
          : {
              included: metering ? metering.included : null,
              periodStart:
                tenant.subscription?.currentPeriodStart?.toISOString() ??
                null,
              periodEnd:
                tenant.subscription?.currentPeriodEnd?.toISOString() ?? null,
              posGraceOrders:
                planPricing.blocking?.posGraceOrders ??
                this.settings.getBillingSettings().posGraceOrders,
              postpaid: billingState.get(tenant.id)?.postpaid ?? false,
            };

        return {
          id: tenant.id,
          slug: tenant.slug,
          name: tenant.name,
          status: tenant.status,
          isSystem: tenant.isSystem === true,
          trialEndsAt: tenant.trialEndsAt,
          graceEndsAt: tenant.graceEndsAt,
          hosts: tenant.domains
            .filter(
              (domain) =>
                // Ready means ready: a PENDING subdomain host must
                // not resolve against a half-seeded tenant.
                domain.status === 'VERIFIED' || domain.status === 'ACTIVE',
            )
            .map((domain) => domain.host),
          // Canonical/main host + explicit redirect aliases, so backend
          // resolve/storefront canonical sync agree with the edge.
          mainHost:
            tenant.domains.find((domain) => domain.isPrimary)?.host ?? null,
          redirectHosts: tenant.domains
            .filter(
              (domain) =>
                domain.role === 'REDIRECT' &&
                (domain.status === 'VERIFIED' || domain.status === 'ACTIVE'),
            )
            .map((domain) => domain.host),
          subscription: tenant.subscription
            ? {
                status: tenant.subscription.status,
                trialEndsAt: tenant.subscription.trialEndsAt,
                currentPeriodEnd: tenant.subscription.currentPeriodEnd,
              }
            : null,
          // The system tenant has no plan row; publish a synthetic
          // plan carrying the forced features so backend entitlement
          // checks (which read plan.features) grant the inbox.
          plan: tenant.planVersion
            ? {
                name: tenant.planVersion.plan.name,
                features,
                limits,
              }
            : tenant.isSystem
              ? { name: 'EcoMate Support', features, limits }
              : null,
          blockedAreas,
          quotaState,
          // Trusted postpaid + security deposit (Boss 2026-12-16):
          // console-enabled only; the tenant backend shows the held
          // deposit / required deposit / unpaid top-up from this.
          // Null for the system tenant (never billed) and for tenants
          // that have never had a '*' grant.
          trustedPostpaid: tenant.isSystem
            ? null
            : (() => {
                const status = billingState.get(tenant.id)?.trusted;
                return status && (status.enabled || status.depositHeld > 0)
                  ? status
                  : null;
              })(),
          effectivePricing: {
            baseFee: effectivePricing.baseFee?.amount ?? null,
            ratePerUnit: effectivePricing.metering?.ratePerUnit ?? null,
            minimumMonthly: effectivePricing.metering?.minimumMonthly ?? null,
            currency: effectivePricing.baseFee?.currency ?? 'BDT',
          },
        };
      }),
    };
  }

  /**
   * Resolve a request Host to its tenant (Go courier webhook intake,
   * 2026-12-10): go-api cannot query tenant tables before it knows the
   * tenant, and courier webhooks carry no account id — only the Host.
   * Mirrors inbox binding resolution: 404 = unknown/platform/reserved
   * host (caller drops/404s, no oracle), transport/5xx = retry. Behind
   * InternalServiceGuard like every internal route.
   *
   * Semantics match the tenant backend exactly (TenantMiddleware +
   * registry): slug subdomains on any configured base domain (aliases
   * included), custom domains only when the TenantDomain row is a
   * SUBDOMAIN row or VERIFIED/ACTIVE (the registry hosts rule — redirect
   * aliases included, since /api/* answers on aliases), DELETED tenants
   * never resolve. Suspended tenants DO resolve with their status —
   * processing decides, exactly as the Node webhook path runs under
   * tenant context regardless of subscription state.
   */
  @Get('tenants/resolve-host')
  async resolveTenantHost(@Query('host') host?: string) {
    if (!host?.trim()) {
      throw new BadRequestException('host is required');
    }
    const classified = classifyResolveHost(host, this.domainConfig.getConfig());
    if (classified.kind === 'platform' || classified.kind === 'unknown') {
      throw new NotFoundException('Tenant host not found');
    }
    if (classified.kind === 'tenant') {
      const tenant = this.readsEnabled()
        ? await this.platformDb!.withPlatform(this.systemCtx(), (tx) =>
            tenantBySlugForResolve(tx, classified.slug),
          )
        : await this.prisma.tenant.findUnique({
            where: { slug: classified.slug },
            select: { id: true, slug: true, status: true },
          });
      if (!tenant || tenant.status === 'DELETED') {
        throw new NotFoundException('Tenant host not found');
      }
      return { tenantId: tenant.id, slug: tenant.slug, status: tenant.status };
    }
    const domain = this.readsEnabled()
      ? await this.platformDb!.withPlatform(this.systemCtx(), (tx) =>
          domainByHostForResolve(tx, classified.host),
        )
      : await this.prisma.tenantDomain.findUnique({
          where: { host: classified.host },
          select: {
            type: true,
            status: true,
            tenant: { select: { id: true, slug: true, status: true } },
          },
        });
    const usable =
      domain &&
      (domain.type === 'SUBDOMAIN' ||
        domain.status === 'VERIFIED' ||
        domain.status === 'ACTIVE');
    if (!usable || !domain.tenant || domain.tenant.status === 'DELETED') {
      throw new NotFoundException('Tenant host not found');
    }
    return {
      tenantId: domain.tenant.id,
      slug: domain.tenant.slug,
      status: domain.tenant.status,
    };
  }

  /**
   * Central-auth impersonation reconciliation (Phase 3, survey §16.7).
   * The auth service POSTs this best-effort after a successful D8
   * consume (`GET /api/better-auth/impersonation/consume`) — it was
   * silently 404ing until this endpoint landed.
   *
   * The handoff row lives in the auth service's database (the platform
   * has no new-handoff record — the old `ImpersonationSession` table
   * belongs to the legacy bridge and retires in Phase 4), so the
   * consumption is recorded as an audit row keyed by `handoffId`.
   * `adminUserId` is a CENTRAL user id, not a PlatformUser id, so it
   * goes in the audit `after` JSON — never in `actorId`, whose FK
   * points at PlatformUser and would reject it. Idempotent: a retried
   * callback with the same `handoffId` returns `{ duplicate: true }`
   * without writing a second row. Unknown tenant → 404 (the auth
   * service logs the failure and still redirects — the callback never
   * blocks the operator).
   */
  @Post('impersonations/consumed')
  @HttpCode(200)
  async impersonationConsumed(@Body() dto: ImpersonationConsumedDto) {
    // internal.writes (P11-C): existence + dedupe + the audit
    // record itself in ONE tx (advisory-locked on handoffId);
    // duplicate = sentinel rollback, no second row. Flag OFF =
    // Prisma path below, byte-identical.
    if (this.writesEnabled()) {
      try {
        await this.platformDb!.withPlatform(
          this.systemWriteCtx(),
          (tx) =>
            recordImpersonationConsumedSql(tx, {
              organizationId: dto.organizationId,
              handoffId: dto.handoffId,
            }),
          {
            audit: {
              tenantId: dto.organizationId,
              action: 'tenant.impersonate.consumed',
              entity: 'Tenant',
              entityId: dto.organizationId,
              after: {
                handoffId: dto.handoffId,
                targetUserId: dto.targetUserId,
                adminUserId: dto.adminUserId,
                consumedAt: dto.consumedAt,
              },
            },
          },
        );
      } catch (err) {
        if (err instanceof ImpersonationAlreadyRecordedError) {
          return { ok: true, recorded: false, duplicate: true };
        }
        throw err;
      }
      return { ok: true, recorded: true };
    }
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: dto.organizationId },
      select: { id: true },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');
    const existing = await this.prisma.auditLog.findFirst({
      where: {
        action: 'tenant.impersonate.consumed',
        entityId: dto.organizationId,
        after: { path: ['handoffId'], equals: dto.handoffId },
      },
      select: { id: true },
    });
    if (existing) {
      return { ok: true, recorded: false, duplicate: true };
    }
    await this.audit.record({
      tenantId: dto.organizationId,
      action: 'tenant.impersonate.consumed',
      entity: 'Tenant',
      entityId: dto.organizationId,
      after: {
        handoffId: dto.handoffId,
        targetUserId: dto.targetUserId,
        adminUserId: dto.adminUserId,
        consumedAt: dto.consumedAt,
      },
    });
    return { ok: true, recorded: true };
  }

  /**
   * Organization limit for the central auth service (D12, Phase 3,
   * survey §16.7). The service fetches this (60 s cache) and falls
   * back to its `AUTH_ORG_LIMIT` env (default 5) while the endpoint
   * 404s. Reads the `organization_limit` PlatformSetting row — the
   * same row the console settings UI will edit in a later phase
   * (Phase 4); until then the row is managed directly and an absent
   * or malformed row returns the D12 default. See
   * `./organization-limit.ts` for the parsing/clamping rules.
   */
  @Get('settings/organization-limit')
  async organizationLimit() {
    if (this.readsEnabled()) {
      const value = await this.platformDb!.withPlatform(
        this.systemCtx(),
        (tx) => platformSettingValue(tx, ORGANIZATION_LIMIT_SETTING_KEY),
      );
      return parseOrganizationLimitSetting(value ?? null);
    }
    const row = await this.prisma.platformSetting.findUnique({
      where: { key: ORGANIZATION_LIMIT_SETTING_KEY },
    });
    return parseOrganizationLimitSetting(row?.value ?? null);
  }

  /**
   * OAuth provider config for the central auth service (console OAuth
   * settings UI). The service fetches this (60 s cache) and falls back
   * to its AUTH_*_ID/SECRET env vars while the endpoint 404s or the
   * row is empty — see src/oauth-settings-loader.ts. Returns the FULL
   * stored config INCLUDING the decrypted clientSecrets: this route
   * sits behind the InternalServiceGuard (service token only) and must
   * never be exposed to the console — the console uses
   * GET /settings/oauth (public view, no secrets).
   */
  @Get('settings/oauth')
  async oauthSettings() {
    return this.settings.getOAuth();
  }

  /**
   * Shopify OAuth app config for the tenant backend (one-click store
   * connect). Returns the FULL stored config INCLUDING the decrypted
   * clientSecret plus `stored` (false while no console row exists —
   * the backend then falls back to its legacy env vars). Behind the
   * InternalServiceGuard like settings/oauth; never expose to the
   * console — the console uses GET /settings/shopify-oauth.
   */
  @Get('settings/shopify-oauth')
  async shopifyOAuthSettings() {
    return this.settings.getShopifyOAuth();
  }

  /**
   * Unified Inbox channel-app config for the tenant backend
   * (Meta/WhatsApp/TikTok connect). Returns the FULL stored config
   * INCLUDING the decrypted secrets plus `stored` (false while no
   * console row exists). Behind the InternalServiceGuard like
   * settings/shopify-oauth; never expose to the console — the console
   * uses GET /settings/inbox-channel-apps (masked public view).
   */
  @Get('settings/inbox-channel-apps')
  async inboxChannelAppsSettings() {
    return this.settings.getInboxChannelApps();
  }

  /**
   * Marketing Attribution platform-app config for the tenant backend
   * (Meta/Google/TikTok ad-account connect; each provider
   * independently enabled). Returns the FULL stored config INCLUDING
   * the decrypted secrets plus `stored` (false while no console row
   * exists — every provider is then unavailable; there is no env
   * fallback). Behind the InternalServiceGuard like
   * settings/inbox-channel-apps; never expose to the console — the
   * console uses GET /settings/marketing-attribution-apps (masked
   * public view). The backend must derive tenant-facing availability
   * from `enabled` + required fields per provider and must never
   * forward the secrets to a tenant surface or a log line.
   */
  @Get('settings/marketing-attribution-apps')
  async marketingAttributionAppsSettings() {
    return this.settings.getMarketingAttributionApps();
  }

  /**
   * Claim a Unified Inbox channel account for one tenant. The
   * (channel, externalAccountId) unique row is the global registry:
   * a claim by another tenant is a generic 409 (no identifying data
   * about the owner); a re-claim by the owning tenant is idempotent
   * and refreshes the connectionId / reactivates the binding.
   */
  @Post('inbox-bindings/claim')
  @HttpCode(200)
  async claimInboxBinding(@Body() dto: ClaimInboxBindingDto) {
    const channel = dto.channel.trim().toLowerCase();
    const externalAccountId = dto.externalAccountId.trim();
    // internal.writes dual-path (flag OFF = Prisma byte-identical
    // below; SQL path gains a D1 audit row — see
    // internal.writes.drizzle.ts header).
    if (this.writesEnabled()) {
      const result = await this.platformDb!.withPlatform(
        this.systemWriteCtx(),
        (tx) =>
          claimInboxBindingSql(tx, {
            channel,
            externalAccountId,
            tenantId: dto.tenantId,
            connectionId: dto.connectionId,
          }),
        {
          audit: (r) => ({
            action: 'internal.inbox-binding.claim',
            entity: 'InboxAccountBinding',
            entityId: r.id,
            // No descriptor tenantId: AuditLog.tenantId is an FK and
            // claim never verifies the tenant row exists.
            after: { ...r.binding, created: r.created },
          }),
        },
      );
      return result.binding;
    }
    const where = { channel_externalAccountId: { channel, externalAccountId } };
    const existing = await this.prisma.inboxAccountBinding.findUnique({
      where,
    });
    if (existing) {
      if (existing.tenantId !== dto.tenantId) {
        throw new ConflictException(
          'This account is already connected to another store',
        );
      }
      const updated = await this.prisma.inboxAccountBinding.update({
        where,
        data: { connectionId: dto.connectionId, status: 'ACTIVE' },
      });
      return this.inboxBindingView(updated);
    }
    try {
      const created = await this.prisma.inboxAccountBinding.create({
        data: {
          channel,
          externalAccountId,
          tenantId: dto.tenantId,
          connectionId: dto.connectionId,
        },
      });
      return this.inboxBindingView(created);
    } catch (err) {
      // Lost a concurrent claim race on the unique index: re-read and
      // apply the same owner/other-tenant rule as the fast path.
      if ((err as { code?: string })?.code !== 'P2002') throw err;
      const winner = await this.prisma.inboxAccountBinding.findUnique({
        where,
      });
      if (!winner || winner.tenantId !== dto.tenantId) {
        throw new ConflictException(
          'This account is already connected to another store',
        );
      }
      const updated = await this.prisma.inboxAccountBinding.update({
        where,
        data: { connectionId: dto.connectionId, status: 'ACTIVE' },
      });
      return this.inboxBindingView(updated);
    }
  }

  /**
   * Resolve an inbound channel account to its owning tenant (webhook
   * routing, before any tenant-DB query). 404 when unbound.
   */
  @Get('inbox-bindings/resolve')
  async resolveInboxBinding(
    @Query('channel') channel?: string,
    @Query('externalAccountId') externalAccountId?: string,
  ) {
    if (!channel?.trim() || !externalAccountId?.trim()) {
      throw new BadRequestException(
        'channel and externalAccountId are required',
      );
    }
    const binding = this.readsEnabled()
      ? await this.platformDb!.withPlatform(this.systemCtx(), (tx) =>
          inboxBindingForResolve(
            tx,
            channel.trim().toLowerCase(),
            externalAccountId.trim(),
          ),
        )
      : await this.prisma.inboxAccountBinding.findUnique({
          where: {
            channel_externalAccountId: {
              channel: channel.trim().toLowerCase(),
              externalAccountId: externalAccountId.trim(),
            },
          },
        });
    if (!binding) throw new NotFoundException('Inbox binding not found');
    return {
      tenantId: binding.tenantId,
      connectionId: binding.connectionId,
      status: binding.status,
    };
  }

  /**
   * Release a channel-account binding. Only the owning tenant can
   * release it: a release naming another tenant (or an unbound
   * account) is a 404 and deletes nothing.
   */
  @Post('inbox-bindings/release')
  @HttpCode(200)
  async releaseInboxBinding(@Body() dto: ReleaseInboxBindingDto) {
    const channel = dto.channel.trim().toLowerCase();
    const externalAccountId = dto.externalAccountId.trim();
    if (this.writesEnabled()) {
      await this.platformDb!.withPlatform(
        this.systemWriteCtx(),
        (tx) =>
          releaseInboxBindingSql(tx, {
            channel,
            externalAccountId,
            tenantId: dto.tenantId,
          }),
        {
          audit: (r) => ({
            action: 'internal.inbox-binding.release',
            entity: 'InboxAccountBinding',
            entityId: r.id,
            before: { channel, externalAccountId, tenantId: dto.tenantId },
          }),
        },
      );
      return { released: true, channel, externalAccountId };
    }
    const { count } = await this.prisma.inboxAccountBinding.deleteMany({
      where: { channel, externalAccountId, tenantId: dto.tenantId },
    });
    if (count === 0) throw new NotFoundException('Inbox binding not found');
    return { released: true, channel, externalAccountId };
  }

  private inboxBindingView(binding: {
    channel: string;
    externalAccountId: string;
    tenantId: string;
    connectionId: string;
    status: string;
  }) {
    return {
      channel: binding.channel,
      externalAccountId: binding.externalAccountId,
      tenantId: binding.tenantId,
      connectionId: binding.connectionId,
      status: binding.status,
    };
  }

  /**
   * Tenant-facing payment methods (tenant billing checkout / signup
   * invoice payment, via the backend): ACTIVE + PUBLIC only.
   * ADMIN_ONLY methods are console-only and never listed here; the
   * proof/deposit services reject them too, so hiding is not the
   * only line of defence.
   */
  @Get('payment-methods')
  async paymentMethods() {
    if (this.readsEnabled()) {
      return this.platformDb!.withPlatform(this.systemCtx(), (tx) =>
        listPublicPaymentMethods(tx),
      );
    }
    return this.prisma.paymentMethod.findMany({
      where: { isActive: true, visibility: 'PUBLIC' },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        type: true,
        name: true,
        accountNumber: true,
        accountName: true,
        instructions: true,
        qrMediaUrl: true,
        sortOrder: true,
      },
    });
  }

  /**
   * Invoice-list query bounds (audit P1 unbounded fetch): optional
   * single-invoice / status filters plus limit/offset. Default cap
   * 200 (max 500) — the tenant billing page lists monthly invoices,
   * so 200 is >16 years; callers needing one invoice pass invoiceId
   * instead of downloading every invoice with lines/payments. The
   * response stays a bare array (backward compatible); truncation
   * is logged, and limit+1 probing makes it exact, never silent.
   */
  private invoiceListQuery(
    query: Record<string, string | string[] | undefined>,
  ): {
    invoiceId?: string;
    status?: 'DRAFT' | 'OPEN' | 'PAID' | 'VOID' | 'UNCOLLECTIBLE';
    limit: number;
    offset: number;
  } {
    const one = (value: string | string[] | undefined) =>
      Array.isArray(value) ? value[0] : value;
    const invoiceId = one(query.invoiceId)?.trim() || undefined;
    const statusRaw = one(query.status)?.trim().toUpperCase() || undefined;
    const statuses = ['DRAFT', 'OPEN', 'PAID', 'VOID', 'UNCOLLECTIBLE'];
    if (statusRaw && !statuses.includes(statusRaw)) {
      throw new BadRequestException(
        `Unknown invoice status "${statusRaw}" — expected one of ${statuses.join(', ')}`,
      );
    }
    const parseBound = (
      raw: string | undefined,
      fallback: number,
      name: string,
    ) => {
      if (raw === undefined || raw.trim() === '') return fallback;
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 0) {
        throw new BadRequestException(
          `Invoice list ${name} must be a non-negative integer`,
        );
      }
      return value;
    };
    const limit = Math.min(
      500,
      Math.max(1, parseBound(one(query.limit), 200, 'limit')),
    );
    const offset = parseBound(one(query.offset), 0, 'offset');
    return {
      invoiceId,
      status: statusRaw as
        | 'DRAFT'
        | 'OPEN'
        | 'PAID'
        | 'VOID'
        | 'UNCOLLECTIBLE'
        | undefined,
      limit,
      offset,
    };
  }

  /** Slice a limit+1 probe result, logging honest truncation. */
  private capInvoiceList<T>(rows: T[], limit: number, tenantId: string): T[] {
    if (rows.length <= limit) return rows;
    this.logger.warn(
      `tenantInvoices truncated for tenant ${tenantId}: more than ${limit} invoices match; returning newest ${limit} (pass limit/offset or invoiceId)`,
    );
    return rows.slice(0, limit);
  }

  /** A tenant's invoices with balances, for the tenant billing page. */
  @Get('tenants/:id/invoices')
  async tenantInvoices(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: Record<string, string | string[] | undefined> = {},
  ) {
    const { invoiceId, status, limit, offset } =
      this.invoiceListQuery(query);
    if (this.readsEnabled()) {
      const sqlInvoices = await this.platformDb!.withPlatform(
        this.systemCtx(),
        (tx) =>
          listTenantInvoices(tx, id, {
            invoiceId,
            status,
            // limit+1 probe: exact truncation detection.
            limit: limit + 1,
            offset,
          }),
      );
      if (!sqlInvoices) throw new NotFoundException('Tenant not found');
      return this.capInvoiceList(sqlInvoices, limit, id).map((invoice) => {
        const balance = this.invoices.balanceOf(invoice);
        const { payments: _payments, creditNotes: _notes, ...rest } =
          invoice;
        return { ...rest, ...balance };
      });
    }
    const tenant = await this.prisma.tenant.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');
    const invoices = await this.prisma.invoice.findMany({
      where: {
        tenantId: id,
        ...(invoiceId ? { id: invoiceId } : {}),
        ...(status ? { status } : {}),
      },
      orderBy: { createdAt: 'desc' },
      // limit+1 probe: exact truncation detection (capInvoiceList).
      take: limit + 1,
      skip: offset,
      include: {
        lines: true,
        payments: { select: { amount: true } },
        creditNotes: { select: { amount: true } },
        proofs: {
          select: {
            id: true,
            status: true,
            amount: true,
            transactionId: true,
            createdAt: true,
            rejectionReason: true,
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
    return this.capInvoiceList(invoices, limit, id).map((invoice) => {
      const balance = this.invoices.balanceOf(invoice);
      const { payments: _payments, creditNotes: _notes, ...rest } = invoice;
      return { ...rest, ...balance };
    });
  }

  /**
   * Tenant coupon redemption at billing checkout, proxied by the
   * tenant backend. The tenant id comes from the path (the backend
   * fills it from its tenant context, never the browser body) and
   * the invoice must belong to that tenant. A coupon that zeroes
   * the invoice settles it PAID and activates in the same
   * transaction (OffersService).
   */
  @Post('tenants/:id/invoices/:invoiceId/coupon')
  @HttpCode(200)
  async applyCoupon(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('invoiceId', ParseUUIDPipe) invoiceId: string,
    @Body() dto: ApplyCouponDto,
  ) {
    if (!this.offers) {
      throw new ServiceUnavailableException('Coupons are not available');
    }
    const code = dto?.code?.trim();
    if (!code) throw new BadRequestException('Coupon code is required');
    const result = await this.offers.applyToInvoice(
      invoiceId,
      code,
      undefined,
      id,
    );
    return {
      discount: result.discount,
      invoiceStatus: result.invoiceStatus,
      activated: result.activated,
      invoice: {
        id: result.invoice.id,
        number: result.invoice.number,
        subtotal: Number(result.invoice.subtotal),
        discount: Number(result.invoice.discount),
        tax: Number(result.invoice.tax),
        total: Number(result.invoice.total),
        status: result.invoice.status,
      },
    };
  }

  /** Tenant proof submission, proxied by the tenant backend. */
  @Post('tenants/:id/proofs')
  async submitProof(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SubmitProofDto,
  ) {
    return this.billing.submitProof(id, dto);
  }

  /**
   * SaaS SMTP relay (§8.2): the tenant backend calls this when the
   * tenant's mode is SAAS. Consumes 1 email from the balance and sends
   * via the shared platform transport. The backend is the authority on
   * mode — the relay trusts the service token + tenantId and checks the
   * platform-side kill switch + tenant status itself.
   */
  @Post('saas-smtp/send')
  @HttpCode(200)
  async saasSmtpSend(@Body() dto: SaasSmtpSendDto) {
    return this.emailBalance.relaySend(dto);
  }

  /**
   * Central-auth mail (Option 2, 2026-11-27): the auth service's OTP /
   * verification / reset mail, sent through the console-configured SMTP.
   * The auth service has no SMTP of its own (its env SMTP was removed
   * because the staging stack never had SMTP_HOST — every OTP was
   * silently dropped while the UI said "sent"); it POSTs here and this
   * endpoint renders + sends via PlatformMailService.
   *
   * Security, all sides:
   * - InternalServiceGuard (class-level): timing-safe service token;
   *   no token / wrong token → 401. No public route exists for this.
   * - The caller names only `to` + `kind` (+ OTP / link). Subject, body
   *   and links render server-side; the global ValidationPipe strips
   *   any undeclared field (subject/html/text never reach a template).
   * - Link URLs must be https on the auth host (`auth.<appDomain>`) or
   *   a tenant host under a configured base domain — see
   *   assertValidAuthMailRequest. No credentials in the URL, ever.
   * - Rate limits: 20/min per recipient, 200/min global (429 beyond).
   * - NO tenant email-balance consume: platform auth mail is platform
   *   cost, not tenant cost.
   * - The SMTP password never leaves PlatformMailService; the OTP value
   *   and the link URL are never logged. The audit row carries only
   *   {to, kind, sent, reason}.
   *
   * Failure contract (the auth-service mailer maps these): SMTP
   * unconfigured → 503; transport failure → 502; rate limit → 429;
   * bad body → 400. The auth service never throws on mail failure —
   * it logs `auth.mail.not_sent` and the OTP endpoint still answers
   * success to the user (anti-enumeration), exactly as before.
   */
  @Post('auth-mail/send')
  @HttpCode(200)
  async authMailSend(@Body() dto: AuthMailSendDto) {
    const domains = this.domainConfig.getConfig();
    assertValidAuthMailRequest(dto, {
      authHost: `auth.${domains.appDomain ?? domains.primaryDomain}`,
      tenantBaseDomains: domains.baseDomains,
    });

    await this.rateLimit.assert(
      `auth-mail:to:${dto.to.toLowerCase()}`,
      AUTH_MAIL_PER_RECIPIENT_LIMIT,
      AUTH_MAIL_WINDOW_MS,
      'Too many auth emails for this address. Try again later.',
    );
    await this.rateLimit.assert(
      'auth-mail:global',
      AUTH_MAIL_GLOBAL_LIMIT,
      AUTH_MAIL_WINDOW_MS,
      'Too many auth emails. Try again later.',
    );

    try {
      await this.platformMail.sendAuthMail({
        to: dto.to,
        kind: dto.kind,
        otp: dto.otp,
        url: dto.url,
      });
    } catch (err) {
      if (err instanceof ServiceUnavailableException) {
        // SMTP unconfigured — the operator fix is in console settings.
        await this.audit.record({
          action: 'platform.auth_mail.send',
          entity: 'AuthMail',
          after: {
            to: dto.to,
            kind: dto.kind,
            sent: false,
            reason: 'platform_smtp_unconfigured',
          },
        });
        throw err;
      }
      // Transport failure (auth/connect/TLS/...) — 502, not 503, so the
      // auth-service mailer logs send_failed, not smtp_unconfigured.
      // The raw error is sanitized: credentials never reach the log.
      this.logger.warn(
        `Auth mail send failed for kind=${dto.kind}: ${sanitizeMailErrorMessage(err)}`,
      );
      await this.audit.record({
        action: 'platform.auth_mail.send',
        entity: 'AuthMail',
        after: {
          to: dto.to,
          kind: dto.kind,
          sent: false,
          reason: 'send_failed',
        },
      });
      throw new BadGatewayException('Email delivery failed.');
    }

    await this.audit.record({
      action: 'platform.auth_mail.send',
      entity: 'AuthMail',
      after: { to: dto.to, kind: dto.kind, sent: true },
    });
    return { delivered: true };
  }

  /** Email balance summary for the tenant admin, proxied by the backend. Counts only. */
  @Get('email-balance')
  async tenantEmailBalance(@Query('tenantId', ParseUUIDPipe) tenantId: string) {
    return this.emailBalance.getInternalBalance(tenantId);
  }

  /**
   * SaaS SMS relay: the auth service calls this to send a phone-OTP SMS.
   * Consumes `segments(message)` from the tenant's SMS balance and sends
   * via the shared platform gateway. Rate limits mirror auth-mail
   * (20/min per recipient, 200/min global) — the auth service already
   * rate-limits OTP requests per phone; this is the last hop before a
   * real SMS leaves the platform. Failure contract: the relay returns
   * { sent:false, reason } (never throws for a gateway/balance failure),
   * so the auth-service sender logs and answers success (anti-enumeration).
   * A provider failure refunds the consumed segments; a duplicate
   * reference never re-sends.
   */
  @Post('saas-sms/send')
  @HttpCode(200)
  async saasSmsSend(@Body() dto: SaasSmsSendDto) {
    await this.rateLimit.assert(
      `saas-sms:to:${smsRecipientKey(dto.to)}`,
      AUTH_MAIL_PER_RECIPIENT_LIMIT,
      AUTH_MAIL_WINDOW_MS,
      'Too many auth SMS for this number. Try again later.',
    );
    await this.rateLimit.assert(
      'saas-sms:global',
      AUTH_MAIL_GLOBAL_LIMIT,
      AUTH_MAIL_WINDOW_MS,
      'Too many auth SMS. Try again later.',
    );
    return this.smsBalance.relaySend(dto);
  }

  /**
   * Tenant order SMS: the tenant backend calls this for order
   * confirmation / status-update SMS to the customer. Metered per
   * segment from the tenant's prepaid balance via the shared gateway.
   * Honest-result contract (HTTP 200 with a result body, never a
   * false "sent"): sent:true only on explicit provider acceptance;
   * provider failure refunds the segments (refunded:true); a duplicate
   * reference never re-sends/re-charges; invalid number, exhausted
   * balance, suspended tenant and unconfigured gateway fail before
   * consuming. Rate limits: per tenant+recipient, per tenant, global
   * (see TENANT_SMS_* above) — 429 beyond.
   */
  @Post('tenant-sms/send')
  @HttpCode(200)
  async tenantSmsSend(@Body() dto: TenantSmsSendDto) {
    await this.rateLimit.assert(
      `tenant-sms:to:${dto.tenantId}:${smsRecipientKey(dto.to)}`,
      TENANT_SMS_PER_RECIPIENT_LIMIT,
      TENANT_SMS_WINDOW_MS,
      'Too many order SMS for this number. Try again later.',
    );
    await this.rateLimit.assert(
      `tenant-sms:tenant:${dto.tenantId}`,
      TENANT_SMS_PER_TENANT_LIMIT,
      TENANT_SMS_WINDOW_MS,
      'Too many order SMS for this tenant. Try again later.',
    );
    await this.rateLimit.assert(
      'tenant-sms:global',
      TENANT_SMS_GLOBAL_LIMIT,
      TENANT_SMS_WINDOW_MS,
      'Too many order SMS. Try again later.',
    );
    return this.smsBalance.tenantOrderSend(dto);
  }

  /** SMS balance summary for the tenant admin, proxied by the backend. Counts only. */
  @Get('sms-balance')
  async tenantSmsBalance(@Query('tenantId', ParseUUIDPipe) tenantId: string) {
    return this.smsBalance.getInternalBalance(tenantId);
  }

  /** Phone-OTP availability for the tenant backend (loginMethods switch). */
  @Get('sms-availability')
  async smsAvailability(@Query('tenantId', ParseUUIDPipe) tenantId: string) {
    return this.smsBalance.getAvailability(tenantId);
  }

  /** Tenant SMS top-up creation, proxied by the tenant backend (same flow as the console endpoint). */
  @Post('tenants/:id/sms-topups')
  async createTenantSmsTopUp(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateSmsTopUpDto,
  ) {
    return this.smsBalance.createTopUp(id, dto.amountBDT);
  }

  /** Tenant top-up creation, proxied by the tenant backend (same flow as the console endpoint). */
  @Post('tenants/:id/email-topups')
  async createTenantTopUp(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateTopUpDto,
  ) {
    return this.emailBalance.createTopUp(id, dto.amountBDT);
  }

  /** Tenant invoice PDF, proxied by the tenant backend. */
  @Get('tenants/:id/invoices/:invoiceId/pdf')
  @Header('Content-Type', 'application/pdf')
  async tenantInvoicePdf(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('invoiceId', ParseUUIDPipe) invoiceId: string,
  ) {
    const invoice = this.readsEnabled()
      ? await this.platformDb!.withPlatform(this.systemCtx(), (tx) =>
          invoiceOwner(tx, invoiceId),
        )
      : await this.prisma.invoice.findUnique({
          where: { id: invoiceId },
          select: { id: true, tenantId: true },
        });
    if (!invoice || invoice.tenantId !== id) {
      throw new NotFoundException('Invoice not found');
    }
    const { buffer, filename } = await this.billing.invoicePdf(invoiceId);
    return new StreamableFile(buffer, {
      type: 'application/pdf',
      disposition: `attachment; filename="${filename}"`,
    });
  }

  /**
   * Media retention for one tenant (Slice 3): the effective retention
   * the tenant backend's inbox cleanup job uses — tenant override >
   * plan `limits.mediaRetentionDays` > 30-day default. Service-token
   * guarded (InternalServiceGuard); the backend resolves it per tenant
   * and skips the tenant (fail-closed) when this call fails, so an
   * extended tenant is never expired early on a stale default.
   */
  @Get('tenants/:id/media-retention')
  async mediaRetention(@Param('id', ParseUUIDPipe) id: string) {
    if (!this.retention) {
      throw new NotFoundException('Media retention is not configured');
    }
    return this.retention.resolveTenantRetention(id);
  }

  @Get('tenants/:id/entitlements')
  async entitlements(@Param('id', ParseUUIDPipe) id: string) {
    const tenant = this.readsEnabled()
      ? await this.platformDb!.withPlatform(this.systemCtx(), (tx) =>
          tenantEntitlements(tx, id),
        )
      : await this.prisma.tenant.findUnique({
          where: { id },
          include: {
            subscription: {
              include: { planVersion: { include: { plan: true } } },
            },
            planVersion: { include: { plan: true } },
            limitOverrides: {
              select: { key: true, value: true, note: true },
              orderBy: { key: 'asc' },
            },
          },
        });
    if (!tenant) throw new NotFoundException('Tenant not found');

    const planVersion =
      tenant.subscription?.planVersion ?? tenant.planVersion ?? null;

    return {
      tenantId: tenant.id,
      slug: tenant.slug,
      status: tenant.status,
      subscription: tenant.subscription
        ? {
            status: tenant.subscription.status,
            trialEndsAt: tenant.subscription.trialEndsAt,
            currentPeriodStart: tenant.subscription.currentPeriodStart,
            currentPeriodEnd: tenant.subscription.currentPeriodEnd,
          }
        : null,
      plan: planVersion
        ? {
            id: planVersion.id,
            version: planVersion.version,
            name: planVersion.plan.name,
            features: planVersion.features,
            limits: mergePlanLimitsWithOverrides(
              planVersion.limits,
              tenant.limitOverrides,
            ),
            trialDays: planVersion.trialDays,
            graceDays: planVersion.graceDays,
          }
        : null,
      overrides: tenant.limitOverrides.map((override) => ({
        key: override.key,
        value: override.value,
        note: override.note ?? null,
      })),
      trialEndsAt: tenant.trialEndsAt,
      graceEndsAt: tenant.graceEndsAt,
      validUntil: tenant.subscription?.currentPeriodEnd ?? tenant.trialEndsAt,
    };
  }
}
