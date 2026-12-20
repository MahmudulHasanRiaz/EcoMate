// Generalized paced shadow replay (batch A 50 reads).
// Sequential per closure, drain after every read (global shadow cap).
// Seed-if-empty via Prisma services (closures OFF); list-only closures
// allow empty. Fast-mode gates (Boss 2026-12-19): TARGET=20 shadowRuns>=15 diff0 dropped<=0.05, no p95 gate (p95 reported only)
// shadowErrors0 wrong-tenant list0/detail404. Run tenant-api /app.
// Split: REPLAY_PART=1..5 (10 closures each) — one Nest context never
// holds all 50 modules (OOM inside live tenant-api container).
const REPLAY_PART_SIZE = Number(process.env.REPLAY_PART_SIZE || 10);
const REPLAY_PART_RAW = process.env.REPLAY_PART;
const REPLAY_PART = REPLAY_PART_RAW === undefined ? 0 : Number(REPLAY_PART_RAW);
if (!Number.isInteger(REPLAY_PART_SIZE) || REPLAY_PART_SIZE < 1)
  throw new Error(`REPLAY_PART_SIZE=${process.env.REPLAY_PART_SIZE} invalid — STOP`);
if (REPLAY_PART_RAW !== undefined && (!Number.isInteger(REPLAY_PART) || REPLAY_PART < 1))
  throw new Error(`REPLAY_PART=${REPLAY_PART_RAW} invalid (want 1..5) — STOP`);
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
const { PermissionsModule } = require('./dist/src/permissions/permissions.module');
const { SecurityService } = require('./dist/src/security/security.service');
const { MediaQueueService } = require('./dist/src/media/media-queue/media-queue.service');
// Real StockModule (not a stub), same as batch B/C: combos
// (StockRouterService), dispatch + courier-manager (stock deduct/
// cancel services) inject StockModule providers non-optionally;
// StockModule is @Global in AppModule but A50 parts 2-3 import no
// module that pulls it in (part 5 got it via orders->inventory).
// StockModule -> StoresModule BullMQ processors are gated by
// processorsEnabled(): tenant-api WORKER_MODE=api, producers only.
const { StockModule } = require('./dist/src/stock/stock.module');
const { PrismaService } = require('./dist/src/prisma/prisma.service');
const { TenantRegistryService } = require('./dist/src/tenancy/tenant-registry.service');
const { SHADOW_COMPARE } = require('./dist/src/database/shadow');
const { runWithTenant } = require('./dist/src/tenancy/tenant-context');
const { randomUUID } = require('crypto');
const load = (p) => require(`./dist/src/${p}`);
const TENANT = process.env.REPLAY_TENANT || 'b06fb91f-57c4-41d6-b334-750996783b95';
const SLUG = process.env.REPLAY_SLUG || 'features-test-store';
const TARGET = Number(process.env.REPLAY_TARGET || 20);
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
const rowsOf = (r) => (Array.isArray(r) ? r : Array.isArray(r?.data) ? r.data : Array.isArray(r?.items) ? r.items : []); // array only: object shapes (overview {data:{...}}) must not break .map/.length (run #9 pos-analytics)
// pos-analytics probe session: auto-looked-up real test-tenant POS
// session when one exists (set after context creation below),
// else the dummy id — dummy proves error-path equivalence only
// (run #7: 21 thrown 'POS session not found', diff 0). Evidence
// line 'pos-analytics-session' states which was used.
const POS_SESSION = { id: process.env.REPLAY_POS_SESSION_ID || 'shadow-probe',
  source: process.env.REPLAY_POS_SESSION_ID ? 'env' : 'dummy' };
// feature-flags.reads probe state (run #10 shadowRuns 0):
// TenantEntitlementsService.getQuotaState() reads the registry
// record via currentRecord() (tenant-entitlements.service.ts:
// 371-378 resolveById/resolveBySlug — NOT the tenant ctx, which
// carries only tenantId/slug, tenant-context.ts:5-38) and returns
// null before the shadow site (:276) when there is no record /
// quotaState, included===null, postpaid, or quota-cache hit
// (:226-255). The replay process has no registry sync, so the
// probe installs a REPLAY-ONLY synthetic registry record (below,
// restored/removed after every call) with id=TENANT so the shadow
// leg counts the test tenant's real orders, finite included,
// postpaid false, period covering now; clearQuotaCache() before
// each call forces the cache-miss shadow path every probe.
// Wrong-tenant ctx resolves no record -> null (isolation intact).
const QUOTA = { registry: null };
// hr-schedule/hr-self-service probe employee (run #10 shadowRuns
// 0): REPLAY_EMPLOYEE_ID/REPLAY_LINK_ID were unset, so both probes
// 404'd in ensureEmployee/resolveEmployee before their shadow
// sites. Auto-looked-up (or seeded) after context creation below;
// env vars override per field.
const EMP = { id: process.env.REPLAY_EMPLOYEE_ID || null,
  linkId: process.env.REPLAY_LINK_ID || null,
  source: (process.env.REPLAY_EMPLOYEE_ID||process.env.REPLAY_LINK_ID)?'env':'pending' };
