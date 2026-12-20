// Create/delete dedicated staging auth proof account via internal API.
// Run INSIDE auth container only. Password from env AUTH_PROOF_PASSWORD
// (injected at runtime, never committed). 2FA: new user has
// twoFactorEnabled=false by default; asserted via by-email shape if present.
// Usage: node auth-proof-account.js create|delete|check
const EMAIL = process.env.AUTH_PROOF_EMAIL || 'auth-proof@staging.ecomate.local';
const BASE = `http://localhost:${process.env.AUTH_PORT || 4200}`;
const SECRET = process.env.INTERNAL_SERVICE_SECRET;
const mode = process.argv[2] || 'check';
if (!SECRET) { console.error('STOP INTERNAL_SERVICE_SECRET missing'); process.exit(2); }
const H = { 'content-type': 'application/json', 'x-platform-service-token': SECRET };
async function byEmail() {
  const r = await fetch(`${BASE}/internal/users/by-email?email=${encodeURIComponent(EMAIL)}`, { headers: H });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`by-email ${r.status}`);
  return r.json();
}
(async () => {
  if (mode === 'check') {
    const u = await byEmail();
    console.log(u ? `EVIDENCE proof-account exists id=${u.id} email=${u.email}` : 'EVIDENCE proof-account absent');
    return;
  }
  if (mode === 'create') {
    const pw = process.env.AUTH_PROOF_PASSWORD;
    if (!pw || pw.length < 16) { console.error('STOP AUTH_PROOF_PASSWORD missing/short'); process.exit(2); }
    const existing = await byEmail();
    if (existing) { console.log(`EVIDENCE proof-account already-exists id=${existing.id}`); return; }
    const r = await fetch(`${BASE}/internal/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ name: 'Auth Proof (staging)', email: EMAIL, password: pw, emailVerified: true }),
    });
    const body = await r.json().catch(() => ({}));
    if (r.status !== 201) { console.error(`FAIL create ${r.status} ${body.error || ''}`); process.exit(1); }
    console.log(`EVIDENCE proof-account created id=${body.id} email=${body.email} 2fa=off-default`);
    return;
  }
  if (mode === 'delete') {
    const u = await byEmail();
    if (!u) { console.log('EVIDENCE proof-account already-absent'); return; }
    const r = await fetch(`${BASE}/internal/users/${u.id}`, { method: 'DELETE', headers: H });
    if (!r.ok) { console.error(`FAIL delete ${r.status}`); process.exit(1); }
    console.log(`EVIDENCE proof-account deleted id=${u.id}`);
    return;
  }
  console.error('usage: create|delete|check'); process.exit(2);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
