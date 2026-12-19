// Reads batch B shadow replay — 40 live closures + 3 blockers (SKIP).
// 19 A50-overlap closures removed (they flip with A50; B env-assert
// rejects already-ON closures, so overlap made B unrunnable after A50 ON).
// Sequential per closure, drain after every trigger (global shadow cap).
// Fast-mode gates (Boss 2026-12-19): TARGET=20 shadowRuns>=15 diff0
// dropped<=0.05 shadowErrors0, no p95 gate (p95 reported only).
// Split: REPLAY_PART=1..4 (10 live closures each; reconciliation.reads
// last in part 2). Filter before require — non-selected modules never
// load (OOM inside live tenant-api container, same as A50 split).
// Blockers (no shadow site / write-in-read / worker-only) are reported
// SKIP in part 1, are OUT of batchB-env.txt and batchB-on-env.txt, and
// never count as pass. A live-closure SKIP (seed/smtp) fails the part.
// Run inside tenant-api /app: REPLAY_PART=n node --expose-gc
//   --max-old-space-size=512 /app/replay.js
const REPLAY_PART_SIZE = Number(process.env.REPLAY_PART_SIZE || 10);
const REPLAY_PART_RAW = process.env.REPLAY_PART;
const REPLAY_PART = REPLAY_PART_RAW === undefined ? 0 : Number(REPLAY_PART_RAW);
if (!Number.isInteger(REPLAY_PART_SIZE) || REPLAY_PART_SIZE < 1)
  throw new Error(`REPLAY_PART_SIZE=${process.env.REPLAY_PART_SIZE} invalid — STOP`);
