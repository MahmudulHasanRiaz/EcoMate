// Writes synthetic proof, final 4 closures: security.writes,
// entitlements.writes, reconciliation.writes,
// reconciliation.run-claim. Harness = writes-final3.js pattern.
// Synthetic rows only, test tenant, snapshot/exact-restore for
// real config touched, wrong-tenant visibility legs, cleanup
// synthetic ids only in finally. Fetch/email/SMS blocked+
// counted (internal staging-saas-api sync-report allowlisted).
// security: retention-policy upsert snapshot->37/11->restore
// exact; processor event (unique synthetic eventType isolates
// aggregates) + dedup replay, counts stay 1.
// entitlements: gauge 2099-01-15 snapshot/restore, bytes =
// live media SUM, rerun overwrites never doubles; SWU bucket
// same date exact counters, second flush no-op.
// reconciliation: apply(rowIds=[]) proves claim+finish legs
// ONLY (zero rows applied; backupId is a synthetic string
// recorded on the run row, nothing applied => nothing to
// restore; NOT a real restore-tested backup proof). Guards:
// STOP loud if any pre-existing RUNNING run (stale sweep
// would touch real data); conflict leg via synthetic fresh
// RUNNING; stale-sweep leg via synthetic stale RUNNING only.
// Finder report inside apply() is tenant-wide READ (twice).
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
const { runWithTenant } = require('./dist/src/tenancy/tenant-context');
const { randomUUID } = require('crypto');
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
// key, modulePath, moduleName, servicePath, serviceName, prismaModel
const DEFS = [
 ['security.writes','security-dashboard/security-dashboard.module','SecurityDashboardModule','security-dashboard/services/dashboard-query.service','DashboardQueryService','securityEvent'],
 ['entitlements.writes','entitlements/entitlements.module','EntitlementsModule','entitlements/storage-gauge/storage-gauge.service','StorageGaugeService','storageDailyGauge'],
 ['reconciliation.writes','inventory/inventory.module','InventoryModule','reconciliation/reconciliation-apply.service','ReconciliationApplyService','reconciliationRun'],
 ['reconciliation.run-claim','inventory/inventory.module','InventoryModule','reconciliation/reconciliation-apply.service','ReconciliationApplyService','reconciliationRun'],
];
const SELECTED = DEFS;
const modSeen = new Set();
const MODULES = [];
for (const d of SELECTED) if (!modSeen.has(d[1])) { modSeen.add(d[1]); MODULES.push(load(d[1])[d[2]]); }
const C = SELECTED.map(([key,mp,mn,sp,sn,model])=>({key,
 env:key.toUpperCase().replace(/[^A-Z0-9]/g,'_'),svc:load(sp)[sn],model}));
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
// Bull root (final3 pattern, replicates queue/queue.module.ts parsing).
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
Module({ imports:[bullRootModule,PrismaModule,PermissionsModule,ConfigStubModule,MediaQueueStubModule,CacheModule,FeatureFlagsModule,SecurityModule,StockModule,...MODULES] })(EvidenceModule);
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
  out('part',{part:REPLAY_PART||'all',of:4,closures:C.map(c=>c.key)});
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
  try{ const ent=app.get(TenantEntitlementsService,{strict:false});
    ent.canUse=()=>true; out('entitlements-stub','canUse=()=>true replay-only');
  }catch(e){ out('entitlements-stub-FAILED',String(e?.message||e).slice(0,160)); }
  try{ const { FeatureFlagsService }=require('@ecomate/feature-flags');
    const ff=app.get(FeatureFlagsService,{strict:false});
    if(ff) { ff.canUse=()=>true; out('featureflags-stub','canUse=()=>true replay-only'); }
  }catch(e){ out('featureflags-stub-FAILED',String(e?.message||e).slice(0,160)); }
  const sendCalls={email:0,sms:0};
  try{ const eq=app.get(EmailQueueService,{strict:false});
    eq.send=async()=>{ sendCalls.email++; throw new Error('REPLAY BLOCKED emailQueue.send'); };
  }catch(e){ out('email-spy-FAILED',String(e?.message||e).slice(0,120)); }
  try{ const { OrderSmsService }=load('order-sms/order-sms.service');
    const os=app.get(OrderSmsService,{strict:false});
    if(os) os.enqueueForTransition=async()=>{ sendCalls.sms++;
      throw new Error('REPLAY BLOCKED orderSms.enqueueForTransition'); };
  }catch(e){ out('sms-spy-FAILED',String(e?.message||e).slice(0,120)); }
  let fetchCalls=0; const fetchTargets=[];
  global.fetch=async(...a)=>{ fetchCalls++;
    try{ const u=new URL(String(a[0]?.url??a[0])); fetchTargets.push(u.host+u.pathname); }
    catch(e){ fetchTargets.push('unparseable'); }
    throw new Error('REPLAY BLOCKED fetch'); };
  const call=(label,fn,ms=PROBE_TIMEOUT_MS)=>withTimeout(fn(),ms,label);
  const inCtx=(label,fn,ms)=>call(label,()=>runWithTenant(ctx,fn),ms);
  const inWrong=(label,fn)=>call(label,()=>runWithTenant(wrongCtx,fn));
  const assert=(cond,msg)=>{ if(!cond) throw new Error(msg); };
  const cleanupPrisma=async(c,model,id)=>{
    if(!id) return;
    try{ const del=await inCtx(c.key+' cleanup-prisma',
      ()=>prisma[model].deleteMany({where:{id}}));
      out(c.key+'-cleanup-'+model,{prismaDeleted:del?.count??null});
    }catch(e){ out(c.key+'-cleanup-error',String(e?.message||e).slice(0,160)); }
  };
  const RUNNERS = {
  'security.writes': async(c,svc,state)=>{
    const category='SYSTEM', severity='INFO';
    const snap=await inCtx(c.key+' policy-snapshot',()=>
      prisma.securityRetentionPolicy.findFirst(
        {where:{category,severity},
         select:{id:true,retentionDays:true,criticalRetentionDays:true}}));
    out(c.key+'-policy-snapshot',snap);
    const restore=async()=>{
      if(snap){ await inCtx(c.key+' policy-restore',()=>
        svc.updateRetentionPolicy(category,severity,
          {retentionDays:snap.retentionDays,
           criticalRetentionDays:snap.criticalRetentionDays}));
      } else { await inCtx(c.key+' policy-restore-delete',()=>
        prisma.securityRetentionPolicy.deleteMany({where:{category,severity}})); }
      const after=await inCtx(c.key+' policy-restore-verify',()=>
        prisma.securityRetentionPolicy.findFirst(
          {where:{category,severity},
           select:{retentionDays:true,criticalRetentionDays:true}}));
      assert(JSON.stringify(after)===JSON.stringify(snap?
        {retentionDays:snap.retentionDays,
         criticalRetentionDays:snap.criticalRetentionDays}:null),
        'retention policy restore mismatch '+JSON.stringify(after));
    };
    state.cleanupFns.push(restore);
    const pol=await inCtx(c.key+' policy-update',()=>
      svc.updateRetentionPolicy(category,severity,
        {retentionDays:37,criticalRetentionDays:11}));
    assert(pol.retentionDays===37&&pol.criticalRetentionDays===11,
      'policy update mismatch '+JSON.stringify(pol));
    // Wrong tenant: our policy row invisible there.
    const wrongPol=await inWrong(c.key+' wrong-tenant-policy',()=>
      prisma.securityRetentionPolicy.findFirst(
        {where:{category,severity},select:{id:true}}));
    assert(!wrongPol||wrongPol.id!==pol.id,'policy visible in wrong tenant — LEAK');
    await restore();
    // Processor event leg: unique synthetic eventType isolates
    // hourly/daily aggregate rows for exact count + cleanup.
    const { SecurityEventProcessor }=
      load('security-dashboard/processors/security-event.processor');
    const proc=app.get(SecurityEventProcessor,{strict:false});
    const eventType='synth_proof_'+S;
    const dedupKey='synth-'+S+'-'+randomUUID();
    const job={data:{id:randomUUID(),dedupKey,tenantId:TENANT,
      tenantSlug:SLUG,eventType,severity,category,
      source:'synthetic-proof',timestamp:new Date().toISOString(),
      actorType:'SYSTEM',metadataVersion:1,
      metadata:{synthetic:S},description:'synthetic proof '+S}};
    state.id=job.data.id;
    const cleanupEvent=async()=>{
      await inCtx(c.key+' cleanup-event',()=>
        prisma.securityEvent.deleteMany({where:{dedupKey}}));
      await inCtx(c.key+' cleanup-hourly',()=>
        prisma.securityEventHourly.deleteMany({where:{eventType}}));
      await inCtx(c.key+' cleanup-daily',()=>
        prisma.securityEventDaily.deleteMany({where:{eventType}}));
    };
    state.cleanupFns.push(cleanupEvent);
    await inCtx(c.key+' process-event',()=>proc.handle(job));
    const ev=await inCtx(c.key+' event-readback',()=>
      prisma.securityEvent.findFirst({where:{dedupKey},
        select:{id:true,eventType:true,severity:true,category:true}}));
    assert(ev&&ev.id===state.id,'event row mismatch '+JSON.stringify(ev));
    const hourly=await inCtx(c.key+' hourly-readback',()=>
      prisma.securityEventHourly.findMany({where:{eventType},
        select:{count:true}}));
    assert(hourly.length===1&&hourly[0].count===1,
      'hourly aggregate mismatch '+JSON.stringify(hourly));
    const daily=await inCtx(c.key+' daily-readback',()=>
      prisma.securityEventDaily.findMany({where:{eventType},
        select:{count:true}}));
    assert(daily.length===1&&daily[0].count===1,
      'daily aggregate mismatch '+JSON.stringify(daily));
    // Dedup replay: same dedupKey must not double-count.
    await inCtx(c.key+' process-event-replay',()=>proc.handle(job));
    const evCount=await inCtx(c.key+' event-count',()=>
      prisma.securityEvent.count({where:{dedupKey}}));
    assert(evCount===1,'dedup replay duplicated event: '+evCount);
    const hourly2=await inCtx(c.key+' hourly-count2',()=>
      prisma.securityEventHourly.findMany({where:{eventType},
        select:{count:true}}));
    assert(hourly2.length===1&&hourly2[0].count===1,
      'dedup replay double-counted hourly '+JSON.stringify(hourly2));
    const wrongEv=await inWrong(c.key+' wrong-tenant-event',()=>
      prisma.securityEvent.findFirst({where:{dedupKey},select:{id:true}}));
    assert(!wrongEv,'event visible in wrong tenant — LEAK');
    await cleanupEvent();
    state.done=true;
  },
  'entitlements.writes': async(c,svc,state)=>{
    const date='2099-01-15', day=new Date(date);
    const snapGauge=await inCtx(c.key+' gauge-snapshot',()=>
      prisma.storageDailyGauge.findFirst({where:{date:day},
        select:{id:true,bytes:true}}));
    const snapSwu=await inCtx(c.key+' swu-snapshot',()=>
      prisma.swuDailyCounter.findFirst({where:{date:day},
        select:{id:true,renders:true,missHeavy:true,missMedium:true,
          missLight:true,apiCalls:true,enumUnits:true}}));
    out(c.key+'-snapshot',{gauge:snapGauge?String(snapGauge.bytes):null,
      swu:snapSwu});
    const restore=async()=>{
      if(snapGauge){ await inCtx(c.key+' gauge-restore',()=>
        prisma.storageDailyGauge.update({where:{id:snapGauge.id},
          data:{bytes:snapGauge.bytes}}));
      } else { await inCtx(c.key+' gauge-restore-delete',()=>
        prisma.storageDailyGauge.deleteMany({where:{date:day}})); }
      if(snapSwu){ const {id,...counters}=snapSwu;
        await inCtx(c.key+' swu-restore',()=>
          prisma.swuDailyCounter.update({where:{id},data:counters}));
      } else { await inCtx(c.key+' swu-restore-delete',()=>
        prisma.swuDailyCounter.deleteMany({where:{date:day}})); }
    };
    state.cleanupFns.push(restore);
    // Gauge: bytes must equal live media SUM (exact BigInt).
    const agg=await inCtx(c.key+' media-sum',()=>
      prisma.media.aggregate({_sum:{size:true}}));
    const expectBytes=BigInt(agg._sum.size??0);
    const r1=await inCtx(c.key+' gauge-record',()=>
      svc.recordDailyGauge(TENANT,date));
    assert(r1.bytes===expectBytes,
      `gauge bytes mismatch ${r1.bytes} != ${expectBytes}`);
    const r2=await inCtx(c.key+' gauge-record-again',()=>
      svc.recordDailyGauge(TENANT,date));
    assert(r2.bytes===expectBytes,'gauge rerun changed bytes '+r2.bytes);
    const gauges=await inCtx(c.key+' gauge-rows',()=>
      prisma.storageDailyGauge.findMany({where:{date:day},
        select:{id:true,bytes:true}}));
    assert(gauges.length===1&&gauges[0].bytes===expectBytes,
      'gauge row mismatch '+JSON.stringify(gauges.map(g=>String(g.bytes))));
    state.id=gauges[0].id;
    // SWU: exact counters, second flush no-op.
    const { StorefrontMeterService }=
      load('entitlements/storefront-meter/storefront-meter.service');
    const meter=app.get(StorefrontMeterService,{strict:false});
    assert(meter.pendingBuckets()===0,
      'STOP meter has pre-existing buckets: '+meter.pendingBuckets());
    meter.record(TENANT,'renders',3,date);
    meter.recordBatch(TENANT,{missHeavy:2,apiCalls:5,enumUnits:7},date);
    const flushed=await inCtx(c.key+' swu-flush',()=>meter.flush());
    assert(flushed.bucketsFlushed===1,'swu flush mismatch '+JSON.stringify(flushed));
    const base=snapSwu||{renders:0,missHeavy:0,missMedium:0,
      missLight:0,apiCalls:0,enumUnits:0};
    const swu=await inCtx(c.key+' swu-readback',()=>
      prisma.swuDailyCounter.findFirst({where:{date:day},
        select:{renders:true,missHeavy:true,missMedium:true,
          missLight:true,apiCalls:true,enumUnits:true}}));
    const expect={renders:base.renders+3,missHeavy:base.missHeavy+2,
      missMedium:base.missMedium,missLight:base.missLight,
      apiCalls:base.apiCalls+5,enumUnits:base.enumUnits+7};
    assert(JSON.stringify(swu)===JSON.stringify(expect),
      'swu counters mismatch '+JSON.stringify(swu)+' != '+JSON.stringify(expect));
    const flushed2=await inCtx(c.key+' swu-flush-again',()=>meter.flush());
    assert(flushed2.bucketsFlushed===0,'second flush not no-op');
    const swu2=await inCtx(c.key+' swu-readback2',()=>
      prisma.swuDailyCounter.findFirst({where:{date:day},
        select:{renders:true}}));
    assert(swu2.renders===expect.renders,'second flush double-counted');
    const wrongGauge=await inWrong(c.key+' wrong-tenant-gauge',()=>
      prisma.storageDailyGauge.findFirst({where:{date:day},select:{id:true}}));
    assert(!wrongGauge,'gauge visible in wrong tenant — LEAK');
    const wrongSwu=await inWrong(c.key+' wrong-tenant-swu',()=>
      prisma.swuDailyCounter.findFirst({where:{date:day},select:{id:true}}));
    assert(!wrongSwu,'swu visible in wrong tenant — LEAK');
    await restore();
    state.done=true;
  },
  'reconciliation.writes': async(c,svc,state)=>{
    await reconApply(c,svc,state,'writes');
  },
  'reconciliation.run-claim': async(c,svc,state)=>{
    await reconApply(c,svc,state,'run-claim');
  },
  };
  // Shared apply() proof: first closure proves claim+finish,
  // second proves conflict + stale-sweep legs. Each asserts
  // its own leg; both STOP if a real RUNNING run pre-exists.
  let reconFirstRunId=null;
  async function reconApply(c,svc,leg){
    const performedBy='synthetic-proof-'+S+'-'+leg;
    const backupId='synthetic-no-rows-'+S;
    const preRunning=await inCtx(c.key+' pre-running',()=>
      prisma.reconciliationRun.findMany({where:{status:'RUNNING'},
        select:{id:true,performedBy:true,createdAt:true}}));
    out(c.key+'-pre-running',preRunning);
    assert(preRunning.length===0,
      'STOP pre-existing RUNNING reconciliation run(s) — stale sweep/conflict legs would touch real data: '+
      JSON.stringify(preRunning));
    const cleanupRuns=async()=>{
      await inCtx(c.key+' cleanup-runs',()=>
        prisma.reconciliationRun.deleteMany(
          {where:{performedBy:{startsWith:'synthetic-proof-'+S}}}));
    };
    // cleanupFns is on state; caller passes via closure below.
    reconCleanup.push(cleanupRuns);
    const applyEmpty=()=>inCtx(c.key+' apply-empty',()=>
      svc.apply({performedBy,backupId,confirmed:true,rowIds:[]}),180000);
    if(leg==='writes'){
      const res=await applyEmpty();
      out(c.key+'-result',{runId:res.runId,applied:res.applied.length,
        skipped:res.skipped.length,idempotency:res.idempotency});
      assert(res.applied.length===0&&res.skipped.length===0,
        'empty apply must apply/skip zero rows');
      reconFirstRunId=res.runId;
      const run=await inCtx(c.key+' run-readback',()=>
        prisma.reconciliationRun.findFirst({where:{id:res.runId},
          select:{status:true,appliedCount:true,skippedCount:true,
            backupId:true,performedBy:true,finishedAt:true}}));
      assert(run&&run.status==='COMPLETED'&&run.appliedCount===0&&
        run.skippedCount===0&&run.backupId===backupId&&run.finishedAt,
        'finish leg mismatch '+JSON.stringify(run));
      const wrongRun=await inWrong(c.key+' wrong-tenant-run',()=>
        prisma.reconciliationRun.findFirst({where:{id:res.runId},
          select:{id:true}}));
      assert(!wrongRun,'run visible in wrong tenant — LEAK');
    } else {
      // Conflict leg: synthetic fresh RUNNING blocks claim.
      const fresh=await inCtx(c.key+' seed-fresh-running',()=>
        prisma.reconciliationRun.create({data:{tenantId:TENANT,
          performedBy,status:'RUNNING'},select:{id:true}}));
      let threw=false,err=null;
      try{ await applyEmpty(); }
      catch(e){ threw=true; err=String(e?.message||e).slice(0,200);
        if(isTimeout(e)) throw e; }
      out(c.key+'-conflict',{threw,err});
      assert(threw&&/already RUNNING/.test(err||''),
        'claim conflict leg unproven: '+err);
      await cleanupPrisma(c,'reconciliationRun',fresh.id);
      // Stale-sweep leg: synthetic stale RUNNING is failed by
      // claim, then empty apply completes.
      const stale=await inCtx(c.key+' seed-stale-running',()=>
        prisma.reconciliationRun.create({data:{tenantId:TENANT,
          performedBy,status:'RUNNING',
          createdAt:new Date(Date.now()-31*60*1000)},
          select:{id:true}}));
      const res=await applyEmpty();
      out(c.key+'-result',{runId:res.runId,applied:res.applied.length});
      assert(res.applied.length===0,'empty apply applied rows');
      const staleAfter=await inCtx(c.key+' stale-readback',()=>
        prisma.reconciliationRun.findFirst({where:{id:stale.id},
          select:{status:true,finishedAt:true}}));
      assert(staleAfter.status==='FAILED'&&staleAfter.finishedAt,
        'stale sweep mismatch '+JSON.stringify(staleAfter));
      const run=await inCtx(c.key+' run-readback',()=>
        prisma.reconciliationRun.findFirst({where:{id:res.runId},
          select:{status:true,appliedCount:true,skippedCount:true}}));
      assert(run.status==='COMPLETED'&&run.appliedCount===0&&
        run.skippedCount===0,'claim+finish mismatch '+JSON.stringify(run));
      const wrongRun=await inWrong(c.key+' wrong-tenant-run',()=>
        prisma.reconciliationRun.findFirst({where:{id:res.runId},
          select:{id:true}}));
      assert(!wrongRun,'run visible in wrong tenant — LEAK');
    }
    await cleanupRuns();
  }
  const reconCleanup=[];
  for(const c of C){
    out('start',{key:c.key,part:REPLAY_PART||'all',ts:new Date().toISOString()});
    const svc=app.get(c.svc,{strict:false});
    const state={id:null,done:false,cleanupFns:[]};
    try{
      await RUNNERS[c.key](c,svc,state);
      out(c.key+'-gate',{pass:true});
      state.done=true;
    }catch(e){
      out('FAIL',c.key+' '+String(e?.message||e).slice(0,240)); fail=true;
      if(isTimeout(e)) fatal=true;
    }finally{
      if(!state.done){
        for(const fn of state.cleanupFns.reverse()){
          try{ await fn(); }catch(e){ out(c.key+'-cleanup-fn-error',String(e?.message||e).slice(0,160)); }
        }
        for(const fn of reconCleanup.splice(0)){
          try{ await fn(); }catch(e){ out(c.key+'-cleanup-recon-error',String(e?.message||e).slice(0,160)); }
        }
      }
      mem(c.key+'-memory');
    }
  }
  out('no-send',{email:sendCalls.email,sms:sendCalls.sms,fetch:fetchCalls,fetchTargets,
    mediaQueueCalls:mediaQueueCalls.length});
  const externalFetch=fetchTargets.filter(t=>!/^staging-saas-api:4100\/api\/internal\/external-stores\/[0-9a-f-]+\/sync-report$/.test(t));
  if(sendCalls.email||sendCalls.sms||externalFetch.length) fail=true;
  console.log(fail?'EVIDENCE FAIL part='+(REPLAY_PART||'all')+' closures='+C.length
    :'EVIDENCE DONE PASS part='+(REPLAY_PART||'all')+' closures='+C.length);
  try{ await withTimeout(app.close(),CLOSE_TIMEOUT_MS,'app-close'); }
  catch(e){ out('close-error',String(e?.message||e).slice(0,160)); }
  process.exit(fatal?1:(fail?2:0));
})().catch(e=>{console.error('EVIDENCE FAILED',String(e?.stack||e).slice(0,500));process.exit(1);});
