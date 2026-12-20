// Reads batch C shadow replay — 17 live closures + 1 blocker (SKIP).
// The read-like closures in neither A50 nor B nor already-ON, minus
// 3 secret/credential/token presence closures (separate careful batch).
// Presence/existence triggers use a nonexistent id: probe returns null
// (shadow compares), caller then throws before any write — verified
// per closure 2026-12-19. Seed-conditional rows SKIP (fail part, never
// pass) if auto-lookup finds no seed row.
// brands.slug-existence is a BLOCKER: no shadowReadOrNull site exists
// in the mirror, so replay would record 0 runs. Out of env files.
// Gates/split/hardening identical to batch B: TARGET=20 shadowRuns>=15
// diff0 dropped<=0.05 shadowErrors0, REPLAY_PART=1..2 (9+8).
// Run: REPLAY_PART=n node --expose-gc --max-old-space-size=512 /app/replay.js
const REPLAY_PART_SIZE = Number(process.env.REPLAY_PART_SIZE || 9);
const REPLAY_PART_RAW = process.env.REPLAY_PART;
const REPLAY_PART = REPLAY_PART_RAW === undefined ? 0 : Number(REPLAY_PART_RAW);
if (!Number.isInteger(REPLAY_PART_SIZE) || REPLAY_PART_SIZE < 1)
  throw new Error(`REPLAY_PART_SIZE=${process.env.REPLAY_PART_SIZE} invalid — STOP`);
if (REPLAY_PART_RAW !== undefined && (!Number.isInteger(REPLAY_PART) || REPLAY_PART < 1))
  throw new Error(`REPLAY_PART=${REPLAY_PART_RAW} invalid (want 1..2) — STOP`);
// Replay-only: stop auto-kill cascade masking later closures (gates still fail batch).
process.env.DRIZZLE_SHADOW_MAX_DIFF_RUNS ??= '100000';
process.env.DRIZZLE_SHADOW_MAX_SHADOW_ERRORS ??= '100000';
require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { Module, Global } = require('@nestjs/common');
const { ConfigService } = require('@nestjs/config');
const { BullModule } = require('@nestjs/bullmq');
const { CacheModule } = require('./dist/src/cache/cache.module');
const { CacheService } = require('./dist/src/cache/cache.service');
const { FeatureFlagsModule } = require('./dist/src/feature-flags/feature-flags.module');
const { PrismaModule } = require('./dist/src/prisma/prisma.module');
const { PrismaService } = require('./dist/src/prisma/prisma.service');
const { PermissionsModule } = require('./dist/src/permissions/permissions.module');
// Always imported, every part: OrdersService/StockService inject
// SecurityService/StockService non-optionally (both @Global in AppModule).
// Real SecurityModule (NOT a stub): security.reads must read real
// getAutoBlockStats. StockModule -> StoresModule BullMQ processors are
// gated by processorsEnabled() (common/worker-mode.ts): tenant-api runs
// WORKER_MODE=api (docker-compose.yml), so no BullMQ Worker registers in
// this process; queue producers only.
const { SecurityModule } = require('./dist/src/security/security.module');
const { MediaQueueService } = require('./dist/src/media/media-queue/media-queue.service');
const { StockModule } = require('./dist/src/stock/stock.module');
const { TenantEntitlementsService } = require('./dist/src/tenancy/tenant-entitlements.service');
const { SHADOW_COMPARE } = require('./dist/src/database/shadow');
const { runWithTenant } = require('./dist/src/tenancy/tenant-context');
const { randomUUID } = require('crypto');
const TENANT = process.env.REPLAY_TENANT || 'b06fb91f-57c4-41d6-b334-750996783b95';
const SLUG = process.env.REPLAY_SLUG || 'features-test-store';
const TARGET = Number(process.env.REPLAY_TARGET || 20);
const rowsOf = (r) => (Array.isArray(r) ? r : Array.isArray(r?.data) ? r.data : Array.isArray(r?.items) ? r.items : []); // array only: object shapes (overview {data:{...}}) must not break .map/.length (run #9 pos-analytics)
// Hang-hardening (run #8 exec hung 35+ min; run #7 took ~2.5 min):
// no replay step may wait unbounded. withTimeout races the promise;
// the underlying operation may keep running in the background —
// evidence records TIMEOUT and the closure FAILs, never a silent pass.
const PROBE_TIMEOUT_MS = Number(process.env.REPLAY_PROBE_TIMEOUT_MS || 30000);
const SEED_TIMEOUT_MS = 15000;
const CONTEXT_TIMEOUT_MS = Number(process.env.REPLAY_CONTEXT_TIMEOUT_MS || 120000);
const DRAIN_TIMEOUT_MS = 30000;
const CLOSE_TIMEOUT_MS = 15000;
if(!(PROBE_TIMEOUT_MS>0)||!(CONTEXT_TIMEOUT_MS>0))
  throw new Error('REPLAY_PROBE_TIMEOUT_MS/REPLAY_CONTEXT_TIMEOUT_MS invalid — STOP');