const DEFS=[
['accounting.reads','accounting/accounting.module','AccountingModule','accounting/accounting.service','AccountingService',s=>s.findAllEntries(1,1),(s,id)=>s.getEntry(id),null],
['addresses.reads','addresses/addresses.module','AddressesModule','addresses/addresses.service','AddressesService',s=>s.findAll('shadow-seed-user'),null,null],
['analytics.reads','analytics/analytics.module','AnalyticsModule','analytics/analytics.service','AnalyticsService',(s,i)=>s.getSalesKpi('2020-01-01','2020-01-'+String(2+(i||0)).padStart(2,'0')),null,null],
['backup.reads','backup/backup.module','BackupModule','backup/backup.service','BackupService',s=>s.listBackups({page:1,limit:1}),(s,id)=>s.getBackup(id),null],
['block-settings.reads','block-settings/block-settings.module','BlockSettingsModule','block-settings/block-settings.service','BlockSettingsService',s=>s.getSettings(),null,null],
['brands.reads','brands/brands.module','BrandsModule','brands/brands.service','BrandsService',s=>s.findAll(),(s,id)=>s.findOne(id),s=>s.create({name:'Shadow Seed Brand',slug:'shadow-seed-brand'})],
['business-analytics.reads','business-analytics/business-analytics.module','BusinessAnalyticsModule','business-analytics/analytics-filter.service','AnalyticsFilterService',s=>s.resolveMarketingOrderIds('unattributed'),null,null],
['cache-purge.reads','cache-purge/cache-purge.module','CachePurgeModule','cache-purge/cache-purge.service','CachePurgeService',s=>s.getCacheVersion(),null,null],
['campaigns.reads','campaigns/campaigns.module','CampaignsModule','campaigns/campaigns.service','CampaignsService',s=>s.findAll(1,1),(s,id)=>s.findOne(id),s=>s.create({name:'Shadow Seed Campaign',subject:'Shadow Seed'})],
['categories.reads','categories/categories.module','CategoriesModule','categories/categories.service','CategoriesService',s=>s.findAll(),(s,id)=>s.findOne(id),s=>s.create({name:'Shadow Seed Category',slug:'shadow-seed-category'})],
['checkout-leads.reads','checkout-leads/checkout-leads.module','CheckoutLeadsModule','checkout-leads/checkout-leads.service','CheckoutLeadsService',s=>s.findAll({page:1,perPage:5}),(s,id)=>s.findOne(id),s=>s.upsert({name:'Shadow Probe'})],
['cms-pages.reads','cms-pages/cms-pages.module','CmsPagesModule','cms-pages/cms-pages.service','CmsPagesService',s=>s.findAll(),(s,id)=>s.findOne(id),s=>s.create({slug:'shadow-probe-'+Date.now(),title:'Shadow Probe',content:''})],
['cod-mismatch.reads','cod-mismatch/cod-mismatch.module','CodMismatchModule','cod-mismatch/cod-mismatch.service','CodMismatchService',s=>s.listForOrder('shadow-probe'),null,null],
['combos.reads','combos/combos.module','CombosModule','combos/combos.service','CombosService',s=>s.findAll({page:1,perPage:5}),(s,id)=>s.findOne(id),null],
['commissions.reads','commissions/commissions.module','CommissionsModule','commissions/commission-rules.service','CommissionRulesService',s=>s.list({}),null,null],
['coupons.reads','coupons/coupons.module','CouponsModule','coupons/coupons.service','CouponsService',s=>s.findAll(),(s,id)=>s.findOne(id),s=>s.create({code:'SHADOW'+Date.now(),type:'flat',value:1})],
['courier-manager.reads','courier-manager/courier-manager.module','CourierManagerModule','courier-manager/courier-manager.controller','CourierManagerController',s=>s.getDefaultNote(),null,null],
['courier-settlement.reads','courier-settlement/courier-settlement.module','CourierSettlementModule','courier-settlement/activity.service','CourierSettlementActivityService',s=>s.list('shadow-probe'),null,null],
['customer-credit.reads','customer-credit/customer-credit.module','CustomerCreditModule','customer-credit/customer-credit.service','CustomerCreditService',s=>s.balance('shadow-probe'),null,null],
['customers.reads','customers/customers.module','CustomersModule','customers/customers.service','CustomersService',s=>s.findAll({page:1,perPage:5}),(s,id)=>s.findOne(id),null],
['dashboard.reads','dashboard/dashboard.module','DashboardModule','dashboard/dashboard.service','DashboardService',s=>s.getPendingRefunds(),null,null],
['delivery-areas.reads','delivery-areas/delivery-areas.module','DeliveryAreasModule','delivery-areas/delivery-areas.controller','DeliveryAreasController',s=>s.getDistricts(),null,null],
['discounts.reads','discounts/discounts.module','DiscountsModule','discounts/discounts.service','DiscountsService',s=>s.findAll(),(s,id)=>s.findOne(id),null],
['dispatch.reads','dispatch/dispatch.module','DispatchModule','dispatch/dispatch.service','DispatchService',s=>s.findAll({}),(s,id)=>s.findOne(id),null],
['employees.reads','employees/employees.module','EmployeesModule','employees/employees.service','EmployeesService',s=>s.findAll(),(s,id)=>s.findOne(id),null],
['entitlements.reads','entitlements/entitlements.module','EntitlementsModule','entitlements/tenant-limits.service','TenantLimitsService',s=>s.getCourierAccountCounts(),null,null],
['exchange.reads','exchange/exchange.module','ExchangeModule','exchange/exchange.service','ExchangeService',s=>s.getSettlementPreview('00000000-0000-0000-0000-000000000000'),null,null],
['feature-flags.reads','tenancy/tenancy.module','TenancyModule','tenancy/tenant-entitlements.service','TenantEntitlementsService',async s=>{
  // REPLAY-ONLY synthetic quota record (see QUOTA above): shape =
  // TenantRegistryRecord (tenant-registry.service.ts:25-82);
  // features left undefined so canUse behaviour is unchanged.
  const prior=QUOTA.registry?.resolveBySlug(SLUG);
  QUOTA.registry?.upsert({id:TENANT,slug:SLUG,status:'TRIAL',hosts:[],
    quotaState:{included:1000000,
      periodStart:new Date(Date.now()-30*864e5).toISOString(),
      periodEnd:new Date(Date.now()+30*864e5).toISOString(),
      posGraceOrders:0,postpaid:false}});
  s.clearQuotaCache();
  try{ return await s.getQuotaState(); }
  finally{ if(prior) QUOTA.registry?.upsert(prior); else QUOTA.registry?.remove(SLUG);
    s.clearQuotaCache(); }
},null,null],
['feed.reads','feed/feed.module','FeedModule','feed/feed.service','FeedService',s=>s.listConfigs(),null,null],
['gateways.reads','gateways/gateway.module','GatewayModule','gateways/gateway-config.controller','GatewayConfigController',s=>s.findAllAdmin(),null,null],
['hr-attendance.reads','hr-attendance/hr-attendance.module','HrAttendanceModule','hr-attendance/hr-attendance.service','HrAttendanceService',s=>s.listAdjustments(undefined,1,20),null,null],
['hr-schedule.reads','hr-schedule/hr-schedule.module','HrScheduleModule','hr-schedule/hr-schedule.service','HrScheduleService',s=>s.getSchedule(EMP.id),null,null],
['hr-self-service.reads','hr-self-service/hr-self-service.module','HrSelfServiceModule','hr-self-service/hr-self-service.service','HrSelfServiceService',s=>s.getProfile({betterAuthUserId:EMP.linkId}),null,null],
['hr.reads','hr/hr.module','HrModule','hr/hr.service','HrService',s=>s.getOverview({includePayroll:false}),null,null],
['import.reads','import/import.module','ImportModule','import/import.service','ImportService',s=>s.importFromCsv('SKU,Type,Parent\nSOAK-ORPHAN,variation,SOAK-MISSING-PARENT\n'),null,null],
['inbox.reads','inbox/inbox.module','InboxModule','inbox/inbox.service','InboxService',s=>s.overview(),null,null],
['inventory.reads','inventory/inventory.module','InventoryModule','inventory/inventory.service','InventoryService',s=>s.logs(1,20),null,null],
['job-applications.reads','job-applications/job-applications.module','JobApplicationsModule','job-applications/job-applications.service','JobApplicationsService',s=>s.listAdmin({page:'1',perPage:'20'}),(s,id)=>s.findAdmin(id),null],
['job-postings.reads','job-postings/job-postings.module','JobPostingsModule','job-postings/job-postings.service','JobPostingsService',s=>s.listAdmin({page:'1',perPage:'20'}),(s,id)=>s.findAdmin(id),s=>s.create({title:'Shadow Job Posting',location:'Dhaka',description:'shadow',status:'PUBLISHED'})],
['landing-pages.reads','landing-pages/landing-pages.module','LandingPagesModule','landing-pages/landing-pages.service','LandingPagesService',s=>s.list({page:1,perPage:20}),(s,id)=>s.findById(id),s=>s.create({title:'Shadow Landing Page',slug:'shadow-landing-page'})],
['marketing.reads','marketing/marketing.module','MarketingModule','marketing/marketing-funding.service','MarketingFundingService',s=>s.summary(),null,null],
['notifications.reads','notifications/notifications.module','NotificationsModule','notifications/notifications.service','NotificationsService',s=>s.findAllSettings(),null,null],
['opening-balances.reads','opening-balances/opening-balances.module','OpeningBalancesModule','opening-balances/opening-balances.service','OpeningBalancesService',s=>s.getBalances('shadow-probe'),null,null],
['order-sms.reads','order-sms/order-sms.module','OrderSmsModule','order-sms/order-sms.service','OrderSmsService',s=>s.getSettings(),null,null],
['orders.reads','orders/orders.module','OrdersModule','orders/orders.service','OrdersService',s=>s.findAll({page:1,perPage:5}),null,null],
['packing.reads','packing/packing.module','PackingModule','packing/packing.service','PackingService',s=>s.getActiveLocks(),null,null],
['payments.reads','payments/payments.module','PaymentsModule','payments/payments.service','PaymentsService',s=>s.findAll({page:1,perPage:5}),null,null],
['payroll.reads','payroll/payroll.module','PayrollModule','payroll/payroll.service','PayrollService',s=>s.findAllPayslips(1,5),(s,id)=>s.findPayslip(id),null],
['pos-analytics.reads','pos-analytics/pos-analytics.module','PosAnalyticsModule','pos-analytics/pos-analytics.service','PosAnalyticsService',s=>s.getOverview({sessionId:POS_SESSION.id,userId:'shadow-probe',query:{}}),null,null],
['pos.reads','pos/pos.module','PosModule','pos/sessions.service','SessionsService',s=>s.getActive('shadow-probe','shadow-probe'),null,null],
];
const PART_COUNT = Math.ceil(DEFS.length / REPLAY_PART_SIZE);
if (REPLAY_PART > PART_COUNT)
  throw new Error(`REPLAY_PART=${REPLAY_PART} out of range 1..${PART_COUNT} — STOP`);
