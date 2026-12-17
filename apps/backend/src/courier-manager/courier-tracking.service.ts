import { tenantCompound } from '../tenancy/tenant-context';
import { Injectable, Logger, Optional, Inject } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  CourierManagerDrizzleRepository,
  selectCourierManagerDrizzle,
  selectCourierManagerWrites,
} from './courier-manager-drizzle.repository';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../cache/cache.service';
import { CourierTokenService } from './courier-token.service';
import { buildTrackingUrl } from './courier-webhook.service';
import { orderRecipientPhone } from '../orders/order-recipient';
import { SteadfastCredentialSetsService } from './steadfast-credential-sets.service';

interface TrackingEvent {
  status: string;
  message: string;
  timestamp: string;
  location?: string;
}

export interface CourierTrackingResult {
  courier: string;
  phone: string;
  consignmentId: string;
  trackingCode?: string;
  trackingUrl?: string;
  configured: boolean;
  error?: string;
  stale?: boolean;
  staleAt?: string;
  currentStatus?: string;
  currentMessage?: string;
  events: TrackingEvent[];
  fetchedAt: string;
}

const CACHE_TTL_ACTIVE = 300_000;
const CACHE_TTL_TERMINAL = 86_400_000;

const TERMINAL_STATUSES = new Set([
  'delivered', 'partial', 'returned', 'cancelled',
]);

const TWO_MINUTES_MS = 120_000;

function cacheTtlFor(status: string | undefined): number {
  return status && TERMINAL_STATUSES.has(status.toLowerCase())
    ? CACHE_TTL_TERMINAL
    : CACHE_TTL_ACTIVE;
}

@Injectable()
export class CourierTrackingService {
  private readonly logger = new Logger(CourierTrackingService.name);
  private inflight = new Map<string, Promise<void>>();

