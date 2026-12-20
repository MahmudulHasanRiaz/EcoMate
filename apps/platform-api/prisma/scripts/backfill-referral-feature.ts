/**
 * Backfill: referral flag consolidation (admin_referrals -> storefront_referral).
 *
 * SAFETY MODEL
 * ------------
 * 1. DRY-RUN BY DEFAULT. Without --apply this script only reads and
 *    prints a conflict report. Nothing is written.
 * 2. SOURCE-LEVEL REWRITE, NO NEW GRANTS. --apply rewrites the legacy
 *    key inside the rows that already grant it (PlanVersion.features,
 *    AddOn.features, applied FEATURE_UNLOCK purchase effect.features).
 *    No add-on is attached and no billing row is touched, so no tenant
 *    is charged and no tenant gains a feature they did not effectively
 *    hold under the old name.
 * 3. CONFLICTS ARE NEVER AUTO-RESOLVED. A source shared with a tenant
 *    that holds admin_referrals without its dependency `storefront`
 *    is reported and skipped, even under --apply.
 * 4. IDEMPOTENT. After a successful apply the legacy key is gone from
 *    rewritten sources; a re-run reports zero rewrites.
 * 5. The tenant registry (GET /internal/tenants/registry) recomputes
 *    effective features from plan + active add-ons + unlocks on its
 *    normal refresh, so rewritten sources take effect without a
 *    snapshot migration. Subscription.entitlementsSnapshot is NOT
 *    authoritative for feature checks and is left untouched.
 *
 * Usage (from apps/platform-api, PLATFORM_DATABASE_URL set):
 *   npx tsx prisma/scripts/backfill-referral-feature.ts           # dry run
 *   npx tsx prisma/scripts/backfill-referral-feature.ts --apply   # write
 */
import 'dotenv/config';
import { Pool } from 'pg';
import { createPgDelegateClient } from '../pg-delegate-client.js';
import { PG_DELEGATE_METADATA } from '../pg-delegate-metadata.js';
import {
  activeAddOnWhere,
  addOnFeaturesOf,
  effectiveTenantFeatures,
  unlockFeaturesOf,
} from '../../src/features/effective-features';
import {
  classifyReferralBackfill,
  LEGACY_REFERRAL_FEATURE,
  type ReferralSource,
} from '../../src/features/referral-feature-backfill';

const APPLY = process.argv.includes('--apply');

async function main(): Promise<void> {
  const connectionString = process.env.PLATFORM_DATABASE_URL;
  if (!connectionString) {
    console.error('[backfill-referral] PLATFORM_DATABASE_URL is required');
    process.exit(1);
  }
  const pool = new Pool({ connectionString, max: 5 });
  const prisma = createPgDelegateClient(pool, PG_DELEGATE_METADATA);
  try {
    const now = new Date();
    const tenants = await prisma.tenant.findMany({
      select: {
        id: true,
        slug: true,
        status: true,
        planVersionId: true,
        planVersion: { select: { features: true } },
        subscription: {
          select: {
            addOns: {
              where: activeAddOnWhere(now),
              select: { addOnId: true, addOn: { select: { features: true } } },
            },
          },
        },
        purchases: {
          where: { status: 'APPLIED', type: 'FEATURE_UNLOCK' },
          select: { id: true, effect: true },
        },
      },
    });

    const sources: ReferralSource[] = [];
    const planVersions = await prisma.planVersion.findMany({
      where: { features: { has: LEGACY_REFERRAL_FEATURE } },
      select: {
        id: true,
        version: true,
        features: true,
        plan: { select: { name: true } },
      },
    });
    for (const pv of planVersions) {
      sources.push({
        kind: 'planVersion',
        id: pv.id,
        label: `plan ${pv.plan.name} v${pv.version}`,
        features: pv.features,
        tenantIds: tenants.filter((t) => t.planVersionId === pv.id).map((t) => t.id),
      });
    }
    const addOns = await prisma.addOn.findMany({
      where: { features: { has: LEGACY_REFERRAL_FEATURE } },
      select: { id: true, slug: true, features: true },
    });
    for (const addOn of addOns) {
      sources.push({
        kind: 'addOn',
        id: addOn.id,
        label: `add-on ${addOn.slug}`,
        features: addOn.features,
        tenantIds: tenants
          .filter((t) =>
            t.subscription?.addOns.some((row) => row.addOnId === addOn.id),
          )
          .map((t) => t.id),
      });
    }
    for (const tenant of tenants) {
      for (const purchase of tenant.purchases) {
        const features = unlockFeaturesOf([
          { type: 'FEATURE_UNLOCK', effect: purchase.effect },
        ]);
        if (!features.includes(LEGACY_REFERRAL_FEATURE)) continue;
        sources.push({
          kind: 'unlockPurchase',
          id: purchase.id,
          label: `feature-unlock purchase for ${tenant.slug}`,
          features,
          tenantIds: [tenant.id],
        });
      }
    }

    const report = classifyReferralBackfill(
      tenants.map((t) => ({
        id: t.id,
        slug: t.slug,
        status: t.status,
        effectiveFeatures: effectiveTenantFeatures({
          planFeatures: t.planVersion?.features,
          addOnFeatures: addOnFeaturesOf(t.subscription?.addOns),
          unlockFeatures: unlockFeaturesOf(
            t.purchases.map((p) => ({ type: 'FEATURE_UNLOCK', effect: p.effect })),
          ),
        }),
      })),
      sources,
    );

    console.log(
      `[backfill-referral] ${APPLY ? 'APPLY' : 'DRY RUN'} — ` +
        `${tenants.length} tenant(s), ${sources.length} legacy source(s)`,
    );
    for (const row of report.tenants.filter((r) => r.verdict !== 'ok')) {
      console.log(`  tenant ${row.slug}: ${row.verdict} — ${row.detail}`);
    }
    for (const row of report.sources) {
      console.log(`  source ${row.label}: ${row.action} — ${row.detail}`);
    }
    console.log('[backfill-referral] summary', JSON.stringify(report.summary));

    if (!APPLY) {
      console.log('[backfill-referral] dry run only; re-run with --apply to write');
      return;
    }
    const rewrites = report.sources.filter((s) => s.action === 'rewrite');
    await prisma.$transaction(async (tx) => {
      for (const row of rewrites) {
        if (row.kind === 'planVersion') {
          await tx.planVersion.update({
            where: { id: row.id },
            data: { features: row.nextFeatures },
          });
        } else if (row.kind === 'addOn') {
          await tx.addOn.update({
            where: { id: row.id },
            data: { features: row.nextFeatures },
          });
        } else {
          const purchase = await tx.tenantPurchase.findUnique({
            where: { id: row.id },
            select: { effect: true },
          });
          const effect = {
            ...((purchase?.effect ?? {}) as Record<string, unknown>),
            features: row.nextFeatures,
          };
          await tx.tenantPurchase.update({
            where: { id: row.id },
            data: { effect },
          });
        }
      }
    });
    console.log(
      `[backfill-referral] applied ${rewrites.length} source rewrite(s); ` +
        `${report.summary.sourceConflicts} conflict(s) left for manual decision`,
    );
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('[backfill-referral] failed', err);
  process.exit(1);
});
