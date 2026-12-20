// Writes synthetic proof, Money batch 2 (24 closures, 3 parts of 8).
// DO NOT RUN until DEC-29 scan+apply PASS on staging (composite FK
// gate) AND money1 closures ON (discounts.evaluate, customer-credit,
// journal-posting). Synthetic rows only, test tenant, exact poisha
// asserts (Decimal string compare), idempotency replay where the
// closure supports it, wrong-tenant must throw/empty + row survives,
// cleanup/void/trash synthetic ids only in finally.
// EXCLUDED from env (SKIP lines, evidence):
// - orders.create: registry requires discounts.evaluate +
//   tracking.capture; tracking.capture is Group D, not yet ON.
//   ClosureFlags #enabledFor fails closed on unmet requires, so ON
//   without it silently serves Prisma = fake proof. Same for
// - checkout-leads.convert: requires tracking.capture.
// - stores.order-ingest: requires orders.create (transitively
//   tracking.capture). All three rejoin once Group D lands.
// Partial legs: orders.writes addNote/rotate/bulkAssign (trash
// goods-left only if a Delivered status already exists),
// refunds.writes pending->rejected only, returns.writes transit/
// parcel-back/close only (create is returns.create-adjust),
// gateways.writes bank-account CRUD only (gateway create is
// credential-merge pinned), gateways.pgw-claim repository
// reserve/bind/settle/markFailed only (provider legs NEVER called,
// no external bKash call), stores.order-reconcile stamp-window leg
// via runStore on a synthetic NATIVE store (providerFor throws
// BR-20 before any fetch; tickHourly NEVER called — it would
// enqueue real stores), customers.writes block/unblock+linkPhones,
// import.order-create one CSV row (canonical statuses must already
// exist, else BLOCKER — ensureStatuses would seed them live).
// Guardrails: WORKER_MODE=worker, MediaQueue stub, Bull root, real
// Security/Stock, env-assert ON+cohort+shadow-not-true (automated
// only), sends spied+blocked (EmailQueueService.send,
// OrderSmsService.enqueueForTransition) asserted 0, timeouts FAIL.
process.env.WORKER_MODE = process.env.WORKER_MODE || 'worker';
const REPLAY_PART_RAW = process.env.REPLAY_PART;
const REPLAY_PART = REPLAY_PART_RAW === undefined ? 0 : Number(REPLAY_PART_RAW);
if (REPLAY_PART_RAW !== undefined && ![1,2,3].includes(REPLAY_PART))
  throw new Error(`REPLAY_PART=${REPLAY_PART_RAW} invalid (want 1|2|3) — STOP`);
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
 ['orders.create','orders/orders.module','OrdersModule','orders/orders.service','OrdersService','order',
  'requires tracking.capture (Group D, not ON); flags fail closed => Prisma fake proof'],
 ['orders.writes','orders/orders.module','OrdersModule','orders/orders.service','OrdersService','order'],
 ['payments.create-verify','payments/payments.module','PaymentsModule','payments/payments.service','PaymentsService','payment'],
 ['payments.settlement-account','gateways/gateway.module','GatewayModule','gateways/gateway-config.controller','GatewayConfigController','paymentGateway'],
 ['refunds.create-approve','refunds/refunds.module','RefundsModule','refunds/refunds.service','RefundsService','refund'],
 ['refunds.create-target-status','refunds/refunds.module','RefundsModule','refunds/refunds.service','RefundsService','refund'],
 ['refunds.writes','refunds/refunds.module','RefundsModule','refunds/refunds.service','RefundsService','refund'],
 ['returns.writes','returns/returns.module','ReturnsModule','returns/returns.service','ReturnsService','return'],
 ['pos.sale-create','pos/pos.module','PosModule','pos/pos-orders.service','PosOrdersService','order'],
 ['purchases.create','purchases/purchases.module','PurchasesModule','purchases/purchases.service','PurchasesService','purchase'],
 ['purchases.writes','purchases/purchases.module','PurchasesModule','purchases/purchases.service','PurchasesService','purchase'],
 ['dispatch.create','dispatch/dispatch.module','DispatchModule','dispatch/dispatch.service','DispatchService','dispatch'],
 ['dispatch-cancel.confirm','dispatch-cancel/dispatch-cancel.module','DispatchCancelModule','dispatch-cancel/dispatch-cancel.service','DispatchCancelService','dispatch'],
 ['exchange.create','exchange/exchange.module','ExchangeModule','exchange/exchange.service','ExchangeService','order'],
 ['rtn.create','rtn/rtn.module','RtnModule','rtn/rtn.service','RtnService','order'],
 ['checkout-leads.convert','checkout-leads/checkout-leads.module','CheckoutLeadsModule','checkout-leads/checkout-leads.service','CheckoutLeadsService','checkoutLead',
  'requires tracking.capture (Group D, not ON); flags fail closed => Prisma fake proof'],
 ['checkout-leads.writes','checkout-leads/checkout-leads.module','CheckoutLeadsModule','checkout-leads/checkout-leads.service','CheckoutLeadsService','checkoutLead'],
 ['import.order-create','import/import.module','ImportModule','import/order-import.service','OrderImportService','order'],
 ['stores.order-ingest','stores/stores.module','StoresModule','stores/orders/store-order-ingest.service','StoreOrderIngestService','storeOrderMapping',
  'requires orders.create, transitively tracking.capture (Group D, not ON)'],
 ['stores.order-reconcile','stores/stores.module','StoresModule','stores/orders/store-order-reconcile.service','StoreOrderReconcileService','syncRun'],
 ['gateways.writes','gateways/gateway.module','GatewayModule','gateways/gateway-config.controller','GatewayConfigController','bankAccount'],
 ['gateways.pgw-claim','gateways/gateway.module','GatewayModule','gateways/bkash-pgw.service','BkashPgwService','payment'],
 ['customers.writes','customers/customers.module','CustomersModule','customers/customers.service','CustomersService','userProfile'],
 ['customers.order-money-summary','customers/customers.module','CustomersModule','customers/customers.service','CustomersService','userProfile'],
];
const PART_KEYS = {1:DEFS.slice(0,8).map(d=>d[0]),2:DEFS.slice(8,16).map(d=>d[0]),3:DEFS.slice(16).map(d=>d[0])};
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
  'orders.writes': async(c,svc,state)=>{
    const seed=await seedOrder(c,{total:123.45});
    state.id=seed.orderId;
    state.cleanupFns.push(async()=>{ await cleanupOrder(c,seed.orderId);
      await cleanupPrisma(c,'customerProfile',seed.customerId); });
    await inCtx(c.key+' addNote',()=>svc.addNote(seed.orderId,'synthetic-'+S,'private','synth-user'));
    let row=await inCtx(c.key+' readback',()=>prisma.order.findFirst(
      {where:{id:seed.orderId},select:{timeline:true,total:true}}));
    assert(JSON.stringify(row.timeline).includes('synthetic-'+S),'note not in timeline');
    assert(dec(row.total)==='123.45','total poisha mismatch');
    const rot=await inCtx(c.key+' rotateViewToken',()=>svc.rotateViewToken(seed.orderId));
    assert(rot?.viewToken,'no viewToken after rotate');
    const rot2=await inCtx(c.key+' rotateViewToken2',()=>svc.rotateViewToken(seed.orderId));
    assert(rot2.viewToken&&rot2.viewToken!==rot.viewToken,'rotate not rotating');
    const assign=await inCtx(c.key+' bulkAssign-null',()=>svc.bulkAssign([seed.orderId],null));
    assert(assign.updated===1,'bulkAssign count mismatch '+JSON.stringify(assign));
    await wrongMustThrow(c,'addNote',()=>svc.addNote(seed.orderId,'Leak','private','synth-user'));
    await wrongMustThrow(c,'rotateViewToken',()=>svc.rotateViewToken(seed.orderId));
    const wrongAssign=await inWrong(c.key+' wrong-tenant-bulkAssign',
      ()=>svc.bulkAssign([seed.orderId],null));
    out(c.key+'-wrong-bulkAssign',{updated:wrongAssign?.updated});
    assert(wrongAssign?.updated===0,'wrong-tenant bulkAssign LEAK');
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    // Trash/restore goods-left branch only if Delivered already exists
    // (pre-dispatch trash is orders.cancel-return-stock, not this key).
    const delivered=await inCtx(c.key+' delivered-lookup',()=>
      prisma.orderStatus.findFirst({where:{name:'Delivered'},select:{id:true}}));
    if(delivered){
      const seed2=await seedOrder(c,{statusId:delivered.id,total:10});
      state.cleanupFns.push(async()=>{ await cleanupOrder(c,seed2.orderId);
        await cleanupPrisma(c,'customerProfile',seed2.customerId); });
      await inCtx(c.key+' trash',()=>svc.trash(seed2.orderId,'synth-user'));
      row=await inCtx(c.key+' trash-readback',()=>prisma.order.findFirst(
        {where:{id:seed2.orderId},select:{trashedAt:true}}));
      assert(row.trashedAt,'not trashed');
      await inCtx(c.key+' restore',()=>svc.restore(seed2.orderId,'synth-user'));
      row=await inCtx(c.key+' restore-readback',()=>prisma.order.findFirst(
        {where:{id:seed2.orderId},select:{trashedAt:true}}));
      assert(!row.trashedAt,'not restored');
      await cleanupOrder(c,seed2.orderId);
      await cleanupPrisma(c,'customerProfile',seed2.customerId);
    } else out(c.key+'-trash-skip','no Delivered status; goods-left leg unproven');
    await cleanupOrder(c,seed.orderId);
    await cleanupPrisma(c,'customerProfile',seed.customerId);
    state.done=true;
  },
  'payments.create-verify': async(c,svc,state)=>{
    const seed=await seedOrder(c,{total:500});
    const gw=await seedGateway(c,'synthpay-'+S);
    const actor=await seedActor(c);
    const verifier=await seedActor(c);
    state.cleanupFns.push(async()=>{ await cleanupOrder(c,seed.orderId);
      await cleanupPrisma(c,'customerProfile',seed.customerId);
      await cleanupGateway(c,gw.id);
      await cleanupPrisma(c,'userProfile',actor.id);
      await cleanupPrisma(c,'userProfile',verifier.id); });
    const created=await inCtx(c.key+' create',()=>svc.create(seed.orderId,
      {gatewayCode:gw.code,amount:123.45,transactionId:'SYNTH-'+S,notes:'synthetic-'+S},
      {userId:actor.id,isStaff:true}));
    state.id=created.id; assert(state.id,'no payment id');
    assert(dec(created.amount)==='123.45','amount poisha mismatch '+created.amount);
    out(c.key+'-created-status',{status:created.status});
    // Overpay leg is customer-credit (money1 ON): second payment
    // over total must grant excess, never double on replay-verify.
    const verified=await inCtx(c.key+' verify',()=>svc.verify(state.id,
      {status:'PAID',feeAmount:1.23,notes:'synthetic verify'},verifier.id));
    assert(verified.status==='PAID','verify not PAID: '+verified.status);
    let row=await inCtx(c.key+' readback',()=>prisma.payment.findFirst(
      {where:{id:state.id},select:{amount:true,feeAmount:true,status:true}}));
    assert(dec(row.amount)==='123.45'&&dec(row.feeAmount)==='1.23','readback poisha mismatch');
    await wrongMustThrow(c,'verify',()=>svc.verify(state.id,{status:'FAILED'},actor.id));
    await wrongMustThrow(c,'create',()=>svc.create(seed.orderId,
      {gatewayCode:gw.code,amount:1},{userId:actor.id,isStaff:true}));
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await cleanupOrder(c,seed.orderId);
    await cleanupPrisma(c,'customerProfile',seed.customerId);
    await cleanupGateway(c,gw.id);
    await cleanupPrisma(c,'userProfile',actor.id);
    await cleanupPrisma(c,'userProfile',verifier.id);
    state.done=true;
  },
  'payments.settlement-account': async(c,svc,state)=>{
    // Real entry: createGateway (disabled, synthetic code, no
    // accountId) -> ensureSettlementAccount Drizzle leg creates +
    // maps the namesake account. Replay via second gateway same
    // code is impossible (unique); idempotency = ensure on the
    // already-mapped gateway through upsertGateway is credential-
    // merge pinned, so assert single account row instead.
    const code='synthsettle-'+S;
    const created=await inCtx(c.key+' createGateway',()=>svc.createGateway({
      code,name:'Synth Settle '+S,type:'manual',paymentOptionType:'FULL_PAYMENT',
      enabled:false,showOnStorefront:false,showOnAdmin:false,showOnPos:false,
      credentials:{}}));
    state.id=created.id; assert(state.id,'no gateway id');
    assert(!('credentials' in created),'credentials leaked in response');
    const gw=await inCtx(c.key+' readback',()=>prisma.paymentGateway.findFirst(
      {where:{id:state.id},select:{accountId:true,enabled:true}}));
    assert(gw.enabled===false,'gateway not disabled');
    assert(gw.accountId,'settlement account not mapped');
    const acct=await inCtx(c.key+' account-readback',()=>prisma.account.findFirst(
      {where:{id:gw.accountId},select:{id:true,code:true,type:true,isActive:true}}));
    out(c.key+'-account',{code:acct?.code,type:acct?.type});
    assert(acct,'settlement account row missing');
    state.cleanupFns.push(async()=>cleanupGateway(c,state.id,acct.id));
    const dupes=await inCtx(c.key+' account-count',()=>
      prisma.account.count({where:{code:acct.code}}));
    assert(dupes===1,'settlement account duplicated: '+dupes);
    // Wrong tenant: same code create must not touch our gateway;
    // it may create its own tenant row — clean it, then assert ours
    // unchanged. (Create-in-wrong-tenant is legitimate; leak =
    // our row mutated.)
    let wrongCreated=null;
    try{ wrongCreated=await inWrong(c.key+' wrong-tenant-createGateway',
      ()=>svc.createGateway({code,name:'Leak',type:'manual',
        paymentOptionType:'FULL_PAYMENT',enabled:false,credentials:{}}));
    }catch(e){ out(c.key+'-wrong-create-threw',String(e?.message||e).slice(0,160)); }
    if(wrongCreated?.id){
      out(c.key+'-wrong-created-own-tenant',{id:wrongCreated.id});
      await inWrong(c.key+' wrong-cleanup',async()=>{
        await prisma.paymentGateway.deleteMany({where:{id:wrongCreated.id}});
        if(wrongCreated.accountId)
          await prisma.account.deleteMany({where:{id:wrongCreated.accountId}});
      });
    }
    const after=await inCtx(c.key+' readback-after',()=>prisma.paymentGateway.findFirst(
      {where:{id:state.id},select:{accountId:true,name:true}}));
    assert(after.accountId===gw.accountId&&after.name.includes('Synth Settle'),
      'gateway mutated by wrong tenant — LEAK');
    await cleanupGateway(c,state.id,acct.id);
    state.done=true;
  },
  'refunds.create-approve': async(c,svc,state)=>{
    const seed=await seedOrder(c,{total:500});
    const gw=await seedGateway(c,'synthrefund-'+S);
    const actor=await seedActor(c);
    state.cleanupFns.push(async()=>{ await cleanupOrder(c,seed.orderId);
      await cleanupPrisma(c,'customerProfile',seed.customerId);
      await cleanupGateway(c,gw.id);
      await cleanupPrisma(c,'userProfile',actor.id); });
    await inCtx(c.key+' seed-paid',()=>prisma.payment.create({data:{
      tenantId:TENANT,orderId:seed.orderId,gatewayCode:gw.code,amount:500,
      status:'PAID'},select:{id:true}}));
    const refund=await inCtx(c.key+' create',()=>svc.create(
      {orderId:seed.orderId,amount:123.45,method:gw.code,gatewayCode:gw.code,
       reason:'synthetic-'+S},actor.id));
    state.id=Array.isArray(refund)?refund[0].id:refund.id;
    assert(state.id,'no refund id');
    let row=await inCtx(c.key+' readback',()=>prisma.refund.findFirst(
      {where:{id:state.id},select:{amount:true,status:true}}));
    assert(dec(row.amount)==='123.45','refund poisha mismatch');
    out(c.key+'-created-status',{status:row.status});
    const mirror=await inCtx(c.key+' mirror',()=>prisma.payment.findMany(
      {where:{orderId:seed.orderId},select:{amount:true,status:true}}));
    assert(mirror.some(p=>dec(p.amount)==='-123.45'),
      'negative mirror ledger row missing '+JSON.stringify(mirror));
    if(row.status==='pending'){
      const approved=await inCtx(c.key+' updateStatus-approved',()=>
        svc.updateStatus(state.id,{status:'approved'},actor.id));
      assert(approved.status==='approved','not approved: '+approved.status);
    }
    // Cap: refund beyond remaining paid must throw (no double money).
    await mustThrow(c,'over-refund',()=>svc.create(
      {orderId:seed.orderId,amount:9999,method:gw.code,gatewayCode:gw.code,
       reason:'synthetic over'},actor.id));
    await wrongMustThrow(c,'updateStatus',()=>
      svc.updateStatus(state.id,{status:'completed'},actor.id));
    await wrongMustThrow(c,'create',()=>svc.create(
      {orderId:seed.orderId,amount:1,method:gw.code,gatewayCode:gw.code,
       reason:'Leak'},actor.id));
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await cleanupOrder(c,seed.orderId);
    await cleanupPrisma(c,'customerProfile',seed.customerId);
    await cleanupGateway(c,gw.id);
    await cleanupPrisma(c,'userProfile',actor.id);
    state.done=true;
  },
  'refunds.create-target-status': async(c,svc,state)=>{
    const seed=await seedOrder(c,{total:500});
    const gw=await seedGateway(c,'synthrt-'+S);
    const target=await synthStatus(c,'SyntheticRefundTarget');
    state.cleanupFns.push(async()=>{ await cleanupOrder(c,seed.orderId);
      await cleanupPrisma(c,'customerProfile',seed.customerId);
      await cleanupGateway(c,gw.id); });
    await inCtx(c.key+' seed-paid',()=>prisma.payment.create({data:{
      tenantId:TENANT,orderId:seed.orderId,gatewayCode:gw.code,amount:500,
      status:'PAID'},select:{id:true}}));
    const refund=await inCtx(c.key+' create-target',()=>svc.create(
      {orderId:seed.orderId,amount:123.45,method:gw.code,gatewayCode:gw.code,
       reason:'synthetic-'+S,targetStatusId:target.id},'synth-user'));
    state.id=Array.isArray(refund)?refund[0].id:refund.id;
    assert(state.id,'no refund id');
    const row=await inCtx(c.key+' readback',()=>prisma.refund.findFirst(
      {where:{id:state.id},select:{amount:true}}));
    assert(dec(row.amount)==='123.45','refund poisha mismatch');
    const ord=await inCtx(c.key+' order-readback',()=>prisma.order.findFirst(
      {where:{id:seed.orderId},select:{statusId:true}}));
    assert(ord.statusId===target.id,'order not moved to target status');
    await wrongMustThrow(c,'create-target',()=>svc.create(
      {orderId:seed.orderId,amount:1,method:gw.code,gatewayCode:gw.code,
       reason:'Leak',targetStatusId:target.id},'synth-user'));
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await cleanupOrder(c,seed.orderId);
    await cleanupPrisma(c,'customerProfile',seed.customerId);
    await cleanupGateway(c,gw.id);
    state.done=true;
  },
  'refunds.writes': async(c,svc,state)=>{
    // Safe leg only: pending -> rejected.
    const seed=await seedOrder(c,{total:500});
    const actor=await seedActor(c);
    state.cleanupFns.push(async()=>{ await cleanupOrder(c,seed.orderId);
      await cleanupPrisma(c,'customerProfile',seed.customerId);
      await cleanupPrisma(c,'userProfile',actor.id); });
    const seeded=await inCtx(c.key+' seed-refund',()=>prisma.refund.create({data:{
      tenantId:TENANT,orderId:seed.orderId,amount:123.45,status:'pending',
      method:'synthetic',reason:'synthetic-'+S},select:{id:true}}));
    state.id=seeded.id;
    await wrongMustThrow(c,'updateStatus-rejected',()=>
      svc.updateStatus(state.id,{status:'rejected'},actor.id));
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    const rejected=await inCtx(c.key+' updateStatus-rejected',()=>
      svc.updateStatus(state.id,{status:'rejected',notes:'synthetic'},actor.id));
    assert(rejected.status==='rejected','not rejected: '+rejected.status);
    const row=await inCtx(c.key+' readback',()=>prisma.refund.findFirst(
      {where:{id:state.id},select:{amount:true,status:true}}));
    assert(dec(row.amount)==='123.45'&&row.status==='rejected','readback mismatch');
    await cleanupOrder(c,seed.orderId);
    await cleanupPrisma(c,'customerProfile',seed.customerId);
    await cleanupPrisma(c,'userProfile',actor.id);
    state.done=true;
  },
  'returns.writes': async(c,svc,state)=>{
    const seed=await seedOrder(c,{total:123.45});
    state.cleanupFns.push(async()=>{ await cleanupOrder(c,seed.orderId);
      await cleanupPrisma(c,'customerProfile',seed.customerId); });
    const ret=await inCtx(c.key+' seed-return',()=>prisma.return.create({data:{
      tenantId:TENANT,orderId:seed.orderId,displayId:'SYNTH-RET-'+S,
      type:'FULL',source:'STAFF',status:'REQUESTED',items:[]},select:{id:true}}));
    state.id=ret.id;
    await wrongMustThrow(c,'setReturnTransit',()=>svc.setReturnTransit(state.id,'synthetic'));
    await inCtx(c.key+' setReturnTransit',()=>svc.setReturnTransit(state.id,'synthetic-'+S));
    let row=await inCtx(c.key+' readback',()=>prisma.return.findFirst(
      {where:{id:state.id},select:{status:true,courierStatus:true}}));
    assert(row.status==='IN_TRANSIT','not IN_TRANSIT: '+row.status);
    await inCtx(c.key+' recordCourierParcelBack',()=>
      svc.recordCourierParcelBack(state.id,'synthetic-back-'+S));
    row=await inCtx(c.key+' readback2',()=>prisma.return.findFirst(
      {where:{id:state.id},select:{status:true}}));
    assert(row.status==='DELIVERED','not DELIVERED: '+row.status);
    // Idempotent replay: same signal again, no regression.
    await inCtx(c.key+' recordCourierParcelBack-again',()=>
      svc.recordCourierParcelBack(state.id,'synthetic-back-'+S));
    await wrongMustThrow(c,'close',()=>svc.close(state.id));
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await inCtx(c.key+' close',()=>svc.close(state.id));
    row=await inCtx(c.key+' readback3',()=>prisma.return.findFirst(
      {where:{id:state.id},select:{status:true}}));
    assert(row.status==='CLOSED','not CLOSED: '+row.status);
    await cleanupOrder(c,seed.orderId);
    await cleanupPrisma(c,'customerProfile',seed.customerId);
    state.done=true;
  },
  'pos.sale-create': async(c,svc,state)=>{
    // Preconditions (BLOCKER, never seeded live): Delivered status +
    // cash gateway usable on POS surface.
    await canonicalStatus(c,'Delivered');
    const cash=await inCtx(c.key+' cash-lookup',()=>prisma.paymentGateway.findFirst(
      {where:{code:{in:['cash','CASH','cod']},enabled:true,showOnPos:true},
       select:{id:true,code:true}}));
    assert(cash,'BLOCKER no enabled POS cash gateway in test tenant');
    const product=await seedProduct(c,{price:123.45,isActive:true,status:'draft'});
    const warehouse=await inCtx(c.key+' seed-warehouse',()=>prisma.warehouse.create({data:{
      tenantId:TENANT,name:'Synth Showroom '+S,slug:'synth-'+S+'-'+randomUUID().slice(0,6)},
      select:{id:true}}));
    const cashier=await inCtx(c.key+' seed-cashier',()=>prisma.userProfile.create({data:{
      tenantId:TENANT,firstName:'Synth',lastName:'Cashier',username:'synthpos-'+S,
      email:'synthpos-'+S+'@example.invalid',phoneNumber:phone()},select:{id:true}}));
    // POS deducts physical stock in the showroom warehouse:
    // seed the PI row (stock1 seedPI shape) or operate throws.
    await inCtx(c.key+' seed-pi',()=>prisma.physicalInventory.create({data:{
      tenantId:TENANT,productId:product.id,warehouseId:warehouse.id,quantity:10},
      select:{id:true}}));
    const session=await inCtx(c.key+' seed-session',()=>prisma.posSession.create({data:{
      tenantId:TENANT,showroomId:warehouse.id,cashierId:cashier.id,
      openingBalance:0,status:'open'},select:{id:true}}));
    state.cleanupFns.push(async()=>{
      if(state.id) await cleanupOrder(c,state.id);
      await inCtx(c.key+' cleanup-pi',()=>
        prisma.physicalInventory.deleteMany({where:{productId:product.id}}).catch(()=>null));
      await cleanupPrisma(c,'posSession',session.id);
      await cleanupPrisma(c,'warehouse',warehouse.id);
      await cleanupPrisma(c,'userProfile',cashier.id);
      await cleanupPrisma(c,'product',product.id); });
    const key='synth-pos-'+S+'-'+randomUUID();
    const dto={items:[{productId:product.id,quantity:1,price:123.45}],
      payments:[{method:cash.code,amount:123.45}],
      guestName:'Synth POS '+S,guestPhone:phone(),notes:'synthetic-'+S};
    const order=await inCtx(c.key+' create',()=>svc.create(dto,session.id,cashier.id,key));
    state.id=order.id; assert(state.id,'no POS order id');
    assert(dec(order.total)==='123.45','POS total poisha mismatch '+order.total);
    const pays=await inCtx(c.key+' payments',()=>prisma.payment.findMany(
      {where:{orderId:state.id},select:{amount:true,status:true}}));
    assert(pays.length===1&&dec(pays[0].amount)==='123.45',
      'POS payment mismatch '+JSON.stringify(pays));
    // Idempotency replay: same key, same order, no second payment.
    const replay=await inCtx(c.key+' create-replay',()=>svc.create(dto,session.id,cashier.id,key));
    assert(replay.id===state.id,'idempotency replay created second order');
    const pays2=await inCtx(c.key+' payments2',()=>prisma.payment.count({where:{orderId:state.id}}));
    assert(pays2===1,'replay double-charged: '+pays2);
    await wrongMustThrow(c,'create',()=>svc.create(dto,session.id,cashier.id,'synth-pos-wrong-'+S));
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await cleanupOrder(c,state.id);
    await inCtx(c.key+' cleanup-pi',()=>
        prisma.physicalInventory.deleteMany({where:{productId:product.id}}).catch(()=>null));
      await cleanupPrisma(c,'posSession',session.id);
    await cleanupPrisma(c,'warehouse',warehouse.id);
    await cleanupPrisma(c,'userProfile',cashier.id);
    await cleanupPrisma(c,'product',product.id);
    state.done=true;
  },
  'purchases.create': async(c,svc,state)=>{
    const supplier=await inCtx(c.key+' seed-supplier',()=>prisma.supplier.create({data:{
      tenantId:TENANT,name:'Synth Supplier '+S,slug:'synth-'+S+'-'+randomUUID().slice(0,6)},
      select:{id:true}}));
    const product=await seedProduct(c,{});
    state.cleanupFns.push(async()=>{
      if(state.id) await cleanupPrisma(c,'purchase',state.id);
      await cleanupPrisma(c,'supplier',supplier.id);
      await cleanupPrisma(c,'product',product.id); });
    const created=await inCtx(c.key+' create',()=>svc.create({
      supplierId:supplier.id,referenceNo:'SYNTH-'+S,notes:'synthetic-'+S,
      items:[{productId:product.id,quantity:3,totalBill:370.35}]}));
    state.id=created.id; assert(state.id,'no purchase id');
    let row=await inCtx(c.key+' readback',()=>prisma.purchase.findFirst(
      {where:{id:state.id},select:{subtotal:true,total:true,referenceNo:true}}));
    assert(dec(row.total)==='370.35'&&dec(row.subtotal)==='370.35',
      'purchase poisha mismatch '+JSON.stringify(row));
    // Items-bearing update totals leg (same closure).
    await inCtx(c.key+' update-items',()=>svc.update(state.id,{
      items:[{productId:product.id,quantity:1,totalBill:123.45}]}));
    row=await inCtx(c.key+' readback2',()=>prisma.purchase.findFirst(
      {where:{id:state.id},select:{total:true}}));
    assert(dec(row.total)==='123.45','update-items poisha mismatch');
    await wrongMustThrow(c,'create',()=>svc.create({
      supplierId:supplier.id,items:[{productId:product.id,quantity:1,totalBill:1}]}));
    await wrongMustThrow(c,'update-items',()=>svc.update(state.id,{
      items:[{productId:product.id,quantity:1,totalBill:1}]}));
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await inCtx(c.key+' cleanup-items',()=>
      prisma.purchaseItem.deleteMany({where:{purchaseId:state.id}}).catch(()=>null));
    await cleanupPrisma(c,'purchase',state.id);
    await cleanupPrisma(c,'supplier',supplier.id);
    await cleanupPrisma(c,'product',product.id);
    state.done=true;
  },
  'purchases.writes': async(c,svc,state)=>{
    // Config leg (notes, no items) + remove.
    const supplier=await inCtx(c.key+' seed-supplier',()=>prisma.supplier.create({data:{
      tenantId:TENANT,name:'Synth Supplier '+S,slug:'synth-'+S+'-'+randomUUID().slice(0,6)},
      select:{id:true}}));
    state.cleanupFns.push(async()=>{
      if(state.id) await cleanupPrisma(c,'purchase',state.id);
      await cleanupPrisma(c,'supplier',supplier.id); });
    const seeded=await inCtx(c.key+' seed-purchase',()=>prisma.purchase.create({data:{
      tenantId:TENANT,supplierId:supplier.id,referenceNo:'SYNTH-'+S,
      subtotal:123.45,total:123.45,status:'ordered'},select:{id:true}}));
    state.id=seeded.id;
    await inCtx(c.key+' update-config',()=>svc.update(state.id,{notes:'synthetic-'+S}));
    const row=await inCtx(c.key+' readback',()=>prisma.purchase.findFirst(
      {where:{id:state.id},select:{notes:true,total:true}}));
    assert((row.notes||'').includes('synthetic-'+S)&&dec(row.total)==='123.45',
      'config update mismatch');
    await wrongMustThrow(c,'update-config',()=>svc.update(state.id,{notes:'Leak'}));
    await wrongMustThrow(c,'remove',()=>svc.remove(state.id));
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await inCtx(c.key+' remove',()=>svc.remove(state.id));
    assert(!(await rowExists(c.model,state.id)),'still exists after remove');
    await cleanupPrisma(c,'supplier',supplier.id);
    state.done=true;
  },
  'dispatch.create': async(c,svc,state)=>{
    const seed=await seedOrder(c,{total:123.45});
    state.cleanupFns.push(async()=>{ await cleanupOrder(c,seed.orderId);
      await cleanupPrisma(c,'customerProfile',seed.customerId); });
    const cons='SYNTH-'+S+'-'+randomUUID().slice(0,8);
    const created=await inCtx(c.key+' create',()=>svc.create({
      orderId:seed.orderId,courier:'steadfast',consignmentId:cons,
      trackingCode:cons,notes:'synthetic-'+S,shippingCost:60.25}));
    state.id=created.id; assert(state.id,'no dispatch id');
    const row=await inCtx(c.key+' readback',()=>prisma.dispatch.findFirst(
      {where:{id:state.id},select:{consignmentId:true,courierAmount:true}}));
    assert(row.consignmentId===cons,'consignment mismatch');
    out(c.key+'-courierAmount',{courierAmount:row.courierAmount?.toString()??null});
    // Duplicate consignment: the flagged-row insert violates the
    // plain @@unique([tenantId,courier,consignmentId]) in BOTH
    // Prisma and Drizzle paths (pre-existing product bug, run
    // #66) — assert the true contract: create throws and exactly
    // one live dispatch exists, never a second.
    await mustThrow(c,'create-duplicate',()=>svc.create({
      orderId:seed.orderId,courier:'steadfast',consignmentId:cons}));
    const dupCount=await inCtx(c.key+' duplicate-count',()=>
      prisma.dispatch.count({where:{orderId:seed.orderId,consignmentId:cons}}));
    assert(dupCount===1,'duplicate created second dispatch: '+dupCount);
    // Wrong tenant referencing our order must fail/empty; if it
    // created a row there, clean it and fail as leak.
    let wrongRes=null, wrongThrew=false;
    try{ wrongRes=await inWrong(c.key+' wrong-tenant-create',()=>svc.create({
      orderId:seed.orderId,courier:'steadfast',consignmentId:cons+'-W'}));
    }catch(e){ wrongThrew=true; out(c.key+'-wrong-threw',String(e?.message||e).slice(0,160)); }
    if(wrongRes?.id) await inWrong(c.key+' wrong-cleanup',()=>
      prisma.dispatch.deleteMany({where:{id:wrongRes.id}}));
    assert(wrongThrew||!wrongRes?.id,'wrong-tenant dispatch LEAK');
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await cleanupOrder(c,seed.orderId);
    await cleanupPrisma(c,'customerProfile',seed.customerId);
    state.done=true;
  },
  'dispatch-cancel.confirm': async(c,svc,state)=>{
    const seed=await seedOrder(c,{total:123.45});
    state.cleanupFns.push(async()=>{ await cleanupOrder(c,seed.orderId);
      await cleanupPrisma(c,'customerProfile',seed.customerId); });
    const disp=await inCtx(c.key+' seed-dispatch',()=>prisma.dispatch.create({data:{
      tenantId:TENANT,orderId:seed.orderId,courier:'steadfast',
      consignmentId:'SYNTH-'+S,status:'CANCELLED',courierCancelMode:'MANUAL',
      courierCancelRef:'SYNTH-REF-'+S,courierCancelAt:new Date(),
      panelCancelConfirmedAt:null},select:{id:true}}));
    state.id=disp.id;
    await wrongMustThrow(c,'confirm',()=>svc.confirmManualPanelCancel(state.id,'synth-user'));
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    const confirmed=await inCtx(c.key+' confirm',()=>
      svc.confirmManualPanelCancel(state.id,'synth-user'));
    assert(confirmed.panelCancelConfirmedAt,'not confirmed');
    assert(confirmed.panelCancelConfirmedBy==='synth-user','confirmer mismatch');
    // CAS replay: second confirm conflicts, never double-clears.
    await mustThrow(c,'confirm-again',()=>svc.confirmManualPanelCancel(state.id,'synth-user'));
    await cleanupOrder(c,seed.orderId);
    await cleanupPrisma(c,'customerProfile',seed.customerId);
    state.done=true;
  },
  'exchange.create': async(c,svc,state)=>{
    const delivered=await canonicalStatus(c,'Delivered');
    await canonicalStatus(c,'Return Pending');
    await canonicalStatus(c,'Confirmed');
    const product=await seedProduct(c,{price:123.45,isActive:true});
    const seed=await seedOrder(c,{statusId:delivered.id,total:123.45});
    await seedOrderItem(c,seed.orderId,product.id,{price:123.45});
    state.cleanupFns.push(async()=>{
      if(state.id) await cleanupOrder(c,state.id);
      await cleanupOrder(c,seed.orderId);
      await cleanupPrisma(c,'customerProfile',seed.customerId);
      await cleanupPrisma(c,'product',product.id); });
    await wrongMustThrow(c,'createFromOrder',()=>svc.createFromOrder(seed.orderId,
      {mode:'FULL',items:[{productId:product.id,quantity:1,price:123.45}]},
      {userId:'synth-user',email:'synth@example.invalid'}));
    const res=await inCtx(c.key+' createFromOrder',()=>svc.createFromOrder(seed.orderId,
      {mode:'FULL',items:[{productId:product.id,quantity:1,price:123.45}],
       shippingCharge:0,discount:0,returnReason:'synthetic-'+S},
      {userId:'synth-user',email:'synth@example.invalid'}));
    state.id=res?.exchange?.id||res?.id;
    assert(state.id,'no exchange order id '+JSON.stringify(res)?.slice(0,200));
    const row=await inCtx(c.key+' readback',()=>prisma.order.findFirst(
      {where:{id:state.id},select:{total:true,kind:true,exchangeOfOrderId:true}}));
    assert(dec(row.total)==='123.45','exchange total poisha mismatch');
    out(c.key+'-settlement',{settlement:res?.settlement??null});
    const ret=await inCtx(c.key+' return-leg',()=>prisma.return.findFirst(
      {where:{orderId:seed.orderId},select:{id:true,type:true}}));
    assert(ret,'exchange return leg missing');
    await cleanupOrder(c,state.id);
    await cleanupOrder(c,seed.orderId);
    await cleanupPrisma(c,'customerProfile',seed.customerId);
    await cleanupPrisma(c,'product',product.id);
    state.done=true;
  },
  'rtn.create': async(c,svc,state)=>{
    const partial=await canonicalStatus(c,'Partial');
    await canonicalStatus(c,'Return Pending');
    await canonicalStatus(c,'Delivered');
    const product=await seedProduct(c,{price:123.45,isActive:true});
    const seed=await seedOrder(c,{statusId:partial.id,total:246.90});
    const item=await seedOrderItem(c,seed.orderId,product.id,{quantity:2,price:123.45});
    state.cleanupFns.push(async()=>{
      if(state.id) await cleanupOrder(c,state.id);
      await cleanupOrder(c,seed.orderId);
      await cleanupPrisma(c,'customerProfile',seed.customerId);
      await cleanupPrisma(c,'product',product.id); });
    await wrongMustThrow(c,'createFromPartialOrder',()=>svc.createFromPartialOrder(
      seed.orderId,{items:[{orderItemId:item.id,quantity:1}],reason:'Leak'},
      {userId:'synth-user',email:'synth@example.invalid'}));
    const rtn=await inCtx(c.key+' createFromPartialOrder',()=>svc.createFromPartialOrder(
      seed.orderId,{items:[{orderItemId:item.id,quantity:1}],
        reason:'synthetic-'+S,deliverRemainingImmediately:true},
      {userId:'synth-user',email:'synth@example.invalid'}));
    state.id=rtn?.id||rtn?.rtn?.id;
    assert(state.id,'no RTN order id '+JSON.stringify(rtn)?.slice(0,200));
    const row=await inCtx(c.key+' readback',()=>prisma.order.findFirst(
      {where:{id:state.id},select:{total:true,kind:true,returnOfOrderId:true}}));
    assert(dec(row.total)==='123.45'&&row.kind==='RETURN','RTN readback mismatch');
    // One open RTN per original: replay must conflict, not duplicate.
    await mustThrow(c,'create-again',()=>svc.createFromPartialOrder(
      seed.orderId,{items:[{orderItemId:item.id,quantity:1}],reason:'synthetic again'},
      {userId:'synth-user',email:'synth@example.invalid'}));
    await cleanupOrder(c,state.id);
    await cleanupOrder(c,seed.orderId);
    await cleanupPrisma(c,'customerProfile',seed.customerId);
    await cleanupPrisma(c,'product',product.id);
    state.done=true;
  },
  'checkout-leads.writes': async(c,svc,state)=>{
    const lead=await inCtx(c.key+' seed-lead',()=>prisma.checkoutLead.create({data:{
      tenantId:TENANT,name:'Synth Lead '+S,phone:phone(),status:'PENDING',
      fingerprint:'synthetic-'+S+'-'+randomUUID().slice(0,8),
      items:[{name:'synthetic-'+S,price:123.45,quantity:1}],
      payload:{synthetic:S}},select:{id:true}}));
    state.id=lead.id;
    const actor=await seedActor(c);
    state.cleanupFns.push(async()=>{ await cleanupPrisma(c,'checkoutLead',state.id);
      await cleanupPrisma(c,'userProfile',actor.id); });
    await wrongMustThrow(c,'updateStatus',()=>svc.updateStatus(state.id,'NOT_CONVERTED'));
    await inCtx(c.key+' assign-null',()=>svc.assign(state.id,null,actor.id));
    await inCtx(c.key+' bulkStatus',()=>svc.bulkStatus([state.id],'SUPERSEDED'));
    let row=await inCtx(c.key+' readback',()=>prisma.checkoutLead.findFirst(
      {where:{id:state.id},select:{status:true}}));
    assert(row.status==='SUPERSEDED','bulkStatus mismatch: '+row.status);
    await inCtx(c.key+' updateStatus',()=>svc.updateStatus(state.id,'NOT_CONVERTED',actor.id));
    row=await inCtx(c.key+' readback2',()=>prisma.checkoutLead.findFirst(
      {where:{id:state.id},select:{status:true}}));
    assert(row.status==='NOT_CONVERTED','updateStatus mismatch: '+row.status);
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await cleanupPrisma(c,c.model,state.id);
    await cleanupPrisma(c,'userProfile',actor.id);
    state.done=true;
  },
  'import.order-create': async(c,svc,state)=>{
    // ensureStatuses would seed canonical statuses live if missing —
    // BLOCKER instead (import.ensure-statuses excluded in Group B).
    for(const n of ['Delivered','Cancelled','Returned','Confirmed','Shipping','Hold','Pending'])
      await canonicalStatus(c,n);
    const orderNo='SYNTH-'+S+'-'+randomUUID().slice(0,6);
    const displayId='WC-'+orderNo;
    const csv=[
      'order_id,order_number,status,order_total,order_subtotal,shipping_total,discount_total,billing_first_name,billing_phone,line_item_1',
      [orderNo,orderNo,'pending','123.45','123.45','0','0','Synth',phone(),
       '"name:Synthetic '+S+'|quantity:1|total:123.45|sub_total:123.45"'].join(','),
    ].join('\n');
    state.cleanupFns.push(async()=>{
      const o=await inCtx(c.key+' cleanup-lookup',()=>prisma.order.findFirst(
        {where:{displayId},select:{id:true,customerId:true}}));
      if(o){ await cleanupOrder(c,o.id);
        if(o.customerId) await cleanupPrisma(c,'customerProfile',o.customerId); } });
    const res=await inCtx(c.key+' importFromCsv',()=>svc.importFromCsv(csv));
    out(c.key+'-summary',{summary:res?.summary,errors:res?.errors?.length});
    assert(res.summary.ordersImported===1,'ordersImported != 1: '+JSON.stringify(res.summary));
    const ord=await inCtx(c.key+' readback',()=>prisma.order.findFirst(
      {where:{displayId},select:{id:true,total:true,customerId:true}}));
    assert(ord,'imported order missing'); state.id=ord.id;
    assert(dec(ord.total)==='123.45','import total poisha mismatch');
    // Idempotency replay: same CSV, displayId exists, no second order.
    const res2=await inCtx(c.key+' import-replay',()=>svc.importFromCsv(csv));
    out(c.key+'-replay-summary',{summary:res2?.summary});
    const count=await inCtx(c.key+' count',()=>
      prisma.order.count({where:{displayId}}));
    assert(count===1,'replay duplicated order: '+count);
    // Wrong-tenant: row must be invisible there (importing there
    // would be a legitimate create in that tenant, not a leak test).
    const wrongRow=await inWrong(c.key+' wrong-tenant-lookup',()=>
      prisma.order.findFirst({where:{displayId},select:{id:true}}));
    assert(!wrongRow,'order visible in wrong tenant — LEAK');
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await cleanupOrder(c,state.id);
    if(ord.customerId) await cleanupPrisma(c,'customerProfile',ord.customerId);
    state.done=true;
  },
  'stores.order-reconcile': async(c,svc,state)=>{
    // Stamp-window leg only: synthetic NATIVE store makes
    // providerFor throw BR-20 before any provider fetch; runStore
    // records FAILED. tickHourly NEVER called (enqueues real stores).
    const store=await inCtx(c.key+' seed-store',()=>prisma.store.create({data:{
      tenantId:TENANT,kind:'NATIVE',name:'Synth Store '+S,status:'DISCONNECTED',
      healthState:'DISCONNECTED',autoSyncEnabled:false},select:{id:true}}));
    const run=await inCtx(c.key+' seed-run',()=>prisma.syncRun.create({data:{
      tenantId:TENANT,scope:'RECONCILE',status:'RUNNING',triggerType:'MANUAL',
      storeId:store.id},select:{id:true}}));
    state.id=run.id;
    state.cleanupFns.push(async()=>{
      await inCtx(c.key+' cleanup-issues',()=>
        prisma.storeSyncIssue.deleteMany({where:{storeId:store.id}}).catch(()=>null));
      await cleanupPrisma(c,'syncRun',run.id);
      await cleanupPrisma(c,'store',store.id); });
    await wrongMustThrow(c,'runStore',()=>svc.runStore(store.id,run.id,{requestedDays:3}));
    const res=await inCtx(c.key+' runStore',()=>svc.runStore(store.id,run.id,{requestedDays:3}));
    out(c.key+'-result',res);
    assert(res.failed===1&&res.created===0,'expected failed=1 created=0');
    const row=await inCtx(c.key+' readback',()=>prisma.syncRun.findFirst(
      {where:{id:run.id},select:{windowDays:true,status:true,failedCount:true}}));
    assert(row.windowDays===3,'windowDays not stamped: '+row.windowDays);
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await inCtx(c.key+' cleanup-issues2',()=>
      prisma.storeSyncIssue.deleteMany({where:{storeId:store.id}}).catch(()=>null));
    await cleanupPrisma(c,'syncRun',run.id);
    await cleanupPrisma(c,'store',store.id);
    state.done=true;
  },
  'gateways.writes': async(c,svc,state)=>{
    // Bank-account CRUD leg. Needs a 'bank' gateway row; seed a
    // disabled synthetic one only if absent (cleanup after), else
    // attach an inactive synthetic account to the existing row.
    let bank=await inCtx(c.key+' bank-lookup',()=>prisma.paymentGateway.findFirst(
      {where:{code:'bank'},select:{id:true}}));
    let seededBank=null;
    if(!bank){ seededBank=await seedGateway(c,'bank',{type:'manual'});
      bank=seededBank; }
    state.cleanupFns.push(async()=>{
      if(state.id) await cleanupPrisma(c,'bankAccount',state.id);
      if(seededBank) await cleanupGateway(c,seededBank.id); });
    const created=await inCtx(c.key+' createBankAccount',()=>svc.createBankAccount({
      bankName:'Synth Bank '+S,accountHolderName:'Synth Holder',
      accountNumber:'SYNTH-'+S,branchName:'Synth Branch',
      routingNumber:'000000000',accountType:'SAVINGS',isActive:false,sortOrder:99}));
    state.id=created.id; assert(state.id,'no bank account id');
    assert(created.isActive===false,'bank account not inactive');
    await inCtx(c.key+' updateBankAccount',()=>svc.updateBankAccount(state.id,
      {branchName:'Synth Branch 2',isActive:false}));
    const row=await inCtx(c.key+' readback',()=>prisma.bankAccount.findFirst(
      {where:{id:state.id},select:{branchName:true,isActive:true}}));
    assert(row.branchName==='Synth Branch 2'&&row.isActive===false,'readback mismatch');
    await wrongMustThrow(c,'updateBankAccount',()=>
      svc.updateBankAccount(state.id,{branchName:'Leak'}));
    await wrongMustThrow(c,'deleteBankAccount',()=>svc.deleteBankAccount(state.id));
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await inCtx(c.key+' deleteBankAccount',()=>svc.deleteBankAccount(state.id));
    assert(!(await rowExists(c.model,state.id)),'still exists after delete');
    if(seededBank) await cleanupGateway(c,seededBank.id);
    state.done=true;
  },
  'gateways.pgw-claim': async(c,svc,state)=>{
    // Repository claim legs only via the real selector; provider
    // create/execute NEVER called (no external bKash call, no
    // credentials read). Selector non-null proves flag selection.
    const { DATABASE_SERVICE }=load('database/database.module');
    const { CLOSURE_FLAGS }=load('database/flags/closure-flags.module');
    const { PgwClaimDrizzleRepository, gatewaysDrizzlePgwClaim }=
      load('gateways/pgw-claim-drizzle.repository');
    const database=app.get(DATABASE_SERVICE,{strict:false});
    const flags=app.get(CLOSURE_FLAGS,{strict:false});
    assert(database&&flags,'BLOCKER DatabaseService/ClosureFlags not wired');
    const repo=new PgwClaimDrizzleRepository(database);
    const seed=await seedOrder(c,{total:123.45});
    state.cleanupFns.push(async()=>{ await cleanupOrder(c,seed.orderId);
      await cleanupPrisma(c,'customerProfile',seed.customerId); });
    const selected=await inCtx(c.key+' select',async()=>
      gatewaysDrizzlePgwClaim(flags,repo));
    assert(selected,'selector null — closure not ON for test tenant');
    const wrongSelected=await inWrong(c.key+' wrong-select',async()=>
      gatewaysDrizzlePgwClaim(flags,repo));
    assert(!wrongSelected,'selector non-null in wrong tenant — LEAK');
    const reserved=await inCtx(c.key+' reservePayment',()=>
      selected.repository.reservePayment(selected.tenantId,
        {orderId:seed.orderId,gatewayCode:'bkash_pgw'},
        (order)=>({amount:Number(order.total)})));
    assert(reserved?.payment?.id,'reserve failed');
    state.id=reserved.payment.id;
    assert(dec(reserved.payment.amount)==='123.45','reserve poisha mismatch');
    assert(reserved.payment.status==='PENDING','reserve not PENDING');
    const providerId='SYNTH-PGW-'+S;
    await inCtx(c.key+' bindProviderPaymentId',()=>
      selected.repository.bindProviderPaymentId(selected.tenantId,state.id,providerId));
    const settle=await inCtx(c.key+' settleClaim',()=>
      selected.repository.settleClaim(selected.tenantId,
        {providerPaymentId:providerId,finalGatewayCode:'bkash_pgw'},
        (pending)=>dec(pending.amount)==='123.45'?{transactionId:'SYNTH-TX-'+S}:null));
    out(c.key+'-settle',{outcome:settle?.outcome});
    assert(settle.outcome==='paid','settle not paid: '+settle.outcome);
    // Exactly-once replay: duplicate callback settles nothing twice.
    const settle2=await inCtx(c.key+' settleClaim-replay',()=>
      selected.repository.settleClaim(selected.tenantId,
        {providerPaymentId:providerId,finalGatewayCode:'bkash_pgw'},
        ()=>({transactionId:'SYNTH-TX-'+S})));
    out(c.key+'-settle-replay',{outcome:settle2?.outcome});
    assert(settle2.outcome==='duplicate','replay not duplicate: '+settle2.outcome);
    const paidCount=await inCtx(c.key+' paid-count',()=>
      prisma.payment.count({where:{orderId:seed.orderId,status:'PAID'}}));
    assert(paidCount===1,'double settle: '+paidCount);
    // markFailed leg on a second reservation (provider-failure path).
    const seed2=await seedOrder(c,{total:10});
    state.cleanupFns.push(async()=>{ await cleanupOrder(c,seed2.orderId);
      await cleanupPrisma(c,'customerProfile',seed2.customerId); });
    const reserved2=await inCtx(c.key+' reserve2',()=>
      selected.repository.reservePayment(selected.tenantId,
        {orderId:seed2.orderId,gatewayCode:'bkash_pgw'},()=>({amount:10})));
    await inCtx(c.key+' markFailed',()=>
      selected.repository.markFailed(selected.tenantId,reserved2.payment.id));
    const failed=await inCtx(c.key+' failed-readback',()=>prisma.payment.findFirst(
      {where:{id:reserved2.payment.id},select:{status:true}}));
    assert(failed.status==='FAILED','markFailed mismatch');
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await cleanupOrder(c,seed.orderId);
    await cleanupOrder(c,seed2.orderId);
    await cleanupPrisma(c,'customerProfile',seed.customerId);
    await cleanupPrisma(c,'customerProfile',seed2.customerId);
    state.done=true;
  },
  'customers.writes': async(c,svc,state)=>{
    const profile=await inCtx(c.key+' seed-profile',()=>prisma.userProfile.create({data:{
      tenantId:TENANT,firstName:'Synth',lastName:'Customer',username:'synthcust-'+S,
      email:'synthcust-'+S+'@example.invalid',phoneNumber:phone(),status:'active'},
      select:{id:true,phoneNumber:true}}));
    const cust=await seedCustomer(c);
    state.id=profile.id;
    state.cleanupFns.push(async()=>{
      await inCtx(c.key+' cleanup-phones',()=>
        prisma.customerPhone.deleteMany({where:{customerProfileId:cust.id}}).catch(()=>null));
      await cleanupPrisma(c,'customerProfile',cust.id);
      await cleanupPrisma(c,'userProfile',profile.id); });
    await wrongMustThrow(c,'blockPhone',()=>svc.blockPhone(state.id));
    await inCtx(c.key+' blockPhone',()=>svc.blockPhone(state.id));
    let row=await inCtx(c.key+' readback',()=>prisma.userProfile.findFirst(
      {where:{id:state.id},select:{status:true}}));
    assert(row.status==='suspended','not suspended: '+row.status);
    await inCtx(c.key+' unblockPhone',()=>svc.unblockPhone(state.id));
    row=await inCtx(c.key+' readback2',()=>prisma.userProfile.findFirst(
      {where:{id:state.id},select:{status:true}}));
    assert(row.status==='active','not active: '+row.status);
    // linkPhones leg + idempotent replay (same phone, one row).
    await inCtx(c.key+' linkPhones',()=>svc.linkPhones(cust.id,[cust.phone],'primary'));
    await inCtx(c.key+' linkPhones-again',()=>svc.linkPhones(cust.id,[cust.phone],'primary'));
    const links=await inCtx(c.key+' links',()=>
      prisma.customerPhone.count({where:{customerProfileId:cust.id}}));
    assert(links===1,'linkPhones duplicated: '+links);
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await inCtx(c.key+' cleanup-phones2',()=>
      prisma.customerPhone.deleteMany({where:{customerProfileId:cust.id}}).catch(()=>null));
    await cleanupPrisma(c,'customerProfile',cust.id);
    await cleanupPrisma(c,'userProfile',profile.id);
    state.done=true;
  },
  'customers.order-money-summary': async(c,svc,state)=>{
    // Identity-collapse shape: CustomerProfile + UserProfile share
    // one id; order.customerId carries it. Read-only closure:
    // exact aggregate + wrong-tenant empty.
    const sharedId=randomUUID();
    const custPhone=phone();
    const cust=await inCtx(c.key+' seed-customer',()=>prisma.customerProfile.create({data:{
      id:sharedId,tenantId:TENANT,phone:custPhone,name:'Synth Money '+S},
      select:{id:true}}));
    const profile=await inCtx(c.key+' seed-profile',()=>prisma.userProfile.create({data:{
      id:sharedId,tenantId:TENANT,firstName:'Synth',lastName:'Money',
      username:'synthmoney-'+S,email:'synthmoney-'+S+'@example.invalid',
      phoneNumber:custPhone,status:'active'},select:{id:true}}));
    state.id=profile.id;
    const seed=await seedOrder(c,{customerId:cust.id,total:123.45});
    const seed2=await seedOrder(c,{customerId:cust.id,total:100.00});
    state.cleanupFns.push(async()=>{
      await cleanupOrder(c,seed.orderId); await cleanupOrder(c,seed2.orderId);
      await cleanupPrisma(c,'customerProfile',cust.id);
      await cleanupPrisma(c,'userProfile',profile.id); });
    const one=await inCtx(c.key+' findOne',()=>svc.findOne(state.id));
    out(c.key+'-findOne',{keys:one?Object.keys(one).slice(0,12):null});
    assert(one,'findOne null for synthetic customer');
    const summary=await inCtx(c.key+' getOrderSummary',()=>svc.getOrderSummary(custPhone));
    out(c.key+'-summary',{summary:summary?.summary??null});
    assert(summary,'getOrderSummary null');
    assert(summary.summary.totalOrders===2,'totalOrders mismatch '+summary.summary.totalOrders);
    assert(dec(summary.summary.totalSpent)==='223.45',
      'totalSpent poisha mismatch '+summary.summary.totalSpent);
    const wrongSummary=await inWrong(c.key+' wrong-tenant-summary',
      ()=>svc.getOrderSummary(custPhone));
    assert(!wrongSummary,'wrong-tenant summary LEAK');
    const wrongOne=await inWrong(c.key+' wrong-tenant-findOne',()=>svc.findOne(state.id));
    assert(!wrongOne,'wrong-tenant findOne LEAK');
    assert(await rowExists(c.model,state.id),'gone after wrong-tenant');
    await cleanupOrder(c,seed.orderId);
    await cleanupOrder(c,seed2.orderId);
    await cleanupPrisma(c,'customerProfile',cust.id);
    await cleanupPrisma(c,'userProfile',profile.id);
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
  out('no-send',{email:sendCalls.email,sms:sendCalls.sms,
    mediaQueueCalls:mediaQueueCalls.length});
  if(sendCalls.email||sendCalls.sms) fail=true;
  console.log(fail?'EVIDENCE FAIL part='+(REPLAY_PART||'all')+' closures='+C.length
    :'EVIDENCE DONE PASS part='+(REPLAY_PART||'all')+' closures='+C.length);
  try{ await withTimeout(app.close(),CLOSE_TIMEOUT_MS,'app-close'); }
  catch(e){ out('close-error',String(e?.message||e).slice(0,160)); }
  process.exit(fatal?1:(fail?2:0));
})().catch(e=>{console.error('EVIDENCE FAILED',String(e?.stack||e).slice(0,500));process.exit(1);});
