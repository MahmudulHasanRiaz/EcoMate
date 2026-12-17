/**
 * Store webhook intake — central-commerce P6 (§8.5 webhook path, §8.7).
 *
 * Verify HMAC over the RAW body → dedupe `deliveryKey` → insert
 * `StoreWebhookDelivery` → enqueue → 200 immediately. Heavy work NEVER runs
 * in the request (BR-21). Error bodies are generic (never echo the secret or
 * the expected signature); the `store_webhook` rate-limit policy applies.
 *
 * Disconnected store → generic 401 while retaining all rows (§8.10).
 *
 * Phase 9 reliability (G-11/G-16, J-03/J-06/J-07/J-11): every failure
 * point records a `StoreWebhookFailure` row (sanitized payload only);
 * a missing delivery id is a 400 + anomaly row (not a silent 401); an
 * enqueue failure is a 503 (never a false 200); non-Woo unsigned probes
 * get a quiet 200 before any DB work (Woo-header gate). Signature
 * failures also fire-and-forget the heal service (J-01, workstream A).
 */
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { createHash } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { runWithTenant } from '../../tenancy/tenant-context';
import { TenantEntitlementsService } from '../../tenancy/tenant-entitlements.service';
import { ExternalStoreResolver } from '../../external-stores/external-store-resolver.service';
import { ProviderRegistryService } from '../providers/provider-registry.service';
import { StoresService } from '../stores.service';
import { SyncRunService } from '../sync/sync-run.service';
import { SyncQueuesService } from '../sync/sync-queues.service';
import { WEBHOOK_PRIORITY } from '../sync/webhook-priority';
import { isTimestampFresh } from '../providers/webhook-crypto';
import { buildStoreDeliveryKey, normalizeOrder } from '../orders/normalize-order';
import { orderSyncSkipReason, productSyncSkipReason } from '../store-sync-scope';
import { shouldImportWooEvent } from '../orders/webhook-status-gate';
import { recordWebhookSkip } from './webhook-failure-recorder';
import { entitlementForProviderSlug } from '@ecomate/shared-types';
import {
  WebhookFailuresService,
  sanitizeFailurePayload,
} from './webhook-failures.service';
import { WebhookHealService } from './webhook-heal.service';
import { CheckoutLeadsService } from '../../checkout-leads/checkout-leads.service';
import { normalizePhone } from '../../common/utils/phone-utils';
import { extractExternalAttribution } from '../orders/external-attribution';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../../database/flags';
import {
  StoresSyncIngestDrizzleRepository,
  storesWebhookIngest,
} from '../stores-sync-ingest-drizzle.repository';

/**
 * Order topics across providers (`orders/create` Shopify, `order.created`
 * WooCommerce, `order.*` bridge). Anything else (products/*, …) is audit
 * history, never ingestion input.
 */
export function isOrderTopic(topic: string): boolean {
  const t = topic.trim().toLowerCase();
  return t === 'orders' || t.startsWith('orders/') || t.startsWith('order.');
}

/**
 * Product topics (Boss D8): WooCommerce `product.updated`, Shopify
 * `products/update` — the only product topics any provider registers
 * (see WOOCOMMERCE_WEBHOOK_TOPICS / SHOPIFY_WEBHOOK_TOPICS). Anything
 * else product-ish is not a registered topic and stays audit-only.
 */
/**
 * Bridge-extension topics (extensions §4/§5, custom provider only):
 * `checkout.lead` → CheckoutLeadsService.upsert (incomplete order);
 * `review.created` → review ingest (see handleReviewWebhook for why it
 * does not go through ReviewsService.create). Any other provider
 * emitting these strings stays audit-only, exactly like unknown topics.
 */
export function isCheckoutLeadTopic(topic: string): boolean {
  return topic.trim().toLowerCase() === 'checkout.lead';
}

export function isReviewTopic(topic: string): boolean {
  return topic.trim().toLowerCase() === 'review.created';
}

export function isProductTopic(topic: string): boolean {
  const t = topic.trim().toLowerCase();
  return t === 'products/update' || t === 'product.updated';
}

/** Remote product id from a product webhook payload (Woo + Shopify both carry a top-level `id`). */
export function extractRemoteProductId(payload: unknown): string | null {
  const raw = (payload as Record<string, unknown> | null)?.id;
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  return null;
}
import type { ProviderSlug } from '../providers/provider.contract';

export const STORE_WEBHOOK_GENERIC_ERROR = 'Unauthorized';

/** Timestamp headers carrying replay protection, by provider. */
const TIMESTAMP_HEADERS: Record<ProviderSlug, string[]> = {
  woocommerce: ['x-wc-webhook-timestamp', 'x-ecomate-timestamp'],
  shopify: ['x-shopify-timestamp', 'x-ecomate-timestamp'],
  custom: ['x-ecomate-timestamp'],
};

/** Delivery-id headers, by provider. */
const DELIVERY_HEADERS: Record<ProviderSlug, string[]> = {
  woocommerce: ['x-wc-webhook-delivery-id'],
  shopify: ['x-shopify-webhook-id'],
  custom: ['x-ecomate-delivery-id'],
};

/** Topic headers, by provider (claimed topic for failure rows only — never trusted for routing before verification). */
const TOPIC_HEADERS: Record<ProviderSlug, string> = {
  woocommerce: 'x-wc-webhook-topic',
  shopify: 'x-shopify-topic',
  custom: 'x-ecomate-topic',
};

