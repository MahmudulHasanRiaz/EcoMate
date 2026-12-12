/**
 * Whole-page pricing skeleton (streaming): mirrors the pricing body
 * geometry — hero pill/title, volume finder, billing toggle, four
 * plan cards, trial banner, showcase groups, builder — with the
 * shared .mk-sk + .motion-shimmer pulse, so resolving data swaps in
 * with no layout shift. Used by app/pricing/loading.tsx (route
 * navigation) and as the Suspense fallback inside the real
 * header/footer while plans stream in.
 */
function Bar({
  w,
  h,
  r = 4,
  style,
}: {
  w: number | string;
  h: number;
  r?: number;
  style?: React.CSSProperties;
}) {
  return (
    <span
      className="mk-sk motion-shimmer"
      style={{ width: w, height: h, borderRadius: r, ...style }}
    />
  );
}

export function PricingSkeleton() {
  return (
    <div aria-hidden="true" style={{ maxWidth: 1120, margin: '0 auto', padding: '56px 20px 72px' }}>
      {/* Hero */}
      <div style={{ display: 'grid', justifyItems: 'center', gap: 16 }}>
        <Bar w={220} h={28} r={999} />
        <Bar w="min(560px, 88%)" h={52} r={6} />
        <Bar w="min(420px, 72%)" h={52} r={6} />
        <Bar w={200} h={20} />
      </div>
      {/* Volume finder */}
      <Bar w="100%" h={168} r={6} style={{ marginTop: 40 }} />
      {/* Billing toggle */}
      <div style={{ display: 'flex', justifyContent: 'center', marginTop: 32 }}>
        <Bar w="min(520px, 100%)" h={48} r={999} />
      </div>
      {/* Plan cards */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(240px, 100%), 1fr))',
          gap: 16,
          marginTop: 28,
          alignItems: 'stretch',
        }}
      >
        {[0, 1, 2, 3].map((i) => (
          <div
            key={i}
            style={{
              display: 'grid',
              gap: 14,
              padding: 22,
              border: '1px solid var(--mk-bd, rgba(255,255,255,.08))',
              borderRadius: 6,
            }}
          >
            <Bar w="55%" h={20} />
            <Bar w="75%" h={40} r={6} />
            <Bar w="65%" h={16} />
            <Bar w="100%" h={44} r={6} style={{ marginTop: 10 }} />
            <Bar w="100%" h={40} r={6} />
          </div>
        ))}
      </div>
      {/* Trial banner + WhatsApp row */}
      <Bar w="100%" h={92} r={6} style={{ marginTop: 28 }} />
      <div style={{ display: 'flex', justifyContent: 'center', marginTop: 18 }}>
        <Bar w={240} h={46} r={999} />
      </div>
      {/* Showcase groups */}
      <div style={{ display: 'grid', justifyItems: 'center', marginTop: 64 }}>
        <Bar w="min(440px, 84%)" h={36} r={6} />
      </div>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(240px, 100%), 1fr))',
          gap: 16,
          marginTop: 28,
        }}
      >
        {[0, 1, 2, 3].map((i) => (
          <Bar key={i} w="100%" h={180} r={6} />
        ))}
      </div>
      {/* Builder */}
      <Bar w="100%" h={320} r={6} style={{ marginTop: 64 }} />
    </div>
  );
}
