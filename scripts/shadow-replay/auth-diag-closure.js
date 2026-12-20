'use strict';
/* Diag: call compiled service-tables closures directly, print real error. */
(async()=>{
 const crypto=await import('node:crypto');
 const env={AUTH_DRIZZLE_DATABASE_ENABLED:'true',AUTH_DRIZZLE_CLOSURE_AUTH_SOCIAL_HANDOFF:'true',AUTH_DRIZZLE_CLOSURE_AUTH_IMPERSONATION_HANDOFF:'true',AUTH_DRIZZLE_CLOSURE_AUTH_LOGIN_LOCKOUT:'true'};
 try{
  const st=await import('/app/dist/database/service-tables.js');
  const adb=await import('/app/dist/database/auth-db.js');
  const authDb=new adb.AuthDrizzleDb({connectionString:process.env.AUTH_DB_URL,env});
  const deps={prisma:{},authDb,env};
  const S=Date.now().toString(36);
  try{
   const row=await st.createSocialHandoff(deps,{codeHash:'diag'+S,userId:'diag-user',organizationId:'platform',returnTo:'app',expiresAt:new Date(Date.now()+60000)});
   console.log('EVIDENCE diag createSocialHandoff ok id='+row.id);
   const claim=await st.claimSocialHandoff(deps,{codeHash:'diag'+S,now:new Date(),consumedIp:null,consumedUserAgent:null});
   console.log('EVIDENCE diag claimSocialHandoff count='+claim.count);
  }catch(e){console.log('EVIDENCE diag social FAIL '+(e&&e.constructor&&e.constructor.name)+' '+(e&&e.message)+' cause='+(e&&e.cause&&e.cause.message||''));}
  try{
   const row=await st.createImpersonationHandoff(deps,{tokenHash:'diag'+S,organizationId:'platform',targetUserId:'diag-t',adminUserId:'diag-a',adminSessionTokenEnc:'x',expiresAt:new Date(Date.now()+60000)});
   console.log('EVIDENCE diag createImpersonationHandoff ok id='+row.id);
  }catch(e){console.log('EVIDENCE diag impersonation FAIL '+(e&&e.message)+' cause='+(e&&e.cause&&e.cause.message||''));}
 }catch(e){console.log('EVIDENCE diag import FAIL '+e.message);}
 console.log('EVIDENCE DONE diag-closure');
})().catch(e=>{console.error('EVIDENCE FAIL '+e.message);process.exit(1)});