/** Woo identification headers (J-07): a real Woo delivery always carries at least one. */
const WOO_IDENTITY_HEADERS = ['x-wc-webhook-topic', 'x-wc-webhook-event', 'x-wc-webhook-source'];

function header(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() === want) return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
}

/**
 * J-07 Woo-header gate (pure, unit-tested): does this request look like
 * a real WooCommerce delivery? Real Woo always sends topic/event/source;
 * a request carrying none of them is scanner noise, not Woo.
 */
export function hasWooHeaders(headers: Record<string, string | string[] | undefined>): boolean {
  return WOO_IDENTITY_HEADERS.some((name) => header(headers, name) !== undefined);
}

@Injectable()
export class StoreWebhookService {
  private readonly logger = new Logger(StoreWebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: ProviderRegistryService,
    private readonly stores: StoresService,
    private readonly runs: SyncRunService,
    private readonly queues: SyncQueuesService,
    // SaaS §3.3 — trailing @Optional so unit specs constructing the
    // service manually (5 args) keep working; production always wires
    // them. Without a resolver the intake degrades to the upstream
    // direct lookup (specs only — production always resolves first).
    @Optional() private readonly resolver?: ExternalStoreResolver,
    @Optional() private readonly entitlements?: TenantEntitlementsService,
    // G-16: trailing @Optional so unit specs constructing the service
    // manually keep working; production always wires both. Without the
    // failures service, intake behaves exactly as before (no rows).
    @Optional() private readonly failures?: WebhookFailuresService,
    // J-01 heal (workstream A): @Optional so intake works before the
    // heal provider is registered; the call site is a no-op until then.
    @Optional() private readonly webhookHeal?: WebhookHealService,
    // Bridge extensions §4: trailing @Optional so specs constructing
    // the service positionally keep working. StoresModule does NOT
    // import CheckoutLeadsModule (it imports OrdersModule → Stock/
    // Inventory → StoresModule, a module cycle), so in production this
    // stays undefined and the service is resolved lazily via ModuleRef
    // (the StoreOrderIngestService → OrdersService precedent).
    // CheckoutLeadsModule already exports CheckoutLeadsService, so the
    // strict:false lookup resolves with NO StoresModule change.
    @Optional() private readonly checkoutLeads?: CheckoutLeadsService,
    @Optional() private readonly moduleRef?: ModuleRef,
    // Packet30-C ('stores.webhook-ingest', flag OFF): gate/
    // dedupe/mapping legs dual-path; credential read, HMAC
    // verify and enqueue stay outside any tx. Trailing
    // @Optional so positional spec constructions keep working.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleRepo = database
      ? new StoresSyncIngestDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleRepo?: StoresSyncIngestDrizzleRepository;

  private drizzle() {
    return storesWebhookIngest(this.flags, this.drizzleRepo);
  }

  /** Lazy CheckoutLeadsService (direct in tests, ModuleRef in prod). */
  private checkoutLeadsSvc(): CheckoutLeadsService | null {
    if (this.checkoutLeads) return this.checkoutLeads;
    if (!this.moduleRef) return null;
    try {
      return this.moduleRef.get(CheckoutLeadsService, { strict: false });
    } catch {
      return null;
    }
  }

  /**
   * Intake one webhook delivery. Returns `{ received: true, duplicate }`.
   * Throws generic 401 for: unknown store, disconnected store, bad signature,
   * stale timestamp. Missing delivery id → 400 + anomaly row (J-06).
   * Enqueue failure → 503 (J-03). Never leaks which check failed.
   *
   * SaaS §3.3: the tenant resolves FIRST (platform binding via the
   * resolver — Redis, then the platform API), BEFORE any Prisma query;
   * the whole intake then runs inside that tenant's context (RLS +
   * per-tenant pool). A platform outage + cache miss fails closed (401).
   */
  async intake(
    slug: ProviderSlug,
    storeKey: string,
    headers: Record<string, string | string[] | undefined>,
    rawBody: Buffer,
  ): Promise<{
    received: boolean;
    duplicate: boolean;
    skipped?: boolean;
    skipReason?: string;
    ecomate_order_number?: string;
  }> {
    // J-07 Woo-header gate: a real Woo delivery always carries
    // topic/event/source headers. A probe carrying none of them is
    // scanner noise, not Woo — quiet 200 before the resolver, the DB,
    // or any failure accounting. (After raw-body capture — the
    // controller already ran it — and before any DB work.)
    if (slug === 'woocommerce' && !hasWooHeaders(headers)) {
      this.logger.debug(`webhook woocommerce: non-Woo probe ignored (key=${storeKey.slice(0, 8)}…)`);
      return { received: true, duplicate: false };
    }
    if (this.resolver) {
      const resolved = await this.resolver.resolveStore(storeKey);
      if (!resolved) {
        this.logger.warn(`webhook ${slug}: rejected (unknown/unbound) key=${storeKey.slice(0, 8)}…`);
        throw new UnauthorizedException(STORE_WEBHOOK_GENERIC_ERROR);
      }
      return runWithTenant(
        { tenantId: resolved.tenantId, slug: 'webhook', status: 'ACTIVE' },
        () => this.intakeInTenant(slug, storeKey, headers, rawBody),
      );
    }
    return this.intakeInTenant(slug, storeKey, headers, rawBody);
  }

  private async intakeInTenant(
    slug: ProviderSlug,
    storeKey: string,
    headers: Record<string, string | string[] | undefined>,
    rawBody: Buffer,
  ): Promise<{
    received: boolean;
    duplicate: boolean;
    skipped?: boolean;
    skipReason?: string;
    ecomate_order_number?: string;
  }> {
    const dzStore = this.drizzle();
    const store: any = dzStore
      ? await dzStore.repository.webhookStore(dzStore.tenantId, storeKey)
      : await this.prisma.store.findUnique({ where: { id: storeKey } });
    // Unknown store, NATIVE kind, or disconnected → identical generic 401
    // (no oracle for probing store ids or connection state).
    if (!store || (store as any).kind === 'NATIVE' || (store as any).status === 'DISCONNECTED') {
      this.logger.warn(`webhook ${slug}: rejected (unknown/disconnected/native) key=${storeKey.slice(0, 8)}…`);
      // G-16: record the failure (storeId null when the store row does
      // not exist — the truncated key is the only identifier we have).
      // Best-effort: never let the row write change the 401.
      await this.failures?.recordFailureSafe({
        storeId: (store as any)?.id ?? null,
        topic: header(headers, TOPIC_HEADERS[slug]) ?? null,
        reason: 'UNKNOWN_STORE',
        payload: { storeKey: `${storeKey.slice(0, 8)}…` },
      });
      throw new UnauthorizedException(STORE_WEBHOOK_GENERIC_ERROR);
    }

    const withSecrets = await this.stores.storeWithSecrets(store.id);
    const provider = this.registry.providerFor({ kind: (store as any).kind });
    const verification = provider.verifyWebhook(withSecrets as any, headers, rawBody);
    if (!verification.valid) {
      this.logger.warn(
        `webhook ${slug}: bad signature for store ${store.id} (reason=${verification.reason})`,
      );
      // G-16: record the failure (no payload — the body is unverified
      // and must never be persisted, not even sanitized).
      const failureReason =
        verification.reason === 'no-secret-configured' ? 'NO_SECRET' : 'SIGNATURE_MISMATCH';
      await this.failures?.recordFailureSafe({
        storeId: store.id,
        topic: header(headers, TOPIC_HEADERS[slug]) ?? null,
        reason: failureReason,
      });
      // J-01 heal (workstream A): fire-and-forget — never awaited in
      // the request path, never allowed to throw into the response.
      // The healer itself never throws; the .catch is belt-and-braces.
      if (this.webhookHeal) {
        void this.webhookHeal
          .maybeHealOnSignatureFailure(store.id, verification.reason ?? 'signature-mismatch')
          .catch(() => undefined);
      }
      throw new UnauthorizedException(STORE_WEBHOOK_GENERIC_ERROR);
    }

    // 5-minute replay window where a timestamp is supplied (§8.7). Custom
    // already enforces it in verifyWebhook; WC/Shopify enforce here when the
    // plugin/proxy supplies one. Absent timestamp → deliveryKey dedupe below
    // is the authoritative replay protection.
    for (const name of TIMESTAMP_HEADERS[slug]) {
      const ts = header(headers, name);
      if (ts !== undefined && !isTimestampFresh(ts)) {
        this.logger.warn(`webhook ${slug}: stale timestamp for store ${store.id}`);
        throw new UnauthorizedException(STORE_WEBHOOK_GENERIC_ERROR);
      }
    }

    const deliveryId =
      verification.deliveryId ?? header(headers, DELIVERY_HEADERS[slug][0]);
    if (!deliveryId) {
      this.logger.warn(`webhook ${slug}: missing delivery id for store ${store.id}`);
      // J-06: a verified delivery without an id is a 400 + anomaly row,
      // never a silent accept (and never a 401 — the signature passed).
      await this.failures?.recordFailureSafe({
        storeId: store.id,
        topic: verification.topic ?? null,
        reason: 'MISSING_DELIVERY_ID',
      });
      throw new BadRequestException('Missing delivery id');
    }
    const deliveryKey = buildStoreDeliveryKey(store.id, deliveryId);

    // Atomic dedupe claim (Round 3): the deliveryKey unique IS the
    // claim. The old findUnique-then-create raced under concurrent
    // duplicate deliveries — both missed the read, one create threw
    // P2002 uncaught, and the provider got a 500 + retry storm for a
    // delivery we had already accepted. Create-first closes the race
    // and drops one DB round trip from every delivery (the hot path
    // at thousands of tenants). P2002 here can only be the deliveryKey
    // unique (the row's sole unique besides its PK), i.e. a duplicate:
    // bump the counter, do NOT re-enqueue (BR-12). Any other error
    // still propagates — a DB failure must never ack as a duplicate.
    // Packet30-C flag-ON: one atomic claim (see repository);
    // inserted=false is the duplicate branch below.
    const dzClaim = this.drizzle();
    let duplicateDelivery = false;
    if (dzClaim) {
      const claim = await dzClaim.repository.claimWebhookDelivery(
        dzClaim.tenantId,
        {
          storeId: store.id,
          deliveryKey,
          topic: verification.topic ?? null,
        },
      );
      duplicateDelivery = !claim.inserted;
    }
    try {
      if (!dzClaim) {
        await this.prisma.storeWebhookDelivery.create({
          data: {
            storeId: store.id,
            deliveryKey,
            topic: verification.topic ?? null,
          },
        });
      } else if (duplicateDelivery) {
        throw Object.assign(new Error('duplicate delivery'), {
          code: 'P2002',
        });
      }
    } catch (err) {
      if ((err as any)?.code !== 'P2002') throw err;
      if (!dzClaim) {
        await this.prisma.storeWebhookDelivery.update({
          where: { deliveryKey },
          data: { occurrences: { increment: 1 } },
        });
      }
      // Dual-number tracking (Boss 2026-12-15): a duplicate/replayed
      // custom delivery acks with the EcoMate order number when the
      // order is already ingested — the starter captures it from the
      // ack. First deliveries ack before ingest runs (async queue),
      // so their number arrives via the write-back/status push.
      const duplicateNumber =
        slug === 'custom'
          ? await this.ecomateOrderNumberForAck(store.id, rawBody)
          : undefined;
      return {
        received: true,
        duplicate: true,
        ...(duplicateNumber
          ? { ecomate_order_number: duplicateNumber }
          : {}),
      };
    }

    let payload: unknown = null;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      payload = null;
    }

    // Topic routing: product topics (D8) trigger a product sync for the
    // linked EcoMate product (see handleProductWebhook); ONLY order topics
    // enter order ingestion. Any other topic is recorded above for audit
    // and acknowledged — feeding a product payload to order ingest
    // fabricated phantom orders (live find: products/update created orders
    // with product ids as externalOrderId and zero totals).
    const topic = verification.topic ?? '';
    // Bridge extensions §4/§5 (custom only): signature + deliveryKey
    // dedupe above already ran, so these paths inherit both. Handlers
    // never throw into the ack — a malformed optional payload is
    // recorded + acknowledged, like non-order topics.
    if (slug === 'custom' && isCheckoutLeadTopic(topic)) {
      return this.handleCheckoutLeadWebhook(slug, store, topic, payload, deliveryKey);
    }
    if (slug === 'custom' && isReviewTopic(topic)) {
      return this.handleReviewWebhook(slug, store, topic, payload, deliveryKey);
    }
    if (isProductTopic(topic)) {
      return this.handleProductWebhook(slug, store, topic, payload, deliveryKey);
    }
    if (!isOrderTopic(topic)) {
      this.logger.log(`webhook ${slug}: non-order topic ${topic || '(unknown)'} recorded, no order job`);
      return { received: true, duplicate: false };
    }

    // SaaS §3.3/§3.12.3: a tenant whose plan no longer includes order sync
    // (downgrade) or whose workspace is read-only/suspended still gets a
    // 200 — the delivery row above is the audit — but nothing is ingested
    // and nothing is enqueued. The HMAC above already authenticated the
    // caller, so this reveals nothing to an unauthenticated prober. The
    // enqueue entitlement check is the second layer (defence in depth).
    if (
      this.entitlements &&
      (!this.entitlements.canUse(entitlementForProviderSlug(slug)?.featureKey ?? 'admin_stores') || this.entitlements.isReadOnly())
    ) {
      this.logger.warn(
        `webhook ${slug}: acknowledged without ingest for store ${store.id} (plan lacks this provider or workspace read-only/suspended)`,
      );
      return { received: true, duplicate: false };
    }

    // G-08/G-09 (J-09, route layer): the store's own auto-sync switch +
    // sync scope gate webhook order arrival. Defaults null/unset = enabled
    // (existing stores keep today's behavior). A skip is VISIBLE: an
    // IGNORED row in the failure table + a log line — never a silent
    // drop. The ingest processor re-checks (second layer) for jobs
    // enqueued before the switch flipped.
    const syncSkip = orderSyncSkipReason(store as any);
    if (syncSkip) {
      this.logger.warn(
        `webhook ${slug}: acknowledged without ingest for store ${store.id} (${syncSkip})`,
      );
      await recordWebhookSkip(this.prisma, {
        tenantId: (store as any).tenantId ?? null,
        storeId: store.id,
        deliveryKey,
        topic: topic || null,
        reason: syncSkip,
      });
      return { received: true, duplicate: false, skipped: true, skipReason: syncSkip };
    }

    // G-15 (J-08, intake layer — cheap): a non-creatable status on a
    // non-create Woo event for an order we have never seen never reaches
    // the queue. The existence check is REQUIRED before skipping (D-07):
    // an existing order must reconcile, never skip — so the lookup runs
    // only when the gate says "skip if missing" (create events and
    // creatable statuses always enqueue; the ingest gate decides).
    // Woo-only: other providers' status vocabularies are not in the
    // Woo sets (Shopify `paid` is neither creatable nor trash).
    if (slug === 'woocommerce') {
      const normalized = normalizeOrder((payload ?? {}) as Record<string, unknown>);
      const decision = shouldImportWooEvent({
        topic,
        externalStatus: normalized.externalStatus,
        orderExists: false,
        provider: 'woocommerce',
      });
      if (decision.action === 'skip') {
        const dzMap = this.drizzle();
        const mappingExists = dzMap
          ? await dzMap.repository.orderMappingExists(
              dzMap.tenantId, store.id, normalized.externalId,
            )
          : !!(await this.prisma.storeOrderMapping.findUnique({
              where: {
                storeId_externalOrderId: { storeId: store.id, externalOrderId: normalized.externalId },
              },
              select: { orderId: true },
            }));
        if (!mappingExists) {
          this.logger.log(
            `webhook ${slug}: skipped ${topic || '(unknown)'} for unseen order ${normalized.externalId} (${decision.reason})`,
          );
          return { received: true, duplicate: false, skipped: true, skipReason: decision.reason };
        }
        // Existing order → fall through to enqueue (ingest reconciles).
      }
    }

    const run = await this.runs.begin({
      scope: 'ORDER_INGEST' as any,
      triggerType: 'WEBHOOK',
      storeId: store.id,
    });
    const runId = (run as any).id as string;
    // G-11 (J-03): the enqueue MUST be observed — a job that never
    // queued is a lost delivery, not a success. `enqueueOrThrow`
    // propagates queue failures (the plain `enqueue` swallow-and-log
    // stays untouched for every other caller). On failure: record an
    // ENQUEUE_FAILED row, finish the run FAILED (no worker will ever
    // finish it), and answer 503 so the failure is accounted honestly
    // instead of a false 200. BullMQ jobId = delivery-scoped so a
    // double-insert race still executes once.
    // topic + provider ride the job so the ingest processor can apply the
    // G-15 status gate (create-vs-update matters for missed creation).
    let enqueued: unknown;
    try {
      enqueued = await this.queues.enqueueOrThrow(
        'store-order-ingest',
        'webhook-order',
        { runId, storeId: store.id, rawOrder: payload, deliveryKey, topic, provider: slug },
        `webhook:${deliveryKey}`,
        // G-14: live webhook deliveries run at priority 5 — ahead of
        // reconciliation (10), behind manual retries (1). Same value
        // as the queue default; set explicitly so the ordering contract
        // does not silently depend on the default.
        { priority: WEBHOOK_PRIORITY.webhook },
      );
    } catch (err) {
      this.logger.error(`webhook ${slug}: ingest enqueue failed for store ${store.id}: ${err}`);
      await this.failures?.recordFailureSafe({
        storeId: store.id,
        deliveryKey,
        topic: topic || null,
        reason: 'ENQUEUE_FAILED',
        payload: sanitizeFailurePayload(payload),
      });
      await this.finishBestEffort(runId, { created: 0, updated: 0, failed: 1 });
      throw new ServiceUnavailableException('Webhook ingest temporarily unavailable');
    }
    if (enqueued === null) {
      // Entitlement skip (second layer — the check above already gated,
      // so this is unreachable in practice): ack 200, but finish the
      // begun run as skipped so it never strands RUNNING.
      await this.finishBestEffort(runId, { created: 0, updated: 0, skipped: 1, failed: 0 });
      return { received: true, duplicate: false };
    }
    // Dual-number tracking (Boss 2026-12-15): when this custom order
    // is ALREADY ingested (order.updated / replay with a fresh
    // delivery id), the ack carries the EcoMate order number the
    // starter stores beside its own. A first delivery has no mapping
    // yet — ingest is async — so no number is invented here; the
    // write-back job + status pushes deliver it.
    const ackNumber =
      slug === 'custom'
        ? await this.ecomateOrderNumberForPayload(store.id, payload)
        : undefined;
    return {
      received: true,
      duplicate: false,
      ...(ackNumber ? { ecomate_order_number: ackNumber } : {}),
    };
  }

