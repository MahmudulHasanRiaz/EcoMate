/**
 * Store bridge contact-check — central-commerce P6 (§8.5.1, BR-14).
 *
 * Exposure, NEVER enforcement: a signed, read-only endpoint the companion
 * plugin / custom bridge calls during ITS checkout so the EXTERNAL channel
 * may decide whether to prevent an order before creating it. Enforcement is
 * entirely the external channel's responsibility.
 *
 *   GET /store-bridge/v1/contact-check?storeId=&phone=&ip=&timestamp=&signature=
 *
 * `signature` = hex HMAC-SHA256 over `${phone}.${ip}.${timestamp}` with the
 * store's webhook secret; `timestamp` is epoch seconds inside the 5-minute
 * replay window. The endpoint performs NO writes (no order, no audit row, no
 * counters — read-only by construction) and is NEVER consulted by EcoMate's
 * own ingest path (asserted statically by the blocked-ingest suite).
 *
 * Phase 2 (WordPress companion): two more signed routes on the same
 * secret + replay window, domain-separated so a signature for one route
 * can never be transplanted onto another:
 *   GET  /store-bridge/v1/config?storeId=&timestamp=&signature=
 *        signature = HMAC over `config.{storeId}.{timestamp}`
 *        → non-secret tenant config (public pixel ids, entitlement,
 *          BR-24 policy, block messages). Read-only.
 *   POST /store-bridge/v1/tracking/events?storeId=&timestamp=&signature=
 *        signature = HMAC over `{storeId}.{timestamp}.` + rawBody
 *        → one server event into the existing tracking pipeline
 *          (StoreBridgeTrackingService). Raw bytes come from the
 *          route-scoped preParsing hook (raw-body-capture.ts); the JSON
 *          body is parsed only AFTER the signature verifies.
 * Auth failures on every route are the same generic 401; secrets and
 * signatures are never logged. All routes share the class-level
 * store_webhook rate-limit policy (per store+IP token bucket).
 */
