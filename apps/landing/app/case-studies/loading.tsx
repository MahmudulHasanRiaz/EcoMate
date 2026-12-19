export default function Loading() {
  return (
    <main className="wrap" style={{ paddingTop: 40 }} aria-busy="true" aria-label="Loading">
      <span className="ps-skel" style={{ display: 'block', width: 'min(560px, 90%)', height: 44, margin: '0 auto' }} />
      <span className="ps-skel" style={{ display: 'block', width: 'min(420px, 80%)', height: 18, margin: '18px auto 0' }} />
      <span className="ps-skel" style={{ display: 'block', width: 220, height: 48, borderRadius: 4, margin: '26px auto 0' }} />
    </main>
  );
}
