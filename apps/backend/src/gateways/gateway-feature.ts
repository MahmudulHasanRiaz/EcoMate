/**
 * Packaging classification for payment gateways (2026-12-10 feature
 * packaging): Manual Gateway and COD are separate unlock features;
 * API gateways are per-provider add-ons. A manual bKash/Nagad/Rocket
 * wallet is therefore gateway_manual, NOT gateway_bkash/_nagad — those
 * keys belong to the API integrations (bkash_pgw, future Nagad API).
 */
export interface GatewayLike {
  code?: string | null;
  type?: string | null;
  paymentOptionType?: string | null;
}

const API_GATEWAY_FEATURES: Record<string, string> = {
  bkash_pgw: 'gateway_bkash',
  bkash_api: 'gateway_bkash',
  nagad_api: 'gateway_nagad',
  nagad_pgw: 'gateway_nagad',
  rocket_api: 'gateway_rocket',
  rocket_pgw: 'gateway_rocket',
  sslcommerz: 'gateway_sslcommerz',
  surjopay: 'gateway_surjopay',
  aamarpay: 'gateway_aamarpay',
  piprapay: 'gateway_piprapay',
};

export function gatewayFeatureFor(gateway: GatewayLike): string {
  const code = String(gateway.code ?? '').trim().toLowerCase();
  const type = String(gateway.type ?? '').trim().toLowerCase();
  const option = String(gateway.paymentOptionType ?? '').trim().toUpperCase();
  if (code === 'cash' || code === 'cod' || type === 'cash' || option === 'CASH_ON_DELIVERY') {
    return 'gateway_cod';
  }
  if (API_GATEWAY_FEATURES[code]) return API_GATEWAY_FEATURES[code];
  // Manual wallets, bank transfer and merchant-created custom gateways
  // are the Manual Gateway feature. An unknown code with no API
  // provider key is treated as manual (fail-closed under that unlock)
  // rather than ungated.
  return 'gateway_manual';
}

/** Feature for a payment option itself; FULL/PARTIAL are containers
 *  whose gateways carry their own features, so only COD is gated. */
export function paymentOptionFeatureFor(type: string | null | undefined): string | null {
  return String(type ?? '').toUpperCase() === 'CASH_ON_DELIVERY' ? 'gateway_cod' : null;
}

/** PipraPay is config-gated: unconfigured (no base URL / API key) it
 *  must stay hidden from customers even when enabled+entitled. */
export function isPipraPayConfigured(credentials: unknown): boolean {
  if (!credentials || typeof credentials !== 'object') return false;
  const c = credentials as Record<string, unknown>;
  const baseUrl = typeof c.baseUrl === 'string' ? c.baseUrl.trim() : '';
  const apiKey = typeof c.apiKey === 'string' ? c.apiKey.trim() : '';
  if (!baseUrl || !apiKey) return false;
  // Credentials are encrypted at rest (enc:v1:…); the URL itself is
  // validated after decryption in PipraPayService, fail-closed there.
  if (baseUrl.startsWith('enc:v1:')) return true;
  try {
    const url = new URL(baseUrl);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}
