// Writes synthetic proof, Group B (24 closures, plan REMAINING-CLOSURES-PLAN.md).
// Automated 22; EXCLUDED from env (evidence in plan/report):
// - sales-channel.writes: global insert-only seed registry, no synthetic
//   row/update/delete possible (idempotence only).
// - import.ensure-statuses: canonical status creation in live tenant if
//   missing; write leg unproven, do not grouped-ON.
// Partial legs (rest pinned Prisma / excluded): business-analytics
// delete-leg only (ancient empty day, insert needs real orders),
// courier-manager cache leg only (timeline needs real dispatch),
// employees update-only (create/remove need central-auth user),
// feed updateConfig only, inbox saved-reply/mutate/reaction scoped legs,
// job-applications update only, marketing ad-account leg, stores
// distribution leg, tracking context leg (retention NEVER called).
// Guardrails: WORKER_MODE=worker (schedulers/processors off in replay
// process: marketing sync-all, tracking retention/relay), sends spied+
// blocked (EmailQueueService.send, order-sms queue.add via service
// queue prop), provider disabled/absent, synthetic inactive/draft rows,
// cleanup finally synthetic ids only, wrong-tenant mutation MUST throw
// (except documented no-op/delete-only legs), snapshot/restore for
// order-sms fixed config + employees notes + attendance settings mode.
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
 ['activity-logs.writes','activity-logs/activity-logs.module','ActivityLogsModule','activity-logs/activity-logs.service','ActivityLogsService','adminActivityLog'],
 ['attendance-devices.crud','attendance-devices/attendance-devices.module','AttendanceDevicesModule','attendance-devices/attendance-devices.service','AttendanceDevicesService','attendanceDevice','attendance-devices/attendance-settings.service','AttendanceSettingsService'],
 ['blocked-entries.crud','blocked-entries/blocked-entries.module','BlockedEntriesModule','blocked-entries/blocked-entries.service','BlockedEntriesService','blockedIp'],
 ['channel-entities.writes','channel-entities/channel-entities.module','ChannelEntitiesModule','channel-entities/channel-entities.service','ChannelEntitiesService','salesChannelEntity'],
 ['checkout-leads.lead-create','checkout-leads/checkout-leads.module','CheckoutLeadsModule','checkout-leads/checkout-leads.service','CheckoutLeadsService','checkoutLead'],
 ['employees.writes','employees/employees.module','EmployeesModule','employees/employees.service','EmployeesService','employee'],
 ['feed.writes','feed/feed.module','FeedModule','feed/feed.service','FeedService','productFeedConfig'],
 ['hr-attendance.writes','hr-attendance/hr-attendance.module','HrAttendanceModule','hr-attendance/hr-attendance.service','HrAttendanceService','attendanceDay'],
 ['hr-schedule.writes','hr-schedule/hr-schedule.module','HrScheduleModule','hr-schedule/hr-schedule.service','HrScheduleService','employee'],
 ['inbox.reaction-record','inbox/inbox.module','InboxModule','inbox/inbox-channels.service','InboxChannelsService','inboxMessageReaction'],
 ['inbox.thread-mutate','inbox/inbox.module','InboxModule','inbox/inbox.service','InboxService','inboxMessage'],
 ['inbox.writes','inbox/inbox.module','InboxModule','inbox/inbox.service','InboxService','inboxSavedReply'],
 ['job-applications.writes','job-applications/job-applications.module','JobApplicationsModule','job-applications/job-applications.service','JobApplicationsService','jobApplication'],
 ['marketing.writes','marketing/marketing.module','MarketingModule','marketing/marketing-connections.service','MarketingConnectionsService','adAccount'],
 ['notifications.writes','notifications/notifications.module','NotificationsModule','notifications/notifications.service','NotificationsService','notificationSetting'],
 ['order-sms.writes','order-sms/order-sms.module','OrderSmsModule','order-sms/order-sms.service','OrderSmsService','notificationSetting'],
 ['pos.customer-lookup-create','pos/pos.module','PosModule','pos/pos-orders.service','PosOrdersService','userProfile'],
 ['stores.writes','stores/stores.module','StoresModule','stores/distribution/distribution.service','DistributionService','productStoreAssignment'],
 ['tasks.timer','tasks/tasks.module','TasksModule','tasks/tasks.service','TasksService','task'],
 ['tracking.writes','tracking/tracking.module','TrackingModule','tracking/tracking-context.service','TrackingContextService','trackingContext','tracking/tracking-deletion.service','DeletionService'],
 ['business-analytics.writes','business-analytics/business-analytics.module','BusinessAnalyticsModule','business-analytics/rollups/rollup-refresh.service','AnalyticsDailyRollupRefreshService','analyticsDailyRollup'],
 ['courier-manager.writes','courier-manager/courier-manager.module','CourierManagerModule','courier-manager/courier-tracking.service','CourierTrackingService','courierReportCache'],
];
const PART_KEYS = {1:DEFS.slice(0,8).map(d=>d[0]),2:DEFS.slice(8,16).map(d=>d[0]),3:DEFS.slice(16).map(d=>d[0])};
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
  out('part',{part:REPLAY_PART||'all',of:3,closures:C.map(c=>c.key)});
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
  const seedInboxChain=async(c)=>{
    const conn=await inCtx(c.key+' seed-conn',()=>prisma.inboxChannelConnection.create({data:{
      tenantId:TENANT,channel:'WEBSITE',status:'DISCONNECTED',
      externalAccountId:'synthetic-'+S+'-'+randomUUID().slice(0,8)},select:{id:true}}));
    const conv=await inCtx(c.key+' seed-conv',()=>prisma.inboxConversation.create({data:{
      tenantId:TENANT,connectionId:conn.id,channel:'WEBSITE',
      externalThreadId:'synthetic-'+S+'-'+randomUUID().slice(0,8),status:'RESOLVED'},select:{id:true}}));
    const userId=randomUUID();
    const msg=await inCtx(c.key+' seed-msg',()=>prisma.inboxMessage.create({data:{
      tenantId:TENANT,conversationId:conv.id,direction:'INTERNAL_NOTE',
      body:'synthetic-v1',senderUserId:userId,status:'RECORDED'},select:{id:true}}));
    return {connId:conn.id,convId:conv.id,msgId:msg.id,userId};
  };
  const cleanupInboxChain=(c,state,chain)=>{
    state.cleanupFns.push(async()=>{
      await cleanupPrisma(c,'inboxMessage',chain.msgId);
      await cleanupPrisma(c,'inboxConversation',chain.convId);
      await cleanupPrisma(c,'inboxChannelConnection',chain.connId);
    });
  };

  const RUNNERS = {
  'activity-logs.writes': async(c,svc,state)=>{
    const eid='synth-'+S+'-'+randomUUID().slice(0,8);
    state.cleanupFns.push(async()=>{ await inCtx(c.key+' cleanup',()=>
      prisma.adminActivityLog.deleteMany({where:{entityId:eid}})); });
    await inCtx(c.key+' record',()=>svc.record({actorName:'synthetic-'+S,
      action:'synthetic.probe',category:'Synthetic',entityType:'synthetic-probe',
      entityId:eid,summary:'synthetic-'+S,metadata:{probe:S}}));
    await inCtx(c.key+' flush',()=>svc.flush());
    const row=await inCtx(c.key+' readback',()=>
      prisma.adminActivityLog.findFirst({where:{entityId:eid},select:{id:true,action:true}}));
    assert(row?.action==='synthetic.probe','activity log row missing after flush');
    state.id=row.id;
    // No update/delete service leg exists; prune NEVER called.
    await inCtx(c.key+' cleanup-delete',()=>
      prisma.adminActivityLog.deleteMany({where:{entityId:eid}}));
    assert(!(await rowExists(c.model,state.id)),'row still exists after cleanup');
    state.done=true;
  },
  'attendance-devices.crud': async(c,svc,state,svc2)=>{
    assert(svc2,'AttendanceSettingsService not resolved');
    const settingsBefore=await inCtx(c.key+' settings-before',()=>
      prisma.attendanceSettings.findFirst({where:{id:'global'},select:{id:true,mode:true}}));
    const created=await inCtx(c.key+' createDevice',()=>svc.createDevice(
      {name:'Synth Device '+S,deviceType:'synthetic',enabled:false}));
    state.id=created.id; assert(state.id,'no device id');
    const list=rowsOf(await inCtx(c.key+' listDevices',()=>svc.listDevices()));
    assert(list.some(d=>d.id===state.id),'device not in list');
    await inCtx(c.key+' updateDevice',()=>svc.updateDevice(state.id,{location:'Synth '+S}));
    // Settings leg: same-mode update only (no behaviour change).
    const mode=settingsBefore?.mode||'APP';
    await inCtx(c.key+' updateSettings-same-mode',()=>svc2.updateSettings(mode));
    const settingsAfter=await inCtx(c.key+' getSettings',()=>svc2.getSettings());
    assert((settingsAfter?.mode||mode)===mode,'attendance settings mode changed');
    if(!settingsBefore) state.cleanupFns.push(async()=>{
      await inCtx(c.key+' cleanup-settings',()=>prisma.attendanceSettings.deleteMany({where:{id:'global'}})); });
    await wrongMustThrow(c,'updateDevice',()=>svc.updateDevice(state.id,{location:'Leak'}));
    await wrongMustThrow(c,'deleteDevice',()=>svc.deleteDevice(state.id));
    assert(await rowExists(c.model,state.id),'device gone after wrong-tenant attempts');
    await inCtx(c.key+' deleteDevice',()=>svc.deleteDevice(state.id));
    assert(!(await rowExists(c.model,state.id)),'device still exists after delete');
    if(!settingsBefore) await inCtx(c.key+' cleanup-settings2',()=>
      prisma.attendanceSettings.deleteMany({where:{id:'global'}}));
    state.done=true;
  },
  'blocked-entries.crud': async(c,svc,state)=>{
    const ip='192.0.2.'+(1+(Date.now()%250));
    const created=await inCtx(c.key+' create',()=>svc.create(
      {type:'ip',value:ip,blockType:'order',reason:'synthetic-'+S,blockedBy:'synthetic-probe'}));
    state.id=created.id; assert(state.id,'no blocked id');
    const found=await inCtx(c.key+' findOrderBlockedIp',()=>svc.findOrderBlockedIp(ip));
    assert(found,'blocked ip not found');
    await inCtx(c.key+' toggleWhitelist-on',()=>svc.toggleWhitelist('ip',state.id));
    const afterWl=await inCtx(c.key+' findOrderBlockedIp-wl',()=>svc.findOrderBlockedIp(ip));
    assert(!afterWl,'whitelisted ip still order-blocked');
    await inCtx(c.key+' toggleWhitelist-off',()=>svc.toggleWhitelist('ip',state.id));
    await wrongMustThrow(c,'toggleWhitelist',()=>svc.toggleWhitelist('ip',state.id));
    await wrongMustThrow(c,'unblock',()=>svc.unblock('ip',state.id));
    assert(await rowExists(c.model,state.id),'row gone after wrong-tenant attempts');
    await inCtx(c.key+' unblock',()=>svc.unblock('ip',state.id));
    const after=await inCtx(c.key+' findOrderBlockedIp-after',()=>svc.findOrderBlockedIp(ip));
    assert(!after,'ip still blocked after unblock');
    await cleanupPrisma(c,c.model,state.id); // soft unblock; hard cleanup synthetic
    assert(!(await rowExists(c.model,state.id)),'row still exists after cleanup');
    state.done=true;
  },
  'channel-entities.writes': async(c,svc,state)=>{
    const created=await inCtx(c.key+' createEntity',()=>svc.createEntity(
      {channel:'MESSAGING',platform:'facebook',username:'synth-'+S,
       name:'Synth Entity '+S,isActive:false}));
    state.id=created.id; assert(state.id,'no entity id');
    const back=await inCtx(c.key+' readback',()=>
      prisma.salesChannelEntity.findFirst({where:{id:state.id},select:{id:true,isActive:true}}));
    assert(back?.id===state.id&&back.isActive===false,'readback mismatch/inactive unproven');
    await inCtx(c.key+' updateEntity',()=>svc.updateEntity(state.id,{note:'synthetic-'+S}));
    await wrongMustThrow(c,'updateEntity',()=>svc.updateEntity(state.id,{note:'Leak'}));
    await wrongMustThrow(c,'removeEntity',()=>svc.removeEntity(state.id));
    assert(await rowExists(c.model,state.id),'entity gone after wrong-tenant attempts');
    await inCtx(c.key+' removeEntity',()=>svc.removeEntity(state.id));
    assert(!(await rowExists(c.model,state.id)),'entity still exists after remove');
    state.done=true;
  },
  'checkout-leads.lead-create': async(c,svc,state)=>{
    const fp='synthetic-'+S+'-'+randomUUID().slice(0,8);
    const first=await inCtx(c.key+' upsert-create',()=>svc.upsert(
      {name:'Synth Lead '+S,fingerprint:fp,
       items:[{name:'synthetic-'+S,price:1,quantity:1}],payload:{synthetic:S}}));
    const lead=first?.lead||first; state.id=lead?.id; assert(state.id,'no lead id');
    const back=await inCtx(c.key+' readback',()=>
      prisma.checkoutLead.findFirst({where:{id:state.id},select:{id:true,status:true,occurrences:true}}));
    assert(back?.id===state.id,'lead readback mismatch');
    const second=await inCtx(c.key+' upsert-dedup',()=>svc.upsert(
      {name:'Synth Lead2 '+S,fingerprint:fp,
       items:[{name:'synthetic-'+S,price:1,quantity:1}],payload:{synthetic:S}}));
    const lead2=second?.lead||second;
    assert(lead2?.id===state.id,'dedup created a second lead');
    const after=await inCtx(c.key+' readback2',()=>
      prisma.checkoutLead.findFirst({where:{id:state.id},select:{occurrences:true}}));
    out(c.key+'-occurrences',{before:back.occurrences??null,after:after?.occurrences??null});
    // No service delete; wrong-tenant findOne must 404.
    await wrongMustThrow(c,'findOne',()=>svc.findOne(state.id));
    assert(await rowExists(c.model,state.id),'lead gone after wrong-tenant attempt');
    await cleanupPrisma(c,c.model,state.id);
    assert(!(await rowExists(c.model,state.id)),'lead still exists after cleanup');
    state.done=true;
  },
  'employees.writes': async(c,svc,state)=>{
    // Update-only leg on existing employee; create/remove excluded
    // (central-auth membership side effects).
    const emp=await call(c.key+' seed-lookup',()=>runWithTenant(ctx,()=>
      prisma.employee.findFirst({orderBy:{createdAt:'asc'},select:{id:true,notes:true}})),SEED_TIMEOUT_MS);
    assert(emp,'no employee in test tenant — BLOCKER');
    const originalNotes=emp.notes??null;
    const histBefore=await inCtx(c.key+' history-before',()=>
      prisma.employmentHistory.count({where:{employeeId:emp.id}}));
    state.cleanupFns.push(async()=>{ await inCtx(c.key+' restore-notes',()=>
      svc.update(emp.id,{notes:originalNotes})); });
    await inCtx(c.key+' update-notes',()=>svc.update(emp.id,{notes:'synthetic-'+S}));
    const back=await inCtx(c.key+' readback',()=>
      prisma.employee.findFirst({where:{id:emp.id},select:{notes:true}}));
    assert(back?.notes==='synthetic-'+S,'notes update not persisted');
    await wrongMustThrow(c,'update',()=>svc.update(emp.id,{notes:'Leak'}));
    await inCtx(c.key+' restore-notes2',()=>svc.update(emp.id,{notes:originalNotes}));
    const restored=await inCtx(c.key+' readback-restored',()=>
      prisma.employee.findFirst({where:{id:emp.id},select:{notes:true}}));
    assert((restored?.notes??null)===originalNotes,'notes not restored');
    const histAfter=await inCtx(c.key+' history-after',()=>
      prisma.employmentHistory.count({where:{employeeId:emp.id}}));
    assert(histAfter===histBefore,'employment history rows changed by notes update');
    state.done=true;
  },
  'feed.writes': async(c,svc,state)=>{
    const cfg=await inCtx(c.key+' seed-config',()=>prisma.productFeedConfig.create({data:{
      tenantId:TENANT,platform:'meta',secureToken:'synthetic-'+S+'-'+randomUUID(),
      isActive:false},select:{id:true}}));
    state.id=cfg.id;
    await inCtx(c.key+' updateConfig',()=>svc.updateConfig(state.id,
      {excludeOutOfStock:true,minPriceFilter:1.23,googleProductCategory:'synthetic'}));
    const list=rowsOf(await inCtx(c.key+' listConfigs',()=>svc.listConfigs()));
    const back=list.find(x=>x.id===state.id);
    assert(back&&back.isActive!==true,'config readback mismatch/active');
    await inCtx(c.key+' updateConfig2',()=>svc.updateConfig(state.id,
      {isActive:false,excludeOutOfStock:false}));
    await wrongMustThrow(c,'updateConfig',()=>svc.updateConfig(state.id,{excludeOutOfStock:true}));
    assert(await rowExists(c.model,state.id),'config gone after wrong-tenant attempt');
    await cleanupPrisma(c,c.model,state.id);
    assert(!(await rowExists(c.model,state.id)),'config still exists after cleanup');
    state.done=true;
  },
  'hr-attendance.writes': async(c,svc,state)=>{
    const empId=await seedEmployee(c);
    state.cleanupFns.push(async()=>cleanupPrisma(c,'employee',empId));
    const day=await inCtx(c.key+' createDay',()=>svc.createDay(
      {employeeId:empId,date:'2099-01-05',status:'WEEKLY_OFF',reason:'synthetic-'+S}));
    state.id=day?.id||day?.day?.id; assert(state.id,'no day id');
    await inCtx(c.key+' adjust',()=>svc.adjust(empId,
      {field:'status',correctedValue:'ABSENT',reason:'synthetic-'+S,dayId:state.id}));
    const sess=await inCtx(c.key+' seed-session',()=>prisma.attendanceSession.create({data:{
      tenantId:TENANT,dayId:state.id,checkInAt:new Date(Date.now()-300000)},select:{id:true}}));
    await inCtx(c.key+' closeSession',()=>svc.closeSession({dayId:state.id,reason:'synthetic-'+S}));
    const back=await inCtx(c.key+' readback',()=>
      prisma.attendanceDay.findUnique({where:{id:state.id},
        include:{sessions:true,adjustments:true}}));
    assert(back?.status==='ABSENT','day status not adjusted: '+back?.status);
    assert(back.sessions?.some(s=>s.id===sess.id&&s.checkOutAt),'session not closed');
    await wrongMustThrow(c,'adjust',()=>svc.adjust(empId,
      {field:'status',correctedValue:'WEEKLY_OFF',reason:'Leak',dayId:state.id}));
    await cleanupPrisma(c,'employee',empId); // cascades day/session/adjustments
    assert(!(await rowExists(c.model,state.id)),'day still exists after cleanup');
    state.done=true;
  },
  'hr-schedule.writes': async(c,svc,state)=>{
    const empId=await seedEmployee(c);
    state.cleanupFns.push(async()=>cleanupPrisma(c,'employee',empId));
    await inCtx(c.key+' setSchedule-5',()=>svc.setSchedule(empId,{days:[5],note:'synthetic-'+S}));
    const back=await inCtx(c.key+' getSchedule',()=>svc.getSchedule(empId));
    assert(JSON.stringify(back?.days||back)==='[5]','schedule days mismatch: '+JSON.stringify(back).slice(0,120));
    await inCtx(c.key+' setSchedule-6',()=>svc.setSchedule(empId,{days:[6],note:'synthetic2-'+S}));
    await wrongMustThrow(c,'setSchedule',()=>svc.setSchedule(empId,{days:[1]}));
    await inCtx(c.key+' setSchedule-clear',()=>svc.setSchedule(empId,{days:[]}));
    await cleanupPrisma(c,'employee',empId);
    assert(!(await rowExists('employee',empId)),'employee still exists after cleanup');
    state.done=true;
  },
  'inbox.reaction-record': async(c,svc,state)=>{
    const chain=await seedInboxChain(c); cleanupInboxChain(c,state,chain);
    const actorKey='synthetic-'+S;
    await inCtx(c.key+' recordReaction',()=>svc.recordReaction(
      {messageId:chain.msgId,actorType:'STAFF',actorKey,actorUserId:null,emoji:'👍'}));
    let rows=await inCtx(c.key+' readback',()=>
      prisma.inboxMessageReaction.findMany({where:{messageId:chain.msgId},select:{id:true,emoji:true}}));
    assert(rows.length===1,'reaction not recorded');
    state.id=rows[0].id;
    await inCtx(c.key+' recordReaction-update',()=>svc.recordReaction(
      {messageId:chain.msgId,actorType:'STAFF',actorKey,actorUserId:null,emoji:'❤️'}));
    rows=await inCtx(c.key+' readback2',()=>
      prisma.inboxMessageReaction.findMany({where:{messageId:chain.msgId},select:{emoji:true}}));
    assert(rows.length===1&&rows[0].emoji==='❤️','reaction upsert failed');
    // Wrong-tenant DELETE only (create there could cross-tenant insert).
    await inWrong(c.key+' wrong-tenant-delete',()=>svc.recordReaction(
      {messageId:chain.msgId,actorType:'STAFF',actorKey,actorUserId:null,emoji:''}));
    rows=await inCtx(c.key+' readback-wrong',()=>
      prisma.inboxMessageReaction.findMany({where:{messageId:chain.msgId},select:{id:true}}));
    assert(rows.length===1,'wrong-tenant delete removed reaction — LEAK');
    await inCtx(c.key+' recordReaction-delete',()=>svc.recordReaction(
      {messageId:chain.msgId,actorType:'STAFF',actorKey,actorUserId:null,emoji:''}));
    rows=await inCtx(c.key+' readback-gone',()=>
      prisma.inboxMessageReaction.findMany({where:{messageId:chain.msgId},select:{id:true}}));
    assert(rows.length===0,'reaction still exists after delete');
    await cleanupPrisma(c,'inboxMessage',chain.msgId);
    await cleanupPrisma(c,'inboxConversation',chain.convId);
    await cleanupPrisma(c,'inboxChannelConnection',chain.connId);
    state.done=true;
  },
  'inbox.thread-mutate': async(c,svc,state)=>{
    const chain=await seedInboxChain(c); cleanupInboxChain(c,state,chain);
    state.id=chain.msgId;
    await inCtx(c.key+' editMessage',()=>svc.editMessage(chain.convId,chain.msgId,
      {body:'synthetic-v2-'+S},chain.userId));
    const back=await inCtx(c.key+' readback',()=>
      prisma.inboxMessage.findUnique({where:{id:chain.msgId},select:{body:true,editedAt:true}}));
    assert(back?.body==='synthetic-v2-'+S&&back.editedAt,'edit not persisted');
    await wrongMustThrow(c,'editMessage',()=>svc.editMessage(chain.convId,chain.msgId,
      {body:'Leak'},chain.userId));
    await wrongMustThrow(c,'deleteMessage',()=>svc.deleteMessage(chain.convId,chain.msgId,chain.userId));
    assert(await rowExists(c.model,state.id),'message gone after wrong-tenant attempts');
    await inCtx(c.key+' deleteMessage',()=>svc.deleteMessage(chain.convId,chain.msgId,chain.userId));
    const after=await inCtx(c.key+' readback-deleted',()=>
      prisma.inboxMessage.findUnique({where:{id:chain.msgId},select:{body:true,deletedAt:true}}));
    assert(after?.deletedAt,'message not soft-deleted');
    await cleanupPrisma(c,'inboxMessage',chain.msgId);
    await cleanupPrisma(c,'inboxConversation',chain.convId);
    await cleanupPrisma(c,'inboxChannelConnection',chain.connId);
    state.done=true;
  },
  'inbox.writes': async(c,svc,state)=>{
    const created=await inCtx(c.key+' createSavedReply',()=>svc.createSavedReply(
      {title:'Synth Reply '+S,body:'synthetic',channel:'WEBSITE',isActive:false}));
    state.id=created.id; assert(state.id,'no saved reply id');
    const list=rowsOf(await inCtx(c.key+' listSavedReplies',()=>svc.listSavedReplies('WEBSITE')));
    assert(list.some(r=>r.id===state.id),'saved reply not in list');
    await inCtx(c.key+' updateSavedReply',()=>svc.updateSavedReply(state.id,
      {body:'synthetic-2',isActive:false}));
    await wrongMustThrow(c,'updateSavedReply',()=>svc.updateSavedReply(state.id,{body:'Leak'}));
    await wrongMustThrow(c,'deleteSavedReply',()=>svc.deleteSavedReply(state.id));
    assert(await rowExists(c.model,state.id),'reply gone after wrong-tenant attempts');
    await inCtx(c.key+' deleteSavedReply',()=>svc.deleteSavedReply(state.id));
    assert(!(await rowExists(c.model,state.id)),'reply still exists after delete');
    state.done=true;
  },
  'job-applications.writes': async(c,svc,state)=>{
    const posting=await inCtx(c.key+' seed-posting',()=>prisma.jobPosting.create({data:{
      tenantId:TENANT,slug:'synthetic-'+S+'-'+randomUUID().slice(0,8),
      title:'Synthetic',location:'Synthetic',description:'synthetic',status:'DRAFT'},select:{id:true}}));
    state.cleanupFns.push(async()=>cleanupPrisma(c,'jobPosting',posting.id));
    const appRow=await inCtx(c.key+' seed-application',()=>prisma.jobApplication.create({data:{
      tenantId:TENANT,jobPostingId:posting.id,fullName:'Synthetic Closure',
      email:'synthetic+'+S+'@example.invalid',phone:'+8801000000000',
      status:'NEW',cvUrl:null},select:{id:true}}));
    state.id=appRow.id;
    const back=await inCtx(c.key+' findAdmin',()=>svc.findAdmin(state.id));
    assert(back?.id===state.id,'application readback mismatch');
    await inCtx(c.key+' update',()=>svc.update(state.id,
      {status:'SHORTLISTED',internalNote:'synthetic-'+S}));
    const after=await inCtx(c.key+' findAdmin2',()=>svc.findAdmin(state.id));
    assert(after?.status==='SHORTLISTED','status update not persisted');
    await wrongMustThrow(c,'update',()=>svc.update(state.id,{status:'REJECTED'}));
    assert(await rowExists(c.model,state.id),'application gone after wrong-tenant attempt');
    await cleanupPrisma(c,c.model,state.id);
    await cleanupPrisma(c,'jobPosting',posting.id);
    assert(!(await rowExists(c.model,state.id)),'application still exists after cleanup');
    state.done=true;
  },
  'marketing.writes': async(c,svc,state)=>{
    // Provider/send spies: any provider adapter access = FAIL.
    let providerCalls=0;
    for(const prop of ['providerFactory','oauthApps','encryption']){
      try{ const dep=svc[prop]; if(dep&&typeof dep==='object'){
        for(const m of Object.keys(Object.getPrototypeOf(dep)||{})){
          if(typeof dep[m]==='function') dep[m]=()=>{ providerCalls++;
            throw new Error('REPLAY BLOCKED marketing '+prop+'.'+m); };
        } } }catch(e){ out(c.key+'-spy-'+prop,String(e?.message||e).slice(0,120)); }
    }
    const platform=await inCtx(c.key+' seed-platform',()=>prisma.marketingPlatform.upsert({
      where:{slug:'linkedin'},update:{},create:{slug:'linkedin',name:'LinkedIn'},select:{id:true}}));
    const conn=await inCtx(c.key+' seed-connection',()=>prisma.marketingConnection.create({data:{
      tenantId:TENANT,platformId:platform.id,accessTokenEnc:'synthetic-invalid',
      status:'disconnected'},select:{id:true}}));
    state.cleanupFns.push(async()=>{
      await inCtx(c.key+' cleanup-audit',()=>prisma.marketingAuditLog.deleteMany({where:{entityId:state.id}}));
      await cleanupPrisma(c,'marketingConnection',conn.id);
    });
    const created=await inCtx(c.key+' addAdAccount',()=>svc.addAdAccount(
      {connectionId:conn.id,providerAccountId:'synthetic-'+S+'-'+randomUUID().slice(0,8),
       name:'Synth AdAccount '+S,currency:'BDT',timezone:'Asia/Dhaka',status:'DISCONNECTED'}));
    state.id=created.id; assert(state.id,'no ad account id');
    const back=await inCtx(c.key+' readback',()=>
      prisma.adAccount.findFirst({where:{id:state.id},select:{id:true,status:true}}));
    assert(back?.id===state.id,'ad account readback mismatch');
    await inCtx(c.key+' updateAdAccount',()=>svc.updateAdAccount(state.id,
      {name:'Synth AdAccount2 '+S,status:'DISCONNECTED',isActive:false}));
    await wrongMustThrow(c,'updateAdAccount',()=>svc.updateAdAccount(state.id,{name:'Leak'}));
    await wrongMustThrow(c,'removeAdAccount',()=>svc.removeAdAccount(state.id));
    assert(await rowExists(c.model,state.id),'ad account gone after wrong-tenant attempts');
    const removed=await inCtx(c.key+' removeAdAccount',()=>svc.removeAdAccount(state.id));
    out(c.key+'-removed',{removed:removed??null,providerCalls});
    assert(providerCalls===0,'marketing provider called during synthetic proof');
    assert(!(await rowExists(c.model,state.id)),'ad account still exists after remove');
    await inCtx(c.key+' cleanup-audit2',()=>prisma.marketingAuditLog.deleteMany({where:{entityId:state.id}}));
    await cleanupPrisma(c,'marketingConnection',conn.id);
    state.done=true;
  },
  'notifications.writes': async(c,svc,state)=>{
    let sendCalls=0;
    try{ const eq=app.get(EmailQueueService,{strict:false});
      eq.send=async()=>{ sendCalls++; throw new Error('REPLAY BLOCKED emailQueue.send'); };
    }catch(e){ out(c.key+'-email-spy-FAILED',String(e?.message||e).slice(0,120)); }
    const logBefore=await inCtx(c.key+' log-before',()=>prisma.notificationLog.count());
    const created=await inCtx(c.key+' createSetting',()=>svc.createSetting(
      {channel:'sms',type:'closure_probe_'+S,enabled:false,config:{probe:1}}));
    state.id=created.id; assert(state.id,'no setting id');
    const back=await inCtx(c.key+' readback',()=>
      prisma.notificationSetting.findFirst({where:{id:state.id},select:{id:true,enabled:true}}));
    assert(back?.id===state.id&&back.enabled===false,'setting readback mismatch');
    await inCtx(c.key+' updateSetting',()=>svc.updateSetting(state.id,{enabled:false,config:{probe:2}}));
    await wrongMustThrow(c,'updateSetting',()=>svc.updateSetting(state.id,{enabled:true}));
    await wrongMustThrow(c,'removeSetting',()=>svc.removeSetting(state.id));
    assert(await rowExists(c.model,state.id),'setting gone after wrong-tenant attempts');
    await inCtx(c.key+' removeSetting',()=>svc.removeSetting(state.id));
    assert(!(await rowExists(c.model,state.id)),'setting still exists after remove');
    const logAfter=await inCtx(c.key+' log-after',()=>prisma.notificationLog.count());
    out(c.key+'-no-send',{sendCalls,logBefore,logAfter});
    assert(sendCalls===0&&logAfter===logBefore,'notification send side effect detected');
    state.done=true;
  },
  'order-sms.writes': async(c,svc,state)=>{
    // Fixed config key: snapshot + restore exactly, enabled:false
    // throughout, queue.add spied+blocked.
    let queueCalls=0;
    try{ const q=svc.queue; if(q){ const orig=q.add?.bind(q);
      q.add=async(...a)=>{ queueCalls++; throw new Error('REPLAY BLOCKED order-sms queue.add'); }; } }
    catch(e){ out(c.key+'-queue-spy-FAILED',String(e?.message||e).slice(0,120)); }
    const before=await inCtx(c.key+' snapshot',()=>
      prisma.notificationSetting.findFirst({where:{channel:'sms',type:'order_confirmed'},
        select:{id:true,enabled:true,config:true}}));
    state.cleanupFns.push(async()=>{
      if(before) await inCtx(c.key+' restore',()=>prisma.notificationSetting.update({
        where:{id:before.id},data:{enabled:before.enabled,config:before.config}}));
      else await inCtx(c.key+' cleanup-row',()=>prisma.notificationSetting.deleteMany({
        where:{channel:'sms',type:'order_confirmed'}}));
    });
    const logBefore=await inCtx(c.key+' log-before',()=>prisma.orderSmsLog.count());
    await inCtx(c.key+' updateSetting',()=>svc.updateSetting('order_confirmed',
      {enabled:false,template:'Closure probe {{order_id}} '+S}));
    const views=rowsOf(await inCtx(c.key+' getSettings',()=>svc2.getSettings()));
    out(c.key+'-views',{count:views.length});
    await inCtx(c.key+' updateSetting2',()=>svc.updateSetting('order_confirmed',
      {enabled:false,template:'Closure probe v2 {{order_id}} '+S}));
    const row=await inCtx(c.key+' readback',()=>
      prisma.notificationSetting.findFirst({where:{channel:'sms',type:'order_confirmed'},
        select:{id:true,enabled:true,config:true}}));
    assert(row&&row.enabled===false,'order-sms setting not disabled after update');
    assert(JSON.stringify(row.config||{}).includes('Closure probe v2'),'template update not persisted');
    // Restore snapshot exactly.
    if(before) await inCtx(c.key+' restore2',()=>prisma.notificationSetting.update({
      where:{id:before.id},data:{enabled:before.enabled,config:before.config}}));
    else await inCtx(c.key+' cleanup-row2',()=>prisma.notificationSetting.deleteMany({
      where:{channel:'sms',type:'order_confirmed'}}));
    const logAfter=await inCtx(c.key+' log-after',()=>prisma.orderSmsLog.count());
    out(c.key+'-no-send',{queueCalls,logBefore,logAfter,hadRow:!!before});
    assert(queueCalls===0&&logAfter===logBefore,'order-sms send side effect detected');
    state.done=true;
  },
  'pos.customer-lookup-create': async(c,svc,state)=>{
    const phone='999'+String(Date.now())+String(Math.floor(Math.random()*1000)).padStart(3,'0');
    const none=await inCtx(c.key+' find-before',()=>svc.findCustomerByPhone(phone));
    assert(!none,'synthetic phone already exists');
    const created=await inCtx(c.key+' quickCreate',()=>svc.quickCreateCustomer(phone,'Closure Probe '+S));
    state.id=created?.id||created?.profile?.id; assert(state.id,'no customer id');
    const back=await inCtx(c.key+' find-after',()=>svc.findCustomerByPhone(phone));
    assert((back?.id||back?.profile?.id)===state.id,'lookup readback mismatch');
    const again=await inCtx(c.key+' quickCreate-again',()=>svc.quickCreateCustomer(phone));
    assert((again?.id||again?.profile?.id)===state.id,'quickCreate not idempotent');
    await inCtx(c.key+' update-name',()=>prisma.userProfile.update({
      where:{id:state.id},data:{firstName:'Closure Probe2 '+S}}));
    const wrong=await inWrong(c.key+' wrong-tenant-find',()=>svc.findCustomerByPhone(phone));
    assert(!wrong,'wrong-tenant lookup found customer — LEAK');
    assert(await rowExists(c.model,state.id),'profile gone after wrong-tenant attempt');
    await cleanupPrisma(c,c.model,state.id);
    assert(!(await rowExists(c.model,state.id)),'profile still exists after cleanup');
    state.done=true;
  },
  'stores.writes': async(c,svc,state)=>{
    const product=await inCtx(c.key+' seed-product',()=>prisma.product.create({data:{
      tenantId:TENANT,name:'Synth Product '+S,slug:'synth-'+S+'-'+randomUUID().slice(0,8),
      basePrice:1,isActive:false,status:'draft'},select:{id:true}}));
    state.cleanupFns.push(async()=>cleanupPrisma(c,'product',product.id));
    const store=await inCtx(c.key+' seed-store',()=>prisma.store.create({data:{
      tenantId:TENANT,kind:'CUSTOM',name:'Synth Store '+S,status:'DISCONNECTED',
      healthState:'DISCONNECTED',autoSyncEnabled:false},select:{id:true}}));
    state.cleanupFns.push(async()=>cleanupPrisma(c,'store',store.id));
    await inCtx(c.key+' setOverride-false',()=>svc.setOverride(product.id,store.id,false));
    const row=await inCtx(c.key+' readback',()=>
      prisma.productStoreAssignment.findFirst({where:{productId:product.id,storeId:store.id},
        select:{id:true,available:true}}));
    assert(row,'assignment not created'); state.id=row.id;
    await inCtx(c.key+' setOverride-true',()=>svc.setOverride(product.id,store.id,true));
    await wrongMustThrow(c,'setOverride',()=>svc.setOverride(product.id,store.id,false));
    assert(await rowExists(c.model,state.id),'assignment gone after wrong-tenant attempt');
    const cleared=await inCtx(c.key+' setOverride-clear',()=>svc.setOverride(product.id,store.id,null));
    out(c.key+'-cleared',{cleared:cleared??null});
    assert(!(await rowExists(c.model,state.id)),'assignment still exists after clear');
    await cleanupPrisma(c,'store',store.id);
    await cleanupPrisma(c,'product',product.id);
    state.done=true;
  },
  'tasks.timer': async(c,svc,state)=>{
    const profile=await inCtx(c.key+' seed-profile',()=>prisma.userProfile.create({data:{
      tenantId:TENANT,firstName:'Synth',lastName:'Timer',username:'synth-'+S+'-'+randomUUID().slice(0,6),
      email:'synth-'+S+'@example.invalid',phoneNumber:'+8801000000000'},select:{id:true}}));
    state.cleanupFns.push(async()=>cleanupPrisma(c,'userProfile',profile.id));
    const empId=await seedEmployee(c);
    state.cleanupFns.push(async()=>cleanupPrisma(c,'employee',empId));
    const task=await inCtx(c.key+' seed-task',()=>prisma.task.create({data:{
      tenantId:TENANT,displayId:'SYNTH-'+S+'-'+randomUUID().slice(0,6),
      title:'Synth Timer '+S,status:'todo',label:'feature',priority:'low',
      createdById:profile.id},select:{id:true}}));
    state.id=task.id;
    state.cleanupFns.push(async()=>cleanupPrisma(c,'task',task.id));
    const started=await inCtx(c.key+' startTimer',()=>svc.startTimer(task.id,
      {employeeId:empId,source:'closure-probe',notes:'probe'}));
    out(c.key+'-started',{status:started?.status||null});
    await inCtx(c.key+' pauseTimer',()=>svc.pauseTimer(task.id,{employeeId:empId}));
    await inCtx(c.key+' resumeTimer',()=>svc.resumeTimer(task.id,{employeeId:empId}));
    await wrongMustThrow(c,'pauseTimer',()=>svc.pauseTimer(task.id,{employeeId:empId}));
    await inCtx(c.key+' stopTimer',()=>svc.stopTimer(task.id,{employeeId:empId,markDone:false}));
    const entries=await inCtx(c.key+' readback',()=>
      prisma.taskTimeEntry.findMany({where:{taskId:task.id},select:{id:true,status:true}}));
    out(c.key+'-entries',{count:entries.length,statuses:entries.map(e=>e.status)});
    assert(entries.length>=1&&entries.every(e=>e.status!=='active'),'timer entries not completed/paused');
    await cleanupPrisma(c,'task',task.id);
    await cleanupPrisma(c,'employee',empId);
    await cleanupPrisma(c,'userProfile',profile.id);
    assert(!(await rowExists(c.model,state.id)),'task still exists after cleanup');
    state.done=true;
  },
  'tracking.writes': async(c,svc,state,svc2)=>{
    assert(svc2,'DeletionService not resolved');
    const ctxId='closure-'+S+'-'+randomUUID().slice(0,8);
    const snapBefore=await inCtx(c.key+' snap-before',()=>prisma.trackingSnapshot.count());
    const outboxBefore=await inCtx(c.key+' outbox-before',()=>prisma.trackingOutbox.count());
    await inCtx(c.key+' upsertContext',()=>svc.upsertContext(ctxId,
      {identifiers:{probe:{id:'synthetic'}},url:'https://example.invalid/probe'},
      '127.0.0.1','closure-probe'));
    const row=await inCtx(c.key+' readback',()=>
      prisma.trackingContext.findFirst({where:{ctxId},select:{id:true,externalId:true,url:true}}));
    assert(row,'tracking context not created (upsert swallows errors)');
    state.id=row.id;
    await inCtx(c.key+' upsertContext2',()=>svc.upsertContext(ctxId,
      {url:'https://example.invalid/probe2'},'127.0.0.1','closure-probe'));
    const row2=await inCtx(c.key+' readback2',()=>
      prisma.trackingContext.findFirst({where:{ctxId},select:{url:true,externalId:true}}));
    assert((row2?.url||'').includes('probe2'),'context update not persisted');
    const wrongDel=await inWrong(c.key+' wrong-tenant-delete',()=>
      svc2.deleteByExternalId(row.externalId));
    out(c.key+'-wrong-delete',{result:wrongDel??null});
    assert(await rowExists(c.model,state.id),'context gone after wrong-tenant delete — LEAK');
    const del=await inCtx(c.key+' deleteByExternalId',()=>svc2.deleteByExternalId(row.externalId));
    out(c.key+'-deleted',{result:del??null});
    assert(!(await rowExists(c.model,state.id)),'context still exists after delete');
    const snapAfter=await inCtx(c.key+' snap-after',()=>prisma.trackingSnapshot.count());
    const outboxAfter=await inCtx(c.key+' outbox-after',()=>prisma.trackingOutbox.count());
    assert(snapAfter===snapBefore&&outboxAfter===outboxBefore,'tracking snapshot/outbox side effect');
    state.done=true;
  },
  'business-analytics.writes': async(c,svc,state)=>{
    // Delete-leg only: ancient day verified empty first. Insert leg
    // needs real order derivation — excluded, see header.
    const day='2000-01-01';
    const before=await inCtx(c.key+' count-before',()=>
      prisma.analyticsDailyRollup.count({where:{date:new Date(day+'T00:00:00.000Z')}}));
    assert(before===0,'ancient day has rollup rows — ABORT, do not refresh');
    const res=await inCtx(c.key+' refreshDay',()=>svc.refreshDay(TENANT,day,SLUG));
    out(c.key+'-refresh',{res:res??null});
    assert(res?.rowsWritten===0,'rowsWritten not 0 on empty day');
    const after=await inCtx(c.key+' count-after',()=>
      prisma.analyticsDailyRollup.count({where:{date:new Date(day+'T00:00:00.000Z')}}));
    assert(after===0,'rollup rows appeared for ancient day');
    state.done=true;
  },
  'courier-manager.writes': async(c,svc,state)=>{
    const courier='synthetic-'+S, phone='synthetic-'+S, cons='synthetic-'+S;
    state.cleanupFns.push(async()=>{ await inCtx(c.key+' cleanup',()=>
      prisma.courierReportCache.deleteMany({where:{courier,phone}})); });
    const first=await inCtx(c.key+' getDispatchTracking',()=>
      svc.getDispatchTracking(courier,phone,cons,null,{force:true}));
    out(c.key+'-first',{configured:first?.configured??null,events:first?.events?.length??null});
    const row=await inCtx(c.key+' readback',()=>
      prisma.courierReportCache.findFirst({where:{courier,phone},select:{id:true,fetchedAt:true}}));
    assert(row,'courier cache row not written'); state.id=row.id;
    await new Promise(r=>setTimeout(r,1100));
    await inCtx(c.key+' getDispatchTracking2',()=>
      svc.getDispatchTracking(courier,phone,cons,null,{force:true}));
    const row2=await inCtx(c.key+' readback2',()=>
      prisma.courierReportCache.findFirst({where:{courier,phone},select:{fetchedAt:true}}));
    assert(row2&&new Date(row2.fetchedAt)>new Date(row.fetchedAt),'cache upsert did not advance fetchedAt');
    await inCtx(c.key+' cleanup-delete',()=>
      prisma.courierReportCache.deleteMany({where:{courier,phone}}));
    assert(!(await rowExists(c.model,state.id)),'cache row still exists after cleanup');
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
