import '@/components/public-site/public-site.css';

/** Signup shell: title + form-card skeleton, never bare "Loading" text. */
export default function Loading() {
  return (
    <main className="auth-page" aria-busy="true" aria-label="Loading">
      <span className="ps-skel" style={{ display: 'block', width: 'min(420px, 85%)', height: 36, margin: '24px auto 0' }} />
      <span className="ps-skel" style={{ display: 'block', width: 'min(520px, 90%)', height: 16, margin: '16px auto 0' }} />
      <div className="wizard" style={{ marginTop: 30 }} aria-hidden="true">
        <span className="ps-skel" style={{ display: 'block', width: 240, height: 28, borderRadius: 4 }} />
        <span className="ps-skel" style={{ display: 'block', height: 64, borderRadius: 4, marginTop: 22 }} />
        <span className="ps-skel" style={{ display: 'block', width: 120, height: 14, marginTop: 22 }} />
        <span className="ps-skel" style={{ display: 'block', height: 44, borderRadius: 4, marginTop: 8 }} />
        <span className="ps-skel" style={{ display: 'block', width: 120, height: 14, marginTop: 18 }} />
        <span className="ps-skel" style={{ display: 'block', height: 44, borderRadius: 4, marginTop: 8 }} />
        <span className="ps-skel" style={{ display: 'block', width: 140, height: 42, borderRadius: 4, marginTop: 26, marginLeft: 'auto' }} />
      </div>
    </main>
  );
}
