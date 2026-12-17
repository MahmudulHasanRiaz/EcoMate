import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TrackingSettingsService } from './tracking-settings.service';
import { TrackingNormalizer } from './tracking.normalizer';
import { CentralAuthClient } from '../auth/central-auth.client';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { TrackingDrizzleRepository } from './tracking-drizzle.repository';
import { selectTrackingReads } from './tracking-drizzle-selection';

/** Settings/env gate (Wave-2.1, Candidate B). Default OFF → zero behavior change. */
const EXTERNAL_ID_SETTING = 'tracking_customer_external_id';
const EXTERNAL_ID_ENV = 'TRACKING_CUSTOMER_EXTERNAL_ID';

/** Wave-2.3 Advanced Matching gate. Default OFF → browser init stays parameterless. */
const ADVANCED_MATCHING_SETTING = 'tracking_advanced_matching';
const ADVANCED_MATCHING_ENV = 'TRACKING_ADVANCED_MATCHING';

/**
 * IdentityResolutionService (Wave-2.1, Candidate B) — the single authoritative
 * component that resolves a customer's stable `external_id` for every channel
 * (Web, Admin, POS, Public API, Mobile). All channels capture through
 * `TrackingCaptureService` → `TrackingDispatcherService`, so injecting this
 * service into the dispatcher gives one resolution path platform-wide.
 *
 * Design (architect-corrected): **identity-binding, not rewriting.** The
 * customer key is resolved at dispatch time from `order.customerId →
 * CustomerProfile.externalId`; existing `TrackingContext.externalId` rows
 * (per-journey UUIDs) are never rewritten. This preserves replay consistency
 * and historical attribution, and stays fully reversible via the feature flag.
 *
 * The model is future-compatible with customer merge/split: a future merge only
 * reassigns `CustomerProfile.externalId`, and every channel follows via this
 * resolver.
 */
