/**
 * Store bridge companion features — WordPress plugin (Boss 2026-12-09).
 *
 * Two signed capabilities beside contact-check/config/tracking:
 *
 *   GET  /store-bridge/v1/restriction-check
 *        Order-restriction verdict. Tenant selects the mode in EcoMate
 *        (block-settings → wordpressCompanion.orderRestriction):
 *          - 'global':    judged here against the tenant's FULL EcoMate
 *                         order list (every channel), so a restriction
 *                         earned anywhere applies on the WordPress site.
 *          - 'site_only': the plugin judges against that WordPress site's
 *                         local orders (Jannat Fashion pattern); this
 *                         endpoint then only reports manual blocks, which
 *                         stay global in both modes (Jannat v2 lesson:
 *                         site-scope stores must not ignore API blocks).
 *        Read-only: no writes, no auto-block creation — enforcement and
 *        the fail-open/fail-closed posture on outage are the plugin's.
 *
 *   POST /store-bridge/v1/incomplete-orders
 *        Incomplete/abandoned WP checkout capture into the existing
 *        CheckoutLead queue (action 'capture'), and self-purchase close
 *        (action 'complete' → PENDING leads SUPERSEDED, per
 *        checkout-lead.constants semantics — never CONVERTED).
 *        Written via Prisma directly: StoresModule cannot import
 *        CheckoutLeadsModule (→ OrdersModule → StoresModule cycle, see
 *        stores.module.ts). Consequence, stated honestly: the Lead
 *        tracking event CheckoutLeadsService.fireLeadEvent emits for
 *        storefront leads is NOT fired here; the plugin may send a
 *        'lead' event through the signed tracking endpoint instead.
 *
 * Settings live in blockSettings.data (JSON, no migration) under
 * wordpressCompanion, with companion/shopifyCompanion sections merged
 * over it (Shopify COD + thank-you config); normalizeWordpressCompanion
 * is the single shape authority shared by the config projection
 * (wordpressCompanion + platform-neutral companion alias) and this
 * service. Its cod/thankYou shapes mirror the Shopify app's
 * normalizeCodConfig/normalizeThankYouConfig exactly, so the app can
 * consume them without a second interpretation layer.
 */