  /**
   * EcoMate order number (Order.displayId) for an already-ingested
   * custom-store order payload, or undefined. Best-effort: an ack
   * must never fail because the number lookup did.
   */
  private async ecomateOrderNumberForPayload(
    storeId: string,
    payload: unknown,
  ): Promise<string | undefined> {
    try {
      if (!payload || typeof payload !== 'object') return undefined;
      const externalId = normalizeOrder(
        payload as Record<string, unknown>,
      ).externalId;
      if (!externalId || externalId === 'unknown') return undefined;
      const dzAck = this.drizzle();
      const displayId = dzAck
        ? await dzAck.repository.orderMappingDisplayId(
            dzAck.tenantId, storeId, externalId,
          )
        : ((await this.prisma.storeOrderMapping.findUnique({
            where: {
              storeId_externalOrderId: { storeId, externalOrderId: externalId },
            },
            include: { order: { select: { displayId: true } } },
          })) as any)?.order?.displayId;
      const number = String(displayId ?? '').trim();
      return number || undefined;
    } catch {
      return undefined;
    }
  }

  /** Raw-body variant for the duplicate-delivery ack (payload unparsed there). */
  private async ecomateOrderNumberForAck(
    storeId: string,
    rawBody: Buffer,
  ): Promise<string | undefined> {
    try {
      return await this.ecomateOrderNumberForPayload(
        storeId,
        JSON.parse(rawBody.toString('utf8')),
      );
    } catch {
      return undefined;
    }
  }