const SELECTED_DEFS = REPLAY_PART === 0 ? DEFS
  : DEFS.slice((REPLAY_PART-1)*REPLAY_PART_SIZE, REPLAY_PART*REPLAY_PART_SIZE);
const CLOSURES = SELECTED_DEFS.map(([key,mp,mn,sp,sn,list,one,seed])=>({
  key, env:key.toUpperCase().replace(/[^A-Z0-9]/g,'_'),
  mod:load(mp)[mn], svc:load(sp)[sn], list, one, seed }));
console.log('EVIDENCE part', JSON.stringify({part:REPLAY_PART||'all',of:PART_COUNT,
  closures:CLOSURES.map(c=>c.key)}));
if (REPLAY_PART === 0)
  console.log('EVIDENCE WARN REPLAY_PART unset — all 50 modules (OOM risk)');
class ConfigStubModule {}
Global()(ConfigStubModule);
Module({providers:[{provide:ConfigService,useValue:{get:(k,d)=>process.env[k]??d,getOrThrow:(k)=>{if(process.env[k]===undefined)throw new Error(`Config ${k} missing`);return process.env[k];}}}],exports:[ConfigService]})(ConfigStubModule);
// SecurityModule is @Global in AppModule; A50 imports no SecurityModule
// but OrdersService requires SecurityService. Stub: reads never record
// orders/logins, no Redis/interval side effects (real service has both).
class SecurityStubModule {}
Global()(SecurityStubModule);
Module({providers:[{provide:SecurityService,useValue:{
  recordOrder:async()=>{}, recordFailedLogin:async()=>{},
  getBlockInfo:async()=>({blocked:false}),
  getAutoBlockStats:async()=>{throw new Error('SecurityService stub: getAutoBlockStats not available in A50 replay');},
}}],exports:[SecurityService]})(SecurityStubModule);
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
Module({ imports:[bullRootModule,PrismaModule,PermissionsModule,ConfigStubModule,SecurityStubModule,MediaQueueStubModule,StockModule,CacheModule,FeatureFlagsModule,...CLOSURES.map(c=>c.mod)] })(EvidenceModule);
(async()=>{
  for(const k of ['DRIZZLE_DATABASE_ENABLED','DRIZZLE_SHADOW_ENABLED'])
    if(process.env[k]!=='true') throw new Error(`ENV MISMATCH ${k} — STOP`);
  if(process.env.DRIZZLE_SHADOW_KILL_SWITCH) throw new Error('SHADOW KILL SWITCH set — STOP');
  const flippedList=(process.env.DRIZZLE_CLOSURES||'').split(',').map(x=>x.trim());
  for(const c of CLOSURES){
    const need={[`DRIZZLE_SHADOW_CLOSURE_${c.env}`]:'true',
      [`DRIZZLE_SHADOW_CLOSURE_${c.env}_TENANTS`]:TENANT,
      [`DRIZZLE_SHADOW_CLOSURE_${c.env}_SAMPLE_RATE`]:'1'};
    for(const [k,v] of Object.entries(need))
      if(process.env[k]!==v) throw new Error(`ENV MISMATCH ${k}=${process.env[k]} expected ${v} — STOP`);
    if(process.env[`DRIZZLE_CLOSURE_${c.env}`]||process.env[`DRIZZLE_CLOSURE_${c.env}_TENANTS`]||flippedList.includes(c.key))
      throw new Error(`${c.key} closure ON — STOP`);
  }
  let app;
  try{ app=await withTimeout(
    NestFactory.createApplicationContext(EvidenceModule,{logger:['warn','error']}),
    CONTEXT_TIMEOUT_MS,'context-creation'); }
  catch(e){ if(isTimeout(e)){ console.error('EVIDENCE FAILED context-timeout',e.message);
      process.exit(1); } throw e; }
  const shadow=app.get(SHADOW_COMPARE,{strict:false}), cache=app.get(CacheService,{strict:false}), ctx={tenantId:TENANT,slug:SLUG};
  const out=(l,v)=>console.log('EVIDENCE',l,JSON.stringify(v)); let fail=false, fatal=false;
  const mem=(l)=>{const m=process.memoryUsage();
    out(l,{rssMB:Math.round(m.rss/1048576),heapUsedMB:Math.round(m.heapUsed/1048576)});};
  mem('part-memory-after-context');
  let drainBroken=false;
  const drain=async(key)=>{ if(drainBroken) return;
    try{ await withTimeout(shadow.drain(),DRAIN_TIMEOUT_MS,key+' shadow-drain'); }
    catch(e){ drainBroken=true; out('FAIL',key+' '+String(e?.message||e)); fail=true; } };
  if(CLOSURES.some(c=>c.key==='pos-analytics.reads')&&POS_SESSION.source==='dummy'){
    // Prefer a real open POS session (pos-analytics.service.ts:
    // 199-213: not-found / not-open / non-showroom all throw after
    // the shadow site, so any real session still gates; open +
    // showroom additionally exercises the aggregate path).
    try{
      const prisma=app.get(PrismaService,{strict:false});
      const row=await withTimeout(runWithTenant(ctx,async()=>
        await prisma.posSession.findFirst({where:{status:'open'},orderBy:{createdAt:'asc'},select:{id:true,status:true}}) ||
        await prisma.posSession.findFirst({orderBy:{createdAt:'asc'},select:{id:true,status:true}})),SEED_TIMEOUT_MS,'seed:pos-analytics-session');
      if(row?.id){ POS_SESSION.id=row.id; POS_SESSION.source='auto-lookup'; POS_SESSION.status=row.status; }
    }catch(e){ out('pos-analytics-session-lookup-error',String(e?.message||e).slice(0,200)); }
    out('pos-analytics-session',{source:POS_SESSION.source,status:POS_SESSION.status||null,
      proves:POS_SESSION.source==='dummy'?'error-path equivalence only':'real session resolve (+aggregates if open/showroom)'});
  }
  if(CLOSURES.some(c=>c.key==='feature-flags.reads')){
    try{ QUOTA.registry=app.get(TenantRegistryService,{strict:false}); }
    catch(e){ out('feature-flags-registry-lookup-error',String(e?.message||e).slice(0,200)); }
    out('feature-flags-quota-seed',{registry:!!QUOTA.registry,
      syntheticRecordId:TENANT,included:1000000,postpaid:false,
      note:'replay-only record, restored/removed after each probe; order count is real test-tenant data'});
  }
  if(CLOSURES.some(c=>['hr-schedule.reads','hr-self-service.reads'].includes(c.key))){
    // Auto-lookup first test-tenant employee (id + betterAuthUserId)
    // via the PrismaService tenant proxy, same pattern as batch B
    // seed lookup; env override wins per field. No employee row ->
    // seed one minimal REPLAY-ONLY employee (required fields per
    // schema Employee: betterAuthUserId, employeeId, joiningDate;
    // tenantId explicit). Wrong-tenant probes keep the real ids,
    // so ensureEmployee/resolveEmployee must still 404 there.
    try{
      const prisma=app.get(PrismaService,{strict:false});
      await withTimeout(runWithTenant(ctx,async()=>{
        let row=EMP.id
          ? await prisma.employee.findFirst({where:{id:EMP.id},select:{id:true,betterAuthUserId:true}})
          : await prisma.employee.findFirst({orderBy:{createdAt:'asc'},select:{id:true,betterAuthUserId:true}});
        if(!row&&!EMP.id){
          // Live DB still has Employee_betterAuthUserId_fkey (schema
          // says dropped — drift, run #11 P2003). Seed must reference
          // a real central user id: reuse first UserProfile link in
          // the test tenant, else create a replay-only profile.
          let prof=await prisma.userProfile.findFirst({where:{betterAuthUserId:{not:null}},orderBy:{createdAt:'asc'},select:{betterAuthUserId:true}});
          if(!prof){
            const link='shadow-replay-'+randomUUID();
            prof=await prisma.userProfile.create({data:{tenantId:TENANT,firstName:'Shadow',lastName:'Replay',username:'shadow-replay-'+Date.now().toString(36),email:'shadow-replay-'+Date.now().toString(36)+'@example.invalid',phoneNumber:'+8801000000000',betterAuthUserId:link},select:{betterAuthUserId:true}});
          }
          // Staging tenant DB still carries the FK to legacy
          // better_auth_users (migration 20261207160000 drops it —
          // not applied there, drift). Insert the legacy row first
          // if the table exists; ignore failure if it was dropped.
          try{
            const cols=await prisma.$queryRawUnsafe(
              "SELECT column_name FROM information_schema.columns WHERE table_name='better_auth_users'");
            const names=cols.map(c=>c.column_name);
            out('employee-legacy-user-columns',names);
            const vals={id:prof.betterAuthUserId,name:'Shadow Replay',email:'shadow-replay@example.invalid'};
            const use=Object.keys(vals).filter(k=>names.includes(k));
            const extra=names.includes('updatedAt')?',"updatedAt"':'';
            const extraVal=names.includes('updatedAt')?',NOW()':'';
            await prisma.$executeRawUnsafe(
              'INSERT INTO "better_auth_users" ('+use.map(k=>'"'+k+'"').join(',')+extra+') VALUES ('+use.map((k,i)=>'$'+(i+1)).join(',')+extraVal+') ON CONFLICT ("id") DO NOTHING',
              ...use.map(k=>vals[k]));
          }catch(e){ out('employee-legacy-user-insert',String(e?.message||e).slice(0,200)); }
          row=await prisma.employee.create({data:{tenantId:TENANT,
            betterAuthUserId:prof.betterAuthUserId,
            employeeId:'SHADOW-REPLAY-'+Date.now().toString(36).toUpperCase(),
            joiningDate:new Date()},
            select:{id:true,betterAuthUserId:true}});
          EMP.source='seeded';
        } else if(row&&EMP.source==='pending') EMP.source='auto-lookup';
        if(row){ EMP.id=EMP.id||row.id; EMP.linkId=EMP.linkId||row.betterAuthUserId; }
      }),SEED_TIMEOUT_MS,'seed:employee');
    }catch(e){ out('employee-lookup-error',String(e?.message||e).slice(0,200)); }
    out('employee-seed',{source:EMP.source,found:!!EMP.id,linked:!!EMP.linkId});
  }
  // Wrong-tenant probe is content-aware (DEC-25): FAIL if the seed
  // tenant uuid or any seed row id appears in the wrong-tenant
  // result, or (no override) rowsOf(wrong).length>0, or the call
  // throws anything an override does not explicitly accept.
  // Overrides exist ONLY where mirror code proves the list returns
  // assembled defaults/static/object shapes for any tenant; each
  // carries a content check, never a blanket count exemption.
  const WT_OVERRIDES={
    // order-sms.service.ts:266-276 getSettings always assembles
    // exactly 2 views (order_confirmed/order_status), default
    // template when no row; view shape :84-91. Pass iff every
    // wrong view is a default template or differs from the seed
    // tenant's customized template for that event type.
    'order-sms.reads':{check:(seed,wrong)=>Array.isArray(wrong)&&wrong.length===2&&
      wrong.every(v=>v.isDefaultTemplate===true||
        !(Array.isArray(seed)&&seed.some(sv=>sv.eventType===v.eventType&&
          sv.isDefaultTemplate!==true&&sv.template===v.template)))},
    // delivery-areas.controller.ts:74-83 static BD_DISTRICTS;
    // charge is the only tenant data. Wrong tenant has no charge
    // rows, so every charge must be null.
    'delivery-areas.reads':{check:(seed,wrong)=>Array.isArray(wrong)&&
      wrong.every(d=>d.charge===null||d.charge===undefined)},
    // pos-analytics.service.ts:199-201 session resolve throws
    // 400 'POS session not found' when the session is not visible
    // to the tenant — that throw IS the isolation proof. If it
    // ever returns, aggregates must be all-zero.
    'pos-analytics.reads':{
      throwOk:(e)=>e?.status===400&&/POS session not found/.test(String(e?.message||'')),
      check:(seed,wrong)=>wrong?.data?.totalOrders===0&&Number(wrong?.data?.netSales||0)===0},
    // exchange.service.ts:178-185,256 getSettlementPreview throws
    // 404 'Order not found' for a non-visible order (probe id is
    // the zero uuid in both tenants).
    'exchange.reads':{throwOk:(e)=>e?.status===404&&/Order not found/.test(String(e?.message||''))},
    // hr-schedule.service.ts:112-152 ensureEmployee throws 404
    // 'Employee not found' when the employee is not visible.
    'hr-schedule.reads':{throwOk:(e)=>e?.status===404&&/Employee not found/.test(String(e?.message||''))},
    // hr-self-service.service.ts:114-132 resolveEmployee throws
    // 404 'No employee record is linked to this account'.
    'hr-self-service.reads':{throwOk:(e)=>e?.status===404&&/No employee record is linked/.test(String(e?.message||''))},
    // block-settings.service.ts:184-274 getSettings returns
    // DEFAULT_SETTINGS deep-merged under the tenant row (creates
    // defaults when missing): object shape, rowsOf=0. Content
    // check: wrong result must differ from seed, or seed must
    // contain no id/uuid-like tenant-identifying strings (seed ==
    // defaults, so identical output carries no tenant content).
    'block-settings.reads':{check:(seed,wrong)=>!!wrong&&typeof wrong==='object'&&
      (JSON.stringify(wrong)!==JSON.stringify(seed)||
        !/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(JSON.stringify(seed)??''))},
    // courier-manager.controller.ts:295-310 {note} from system
    // setting; wrong tenant has no row, note must be ''.
    'courier-manager.reads':{check:(seed,wrong)=>wrong?.note===''||wrong?.note==null},
    // cache-purge.service.ts:171-195 {version}; wrong tenant has
    // no purge row, version must be null.
    'cache-purge.reads':{check:(seed,wrong)=>wrong?.version===null||wrong?.version===undefined},
    // tenant-entitlements.service.ts:226-230 getQuotaState returns
    // null when the tenant has no registry record/quota state.
    'feature-flags.reads':{check:(seed,wrong)=>wrong===null},
    // tenant-limits.service.ts:522-572 counts object; wrong tenant
    // has no courier credential sets.
    'entitlements.reads':{check:(seed,wrong)=>wrong?.total===0&&wrong?.maxPerCourier===0},
    // analytics.service.ts:63-127 KPI object (cache is tenant-
    // scoped, cache.service.ts:226-228); wrong tenant aggregates
    // over zero orders must be all-zero.
    'analytics.reads':{check:(seed,wrong)=>wrong?.totalOrders===0&&
      Number(wrong?.totalRevenue||0)===0&&Number(wrong?.totalRefunds||0)===0},
    // customer-credit.service.ts:191-222 balance() is a number;
    // dummy customer in wrong tenant must sum to 0.
    'customer-credit.reads':{check:(seed,wrong)=>Number(wrong)===0},
    // hr.service.ts:55 getOverview return shape (:215-288):
    // employees{total,active,inactive,on_leave,suspended,
    // terminated,resigned}, queues{pendingLeaveRequests},
    // commissionThisMonth, attendance{date,total,present,absent,
    // onLeave,weeklyOff,late,currentlyWorking,onBreak,
    // missingCheckout,workedMinutes,breakMinutes,overtimeMinutes},
    // tasks{createdToday,completedToday,pendingTotal,
    // completionRateToday}, orderOperations{periodLabel,handled,
    // confirmed,confirmationRate,delivered,deliveryRateFromConfirmed,
    // endToEndDeliveryRate,returned,returnRate,cancelled,
    // cancellationRate}, exceptions{missingCheckout,
    // pendingLeaveRequests,overdueTasksTotal}; payroll/
    // recentPayments only when includePayroll (probe passes
    // false). Empty tenant still returns this ~770-byte structure
    // (run #10) — every numeric field must be exactly 0 (missing
    // field = NaN = fail), date/periodLabel strings allowed.
    // NOTE orderOperations has NO totalOrdersHandled field (that
    // was the run #10 override bug: undefined!==0 always failed).
    'hr.reads':{check:(seed,wrong)=>{
      if(!wrong||typeof wrong!=='object') return false;
      const e=wrong.employees||{},a=wrong.attendance||{},t=wrong.tasks||{},
        o=wrong.orderOperations||{},x=wrong.exceptions||{},q=wrong.queues||{};
      const nums=[e.total,e.active,e.inactive,e.on_leave,e.suspended,
        e.terminated,e.resigned,q.pendingLeaveRequests,
        wrong.commissionThisMonth,a.total,a.present,a.absent,a.onLeave,
        a.weeklyOff,a.late,a.currentlyWorking,a.onBreak,a.missingCheckout,
        a.workedMinutes,a.breakMinutes,a.overtimeMinutes,t.createdToday,
        t.completedToday,t.pendingTotal,t.completionRateToday,o.handled,
        o.confirmed,o.confirmationRate,o.delivered,
        o.deliveryRateFromConfirmed,o.endToEndDeliveryRate,o.returned,
        o.returnRate,o.cancelled,o.cancellationRate,x.missingCheckout,
        x.pendingLeaveRequests,x.overdueTasksTotal];
      return nums.every(v=>Number(v)===0)&&!wrong.payroll&&
        (!wrong.recentPayments||wrong.recentPayments.length===0);
    }},
    // job-postings/careers-feature.ts:23,28 + job-applications
    // service feature assert: wrong tenant has no plan record, so
    // the admin_hr feature gate throws 403 before any data access
    // (run #10 both closures) — that throw IS isolation proof.
    'job-applications.reads':{throwOk:(e)=>e?.status===403&&
      /is not included in your plan/.test(String(e?.message||''))},
    'job-postings.reads':{throwOk:(e)=>e?.status===403&&
      /is not included in your plan/.test(String(e?.message||''))},
    // inbox.service.ts:297-410 overview object; wrong tenant has
    // no conversations.
    'inbox.reads':{check:(seed,wrong)=>wrong?.total===0&&
      Array.isArray(wrong?.byConnection)&&wrong.byConnection.length===0&&
      Number(wrong?.unreadTotal||0)===0},
  };
  const CACHE_BUST={'categories.reads':['categories:all'],
    'delivery-areas.reads':['delivery_areas:district_charges']};
  try{
    for(const c of CLOSURES){
      out('start',{key:c.key,part:REPLAY_PART||'all',ts:new Date().toISOString()});
      const svc=app.get(c.svc,{strict:false}); let id, seedResult=null;
      let thrown=0, firstErr=null, timedOut=false;
      const noteErr=(e)=>{thrown++; if(!firstErr) firstErr={status:e?.status,msg:String(e?.message||e).slice(0,200)};
        if(isTimeout(e)){ timedOut=true; out('FAIL',c.key+' '+e.message); fail=true; }};
      const bust=async()=>{ for(const k of CACHE_BUST[c.key]||[]) { try{await withTimeout(cache.delete(k),PROBE_TIMEOUT_MS,c.key+' cache-bust');}catch(e){} } };
      const probe=async(i)=>{
        const r = await withTimeout(i%2&&c.one&&id ? c.one(svc,id) : c.list(svc,i),PROBE_TIMEOUT_MS,c.key+' probe');
        if(c.key==='import.reads'){ const sm=r?.summary||{};
          if(!(sm.errors===1 && !(sm.productsCreated||0) && !(sm.productsUpdated||0) && !(sm.variantsImported||0))){
            out('FAIL','import.reads orphan invariant broken '+JSON.stringify(sm)); fail=true; } }
        return r;
      };
      await runWithTenant(ctx,async()=>{
        await bust();
        let rows=[]; try{seedResult=await probe(0);rows=rowsOf(seedResult);}catch(e){noteErr(e);}
        if(!rows.length&&c.seed){ try{
          await withTimeout(c.seed(svc),PROBE_TIMEOUT_MS,c.key+' seed'); await bust();
          seedResult=await withTimeout(c.list(svc),PROBE_TIMEOUT_MS,c.key+' seed-list');
          rows=rowsOf(seedResult); out(c.key+'-seeded',rows.length);
        }catch(e){ noteErr(e); } }
        id=rows[0]?.id; out(c.key+'-seed-count',rows.length);
      });
      await drain(c.key); const t0=Date.now();
      for(let i=0;i<TARGET;i++){
        await runWithTenant(ctx,async()=>{ await bust(); try{await probe(i);}catch(e){noteErr(e);} });
        await drain(c.key);
        if(timedOut) break; // already FAIL; do not repeat a hanging probe
        if((i+1)%5===0) out(c.key+'-paced-'+(i+1),shadow.metrics(c.key).shadowRuns);
      }
      out(c.key+'-thrown',{thrown,firstErr});
      await runWithTenant({tenantId:randomUUID(),slug:'evidence-wrong-tenant'},async()=>{
        await bust();
        const ov=WT_OVERRIDES[c.key];
        const seedIds=rowsOf(seedResult).map(r=>r?.id).filter(x=>typeof x==='string'&&x.length>=8);
        let wrong, wtErr=null;
        try{wrong=await withTimeout(c.list(svc),PROBE_TIMEOUT_MS,c.key+' wrong-tenant');}catch(e){wtErr=e;}
        if(wtErr){
          const ok=!!ov?.throwOk?.(wtErr);
          out(c.key+'-wrong-tenant',{outcome:'threw',status:wtErr?.status,
            msg:String(wtErr?.message||wtErr).slice(0,160),isolationOk:ok});
          if(!ok){out('FAIL',c.key+' wrong-tenant threw unaccepted LEAK/unproven');fail=true;}
        }else{
          const wrongJson=JSON.stringify(wrong)??'';
          const n=rowsOf(wrong).length;
          const containsTenant=wrongJson.includes(TENANT);
          const leakedIds=seedIds.filter(sid=>wrongJson.includes(sid));
          out(c.key+'-wrong-tenant-list',n);
          out(c.key+'-wrong-tenant',{outcome:'returned',bytes:wrongJson.length,
            containsTenant,leakedSeedIds:leakedIds.length,override:!!ov});
          if(containsTenant||leakedIds.length){
            out('FAIL',c.key+' wrong-tenant LEAK seed content');fail=true;}
          else if(ov?.check){
            if(!ov.check(seedResult,wrong)){
              out('FAIL',c.key+' wrong-tenant override content check failed LEAK/unproven');fail=true;}
          }else if(n!==0){
            out('FAIL',c.key+' wrong-tenant list='+n+' LEAK/unproven');fail=true;}
        }
        if(c.one&&id){ try{const r=await withTimeout(c.one(svc,id),PROBE_TIMEOUT_MS,c.key+' wrong-tenant-detail');
            const empty=r==null||(Array.isArray(r)&&!r.length);
            out(c.key+'-wrong-tenant-detail',empty?'null-ok':'LEAK-FAIL');
            if(!empty)fail=true;}
          catch(e){out(c.key+'-wrong-tenant-detail',{status:e?.status,msg:String(e?.message||e).slice(0,160)});
            // 404 = not visible; an override throwOk (e.g. 403
            // feature gate, job-postings run #10) is equally
            // isolation proof for the detail read.
            if(e?.status!==404&&!ov?.throwOk?.(e))fail=true;} }
      });
      await drain(c.key); const m=shadow.metrics(c.key);
      out(c.key+'-metrics',m); out(c.key+'-elapsed-ms',Date.now()-t0);
      const droppedRatio=m.runs?(m.droppedConcurrency||0)/m.runs:1;
      const p95Excess=(m.shadowLatency?.p95Ms??0)-(m.prismaLatency?.p95Ms??0);
      out(c.key+'-gate',{shadowRuns:m.shadowRuns,diffRuns:m.diffRuns,droppedRatio,p95ExcessMs:p95Excess});
      if(m.shadowRuns<15){out('FAIL',c.key+' shadowRuns<15');fail=true;}
      if(m.diffRuns>0||m.diffEntries>0){out('FAIL',c.key+' diff>0 DEC-25');fail=true;}
      if(droppedRatio>0.05){out('FAIL',c.key+' droppedRatio>0.05');fail=true;}
      if((m.shadowErrors||0)>0){out('FAIL',c.key+' shadowErrors>0');fail=true;}
      out(c.key+'-kill-switch',shadow.killSwitchState?shadow.killSwitchState():null);
      mem(c.key+'-memory');
      // NO forced global.gc() (run #10 part 2: heapUsed 428MB of
      // the 512MB cap, forced Mark-Compact -> FATAL heap OOM, no
      // verdict line, after the last gate had passed). Forcing a
      // full GC near the heap limit is what kills the part; V8's
      // own GC reclaims transient probe garbage without the
      // compaction spike. Release retained probe results instead.
      seedResult=null;
    }
  } catch(e){ console.error('EVIDENCE FAILED',e); fail=true; fatal=true; }
  // Verdict BEFORE close; bounded close + explicit exit so open
  // handles (queues/redis/pool) can never hang the part afterwards.
  console.log((fail?'EVIDENCE FAIL':'EVIDENCE DONE PASS')+` part=${REPLAY_PART||'all'}/${PART_COUNT} closures=${CLOSURES.length}`);
  try{ await withTimeout(app.close(),CLOSE_TIMEOUT_MS,'app-close'); }
  catch(e){ out('close-timeout-or-error',String(e?.message||e).slice(0,200)); }
  process.exit(fatal?1:(fail?2:0));
})().catch(e=>{console.error('EVIDENCE FAILED',e);process.exit(1);});
