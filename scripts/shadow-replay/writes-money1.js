// Writes synthetic proof, Money batch 1 (12 closures, DEC29-SCAN-PLAN
// first money batch). DO NOT RUN until DEC-29 scan+apply PASS on staging
// (composite FK gate). Synthetic rows only, test tenant, poisha asserts
// via decimal strings, wrong-tenant must throw, cleanup/void finally.
// Partial legs: expenses non-journal leg (journal Prisma-pinned),
// customer-credit spend leg only (grant needs payments tx), commissions
// legacy rule only (V2/deleteRule separate), referrals claim/settings
// (convert pinned), cod resolve only (recompute separate).
// Guardrails: WORKER_MODE=worker, MediaQueue stub, Bull root, real
// Security/Stock, env-assert ON+cohort+shadow-not-true, timeouts FAIL.
process.env.WORKER_MODE = process.env.WORKER_MODE || 'worker';
const REPLAY_PART_RAW = process.env.REPLAY_PART;
const REPLAY_PART = REPLAY_PART_RAW === undefined ? 0 : Number(REPLAY_PART_RAW);
if (REPLAY_PART_RAW !== undefined && ![1,2].includes(REPLAY_PART))
  throw new Error(`REPLAY_PART=${REPLAY_PART_RAW} invalid (want 1|2) — STOP`);
require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { Module, Global } = require('@nestjs/common');
const { ConfigService } = require('@nestjs/config');
const { BullModule } = require('@nestjs/bullmq');
const { CacheModule } = require('./dist/src/cache/cache.module');
const { FeatureFlagsModule } = require('./dist/src/feature-flags/feature-flags.module');
const { PrismaModule } = require('./dist/src/prisma/prisma.module');
const { PermissionsModule } = require('./dist/src/permissions/permissions.module');
const { PrismaService } = require('./dist/src/prisma/prisma.service');
const { MediaQueueService } = require('./dist/src/media/media-queue/media-queue.service');
const { EmailQueueService } = require('./dist/src/queue/email-queue/email-queue.service');
const { TenantEntitlementsService } = require('./dist/src/tenancy/tenant-entitlements.service');
// Real Security/Stock (batch B/C + writes-synthetic pattern).
const { SecurityModule } = require('./dist/src/security/security.module');
const { StockModule } = require('./dist/src/stock/stock.module');
const { runWithTenant } = require('./dist/src/tenancy/tenant-context');
const { randomUUID } = require('crypto');
const load = (p) => require(`./dist/src/${p}`);
const TENANT = process.env.REPLAY_TENANT || 'b06fb91f-57c4-41d6-b334-750996783b95';
const SLUG = process.env.REPLAY_SLUG || 'features-test-store';
const S = Date.now().toString(36);
const PROBE_TIMEOUT_MS = Number(process.env.REPLAY_PROBE_TIMEOUT_MS || 30000);
const SEED_TIMEOUT_MS = 15000;
const CONTEXT_TIMEOUT_MS = Number(process.env.REPLAY_CONTEXT_TIMEOUT_MS || 120000);
const CLOSE_TIMEOUT_MS = 15000;
if (!(PROBE_TIMEOUT_MS > 0) || !(CONTEXT_TIMEOUT_MS > 0))
  throw new Error('REPLAY_PROBE_TIMEOUT_MS/REPLAY_CONTEXT_TIMEOUT_MS invalid — STOP');