  /**
   * Shared downgraded/suspended gate for bridge-extension topics —
   * identical to the order/product paths: plan without this provider
   * or a read-only/suspended workspace acks 200 (the delivery row is
   * the audit) and ingests nothing.
   */
  private bridgeTopicAckWithoutIngest(slug: ProviderSlug, store: any, topic: string): boolean {
    if (
      this.entitlements &&
      (!this.entitlements.canUse(entitlementForProviderSlug(slug)?.featureKey ?? 'admin_stores') || this.entitlements.isReadOnly())
    ) {
      this.logger.warn(
        `webhook ${slug}: ${topic} acknowledged without ingest for store ${store.id} (plan lacks this provider or workspace read-only/suspended)`,
      );
      return true;
    }
    return false;
  }

  /** Resolve a bridge SKU to local ids (StoreSkuMapping → variant → product). */
  private async resolveBridgeSku(
    storeId: string,
    sku: string,
  ): Promise<{ productId?: string; variantId?: string }> {
    if (!sku) return {};
    const dzSku = this.drizzle();
    if (dzSku) {
      return dzSku.repository
        .resolveBridgeSku(dzSku.tenantId, storeId, sku)
        .catch(() => ({}));
    }
    const mapped = await (this.prisma as any).storeSkuMapping
      ?.findUnique({ where: { storeId_sku: { storeId, sku } } })
      .catch(() => null);
    if (mapped && (mapped.productId || mapped.variantId)) {
      return { productId: mapped.productId ?? undefined, variantId: mapped.variantId ?? undefined };
    }
    const variant = await this.prisma.productVariant
      .findFirst({ where: { sku }, select: { id: true, productId: true } })
      .catch(() => null);
    if (variant) return { productId: (variant as any).productId, variantId: (variant as any).id };
    const product = await this.prisma.product
      .findFirst({ where: { sku }, select: { id: true } })
      .catch(() => null);
    if (product) return { productId: (product as any).id };
    return {};
  }