const withTimeout = (promise, ms, label) => { let t; return Promise.race([
  Promise.resolve(promise),
  new Promise((_,rej)=>{ t=setTimeout(()=>rej(new Error(
    `TIMEOUT ${label} after ${ms}ms (underlying operation may still be running)`)),ms); }),
]).finally(()=>clearTimeout(t)); };
const isTimeout = (e)=>/^TIMEOUT /.test(String(e?.message||''));
// [key, modulePath, moduleName, svcPath, svcName, trigger, opt]
// opt: '' | 'throw' (trigger expected to throw after probe) |
//      'seed:<ENV>' | 'seed-row:...' | 'heavy' | 'blocker:<reason>'
const DEFS=[
 ["hr-attendance.report","hr-attendance/hr-attendance.module","HrAttendanceModule","hr-attendance/hr-attendance.service","HrAttendanceService",async(s,E)=>s.report(E.REPLAY_EMPLOYEE_ID,'2026-01-01','2026-01-31'),"seed:REPLAY_EMPLOYEE_ID"],
 ["hr-attendance.history","hr-attendance/hr-attendance.module","HrAttendanceModule","hr-attendance/hr-attendance.service","HrAttendanceService",async(s,E)=>s.history('shadow-replay-nonexistent','2026-01-01','2026-01-31'),"throw"],
 ["courier-manager.webhook-status-presence","courier-manager/courier-manager.module","CourierManagerModule","courier-manager/courier-manager.controller","CourierManagerController",async(s,E)=>s.getWebhookStatus(),""],
 ["gateways.payment-form-presence","gateways/gateway.module","GatewayModule","gateways/gateway-config.controller","GatewayConfigController",async(s,E)=>s.findAllForPaymentForm(),""],
 ["attendance-devices.sync-status-presence","attendance-devices/attendance-devices.module","AttendanceDevicesModule","attendance-devices/attendance-devices.service","AttendanceDevicesService",async(s,E)=>s.testConnection('shadow-replay-nonexistent'),"throw"],
 ["attendance-devices.device-existence-presence","attendance-devices/attendance-devices.module","AttendanceDevicesModule","attendance-devices/attendance-devices.service","AttendanceDevicesService",async(s,E)=>s.listEvents('shadow-replay-nonexistent'),"throw"],
 ["employees.employee-existence","employees/employees.module","EmployeesModule","employees/employees.service","EmployeesService",async(s,E)=>s.createBankAccount('shadow-replay-nonexistent',{}),"throw"],
 ["feed.regenerate-token-presence","feed/feed.module","FeedModule","feed/feed.service","FeedService",async(s,E)=>s.regenerateToken('shadow-replay-nonexistent'),"throw"],
 ["feed.update-config-presence","feed/feed.module","FeedModule","feed/feed.service","FeedService",async(s,E)=>s.updateConfig('shadow-replay-nonexistent',{isActive:true}),"throw"],
 ["feed.create-config-presence","feed/feed.module","FeedModule","feed/feed.service","FeedService",async(s,E)=>s.createConfig({platform:E.REPLAY_FEED_PLATFORM}),"seed:REPLAY_FEED_PLATFORM"],
 ["gateways.bank-gateway-presence","gateways/gateway.module","GatewayModule","gateways/gateway-config.controller","GatewayConfigController",async(s,E)=>s.updateBankAccount('00000000-0000-4000-8000-000000000000',{}) /* reads-ON bypass: findAllBankAccounts drizzle path skips requireBankGateway; update (writes OFF) fires presence shadow then 404s on missing account, no write */,"throw"],
 ["hr-ledgers.employee-existence","hr-ledgers/hr-ledgers.module","HrLedgersModule","hr-ledgers/hr-ledgers.service","HrLedgersService",async(s,E)=>s.createEarning({employeeId:'shadow-replay-nonexistent'}),"throw"],
 ["employees.default-preset-resolution","employees/employees.module","EmployeesModule","employees/employees.service","EmployeesService",async(s,E)=>s.resolveDefaultPresetId(),""],
 ["attributes.add-value-existence","attributes/attributes.module","AttributesModule","attributes/attributes.service","AttributesService",async(s,E)=>s.addValue('shadow-replay-nonexistent',{value:'x'}),"throw"],
 ["gateways.public-list-presence","gateways/gateway.module","GatewayModule","gateways/gateway-config.controller","GatewayConfigController",async(s,E)=>s.findAll(),""],
 ["attributes.create-name-existence","attributes/attributes.module","AttributesModule","attributes/attributes.service","AttributesService",async(s,E)=>s.create({name:E.REPLAY_ATTRIBUTE_NAME}),"seed:REPLAY_ATTRIBUTE_NAME"],
 ["attributes.update-existence","attributes/attributes.module","AttributesModule","attributes/attributes.service","AttributesService",async(s,E)=>s.update('shadow-replay-nonexistent',{}),"throw"],
 ["brands.slug-existence",null,null,null,null,null,"blocker:no shadowReadOrNull site in mirror (probe is direct Prisma)"],
];
const BLOCKERS = DEFS.filter(d => d[6].startsWith('blocker'));
const LIVE = DEFS.filter(d => !d[6].startsWith('blocker'));
const PART_COUNT = Math.ceil(LIVE.length / REPLAY_PART_SIZE);
if (REPLAY_PART > PART_COUNT)
  throw new Error(`REPLAY_PART=${REPLAY_PART} out of range 1..${PART_COUNT} — STOP`);
