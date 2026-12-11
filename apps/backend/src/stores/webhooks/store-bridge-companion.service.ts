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
 * Settings live in blockSettings.data.wordpressCompanion (JSON, no
 * migration); normalizeWordpressCompanion is the single shape authority
 * shared by the config projection and this service.
 */
import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { BlockedEntriesService } from '../../blocked-entries/blocked-entries.service';
import { CustomersService } from '../../customers/customers.service';
import {
  normalizePhone,
  phoneVariants,
} from '../../common/utils/phone-utils';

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

/** Normalize blockSettings.data (or its wordpressCompanion key) safely. */
export function normalizeWordpressCompanion(
  blockData: unknown,
): WordpressCompanionSettings {
  const root = rec(blockData);
  const wc = rec(root.wordpressCompanion ?? root);
  const d = WORDPRESS_COMPANION_DEFAULTS;
  const r = rec(wc.orderRestriction);
  const cod = rec(wc.codCeiling);
  const maxAmount =
    typeof cod.maxAmount === 'number' && Number.isFinite(cod.maxAmount)
      ? Math.max(0, cod.maxAmount)
      : d.codCeiling.maxAmount;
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
      supportPhone: str(r.supportPhone, 32),
    },
    incompleteCapture: {
      enabled: bool(rec(wc.incompleteCapture).enabled, true),
    },
    phoneValidation: {
      enabled: bool(rec(wc.phoneValidation).enabled, true),
    },
    codCeiling: { enabled: bool(cod.enabled, false), maxAmount },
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
    private readonly prisma: PrismaService,
    private readonly blockedEntries: BlockedEntriesService,
    private readonly customers: CustomersService,
  ) {}

  async settings(): Promise<WordpressCompanionSettings> {
    const row = await this.prisma.blockSettings.findFirst({
      where: { id: 'singleton' },
      select: { data: true },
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
      const count = await this.prisma.order.count({
        where: {
          createdAt: { gte: since },
          kind: 'SALE',
          // All stored forms (+880…/880…/01…) — legacy rows use each.
          OR: [
            { customer: { phone: { in: phoneVariants(normalized) } } },
            { guestPhone: { in: phoneVariants(normalized) } },
            { customerPhone: { in: phoneVariants(normalized) } },
          ],
        },
      });
      if (count >= r.maxOrders) return refuse('order_restriction');
    }
    if (ip) {
      const ipCount = await this.prisma.order.count({
        where: { createdAt: { gte: since }, kind: 'SALE', ipAddress: ip },
      });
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
      const where: Record<string, unknown>[] = [];
      if (fingerprint) where.push({ fingerprint });
      if (normalized) where.push({ phone: normalized });
      if (!where.length) return { accepted: false, status: 'no_identity' };
      const res = await this.prisma.checkoutLead.updateMany({
        where: { status: 'PENDING', OR: where },
        data: { status: 'SUPERSEDED' },
      });
      return { accepted: true, status: `superseded:${res.count}` };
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

    if (fingerprint) {
      const existing = await this.prisma.checkoutLead.findFirst({
        where: { fingerprint, status: 'PENDING' },
        select: { id: true },
      });
      if (existing) {
        await this.prisma.checkoutLead.update({
          where: { id: existing.id },
          data: {
            ...data,
            lastSeenAt: new Date(),
            occurrences: { increment: 1 },
          },
        });
        return { accepted: true, status: 'updated' };
      }
    }
    await this.prisma.checkoutLead.create({
      data: {
        ...data,
        fingerprint,
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
      },
    });
    return { accepted: true, status: 'created' };
  }
}
