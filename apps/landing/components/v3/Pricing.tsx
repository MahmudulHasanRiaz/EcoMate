'use client';

/**
 * Homepage pricing teaser — compact strip only. Full offer (sliders,
 * modules, builder) lives on the dedicated /pricing page; this section
 * shows the 4 plans at a glance and sends people there.
 */
import React from 'react';
import Link from 'next/link';
import { useLanding } from '@/components/shell/useLanding';
import { formatPlanPrice, type PublicPlan } from '@/lib/plans';
import { SectionHead, SectionShell } from './SectionHead';

const STR = {
  bn: {
    slogan: 'প্রতিটি plan-এ সমান feature সুবিধা — পার্থক্য শুধু order credit-এ।',
    credits: 'order credit',
    perOrder: '/order',
    neverBlock: 'ক্রেডিট শেষ হলেও অর্ডার কখনো আটকাবে না।',
    cta: 'সব plan ও module দেখুন',
    trial: '{days} দিন ফ্রি trial — কার্ড লাগবে না',
  },
  en: {
    slogan: 'Same core features on every plan — only the order credit differs.',
    credits: 'order credits',
    perOrder: '/order',
    neverBlock: 'Orders never stop, even when credit runs out.',
    cta: 'See all plans & modules',
    trial: '{days}-day free trial — no card required',
  },
} as const;

/** Approved offer, identical to the /pricing page fallback. The teaser
 * must never vanish (and take the nav Pricing link with it) just
 * because the plans fetch resolved empty — API down, cold cache during
 * a deploy, or internal-URL hiccup. Live console plans replace these
 * the moment the fetch succeeds. */
const FALLBACK_PLANS: PublicPlan[] = [
  { id: 'starter', slug: 'starter', name: 'Starter', description: null, isFree: false, badge: null, sortOrder: 1, price: 999, currency: 'BDT', interval: 'MONTHLY', trialDays: 14, features: [], limits: {}, includedOrders: 330, perOrderRate: 3 },
  { id: 'growth', slug: 'growth', name: 'Growth', description: null, isFree: false, badge: null, sortOrder: 2, price: 2499, currency: 'BDT', interval: 'MONTHLY', trialDays: 14, features: [], limits: {}, includedOrders: 1000, perOrderRate: 2.5 },
  { id: 'scale', slug: 'scale', name: 'Scale', description: null, isFree: false, badge: null, sortOrder: 3, price: 4999, currency: 'BDT', interval: 'MONTHLY', trialDays: 14, features: [], limits: {}, includedOrders: 2500, perOrderRate: 2 },
  { id: 'advanced', slug: 'advanced', name: 'Advanced', description: null, isFree: false, badge: null, sortOrder: 4, price: 9999, currency: 'BDT', interval: 'MONTHLY', trialDays: 14, features: [], limits: {}, includedOrders: 6250, perOrderRate: 1.6 },
];

export function MkPricing({ plans }: { plans: PublicPlan[] }) {
  const { content, locale } = useLanding();
  const pricing = content.pricing;
  const t = STR[locale === 'bn' ? 'bn' : 'en'];

  const effective = plans.length > 0 ? plans : FALLBACK_PLANS;
  const sorted = [...effective].sort((a, b) => a.sortOrder - b.sortOrder);
  const trialDays = Math.max(0, ...sorted.map((p) => p.trialDays || 0));

  return (
    <SectionShell id="pricing">
      <SectionHead index="12" eyebrow={pricing.eyebrow} title={pricing.heading} sub={t.slogan} />
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit,minmax(min(220px,100%),1fr))',
          gap: 12,
        }}
      >
        {sorted.map((plan) => (
          <Link
            key={plan.id}
            href="/pricing"
            data-testid={`plan-${plan.slug}`}
            className="mk-pn"
            style={{ display: 'block', textDecoration: 'none', color: 'inherit', padding: 16 }}
          >
            <p style={{ fontWeight: 700, fontSize: 16, margin: 0 }}>
              {plan.name}
              {plan.badge && plan.badge.trim().length > 0 && (
                <span className="mk-suggest">{plan.badge}</span>
              )}
            </p>
            <p className="mk-big" style={{ margin: '6px 0 2px' }}>{formatPlanPrice(plan)}</p>
            <p style={{ color: 'var(--mk-mu)', fontSize: 13, margin: 0 }}>
              {plan.includedOrders ? `${plan.includedOrders.toLocaleString()} ${t.credits}` : ''}
              {plan.perOrderRate ? ` · ৳${plan.perOrderRate}${t.perOrder}` : ''}
            </p>
          </Link>
        ))}
      </div>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 14,
          marginTop: 18,
        }}
      >
        <Link href="/pricing" className="mk-btn mk-btn-primary">
          {t.cta} →
        </Link>
        <p style={{ color: 'var(--mk-mu)', fontSize: 14, margin: 0 }}>
          {t.neverBlock}
          {trialDays > 0 ? ` ${t.trial.replace('{days}', String(trialDays))}.` : ''}
        </p>
      </div>
    </SectionShell>
  );
}
