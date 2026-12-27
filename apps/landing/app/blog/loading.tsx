import '@/components/public-site/public-site.css';

/** Blog shell: title + post-card skeletons, never bare "Loading" text. */
export default function Loading() {
  return (
    <main className="wrap" style={{ paddingTop: 40 }} aria-busy="true" aria-label="Loading">
      <span className="ps-skel" style={{ display: 'block', width: 'min(420px, 85%)', height: 40, margin: '0 auto' }} />
      <span className="ps-skel" style={{ display: 'block', width: 'min(560px, 90%)', height: 16, margin: '16px auto 0' }} />
      <div aria-hidden="true" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 16, marginTop: 36 }}>
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <span key={i} className="ps-skel" style={{ display: 'block', height: 180, borderRadius: 4 }} />
        ))}
      </div>
    </main>
  );
}