@Injectable()
export class IdentityResolutionService {
  private readonly logger = new Logger(IdentityResolutionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: TrackingSettingsService,
    // Central auth client (global module). @Optional so unit tests that
    // construct the service by hand keep working; without it the
    // facebook lookup degrades to null (never fabricated).
    @Optional()
    private readonly centralAuth?: CentralAuthClient,
    // Packet11-B dual-path profile lookups ('tracking.reads',
    // fail-to-Prisma); ensureForCustomer tx reads/writes stay Prisma.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
      ? new TrackingDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleReads?: TrackingDrizzleRepository;

  private drizzleRead() {
    return selectTrackingReads(this.flags, this.drizzleReads);
  }

  async isEnabled(): Promise<boolean> {
    return this.settings.isEnabledOrDefault(
      EXTERNAL_ID_SETTING,
      false,
      EXTERNAL_ID_ENV,
    );
  }

  /**
   * Lazily assign a stable external_id to a customer (idempotent). Runs inside a
   * caller-supplied transaction when provided; otherwise its own read+write.
   * A concurrent ensure is absorbed by the unique constraint (P2002 → re-read).
   */
  async ensureForCustomer(
    customerId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<string | null> {
    const client = tx ?? this.prisma;
    const row = await client.customerProfile.findFirst({
      where: { id: customerId },
      select: { externalId: true },
    });
    if (!row) return null;
    if (row.externalId) return row.externalId;

    const externalId = crypto.randomUUID();
    try {
      const updated = await client.customerProfile.update({
        where: { id: customerId },
        data: { externalId },
        select: { externalId: true },
      });
      return updated.externalId;
    } catch (err) {
      if ((err as { code?: string })?.code === 'P2002') {
        const winner = await client.customerProfile.findFirst({
          where: { id: customerId },
          select: { externalId: true },
        });
        return winner?.externalId ?? null;
      }
      this.logger.warn(`Failed to assign external_id for customer ${customerId}: ${err}`);
      return null;
    }
  }

  /**
   * Shopper-facing resolution for the browser Pixel (Wave-2.1). Given the Better
   * Auth user id from the storefront session, return the customer's stable
   * external_id — the correct source for browser AM (NOT /auth/me, which is the
   * admin UserProfile). Flag-gated: off or no linked CustomerProfile → the
   * browser keeps the (parameterless) init. No context rows are rewritten.
   */
  async resolveForShopper(
    betterAuthUserId: string,
  ): Promise<string | null> {
    if (!(await this.isEnabled())) return null;
    const drizzle = this.drizzleRead();
    const profile = drizzle
      ? await drizzle.repository.profileIdByBetterAuthUserId(
          drizzle.tenantId,
          betterAuthUserId,
        )
      : await this.prisma.customerProfile.findFirst({
          where: { betterAuthUserId },
          select: { id: true },
        });
    if (!profile) return null;
    return this.ensureForCustomer(profile.id);
  }

  /**
   * Wave-2.3 hashed contact keys for the browser Pixel's Advanced Matching.
   * Returns the customer's hashed email/phone for the Pixel init — only when
   * `tracking_advanced_matching` is ON and the session is linked to a
   * CustomerProfile. The storefront calls this ONLY after the visitor granted
   * consent (the `/tracking/config` contract), so the server flag is the
   * default-off guard and client gating enforces consent. Hashing lives in
   * TrackingNormalizer so browser hashes match server-side hashes exactly.
   * No context rows are written; when off or unlinked → `{}` (parameterless).
   */
  async resolveAdvancedMatching(
    betterAuthUserId: string,
  ): Promise<{ em?: string; ph?: string; fn?: string; ln?: string }> {
    const enabled = await this.settings.isEnabledOrDefault(
      ADVANCED_MATCHING_SETTING,
      false,
      ADVANCED_MATCHING_ENV,
    );
    if (!enabled) return {};
    const drizzle = this.drizzleRead();
    const profile = drizzle
      ? await drizzle.repository.profileContactByBetterAuthUserId(
          drizzle.tenantId,
          betterAuthUserId,
        )
      : await this.prisma.customerProfile.findFirst({
          where: { betterAuthUserId },
          select: { email: true, phone: true, name: true },
        });
    if (!profile) return {};
    const normalizer = new TrackingNormalizer();
    // First/last name from the customer's own profile name (same source the
    // CAPI path hashes), so browser AM and CAPI agree on fn/ln.
    const { firstName, lastName } = normalizer.resolveNameFields(
      profile.name || undefined,
      undefined,
    );
    return {
      ...(profile.email ? { em: normalizer.hashEmail(profile.email) } : {}),
      ...(profile.phone ? { ph: normalizer.hashPhone(profile.phone, 'BD') } : {}),
      ...(firstName ? { fn: normalizer.hashName(firstName) } : {}),
      ...(lastName ? { ln: normalizer.hashName(lastName) } : {}),
    };
  }

  /**
   * Raw customer contact fields for canonical mirror enrichment (EMQ upgrade).
   * Returns the logged-in shopper's own CustomerProfile contact data — RAW
   * (hashing happens later in the normalizer/adapter path, never here) — so
   * the mirror can fill browse-event identity the browser caller did not
   * supply. Best-effort: unknown user or no profile → null, never throws.
   * Nothing is written; no values are invented (absent stays absent).
   */
  async resolveRawCustomerProfile(
    betterAuthUserId: string,
  ): Promise<{ id: string; email?: string; phone?: string; name?: string } | null> {
    try {
      if (!betterAuthUserId) return null;
      const drizzle = this.drizzleRead();
      const profile = drizzle
        ? await drizzle.repository.profileRawByBetterAuthUserId(
            drizzle.tenantId,
            betterAuthUserId,
          )
        : await this.prisma.customerProfile.findFirst({
            where: { betterAuthUserId },
            select: { id: true, email: true, phone: true, name: true },
          });
      if (!profile) return null;
      return {
        id: profile.id,
        ...(profile.email ? { email: profile.email } : {}),
        ...(profile.phone ? { phone: profile.phone } : {}),
        ...(profile.name ? { name: profile.name } : {}),
      };
    } catch {
      return null;
    }
  }

  /**
   * Authoritative external_id for an order-bound event (identity-binding at
   * dispatch). Flag ON + a known customer → the customer's stable external_id;
   * otherwise the caller-provided journey uuid (guests/anonymous unchanged).
   * No TrackingContext rows are rewritten. `customerId` is read from the
   * canonical snapshot payload (added at capture for order events).
   */
  async resolveForOrder(
    customerId: string | undefined | null,
    ctxExternalId: string | undefined | null,
  ): Promise<string | undefined> {
    if (!(await this.isEnabled())) return ctxExternalId ?? undefined;
    if (customerId) {
      const ext = await this.ensureForCustomer(customerId);
      if (ext) return ext;
    }
    return ctxExternalId ?? undefined;
  }

  /**
   * Resolve the shopper's Facebook user id (fb_login_id) for the browser
   * pipeline — served by `/tracking/identity` and carried by the mirror. The
   * value comes ONLY from the Better Auth facebook account (providerId =
   * 'facebook' → accountId = the Facebook Login-issued id), so it is never
   * fabricated for guests. Unlike every other customer-information parameter,
   * Meta matches fb_login_id VERBATIM — it must never be hashed anywhere in the
   * pipeline.
   */
  async resolveFbLoginIdForShopper(
    betterAuthUserId: string,
  ): Promise<string | null> {
    return this.resolveFbAccountId(betterAuthUserId);
  }

  /**
   * Authoritative fb_login_id for an order-bound event (identity-binding at
   * dispatch, mirroring resolveForOrder). Resolves via customerId →
   * CustomerProfile.betterAuthUserId → the customer's facebook account id.
   * Orders without a linked Facebook account → undefined (the payload keeps
   * whatever the browser captured; guests send nothing).
   */
  async resolveFbLoginIdForCustomer(
    customerId: string | undefined | null,
  ): Promise<string | undefined> {
    if (!customerId) return undefined;
    const drizzle = this.drizzleRead();
    const profile = drizzle
      ? await drizzle.repository.profileBetterAuthUserIdById(
          drizzle.tenantId,
          customerId,
        )
      : await this.prisma.customerProfile.findFirst({
          where: { id: customerId },
          select: { betterAuthUserId: true },
        });
    if (!profile?.betterAuthUserId) return undefined;
    return (await this.resolveFbAccountId(profile.betterAuthUserId)) ?? undefined;
  }

  /**
   * Shared lookup: the Better Auth facebook account id for a shopper
   * user. Identity collapse: linked accounts live ONLY in central
   * auth now (the tenant betterAuthAccount table is deleted), so this
   * reads the central `/internal/users/:id/accounts` endpoint. Without
   * the client the lookup degrades to null — never fabricated.
   */
  private async resolveFbAccountId(
    betterAuthUserId: string,
  ): Promise<string | null> {
    if (!betterAuthUserId || !this.centralAuth) return null;
    return this.centralAuth.getCentralLinkedAccount(
      betterAuthUserId,
      'facebook',
    );
  }
}
