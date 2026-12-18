/**
 * Stores service — central-commerce §8.10 + §10 (P1 foundation).
 *
 * Owns: connect / reconnect / disconnect with duplicate protection,
 * write-only credential rotation (AES-256-GCM, masked reads — the
 * `MarketingConnection` pattern), NATIVE provisioning plus the throwing
 * guard (BR-20), and the health probe that populates the §12 state
 * vocabulary. Reads never return secrets (allowlist sanitize).
 *
 * Disconnect never deletes: identity, credential rows, mappings, history
 * and ownership state are retained; status flips to DISCONNECTED and the
 * store's queues stop (queues land in P4+).
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  StoresDrizzleRepository,
  storesDrizzleRead,
} from './stores-drizzle.repository';
import {
  StoresWritesDrizzleRepository,
  storesDrizzleWrite,
} from './stores-writes-drizzle.repository';
import {
  StoresCredentialsDrizzleRepository,
  storesDrizzleCredentials,
} from './stores-credentials-drizzle.repository';
import { randomBytes, randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { EncryptionService } from '../common/utils/encryption';
import { startOfDhakaDay } from '../common/utils/dhaka-time';
import { getTenantContext, runWithTenant } from '../tenancy/tenant-context';
import { TenantLimitsService } from '../entitlements/tenant-limits.service';
import { TenantEntitlementsService } from '../tenancy/tenant-entitlements.service';
import { entitlementForStoreKind } from '@ecomate/shared-types';
import { ExternalStoreResolver } from '../external-stores/external-store-resolver.service';
import {
  PlatformBindingClient,
  StoreAlreadyBoundError,
} from '../external-stores/platform-binding.client';
import { identityFingerprint, normaliseDomain } from './store-identity';
import { NATIVE_STORE_KIND, ProviderRegistryService } from './providers/provider-registry.service';
import type {
  EnsureWebhooksOptions,
  StoreWithSecrets,
  TestConnectionResult,
  WebhookRegistrationResult,
} from './providers/provider.contract';
import { resolveWebhookCallbackBase } from './webhooks/webhook-callback-base';
import { SyncRunService } from './sync/sync-run.service';
import { BridgeConfigPushService } from './bridge-config-push.service';
import { dedupedIssueCountsByStore } from './sync/issue-message';
import {
  ProviderError,
  ProviderErrorCategory,
} from '../marketing/ad-provider.adapter';
import {
  isInstallTimestampFresh,
  verifyShopifyInstallHmac,
} from './providers/webhook-crypto';
import {
  CreateStoreDto,
  RotateStoreCredentialsDto,
  TestConnectionDto,
  UpdateStoreDto,
} from './dto/stores.dto';

function sanitizeStore(store: any) {
  const { ...rest } = store ?? {};
  delete (rest as any).credentials;
  delete (rest as any).credentialsEnc;
  return rest;
}

/** Sync-issue codes for the webhook lifecycle (G-01/G-05/G-06). */
export const WEBHOOK_ENSURE_FAILED_CODE = 'WEBHOOK_ENSURE_FAILED';
export const WEBHOOK_HEALED_CODE = 'WEBHOOK_HEALED';
/**
 * Settings-JSON key carrying the last webhook-ensure outcome — surfaced by
 * detail() with no schema change. The value is a WebhookEnsureOutcome
 * (topics + counts + error, never secrets).
 */
export const WEBHOOK_ENSURE_SETTINGS_KEY = 'webhookEnsure';

/** Outcome of one webhook-ensure attempt (persisted + returned inline). */
export interface WebhookEnsureOutcome {
  status: 'ok' | 'failed';
  topics: string[];
  created: string[];
  recreated: string[];
  deleted: number;
  error?: string;
  at: string;
}

/** Backfill probe bounds: never hammer a provider from a list read. */
export const PENDING_PROBE_COOLDOWN_MS = 10 * 60 * 1000;
/** A CONNECTED store whose connection was last checked longer ago than
 * this is stale: the hourly webhook sweep never records a health check,
 * so without a re-probe "Checked <days ago>" sat next to a live store. */
export const CONNECTED_CHECK_STALE_MS = 60 * 60 * 1000;
export const PENDING_PROBE_MAX_PER_CALL = 3;
export const PENDING_PROBE_TIMEOUT_MS = 8000;

@Injectable()
export class StoresService implements OnModuleInit {
  private readonly logger = new Logger(StoresService.name);
  /** storeId -> last backfill-probe attempt (in-process throttle). */
  private readonly pendingProbeAttempts = new Map<string, number>();

  constructor(
    private prisma: PrismaService,
    private encryption: EncryptionService,
    private registry: ProviderRegistryService,
    // SaaS §3.4/§5.2 — trailing @Optional so unit specs constructing the
    // service manually (3 args) keep working; production always wires
    // them via StoresModule (ExternalStoresModule + EntitlementsModule).
    // Without them the connect flow degrades to the upstream local-only
    // behaviour (specs) — in production they are always present.
    @Optional() private readonly resolver?: ExternalStoreResolver,
    @Optional() private readonly bindingClient?: PlatformBindingClient,
    @Optional() private readonly limits?: TenantLimitsService,
    // Webhook lifecycle (G-01): issue rows for failed ensures. Trailing
    // @Optional like the rest — specs constructing the service manually
    // (3 args) keep working; without it, failures are log-only.
    @Optional() private readonly syncRuns?: SyncRunService,
    @Optional() private readonly entitlements?: TenantEntitlementsService,
    // Bridge extensions §1/§2: config push on a successful custom-store
    // probe. Circular pair (the push service reads secrets through this
    // service) — forwardRef both sides; trailing @Optional so manual
    // unit constructions keep working.
    @Optional()
    @Inject(forwardRef(() => BridgeConfigPushService))
    private readonly bridgeConfigPush?: BridgeConfigPushService,
    // Drizzle read path (packet13f, 'stores.reads'). @Optional,
    // appended last; pure-read cluster only (syncStates/
    // storeProducts/orderSyncRows/health). list/detail (lazy
    // NATIVE ensure + probes) and every write stay Prisma.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
      ? new StoresDrizzleRepository(database)
      : undefined;
    this.drizzleWrites = database
      ? new StoresWritesDrizzleRepository(database)
      : undefined;
    this.drizzleCredentials = database
      ? new StoresCredentialsDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleReads?: StoresDrizzleRepository;
  private readonly drizzleWrites?: StoresWritesDrizzleRepository;
  private readonly drizzleCredentials?: StoresCredentialsDrizzleRepository;

  private drizzleRead() {
    return storesDrizzleRead(this.flags, this.drizzleReads);
  }

  /** Packet19a write selection ('stores.writes', flag OFF):
   * safe store/health writes only — credential rows, sync
   * exactly-once and stock/money stay Prisma (see
   * stores-writes-drizzle.repository.ts header). */
  private drizzleWrite() {
    return storesDrizzleWrite(this.flags, this.drizzleWrites);
  }

  /** Packet31-D credential selection ('stores.credentials', flag
   *  OFF): encrypted-blob load/insert/count only, secret-strict
   *  (see stores-credentials-drizzle.repository.ts header). */
  private drizzleCredential() {
    return storesDrizzleCredentials(this.flags, this.drizzleCredentials);
  }

  /** requireStore for pure-read methods: existence only on the
   * Drizzle path (id select, no settings/secrets), full Prisma
   * row otherwise. Same 404 either way. */
  private async requireStoreForRead(id: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const exists = await drizzle.repository.storeExists(drizzle.tenantId, id);
      if (!exists) throw new NotFoundException('Store not found');
      return { id };
    }
    return this.requireStore(id);
  }

