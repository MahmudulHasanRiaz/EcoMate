import { PricingSkeleton } from '@/components/pricing/PricingSkeleton';

/**
 * Instant loading shell for /pricing: same header pill geometry as
 * the main landing plus the whole-page pricing skeleton, so a route
 * change never sits on a blank wait.
 */
import { BrandWordmark, EcoMateMark } from '@/components/brand-mark';

export default function PricingLoading() {
  return (
    <div className="mk-page" aria-hidden="true">
      <header className="mk-nav">
        <div className="mk-nav-bar">
          <span className="mk-logo" aria-hidden="true">
            <span className="mk-logo-mark"><EcoMateMark /></span>
            <BrandWordmark name="EcoMate" />
          </span>
          <span
            className="mk-sk motion-shimmer"
            style={{ width: 96, height: 34, borderRadius: 6, marginLeft: 'auto' }}
          />
        </div>
      </header>
      <main>
        <PricingSkeleton />
      </main>
    </div>
  );
}