const withTimeout = (promise, ms, label) => { let t; return Promise.race([
  Promise.resolve(promise),
  new Promise((_, rej) => { t = setTimeout(() => rej(new Error(
    `TIMEOUT ${label} after ${ms}ms (underlying operation may still be running)`)), ms); }),
]).finally(() => clearTimeout(t)); };
const isTimeout = (e) => /^TIMEOUT /.test(String(e?.message || ''));
const rowsOf = (r) => (Array.isArray(r) ? r : Array.isArray(r?.data) ? r.data : Array.isArray(r?.items) ? r.items : []);
// key, modulePath, moduleName, servicePath, serviceName, prismaModel
const DEFS = [
 ['accounts.writes','accounts/accounts.module','AccountsModule','accounts/accounts.service','AccountsService','account'],
 ['expenses.writes','expenses/expenses.module','ExpensesModule','expenses/expenses.service','ExpensesService','expense'],
 ['financial-periods.writes','financial-periods/financial-periods.module','FinancialPeriodsModule','financial-periods/financial-periods.service','FinancialPeriodsService','financialPeriod'],
 ['coupons.writes','coupons/coupons.module','CouponsModule','coupons/coupons.service','CouponsService','coupon'],
 ['discounts.evaluate','discounts/discounts.module','DiscountsModule','discounts/discounts.service','DiscountsService','discount'],
 ['discounts.writes','discounts/discounts.module','DiscountsModule','discounts/discounts.service','DiscountsService','discount'],
 ['opening-balances.set-balance','opening-balances/opening-balances.module','OpeningBalancesModule','opening-balances/opening-balances.service','OpeningBalancesService','openingBalance'],
 ['customer-credit.grant-spend','customer-credit/customer-credit.module','CustomerCreditModule','customer-credit/customer-credit.service','CustomerCreditService','customerCreditEntry'],
 ['accounting.journal-posting','accounting/accounting.module','AccountingModule','accounting/accounting.service','AccountingService','journalEntry'],
 ['commissions.writes','commissions/commissions.module','CommissionsModule','commissions/commissions.service','CommissionsService','commissionRule'],
 ['referrals.writes','referrals/referrals.module','ReferralsModule','referrals/referrals.service','ReferralsService','referral'],
 ['cod-mismatch.writes','cod-mismatch/cod-mismatch.module','CodMismatchModule','cod-mismatch/cod-mismatch.service','CodMismatchService','codMismatchAlert'],
];
const PART_KEYS = {1:DEFS.slice(0,8).map(d=>d[0]),2:DEFS.slice(8).map(d=>d[0])};
const SELECTED = REPLAY_PART===0 ? DEFS : DEFS.filter(d=>PART_KEYS[REPLAY_PART].includes(d[0]));
const C = SELECTED.map(([key,mp,mn,sp,sn,model,sp2,sn2])=>({key,
 env:key.toUpperCase().replace(/[^A-Z0-9]/g,'_'),mod:load(mp)[mn],svc:load(sp)[sn],model,svc2:sp2?load(sp2)[sn2]:null}));
class ConfigStubModule {}
Global()(ConfigStubModule);
Module({providers:[{provide:ConfigService,useValue:{get:(k,d)=>process.env[k]??d,getOrThrow:(k)=>{if(process.env[k]===undefined)throw new Error(`Config ${k} missing`);return process.env[k];}}}],exports:[ConfigService]})(ConfigStubModule);
// MediaQueue stub recording calls, never real QueueModule (run #7:
// onModuleInit pauses/resumes live queue, boot-backfill enqueues).
const mediaQueueCalls = [];
const MEDIA_QUEUE_STUB_METHODS = {
  pauseAndDrain: async () => {}, resume: async () => {},
  schedule: async (id) => { mediaQueueCalls.push(['schedule',id]); },
  deleteDerivatives: async (id) => { mediaQueueCalls.push(['deleteDerivatives',id]); },
  recoverStuck: async () => ({ recovered: 0 }),
  backfill: async () => ({ queued: 0 }),
  backfillAvif: async () => ({ queued: 0, scanned: 0, missing: 0 }),
  backfillMissingDerivatives: async () => ({ queued: 0, scanned: 0, missing: 0 }),
};
const MEDIA_QUEUE_LIFECYCLE = new Set(['then','onModuleInit','onModuleDestroy',
  'onApplicationBootstrap','onApplicationShutdown','beforeApplicationShutdown',
  'toJSON','inspect','constructor']);
