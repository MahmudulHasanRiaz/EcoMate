/** Mirror of backend gateway-feature classification (packaging):
 *  Manual Gateway + COD are separate unlocks; API gateways are
 *  per-provider. Keep in sync with
 *  apps/backend/src/gateways/gateway-feature.ts. */
export function gatewayFeatureFor(g: {
  code?: string | null
  type?: string | null
  paymentOptionType?: string | null
}): string {
  const code = String(g.code ?? '').trim().toLowerCase()
  const type = String(g.type ?? '').trim().toLowerCase()
  const option = String(g.paymentOptionType ?? '').trim().toUpperCase()
  if (code === 'cash' || code === 'cod' || type === 'cash' || option === 'CASH_ON_DELIVERY') return 'gateway_cod'
  if (type === 'manual') return 'gateway_manual'
  // Seeded rows use plain codes (bkash/nagad/… — same map as the
  // Rust gateway_feature); *_api/*_pgw are legacy aliases. Plain
  // codes previously fell through to gateway_manual, so entitled
  // API gateways were filtered by the wrong entitlement.
  const api: Record<string, string> = {
    bkash: 'gateway_bkash', bkash_pgw: 'gateway_bkash', bkash_api: 'gateway_bkash',
    nagad: 'gateway_nagad', nagad_api: 'gateway_nagad', nagad_pgw: 'gateway_nagad',
    rocket: 'gateway_rocket', rocket_api: 'gateway_rocket', rocket_pgw: 'gateway_rocket',
    sslcommerz: 'gateway_sslcommerz', surjopay: 'gateway_surjopay',
    aamarpay: 'gateway_aamarpay', piprapay: 'gateway_piprapay',
  }
  return api[code] ?? 'gateway_manual'
}

export function paymentOptionFeatureFor(type: string | null | undefined): string | null {
  return String(type ?? '').toUpperCase() === 'CASH_ON_DELIVERY' ? 'gateway_cod' : null
}

/** Entitled providers that must be visible even before a gateway row
 *  exists for the tenant (honest unconfigured card; saving creates
 *  the row via PUT /gateways/:code upsert). Same entitlement keys
 *  Billing lists. */
export const ENTITLED_GATEWAY_CATALOGUE = [
  { code: 'bkash', name: 'bKash', type: 'api', feature: 'gateway_bkash' },
  { code: 'nagad', name: 'Nagad', type: 'api', feature: 'gateway_nagad' },
  { code: 'rocket', name: 'Rocket', type: 'api', feature: 'gateway_rocket' },
  { code: 'sslcommerz', name: 'SSLCommerz', type: 'api', feature: 'gateway_sslcommerz' },
  { code: 'surjopay', name: 'ShurjoPay', type: 'api', feature: 'gateway_surjopay' },
  { code: 'aamarpay', name: 'AamarPay', type: 'api', feature: 'gateway_aamarpay' },
  { code: 'piprapay', name: 'PipraPay', type: 'api', feature: 'gateway_piprapay' },
  { code: 'bank', name: 'Bank', type: 'manual', feature: 'gateway_manual' },
] as const

/** Full/Partial active with no enabled gateway = customers hit a
 *  dead payment option; surface it instead of silent ACTIVE. */
export function optionNeedsGatewayWarning(
  option: {
    type: string
    enabled: boolean
    gateways?: { enabled: boolean }[]
  },
  /** Enabled gateways on sibling online options (Partial rides Full). */
  siblingEnabledGateway = false,
): boolean {
  if (!option.enabled) return false
  if (option.type !== 'FULL_PAYMENT' && option.type !== 'PARTIAL_PAYMENT') return false
  if ((option.gateways ?? []).some((g) => g.enabled)) return false
  return !(option.type === 'PARTIAL_PAYMENT' && siblingEnabledGateway)
}
