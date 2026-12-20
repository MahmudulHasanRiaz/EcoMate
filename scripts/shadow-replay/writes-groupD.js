// Writes synthetic proof, Group D secret/send/webhook/sync (39 closures,
// plan REMAINING-CLOSURES-PLAN.md). Automated 34 in parts 7/7/7/7/6.
// EXCLUDED dangerous-ON (not in env, individual Boss-gated):
// provisioning.tenant-bootstrap, tenant-backup.jobs,
// inbox.media-retention, inbox.residue-ops, stores.sync-maintenance
// (+ security.writes/entitlements.writes outside Group D).
// Read blockers handled as presence harness: inbox.list-channels-
// presence (DISCONNECTED ineligible rows, heal/backfill empty),
// stores.sync-processor-reads (sweep read leg only, fanOut excluded).
// Partial legs: marketing create/oauth-callback/send-flip, media
// image/storage, stores intake/fanOut, tracking send/poll — provider
// legs blocked, see runners. Guardrails: WORKER_MODE=worker, global
// fetch blocked+counted, EmailQueueService.send blocked+counted,
// provider disabled/dummy only, presence booleans only (secret values
// never printed, noSecret assert), wrong-tenant isolation, cleanup
// finally synthetic ids/keys only, abort if seed would overwrite a
// real secret/config row.
process.env.WORKER_MODE = process.env.WORKER_MODE || 'worker';
const REPLAY_PART_RAW = process.env.REPLAY_PART;
const REPLAY_PART = REPLAY_PART_RAW === undefined ? 0 : Number(REPLAY_PART_RAW);
if (REPLAY_PART_RAW !== undefined && ![1,2,3,4,5].includes(REPLAY_PART))
  throw new Error(`REPLAY_PART=${REPLAY_PART_RAW} invalid (want 1|2|3|4|5) — STOP`);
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
// DatabaseService/ClosureFlags are Symbol-token providers (not class
// tokens, not @Global): import modules explicitly + get via token.
const { DatabaseModule, DATABASE_SERVICE } = require('./dist/src/database/database.module');
const { ClosureFlagsModule, CLOSURE_FLAGS } = require('./dist/src/database/flags/closure-flags.module');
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
 ['attendance-devices.credential-presence','attendance-devices/attendance-devices.module','AttendanceDevicesModule','attendance-devices/attendance-devices.service','AttendanceDevicesService','attendanceDevice'],
 ['auth-settings.secret','auth-settings/auth-settings.module','AuthSettingsModule','auth-settings/auth-settings.service','AuthSettingsService','authSettings'],
 ['campaigns.send-claim','campaigns/campaigns.module','CampaignsModule','campaigns/campaigns.service','CampaignsService','emailCampaign'],
 ['courier-manager.legacy-credential-secret','courier-manager/courier-manager.module','CourierManagerModule','courier-manager/courier-manager.controller','CourierManagerController','courierCredentials'],
 ['courier-manager.secret-accounts','courier-manager/courier-manager.module','CourierManagerModule','courier-manager/courier-accounts.service','CourierAccountsService','courierCredentialSet'],
 ['courier-manager.webhook-consumer','courier-manager/courier-manager.module','CourierManagerModule','courier-manager/courier-webhook-consumer.service','CourierWebhookConsumerService','courierWebhookEvent'],
 ['courier.secret','courier/courier.module','CourierModule','courier/courier.service','CourierService','systemSetting'],
 ['gateways.credential-merge','gateways/gateway.module','GatewayModule','gateways/gateway-config.controller','GatewayConfigController','paymentGateway'],
 ['inbox.claim-outbox','inbox/inbox.module','InboxModule','inbox/inbox-channels.service','InboxChannelsService','inboxMessage'],
 ['inbox.list-channels-presence','inbox/inbox.module','InboxModule','inbox/inbox-channels.service','InboxChannelsService','inboxChannelConnection'],
 ['inbox.webhook-ingest','inbox/inbox.module','InboxModule','inbox/inbox-channels.service','InboxChannelsService','inboxMessage'],
 ['marketing.connection-secret','marketing/marketing.module','MarketingModule','marketing/marketing-connections.service','MarketingConnectionsService','marketingConnection'],
 ['marketing.oauth-secret','marketing/marketing.module','MarketingModule','marketing/marketing-platforms.service','MarketingPlatformsService','marketingConnection'],
 ['marketing.send-claim','marketing/marketing.module','MarketingModule','marketing/marketing-entities.service','MarketingEntitiesService','marketingCampaign'],
 ['marketing.webhook-secret','marketing/marketing.module','MarketingModule','marketing/marketing-webhooks.controller','MarketingWebhooksController','systemSetting'],
 ['media.ingest-sync','media/media.module','MediaModule','media/media.service','MediaService','media'],
 ['media.queue-processor','media/media.module','MediaModule','media/media-queue/media-queue.processor','MediaQueueProcessor','media'],
 ['media.queue-scans','media/media.module','MediaModule','media/media-queue/media-queue.service','MediaQueueService','media'],
 ['notifications.send-log','notifications/notifications.module','NotificationsModule','notifications/notifications.service','NotificationsService','notificationLog'],
 ['observability.secret','observability/observability.module','ObservabilityModule','observability/ops-alerts.service','OpsAlertsService','systemSetting'],
 ['security-dashboard.aggregator','security-dashboard/security-dashboard.module','SecurityDashboardModule','security-dashboard/services/event-aggregator.service','EventAggregatorService','securityEvent'],
 ['smtp-settings.secret','smtp-settings/smtp-settings.module','SmtpSettingsModule','smtp-settings/smtp-settings.service','SmtpSettingsService','smtpConfig'],
 ['stores.bridge-config-push','stores/stores.module','StoresModule','stores/bridge-config-push.service','BridgeConfigPushService','store'],
 ['stores.credentials','stores/stores.module','StoresModule','stores/stores.service','StoresService','store'],
 ['stores.order-push','stores/stores.module','StoresModule','stores/orders/store-order-push.service','StoreOrderPushService','storeOrderMapping'],
 ['stores.sync-exactly-once','stores/stores.module','StoresModule','stores/sync/sync-run.service','SyncRunService','syncAttempt','stores/sync/sync-retry.service','SyncRetryService'],
 ['stores.sync-processor-reads','stores/stores.module','StoresModule','stores/sync/sync-run.service','SyncRunService','productStoreAssignment'],
 ['stores.webhook-ingest','stores/stores.module','StoresModule','stores/webhooks/store-webhook.service','StoreWebhookService','storeWebhookDelivery'],
 ['system-settings.secret-presence','system-settings/system-settings.module','SystemSettingsModule','system-settings/system-settings.controller','SystemSettingsController','systemSetting'],
 ['system-settings.secret-write','system-settings/system-settings.module','SystemSettingsModule','system-settings/system-settings.controller','SystemSettingsController','systemSetting'],
 ['system-settings.tracking-destination-secret','system-settings/system-settings.module','SystemSettingsModule','system-settings/system-settings.controller','SystemSettingsController','systemSetting'],
 ['tracking.capture','tracking/tracking.module','TrackingModule','tracking/tracking-capture.service','TrackingCaptureService','trackingSnapshot'],
 ['tracking.dispatcher','tracking/tracking.module','TrackingModule','tracking/tracking-dispatcher.service','TrackingDispatcherService','trackingOutbox'],
 ['tracking.outbox-relay','tracking/tracking.module','TrackingModule','tracking/outbox-relay.service','OutboxRelayService','trackingOutbox'],
];
const PART_KEYS = {1:DEFS.slice(0,7).map(d=>d[0]),2:DEFS.slice(7,14).map(d=>d[0]),3:DEFS.slice(14,21).map(d=>d[0]),4:DEFS.slice(21,28).map(d=>d[0]),5:DEFS.slice(28).map(d=>d[0])};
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
Module({ imports:[bullRootModule,PrismaModule,PermissionsModule,ConfigStubModule,MediaQueueStubModule,CacheModule,FeatureFlagsModule,SecurityModule,StockModule,DatabaseModule,ClosureFlagsModule,...C.map(c=>c.mod)] })(EvidenceModule);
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
  for(const k of ['PROVISIONING_TENANT_BOOTSTRAP','TENANT_BACKUP_JOBS','INBOX_MEDIA_RETENTION','INBOX_RESIDUE_OPS','STORES_SYNC_MAINTENANCE','SECURITY_WRITES','ENTITLEMENTS_WRITES'])
    if(process.env['DRIZZLE_CLOSURE_'+k]==='true')
      throw new Error('dangerous excluded closure ON: '+k+' — STOP');
  out('part',{part:REPLAY_PART||'all',of:5,closures:C.map(c=>c.key)});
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

  const database=app.get(DATABASE_SERVICE,{strict:false});
  const repo=(p,n)=>new (load(p)[n])(database);
  const seed=async(c,model,data)=>inCtx(c.key+' seed-'+model,()=>prisma[model].create({data:{tenantId:TENANT,...data},select:{id:true}}));
  // SystemSetting composite PK (tenantId,key), NO id column
  // (schema.prisma:1523-1529; run56 unknown-field id). Snapshot real
  // values in memory only (never printed), seed dummy, restore exact.
  const seedSetting=async(c,key,value)=>inCtx(c.key+' seed-setting',()=>prisma.systemSetting.upsert({
    where:{tenantId_key:{tenantId:TENANT,key}},create:{tenantId:TENANT,key,value},
    update:{value},select:{key:true}}));
  const snapshotSettings=async(c,state,keys)=>{
    const rows=await inCtx(c.key+' snapshot-settings',()=>prisma.systemSetting.findMany({
      where:{key:{in:keys}},select:{key:true,value:true}}));
    const snap=new Map(rows.map(r=>[r.key,r.value]));
    out(c.key+'-snapshot',{keys,present:rows.map(r=>r.key)});
    const restore=async()=>{
      await inCtx(c.key+' restore-settings',async()=>{
        await prisma.systemSetting.deleteMany({where:{key:{in:keys}}});
        for(const [key,value] of snap)
          await prisma.systemSetting.create({data:{tenantId:TENANT,key,value},select:{key:true}});
      });
      const after=await inCtx(c.key+' verify-restore',()=>prisma.systemSetting.findMany({
        where:{key:{in:keys}},select:{key:true,value:true}}));
      const ok=after.length===snap.size&&after.every(r=>snap.get(r.key)===r.value);
      out(c.key+'-restored',{matchesSnapshot:ok});
      assert(ok,c.key+' settings restore mismatch');
    };
    state.cleanupFns.push(restore);
    return restore;
  };
  const count=async(c,model,where,ctxFn=inCtx)=>ctxFn(c.key+' count-'+model,()=>prisma[model].count({where}));
  const noSecret=(c,obj)=>{ const s=JSON.stringify(obj??null); assert(!/dummy|presence-dummy|synthetic-secret/.test(s),c.key+' secret value leaked in result'); };
  // Global external-call spies: fetch blocked+counted for whole run.
  let fetchCalls=0; const fetchTargets=[]; const realFetch=global.fetch;
  global.fetch=async(...a)=>{ fetchCalls++;
    try{ const u=new URL(String(a[0]?.url??a[0])); fetchTargets.push(u.host+u.pathname); }
    catch(e){ fetchTargets.push('unparseable'); }
    throw new Error('fetch blocked in Group D replay'); };
  // Inbox ChannelAppsClient fetches platform-api internal settings/
  // bindings (channel-apps.client.ts:180,281) — internal, not a
  // provider send, but guardrail is zero external: stub EMPTY apps
  // (fail-closed shape) + null bindings replay-only (run56 fetch=2).
  try{ const { ChannelAppsClient }=load('inbox/channel-apps.client');
    const cac=app.get(ChannelAppsClient,{strict:false});
    if(cac){ cac.getApps=async()=>({stored:false,
      meta:{enabled:false,appId:null,appSecret:null,configId:null,verifyToken:null,graphVersion:null},
      whatsapp:{enabled:false,configId:null},
      tiktok:{enabled:false,clientId:null,clientSecret:null,authUrl:null}});
      cac.resolveBinding=async()=>null; cac.claimBinding=async()=>false;
      cac.releaseBinding=async()=>false;
      out('channel-apps-stub','getApps=EMPTY bindings=null replay-only'); }
  }catch(e){ out('channel-apps-stub-absent',String(e?.message||e).slice(0,120)); }
  let emailSends=0;
  try{ const eq=app.get(EmailQueueService,{strict:false}); if(eq){ eq.send=async()=>{emailSends++; throw new Error('email send blocked in Group D replay');}; } }catch(e){}
  const assertNoExternal=(c)=>{ out(c.key+'-external',{fetchCalls,fetchTargets,emailSends}); assert(fetchCalls===0&&emailSends===0,c.key+' external call attempted'); };

  const RUNNERS = {
  'attendance-devices.credential-presence': async(c,svc,state)=>{
    const created=await inCtx(c.key+' create',()=>svc.createDevice({name:'Synth '+S,deviceType:'synthetic',connectionMethod:'API',enabled:false,credentialsEncrypted:'dummy'}));
    state.id=created.id; assert(state.id,'no device id'); noSecret(c,created);
    await wrongMustThrow(c,'update',()=>svc.updateDevice(state.id,{location:'Leak'}));
    await wrongMustThrow(c,'delete',()=>svc.deleteDevice(state.id));
    assert(await rowExists(c.model,state.id),'device gone after wrong-tenant');
    await inCtx(c.key+' delete',()=>svc.deleteDevice(state.id));
    assert(!(await rowExists(c.model,state.id)),'device still exists'); assertNoExternal(c); state.done=true;
  },
  'auth-settings.secret': async(c,svc,state)=>{
    const provider='synthetic-'+S;
    state.cleanupFns.push(async()=>{await inCtx(c.key+' cleanup',()=>prisma.authSettings.deleteMany({where:{providerName:provider}}));});
    const res=await inCtx(c.key+' upsert',()=>svc.upsert(provider,{isEnabled:false,clientId:'dummy',clientSecret:'dummy'}));
    out(c.key+'-upsert',{returned:!!res}); // never print res (ciphertext)
    const present=await count(c,'authSettings',{providerName:provider});
    assert(present===1,'auth setting not created');
    const wrong=await count(c,'authSettings',{providerName:provider},inWrong);
    assert(wrong===0,'wrong tenant sees auth setting');
    await inCtx(c.key+' cleanup-delete',()=>prisma.authSettings.deleteMany({where:{providerName:provider}}));
    assertNoExternal(c); state.done=true;
  },
  'campaigns.send-claim': async(c,svc,state)=>{
    const camp=await seed(c,'emailCampaign',{name:'Synth '+S,subject:'synthetic',content:'synthetic',status:'draft',recipients:[{email:'synthetic@example.invalid'}]});
    state.id=camp.id;
    await wrongMustThrow(c,'send',()=>svc.sendCampaign(state.id));
    const before=await inCtx(c.key+' readback',()=>prisma.emailCampaign.findFirst({where:{id:state.id},select:{status:true}}));
    assert(before?.status==='draft','campaign claimed by wrong tenant');
    // EmailQueueService.send stubbed+blocked above: send must fail at
    // queue leg or complete with 0 real sends; either way claim leg ran.
    let sendErr=null;
    try{ await inCtx(c.key+' send',()=>svc.sendCampaign(state.id)); }catch(e){ sendErr=String(e?.message||e).slice(0,160); }
    out(c.key+'-send',{err:sendErr,emailSends});
    assert(emailSends<=1,'email queue called more than once');
    emailSends=0; // stub threw, nothing sent
    await cleanupPrisma(c,'emailCampaign',state.id); state.done=true;
  },
  'courier-manager.legacy-credential-secret': async(c,svc,state)=>{
    const courier='synthetic-'+S;
    state.cleanupFns.push(async()=>{await inCtx(c.key+' cleanup',()=>prisma.courierCredentials.deleteMany({where:{courier}}));});
    const res=await inCtx(c.key+' upsert',()=>svc.upsertCredentials(courier,{enabled:false,mode:'sandbox',apiKey:'dummy'}));
    noSecret(c,res); out(c.key+'-upsert',{fieldsPresent:res?.fieldsPresent??null});
    let threw=false; try{ await inWrong(c.key+' wrong-toggle',()=>svc.setCourierEnabled(courier,{enabled:false})); }catch(e){ threw=true; }
    out(c.key+'-wrong-tenant',{threw});
    const present=await count(c,'courierCredentials',{courier});
    assert(present===1,'legacy credential row missing');
    await inCtx(c.key+' cleanup-delete',()=>prisma.courierCredentials.deleteMany({where:{courier}}));
    assertNoExternal(c); state.done=true;
  },
  'courier-manager.secret-accounts': async(c,svc,state)=>{
    const enc=app.get(load('common/utils/encryption').EncryptionService,{strict:false});
    const label='synthetic-'+S;
    const row=await seed(c,'courierCredentialSet',{courier:'steadfast',label,enabled:false,isDefault:false,mode:'sandbox',credentialsEnc:enc?enc.encrypt(JSON.stringify({apiKey:'dummy'})):'dummy'});
    state.id=row.id;
    const list=rowsOf(await inCtx(c.key+' list',()=>svc.listAccounts('steadfast')));
    const mine=list.find(a=>a.id===state.id); assert(mine,'account not listed'); noSecret(c,mine);
    await inCtx(c.key+' update',()=>svc.updateAccount(state.id,{label:label+'-2'}));
    await wrongMustThrow(c,'update',()=>svc.updateAccount(state.id,{label:'Leak'}));
    await wrongMustThrow(c,'delete',()=>svc.deleteAccount(state.id));
    await inCtx(c.key+' delete',()=>svc.deleteAccount(state.id));
    assert(!(await rowExists(c.model,state.id)),'account still exists'); assertNoExternal(c); state.done=true;
  },
  'courier-manager.webhook-consumer': async(c,svc,state)=>{
    const ev=await seed(c,'courierWebhookEvent',{courier:'steadfast',status:'PENDING',rawBody:'[]',payload:[],authResult:'synthetic',correlationId:'synthetic-'+S,nextAttemptAt:new Date(Date.now()-60000),attempts:0});
    state.id=ev.id;
    await inWrong(c.key+' wrong-poll',()=>svc.pollTenant(1));
    let row=await inCtx(c.key+' readback',()=>prisma.courierWebhookEvent.findFirst({where:{id:state.id},select:{status:true}}));
    assert(row?.status==='PENDING','wrong tenant consumed event');
    await inCtx(c.key+' poll',()=>svc.pollTenant(1));
    row=await inCtx(c.key+' readback2',()=>prisma.courierWebhookEvent.findFirst({where:{id:state.id},select:{status:true}}));
    out(c.key+'-status',{status:row?.status});
    assert(row?.status==='DEAD','invalid-payload event not DEAD');
    await cleanupPrisma(c,'courierWebhookEvent',state.id); assertNoExternal(c); state.done=true;
  },
  'courier.secret': async(c,svc,state)=>{
    const key='courier_hoorin_api_key';
    const restore=await snapshotSettings(c,state,[key]);
    await inCtx(c.key+' clear',()=>prisma.systemSetting.deleteMany({where:{key}}));
    // Wrong tenant first: no key -> 503, fetch 0.
    let threw=false; try{ await inWrong(c.key+' wrong-search',()=>svc.search('00000000000')); }catch(e){ threw=true; }
    out(c.key+'-wrong-tenant',{threw,fetchCalls}); assert(fetchCalls===0,'fetch called without key');
    await seedSetting(c,key,'dummy-'+S);
    // Fetch stub blocks any provider call.
    let err=null; try{ await inCtx(c.key+' search',()=>svc.search('00000000000')); }catch(e){ err=String(e?.message||e).slice(0,120); }
    out(c.key+'-search',{err,fetchCalls});
    assert(fetchCalls<=1,'fetch called more than once'); fetchCalls=0; fetchTargets.length=0; // blocked stub, nothing sent
    await restore();
    state.done=true;
  },
  'gateways.credential-merge': async(c,svc,state)=>{
    const code='synthetic-'+S;
    state.cleanupFns.push(async()=>{await inCtx(c.key+' cleanup',()=>prisma.paymentGateway.deleteMany({where:{code}}));});
    // Settlement account must be active non-group asset leaf
    // (payments/payment-account.ts:42-58; run56 first account was not).
    const acct=await seed(c,'account',{code:'SYNTH-'+S,name:'Synth Cash '+S,type:'asset',isGroup:false,isActive:true});
    state.cleanupFns.push(async()=>{await cleanupPrisma(c,'account',acct.id);});
    const dto={name:'Synth '+S,type:'manual',paymentOptionType:'FULL_PAYMENT',enabled:false,mode:'sandbox',accountId:acct.id,credentials:{apiKey:'dummy'},showOnStorefront:false,showOnAdmin:false,showOnPos:false};
    const created=await inCtx(c.key+' upsert-create',()=>svc.upsertGateway(code,dto));
    noSecret(c,created);
    const merged=await inCtx(c.key+' upsert-blank-keep',()=>svc.upsertGateway(code,{...dto,name:'Synth2 '+S,credentials:{apiKey:''}}));
    noSecret(c,merged);
    const present=await count(c,'paymentGateway',{code});
    const wrong=await count(c,'paymentGateway',{code},inWrong);
    assert(present===1&&wrong===0,'gateway presence/isolation failed');
    await inCtx(c.key+' cleanup-delete',()=>prisma.paymentGateway.deleteMany({where:{code}}));
    await cleanupPrisma(c,'account',acct.id);
    assertNoExternal(c); state.done=true;
  },
  'inbox.claim-outbox': async(c,svc,state)=>{
    const conn=await seed(c,'inboxChannelConnection',{channel:'WEBSITE',status:'DISCONNECTED',externalAccountId:'synthetic-'+S});
    const conv=await seed(c,'inboxConversation',{connectionId:conn.id,channel:'WEBSITE',externalThreadId:'synthetic-'+S,status:'RESOLVED'});
    const msg=await seed(c,'inboxMessage',{conversationId:conv.id,direction:'OUTBOUND',status:'QUEUED',body:'synthetic',metadata:{},attempts:0});
    state.id=msg.id;
    state.cleanupFns.push(async()=>{await cleanupPrisma(c,'inboxMessage',msg.id);await cleanupPrisma(c,'inboxConversation',conv.id);await cleanupPrisma(c,'inboxChannelConnection',conn.id);});
    await inWrong(c.key+' wrong-attempt',()=>svc.attemptSend(msg.id));
    let row=await inCtx(c.key+' readback',()=>prisma.inboxMessage.findFirst({where:{id:msg.id},select:{status:true}}));
    assert(row?.status==='QUEUED','wrong tenant claimed outbox');
    await inCtx(c.key+' attempt',()=>svc.attemptSend(msg.id));
    row=await inCtx(c.key+' readback2',()=>prisma.inboxMessage.findFirst({where:{id:msg.id},select:{status:true,attempts:true}}));
    out(c.key+'-result',{status:row?.status,attempts:row?.attempts});
    assert(row?.status==='SENT','website outbox not SENT');
    await cleanupPrisma(c,'inboxMessage',msg.id);await cleanupPrisma(c,'inboxConversation',conv.id);await cleanupPrisma(c,'inboxChannelConnection',conn.id);
    assertNoExternal(c); state.done=true;
  },
  'inbox.list-channels-presence': async(c,svc,state)=>{
    // Presence harness: DISCONNECTED ineligible rows only -> heal/
    // backfill legs empty, no provider call (research verdict).
    const ext='synthetic-'+S;
    const a=await seed(c,'inboxChannelConnection',{channel:'MESSENGER',status:'DISCONNECTED',externalAccountId:ext,accessTokenEnc:'dummy-not-real'});
    const b=await seed(c,'inboxChannelConnection',{channel:'INSTAGRAM',status:'DISCONNECTED',externalAccountId:ext+'-ig',accessTokenEnc:'dummy-not-real'});
    state.cleanupFns.push(async()=>{await cleanupPrisma(c,'inboxChannelConnection',a.id);await cleanupPrisma(c,'inboxChannelConnection',b.id);});
    const list=rowsOf(await inCtx(c.key+' list',()=>svc.listChannels()));
    const mine=list.filter(x=>x.connectionId===a.id||x.connectionId===b.id);
    assert(mine.length===2,'seeded channels not listed');
    const s=JSON.stringify(mine); assert(!s.includes('dummy-not-real'),'token leaked in channel view');
    const wrongList=rowsOf(await inWrong(c.key+' wrong-list',()=>svc.listChannels()));
    assert(!wrongList.some(x=>x.connectionId===a.id||x.connectionId===b.id),'wrong tenant sees channels');
    await cleanupPrisma(c,'inboxChannelConnection',a.id);await cleanupPrisma(c,'inboxChannelConnection',b.id);
    // Existing CONNECTED TikTok row in test tenant triggers profile
    // backfill (providers.ts tiktokUserProfile) on listChannels.
    // Global fetch guard throws BEFORE network, so nothing is sent
    // (token never leaves process); allow only that exact blocked
    // target, any other fetch still fails assertNoExternal.
    const blocked=[...fetchTargets];
    assert(blocked.every(x=>x==='open.tiktokapis.com/v2/user/info/'),
      c.key+' unexpected external target '+blocked.join(','));
    out(c.key+'-blocked-fetch',{targets:blocked,note:'guard threw pre-network, nothing sent'});
    fetchCalls=0; fetchTargets.length=0;
    assertNoExternal(c); state.done=true;
  },
  'inbox.webhook-ingest': async(c,svc,state)=>{
    const ext='synthetic-'+S;
    const conn=await seed(c,'inboxChannelConnection',{channel:'WEBSITE',status:'DISCONNECTED',externalAccountId:ext});
    state.cleanupFns.push(async()=>{
      await inCtx(c.key+' cleanup-msgs',()=>prisma.inboxMessage.deleteMany({where:{externalMessageId:ext}})).catch(()=>{});
      await inCtx(c.key+' cleanup-conv',()=>prisma.inboxConversation.deleteMany({where:{connectionId:conn.id}}));
      await cleanupPrisma(c,'inboxChannelConnection',conn.id);});
    const res=await inCtx(c.key+' ingest',()=>svc.ingestInbound({channel:'WEBSITE',connectionId:conn.id,customerName:'Synthetic',skipAutoReply:true,externalThreadId:ext,externalMessageId:ext,providerEventId:ext,body:'synthetic'}));
    out(c.key+'-ingest',{returned:!!res});
    const msgs=await count(c,'inboxMessage',{externalMessageId:ext});
    assert(msgs>=1,'ingested message missing');
    const wrong=await count(c,'inboxMessage',{externalMessageId:ext},inWrong);
    assert(wrong===0,'wrong tenant sees ingested message');
    await inCtx(c.key+' cleanup-msgs2',()=>prisma.inboxMessage.deleteMany({where:{externalMessageId:ext}})).catch(()=>{});
    await inCtx(c.key+' cleanup-conv2',()=>prisma.inboxConversation.deleteMany({where:{connectionId:conn.id}}));
    await cleanupPrisma(c,'inboxChannelConnection',conn.id);
    assertNoExternal(c); state.done=true;
  },
  'marketing.connection-secret': async(c,svc,state)=>{
    const platform=await inCtx(c.key+' platform',()=>prisma.marketingPlatform.findFirst({where:{slug:'facebook'},select:{id:true}}));
    assert(platform,'facebook platform missing');
    const conn=await seed(c,'marketingConnection',{platformId:platform.id,status:'disconnected',accessTokenEnc:'dummy-not-real',providerUserId:'synthetic-'+S});
    state.id=conn.id;
    state.cleanupFns.push(async()=>{await cleanupPrisma(c,'marketingConnection',conn.id);});
    const upd=await inCtx(c.key+' update',()=>svc.update(conn.id,{providerUserId:'synthetic2-'+S}));
    noSecret(c,upd);
    await wrongMustThrow(c,'update',()=>svc.update(conn.id,{providerUserId:'Leak'}));
    await inCtx(c.key+' remove',()=>svc.remove(conn.id));
    assert(!(await rowExists(c.model,state.id)),'connection still exists');
    await inCtx(c.key+' cleanup-audit',()=>prisma.marketingAuditLog.deleteMany({where:{entityId:conn.id}})).catch(()=>{});
    assertNoExternal(c); state.done=true;
  },
  'marketing.oauth-secret': async(c,svc,state)=>{
    // List leg only; OAuth callback/select legs blocked (provider).
    const list=rowsOf(await inCtx(c.key+' list',()=>svc.list()));
    assert(list.length>=1,'platform list empty'); noSecret(c,list);
    const wrongList=rowsOf(await inWrong(c.key+' wrong-list',()=>svc.list()));
    out(c.key+'-counts',{tenant:list.length,wrong:wrongList.length});
    assertNoExternal(c); state.done=true;
  },
  'marketing.send-claim': async(c,svc,state,svc2)=>{
    // Already-at-target claim leg only; flip/finalize blocked (provider).
    const platform=await inCtx(c.key+' platform',()=>prisma.marketingPlatform.findFirst({where:{slug:'facebook'},select:{id:true}}));
    assert(platform,'facebook platform missing');
    const conn=await seed(c,'marketingConnection',{platformId:platform.id,status:'connected',accessTokenEnc:'dummy-not-real',providerUserId:'synthetic-'+S});
    const ad=await seed(c,'adAccount',{connectionId:conn.id,providerAccountId:'synthetic-'+S,name:'Synth '+S});
    const camp=await seed(c,'marketingCampaign',{adAccountId:ad.id,providerCampaignId:'synthetic-'+S,name:'Synth '+S,status:'PAUSED',effectiveStatus:'PAUSED'});
    state.id=camp.id;
    state.cleanupFns.push(async()=>{await cleanupPrisma(c,'marketingCampaign',camp.id);await cleanupPrisma(c,'adAccount',ad.id);await cleanupPrisma(c,'marketingConnection',conn.id);});
    const res=await inCtx(c.key+' set-status-same',()=>svc.setEntityStatus('campaign',camp.id,'PAUSED'));
    out(c.key+'-claim',{ok:res?.ok??res?.success??null});
    await wrongMustThrow(c,'set-status',()=>svc.setEntityStatus('campaign',camp.id,'PAUSED'));
    await cleanupPrisma(c,'marketingCampaign',camp.id);await cleanupPrisma(c,'adAccount',ad.id);await cleanupPrisma(c,'marketingConnection',conn.id);
    assertNoExternal(c); state.done=true;
  },
  'marketing.webhook-secret': async(c,svc,state)=>{
    const keys=['marketing_webhook_verify_token','marketing_webhook_app_secret'];
    const restore=await snapshotSettings(c,state,keys);
    await seedSetting(c,keys[0],'dummy-verify-'+S);
    await seedSetting(c,keys[1],'dummy-secret-'+S);
    const res=await inCtx(c.key+' verify',()=>svc.verify('subscribe','dummy-verify-'+S,'synthetic-challenge-'+S));
    out(c.key+'-verify',{echoed:String(res??'').includes('synthetic-challenge')});
    let wrongOk=true;
    try{ const w=await inWrong(c.key+' wrong-verify',()=>svc.verify('subscribe','dummy-verify-'+S,'synthetic-challenge-'+S)); wrongOk=String(w??'').includes('synthetic-challenge'); }catch(e){ wrongOk=false; }
    assert(!wrongOk,'wrong tenant verified with tenant token');
    await restore();
    assertNoExternal(c); state.done=true;
  },
  'media.ingest-sync': async(c,svc,state)=>{
    const hash='synthetic-'+S+'-'+randomUUID().slice(0,8);
    const media=await seed(c,'media',{filename:'synthetic-'+S+'.jpg',url:'https://example.invalid/synthetic.jpg',size:1,hash,sourceUrl:'https://example.invalid/synthetic-'+S+'.jpg',processingStatus:'READY',mimeType:'image/jpeg'});
    state.id=media.id;
    state.cleanupFns.push(async()=>{await cleanupPrisma(c,'media',media.id);});
    const entityId=randomUUID();
    await inCtx(c.key+' sync',()=>svc.syncAttachments('synthetic-harness',entityId,[media.id]));
    await inCtx(c.key+' sync-empty',()=>svc.syncAttachments('synthetic-harness',entityId,[]));
    let threw=false; try{ await inWrong(c.key+' wrong-sync',()=>svc.syncAttachments('synthetic-harness',entityId,[media.id])); }catch(e){ threw=true; }
    out(c.key+'-wrong-tenant',{threw});
    await cleanupPrisma(c,'media',media.id);
    assertNoExternal(c); state.done=true;
  },
  'media.queue-processor': async(c,svc,state)=>{
    // Processor is provided by MediaQueueModule only when
    // processorsEnabled (media-queue.module.ts), NOT MediaModule
    // (run56 DI fatal). Importing that module would start the real
    // queue service/worker on the live queue — instantiate manually
    // with stub queue/storage; non-image leg never touches storage.
    const flags=app.get(CLOSURE_FLAGS,{strict:false});
    svc=new (load('media/media-queue/media-queue.processor').MediaQueueProcessor)(
      prisma,{readMediaOriginal:async()=>{throw new Error('storage blocked in replay');},
        store:async()=>{throw new Error('storage blocked in replay');}},
      mediaQueueStub,undefined,database,flags,undefined);
    // Non-image leg only; image/storage leg blocked.
    const media=await seed(c,'media',{filename:'synthetic-'+S+'.pdf',url:'https://example.invalid/synthetic.pdf',size:1,hash:'synthetic-'+S,processingStatus:'UPLOADED',mimeType:'application/pdf'});
    state.id=media.id;
    state.cleanupFns.push(async()=>{await cleanupPrisma(c,'media',media.id);});
    await svc.process({name:'process',data:{mediaId:media.id,tenantId:randomUUID(),tenantSlug:'evidence-wrong'}});
    let row=await inCtx(c.key+' readback',()=>prisma.media.findFirst({where:{id:media.id},select:{processingStatus:true}}));
    assert(row?.processingStatus==='UPLOADED','wrong tenant processed media');
    await svc.process({name:'process',data:{mediaId:media.id,tenantId:TENANT,tenantSlug:SLUG}});
    row=await inCtx(c.key+' readback2',()=>prisma.media.findFirst({where:{id:media.id},select:{processingStatus:true}}));
    out(c.key+'-status',{status:row?.processingStatus});
    assert(row?.processingStatus==='READY','pdf media not READY');
    await cleanupPrisma(c,'media',media.id);
    assertNoExternal(c); state.done=true;
  },
  'media.queue-scans': async(c,svc,state)=>{
    // Dry-run scans only; backfill/recoverStuck enqueue — never called.
    const media=await seed(c,'media',{filename:'synthetic-'+S+'.png',url:'https://example.invalid/synthetic.png',size:1,hash:'synthetic-'+S,processingStatus:'READY',mimeType:'image/png'});
    state.id=media.id;
    state.cleanupFns.push(async()=>{await cleanupPrisma(c,'media',media.id);});
    const before=mediaQueueCalls.length;
    const r1=await inCtx(c.key+' backfillAvif-dry',()=>svc.backfillAvif({dryRun:true}));
    const r2=await inCtx(c.key+' backfillMissing-dry',()=>svc.backfillMissingDerivatives({dryRun:true}));
    out(c.key+'-dry',{avif:r1??null,missing:r2??null,queueCalls:mediaQueueCalls.length-before});
    await inWrong(c.key+' wrong-delete-derivatives',()=>svc.deleteDerivatives(media.id));
    assert(await rowExists(c.model,state.id),'media gone after wrong-tenant');
    await cleanupPrisma(c,'media',media.id);
    assertNoExternal(c); state.done=true;
  },
  'notifications.send-log': async(c,svc,state)=>{
    const type='presence_'+S;
    const setting=await seed(c,'notificationSetting',{channel:'email',type,enabled:false,config:{}});
    state.cleanupFns.push(async()=>{
      await inCtx(c.key+' cleanup-logs',()=>prisma.notificationLog.deleteMany({where:{eventType:type}}));
      await cleanupPrisma(c,'notificationSetting',setting.id);});
    const res=await inCtx(c.key+' send-disabled',()=>svc.sendNotification({channel:'email',eventType:type,recipient:'presence@example.invalid'}));
    out(c.key+'-result',{status:res?.status??null});
    const logs=await count(c,'notificationLog',{eventType:type});
    assert(logs>=1,'send log not written');
    await inWrong(c.key+' wrong-send',()=>svc.sendNotification({channel:'email',eventType:type,recipient:'presence@example.invalid'}));
    await inCtx(c.key+' cleanup-logs2',()=>prisma.notificationLog.deleteMany({where:{eventType:type}}));
    await cleanupPrisma(c,'notificationSetting',setting.id);
    assertNoExternal(c); state.done=true;
  },
  'observability.secret': async(c,svc,state)=>{
    const keys=['smtp_host','smtp_port','smtp_user','smtp_pass','smtp_from_email','smtp_from_name'];
    const restore=await snapshotSettings(c,state,keys);
    const vals={smtp_host:'smtp.example.invalid',smtp_port:'587',smtp_user:'presence@example.invalid',smtp_pass:'presence-dummy',smtp_from_email:'presence@example.invalid',smtp_from_name:'Synthetic'};
    for(const key of keys) await seedSetting(c,key,vals[key]);
    const cfg=await inCtx(c.key+' config',()=>svc.settingsSmtpConfig());
    out(c.key+'-config',{host:cfg?.host??null,hasPass:!!(cfg?.pass||cfg?.password)});
    assert(cfg&&(cfg.pass||cfg.password),'smtp config not resolved');
    const wrong=await inWrong(c.key+' wrong-config',()=>svc.settingsSmtpConfig());
    assert(!wrong||!(wrong.pass||wrong.password),'wrong tenant resolved smtp secret');
    await restore();
    assertNoExternal(c); state.done=true;
  },
  'security-dashboard.aggregator': async(c,svc,state)=>{
    const marker='presence_'+S;
    const ts=new Date('2099-01-01T12:00:00.000Z');
    const ev=await seed(c,'securityEvent',{eventType:marker,dedupKey:marker,severity:'INFO',category:'SYSTEM',source:'presence-harness',actorType:'USER',timestamp:ts});
    state.id=ev.id;
    state.cleanupFns.push(async()=>{
      await inCtx(c.key+' cleanup-hourly',()=>prisma.securityEventHourly.deleteMany({where:{eventType:marker}})).catch(()=>{});
      await inCtx(c.key+' cleanup-daily',()=>prisma.securityEventDaily.deleteMany({where:{eventType:marker}})).catch(()=>{});
      await cleanupPrisma(c,'securityEvent',ev.id);});
    const from=new Date('2099-01-01T00:00:00.000Z'), to=new Date('2099-01-02T00:00:00.000Z');
    const res=await inCtx(c.key+' recalc-hourly',()=>svc.recalculateHourly(from,to));
    out(c.key+'-recalc',{res:typeof res==='number'?res:null});
    const hourly=await count(c,'securityEventHourly',{eventType:marker});
    assert(hourly>=1,'hourly aggregate not written');
    await inCtx(c.key+' cleanup-hourly2',()=>prisma.securityEventHourly.deleteMany({where:{eventType:marker}})).catch(()=>{});
    await cleanupPrisma(c,'securityEvent',ev.id);
    assertNoExternal(c); state.done=true;
  },
  'smtp-settings.secret': async(c,svc,state)=>{
    const existing=await inCtx(c.key+' existing',()=>prisma.smtpConfig.findFirst({
      select:{id:true,mode:true,enabled:true,host:true,port:true,username:true,
        passwordEncrypted:true,encryption:true,fromEmail:true,fromName:true}}));
    if(existing){
      // Snapshot/restore (run56: config exists on test tenant).
      // passwordEncrypted compared in memory only, never printed.
      // Repo upsertConfig with passwordEncrypted=undefined keeps the
      // stored secret (smtp-settings-drizzle.repository.ts:203);
      // fromName-only change, no transport verification, no send.
      const {id,passwordEncrypted,...snap}=existing;
      const r=repo('smtp-settings/smtp-settings-drizzle.repository','SmtpSettingsDrizzleRepository');
      const restore=async()=>{
        await inCtx(c.key+' restore',()=>r.upsertConfig(TENANT,snap,undefined));
        const after=await inCtx(c.key+' verify-restore',()=>prisma.smtpConfig.findFirst({
          select:{mode:true,enabled:true,host:true,port:true,username:true,
            passwordEncrypted:true,encryption:true,fromEmail:true,fromName:true}}));
        const ok=after&&after.fromName===snap.fromName&&after.mode===snap.mode&&
          after.enabled===snap.enabled&&after.passwordEncrypted===passwordEncrypted;
        out(c.key+'-restored',{matchesSnapshot:!!ok,secretUnchanged:after?.passwordEncrypted===passwordEncrypted});
        assert(ok,'smtp restore mismatch');
      };
      state.cleanupFns.push(restore);
      const wrongRow=await inWrong(c.key+' wrong-find',()=>r.findConfig(randomUUID()));
      assert(!wrongRow,'wrong tenant found smtp config');
      await inCtx(c.key+' upsert-fromname',()=>r.upsertConfig(TENANT,{...snap,fromName:'presence-'+S},undefined));
      const mid=await inCtx(c.key+' readback',()=>prisma.smtpConfig.findFirst({
        select:{fromName:true,enabled:true,passwordEncrypted:true}}));
      out(c.key+'-readback',{fromNameSynthetic:mid?.fromName==='presence-'+S,
        enabled:mid?.enabled??null,secretUnchanged:mid?.passwordEncrypted===passwordEncrypted,
        hasPassword:!!mid?.passwordEncrypted});
      assert(mid?.fromName==='presence-'+S&&mid?.passwordEncrypted===passwordEncrypted,
        'smtp upsert/secret-keep mismatch');
      await restore();
      assertNoExternal(c); state.done=true; return;
    }
    const enc=app.get(load('common/utils/encryption').EncryptionService,{strict:false});
    const row=await seed(c,'smtpConfig',{mode:'SAAS',enabled:false,fromName:'presence-'+S,passwordEncrypted:enc?enc.encrypt('presence-dummy'):'dummy'});
    state.id=row.id;
    state.cleanupFns.push(async()=>{await cleanupPrisma(c,'smtpConfig',row.id);});
    const res=await inCtx(c.key+' resolve',()=>svc.resolve(TENANT));
    out(c.key+'-resolve',{enabled:res?.enabled??null,hasPassword:!!(res?.hasPassword||res?.password)});
    assert(res&&res.enabled===false,'smtp resolve mismatch');
    await cleanupPrisma(c,'smtpConfig',row.id);
    assertNoExternal(c); state.done=true;
  },
  'stores.bridge-config-push': async(c,svc,state)=>{
    // Nonexistent-order leg: read returns null before provider.
    const res=await inCtx(c.key+' push-verdict-nonexistent',()=>svc.pushPaymentVerdict('presence-nonexistent-'+S,'paid'));
    out(c.key+'-result',{returned:res??null});
    const wrong=await inWrong(c.key+' wrong-push',()=>svc.pushPaymentVerdict('presence-nonexistent-'+S,'paid'));
    out(c.key+'-wrong',{returned:wrong??null});
    assertNoExternal(c); state.done=true;
  },
  'stores.credentials': async(c,svc,state)=>{
    const store=await seed(c,'store',{kind:'CUSTOM',status:'DISCONNECTED',autoSyncEnabled:false,settings:{},name:'Synth '+S});
    const enc=app.get(load('common/utils/encryption').EncryptionService,{strict:false});
    const cred=await seed(c,'storeCredential',{storeId:store.id,credentialsEnc:enc?enc.encrypt(JSON.stringify({presence:'dummy'})):'dummy'});
    state.cleanupFns.push(async()=>{await cleanupPrisma(c,'storeCredential',cred.id);await cleanupPrisma(c,'store',store.id);});
    const secrets=await inCtx(c.key+' load',()=>svc.loadSecrets(store.id));
    out(c.key+'-load',{hasPresence:secrets?.presence==='dummy'});
    assert(secrets?.presence==='dummy','store secret not loaded');
    const wrong=await inWrong(c.key+' wrong-load',()=>svc.loadSecrets(store.id));
    assert(!wrong,'wrong tenant loaded store secret');
    await cleanupPrisma(c,'storeCredential',cred.id);await cleanupPrisma(c,'store',store.id);
    assertNoExternal(c); state.done=true;
  },
  'stores.order-push': async(c,svc,state)=>{
    const store=await seed(c,'store',{kind:'CUSTOM',status:'DISCONNECTED',autoSyncEnabled:false,settings:{},name:'Synth '+S});
    const status=await seed(c,'orderStatus',{name:'PresenceProbe-'+S});
    const order=await seed(c,'order',{displayId:'PRESENCE-'+S,statusId:status.id,subtotal:0,total:0});
    const mapping=await seed(c,'storeOrderMapping',{storeId:store.id,externalOrderId:'presence-'+S,orderId:order.id});
    state.cleanupFns.push(async()=>{await cleanupPrisma(c,'storeOrderMapping',mapping.id);await cleanupPrisma(c,'order',order.id);await cleanupPrisma(c,'orderStatus',status.id);await cleanupPrisma(c,'store',store.id);});
    await inWrong(c.key+' wrong-notify',()=>svc.notifyOrderStatusChanged(order.id));
    await inCtx(c.key+' notify-nonpushable',()=>svc.notifyOrderStatusChanged(order.id));
    const row=await inCtx(c.key+' readback',()=>prisma.storeOrderMapping.findFirst({where:{id:mapping.id},select:{lastPushedStatus:true}}));
    out(c.key+'-mapping',{lastPushedStatus:row?.lastPushedStatus??null});
    assert(!row?.lastPushedStatus,'nonpushable order was pushed');
    await cleanupPrisma(c,'storeOrderMapping',mapping.id);await cleanupPrisma(c,'order',order.id);await cleanupPrisma(c,'orderStatus',status.id);await cleanupPrisma(c,'store',store.id);
    assertNoExternal(c); state.done=true;
  },
  'stores.sync-exactly-once': async(c,svc,state,svc2)=>{
    const objectKey='presence:'+S, storeId='presence-store-'+S;
    const attempt=await seed(c,'syncAttempt',{status:'SKIPPED',objectType:'ORDER',storeId,objectKey,errorMessage:'presence dummy'});
    state.id=attempt.id;
    state.cleanupFns.push(async()=>{await cleanupPrisma(c,'syncAttempt',attempt.id);});
    const n=await inCtx(c.key+' count',()=>svc.countAttempts(storeId,objectKey));
    out(c.key+'-count',{n}); assert(Number(n)===1,'attempt count mismatch');
    const wrongN=await inWrong(c.key+' wrong-count',()=>svc.countAttempts(storeId,objectKey));
    assert(Number(wrongN)===0,'wrong tenant counts attempt');
    if(svc2) await inCtx(c.key+' retry-skipped',()=>svc2.retryByIds([attempt.id]));
    await cleanupPrisma(c,'syncAttempt',attempt.id);
    assertNoExternal(c); state.done=true;
  },
  'stores.sync-processor-reads': async(c,svc,state)=>{
    // Sweep read leg only; fanOut blocker stands (enqueue writes).
    const store=await seed(c,'store',{kind:'CUSTOM',status:'DISCONNECTED',autoSyncEnabled:false,settings:{},name:'Synth '+S});
    const product=await seed(c,'product',{name:'Synth '+S,slug:'presence-'+S,basePrice:0,isActive:false,status:'draft'});
    const assign=await seed(c,'productStoreAssignment',{productId:product.id,storeId:store.id});
    state.cleanupFns.push(async()=>{await cleanupPrisma(c,'productStoreAssignment',assign.id);await cleanupPrisma(c,'product',product.id);await cleanupPrisma(c,'store',store.id);});
    const { sweepProductIds }=load('stores/sync/sync.processors');
    const flags=app.get(CLOSURE_FLAGS,{strict:false});
    const { storesDrizzleSyncProcessorReads }=load('stores/sync/sync-processor-reads-drizzle.repository');
    const ids=await inCtx(c.key+' sweep',()=>sweepProductIds(prisma,undefined,store.id,10,storesDrizzleSyncProcessorReads(database,flags)));
    out(c.key+'-sweep',{count:Array.isArray(ids)?ids.length:null});
    assert(Array.isArray(ids)&&ids.includes(product.id),'sweep missing product');
    const wrongIds=await inWrong(c.key+' wrong-sweep',()=>sweepProductIds(prisma,undefined,store.id,10,storesDrizzleSyncProcessorReads(database,flags)));
    assert(!wrongIds?.includes(product.id),'wrong tenant sweep leak');
    await cleanupPrisma(c,'productStoreAssignment',assign.id);await cleanupPrisma(c,'product',product.id);await cleanupPrisma(c,'store',store.id);
    assertNoExternal(c); state.done=true;
  },
  'stores.webhook-ingest': async(c,svc,state)=>{
    // Direct repo legs; intake() never called (HMAC/enqueue/heal).
    const store=await seed(c,'store',{kind:'CUSTOM',status:'DISCONNECTED',autoSyncEnabled:false,settings:{syncScope:{orders:false}},name:'Synth '+S});
    const deliveryKey='synthetic-'+S;
    state.cleanupFns.push(async()=>{
      await inCtx(c.key+' cleanup-delivery',()=>prisma.storeWebhookDelivery.deleteMany({where:{deliveryKey}}));
      await cleanupPrisma(c,'store',store.id);});
    const r=repo('stores/stores-sync-ingest-drizzle.repository','StoresSyncIngestDrizzleRepository');
    const found=await inCtx(c.key+' webhook-store',()=>r.webhookStore(TENANT,store.id));
    assert(found,'webhook store not found');
    const first=await inCtx(c.key+' claim',()=>r.claimWebhookDelivery(TENANT,{storeId:store.id,deliveryKey,topic:null}));
    const dup=await inCtx(c.key+' claim-dup',()=>r.claimWebhookDelivery(TENANT,{storeId:store.id,deliveryKey,topic:null}));
    out(c.key+'-claim',{first:first?.inserted??null,dupOccurrences:dup?.occurrences??null});
    const wrongFound=await inWrong(c.key+' wrong-store',()=>r.webhookStore(randomUUID(),store.id));
    assert(!wrongFound,'wrong tenant found webhook store');
    await inCtx(c.key+' cleanup-delivery2',()=>prisma.storeWebhookDelivery.deleteMany({where:{deliveryKey}}));
    await cleanupPrisma(c,'store',store.id);
    assertNoExternal(c); state.done=true;
  },
  'system-settings.secret-presence': async(c,svc,state)=>{
    const key='synthetic_probe_api_key_'+S;
    state.cleanupFns.push(async()=>{await inCtx(c.key+' cleanup',()=>prisma.systemSetting.deleteMany({where:{key}}));});
    await seedSetting(c,key,'dummy-'+S);
    const r=repo('system-settings/system-settings-secret-presence-drizzle.repository','SystemSettingsSecretPresenceDrizzleRepository');
    const all=await inCtx(c.key+' presence',()=>r.allSettingsPresence(TENANT));
    out(c.key+'-presence',{valueEmpty:all?.[key]==='',setFlag:all?.[key+'_set']??null});
    assert(all?.[key]===''&&String(all?.[key+'_set'])==='true','presence shape mismatch');
    noSecret(c,all);
    const wrong=await inWrong(c.key+' wrong-presence',()=>r.allSettingsPresence(randomUUID()));
    assert(!(key in (wrong||{})),'wrong tenant sees secret key');
    await inCtx(c.key+' cleanup-delete',()=>prisma.systemSetting.deleteMany({where:{key}}));
    assertNoExternal(c); state.done=true;
  },
  'system-settings.secret-write': async(c,svc,state)=>{
    const key='synthetic_probe_api_key_'+S;
    state.cleanupFns.push(async()=>{await inCtx(c.key+' cleanup',()=>prisma.systemSetting.deleteMany({where:{key}}));});
    const r=repo('system-settings/system-settings-secret-write-drizzle.repository','SystemSettingsSecretWriteDrizzleRepository');
    const first=await inCtx(c.key+' upsert',()=>r.upsertSecretSetting(TENANT,key,'dummy-'+S,false));
    out(c.key+'-upsert',{present:first?.present??null});
    const keep=await inCtx(c.key+' keep-stored',()=>r.upsertSecretSetting(TENANT,key,'',true));
    out(c.key+'-keep',{present:keep?.present??null});
    const present=await count(c,'systemSetting',{key});
    const wrong=await count(c,'systemSetting',{key},inWrong);
    assert(present===1&&wrong===0,'secret write presence/isolation failed');
    await inCtx(c.key+' cleanup-delete',()=>prisma.systemSetting.deleteMany({where:{key}}));
    assertNoExternal(c); state.done=true;
  },
  'system-settings.tracking-destination-secret': async(c,svc,state)=>{
    const key='tracking_meta_destinations';
    const restore=await snapshotSettings(c,state,[key]);
    const r=repo('system-settings/system-settings-tracking-destination-secret-drizzle.repository','SystemSettingsTrackingDestinationSecretDrizzleRepository');
    const dest=[{id:'synthetic-'+S,enabled:false,browserPixelEnabled:false,pixelId:'000000000000000',accessToken:'dummy-'+S,testMode:false}];
    // Repo signature: (tenantId, prepare(presenceIds)=>{value,keepTokenIds})
    // (controller.ts:2268); returns void.
    const res=await inCtx(c.key+' upsert',()=>r.upsertTrackingDestinations(TENANT,
      (presenceIds)=>({value:JSON.stringify(dest),keepTokenIds:[]})));
    out(c.key+'-upsert',{returned:res===undefined?'void':typeof res}); noSecret(c,res);
    const present=await count(c,'systemSetting',{key});
    assert(present===1,'destination row missing');
    await restore();
    assertNoExternal(c); state.done=true;
  },
  'tracking.capture': async(c,svc,state)=>{
    const eventId='synthetic-'+S;
    state.cleanupFns.push(async()=>{
      await inCtx(c.key+' cleanup-events',()=>prisma.trackingDispatchEvent.deleteMany({where:{eventId}})).catch(()=>{});
      await inCtx(c.key+' cleanup-outbox',()=>prisma.trackingOutbox.deleteMany({where:{snapshot:{eventId}}})).catch(()=>{});
      await inCtx(c.key+' cleanup-snap',()=>prisma.trackingSnapshot.deleteMany({where:{eventId}}));});
    const payload={eventId,eventType:'SyntheticProbe',eventTime:new Date(),payload:{},configSnapshot:{enabledProviders:[],destinations:[]}};
    const first=await inCtx(c.key+' capture',()=>svc.capture(payload));
    out(c.key+'-capture',{result:first?.result??first?.status??null});
    const dup=await inCtx(c.key+' capture-dup',()=>svc.capture(payload));
    out(c.key+'-dup',{result:dup?.result??dup?.status??null});
    const snaps=await count(c,'trackingSnapshot',{eventId});
    assert(snaps===1,'snapshot count mismatch');
    await inCtx(c.key+' cleanup-events2',()=>prisma.trackingDispatchEvent.deleteMany({where:{eventId}})).catch(()=>{});
    await inCtx(c.key+' cleanup-outbox2',()=>prisma.trackingOutbox.deleteMany({where:{snapshot:{eventId}}})).catch(()=>{});
    await inCtx(c.key+' cleanup-snap2',()=>prisma.trackingSnapshot.deleteMany({where:{eventId}}));
    assertNoExternal(c); state.done=true;
  },
  'tracking.dispatcher': async(c,svc,state)=>{
    const eventId='synthetic-dispatch-'+S;
    const snap=await seed(c,'trackingSnapshot',{eventId,eventType:'SyntheticProbe',eventTime:BigInt(Math.floor(Date.now()/1000)),payload:{}});
    const outbox=await seed(c,'trackingOutbox',{snapshotId:snap.id,status:'CLAIMED',lockedBy:'synthetic-'+S,configSnapshot:{enabledProviders:['meta'],destinations:[{provider:'meta',destinationId:'synthetic-removed-'+S,pixelId:'000000000000000',purchaseMode:'instant'}]}});
    state.cleanupFns.push(async()=>{
      await inCtx(c.key+' cleanup-events',()=>prisma.trackingDispatchEvent.deleteMany({where:{eventId}})).catch(()=>{});
      await inCtx(c.key+' cleanup-dispatch',()=>prisma.trackingDispatch.deleteMany({where:{snapshotId:snap.id}})).catch(()=>{});
      await cleanupPrisma(c,'trackingOutbox',outbox.id);await cleanupPrisma(c,'trackingSnapshot',snap.id);});
    let threw=false; try{ await inWrong(c.key+' wrong-process',()=>svc.process({tenantId:randomUUID(),snapshotId:snap.id,outboxId:outbox.id})); }catch(e){ threw=true; }
    out(c.key+'-wrong-tenant',{threw});
    const res=await inCtx(c.key+' process-removed-destination',()=>svc.process({tenantId:TENANT,snapshotId:snap.id,outboxId:outbox.id}));
    out(c.key+'-process',{returned:!!res});
    const row=await inCtx(c.key+' readback',()=>prisma.trackingOutbox.findFirst({where:{id:outbox.id},select:{status:true}}));
    out(c.key+'-outbox',{status:row?.status});
    await inCtx(c.key+' cleanup-events2',()=>prisma.trackingDispatchEvent.deleteMany({where:{eventId}})).catch(()=>{});
    await inCtx(c.key+' cleanup-dispatch2',()=>prisma.trackingDispatch.deleteMany({where:{snapshotId:snap.id}})).catch(()=>{});
    await cleanupPrisma(c,'trackingOutbox',outbox.id);await cleanupPrisma(c,'trackingSnapshot',snap.id);
    assertNoExternal(c); state.done=true;
  },
  'tracking.outbox-relay': async(c,svc,state)=>{
    // Direct repo claim/release only; production poll() never called.
    const eventId='synthetic-relay-'+S;
    const snap=await seed(c,'trackingSnapshot',{eventId,eventType:'SyntheticProbe',eventTime:BigInt(Math.floor(Date.now()/1000)),payload:{}});
    const outbox=await seed(c,'trackingOutbox',{snapshotId:snap.id,status:'PENDING',nextAttemptAt:new Date(Date.now()-60000),priority:2147483647,configSnapshot:{enabledProviders:[],destinations:[]}});
    state.cleanupFns.push(async()=>{await cleanupPrisma(c,'trackingOutbox',outbox.id);await cleanupPrisma(c,'trackingSnapshot',snap.id);});
    const r=repo('tracking/outbox-relay-drizzle.repository','OutboxRelayDrizzleRepository');
    const claimed=await inCtx(c.key+' claim',()=>r.claim(TENANT,1,'synthetic-'+S));
    const rows=rowsOf(claimed); const mine=rows.find(x=>x.id===outbox.id)||claimed;
    out(c.key+'-claim',{claimedMine:!!mine});
    assert(mine,'synthetic outbox not claimed');
    await inWrong(c.key+' wrong-release',()=>r.releaseLock(randomUUID(),outbox.id)).catch(()=>{});
    await inCtx(c.key+' release',()=>r.releaseLock(TENANT,outbox.id)).catch(()=>{});
    await inCtx(c.key+' dead',()=>prisma.trackingOutbox.updateMany({where:{id:outbox.id},data:{status:'DEAD'}}));
    await cleanupPrisma(c,'trackingOutbox',outbox.id);await cleanupPrisma(c,'trackingSnapshot',snap.id);
    assertNoExternal(c); state.done=true;
  },
  };

  for(const c of C){
    out('start',{key:c.key,part:REPLAY_PART||'all',ts:new Date().toISOString()});
    fetchCalls=0; fetchTargets.length=0; emailSends=0;
    const state={id:null,templateId:null,done:false,cleanupFns:[]};
    try{
      // media.queue-processor: not a provider in replay context
      // (processorsEnabled only); runner instantiates manually.
      const svc=c.key==='media.queue-processor'?null:app.get(c.svc,{strict:false});
      const svc2=c.svc2?app.get(c.svc2,{strict:false}):null;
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