  /**
   * Extensions §4 — `checkout.lead` → incomplete order via the existing
   * CheckoutLeadsService.upsert. Idempotency: the deliveryKey dedupe
   * above stops same-delivery redelivery; a NEW delivery carrying the
   * same lead id dedupes through upsert's fingerprint match (PENDING
   * lead updated, occurrences bumped) via the deterministic
   * fingerprint `store:{storeId}:lead:{externalId}`. Attribution rides
   * dto.attribution + fbp/fbc (mergeLeadPayload folds it into
   * lead.payload.attribution, so a converted order keeps its source).
   * A phone that does not normalize as BD is kept as payload.rawPhone
   * instead of failing the lead (upsert would 400 on it — BR-13
   * spirit: never lose the lead over an optional field).
   */
  private async handleCheckoutLeadWebhook(
    slug: ProviderSlug,
    store: any,
    topic: string,
    payload: unknown,
    deliveryKey: string,
  ): Promise<{ received: boolean; duplicate: boolean; skipped?: boolean; skipReason?: string }> {
    if (this.bridgeTopicAckWithoutIngest(slug, store, topic)) {
      return { received: true, duplicate: false };
    }
    const p = (payload ?? {}) as Record<string, unknown>;
    const externalId =
      typeof p.id === 'string' || typeof p.id === 'number' ? String(p.id).trim() : '';
    try {
      const leads = this.checkoutLeadsSvc();
      if (!leads) {
        // Seam: CheckoutLeadsService unresolvable (module not loaded /
        // not exported). Record + ack — never throw into the webhook.
        this.logger.warn(`webhook ${slug}: checkout.lead for store ${store.id} — CheckoutLeadsService unavailable, recorded only`);
        await this.failures?.recordFailureSafe({
          storeId: store.id, deliveryKey, topic,
          reason: 'BRIDGE_LEAD_SERVICE_UNAVAILABLE',
          payload: externalId ? { externalLeadId: externalId } : null,
        });
        return { received: true, duplicate: false, skipped: true, skipReason: 'LEAD_SERVICE_UNAVAILABLE' };
      }
      const rawItems = Array.isArray(p.items) ? (p.items as Record<string, unknown>[]) : [];
      // Inline (no lead queue exists — see report seam), so SKU
      // resolution is parallel + bounded to keep ack latency low.
      const items = await Promise.all(
        rawItems.slice(0, 100).map(async (li) => {
          const sku = typeof li?.sku === 'string' ? li.sku.trim() : '';
          const hit = await this.resolveBridgeSku(store.id, sku);
          const price = Number(li?.price);
          const qty = Math.floor(Number(li?.quantity ?? li?.qty));
          return {
            ...(hit.productId ? { id: hit.productId, productId: hit.productId } : {}),
            ...(hit.variantId ? { variantId: hit.variantId } : {}),
            ...(sku ? { sku } : {}),
            ...(typeof li?.name === 'string' && li.name.trim() ? { name: li.name.trim().slice(0, 200) } : {}),
            price: Number.isFinite(price) && price >= 0 ? price : 0,
            quantity: Number.isFinite(qty) && qty > 0 ? Math.min(qty, 9999) : 1,
          };
        }),
      );
      const rawPhone = typeof p.phone === 'string' ? p.phone.trim() : '';
      const phone = rawPhone && normalizePhone(rawPhone) ? rawPhone : undefined;
      const attribution = extractExternalAttribution(p);
      const subtotal = Number(p.subtotal);
      await leads.upsert({
        phone,
        name: typeof p.name === 'string' && p.name.trim() ? p.name.trim().slice(0, 100) : undefined,
        email: typeof p.email === 'string' && p.email.trim() ? p.email.trim().slice(0, 200) : undefined,
        items,
        fingerprint: externalId ? `store:${store.id}:lead:${externalId}` : undefined,
        fbp: attribution?.fbp,
        fbc: attribution?.fbc,
        ctxId: attribution?.sessionId,
        attribution: attribution ? { ...attribution } : undefined,
        payload: {
          source: 'external_store',
          storeId: store.id,
          externalLeadId: externalId || null,
          ...(Number.isFinite(subtotal) ? { subtotal } : {}),
          ...(rawPhone && !phone ? { rawPhone } : {}),
          ...(typeof p.created_at === 'string' ? { externalCreatedAt: p.created_at } : {}),
        },
      } as any);
      return { received: true, duplicate: false };
    } catch (err) {
      this.logger.warn(
        `webhook ${slug}: checkout.lead ingest failed for store ${store.id} (recorded, acked): ${err instanceof Error ? err.message : String(err)}`,
      );
      await this.failures?.recordFailureSafe({
        storeId: store.id, deliveryKey, topic,
        reason: 'BRIDGE_LEAD_INGEST_FAILED',
        payload: externalId ? { externalLeadId: externalId } : null,
      });
      return { received: true, duplicate: false, skipped: true, skipReason: 'LEAD_INGEST_FAILED' };
    }
  }

