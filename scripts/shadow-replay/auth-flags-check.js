'use strict';
/* Auth flags check — run INSIDE auth service container (exec target
 * ecomate-staging_auth), not tenant-api. Prints closure flag state +
 * TZ + health. No secrets, no DB writes. */
const KEYS=['AUTH_DRIZZLE_DATABASE_ENABLED','AUTH_DRIZZLE_CLOSURES',
 'AUTH_DRIZZLE_CLOSURE_AUTH_ADAPTER','AUTH_DRIZZLE_CLOSURE_AUTH_SOCIAL_HANDOFF',
 'AUTH_DRIZZLE_CLOSURE_AUTH_IMPERSONATION_HANDOFF','AUTH_DRIZZLE_CLOSURE_AUTH_LOGIN_LOCKOUT',
 'AUTH_DRIZZLE_CLOSURE_AUTH_DIRECT_READS','AUTH_DRIZZLE_CLOSURE_AUTH_INTERNAL_WRITES',
 'AUTH_DRIZZLE_CLOSURE_AUTH_ORG_LIMITS'];
(async()=>{
  const state={}; for(const k of KEYS) state[k]=process.env[k]||'';
  console.log('EVIDENCE auth-flags '+JSON.stringify(state));
  console.log('EVIDENCE auth-tz '+JSON.stringify({TZ:process.env.TZ||'(unset)',
    offsetMin:-new Date().getTimezoneOffset()}));
  const port=process.env.AUTH_PORT||4200;
  const r=await fetch(`http://127.0.0.1:${port}/health`);
  console.log('EVIDENCE auth-health '+r.status+' '+(await r.text()).slice(0,120));
  console.log(r.ok?'EVIDENCE DONE PASS auth-flags-check':'EVIDENCE FAIL auth-flags-check');
  process.exit(r.ok?0:2);
})().catch(e=>{console.error('EVIDENCE FAIL '+String(e&&e.message||e));process.exit(1);});
