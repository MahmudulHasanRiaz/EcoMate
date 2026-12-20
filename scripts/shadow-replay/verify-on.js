// Grouped-ON verification inside tenant-api after ON env-set redeploy.
// Asserts: master gate on, >= REPLAY_EXPECT_ON closures ON for test
// tenant cohort, health endpoint responds. Prints evidence, exit 2 on fail.
(async () => {
  const TENANT = process.env.REPLAY_TENANT || 'b06fb91f-57c4-41d6-b334-750996783b95';
  const expect = Number(process.env.REPLAY_EXPECT_ON || 0);
  const on = [];
  for (const [k, v] of Object.entries(process.env)) {
    if (/^DRIZZLE_CLOSURE_[A-Z0-9_]+$/.test(k) && !k.endsWith('_TENANTS') && v === 'true') {
      const cohort = process.env[`${k}_TENANTS`] || '';
      if (cohort.split(',').map((s) => s.trim()).includes(TENANT)) on.push(k);
    }
  }
  on.sort();
  console.log('EVIDENCE on-count', on.length, 'expect>=', expect);
  console.log('EVIDENCE on-list', JSON.stringify(on));
  let fail = false;
  if (process.env.DRIZZLE_DATABASE_ENABLED !== 'true') { console.log('EVIDENCE FAIL master DRIZZLE_DATABASE_ENABLED not true'); fail = true; }
  if (expect && on.length < expect) { console.log('EVIDENCE FAIL on-count below expect'); fail = true; }
  try {
    const r = await fetch('http://127.0.0.1:4000/api/health', { signal: AbortSignal.timeout(10000) });
    const body = await r.text();
    console.log('EVIDENCE health', r.status, body.slice(0, 200));
    if (r.status !== 200) fail = true;
  } catch (e) { console.log('EVIDENCE FAIL health', String(e.message || e)); fail = true; }
  console.log(fail ? 'EVIDENCE FAIL verify-on' : 'EVIDENCE DONE PASS verify-on');
  process.exit(fail ? 2 : 0);
})();
// verify 333
// verify compose default