  private readonly drizzleRepo?: CourierManagerDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheService,
    private readonly tokenStore: CourierTokenService,
    @Optional() private readonly steadfastSets?: SteadfastCredentialSetsService,
    // 'courier-manager.reads' dual-path (packet11-C: order+dispatch
    // source, report-cache reads; credential fetch stays Prisma).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleRepo = database
      ? new CourierManagerDrizzleRepository(database)
      : undefined;
  }

  private drizzle() {
    return selectCourierManagerDrizzle(this.drizzleRepo, this.flags);
  }

  async getOrderTracking(orderId: string) {
    const drizzle = this.drizzle();
    const order = drizzle
      ? await drizzle.repository.trackingOrder(drizzle.tenantId, orderId)
      : await this.prisma.order.findFirst({
          where: { id: orderId },
          select: {
            customerId: true,
            customerPhone: true,
            guestPhone: true,
            dispatches: { orderBy: { createdAt: 'desc' } },
          },
        });
    if (!order) return { orderId, trackers: [] };

    // D-A: snapshot phone is the source of truth; the profile is never read.
    const phone = this.normalizePhone(orderRecipientPhone(order));

    const trackers = await Promise.all(
      order.dispatches.map((d) =>
        this.getDispatchTracking(
          d.courier as string,
          phone,
          d.consignmentId,
          d.trackingCode,
        ),
      ),
    );

    return {
      orderId,
      phone,
      trackers: trackers.filter(Boolean) as CourierTrackingResult[],
    };
  }

  private normalizePhone(raw?: string | null): string {
    const digits = (raw || '').replace(/\D/g, '');
    if (digits.length <= 11) {
      if (digits.length === 10) return `0${digits}`;
      return digits;
    }
    return digits.slice(-11);
  }

  /**
   * Fetch the current courier status for a single dispatch/consignment.
   *
   * With `force: false` (default) the existing cache-first pipeline applies
   * (Redis → DB cache → courier API, with stale fallback and background
   * refresh). With `force: true` the volatile caches are skipped so the
   * courier API is queried for the latest state and the result is persisted
   * back into both caches — used by the admin "Sync Status from Courier"
   * bulk action so a missed/delayed webhook can be reconciled manually.
   * Error handling, stale fallback and the Pathao token cache still apply,
   * following the existing rate-limit/error architecture.
   */
  async getDispatchTracking(
    courier: string,
    phone: string,
    // NULL until the courier booking exists (manual rows); the falsy guard
    // below returns null — nothing to track yet.
    consignmentId: string | null,
    trackingCode?: string | null,
    options: { force?: boolean } = {},
  ): Promise<CourierTrackingResult | null> {
    if (!consignmentId) return null;

    const redisKey = `courier-track:${courier}:${consignmentId}`;
    const dbKey = `${courier}:${phone}`;

    if (!options.force) {
      // 1. Redis / in-memory cache (fast path)
      const fresh = await this.cache.get<CourierTrackingResult>(redisKey);
      if (fresh) return { ...fresh, phone };

      // 2. DB cache hit
      const drizzleCache = this.drizzle();
      const dbRow = drizzleCache
        ? await drizzleCache.repository.trackingCache(
            drizzleCache.tenantId,
            courier,
            phone,
          )
        : await this.prisma.courierReportCache.findFirst({
            where: { courier, phone },
          });

      if (dbRow) {
        const dbResult = dbRow.report as unknown as CourierTrackingResult;
        const isExpired = dbRow.expiresAt <= new Date();

        if (!isExpired) {
          // Fresh DB data — populate Redis for next fast hit
          const ttl = cacheTtlFor(dbRow.courierStatus || undefined);
          await this.cache.set(redisKey, dbResult, Math.min(ttl, TWO_MINUTES_MS));
          return { ...dbResult, phone };
        }

        // Stale DB data — return immediately + background refresh
        this.refreshInBackground(dbKey, redisKey, courier, phone, consignmentId, trackingCode, dbRow.fetchedAt);
        return { ...dbResult, phone, stale: true, staleAt: dbResult.fetchedAt };
      }
    }

    // 3. No cache at all (or force) — fetch from courier
    const result = await this.fetchAndCache(dbKey, redisKey, courier, phone, consignmentId, trackingCode);
    if (result) result.phone = phone;
    return result;
  }

  private async refreshInBackground(
    dbKey: string,
    redisKey: string,
    courier: string,
    phone: string,
    consignmentId: string,
    trackingCode: string | null | undefined,
    lastFetchedAt: Date,
  ) {
    if (this.inflight.has(dbKey)) {
      try { await this.inflight.get(dbKey); } catch { /* ignore */ }
      return;
    }

    const promise = this.fetchAndCache(dbKey, redisKey, courier, phone, consignmentId, trackingCode).then(() => {});
    this.inflight.set(dbKey, promise);

    try {
      await promise;
    } catch (e: any) {
      this.logger.warn(`Background refresh failed for ${dbKey}: ${e.message}`);
    } finally {
      this.inflight.delete(dbKey);
    }
  }

  private async fetchAndCache(
    dbKey: string,
    redisKey: string,
    courier: string,
    phone: string,
    consignmentId: string,
    trackingCode?: string | null,
  ): Promise<CourierTrackingResult | null> {
    try {
      const creds = await this.prisma.courierCredentials.findFirst({
        where: { courier },
      });

      if (!creds?.enabled) {
        const result: CourierTrackingResult = {
          courier, phone, consignmentId,
          trackingCode: trackingCode || undefined,
          trackingUrl: buildTrackingUrl(courier, trackingCode || null, consignmentId) || undefined,
          configured: false,
          events: [],
          fetchedAt: new Date().toISOString(),
        };
        await this.persistCache(dbKey, redisKey, result, null);
        return result;
      }

      const result = await this.fetchFromCourier(courier, consignmentId, creds);
      if (!result) return null;

      result.courier = courier;
      result.phone = phone;
      result.consignmentId = consignmentId;
      result.trackingCode = trackingCode || undefined;
      result.trackingUrl =
        buildTrackingUrl(courier, trackingCode || null, consignmentId) || undefined;

      const ttl = cacheTtlFor(result.currentStatus);
      await this.persistCache(dbKey, redisKey, result, ttl);
      return result;
    } catch (e: any) {
      this.logger.warn(`Tracking failed for ${courier}/${consignmentId}: ${e.message}`);

      // Fallback: check if we have stale DB data (race guard)
      const drizzleCache = this.drizzle();
      const dbRow = drizzleCache
        ? await drizzleCache.repository.trackingCache(
            drizzleCache.tenantId,
            courier,
            phone,
          )
        : await this.prisma.courierReportCache.findFirst({
            where: { courier, phone },
          });
      if (dbRow) {
        const staleResult = dbRow.report as unknown as CourierTrackingResult;
        return { ...staleResult, phone, stale: true, staleAt: staleResult.fetchedAt };
      }

      return {
        courier, phone, consignmentId,
        trackingCode: trackingCode || undefined,
        configured: true,
        error: e.message,
        events: [],
        fetchedAt: new Date().toISOString(),
      };
    }
  }

  private async persistCache(
    dbKey: string,
    redisKey: string,
    result: CourierTrackingResult,
    ttl: number | null,
  ) {
    const now = new Date();
    const effectiveTtl = ttl ?? CACHE_TTL_ACTIVE;
    const expiresAt = new Date(now.getTime() + effectiveTtl);
    const writeVolatileCache = () =>
      this.cache.set(
        redisKey,
        result,
        Math.min(effectiveTtl, TWO_MINUTES_MS),
      );

    // Tracking is often refreshed asynchronously from a GET.  Redis remains
    // safe and useful during maintenance, but the durable cache row must not
    // race the replacement of the restored database.
    if (await this.prisma.isRestoreWriteBlocked()) {
      await writeVolatileCache();
      return;
    }

    // Packet19-D 'courier-manager.writes' (flag OFF): report-cache
    // upsert only; restore-block probe above stays Prisma.
    const drizzleWrite = selectCourierManagerWrites(this.drizzleRepo, this.flags);
    await Promise.all([
      drizzleWrite
        ? drizzleWrite.repository.upsertReportCache(
            drizzleWrite.tenantId,
            result.courier,
            result.phone,
            result,
            result.currentStatus || null,
            now,
            expiresAt,
          )
        : this.prisma.courierReportCache.upsert({
        where: { tenantId_courier_phone: tenantCompound({   courier: result.courier, phone: result.phone   }) },
        create: {
          courier: result.courier,
          phone: result.phone,
          report: result as any,
          courierStatus: result.currentStatus || null,
          fetchedAt: now,
          expiresAt,
        },
        update: {
          report: result as any,
          courierStatus: result.currentStatus || null,
          fetchedAt: now,
          expiresAt,
        },
          }),
      // Redis: shorter TTL to avoid stale reads when DB expiresAt differs.
      writeVolatileCache(),
    ]);
  }

  private async fetchFromCourier(
    courier: string,
    consignmentId: string,
    creds: any,
  ): Promise<CourierTrackingResult | null> {
    const base = this.getBaseUrl(courier, creds);
    const baseResult = {
      courier, phone: '', consignmentId,
      configured: true,
      fetchedAt: new Date().toISOString(),
    };

    switch (courier) {
      case 'steadfast':
        return this.trackSteadfast(consignmentId, creds, base, baseResult);
      case 'pathao':
        return this.trackPathao(consignmentId, creds, base, baseResult);
      case 'redx':
        return this.trackRedx(consignmentId, creds, base, baseResult);
      case 'carrybee':
        return this.trackCarrybee(consignmentId, creds, base, baseResult);
      default:
        return null;
    }
  }

  private getBaseUrl(courier: string, creds: any): string {
    const urls: Record<string, Record<string, string>> = {
      steadfast: {
        production: 'https://portal.packzy.com/api/v1',
        sandbox: 'https://portal.packzy.com/api/v1',
      },
      pathao: {
        production: 'https://api-hermes.pathao.com',
        sandbox: 'https://courier-api-sandbox.pathao.com',
      },
      redx: {
        production: 'https://openapi.redx.com.bd/v1.0.0-beta',
        sandbox: 'https://openapi.redx.com.bd/v1.0.0-beta',
      },
      carrybee: {
        production: 'https://developers.carrybee.com',
        sandbox: 'https://sandbox.carrybee.com',
      },
    };
    const mode = creds?.mode || 'production';
    return urls[courier]?.[mode] || urls[courier]?.['production'] || '';
  }

  private async fetchWithTimeout(
    url: string,
    options: RequestInit = {},
    timeoutMs = 10000,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async jsonFetch(
    url: string,
    options: RequestInit = {},
    timeoutMs = 10000,
  ): Promise<any> {
    const res = await this.fetchWithTimeout(url, options, timeoutMs);
    if (!res.ok) {
      const text = await res.text().catch(() => 'Unknown error');
      throw new Error(
        `HTTP ${res.status} from ${url.split('?')[0].split('/').slice(-2).join('/')}: ${text.slice(0, 200)}`,
      );
    }
    return res.json();
  }

  private async trackSteadfast(
    consignmentId: string,
    creds: any,
    base: string,
    baseResult: any,
  ): Promise<CourierTrackingResult> {
    // Task 8: tracking ALWAYS resolves the BOOKING set from the dispatch
    // record (never the current default) — a default change after booking
    // must not move live tracking to the wrong merchant profile.
    if (this.steadfastSets) {
      try {
        const auth = await this.steadfastSets.resolveAuth({ consignmentId });
        return this.trackSteadfastWithKeys(consignmentId, auth.apiKey, auth.secretKey, base, baseResult);
      } catch {
        // Unconfigured (no sets, legacy disabled) — same empty shape as the
        // legacy missing-keys path below, never a throw out of tracking.
        return { ...baseResult, events: [] };
      }
    }
    const apiKey = creds.apiKey || creds.credentials?.['apiKey'];
    const secretKey = creds.secretKey || creds.credentials?.['secretKey'];
    if (!apiKey || !secretKey)
      return { ...baseResult, events: [] };
    return this.trackSteadfastWithKeys(consignmentId, apiKey, secretKey, base, baseResult);
  }

  private async trackSteadfastWithKeys(
    consignmentId: string,
    apiKey: string,
    secretKey: string,
    base: string,
    baseResult: any,
  ): Promise<CourierTrackingResult> {

    const STEADFAST_STATUS_MAP: Record<string, string> = {
      pending: 'pending',
      picked: 'picked_up',
      transit: 'in_transit',
      delivered_customer: 'delivered',
      partial_delivered: 'partial',
      cancelled: 'cancelled',
      return_process: 'return_pending',
      returned: 'returned',
      hold: 'hold',
    };

    // NOTE: Packzy (Steadfast) renamed the status endpoint — the legacy
    // /status_by_consignment/{id} returns 404. Current: /status_by_cid/{id}.
    const data = await this.jsonFetch(
      `${base}/status_by_cid/${consignmentId}`,
      {
        headers: {
          'Api-Key': apiKey,
          'Secret-Key': secretKey,
          'Content-Type': 'application/json',
        },
      },
    );

    const events: TrackingEvent[] = [];
    // Defensive parse across known response shapes:
    // legacy { data: { delivery_status, tracking_history } },
    // new { delivery_status } and { consignment: { status } }.
    const trackingData =
      data?.['consignment'] || data?.['data'] || data;
    const rawStatus = String(
      trackingData?.['delivery_status'] ||
        trackingData?.['status'] ||
        '',
    );
    const currentStatus = STEADFAST_STATUS_MAP[rawStatus] || rawStatus;

    if (trackingData?.['tracking_history']) {
      for (const h of trackingData['tracking_history']) {
        const raw = String(h['status'] || '');
        events.push({
          status: STEADFAST_STATUS_MAP[raw] || raw,
          message: String(h['message'] || ''),
          timestamp: String(h['time'] || h['timestamp'] || ''),
          location: h['location'] ? String(h['location']) : undefined,
        });
      }
    }

    if (events.length === 0) {
      const msgMap: Record<string, string> = {
        pending: 'Order Placed',
        picked: 'Picked Up',
        transit: 'In Transit',
        delivered_customer: 'Delivered',
        partial_delivered: 'Partially Delivered',
        cancelled: 'Cancelled',
        return_process: 'Return Initiated',
        returned: 'Returned',
        hold: 'On Hold',
      };
      events.push({
        status: currentStatus,
        message: msgMap[rawStatus] || trackingData?.['status'] || rawStatus,
        timestamp: String(trackingData?.['updated_at'] || new Date().toISOString()),
      });
    }

    events.sort(
      (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
    );

    return {
      ...baseResult,
      currentStatus,
      currentMessage: events[events.length - 1]?.message,
      events,
    };
  }

  private async trackPathao(
    consignmentId: string,
    creds: any,
    base: string,
    baseResult: any,
  ): Promise<CourierTrackingResult> {
    const clientId = creds.clientId || creds.credentials?.['clientId'];
    const clientSecret = creds.clientSecret || creds.credentials?.['clientSecret'];
    const username = creds.username || creds.credentials?.['username'];
    const password = creds.password || creds.credentials?.['password'];
    if (!clientId || !clientSecret || !username || !password)
      return { ...baseResult, events: [] };

    const token = await this.tokenStore.getAccessToken({
      courier: 'pathao',
      baseUrl: base,
      clientId,
      clientSecret,
      username,
      password,
    });

    // Primary: official GET /orders/{consignment_id}/info. The legacy
    // /tracking endpoint expects the POST (order-creation) request shape and
    // fails on plain GET reads — using it as a first choice made every
    // manual sync fail. It remains as a 404 fallback for old-format data.
    let trackingData: any;
    try {
      const info = await this.jsonFetch(
        `${base}/aladdin/api/v1/orders/${consignmentId}/info`,
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      trackingData = info?.['data'] || info;
    } catch (err) {
      const httpStatus =
        Number((err as any)?.['response']?.['status'] || (err as any)?.status) ||
        Number(/(?:^|\s)HTTP (\d+)/.exec(String((err as Error).message))?.[1] || 0);
      if (httpStatus !== 404) throw err;
      const legacy = await this.jsonFetch(
        `${base}/aladdin/api/v1/orders/${consignmentId}/tracking`,
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      trackingData = legacy?.['data'] || legacy;
    }

    const events: TrackingEvent[] = [];
    if (trackingData?.['timeline'] || trackingData?.['tracking']) {
      const timeline = trackingData['timeline'] || trackingData['tracking'];
      if (Array.isArray(timeline)) {
        for (const t of timeline) {
          events.push({
            status: String(t['status'] || t['event'] || ''),
            message: String(t['message'] || t['note'] || ''),
            timestamp: String(t['updated_at'] || t['timestamp'] || t['time'] || ''),
            location: t['location'] ? String(t['location']) : undefined,
          });
        }
      }
    }

    // Official /info response carries `order_status` (+ `order_status_slug`
    // on some environments); the legacy shape used `status`.
    const currentStatus = String(
      trackingData?.['order_status'] || trackingData?.['order_status_slug'] || trackingData?.['status'] || '',
    );
    const currentMessage = String(
      trackingData?.['message'] || events[events.length - 1]?.message || currentStatus,
    );

    if (currentStatus && !events.some((e) => e.message === currentMessage)) {
      events.push({
        status: currentStatus,
        message: currentMessage,
        timestamp: String(
          trackingData?.['updated_at'] || new Date().toISOString(),
        ),
      });
    }

    events.sort(
      (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
    );

    return {
      ...baseResult,
      currentStatus,
      currentMessage,
      events,
    };
  }

  private async trackRedx(
    consignmentId: string,
    creds: any,
    base: string,
    baseResult: any,
  ): Promise<CourierTrackingResult> {
    const apiToken = creds.apiKey || creds.credentials?.['apiKey'];
    if (!apiToken)
      return { ...baseResult, events: [] };

    const data = await this.jsonFetch(`${base}/parcel/track/${consignmentId}`, {
      headers: {
        'Content-Type': 'application/json',
        'API-ACCESS-TOKEN': `Bearer ${apiToken}`,
      },
    });

    const events: TrackingEvent[] = [];
    const trackData = data?.['data'] || data;
    const trackHistory = trackData?.['tracking'] || trackData?.['tracking_history'] || [];

    if (Array.isArray(trackHistory)) {
      for (const t of trackHistory) {
        events.push({
          status: String(t['status'] || ''),
          message: String(t['message'] || t['note'] || ''),
          timestamp: String(t['timestamp'] || t['time'] || t['date'] || ''),
          location: t['location'] ? String(t['location']) : undefined,
        });
      }
    }

    if (events.length === 0) {
      events.push({
        status: String(trackData?.['status'] || ''),
        message: String(trackData?.['message'] || trackData?.['message_en'] || ''),
        timestamp: String(trackData?.['updated_at'] || trackData?.['timestamp'] || new Date().toISOString()),
      });
    }

    events.sort(
      (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
    );

    return {
      ...baseResult,
      currentStatus: String(trackData?.['status'] || ''),
      currentMessage: String(trackData?.['message'] || trackData?.['message_en'] || events[events.length - 1]?.message || ''),
      events,
    };
  }

  /**
   * Task 7: v2 details — GET /api/v2/orders/{id}/details with the 3
   * Client-* headers (the legacy `?api_key=` style is dead; creds.apiKey is
   * never read here). Accepts the consignment ID or merchant tracking ID.
   * The doc details shape carries a single `transfer_status` (+ attempt /
   * reason / remarks / updated_at), surfaced as one event.
   */
  private async trackCarrybee(
    consignmentId: string,
    creds: any,
    base: string,
    baseResult: any,
  ): Promise<CourierTrackingResult> {
    const clientId = creds.clientId || creds.credentials?.['clientId'];
    const clientSecret =
      creds.clientSecret || creds.credentials?.['clientSecret'];
    const clientContext =
      creds.clientContext || creds.credentials?.['clientContext'] || 'merchant';
    if (!clientId || !clientSecret)
      return { ...baseResult, events: [] };

    const data = await this.jsonFetch(
      `${base}/api/v2/orders/${encodeURIComponent(consignmentId)}/details`,
      {
        headers: {
          'Client-ID': String(clientId),
          'Client-Secret': String(clientSecret),
          'Client-Context': String(clientContext),
        },
      },
    );

    const d = (data?.['data'] || data) as Record<string, unknown>;
    const status = String(d?.['transfer_status'] || '');
    const reason = String(d?.['reason'] || '');
    const remarks = String(d?.['remarks'] || '');
    const attempt = d?.['attempt'];
    const messageParts = [reason, remarks].filter(Boolean);
    if (attempt != null && String(attempt) !== '') {
      messageParts.push(`attempt ${String(attempt)}`);
    }
    const message = messageParts.join(' — ') || status;
    const timestamp = String(d?.['updated_at'] || new Date().toISOString());

    const events: TrackingEvent[] = status
      ? [{ status, message, timestamp }]
      : [];

    return {
      ...baseResult,
      currentStatus: status,
      currentMessage:
        message || String(d?.['message'] || ''),
      events,
    };
  }
}
