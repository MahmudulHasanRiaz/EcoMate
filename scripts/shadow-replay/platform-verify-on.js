// Platform 78 live-flip verification inside saas-api after stack env-set.
// Asserts master true, 78 PLATFORM_DRIZZLE_CLOSURE_* =true, health 200.
// Boot audit lines: check container log (one structured line per closure).
(async () => {
  const expect = Number(process.env.REPLAY_EXPECT_ON || 78);
  const on = Object.entries(process.env)
    .filter(([k, v]) => /^PLATFORM_DRIZZLE_CLOSURE_[A-Z0-9_]+$/.test(k) && v === 'true')
    .map(([k]) => k).sort();
  console.log('EVIDENCE platform-on-count', on.length, 'expect', expect);
  console.log('EVIDENCE platform-on-list', JSON.stringify(on));
  let fail = false;
  if (process.env.PLATFORM_DRIZZLE_DATABASE_ENABLED !== 'true') { console.log('EVIDENCE FAIL master not true'); fail = true; }
  if ((process.env.PLATFORM_DRIZZLE_CLOSURES || '').trim() !== '') { console.log('EVIDENCE FAIL PLATFORM_DRIZZLE_CLOSURES list set'); fail = true; }
  if (on.length !== expect) { console.log('EVIDENCE FAIL on-count != expect'); fail = true; }
  const port = process.env.PORT || process.env.PLATFORM_API_PORT || 4100;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(10000) });
    console.log('EVIDENCE health', r.status, (await r.text()).slice(0, 200));
    if (r.status !== 200) fail = true;
  } catch (e) { console.log('EVIDENCE FAIL health', String(e.message || e)); fail = true; }
  console.log(fail ? 'EVIDENCE FAIL platform-verify-on' : 'EVIDENCE DONE PASS platform-verify-on');
  process.exit(fail ? 2 : 0);
})();
