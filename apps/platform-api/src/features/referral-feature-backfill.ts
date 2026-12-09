/**
 * Referral flag consolidation backfill — pure classification logic.
 *
 * The referral feature once had two flags: `storefront_referral` (the
 * add-on grant) and `admin_referrals` (an INITIAL catalogue key). The
 * code now uses only `storefront_referral`, so a tenant whose effective
 * features contain `admin_referrals` but not `storefront_referral`
 * silently loses referral access. This module classifies every tenant
 * and every feature SOURCE (plan version / add-on / feature-unlock
 * purchase) so the backfill script can report conflicts and, only on
 * explicit --apply, rewrite the legacy key to the consolidated one in
 * the source rows themselves (never a per-tenant shadow grant, never a
 * billing change: no add-on is attached, no price is touched).
 *
 * A source is safe to rewrite only when EVERY tenant receiving
 * `admin_referrals` from it either already holds `storefront_referral`
 * or holds its dependency `storefront`. Otherwise the source is a
 * conflict for a human decision — granting a storefront-dependent
 * feature to a tenant without storefront would be a wrong grant.
 */

export const LEGACY_REFERRAL_FEATURE = 'admin_referrals';
export const REFERRAL_FEATURE = 'storefront_referral';
export const REFERRAL_DEPENDENCY = 'storefront';

export type ReferralSourceKind = 'planVersion' | 'addOn' | 'unlockPurchase';

export interface ReferralSource {
  kind: ReferralSourceKind;
  id: string;
  label: string;
  features: string[];
  /** Tenants effectively receiving this source's features right now. */
  tenantIds: string[];
}

export interface ReferralTenant {
  id: string;
  slug: string;
  status: string;
  effectiveFeatures: string[];
}

export type TenantVerdict =
  | 'ok'
  | 'grant_candidate'
  | 'conflict_no_storefront'
  | 'skipped_closed';

export interface TenantClassification {
  tenantId: string;
  slug: string;
  verdict: TenantVerdict;
  detail: string;
}

export interface SourceClassification {
  kind: ReferralSourceKind;
  id: string;
  label: string;
  /** Rewrite admin_referrals -> storefront_referral in this source. */
  action: 'rewrite' | 'conflict' | 'none';
  detail: string;
  /** Feature list after rewrite (only when action === 'rewrite'). */
  nextFeatures?: string[];
}

export interface BackfillReport {
  tenants: TenantClassification[];
  sources: SourceClassification[];
  summary: Record<TenantVerdict, number> & {
    sourcesToRewrite: number;
    sourceConflicts: number;
  };
}

const CLOSED_STATUSES = new Set(['DELETED', 'CANCELLED', 'CANCELED']);

export function classifyReferralBackfill(
  tenants: ReferralTenant[],
  sources: ReferralSource[],
): BackfillReport {
  const byId = new Map(tenants.map((t) => [t.id, t]));
  const tenantRows: TenantClassification[] = tenants.map((tenant) => {
    const features = new Set(tenant.effectiveFeatures);
    if (CLOSED_STATUSES.has(tenant.status.toUpperCase())) {
      return {
        tenantId: tenant.id,
        slug: tenant.slug,
        verdict: 'skipped_closed' as const,
        detail: `status ${tenant.status}`,
      };
    }
    if (features.has(REFERRAL_FEATURE) || !features.has(LEGACY_REFERRAL_FEATURE)) {
      return {
        tenantId: tenant.id,
        slug: tenant.slug,
        verdict: 'ok' as const,
        detail: features.has(LEGACY_REFERRAL_FEATURE)
          ? 'holds both keys; legacy key is stale cleanup only'
          : 'no legacy key',
      };
    }
    if (!features.has(REFERRAL_DEPENDENCY)) {
      return {
        tenantId: tenant.id,
        slug: tenant.slug,
        verdict: 'conflict_no_storefront' as const,
        detail:
          'holds admin_referrals without storefront; granting ' +
          'storefront_referral would break its dependency — Boss/operator decision',
      };
    }
    return {
      tenantId: tenant.id,
      slug: tenant.slug,
      verdict: 'grant_candidate' as const,
      detail: 'holds admin_referrals + storefront, missing storefront_referral',
    };
  });
  const verdictOf = new Map(tenantRows.map((r) => [r.tenantId, r.verdict]));

  const sourceRows: SourceClassification[] = sources
    .filter((s) => s.features.includes(LEGACY_REFERRAL_FEATURE))
    .map((source) => {
      const receivers = source.tenantIds
        .map((id) => byId.get(id))
        .filter((t): t is ReferralTenant => !!t)
        .filter((t) => verdictOf.get(t.id) !== 'skipped_closed');
      const blockers = receivers.filter(
        (t) => verdictOf.get(t.id) === 'conflict_no_storefront',
      );
      if (blockers.length > 0) {
        return {
          kind: source.kind,
          id: source.id,
          label: source.label,
          action: 'conflict' as const,
          detail:
            `shared with tenant(s) lacking storefront: ` +
            blockers.map((t) => t.slug).join(', '),
        };
      }
      const nextFeatures = [
        ...new Set(
          source.features.map((f) =>
            f === LEGACY_REFERRAL_FEATURE ? REFERRAL_FEATURE : f,
          ),
        ),
      ];
      return {
        kind: source.kind,
        id: source.id,
        label: source.label,
        action: 'rewrite' as const,
        detail:
          receivers.length === 0
            ? 'no live tenant receives it; catalogue cleanup'
            : `rewrites for ${receivers.length} tenant(s)`,
        nextFeatures,
      };
    });

  const summary: BackfillReport['summary'] = {
    ok: 0,
    grant_candidate: 0,
    conflict_no_storefront: 0,
    skipped_closed: 0,
    sourcesToRewrite: sourceRows.filter((s) => s.action === 'rewrite').length,
    sourceConflicts: sourceRows.filter((s) => s.action === 'conflict').length,
  };
  for (const row of tenantRows) summary[row.verdict] += 1;
  return { tenants: tenantRows, sources: sourceRows, summary };
}
