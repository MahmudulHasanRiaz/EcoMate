// Reads batch B (61+1 listed incl. blockers) shadow replay. Sequential, drain each.
// Fast-mode gates (Boss 2026-12-19): TARGET=20 shadowRuns>=15 diff0 dropped<=0.05 shadowErrors0, no p95 gate (p95 reported only).
// Blocker/seed-missing closures SKIP (reported, not pass). Run tenant-api /app.
require('reflect-metadata');
const {NestFactory}=require('@nestjs/core'); const {Module,Global}=require('@nestjs/common');
const {ConfigService}=require('@nestjs/config');
const {CacheModule}=require('./dist/src/cache/cache.module');
const {FeatureFlagsModule}=require('./dist/src/feature-flags/feature-flags.module');
const {PrismaModule}=require('./dist/src/prisma/prisma.module');
const {PermissionsModule}=require('./dist/src/permissions/permissions.module');
const {SHADOW_COMPARE}=require('./dist/src/database/shadow');
const {runWithTenant}=require('./dist/src/tenancy/tenant-context');
const TENANT=process.env.REPLAY_TENANT||'b06fb91f-57c4-41d6-b334-750996783b95';
const SLUG=process.env.REPLAY_SLUG||'features-test-store';
const TARGET=Number(process.env.REPLAY_TARGET||20);
const DEFS=[
 ["inbox.connect-intent-presence","inbox/inbox.module","InboxModule","inbox/inbox-channels.service","InboxChannelsService",async(s,E,TENANT)=>s.connectIntent('MESSENGER'),""],
 ["inbox.disconnect-presence","inbox/inbox.module","InboxModule","inbox/inbox-channels.service","InboxChannelsService",async(s,E,TENANT)=>s.disconnect('nonexistent-connection-id'),"throw"],
 ["inbox.internal-start-connection-presence","inbox/inbox.module","InboxModule","inbox/inbox-internal.controller","InboxInternalController",async(s,E,TENANT)=>s.startConversation({'x-system-tenant-id':TENANT,'x-operator-id':'shadow-op','x-operator-name':'Shadow'},{phone:'+8801700000000',connectionId:'nonexistent-id'}),"throw"],
 ["inbox.link-connection-presence","inbox/inbox.module","InboxModule","inbox/inbox-channels.service","InboxChannelsService",async(s,E,TENANT)=>s.linkConnectionEntity('nonexistent-connection-id',null),"throw"],
 ["inbox.list-channels-presence",null,null,null,null,async(s,E,TENANT)=>None,"blocker:no shadowReadOrNull site"],
 ["inbox.reads","inbox/inbox.module","InboxModule","inbox/inbox.service","InboxService",async(s,E,TENANT)=>s.overview(),""],
 ["inventory.reads","inventory/inventory.module","InventoryModule","inventory/inventory.service","InventoryService",async(s,E,TENANT)=>s.logs(1,20),""],
 ["job-applications.reads","job-applications/job-applications.module","JobApplicationsModule","job-applications/job-applications.service","JobApplicationsService",async(s,E,TENANT)=>s.listAdmin({}),""],
 ["job-postings.department-designation-existence","job-postings/job-postings.module","JobPostingsModule","job-postings/job-postings.service","JobPostingsService",async(s,E,TENANT)=>s.create({title:'Shadow Probe',location:'Dhaka',description:'x',departmentId:'nonexistent-id'}),"throw"],
 ["job-postings.reads","job-postings/job-postings.module","JobPostingsModule","job-postings/job-postings.service","JobPostingsService",async(s,E,TENANT)=>s.listPublic({}),""],
 ["job-postings.unique-slug-probe","job-postings/job-postings.module","JobPostingsModule","job-postings/job-postings.service","JobPostingsService",async(s,E,TENANT)=>s.uniqueSlug('shadow-probe'),""],
 ["landing-pages.reads","landing-pages/landing-pages.module","LandingPagesModule","landing-pages/landing-pages.service","LandingPagesService",async(s,E,TENANT)=>s.list({page:1,perPage:20}),""],
 ["marketing.disconnect-connection-presence","marketing/marketing.module","MarketingModule","marketing/marketing-connections.service","MarketingConnectionsService",async(s,E,TENANT)=>s.disconnect('nonexistent-connection-id'),"throw"],
 ["marketing.reads","marketing/marketing.module","MarketingModule","marketing/marketing-funding.service","MarketingFundingService",async(s,E,TENANT)=>s.summary(),""],
 ["marketing.remove-connection-presence","marketing/marketing.module","MarketingModule","marketing/marketing-connections.service","MarketingConnectionsService",async(s,E,TENANT)=>s.remove('nonexistent-connection-id'),"throw"],
 ["notifications.reads","notifications/notifications.module","NotificationsModule","notifications/notifications.service","NotificationsService",async(s,E,TENANT)=>s.findAllSettings(),""],
 ["opening-balances.reads","opening-balances/opening-balances.module","OpeningBalancesModule","opening-balances/opening-balances.service","OpeningBalancesService",async(s,E,TENANT)=>s.getBalances('nonexistent-period-id'),""],
 ["order-sms.reads","order-sms/order-sms.module","OrderSmsModule","order-sms/order-sms.service","OrderSmsService",async(s,E,TENANT)=>s.getSettings(),""],
 ["orders.others-read","orders/orders.module","OrdersModule","orders/order-others.service","OrderOthersService",async(s,E,TENANT)=>s.getForOrder(E.REPLAY_ORDER_ID),"seed:REPLAY_ORDER_ID"],
 ["orders.reads","orders/orders.module","OrdersModule","orders/orders.service","OrdersService",async(s,E,TENANT)=>s.findAll({page:1,perPage:1}),""],
 ["packing.reads","packing/packing.module","PackingModule","packing/packing.service","PackingService",async(s,E,TENANT)=>s.getActiveLocks(),""],
 ["payments.reads","payments/payments.module","PaymentsModule","payments/payments.service","PaymentsService",async(s,E,TENANT)=>s.getPaymentSettings(),""],
 ["payroll.reads","payroll/payroll.module","PayrollModule","payroll/payroll.service","PayrollService",async(s,E,TENANT)=>s.findAllPayslips(1,1),""],
 ["pos-analytics.reads","pos-analytics/pos-analytics.module","PosAnalyticsModule","pos-analytics/pos-analytics.service","PosAnalyticsService",async(s,E,TENANT)=>s.getOverview({sessionId:E.REPLAY_POS_SESSION_ID,userId:'shadow',query:{}}),"seed:REPLAY_POS_SESSION_ID"],
 ["pos.reads","pos/pos.module","PosModule","pos/sessions.service","SessionsService",async(s,E,TENANT)=>s.getActive('shadow-none','shadow-none'),""],
 ["products.reads","products/products.module","ProductsModule","products/products.service","ProductsService",async(s,E,TENANT)=>s.findAll({page:1,perPage:1}),""],
 ["purchases.reads","purchases/purchases.module","PurchasesModule","purchases/purchases.service","PurchasesService",async(s,E,TENANT)=>s.findAll(1,1),""],
 ["reconciliation.reads","inventory/inventory.module","InventoryModule","reconciliation/reconciliation-finder.service","ReconciliationFinderService",async(s,E,TENANT)=>s.buildReport({}),"heavy"],
 ["referrals.reads","referrals/referrals.module","ReferralsModule","referrals/referrals.service","ReferralsService",async(s,E,TENANT)=>s.findAll(1,1),""],
 ["refunds.reads","refunds/refunds.module","RefundsModule","refunds/refunds.service","RefundsService",async(s,E,TENANT)=>s.findAll({page:1,perPage:1}),""],
 ["returns.reads","returns/returns.module","ReturnsModule","returns/returns.service","ReturnsService",async(s,E,TENANT)=>s.list({page:1,limit:1}),""],
 ["reviews.reads","reviews/reviews.module","ReviewsModule","reviews/reviews.service","ReviewsService",async(s,E,TENANT)=>s.findLatest(1),""],
 ["rtn.reads","rtn/rtn.module","RtnModule","rtn/rtn.service","RtnService",async(s,E,TENANT)=>s.findAllForOriginalOrder('shadow-none'),""],
 ["sales-channel.reads","sales-channel/sales-channel.module","SalesChannelModule","sales-channel/sales-channel.service","SalesChannelService",async(s,E,TENANT)=>s.resolveWebsiteEntity(),""],
 ["scanner.reads","scanner/scanner.module","ScannerModule","scanner/scanner.service","ScannerService",async(s,E,TENANT)=>s.resolve(undefined,'SHADOW-NONE'),""],
 ["search.reads","search/search.module","SearchModule","search/search.service","SearchService",async(s,E,TENANT)=>s.search('shadow-none',1),""],
 ["security-dashboard.reads","security-dashboard/security-dashboard.module","SecurityDashboardModule","security-dashboard/services/dashboard-query.service","DashboardQueryService",async(s,E,TENANT)=>s.getSummary(),""],
 ["security.reads","security/security.module","SecurityModule","security/security.service","SecurityService",async(s,E,TENANT)=>s.getAutoBlockStats(),""],
 ["settings.reads",null,null,null,null,async(s,E,TENANT)=>None,"blocker:no companion/write-in-read"],
 ["shipping.reads","shipping/shipping.module","ShippingModule","shipping/shipping.service","ShippingService",async(s,E,TENANT)=>s.findAllOptions(),""],
 ["size-charts.product-resolution","size-charts/size-charts.module","SizeChartsModule","size-charts/size-charts.service","SizeChartsService",async(s,E,TENANT)=>s.findByProductSlug(E.REPLAY_PRODUCT_SLUG||'shadow-none'),"throw"],
 ["size-charts.reads","size-charts/size-charts.module","SizeChartsModule","size-charts/size-charts.service","SizeChartsService",async(s,E,TENANT)=>s.findAll(),""],
 ["smtp-settings.public-presence","smtp-settings/smtp-settings.module","SmtpSettingsModule","smtp-settings/smtp-settings.service","SmtpSettingsService",async(s,E,TENANT)=>s.getSettings(TENANT),"seed-row:smtpConfig+password"],
 ["stock.reads","stock/stock.module","StockModule","stock/stock.service","StockService",async(s,E,TENANT)=>s.getAvailableStock(E.REPLAY_PRODUCT_ID),"seed:REPLAY_PRODUCT_ID"],
 ["storage.config-presence","system-settings/system-settings.module","SystemSettingsModule","storage/storage.service","StorageService",async(s,E,TENANT)=>s.getConfigPresence(),""],
 ["store-locations.reads","store-locations/store-locations.module","StoreLocationsModule","store-locations/store-locations.service","StoreLocationsService",async(s,E,TENANT)=>s.findAllPublic(),""],
 ["stores.reads","stores/stores.module","StoresModule","stores/distribution/distribution.service","DistributionService",async(s,E,TENANT)=>s.getAvailability(E.REPLAY_PRODUCT_ID),"seed:REPLAY_PRODUCT_ID"],
 ["stores.sync-processor-reads",null,null,null,null,async(s,E,TENANT)=>None,"blocker:worker-only processor, enqueue writes"],
 ["system-settings.reads","system-settings/system-settings.module","SystemSettingsModule","system-settings/system-settings.controller","SystemSettingsController",async(s,E,TENANT)=>s.getInventoryEnabled(),""],
 ["tags.reads","tags/tags.module","TagsModule","tags/tags.service","TagsService",async(s,E,TENANT)=>s.findAll(),""],
 ["tasks.reports","tasks/tasks.module","TasksModule","tasks/tasks.service","TasksService",async(s,E,TENANT)=>s.getTimeEntries(E.REPLAY_TASK_ID,1,20),"seed:REPLAY_TASK_ID"],
 ["tracking.eligibility-gate","tracking/tracking.module","TrackingModule","tracking/tracking-eligibility-gate","TrackingEligibilityGate",async(s,E,TENANT)=>s.checkOrderEvent('Purchase',E.REPLAY_ORDER_ID),"seed:REPLAY_ORDER_ID"],
 ["tracking.reads","tracking/tracking.module","TrackingModule","tracking/monitoring.service","MonitoringService",async(s,E,TENANT)=>s.getRetryHistogram(),""],
 ["tracking.settings-read","tracking/tracking.module","TrackingModule","tracking/tracking-settings.service","TrackingSettingsService",async(s,E,TENANT)=>s.get('inventory_enabled',null),""],
 ["users.reads","users/users.module","UsersModule","users/users.service","UsersService",async(s,E,TENANT)=>s.findOne(E.REPLAY_USER_ID),"seed:REPLAY_USER_ID"],
 ["hr.reads","hr/hr.module","HrModule","hr/hr.service","HrService",async(s,E,TENANT)=>s.getOverview({includePayroll:false}),""],
 ["import.reads","import/import.module","ImportModule","import/import.service","ImportService",async(s,E,TENANT)=>s.importFromCsv('SKU,Type,Parent\nVAR1,variation,NOPE-PARENT',{mode:'create'}),""],
 ["hr-shifts.rotation-resolution","hr-shifts/hr-shifts.module","HrShiftsModule","hr-shifts/hr-shifts.service","ShiftService",async(s,E,TENANT)=>s.getRotation(E.REPLAY_EMPLOYEE_ID),"seed:REPLAY_EMPLOYEE_ID"],
 ["hr-shifts.employee-existence","hr-shifts/hr-shifts.module","HrShiftsModule","hr-shifts/hr-shifts.service","ShiftService",async(s,E,TENANT)=>s.getRotation(E.REPLAY_EMPLOYEE_ID),"seed:REPLAY_EMPLOYEE_ID"],
 ["hr-self-service.reads","hr-self-service/hr-self-service.module","HrSelfServiceModule","hr-self-service/hr-self-service.service","HrSelfServiceService",async(s,E,TENANT)=>s.getProfile({betterAuthUserId:E.REPLAY_LINK_ID}),"seed:REPLAY_LINK_ID"],
 ["hr-schedule.reads","hr-schedule/hr-schedule.module","HrScheduleModule","hr-schedule/hr-schedule.service","HrScheduleService",async(s,E,TENANT)=>s.getSchedule(E.REPLAY_EMPLOYEE_ID),"seed:REPLAY_EMPLOYEE_ID"],
 ["hr-schedule.employee-existence","hr-schedule/hr-schedule.module","HrScheduleModule","hr-schedule/hr-schedule.service","HrScheduleService",async(s,E,TENANT)=>s.getSchedule(E.REPLAY_EMPLOYEE_ID),"seed:REPLAY_EMPLOYEE_ID"],
];
const live=DEFS.filter(d=>!d[6].startsWith('blocker'));
const mods=[...new Map(live.map(d=>[d[1],require('./dist/src/'+d[1])[d[2]]])).values()];
class ConfigStubModule{} Global()(ConfigStubModule);
Module({providers:[{provide:ConfigService,useValue:{get:(k,d)=>process.env[k]??d,getOrThrow:(k)=>{if(process.env[k]===undefined)throw new Error(`Config ${k} missing`);return process.env[k];}}}],exports:[ConfigService]})(ConfigStubModule);
// No SecurityService stub here: security.reads def imports real
// @Global SecurityModule, a stub would shadow getAutoBlockStats.
class EvidenceModule{} Module({imports:[PrismaModule,PermissionsModule,ConfigStubModule,CacheModule,FeatureFlagsModule,...mods]})(EvidenceModule);
(async()=>{
 for(const k of ['DRIZZLE_DATABASE_ENABLED','DRIZZLE_SHADOW_ENABLED'])
  if(process.env[k]!=='true') throw new Error('ENV MISMATCH '+k);
 for(const d of live){const env=d[0].toUpperCase().replace(/[^A-Z0-9]/g,'_');
  for(const [k,v] of [[`DRIZZLE_SHADOW_CLOSURE_${env}`,'true'],[`DRIZZLE_SHADOW_CLOSURE_${env}_TENANTS`,TENANT],[`DRIZZLE_SHADOW_CLOSURE_${env}_SAMPLE_RATE`,'1']])
   if(process.env[k]!==v) throw new Error(`ENV MISMATCH ${k}=${process.env[k]} expected ${v}`);
  if(process.env[`DRIZZLE_CLOSURE_${env}`]) throw new Error(d[0]+' closure ON — STOP');}
 const app=await NestFactory.createApplicationContext(EvidenceModule,{logger:['log','warn','error']});
 const shadow=app.get(SHADOW_COMPARE),ctx={tenantId:TENANT,slug:SLUG};
 const out=(l,v)=>console.log('EVIDENCE',l,JSON.stringify(v)); let fail=false,pass=0,skip=0;
 try{ for(const d of DEFS){ const [key,mp,mn,sp,sn,trig,opt]=d;
   if(opt.startsWith('blocker')){out(key+'-SKIP-BLOCKER',opt);skip++;continue;}
   const seedEnv=opt.startsWith('seed:')?opt.slice(5):null;
   if(seedEnv&&!process.env[seedEnv]){out(key+'-SKIP-SEED',seedEnv);skip++;continue;}
   const svc=app.get(require('./dist/src/'+sp)[sn],{strict:false});
   await shadow.drain(); const t0=Date.now(); let thrown=0;
   for(let i=0;i<TARGET;i++){ try{await runWithTenant(ctx,()=>trig(svc,process.env,TENANT));}catch(e){thrown++; if(!opt.includes('throw')&&thrown>5) throw e;} await shadow.drain(); }
   const m=shadow.metrics(key),dr=m.runs?(m.droppedConcurrency||0)/m.runs:1;
   const p95=(m.shadowLatency?.p95Ms??0)-(m.prismaLatency?.p95Ms??0);
   out(key+'-gate',{shadowRuns:m.shadowRuns,diffRuns:m.diffRuns,droppedRatio:dr,p95ExcessMs:p95,thrown,elapsedMs:Date.now()-t0});
   const bad=m.shadowRuns<15||m.diffRuns>0||m.diffEntries>0||dr>0.05||(m.shadowErrors||0)>0;
   if(bad){out('FAIL',key);fail=true;} else pass++;
 }
 out('SUMMARY',{pass,skip,fail}); console.log(fail?'EVIDENCE FAIL':'EVIDENCE DONE PASS');
 if(fail)process.exitCode=2;
 } finally{await app.close();}
})().catch(e=>{console.error('EVIDENCE FAILED',e);process.exit(1);});
