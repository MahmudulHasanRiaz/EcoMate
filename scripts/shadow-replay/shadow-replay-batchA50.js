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
const { CacheModule } = require('./dist/src/cache/cache.module');
const { CacheService } = require('./dist/src/cache/cache.service');
const { FeatureFlagsModule } = require('./dist/src/feature-flags/feature-flags.module');
const { PrismaModule } = require('./dist/src/prisma/prisma.module');
const { PermissionsModule } = require('./dist/src/permissions/permissions.module');
const { SecurityService } = require('./dist/src/security/security.service');
const { SHADOW_COMPARE } = require('./dist/src/database/shadow');
const { runWithTenant } = require('./dist/src/tenancy/tenant-context');
const { randomUUID } = require('crypto');
const load = (p) => require(`./dist/src/${p}`);
const TENANT = process.env.REPLAY_TENANT || 'b06fb91f-57c4-41d6-b334-750996783b95';
const SLUG = process.env.REPLAY_SLUG || 'features-test-store';
const TARGET = Number(process.env.REPLAY_TARGET || 20);
const rowsOf = (r) => (Array.isArray(r) ? r : r?.data || r?.items || []);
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
['feature-flags.reads','tenancy/tenancy.module','TenancyModule','tenancy/tenant-entitlements.service','TenantEntitlementsService',s=>s.getQuotaState(),null,null],
['feed.reads','feed/feed.module','FeedModule','feed/feed.service','FeedService',s=>s.listConfigs(),null,null],
['gateways.reads','gateways/gateway.module','GatewayModule','gateways/gateway-config.controller','GatewayConfigController',s=>s.findAllAdmin(),null,null],
['hr-attendance.reads','hr-attendance/hr-attendance.module','HrAttendanceModule','hr-attendance/hr-attendance.service','HrAttendanceService',s=>s.listAdjustments(undefined,1,20),null,null],
['hr-schedule.reads','hr-schedule/hr-schedule.module','HrScheduleModule','hr-schedule/hr-schedule.service','HrScheduleService',s=>s.getSchedule(process.env.REPLAY_EMPLOYEE_ID),null,null],
['hr-self-service.reads','hr-self-service/hr-self-service.module','HrSelfServiceModule','hr-self-service/hr-self-service.service','HrSelfServiceService',s=>s.getProfile({betterAuthUserId:process.env.REPLAY_LINK_ID}),null,null],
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
['pos-analytics.reads','pos-analytics/pos-analytics.module','PosAnalyticsModule','pos-analytics/pos-analytics.service','PosAnalyticsService',s=>s.getOverview({sessionId:'shadow-probe',userId:'shadow-probe',query:{}}),null,null],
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
class EvidenceModule {}
Module({ imports:[PrismaModule,PermissionsModule,ConfigStubModule,SecurityStubModule,CacheModule,FeatureFlagsModule,...CLOSURES.map(c=>c.mod)] })(EvidenceModule);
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
  const app=await NestFactory.createApplicationContext(EvidenceModule,{logger:['warn','error']});
  const shadow=app.get(SHADOW_COMPARE,{strict:false}), cache=app.get(CacheService,{strict:false}), ctx={tenantId:TENANT,slug:SLUG};
  const out=(l,v)=>console.log('EVIDENCE',l,JSON.stringify(v)); let fail=false;
  const mem=(l)=>{const m=process.memoryUsage();
    out(l,{rssMB:Math.round(m.rss/1048576),heapUsedMB:Math.round(m.heapUsed/1048576)});};
  mem('part-memory-after-context');
  const STATIC_LIST=new Set(['delivery-areas.reads']); // static districts, not tenant data
  const CACHE_BUST={'categories.reads':['categories:all'],
    'delivery-areas.reads':['delivery_areas:district_charges']};
  try{
    for(const c of CLOSURES){
      const svc=app.get(c.svc,{strict:false}); let id;
      let thrown=0, firstErr=null;
      const noteErr=(e)=>{thrown++; if(!firstErr) firstErr={status:e?.status,msg:String(e?.message||e).slice(0,200)};};
      const bust=async()=>{ for(const k of CACHE_BUST[c.key]||[]) { try{await cache.delete(k);}catch(e){} } };
      const probe=async(i)=>{
        const r = i%2&&c.one&&id ? await c.one(svc,id) : await c.list(svc,i);
        if(c.key==='import.reads'){ const sm=r?.summary||{};
          if(!(sm.errors===1 && !(sm.productsCreated||0) && !(sm.productsUpdated||0) && !(sm.variantsImported||0))){
            out('FAIL','import.reads orphan invariant broken '+JSON.stringify(sm)); fail=true; } }
        return r;
      };
      await runWithTenant(ctx,async()=>{
        await bust();
        let rows=[]; try{rows=rowsOf(await probe(0));}catch(e){noteErr(e);}
        if(!rows.length&&c.seed){await c.seed(svc);await bust();rows=rowsOf(await c.list(svc));out(c.key+'-seeded',rows.length);}
        id=rows[0]?.id; out(c.key+'-seed-count',rows.length);
      });
      await shadow.drain(); const t0=Date.now();
      for(let i=0;i<TARGET;i++){
        await runWithTenant(ctx,async()=>{ await bust(); try{await probe(i);}catch(e){noteErr(e);} });
        await shadow.drain();
        if((i+1)%5===0) out(c.key+'-paced-'+(i+1),shadow.metrics(c.key).shadowRuns);
      }
      out(c.key+'-thrown',{thrown,firstErr});
      await runWithTenant({tenantId:randomUUID(),slug:'evidence-wrong-tenant'},async()=>{
        await bust();
        let n=-1; try{n=rowsOf(await c.list(svc)).length;}catch(e){}
        out(c.key+'-wrong-tenant-list',n);
        if(!STATIC_LIST.has(c.key)&&n!==0){out('FAIL',c.key+' wrong-tenant list='+n+' LEAK/unproven');fail=true;}
        if(c.one&&id){ try{const r=await c.one(svc,id);
            const empty=r==null||(Array.isArray(r)&&!r.length);
            out(c.key+'-wrong-tenant-detail',empty?'null-ok':'LEAK-FAIL');
            if(!empty)fail=true;}
          catch(e){out(c.key+'-wrong-tenant-detail',{status:e?.status}); if(e?.status!==404)fail=true;} }
      });
      await shadow.drain(); const m=shadow.metrics(c.key);
      out(c.key+'-metrics',m); out(c.key+'-elapsed-ms',Date.now()-t0);
      const droppedRatio=m.runs?(m.droppedConcurrency||0)/m.runs:1;
      const p95Excess=(m.shadowLatency?.p95Ms??0)-(m.prismaLatency?.p95Ms??0);
      out(c.key+'-gate',{shadowRuns:m.shadowRuns,diffRuns:m.diffRuns,droppedRatio,p95ExcessMs:p95Excess});
      if(m.shadowRuns<15){out('FAIL',c.key+' shadowRuns<15');fail=true;}
      if(m.diffRuns>0||m.diffEntries>0){out('FAIL',c.key+' diff>0 DEC-25');fail=true;}
      if(droppedRatio>0.05){out('FAIL',c.key+' droppedRatio>0.05');fail=true;}
      if((m.shadowErrors||0)>0){out('FAIL',c.key+' shadowErrors>0');fail=true;}
      out(c.key+'-kill-switch',shadow.killSwitchState?shadow.killSwitchState():null);
      mem(c.key+'-memory'); global.gc?.();
    }
    console.log((fail?'EVIDENCE FAIL':'EVIDENCE DONE PASS')+` part=${REPLAY_PART||'all'}/${PART_COUNT} closures=${CLOSURES.length}`);
    if(fail) process.exitCode=2;
  } finally { await app.close(); }
})().catch(e=>{console.error('EVIDENCE FAILED',e);process.exit(1);});
