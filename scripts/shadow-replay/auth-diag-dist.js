'use strict';
(async()=>{
 const fs=await import('node:fs');
 for(const f of ['/app/dist/auth-options.js','/app/dist/auth.js','/app/dist/social-handoff.js']){
  try{
   const lines=fs.readFileSync(f,'utf8').split('\n');
   console.log('EVIDENCE dist '+f+' lines='+lines.length);
   lines.forEach((l,i)=>{ if(/createSocialHandoffPlugin|createImpersonationHandoffPlugin|serviceTables|anyDrizzleOn|new AuthDrizzleDb/.test(l)) console.log('EVIDENCE dist '+f+':'+(i+1)+' '+l.trim().slice(0,220)); });
  }catch(e){console.log('EVIDENCE dist '+f+' FAIL '+e.message)}
 }
 console.log('EVIDENCE DONE diag-dist');
})();
