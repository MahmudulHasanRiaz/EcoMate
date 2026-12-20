// Writes synthetic proof, final 5 closures: tenant-backup.jobs,
// inbox.residue-ops, sales-channel.writes,
// import.ensure-statuses, provisioning.tenant-bootstrap.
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
 ['tenant-backup.jobs', null, null],
 ['inbox.residue-ops', 'inbox/inbox.module', 'InboxModule'],
 ['sales-channel.writes', 'sales-channel/sales-channel.module', 'SalesChannelModule'],
 ['import.ensure-statuses', 'import/import.module', 'ImportModule'],
 ['provisioning.tenant-bootstrap', 'provisioning/provisioning.module', 'ProvisioningModule'],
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
  out('part',{part:REPLAY_PART||'all',of:5,closures:C.map(c=>c.key),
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
  'tenant-backup.jobs': async(c,app,prisma,state)=>{
    const { TenantBackupDrizzleRepository, selectTenantBackupJobs } =
      load('tenant-backup/tenant-backup-drizzle.repository');
    const database=app.get(DATABASE_SERVICE,{strict:false});
    const flags=app.get(CLOSURE_FLAGS,{strict:false});
    assert(database,'DATABASE_SERVICE not resolvable — STOP');
    const repo=new TenantBackupDrizzleRepository(database);
    const sel=await inCtx(c.key+' selector',async()=>
      selectTenantBackupJobs(flags,repo));
    assert(sel&&sel.tenantId===TENANT,
      'selector null in tenant ctx — closure not engaging, STOP');
    // Precondition: no visible active job (would block createJob
    // and must never be disturbed).
    const active=await inCtx(c.key+' pre-active',()=>
      prisma.backupJob.findMany({
        where:{status:{in:['pending','running','restoring']}},
        select:{id:true,type:true,status:true,manifest:true}}));
    const visibleActive=active.filter(r=>
      ['manual','tenant_snapshot'].includes(r.type)&&r.manifest!=null);
    out(c.key+'-pre-active',{visible:visibleActive.map(r=>({id:r.id,status:r.status}))});
    assert(visibleActive.length===0,
      'STOP visible active BackupJob exists — refusing to run: '+
      JSON.stringify(visibleActive.map(r=>r.id)));
    const marker='synthetic-proof-'+S;
    const manifest={format:'synthetic-proof',version:0,pending:true,synthetic:marker};
    let jobId=null;
    const cleanup=async()=>{
      if(!jobId) return;
      await inCtx(c.key+' cleanup',()=>
        prisma.backupJob.deleteMany({where:{id:jobId}}));
    };
    state.cleanupFns.push(cleanup);
    const job=await inCtx(c.key+' createJob',()=>repo.createJob(TENANT,{
      scope:'db_only',createdBy:null,
      expiresAt:new Date(Date.now()+3600e3),manifest}));
    assert(job&&job.id&&job.status==='pending'&&job.type==='manual',
      'createJob mismatch '+JSON.stringify(job&&{id:job.id,status:job.status,type:job.type}));
    jobId=job.id; state.id=jobId;
    const second=await inCtx(c.key+' createJob-second',()=>repo.createJob(TENANT,{
      scope:'db_only',createdBy:null,
      expiresAt:new Date(Date.now()+3600e3),manifest}));
    assert(second===null,'second createJob must return null (active exists)');
    const wrong=await inCtx(c.key+' wrong-tenant-getRow',()=>
      repo.getRow(wrongCtx.tenantId,jobId));
    assert(wrong===null,'getRow visible under wrong tenant — LEAK');
    const claim1=await inCtx(c.key+' claimRunBackup',()=>
      repo.claimRunBackup(TENANT,jobId,new Date()));
    assert(claim1===true,'claimRunBackup must be true');
    const claim2=await inCtx(c.key+' claimRunBackup-repeat',()=>
      repo.claimRunBackup(TENANT,jobId,new Date()));
    assert(claim2===false,'claimRunBackup repeat must be false (CAS)');
    await inCtx(c.key+' setProgress',()=>
      repo.setProgress(TENANT,jobId,42,'synthetic-proof'));
    const prog=await inCtx(c.key+' progress-readback',()=>
      repo.getRow(TENANT,jobId));
    assert(prog&&prog.status==='running'&&prog.progress===42&&
      prog.stage==='synthetic-proof',
      'setProgress mismatch '+JSON.stringify(prog&&{status:prog.status,progress:prog.progress,stage:prog.stage}));
    const fileKey='synthetic-proof/'+S+'/never-uploaded.archive';
    await inCtx(c.key+' completeExport',()=>repo.completeExport(TENANT,jobId,{
      fileKey,fileSize:123n,checksum:'synthetic-'+S,dbDumpSize:100n,
      filesSize:null,manifest:{...manifest,pending:false},
      completedAt:new Date()}));
    const done=await inCtx(c.key+' complete-readback',()=>
      repo.getRow(TENANT,jobId));
    assert(done&&done.status==='completed'&&done.progress===100&&
      done.fileKey===fileKey&&String(done.fileSize)==='123',
      'completeExport mismatch '+JSON.stringify(done&&{status:done.status,progress:done.progress,fileKey:done.fileKey,fileSize:String(done.fileSize)}));
    const restore1=await inCtx(c.key+' claimRestore',()=>
      repo.claimRestore(TENANT,jobId));
    assert(restore1==='ok','claimRestore must be ok, got '+restore1);
    const restore2=await inCtx(c.key+' claimRestore-repeat',()=>
      repo.claimRestore(TENANT,jobId));
    assert(restore2==='active','claimRestore repeat must be active, got '+restore2);
    await inCtx(c.key+' failRestore',()=>
      repo.failRestore(TENANT,jobId,'synthetic-proof restore abort '+S));
    const back=await inCtx(c.key+' failRestore-readback',()=>
      repo.getRow(TENANT,jobId));
    assert(back&&back.status==='completed',
      'failRestore must return to completed, got '+(back&&back.status));
    const del1=await inCtx(c.key+' deleteJob',()=>repo.deleteJob(TENANT,jobId));
    assert(del1===true,'deleteJob must be true');
    const del2=await inCtx(c.key+' deleteJob-repeat',()=>repo.deleteJob(TENANT,jobId));
    assert(del2===false,'deleteJob repeat must be false');
    const markerRows=await inCtx(c.key+' marker-rows',()=>
      prisma.backupJob.count({where:{manifest:{path:['synthetic'],equals:marker}}}));
    assert(markerRows===0,'marker rows remain: '+markerRows);
    jobId=null;
    out(c.key+'-result',{lifecycle:'create/null/wrong-tenant/claim/cas/progress/complete/restore/active/fail-back/delete/repeat-false',markerRows});
    state.done=true;
  },
  'inbox.residue-ops': async(c,app,prisma,state)=>{
    const { InboxService }=load('inbox/inbox.service');
    const { InboxChannelsService }=load('inbox/inbox-channels.service');
    const inbox=app.get(InboxService,{strict:false});
    const channels=app.get(InboxChannelsService,{strict:false});
    assert(inbox&&channels,'Inbox services not resolvable — STOP');
    // Enqueue spy: any outbound enqueue attempt throws + counts.
    let enqueueCalls=0;
    inbox.enqueueOutbound=async()=>{ enqueueCalls++;
      throw new Error('REPLAY BLOCKED inbox.enqueueOutbound'); };
    const ext='synthetic-'+S+'-'+randomUUID().slice(0,8);
    const ids={};
    const cleanup=async()=>{
      // Synthetic ids only; audit rows keyed by connection id.
      if(ids.connId) await inCtx(c.key+' cleanup-audit',()=>
        prisma.inboxAuditLog.deleteMany({where:{entityId:ids.connId}}));
      if(ids.convId) await inCtx(c.key+' cleanup-messages',()=>
        prisma.inboxMessage.deleteMany({where:{conversationId:ids.convId}}));
      if(ids.convId) await inCtx(c.key+' cleanup-conv',()=>
        prisma.inboxConversation.deleteMany({where:{id:ids.convId}}));
      if(ids.connId) await inCtx(c.key+' cleanup-conn',()=>
        prisma.inboxChannelConnection.deleteMany({where:{id:ids.connId}}));
      if(ids.entityId) await inCtx(c.key+' cleanup-entity',()=>
        prisma.salesChannelEntity.deleteMany({where:{id:ids.entityId}}));
    };
    state.cleanupFns.push(cleanup);
    const conn=await inCtx(c.key+' seed-conn',()=>
      prisma.inboxChannelConnection.create({data:{tenantId:TENANT,
        channel:'MESSENGER',status:'DISCONNECTED',externalAccountId:ext,
        displayName:'Synthetic Proof '+S,metadata:{synthetic:S}},
        select:{id:true}}));
    ids.connId=conn.id;
    const entity=await inCtx(c.key+' seed-entity',()=>
      prisma.salesChannelEntity.create({data:{tenantId:TENANT,
        channel:'MESSAGING',platform:'facebook',
        name:'Synthetic Proof '+S,isActive:true},select:{id:true}}));
    ids.entityId=entity.id;
    const conv=await inCtx(c.key+' seed-conv',()=>
      prisma.inboxConversation.create({data:{tenantId:TENANT,
        connectionId:conn.id,channel:'MESSENGER',
        externalThreadId:ext,status:'OPEN',
        customerName:'Synthetic Customer '+S},select:{id:true}}));
    ids.convId=conv.id; state.id=conv.id;
    const seedBody='synthetic inbound '+S;
    const seedMsg=await inCtx(c.key+' seed-msg',()=>
      prisma.inboxMessage.create({data:{tenantId:TENANT,
        conversationId:conv.id,direction:'INBOUND',body:seedBody,
        status:'RECEIVED'},select:{id:true}}));
    // Wrong-tenant invisibility of all synthetic rows.
    const wrong=await inWrong(c.key+' wrong-tenant',async()=>({
      conn:await prisma.inboxChannelConnection.findFirst({where:{id:conn.id},select:{id:true}}),
      conv:await prisma.inboxConversation.findFirst({where:{id:conv.id},select:{id:true}}),
      entity:await prisma.salesChannelEntity.findFirst({where:{id:entity.id},select:{id:true}}),
    }));
    assert(!wrong.conn&&!wrong.conv&&!wrong.entity,
      'synthetic inbox rows visible in wrong tenant — LEAK');
    // Leg 1: INTERNAL_NOTE with quote (guard + resolveQuote).
    const note=await inCtx(c.key+' postMessage-note',()=>
      inbox.postMessage(conv.id,{direction:'INTERNAL_NOTE',
        body:'synthetic note '+S,replyToMessageId:seedMsg.id}));
    assert(note&&note.direction==='INTERNAL_NOTE'&&note.status==='RECORDED',
      'note mismatch '+JSON.stringify(note&&{direction:note.direction,status:note.status}));
    const noteRow=await inCtx(c.key+' note-readback',()=>
      prisma.inboxMessage.findFirst({where:{id:note.id},
        select:{replyToMessageId:true,quotedBody:true,quotedDirection:true,quotedSenderLabel:true}}));
    assert(noteRow&&noteRow.replyToMessageId===seedMsg.id&&
      noteRow.quotedBody===seedBody&&noteRow.quotedDirection==='INBOUND',
      'quote snapshot mismatch '+JSON.stringify(noteRow));
    assert(enqueueCalls===0,'INTERNAL_NOTE enqueued outbound');
    // Leg 2: OUTBOUND vs DISCONNECTED -> Conflict, no row, no enqueue.
    const before=await inCtx(c.key+' msg-count-before',()=>
      prisma.inboxMessage.count({where:{conversationId:conv.id}}));
    let threw=false,errStatus=null,errMsg=null;
    try{ await inCtx(c.key+' postMessage-outbound',()=>
      inbox.postMessage(conv.id,{direction:'OUTBOUND',
        body:'synthetic outbound must not send '+S})); }
    catch(e){ if(isTimeout(e)) throw e; threw=true;
      errStatus=e?.status??e?.getStatus?.()??null;
      errMsg=String(e?.message||e).slice(0,200); }
    out(c.key+'-outbound-conflict',{threw,errStatus,errMsg,enqueueCalls});
    assert(threw&&errStatus===409,
      'OUTBOUND to DISCONNECTED must Conflict(409), got status='+errStatus+' msg='+errMsg);
    assert(enqueueCalls===0,'OUTBOUND conflict leg enqueued — SEND RISK');
    const after=await inCtx(c.key+' msg-count-after',()=>
      prisma.inboxMessage.count({where:{conversationId:conv.id}}));
    assert(after===before,'OUTBOUND conflict created a message row');
    // Leg 3: link then unlink synthetic entity (whole-op + audit).
    await inCtx(c.key+' link',()=>
      channels.linkConnectionEntity(conn.id,entity.id));
    const linked=await inCtx(c.key+' link-readback',()=>
      prisma.inboxChannelConnection.findFirst({where:{id:conn.id},
        select:{salesChannelEntityId:true,status:true}}));
    assert(linked&&linked.salesChannelEntityId===entity.id&&
      linked.status==='DISCONNECTED',
      'link mismatch '+JSON.stringify(linked));
    await inCtx(c.key+' unlink',()=>
      channels.linkConnectionEntity(conn.id,null));
    const unlinked=await inCtx(c.key+' unlink-readback',()=>
      prisma.inboxChannelConnection.findFirst({where:{id:conn.id},
        select:{salesChannelEntityId:true}}));
    assert(unlinked&&unlinked.salesChannelEntityId===null,
      'unlink mismatch '+JSON.stringify(unlinked));
    const audits=await inCtx(c.key+' audit-readback',()=>
      prisma.inboxAuditLog.findMany({where:{entityId:conn.id},
        select:{action:true},orderBy:{createdAt:'asc'}}));
    assert(JSON.stringify(audits.map(a=>a.action))===
      JSON.stringify(['channel.entity_link','channel.entity_unlink']),
      'audit rows mismatch '+JSON.stringify(audits));
    await cleanup();
    const left=await inCtx(c.key+' cleanup-verify',async()=>({
      conn:await prisma.inboxChannelConnection.count({where:{id:conn.id}}),
      conv:await prisma.inboxConversation.count({where:{id:conv.id}}),
      entity:await prisma.salesChannelEntity.count({where:{id:entity.id}}),
      audit:await prisma.inboxAuditLog.count({where:{entityId:conn.id}}),
      msgs:await prisma.inboxMessage.count({where:{conversationId:conv.id}}),
    }));
    assert(Object.values(left).every(n=>n===0),
      'cleanup left rows '+JSON.stringify(left));
    out(c.key+'-result',{note:'RECORDED+quote',outbound:'409/no-enqueue/no-row',
      link:'link+unlink+audit',enqueueCalls,cleanup:left});
    state.done=true;
  },
  'sales-channel.writes': async(c,app,prisma,state)=>{
    const { SourcePlatformsService }=load('sales-channel/source-platforms.service');
    const { SOURCE_PLATFORM_SEEDS }=load('sales-channel/sales-channel.constants');
    const svc=app.get(SourcePlatformsService,{strict:false});
    assert(svc,'SourcePlatformsService not resolvable — STOP');
    assert(SOURCE_PLATFORM_SEEDS.length===17,
      'seed count changed: '+SOURCE_PLATFORM_SEEDS.length+' (expected 17) — STOP');
    const slugs=SOURCE_PLATFORM_SEEDS.map(s=>s.slug);
    const snapshot=async(label)=>{
      const rows=await inCtx(label,()=>
        prisma.sourcePlatform.findMany({orderBy:{slug:'asc'},
          select:{slug:true,displayName:true,enabled:true,
            capabilities:true,sortOrder:true,updatedAt:true}}));
      return {count:rows.length,hash:hash(rows),slugs:rows.map(r=>r.slug)};
    };
    const pre=await snapshot(c.key+' pre-snapshot');
    const missing=slugs.filter(s=>!pre.slugs.includes(s));
    out(c.key+'-precheck',{seedSlugs:slugs.length,present:slugs.length-missing.length,
      missing,totalRows:pre.count});
    assert(missing.length===0,
      'STOP seed slugs missing '+JSON.stringify(missing)+
      ' — ensureDefaults NOT called (would seed global rows)');
    await inCtx(c.key+' ensureDefaults',()=>svc.ensureDefaults());
    const post=await snapshot(c.key+' post-snapshot');
    assert(post.count===pre.count&&post.hash===pre.hash,
      `ensureDefaults changed global rows count ${pre.count}->${post.count} hash ${pre.hash}->${post.hash}`);
    out(c.key+'-result',{noop:true,count:post.count,hash:post.hash,
      wrongTenant:'n/a SourcePlatform global (no tenant_id)'});
    state.done=true;
  },
  'import.ensure-statuses': async(c,app,prisma,state)=>{
    const { OrderImportService }=load('import/order-import.service');
    const svc=app.get(OrderImportService,{strict:false});
    assert(svc,'OrderImportService not resolvable — STOP');
    const wanted=['Pending','Hold','Confirmed','Shipping','Delivered','Returned','Cancelled'];
    const snapshot=async(label)=>{
      const rows=await inCtx(label,()=>
        prisma.orderStatus.findMany({orderBy:{name:'asc'},
          select:{id:true,name:true}}));
      return rows;
    };
    const pre=await snapshot(c.key+' pre-snapshot');
    const preByName=new Map(pre.map(r=>[r.name,r.id]));
    const missing=wanted.filter(n=>!preByName.has(n));
    out(c.key+'-precheck',{wanted,missing,totalRows:pre.length});
    assert(missing.length===0,
      'STOP statuses missing '+JSON.stringify(missing)+
      ' — ensureStatuses NOT called (would seed tenant rows)');
    // ensureStatuses is private in TS; bracket access in JS.
    assert(typeof svc['ensureStatuses']==='function',
      'ensureStatuses not accessible via bracket — STOP');
    const nameToId=await inCtx(c.key+' ensureStatuses',()=>
      svc['ensureStatuses']());
    const post=await snapshot(c.key+' post-snapshot');
    assert(JSON.stringify(post)===JSON.stringify(pre),
      'ensureStatuses changed OrderStatus rows');
    for(const n of wanted)
      assert(nameToId.get(n)===preByName.get(n),
        `status id mismatch ${n}: ${nameToId.get(n)} != ${preByName.get(n)}`);
    out(c.key+'-result',{access:'bracket svc[ensureStatuses] (private)',
      created:'[] (snapshot identical, ids unchanged)',count:post.length});
    state.done=true;
  },
  'provisioning.tenant-bootstrap': async(c,app,prisma,state)=>{
    const { TenantOwnerService }=load('provisioning/tenant-owner.service');
    const { TenantBootstrapService }=load('provisioning/tenant-bootstrap.service');
    const owner=app.get(TenantOwnerService,{strict:false});
    const bootstrapSvc=app.get(TenantBootstrapService,{strict:false});
    assert(owner&&bootstrapSvc,'Provisioning services not resolvable — STOP');
    // Owner-read null leg: synthetic email, tenant ctx REQUIRED
    // (selector is context-less->Prisma otherwise). No user row
    // => central reset never fires; fetch delta must stay 0.
    const email='closure-proof-'+S+'-'+randomUUID().slice(0,8)+'@example.invalid';
    const fetchBefore=fetchCalls;
    const res=await inCtx(c.key+' sendPasswordReset-null',()=>
      owner.sendPasswordReset({tenantId:TENANT,slug:SLUG,email}));
    assert(res&&res.sent===true,'sendPasswordReset must return sent:true');
    assert(fetchCalls===fetchBefore,
      `owner-read leg fetched (${fetchBefore}->${fetchCalls}) — send risk`);
    out(c.key+'-owner-read',{sent:true,email,fetchDelta:0});
    // Rollback guard leg ONLY with business data present.
    const biz=await inCtx(c.key+' business-counts',async()=>({
      orders:await prisma.order.count(),
      products:await prisma.product.count(),
      employees:await prisma.employee.count(),
    }));
    out(c.key+'-business-counts',biz);
    if(biz.orders+biz.products+biz.employees===0){
      out(c.key+'-rollback-SKIPPED',
        'STOP-SKIP business counts all zero — rollback would DELETE seed; leg not called');
      state.done=true;
      return;
    }
    const seedModels=['cmsPage','emailTemplate','accessPreset','paymentGateway',
      'orderStatusTransition','orderStatus','systemSetting','storeLocation',
      'warehouse','userProfile'];
    const seedCounts=async(label)=>{
      const counts={};
      for(const m of seedModels)
        counts[m]=await inCtx(label+' '+m,()=>prisma[m].count());
      return counts;
    };
    const pre=await seedCounts(c.key+' seed-pre');
    let threw=false,errStatus=null,errMsg=null;
    try{ await inCtx(c.key+' rollback-guard',()=>
      bootstrapSvc.rollback({tenantId:TENANT,slug:SLUG})); }
    catch(e){ if(isTimeout(e)) throw e; threw=true;
      errStatus=e?.status??e?.getStatus?.()??null;
      errMsg=String(e?.message||e).slice(0,200); }
    out(c.key+'-rollback-guard',{threw,errStatus,errMsg});
    assert(threw&&errStatus===409,
      'rollback must be blocked 409, got status='+errStatus+' msg='+errMsg);
    const post=await seedCounts(c.key+' seed-post');
    assert(JSON.stringify(post)===JSON.stringify(pre),
      'rollback guard changed seed counts '+JSON.stringify({pre,post}));
    out(c.key+'-result',{ownerRead:'null/sent/fetch0',rollback:'409/seed-unchanged',seedCounts:pre});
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