import {
  BadRequestException,
  Controller,
  Get,
  Optional,
  Post,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import { Public } from '../../common/decorators/public.decorator';
import { SkipTenant } from '../../tenancy/skip-tenant.decorator';
import { SkipSubscription } from '../../tenancy/skip-subscription.decorator';
import { RateLimitPolicy } from '../../common/rate-limit/rate-limit-policy.decorator';
import { runWithTenant } from '../../tenancy/tenant-context';
import { Inject } from '@nestjs/common';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import {
  StoresPinnedDrizzleRepository,
  selectStoresPinned,
} from '../stores-pinned-drizzle.repository';
import { ExternalStoreResolver } from '../../external-stores/external-store-resolver.service';
import { StoresService } from '../stores.service';
import { BlockedEntriesService } from '../../blocked-entries/blocked-entries.service';
import { CustomersService } from '../../customers/customers.service';
import { normalizePhone } from '../../common/utils/phone-utils';
import { isTimestampFresh } from '../providers/webhook-crypto';
import {
  BridgeTrackingResult,
  StoreBridgeTrackingService,
} from './store-bridge-tracking.service';
import {
  RestrictionVerdict,
  StoreBridgeCompanionService,
} from './store-bridge-companion.service';

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

@Controller('store-bridge/v1')
@Public()
@SkipTenant()
// See StoreWebhooksController: without this the global subscription guard
// 403s the no-tenant-context contact-check in production.
@SkipSubscription()
@RateLimitPolicy('store_webhook')
export class StoreBridgeController {
  constructor(
    private readonly stores: StoresService,
    private readonly blockedEntries: BlockedEntriesService,
    private readonly customers: CustomersService,
    // SaaS §3.3 — trailing @Optional so specs constructing the
    // controller manually keep working; production always wires it.
    @Optional() private readonly resolver?: ExternalStoreResolver,
    @Optional() private readonly bridgeTracking?: StoreBridgeTrackingService,
    @Optional() private readonly companion?: StoreBridgeCompanionService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
  ) {
    this.pinnedRepo = database
      ? new StoresPinnedDrizzleRepository(database)
      : undefined;
  }

  private readonly pinnedRepo?: StoresPinnedDrizzleRepository;

  private async storeKindStatus(
    storeId: string,
  ): Promise<{ kind: string; status: string } | null> {
    const pinned = selectStoresPinned(this.pinnedRepo);
    return pinned.repository.read(pinned.tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT s.kind::text AS kind, s.status::text AS status ' +
          'FROM "Store" s WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1',
        [pinned.tenantId, storeId],
      );
      return (rows[0] ?? null) as { kind: string; status: string } | null;
    });
  }

  @Get('contact-check')
  async contactCheck(
    @Query('storeId') storeId?: string,
    @Query('phone') phone?: string,
    @Query('ip') ip?: string,
    @Query('timestamp') timestamp?: string,
    @Query('signature') signature?: string,
  ): Promise<{ blocked: boolean; reasons: string[] }> {
    return this.inTenant(storeId, timestamp, () =>
      this.contactCheckInTenant(storeId!, phone, ip, timestamp, signature),
    );
  }

  @Get('config')
  async config(
    @Query('storeId') storeId?: string,
    @Query('timestamp') timestamp?: string,
    @Query('signature') signature?: string,
  ): Promise<Record<string, unknown>> {
    return this.inTenant(storeId, timestamp, async () => {
      await this.verifySignature(
        storeId!,
        signature,
        (secret) =>
          createHmac('sha256', secret)
            .update(`config.${storeId}.${timestamp}`)
            .digest('hex'),
      );
      if (!this.bridgeTracking) throw new UnauthorizedException('Unauthorized');
      return this.bridgeTracking.config(storeId!);
    });
  }

  @Post('tracking/events')
  async trackingEvent(
    @Query('storeId') storeId?: string,
    @Query('timestamp') timestamp?: string,
    @Query('signature') signature?: string,
    @Req() req?: { rawBody?: Buffer },
  ): Promise<BridgeTrackingResult> {
    return this.inTenant(storeId, timestamp, async () => {
      const rawBody = req?.rawBody;
      if (!rawBody || rawBody.length === 0) {
        // No captured raw bytes → the signature cannot be verified over
        // what was actually sent. Fail closed, never re-serialise JSON.
        throw new UnauthorizedException('Unauthorized');
      }
      await this.verifySignature(storeId!, signature, (secret) =>
        createHmac('sha256', secret)
          .update(`${storeId}.${timestamp}.`)
          .update(rawBody)
          .digest('hex'),
      );
      if (!this.bridgeTracking) throw new UnauthorizedException('Unauthorized');
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody.toString('utf8'));
      } catch {
        throw new BadRequestException('Body must be valid JSON');
      }
      return this.bridgeTracking.ingest(storeId!, parsed);
    });
  }

  /**
   * Order-restriction verdict (global vs site_only mode is tenant
   * setting; see StoreBridgeCompanionService). Domain-separated
   * signature: HMAC over `restriction.{storeId}.{phone}.{ip}.{timestamp}`.
   */
  @Get('restriction-check')
  async restrictionCheck(
    @Query('storeId') storeId?: string,
    @Query('phone') phone?: string,
    @Query('ip') ip?: string,
    @Query('timestamp') timestamp?: string,
    @Query('signature') signature?: string,
  ): Promise<RestrictionVerdict> {
    return this.inTenant(storeId, timestamp, async () => {
      await this.verifySignature(storeId!, signature, (secret) =>
        createHmac('sha256', secret)
          .update(
            `restriction.${storeId}.${phone ?? ''}.${ip ?? ''}.${timestamp}`,
          )
          .digest('hex'),
      );
      if (!this.companion) throw new UnauthorizedException('Unauthorized');
      return this.companion.restrictionCheck(phone ?? '', ip ?? '');
    });
  }

  /**
   * Incomplete-checkout capture/complete. Signature = HMAC over
   * `incomplete.{storeId}.{timestamp}.` + rawBody (domain-separated
   * from tracking/events, whose prefix has no route word).
   */
  @Post('incomplete-orders')
  async incompleteOrder(
    @Query('storeId') storeId?: string,
    @Query('timestamp') timestamp?: string,
    @Query('signature') signature?: string,
    @Req() req?: { rawBody?: Buffer },
  ): Promise<{ accepted: boolean; status: string }> {
    return this.inTenant(storeId, timestamp, async () => {
      const rawBody = req?.rawBody;
      if (!rawBody || rawBody.length === 0) {
        throw new UnauthorizedException('Unauthorized');
      }
      await this.verifySignature(storeId!, signature, (secret) =>
        createHmac('sha256', secret)
          .update(`incomplete.${storeId}.${timestamp}.`)
          .update(rawBody)
          .digest('hex'),
      );
      if (!this.companion) throw new UnauthorizedException('Unauthorized');
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody.toString('utf8'));
      } catch {
        throw new BadRequestException('Body must be valid JSON');
      }
      return this.companion.incompleteOrder(storeId!, parsed);
    });
  }

  /**
   * Shared bridge entry: presence + replay-window checks, then tenant
   * resolution FIRST (before any Prisma query) and execution inside that
   * tenant's context. Unknown/unbound → the same generic 401.
   */
  private async inTenant<T>(
    storeId: string | undefined,
    timestamp: string | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    if (!storeId || !timestamp || !isTimestampFresh(timestamp)) {
      throw new UnauthorizedException('Unauthorized');
    }
    if (this.resolver) {
      const resolved = await this.resolver.resolveStore(storeId);
      if (!resolved) throw new UnauthorizedException('Unauthorized');
      return runWithTenant(
        { tenantId: resolved.tenantId, slug: 'bridge', status: 'ACTIVE' },
        run,
      );
    }
    return run();
  }

  /**
   * Verify a route signature against the store's bridge secret. Store
   * must exist, be external and connected — identical rules (and the
   * identical generic 401) to contact-check.
   */
  private async verifySignature(
    storeId: string,
    signature: string | undefined,
    expectedFor: (secret: string) => string,
  ): Promise<void> {
    if (!signature) throw new UnauthorizedException('Unauthorized');
    const store = await this.storeKindStatus(storeId);
    if (!store || (store as any).kind === 'NATIVE' || (store as any).status === 'DISCONNECTED') {
      throw new UnauthorizedException('Unauthorized');
    }
    const secrets = (await this.stores.loadSecrets(storeId)) ?? {};
    const secret = String((secrets as any).webhookSecret ?? '');
    if (!secret) throw new UnauthorizedException('Unauthorized');
    if (!safeEqual(signature, expectedFor(secret))) {
      throw new UnauthorizedException('Unauthorized');
    }
  }

  private async contactCheckInTenant(
    storeId: string,
    phone?: string,
    ip?: string,
    timestamp?: string,
    signature?: string,
  ): Promise<{ blocked: boolean; reasons: string[] }> {
    // The public entry point already guards these; the private method
    // re-checks so it can never be called with an unverifiable request.
    if (!timestamp || !signature) throw new UnauthorizedException('Unauthorized');
    const store = await this.storeKindStatus(storeId);
    if (!store || (store as any).kind === 'NATIVE' || (store as any).status === 'DISCONNECTED') {
      throw new UnauthorizedException('Unauthorized');
    }
    const secrets = (await this.stores.loadSecrets(storeId)) ?? {};
    const secret = String((secrets as any).webhookSecret ?? '');
    if (!secret) throw new UnauthorizedException('Unauthorized');

    const phonePart = phone ?? '';
    const ipPart = ip ?? '';
    const expected = createHmac('sha256', secret)
      .update(`${phonePart}.${ipPart}.${timestamp}`)
      .digest('hex');
    if (!safeEqual(signature, expected)) {
      throw new UnauthorizedException('Unauthorized');
    }

    // Read-only from here: three reads, zero writes.
    const reasons: string[] = [];
    if (ipPart) {
      const hit = await this.blockedEntries.findOrderBlockedIp(ipPart);
      if (hit) reasons.push('ip_blocked');
    }
    const normalized = phonePart ? normalizePhone(phonePart) : null;
    if (normalized) {
      const hit = await this.blockedEntries.findBlockedPhone(normalized);
      if (hit) reasons.push('phone_blocked');
      const suspended = await this.customers.isPhoneBlocked(normalized);
      if (suspended) reasons.push('account_suspended');
    }
    return { blocked: reasons.length > 0, reasons };
  }
}