  /**
   * Wire the Shopify rotated-token credential writer (roadmap
   * 2026-12-05): the provider's refresh_token grant produces a rotated
   * pair; without a writer it existed only in the provider's in-memory
   * cache, so a restart fell back to the already-superseded refresh
   * token in the last stored row. The writer merges the pair into the
   * store's latest credential payload as a NEW append-only
   * StoreCredential row (AES-256-GCM at rest — the MarketingConnection
   * pattern), and `loadSecrets` decrypts newest-first, so the next
   * process refreshes from the rotated pair.
   */
  onModuleInit(): void {
    try {
      const shopify = this.registry.providerBySlug('shopify') as unknown as {
        setCredentialWriter?: (
          writer: (
            store: { id: string },
            rotated: {
              oauthAccessToken: string;
              oauthRefreshToken?: string;
              oauthAccessTokenExpiresAt: string;
            },
          ) => Promise<void>,
        ) => void;
      };
      shopify.setCredentialWriter?.((store, rotated) =>
        this.persistRotatedShopifyTokens(store.id, rotated),
      );
    } catch (err) {
      // Wiring must never break boot — the provider simply stays
      // in-memory-only (pre-roadmap behaviour) and the failure is loud.
      this.logger.error(
        `Shopify credential writer could not be wired: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * Persist a rotated Shopify OAuth pair (the credential writer the
   * provider calls). Merge-then-append: the latest payload keeps every
   * other key (shop, clientId, clientSecret, webhookSecret) and the
   * rotated token fields overwrite theirs; a NEW row is written
   * (append-only history — never update in place). Shopify-only by
   * construction (the writer is only wired on the shopify provider).
   */
  async persistRotatedShopifyTokens(
    storeId: string,
    rotated: {
      oauthAccessToken: string;
      oauthRefreshToken?: string;
      oauthAccessTokenExpiresAt: string;
    },
  ): Promise<void> {
    const store = await this.requireStore(storeId);
    if (store.kind !== 'SHOPIFY') return;
    const current = (await this.loadSecrets(storeId)) ?? {};
    await this.storeCredentialRow(storeId, {
      ...current,
      oauthAccessToken: rotated.oauthAccessToken,
      ...(rotated.oauthRefreshToken
        ? { oauthRefreshToken: rotated.oauthRefreshToken }
        : {}),
      oauthAccessTokenExpiresAt: rotated.oauthAccessTokenExpiresAt,
    });
  }

  // ── Reads (never secrets) ──────────────────────────────────────────

  async list() {
    let stores = await this.prisma.store.findMany({
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { credentials: true, healthChecks: true } } },
    });
    // SaaS §8.2.7: lazy NATIVE ensure — a tenant with no NATIVE row gets
    // one on first list (the row is the native website's identity; every
    // tenant has exactly one). Idempotent; a concurrent list racing the
    // create is absorbed by ensureNativeStore's P2002 guard.
    if (!stores.some((s) => (s as any).kind === NATIVE_STORE_KIND)) {
      await this.ensureNativeStore();
      stores = await this.prisma.store.findMany({
        orderBy: { createdAt: 'desc' },
        include: { _count: { select: { credentials: true, healthChecks: true } } },
      });
    }
    // Backfill: existing PENDING stores with credentials were never
    // probed unless they arrived via OAuth (post-OAuth probe) or a manual
    // test — they sat PENDING/DISCONNECTED with a stale checked-at
    // forever. Probe a bounded, throttled subset, then re-read so the
    // response carries the truthful post-probe status/healthState.
    const probedPending = await this.probePendingStores(stores as any[]);
    const probedStale = await this.probeStaleConnectedStores(stores as any[]);
    if (probedPending || probedStale) {
      stores = await this.prisma.store.findMany({
        orderBy: { createdAt: 'desc' },
        include: { _count: { select: { credentials: true, healthChecks: true } } },
      });
    }
    return this.withAggregates(stores.map(sanitizeStore));
  }

  async detail(id: string) {
    let store = await this.requireStore(id);
    if ((store as any).kind !== NATIVE_STORE_KIND
      && ((store as any).status === 'PENDING' || (store as any).status === 'CONNECTED')) {
      const credDrizzle = this.drizzleCredential();
      const credCount = credDrizzle
        ? await credDrizzle.repository
            .credentialCount(credDrizzle.tenantId, id)
            .catch(() => 0)
        : await this.prisma.storeCredential
            ?.count?.({ where: { storeId: id } })
            .catch(() => 0);
      if (credCount > 0) {
        const row = { ...store, _count: { credentials: credCount } };
        const probed = (store as any).status === 'PENDING'
          ? await this.probePendingStores([row])
          : await this.probeStaleConnectedStores([row]);
        if (probed) store = await this.requireStore(id);
      }
    }
    const [withAgg] = await this.withAggregates([sanitizeStore(store)]);
    return withAgg;
  }

  /**
   * Probe PENDING stores that already hold credentials (bounded +
   * throttled; safe to call from list/detail reads and the hourly
   * scheduler). A store is skipped when it was checked/attempted within
   * the cooldown, so a failing store is re-probed at most once per
   * cooldown per process and a fresh health row is never churned.
   * Each probe is time-boxed for the caller: on timeout the probe keeps
   * running in the background and records its health row when it lands,
   * so a hung provider cannot block the list request unbounded.
   * Returns true when at least one probe was attempted.
   */
  async probePendingStores(stores: any[]): Promise<boolean> {
    return this.probeStores(stores, 'PENDING', PENDING_PROBE_COOLDOWN_MS);
  }

  /** Re-probe CONNECTED stores whose last connection check is stale
   * (bounded + throttled like the PENDING backfill). A fresh check
   * updates lastHealthCheckAt/healthState; status stays CONNECTED
   * unless the probe itself proves otherwise via healthState. */
  async probeStaleConnectedStores(stores: any[]): Promise<boolean> {
    return this.probeStores(stores, 'CONNECTED', CONNECTED_CHECK_STALE_MS);
  }

  private async probeStores(stores: any[], status: string, staleMs: number): Promise<boolean> {
    const now = Date.now();
    const candidates = (stores ?? [])
      .filter((s) => s?.status === status && s?.kind !== NATIVE_STORE_KIND)
      .filter((s) => (s?._count?.credentials ?? 0) > 0)
      .filter((s) => {
        const lastAttempt = this.pendingProbeAttempts.get(s.id) ?? 0;
        const lastCheck = s.lastHealthCheckAt ? new Date(s.lastHealthCheckAt).getTime() : 0;
        return now - lastCheck >= staleMs
          && now - lastAttempt >= PENDING_PROBE_COOLDOWN_MS;
      })
      .slice(0, PENDING_PROBE_MAX_PER_CALL);
    if (!candidates.length) return false;
    await Promise.all(candidates.map((s) => this.probePendingStore(s.id)));
    return true;
  }

  private async probePendingStore(storeId: string): Promise<void> {
    this.pendingProbeAttempts.set(storeId, Date.now());
    const probe = (async () => {
      try {
        await this.testConnection(storeId);
      } catch (err) {
        // testConnection records a health row for a completed probe but
        // throws BEFORE recording for adapter-refused connections — a
        // failed backfill probe must still leave a fresh, truthful row
        // (status stays PENDING; healthState becomes ERROR).
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`pending-store probe failed for ${storeId} (stays PENDING): ${message}`);
        try {
          const fresh = await this.prisma.store.findUnique({ where: { id: storeId } });
          const lastCheck = (fresh as any)?.lastHealthCheckAt
            ? new Date((fresh as any).lastHealthCheckAt).getTime() : 0;
          if (Date.now() - lastCheck >= PENDING_PROBE_COOLDOWN_MS) {
            await this.recordHealthCheck(storeId, {
              state: 'ERROR', reason: 'probe_failed',
              reachable: false, authenticated: false, permissionsOk: false,
              detail: { error: message.slice(0, 500) },
            });
          }
        } catch (recordErr) {
          this.logger.warn(`pending-store probe health row failed for ${storeId}: ${recordErr instanceof Error ? recordErr.message : String(recordErr)}`);
        }
      }
    })();
    await Promise.race([
      probe,
      new Promise((resolve) => setTimeout(resolve, PENDING_PROBE_TIMEOUT_MS).unref?.()),
    ]);
  }

  /** Website-list aggregates: orders today, linked products, last-14 run health dots.
   * Packet15: the 5 aggregate reads dual-path under 'stores.reads'
   * (pure reads; the list/detail store rows, lazy NATIVE ensure
   * and probes around them stay Prisma). */
  private async withAggregates(stores: any[]) {
    if (!stores.length) return stores;
    const ids = stores.map((s) => s.id);
    const start = startOfDhakaDay();
    const drizzle = this.drizzleRead();
    const [orders, assignments, mappings, runs, issues] = drizzle
      ? await drizzle.repository
          .storeListAggregates(drizzle.tenantId, ids, start)
          .then((a) => [a.orders, a.assignments, a.mappings, a.runs, a.issues] as const)
      : await Promise.all([
      (this.prisma.order?.groupBy?.bind(this.prisma.order) ?? (async () => []))({ by: ['storeId'], where: { storeId: { in: ids }, createdAt: { gte: start } }, _count: true }),
      this.prisma.productStoreAssignment?.findMany ? this.prisma.productStoreAssignment.findMany({ where: { storeId: { in: ids }, available: true }, select: { storeId: true, productId: true }, take: 10000 }) : (async () => [])(),
      // Products-tab universe is assigned-available ∪ mapped; count must match it.
      this.prisma.storeProductMapping?.findMany
        ? this.prisma.storeProductMapping.findMany({ where: { storeId: { in: ids } }, select: { storeId: true, productId: true }, take: 10000 })
        : (async () => [])(),
      (this.prisma.syncRun?.findMany?.bind(this.prisma.syncRun) ?? (async () => []))({ where: { storeId: { in: ids } }, orderBy: { startedAt: 'desc' },
        select: { storeId: true, status: true, startedAt: true, finishedAt: true }, take: ids.length * 14 }),
      // Deduped identity (issue-message), NOT a raw row count: the
      // issues list collapses duplicates, so aggregates must too or
      // the banner/store counts disagree with the Issues badge.
      this.prisma.storeSyncIssue?.findMany
        ? this.prisma.storeSyncIssue.findMany({ where: { storeId: { in: ids }, status: 'OPEN' },
            // Same window (and same order) as GET /sync/issues + the overview
            // count — the badge these aggregates must agree with.
            orderBy: { lastSeenAt: 'desc' },
            select: { storeId: true, code: true, message: true, productId: true, field: true, status: true }, take: 500 })
        : (async () => [])(),
    ]);
    const oMap = new Map(orders.map((o: any) => [o.storeId, o._count]));
    const productSets = new Map<string, Set<string>>();
    for (const a of [...(assignments as any[]), ...(mappings as any[])]) {
      if (!productSets.has(a.storeId)) productSets.set(a.storeId, new Set());
      productSets.get(a.storeId)!.add(a.productId);
    }
    const pMap = new Map([...productSets].map(([k, v]) => [k, v.size]));
    const issueMap = dedupedIssueCountsByStore(issues as any[]);
    const lastRun = new Map<string, any>();
    for (const r of runs as any[]) if (!lastRun.has(r.storeId)) lastRun.set(r.storeId, r.finishedAt ?? r.startedAt);
    const dots = new Map<string, string[]>();
    for (const r of runs as any[]) {
      const arr = dots.get(r.storeId) ?? [];
      if (arr.length < 14) arr.push(r.status);
      dots.set(r.storeId, arr);
    }
    return stores.map((s) => {
      const lastSyncAt = [s.lastSyncAt, lastRun.get(s.id)].filter(Boolean)
        .sort((a: any, b: any) => new Date(b).getTime() - new Date(a).getTime())[0] ?? null;
      const staleCutoff = Date.now() - 24 * 60 * 60 * 1000;
      const staleSync = s.status === 'CONNECTED' && s.autoSyncEnabled !== false
        && (lastSyncAt ? new Date(lastSyncAt).getTime() < staleCutoff
          : !!s.createdAt && new Date(s.createdAt).getTime() < staleCutoff);
      return { ...s,
        ordersToday: oMap.get(s.id) ?? 0,
        productsCount: pMap.get(s.id) ?? 0,
        healthDots: (dots.get(s.id) ?? []).slice().reverse(),
        openIssues: issueMap.get(s.id) ?? 0,
        // Never HEALTHY while open issues exist or sync is stale.
        healthState: ((issueMap.get(s.id) ?? 0) > 0 || staleSync) && s.healthState === 'HEALTHY' ? 'ATTENTION_REQUIRED' : s.healthState,
        lastSyncAt,
      };
    });
  }

  /**
   * Per-product sync state for every product on this store (assigned
   * available ∪ mapped — the Products tab universe). Latest sync item
   * wins: FAILED/DEAD → failed (with reason), PENDING → pending,
   * otherwise mapped → synced, unmapped → pending.
   */
  private async productSyncStates(id: string) {
    const drizzle = this.drizzleRead();
    const { assignments, mappings, items } = drizzle
      ? await drizzle.repository.productSyncStateInputs(drizzle.tenantId, id)
      : await (async () => {
          const [assignments, mappings, items] = await Promise.all([
            this.prisma.productStoreAssignment.findMany({ where: { storeId: id, available: true }, select: { productId: true } }),
            this.prisma.storeProductMapping.findMany({ where: { storeId: id }, select: { productId: true } }),
            this.prisma.syncRunItem.findMany({ where: { storeId: id, productId: { not: null } },
              orderBy: { createdAt: 'desc' }, select: { productId: true, status: true, reason: true }, take: 5000 }),
          ]);
          return { assignments, mappings, items };
        })();
    const assigned = new Set(assignments.map((a: any) => a.productId));
    const mapped = new Set(mappings.map((m: any) => m.productId));
    const latest = new Map<string, any>();
    for (const it of items as any[]) if (!latest.has(it.productId)) latest.set(it.productId, it);
    const states = new Map<string, { state: 'synced' | 'failed' | 'pending'; reason?: string }>();
    for (const pid of new Set([...assigned, ...mapped])) {
      const it = latest.get(pid);
      const state = it?.status === 'FAILED' || it?.status === 'DEAD' ? 'failed'
        : it?.status === 'PENDING' ? 'pending'
        : mapped.has(pid) ? 'synced' : 'pending';
      states.set(pid, { state, ...(state === 'failed' && it?.reason ? { reason: it.reason } : {}) });
    }
    return { states, assigned, mapped };
  }

  /** OPEN webhook failures that are order deliveries not yet ingested.
   *  A failure whose external order already reached EcoMate (reconcile /
   *  later delivery) is not a failed delivery anymore, and repeated
   *  failures for the same order/topic/reason collapse to one row with
   *  summed occurrences — counts and rows must tell the same story. */
  private async openOrderFailures(id: string) {
    const drizzle = this.drizzleRead();
    const rows = drizzle
      ? await drizzle.repository.openWebhookFailures(drizzle.tenantId, id)
      : await this.prisma.storeWebhookFailure.findMany({
          where: { storeId: id, status: 'OPEN' },
          orderBy: { lastSeenAt: 'desc' },
        });
    const orderRows = (rows as any[]).filter((r) => {
      const topic = String(r.topic ?? '').trim().toLowerCase();
      const externalOrderId = (r.payload as any)?.externalOrderId;
      return topic === 'orders' || topic.startsWith('orders/') || topic.startsWith('order.')
        || (typeof externalOrderId === 'string' && !!externalOrderId);
    });
    const externalIds = [...new Set(orderRows.map((r) => (r.payload as any)?.externalOrderId)
      .filter((x) => typeof x === 'string' && !!x))];
    let ingested = new Set<string>();
    if (externalIds.length && drizzle) {
      ingested = new Set(
        await drizzle.repository.ingestedExternalOrderIds(
          drizzle.tenantId, id, externalIds,
        ),
      );
    } else if (externalIds.length && this.prisma.storeOrderMapping?.findMany) {
      const mappings = await this.prisma.storeOrderMapping.findMany({
        where: { storeId: id, externalOrderId: { in: externalIds } },
        select: { externalOrderId: true },
      }).catch(() => []);
      ingested = new Set((mappings as any[]).map((m) => String(m.externalOrderId)));
    }
    const seen = new Map<string, any>();
    for (const r of orderRows) {
      const externalOrderId = (r.payload as any)?.externalOrderId;
      if (typeof externalOrderId === 'string' && ingested.has(externalOrderId)) continue;
      const key = [externalOrderId ?? '', r.topic ?? '', r.reason ?? ''].join('|');
      const prev = seen.get(key);
      if (!prev) seen.set(key, r);
      else seen.set(key, { ...prev, occurrences: (prev.occurrences ?? 1) + (r.occurrences ?? 1) });
    }
    return [...seen.values()];
  }

  /** Real per-product sync state + chip counts for Products/Orders tabs. */
  async syncStates(id: string) {
    await this.requireStoreForRead(id);
    const drizzle = this.drizzleRead();
    const countsPromise = drizzle
      ? drizzle.repository.syncStateCounts(drizzle.tenantId, id)
      : null;
    const [{ states }, orderTotal, failures, orderPending] = await Promise.all([
      this.productSyncStates(id),
      countsPromise
        ? countsPromise.then((c) => c.orderTotal)
        : this.prisma.order.count({ where: { storeId: id, externalOrderId: { not: null }, trashedAt: null } }),
      this.openOrderFailures(id),
      countsPromise
        ? countsPromise.then((c) => c.orderPending)
        : this.prisma.syncAttempt.count({ where: { storeId: id, objectType: 'ORDER' as any, status: 'PENDING' } }),
    ]);
    const counts = { synced: 0, failed: 0, pending: 0 };
    for (const s of states.values()) counts[s.state]++;
    return { states: Object.fromEntries(states), counts,
      orderCounts: { synced: orderTotal, failed: failures.length, pending: orderPending } };
  }

  /**
   * Products tab query — server-side sync-state filter, search, sort and
   * pagination over the products-on-this-store universe, so chip counts
   * and page totals always agree with the rows shown. Counts are over
   * the search-filtered universe; `meta.total` is the chip-filtered row
   * count.
   */
  async storeProducts(id: string, query: {
    syncState?: string; search?: string; page?: string; perPage?: string; sort?: string;
  } = {}) {
    await this.requireStoreForRead(id);
    const { states, assigned, mapped } = await this.productSyncStates(id);
    const search = (query.search ?? '').trim();
    const drizzle = this.drizzleRead();
    const products = states.size
      ? drizzle
        ? await drizzle.repository.storeTabProducts(
            drizzle.tenantId, [...states.keys()], search,
          )
        : await this.prisma.product.findMany({
          where: {
            id: { in: [...states.keys()] },
            ...(search ? { OR: [
              { name: { contains: search, mode: 'insensitive' as const } },
              { sku: { contains: search, mode: 'insensitive' as const } },
            ] } : {}),
          },
            select: { id: true, name: true, sku: true, status: true, isActive: true, basePrice: true, salePrice: true },
          })
      : [];
    const counts = { synced: 0, failed: 0, pending: 0 };
    const rows = (products as any[]).map((p) => {
      const st = states.get(p.id) ?? { state: 'pending' as const };
      counts[st.state]++;
      return { ...p, syncState: st.state, ...(st.reason ? { reason: st.reason } : {}),
        assigned: assigned.has(p.id), mapped: mapped.has(p.id) };
    });
    const chip = ['synced', 'failed', 'pending'].includes(query.syncState ?? '')
      ? query.syncState : 'all';
    const filtered = chip === 'all' ? rows : rows.filter((r) => r.syncState === chip);
    filtered.sort((a, b) => query.sort === 'sku'
      ? String(a.sku ?? '').localeCompare(String(b.sku ?? ''))
      : a.name.localeCompare(b.name));
    const perPage = Math.min(50, Math.max(1, Math.floor(Number(query.perPage) || 10)));
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / perPage));
    const page = Math.min(totalPages, Math.max(1, Math.floor(Number(query.page) || 1)));
    return {
      data: filtered.slice((page - 1) * perPage, page * perPage),
      counts,
      meta: { page, perPage, total, totalPages },
    };
  }

  /**
   * Orders tab Failed/Pending chips — the real rows behind the counts:
   * failed = OPEN order-delivery webhook failures (reason + replay when
   * the failure is replayable), pending = PENDING order sync attempts
   * (reason + attempt retry). Server-paginated; search matches external
   * order id / topic / reason (failed) or object key / error (pending).
   */
  async orderSyncRows(id: string, query: {
    state?: string; search?: string; page?: string; perPage?: string;
  } = {}) {
    await this.requireStoreForRead(id);
    const state = query.state === 'pending' ? 'pending' : 'failed';
    const search = (query.search ?? '').trim().toLowerCase();
    let rows: any[];
    if (state === 'failed') {
      rows = (await this.openOrderFailures(id)).map((r) => {
        const externalOrderId = (r.payload as any)?.externalOrderId;
        return {
          id: r.id, kind: 'failed' as const,
          externalOrderId: typeof externalOrderId === 'string' ? externalOrderId : null,
          topic: r.topic ?? null, reason: r.reason,
          occurrences: r.occurrences ?? 1,
          firstSeenAt: r.firstSeenAt, lastSeenAt: r.lastSeenAt,
          retryable: ['ENQUEUE_FAILED', 'INGEST_FAILED'].includes(r.reason)
            && typeof externalOrderId === 'string' && !!externalOrderId,
        };
      });
      if (search) rows = rows.filter((r) =>
        [r.externalOrderId, r.topic, r.reason].some((v) => String(v ?? '').toLowerCase().includes(search)));
    } else {
      const drizzle = this.drizzleRead();
      const attempts = drizzle
        ? await drizzle.repository.pendingOrderAttempts(drizzle.tenantId, id)
        : await this.prisma.syncAttempt.findMany({
            where: { storeId: id, objectType: 'ORDER' as any, status: 'PENDING' },
            orderBy: { createdAt: 'desc' },
          });
      rows = (attempts as any[]).map((a) => ({
        id: a.id, kind: 'pending' as const,
        externalOrderId: null, topic: null,
        reason: a.errorMessage ?? a.errorCategory ?? 'Waiting to sync',
        objectKey: a.objectKey, attemptNo: a.attemptNo,
        firstSeenAt: a.createdAt, lastSeenAt: a.createdAt,
        nextRetryAt: a.nextRetryAt ?? null, retryable: true,
      }));
      if (search) rows = rows.filter((r) =>
        [r.objectKey, r.reason].some((v) => String(v ?? '').toLowerCase().includes(search)));
    }
    const perPage = Math.min(50, Math.max(1, Math.floor(Number(query.perPage) || 10)));
    const total = rows.length;
    const totalPages = Math.max(1, Math.ceil(total / perPage));
    const page = Math.min(totalPages, Math.max(1, Math.floor(Number(query.page) || 1)));
    return { data: rows.slice((page - 1) * perPage, page * perPage),
      meta: { page, perPage, total, totalPages } };
  }

  // ── Connect (P1: §8.10 duplicate protection + 409 reconnect payload) ──

  /**
   * SaaS §3.4 connect flow: local duplicate check (same tenant → the
   * 409 reconnect payload) → per-provider plan limit check (
   * absent limit = unlimited) → pre-generated storeId → platform claim
   * (PENDING, the GLOBAL duplicate guard — RLS cannot see other
   * tenants' rows) → tenant insert → binding ACTIVE + resolver cache
   * warm. On any failure after the claim, the claim is released (a
   * PENDING binding also expires after 10 minutes on the platform).
   * A cross-tenant collision surfaces as a generic 409 with no
   * identifying data (STORE_ALREADY_BOUND).
   */
  async connect(dto: CreateStoreDto, actorId?: string) {
    if (dto.kind === NATIVE_STORE_KIND) {
      throw new BadRequestException('NATIVE is provisioned, never connected (BR-20)');
    }
    const entitlement = entitlementForStoreKind(dto.kind);
    if (!entitlement) {
      throw new BadRequestException(`Unknown store kind: ${dto.kind}`);
    }
    const domainNormalised = normaliseDomain(dto.domain);
    const fingerprint = identityFingerprint({
      kind: dto.kind,
      providerStoreId: dto.providerStoreId,
      domain: domainNormalised,
    });

    const drizzle = this.drizzleWrite();
    const existing: any = drizzle
      ? await drizzle.repository.findStoreIdentityConflict(
          drizzle.tenantId, fingerprint, dto.kind, domainNormalised,
        )
      : await this.prisma.store.findFirst({
          where: {
            OR: [{ identityFingerprint: fingerprint }, { kind: dto.kind as any, domainNormalised }],
          },
        });
    if (existing) {
      // §8.10: reconnect onto the same row — never a duplicate row.
      throw new ConflictException({
        message: 'This store is already registered. Reconnect to the existing store.',
        code: 'STORE_ALREADY_EXISTS',
        storeId: existing.id,
        storeName: existing.name,
        storeStatus: existing.status,
      });
    }

    // Per-provider feature gate first (trial tenants have no provider
    // feature, so the limit service is not consulted), then §5.2 plan
    // limit BEFORE the platform claim. Absent limit = unlimited.
    if (this.entitlements && !this.entitlements.canUse(entitlement.featureKey)) {
      throw new ForbiddenException(
        `Your plan does not include ${dto.kind} stores. Upgrade your plan to connect one.`,
      );
    }
    await this.limits?.assertWithinLimit(entitlement.limitKey);

    const tenantId = getTenantContext()?.tenantId;
    const storeId = randomUUID();
    const provider = dto.kind as 'WOOCOMMERCE' | 'SHOPIFY' | 'CUSTOM';
    let claimed = false;
    if (this.bindingClient && tenantId) {
      try {
        await this.bindingClient.claim({
          storeId,
          tenantId,
          provider,
          providerStoreId: dto.providerStoreId,
          domainNormalised: domainNormalised ?? undefined,
          identityFingerprint: fingerprint,
        });
        claimed = true;
      } catch (err) {
        if (err instanceof StoreAlreadyBoundError) {
          throw new ConflictException({
            message: 'This store is already registered.',
            code: 'STORE_ALREADY_BOUND',
          });
        }
        throw err;
      }
    }

    let store: any;
    try {
      store = drizzle
        ? await drizzle.repository.createStore(drizzle.tenantId, {
            id: storeId,
            kind: dto.kind,
            name: dto.name,
            domainNormalised,
            identityFingerprint: fingerprint,
            providerStoreId: dto.providerStoreId,
          })
        : await this.prisma.store.create({
            data: {
              id: storeId,
              kind: dto.kind as any,
              name: dto.name,
              domainNormalised,
              identityFingerprint: fingerprint,
              providerStoreId: dto.providerStoreId,
              status: 'PENDING',
              healthState: 'DISCONNECTED',
            },
          });
    } catch (err: any) {
      if (claimed) {
        await this.bindingClient?.release(storeId).catch(() => undefined);
      }
      // P2002 race: a concurrent connect for the same identity landed
      // between the check and the insert — answer with the reconnect
      // payload instead of a raw unique error.
      if (err?.code === 'P2002') {
        const raced: any = drizzle
          ? await drizzle.repository.findStoreIdentityConflict(
              drizzle.tenantId, fingerprint, dto.kind, domainNormalised,
            )
          : await this.prisma.store.findFirst({
              where: {
                OR: [{ identityFingerprint: fingerprint }, { kind: dto.kind as any, domainNormalised }],
              },
            });
        if (raced) {
          throw new ConflictException({
            message: 'This store is already registered. Reconnect to the existing store.',
            code: 'STORE_ALREADY_EXISTS',
            storeId: raced.id,
            storeName: raced.name,
            storeStatus: raced.status,
          });
        }
        // D-2: RLS hides a colliding row owned by ANOTHER tenant, so
        // `raced` is null — but the P2002 proves the identity exists
        // somewhere. That is exactly the bound case: answer with the
        // generic bound 409, never the raw Prisma message.
        throw new ConflictException({
          message: 'This store is already registered.',
          code: 'STORE_ALREADY_BOUND',
        });
      }
      throw err;
    }

    if (claimed && this.bindingClient) {
      // Connect success → binding ACTIVE. Best-effort but LOUD on
      // failure: a binding left PENDING expires after 10 minutes and
      // the store's webhooks start 401ing.
      try {
        await this.bindingClient.updateStatus(storeId, 'ACTIVE');
      } catch (err) {
        this.logger.error(
          `binding status update failed for store ${storeId} (binding stays PENDING, expires in 10 min): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      await this.resolver?.cacheBinding(storeId, tenantId as string, {
        provider,
        domain: domainNormalised ?? undefined,
      });
    }

    if (dto.credentials && Object.keys(dto.credentials).length > 0) {
      await this.storeCredentialRow(store.id, dto.credentials, actorId);
      this.clearProviderTokenCache(store.kind as string, store.id);
    }

    // Webhook lifecycle (G-01/G-02): webhooks auto-create on connect, with
    // a server-generated secret for stores that have none. Best-effort —
    // an ensure failure must NEVER fail the connect (logged + issue row +
    // outcome persisted into settings.webhookEnsure, surfaced below).
    const webhookOutcome = await this.ensureStoreWebhooksBestEffort(store.id, {
      ensureSecret: true,
    });

    this.logger.log(`Store connected: ${store.id} (${store.kind})`);
    const settings = {
      ...((store.settings as Record<string, unknown> | null) ?? {}),
      [WEBHOOK_ENSURE_SETTINGS_KEY]: webhookOutcome,
    };
    return sanitizeStore({ ...store, settings });
  }

  // ── Update (name + settings only; no delete-mode field — BR-09) ──────

  async update(id: string, dto: UpdateStoreDto) {
    const store = await this.requireStore(id);
    if (store.kind === NATIVE_STORE_KIND && dto.autoSyncEnabled !== undefined) {
      throw new BadRequestException('NATIVE store has no sync settings (BR-20)');
    }
    // P9 wizard "Sync configuration" (additive): syncScope/initialSyncPolicy
    // merge into the existing settings JSON — never a wholesale replace of
    // unrelated keys (e.g. baseUrl/mediaProbeUrl written by other flows).
    const prevSettings = ((store.settings as Record<string, unknown> | null) ?? {});
    const wantsSyncConfig =
      dto.settings !== undefined ||
      dto.syncScope !== undefined ||
      dto.syncDirection !== undefined ||
      dto.initialSyncPolicy !== undefined;
    const nextSettings: Record<string, unknown> | undefined = wantsSyncConfig
      ? {
          ...prevSettings,
          ...((dto.settings as Record<string, unknown> | undefined) ?? {}),
          ...(dto.syncScope !== undefined
            ? {
                syncScope: {
                  ...((prevSettings.syncScope as Record<string, unknown> | undefined) ?? {}),
                  ...dto.syncScope,
                },
              }
            : {}),
          ...(dto.syncDirection !== undefined
            ? { syncDirection: {
                ...((prevSettings.syncDirection as Record<string, unknown> | undefined) ?? {}),
                ...Object.fromEntries(Object.entries(dto.syncDirection)
                  .filter(([, v]) => v === 'both' || v === 'pull' || v === 'push')),
              } }
            : {}),
          ...(dto.initialSyncPolicy !== undefined
            ? { initialSyncPolicy: dto.initialSyncPolicy }
            : dto.syncScope !== undefined && (prevSettings as Record<string, unknown>).initialSyncPolicy === undefined
              ? { initialSyncPolicy: 'adopt_existing' }
              : {}),
        }
      : undefined;
    const drizzle = this.drizzleWrite();
    const updated = drizzle
      ? await drizzle.repository.updateStore(drizzle.tenantId, id, {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(nextSettings !== undefined ? { settings: nextSettings } : {}),
          ...(dto.autoSyncEnabled !== undefined ? { autoSyncEnabled: dto.autoSyncEnabled } : {}),
          ...(dto.logoUrl !== undefined ? { logoUrl: dto.logoUrl || null } : {}),
        })
      : await this.prisma.store.update({
          where: { id },
          data: {
            ...(dto.name !== undefined ? { name: dto.name } : {}),
            ...(nextSettings !== undefined
              ? { settings: nextSettings as unknown as Prisma.InputJsonValue }
              : {}),
            ...(dto.autoSyncEnabled !== undefined ? { autoSyncEnabled: dto.autoSyncEnabled } : {}),
            ...(dto.logoUrl !== undefined ? { logoUrl: dto.logoUrl || null } : {}),
          },
        });
    return sanitizeStore(updated);
  }

  // ── Credentials: write-only rotation ────────────────────────────────

  async rotateCredentials(id: string, dto: RotateStoreCredentialsDto, actorId?: string) {
    const store = await this.requireStore(id);
    // Rotation is the other half of the manual reconnect dialog: fresh
    // credentials on a retained row. Same entitlement + read-only gate
    // as reconnect, or a downgraded/read-only workspace could re-auth
    // via /credentials while /reconnect refuses. NATIVE/unknown kinds
    // have no provider entitlement; the read-only gate still applies.
    this.assertManualReauthEntitled(store.kind as string, { allowNoEntitlement: true });
    // A rotation that omits `webhookSecret` (the Woo reconnect dialog has
    // no such field) must NOT drop the stored secret — losing it orphans
    // every registered webhook. Carry it forward (or generate one for a
    // Woo store that never had one).
    const { credentials } = await this.preservedCredentials(
      id,
      store.kind as string,
      dto.credentials,
    );
    const row = await this.storeCredentialRow(id, credentials, actorId);
    this.clearProviderTokenCache(store.kind as string, id);
    // Write-only: acknowledge rotation, never echo the payload.
    return { storeId: id, rotatedAt: row.rotatedAt, keyFingerprint: row.keyFingerprint };
  }

  /**
   * Webhook-secret preservation across credential rotations (G-02): an
   * explicitly supplied secret always wins; otherwise the stored secret
   * carries forward; a Woo store with no secret anywhere gets one
   * generated. `secretChanged` is true when the effective secret differs
   * from the previously stored one (reconnect force-recreates hooks then).
   * The old blob is read best-effort — a corrupt/unreadable blob must not
   * fail the rotation (rotation is the recovery for it).
   */
  private async preservedCredentials(
    storeId: string,
    kind: string,
    incoming: Record<string, unknown>,
  ): Promise<{ credentials: Record<string, unknown>; secretChanged: boolean }> {
    const incomingSecret = String((incoming as any).webhookSecret ?? '');
    let previous = '';
    try {
      const current = (await this.loadSecrets(storeId)) ?? {};
      previous = String((current as any).webhookSecret ?? '');
    } catch {
      previous = '';
    }
    if (incomingSecret) {
      return { credentials: incoming, secretChanged: incomingSecret !== previous };
    }
    if (previous) {
      return { credentials: { ...incoming, webhookSecret: previous }, secretChanged: false };
    }
    if (kind === 'WOOCOMMERCE') {
      return {
        credentials: { ...incoming, webhookSecret: randomBytes(32).toString('hex') },
        secretChanged: true,
      };
    }
    return { credentials: incoming, secretChanged: false };
  }

  // Packet31-D: append-only encrypted row (connect/rotate/
  // reconnect/secret-ensure/token rotation, incl. OAuth) moves
  // under its own secret-strict 'stores.credentials' closure,
  // flag OFF. Encryption stays here; only ciphertext binds.
  private async storeCredentialRow(storeId: string, credentials: Record<string, unknown>, actorId?: string) {
    const credentialsEnc = this.encryption.encrypt(JSON.stringify(credentials));
    const keyFingerprint = process.env.APP_ENCRYPTION_KEY
      ? 'app-key'
      : process.env.LICENSE_ENCRYPTION_KEY
        ? 'license-key'
        : 'default-key';
    const drizzle = this.drizzleCredential();
    if (drizzle) {
      return drizzle.repository.insertCredential(drizzle.tenantId, {
        storeId,
        credentialsEnc,
        keyFingerprint,
        rotatedById: actorId,
      });
    }
    return this.prisma.storeCredential.create({
      data: {
        storeId,
        credentialsEnc,
        // SaaS §3.6: key label follows the canonical key name
        // (computed above, shared by both paths).
        keyFingerprint,
        rotatedById: actorId,
      },
    });
  }

  /**
   * Token-trap fix (Shopify fix bundle, 2026-11-25): a credential
   * rotation must invalidate the in-memory bearer minted under the old
   * credentials, or a stored probe keeps passing off the stale token.
   * Best-effort — providers without a token cache ignore it, and a
   * NATIVE kind throws from providerFor (caught here; a rotation never
   * fails on the clear). Callers invoke it right after storeCredentialRow.
   */
  private clearProviderTokenCache(kind: string, storeId: string): void {
    try {
      this.registry.providerFor({ kind }).clearCachedToken?.(storeId);
    } catch {
      // Best-effort only.
    }
  }

  /** Latest credential payload, decrypted. Server-side only — never returned by reads. */
  async loadSecrets(storeId: string): Promise<Record<string, unknown> | null> {
    const drizzle = this.drizzleCredential();
    const credentialsEnc = drizzle
      ? await drizzle.repository.latestCredentialEnc(drizzle.tenantId, storeId)
      : (
          await this.prisma.storeCredential.findFirst({
            where: { storeId },
            orderBy: { rotatedAt: 'desc' },
          })
        )?.credentialsEnc;
    if (!credentialsEnc) return null;
    try {
      return JSON.parse(this.encryption.decrypt(credentialsEnc));
    } catch {
      throw new BadRequestException('Stored credentials cannot be decrypted');
    }
  }

  // ── Webhook lifecycle (G-01–G-07) ───────────────────────────────────

  /**
   * Webhook secret agreement (G-02/G-03) — per-provider matrix:
   * - WOOCOMMERCE: the secret is ours to choose (Woo signs with whatever
   *   `secret` the create payload carries; verifyWebhook checks
   *   `secrets.webhookSecret`). Generate `randomBytes(32).hex` when the
   *   store has none and persist it encrypted via the existing
   *   credential-row path, merged into the latest blob — never a bare row
   *   that would drop the connection credentials.
   * - CUSTOM: the bridge signs with a shared secret configured out-of-band
   *   on the bridge; EcoMate never generates one (a secret the bridge was
   *   never told is unverifiable by design).
   * - SHOPIFY: HMAC uses the app secret (`webhookSecret ?? clientSecret`)
   *   — generating a webhookSecret would switch verification to a key
   *   Shopify never signs with and break every delivery. Never generate.
   * Returns true when a secret was newly generated + stored.
   */
  async ensureWebhookSecret(storeId: string): Promise<boolean> {
    const store = await this.requireStore(storeId);
    return this.writeWebhookSecret(storeId, store.kind as string, false);
  }

  /** Rotate the webhook secret (heal-on-signature-failure, J-01). WooCommerce only; no-op otherwise. */
  async rotateWebhookSecret(storeId: string): Promise<boolean> {
    const store = await this.requireStore(storeId);
    return this.writeWebhookSecret(storeId, store.kind as string, true);
  }

  private async writeWebhookSecret(storeId: string, kind: string, rotate: boolean): Promise<boolean> {
    if (kind !== 'WOOCOMMERCE') return false;
    const current = (await this.loadSecrets(storeId)) ?? {};
    if (!rotate && String((current as any).webhookSecret ?? '')) return false;
    await this.storeCredentialRow(storeId, {
      ...current,
      webhookSecret: randomBytes(32).toString('hex'),
    });
    return true;
  }

  /**
   * Ensure this store's provider webhooks exist, point at the intake route
   * and are active (delegates to the provider's ensureWebhooks, which heals
   * duplicates/disabled/stale hooks). Throws on failure — callers that must
   * not fail use ensureStoreWebhooksBestEffort.
   *
   * `ensureSecret`: generate + persist a webhook secret first when the
   * store has none (WooCommerce only). Default false: a pure ensure never
   * writes a credential row. Every production ensure path passes true
   * (connect, testConnection, heal, health sweep, manual endpoint) —
   * a pre-lifecycle store with no secret gets one backfilled, never
   * regenerated (reconnect guarantees the secret separately, via
   * preservedCredentials).
   */
  async ensureStoreWebhooks(
    storeId: string,
    opts?: EnsureWebhooksOptions & { ensureSecret?: boolean },
  ): Promise<WebhookRegistrationResult> {
    const store = await this.requireStore(storeId);
    if (store.kind === NATIVE_STORE_KIND) {
      throw new BadRequestException('NATIVE store has no provider webhooks (BR-20)');
    }
    if (opts?.ensureSecret) {
      await this.ensureWebhookSecret(storeId);
    }
    const base = resolveWebhookCallbackBase();
    const provider = this.registry.providerFor({ kind: store.kind });
    // Re-read the secrets AFTER the secret ensure: a concurrent ensure
    // racing the secret write must still register with the LATEST secret
    // (the winner's), never a stale in-memory copy.
    const full = await this.storeWithSecrets(storeId);
    return provider.ensureWebhooks(full, base, { forceRecreate: opts?.forceRecreate });
  }

  /**
   * Best-effort wrapper: an ensure failure NEVER throws — it is logged, an
   * issue row is recorded (the existing StoreSyncIssue mechanism), and the
   * outcome is persisted into settings.webhookEnsure so store detail
   * surfaces it. Returns the outcome for callers that want it inline.
   */
  async ensureStoreWebhooksBestEffort(
    storeId: string,
    opts?: EnsureWebhooksOptions & { ensureSecret?: boolean },
  ): Promise<WebhookEnsureOutcome> {
    let outcome: WebhookEnsureOutcome;
    try {
      const result = await this.ensureStoreWebhooks(storeId, opts);
      outcome = {
        status: result.ok ? 'ok' : 'failed',
        topics: result.topics,
        created: result.created ?? [],
        recreated: result.recreated ?? [],
        deleted: result.deleted ?? 0,
        ...(result.reason ? { error: result.reason } : {}),
        at: new Date().toISOString(),
      };
      if (!result.ok) {
        this.logger.warn(`webhook ensure failed for store ${storeId}: ${result.reason ?? 'unknown'}`);
      } else {
        this.logger.log(
          `webhook ensure ok for store ${storeId} (created ${outcome.created.length}, recreated ${outcome.recreated.length}, deleted ${outcome.deleted})`,
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`webhook ensure failed for store ${storeId}: ${message}`);
      outcome = {
        status: 'failed',
        topics: [],
        created: [],
        recreated: [],
        deleted: 0,
        error: message,
        at: new Date().toISOString(),
      };
    }
    if (outcome.status === 'failed') {
      await this.recordWebhookIssue(storeId, outcome.error ?? 'webhook ensure failed');
    }
    await this.persistWebhookEnsureOutcome(storeId, outcome);
    return outcome;
  }

  /** Best-effort issue row for a failed webhook ensure (existing SyncIssue mechanism). */
  private async recordWebhookIssue(storeId: string, message: string): Promise<void> {
    if (!this.syncRuns) return;
    try {
      await this.syncRuns.upsertIssue({
        storeId,
        code: WEBHOOK_ENSURE_FAILED_CODE,
        objectType: 'ORDER',
        objectKey: 'webhook-ensure',
        message: `Webhook registration failed: ${message}`.slice(0, 500),
      });
    } catch (err) {
      this.logger.warn(
        `webhook issue row failed for store ${storeId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Persist the last ensure outcome into settings.webhookEnsure (surfaced by detail()). */
  private async persistWebhookEnsureOutcome(storeId: string, outcome: WebhookEnsureOutcome): Promise<void> {
    try {
      const drizzle = this.drizzleWrite();
      if (drizzle) {
        await drizzle.repository.mergeStoreSettingsKey(
          drizzle.tenantId, storeId, WEBHOOK_ENSURE_SETTINGS_KEY, outcome,
        );
      } else {
        const store = await this.requireStore(storeId);
        const prevSettings = ((store.settings as Record<string, unknown> | null) ?? {});
        await this.prisma.store.update({
          where: { id: storeId },
          data: {
            settings: { ...prevSettings, [WEBHOOK_ENSURE_SETTINGS_KEY]: outcome } as unknown as Prisma.InputJsonValue,
          },
        });
      }
    } catch (err) {
      this.logger.warn(
        `webhook outcome persist failed for store ${storeId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // ── test-connection / health probe (§12 vocabulary) ─────────────────

  async testConnection(id: string, dto?: TestConnectionDto) {
    const store = await this.requireStore(id);
    const provider = this.registry.providerFor({ kind: store.kind });
    const secrets =
      dto?.credentials ?? ((await this.loadSecrets(id)) as Record<string, unknown> | null) ?? {};
    // Same shop fallback as storeWithSecrets (reconnect blobs omit `shop`).
    if (!secrets.shop && (store as any).domainNormalised) {
      secrets.shop = (store as any).domainNormalised;
    }
    let result: TestConnectionResult;
    try {
      // Token trap (Shopify fix bundle, 2026-11-25): EVERY probe forces a
      // real exchange against the credentials it was given — stored AND
      // override. A cached bearer is keyed by store id, not by
      // credentials, so without this a stored probe passes off a token
      // minted under different (possibly corrected-but-unsaved) values
      // while the worker, with a cold cache, fails on the stored row.
      result = await provider.testConnection(
        {
          id: store.id,
          kind: store.kind,
          settings: (store.settings as Record<string, unknown> | null) ?? {},
          secrets,
        },
        { forceRefresh: true },
      );
    } catch (err) {
      // Adapter-refused connections (bad credentials shape, org mismatch,
      // app not installed) surface as 400 with the actionable message.
      // Messages never carry secrets (stores-secret-leak.spec.ts).
      if (
        err instanceof ProviderError &&
        err.category === ProviderErrorCategory.INVALID_REQUEST
      ) {
        throw new BadRequestException(err.message);
      }
      throw err;
    }
    await this.recordHealthCheck(id, {
      state: result.authenticated ? 'HEALTHY' : result.reachable ? 'ATTENTION_REQUIRED' : 'ERROR',
      reason: result.authenticated ? 'ok' : result.reachable ? 'auth_error' : 'store_down',
      reachable: result.reachable,
      authenticated: result.authenticated,
      permissionsOk: result.permissionsOk,
      mediaReachable: result.mediaReachable,
      detail: {
        providerStoreId: result.providerStoreId,
        plugin: result.plugin,
        capabilities: result.capabilities,
      },
    });
    // Verified connection completes the wizard: PENDING → CONNECTED on the
    // first authenticated probe. DISCONNECTED is untouched (reconnect flows
    // through PENDING first); health vocabulary stays in healthState.
    const probeDrizzle = this.drizzleWrite();
    if (probeDrizzle) {
      await probeDrizzle.repository.applyProbeStoreUpdates(
        probeDrizzle.tenantId, id, {
          ...(result.providerStoreId && !store.providerStoreId
            ? { providerStoreId: result.providerStoreId } : {}),
          ...(result.authenticated && (store as any).status === 'PENDING'
            ? { markConnected: true } : {}),
        },
      );
    } else {
      if (result.providerStoreId && !store.providerStoreId) {
        await this.prisma.store.update({
          where: { id },
          data: { providerStoreId: result.providerStoreId },
        });
      }
      if (result.authenticated && (store as any).status === 'PENDING') {
        await this.prisma.store.update({
          where: { id },
          data: { status: 'CONNECTED' as any },
        });
      }
    }
    // Webhook lifecycle (G-01): a successful probe against the STORED
    // credentials auto-creates/heals the webhooks. Best-effort — never
    // fails the probe. The ensure BACKFILLS a missing secret
    // (ensureSecret: true): a store connected before the lifecycle work
    // has no secret, and without the backfill its ensure fails loudly
    // forever (WEBHOOK_ENSURE_FAILED) while Woo's webhook list stays
    // empty. The backfill only writes when no secret exists — an existing
    // secret is never regenerated (that would break live signatures).
    // Probes with override credentials (a non-empty dto.credentials) skip
    // the ensure — the ensure runs against stored credentials, and testing
    // a not-yet-saved set must have no side effects.
    const hasCredentialOverride =
      dto?.credentials !== undefined && Object.keys(dto.credentials).length > 0;
    if (result.authenticated && !hasCredentialOverride) {
      await this.ensureStoreWebhooksBestEffort(id, { ensureSecret: true });
      // Bridge extensions §1/§2: a verified custom store receives the
      // current coupons/currency/shipping config (connect-time sync;
      // later changes push from their own mutation hooks). Fire-and-
      // forget + never throws — the probe result must not wait on, or
      // fail because of, a config push.
      if (store.kind === 'CUSTOM') {
        void this.bridgeConfigPush
          ?.pushConfigToStore(id)
          .catch(() => undefined);
      }
    }
    return result;
  }

  async health(id: string) {
    await this.requireStoreForRead(id);
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.latestStoreHealthCheck(drizzle.tenantId, id);
    }
    return this.prisma.storeHealthCheck.findFirst({
      where: { storeId: id },
      orderBy: { checkedAt: 'desc' },
    });
  }

  // ── Reconnect / disconnect (§8.10: identity + history retained) ─────

  /**
   * Manual re-auth parity with connect(): the per-provider entitlement
   * and the read-only workspace gate apply to reconnect AND credential
   * rotation — a plan downgrade or an expired subscription must not be
   * bypassed by re-authing an existing row (the OAuth callback path
   * already re-checks both). No limit check here: re-auth reuses the
   * retained row, so it never consumes a new per-provider slot.
   */
  private assertManualReauthEntitled(
    kind: string,
    opts: { allowNoEntitlement?: boolean } = {},
  ): void {
    const entitlement = entitlementForStoreKind(kind);
    if (!entitlement && !opts.allowNoEntitlement) {
      throw new BadRequestException(`Unknown store kind: ${kind}`);
    }
    if (
      entitlement &&
      this.entitlements &&
      !this.entitlements.canUse(entitlement.featureKey)
    ) {
      throw new ForbiddenException(
        `Your plan does not include ${kind} stores. Upgrade your plan to connect one.`,
      );
    }
    if (this.entitlements?.isReadOnly()) {
      throw new ForbiddenException('This workspace is read-only');
    }
  }

  async reconnect(id: string, dto: RotateStoreCredentialsDto, actorId?: string) {
    const store = await this.requireStore(id);
    if (store.kind === NATIVE_STORE_KIND) {
      throw new BadRequestException('NATIVE store cannot be reconnected (BR-20)');
    }
    // Reconnect parity with connect() (see assertManualReauthEntitled).
    // NO limit check: reconnect reuses the retained row, so it never
    // consumes a new per-provider slot.
    this.assertManualReauthEntitled(store.kind as string);
    const { credentials, secretChanged } = await this.preservedCredentials(
      id,
      store.kind as string,
      dto.credentials,
    );
    await this.storeCredentialRow(id, credentials, actorId);
    this.clearProviderTokenCache(store.kind as string, id);
    const drizzle = this.drizzleWrite();
    const updated = drizzle
      ? await drizzle.repository.reconnectStore(drizzle.tenantId, id)
      : await this.prisma.store.update({
          where: { id },
          data: { status: 'PENDING', lastError: null },
        });
    // D9: the retained binding returns to ACTIVE (reconnect reuses it).
    // Best-effort: intake re-checks the tenant row status, so a failed
    // update only delays webhook resolution until the operator retries.
    if (this.bindingClient) {
      try {
        await this.bindingClient.updateStatus(id, 'ACTIVE');
      } catch (err) {
        this.logger.error(
          `binding re-activation failed for store ${id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const tenantId = getTenantContext()?.tenantId;
    if (tenantId) {
      await this.resolver?.cacheBinding(id, tenantId, {
        provider: (store as any).kind,
        domain: (store as any).domainNormalised,
      }).catch(() => undefined);
    }
    // If rotation minted a NEW webhook secret (none existed, or the
    // operator supplied a different one), the hooks registered under the
    // old secret can no longer verify — force-recreate them under the new
    // secret now instead of waiting for the next probe. Best-effort, never
    // fails the reconnect. When the secret carried forward unchanged, the
    // next testConnection ensure covers healing.
    if (secretChanged) {
      await this.ensureStoreWebhooksBestEffort(id, { forceRecreate: true });
    }
    this.logger.log(`Store reconnect started: ${id}`);
    return sanitizeStore(updated);
  }

  async disconnect(id: string) {
    const store = await this.requireStore(id);
    if (store.kind === NATIVE_STORE_KIND) {
      throw new BadRequestException('NATIVE store cannot be disconnected (BR-20)');
    }
    // Retains identity, credential rows, mappings, history, ownership state.
    const drizzle = this.drizzleWrite();
    const updated = drizzle
      ? await drizzle.repository.disconnectStore(drizzle.tenantId, id)
      : await this.prisma.store.update({
          where: { id },
          data: { status: 'DISCONNECTED', healthState: 'DISCONNECTED' },
        });
    await this.recordHealthCheck(id, {
      state: 'DISCONNECTED',
      reason: 'disabled',
      reachable: false,
      authenticated: false,
      permissionsOk: false,
    });
    // D9: the platform binding is RETAINED — status flips to DISCONNECTED,
    // never released (reconnect reuses it; only tenant purge or operator
    // force-unbind removes it). Best-effort: intake re-checks the tenant
    // row status, so webhooks 401 even if this call fails.
    if (this.bindingClient) {
      try {
        await this.bindingClient.updateStatus(id, 'DISCONNECTED');
      } catch (err) {
        this.logger.error(
          `binding disconnect failed for store ${id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    await this.resolver?.invalidate(id, {
      provider: (store as any).kind,
      domain: (store as any).domainNormalised,
    }).catch(() => undefined);
    this.logger.log(`Store disconnected: ${id} (rows retained)`);
    return sanitizeStore(updated);
  }

  /**
   * Force-unbind support (Phase 9 §8.2.2, ruling D9): releases the store's
   * identity so another tenant may claim it. Clears ONLY the two
   * globally-unique identity columns (both nullable — no migration) and
   * flips status to DISCONNECTED; mappings, sync runs, credentials and
   * audit history are preserved on the row. Called from the
   * platform-internal endpoint with the tenant context set by the
   * controller (RLS scopes the update to that tenant's row). NATIVE rows
   * are never touched (BR-20). Idempotent: re-releasing an already
   * released row still matches and reports released:true, so a retried
   * force-unbind succeeds.
   */
  async releaseIdentity(storeId: string): Promise<{ released: boolean; storeId: string }> {
    const drizzle = this.drizzleWrite();
    const count = drizzle
      ? await drizzle.repository.releaseStoreIdentity(drizzle.tenantId, storeId)
      : (await this.prisma.store.updateMany({
          where: { id: storeId, kind: { not: 'NATIVE' } },
          data: {
            identityFingerprint: null,
            domainNormalised: null,
            status: 'DISCONNECTED',
          },
        })).count;
    if (count > 0) {
      this.logger.log(`Store identity released (force-unbind): ${storeId}`);
    }
    return { released: count > 0, storeId };
  }

  // ── NATIVE provisioning (BR-20) ─────────────────────────────────────

  async ensureNativeStore(): Promise<Record<string, unknown>> {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return sanitizeStore(
        await drizzle.repository.ensureNativeStore(drizzle.tenantId),
      );
    }
    const existing = await this.prisma.store.findFirst({
      where: { kind: 'NATIVE' as any },
    });
    if (existing) return sanitizeStore(existing);
    try {
      const created = await this.prisma.store.create({
        data: {
          kind: 'NATIVE' as any,
          name: 'Native Website',
          status: 'CONNECTED',
          healthState: 'HEALTHY',
        },
      });
      return sanitizeStore(created);
    } catch (err: any) {
      // Two concurrent first-lists racing the create: the loser re-reads
      // the winner's row instead of failing (NATIVE rows carry a NULL
      // domain, so the [kind, domain] unique cannot arbitrate — the
      // re-read is the guard).
      if (err?.code === 'P2002') {
        const raced = await this.prisma.store.findFirst({
          where: { kind: 'NATIVE' as any },
        });
        if (raced) return sanitizeStore(raced);
      }
      throw err;
    }
  }

  /** Build the provider-facing shape (secrets stay server-side). */
  async storeWithSecrets(id: string): Promise<StoreWithSecrets> {
    const store = await this.requireStore(id);
    const secrets = (await this.loadSecrets(id)) ?? {};
    // Shop identity lives on the store row (domainNormalised) — credential
    // rotations that omit `shop` (reconnect sends credentials only) must
    // not orphan the connection. Secrets win when present.
    if (!secrets.shop && (store as any).domainNormalised) {
      (secrets as any).shop = (store as any).domainNormalised;
    }
    return {
      id: store.id,
      kind: store.kind,
      settings: (store.settings as Record<string, unknown> | null) ?? {},
      secrets,
    };
  }

  // ── Internals ───────────────────────────────────────────────────────

  private async requireStore(id: string) {
    const store = await this.prisma.store.findUnique({ where: { id } });
    if (!store) throw new NotFoundException('Store not found');
    return store;
  }

  /**
   * Shopify app-install landing (App URL redirect after merchant install).
   * Resolves the `shop` query param to a connected SHOPIFY store, verifies
   * the HMAC with that store's secret, and returns safe display data.
   * Unknown shop → 404; bad/stale signature → 401 (both generic, no
   * secrets, no query echo).
   *
   * SaaS §3.3: the shop domain resolves to its tenant via the platform
   * binding FIRST (no tenant context exists on this public landing), and
   * the store lookup + HMAC run inside that tenant's context. An OAuth
   * `state` is never issued by us — a present state cannot be verified
   * against anything, so it fails closed (401) rather than being ignored.
   */
  async verifyInstallCallback(
    query: Record<string, string | string[] | undefined>,
  ): Promise<{ shop: string; storeId: string; storeName: string }> {
    const first = (v: string | string[] | undefined): string =>
      Array.isArray(v) ? v[0] ?? '' : v ?? '';
    const shop = first(query['shop']);
    const domain = normaliseDomain(shop);
    if (first(query['state'])) {
      throw new UnauthorizedException('Unauthorized');
    }
    // No shop domain → no store can match. (A null domain must never
    // reach the lookup: domainNormalised is nullable, so a null where
    // would match the first domain-less store.)
    if (!domain) throw new NotFoundException('Store not found');
    if (this.resolver) {
      const resolved = await this.resolver.resolveDomain('SHOPIFY', domain);
      if (!resolved) throw new NotFoundException('Store not found');
      return runWithTenant(
        { tenantId: resolved.tenantId, slug: 'install', status: 'ACTIVE' },
        () => this.verifyInstallInTenant(query, domain),
      );
    }
    // No resolver wired (unit specs): direct lookup (upstream behaviour).
    return this.verifyInstallInTenant(query, domain);
  }

  private async verifyInstallInTenant(
    query: Record<string, string | string[] | undefined>,
    domain: string,
  ): Promise<{ shop: string; storeId: string; storeName: string }> {
    const first = (v: string | string[] | undefined): string =>
      Array.isArray(v) ? v[0] ?? '' : v ?? '';
    const store = domain
      ? await this.prisma.store.findFirst({
          where: { kind: 'SHOPIFY' as any, domainNormalised: domain },
        })
      : null;
    if (!store) throw new NotFoundException('Store not found');
    const secrets = (await this.loadSecrets(store.id)) ?? {};
    const secret = String(
      (secrets as any).webhookSecret ?? (secrets as any).clientSecret ?? '',
    );
    if (
      !verifyShopifyInstallHmac(query, secret) ||
      !isInstallTimestampFresh(first(query['timestamp']))
    ) {
      throw new UnauthorizedException('Unauthorized');
    }
    return {
      shop: (store as any).domainNormalised ?? domain ?? '',
      storeId: store.id,
      storeName: (store as any).name ?? '',
    };
  }

  private async recordHealthCheck(
    storeId: string,
    check: {
      state: 'HEALTHY' | 'ATTENTION_REQUIRED' | 'ERROR' | 'DISCONNECTED';
      reason?: string;
      reachable: boolean;
      authenticated: boolean;
      permissionsOk: boolean;
      mediaReachable?: boolean;
      detail?: Record<string, unknown>;
    },
  ) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.recordHealthCheck(
        drizzle.tenantId, storeId, check,
      );
      return;
    }
    await this.prisma.storeHealthCheck.create({
      data: {
        storeId,
        state: check.state as any,
        reason: check.reason,
        reachable: check.reachable,
        authenticated: check.authenticated,
        permissionsOk: check.permissionsOk,
        mediaReachable: check.mediaReachable,
        detail: check.detail as unknown as Prisma.InputJsonValue,
      },
    });
    await this.prisma.store.update({
      where: { id: storeId },
      data: { healthState: check.state as any, lastHealthCheckAt: new Date() },
    });
  }
}
