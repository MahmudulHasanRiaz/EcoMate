// EcoMate store-bridge client — the SAME signed API the Woo companion uses
// (apps/backend/src/stores/webhooks/store-bridge.controller.ts on staging).
// No new EcoMate endpoints are invented here; every route below exists:
//   GET  /store-bridge/v1/contact-check      sig HMAC `${phone}.${ip}.${ts}`
//   GET  /store-bridge/v1/config             sig HMAC `config.{storeId}.{ts}`
//   GET  /store-bridge/v1/restriction-check  sig HMAC `restriction.{storeId}.{phone}.{ip}.{ts}`
//   POST /store-bridge/v1/tracking/events    sig HMAC `{storeId}.{ts}.` + rawBody
//   POST /store-bridge/v1/incomplete-orders  sig HMAC `incomplete.{storeId}.{ts}.` + rawBody
// Secret = the store's bridge/webhook secret, held ONLY on the app server,
// never sent to the browser/pixel/checkout extension.
import { createHmac } from 'node:crypto';

export function hmacHex(secret, message) {
  return createHmac('sha256', secret).update(message).digest('hex');
}

export function signContactCheck(secret, phone, ip, ts) {
  return hmacHex(secret, `${phone}.${ip}.${ts}`);
}
export function signConfig(secret, storeId, ts) {
  return hmacHex(secret, `config.${storeId}.${ts}`);
}
export function signRestriction(secret, storeId, phone, ip, ts) {
  return hmacHex(secret, `restriction.${storeId}.${phone ?? ''}.${ip ?? ''}.${ts}`);
}
export function signTracking(secret, storeId, ts, rawBody) {
  return createHmac('sha256', secret)
    .update(`${storeId}.${ts}.`)
    .update(rawBody)
    .digest('hex');
}
export function signIncomplete(secret, storeId, ts, rawBody) {
  return createHmac('sha256', secret)
    .update(`incomplete.${storeId}.${ts}.`)
    .update(rawBody)
    .digest('hex');
}

export class BridgeClient {
  /**
   * @param {{baseUrl:string, storeId:string, secret:string, fetchImpl?:Function, now?:Function}} opts
   * baseUrl = EcoMate tenant API origin, e.g. https://<tenant-host>/api
   * (the controller is mounted at store-bridge/v1 under the API prefix).
   */
  constructor({ baseUrl, storeId, secret, fetchImpl = fetch, now = () => Math.floor(Date.now() / 1000) }) {
    if (!baseUrl || !storeId || !secret) throw new Error('BridgeClient: baseUrl, storeId, secret required');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.storeId = storeId;
    this.secret = secret;
    this.fetchImpl = fetchImpl;
    this.now = now;
  }

  async #get(path, params) {
    const qs = new URLSearchParams(params).toString();
    const res = await this.fetchImpl(`${this.baseUrl}${path}?${qs}`, {
      headers: { accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`bridge ${path} HTTP ${res.status}`);
    return res.json();
  }

  async #post(path, bodyObj, sign) {
    const ts = String(this.now());
    const rawBody = JSON.stringify(bodyObj);
    const signature = sign(this.secret, this.storeId, ts, rawBody);
    const qs = new URLSearchParams({ storeId: this.storeId, timestamp: ts, signature }).toString();
    const res = await this.fetchImpl(`${this.baseUrl}${path}?${qs}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: rawBody,
    });
    if (!res.ok) throw new Error(`bridge ${path} HTTP ${res.status}`);
    return res.json();
  }

  /** {blocked:boolean, reasons:string[]} — manual phone/IP blocks. */
  contactCheck(phone, ip = '') {
    const ts = String(this.now());
    return this.#get('/store-bridge/v1/contact-check', {
      storeId: this.storeId, phone, ip, timestamp: ts,
      signature: signContactCheck(this.secret, phone, ip, ts),
    });
  }

  /** Non-secret tenant config (public pixel ids, entitlement, guard rules). */
  config() {
    const ts = String(this.now());
    return this.#get('/store-bridge/v1/config', {
      storeId: this.storeId, timestamp: ts,
      signature: signConfig(this.secret, this.storeId, ts),
    });
  }

  /** RestrictionVerdict {allowed, enabled, mode, reason?, message?, deferToSite?, maxOrders, timeWindowMinutes} */
  restrictionCheck(phone, ip = '') {
    const ts = String(this.now());
    return this.#get('/store-bridge/v1/restriction-check', {
      storeId: this.storeId, phone, ip, timestamp: ts,
      signature: signRestriction(this.secret, this.storeId, phone, ip, ts),
    });
  }

  /**
   * Server event into EcoMate's tracking pipeline. NOTE (tracking model):
   * this route is metered EcoMate-side, so it is NOT the default path for
   * pre-purchase server events — see events.mjs serverMode. Never Purchase.
   */
  trackingEvent(body) {
    if (body?.eventName === 'purchase' || body?.eventName === 'refund') {
      throw new Error('Shopify app must never send Purchase/Refund (EcoMate sends Purchase)');
    }
    return this.#post('/store-bridge/v1/tracking/events', body, signTracking);
  }

  /** Incomplete-checkout capture/complete into EcoMate CheckoutLead queue. */
  incompleteOrder(body) {
    return this.#post('/store-bridge/v1/incomplete-orders', body, signIncomplete);
  }
}
