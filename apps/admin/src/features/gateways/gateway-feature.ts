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
  const api: Record<string, string> = {
    bkash_pgw: 'gateway_bkash', bkash_api: 'gateway_bkash',
    nagad_api: 'gateway_nagad', nagad_pgw: 'gateway_nagad',
    rocket_api: 'gateway_rocket', rocket_pgw: 'gateway_rocket',
    sslcommerz: 'gateway_sslcommerz', surjopay: 'gateway_surjopay',
    aamarpay: 'gateway_aamarpay', piprapay: 'gateway_piprapay',
  }
  return api[code] ?? 'gateway_manual'
}

export function paymentOptionFeatureFor(type: string | null | undefined): string | null {
  return String(type ?? '').toUpperCase() === 'CASH_ON_DELIVERY' ? 'gateway_cod' : null
}