import { BadRequestException, Inject, Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import {
  StoresPinnedDrizzleRepository,
  selectStoresPinned,
} from '../stores-pinned-drizzle.repository';
import { BlockedEntriesService } from '../../blocked-entries/blocked-entries.service';
import { CustomersService } from '../../customers/customers.service';
import {
  normalizePhone,
  phoneVariants,
} from '../../common/utils/phone-utils';

export type CompanionCodMode = 'cod_popup' | 'native' | 'both';
export type CompanionFieldMode = 'required' | 'optional' | 'disabled';

export interface CompanionCodSettings {
  mode: CompanionCodMode;
  popupEnabled: boolean;
  nativeEnabled: boolean;
  /** Merchant opt-in: guard outage blocks checkout (default fail-open). */
  failClosed: boolean;
  districtField: CompanionFieldMode;
  thanaField: CompanionFieldMode;
  upsell: { enabled: boolean; variantId: string | null; label: string };
}

export interface CompanionThankYouUpsell {
  title: string;
  url: string;
  price: number | null;
  compareAtPrice: number | null;
  imageUrl: string | null;
  variantId: string | null;
}

export interface CompanionThankYouSettings {
  enabled: boolean;
  heading: string;
  showCodAmount: boolean;
  codMessage: string;
  codReminder: string;
  manualPaymentIsCod: boolean;
  deliveryGuidance: string;
  supportPhone: string;
  supportWhatsapp: string;
  supportEmail: string;
  supportHours: string;
  trackingUrlTemplate: string;
  trackingLabel: string;
  upsellHeading: string;
  upsells: CompanionThankYouUpsell[];
}

export interface WordpressCompanionSettings {
  orderRestriction: {
    enabled: boolean;
    mode: 'global' | 'site_only';
    maxOrders: number;
    timeWindowMinutes: number;
    message: string;
    supportPhone: string;
  };
  incompleteCapture: { enabled: boolean };
  phoneValidation: { enabled: boolean };
  codCeiling: { enabled: boolean; maxAmount: number };
  cod: CompanionCodSettings;
  thankYou: CompanionThankYouSettings;
}

export const WORDPRESS_COMPANION_DEFAULTS: WordpressCompanionSettings = {
  orderRestriction: {
    enabled: false,
    mode: 'global',
    maxOrders: 1,
    timeWindowMinutes: 1440,
    message: '',
    supportPhone: '',
  },
  incompleteCapture: { enabled: true },
  phoneValidation: { enabled: true },
  codCeiling: { enabled: false, maxAmount: 0 },
  // COD defaults match the Shopify app: both surfaces available
  // (native checkout is never removed by surprise), fail-open on
  // guard outage, district/thana optional, no upsell.
  cod: {
    mode: 'both',
    popupEnabled: true,
    nativeEnabled: true,
    failClosed: false,
    districtField: 'optional',
    thanaField: 'optional',
    upsell: { enabled: false, variantId: null, label: '' },
  },
  // Thank-you defaults: block on, COD amount shown, generic COD copy
  // (no merchant claim), and NO support/delivery/tracking/upsell
  // content until the tenant configures it (config-truth: absent
  // sections stay hidden in the app, never hardcoded).
  thankYou: {
    enabled: true,
    heading: '',
    showCodAmount: true,
    codMessage:
      'Please keep {amount} {currency} ready — pay in cash when your order is delivered.',
    codReminder:
      'Cash on delivery: please keep the order amount ready for the delivery agent.',
    manualPaymentIsCod: true,
    deliveryGuidance: '',
    supportPhone: '',
    supportWhatsapp: '',
    supportEmail: '',
    supportHours: '',
    trackingUrlTemplate: '',
    trackingLabel: 'Track your order',
    upsellHeading: 'You may also like',
    upsells: [],
  },
};

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}
function bool(v: unknown, dflt: boolean): boolean {
  return typeof v === 'boolean' ? v : dflt;
}
function posInt(v: unknown, dflt: number, max: number): number {
  const n = typeof v === 'number' ? Math.floor(v) : NaN;
  return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : dflt;
}
function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function codMode(v: unknown, fallback: CompanionCodMode): CompanionCodMode {
  const m = typeof v === 'string'
    ? v.trim().toLowerCase().replace(/[\s-]+/g, '_')
    : '';
  if (m === 'popup' || m === 'cod' || m === 'cod_popup') return 'cod_popup';
  if (m === 'native' || m === 'shopify' || m === 'native_checkout') {
    return 'native';
  }
  if (m === 'both') return 'both';
  return fallback;
}

function fieldMode(v: unknown): CompanionFieldMode {
  const m = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (m === 'required' || m === 'optional' || m === 'disabled') return m;
  if (v === true) return 'required';
  if (v === false) return 'disabled';
  return 'optional';
}

/**
 * COD checkout config (Shopify app normalizeCodConfig mirror):
 * merchant-selectable cod_popup | native | both, fail-open unless
 * failClosed was explicitly opted into, district/thana each
 * required/optional/disabled, optional popup upsell. Junk in any
 * field degrades to the safe default for that field only.
 */
export function normalizeCompanionCod(raw: unknown): CompanionCodSettings {
  const r = rec(raw);
  const d = WORDPRESS_COMPANION_DEFAULTS.cod;
  // Legacy boolean shape: {enabled:false} meant popup off, native on.
  const mode = codMode(
    r.mode ?? r.checkoutMode,
    r.enabled === false ? 'native' : d.mode,
  );
  const upsell = rec(r.upsell);
  const variantId =
    typeof upsell.variantId === 'string' || typeof upsell.variantId === 'number'
      ? String(upsell.variantId).trim().slice(0, 64)
      : '';
  return {
    mode,
    popupEnabled: mode !== 'native',
    nativeEnabled: mode !== 'cod_popup',
    failClosed: r.failClosed === true,
    districtField: fieldMode(r.districtField ?? r.district),
    thanaField: fieldMode(r.thanaField ?? r.thana),
    upsell: {
      enabled: upsell.enabled === true,
      variantId: variantId || null,
      label: str(upsell.label, 120),
    },
  };
}