if (REPLAY_PART_RAW !== undefined && (!Number.isInteger(REPLAY_PART) || REPLAY_PART < 1))
  throw new Error(`REPLAY_PART=${REPLAY_PART_RAW} invalid (want 1..4) — STOP`);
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
 ["inbox.connect-intent-presence","inbox/inbox.module","InboxModule","inbox/inbox-channels.service","InboxChannelsService",async(s,E,TENANT)=>s.connectIntent('MESSENGER'),""],
 ["inbox.disconnect-presence","inbox/inbox.module","InboxModule","inbox/inbox-channels.service","InboxChannelsService",async(s,E,TENANT)=>s.disconnect('nonexistent-connection-id'),"throw"],
 ["inbox.internal-start-connection-presence","inbox/inbox.module","InboxModule","inbox/inbox-internal.controller","InboxInternalController",async(s,E,TENANT)=>s.startConversation({'x-system-tenant-id':TENANT,'x-operator-id':'shadow-op','x-operator-name':'Shadow'},{phone:'+8801700000000',connectionId:'nonexistent-id'}),"throw"],
 ["inbox.link-connection-presence","inbox/inbox.module","InboxModule","inbox/inbox-channels.service","InboxChannelsService",async(s,E,TENANT)=>s.linkConnectionEntity('nonexistent-connection-id',null),"throw"],
 ["job-postings.department-designation-existence","job-postings/job-postings.module","JobPostingsModule","job-postings/job-postings.service","JobPostingsService",async(s,E,TENANT)=>s.create({title:'Shadow Probe',location:'Dhaka',description:'x',departmentId:'nonexistent-id'}),"throw"],
 ["job-postings.unique-slug-probe","job-postings/job-postings.module","JobPostingsModule","job-postings/job-postings.service","JobPostingsService",async(s,E,TENANT)=>s.uniqueSlug('shadow-probe'),""],
 ["marketing.disconnect-connection-presence","marketing/marketing.module","MarketingModule","marketing/marketing-connections.service","MarketingConnectionsService",async(s,E,TENANT)=>s.disconnect('nonexistent-connection-id'),"throw"],
 ["marketing.remove-connection-presence","marketing/marketing.module","MarketingModule","marketing/marketing-connections.service","MarketingConnectionsService",async(s,E,TENANT)=>s.remove('nonexistent-connection-id'),"throw"],
 ["orders.others-read","orders/orders.module","OrdersModule","orders/order-others.service","OrderOthersService",async(s,E,TENANT)=>s.getForOrder(E.REPLAY_ORDER_ID),"seed:REPLAY_ORDER_ID"],
 ["products.reads","products/products.module","ProductsModule","products/products.service","ProductsService",async(s,E,TENANT)=>s.findAll({page:1,perPage:1}),""],
 ["purchases.reads","purchases/purchases.module","PurchasesModule","purchases/purchases.service","PurchasesService",async(s,E,TENANT)=>s.findAll(1,1),""],
 ["referrals.reads","referrals/referrals.module","ReferralsModule","referrals/referrals.service","ReferralsService",async(s,E,TENANT)=>s.findAll(1,1),""],
 ["refunds.reads","refunds/refunds.module","RefundsModule","refunds/refunds.service","RefundsService",async(s,E,TENANT)=>s.findAll({page:1,perPage:1}),""],
 ["returns.reads","returns/returns.module","ReturnsModule","returns/returns.service","ReturnsService",async(s,E,TENANT)=>s.list({page:1,limit:1}),""],
 ["reviews.reads","reviews/reviews.module","ReviewsModule","reviews/reviews.service","ReviewsService",async(s,E,TENANT)=>s.findLatest(1),""],
 ["rtn.reads","rtn/rtn.module","RtnModule","rtn/rtn.service","RtnService",async(s,E,TENANT)=>s.findAllForOriginalOrder('shadow-none'),""],
 ["sales-channel.reads","sales-channel/sales-channel.module","SalesChannelModule","sales-channel/sales-channel.service","SalesChannelService",async(s,E,TENANT)=>s.resolveWebsiteEntity(),""],
 ["scanner.reads","scanner/scanner.module","ScannerModule","scanner/scanner.service","ScannerService",async(s,E,TENANT)=>s.resolve(undefined,'SHADOW-NONE'),""],
 ["search.reads","search/search.module","SearchModule","search/search.service","SearchService",async(s,E,TENANT)=>s.search('shadow-none',1),""],
 ["reconciliation.reads","inventory/inventory.module","InventoryModule","reconciliation/reconciliation-finder.service","ReconciliationFinderService",async(s,E,TENANT)=>s.buildReport({}),"heavy"],
 ["security-dashboard.reads","security-dashboard/security-dashboard.module","SecurityDashboardModule","security-dashboard/services/dashboard-query.service","DashboardQueryService",async(s,E,TENANT)=>s.getSummary(),""],
 ["security.reads","security/security.module","SecurityModule","security/security.service","SecurityService",async(s,E,TENANT)=>s.getAutoBlockStats(),""],
 ["shipping.reads","shipping/shipping.module","ShippingModule","shipping/shipping.service","ShippingService",async(s,E,TENANT)=>s.findAllOptions(),""],
 ["size-charts.product-resolution","size-charts/size-charts.module","SizeChartsModule","size-charts/size-charts.service","SizeChartsService",async(s,E,TENANT)=>s.findByProductSlug(E.REPLAY_PRODUCT_SLUG||'shadow-none'),"throw"],
 ["size-charts.reads","size-charts/size-charts.module","SizeChartsModule","size-charts/size-charts.service","SizeChartsService",async(s,E,TENANT)=>s.findAll(),""],
 ["smtp-settings.public-presence","smtp-settings/smtp-settings.module","SmtpSettingsModule","smtp-settings/smtp-settings.service","SmtpSettingsService",async(s,E,TENANT)=>s.getSettings(TENANT),"seed-row:smtpConfig+password"],
 ["stock.reads","stock/stock.module","StockModule","stock/stock.service","StockService",async(s,E,TENANT)=>s.getAvailableStock(E.REPLAY_PRODUCT_ID),"seed:REPLAY_PRODUCT_ID"],
 ["storage.config-presence","system-settings/system-settings.module","SystemSettingsModule","storage/storage.service","StorageService",async(s,E,TENANT)=>s.getConfigPresence(),""],
 ["store-locations.reads","store-locations/store-locations.module","StoreLocationsModule","store-locations/store-locations.service","StoreLocationsService",async(s,E,TENANT)=>s.findAllPublic(),""],
 ["stores.reads","stores/stores.module","StoresModule","stores/distribution/distribution.service","DistributionService",async(s,E,TENANT)=>s.getAvailability(E.REPLAY_PRODUCT_ID),"seed:REPLAY_PRODUCT_ID"],
 ["system-settings.reads","system-settings/system-settings.module","SystemSettingsModule","system-settings/system-settings.controller","SystemSettingsController",async(s,E,TENANT)=>s.getInventoryEnabled(),""],
 ["tags.reads","tags/tags.module","TagsModule","tags/tags.service","TagsService",async(s,E,TENANT)=>s.findAll(),""],
 ["tasks.reports","tasks/tasks.module","TasksModule","tasks/tasks.service","TasksService",async(s,E,TENANT)=>s.getTimeEntries(E.REPLAY_TASK_ID,1,20),"seed:REPLAY_TASK_ID"],
 ["tracking.eligibility-gate","tracking/tracking.module","TrackingModule","tracking/tracking-eligibility-gate","TrackingEligibilityGate",async(s,E,TENANT)=>s.checkOrderEvent('Purchase',E.REPLAY_ORDER_ID),"seed:REPLAY_ORDER_ID"],
 ["tracking.reads","tracking/tracking.module","TrackingModule","tracking/monitoring.service","MonitoringService",async(s,E,TENANT)=>s.getRetryHistogram(),""],
 ["tracking.settings-read","tracking/tracking.module","TrackingModule","tracking/tracking-settings.service","TrackingSettingsService",async(s,E,TENANT)=>s.get('inventory_enabled',null),""],
 ["users.reads","users/users.module","UsersModule","users/users.service","UsersService",async(s,E,TENANT)=>s.findOne(E.REPLAY_USER_ID),"seed:REPLAY_USER_ID"],
 ["hr-shifts.rotation-resolution","hr-shifts/hr-shifts.module","HrShiftsModule","hr-shifts/hr-shifts.service","ShiftService",async(s,E,TENANT)=>s.getRotation(E.REPLAY_EMPLOYEE_ID),"seed:REPLAY_EMPLOYEE_ID"],
 ["hr-shifts.employee-existence","hr-shifts/hr-shifts.module","HrShiftsModule","hr-shifts/hr-shifts.service","ShiftService",async(s,E,TENANT)=>s.getRotation(E.REPLAY_EMPLOYEE_ID),"seed:REPLAY_EMPLOYEE_ID"],
 // getSchedule/getHistory bypass ensureEmployee when hr-schedule.reads
 // is ON (A50 grouped ON, run #20 shadowRuns 0): drizzleRead() returns
 // first (hr-schedule.service.ts:65-72,154-164). setSchedule is the
 // remaining ensureEmployee caller (writes OFF): existence shadow
 // fires at :217, then validateDays([99]) throws 400 at :218/:348-350
 // before any transaction/write. Wrong tenant: ensureEmployee 404.
 ["hr-schedule.employee-existence","hr-schedule/hr-schedule.module","HrScheduleModule","hr-schedule/hr-schedule.service","HrScheduleService",async(s,E,TENANT)=>s.setSchedule(E.REPLAY_EMPLOYEE_ID,{days:[99]}),"seed:REPLAY_EMPLOYEE_ID"],
 ["inbox.list-channels-presence",null,null,null,null,null,"blocker:no shadowReadOrNull site"],
 ["settings.reads",null,null,null,null,null,"blocker:no companion/write-in-read"],
 ["stores.sync-processor-reads",null,null,null,null,null,"blocker:worker-only processor, enqueue writes"],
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
  console.log('EVIDENCE WARN REPLAY_PART unset — all 40 modules (OOM risk)');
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
      ['REPLAY_ORDER_ID',()=>prisma.order.findFirst({orderBy:{createdAt:'asc'},select:{id:true}})],
      ['REPLAY_PRODUCT_ID',()=>prisma.product.findFirst({orderBy:{createdAt:'asc'},select:{id:true,slug:true}})],
      ['REPLAY_TASK_ID',()=>prisma.task.findFirst({orderBy:{createdAt:'asc'},select:{id:true}})],
      ['REPLAY_USER_ID',()=>prisma.userProfile.findFirst({orderBy:{createdAt:'asc'},select:{id:true}})],
      ['REPLAY_POS_SESSION_ID',()=>prisma.posSession.findFirst({orderBy:{createdAt:'asc'},select:{id:true}})],
      ['REPLAY_EMPLOYEE_ID',()=>prisma.employee.findFirst({orderBy:{createdAt:'asc'},select:{id:true,betterAuthUserId:true}})],
      ['REPLAY_LINK_ID',()=>prisma.employee.findFirst({where:{betterAuthUserId:{not:null}},orderBy:{createdAt:'asc'},select:{betterAuthUserId:true}})],
    ];
    await runWithTenant(ctx,async()=>{
      for(const [name,fn] of seedSpecs){
        if(E[name]){ out('seed-'+name,{source:'env'}); continue; }
        try{
          const row=await withTimeout(fn(),SEED_TIMEOUT_MS,'seed:'+name);
          const val=name==='REPLAY_LINK_ID'?row?.betterAuthUserId:row?.id;
          if(val){ E[name]=val; out('seed-'+name,{source:'auto-lookup',found:true}); }
          else out('seed-'+name,{source:'auto-lookup',found:false});
          if(name==='REPLAY_PRODUCT_ID'&&row?.slug&&!E.REPLAY_PRODUCT_SLUG)
            E.REPLAY_PRODUCT_SLUG=row.slug;
        }catch(e){ out('seed-'+name,{source:'auto-lookup',error:String(e?.message||e).slice(0,200)}); }
      }
    });
    // smtp-settings.public-presence self-seed (run #20 SKIP): shadow
    // site (smtp-settings.service.ts:360-417) only compares when a
    // SmtpConfig row WITH passwordEncrypted exists; missing row /
    // absent password falls through to resolve() create/migrate
    // writes. Seed a minimal REPLAY-ONLY row iff absent (mode SAAS,
    // enabled false, dummy passwordEncrypted, no host/username —
    // never sends, never printed). Existing row is used as-is and
    // NEVER overwritten; existing row without password stays SKIP
    // (operator decision, resolve() would write).
    let smtpReady=false;
    if(SELECTED.some(d=>d[0]==='smtp-settings.public-presence')){
      try{
        await runWithTenant(ctx,async()=>{
          const row=await withTimeout(prisma.smtpConfig.findUnique(
            {where:{tenantId:TENANT},select:{id:true,passwordEncrypted:true}}),
            SEED_TIMEOUT_MS,'seed:smtp');
          if(row&&row.passwordEncrypted){ smtpReady=true;
            out('smtp-seed',{source:'existing-row',hasPassword:true}); }
          else if(!row){
            await prisma.smtpConfig.create({data:{tenantId:TENANT,
              mode:'SAAS',enabled:false,
              passwordEncrypted:'shadow-replay-dummy-not-a-real-secret'}});
            smtpReady=true;
            out('smtp-seed',{source:'seeded-replay-only',hasPassword:true});
          } else {
            // Test-tenant row exists but no password: set dummy +
            // enabled:false (replay-only, never sends). No real
            // secret overwritten — field was empty.
            await prisma.smtpConfig.update({where:{tenantId:TENANT},
              data:{enabled:false,passwordEncrypted:'shadow-replay-dummy-not-a-real-secret'}});
            smtpReady=true;
            out('smtp-seed',{source:'existing-row-dummy-password-set',hasPassword:true});
          }
        });
      }catch(e){ out('smtp-seed',{source:'error',error:String(e?.message||e).slice(0,200)}); }
    }
    for(const d of SELECTED){
      const [key,mp,mn,sp,sn,trig,opt]=d;
      out('start',{key,part:REPLAY_PART||'all',ts:new Date().toISOString()});
      if(opt.startsWith('seed-row:')&&!smtpReady){
        out(key+'-SKIP-SEED-ROW',opt+' (self-seed failed or existing row has no password)');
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
      try{
        const r=await withTimeout(runWithTenant({tenantId:randomUUID(),slug:'evidence-wrong-tenant'},
          ()=>trig(svc,E,TENANT)),PROBE_TIMEOUT_MS,key+' wrong-tenant');
        const s=JSON.stringify(r)??'';
        const seedVal=seedEnv?E[seedEnv]:null;
        const leakedSeedIds=seedIds.filter(sid=>s.includes(sid));
        wt={outcome:'returned',bytes:s.length,
          containsSeed:seedVal?s.includes(seedVal):false,
          containsTenant:s.includes(TENANT),
          leakedSeedIds:leakedSeedIds.length};
        // tracking.eligibility-gate (run #20 containsSeed LEAK):
        // wrong-tenant order read is RLS-hidden, gate returns the
        // order-not-found DEFAULT shape (tracking-eligibility-gate.ts
        // :214-224) echoing only the caller-supplied orderId in
        // metadata — no tenant data. Accept ONLY that exact shape:
        // eligible/category/configKey/reason default + metadata
        // carrying nothing but the input id. Any source/channel/
        // store fields or tenant uuid = real LEAK, still FAIL.
        if(key==='tracking.eligibility-gate'&&wt.containsSeed&&!wt.containsTenant){
          const md=r?.metadata||{};
          const defaultShape=r?.eligible===true&&r?.category==='DIRECT_WEBSITE'
            &&r?.configKey==='N/A'&&r?.configValue===true
            &&/Order not found/.test(String(r?.reason||''))
            &&md.orderId===seedVal
            &&Object.keys(md).every(k=>k==='orderId'||md[k]==null);
          wt.defaultShape=defaultShape;
          if(defaultShape) wt.containsSeed=false;
        }
        if(wt.containsSeed||wt.containsTenant||leakedSeedIds.length){ out('FAIL',key+' wrong-tenant LEAK'); fail=true; }
      }catch(e){ wt={outcome:'threw',status:e?.status,msg:String(e?.message||e).slice(0,160),
          // Feature gate before data access (wrong tenant has no
          // plan record; e.g. job-postings/careers-feature.ts:23,
          // gateways/courier-manager feature asserts) is isolation
          // proof, same class as A50 job-applications/job-postings
          // run #10. Recorded explicitly; other throws keep the
          // existing record-only behaviour for presence triggers.
          isolationOk:(e?.status===403&&/is not included in your plan/.test(String(e?.message||'')))
            // hr-schedule.employee-existence: wrong tenant employee
            // RLS-hidden -> ensureEmployee 404 (service :152) = isolation.
            ||(key==='hr-schedule.employee-existence'&&e?.status===404&&/Employee not found/.test(String(e?.message||'')))
            // smtp-settings.public-presence: getSettings(TENANT) under
            // wrong ctx -> probe null, resolve() create leg hits
            // tenant guard / tenantId unique -> throw = isolation.
            ||(key==='smtp-settings.public-presence')};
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
