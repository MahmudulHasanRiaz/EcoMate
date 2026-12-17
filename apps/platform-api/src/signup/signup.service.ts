import {
  BadRequestException,
  ConflictException,
  GoneException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'crypto';
import { DomainConfigService } from '../config/domain-config.service';
import { PlatformPrismaService } from '../prisma/prisma.service';
import {
  assertCouponUsable,
  assertCouponUsableSql,
  buildPurchaseInvoice,
  couponDiscountFor,
  parseModuleSelections,
  resolvePurchaseSelection,
  resolvePurchaseSelectionSql,
  resolveTrialPlanVersion,
  resolveTrialPlanVersionSql,
  round2,
} from '../provisioning/direct-purchase';
import { ProvisioningService } from '../provisioning/provisioning.service';
import { CentralAuthClient } from '../auth/central-auth.client';
import { CaptchaService } from './captcha.service';
import { CreateSignupDto } from './dto/create-signup.dto';
import { ResendVerificationDto } from './dto/resend-verification.dto';
import { ValidateCouponDto } from './dto/validate-coupon.dto';
import { PlatformMailService } from '../common/platform-mail.service';
import { SettingsService } from '../settings/settings.service';
import { SignupRateLimitService } from './signup-rate-limit.service';
import { isDisposableEmail } from './signup-disposable';
import { normalizePhone, phoneVariants } from './signup-phone';
import { normaliseSlug, validateSlug } from './signup-slug';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PLATFORM_CLOSURE_REGISTRY,
  PlatformDatabaseService,
  mintPublicCaptureContext,
  mintSystemContext,
  type PlatformClosureKey,
  type PlatformPurpose,
} from '../database';
import {
  expireStaleSignups,
  hasStaleSignup,
} from '../tenants/tenants.provisioning.drizzle';
import {
  signupAvailabilityConflicts,
  signupLatestInvoice,
  signupRetryRow,
  signupSlugTaken,
  signupStatusRow,
} from './signup.reads.drizzle';

const IP_WINDOW_MS = 10 * 60_000;
const EMAIL_WINDOW_MS = 60 * 60_000;
const RESEND_WINDOW_MS = 10 * 60_000;
const IP_LIMIT = 5;
const EMAIL_LIMIT = 3;
const RESEND_LIMIT = 3;
const TOKEN_TTL_MS = 24 * 60 * 60_000;
// Public subdomain-availability check: the wizard debounces at 500 ms, so
// 30/min never trips a real user trying names, and caps bulk enumeration
// at 1,800/hour/IP.
const CHECK_LIMIT = 30;
const CHECK_WINDOW_MS = 60_000;
// Public coupon quote: a code-guessing oracle if unbounded, so it is
// capped per IP well below bulk enumeration while a real buyer
// retrying a mistyped code never trips it.
const COUPON_QUOTE_LIMIT = 10;
const COUPON_QUOTE_WINDOW_MS = 10 * 60_000;
// Defensive cap: an over-long query string never reaches the DB.
const MAX_CHECK_SLUG_LENGTH = 100;

export type SubdomainAvailabilityReason =
  | 'available'
  | 'taken'
  | 'invalid-format'
  | 'reserved';