/** https absolute URL, or a same-shop relative path. Anything else: ''. */
function safeUrl(v: unknown): string {
  const s = str(v, 1000);
  if (!s) return '';
  if (/^\/(?!\/)/.test(s)) return s;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' ? u.toString() : '';
  } catch {
    return '';
  }
}

function normalizeThankYouUpsell(raw: unknown): CompanionThankYouUpsell | null {
  const r = rec(raw);
  const title = str(r.title, 160);
  const url = safeUrl(r.url);
  if (!title || !url) return null; // no destination = dead UI
  const price = typeof r.price === 'number' ? r.price : Number(r.price);
  const compareAt =
    typeof r.compareAtPrice === 'number'
      ? r.compareAtPrice
      : Number(r.compareAtPrice);
  return {
    title,
    url,
    price: Number.isFinite(price) && price > 0 ? price : null,
    compareAtPrice:
      Number.isFinite(compareAt) && compareAt > 0 ? compareAt : null,
    imageUrl: safeUrl(r.imageUrl) || null,
    variantId: str(r.variantId, 64) || null,
  };
}

/**
 * Thank-you/order-status config (Shopify app normalizeThankYouConfig
 * mirror): support / delivery / tracking / upsell content is
 * tenant-configured only — absent means empty/hidden, never a
 * hardcoded merchant claim. `supportPhoneFallback` is the
 * order-restriction support phone tenants already set.
 */
export function normalizeCompanionThankYou(
  raw: unknown,
  supportPhoneFallback = '',
): CompanionThankYouSettings {
  const r = rec(raw);
  const d = WORDPRESS_COMPANION_DEFAULTS.thankYou;
  const upsellsRaw = Array.isArray(r.upsells)
    ? r.upsells
    : Array.isArray(r.upsellProducts)
      ? r.upsellProducts
      : [];
  const upsells = upsellsRaw
    .map(normalizeThankYouUpsell)
    .filter((u): u is CompanionThankYouUpsell => u !== null)
    .slice(0, 4);
  // Tracking template may carry {order}/{confirmation}/{shop}; the
  // literal template must itself be https (placeholders are
  // URL-encoded at substitution time in the app).
  const trackingTemplate = str(r.trackingUrlTemplate ?? r.trackingUrl, 1000);
  const trackingOk = /^https:\/\/[^\s]+$/i.test(
    trackingTemplate.replace(/\{(order|confirmation|shop)\}/g, 'x'),
  );
  const supportEmail = str(r.supportEmail, 160);
  return {
    enabled: r.enabled !== false,
    heading: str(r.heading, 120),
    showCodAmount: r.showCodAmount !== false,
    codMessage: str(r.codMessage, 500) || d.codMessage,
    codReminder: str(r.codReminder, 500) || d.codReminder,
    manualPaymentIsCod: r.manualPaymentIsCod !== false,
    deliveryGuidance: str(r.deliveryGuidance ?? r.deliveryMessage, 500),
    supportPhone: str(r.supportPhone, 32) || str(supportPhoneFallback, 32),
    supportWhatsapp: str(r.supportWhatsapp ?? r.whatsapp, 32),
    supportEmail: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(supportEmail)
      ? supportEmail
      : '',
    supportHours: str(r.supportHours, 120),
    trackingUrlTemplate: trackingOk ? trackingTemplate : '',
    trackingLabel: str(r.trackingLabel, 80) || d.trackingLabel,
    upsellHeading: str(r.upsellHeading, 120) || d.upsellHeading,
    upsells,
  };
}

/**
 * One settings section merged across the companion containers a
 * tenant row may carry, lowest precedence first: the historical
 * wordpressCompanion, then companion, then shopifyCompanion. A
 * section set only under wordpressCompanion (every existing tenant)
 * is read unchanged; Shopify-specific cod/thankYou written under
 * shopifyCompanion win field-by-field without hiding the shared
 * guard settings beside them.
 */
function mergedSection(
  root: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const containers = [
    rec(root.wordpressCompanion),
    rec(root.companion),
    rec(root.shopifyCompanion),
  ];
  if (!containers.some((c) => Object.keys(c).length > 0)) {
    // No wrapper at all: the caller passed the companion object itself.
    return rec(root[key]);
  }
  return Object.assign({}, ...containers.map((c) => rec(c[key])));
}

