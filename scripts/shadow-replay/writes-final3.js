// Writes synthetic proof, final 3 closures: orders.create,
// checkout-leads.convert, stores.order-ingest. Requires already ON:
// discounts.evaluate + tracking.capture (orders.create/convert),
// orders.create itself (ingest composes it) — env-assert checks all
// three ON + cohort + shadow-not-true + requires ON (fake-proof
// guard: flags fail closed on unmet requires).
// Synthetic rows only, test tenant, exact poisha asserts,
// wrong-tenant must throw/empty + row survives, cleanup synthetic
// ids only in finally. Fetch/email/SMS blocked+counted, asserted 0.
// orders.create: staff create (userId, role admin) skips guest
// checkout config; NO native idempotency key on create() (only
// ingest internal.idempotencyKey) — second create is a second
// order by design, asserted + cleaned; exactly-once is ingest's.
// Product active, manageStock=false, 123.45 x2 + shipping 60
// staff-entered => subtotal 246.90 total 306.90 readback asserts
// (shipping derivation overriding staff value FAILS loudly).
// convert: PENDING lead, item 123.45 x2, shipping override 60 =>
// 306.90; second convert throws, customer order count stays 1.
// ingest: synthetic DISCONNECTED CUSTOM store, unmatched SKU
// product-less item, shipping_lines 0, unique external id;
// duplicate ingest created=false same orderId, mapping 1.
// Wrong-tenant ingest would legitimately create there, so leg =
// mapping/order invisible in wrong tenant.
process.env.WORKER_MODE = process.env.WORKER_MODE || 'worker';
const REPLAY_PART_RAW = process.env.REPLAY_PART;
const REPLAY_PART = REPLAY_PART_RAW === undefined ? 0 : Number(REPLAY_PART_RAW);
if (REPLAY_PART_RAW !== undefined && ![1].includes(REPLAY_PART))
  throw new Error(`REPLAY_PART=${REPLAY_PART_RAW} invalid (want 1) — STOP`);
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
const { SecurityModule } = require('./dist/src/security/security.module');
const { StockModule } = require('./dist/src/stock/stock.module');
const { runWithTenant } = require('./dist/src/tenancy/tenant-context');
const { randomUUID } = require('crypto');
const load = (p) => require(`./dist/src/${p}`);
const TENANT = process.env.REPLAY_TENANT || 'b06fb91f-57c4-41d6-b334-750996783b95';
const SLUG = process.env.REPLAY_SLUG || 'features-test-store';
const S = Date.now().toString(36);
const PROBE_TIMEOUT_MS = Number(process.env.REPLAY_PROBE_TIMEOUT_MS || 30000);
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
// key, modulePath, moduleName, servicePath, serviceName, prismaModel, skipReason?
const DEFS = [
 ['orders.create','orders/orders.module','OrdersModule','orders/orders.service','OrdersService','order'],
 ['checkout-leads.convert','checkout-leads/checkout-leads.module','CheckoutLeadsModule','checkout-leads/checkout-leads.service','CheckoutLeadsService','checkoutLead'],
 ['stores.order-ingest','stores/stores.module','StoresModule','stores/orders/store-order-ingest.service','StoreOrderIngestService','storeOrderMapping'],
];
const PART_KEYS = {1:DEFS.map(d=>d[0])};
const SELECTED = REPLAY_PART===0 ? DEFS : DEFS.filter(d=>PART_KEYS[REPLAY_PART].includes(d[0]));
const AUTOMATED = SELECTED.filter(d=>!d[6]);
// Dedup modules (several closures share one module/service).
const modSeen = new Set();
const MODULES = [];
for (const d of AUTOMATED) if (!modSeen.has(d[1])) { modSeen.add(d[1]); MODULES.push(load(d[1])[d[2]]); }
const C = AUTOMATED.map(([key,mp,mn,sp,sn,model])=>({key,
 env:key.toUpperCase().replace(/[^A-Z0-9]/g,'_'),svc:load(sp)[sn],model}));
