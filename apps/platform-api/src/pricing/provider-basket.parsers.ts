/**
 * Provider-basket API response parsers — pure functions, no network.
 *
 * Each provider publishes its catalogue in a different shape, and two of the
 * three need a token the operator supplies (2B console stores it; this
 * module never holds credentials). The parsers extract ONE number: the
 * monthly price of the reference spec the caller names. Everything else
 * (currency, FX conversion, storage) is the caller's job — see
 * `provider-basket.service.ts`.
 *
 * Shapes (verified against the providers' public docs 2026-12-01):
 * - Hetzner: GET https://api.hetzner.cloud/v1/pricing (Bearer token).
 *   `{ pricing: { server_types: [{ server_type: { name }, prices:
 *   [{ location, price_monthly: { net, gross }, price_hourly }] }] } }`.
 *   Prices are strings; the response carries NO currency field — the
 *   account currency applies (EUR for EU accounts). The parser returns
 *   the NET monthly price: VAT is handled separately by the engine's
 *   vatMode, and a business cost basis must never include VAT.
 * - DigitalOcean: GET https://api.digitalocean.com/v2/sizes (Bearer token).
 *   `{ sizes: [{ slug, price_monthly, price_hourly, ... }] }` — prices in
 *   USD, numbers.
 * - Vultr: GET https://api.vultr.com/v2/plans (public, no auth).
 *   `{ plans: [{ id, type, price_per_month, ... }] }` — prices in USD,
 *   numbers.
 *
 * All three return `null` when the named spec is absent or the payload is
 * malformed — never throw. A missing spec is a data problem (the provider
 * renamed a plan), not a crash; the fetcher records it as a failed fetch.
 */

/** Monthly NET price of a Hetzner server type, or null when not found. */
export function parseHetznerPricing(
  payload: unknown,
  serverTypeName: string,
): number | null {
  const root = payload as any;
  const serverTypes: unknown[] = root?.pricing?.server_types;
  if (!Array.isArray(serverTypes)) return null;
  const match = serverTypes.find(
    (entry: any) => entry?.server_type?.name === serverTypeName,
  ) as any;
  const price = match?.prices?.[0]?.price_monthly?.net;
  if (price === undefined || price === null) return null;
  const value = typeof price === 'string' ? Number(price) : Number(price);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Monthly price of a DigitalOcean size slug, or null when not found. */
export function parseDigitalOceanSizes(
  payload: unknown,
  slug: string,
): number | null {
  const root = payload as any;
  const sizes: unknown[] = root?.sizes;
  if (!Array.isArray(sizes)) return null;
  const match = sizes.find((size: any) => size?.slug === slug) as any;
  const value = Number(match?.price_monthly);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Monthly price of a Vultr plan id, or null when not found. */
export function parseVultrPlans(payload: unknown, planId: string): number | null {
  const root = payload as any;
  const plans: unknown[] = root?.plans;
  if (!Array.isArray(plans)) return null;
  const match = plans.find((plan: any) => plan?.id === planId) as any;
  const value = Number(match?.price_per_month);
  return Number.isFinite(value) && value > 0 ? value : null;
}
