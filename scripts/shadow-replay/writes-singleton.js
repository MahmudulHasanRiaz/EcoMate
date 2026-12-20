// Group C singleton/settings + Group A remainder synthetic proof.
// Sequential single part ONLY (singleton safety — never parallel).
// Prereq: writes-singleton-env.txt applied (8 closures ON test
// tenant, shadow cleared), DRIZZLE_DATABASE_ENABLED=true.
// Automated: backup.writes, block-settings.writes,
// cache-purge.writes, settings.writes, system-settings.writes,
// settings.reads, brands.slug-existence, exchange.display-id.
// EXCLUDED: security.writes — plan dangerous-ON list, individual
// Boss-gated (security-dashboard processor/query upserts); script
// STOPs if it is ON. Backup: setLocked on a synthetic BackupJob
// row only — never trigger backup/restore/delete pipeline, never
// import BackupModule (onModuleInit registers scheduler).
// Every segment: snapshot -> synthetic update -> readback ->
// wrong-tenant isolation -> restore exact snapshot in finally ->
// verify restored. Run inside tenant-api /app.
process.env.WORKER_MODE = process.env.WORKER_MODE || 'api'; // no processors
if (process.env.REPLAY_PART && process.env.REPLAY_PART !== '1')
  throw new Error('writes-singleton is sequential single-part; REPLAY_PART must be unset/1 — STOP');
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
const withTimeout = (promise, ms, label) => { let t; return Promise.race([
  Promise.resolve(promise),
  new Promise((_, rej) => { t = setTimeout(() => rej(new Error(
    `TIMEOUT ${label} after ${ms}ms (underlying operation may still be running)`)), ms); }),
]).finally(() => clearTimeout(t)); };
const isTimeout = (e) => /^TIMEOUT /.test(String(e?.message || ''));
const KEYS = ['backup.writes','block-settings.writes','cache-purge.writes',
  'settings.writes','system-settings.writes','settings.reads',
  'brands.slug-existence','exchange.display-id'];
const envOf = (k) => k.toUpperCase().replace(/[^A-Z0-9]/g, '_');
class ConfigStubModule {}
Global()(ConfigStubModule);
Module({providers:[{provide:ConfigService,useValue:{get:(k,d)=>process.env[k]??d,getOrThrow:(k)=>{if(process.env[k]===undefined)throw new Error(`Config ${k} missing`);return process.env[k];}}}],exports:[ConfigService]})(ConfigStubModule);
// MediaQueue stub, never real QueueModule (run #7 lesson).
const MEDIA_QUEUE_STUB_METHODS = {
  pauseAndDrain: async () => {}, resume: async () => {},
  schedule: async () => {}, deleteDerivatives: async () => {},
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
    throw new Error(`MediaQueueService stub: ${String(prop)} not stubbed`);
  },
});
class MediaQueueStubModule {}
Global()(MediaQueueStubModule);
Module({providers:[{provide:MediaQueueService,useValue:mediaQueueStub}],exports:[MediaQueueService]})(MediaQueueStubModule);
// Bull root (run #9): factory replicates queue.module.ts exactly.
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
const MODS = [
  load('tenant-backup/tenant-backup.module').TenantBackupModule,
  load('block-settings/block-settings.module').BlockSettingsModule,
  load('cache-purge/cache-purge.module').CachePurgeModule,
  load('settings/settings.module').SettingsModule,
  load('system-settings/system-settings.module').SystemSettingsModule,
  load('brands/brands.module').BrandsModule,
  load('exchange/exchange.module').ExchangeModule,
];
class EvidenceModule {}
Module({ imports:[bullRootModule,PrismaModule,PermissionsModule,ConfigStubModule,
  MediaQueueStubModule,CacheModule,FeatureFlagsModule,SecurityModule,StockModule,
  ...MODS] })(EvidenceModule);