const SELECTED = REPLAY_PART === 0 ? LIVE
  : LIVE.slice((REPLAY_PART-1)*REPLAY_PART_SIZE, REPLAY_PART*REPLAY_PART_SIZE);
const envOf = (key) => key.toUpperCase().replace(/[^A-Z0-9]/g,'_');
console.log('EVIDENCE part', JSON.stringify({part:REPLAY_PART||'all',of:PART_COUNT,
  closures:SELECTED.map(d=>d[0])}));
if (REPLAY_PART === 0)
  console.log('EVIDENCE WARN REPLAY_PART unset — all 17 modules (OOM risk)');
// Filter BEFORE require: only selected modules/services load.
const mods = [...new Map(SELECTED.map(d =>
  [d[1], require('./dist/src/'+d[1])[d[2]]])).values()];
class ConfigStubModule {}
Global()(ConfigStubModule);
Module({providers:[{provide:ConfigService,useValue:{get:(k,d)=>process.env[k]??d,getOrThrow:(k)=>{if(process.env[k]===undefined)throw new Error(`Config ${k} missing`);return process.env[k];}}}],exports:[ConfigService]})(ConfigStubModule);
// MediaQueueService is provided in AppModule only via the @Global
// QueueModule re-exporting MediaQueueModule (queue/queue.module.ts);
// MediaModule/BackupModule do NOT import it themselves. Split parts
// that lack a QueueModule-importing module (notifications) therefore
// fail DI: BackupService/MediaService index[2] (run #7 parts 1-4;
// part 5 passed only because notifications pulled QueueModule in).
// Stub, never the real module: real MediaQueueService.onModuleInit
// pauses/resumes the live media queue, registers the recover
// scheduler and boot-backfills derivative jobs — replay must never
// enqueue real media jobs or touch the live queue. Methods below are
// every consumer call site in backup.service.ts (pauseAndDrain,
// resume, schedule) and media.service.ts (deleteDerivatives,
// schedule, backfill, backfillAvif, backfillMissingDerivatives,
// recoverStuck); return shapes match media-queue.service.ts. Any
// other method access throws loudly instead of silently succeeding.
const MEDIA_QUEUE_STUB_METHODS = {
  pauseAndDrain: async () => {},
  resume: async () => {},
  schedule: async () => {},
  deleteDerivatives: async () => {},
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
    throw new Error(`MediaQueueService stub: ${String(prop)} not stubbed — replay must not enqueue real media jobs; add an explicit no-op only if a read path needs it`);
  },
});
class MediaQueueStubModule {}
Global()(MediaQueueStubModule);
Module({providers:[{provide:MediaQueueService,useValue:mediaQueueStub}],exports:[MediaQueueService]})(MediaQueueStubModule);
// Bull root config (run #9 parts 2-4 hung 120s, ECONNREFUSED
// 127.0.0.1:6379): split parts registerQueue via their modules but
// may not include a QueueModule importer (only notifications imports
// it, A50 part 5). BullModule.forRootAsync lives only in @Global
// QueueModule (queue/queue.module.ts); without it Bull defaults to
// Redis localhost:6379, ioredis retries forever and Nest context
// init never completes. Factory below replicates queue.module.ts
// Redis env parsing exactly. Do NOT import real QueueModule instead:
// MediaQueueService.onModuleInit side effects (live queue pause/
// resume, recover scheduler, boot backfill) — MediaQueueStubModule
// already covers that token. Duplicate forRootAsync when a part
// module does import QueueModule (notifications): same env factory,
// same config, harmless.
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
    return {
      connection: { host, port, username, password, db, tls },
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: 100,
        removeOnFail: 1000,
      },
    };
  },
});
class EvidenceModule {}
Module({ imports:[bullRootModule,PrismaModule,PermissionsModule,ConfigStubModule,MediaQueueStubModule,CacheModule,FeatureFlagsModule,SecurityModule,StockModule,...mods] })(EvidenceModule);
// Cache-bust before every probe where a list path caches (A50:
// categories/delivery-areas). No B trigger path caches (verified
// 2026-12-19: products.findAll / system-settings trigger uncached;
// product:slug cache is detail-only), so the map is intentionally empty.
const CACHE_BUST = {};
(async()=>{
  for(const k of ['DRIZZLE_DATABASE_ENABLED','DRIZZLE_SHADOW_ENABLED'])
    if(process.env[k]!=='true') throw new Error(`ENV MISMATCH ${k} — STOP`);
  if(process.env.DRIZZLE_SHADOW_KILL_SWITCH) throw new Error('SHADOW KILL SWITCH set — STOP');
  const flippedList=(process.env.DRIZZLE_CLOSURES||'').split(',').map(x=>x.trim());
  for(const d of SELECTED){
    const env=envOf(d[0]);
    const need={[`DRIZZLE_SHADOW_CLOSURE_${env}`]:'true',
      [`DRIZZLE_SHADOW_CLOSURE_${env}_TENANTS`]:TENANT,
      [`DRIZZLE_SHADOW_CLOSURE_${env}_SAMPLE_RATE`]:'1'};
    for(const [k,v] of Object.entries(need))
      if(process.env[k]!==v) throw new Error(`ENV MISMATCH ${k}=${process.env[k]} expected ${v} — STOP`);
    if(process.env[`DRIZZLE_CLOSURE_${env}`]||process.env[`DRIZZLE_CLOSURE_${env}_TENANTS`]||flippedList.includes(d[0]))
      throw new Error(`${d[0]} closure ON — STOP`);
  }
  for(const d of BLOCKERS){
    const env=envOf(d[0]);
    if(process.env[`DRIZZLE_CLOSURE_${env}`]||flippedList.includes(d[0]))
      throw new Error(`BLOCKER ${d[0]} closure ON — STOP`);
  }
  let app;
  try{ app=await withTimeout(
    NestFactory.createApplicationContext(EvidenceModule,{logger:['warn','error']}),
    CONTEXT_TIMEOUT_MS,'context-creation'); }
  catch(e){ if(isTimeout(e)){ console.error('EVIDENCE FAILED context-timeout',e.message);
      process.exit(1); } throw e; }
  const shadow=app.get(SHADOW_COMPARE,{strict:false});
  const cache=app.get(CacheService,{strict:false});
  const ctx={tenantId:TENANT,slug:SLUG};
  const out=(l,v)=>console.log('EVIDENCE',l,JSON.stringify(v));
  let fail=false, fatal=false, pass=0, skipLive=0;
  const mem=(l)=>{const m=process.memoryUsage();
    out(l,{rssMB:Math.round(m.rss/1048576),heapUsedMB:Math.round(m.heapUsed/1048576)});};
  mem('part-memory-after-context');
  let drainBroken=false;
  const drain=async(key)=>{ if(drainBroken) return;
    try{ await withTimeout(shadow.drain(),DRAIN_TIMEOUT_MS,key+' shadow-drain'); }
    catch(e){ drainBroken=true; out('FAIL',key+' '+String(e?.message||e)); fail=true; } };
  try{
    if(REPLAY_PART===0||REPLAY_PART===1)
      for(const d of BLOCKERS) out(d[0]+'-SKIP-BLOCKER',d[6]);
    // REPLAY-ONLY entitlements stub: inbox.connect-intent-presence calls
    // assertChannelFeature() BEFORE its shadow site; TenantEntitlements
    // Service.canUse is fail-closed without a plan record, so the probe
    // would 403 with 0 shadow runs. PrismaModule already imports the
    // real @Global TenancyModule, so a duplicate stub provider would be
    // unreliable — patch canUse on the resolved instance instead. This
    // process only; live tenant-api is a separate process, unaffected.
    // Shadow compare still gates the closure (diff/runs/errors).
    try{
      const ent=app.get(TenantEntitlementsService,{strict:false});
      ent.canUse=()=>true;
      out('entitlements-stub','canUse=()=>true replay-only');
    }catch(e){ out('entitlements-stub-FAILED',String(e?.message||e).slice(0,200)); }
    // Seed auto-lookup: first test-tenant row per model via the same
    // PrismaService tenant proxy services use, inside runWithTenant.
    // Env vars override. Missing row => seed SKIP (fails part, never pass).
    const prisma=app.get(PrismaService,{strict:false});
    const E={...process.env};
    const seedSpecs=[
      ['REPLAY_EMPLOYEE_ID',()=>prisma.employee.findFirst({orderBy:{createdAt:'asc'},select:{id:true}})],
      ['REPLAY_ATTRIBUTE_NAME',()=>prisma.attribute.findFirst({orderBy:{createdAt:'asc'},select:{name:true}})],
      ['REPLAY_FEED_PLATFORM',()=>prisma.productFeedConfig.findFirst({orderBy:{createdAt:'asc'},select:{platform:true}})],
    ];
    await runWithTenant(ctx,async()=>{
      for(const [name,fn] of seedSpecs){
        if(E[name]){ out('seed-'+name,{source:'env'}); continue; }
        try{
          const row=await withTimeout(fn(),SEED_TIMEOUT_MS,'seed:'+name);
          const val=row?.id??row?.name??row?.platform;
          if(val){ E[name]=val; out('seed-'+name,{source:'auto-lookup',found:true}); }
          else out('seed-'+name,{source:'auto-lookup',found:false});
        }catch(e){ out('seed-'+name,{source:'auto-lookup',error:String(e?.message||e).slice(0,200)}); }
      }
    });
    // Replay-only seed rows (run #24 part 2): feed.create-config
    // SKIP (no productFeedConfig row) and bank-gateway shadowRuns 0
    // (no paymentGateway code='bank' row -> 404 before shadow site,
    // gateway-config.controller.ts requireBankGateway). Seed minimal
    // INACTIVE rows for the test tenant only if absent; never
    // overwrite existing config. Feed platform 'meta' is a real
    // FEED_PLATFORM_FEATURES key (feed.service.ts:51-55) so
    // assertFeedFeature passes via the entitlements stub; seeded
    // isActive=false. Bank row mirrors the gateway seed defaults
    // (enabled=false, credentials={}, sortOrder 8); its
    // paymentOption FK parent is created disabled if absent.
    const seedRowIds={};
    await runWithTenant(ctx,async()=>{
      const selectedKeys=new Set(SELECTED.map(d=>d[0]));
      try{
        if(selectedKeys.has('attributes.create-name-existence')&&E.REPLAY_ATTRIBUTE_NAME){
          const row=await withTimeout(prisma.attribute.findFirst({where:{name:E.REPLAY_ATTRIBUTE_NAME},select:{id:true}}),SEED_TIMEOUT_MS,'seed:attribute-id');
          if(row) seedRowIds['attributes.create-name-existence']=row.id;
        }
        if(selectedKeys.has('feed.create-config-presence')){
          if(!E.REPLAY_FEED_PLATFORM){
            const row=await withTimeout(prisma.productFeedConfig.create({data:{tenantId:TENANT,platform:'meta',secureToken:randomUUID()+randomUUID(),isActive:false},select:{id:true,platform:true}}),SEED_TIMEOUT_MS,'seed:feed-config');
            E.REPLAY_FEED_PLATFORM=row.platform; seedRowIds['feed.create-config-presence']=row.id;
            out('seed-feed-config',{source:'seeded-inactive',platform:row.platform});
          }else{
            const row=await withTimeout(prisma.productFeedConfig.findFirst({where:{platform:E.REPLAY_FEED_PLATFORM},select:{id:true}}),SEED_TIMEOUT_MS,'seed:feed-id');
            if(row) seedRowIds['feed.create-config-presence']=row.id;
          }
        }
        if(selectedKeys.has('gateways.bank-gateway-presence')){
          let gw=await withTimeout(prisma.paymentGateway.findFirst({where:{code:'bank'},select:{id:true}}),SEED_TIMEOUT_MS,'seed:bank-lookup');
          if(!gw){
            const opt=await withTimeout(prisma.paymentOption.findFirst({where:{type:'FULL_PAYMENT'},select:{id:true}}),SEED_TIMEOUT_MS,'seed:payopt-lookup');
            if(!opt) await withTimeout(prisma.paymentOption.create({data:{tenantId:TENANT,type:'FULL_PAYMENT',name:'Full Payment',enabled:false}}),SEED_TIMEOUT_MS,'seed:payopt-create');
            gw=await withTimeout(prisma.paymentGateway.create({data:{tenantId:TENANT,code:'bank',name:'Bank (Manual)',type:'manual',paymentOptionType:'FULL_PAYMENT',enabled:false,mode:'personal',credentials:{},sortOrder:8},select:{id:true}}),SEED_TIMEOUT_MS,'seed:bank-create');
            out('seed-bank-gateway',{source:'seeded-disabled'});
          }else out('seed-bank-gateway',{source:'existing'});
        }
      }catch(e){ out('seed-rows-error',String(e?.message||e).slice(0,200)); }
    });
    for(const d of SELECTED){
      const [key,mp,mn,sp,sn,trig,opt]=d;
      out('start',{key,part:REPLAY_PART||'all',ts:new Date().toISOString()});
      if(opt.startsWith('seed-row:')&&process.env.REPLAY_SMTP_SEEDED!=='1'){
        // smtp-settings.public-presence: without an smtpConfig row with
        // password the trigger writes / 0 shadow runs. SKIP unless the
        // operator seeded it and sets REPLAY_SMTP_SEEDED=1.
        out(key+'-SKIP-SEED-ROW',opt+' (set REPLAY_SMTP_SEEDED=1 after seeding)');
        skipLive++; fail=true; continue;
      }
      const seedEnv=opt.startsWith('seed:')?opt.slice(5):null;
      if(seedEnv&&!E[seedEnv]){
        out(key+'-SKIP-SEED',seedEnv+' (no env override, auto-lookup found no row)');
        skipLive++; fail=true; continue;
      }
      const svc=app.get(require('./dist/src/'+sp)[sn],{strict:false});
      // Seed-tenant result capture for wrong-tenant content check:
      // pure-read triggers only (opt ''); 'throw'/seed triggers may
      // have side effects or expected throws, so they keep the
      // seed-id/tenant-uuid check only. One extra trigger call is
      // drained before the paced loop so metrics stay comparable.
      let seedResult=null, seedIds=[];
      if(opt===''){
        try{ seedResult=await withTimeout(runWithTenant(ctx,()=>trig(svc,E,TENANT)),PROBE_TIMEOUT_MS,key+' seed-capture'); }
        catch(e){ if(isTimeout(e)){ out('FAIL',key+' '+e.message); fail=true; } }
        const rows=rowsOf(seedResult);
        seedIds=(Array.isArray(rows)?rows:[]).map(r=>r?.id).filter(x=>typeof x==='string'&&x.length>=8);
        await drain(key);
      }
      const bust=async()=>{ for(const k of CACHE_BUST[key]||[]) { try{await withTimeout(cache.delete(k),PROBE_TIMEOUT_MS,key+' cache-bust');}catch(e){} } };
      await drain(key); const t0=Date.now();
      let thrown=0, firstErr=null, timedOut=false;
      for(let i=0;i<TARGET;i++){
        try{ await runWithTenant(ctx,async()=>{ await bust();
          await withTimeout(trig(svc,E,TENANT),PROBE_TIMEOUT_MS,key+' probe'); }); }
        catch(e){ thrown++; if(!firstErr) firstErr={status:e?.status,msg:String(e?.message||e).slice(0,200)};
          if(isTimeout(e)){ timedOut=true; out('FAIL',key+' '+e.message); fail=true; } }
        await drain(key);
        if(timedOut) break; // already FAIL; do not repeat a hanging probe
        if((i+1)%5===0) out(key+'-paced-'+(i+1),shadow.metrics(key).shadowRuns);
      }
      out(key+'-thrown',{thrown,firstErr});
      // Wrong-tenant probe (record + seed-leak fail): trigger once under
      // a random tenant; FAIL only if the result contains the seed id or
      // the test-tenant uuid (presence/static triggers may legitimately
      // return tenant-independent data, so emptiness is not asserted).
      await drain(key);
      let wt={outcome:'unknown'};
      const wrongTenantId=randomUUID();
      // Echo-create closures (run #24 attributes.create-name LEAK
      // false positive): the wrong-tenant trigger CREATES a row
      // there because the existence check is tenant-scoped
      // (attributes.service.ts create: findFirst({name}) under
      // tenant ctx/RLS; feed.service.ts createConfig likewise).
      // Returned name/platform is the probe's own input echoed
      // back, not seed data. Isolation proof = wrong tenant did
      // NOT see the seed row (no 409/400), created row id differs
      // from seed row id, no test-tenant uuid; created row is
      // deleted under the wrong-tenant ctx afterwards.
      const WT_ECHO={'attributes.create-name-existence':{model:'attribute',field:'name'},
        'feed.create-config-presence':{model:'productFeedConfig',field:'platform'}};
      try{
        const r=await withTimeout(runWithTenant({tenantId:wrongTenantId,slug:'evidence-wrong-tenant'},
          ()=>trig(svc,E,TENANT)),PROBE_TIMEOUT_MS,key+' wrong-tenant');
        if(WT_ECHO[key]&&r&&typeof r==='object'&&!Array.isArray(r)){
          const echo=WT_ECHO[key]; const seedVal=seedEnv?E[seedEnv]:null;
          const isolationOk=r[echo.field]===seedVal&&typeof r.id==='string'&&
            r.id!==seedRowIds[key]&&!(JSON.stringify(r)??'').includes(TENANT);
          wt={outcome:'returned-echo-create',bytes:(JSON.stringify(r)??'').length,
            containsSeed:false,containsTenant:false,leakedSeedIds:0,isolationOk};
          if(!isolationOk){ out('FAIL',key+' wrong-tenant LEAK/unproven'); fail=true; }
          try{ await withTimeout(runWithTenant({tenantId:wrongTenantId,slug:'evidence-wrong-tenant'},
            ()=>prisma[echo.model].delete({where:{id:r.id}})),SEED_TIMEOUT_MS,key+' wt-cleanup');
            wt.cleanup='deleted';
          }catch(e){ wt.cleanup='failed:'+String(e?.message||e).slice(0,120); }
          out(key+'-wrong-tenant',wt);
          await drain(key);
          const m0=shadow.metrics(key);
          const droppedRatio0=m0.runs?(m0.droppedConcurrency||0)/m0.runs:1;
          out(key+'-metrics',m0); out(key+'-elapsed-ms',Date.now()-t0);
          out(key+'-gate',{shadowRuns:m0.shadowRuns,diffRuns:m0.diffRuns,droppedRatio:droppedRatio0,p95ExcessMs:(m0.shadowLatency?.p95Ms??0)-(m0.prismaLatency?.p95Ms??0)});
          let bad0=false;
          if(m0.shadowRuns<15){out('FAIL',key+' shadowRuns<15');bad0=true;}
          if(m0.diffRuns>0||m0.diffEntries>0){out('FAIL',key+' diff>0 DEC-25');bad0=true;}
          if(droppedRatio0>0.05){out('FAIL',key+' droppedRatio>0.05');bad0=true;}
          if((m0.shadowErrors||0)>0){out('FAIL',key+' shadowErrors>0');bad0=true;}
          if(bad0) fail=true; else pass++;
          out(key+'-kill-switch',shadow.killSwitchState?shadow.killSwitchState():null);
          mem(key+'-memory'); seedResult=null; seedIds=[];
          continue;
        }
        const s=JSON.stringify(r)??'';
        const seedVal=seedEnv?E[seedEnv]:null;
        const leakedSeedIds=seedIds.filter(sid=>s.includes(sid));
        wt={outcome:'returned',bytes:s.length,
          containsSeed:seedVal?s.includes(seedVal):false,
          containsTenant:s.includes(TENANT),
          leakedSeedIds:leakedSeedIds.length};
        if(wt.containsSeed||wt.containsTenant||leakedSeedIds.length){ out('FAIL',key+' wrong-tenant LEAK'); fail=true; }
      }catch(e){ wt={outcome:'threw',status:e?.status,msg:String(e?.message||e).slice(0,160),
          // Feature gate before data access (wrong tenant has no
          // plan record; e.g. job-postings/careers-feature.ts:23,
          // gateways/courier-manager feature asserts) is isolation
          // proof, same class as A50 job-applications/job-postings
          // run #10. Recorded explicitly; other throws keep the
          // existing record-only behaviour for presence triggers.
          isolationOk:(e?.status===403&&/is not included in your plan/.test(String(e?.message||'')))||
            // Bank gateway seeded only in test tenant: wrong tenant
            // 404 'not configured' = row invisible there (run #24).
            (key==='gateways.bank-gateway-presence'&&e?.status===404&&/Bank gateway is not configured/.test(String(e?.message||'')))};
        if(isTimeout(e)){ out('FAIL',key+' '+e.message); fail=true; } }
      out(key+'-wrong-tenant',wt);
      await drain(key);
      const m=shadow.metrics(key);
      const droppedRatio=m.runs?(m.droppedConcurrency||0)/m.runs:1;
      const p95Excess=(m.shadowLatency?.p95Ms??0)-(m.prismaLatency?.p95Ms??0);
      out(key+'-metrics',m); out(key+'-elapsed-ms',Date.now()-t0);
      out(key+'-gate',{shadowRuns:m.shadowRuns,diffRuns:m.diffRuns,droppedRatio,p95ExcessMs:p95Excess});
      let bad=false;
      if(m.shadowRuns<15){out('FAIL',key+' shadowRuns<15');bad=true;}
      if(m.diffRuns>0||m.diffEntries>0){out('FAIL',key+' diff>0 DEC-25');bad=true;}
      if(droppedRatio>0.05){out('FAIL',key+' droppedRatio>0.05');bad=true;}
      if((m.shadowErrors||0)>0){out('FAIL',key+' shadowErrors>0');bad=true;}
      if(bad) fail=true; else pass++;
      out(key+'-kill-switch',shadow.killSwitchState?shadow.killSwitchState():null);
      mem(key+'-memory');
      // NO forced global.gc() (A50 run #10 part 2: heapUsed 428MB
      // of the 512MB cap, forced Mark-Compact -> FATAL heap OOM,
      // no verdict line). V8's own GC reclaims transient probe
      // garbage; release retained probe results instead.
      seedResult=null; seedIds=[];
    }
  } catch(e){ console.error('EVIDENCE FAILED',e); fail=true; fatal=true; }
  out('SUMMARY',{pass,skipLive,blockers:BLOCKERS.length,selected:SELECTED.length,fail});
  // PASS only if every selected live closure passed; SKIP never passes.
  // Verdict BEFORE close; bounded close + explicit exit so open
  // handles (queues/redis/pool) can never hang the part afterwards.
  const ok=!fail&&skipLive===0&&pass===SELECTED.length;
  console.log((ok?'EVIDENCE DONE PASS':'EVIDENCE FAIL')+` part=${REPLAY_PART||'all'}/${PART_COUNT} closures=${SELECTED.length} pass=${pass} skipLive=${skipLive}`);
  try{ await withTimeout(app.close(),CLOSE_TIMEOUT_MS,'app-close'); }
  catch(e){ out('close-timeout-or-error',String(e?.message||e).slice(0,200)); }
  process.exit(fatal?1:(ok?0:2));
})().catch(e=>{console.error('EVIDENCE FAILED',e);process.exit(1);});