  /**
   * Extensions §5 — `review.created` → EcoMate review, moderation
   * status as the payload indicates (approved → approved, pending →
   * pending). `rejected` is NOT created: the Review model has no
   * rejected state (approved Boolean only), so a rejected review
   * stored as pending could be accidentally approved in admin — it is
   * recorded + acked instead (visible skip).
   *
   * Why not ReviewsService.create: it requires a BD mobile (bridge
   * reviews carry none), always stores approved:false (an approved
   * sync would silently re-enter moderation), dedupes by
   * product+mobile/name with a throw, and resolves by productId only
   * (no SKU). The Review schema's mobile is nullable, so this writes
   * the same row shape directly via Prisma (already injected here) —
   * no schema change. Parent may later fold this into a
   * ReviewsService.createExternal() seam; behaviour to preserve is
   * exactly this method's.
   *
   * Idempotency: deliveryKey dedupe above + an exact-match guard
   * (product + author + text + rating) for a new delivery carrying
   * the same review — the Review model has no external_id column, so
   * exact-match is the strongest available guard (reported seam).
   * Unresolvable SKU → recorded + acked, never a phantom product.
   */
  private async handleReviewWebhook(
    slug: ProviderSlug,
    store: any,
    topic: string,
    payload: unknown,
    deliveryKey: string,
  ): Promise<{ received: boolean; duplicate: boolean; skipped?: boolean; skipReason?: string }> {
    if (this.bridgeTopicAckWithoutIngest(slug, store, topic)) {
      return { received: true, duplicate: false };
    }
    const p = (payload ?? {}) as Record<string, unknown>;
    const externalId =
      typeof p.id === 'string' || typeof p.id === 'number' ? String(p.id).trim() : '';
    const recordSkip = async (reason: string, skipReason: string) => {
      await this.failures?.recordFailureSafe({
        storeId: store.id, deliveryKey, topic, reason,
        payload: externalId ? { externalReviewId: externalId } : null,
      });
      return { received: true, duplicate: false, skipped: true, skipReason };
    };
    try {
      const status = typeof p.status === 'string' ? p.status.trim().toLowerCase() : 'pending';
      if (status === 'rejected') {
        this.logger.log(`webhook ${slug}: review.created ${externalId || '(no id)'} rejected upstream — not ingested (no rejected state on Review)`);
        return recordSkip('BRIDGE_REVIEW_REJECTED', 'REVIEW_REJECTED');
      }
      const sku =
        typeof p.product_sku === 'string' ? p.product_sku.trim()
        : typeof p.sku === 'string' ? p.sku.trim() : '';
      const hit = await this.resolveBridgeSku(store.id, sku);
      if (!hit.productId) {
        this.logger.warn(`webhook ${slug}: review.created for store ${store.id} — SKU "${sku}" matched no local product, recorded only`);
        return recordSkip('BRIDGE_REVIEW_PRODUCT_UNMATCHED', 'REVIEW_PRODUCT_UNMATCHED');
      }
      const customerName =
        typeof p.author_name === 'string' && p.author_name.trim()
          ? p.author_name.trim().slice(0, 100)
          : 'Verified Buyer';
      const title = typeof p.title === 'string' ? p.title.trim() : '';
      const body = typeof p.body === 'string' ? p.body.trim() : typeof p.text === 'string' ? p.text.trim() : '';
      const text = [title, body].filter(Boolean).join('\n').slice(0, 2000) || null;
      const ratingRaw = Math.round(Number(p.rating));
      const rating = Number.isFinite(ratingRaw) && ratingRaw >= 1 && ratingRaw <= 5 ? ratingRaw : null;
      const rawMobile =
        typeof p.mobile === 'string' ? p.mobile.trim()
        : typeof p.phone === 'string' ? p.phone.trim() : '';
      const mobile = rawMobile ? normalizePhone(rawMobile) : null;
      const existing = await (this.prisma as any).review
        ?.findFirst({
          where: { productId: hit.productId, customerName, text, rating },
          select: { id: true },
        })
        .catch(() => null);
      if (existing) {
        this.logger.log(`webhook ${slug}: review.created ${externalId || '(no id)'} already ingested — duplicate skipped`);
        return { received: true, duplicate: true };
      }
      await (this.prisma as any).review.create({
        data: {
          productId: hit.productId,
          customerName,
          rating,
          text,
          mobile: mobile || null,
          approved: status === 'approved',
        },
      });
      return { received: true, duplicate: false };
    } catch (err) {
      this.logger.warn(
        `webhook ${slug}: review.created ingest failed for store ${store.id} (recorded, acked): ${err instanceof Error ? err.message : String(err)}`,
      );
      return recordSkip('BRIDGE_REVIEW_INGEST_FAILED', 'REVIEW_INGEST_FAILED');
    }
  }

