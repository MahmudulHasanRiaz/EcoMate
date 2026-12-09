'use client';

/**
 * Streaming skeletons for the home page (Boss requirement 2026-12-07):
 * every streamed section gets a skeleton that matches the real layout
 * EXACTLY — same section shell, same heading, same grid, same card
 * padding/borders, same row heights — so resolving data swaps in with
 * zero layout shift, no blank white wait, and no spinner-instead-of-
 * content. The heading text is real (from useLanding, available above
 * the Suspense boundary), only the data-driven rows are bars.
 *
 * Bars use the shared .motion-shimmer opacity pulse (compositor-only)
 * and .mk-sk geometry (see app/globals.css). The whole skeleton is
 * aria-hidden: the real heading stays readable, the bars are not
 * content. Reduced motion disables the pulse (globals.css).
 */
import React from 'react';
import { useLanding } from '@/components/shell/useLanding';
import { SectionHead, SectionShell } from './SectionHead';

function Bar({
  height,
  width,
  radius = 4,
}: {
  height: number;
  width: string | number;
  radius?: number;
}) {
  return (
    <span
      aria-hidden="true"
      className="mk-sk motion-shimmer"
      style={{ height, width, borderRadius: radius }}
    />
  );
}

/**
 * Pricing skeleton — mirrors MkPricing exactly: SectionShell#pricing,
 * real SectionHead (index 12), .mk-g.mk-c3 grid, three .mk-pn cards
 * (middle one highlighted, like the badged/cheapest-trial plan), each
 * with name / description / price / trial-note / 5 feature rows / CTA
 * bars at the real row heights.
 */
export function PricingSkeleton() {
  const { content } = useLanding();
  const pricing = content.pricing;
  return (
    <SectionShell id="pricing">
      <SectionHead
        index="12"
        eyebrow={pricing.eyebrow}
        title={pricing.heading}
        sub={pricing.subheading}
      />
      <div aria-hidden="true">
        <div className="mk-g mk-c3">
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              className={`mk-pn${i === 1 ? ' mk-pn-hl' : ''}`}
            >
              <Bar height={21} width="55%" />
              <div style={{ marginTop: 4 }}>
                <Bar height={18} width="85%" />
              </div>
              <div style={{ margin: '6px 0' }}>
                <Bar height={34} width="45%" />
              </div>
              <div style={{ marginBottom: 8 }}>
                <Bar height={16} width="60%" />
              </div>
              <ul className="mk-check" style={{ marginTop: 8 }}>
                {['90%', '75%', '85%', '70%', '80%'].map((w, j) => (
                  <li key={j}>
                    <Bar height={15} width={w} />
                  </li>
                ))}
              </ul>
              <div style={{ marginTop: 12 }}>
                <Bar height={40} width="100%" radius={6} />
              </div>
            </div>
          ))}
        </div>
      </div>
    </SectionShell>
  );
}

/**
 * Reviews skeleton — mirrors MkTextReviews exactly: SectionShell#reviews,
 * real SectionHead (index 11), .mk-tr-grid with three .mk-tr-card cards
 * (44px photo circle, name/role bars, 72×28 logo bar, 3 quote lines,
 * stars + metrics bars). The video slider is NOT skeletonised here:
 * it only exists when video reviews are published, and it renders
 * below the fold — reserving its 16:9 stage unconditionally would
 * leave a permanent blank hole on every page without video reviews.
 * When video reviews do resolve, the stage streams in above this grid.
 */
export function ReviewsSkeleton() {
  const { content } = useLanding();
  const proof = content.proof;
  return (
    <SectionShell id="reviews">
      <SectionHead
        index="11"
        eyebrow={proof.eyebrow}
        title={proof.heading}
        sub={proof.subheading}
      />
      <div aria-hidden="true">
        <div className="mk-tr-grid">
          {[0, 1, 2].map((i) => (
            <article key={i} className="mk-tr-card">
              <div className="mk-tr-head">
                <span
                  className="mk-sk motion-shimmer"
                  style={{ width: 44, height: 44, borderRadius: 999 }}
                />
                <div style={{ flex: 1, display: 'grid', gap: 6 }}>
                  <Bar height={19} width="55%" />
                  <Bar height={16} width="80%" />
                </div>
                <Bar height={28} width={72} />
              </div>
              <div style={{ display: 'grid', gap: 8 }}>
                <Bar height={20} width="100%" />
                <Bar height={20} width="95%" />
                <Bar height={20} width="70%" />
              </div>
              <Bar height={16} width={90} />
              <Bar height={16} width="70%" />
            </article>
          ))}
        </div>
      </div>
    </SectionShell>
  );
}