const mediaQueueStub = new Proxy({}, {
  get(_t, prop) {
    if (typeof prop === 'symbol' || MEDIA_QUEUE_LIFECYCLE.has(prop)) return undefined;
    if (prop in MEDIA_QUEUE_STUB_METHODS) return MEDIA_QUEUE_STUB_METHODS[prop];
    throw new Error(`MediaQueueService stub: ${String(prop)} not stubbed — replay must not enqueue real media jobs`);
  },
});
class MediaQueueStubModule {}
Global()(MediaQueueStubModule);
Module({providers:[{provide:MediaQueueService,useValue:mediaQueueStub}],exports:[MediaQueueService]})(MediaQueueStubModule);
// Bull root (run #9): forRootAsync only in @Global QueueModule;
// without it Bull defaults localhost:6379, context init hangs.
// Factory replicates queue/queue.module.ts Redis parsing exactly.
const bullRootModule = BullModule.forRootAsync({
  useFactory: () => {
    let host = process.env['REDIS_HOST'] || 'localhost';
    let port = Number(process.env['REDIS_PORT']) || 6379;
    let password = process.env['REDIS_PASSWORD'] || undefined;
    let username, db, tls;
    const redisUrl = process.env['REDIS_URL'];
    if (redisUrl && !process.env['REDIS_HOST']) {
      try {
        const url = new URL(redisUrl);
        host = url.hostname || host;
        port = Number(url.port) || port;
        username = url.username ? decodeURIComponent(url.username) : undefined;
        password = url.password ? decodeURIComponent(url.password) : password;
        const parsedDb = Number(url.pathname.replace(/^\//, ''));
        db = Number.isInteger(parsedDb) && parsedDb >= 0 ? parsedDb : undefined;
        tls = url.protocol === 'rediss:' ? {} : undefined;
      } catch {}
    }
    return { connection: { host, port, username, password, db, tls },
      defaultJobOptions: { attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: 100, removeOnFail: 1000 } };
  },
});
class EvidenceModule {}
Module({ imports:[bullRootModule,PrismaModule,PermissionsModule,ConfigStubModule,MediaQueueStubModule,CacheModule,FeatureFlagsModule,SecurityModule,StockModule,...C.map(c=>c.mod)] })(EvidenceModule);
(async()=>{
  const out=(l,v)=>console.log('EVIDENCE',l,JSON.stringify(v));
  if(process.env.DRIZZLE_DATABASE_ENABLED!=='true')
    throw new Error('ENV MISMATCH DRIZZLE_DATABASE_ENABLED — STOP');
  for(const c of C){
    if(process.env[`DRIZZLE_CLOSURE_${c.env}`]!=='true')
      throw new Error(`ENV MISMATCH ${c.key} closure not ON — STOP`);
    const cohort=(process.env[`DRIZZLE_CLOSURE_${c.env}_TENANTS`]||'')
      .split(',').map(x=>x.trim());
    if(!cohort.includes(TENANT))
      throw new Error(`ENV MISMATCH ${c.key} cohort lacks test tenant — STOP`);
    if(process.env[`DRIZZLE_SHADOW_CLOSURE_${c.env}`]==='true')
      throw new Error(`ENV MISMATCH ${c.key} shadow companion still ON — STOP`);
  }
  out('part',{part:REPLAY_PART||'all',of:2,closures:C.map(c=>c.key)});
  let app;
  try{ app=await withTimeout(
    NestFactory.createApplicationContext(EvidenceModule,{logger:['warn','error']}),
    CONTEXT_TIMEOUT_MS,'context-creation'); }
  catch(e){ if(isTimeout(e)){ console.error('EVIDENCE FAILED context-timeout',e.message);
      process.exit(1); } throw e; }
  const prisma=app.get(PrismaService,{strict:false});
  const ctx={tenantId:TENANT,slug:SLUG};
  const wrongCtx={tenantId:randomUUID(),slug:'evidence-wrong'};
  let fail=false, fatal=false;
  const mem=(l)=>{const m=process.memoryUsage();
    out(l,{rssMB:Math.round(m.rss/1048576),heapUsedMB:Math.round(m.heapUsed/1048576)});};
  mem('part-memory-after-context');
  // Replay-only entitlements patch (job-postings careers gate).
  try{ const ent=app.get(TenantEntitlementsService,{strict:false});
    ent.canUse=()=>true; out('entitlements-stub','canUse=()=>true replay-only');
  }catch(e){ out('entitlements-stub-FAILED',String(e?.message||e).slice(0,160)); }
  const call=(label,fn,ms=PROBE_TIMEOUT_MS)=>withTimeout(fn(),ms,label);
  const inCtx=(label,fn)=>call(label,()=>runWithTenant(ctx,fn));
  const inWrong=(label,fn)=>call(label,()=>runWithTenant(wrongCtx,fn));
  const assert=(cond,msg)=>{ if(!cond) throw new Error(msg); };
  const rowExists=async(model,id)=>!!await inCtx(model+' row-exists',
    ()=>prisma[model].findFirst({where:{id},select:{id:true}}));
  // Wrong-tenant mutation MUST throw; a return is a DEC-25 leak.
  const wrongMustThrow=async(c,label,fn)=>{
    let threw=false,err=null;
    try{ await inWrong(c.key+' wrong-tenant-'+label,fn); }
    catch(e){ threw=true; err=String(e?.message||e).slice(0,160);
      if(isTimeout(e)) throw e; }
    out(c.key+'-wrong-tenant-'+label,{threw,err});
    assert(threw,c.key+' wrong-tenant '+label+' LEAK/unproven');
  };
  const mustThrow=async(c,label,fn)=>{
    let threw=false,err=null;
    try{ await inCtx(c.key+' '+label,fn); }
    catch(e){ threw=true; err=String(e?.message||e).slice(0,160);
      if(isTimeout(e)) throw e; }
    out(c.key+'-'+label,{threw,err});
    assert(threw,c.key+' '+label+' expected throw (public invisibility unproven)');
  };
  const cleanupPrisma=async(c,model,id)=>{
    if(!id) return;
    try{ const del=await inCtx(c.key+' cleanup-prisma',
      ()=>prisma[model].deleteMany({where:{id}}));
      out(c.key+'-cleanup-'+model,{prismaDeleted:del?.count??null});
    }catch(e){ out(c.key+'-cleanup-error',String(e?.message||e).slice(0,160)); }
  };

  const seedEmployee=async(c)=>{
    // Staging FK drift: Employee_betterAuthUserId_fkey -> legacy
    // better_auth_users (migration 20261207160000 drops it, not
    // applied there; run48). Insert legacy row by live column shape
    // first (batchA50 pattern); ignore if table already dropped.
    const linkId=randomUUID();
    try{ await inCtx(c.key+' seed-legacy-user',async()=>{
      const cols=await prisma.$queryRawUnsafe(
        "SELECT column_name FROM information_schema.columns WHERE table_name='better_auth_users'");
      const names=cols.map(x=>x.column_name);
      if(!names.length) return;
      const vals={id:linkId,name:'Synthetic Replay',email:'synth-'+S+'-'+linkId.slice(0,8)+'@example.invalid'};
      const use=Object.keys(vals).filter(k=>names.includes(k));
      const extra=names.includes('updatedAt')?',"updatedAt"':'';
      const extraVal=names.includes('updatedAt')?',NOW()':'';
      await prisma.$executeRawUnsafe(
        'INSERT INTO "better_auth_users" ('+use.map(k=>'"'+k+'"').join(',')+extra+') VALUES ('+use.map((k,i)=>'$'+(i+1)).join(',')+extraVal+') ON CONFLICT ("id") DO NOTHING',
        ...use.map(k=>vals[k]));
    }); }catch(e){ out(c.key+'-legacy-user-insert',String(e?.message||e).slice(0,200)); }
    const emp=await inCtx(c.key+' seed-employee',()=>prisma.employee.create({data:{
      tenantId:TENANT,betterAuthUserId:linkId,
      employeeId:'SYNTH-'+S+'-'+randomUUID().slice(0,8),joiningDate:new Date(),
      status:'active',attendanceMethod:'APP'},select:{id:true}}));
    return emp.id;
  };
  const dec=(v)=>v===null||v===undefined?null:Number(v).toFixed(2);
  const seedAccount=async(c,code,type='asset')=>inCtx(c.key+' seed-account',()=>
    prisma.account.create({data:{tenantId:TENANT,code,name:'Synth '+code,type,isActive:true},select:{id:true}}));
  const seedPeriod=async(c,year)=>inCtx(c.key+' seed-period',()=>
    prisma.financialPeriod.create({data:{tenantId:TENANT,name:'Synth '+year+'-'+S,
      startDate:new Date(year+'-01-01T00:00:00.000Z'),endDate:new Date(year+'-12-31T00:00:00.000Z')},select:{id:true}}));
  const seedOrder=async(c,total)=>{ 
    const st=await inCtx(c.key+' seed-status',()=>prisma.orderStatus.upsert({
      where:{tenantId_name:{tenantId:TENANT,name:'SyntheticProof'}},update:{},
      create:{tenantId:TENANT,name:'SyntheticProof'},select:{id:true}}));
    const cust=await inCtx(c.key+' seed-customer',()=>prisma.customerProfile.create({data:{
      tenantId:TENANT,phone:'019'+String(Date.now()).slice(-8),name:'Synth Customer '+S},select:{id:true}}));
    const ord=await inCtx(c.key+' seed-order',()=>prisma.order.create({data:{
      tenantId:TENANT,displayId:'SYNTH-'+S+'-'+randomUUID().slice(0,8),statusId:st.id,
      customerId:cust.id,subtotal:total,total,timeline:[]},select:{id:true}}));
    return {statusId:st.id,customerId:cust.id,orderId:ord.id};
  };
  const RUNNERS = {
  'accounts.writes': async(c,svc,state)=>{
    const code='SYN-'+S;
    const created=await inCtx(c.key+' create',()=>svc.create({code,name:'Synth Acct '+S,type:'asset'}));
    state.id=created.id; assert(state.id,'no account id');
    await mustThrow(c,'duplicate-code',()=>svc.create({code,name:'Dup',type:'asset'}));
    await inCtx(c.key+' update',()=>svc.update(state.id,{name:'Synth Acct2 '+S}));
    const back=await inCtx(c.key+' readback',()=>prisma.account.findFirst({where:{id:state.id},select:{name:true,code:true}}));
    assert(back?.code===code&&back.name.includes('Acct2'),'readback mismatch');
    await wrongMustThrow(c,'update',()=>svc.update(state.id,{name:'Leak'}));
    await wrongMustThrow(c,'remove',()=>svc.remove(state.id));
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await inCtx(c.key+' remove',()=>svc.remove(state.id));
    assert(!(await rowExists(c.model,state.id)),'still exists after remove');
    state.done=true;
  },
  'expenses.writes': async(c,svc,state)=>{
    const cat=await inCtx(c.key+' seed-category',()=>prisma.expenseCategory.create({data:{
      tenantId:TENANT,name:'Synth Cat '+S,slug:'synth-'+S},select:{id:true}}));
    state.cleanupFns.push(async()=>cleanupPrisma(c,'expenseCategory',cat.id));
    // No paymentAccountId => non-journal Drizzle leg (journal pinned Prisma).
    const created=await inCtx(c.key+' create',()=>svc.create({description:'Synth exp '+S,
      categoryId:cat.id,amount:123.45,taxAmount:6.55,expenseDate:new Date().toISOString()}));
    state.id=created.id; assert(state.id,'no expense id');
    let row=await inCtx(c.key+' readback',()=>prisma.expense.findFirst({where:{id:state.id},select:{amount:true,taxAmount:true}}));
    assert(dec(row.amount)==='123.45'&&dec(row.taxAmount)==='6.55','poisha mismatch '+JSON.stringify(row));
    await inCtx(c.key+' update',()=>svc.update(state.id,{amount:100.01}));
    row=await inCtx(c.key+' readback2',()=>prisma.expense.findFirst({where:{id:state.id},select:{amount:true}}));
    assert(dec(row.amount)==='100.01','update poisha mismatch');
    await wrongMustThrow(c,'remove',()=>svc.remove(state.id));
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await inCtx(c.key+' remove',()=>svc.remove(state.id));
    assert(!(await rowExists(c.model,state.id)),'still exists after remove');
    await cleanupPrisma(c,'expenseCategory',cat.id);
    state.done=true;
  },
  'financial-periods.writes': async(c,svc,state)=>{
    // Pre-clean prior synthetic 2095 period (run60: leftover 2099
    // synthetic overlapped create). Synthetic name prefix only.
    await inCtx(c.key+' preclean',()=>prisma.financialPeriod.deleteMany(
      {where:{OR:[{name:{startsWith:'Synth 2095'}},{name:{startsWith:'Synth 2099'}}]}}));
    const created=await inCtx(c.key+' create',()=>svc.create({name:'Synth 2095 '+S,
      startDate:new Date('2095-01-01T00:00:00.000Z'),endDate:new Date('2095-12-31T00:00:00.000Z')}));
    state.id=created.id; assert(state.id,'no period id');
    await mustThrow(c,'overlap-create',()=>svc.create({name:'Synth overlap '+S,
      startDate:new Date('2095-06-01T00:00:00.000Z'),endDate:new Date('2095-06-30T00:00:00.000Z')}));
    await mustThrow(c,'close-no-journal',()=>svc.closePeriod(state.id));
    await wrongMustThrow(c,'closePeriod',()=>svc.closePeriod(state.id));
    await wrongMustThrow(c,'openPeriod',()=>svc.openPeriod(state.id));
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await cleanupPrisma(c,c.model,state.id); // no delete API; synthetic only
    assert(!(await rowExists(c.model,state.id)),'still exists after cleanup');
    state.done=true;
  },
  'coupons.writes': async(c,svc,state)=>{
    const code='SYN'+S.toUpperCase();
    const created=await inCtx(c.key+' create',()=>svc.create({code,type:'flat',value:50.25,minOrderValue:200}));
    state.id=created.id; assert(state.id,'no coupon id');
    await mustThrow(c,'duplicate-code',()=>svc.create({code,type:'flat',value:1}));
    await inCtx(c.key+' update',()=>svc.update(state.id,{value:60.00}));
    const row=await inCtx(c.key+' readback',()=>prisma.coupon.findFirst({where:{id:state.id},select:{value:true,minOrderValue:true}}));
    assert(dec(row.value)==='60.00'&&dec(row.minOrderValue)==='200.00','poisha mismatch');
    await wrongMustThrow(c,'update',()=>svc.update(state.id,{value:1}));
    await wrongMustThrow(c,'remove',()=>svc.remove(state.id));
    await inCtx(c.key+' remove',()=>svc.remove(state.id));
    assert(!(await rowExists(c.model,state.id)),'still exists after remove');
    state.done=true;
  },
  'discounts.evaluate': async(c,svc,state)=>{
    // Entitlement stubbed canUse=()=>true in harness; SITEWIDE 50% rule.
    const d=await inCtx(c.key+' seed-discount',()=>prisma.discount.create({data:{
      tenantId:TENANT,title:'SynthEval '+S,scope:'SITEWIDE',type:'percentage',value:50,isActive:true},select:{id:true}}));
    state.id=d.id;
    state.cleanupFns.push(async()=>cleanupPrisma(c,'discount',d.id));
    const res=await inCtx(c.key+' evaluate',()=>svc.evaluateForCart({
      items:[{productId:randomUUID(),quantity:1,unitPrice:4.27}]}));
    out(c.key+'-result',{subtotal:res?.subtotal,autoDiscount:res?.autoDiscount});
    assert(dec(res?.subtotal)==='4.27','subtotal mismatch');
    // Exact bignumber HALF_UP: 50% of 4.27 = 2.14 (Prisma float = 2.13).
    assert(dec(res?.autoDiscount)==='2.14','autoDiscount not exact 2.14: '+res?.autoDiscount);
    const wrong=await inWrong(c.key+' wrong-tenant-evaluate',()=>svc.evaluateForCart({
      items:[{productId:randomUUID(),quantity:1,unitPrice:4.27}]}));
    assert(dec(wrong?.autoDiscount)==='0.00','wrong-tenant discount LEAK: '+wrong?.autoDiscount);
    await cleanupPrisma(c,'discount',d.id);
    state.done=true;
  },
  'discounts.writes': async(c,svc,state)=>{
    const created=await inCtx(c.key+' create',()=>svc.create({title:'SynthDisc '+S,
      scope:'SITEWIDE',type:'percentage',value:10.50,isActive:false}));
    state.id=created.id; assert(state.id,'no discount id');
    await inCtx(c.key+' update',()=>svc.update(state.id,{value:12.25}));
    const row=await inCtx(c.key+' readback',()=>prisma.discount.findFirst({where:{id:state.id},select:{value:true,isActive:true}}));
    assert(dec(row.value)==='12.25'&&row.isActive===false,'readback mismatch');
    await wrongMustThrow(c,'update',()=>svc.update(state.id,{value:1}));
    await wrongMustThrow(c,'remove',()=>svc.remove(state.id));
    await inCtx(c.key+' remove',()=>svc.remove(state.id));
    assert(!(await rowExists(c.model,state.id)),'still exists after remove');
    state.done=true;
  },
  'opening-balances.set-balance': async(c,svc,state)=>{
    const acct=await seedAccount(c,'SYNOB-'+S);
    const period=await seedPeriod(c,2098);
    state.cleanupFns.push(async()=>{ await inCtx(c.key+' cleanup-ob',()=>
      prisma.openingBalance.deleteMany({where:{accountId:acct.id}}));
      await cleanupPrisma(c,'account',acct.id); await cleanupPrisma(c,'financialPeriod',period.id); });
    const r1=await inCtx(c.key+' setBalance',()=>svc.setBalance(
      {accountId:acct.id,periodId:period.id,debit:1000.005,credit:0}));
    state.id=r1?.id||null;
    let row=await inCtx(c.key+' readback',()=>prisma.openingBalance.findFirst(
      {where:{accountId:acct.id,periodId:period.id},select:{id:true,debit:true,credit:true}}));
    assert(row,'opening balance row missing'); state.id=row.id;
    assert(dec(row.debit)==='1000.01'&&dec(row.credit)==='0.00','HALF_UP poisha mismatch '+JSON.stringify(row));
    // Idempotent upsert: same row, overwritten.
    await inCtx(c.key+' setBalance-again',()=>svc.setBalance(
      {accountId:acct.id,periodId:period.id,debit:0,credit:250.75}));
    row=await inCtx(c.key+' readback2',()=>prisma.openingBalance.findFirst(
      {where:{accountId:acct.id,periodId:period.id},select:{id:true,debit:true,credit:true}}));
    assert(row.id===state.id&&dec(row.credit)==='250.75','upsert idempotency mismatch');
    await wrongMustThrow(c,'setBalance',()=>svc.setBalance(
      {accountId:acct.id,periodId:period.id,debit:1,credit:0}));
    await inCtx(c.key+' cleanup-ob2',()=>prisma.openingBalance.deleteMany({where:{id:state.id}}));
    await cleanupPrisma(c,'account',acct.id); await cleanupPrisma(c,'financialPeriod',period.id);
    state.done=true;
  },
  'customer-credit.grant-spend': async(c,svc,state)=>{
    // Spend leg only (grant needs payments.create-verify tx; excluded).
    const seed=await seedOrder(c,500);
    state.cleanupFns.push(async()=>{ await cleanupPrisma(c,'order',seed.orderId);
      await cleanupPrisma(c,'customerProfile',seed.customerId); });
    const grant=await inCtx(c.key+' seed-grant',()=>prisma.customerCreditEntry.create({data:{
      tenantId:TENANT,customerId:seed.customerId,amount:300.50,reason:'synthetic-grant-'+S},select:{id:true}}));
    // Payment.verifiedBy FK -> UserProfile (run60 P2003 with
    // 'synthetic-probe'); pass a real tenant profile id.
    const prof=await inCtx(c.key+' seed-profile',()=>prisma.userProfile.findFirst(
      {orderBy:{createdAt:'asc'},select:{id:true}}));
    assert(prof?.id,'no UserProfile in test tenant for verifiedBy FK');
    await inCtx(c.key+' applyCredit',()=>svc.applyCredit(seed.orderId,'120.25',prof.id));
    const entries=await inCtx(c.key+' entries',()=>prisma.customerCreditEntry.findMany(
      {where:{customerId:seed.customerId},select:{amount:true}}));
    const sum=entries.reduce((a,e)=>a+Number(e.amount),0);
    assert(sum.toFixed(2)==='180.25','credit balance mismatch '+sum);
    const pays=await inCtx(c.key+' payments',()=>prisma.payment.findMany(
      {where:{orderId:seed.orderId},select:{amount:true,status:true}}));
    assert(pays.some(p=>dec(p.amount)==='120.25'),'credit payment missing '+JSON.stringify(pays));
    await wrongMustThrow(c,'applyCredit',()=>svc.applyCredit(seed.orderId,'1.00',prof.id));
    await cleanupPrisma(c,'order',seed.orderId); // cascades entries/payments
    await inCtx(c.key+' cleanup-entries',()=>prisma.customerCreditEntry.deleteMany({where:{customerId:seed.customerId}}));
    await cleanupPrisma(c,'customerProfile',seed.customerId);
    state.done=true;
  },
  'accounting.journal-posting': async(c,svc,state)=>{
    const a1=await seedAccount(c,'SYNJ1-'+S,'asset');
    const a2=await seedAccount(c,'SYNJ2-'+S,'income');
    const period=await seedPeriod(c,2097);
    state.cleanupFns.push(async()=>{ await cleanupPrisma(c,'account',a1.id);
      await cleanupPrisma(c,'account',a2.id); await cleanupPrisma(c,'financialPeriod',period.id); });
    await mustThrow(c,'unbalanced',()=>svc.createEntry({periodId:period.id,
      entryDate:'2097-06-15',description:'Synth unbalanced '+S,
      lines:[{accountId:a1.id,debit:100,credit:0},{accountId:a2.id,debit:0,credit:99.99}]}));
    const entry=await inCtx(c.key+' createEntry',()=>svc.createEntry({periodId:period.id,
      entryDate:'2097-06-15',description:'Synth journal '+S,
      lines:[{accountId:a1.id,debit:250.75,credit:0},{accountId:a2.id,debit:0,credit:250.75}]}));
    state.id=entry.id; assert(state.id,'no journal id');
    const row=await inCtx(c.key+' readback',()=>prisma.journalEntry.findFirst(
      {where:{id:state.id},select:{totalDebit:true,totalCredit:true}}));
    assert(dec(row.totalDebit)==='250.75'&&dec(row.totalCredit)==='250.75','journal totals mismatch');
    await wrongMustThrow(c,'deleteEntry',()=>svc.deleteEntry(state.id));
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await inCtx(c.key+' deleteEntry',()=>svc.deleteEntry(state.id));
    assert(!(await rowExists(c.model,state.id)),'still exists after delete');
    await cleanupPrisma(c,'account',a1.id); await cleanupPrisma(c,'account',a2.id);
    await cleanupPrisma(c,'financialPeriod',period.id);
    state.done=true;
  },
  'commissions.writes': async(c,svc,state)=>{
    const empId=await seedEmployee(c);
    const st=await inCtx(c.key+' seed-status',()=>prisma.orderStatus.upsert({
      where:{tenantId_name:{tenantId:TENANT,name:'SyntheticProof'}},update:{},
      create:{tenantId:TENANT,name:'SyntheticProof'},select:{id:true}}));
    state.cleanupFns.push(async()=>cleanupPrisma(c,'employee',empId));
    const rule=await inCtx(c.key+' createRule',()=>svc.createRule(
      {employeeId:empId,amountType:'fixed',amount:75.50,triggerStatusId:st.id,isActive:false}));
    state.id=rule.id; assert(state.id,'no rule id');
    await inCtx(c.key+' updateRule',()=>svc.updateRule(state.id,{amount:80.25}));
    const row=await inCtx(c.key+' readback',()=>prisma.commissionRule.findFirst(
      {where:{id:state.id},select:{amount:true}}));
    assert(dec(row.amount)==='80.25','rule poisha mismatch');
    await wrongMustThrow(c,'updateRule',()=>svc.updateRule(state.id,{amount:1}));
    await wrongMustThrow(c,'setActive',()=>svc.setActive(state.id,true));
    await cleanupPrisma(c,c.model,state.id); // deleteRule is separate closure
    await cleanupPrisma(c,'employee',empId);
    state.done=true;
  },
  'referrals.writes': async(c,svc,state)=>{
    const before=await inCtx(c.key+' settings-before',()=>
      prisma.systemSetting.findFirst({where:{key:'referral_settings'},select:{value:true}}));
    state.cleanupFns.push(async()=>{ if(before) await inCtx(c.key+' restore-settings',()=>
      prisma.systemSetting.updateMany({where:{key:'referral_settings'},data:{value:before.value}}));
      else await inCtx(c.key+' restore-settings',()=>
      prisma.systemSetting.deleteMany({where:{key:'referral_settings'}})); });
    const profile=await inCtx(c.key+' seed-profile',()=>prisma.userProfile.create({data:{
      tenantId:TENANT,firstName:'Synth',lastName:'Ref',username:'synthref-'+S,
      email:'synthref-'+S+'@example.invalid',phoneNumber:'018'+String(Date.now()).slice(-8)},select:{id:true,phoneNumber:true}}));
    state.cleanupFns.push(async()=>cleanupPrisma(c,'userProfile',profile.id));
    await inCtx(c.key+' updateSettings',()=>svc.updateSettings(
      {enabled:true,rewardAmountPoisha:5000,friendRewardAmountPoisha:2500,minOrderPoisha:10000}));
    const referral=await inCtx(c.key+' getOrCreateReferral',()=>svc.getOrCreateReferral(profile.id));
    state.id=referral.id; assert(state.id&&referral.code,'no referral/code');
    const again=await inCtx(c.key+' getOrCreate-again',()=>svc.getOrCreateReferral(profile.id));
    assert(again.id===state.id,'getOrCreate not idempotent');
    const claimPhone='017'+String(Date.now()).slice(-8);
    await inCtx(c.key+' claimReferral',()=>svc.claimReferral(
      {code:referral.code,phone:claimPhone,name:'Synth Friend'}));
    await mustThrow(c,'claim-duplicate',()=>svc.claimReferral(
      {code:referral.code,phone:claimPhone,name:'Synth Friend'}));
    await wrongMustThrow(c,'claimReferral',()=>svc.claimReferral(
      {code:referral.code,phone:'016'+String(Date.now()).slice(-8),name:'Leak'}));
    await inCtx(c.key+' setActive-false',()=>svc.setActive(state.id,false));
    await inCtx(c.key+' cleanup-leads',()=>prisma.referralLead.deleteMany({where:{referralId:state.id}}));
    await cleanupPrisma(c,c.model,state.id);
    await cleanupPrisma(c,'userProfile',profile.id);
    if(before) await inCtx(c.key+' restore-settings2',()=>
      prisma.systemSetting.updateMany({where:{key:'referral_settings'},data:{value:before.value}}));
    else await inCtx(c.key+' restore-settings2',()=>
      prisma.systemSetting.deleteMany({where:{key:'referral_settings'}}));
    state.done=true;
  },
  'cod-mismatch.writes': async(c,svc,state)=>{
    const seed=await seedOrder(c,750);
    state.cleanupFns.push(async()=>{ await cleanupPrisma(c,'order',seed.orderId);
      await cleanupPrisma(c,'customerProfile',seed.customerId); });
    const alert=await inCtx(c.key+' seed-alert',()=>prisma.codMismatchAlert.create({data:{
      tenantId:TENANT,orderId:seed.orderId,courier:'synthetic',consignmentId:'SYN-'+S,
      courierAmount:700.25,systemDue:750.00,status:'open'},select:{id:true}}));
    state.id=alert.id;
    await wrongMustThrow(c,'resolve',()=>svc.resolve(state.id,'synthetic-probe',seed.orderId));
    await inCtx(c.key+' resolve',()=>svc.resolve(state.id,'synthetic-probe',seed.orderId));
    const row=await inCtx(c.key+' readback',()=>prisma.codMismatchAlert.findFirst(
      {where:{id:state.id},select:{status:true,courierAmount:true,systemDue:true}}));
    assert(row.status==='resolved'&&dec(row.courierAmount)==='700.25'&&dec(row.systemDue)==='750.00',
      'resolve readback mismatch '+JSON.stringify(row));
    await cleanupPrisma(c,'order',seed.orderId); // alert cascades
    await cleanupPrisma(c,'customerProfile',seed.customerId);
    state.done=true;
  },
  };
  for(const c of C){
    out('start',{key:c.key,part:REPLAY_PART||'all',ts:new Date().toISOString()});
    const svc=app.get(c.svc,{strict:false});
    const state={id:null,templateId:null,done:false,cleanupFns:[]};
    const svc2=c.svc2?app.get(c.svc2,{strict:false}):null;
    try{
      await RUNNERS[c.key](c,svc,state,svc2);
      out(c.key+'-gate',{pass:true});
    }catch(e){
      out('FAIL',c.key+' '+String(e?.message||e).slice(0,240)); fail=true;
      if(isTimeout(e)) fatal=true;
    }finally{
      if(!state.done){
        for(const fn of state.cleanupFns.reverse()){
          try{ await fn(); }catch(e){ out(c.key+'-cleanup-fn-error',String(e?.message||e).slice(0,160)); }
        }
        if(state.id) await cleanupPrisma(c,c.model,state.id);
        if(state.templateId) await cleanupPrisma(c,'emailTemplate',state.templateId);
      }
      mem(c.key+'-memory');
    }
  }
  console.log(fail?'EVIDENCE FAIL part='+(REPLAY_PART||'all')+' closures='+C.length
    :'EVIDENCE DONE PASS part='+(REPLAY_PART||'all')+' closures='+C.length);
  try{ await withTimeout(app.close(),CLOSE_TIMEOUT_MS,'app-close'); }
  catch(e){ out('close-error',String(e?.message||e).slice(0,160)); }
  process.exit(fatal?1:(fail?2:0));
})().catch(e=>{console.error('EVIDENCE FAILED',String(e?.stack||e).slice(0,500));process.exit(1);});