/** Normalize blockSettings.data (or a companion object itself) safely. */
export function normalizeWordpressCompanion(
  blockData: unknown,
): WordpressCompanionSettings {
  const root = rec(blockData);
  const d = WORDPRESS_COMPANION_DEFAULTS;
  const r = mergedSection(root, 'orderRestriction');
  const codCeiling = mergedSection(root, 'codCeiling');
  const maxAmount =
    typeof codCeiling.maxAmount === 'number' &&
    Number.isFinite(codCeiling.maxAmount)
      ? Math.max(0, codCeiling.maxAmount)
      : d.codCeiling.maxAmount;
  const supportPhone = str(r.supportPhone, 32);
  // cod/thankYou may also sit at the top level of blockSettings.data
  // (the app accepts raw.cod/raw.thankYou); container sections win.
  const codRaw = { ...rec(root.cod), ...mergedSection(root, 'cod') };
  const codPopupRaw = mergedSection(root, 'codPopup');
  const thankYouRaw = {
    ...rec(root.thankYou),
    ...mergedSection(root, 'thankYou'),
  };
  return {
    orderRestriction: {
      enabled: bool(r.enabled, d.orderRestriction.enabled),
      mode: r.mode === 'site_only' ? 'site_only' : 'global',
      maxOrders: posInt(r.maxOrders, d.orderRestriction.maxOrders, 1000),
      timeWindowMinutes: posInt(
        r.timeWindowMinutes,
        d.orderRestriction.timeWindowMinutes,
        60 * 24 * 365,
      ),
      message: str(r.message, 500),
      supportPhone,
    },
    incompleteCapture: {
      enabled: bool(mergedSection(root, 'incompleteCapture').enabled, true),
    },
    phoneValidation: {
      enabled: bool(mergedSection(root, 'phoneValidation').enabled, true),
    },
    codCeiling: { enabled: bool(codCeiling.enabled, false), maxAmount },
    cod: normalizeCompanionCod(
      Object.keys(codRaw).length > 0 ? codRaw : codPopupRaw,
    ),
    thankYou: normalizeCompanionThankYou(thankYouRaw, supportPhone),
  };
}

export interface RestrictionVerdict {
  allowed: boolean;
  enabled: boolean;
  mode: 'global' | 'site_only';
  /** Present when refused: phone_blocked|ip_blocked|account_suspended|
   *  order_restriction|ip_order_restriction. */
  reason?: string;
  message?: string;
  supportPhone?: string;
  /** site_only: plugin must still apply its local count check. */
  deferToSite?: boolean;
  maxOrders: number;
  timeWindowMinutes: number;
}

const MAX_ITEMS = 50;

@Injectable()
export class StoreBridgeCompanionService {
  constructor(
    private readonly blockedEntries: BlockedEntriesService,
    private readonly customers: CustomersService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
  ) {
    this.pinnedRepo = database
      ? new StoresPinnedDrizzleRepository(database)
      : undefined;
  }

  private readonly pinnedRepo?: StoresPinnedDrizzleRepository;

  private pinned() {
    return selectStoresPinned(this.pinnedRepo);
  }

