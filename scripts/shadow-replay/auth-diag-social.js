'use strict';
/* Diag: social landing mint + unknown exchange on CURRENT flag state.
   Synthetic user, cleanup delete. Prints status + error field only. */
(async()=>{
 const http=(await import('node:http')).default;
 const crypto=await import('node:crypto');
 const PORT=Number(process.env.AUTH_PORT||4200);
 const SECRET=process.env.INTERNAL_SERVICE_SECRET||'';
 const HOST='auth.staging.em.commercians.com';
 console.log('EVIDENCE diag flags master='+(process.env.AUTH_DRIZZLE_DATABASE_ENABLED||'')+' social='+(process.env.AUTH_DRIZZLE_CLOSURE_AUTH_SOCIAL_HANDOFF||''));
 const req=(method,path,body,headers={})=>new Promise((resolve,reject)=>{
  const b=body===undefined?null:JSON.stringify(body);
  const r=http.request({host:'127.0.0.1',port:PORT,method,path,headers:{host:HOST,origin:'https://'+HOST,...(b?{'content-type':'application/json','content-length':Buffer.byteLength(b)}:{}),...headers}},res=>{
   const c=[];res.on('data',x=>c.push(x));res.on('end',()=>{const t=Buffer.concat(c).toString();let j=null;try{j=JSON.parse(t)}catch{}resolve({status:res.statusCode,headers:res.headers,json:j,text:t.slice(0,300)})})});
  r.on('error',reject); if(b)r.write(b); r.end();});
 const S=Date.now().toString(36)+crypto.randomBytes(3).toString('hex');
 const pw='Diag-'+crypto.randomBytes(12).toString('hex')+'!aA1';
 const email='auth-diag-social-'+S+'@staging.ecomate.local';
 let uid=null;
 try{
  const cu=await req('POST','/internal/users',{name:'Auth Diag '+S,email,password:pw,emailVerified:true},{'x-platform-service-token':SECRET});
  console.log('EVIDENCE diag create-user '+cu.status); uid=cu.json&&cu.json.id;
  const si=await req('POST','/api/better-auth/sign-in/email',{email,password:pw});
  const cookie=(si.headers['set-cookie']||[]).map(c=>c.split(';')[0]).join('; ');
  console.log('EVIDENCE diag sign-in '+si.status+' cookie='+(cookie?'yes':'no'));
  const rt='https://'+HOST+'/auth/social/app-return';
  const land=await req('GET','/api/better-auth/social/landing?rt='+encodeURIComponent(rt),undefined,{cookie});
  console.log('EVIDENCE diag landing '+land.status+' loc='+(land.headers.location||'').slice(0,60)+' err='+JSON.stringify(land.json&&(land.json.error||land.json.message||land.json.code)||land.text.slice(0,200)));
  const unk=crypto.randomBytes(32).toString('hex');
  const ex=await req('POST','/api/better-auth/social/app-exchange',{code:unk});
  console.log('EVIDENCE diag unknown-exchange '+ex.status+' err='+JSON.stringify(ex.json&&(ex.json.error||ex.json.message||ex.json.code)||ex.text.slice(0,200)));
 } finally {
  if(uid){const d=await req('DELETE','/internal/users/'+uid,undefined,{'x-platform-service-token':SECRET});console.log('EVIDENCE diag cleanup-delete '+d.status);}
 }
 try{
  const {createRequire}=await import('node:module');
  const pg=createRequire('/app/package.json')('pg');
  const pool=new pg.Pool({connectionString:process.env.AUTH_DB_URL,max:1});
  const cols=await pool.query("SELECT column_name,data_type,is_nullable FROM information_schema.columns WHERE table_name='social_handoff' ORDER BY ordinal_position");
  console.log('EVIDENCE diag columns '+JSON.stringify(cols.rows));
  const id=crypto.randomUUID();
  try{
   await pool.query('INSERT INTO social_handoff (id,"codeHash","userId","organizationId","returnTo","expiresAt","usedAt","consumedIp","consumedUserAgent","createdAt") VALUES ($1,$2,$3,$4,$5,$6,NULL,NULL,NULL,$7)',[id,'diag'+S,'diag-user','platform','app',new Date(Date.now()+60000),new Date()]);
   console.log('EVIDENCE diag pg-insert ok');
   await pool.query('DELETE FROM social_handoff WHERE id=$1',[id]);
  }catch(e){console.log('EVIDENCE diag pg-insert FAIL '+e.code+' '+e.message)}
  await pool.end();
 }catch(e){console.log('EVIDENCE diag pg FAIL '+e.message)}
 console.log('EVIDENCE DONE diag');
})().catch(e=>{console.error('EVIDENCE FAIL diag '+e.message);process.exit(1)});