(async()=>{
  const out=(l,v)=>console.log('EVIDENCE',l,JSON.stringify(v));
  if(process.env.DRIZZLE_DATABASE_ENABLED!=='true')
    throw new Error('ENV MISMATCH DRIZZLE_DATABASE_ENABLED — STOP');
  if(process.env.DRIZZLE_CLOSURE_SECURITY_WRITES==='true')
    throw new Error('security.writes ON — Boss-gated excluded closure, STOP');
  for(const k of KEYS){
    const e=envOf(k);
    if(process.env[`DRIZZLE_CLOSURE_${e}`]!=='true')
      throw new Error(`ENV MISMATCH ${k} closure not ON — STOP`);
    const cohort=(process.env[`DRIZZLE_CLOSURE_${e}_TENANTS`]||'')
      .split(',').map(x=>x.trim());
    if(!cohort.includes(TENANT))
      throw new Error(`ENV MISMATCH ${k} cohort lacks test tenant — STOP`);
    if(process.env[`DRIZZLE_SHADOW_CLOSURE_${e}`]==='true')
      throw new Error(`ENV MISMATCH ${k} shadow companion still ON — STOP`);
  }
  out('part',{part:1,of:1,sequential:true,closures:KEYS,
    excluded:['security.writes (Boss-gated)']});
  let app;
  try{ app=await withTimeout(
    NestFactory.createApplicationContext(EvidenceModule,{logger:['warn','error']}),
    CONTEXT_TIMEOUT_MS,'context-creation'); }
  catch(e){ if(isTimeout(e)){ console.error('EVIDENCE FAILED context-timeout',e.message);
      process.exit(1); } throw e; }
  const prisma=app.get(PrismaService,{strict:false});
  const ctx={tenantId:TENANT,slug:SLUG};
  const wrongCtx={tenantId:randomUUID(),slug:'evidence-wrong'};
  const T=(fn,label,ms=PROBE_TIMEOUT_MS)=>withTimeout(runWithTenant(ctx,fn),ms,label);
  const W=(fn,label)=>withTimeout(runWithTenant(wrongCtx,fn),PROBE_TIMEOUT_MS,label);
  const svc=(p,n)=>app.get(load(p)[n],{strict:false});
  let fail=false, fatal=false;
  const mem=(l)=>{const m=process.memoryUsage();
    out(l,{rssMB:Math.round(m.rss/1048576),heapUsedMB:Math.round(m.heapUsed/1048576)});};
  mem('part-memory-after-context');
  const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const mustThrow=async(fn,label)=>{
    try{ await fn(); return {threw:false}; }
    catch(e){ return {threw:true,status:e?.status??null,
      err:String(e?.message||e).slice(0,160)}; } };

  const segments = [
  // backup.writes = TenantBackupService.setLocked ONLY
  // (backup-drizzle.repository.ts:47-58; updateSettings/restore/
  // delete pinned Prisma). Synthetic BackupJob row, lock toggle,
  // restore locked state, delete synthetic row. No job triggered.
  ['backup.writes', async()=>{
    const s=svc('tenant-backup/tenant-backup.service','TenantBackupService');
    // Visibility (tenant-backup.service tenantBackupWhere +
    // backup-drizzle.repository setTenantBackupLockedWrite):
    // type manual/tenant_snapshot AND manifest IS NOT NULL
    // AND manifest <> 'null'::jsonb. Run46 seed omitted
    // manifest -> invisible -> 'Backup not found'. Synthetic
    // manifest marker only; status failed, no job triggered.
    const row=await T(()=>prisma.backupJob.create({data:{
      tenantId:TENANT,type:'manual',scope:'db_only',status:'failed',
      manifest:{syntheticReplay:true,marker:S},
      errorMessage:'synthetic replay row '+S,locked:false}}),'backup seed');
    try{
      const locked=await T(()=>s.setLocked(row.id,true,{id:'replay',role:'admin'}),'backup lock');
      if(locked?.locked!==true) throw new Error('setLocked(true) readback not locked');
      const wrong=await mustThrow(()=>W(()=>s.setLocked(row.id,false,{id:'replay',role:'admin'})),'backup wrong');
      const still=await T(()=>prisma.backupJob.findFirst({where:{id:row.id},select:{locked:true}}),'backup still');
      out('backup.writes-wrong-tenant',{...wrong,stillLocked:still?.locked});
      if(!wrong.threw||still?.locked!==true) throw new Error('wrong-tenant setLocked LEAK/unproven');
      const unlocked=await T(()=>s.setLocked(row.id,false,{id:'replay',role:'admin'}),'backup unlock');
      if(unlocked?.locked!==false) throw new Error('setLocked(false) restore failed');
    }finally{
      const del=await T(()=>prisma.backupJob.deleteMany({where:{id:row.id}}),'backup cleanup')
        .catch(e=>({count:null,err:String(e?.message||e).slice(0,120)}));
      out('backup.writes-cleanup',{prismaDeleted:del?.count??null});
    }
  }],
  // block-settings.writes: snapshot raw singleton data, cosmetic
  // title update via service, wrong-tenant update must not touch
  // test row (creates own singleton — cleaned), exact restore via
  // Prisma raw data (service merge cannot delete keys).
  ['block-settings.writes', async()=>{
    const s=svc('block-settings/block-settings.service','BlockSettingsService');
    const before=await T(()=>s.getSettings(),'block snapshot-read');
    const raw=await T(()=>prisma.blockSettings.findFirst({where:{id:'singleton'}}),'block raw');
    if(!raw) throw new Error('block singleton row missing after getSettings');
    const snap=JSON.parse(JSON.stringify(raw.data));
    const title='Synthetic Replay '+S;
    try{
      const upd=await T(()=>s.updateSettings(
        {blockMessages:{orderBlockPhone:{title}}}),'block update');
      if(upd?.blockMessages?.orderBlockPhone?.title!==title)
        throw new Error('block update readback mismatch');
      await W(()=>s.updateSettings({blockMessages:{orderBlockPhone:{title:'WRONG '+S}}}),'block wrong')
        .catch(()=>null); // may create wrong singleton; isolation checked below
      const afterWrong=await T(()=>s.getSettings(),'block after-wrong');
      out('block-settings.writes-wrong-tenant',
        {testTitle:afterWrong?.blockMessages?.orderBlockPhone?.title});
      if(afterWrong?.blockMessages?.orderBlockPhone?.title!==title)
        throw new Error('wrong-tenant block update LEAK');
    }finally{
      await T(()=>prisma.blockSettings.update({
        where:{tenantId_id:{tenantId:TENANT,id:'singleton'}},data:{data:snap}}),'block restore')
        .catch(async()=>{ await T(()=>prisma.blockSettings.updateMany(
          {where:{id:'singleton'},data:{data:snap}}),'block restore-many'); });
      await W(()=>prisma.blockSettings.deleteMany({where:{id:'singleton'}}),'block wrong-cleanup')
        .catch(()=>null);
      const restored=await T(()=>s.getSettings(),'block restored-read');
      out('block-settings.writes-restored',{matchesSnapshot:eq(restored,before)});
      if(!eq(restored,before)) throw new Error('block restore mismatch');
    }
  }],
  // cache-purge.writes = bumpVersion leg only (service:448).
  // Private bumpVersion called directly: purgeAll would clear
  // backend cache + Cloudflare/storefront fetch — excluded.
  // Snapshot cache_version, bump, wrong-tenant bump own row
  // (cleaned), restore exact snapshot via Prisma.
  ['cache-purge.writes', async()=>{
    const s=svc('cache-purge/cache-purge.service','CachePurgeService');
    const snapRow=await T(()=>prisma.systemSetting.findFirst(
      {where:{key:'cache_version'}}),'cache snapshot');
    const snap=snapRow?.value??null;
    try{
      const bumped=await T(()=>s.bumpVersion(),'cache bump');
      // Code (cache-purge.service bumpVersion + drizzle repo
      // bumpCacheVersion): next = max(Date.now(), prev+1) —
      // timestamp-ms, strictly increasing, NOT prev+1 (run46
      // before 1796582398844 after 1797701510747).
      const prevNum=Number.parseInt(snap??'',10);
      const afterNum=Number.parseInt(bumped?.version??'',10);
      out('cache-purge.writes-bump',{before:snap,after:bumped?.version,
        rule:'max(Date.now(),prev+1)'});
      if(!Number.isFinite(afterNum)||bumped?.version===snap||
         (Number.isFinite(prevNum)&&afterNum<=prevNum))
        throw new Error('cache bump not strictly increased');
      await W(()=>s.bumpVersion(),'cache wrong bump').catch(()=>null);
      const afterWrong=await T(()=>s.getCacheVersion(),'cache after-wrong');
      if(afterWrong?.version!==bumped?.version) throw new Error('wrong-tenant cache bump LEAK');
    }finally{
      if(snap===null) await T(()=>prisma.systemSetting.deleteMany(
        {where:{key:'cache_version'}}),'cache restore-delete').catch(()=>null);
      else await T(()=>prisma.systemSetting.upsert({
        where:{tenantId_key:{tenantId:TENANT,key:'cache_version'}},
        create:{key:'cache_version',value:snap},update:{value:snap}}),'cache restore')
        .catch(async()=>{ await T(()=>prisma.systemSetting.updateMany(
          {where:{key:'cache_version'},data:{value:snap}}),'cache restore-many'); });
      await W(()=>prisma.systemSetting.deleteMany({where:{key:'cache_version'}}),
        'cache wrong-cleanup').catch(()=>null);
      const restored=await T(()=>s.getCacheVersion(),'cache restored-read');
      out('cache-purge.writes-restored',{version:restored?.version,snapshot:snap});
      if((restored?.version??null)!==snap) throw new Error('cache restore mismatch');
    }
  }],
  // settings.reads + settings.writes: seed row FIRST via Prisma
  // (getSettings create-if-missing is write-in-read; seeded row
  // makes reads leg read-only), snapshot, getSettings proof,
  // updateDisplay synthetic, wrong-tenant updateDisplay same
  // userId MUST throw (repo tenant predicate, 0 rows), restore
  // exact row (or delete if script seeded it).
  ['settings.reads+settings.writes', async()=>{
    const s=svc('settings/settings.service','SettingsService');
    const user=await T(()=>prisma.userProfile.findFirst(
      {orderBy:{createdAt:'asc'},select:{id:true}}),'settings user',SEED_TIMEOUT_MS);
    if(!user) throw new Error('no UserProfile in test tenant — BLOCKER');
    let row=await T(()=>prisma.userSettings.findFirst({where:{userId:user.id}}),'settings snapshot');
    const seeded=!row;
    if(seeded) row=await T(()=>prisma.userSettings.create(
      {data:{userId:user.id}}),'settings seed-row');
    const snap=JSON.parse(JSON.stringify(row));
    try{
      const got=await T(()=>s.getSettings(user.id),'settings getSettings');
      if(!got||typeof got!=='object'||!('display' in got))
        throw new Error('getSettings shape mismatch');
      out('settings.reads-gate',{seededRowFirst:seeded,shapeOk:true});
      const items=['synthetic-replay-'+S];
      const upd=await T(()=>s.updateDisplay(user.id,{items}),'settings updateDisplay');
      if(!eq(upd?.display?.items,items)) throw new Error('updateDisplay readback mismatch');
      const wrong=await mustThrow(()=>W(()=>s.updateDisplay(user.id,{items:['WRONG '+S]})));
      const afterWrong=await T(()=>s.getSettings(user.id),'settings after-wrong');
      out('settings.writes-wrong-tenant',{...wrong,items:afterWrong?.display?.items});
      if(!wrong.threw||!eq(afterWrong?.display?.items,items))
        throw new Error('wrong-tenant settings update LEAK/unproven');
    }finally{
      if(seeded) await T(()=>prisma.userSettings.deleteMany(
        {where:{id:snap.id}}),'settings cleanup-seeded').catch(()=>null);
      else {
        const {id,tenantId,createdAt,updatedAt,...data}=snap;
        await T(()=>prisma.userSettings.update({where:{id},data}),'settings restore')
          .catch(e=>out('settings-restore-error',{err:String(e?.message||e).slice(0,160)}));
      }
      const restored=seeded
        ? await T(()=>prisma.userSettings.findFirst({where:{id:snap.id}}),'settings restored-check')
        : await T(()=>prisma.userSettings.findFirst({where:{id:snap.id}}),'settings restored-check');
      out('settings-restored',{seeded,exists:!!restored,
        displayItems:restored?.displayItems??null,snapshotDisplay:snap.displayItems??null});
      if(seeded&&restored) throw new Error('seeded settings row not cleaned');
      if(!seeded&&(restored?.displayItems??null)!==(snap.displayItems??null))
        throw new Error('settings restore mismatch');
    }
  }],
  // system-settings.writes: non-secret synthetic key only
  // (repo refuses secret keys; controller set() final upsert leg).
  // Snapshot, set synthetic, readback, wrong-tenant set same key
  // must not change test value (own row cleaned), restore/delete.
  ['system-settings.writes', async()=>{
    const c=svc('system-settings/system-settings.controller','SystemSettingsController');
    const key='synthetic_replay_probe';
    const snapRow=await T(()=>prisma.systemSetting.findFirst({where:{key}}),'sysset snapshot');
    const snap=snapRow?.value??null;
    const val='synthetic-'+S;
    try{
      const res=await T(()=>c.set(key,{value:val},{role:'admin'}),'sysset set');
      if(res?.value!==val) throw new Error('system-settings set readback mismatch');
      await W(()=>c.set(key,{value:'WRONG '+S},{role:'admin'}),'sysset wrong').catch(()=>null);
      const afterWrong=await T(()=>prisma.systemSetting.findFirst({where:{key}}),'sysset after-wrong');
      out('system-settings.writes-wrong-tenant',{testValue:afterWrong?.value});
      if(afterWrong?.value!==val) throw new Error('wrong-tenant system-settings LEAK');
    }finally{
      if(snap===null) await T(()=>prisma.systemSetting.deleteMany({where:{key}}),
        'sysset cleanup').catch(()=>null);
      else await T(()=>c.set(key,{value:snap},{role:'admin'}),'sysset restore')
        .catch(e=>out('sysset-restore-error',{err:String(e?.message||e).slice(0,160)}));
      await W(()=>prisma.systemSetting.deleteMany({where:{key}}),
        'sysset wrong-cleanup').catch(()=>null);
      const restored=await T(()=>prisma.systemSetting.findFirst({where:{key}}),'sysset restored');
      out('system-settings.writes-restored',{value:restored?.value??null,snapshot:snap});
      if((restored?.value??null)!==snap) throw new Error('system-settings restore mismatch');
    }
  }],
  // brands.slug-existence: create synthetic inactive brand,
  // duplicate slug create MUST 409, wrong-tenant same slug
  // succeeds (tenant-scoped gate; cleaned), delete, recreate
  // same slug succeeds, delete. Existence gate both legs.
  ['brands.slug-existence', async()=>{
    const s=svc('brands/brands.service','BrandsService');
    const slug='synth-slug-'+S;
    let id=null, wrongId=null, id2=null;
    try{
      const created=await T(()=>s.create({name:'Synth Slug '+S,slug,isActive:false}),'brands create');
      id=created?.id; if(!id) throw new Error('brand create no id');
      const dup=await mustThrow(()=>T(()=>s.create(
        {name:'Synth Slug Dup '+S,slug,isActive:false}),'brands dup'));
      out('brands.slug-existence-duplicate',dup);
      if(!dup.threw||dup.status!==409) throw new Error('duplicate slug not 409');
      const wrong=await W(()=>s.create({name:'Synth Slug Wrong '+S,slug,isActive:false}),
        'brands wrong create').catch(e=>({err:String(e?.message||e).slice(0,160)}));
      wrongId=wrong?.id??null;
      out('brands.slug-existence-wrong-tenant',{created:!!wrongId,err:wrong?.err??null});
      if(!wrongId) throw new Error('wrong-tenant same slug should succeed (tenant-scoped)');
      await T(()=>s.remove(id),'brands remove'); id=null;
      const again=await T(()=>s.create({name:'Synth Slug Again '+S,slug,isActive:false}),'brands recreate');
      id2=again?.id; if(!id2) throw new Error('brand recreate no id');
    }finally{
      if(id) await T(()=>s.remove(id),'brands cleanup').catch(()=>null);
      if(id2) await T(()=>s.remove(id2),'brands cleanup2').catch(()=>null);
      if(wrongId) await W(()=>s.remove(wrongId),'brands wrong cleanup').catch(()=>null);
      const left=await T(()=>prisma.brand.findMany({where:{slug},select:{id:true}}),'brands left')
        .catch(()=>[]);
      out('brands.slug-existence-cleanup',{left:left.length});
      if(left.length) throw new Error('synthetic brand rows left');
    }
  }],
  // exchange.display-id: private deriveExchangeDisplayId mint
  // only (exchange.service.ts:1280; createFromOrder money/stock
  // excluded). Two mints: format Ex-YYMMDD-NNNN, seq +1, counter
  // row matches. Wrong-tenant mint own counter (cleaned).
  // Consumes 2 test-tenant seq numbers (gap harmless, evidenced).
  ['exchange.display-id', async()=>{
    const s=svc('exchange/exchange.service','ExchangeService');
    const mint=()=>s.deriveExchangeDisplayId();
    const a=await T(mint,'exchange mint1');
    const b=await T(mint,'exchange mint2');
    const re=/^Ex-(\d{6})-(\d{4,})$/;
    const ma=re.exec(a||''), mb=re.exec(b||'');
    out('exchange.display-id-mints',{a,b});
    if(!ma||!mb||ma[1]!==mb[1]||Number(mb[2])!==Number(ma[2])+1)
      throw new Error('exchange display-id seq/format mismatch');
    const counter=await T(()=>prisma.orderCounter.findFirst(
      {where:{date:ma[1],family:'Ex'}}),'exchange counter');
    if(counter?.seq!==Number(mb[2])) throw new Error('counter row seq mismatch');
    const wrong=await W(mint,'exchange wrong mint').catch(e=>({err:String(e?.message||e).slice(0,160)}));
    out('exchange.display-id-wrong-tenant',{mint:typeof wrong==='string'?wrong:null,
      err:wrong?.err??null});
    await W(()=>prisma.orderCounter.deleteMany({where:{date:ma[1],family:'Ex'}}),
      'exchange wrong cleanup').catch(()=>null);
    const afterWrong=await T(()=>prisma.orderCounter.findFirst(
      {where:{date:ma[1],family:'Ex'}}),'exchange after-wrong');
    if(afterWrong?.seq!==Number(mb[2])) throw new Error('wrong-tenant mint touched test counter');
  }],
  ];

  for(const [key,fn] of segments){
    out('start',{key,part:1,ts:new Date().toISOString()});
    try{
      await fn();
      out(key+'-gate',{pass:true});
    }catch(e){
      out('FAIL',key+' '+String(e?.message||e).slice(0,240)); fail=true;
      if(isTimeout(e)) fatal=true;
    }
    mem(key+'-memory');
  }
  out('security.writes-SKIP-BOSS-GATED',
    'excluded from env/script; individual proof required');
  console.log(fail?'EVIDENCE FAIL part=1 closures='+KEYS.length
    :'EVIDENCE DONE PASS part=1 closures='+KEYS.length);
  try{ await withTimeout(app.close(),CLOSE_TIMEOUT_MS,'app-close'); }
  catch(e){ out('close-error',String(e?.message||e).slice(0,160)); }
  process.exit(fatal?1:(fail?2:0));
})().catch(e=>{console.error('EVIDENCE FAILED',String(e?.stack||e).slice(0,500));process.exit(1);});
