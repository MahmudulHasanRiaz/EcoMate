// Writes synthetic proof, final 6: inbox.media-retention +
// stores.sync-maintenance (Boss approved override+pre-count).
// HARD GATES before any sweep call, STOP loud on any real match:
//  media: expireForTenantDetailed(TENANT, 3650=max, now) only —
//   days passed explicitly = platform override max, NO platform
//   setting mutated (nothing to restore; runCleanup/fanOut never
//   called). Pre-count message-expiry + media-candidate predicates
//   at 3650d cutoff must be 0 real rows.
//  sync: purge(now) in tenant ctx only (selector tenant-scoped;
//   scheduler/fanOut never called). Pre-count all 6 fixed-cutoff
//   predicates; any real match STOPs with counts, purge not called.
// Harness = writes-final4.js pattern (WORKER_MODE, MediaQueue
// stub, Bull root, fetch/email/SMS blocked+counted with
// internal sync-report allowlist, env-assert ON+cohort,
// wrong-tenant legs, cleanup finally, EVIDENCE lines, exit
// codes), with ONE deviation: a fresh Nest context per closure
// so one module's DI failure cannot kill the other four.
// Scoped SAFE legs only:
//  backup: repo-direct lifecycle (TenantBackupDrizzleRepository
//   is NOT a Nest provider — service constructs it; here built
//   from DATABASE_SERVICE, TenantBackupModule deliberately NOT
//   imported so no backup processor/queue/storage is touched).
//   NEVER service create/requestRestore/remove.
//  inbox: INTERNAL_NOTE (guard+quote), OUTBOUND vs DISCONNECTED
//   synthetic connection (Conflict, enqueue spy must stay 0),
//   link/unlink synthetic DISCONNECTED connection + synthetic
//   SalesChannelEntity. No template/heal/markSeen. Message
//   create itself is Prisma (inbox.claim-outbox OFF, separate).
//  sales-channel: STOP loud if any of 17 seed slugs missing
//   (never seed); else ensureDefaults() must be a no-op.
//   SourcePlatform is GLOBAL (no tenant_id): no wrong-tenant leg.
//  import: STOP loud if any of 7 statuses missing (never seed);
//   else private ensureStatuses() via bracket access, no-op.
//  provisioning: owner-read null leg only (synthetic email,
//   fetch delta 0) + rollback guard ONLY if business rows > 0.
//   NEVER bootstrap().
process.env.WORKER_MODE = process.env.WORKER_MODE || 'worker';
const REPLAY_PART_RAW = process.env.REPLAY_PART;
const REPLAY_PART = REPLAY_PART_RAW === undefined ? 0 : Number(REPLAY_PART_RAW);
if (REPLAY_PART_RAW !== undefined && ![1].includes(REPLAY_PART))
  throw new Error(`REPLAY_PART=${REPLAY_PART_RAW} invalid (want 1) — STOP`);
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
const { DatabaseModule, DATABASE_SERVICE } = require('./dist/src/database/database.module');
const { ClosureFlagsModule, CLOSURE_FLAGS } = require('./dist/src/database/flags/closure-flags.module');
const { runWithTenant } = require('./dist/src/tenancy/tenant-context');
const { randomUUID, createHash } = require('crypto');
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
// key, modulePath|null, moduleName|null (backup: no module, repo-direct)
const DEFS = [
 ['inbox.media-retention', 'inbox/inbox.module', 'InboxModule'],
 ['stores.sync-maintenance', 'stores/stores.module', 'StoresModule'],
];
const C = DEFS.map(([key, mp, mn]) => ({ key,
  env: key.toUpperCase().replace(/[^A-Z0-9]/g, '_'),
  mod: mp ? load(mp)[mn] : null }));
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
// Bull root (final4 pattern, replicates queue/queue.module.ts parsing).
// Fresh dynamic module per context (per-closure isolation).
const makeBullRoot = () => BullModule.forRootAsync({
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
const evidenceModuleFor = (c) => {
  class EvidenceModule {}
  Module({ imports:[makeBullRoot(),PrismaModule,PermissionsModule,ConfigStubModule,
    MediaQueueStubModule,CacheModule,FeatureFlagsModule,SecurityModule,StockModule,
    DatabaseModule,ClosureFlagsModule,...(c.mod?[c.mod]:[])] })(EvidenceModule);
  return EvidenceModule;
};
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
  out('part',{part:REPLAY_PART||'all',of:2,closures:C.map(c=>c.key),
    perClosureContext:true});
  const ctx={tenantId:TENANT,slug:SLUG};
  const wrongCtx={tenantId:randomUUID(),slug:'evidence-wrong'};
  let fail=false, fatal=false;
  const mem=(l)=>{const m=process.memoryUsage();
    out(l,{rssMB:Math.round(m.rss/1048576),heapUsedMB:Math.round(m.heapUsed/1048576)});};
  // Fetch blocked from the start; runner-phase targets are the
  // gate, context-init targets are reported separately (final4
  // installed the blocker after its single context creation).
  const sendCalls={email:0,sms:0};
  let fetchCalls=0, inRunner=false;
  const fetchTargets=[], initFetchTargets=[];
  global.fetch=async(...a)=>{ fetchCalls++;
    let t='unparseable';
    try{ const u=new URL(String(a[0]?.url??a[0])); t=u.host+u.pathname; }catch(e){}
    (inRunner?fetchTargets:initFetchTargets).push(t);
    throw new Error('REPLAY BLOCKED fetch'); };
  const call=(label,fn,ms=PROBE_TIMEOUT_MS)=>withTimeout(fn(),ms,label);
  const inCtx=(label,fn,ms)=>call(label,()=>runWithTenant(ctx,fn),ms);
  const inWrong=(label,fn)=>call(label,()=>runWithTenant(wrongCtx,fn));
  const assert=(cond,msg)=>{ if(!cond) throw new Error(msg); };
  const hash=(v)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');

  const RUNNERS = {
  'inbox.media-retention': async(c,app,prisma,state)=>{
    const { InboxMediaRetentionService }=load('inbox/inbox-media-retention.service');
    const svc=app.get(InboxMediaRetentionService,{strict:false});
    assert(svc,'InboxMediaRetentionService not resolvable — STOP');
    const DAYS=3650; // MAX_INBOX_MEDIA_RETENTION_DAYS
    const now=new Date();
    const cutoff=new Date(now.getTime()-DAYS*86400000);
    // GATE: exact predicates, real rows only (no synthetic yet).
    const pre=await inCtx(c.key+' pre-count',async()=>{
      const msg=await prisma.$queryRawUnsafe(
        `SELECT count(*)::int AS n FROM "InboxMessage"
         WHERE tenant_id=$1::uuid AND "createdAt"<($2::timestamptz AT TIME ZONE 'UTC')
           AND "mediaStatus"<>'EXPIRED'
           AND jsonb_typeof(metadata->'attachment')='object'
           AND jsonb_typeof(metadata->'attachment'->'url')='string'`,
        TENANT,cutoff.toISOString());
      const med=await prisma.$queryRawUnsafe(
        `SELECT count(*)::int AS n FROM "Media"
         WHERE tenant_id=$1::uuid AND "createdAt"<($2::timestamptz AT TIME ZONE 'UTC')
           AND (folder='' OR folder='inbox' OR folder LIKE 'inbox/%')
           AND ("uploadedBy"='staff' OR "uploadedBy" LIKE 'staff:%' OR "uploadedBy" LIKE 'visitor:%')
           AND (filename LIKE 'tenants/'||$1::text||'/%' OR filename LIKE 't/'||$1::text||'/%')`,
        TENANT,cutoff.toISOString());
      return {messages:msg[0].n,media:med[0].n,
        totalMessages:await prisma.inboxMessage.count(),
        totalMedia:await prisma.media.count()};
    });
    out(c.key+'-pre-count',{days:DAYS,cutoff:cutoff.toISOString(),...pre});
    assert(pre.messages===0&&pre.media===0,
      'STOP real rows match 3650d predicates '+JSON.stringify(pre)+' — sweep NOT called');
    // Seed synthetic far-past (2000) connection/conv/message/media.
    const ext='synthetic-'+S+'-'+randomUUID().slice(0,8);
    const past=new Date('2000-01-01T00:00:00Z');
    const key=`tenants/${TENANT}/inbox/synthetic-proof-${S}.jpg`;
    const url=`/api/files/${key}`;
    const ids={};
    const cleanup=async()=>{
      if(ids.msgId) await inCtx(c.key+' cleanup-msg',()=>
        prisma.inboxMessage.deleteMany({where:{id:ids.msgId}}));
      if(ids.mediaId) await inCtx(c.key+' cleanup-media',()=>
        prisma.media.deleteMany({where:{id:ids.mediaId}}));
      if(ids.convId) await inCtx(c.key+' cleanup-conv',()=>
        prisma.inboxConversation.deleteMany({where:{id:ids.convId}}));
      if(ids.connId) await inCtx(c.key+' cleanup-conn',()=>
        prisma.inboxChannelConnection.deleteMany({where:{id:ids.connId}}));
    };
    state.cleanupFns.push(cleanup);
    const conn=await inCtx(c.key+' seed-conn',()=>
      prisma.inboxChannelConnection.create({data:{tenantId:TENANT,
        channel:'MESSENGER',status:'DISCONNECTED',externalAccountId:ext,
        displayName:'Synthetic Proof '+S,metadata:{synthetic:S}},select:{id:true}}));
    ids.connId=conn.id;
    const conv=await inCtx(c.key+' seed-conv',()=>
      prisma.inboxConversation.create({data:{tenantId:TENANT,
        connectionId:conn.id,channel:'MESSENGER',externalThreadId:ext,
        status:'OPEN',customerName:'Synthetic Customer '+S},select:{id:true}}));
    ids.convId=conv.id;
    const media=await inCtx(c.key+' seed-media',()=>
      prisma.media.create({data:{tenantId:TENANT,filename:key,url,
        mimeType:'image/jpeg',size:1,folder:'inbox',uploadedBy:'staff',
        createdAt:past,updatedAt:past},select:{id:true}}));
    ids.mediaId=media.id; state.id=media.id;
    const msg=await inCtx(c.key+' seed-msg',()=>
      prisma.inboxMessage.create({data:{tenantId:TENANT,
        conversationId:conv.id,direction:'INBOUND',
        body:'synthetic retention '+S,status:'RECEIVED',
        metadata:{attachment:{url,mediaId:media.id},synthetic:S},
        createdAt:past,updatedAt:past},select:{id:true}}));
    ids.msgId=msg.id;
    const wrong=await inWrong(c.key+' wrong-tenant',async()=>({
      msg:await prisma.inboxMessage.findFirst({where:{id:msg.id},select:{id:true}}),
      media:await prisma.media.findFirst({where:{id:media.id},select:{id:true}})}));
    assert(!wrong.msg&&!wrong.media,'synthetic rows visible wrong tenant — LEAK');
    // Tenant-scoped sweep only; explicit max days; never runCleanup.
    const res=await inCtx(c.key+' expireForTenantDetailed',()=>
      svc.expireForTenantDetailed(TENANT,DAYS,now),120000);
    out(c.key+'-sweep',res);
    assert(res.messagesExpired===1,'messagesExpired must be 1, got '+res.messagesExpired);
    assert(res.mediaDeleted===1&&res.mediaDeleteFailed===0,
      'mediaDeleted must be 1/failed 0, got '+JSON.stringify(res));
    const msgAfter=await inCtx(c.key+' msg-readback',()=>
      prisma.inboxMessage.findFirst({where:{id:msg.id},
        select:{body:true,mediaStatus:true,metadata:true}}));
    assert(msgAfter&&msgAfter.mediaStatus==='EXPIRED'&&
      msgAfter.body==='synthetic retention '+S&&
      !(msgAfter.metadata&&msgAfter.metadata.attachment),
      'message expiry mismatch '+JSON.stringify(msgAfter));
    const mediaAfter=await inCtx(c.key+' media-readback',()=>
      prisma.media.count({where:{id:media.id}}));
    assert(mediaAfter===0,'synthetic media row remains');
    const post=await inCtx(c.key+' post-count',async()=>({
      totalMessages:await prisma.inboxMessage.count(),
      totalMedia:await prisma.media.count()}));
    assert(post.totalMessages===pre.totalMessages+1&&
      post.totalMedia===pre.totalMedia,
      'real counts changed '+JSON.stringify({pre,post}));
    await cleanup();
    out(c.key+'-result',{days:DAYS,messagesExpired:1,mediaDeleted:1,
      realCountsUnchanged:true,platformSetting:'not mutated (explicit days)'});
    state.done=true;
  },
  'stores.sync-maintenance': async(c,app,prisma,state)=>{
    const { SyncRetentionService }=load('stores/sync/sync-retention.service');
    const svc=app.get(SyncRetentionService,{strict:false});
    assert(svc,'SyncRetentionService not resolvable — STOP');
    const now=new Date();
    const DAY=86400000;
    const runCut=new Date(now.getTime()-30*DAY);
    const attCut=new Date(now.getTime()-90*DAY);
    // GATE: exact 6 predicates, real rows only.
    const pre=await inCtx(c.key+' pre-count',async()=>({
      items:await prisma.syncRunItem.count({where:{createdAt:{lt:runCut}}}),
      runs:await prisma.syncRun.count({where:{startedAt:{lt:runCut}}}),
      attempts:await prisma.syncAttempt.count({where:{createdAt:{lt:attCut}}}),
      issues:await prisma.storeSyncIssue.count({where:{
        status:{in:['RESOLVED','IGNORED']},
        OR:[{resolvedAt:{lt:attCut}},{resolvedAt:null,lastSeenAt:{lt:attCut}}]}}),
      deliveries:await prisma.storeWebhookDelivery.count({where:{lastSeenAt:{lt:runCut}}}),
      healthChecks:await prisma.storeHealthCheck.count({where:{checkedAt:{lt:runCut}}}),
    }));
    out(c.key+'-pre-count',{runCutoff:runCut.toISOString(),
      attemptCutoff:attCut.toISOString(),...pre});
    const realTotal=Object.values(pre).reduce((a,b)=>a+b,0);
    assert(realTotal===0,
      'STOP real rows match purge predicates '+JSON.stringify(pre)+' — purge NOT called');
    const totals=async(label)=>inCtx(label,async()=>({
      items:await prisma.syncRunItem.count(),
      runs:await prisma.syncRun.count(),
      attempts:await prisma.syncAttempt.count(),
      issues:await prisma.storeSyncIssue.count(),
      deliveries:await prisma.storeWebhookDelivery.count(),
      healthChecks:await prisma.storeHealthCheck.count()}));
    const preTotals=await totals(c.key+' pre-totals');
    // Seed synthetic aged rows in all 6 tables.
    const past=new Date('2000-01-01T00:00:00Z');
    const ids={};
    const cleanup=async()=>{
      // Audit run created by purge() is synthetic too: delete by cid.
      await inCtx(c.key+' cleanup-audit',()=>
        prisma.syncRun.deleteMany({where:{correlationId:ids.cid}}));
      if(ids.itemId) await inCtx(c.key+' cleanup-item',()=>
        prisma.syncRunItem.deleteMany({where:{id:ids.itemId}}));
      if(ids.attemptId) await inCtx(c.key+' cleanup-attempt',()=>
        prisma.syncAttempt.deleteMany({where:{id:ids.attemptId}}));
      if(ids.issueId) await inCtx(c.key+' cleanup-issue',()=>
        prisma.storeSyncIssue.deleteMany({where:{id:ids.issueId}}));
      if(ids.deliveryId) await inCtx(c.key+' cleanup-delivery',()=>
        prisma.storeWebhookDelivery.deleteMany({where:{id:ids.deliveryId}}));
      if(ids.healthId) await inCtx(c.key+' cleanup-health',()=>
        prisma.storeHealthCheck.deleteMany({where:{id:ids.healthId}}));
      if(ids.runId) await inCtx(c.key+' cleanup-run',()=>
        prisma.syncRun.deleteMany({where:{id:ids.runId}}));
      if(ids.storeId) await inCtx(c.key+' cleanup-store',()=>
        prisma.store.deleteMany({where:{id:ids.storeId}}));
    };
    ids.cid='synthetic-proof-'+S;
    state.cleanupFns.push(cleanup);
    const store=await inCtx(c.key+' seed-store',()=>
      prisma.store.create({data:{tenantId:TENANT,kind:'CUSTOM',
        name:'Synth Store '+S,status:'DISCONNECTED',
        healthState:'DISCONNECTED',autoSyncEnabled:false},select:{id:true}}));
    ids.storeId=store.id; state.id=store.id;
    const run=await inCtx(c.key+' seed-run',()=>
      prisma.syncRun.create({data:{tenantId:TENANT,scope:'MAINTENANCE',
        triggerType:'SYSTEM',status:'SUCCESS',storeId:store.id,
        correlationId:'synthetic-seed-'+S,startedAt:past,createdAt:past},
        select:{id:true}}));
    ids.runId=run.id;
    const item=await inCtx(c.key+' seed-item',()=>
      prisma.syncRunItem.create({data:{tenantId:TENANT,runId:run.id,
        storeId:store.id,objectType:'PRODUCT',status:'SUCCESS',
        createdAt:past},select:{id:true}}));
    ids.itemId=item.id;
    const attempt=await inCtx(c.key+' seed-attempt',()=>
      prisma.syncAttempt.create({data:{tenantId:TENANT,runId:run.id,
        storeId:store.id,objectType:'PRODUCT',
        objectKey:'synthetic:'+S,status:'SUCCESS',createdAt:past},
        select:{id:true}}));
    ids.attemptId=attempt.id;
    const issue=await inCtx(c.key+' seed-issue',()=>
      prisma.storeSyncIssue.create({data:{tenantId:TENANT,storeId:store.id,
        code:'SYNTHETIC_PROOF',objectType:'PRODUCT',objectKey:'synthetic:'+S,
        message:'synthetic proof '+S,status:'RESOLVED',resolvedAt:past},
        select:{id:true}}));
    ids.issueId=issue.id;
    // lastSeenAt is @updatedAt: seed then backdate via raw SQL.
    const delivery=await inCtx(c.key+' seed-delivery',()=>
      prisma.storeWebhookDelivery.create({data:{tenantId:TENANT,
        storeId:store.id,deliveryKey:'synthetic-proof-'+S+'-'+randomUUID()},
        select:{id:true}}));
    ids.deliveryId=delivery.id;
    await inCtx(c.key+' backdate-delivery',()=>
      prisma.$executeRawUnsafe(
        `UPDATE "StoreWebhookDelivery" SET "lastSeenAt"=$2::timestamptz AT TIME ZONE 'UTC'
         WHERE tenant_id=$1::uuid AND id=$3`,TENANT,past.toISOString(),delivery.id));
    await inCtx(c.key+' backdate-issue',()=>
      prisma.$executeRawUnsafe(
        `UPDATE "StoreSyncIssue" SET "lastSeenAt"=$2::timestamptz AT TIME ZONE 'UTC'
         WHERE tenant_id=$1::uuid AND id=$3`,TENANT,past.toISOString(),issue.id));
    const health=await inCtx(c.key+' seed-health',()=>
      prisma.storeHealthCheck.create({data:{tenantId:TENANT,storeId:store.id,
        state:'DISCONNECTED',reason:'synthetic-proof',checkedAt:past},
        select:{id:true}}));
    ids.healthId=health.id;
    const wrong=await inWrong(c.key+' wrong-tenant',async()=>({
      store:await prisma.store.findFirst({where:{id:store.id},select:{id:true}}),
      run:await prisma.syncRun.findFirst({where:{id:run.id},select:{id:true}})}));
    assert(!wrong.store&&!wrong.run,'synthetic rows visible wrong tenant — LEAK');
    // Tenant-context purge only; never scheduler/fanOut.
    const res=await inCtx(c.key+' purge',()=>svc.purge(now,ids.cid),120000);
    out(c.key+'-purge',res);
    assert(!res.deferred,'purge deferred (restore blocked) — STOP');
    assert(res.items===1&&res.runs===1&&res.attempts===1&&
      res.issues===1&&res.deliveries===1&&res.healthChecks===1,
      'purge counts must be 1 each, got '+JSON.stringify(res));
    const left=await inCtx(c.key+' left-count',async()=>({
      item:await prisma.syncRunItem.count({where:{id:item.id}}),
      run:await prisma.syncRun.count({where:{id:run.id}}),
      attempt:await prisma.syncAttempt.count({where:{id:attempt.id}}),
      issue:await prisma.storeSyncIssue.count({where:{id:issue.id}}),
      delivery:await prisma.storeWebhookDelivery.count({where:{id:delivery.id}}),
      health:await prisma.storeHealthCheck.count({where:{id:health.id}}),
      audit:await prisma.syncRun.count({where:{correlationId:ids.cid,
        status:'SUCCESS',scope:'MAINTENANCE'}})}));
    assert(left.item+left.run+left.attempt+left.issue+left.delivery+left.health===0,
      'synthetic rows remain '+JSON.stringify(left));
    assert(left.audit===1,'audit run missing '+JSON.stringify(left));
    await cleanup();
    const postTotals=await totals(c.key+' post-totals');
    assert(JSON.stringify(postTotals)===JSON.stringify(preTotals),
      'real totals changed '+JSON.stringify({preTotals,postTotals}));
    out(c.key+'-result',{purged:res,auditRun:'SUCCESS then cleaned',
      realTotalsUnchanged:true});
    state.done=true;
  },
  };

  for(const c of C){
    out('start',{key:c.key,part:REPLAY_PART||'all',ts:new Date().toISOString()});
    const state={id:null,done:false,cleanupFns:[]};
    let app=null, prisma=null;
    try{
      app=await withTimeout(
        NestFactory.createApplicationContext(evidenceModuleFor(c),
          {logger:['warn','error']}),
        CONTEXT_TIMEOUT_MS,c.key+' context-creation');
      prisma=app.get(PrismaService,{strict:false});
      try{ const ent=app.get(TenantEntitlementsService,{strict:false});
        ent.canUse=()=>true; out(c.key+' entitlements-stub','canUse=()=>true replay-only');
      }catch(e){ out(c.key+' entitlements-stub-FAILED',String(e?.message||e).slice(0,160)); }
      try{ const { FeatureFlagsService }=require('@ecomate/feature-flags');
        const ff=app.get(FeatureFlagsService,{strict:false});
        if(ff) { ff.canUse=()=>true; out(c.key+' featureflags-stub','canUse=()=>true replay-only'); }
      }catch(e){ out(c.key+' featureflags-stub-FAILED',String(e?.message||e).slice(0,160)); }
      try{ const eq=app.get(EmailQueueService,{strict:false});
        eq.send=async()=>{ sendCalls.email++; throw new Error('REPLAY BLOCKED emailQueue.send'); };
      }catch(e){ out(c.key+' email-spy-FAILED',String(e?.message||e).slice(0,120)); }
      try{ const { OrderSmsService }=load('order-sms/order-sms.service');
        const os=app.get(OrderSmsService,{strict:false});
        if(os) os.enqueueForTransition=async()=>{ sendCalls.sms++;
          throw new Error('REPLAY BLOCKED orderSms.enqueueForTransition'); };
      }catch(e){ out(c.key+' sms-spy-FAILED',String(e?.message||e).slice(0,120)); }
      inRunner=true;
      await RUNNERS[c.key](c,app,prisma,state);
      inRunner=false;
      out(c.key+'-gate',{pass:true});
      state.done=true;
    }catch(e){
      inRunner=false;
      out('FAIL',c.key+' '+String(e?.message||e).slice(0,240)); fail=true;
      if(isTimeout(e)) fatal=true;
    }finally{
      if(!state.done){
        inRunner=true;
        for(const fn of state.cleanupFns.reverse()){
          try{ await fn(); }catch(e){ out(c.key+'-cleanup-fn-error',String(e?.message||e).slice(0,160)); }
        }
        inRunner=false;
      }
      if(app){
        try{ await withTimeout(app.close(),CLOSE_TIMEOUT_MS,c.key+' app-close'); }
        catch(e){ out(c.key+' close-error',String(e?.message||e).slice(0,160)); }
      }
      mem(c.key+'-memory');
    }
  }
  out('no-send',{email:sendCalls.email,sms:sendCalls.sms,fetch:fetchCalls,
    fetchTargets,initFetchTargets,mediaQueueCalls:mediaQueueCalls.length});
  const externalFetch=fetchTargets.filter(t=>!/^staging-saas-api:4100\/api\/internal\/external-stores\/[0-9a-f-]+\/sync-report$/.test(t));
  const externalInitFetch=initFetchTargets.filter(t=>!/^staging-saas-api:4100\/api\/internal\/external-stores\/[0-9a-f-]+\/sync-report$/.test(t));
  if(externalInitFetch.length)
    out('init-fetch-WARN',{targets:externalInitFetch,
      note:'context-init fetches blocked; not runner sends (final4 did not count init)'});
  if(sendCalls.email||sendCalls.sms||externalFetch.length) fail=true;
  console.log(fail?'EVIDENCE FAIL part='+(REPLAY_PART||'all')+' closures='+C.length
    :'EVIDENCE DONE PASS part='+(REPLAY_PART||'all')+' closures='+C.length);
  process.exit(fatal?1:(fail?2:0));
})().catch(e=>{console.error('EVIDENCE FAILED',String(e?.stack||e).slice(0,500));process.exit(1);});
