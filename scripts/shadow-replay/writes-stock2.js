// Writes synthetic proof, Stock batch 2 (remaining 30 closures). DO NOT
// RUN until DEC-29 scan+apply PASS on staging. Synthetic rows only,
// snapshot quantities, inverse-op restore, wrong-tenant must throw /
// return empty, teardown synthetic rows. Partial legs (scoped, see
// per-runner comments): dispatch HOLD (no deduct), dispatch.writes
// resolveFlagged only, orders non-stock/manual/trash legs, packing
// lock/scan/release (markDone pinned), costing standalone no-tx,
// reconcile scan-only (heal excluded), stores provider-disabled legs
// (category pre-mapped, distribution pre-read, import skip,
// product-sync NATIVE-reject, stock-sync notify no-store).
// refunds.cancel-too: no dispatch seeded (no courier push).
// Guardrails: WORKER_MODE=worker (schedulers off), MediaQueue stub,
// Bull root, real Security/Stock, env-assert ON+cohort+shadow-not-true.
// Security/Stock, env-assert ON+cohort+shadow-not-true, timeouts FAIL.
process.env.WORKER_MODE = process.env.WORKER_MODE || 'worker';
process.env.STORE_STOCK_SYNC_ENABLED = process.env.STORE_STOCK_SYNC_ENABLED || 'true'; // notify leg reaches drizzle read; no assignment => no enqueue
const REPLAY_PART_RAW = process.env.REPLAY_PART;
const REPLAY_PART = REPLAY_PART_RAW === undefined ? 0 : Number(REPLAY_PART_RAW);
if (REPLAY_PART_RAW !== undefined && ![1,2,3,4].includes(REPLAY_PART))
  throw new Error(`REPLAY_PART=${REPLAY_PART_RAW} invalid (want 1|2|3|4) — STOP`);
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
 ['dispatch.update-status','dispatch/dispatch.module','DispatchModule','dispatch/dispatch.service','DispatchService','dispatch'],
 ['dispatch.writes','dispatch/dispatch.module','DispatchModule','dispatch/dispatch.service','DispatchService','dispatch'],
 ['import.product-group','import/import.module','ImportModule','import/import.service','ImportService','product'],
 ['inventory.managed-ledger','inventory/inventory.module','InventoryModule','inventory/managed-stock-ledger.service','ManagedStockLedgerService','managedStockLedger'],
 ['orders.cancel-return-stock','orders/orders.module','OrdersModule','orders/orders.service','OrdersService','order'],
 ['orders.status-transition','orders/orders.module','OrdersModule','orders/orders.service','OrdersService','order'],
 ['orders.update','orders/orders.module','OrdersModule','orders/orders.service','OrdersService','order'],
 ['packing.writes','packing/packing.module','PackingModule','packing/packing.service','PackingService','packingLock'],
 ['pos.session-open','pos/pos.module','PosModule','pos/sessions.service','SessionsService','posSession'],
 ['pos.session-close','pos/pos.module','PosModule','pos/sessions.service','SessionsService','posSession'],
 ['pos.transfer-request','pos/pos.module','PosModule','pos/pos-orders.service','PosOrdersService','stockTransfer'],
 ['purchases.cancel','purchases/purchases.module','PurchasesModule','purchases/purchases.service','PurchasesService','purchase'],
 ['purchases.grn','purchases/purchases.module','PurchasesModule','purchases/purchases.service','PurchasesService','purchase'],
 ['purchases.short-close','purchases/purchases.module','PurchasesModule','purchases/purchases.service','PurchasesService','purchase'],
 ['refunds.cancel-too','refunds/refunds.module','RefundsModule','refunds/refunds.service','RefundsService','refund'],
 ['returns.courier-upsert','returns/returns.module','ReturnsModule','returns/returns.service','ReturnsService','return'],
 ['returns.create-adjust','returns/returns.module','ReturnsModule','returns/returns.service','ReturnsService','return'],
 ['rtn.finalize-full-return','rtn/rtn.module','RtnModule','rtn/rtn.service','RtnService','dispatch'],
 ['rtn.finalize-partial-damage','rtn/rtn.module','RtnModule','rtn/rtn.service','RtnService','dispatch'],
 ['shipment.writes','shipment/shipment.module','ShipmentModule','shipment/shipment.service','ShipmentService','shipment'],
 ['shipping.writes','shipping/shipping.module','ShippingModule','shipping/shipping.service','ShippingService','shippingOption'],
 ['stock.costing-fifo','stock/stock.module','StockModule','stock/costing-lot.service','CostingLotService','costingLot'],
 ['stock.costing-restorable','stock/stock.module','StockModule','stock/costing-lot.service','CostingLotService','costingLotConsumption'],
 ['stock.physical-bulk-adjust','stock/stock.module','StockModule','stock/stock.service','StockService','physicalInventory'],
 ['stock.reconcile-scan','stock/stock.module','StockModule','stock/stock-reconciliation.service','StockReconciliationService','order'],
 ['stores.category-sync','stores/stores.module','StoresModule','stores/sync/category-sync.service','CategorySyncService','storeCategoryMapping'],
 ['stores.distribution-bulk','stores/stores.module','StoresModule','stores/distribution/distribution.service','DistributionService','product'],
 ['stores.product-import','stores/stores.module','StoresModule','stores/sync/store-product-import.service','StoreProductImportService','storeProductImportSkip'],
 ['stores.product-sync','stores/stores.module','StoresModule','stores/sync/product-sync.service','ProductSyncService','store'],
 ['stores.stock-sync','stores/stores.module','StoresModule','stores/sync/stock-status-sync.service','StockStatusSyncService','product'],
];
const PART_KEYS = {1:DEFS.slice(0,8).map(d=>d[0]),2:DEFS.slice(8,16).map(d=>d[0]),3:DEFS.slice(16,24).map(d=>d[0]),4:DEFS.slice(24).map(d=>d[0])};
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
  out('part',{part:REPLAY_PART||'all',of:4,closures:C.map(c=>c.key)});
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
  const seedWarehouse=async(c,tag)=>inCtx(c.key+' seed-warehouse',()=>
    prisma.warehouse.create({data:{tenantId:TENANT,name:'Synth WH '+tag+' '+S,
      slug:'synth-wh-'+tag+'-'+S,isActive:true},select:{id:true}}));
  const seedProduct=async(c,stock=20)=>inCtx(c.key+' seed-product',()=>
    prisma.product.create({data:{tenantId:TENANT,name:'Synth Prod '+S,
      slug:'synth-prod-'+S+'-'+randomUUID().slice(0,8),type:'simple',basePrice:100,
      sku:'SYN-'+S+'-'+randomUUID().slice(0,8),managedStockQuantity:stock,
      availabilityMode:'MANAGED_STOCK',manageStock:true,isActive:false},select:{id:true}}));
  const prodQty=async(c,id)=>{ const r=await inCtx(c.key+' prod-qty',()=>
    prisma.product.findFirst({where:{id},select:{managedStockQuantity:true,reservedStock:true}}));
    return r; };
  const piQty=async(c,productId,warehouseId)=>{ const r=await inCtx(c.key+' pi-qty',()=>
    prisma.physicalInventory.findFirst({where:{productId,warehouseId},
      select:{id:true,quantity:true,reservedQuantity:true}})); return r; };
  const seedPI=async(c,productId,warehouseId,quantity)=>inCtx(c.key+' seed-pi',()=>
    prisma.physicalInventory.create({data:{tenantId:TENANT,productId,warehouseId,quantity},select:{id:true}}));
  const seedLot=async(c,productId,warehouseId,quantity,unitCost)=>inCtx(c.key+' seed-lot',()=>
    prisma.costingLot.create({data:{tenantId:TENANT,productId,warehouseId,
      lotNumber:'SYN-'+S+'-'+randomUUID().slice(0,8),quantity,remainingQty:quantity,
      unitCost,totalCost:(quantity*unitCost).toFixed(2)},select:{id:true}}));
  const cleanupStockSeed=(c,state,ids)=>{ state.cleanupFns.push(async()=>{
    for(const [model,id] of ids) if(id) await cleanupPrisma(c,model,id); }); };

  const seedStatus=async(c,name)=>inCtx(c.key+' seed-status-'+name,()=>
    prisma.orderStatus.upsert({where:{tenantId_name:{tenantId:TENANT,name}},update:{},
      create:{tenantId:TENANT,name},select:{id:true}}));
  const seedOrder=async(c,statusName='Pending',opts={})=>{
    const st=await seedStatus(c,statusName);
    const ord=await inCtx(c.key+' seed-order',()=>prisma.order.create({data:{
      tenantId:TENANT,displayId:'SYNTH-'+S+'-'+randomUUID().slice(0,8),statusId:st.id,
      subtotal:opts.subtotal??100,shippingCharge:opts.shippingCharge??0,
      total:opts.total??100,timeline:[],...(opts.data||{})},select:{id:true}}));
    if(opts.manualItem) await inCtx(c.key+' seed-manual-item',()=>
      prisma.orderItem.create({data:{tenantId:TENANT,orderId:ord.id,isManual:true,
        manualName:'Synth Manual '+S,quantity:1,price:100},select:{id:true}}));
    return ord;
  };
  const orderRow=async(c,id)=>inCtx(c.key+' order-row',()=>prisma.order.findFirst(
    {where:{id},select:{id:true,statusId:true,total:true,shippingCharge:true,
      officeNotes:true,trashedAt:true,stockRestored:true,status:{select:{name:true}}}}));
  const seedProfile=async(c)=>{
    const existing=await inCtx(c.key+' find-profile',()=>prisma.userProfile.findFirst({select:{id:true}}));
    if(existing) return existing.id;
    const p=await inCtx(c.key+' seed-profile',()=>prisma.userProfile.create({data:{
      tenantId:TENANT,firstName:'Synthetic',lastName:'Replay',
      username:'synth-'+S,email:'synth-'+S+'@example.invalid',
      phoneNumber:'999'+String(Date.now()).slice(-8)},select:{id:true}}));
    return p.id;
  };
  const seedDispatch=async(c,orderId,status='DISPATCHED',extra={})=>inCtx(c.key+' seed-dispatch',()=>
    prisma.dispatch.create({data:{tenantId:TENANT,orderId,courier:'steadfast',status,...extra},select:{id:true}}));
  const seedSupplierPurchase=async(c,qty=2,unitPrice=10)=>{
    const sup=await inCtx(c.key+' seed-supplier',()=>prisma.supplier.create({data:{
      tenantId:TENANT,name:'Synth Supplier '+S,slug:'synth-sup-'+S+'-'+randomUUID().slice(0,8),
      isActive:false},select:{id:true}}));
    const p=await seedProduct(c,0);
    const pur=await inCtx(c.key+' seed-purchase',()=>prisma.purchase.create({data:{
      tenantId:TENANT,supplierId:sup.id,referenceNo:'SYNTH-PUR-'+S+'-'+randomUUID().slice(0,8),
      status:'ordered',subtotal:qty*unitPrice,total:qty*unitPrice},select:{id:true}}));
    const item=await inCtx(c.key+' seed-purchase-item',()=>prisma.purchaseItem.create({data:{
      tenantId:TENANT,purchaseId:pur.id,productId:p.id,quantity:qty,unitPrice,
      totalPrice:qty*unitPrice,totalBill:qty*unitPrice},select:{id:true}}));
    return {sup,p,pur,item};
  };
  const teardownPurchase=async(c,x)=>inCtx(c.key+' teardown-purchase',async()=>{
    await prisma.purchaseEvent.deleteMany({where:{purchaseId:x.pur.id}});
    await prisma.costingLot.deleteMany({where:{productId:x.p.id}});
    await prisma.goodsReceiptNote.deleteMany({where:{purchaseId:x.pur.id}});
    await prisma.purchase.deleteMany({where:{id:x.pur.id}});
    await prisma.product.deleteMany({where:{id:x.p.id}});
    await prisma.supplier.deleteMany({where:{id:x.sup.id}});
  });
  const seedStore=async(c,kind='NATIVE')=>inCtx(c.key+' seed-store',()=>
    prisma.store.create({data:{tenantId:TENANT,kind,name:'Synth Store '+S+' '+randomUUID().slice(0,8),
      status:'DISCONNECTED',healthState:'DISCONNECTED',autoSyncEnabled:false,settings:{}},select:{id:true}}));
  const RUNNERS = {
  'dispatch.update-status': async(c,svc,state)=>{
    // HOLD leg: claim+order sync, zero stock deduct (deduct leg unproven).
    const ord=await seedOrder(c,'Packed',{manualItem:true});
    const d=await seedDispatch(c,ord.id,'DISPATCHED'); state.id=d.id;
    cleanupStockSeed(c,state,[['dispatch',d.id],['order',ord.id]]);
    await wrongMustThrow(c,'updateStatus',()=>svc.updateStatus(d.id,'HOLD','synthetic-probe'));
    await inCtx(c.key+' hold',()=>svc.updateStatus(d.id,'HOLD','synthetic-probe'));
    const row=await inCtx(c.key+' readback',()=>prisma.dispatch.findFirst(
      {where:{id:d.id},select:{status:true}}));
    assert(row.status==='HOLD','dispatch status mismatch '+row.status);
    // No API inverse HOLD->DISPATCHED; teardown synthetic rows.
    await cleanupPrisma(c,'dispatch',d.id); await cleanupPrisma(c,'order',ord.id);
    state.done=true;
  },
  'dispatch.writes': async(c,svc,state)=>{
    // Partial: resolveFlagged accept leg only.
    const ord=await seedOrder(c,'Packed',{manualItem:true});
    const d=await seedDispatch(c,ord.id,'DISPATCHED',{flaggedAt:new Date(),notes:'synth'});
    state.id=d.id; cleanupStockSeed(c,state,[['dispatch',d.id],['order',ord.id]]);
    await wrongMustThrow(c,'resolveFlagged',()=>svc.resolveFlagged(d.id,'accept'));
    await inCtx(c.key+' accept',()=>svc.resolveFlagged(d.id,'accept'));
    const row=await inCtx(c.key+' readback',()=>prisma.dispatch.findFirst(
      {where:{id:d.id},select:{flaggedAt:true,notes:true}}));
    assert(row.flaggedAt===null&&String(row.notes).includes('[Accepted]'),
      'resolveFlagged mismatch '+JSON.stringify(row));
    await cleanupPrisma(c,'dispatch',d.id); await cleanupPrisma(c,'order',ord.id);
    state.done=true;
  },
  'import.product-group': async(c,svc,state)=>{
    const sku='SYN-IMP-'+S+'-'+randomUUID().slice(0,8);
    const csv='Type,SKU,Name,Published,In stock?,Stock,Regular price\n'
      +'simple,'+sku+',Synth Import '+S+',0,0,0,100\n';
    const res=await inCtx(c.key+' importFromCsv',()=>svc.importFromCsv(csv,{mode:'create'}));
    out(c.key+'-result',{created:res?.productsCreated??res?.created??null,
      errors:(res?.errors||[]).length});
    const p=await inCtx(c.key+' find-product',()=>prisma.product.findFirst(
      {where:{sku},select:{id:true,isActive:true}}));
    assert(p,'imported product not found sku='+sku+' res='+JSON.stringify(res).slice(0,200));
    state.id=p.id;
    await cleanupPrisma(c,'product',p.id);
    assert(!(await rowExists('product',p.id)),'product still exists');
    state.done=true;
  },
  'inventory.managed-ledger': async(c,svc,state)=>{
    const ref='SYNTH-LEDGER-'+S+'-'+randomUUID().slice(0,8);
    const rec=await inCtx(c.key+' record',()=>svc.record({quantity:1,direction:'IN',
      type:'MANUAL_ADD',stockBefore:0,stockAfter:1,referenceType:'MANUAL',
      referenceId:ref,note:'synthetic-proof'}));
    state.id=rec?.id||null;
    const found=await inCtx(c.key+' find',()=>svc.find({referenceId:ref,page:1,perPage:10}));
    assert(rowsOf(found).some(r=>r.referenceId===ref),'ledger find mismatch');
    const restock=await inCtx(c.key+' hasExistingRestock',()=>svc.hasExistingRestock(ref));
    assert(restock===false,'hasExistingRestock not false');
    const wrong=await inWrong(c.key+' wrong-find',()=>svc.find({referenceId:ref,page:1,perPage:10}));
    assert(rowsOf(wrong).length===0,'wrong-tenant ledger LEAK');
    await inCtx(c.key+' teardown',()=>prisma.managedStockLedger.deleteMany({where:{referenceId:ref}}));
    state.done=true;
  },
  'orders.cancel-return-stock': async(c,svc,state)=>{
    // Partial: trash pre-dispatch leg, manual item (no stock restore leg).
    const ord=await seedOrder(c,'Pending',{manualItem:true}); state.id=ord.id;
    cleanupStockSeed(c,state,[['order',ord.id]]);
    await wrongMustThrow(c,'trash',()=>svc.trash(ord.id,'synthetic-probe'));
    await inCtx(c.key+' trash',()=>svc.trash(ord.id,'synthetic-probe'));
    assert((await orderRow(c,ord.id)).trashedAt,'order not trashed');
    await inCtx(c.key+' restore-inverse',()=>svc.restore(ord.id));
    assert(!(await orderRow(c,ord.id)).trashedAt,'order not restored');
    await cleanupPrisma(c,'order',ord.id);
    state.done=true;
  },
  'orders.status-transition': async(c,svc,state)=>{
    // Partial: non-stock targets Pending->Recall->Pending.
    const ord=await seedOrder(c,'Pending',{manualItem:true}); state.id=ord.id;
    cleanupStockSeed(c,state,[['order',ord.id]]);
    const recall=await seedStatus(c,'Recall'); const pending=await seedStatus(c,'Pending');
    await wrongMustThrow(c,'updateStatus',()=>svc.updateStatus(ord.id,{statusId:recall.id},null,'synthetic-probe'));
    await inCtx(c.key+' to-recall',()=>svc.updateStatus(ord.id,{statusId:recall.id},null,'synthetic-probe'));
    assert((await orderRow(c,ord.id)).status.name==='Recall','recall mismatch');
    await inCtx(c.key+' back-pending',()=>svc.updateStatus(ord.id,{statusId:pending.id},null,'synthetic-probe'));
    assert((await orderRow(c,ord.id)).status.name==='Pending','pending restore mismatch');
    await cleanupPrisma(c,'order',ord.id);
    state.done=true;
  },
  'orders.update': async(c,svc,state)=>{
    // Partial: officeNotes slice + manual add/remove, net zero money.
    const ord=await seedOrder(c,'Pending',{manualItem:true}); state.id=ord.id;
    cleanupStockSeed(c,state,[['order',ord.id]]);
    await wrongMustThrow(c,'updateOrder',()=>svc.updateOrder(ord.id,{officeNotes:'LEAK'},{}));
    await inCtx(c.key+' updateOrder',()=>svc.updateOrder(ord.id,{officeNotes:'synth-'+S},{}));
    let row=await orderRow(c,ord.id);
    assert(row.officeNotes==='synth-'+S&&Number(row.total)===100,'update mismatch');
    const added=await inCtx(c.key+' addItem-manual',()=>svc.addItem(ord.id,
      {isManual:true,manualName:'Synth Zero '+S,quantity:1,price:0},null,'synthetic-probe'));
    // addItem returns the ORDER row (manualItemOrderTx), not the item:
    // added.id is the order id. Resolve the item by manualName.
    assert(added?.id===ord.id,'addItem did not return order row');
    const itemId=(await inCtx(c.key+' find-zero-item',()=>prisma.orderItem.findFirst(
        {where:{orderId:ord.id,manualName:'Synth Zero '+S},select:{id:true}})))?.id;
    assert(itemId,'manual item id not found');
    await inCtx(c.key+' removeItem-manual',()=>svc.removeItem(ord.id,itemId,null,'synthetic-probe'));
    assert(!(await rowExists('orderItem',itemId)),'manual item still exists');
    await inCtx(c.key+' restore-notes',()=>svc.updateOrder(ord.id,{officeNotes:null},{}));
    await cleanupPrisma(c,'order',ord.id);
    state.done=true;
  },
  'packing.writes': async(c,svc,state)=>{
    // Partial: open/scan/release; markDone/markHold pinned Prisma.
    const packerId=await seedProfile(c);
    const p=await seedProduct(c,5);
    const sku='SYN-PACK-'+S;
    const v=await inCtx(c.key+' seed-variant',()=>prisma.productVariant.create({data:{
      tenantId:TENANT,productId:p.id,sku,price:100},select:{id:true}}));
    const ord=await seedOrder(c,'Confirmed',{});
    await inCtx(c.key+' seed-item',()=>prisma.orderItem.create({data:{
      tenantId:TENANT,orderId:ord.id,productId:p.id,variantId:v.id,quantity:1,price:100},
      select:{id:true}}));
    state.id=ord.id; cleanupStockSeed(c,state,[['order',ord.id],['product',p.id]]);
    await wrongMustThrow(c,'openOrder',()=>svc.openOrder(ord.id,packerId));
    await inCtx(c.key+' openOrder',()=>svc.openOrder(ord.id,packerId));
    const scan=await inCtx(c.key+' scanOrder',()=>svc.scanOrder(ord.id,packerId,sku));
    assert(scan?.matched!==false,'scan mismatch '+JSON.stringify(scan).slice(0,160));
    await inCtx(c.key+' releaseLock',()=>svc.releaseLock(ord.id,packerId));
    const locks=await inCtx(c.key+' locks-left',()=>prisma.packingLock.count({where:{orderId:ord.id}}));
    assert(locks===0,'packing lock still exists');
    await inCtx(c.key+' teardown',async()=>{
      await prisma.packingEvent.deleteMany({where:{orderId:ord.id}});
      await prisma.order.deleteMany({where:{id:ord.id}});
      await prisma.product.deleteMany({where:{id:p.id}});
    });
    state.done=true;
  },
  'pos.session-open': async(c,svc,state)=>{
    const cashierId=await seedProfile(c);
    const showroom=await inCtx(c.key+' seed-showroom',()=>prisma.warehouse.create({data:{
      tenantId:TENANT,name:'Synth Showroom '+S,slug:'synth-show-'+S+'-'+randomUUID().slice(0,8),
      type:'showroom',isActive:true},select:{id:true}}));
    cleanupStockSeed(c,state,[['warehouse',showroom.id]]);
    await wrongMustThrow(c,'open',()=>svc.open({showroomId:showroom.id,openingBalance:0},cashierId));
    const sess=await inCtx(c.key+' open',()=>svc.open({showroomId:showroom.id,openingBalance:0},cashierId));
    state.id=sess?.id||null; assert(state.id,'no session id');
    // Inverse: delete synthetic session (close leg is its own closure).
    await cleanupPrisma(c,'posSession',state.id);
    await cleanupPrisma(c,'warehouse',showroom.id);
    state.done=true;
  },
  'pos.session-close': async(c,svc,state)=>{
    const cashierId=await seedProfile(c);
    const showroom=await inCtx(c.key+' seed-showroom',()=>prisma.warehouse.create({data:{
      tenantId:TENANT,name:'Synth Showroom '+S,slug:'synth-show-'+S+'-'+randomUUID().slice(0,8),
      type:'showroom',isActive:true},select:{id:true}}));
    const sess=await inCtx(c.key+' seed-session',()=>prisma.posSession.create({data:{
      tenantId:TENANT,showroomId:showroom.id,cashierId,openingBalance:0,status:'open'},
      select:{id:true}}));
    state.id=sess.id; cleanupStockSeed(c,state,[['posSession',sess.id],['warehouse',showroom.id]]);
    await wrongMustThrow(c,'close',()=>svc.close(sess.id,{closingBalance:0},cashierId));
    await inCtx(c.key+' close',()=>svc.close(sess.id,{closingBalance:0,notes:'synthetic-proof'},cashierId));
    const row=await inCtx(c.key+' readback',()=>prisma.posSession.findFirst(
      {where:{id:sess.id},select:{status:true,expectedBalance:true}}));
    assert(row.status==='closed'&&Number(row.expectedBalance)===0,'close mismatch '+JSON.stringify(row));
    await cleanupPrisma(c,'posSession',sess.id);
    await cleanupPrisma(c,'warehouse',showroom.id);
    state.done=true;
  },
  'pos.transfer-request': async(c,svc,state)=>{
    const cashierId=await seedProfile(c);
    const src=await seedWarehouse(c,'pos-src'); const show=await seedWarehouse(c,'pos-show');
    const p=await seedProduct(c,0); await seedPI(c,p.id,src.id,5);
    cleanupStockSeed(c,state,[['product',p.id],['warehouse',src.id],['warehouse',show.id]]);
    const dto={items:[{productId:p.id,sourceWarehouseId:src.id,quantity:1}],notes:'synthetic-proof'};
    await wrongMustThrow(c,'initiateTransfer',()=>svc.initiateTransfer(dto,cashierId,show.id));
    const res=await inCtx(c.key+' initiateTransfer',()=>svc.initiateTransfer(dto,cashierId,show.id));
    const headerId=res?.id||res?.transfer?.id||res?.request?.id
      ||(await inCtx(c.key+' find-header',()=>prisma.stockTransfer.findFirst(
        {where:{sourceWarehouseId:src.id,destWarehouseId:show.id,status:'REQUESTED'},
         select:{id:true}})))?.id;
    assert(headerId,'transfer header not found '+JSON.stringify(res).slice(0,200));
    state.id=headerId;
    assert((await piQty(c,p.id,src.id)).quantity===5,'transfer-request moved stock');
    await inCtx(c.key+' initiateTransfer-again',()=>svc.initiateTransfer(dto,cashierId,show.id));
    const count=await inCtx(c.key+' header-count',()=>prisma.stockTransfer.count(
      {where:{sourceWarehouseId:src.id,destWarehouseId:show.id,status:'REQUESTED'}}));
    assert(count===1,'duplicate transfer header count='+count);
    await inCtx(c.key+' teardown',async()=>{
      await prisma.stockTransfer.deleteMany({where:{sourceWarehouseId:src.id}});
      await prisma.physicalInventory.deleteMany({where:{productId:p.id}});
      await prisma.product.deleteMany({where:{id:p.id}});
      await prisma.warehouse.deleteMany({where:{id:{in:[src.id,show.id]}}});
    });
    state.done=true;
  },
  'purchases.cancel': async(c,svc,state)=>{
    const x=await seedSupplierPurchase(c,1,10); state.id=x.pur.id;
    cleanupStockSeed(c,state,[['purchase',x.pur.id],['product',x.p.id],['supplier',x.sup.id]]);
    await wrongMustThrow(c,'cancel',()=>svc.cancel(x.pur.id,{reason:'leak'}));
    await inCtx(c.key+' cancel',()=>svc.cancel(x.pur.id,{reason:'synthetic-proof'}));
    const row=await inCtx(c.key+' readback',()=>prisma.purchase.findFirst(
      {where:{id:x.pur.id},select:{status:true}}));
    assert(row.status==='cancelled','cancel status mismatch '+row.status);
    await teardownPurchase(c,x);
    state.done=true;
  },
  'purchases.grn': async(c,svc,state)=>{
    const x=await seedSupplierPurchase(c,2,10); state.id=x.pur.id;
    const w=await seedWarehouse(c,'grn');
    cleanupStockSeed(c,state,[['purchase',x.pur.id],['product',x.p.id],
      ['supplier',x.sup.id],['warehouse',w.id]]);
    const key='synth-grn-'+S+'-'+randomUUID().slice(0,8);
    const dto={warehouseId:w.id,items:[{purchaseItemId:x.item.id,productId:x.p.id,
      receivedQty:1,acceptedQty:1,rejectedQty:0}],notes:'synthetic-proof'};
    await wrongMustThrow(c,'createGrn',()=>svc.createGrn(x.pur.id,dto,null,key+'-wrong'));
    const grn=await inCtx(c.key+' createGrn',()=>svc.createGrn(x.pur.id,dto,null,key));
    out(c.key+'-grn',{id:grn?.id||grn?.grn?.id||null});
    const sup=await inCtx(c.key+' supplier',()=>prisma.supplier.findFirst(
      {where:{id:x.sup.id},select:{balance:true,totalPurchases:true}}));
    assert(Number(sup.balance).toFixed(2)==='10.00','supplier balance mismatch '+JSON.stringify(sup));
    // Idempotent replay: same key, no double-post.
    await inCtx(c.key+' createGrn-again',()=>svc.createGrn(x.pur.id,dto,null,key));
    const sup2=await inCtx(c.key+' supplier2',()=>prisma.supplier.findFirst(
      {where:{id:x.sup.id},select:{balance:true}}));
    assert(Number(sup2.balance).toFixed(2)==='10.00','grn replay double-posted');
    // Inverse teardown: reverse stock rows created for synthetic product.
    await inCtx(c.key+' teardown-stock',async()=>{
      await prisma.physicalInventory.deleteMany({where:{productId:x.p.id}});
      await prisma.managedStockLedger.deleteMany({where:{productId:x.p.id}});
    });
    await teardownPurchase(c,x);
    await cleanupPrisma(c,'warehouse',w.id);
    state.done=true;
  },
  'purchases.short-close': async(c,svc,state)=>{
    const x=await seedSupplierPurchase(c,2,10); state.id=x.pur.id;
    cleanupStockSeed(c,state,[['purchase',x.pur.id],['product',x.p.id],['supplier',x.sup.id]]);
    const dto={items:[{purchaseItemId:x.item.id,qty:1,reason:'synthetic-proof'}]};
    await wrongMustThrow(c,'shortClose',()=>svc.shortClose(x.pur.id,dto));
    await inCtx(c.key+' shortClose',()=>svc.shortClose(x.pur.id,dto));
    const row=await inCtx(c.key+' readback',()=>prisma.purchaseItem.findFirst(
      {where:{id:x.item.id},select:{shortClosedQty:true}}));
    assert(row.shortClosedQty===1,'shortClosedQty mismatch');
    await teardownPurchase(c,x);
    state.done=true;
  },
  'refunds.cancel-too': async(c,svc,state)=>{
    // No dispatch seeded: courier-cancel prepare cannot push externally.
    await seedStatus(c,'Cancelled');
    const ord=await seedOrder(c,'Pending',{manualItem:true,total:100});
    const pay=await inCtx(c.key+' seed-payment',()=>prisma.payment.create({data:{
      tenantId:TENANT,orderId:ord.id,gatewayCode:'cash',amount:100,status:'PAID'},
      select:{id:true}}));
    state.id=ord.id; cleanupStockSeed(c,state,[['order',ord.id]]);
    const dto={orderId:ord.id,amount:100,method:'cash',gatewayCode:'cash',
      reason:'synthetic-proof',cancelToo:true};
    await wrongMustThrow(c,'create-cancelToo',()=>svc.create(dto,'synthetic-probe'));
    const refund=await inCtx(c.key+' create-cancelToo',()=>svc.create(dto,'synthetic-probe'));
    const row=await orderRow(c,ord.id);
    assert(row.status.name==='Cancelled','order not Cancelled: '+row.status.name);
    const refunds=await inCtx(c.key+' refunds',()=>prisma.refund.findMany(
      {where:{orderId:ord.id},select:{id:true,amount:true}}));
    assert(refunds.length>=1&&Number(refunds[0].amount)===100,'refund row mismatch');
    out(c.key+'-refund',{id:refund?.id||refunds[0].id});
    // Inverse teardown synthetic order (cascade refund/payment/journal refs).
    await inCtx(c.key+' teardown',async()=>{
      await prisma.payment.deleteMany({where:{orderId:ord.id}});
      await prisma.refund.deleteMany({where:{orderId:ord.id}});
      await prisma.order.deleteMany({where:{id:ord.id}});
    });
    state.done=true;
  },
  'returns.courier-upsert': async(c,svc,state)=>{
    const ord=await seedOrder(c,'Delivered',{manualItem:true}); state.id=ord.id;
    cleanupStockSeed(c,state,[['order',ord.id]]);
    const input={orderId:ord.id,courier:'synthetic',courierReturnId:'synth-'+S,
      courierStatus:'returning',type:'FULL'};
    await wrongMustThrow(c,'upsertCourierReturn',()=>svc.upsertCourierReturn(input));
    await inCtx(c.key+' upsert',()=>svc.upsertCourierReturn(input));
    await inCtx(c.key+' upsert-again',()=>svc.upsertCourierReturn(
      {...input,courierStatus:'received'}));
    const rows=await inCtx(c.key+' returns',()=>prisma.return.findMany(
      {where:{orderId:ord.id},select:{id:true,status:true,courierStatus:true}}));
    assert(rows.length===1,'courier upsert duplicated '+rows.length);
    await inCtx(c.key+' teardown',async()=>{
      await prisma.return.deleteMany({where:{orderId:ord.id}});
      await prisma.order.deleteMany({where:{id:ord.id}});
    });
    state.done=true;
  },
  'returns.create-adjust': async(c,svc,state)=>{
    const p=await seedProduct(c,10);
    const ord=await seedOrder(c,'Delivered',{subtotal:100,shippingCharge:10,total:110});
    await inCtx(c.key+' seed-item',()=>prisma.orderItem.create({data:{
      tenantId:TENANT,orderId:ord.id,productId:p.id,quantity:2,price:50},select:{id:true}}));
    state.id=ord.id; cleanupStockSeed(c,state,[['order',ord.id],['product',p.id]]);
    const dto={orderId:ord.id,type:'PARTIAL',
      items:[{productId:p.id,quantity:1}],reason:'synthetic-proof',
      shippingAdjustment:-1,markOriginalDelivered:false};
    await wrongMustThrow(c,'create',()=>svc.create(dto,'synthetic-probe'));
    await inCtx(c.key+' create',()=>svc.create(dto,'synthetic-probe'));
    const row=await orderRow(c,ord.id);
    assert(Number(row.shippingCharge)===9&&Number(row.total)===109,
      'adjust mismatch ship='+row.shippingCharge+' total='+row.total);
    // Inverse: restore order money snapshot, delete return.
    await inCtx(c.key+' teardown',async()=>{
      await prisma.return.deleteMany({where:{orderId:ord.id}});
      await prisma.order.updateMany({where:{id:ord.id},
        data:{shippingCharge:10,total:110}});
      await prisma.order.deleteMany({where:{id:ord.id}});
      await prisma.product.deleteMany({where:{id:p.id}});
    });
    state.done=true;
  },
  'rtn.finalize-full-return': async(c,svc,state)=>{
    const ord=await seedOrder(c,'Return Pending',{manualItem:true});
    const d=await seedDispatch(c,ord.id,'RETURN_PENDING'); state.id=d.id;
    cleanupStockSeed(c,state,[['dispatch',d.id],['order',ord.id]]);
    const actor={userId:'synthetic-probe',email:'synth@example.invalid'};
    await wrongMustThrow(c,'finalize',()=>svc.finalizeDispatchReturn(d.id,actor));
    const res=await inCtx(c.key+' finalize',()=>svc.finalizeDispatchReturn(d.id,actor));
    out(c.key+'-outcome',{outcome:res?.outcome||null});
    const row=await orderRow(c,ord.id);
    assert(row.status.name==='Returned','order not Returned: '+row.status.name);
    await cleanupPrisma(c,'dispatch',d.id); await cleanupPrisma(c,'order',ord.id);
    state.done=true;
  },
  'rtn.finalize-partial-damage': async(c,svc,state)=>{
    // FULL with damage leg: qty2 damaged1, manual item (good-unit restore
    // leg scoped; damage Return record asserted).
    const p=await seedProduct(c,10);
    const ord=await seedOrder(c,'Return Pending',{});
    await inCtx(c.key+' seed-item',()=>prisma.orderItem.create({data:{
      tenantId:TENANT,orderId:ord.id,productId:p.id,quantity:2,price:50},select:{id:true}}));
    const d=await seedDispatch(c,ord.id,'RETURN_PENDING'); state.id=d.id;
    cleanupStockSeed(c,state,[['dispatch',d.id],['order',ord.id],['product',p.id]]);
    // NOTE run#73: email actor hits PRODUCT BUG in Drizzle twin
    // rtn-finalize-partial-drizzle.repository.ts:517 FROM "UserProfile"
    // (table is "User", schema @@map). Probe stays email-actor on purpose:
    // it passes only after that one-word backend fix + rebuild.
    const actor={userId:'synthetic-probe',email:'synth@example.invalid'};
    const items=[{productId:p.id,quantity:2,damagedQuantity:1}];
    await wrongMustThrow(c,'finalize',()=>svc.finalizeDispatchReturn(d.id,actor,items));
    const res=await inCtx(c.key+' finalize',()=>svc.finalizeDispatchReturn(d.id,actor,items));
    out(c.key+'-outcome',{outcome:res?.outcome||null});
    const row=await orderRow(c,ord.id);
    assert(row.status.name==='Returned','order not Returned: '+row.status.name);
    await inCtx(c.key+' teardown',async()=>{
      await prisma.return.deleteMany({where:{orderId:ord.id}});
      await prisma.dispatch.deleteMany({where:{id:d.id}});
      await prisma.order.deleteMany({where:{id:ord.id}});
      await prisma.product.deleteMany({where:{id:p.id}});
    });
    state.done=true;
  },
  'shipment.writes': async(c,svc,state)=>{
    const ord=await seedOrder(c,'Pending',{manualItem:true});
    cleanupStockSeed(c,state,[['order',ord.id]]);
    await wrongMustThrow(c,'createOrUpdate',()=>svc.createOrUpdate(ord.id,
      {trackingNo:'synth-'+S,courier:'synthetic',status:'pending'}));
    const created=await inCtx(c.key+' create',()=>svc.createOrUpdate(ord.id,
      {trackingNo:'synth-'+S,courier:'synthetic',status:'pending'}));
    state.id=created?.id||null;
    await inCtx(c.key+' update-shipped',()=>svc.createOrUpdate(ord.id,{status:'shipped'}));
    const row=await inCtx(c.key+' readback',()=>prisma.shipment.findFirst(
      {where:{orderId:ord.id},select:{id:true,status:true}}));
    assert(row&&row.status==='shipped','shipment mismatch');
    await inCtx(c.key+' teardown',async()=>{
      await prisma.shipment.deleteMany({where:{orderId:ord.id}});
      await prisma.order.deleteMany({where:{id:ord.id}});
    });
    state.done=true;
  },
  'shipping.writes': async(c,svc,state)=>{
    // Precondition: no CONNECTED CUSTOM bridge store (else config push).
    const bridges=await inCtx(c.key+' bridge-check',()=>prisma.store.count(
      {where:{kind:'CUSTOM',status:'CONNECTED'}}));
    assert(bridges===0,'CONNECTED CUSTOM bridge store exists — skip proof, provider push risk');
    const opt=await inCtx(c.key+' createOption',()=>svc.createOption(
      {name:'Synth Ship '+S,amount:10,isActive:false,sortOrder:999}));
    state.id=opt.id; cleanupStockSeed(c,state,[['shippingOption',opt.id]]);
    await wrongMustThrow(c,'updateOption',()=>svc.updateOption(opt.id,{amount:1}));
    await inCtx(c.key+' updateOption',()=>svc.updateOption(opt.id,{amount:12.50}));
    const zone=await inCtx(c.key+' createZoneGroup',()=>svc.createZoneGroup(
      {label:'Synth Zone '+S,type:'no_delivery',districts:[],isActive:false}));
    await inCtx(c.key+' updateZoneGroup',()=>svc.updateZoneGroup(zone.id,{label:'Synth Zone2 '+S}));
    await wrongMustThrow(c,'deleteZoneGroup',()=>svc.deleteZoneGroup(zone.id));
    await inCtx(c.key+' deleteZoneGroup',()=>svc.deleteZoneGroup(zone.id));
    await inCtx(c.key+' deleteOption',()=>svc.deleteOption(opt.id));
    assert(!(await rowExists('shippingOption',opt.id)),'option still exists');
    state.done=true;
  },
  'stock.costing-fifo': async(c,svc,state)=>{
    // Standalone no-tx legs only; never consume > lot qty.
    const w=await seedWarehouse(c,'fifo'); const p=await seedProduct(c,0);
    const lot=await seedLot(c,p.id,w.id,2,10.50);
    cleanupStockSeed(c,state,[['product',p.id],['warehouse',w.id]]);
    const ref='SYNTH-FIFO-'+S+'-'+randomUUID().slice(0,8);
    await inCtx(c.key+' consumeFIFO',()=>svc.consumeFIFO({productId:p.id,variantId:null,
      warehouseId:w.id,quantity:1,type:'FULFILLMENT',referenceType:'ORDER_ITEM',referenceId:ref}));
    let row=await inCtx(c.key+' lot',()=>prisma.costingLot.findFirst(
      {where:{id:lot.id},select:{remainingQty:true}}));
    assert(row.remainingQty===1,'fifo remaining mismatch');
    await inCtx(c.key+' restoreForReturn',()=>svc.restoreForReturn({
      returnReferenceId:ref+'-ret',productId:p.id,variantId:null,warehouseId:w.id,returnQty:1}));
    const lots=await inCtx(c.key+' lots',()=>prisma.costingLot.findMany(
      {where:{productId:p.id,warehouseId:w.id},select:{remainingQty:true}}));
    assert(lots.reduce((a,l)=>a+l.remainingQty,0)===2,'restore total mismatch');
    await inCtx(c.key+' teardown',async()=>{
      const cons=await prisma.costingLotConsumption.findMany(
        {where:{costingLotId:lot.id},select:{id:true}});
      await prisma.costingLotRestoration.deleteMany(
        {where:{consumptionId:{in:cons.map(x=>x.id)}}});
      await prisma.costingLotConsumption.deleteMany({where:{costingLotId:lot.id}});
      await prisma.costingLot.deleteMany({where:{productId:p.id}});
      await prisma.product.deleteMany({where:{id:p.id}});
      await prisma.warehouse.deleteMany({where:{id:w.id}});
    });
    state.done=true;
  },
  'stock.costing-restorable': async(c,svc,state)=>{
    const w=await seedWarehouse(c,'rest'); const p=await seedProduct(c,0);
    const lot=await seedLot(c,p.id,w.id,5,10);
    const cons=await inCtx(c.key+' seed-consumption',()=>prisma.costingLotConsumption.create({data:{
      tenantId:TENANT,costingLotId:lot.id,type:'FULFILLMENT',quantity:3,unitCost:10,
      referenceType:'ORDER_ITEM',referenceId:'SYNTH-REST-'+S},select:{id:true}}));
    state.id=cons.id; cleanupStockSeed(c,state,[['product',p.id],['warehouse',w.id]]);
    const qty=await inCtx(c.key+' getRestorableQuantity',()=>svc.getRestorableQuantity(cons.id));
    assert(Number(qty)===3,'restorable mismatch '+qty);
    const wrong=await inWrong(c.key+' wrong-restorable',()=>svc.getRestorableQuantity(cons.id));
    assert(Number(wrong)===0,'wrong-tenant restorable LEAK '+wrong);
    await inCtx(c.key+' teardown',async()=>{
      await prisma.costingLotConsumption.deleteMany({where:{id:cons.id}});
      await prisma.costingLot.deleteMany({where:{productId:p.id}});
      await prisma.product.deleteMany({where:{id:p.id}});
      await prisma.warehouse.deleteMany({where:{id:w.id}});
    });
    state.done=true;
  },
  'stock.physical-bulk-adjust': async(c,svc,state)=>{
    const w=await seedWarehouse(c,'bulk'); const p=await seedProduct(c,0);
    cleanupStockSeed(c,state,[['product',p.id],['warehouse',w.id]]);
    await inCtx(c.key+' bulk+2',()=>svc.bulkAdjustPhysical({warehouseId:w.id,
      reason:'synthetic-proof',items:[{productId:p.id,quantity:2,unitCost:12.25}]}));
    assert((await piQty(c,p.id,w.id)).quantity===2,'bulk +2 mismatch');
    await inCtx(c.key+' bulk-2-restore',()=>svc.bulkAdjustPhysical({warehouseId:w.id,
      reason:'proof-restore',items:[{productId:p.id,quantity:-2}]}));
    assert((await piQty(c,p.id,w.id)).quantity===0,'bulk restore mismatch');
    await inCtx(c.key+' teardown',async()=>{
      const lots=await prisma.costingLot.findMany({where:{productId:p.id},select:{id:true}});
      const cons=await prisma.costingLotConsumption.findMany(
        {where:{costingLotId:{in:lots.map(l=>l.id)}},select:{id:true}});
      await prisma.costingLotRestoration.deleteMany(
        {where:{consumptionId:{in:cons.map(x=>x.id)}}});
      await prisma.costingLotConsumption.deleteMany(
        {where:{costingLotId:{in:lots.map(l=>l.id)}}});
      await prisma.costingLot.deleteMany({where:{productId:p.id}});
      await prisma.physicalInventory.deleteMany({where:{productId:p.id}});
      await prisma.product.deleteMany({where:{id:p.id}});
      await prisma.warehouse.deleteMany({where:{id:w.id}});
    });
    state.done=true;
  },
  'stock.reconcile-scan': async(c,svc,state)=>{
    // Scan-only; healAll/healOrder excluded (heal writes).
    const res=await inCtx(c.key+' scanDriftedOrders',()=>svc.scanDriftedOrders());
    const list=rowsOf(res?.orders??res);
    out(c.key+'-scan',{drifted:Array.isArray(list)?list.length:null});
    assert(Array.isArray(list),'scan result not array-shaped');
    const wrong=await inWrong(c.key+' wrong-scan',()=>svc.scanDriftedOrders());
    assert(rowsOf(wrong?.orders??wrong).length===0,'wrong-tenant scan LEAK');
    state.done=true;
  },
  'stores.category-sync': async(c,svc,state)=>{
    // Partial: pre-mapped ensurePath, provider stub must not be called.
    const store=await seedStore(c,'CUSTOM');
    const cat=await inCtx(c.key+' seed-category',()=>prisma.category.create({data:{
      tenantId:TENANT,name:'Synth Cat '+S,slug:'synth-cat-'+S,isActive:false},select:{id:true}}));
    const mapping=await inCtx(c.key+' seed-mapping',()=>prisma.storeCategoryMapping.create({data:{
      tenantId:TENANT,storeId:store.id,categoryId:cat.id,externalTermId:'synth-term-'+S,
      externalPath:'Synth Cat '+S},select:{id:true}}));
    state.id=mapping.id;
    cleanupStockSeed(c,state,[['storeCategoryMapping',mapping.id],['category',cat.id],['store',store.id]]);
    let providerCalls=0;
    const provider={declaredCapabilities:{categories:true,categoryModel:'hierarchical'},
      ensureCategories:async()=>{providerCalls++;throw new Error('provider must not be called');}};
    const ref=await inCtx(c.key+' ensurePath',()=>svc.ensurePath(
      {id:store.id},provider,{id:store.id},cat.id));
    assert(ref?.providerId==='synth-term-'+S,'ensurePath ref mismatch '+JSON.stringify(ref));
    assert(providerCalls===0,'provider called on pre-mapped path');
    const wrong=await inWrong(c.key+' wrong-ensurePath',()=>svc.ensurePath(
      {id:store.id},provider,{id:store.id},cat.id));
    assert(wrong===null,'wrong-tenant ensurePath LEAK');
    await inCtx(c.key+' teardown',async()=>{
      await prisma.storeCategoryMapping.deleteMany({where:{id:mapping.id}});
      await prisma.category.deleteMany({where:{id:cat.id}});
      await prisma.store.deleteMany({where:{id:store.id}});
    });
    state.done=true;
  },
  'stores.distribution-bulk': async(c,svc,state)=>{
    // Partial pre-read; all_on on synthetic product. External stores, if
    // any, get assignments — snapshot + delete synthetic assignments.
    const p=await seedProduct(c,0); state.id=p.id;
    cleanupStockSeed(c,state,[['product',p.id]]);
    await wrongMustThrow(c,'bulkSet',()=>svc.bulkSet(p.id,'all_on'));
    const res=await inCtx(c.key+' bulkSet',()=>svc.bulkSet(p.id,'all_on'));
    out(c.key+'-result',{updated:res?.updated??null,total:res?.total??null});
    await inCtx(c.key+' teardown',async()=>{
      await prisma.productStoreAssignment.deleteMany({where:{productId:p.id}});
      await prisma.product.deleteMany({where:{id:p.id}});
    });
    state.done=true;
  },
  'stores.product-import': async(c,svc,state)=>{
    // Partial skip leg only; full import/catalog/retry excluded.
    const store=await seedStore(c,'NATIVE');
    cleanupStockSeed(c,state,[['store',store.id]]);
    const remoteId='synth-remote-'+S;
    await inCtx(c.key+' createSkip',()=>svc.createSkip(store.id,remoteId,'synthetic-proof'));
    // deleteSkip gates on stores.detail() (RLS-scoped): wrong tenant
    // throws 'Store not found', never returns deleted:0.
    await wrongMustThrow(c,'deleteSkip',()=>svc.deleteSkip(store.id,remoteId));
    const still=await inCtx(c.key+' skip-survives-wrong',()=>prisma.storeProductImportSkip.count(
      {where:{storeId:store.id,externalId:remoteId}}));
    assert(still===1,'skip row touched by wrong tenant: '+still);
    const del=await inCtx(c.key+' deleteSkip',()=>svc.deleteSkip(store.id,remoteId));
    assert((del?.deleted??1)>=1,'deleteSkip mismatch '+JSON.stringify(del));
    await cleanupPrisma(c,'store',store.id);
    state.done=true;
  },
  'stores.product-sync': async(c,svc,state)=>{
    // Partial NATIVE-reject leg only; full sync/provider excluded.
    const store=await seedStore(c,'NATIVE'); const p=await seedProduct(c,0);
    cleanupStockSeed(c,state,[['store',store.id],['product',p.id]]);
    await mustThrow(c,'syncProduct-native-reject',()=>svc.syncProduct(store.id,p.id,randomUUID()));
    await wrongMustThrow(c,'syncProduct',()=>svc.syncProduct(store.id,p.id,randomUUID()));
    await cleanupPrisma(c,'product',p.id);
    await cleanupPrisma(c,'store',store.id);
    state.done=true;
  },
  'stores.stock-sync': async(c,svc,state)=>{
    // Partial notify no-assignment leg; evaluate/push excluded.
    const p=await seedProduct(c,0); state.id=p.id;
    cleanupStockSeed(c,state,[['product',p.id]]);
    await inCtx(c.key+' notifyStockChanged',()=>svc.notifyStockChanged(p.id,null,'synthetic-proof'));
    const assignments=await inCtx(c.key+' assignments',()=>
      prisma.productStoreAssignment.count({where:{productId:p.id}}));
    assert(assignments===0,'unexpected assignment');
    await inWrong(c.key+' wrong-notify',()=>svc.notifyStockChanged(p.id,null,'synthetic-proof'));
    await cleanupPrisma(c,'product',p.id);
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