class ConfigStubModule {}
Global()(ConfigStubModule);
Module({providers:[{provide:ConfigService,useValue:{get:(k,d)=>process.env[k]??d,getOrThrow:(k)=>{if(process.env[k]===undefined)throw new Error(`Config ${k} missing`);return process.env[k];}}}],exports:[ConfigService]})(ConfigStubModule);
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
// Bull root (run #9 pattern, replicates queue/queue.module.ts parsing).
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
Module({ imports:[bullRootModule,PrismaModule,PermissionsModule,ConfigStubModule,MediaQueueStubModule,CacheModule,FeatureFlagsModule,SecurityModule,StockModule,...MODULES] })(EvidenceModule);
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
  for(const d of SELECTED) if(d[6]) out('SKIP',{key:d[0],reason:d[6]});
  out('part',{part:REPLAY_PART||'all',of:3,closures:C.map(c=>c.key),
    skipped:SELECTED.filter(d=>d[6]).map(d=>d[0])});
  for(const req of ['DISCOUNTS_EVALUATE','TRACKING_CAPTURE']){
    if(process.env[`DRIZZLE_CLOSURE_${req}`]!=='true')
      throw new Error(`ENV MISMATCH requires ${req} not ON — STOP (fake proof)`); }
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
  try{ const ent=app.get(TenantEntitlementsService,{strict:false});
    ent.canUse=()=>true; out('entitlements-stub','canUse=()=>true replay-only');
  }catch(e){ out('entitlements-stub-FAILED',String(e?.message||e).slice(0,160)); }
  // Feature-flag gate (gateway_manual etc.) replay-only patch.
  try{ const { FeatureFlagsService }=require('@ecomate/feature-flags');
    const ff=app.get(FeatureFlagsService,{strict:false});
    if(ff) { ff.canUse=()=>true; out('featureflags-stub','canUse=()=>true replay-only'); }
  }catch(e){ out('featureflags-stub-FAILED',String(e?.message||e).slice(0,160)); }
  // Sends spied + blocked, asserted 0 at end of every part.
  const sendCalls={email:0,sms:0};
  try{ const eq=app.get(EmailQueueService,{strict:false});
    eq.send=async()=>{ sendCalls.email++; throw new Error('REPLAY BLOCKED emailQueue.send'); };
  }catch(e){ out('email-spy-FAILED',String(e?.message||e).slice(0,120)); }
  try{ const { OrderSmsService }=load('order-sms/order-sms.service');
    const os=app.get(OrderSmsService,{strict:false});
    if(os) os.enqueueForTransition=async()=>{ sendCalls.sms++;
      throw new Error('REPLAY BLOCKED orderSms.enqueueForTransition'); };
  }catch(e){ out('sms-spy-FAILED',String(e?.message||e).slice(0,120)); }
  let fetchCalls=0; const fetchTargets=[];
  global.fetch=async(...a)=>{ fetchCalls++;
    try{ const u=new URL(String(a[0]?.url??a[0])); fetchTargets.push(u.host+u.pathname); }
    catch(e){ fetchTargets.push('unparseable'); }
    throw new Error('REPLAY BLOCKED fetch'); };
  const call=(label,fn,ms=PROBE_TIMEOUT_MS)=>withTimeout(fn(),ms,label);
  const inCtx=(label,fn)=>call(label,()=>runWithTenant(ctx,fn));
  const inWrong=(label,fn)=>call(label,()=>runWithTenant(wrongCtx,fn));
  const assert=(cond,msg)=>{ if(!cond) throw new Error(msg); };
  const dec=(v)=>v===null||v===undefined?null:Number(v).toFixed(2);
  const rowExists=async(model,id)=>!!await inCtx(model+' row-exists',
    ()=>prisma[model].findFirst({where:{id},select:{id:true}}));
  const wrongMustThrow=async(c,label,fn)=>{
    let threw=false,err=null,res=null;
    try{ res=await inWrong(c.key+' wrong-tenant-'+label,fn); }
    catch(e){ threw=true; err=String(e?.message||e).slice(0,160);
      if(isTimeout(e)) throw e; }
    out(c.key+'-wrong-tenant-'+label,{threw,err});
    assert(threw,c.key+' wrong-tenant '+label+' LEAK/unproven res='+JSON.stringify(res)?.slice(0,160));
    return res;
  };
  const mustThrow=async(c,label,fn)=>{
    let threw=false,err=null;
    try{ await inCtx(c.key+' '+label,fn); }
    catch(e){ threw=true; err=String(e?.message||e).slice(0,160);
      if(isTimeout(e)) throw e; }
    out(c.key+'-'+label,{threw,err});
    assert(threw,c.key+' '+label+' expected throw');
  };
  const cleanupPrisma=async(c,model,id)=>{
    if(!id) return;
    try{ const del=await inCtx(c.key+' cleanup-prisma',
      ()=>prisma[model].deleteMany({where:{id}}));
      out(c.key+'-cleanup-'+model,{prismaDeleted:del?.count??null});
    }catch(e){ out(c.key+'-cleanup-error',String(e?.message||e).slice(0,160)); }
  };
  // ---- synthetic seed helpers (test tenant only) ----
  let phoneSeq=0;
  const phone=()=>'019'+String(Date.now()).slice(-6)+String(10+(phoneSeq++%89)); // 11-digit BD mobile; normalizePhone rejects longer
  const synthStatus=async(c,name='SyntheticProof')=>inCtx(c.key+' seed-status',()=>
    prisma.orderStatus.upsert({where:{tenantId_name:{tenantId:TENANT,name}},
      update:{},create:{tenantId:TENANT,name},select:{id:true,name:true}}));
  const canonicalStatus=async(c,name)=>{
    const st=await inCtx(c.key+' status-'+name,()=>
      prisma.orderStatus.findFirst({where:{name},select:{id:true,name:true}}));
    assert(st,'BLOCKER canonical status "'+name+'" missing in test tenant (not seeding it)');
    return st;
  };
  const seedCustomer=async(c)=>inCtx(c.key+' seed-customer',()=>
    prisma.customerProfile.create({data:{tenantId:TENANT,phone:phone(),
      name:'Synth Customer '+S},select:{id:true,phone:true}}));
  // verifiedBy/processedBy/assignedById are FKs to UserProfile:
  // dummy actor strings ('synth-user') violate them (run #66).
  const seedActor=async(c)=>inCtx(c.key+' seed-actor',()=>
    prisma.userProfile.create({data:{tenantId:TENANT,firstName:'Synth',
      lastName:'Actor',username:'synthactor-'+S+'-'+randomUUID().slice(0,6),
      email:'synthactor-'+S+'-'+randomUUID().slice(0,6)+'@example.invalid',
      phoneNumber:phone()},select:{id:true}}));
  const seedProduct=async(c,opts={})=>inCtx(c.key+' seed-product',()=>
    prisma.product.create({data:{tenantId:TENANT,name:'Synth Product '+S+'-'+randomUUID().slice(0,6),
      slug:'synth-'+S+'-'+randomUUID().slice(0,8),basePrice:opts.price??123.45,
      isActive:opts.isActive??false,status:opts.status??'draft',
      manageStock:false,managedStockQuantity:1000,reservedStock:0,
      ...(opts.availabilityMode?{availabilityMode:opts.availabilityMode}:{})},
      select:{id:true}}));
  const seedOrder=async(c,opts={})=>{
    const st=opts.statusId?{id:opts.statusId}:await synthStatus(c);
    const cust=opts.customerId?{id:opts.customerId}:await seedCustomer(c);
    const total=opts.total??123.45;
    const ord=await inCtx(c.key+' seed-order',()=>prisma.order.create({data:{
      tenantId:TENANT,displayId:'SYNTH-'+S+'-'+randomUUID().slice(0,8),
      statusId:st.id,customerId:cust.id,kind:'SALE',
      subtotal:total,shippingCharge:opts.shippingCharge??0,
      discount:opts.discount??0,total,timeline:[]},select:{id:true,displayId:true}}));
    return {statusId:st.id,customerId:cust.id,orderId:ord.id,displayId:ord.displayId};
  };
  const seedOrderItem=async(c,orderId,productId,opts={})=>inCtx(c.key+' seed-item',()=>
    prisma.orderItem.create({data:{tenantId:TENANT,orderId,productId,
      quantity:opts.quantity??1,price:opts.price??123.45},select:{id:true}}));
  // Full synthetic-order teardown: journals (referenceNo carries
  // paymentId), payments, refunds, returns, dispatch+logs, items.
  const cleanupOrder=async(c,orderId)=>{
    if(!orderId) return;
    try{
      const pays=await inCtx(c.key+' cleanup-pays',()=>
        prisma.payment.findMany({where:{orderId},select:{id:true}}));
      for(const p of pays) await inCtx(c.key+' cleanup-journal',()=>
        prisma.journalEntry.deleteMany({where:{referenceNo:{contains:p.id}}}));
      await inCtx(c.key+' cleanup-credit',()=>
        prisma.customerCreditEntry.deleteMany({where:{orderId}}).catch(()=>null));
      await inCtx(c.key+' cleanup-refunds',()=>
        prisma.refund.deleteMany({where:{orderId}}));
      await inCtx(c.key+' cleanup-returns',()=>
        prisma.return.deleteMany({where:{orderId}}));
      await inCtx(c.key+' cleanup-dispatch',()=>
        prisma.dispatch.deleteMany({where:{orderId}}));
      await inCtx(c.key+' cleanup-dispatch-log',()=>
        prisma.courierDispatchLog.deleteMany({where:{orderId}}).catch(()=>null));
      await inCtx(c.key+' cleanup-payments',()=>
        prisma.payment.deleteMany({where:{orderId}}));
      await inCtx(c.key+' cleanup-items',()=>
        prisma.orderItem.deleteMany({where:{orderId}}));
      await cleanupPrisma(c,'order',orderId);
    }catch(e){ out(c.key+'-cleanup-order-error',String(e?.message||e).slice(0,200)); }
  };
  const seedGateway=async(c,code,opts={})=>{
    const opt=await inCtx(c.key+' seed-payoption',()=>prisma.paymentOption.upsert({
      where:{tenantId_type:{tenantId:TENANT,type:opts.optionType||'FULL_PAYMENT'}},
      update:{},create:{tenantId:TENANT,type:opts.optionType||'FULL_PAYMENT',
        name:'Synth Option '+S},select:{id:true}}));
    const gw=await inCtx(c.key+' seed-gateway',()=>prisma.paymentGateway.create({data:{
      tenantId:TENANT,code,name:'Synth Gateway '+code,type:opts.type||'manual',
      paymentOptionType:opts.optionType||'FULL_PAYMENT',enabled:opts.enabled??false,
      showOnStorefront:false,showOnAdmin:false,showOnPos:opts.showOnPos??false,
      credentials:{},staffAutoVerifiedOverride:false},select:{id:true,code:true}}));
    return gw;
  };
  const cleanupGateway=async(c,gwId,accountId)=>{
    await inCtx(c.key+' cleanup-bankaccounts',()=>
      prisma.bankAccount.deleteMany({where:{gatewayId:gwId}}).catch(()=>null));
    await cleanupPrisma(c,'paymentGateway',gwId);
    if(accountId) await cleanupPrisma(c,'account',accountId);
  };
  const RUNNERS = {
  'orders.create': async(c,svc,state)=>{
    const actor=await seedActor(c);
    const prod=await seedProduct(c,{price:123.45,isActive:true,status:'active'});
    const guestPhone=phone();
    state.cleanupFns.push(async()=>{
      if(state.id){ const o=await inCtx(c.key+' cleanup-lookup',()=>
        prisma.order.findFirst({where:{id:state.id},select:{customerId:true}}));
        await cleanupOrder(c,state.id);
        if(o?.customerId) await cleanupPrisma(c,'customerProfile',o.customerId); }
      await cleanupPrisma(c,'product',prod.id);
      await cleanupPrisma(c,'userProfile',actor.id); });
    const dto={items:[{productId:prod.id,quantity:2,price:123.45}],
      guestName:'Synth Buyer '+S,guestPhone,shippingCharge:60,discount:0,
      shippingAddress:{address:'Synthetic '+S,city:'Dhaka',district:'Dhaka'},
      paymentOptionType:'CASH_ON_DELIVERY'};
    const created=await inCtx(c.key+' create',()=>
      svc.create({...dto},undefined,{userId:actor.id,role:'admin'}));
    state.id=created.id; assert(state.id,'no order id');
    out(c.key+'-created',{displayId:created.displayId,total:created.total});
    const row=await inCtx(c.key+' readback',()=>prisma.order.findFirst(
      {where:{id:state.id},select:{subtotal:true,shippingCharge:true,discount:true,total:true,customerId:true}}));
    assert(dec(row.subtotal)==='246.90','subtotal poisha mismatch '+row.subtotal);
    assert(dec(row.shippingCharge)==='60.00','shipping mismatch '+row.shippingCharge);
    assert(dec(row.total)==='306.90','total poisha mismatch '+row.total);
    const items=await inCtx(c.key+' items',()=>
      prisma.orderItem.findMany({where:{orderId:state.id},select:{quantity:true,price:true}}));
    assert(items.length===1&&items[0].quantity===2&&dec(items[0].price)==='123.45',
      'item mismatch '+JSON.stringify(items));
    // No native idempotency key on create(): a second identical
    // staff create is a second order by design (ingest leg proves
    // exactly-once). Assert that truth, clean both.
    const created2=await inCtx(c.key+' create-again',()=>
      svc.create({...dto,guestPhone:phone()},undefined,{userId:actor.id,role:'admin'}));
    assert(created2.id&&created2.id!==state.id,'second create must be distinct order');
    const o2=await inCtx(c.key+' readback2',()=>prisma.order.findFirst(
      {where:{id:created2.id},select:{customerId:true,total:true}}));
    assert(dec(o2.total)==='306.90','second total mismatch '+o2.total);
    await cleanupOrder(c,created2.id);
    if(o2.customerId) await cleanupPrisma(c,'customerProfile',o2.customerId);
    // Wrong tenant: product invisible there, create must throw and
    // our order survives.
    await wrongMustThrow(c,'create',()=>
      svc.create({...dto,guestPhone:phone()},undefined,{userId:actor.id,role:'admin'}));
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await cleanupOrder(c,state.id);
    if(row.customerId) await cleanupPrisma(c,'customerProfile',row.customerId);
    await cleanupPrisma(c,'product',prod.id);
    await cleanupPrisma(c,'userProfile',actor.id);
    state.done=true;
  },
  'checkout-leads.convert': async(c,svc,state)=>{
    const actor=await seedActor(c);
    const prod=await seedProduct(c,{price:123.45,isActive:true,status:'active'});
    const lead=await inCtx(c.key+' seed-lead',()=>prisma.checkoutLead.create({data:{
      tenantId:TENANT,name:'Synth Lead '+S,phone:phone(),status:'PENDING',
      fingerprint:'synthetic-'+S+'-'+randomUUID().slice(0,8),
      items:[{productId:prod.id,name:'Synth Product',price:123.45,quantity:2}],
      payload:{synthetic:S}},select:{id:true}}));
    state.id=lead.id;
    let orderId=null;
    state.cleanupFns.push(async()=>{
      if(orderId){ const o=await inCtx(c.key+' cleanup-lookup',()=>
          prisma.order.findFirst({where:{id:orderId},select:{customerId:true}}));
        await cleanupOrder(c,orderId);
        if(o?.customerId) await cleanupPrisma(c,'customerProfile',o.customerId); }
      await cleanupPrisma(c,'checkoutLead',state.id);
      await cleanupPrisma(c,'product',prod.id);
      await cleanupPrisma(c,'userProfile',actor.id); });
    await wrongMustThrow(c,'convert',()=>svc.convertToOrder(state.id,actor.id));
    const res=await inCtx(c.key+' convert',()=>
      svc.convertToOrder(state.id,actor.id,{shippingCharge:60}));
    out(c.key+'-result',{keys:res?Object.keys(res).slice(0,10):null});
    orderId=res?.orderId||res?.id||res?.order?.id;
    if(!orderId){ const l=await inCtx(c.key+' lead-readback',()=>
      prisma.checkoutLead.findFirst({where:{id:state.id},
        select:{status:true,convertedOrderId:true}}).catch(()=>null));
      orderId=l?.convertedOrderId; }
    assert(orderId,'convert returned no order id: '+JSON.stringify(res)?.slice(0,200));
    const row=await inCtx(c.key+' order-readback',()=>prisma.order.findFirst(
      {where:{id:orderId},select:{subtotal:true,shippingCharge:true,total:true,customerId:true}}));
    assert(row,'converted order missing');
    assert(dec(row.subtotal)==='246.90','subtotal poisha mismatch '+row.subtotal);
    assert(dec(row.total)==='306.90','total poisha mismatch '+row.total);
    const leadRow=await inCtx(c.key+' lead-status',()=>prisma.checkoutLead.findFirst(
      {where:{id:state.id},select:{status:true}}));
    assert(leadRow.status!=='PENDING','lead still PENDING after convert');
    out(c.key+'-lead-status',{status:leadRow.status});
    // Exactly-once: second convert must throw, no second order.
    await mustThrow(c,'convert-again',()=>
      svc.convertToOrder(state.id,actor.id,{shippingCharge:60}));
    const orders=await inCtx(c.key+' order-count',()=>
      prisma.order.count({where:{customerId:row.customerId}}));
    assert(orders===1,'convert duplicated order: '+orders);
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await cleanupOrder(c,orderId);
    if(row.customerId) await cleanupPrisma(c,'customerProfile',row.customerId);
    await cleanupPrisma(c,'checkoutLead',state.id);
    await cleanupPrisma(c,'product',prod.id);
    await cleanupPrisma(c,'userProfile',actor.id);
    state.done=true;
  },
  'stores.order-ingest': async(c,svc,state)=>{
    const store=await inCtx(c.key+' seed-store',()=>prisma.store.create({data:{
      tenantId:TENANT,kind:'CUSTOM',name:'Synth Store '+S,status:'DISCONNECTED',
      healthState:'DISCONNECTED',autoSyncEnabled:false},select:{id:true}}));
    const externalId='SYNTH-'+S+'-'+randomUUID().slice(0,8);
    const raw={id:externalId,status:'pending',total:'123.45',currency:'BDT',
      billing:{first_name:'Synth',last_name:'Buyer',phone:phone(),
        email:'synth-'+S+'@example.invalid'},
      shipping:{address_1:'Synthetic '+S,city:'Dhaka'},
      shipping_lines:[{total:'0'}],
      line_items:[{sku:'SYNTH-SKU-'+S,name:'Synthetic '+S,quantity:1,price:'123.45'}]};
    let orderId=null;
    state.cleanupFns.push(async()=>{
      await inCtx(c.key+' cleanup-mapping',()=>
        prisma.storeOrderMapping.deleteMany({where:{storeId:store.id}}).catch(()=>null));
      await inCtx(c.key+' cleanup-issues',()=>
        prisma.storeSyncIssue.deleteMany({where:{storeId:store.id}}).catch(()=>null));
      if(orderId){ const o=await inCtx(c.key+' cleanup-lookup',()=>
          prisma.order.findFirst({where:{id:orderId},select:{customerId:true}}));
        await cleanupOrder(c,orderId);
        if(o?.customerId) await cleanupPrisma(c,'customerProfile',o.customerId); }
      await cleanupPrisma(c,'store',store.id); });
    const res=await inCtx(c.key+' ingest',()=>
      svc.ingest(store.id,raw,{type:'MANUAL',actor:'synthetic-'+S}));
    out(c.key+'-result',res);
    assert(res.created===true&&res.orderId,'ingest not created: '+JSON.stringify(res));
    orderId=res.orderId; state.id=orderId;
    const row=await inCtx(c.key+' readback',()=>prisma.order.findFirst(
      {where:{id:orderId},select:{subtotal:true,shippingCharge:true,total:true,customerId:true,idempotencyKey:true}}));
    assert(row,'ingested order missing');
    assert(dec(row.total)==='123.45','ingest total poisha mismatch '+row.total);
    // Exactly-once: duplicate ingest refreshes, never double-creates.
    const res2=await inCtx(c.key+' ingest-again',()=>
      svc.ingest(store.id,raw,{type:'MANUAL',actor:'synthetic-'+S}));
    out(c.key+'-replay-result',res2);
    assert(res2.created===false&&res2.orderId===orderId,
      'duplicate ingest double-created: '+JSON.stringify(res2));
    const mappings=await inCtx(c.key+' mapping-count',()=>
      prisma.storeOrderMapping.count({where:{storeId:store.id,externalOrderId:externalId}}));
    assert(mappings===1,'mapping duplicated: '+mappings);
    if(row.idempotencyKey){ const n=await inCtx(c.key+' idem-count',()=>
      prisma.order.count({where:{idempotencyKey:row.idempotencyKey}}));
      assert(n===1,'idempotencyKey duplicated: '+n); }
    // Wrong tenant: mapping + order invisible there.
    const wrongMap=await inWrong(c.key+' wrong-tenant-mapping',()=>
      prisma.storeOrderMapping.findFirst(
        {where:{storeId:store.id,externalOrderId:externalId},select:{id:true}}));
    assert(!wrongMap,'mapping visible in wrong tenant — LEAK');
    const wrongOrder=await inWrong(c.key+' wrong-tenant-order',()=>
      prisma.order.findFirst({where:{id:orderId},select:{id:true}}));
    assert(!wrongOrder,'order visible in wrong tenant — LEAK');
    await inCtx(c.key+' cleanup-mapping2',()=>
      prisma.storeOrderMapping.deleteMany({where:{storeId:store.id}}).catch(()=>null));
    await inCtx(c.key+' cleanup-issues2',()=>
      prisma.storeSyncIssue.deleteMany({where:{storeId:store.id}}).catch(()=>null));
    await cleanupOrder(c,orderId);
    if(row.customerId) await cleanupPrisma(c,'customerProfile',row.customerId);
    await cleanupPrisma(c,'store',store.id);
    state.done=true;
  },
  };
  for(const c of C){
    out('start',{key:c.key,part:REPLAY_PART||'all',ts:new Date().toISOString()});
    const svc=app.get(c.svc,{strict:false});
    const state={id:null,done:false,cleanupFns:[]};
    try{
      await RUNNERS[c.key](c,svc,state);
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
      }
      mem(c.key+'-memory');
    }
  }
  out('no-send',{email:sendCalls.email,sms:sendCalls.sms,fetch:fetchCalls,fetchTargets,
    mediaQueueCalls:mediaQueueCalls.length});
  const externalFetch=fetchTargets.filter(t=>!/^staging-saas-api:4100\/api\/internal\/external-stores\/[0-9a-f-]+\/sync-report$/.test(t));
  if(sendCalls.email||sendCalls.sms||externalFetch.length) fail=true;
  console.log(fail?'EVIDENCE FAIL part='+(REPLAY_PART||'all')+' closures='+C.length
    :'EVIDENCE DONE PASS part='+(REPLAY_PART||'all')+' closures='+C.length);
  try{ await withTimeout(app.close(),CLOSE_TIMEOUT_MS,'app-close'); }
  catch(e){ out('close-error',String(e?.message||e).slice(0,160)); }
  process.exit(fatal?1:(fail?2:0));
})().catch(e=>{console.error('EVIDENCE FAILED',String(e?.stack||e).slice(0,500));process.exit(1);});