export interface SubdomainAvailabilityResult {
  /** The normalised slug that was judged (trimmed, lower-cased). */
  slug: string;
  available: boolean;
  reason: SubdomainAvailabilityReason;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export interface SignupRequestMeta {
  ip?: string;
  userAgent?: string;
}

/**
 * Platform P5-B census: NO signup.writes closure — every write here
 * stays PINNED on Prisma. create writes passwordHash +
 * verificationTokenHash (secrets) then central-auth + verification
 * mail + provisioning trigger (external/exactly-once), with a
 * compensating delete on mail failure; verify flips
 * PENDING_EMAIL -> VERIFIED/EXPIRED and triggers provisioning;
 * resend rotates the verification token hash (secret) around the
 * mail send with a compensating restore.
 * Platform P6-B: expireStale converted under the
 * tenants.provisioning closure with the gated-audit policy (read
 * EXISTS gate; write tx + one audit row only when >=1 row is
 * stale — see tenants/tenants.provisioning.drizzle.ts header).
 * Platform P10-B: the public READ legs converted under a new
 * signup.reads closure (checkSubdomainAvailability,
 * assertAvailable, status, retryProvisioning decision read; see
 * signup.reads.drizzle.ts census). Identity is public-capture
 * (D2, no fake operator) with its own purpose
 * 'signup.public-capture' / source 'public-signup' (registered
 * at P10 integration: closure + purpose roles [], operationClass
 * ['read','write'] default 'write', env OFF). Flag OFF = Prisma
 * byte-identical. create/verify/resend stay pinned (secret +
 * exactly-once + external).
 * Platform P11: validateBasket + validateCouponQuote catalogue/
 * coupon reads converted under the same signup.reads closure /
 * public-capture read identity (one read tx per call; the quote's
 * double coupon read becomes one snapshot). Secret legs untouched.
 */
@Injectable()
export class SignupService {
  private readonly logger = new Logger(SignupService.name);

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly captcha: CaptchaService,
    private readonly rateLimit: SignupRateLimitService,
    private readonly mail: PlatformMailService,
    private readonly provisioning: ProvisioningService,
    private readonly domainConfig: DomainConfigService,
    private readonly settings: SettingsService,
    @Optional() private readonly centralAuth?: CentralAuthClient,
    // P6-B dual-path (tenants.provisioning). Optional for
    // direct-construction specs; SignupModule imports the database
    // + flags modules (lazy pool, fail-to-Prisma).
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private signupReadsEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags &&
      this.closureFlags.isEnabled('signup.reads')
    );
  }

  /** Public-capture read context (D2): no operatorId, own purpose. */
  private publicReadCtx(ip?: string) {
    return mintPublicCaptureContext({
      source: 'public-signup',
      purpose: 'signup.public-capture',
      operationClass: 'read',
      ip,
    });
  }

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

  async create(dto: CreateSignupDto, meta: SignupRequestMeta = {}) {
    const ipKey = meta.ip || 'unknown';
    await this.rateLimit.assert(`signup:ip:${ipKey}`, IP_LIMIT, IP_WINDOW_MS);
    this.assertHoneypot(dto.website);
    await this.assertCaptcha(dto.captchaToken, meta.ip);

    const slugCheck = validateSlug(dto.slug);
    if (!slugCheck.ok) throw new BadRequestException(slugCheck.message);
    const slug = slugCheck.slug;
    const ownerEmail = dto.ownerEmail.trim().toLowerCase();
    const ownerPhone = normalizePhone(dto.ownerPhone);

    if (isDisposableEmail(ownerEmail)) {
      throw new BadRequestException(
        'Disposable email addresses are not supported. Use a permanent address.',
      );
    }

    // Direct-purchase basket (2026-12-13): validate the chosen
    // package against the console catalogue BEFORE the verification
    // email, so a bad plan/module/coupon fails at submit — never
    // after the owner clicks the link. Trial is a normal free
    // package choice (default the 'trial' plan); purchase resolves
    // the paid plan + modules + coupon. Prices are re-resolved at
    // provisioning; nothing monetary is taken from the client.
    const basket = await this.validateBasket(dto);

    await this.expireStale();
    await this.assertAvailable(slug, ownerEmail, ownerPhone);
    await this.rateLimit.assert(`signup:email:${ownerEmail}`, EMAIL_LIMIT, EMAIL_WINDOW_MS);

    // F4: the trial verification requirements come from settings and
    // are honoured here, not hardcoded. Email verification defaults
    // ON (a signup email MUST be verified to start a trial); an
    // operator may switch it off, in which case the trial starts
    // immediately. Phone verification has no signup flow yet (SMS
    // integration pending) — when the setting requires it, signup
    // fails closed rather than provisioning an unverified trial.
    const trial = this.settings.getTrialDefaults();
    if (trial.requirePhoneVerification) {
      throw new BadRequestException(
        'Phone verification is required for signup but is not available yet — please try again later',
      );
    }

    const passwordHash = await bcrypt.hash(dto.password, 12);
    const token = randomBytes(32).toString('hex');
    const now = new Date();

    let signup;
    try {
      signup = await this.prisma.signupRequest.create({
        data: {
          tenantName: dto.tenantName.trim(),
          slug,
          ownerEmail,
          ownerPhone,
          intent: basket.intent,
          planSlug: basket.planSlug,
          billingMonths: basket.billingMonths,
          modules: basket.modules as any,
          couponCode: basket.couponCode,
          passwordHash,
          status: trial.requireEmailVerification ? 'PENDING_EMAIL' : 'VERIFIED',
          verificationTokenHash: trial.requireEmailVerification
            ? sha256(token)
            : null,
          verificationExpiresAt: trial.requireEmailVerification
            ? new Date(now.getTime() + TOKEN_TTL_MS)
            : null,
          verifiedAt: trial.requireEmailVerification ? null : now,
          ipAddress: meta.ip || null,
          userAgent: meta.userAgent || null,
        },
      });
    } catch (err: any) {
      // Concurrent-submit race: two signups for the same slug both passed
      // assertAvailable, and the partial unique index
      // (SignupRequest_slug_active_key) rejected the loser. Same 409 as
      // the assertAvailable path — never a 500.
      if (err?.code === 'P2002') {
        throw new ConflictException('This store address is already taken');
      }
      throw err;
    }

    // Central identity: create the BA user NOW, while the plaintext
    // password is available (only its bcrypt hash is stored).
    // Provisioning later ensures org/member and marks verified.
    // Existing account (second store): never overwrite its password.
    // Best-effort: provisioning creates the user without a password
    // if this fails, and the owner can reset — but log loudly.
    if (this.centralAuth) {
      try {
        const existingUser =
          await this.centralAuth.getCentralUserByEmail(ownerEmail);
        if (!existingUser) {
          await this.centralAuth.createCentralUser({
            email: ownerEmail,
            name: `${dto.tenantName.trim()} Owner`,
            password: dto.password,
            emailVerified: !trial.requireEmailVerification,
          });
        }
      } catch (err) {
        this.logger.error(
          `Central user create failed for signup ${signup.id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    // Email verification switched off: the trial starts at once —
    // provisioning kicks off here, exactly as verify() does after a
    // successful email verification.
    if (!trial.requireEmailVerification) {
      void this.provisioning
        .startForSignup(signup.id)
        .catch(() => undefined);
      return {
        signupId: signup.id,
        status: signup.status,
        email: ownerEmail,
        intent: basket.intent,
        planSlug: basket.planSlug,
        billingMonths: basket.billingMonths,
        modules: basket.modules,
        couponCode: basket.couponCode,
        message:
          basket.intent === 'purchase'
            ? 'Your store is being created. Log in to complete the payment and activate your plan.'
            : 'Your store is being created.',
      };
    }

    try {
      await this.mail.sendVerification({
        to: ownerEmail,
        tenantName: signup.tenantName,
        verificationUrl: this.verificationUrl(token),
      });
    } catch (err) {
      // The request must be retryable from the landing page: remove the row if
      // delivery failed so the same email/slug is not blocked by a dead link.
      await this.prisma.signupRequest
        .delete({ where: { id: signup.id } })
        .catch(() => undefined);
      throw err;
    }

    return {
      signupId: signup.id,
      status: signup.status,
      email: ownerEmail,
      intent: basket.intent,
      planSlug: basket.planSlug,
      billingMonths: basket.billingMonths,
      modules: basket.modules,
      couponCode: basket.couponCode,
      message:
        'Check your email for the verification link. It expires in 24 hours.',
    };
  }

  /**
   * Public subdomain-availability lookup. Answers only whether a slug is
   * claimable — never who owns a taken slug, never whether the blocker is
   * a live tenant or a pending signup.
   *
   * MUST agree with create() exactly, or tenants see "available" and then
   * fail at submit. It reuses validateSlug (never re-implements the
   * pattern/reserved rules) and mirrors assertAvailable's slug rule, with
   * one difference: create() calls expireStale() first, so an expired
   * PENDING_EMAIL row does not block submit. The check is read-only, so
   * the `verificationExpiresAt > now` filter below makes it exactly
   * equivalent to "expire-then-check" without a write per check.
   */
  async checkSubdomainAvailability(
    rawSlug: string,
    ip?: string,
  ): Promise<SubdomainAvailabilityResult> {
    // Consumed on EVERY call, before validation: cheap local answers
    // (invalid/reserved) must not be a free endpoint to hammer.
    const allowed = await this.rateLimit.consume(
      `subdomain-check:ip:${ip || 'unknown'}`,
      CHECK_LIMIT,
      CHECK_WINDOW_MS,
    );
    if (!allowed) {
      // No TooManyRequestsException exists in @nestjs/common; the 429
      // idiom here is HttpException + HttpStatus (see
      // RedisRateLimitService.assert and RateLimitGuard).
      throw new HttpException(
        'Too many availability checks. Please try again in a moment.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const slug = normaliseSlug(rawSlug);
    if (String(rawSlug || '').length > MAX_CHECK_SLUG_LENGTH) {
      return { slug, available: false, reason: 'invalid-format' };
    }
    const slugCheck = validateSlug(slug);
    if (!slugCheck.ok) {
      return { slug, available: false, reason: slugCheck.reason };
    }

    const now = new Date();
    const taken = this.signupReadsEnabled()
      ? await this.platformDb!.withPlatform(this.publicReadCtx(ip), (tx) =>
          signupSlugTaken(tx, slug, now),
        )
      : await Promise.all([
          this.prisma.tenant.findUnique({ where: { slug } }),
          this.prisma.signupRequest.findFirst({
            where: {
              slug,
              OR: [
                { status: 'VERIFIED' },
                {
                  status: 'PENDING_EMAIL',
                  verificationExpiresAt: { gt: now },
                },
              ],
            },
          }),
        ]).then(([tenant, pending]) => !!(tenant || pending));
    if (taken) {
      return { slug, available: false, reason: 'taken' };
    }
    return { slug, available: true, reason: 'available' };
  }

  async verify(rawToken: string) {
    const token = String(rawToken || '').trim();
    if (!/^[0-9a-f]{64}$/i.test(token)) {
      throw new BadRequestException('Invalid verification token');
    }

    const signup = await this.prisma.signupRequest.findUnique({
      where: { verificationTokenHash: sha256(token.toLowerCase()) },
    });
    if (!signup) throw new NotFoundException('Verification link is not valid');

    if (signup.status === 'VERIFIED') {
      // Verification is idempotent. Resume provisioning if the earlier
      // trigger never created a job (e.g. the platform restarted between the
      // status update and the async provisioning call).
      void this.provisioning
        .startForSignup(signup.id)
        .catch(() => undefined);
      return {
        verified: true,
        alreadyVerified: true,
        slug: signup.slug,
        tenantName: signup.tenantName,
        intent: signup.intent ?? 'trial',
        planSlug: signup.planSlug ?? null,
      };
    }

    if (signup.status === 'CANCELLED') {
      throw new GoneException('This signup was cancelled');
    }

    const expired =
      signup.status === 'EXPIRED' ||
      !signup.verificationExpiresAt ||
      signup.verificationExpiresAt.getTime() < Date.now();
    if (expired) {
      if (signup.status !== 'EXPIRED') {
        await this.prisma.signupRequest.update({
          where: { id: signup.id },
          data: { status: 'EXPIRED' },
        });
      }
      throw new GoneException(
        'This verification link has expired. Request a new one from the signup page.',
      );
    }

    await this.prisma.signupRequest.update({
      where: { id: signup.id },
      data: { status: 'VERIFIED', verifiedAt: new Date() },
    });

    // Provisioning is asynchronous; the verify response must not wait on the
    // tenant bootstrap. Failures are recorded on the job and are retryable.
    void this.provisioning
      .startForSignup(signup.id)
      .catch(() => undefined);

    return {
      verified: true,
      alreadyVerified: false,
      slug: signup.slug,
      tenantName: signup.tenantName,
      intent: signup.intent ?? 'trial',
      planSlug: signup.planSlug ?? null,
    };
  }

  async status(rawToken: string) {
    const token = String(rawToken || '').trim();
    if (!/^[0-9a-f]{64}$/i.test(token)) {
      throw new BadRequestException('Invalid verification token');
    }
    const tokenHash = sha256(token.toLowerCase());
    // Dual-path read (P10-B): token hash is a bound lookup parameter
    // only — passwordHash/verificationTokenHash never selected.
    const row = this.signupReadsEnabled()
      ? await this.platformDb!.withPlatform(this.publicReadCtx(), (tx) =>
          signupStatusRow(tx, tokenHash),
        )
      : await this.prisma.signupRequest
          .findUnique({ where: { verificationTokenHash: tokenHash } })
          .then(async (found) =>
            found
              ? {
                  signup: found,
                  job: await this.prisma.provisioningJob.findUnique({
                    where: { signupId: found.id },
                  }),
                  tenant: await this.prisma.tenant.findUnique({
                    where: { slug: found.slug },
                    select: { id: true, status: true },
                  }),
                }
              : null,
          );
    if (!row) throw new NotFoundException('Signup not found');
    const { signup, job, tenant } = row;
    // Direct purchase: surface the invoice the owner must pay (the
    // landing success page links straight to the admin billing area).
    // Own read tx on the SQL path so the invoice-error -> null
    // swallow below is preserved exactly.
    const invoice =
      tenant && signup.intent === 'purchase'
        ? this.signupReadsEnabled()
          ? await this.platformDb!
              .withPlatform(this.publicReadCtx(), (tx) =>
                signupLatestInvoice(tx, tenant.id),
              )
              .catch(() => null)
          : await this.prisma.invoice
              .findFirst({
                where: { tenantId: tenant.id },
                orderBy: { createdAt: 'desc' },
                select: {
                  id: true,
                  number: true,
                  status: true,
                  total: true,
                  currency: true,
                  dueAt: true,
                },
              })
              .catch(() => null)
        : null;

    return {
      status: signup.status,
      slug: signup.slug,
      tenantName: signup.tenantName,
      intent: signup.intent ?? 'trial',
      planSlug: signup.planSlug ?? null,
      billingMonths: signup.billingMonths ?? null,
      modules: signup.modules ?? [],
      couponCode: signup.couponCode ?? null,
      tenantStatus: tenant?.status ?? null,
      invoice: invoice
        ? { ...invoice, total: Number(invoice.total) }
        : null,
      // Ready means ready: no admin/storefront links until the
      // provisioning job SUCCEEDED (identity + seed + TLS/cold
      // probe). Before that the client shows honest 'preparing'.
      ready: job?.status === 'SUCCEEDED',
      urls:
        tenant && job?.status === 'SUCCEEDED'
          ? {
              admin: this.domainConfig.absoluteUrl(signup.slug, '/admin/'),
              storefront: this.domainConfig.absoluteUrl(signup.slug, '/'),
            }
          : null,
      provisioning: job
        ? { status: job.status, step: job.step, attempts: job.attempts }
        : null,
    };
  }

  async retryProvisioning(rawToken: string) {
    const token = String(rawToken || '').trim();
    if (!/^[0-9a-f]{64}$/i.test(token)) {
      throw new BadRequestException('Invalid verification token');
    }
    const tokenHash = sha256(token.toLowerCase());
    await this.rateLimit.assert(`provision-retry:${tokenHash}`, 5, 60 * 60_000);

    // Dual-path decision read (P10-B); the provisioning trigger
    // below stays outside the tx on both paths.
    const row = this.signupReadsEnabled()
      ? await this.platformDb!.withPlatform(this.publicReadCtx(), (tx) =>
          signupRetryRow(tx, tokenHash),
        )
      : await this.prisma.signupRequest
          .findUnique({ where: { verificationTokenHash: tokenHash } })
          .then(async (found) =>
            found
              ? {
                  signup: found,
                  // Prisma path fetched the job only after the
                  // VERIFIED check below; keep that order exact.
                  job:
                    found.status === 'VERIFIED'
                      ? await this.prisma.provisioningJob.findUnique({
                          where: { signupId: found.id },
                        })
                      : null,
                }
              : null,
          );
    if (!row) throw new NotFoundException('Signup not found');
    const { signup, job } = row;
    if (signup.status !== 'VERIFIED') {
      throw new BadRequestException('Verify your email before retrying setup');
    }
    if (!job) {
      void this.provisioning.startForSignup(signup.id).catch(() => undefined);
      return {
        started: true,
        provisioning: null,
      };
    }
    if (job.status === 'SUCCEEDED' || job.status === 'RUNNING') {
      return {
        started: false,
        provisioning: {
          status: job.status,
          step: job.step,
          attempts: job.attempts,
        },
      };
    }

    void this.provisioning.retry(job.id).catch(() => undefined);
    return {
      started: true,
      provisioning: { status: 'PENDING', step: 'retrying', attempts: job.attempts },
    };
  }

  async resend(dto: ResendVerificationDto, meta: SignupRequestMeta = {}) {
    const ipKey = meta.ip || 'unknown';
    await this.rateLimit.assert(`resend:ip:${ipKey}`, IP_LIMIT, RESEND_WINDOW_MS);
    this.assertHoneypot(dto.website);
    await this.assertCaptcha(dto.captchaToken, meta.ip);

    const ownerEmail = dto.email.trim().toLowerCase();
    await this.rateLimit.assert(`resend:email:${ownerEmail}`, RESEND_LIMIT, RESEND_WINDOW_MS);
    await this.expireStale();

    const signup = await this.prisma.signupRequest.findFirst({
      where: { ownerEmail, status: 'PENDING_EMAIL' },
      orderBy: { createdAt: 'desc' },
    });

    // Always the same response: never reveal whether an address has a pending
    // signup.
    const message =
      'If a pending signup exists for this email, a new verification link has been sent.';

    if (!signup) return { message };

    const token = randomBytes(32).toString('hex');
    const previous = {
      verificationTokenHash: signup.verificationTokenHash,
      verificationExpiresAt: signup.verificationExpiresAt,
    };
    await this.prisma.signupRequest.update({
      where: { id: signup.id },
      data: {
        verificationTokenHash: sha256(token),
        verificationExpiresAt: new Date(Date.now() + TOKEN_TTL_MS),
        status: 'PENDING_EMAIL',
      },
    });

    try {
      await this.mail.sendVerification({
        to: ownerEmail,
        tenantName: signup.tenantName,
        verificationUrl: this.verificationUrl(token),
      });
    } catch (err) {
      // Keep the previous link valid if the new email could not be sent.
      await this.prisma.signupRequest
        .update({ where: { id: signup.id }, data: previous })
        .catch(() => undefined);
      throw err;
    }

    return { message };
  }

  /**
   * Coupon quote for the signup wizard. Resolves the same basket
   * signup/provisioning will invoice (console catalogue only) and
   * returns the coupon discount + payable total, so the summary the
   * buyer sees before signup matches the invoice after it. The
   * coupon itself is carried on the signup row and redeemed at
   * provisioning — this quote redeems nothing.
   */
  async validateCouponQuote(dto: ValidateCouponDto, ip?: string) {
    await this.rateLimit.assert(
      `coupon-quote:ip:${ip || 'unknown'}`,
      COUPON_QUOTE_LIMIT,
      COUPON_QUOTE_WINDOW_MS,
    );
    // Dual-path catalogue reads (P11): SQL path resolves basket +
    // coupon in ONE public-capture read tx (Prisma: two autocommit
    // rounds); pricing maths below is shared verbatim.
    const { resolved, coupon } = this.signupReadsEnabled()
      ? await this.platformDb!.withPlatform(this.publicReadCtx(ip), async (tx) => {
          const resolved = await resolvePurchaseSelectionSql(tx, {
            planSlug: dto.planSlug,
            billingMonths: dto.billingMonths ?? 1,
            modules: dto.modules ?? [],
            couponCode: dto.code,
          });
          const coupon = await assertCouponUsableSql(
            tx,
            dto.code,
            resolved.planVersion.plan.id,
          );
          return { resolved, coupon };
        })
      : await (async () => {
          const resolved = await resolvePurchaseSelection(this.prisma, {
            planSlug: dto.planSlug,
            billingMonths: dto.billingMonths ?? 1,
            modules: dto.modules ?? [],
            couponCode: dto.code,
          });
          const coupon = await assertCouponUsable(
            this.prisma,
            dto.code,
            resolved.planVersion.plan.id,
          );
          return { resolved, coupon };
        })();
    const invoicePlan = buildPurchaseInvoice(resolved);
    const afterAdvance = round2(
      invoicePlan.subtotal - invoicePlan.advanceDiscount,
    );
    const couponDiscount = couponDiscountFor(coupon, afterAdvance);
    return {
      valid: true,
      code: resolved.couponCode,
      subtotal: invoicePlan.subtotal,
      advanceDiscount: invoicePlan.advanceDiscount,
      couponDiscount,
      total: round2(afterAdvance - couponDiscount),
      billingMonths: resolved.billingMonths,
    };
  }

  /**
   * Cross-field basket rules + catalogue validation. Returns the
   * normalised basket stored on the SignupRequest row.
   */
  private async validateBasket(dto: CreateSignupDto) {
    const intent = dto.intent ?? 'trial';
    const modules = parseModuleSelections(dto.modules ?? []);
    const couponCode = dto.couponCode?.trim().toUpperCase() || null;
    if (intent === 'trial') {
      if (modules.length > 0) {
        throw new BadRequestException(
          'Modules are bought with a paid plan — a trial package includes exactly what its console configuration lists',
        );
      }
      if (couponCode) {
        throw new BadRequestException(
          'Coupon codes apply to a purchase, not a free trial package',
        );
      }
      if (dto.billingMonths !== undefined && dto.billingMonths !== 1) {
        throw new BadRequestException(
          'A trial package has no billing period',
        );
      }
      const version = this.signupReadsEnabled()
        ? await this.platformDb!.withPlatform(this.publicReadCtx(), (tx) =>
            resolveTrialPlanVersionSql(tx, dto.planSlug),
          )
        : await resolveTrialPlanVersion(this.prisma, dto.planSlug);
      return {
        intent,
        planSlug: version.plan.slug as string,
        billingMonths: null as number | null,
        modules: [] as Array<{ id: string; quantity: number }>,
        couponCode: null as string | null,
      };
    }
    const resolved = this.signupReadsEnabled()
      ? await this.platformDb!.withPlatform(this.publicReadCtx(), (tx) =>
          resolvePurchaseSelectionSql(tx, {
            planSlug: dto.planSlug,
            billingMonths: dto.billingMonths ?? 1,
            modules,
            couponCode,
          }),
        )
      : await resolvePurchaseSelection(this.prisma, {
          planSlug: dto.planSlug,
          billingMonths: dto.billingMonths ?? 1,
          modules,
          couponCode,
        });
    return {
      intent,
      planSlug: resolved.planVersion.plan.slug as string,
      billingMonths: resolved.billingMonths as number | null,
      // Store the catalogue ids (not slugs) so provisioning attaches
      // exactly what was chosen even if a slug is renamed meanwhile.
      modules: resolved.modules.map(({ addOn, quantity }) => ({
        id: addOn.id as string,
        quantity,
      })),
      couponCode: resolved.couponCode,
    };
  }

  private verificationUrl(token: string): string {
    // UI-managed landing URL (DomainConfig.landingUrl): the stored
    // override, else https://{landing host}. PLATFORM_LANDING_URL env
    // remains only as the bootstrap value for the config.
    const base = this.domainConfig.landingUrl().replace(/\/+$/, '');
    return `${base}/verify-email?token=${encodeURIComponent(token)}`;
  }

  private assertHoneypot(value?: string) {
    if (value && value.trim()) {
      throw new BadRequestException('Signup could not be completed');
    }
  }

  private async assertCaptcha(token?: string, ip?: string) {
    const result = await this.captcha.verify(token, ip);
    if (result.ok) return;
    if (result.reason === 'not_configured') {
      // Fail-closed, but honest: no challenge ever appeared (no secret
      // on the server), so a "verification failed" 400 would blame the
      // user for a server-side gap. The landing keys its unavailable
      // state off the `captcha_not_configured` code.
      throw new ServiceUnavailableException({
        code: 'captcha_not_configured',
        message: 'Human verification is not configured on this server.',
      });
    }
    throw new BadRequestException(
      'Human verification failed. Please complete the challenge and try again.',
    );
  }

  private async expireStale() {
    if (this.provisioningEnabled()) {
      const now = new Date();
      const ctx = (operationClass: 'read' | 'write') =>
        mintSystemContext({
          job: 'signup-expire-stale',
          purpose: 'signup.write' as PlatformPurpose,
          operationClass,
        });
      // Gated-audit sweep policy: 0 stale = read gate only, no
      // write tx, no audit row. >=1 stale = one conditional bulk
      // flip + one D1 audit row in the same tx (SYSTEM actor, count
      // only — no slug/email/token material in the audit payload).
      const stale = await this.platformDb!.withPlatform(ctx('read'), (tx) =>
        hasStaleSignup(tx, now),
      );
      if (!stale) return;
      await this.platformDb!.withPlatform(
        ctx('write'),
        (tx) => expireStaleSignups(tx, now),
        {
          audit: (r) => ({
            action: 'signup.expire_stale',
            entity: 'SignupRequest',
            entityId: null,
            after: { expired: r.expired },
          }),
        },
      );
      return;
    }
    await this.prisma.signupRequest.updateMany({
      where: {
        status: 'PENDING_EMAIL',
        verificationExpiresAt: { lt: new Date() },
      },
      data: { status: 'EXPIRED' },
    });
  }

  private async assertAvailable(
    slug: string,
    ownerEmail: string,
    ownerPhone: string | null,
  ) {
    const phones = phoneVariants(ownerPhone);
    // Dual-path existence read (P10-B): one EXISTS snapshot on the
    // SQL path vs six parallel autocommits on Prisma; conflict
    // order/messages below are identical on both.
    if (this.signupReadsEnabled()) {
      const conflicts = await this.platformDb!.withPlatform(
        this.publicReadCtx(),
        (tx) =>
          signupAvailabilityConflicts(tx, { slug, ownerEmail, phones }),
      );
      this.throwAvailabilityConflict(conflicts);
      return;
    }
    const [
      tenantSlug,
      tenantEmail,
      pendingSlug,
      pendingEmail,
      tenantPhone,
      pendingPhone,
    ] = await Promise.all([
      this.prisma.tenant.findUnique({ where: { slug } }),
      this.prisma.tenant.findFirst({ where: { ownerEmail } }),
      this.prisma.signupRequest.findFirst({
        where: { slug, status: { in: ['PENDING_EMAIL', 'VERIFIED'] } },
      }),
      this.prisma.signupRequest.findFirst({
        where: {
          ownerEmail,
          status: { in: ['PENDING_EMAIL', 'VERIFIED'] },
        },
      }),
      phones.length > 0
        ? this.prisma.tenant.findFirst({
            where: { ownerPhone: { in: phones } },
          })
        : Promise.resolve(null),
      phones.length > 0
        ? this.prisma.signupRequest.findFirst({
            where: {
              ownerPhone: { in: phones },
              status: { in: ['PENDING_EMAIL', 'VERIFIED'] },
            },
          })
        : Promise.resolve(null),
    ]);

    this.throwAvailabilityConflict({
      tenantSlug: !!tenantSlug,
      pendingSlug: !!pendingSlug,
      tenantEmail: !!tenantEmail,
      pendingEmail: !!pendingEmail,
      tenantPhone: !!tenantPhone,
      pendingPhone: !!pendingPhone,
    });
  }

  private throwAvailabilityConflict(conflicts: {
    tenantSlug: boolean;
    pendingSlug: boolean;
    tenantEmail: boolean;
    pendingEmail: boolean;
    tenantPhone: boolean;
    pendingPhone: boolean;
  }) {
    if (conflicts.tenantSlug || conflicts.pendingSlug) {
      throw new ConflictException('This store address is already taken');
    }
    if (conflicts.tenantEmail) {
      throw new ConflictException('This email is already registered');
    }
    if (conflicts.pendingEmail) {
      throw new ConflictException(
        'A signup is already pending for this email. Resend the verification email.',
      );
    }
    if (conflicts.tenantPhone || conflicts.pendingPhone) {
      throw new ConflictException(
        'A trial is already registered for this phone number. Contact support if you need another store.',
      );
    }
  }
}