  /**
   * D8 — product-update webhook → product sync (Phase-9 follow-up, not
   * a launch blocker; until this lands, remote edits are picked up only
   * on the next sync's drift check — that remains the fallback for
   * unlinked products and for any delivery this branch skips).
   *
   * SOURCE OF TRUTH (Boss, absolute): EcoMate is the source of truth.
   * This path NEVER writes EcoMate data from the inbound payload — it
   * only re-runs the existing outbound product sync for the EcoMate
   * product linked to the remote id (StoreProductMapping). The sync's
   * own ownership/drift read (BR-02/BR-03) decides what, if anything,
   * is pushed: an EcoMate-changed field pushes, a remote-drifted field
   * is reported and preserved, never adopted. The raw payload is used
   * for exactly one thing — the remote id — and is never persisted as
   * product data.
   *
   * Unlinked remote product (never pushed/imported) → visible skip
   * (`PRODUCT_NOT_LINKED`), ack 200, no job: there is no EcoMate
   * product to sync, and this path must never invent one (no import).
   */
  private async handleProductWebhook(
    slug: ProviderSlug,
    store: any,
    topic: string,
    payload: unknown,
    deliveryKey: string,
  ): Promise<{ received: boolean; duplicate: boolean; skipped?: boolean; skipReason?: string }> {
    // Entitlement gate (mirror of the order path): a tenant whose plan
    // no longer includes product sync, or a read-only/suspended
    // workspace, gets a 200 with no sync — the delivery row above is
    // the audit.
    if (
      this.entitlements &&
      (!this.entitlements.canUse(entitlementForProviderSlug(slug)?.featureKey ?? 'admin_stores') || this.entitlements.isReadOnly())
    ) {
      this.logger.warn(
        `webhook ${slug}: product topic acknowledged without sync for store ${store.id} (plan lacks this provider or workspace read-only/suspended)`,
      );
      return { received: true, duplicate: false };
    }

    // Store's own auto-sync switch + products scope (G-08/G-09 for the
    // product side). A skip is VISIBLE: an IGNORED row + a log line.
    const productSkip = productSyncSkipReason(store as any);
    if (productSkip) {
      this.logger.warn(
        `webhook ${slug}: product topic acknowledged without sync for store ${store.id} (${productSkip})`,
      );
      await recordWebhookSkip(this.prisma, {
        tenantId: (store as any).tenantId ?? null,
        storeId: store.id,
        deliveryKey,
        topic: topic || null,
        reason: productSkip,
      });
      return { received: true, duplicate: false, skipped: true, skipReason: productSkip };
    }

    const remoteId = extractRemoteProductId(payload);
    if (!remoteId) {
      this.logger.warn(
        `webhook ${slug}: product topic ${topic} for store ${store.id} carries no product id — no sync job`,
      );
      return { received: true, duplicate: false, skipped: true, skipReason: 'PRODUCT_ID_MISSING' };
    }

    // Defensive delegate access (same pattern as the failure recorder):
    // a generated client without the mapping delegate degrades to
    // "unlinked" instead of throwing the intake.
    const dzProd = this.drizzle();
    const mapping = dzProd
      ? await dzProd.repository
          .productMappingProductId(dzProd.tenantId, store.id, remoteId)
          .then((productId) => (productId ? { productId } : null))
          .catch(() => null)
      : await (this.prisma as any).storeProductMapping
          ?.findUnique({
            where: { storeId_externalId: { storeId: store.id, externalId: remoteId } },
            select: { productId: true },
          })
          .catch(() => null);
    if (!mapping?.productId) {
      this.logger.log(
        `webhook ${slug}: product topic ${topic} for store ${store.id} — remote product ${remoteId} is not linked to EcoMate, no sync job (picked up by the next sync's drift check if linked later)`,
      );
      return { received: true, duplicate: false, skipped: true, skipReason: 'PRODUCT_NOT_LINKED' };
    }
    const productId = mapping.productId as string;

    const run = await this.runs.begin({
      scope: 'PRODUCT' as any,
      triggerType: 'WEBHOOK',
      storeId: store.id,
    });
    const runId = (run as any).id as string;
    let enqueued: unknown;
    try {
      // Job name 'webhook-product' flows through the processor's
      // per-product branch (syncProduct) exactly like the manual
      // per-product trigger — the same ownership-checked sync path,
      // no new sync engine. BullMQ jobId = delivery-scoped so a
      // double-insert race still executes once. Priority 5, like live
      // webhook order ingest.
      enqueued = await this.queues.enqueueOrThrow(
        'store-product-sync',
        'webhook-product',
        { runId, storeId: store.id, productId, deliveryKey, topic, provider: slug },
        `webhook:${deliveryKey}`,
        { priority: WEBHOOK_PRIORITY.webhook },
      );
    } catch (err) {
      this.logger.error(`webhook ${slug}: product sync enqueue failed for store ${store.id}: ${err}`);
      await this.failures?.recordFailureSafe({
        storeId: store.id,
        deliveryKey,
        topic: topic || null,
        reason: 'ENQUEUE_FAILED',
        payload: sanitizeFailurePayload(payload),
      });
      await this.finishBestEffort(runId, { created: 0, updated: 0, failed: 1 });
      throw new ServiceUnavailableException('Webhook ingest temporarily unavailable');
    }
    if (enqueued === null) {
      // Entitlement skip at the queue layer (second layer — the check
      // above already gated): ack 200, finish the begun run as skipped
      // so it never strands RUNNING.
      await this.finishBestEffort(runId, { created: 0, updated: 0, skipped: 1, failed: 0 });
      return { received: true, duplicate: false };
    }
    return { received: true, duplicate: false };
  }

  /**
   * Best-effort run finish for the failure paths above — a finish
   * failure must never mask the intake outcome (503/ack).
   */
  private async finishBestEffort(
    runId: string,
    counts: { created: number; updated: number; skipped?: number; failed: number },
  ): Promise<void> {
    try {
      await this.runs.finish(runId, counts);
    } catch {
      // The run row may already be finished or the DB briefly
      // unavailable — log nothing new; the caller already logged.
    }
  }

  /** Content hash helper (diagnostics only — never an event identity). */
  static contentHash(rawBody: Buffer): string {
    return createHash('sha256').update(rawBody).digest('hex');
  }
}