  async settings(): Promise<WordpressCompanionSettings> {
    const pinned = this.pinned();
    const row = await pinned.repository.read(pinned.tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT b.data FROM "BlockSettings" b WHERE b.tenant_id = $1 ' +
          "AND b.id = 'singleton' LIMIT 1",
        [pinned.tenantId],
      );
      return rows[0] ?? null;
    });
    return normalizeWordpressCompanion(row?.data ?? {});
  }

  /**
   * Restriction verdict for one checkout attempt. Caller (controller) has
   * authenticated the store and entered the tenant context.
   */
  async restrictionCheck(
    phone: string,
    ip: string,
  ): Promise<RestrictionVerdict> {
    const s = await this.settings();
    const r = s.orderRestriction;
    const base: RestrictionVerdict = {
      allowed: true,
      enabled: r.enabled,
      mode: r.mode,
      maxOrders: r.maxOrders,
      timeWindowMinutes: r.timeWindowMinutes,
    };
    const refuse = (reason: string): RestrictionVerdict => ({
      ...base,
      allowed: false,
      reason,
      ...(r.message ? { message: r.message } : {}),
      ...(r.supportPhone ? { supportPhone: r.supportPhone } : {}),
    });

    // Manual/auto blocks are global in BOTH modes.
    const normalized = phone ? normalizePhone(phone) : null;
    if (ip && (await this.blockedEntries.findOrderBlockedIp(ip))) {
      return refuse('ip_blocked');
    }
    if (normalized) {
      if (await this.blockedEntries.findBlockedPhone(normalized)) {
        return refuse('phone_blocked');
      }
      if (await this.customers.isPhoneBlocked(normalized)) {
        return refuse('account_suspended');
      }
    }

    if (!r.enabled) return base;
    if (r.mode === 'site_only') {
      // Count judgment is the plugin's, against WP-local orders.
      return { ...base, deferToSite: true };
    }

    // Global: count the tenant's full SALE order list in the window.
    // Phone identity covers customer link, guest snapshot and the
    // order-owned customerPhone snapshot (external ingest writes the
    // snapshot; countPhoneOrders alone would miss those orders).
    const since = new Date(Date.now() - r.timeWindowMinutes * 60_000);
    if (normalized) {
      const pinned = this.pinned();
      const count = await pinned.repository.read(
        pinned.tenantId,
        async (tx) => {
          const rows = await tx.query(
            'SELECT COUNT(*)::int AS c FROM "Order" o ' +
              'LEFT JOIN "CustomerProfile" cp ON cp.tenant_id = $1 ' +
              'AND cp.id = o."customerId" ' +
              'WHERE o.tenant_id = $1 AND o."createdAt" >= ' +
              "($2::timestamptz AT TIME ZONE 'UTC') AND o.kind = 'SALE' " +
              'AND (cp.phone = ANY($3::text[]) OR ' +
              'o."guestPhone" = ANY($3::text[]) OR ' +
              'o."customerPhone" = ANY($3::text[]))',
            [pinned.tenantId, since.toISOString(), phoneVariants(normalized)],
          );
          return Number(rows[0]?.c ?? 0);
        },
      );
      if (count >= r.maxOrders) return refuse('order_restriction');
    }
    if (ip) {
      const pinned = this.pinned();
      const ipCount = await pinned.repository.read(
        pinned.tenantId,
        async (tx) => {
          const rows = await tx.query(
            'SELECT COUNT(*)::int AS c FROM "Order" o ' +
              'WHERE o.tenant_id = $1 AND o."createdAt" >= ' +
              "($2::timestamptz AT TIME ZONE 'UTC') AND o.kind = 'SALE' " +
              'AND o."ipAddress" = $3',
            [pinned.tenantId, since.toISOString(), ip],
          );
          return Number(rows[0]?.c ?? 0);
        },
      );
      if (ipCount >= r.maxOrders) return refuse('ip_order_restriction');
    }
    return base;
  }

  /**
   * Incomplete-checkout capture / completion. Body is already
   * signature-verified by the controller; every field is re-validated
   * here (the plugin is a client, never trusted for shape).
   */
  async incompleteOrder(
    storeId: string,
    rawBody: unknown,
  ): Promise<{ accepted: boolean; status: string }> {
    const body = rec(rawBody);
    const action = str(body.action, 16) || 'capture';
    const phoneRaw = str(body.phone, 32);
    const normalized = phoneRaw ? normalizePhone(phoneRaw) : null;
    const clientFp = str(body.fingerprint, 128).replace(
      /[^A-Za-z0-9._:-]/g,
      '',
    );
    // Namespace by store so two sites of one tenant never share a lead.
    const fingerprint = clientFp ? `wp:${storeId}:${clientFp}` : null;

    if (action === 'complete') {
      // Self-purchase: close matching PENDING leads as SUPERSEDED.
      if (!fingerprint && !normalized) {
        return { accepted: false, status: 'no_identity' };
      }
      const pinned = this.pinned();
      const count = await pinned.repository.write(
        pinned.tenantId,
        async (tx) => {
          const rows = await tx.query(
            'UPDATE "CheckoutLead" l SET status = $4, ' +
              '"updatedAt" = (now() AT TIME ZONE \'UTC\') ' +
              'WHERE l.tenant_id = $1 AND l.status = $5 AND ' +
              '(($2::text IS NOT NULL AND l.fingerprint = $2) OR ' +
              '($3::text IS NOT NULL AND l.phone = $3)) RETURNING l.id',
            [pinned.tenantId, fingerprint, normalized, 'SUPERSEDED', 'PENDING'],
          );
          return rows.length;
        },
      );
      return { accepted: true, status: `superseded:${count}` };
    }
    if (action !== 'capture') {
      throw new BadRequestException('Unknown action');
    }

    const s = await this.settings();
    if (!s.incompleteCapture.enabled) {
      return { accepted: false, status: 'incomplete_capture_disabled' };
    }
    if (!normalized) {
      // Jannat/WooMate rule: never capture without a valid BD mobile.
      return { accepted: false, status: 'invalid_phone' };
    }

    const itemsRaw = Array.isArray(body.items) ? body.items : [];
    const items = itemsRaw.slice(0, MAX_ITEMS).map((it) => {
      const o = rec(it);
      return {
        id: str(o.id, 128) || undefined,
        sku: str(o.sku, 128) || undefined,
        name: str(o.name, 256) || undefined,
        price:
          typeof o.price === 'number' && Number.isFinite(o.price)
            ? o.price
            : undefined,
        quantity: posInt(o.quantity, 1, 10000),
      };
    });
    const address = rec(body.address);
    const data = {
      phone: normalized,
      name: str(body.name, 256) || null,
      email: str(body.email, 320) || null,
      address: {
        line1: str(address.line1, 512),
        line2: str(address.line2, 512),
        city: str(address.city, 128),
        district: str(address.district, 128),
        postcode: str(address.postcode, 32),
        country: str(address.country, 64) || 'BD',
      },
      items,
      payload: {
        source: 'wordpress_companion',
        storeId,
        url: str(body.url, 2048) || undefined,
        externalOrderId: str(body.externalOrderId, 64) || undefined,
      },
      paymentMethod: str(body.paymentMethod, 64) || null,
      ctxId: str(body.ctxId, 128) || null,
    };

    const pinned = this.pinned();
    const leadParams = [
      data.phone,
      data.name,
      data.email,
      JSON.stringify(data.address),
      JSON.stringify(data.items),
      JSON.stringify(data.payload),
      data.paymentMethod,
      data.ctxId,
    ];
    if (fingerprint) {
      const existing = await pinned.repository.read(
        pinned.tenantId,
        async (tx) => {
          const rows = await tx.query(
            'SELECT l.id FROM "CheckoutLead" l WHERE l.tenant_id = $1 ' +
              'AND l.fingerprint = $2 AND l.status = $3 LIMIT 1',
            [pinned.tenantId, fingerprint, 'PENDING'],
          );
          return rows[0] ?? null;
        },
      );
      if (existing) {
        await pinned.repository.write(pinned.tenantId, async (tx) => {
          await tx.query(
            'UPDATE "CheckoutLead" l SET phone = $3, name = $4, email = $5, ' +
              'address = $6::jsonb, items = $7::jsonb, payload = $8::jsonb, ' +
              '"paymentMethod" = $9, "ctxId" = $10, ' +
              '"lastSeenAt" = (now() AT TIME ZONE \'UTC\'), ' +
              'occurrences = l.occurrences + 1, ' +
              '"updatedAt" = (now() AT TIME ZONE \'UTC\') ' +
              'WHERE l.tenant_id = $1 AND l.id = $2',
            [pinned.tenantId, existing.id, ...leadParams],
          );
        });
        return { accepted: true, status: 'updated' };
      }
    }
    await pinned.repository.write(pinned.tenantId, async (tx) => {
      await tx.query(
        'INSERT INTO "CheckoutLead" (tenant_id, id, phone, name, email, ' +
          'address, items, payload, "paymentMethod", "ctxId", fingerprint, ' +
          'status, occurrences, "firstSeenAt", "lastSeenAt", "createdAt", ' +
          '"updatedAt") VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, ' +
          "$8::jsonb, $9, $10, $11, 'PENDING', 1, " +
          "(now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'), " +
          "(now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))",
        [pinned.tenantId, randomUUID(), ...leadParams, fingerprint],
      );
    });
    return { accepted: true, status: 'created' };
  }
}
