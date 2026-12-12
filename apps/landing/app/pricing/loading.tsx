import { PricingSkeleton } from '@/components/pricing/PricingSkeleton';

/**
 * Instant loading shell for /pricing: same header pill geometry as
 * the main landing plus the whole-page pricing skeleton, so a route
 * change never sits on a blank wait.
 */
export default function PricingLoading() {
  return (
    <div className="mk-page" aria-hidden="true">
      <header className="mk-nav">
        <div className="mk-nav-bar">
          <span className="mk-sk motion-shimmer" style={{ width: 120, height: 26, borderRadius: 4 }} />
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
