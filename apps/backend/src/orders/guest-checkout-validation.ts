/**
 * Guest/customer checkout parity validation (landing + custom website +
 * storefront all POST /orders as non-staff).
 *
 * The storefront form enforces the tenant's checkout configuration in
 * the UI (required district/thana/email, enabled payment options and
 * gateways). A custom landing bridge or a custom-website client must
 * not be able to bypass that configuration by posting directly, so
 * the same rules are re-checked here, server-side. Staff creates and
 * external-store ingest are exempt (callers gate on that) — staff may
 * legitimately take a phone order with partial details, and external
 * orders already exist on the external store (BR-13).
 *
 * Pure functions: the service fetches the rows/settings, these decide.
 */
import { gatewayFeatureFor, isPipraPayConfigured } from '../gateways/gateway-feature';

export interface CheckoutFieldSettings {
  districtRequired: boolean;
  thanaRequired: boolean;
  emailRequired: boolean;
}

export interface GuestCheckoutFields {
  guestName?: string | null;
  guestPhone?: string | null;
  guestEmail?: string | null;
  district?: string | null;
  thana?: string | null;
  shippingAddress?: Record<string, unknown> | null;
  /** Logged-in customer: name/phone come from the profile, not the DTO. */
  isCustomer: boolean;
}

function text(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** Returns an error message, or null when the fields satisfy config. */
export function guestCheckoutFieldError(
  fields: GuestCheckoutFields,
  settings: CheckoutFieldSettings,
): string | null {
  const addr = fields.shippingAddress ?? {};
  if (!fields.isCustomer) {
    if (!text(fields.guestName)) return 'Name is required';
    if (!text(fields.guestPhone)) return 'Phone number is required';
  }
  if (!text(addr.fullAddress) && !text(addr.address)) {
    return 'Delivery address is required';
  }
  const district = text(fields.district) || text(addr.district) || text(addr.city);
  if (settings.districtRequired && !district) return 'District is required';
  const thana = text(fields.thana) || text(addr.thana);
  if (settings.thanaRequired && !thana) return 'Thana is required';
  if (settings.emailRequired && !text(fields.guestEmail)) {
    return 'Email is required';
  }
  return null;
}

export interface PaymentOptionRow {
  type: string;
  enabled: boolean;
}

export interface GatewayRow {
  code: string;
  enabled: boolean;
  paymentOptionType: string;
  type?: string | null;
  credentials?: unknown;
}

/** Landing/legacy clients send 'cod'; the seeded gateway code is 'cash'. */
export function normalizeGatewayCode(code: string): string {
  const c = code.trim().toLowerCase();
  return c === 'cod' ? 'cash' : c;
}

/**
 * Validate the payment selection against tenant configuration.
 * Absent paymentOptionType defaults to Cash on Delivery (the historic
 * guest default) and is validated as such. A supplied gateway must be
 * an enabled gateway configured for the chosen payment option;
 * FULL/PARTIAL payment require one. Returns error or null.
 */
export function guestPaymentError(input: {
  paymentOptionType?: string | null;
  gatewayCode?: string | null;
  options: PaymentOptionRow[];
  gateways: GatewayRow[];
  /** Packaging entitlement check; absent only in unit constructions
   *  (production wires the global FeatureFlagsService). When present,
   *  a missing feature fails closed. */
  canUseFeature?: (feature: string) => boolean;
}): string | null {
  const type = input.paymentOptionType || 'CASH_ON_DELIVERY';
  // COD is its own unlock feature (gateway_cod).
  if (type === 'CASH_ON_DELIVERY' && input.canUseFeature && !input.canUseFeature('gateway_cod')) {
    return 'Selected payment option is not available';
  }
  const option = input.options.find((o) => o.type === type);
  // No row = never configured = enabled (matches the public checkout
  // config projection, which defaults every option to true).
  if (option && !option.enabled) {
    return 'Selected payment option is not available';
  }
  const code = input.gatewayCode ? normalizeGatewayCode(input.gatewayCode) : '';
  if (!code) {
    return type === 'CASH_ON_DELIVERY'
      ? null
      : 'A payment gateway is required for online payment';
  }
  const gateway = input.gateways.find(
    (g) => normalizeGatewayCode(g.code) === code,
  );
  if (!gateway || !gateway.enabled) {
    return 'Selected payment gateway is not available';
  }
  if (gateway.paymentOptionType !== type) {
    return 'Selected payment gateway does not support this payment option';
  }
  if (input.canUseFeature) {
    if (!input.canUseFeature(gatewayFeatureFor(gateway))) {
      return 'Selected payment gateway is not available';
    }
    if (gateway.code === 'piprapay' && !isPipraPayConfigured(gateway.credentials)) {
      return 'Selected payment gateway is not available';
    }
  }
  return null;
}
