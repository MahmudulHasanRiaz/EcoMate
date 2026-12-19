// Writes synthetic proof, Stock batch 1 (12 closures). DO NOT RUN until
// DEC-29 scan+apply PASS on staging. Synthetic product/warehouse/PI/lots,
// snapshot quantities, inverse-op restore, wrong-tenant must throw,
// teardown synthetic rows. Partial: physical-reservation reserve+release
// (fulfill not API-reversible), stock.gate read-only (never flip setting),
// products reorder+remove scoped legs. Caller-tx stays Prisma: all calls
// tx-less to exercise Drizzle legs.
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
 ['inventory.adjust','inventory/inventory.module','InventoryModule','inventory/inventory.service','InventoryService','product'],
 ['inventory.transfer','inventory/inventory.module','InventoryModule','inventory/inventory.service','InventoryService','stockTransfer'],
 ['inventory.physical-adjust','inventory/inventory.module','InventoryModule','inventory/physical-inventory.controller','PhysicalInventoryController','physicalInventory'],
 ['inventory.writes','inventory/inventory.module','InventoryModule','inventory/inventory.service','InventoryService','stockTransfer'],
 ['stock.gate','stock/stock.module','StockModule','stock/stock-router.service','StockRouterService','systemSetting'],
 ['stock.managed-operate','stock/stock.module','StockModule','stock/stock.service','StockService','product'],
 ['stock.physical-operate','stock/stock.module','StockModule','stock/stock.service','StockService','physicalInventory'],
 ['stock.physical-reservation','stock/stock.module','StockModule','stock/stock.service','StockService','physicalReservation'],
 ['warehouses.bin-manage','warehouses/warehouses.module','WarehousesModule','warehouses/warehouses.service','WarehousesService','binLocation'],
 ['combos.stock-guard','combos/combos.module','CombosModule','combos/combos.service','CombosService','combo'],
 ['combos.writes','combos/combos.module','CombosModule','combos/combos.service','CombosService','combo'],
 ['products.writes','products/products.module','ProductsModule','products/products.service','ProductsService','product'],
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
  const RUNNERS = {
  'inventory.adjust': async(c,svc,state)=>{
    const p=await seedProduct(c,20); state.id=p.id;
    cleanupStockSeed(c,state,[['product',p.id]]);
    await inCtx(c.key+' adjust+3',()=>svc.adjust(p.id,3,'synthetic-proof','synthetic-probe'));
    assert((await prodQty(c,p.id)).managedStockQuantity===23,'adjust +3 mismatch');
    await inCtx(c.key+' adjust-3-restore',()=>svc.adjust(p.id,-3,'proof-restore','synthetic-probe',null,null,true));
    assert((await prodQty(c,p.id)).managedStockQuantity===20,'restore mismatch');
    await wrongMustThrow(c,'adjust',()=>svc.adjust(p.id,1,'leak','synthetic-probe'));
    assert((await prodQty(c,p.id)).managedStockQuantity===20,'wrong-tenant changed qty');
    await cleanupPrisma(c,'product',p.id);
    state.done=true;
  },
  'inventory.transfer': async(c,svc,state)=>{
    const w1=await seedWarehouse(c,'a'), w2=await seedWarehouse(c,'b');
    const p=await seedProduct(c,20);
    const pi=await seedPI(c,p.id,w1.id,20);
    const lot=await seedLot(c,p.id,w1.id,20,10.50);
    cleanupStockSeed(c,state,[['product',p.id],['warehouse',w1.id],['warehouse',w2.id]]);
    const key='synth-transfer-'+S;
    const t=await inCtx(c.key+' transfer',()=>svc.transfer({productId:p.id,
      sourceLocation:w1.id,destinationLocation:w2.id,quantity:3,idempotencyKey:key},'synthetic-probe'));
    state.id=t?.id||null;
    assert((await piQty(c,p.id,w1.id)).quantity===17,'source qty mismatch');
    assert((await piQty(c,p.id,w2.id)).quantity===3,'dest qty mismatch');
    // Idempotency: same key returns existing, no re-move.
    await inCtx(c.key+' transfer-again',()=>svc.transfer({productId:p.id,
      sourceLocation:w1.id,destinationLocation:w2.id,quantity:3,idempotencyKey:key},'synthetic-probe'));
    assert((await piQty(c,p.id,w1.id)).quantity===17,'idempotent transfer re-moved stock');
    const destLots=await inCtx(c.key+' dest-lots',()=>prisma.costingLot.findMany(
      {where:{productId:p.id,warehouseId:w2.id},select:{remainingQty:true,unitCost:true,totalCost:true}}));
    assert(destLots.some(l=>l.remainingQty===3&&Number(l.unitCost).toFixed(2)==='10.50'
      &&Number(l.totalCost).toFixed(2)==='31.50'),'dest costing lot mismatch '+JSON.stringify(destLots));
    await wrongMustThrow(c,'transfer',()=>svc.transfer({productId:p.id,
      sourceLocation:w1.id,destinationLocation:w2.id,quantity:1},'synthetic-probe'));
    // Restore: reverse transfer.
    await inCtx(c.key+' transfer-back',()=>svc.transfer({productId:p.id,
      sourceLocation:w2.id,destinationLocation:w1.id,quantity:3,
      idempotencyKey:key+'-back'},'synthetic-probe'));
    assert((await piQty(c,p.id,w1.id)).quantity===20,'restore source mismatch');
    assert((await piQty(c,p.id,w2.id)).quantity===0,'restore dest mismatch');
    state.done=true; // synthetic rows left for audit; cleanupFns on fail only
    await inCtx(c.key+' teardown',async()=>{
      await prisma.stockTransfer.deleteMany({where:{sourceWarehouseId:{in:[w1.id,w2.id]}}});
      const _lots=await prisma.costingLot.findMany({where:{productId:p.id},select:{id:true}}); await prisma.costingLotConsumption.deleteMany({where:{costingLotId:{in:_lots.map(l=>l.id)}}}); await prisma.costingLot.deleteMany({where:{productId:p.id}});
      await prisma.physicalInventory.deleteMany({where:{productId:p.id}});
      await prisma.product.deleteMany({where:{id:p.id}});
      await prisma.warehouse.deleteMany({where:{id:{in:[w1.id,w2.id]}}});
    });
  },
  'inventory.physical-adjust': async(c,svc,state)=>{
    // svc = PhysicalInventoryController (closure lives in controller).
    const w=await seedWarehouse(c,'pa'); const p=await seedProduct(c,0);
    cleanupStockSeed(c,state,[['product',p.id],['warehouse',w.id]]);
    await mustThrow(c,'positive-no-unitcost',()=>svc.adjust(
      {productId:p.id,warehouseId:w.id,quantity:5,reason:'synthetic-proof'},{email:'synthetic-probe'}));
    await inCtx(c.key+' adjust+5',()=>svc.adjust(
      {productId:p.id,warehouseId:w.id,quantity:5,reason:'synthetic-proof',unitCost:12.25},
      {email:'synthetic-probe'}));
    assert((await piQty(c,p.id,w.id)).quantity===5,'physical +5 mismatch');
    const lots=await inCtx(c.key+' lots',()=>prisma.costingLot.findMany(
      {where:{productId:p.id,warehouseId:w.id},select:{remainingQty:true,totalCost:true}}));
    assert(lots.some(l=>l.remainingQty===5&&Number(l.totalCost).toFixed(2)==='61.25'),
      'costing lot mismatch '+JSON.stringify(lots));
    await inCtx(c.key+' adjust-5-restore',()=>svc.adjust(
      {productId:p.id,warehouseId:w.id,quantity:-5,reason:'proof-restore',confirmDestructive:true},
      {email:'synthetic-probe'}));
    assert((await piQty(c,p.id,w.id)).quantity===0,'physical restore mismatch');
    await inCtx(c.key+' teardown',async()=>{
      const _lots=await prisma.costingLot.findMany({where:{productId:p.id},select:{id:true}}); await prisma.costingLotConsumption.deleteMany({where:{costingLotId:{in:_lots.map(l=>l.id)}}}); await prisma.costingLot.deleteMany({where:{productId:p.id}});
      await prisma.physicalInventory.deleteMany({where:{productId:p.id}});
      await prisma.product.deleteMany({where:{id:p.id}});
      await prisma.warehouse.deleteMany({where:{id:w.id}});
    });
    state.done=true;
  },
  'inventory.writes': async(c,svc,state)=>{
    const w1=await seedWarehouse(c,'ra'), w2=await seedWarehouse(c,'rb');
    const p=await seedProduct(c,10);
    const tr=await inCtx(c.key+' seed-transfer',()=>prisma.stockTransfer.create({data:{
      tenantId:TENANT,idempotencyKey:'synth-req-'+S,sourceWarehouseId:w1.id,
      destWarehouseId:w2.id,status:'REQUESTED'},select:{id:true}}));
    state.id=tr.id;
    cleanupStockSeed(c,state,[['stockTransfer',tr.id],['product',p.id],
      ['warehouse',w1.id],['warehouse',w2.id]]);
    await wrongMustThrow(c,'rejectTransferRequest',()=>svc.rejectTransferRequest(tr.id,'synthetic-probe','leak'));
    await inCtx(c.key+' reject',()=>svc.rejectTransferRequest(tr.id,'synthetic-probe','synthetic-proof'));
    const row=await inCtx(c.key+' readback',()=>prisma.stockTransfer.findFirst(
      {where:{id:tr.id},select:{status:true}}));
    assert(row.status==='REJECTED','reject status mismatch '+row.status);
    await mustThrow(c,'reject-again-409',()=>svc.rejectTransferRequest(tr.id,'synthetic-probe','again'));
    await cleanupPrisma(c,'stockTransfer',tr.id);
    await cleanupPrisma(c,'product',p.id);
    await cleanupPrisma(c,'warehouse',w1.id); await cleanupPrisma(c,'warehouse',w2.id);
    state.done=true;
  },
  'stock.gate': async(c,svc,state)=>{
    // Read-only gate; never flip tenant setting.
    const before=await inCtx(c.key+' setting-before',()=>
      prisma.systemSetting.findFirst({where:{key:'inventory_enabled'},select:{value:true}}));
    const v=await inCtx(c.key+' isEnabled',()=>svc.isInventoryManagementEnabled());
    assert(v===(before?.value==='true'),'gate mismatch setting='+JSON.stringify(before)+' gate='+v);
    const wrong=await inWrong(c.key+' wrong-tenant-gate',()=>svc.isInventoryManagementEnabled());
    assert(wrong===false,'wrong-tenant gate not false');
    state.done=true;
  },
  'stock.managed-operate': async(c,svc,state)=>{
    const p=await seedProduct(c,20); state.id=p.id;
    cleanupStockSeed(c,state,[['product',p.id]]);
    const ref='SYNTH-'+S;
    await inCtx(c.key+' reserve',()=>svc.operate('reserve',{productId:p.id,quantity:4,reference:ref}));
    let q=await prodQty(c,p.id);
    assert(q.managedStockQuantity===20&&q.reservedStock===4,'reserve mismatch '+JSON.stringify(q));
    await inCtx(c.key+' release',()=>svc.operate('release',{productId:p.id,quantity:4,reference:ref}));
    q=await prodQty(c,p.id);
    assert(q.reservedStock===0,'release mismatch');
    await inCtx(c.key+' add',()=>svc.operate('add',{productId:p.id,quantity:2,reference:ref}));
    assert((await prodQty(c,p.id)).managedStockQuantity===22,'add mismatch');
    await inCtx(c.key+' scrap-restore',()=>svc.operate('scrap',{productId:p.id,quantity:2,reference:ref}));
    assert((await prodQty(c,p.id)).managedStockQuantity===20,'scrap restore mismatch');
    await wrongMustThrow(c,'operate-reserve',()=>svc.operate('reserve',{productId:p.id,quantity:1,reference:ref}));
    assert((await prodQty(c,p.id)).reservedStock===0,'wrong-tenant changed reserved');
    await cleanupPrisma(c,'product',p.id);
    state.done=true;
  },
  'stock.physical-operate': async(c,svc,state)=>{
    const w=await seedWarehouse(c,'po'); const p=await seedProduct(c,0);
    await seedPI(c,p.id,w.id,10);
    cleanupStockSeed(c,state,[['product',p.id],['warehouse',w.id]]);
    const ref='SYNTH-'+S;
    await inCtx(c.key+' reservePhysical',()=>svc.operatePhysical('reserve',
      {productId:p.id,warehouseId:w.id,quantity:3,reference:ref}));
    let pi=await piQty(c,p.id,w.id);
    assert(pi.quantity===10&&pi.reservedQuantity===3,'physical reserve mismatch '+JSON.stringify(pi));
    await inCtx(c.key+' releasePhysical',()=>svc.operatePhysical('release',
      {productId:p.id,warehouseId:w.id,quantity:3,reference:ref}));
    pi=await piQty(c,p.id,w.id);
    assert(pi.reservedQuantity===0,'physical release mismatch');
    await inCtx(c.key+' addPhysical',()=>svc.operatePhysical('add',
      {productId:p.id,warehouseId:w.id,quantity:2,reference:ref}));
    assert((await piQty(c,p.id,w.id)).quantity===12,'physical add mismatch');
    await inCtx(c.key+' deduct-restore',()=>svc.operatePhysical('deduct',
      {productId:p.id,warehouseId:w.id,quantity:2,reference:ref,consumesReservation:false}));
    assert((await piQty(c,p.id,w.id)).quantity===10,'physical restore mismatch');
    await wrongMustThrow(c,'operatePhysical',()=>svc.operatePhysical('reserve',
      {productId:p.id,warehouseId:w.id,quantity:1,reference:ref}));
    await inCtx(c.key+' teardown',async()=>{
      await prisma.physicalInventory.deleteMany({where:{productId:p.id}});
      await prisma.product.deleteMany({where:{id:p.id}});
      await prisma.warehouse.deleteMany({where:{id:w.id}});
    });
    state.done=true;
  },
  'stock.physical-reservation': async(c,svc,state)=>{
    // Reserve + release only; fulfill is not API-reversible (excluded).
    const w=await seedWarehouse(c,'pr'); const p=await seedProduct(c,0);
    await seedPI(c,p.id,w.id,10);
    const st=await inCtx(c.key+' seed-status',()=>prisma.orderStatus.upsert({
      where:{tenantId_name:{tenantId:TENANT,name:'SyntheticProof'}},update:{},
      create:{tenantId:TENANT,name:'SyntheticProof'},select:{id:true}}));
    const ord=await inCtx(c.key+' seed-order',()=>prisma.order.create({data:{
      tenantId:TENANT,displayId:'SYNTH-'+S+'-'+randomUUID().slice(0,8),statusId:st.id,
      subtotal:100,total:100,timeline:[]},select:{id:true}}));
    const item=await inCtx(c.key+' seed-item',()=>prisma.orderItem.create({data:{
      tenantId:TENANT,orderId:ord.id,productId:p.id,quantity:2,price:100},select:{id:true}}));
    const cycle=await inCtx(c.key+' seed-cycle',()=>prisma.orderStockCycle.create({data:{
      tenantId:TENANT,orderId:ord.id},select:{id:true}}));
    cleanupStockSeed(c,state,[['order',ord.id],['product',p.id],['warehouse',w.id]]);
    await inCtx(c.key+' reserveAllocated',()=>svc.reservePhysicalAllocated({
      orderId:ord.id,cycleId:cycle.id,orderItemId:item.id,productId:p.id,
      warehouseId:w.id,quantity:2}));
    let pi=await piQty(c,p.id,w.id);
    assert(pi.reservedQuantity===2,'allocated reserve mismatch '+JSON.stringify(pi));
    await inCtx(c.key+' releaseAllocated',()=>svc.releasePhysicalAllocated({
      orderId:ord.id,cycleId:cycle.id,orderItemId:item.id}));
    pi=await piQty(c,p.id,w.id);
    assert(pi.reservedQuantity===0&&pi.quantity===10,'allocated release mismatch');
    await inCtx(c.key+' teardown',async()=>{
      await prisma.physicalReservation.deleteMany({where:{orderId:ord.id}});
      await prisma.order.deleteMany({where:{id:ord.id}});
      await prisma.physicalInventory.deleteMany({where:{productId:p.id}});
      await prisma.product.deleteMany({where:{id:p.id}});
      await prisma.warehouse.deleteMany({where:{id:w.id}});
    });
    state.done=true;
  },
  'warehouses.bin-manage': async(c,svc,state)=>{
    const w=await seedWarehouse(c,'bin');
    const bin=await inCtx(c.key+' seed-bin',()=>prisma.binLocation.create({data:{
      tenantId:TENANT,warehouseId:w.id,code:'SYN-'+S},select:{id:true}}));
    state.id=bin.id;
    cleanupStockSeed(c,state,[['binLocation',bin.id],['warehouse',w.id]]);
    await inCtx(c.key+' updateBinLocation',()=>svc.updateBinLocation(bin.id,{code:'SYN2-'+S}));
    const row=await inCtx(c.key+' readback',()=>prisma.binLocation.findFirst(
      {where:{id:bin.id},select:{code:true}}));
    assert(row.code==='SYN2-'+S,'bin update mismatch');
    await wrongMustThrow(c,'updateBinLocation',()=>svc.updateBinLocation(bin.id,{code:'LEAK'}));
    await wrongMustThrow(c,'deleteBinLocation',()=>svc.deleteBinLocation(bin.id));
    await inCtx(c.key+' deleteBinLocation',()=>svc.deleteBinLocation(bin.id));
    assert(!(await rowExists(c.model,bin.id)),'bin still exists');
    await cleanupPrisma(c,'warehouse',w.id);
    state.done=true;
  },
  'combos.stock-guard': async(c,svc,state)=>{
    // Guard via create with impossible qty: must throw, no combo persists.
    const p=await seedProduct(c,1);
    cleanupStockSeed(c,state,[['product',p.id]]);
    const slug='synth-guard-'+S;
    await mustThrow(c,'create-over-stock',()=>svc.create({name:'Synth Guard '+S,slug,
      basePrice:100,items:[{productId:p.id,quantity:999}]}));
    const left=await inCtx(c.key+' combo-left',()=>prisma.combo.count({where:{slug}}));
    assert(left===0,'combo persisted despite guard');
    assert((await prodQty(c,p.id)).managedStockQuantity===1,'guard changed stock');
    await cleanupPrisma(c,'product',p.id);
    state.done=true;
  },
  'combos.writes': async(c,svc,state)=>{
    const p=await seedProduct(c,20);
    cleanupStockSeed(c,state,[['product',p.id]]);
    const created=await inCtx(c.key+' create',()=>svc.create({name:'Synth Combo '+S,
      slug:'synth-combo-'+S,basePrice:150.25,isActive:false,
      items:[{productId:p.id,quantity:2}]}));
    state.id=created.id; assert(state.id,'no combo id');
    await inCtx(c.key+' update',()=>svc.update(state.id,{basePrice:160.50}));
    const row=await inCtx(c.key+' readback',()=>prisma.combo.findFirst(
      {where:{id:state.id},select:{basePrice:true}}));
    assert(Number(row.basePrice).toFixed(2)==='160.50','combo price mismatch');
    await wrongMustThrow(c,'update',()=>svc.update(state.id,{basePrice:1}));
    await wrongMustThrow(c,'remove',()=>svc.remove(state.id));
    await inCtx(c.key+' remove',()=>svc.remove(state.id));
    assert(!(await rowExists(c.model,state.id)),'combo still exists');
    await cleanupPrisma(c,'product',p.id);
    state.done=true;
  },
  'products.writes': async(c,svc,state)=>{
    // Scoped legs: reorderVariants + remove on synthetic product.
    const p=await inCtx(c.key+' seed-product',()=>prisma.product.create({data:{
      tenantId:TENANT,name:'Synth Var '+S,slug:'synth-var-'+S,type:'variable',
      basePrice:100,isActive:false},select:{id:true}}));
    state.id=p.id;
    const v1=await inCtx(c.key+' seed-v1',()=>prisma.productVariant.create({data:{
      tenantId:TENANT,productId:p.id,sku:'SYNV1-'+S,price:100,sortOrder:0},select:{id:true}}));
    const v2=await inCtx(c.key+' seed-v2',()=>prisma.productVariant.create({data:{
      tenantId:TENANT,productId:p.id,sku:'SYNV2-'+S,price:110,sortOrder:1},select:{id:true}}));
    cleanupStockSeed(c,state,[['product',p.id]]);
    await inCtx(c.key+' reorderVariants',()=>svc.reorderVariants(p.id,[v2.id,v1.id]));
    const rows=await inCtx(c.key+' readback',()=>prisma.productVariant.findMany(
      {where:{productId:p.id},select:{id:true,sortOrder:true}}));
    const byId=Object.fromEntries(rows.map(r=>[r.id,r.sortOrder]));
    assert(byId[v2.id]===0&&byId[v1.id]===1,'reorder mismatch '+JSON.stringify(rows));
    await wrongMustThrow(c,'remove',()=>svc.remove(p.id));
    assert(await rowExists(c.model,p.id),'gone after wrong-tenant');
    await inCtx(c.key+' remove',()=>svc.remove(p.id));
    assert(!(await rowExists(c.model,p.id)),'product still exists');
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
