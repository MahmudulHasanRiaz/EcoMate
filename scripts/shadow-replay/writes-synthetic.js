// Writes synthetic grouped test (safe CRUD only, money/stock excluded).
// Prereq: writes-safe-env.txt applied (22 closures ON test tenant,
// shadow companions cleared), DRIZZLE_DATABASE_ENABLED=true.
// Per closure: create own seed -> readback -> update ->
// wrong-tenant remove MUST throw + row still exists -> remove ->
// verify gone. Cleanup deletes the synthetic row even on failure
// (service remove first, Prisma deleteMany fallback, synthetic id
// only). Unique names/slugs/codes carry a per-run timestamp suffix
// so reruns never collide with crash leftovers.
// Split: REPLAY_PART=1..2 (8+7 closures) — one Nest context never
// holds all 15 modules beside the live tenant-api (A50 OOM lesson,
// runs #5/#10). Env-assert is scoped to the selected part.
// Reads-ON note: readback findOne hits the already-ON .reads
// Drizzle path — realistic (writes ON in prod will read via
// Drizzle too); the write path itself fires because .writes is the
// closure under test. Run inside tenant-api /app.
const REPLAY_PART_SIZE = Number(process.env.REPLAY_PART_SIZE || 8);
const REPLAY_PART_RAW = process.env.REPLAY_PART;
const REPLAY_PART = REPLAY_PART_RAW === undefined ? 0 : Number(REPLAY_PART_RAW);
if (!Number.isInteger(REPLAY_PART_SIZE) || REPLAY_PART_SIZE < 1)
  throw new Error(`REPLAY_PART_SIZE=${process.env.REPLAY_PART_SIZE} invalid — STOP`);
if (REPLAY_PART_RAW !== undefined && (!Number.isInteger(REPLAY_PART) || REPLAY_PART < 1))
  throw new Error(`REPLAY_PART=${REPLAY_PART_RAW} invalid (want 1..2) — STOP`);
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
// Real SecurityModule + StockModule (batch B/C pattern, NOT stubs):
// none of the 15 write modules injects SecurityService/StockService
// directly today, but transitive imports may pull @Global providers
// (A50 run #4/#7 DI failures); real modules boot proven in replay
// and keep any security/stock gate genuine. A50's Security stub was
// only because OrdersModule needed the token with no gate at stake.
const { SecurityModule } = require('./dist/src/security/security.module');
const { StockModule } = require('./dist/src/stock/stock.module');
const { runWithTenant } = require('./dist/src/tenancy/tenant-context');
const { randomUUID } = require('crypto');
const load = (p) => require(`./dist/src/${p}`);
const TENANT = process.env.REPLAY_TENANT || 'b06fb91f-57c4-41d6-b334-750996783b95';
const SLUG = process.env.REPLAY_SLUG || 'features-test-store';
const S = Date.now().toString(36);
// Hang-hardening (runs #8/#9): no step waits unbounded; TIMEOUT is
// a FAIL, never a silent pass. No forced GC (run #10 part 2 OOM:
// forced Mark-Compact near heap cap killed a passing part).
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
const rowsOf = (r) => (Array.isArray(r) ? r : Array.isArray(r?.data) ? r.data : Array.isArray(r?.items) ? r.items : []); // array only (run #9)
// key, modulePath, moduleName, servicePath, serviceName, prismaModel,
// create(svc,app), update(svc,id), remove(svc,id), readback(svc,id)|null
// DTO evidence (mirror, 2026-12-19): brands/categories/expense-
// categories/suppliers slug REQUIRED not auto-generated
// (brands dto/create-brand.dto.ts:16, categories dto/category.dto.ts:18,
// expense-categories dto/expense-category.dto.ts:16-30 slug regex
// ^[a-z0-9]+(?:-[a-z0-9]+)*$, suppliers dto/create-supplier.dto.ts:9-16);
// store-locations type+address required (dto/store-location.dto.ts:49-59,
// address NOT NULL schema:2711), isActive:false keeps synthetic off
// public list; categories isActive/showInMenu false keeps it out of
// menu/tree (repo defaults true); brands isActive:false likewise.
const DEFS = [
 ['departments.writes','departments/departments.module','DepartmentsModule','departments/departments.service','DepartmentsService','department',
  s=>s.create({name:'Synth Dept '+S}), (s,id)=>s.update(id,{name:'Synth Dept2 '+S}), (s,id)=>s.remove(id), (s,id)=>s.findOne(id)],
 ['designations.writes','designations/designations.module','DesignationsModule','designations/designations.service','DesignationsService','designation',
  s=>s.create({name:'Synth Desig '+S,level:99}), (s,id)=>s.update(id,{name:'Synth Desig2 '+S}), (s,id)=>s.remove(id), (s,id)=>s.findOne(id)],
 ['tags.writes','tags/tags.module','TagsModule','tags/tags.service','TagsService','tag',
  s=>s.create({name:'Synth Tag '+S,slug:'synth-tag-'+S}), (s,id)=>s.update(id,{name:'Synth Tag2 '+S}), (s,id)=>s.remove(id), (s,id)=>s.findOne(id)],
 ['brands.writes','brands/brands.module','BrandsModule','brands/brands.service','BrandsService','brand',
  s=>s.create({name:'Synth Brand '+S,slug:'synth-brand-'+S,isActive:false}), (s,id)=>s.update(id,{name:'Synth Brand2 '+S}), (s,id)=>s.remove(id), (s,id)=>s.findOne(id)],
 ['categories.writes','categories/categories.module','CategoriesModule','categories/categories.service','CategoriesService','category',
  s=>s.create({name:'Synth Cat '+S,slug:'synth-cat-'+S,isActive:false,showInMenu:false}), (s,id)=>s.update(id,{name:'Synth Cat2 '+S}), (s,id)=>s.remove(id), (s,id)=>s.findOne(id)],
 ['expense-categories.writes','expense-categories/expense-categories.module','ExpenseCategoriesModule','expense-categories/expense-categories.service','ExpenseCategoriesService','expenseCategory',
  s=>s.create({name:'Synth ExpCat '+S,slug:'synth-expcat-'+S}), (s,id)=>s.update(id,{name:'Synth ExpCat2 '+S}), (s,id)=>s.remove(id), null],
 ['suppliers.writes','suppliers/suppliers.module','SuppliersModule','suppliers/suppliers.service','SuppliersService','supplier',
  s=>s.create({name:'Synth Supplier '+S,slug:'synth-supplier-'+S}), (s,id)=>s.update(id,{name:'Synth Supplier2 '+S}), (s,id)=>s.remove(id), null],
 ['attributes.writes','attributes/attributes.module','AttributesModule','attributes/attributes.service','AttributesService','attribute',
  s=>s.create({name:'Synth Attr '+S}), (s,id)=>s.update(id,{name:'Synth Attr2 '+S}), (s,id)=>s.remove(id), null],
 ['size-charts.writes','size-charts/size-charts.module','SizeChartsModule','size-charts/size-charts.service','SizeChartsService','sizeChart',
  s=>s.create({name:'Synth Size '+S}), (s,id)=>s.update(id,{name:'Synth Size2 '+S}), (s,id)=>s.remove(id), null],
 ['store-locations.writes','store-locations/store-locations.module','StoreLocationsModule','store-locations/store-locations.service','StoreLocationsService','storeLocation',
  s=>s.create({name:'Synth Loc '+S,type:'BRANCH',address:'Synthetic replay address',isActive:false}), (s,id)=>s.update(id,{name:'Synth Loc2 '+S}), (s,id)=>s.remove(id), null],
 ['warehouses.writes','warehouses/warehouses.module','WarehousesModule','warehouses/warehouses.service','WarehousesService','warehouse',
  s=>s.create({name:'Synth WH '+S,isActive:false}), (s,id)=>s.update(id,{name:'Synth WH2 '+S}), (s,id)=>s.remove(id), (s,id)=>s.findOne(id)],
 ['access-presets.writes','access-presets/access-presets.module','AccessPresetsModule','access-presets/access-presets.service','AccessPresetsService','accessPreset',
  s=>s.create({name:'Synth Preset '+S,permissions:['view_orders']}), (s,id)=>s.update(id,{name:'Synth Preset2 '+S}), (s,id)=>s.remove(id), null],
 ['hr-leave.writes','hr-leave/hr-leave.module','HrLeaveModule','hr-leave/hr-leave.service','HrLeaveService','leaveType',
  s=>s.createType({name:'Synth Leave '+S,code:'SYN_'+S.toUpperCase(),daysPerYear:1}), (s,id)=>s.updateType(id,{daysPerYear:2}), (s,id)=>s.deleteType(id), null],
 // hr-shifts: deactivate is soft (isActive=false, row remains,
 // service:366-388); unique name+code still hold on inactive row,
 // so per-run suffix on BOTH + Prisma hard-delete cleanup below
 // (no assignments on synthetic row, FK Restrict schema:3709).
 // Code pre-normalized uppercase (DTO transform bypassed on direct
 // service call, dto/shift.dto.ts:25-31).
 ['hr-shifts.writes','hr-shifts/hr-shifts.module','HrShiftsModule','hr-shifts/hr-shifts.service','ShiftService','shiftPreset',
  s=>s.createPreset({name:'Synth Shift '+S,code:'SYN_'+S.toUpperCase(),startTime:'09:00',endTime:'17:00',graceMinutes:10,breakMinutes:60}),
  (s,id)=>s.updatePreset(id,{graceMinutes:15}), (s,id)=>s.deactivatePreset(id), (s,id)=>s.getPreset(id)],
 // tasks: 2nd arg is creator UserProfile.id (FK schema:388-392),
 // NOT betterAuthUserId. Auto-lookup first test-tenant profile.
 ['tasks.writes','tasks/tasks.module','TasksModule','tasks/tasks.service','TasksService','task',
  async(s,app)=>{const prisma=app.get(PrismaService,{strict:false});
    const u=await withTimeout(runWithTenant({tenantId:TENANT,slug:SLUG},
      ()=>prisma.userProfile.findFirst({orderBy:{createdAt:'asc'},select:{id:true}})),
      SEED_TIMEOUT_MS,'seed:tasks-user-profile');
    if(!u)throw new Error('no UserProfile in test tenant — seed one first');
    return s.create({title:'Synth Task '+S,status:'todo',label:'documentation',priority:'low'},u.id);},
  (s,id)=>s.update(id,{title:'Synth Task2 '+S}), (s,id)=>s.remove(id), (s,id)=>s.findOne(id)],
];
// SKIP (env ON in safe file, proof still needed per closure — do
// not force into this script): addresses (needs userId-scoped
// create/update/remove + default-address side effects check),
// campaigns (template create only; send path must stay unproven/
// untouched, needs no-send guardrail proof), cms-pages (create
// isActive=false + slug collision + template-pages init interplay),
// job-postings (no hard delete; close/unpublish lifecycle +
// public-listing visibility proof), landing-pages (draft-only,
// publish path excluded, slug/domain visibility proof), media
// (file upload + derivative queue + storage cleanup; MediaQueue
// stub would mask real queue behaviour — needs real-queue proof),
// reviews (needs productId seed + moderation/visibility state proof).
const SELECTED_DEFS = REPLAY_PART === 0 ? DEFS
  : DEFS.slice((REPLAY_PART - 1) * REPLAY_PART_SIZE, REPLAY_PART * REPLAY_PART_SIZE);
if (!SELECTED_DEFS.length)
  throw new Error(`REPLAY_PART=${REPLAY_PART} selects no closures — STOP`);
const C = SELECTED_DEFS.map(([key,mp,mn,sp,sn,model,create,update,remove,read])=>({key,
 env:key.toUpperCase().replace(/[^A-Z0-9]/g,'_'),mod:load(mp)[mn],svc:load(sp)[sn],
 model,create,update,remove,read}));
class ConfigStubModule {}
Global()(ConfigStubModule);
Module({providers:[{provide:ConfigService,useValue:{get:(k,d)=>process.env[k]??d,getOrThrow:(k)=>{if(process.env[k]===undefined)throw new Error(`Config ${k} missing`);return process.env[k];}}}],exports:[ConfigService]})(ConfigStubModule);
// MediaQueue stub, never real QueueModule (run #7): real
// MediaQueueService.onModuleInit pauses/resumes the live queue,
// registers recover scheduler, boot-backfills derivatives. Proxy
// throws on any unstubbed method instead of silently succeeding.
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
    throw new Error(`MediaQueueService stub: ${String(prop)} not stubbed — replay must not enqueue real media jobs`);
  },
});
class MediaQueueStubModule {}
Global()(MediaQueueStubModule);
Module({providers:[{provide:MediaQueueService,useValue:mediaQueueStub}],exports:[MediaQueueService]})(MediaQueueStubModule);
// Bull root (run #9 hang): modules registerQueue but BullModule.
// forRootAsync lives only in @Global QueueModule; without it Bull
// defaults Redis localhost:6379 and context init never completes.
// Factory replicates queue/queue.module.ts Redis env parsing
// exactly. Real QueueModule must NOT be imported (MediaQueue
// onModuleInit side effects, stub covers the token). Duplicate
// forRootAsync if a part module imports QueueModule: same factory,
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
Module({ imports:[bullRootModule,PrismaModule,PermissionsModule,ConfigStubModule,MediaQueueStubModule,CacheModule,FeatureFlagsModule,SecurityModule,StockModule,...C.map(c=>c.mod)] })(EvidenceModule);
(async()=>{
  const out=(l,v)=>console.log('EVIDENCE',l,JSON.stringify(v));
  // Env-assert scoped to this part: master ON, closure ON for the
  // test tenant cohort, shadow companion cleared (writes must
  // never dual-execute; a shadow trio left true is a STOP).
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
  out('part',{part:REPLAY_PART||'all',of:Math.ceil(DEFS.length/REPLAY_PART_SIZE),
    closures:C.map(c=>c.key)});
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
  const rowExists=async(c,id)=>{ const row=await withTimeout(
    runWithTenant(ctx,()=>prisma[c.model].findFirst({where:{id},select:{id:true}})),
    PROBE_TIMEOUT_MS,c.key+' row-exists'); return !!row; };
  for(const c of C){
    out('start',{key:c.key,part:REPLAY_PART||'all',ts:new Date().toISOString()});
    const svc=app.get(c.svc,{strict:false}); let id=null;
    try{
      const created=await withTimeout(runWithTenant(ctx,()=>c.create(svc,app)),
        PROBE_TIMEOUT_MS,c.key+' create');
      id=created?.id||created?.data?.id||rowsOf(created)[0]?.id;
      if(!id) throw new Error('no id from create: '+JSON.stringify(created).slice(0,200));
      if(c.read){
        const back=await withTimeout(runWithTenant(ctx,()=>c.read(svc,id)),
          PROBE_TIMEOUT_MS,c.key+' readback');
        if(!back||(back.id&&back.id!==id)) throw new Error('readback mismatch');
      } else if(!(await rowExists(c,id))) throw new Error('created row not found');
      await withTimeout(runWithTenant(ctx,()=>c.update(svc,id)),
        PROBE_TIMEOUT_MS,c.key+' update');
      // Wrong-tenant remove MUST throw (404/P2025 — attributes and
      // hr-shifts deactivate surface raw P2025, still a throw) and
      // the row must still exist afterwards. A returned remove is
      // a DEC-25 leak.
      let wrongThrew=false, wrongErr=null;
      try{ await withTimeout(runWithTenant(wrongCtx,()=>c.remove(svc,id)),
        PROBE_TIMEOUT_MS,c.key+' wrong-tenant-remove'); }
      catch(e){ wrongThrew=true; wrongErr=String(e?.message||e).slice(0,160); }
      const stillThere=await rowExists(c,id);
      out(c.key+'-wrong-tenant-remove',{threw:wrongThrew,err:wrongErr,stillThere});
      if(!wrongThrew||!stillThere){
        out('FAIL',c.key+' wrong-tenant remove LEAK/unproven'); fail=true;
      }
      const removed=await withTimeout(runWithTenant(ctx,()=>c.remove(svc,id)),
        PROBE_TIMEOUT_MS,c.key+' remove');
      if(c.key==='hr-shifts.writes'&&removed?.isActive!==false)
        throw new Error('deactivate did not return isActive=false');
      // Verify gone: hard delete for all except hr-shifts (soft);
      // hr-shifts row is hard-deleted in cleanup below.
      if(c.key!=='hr-shifts.writes'&&(await rowExists(c,id)))
        throw new Error('row still exists after remove');
      out(c.key+'-gate',{pass:true});
    }catch(e){
      out('FAIL',c.key+' '+String(e?.message||e).slice(0,240)); fail=true;
      if(isTimeout(e)) fatal=true;
    }finally{
      // Cleanup even on failure: service remove first (hr-shifts:
      // deactivate), Prisma deleteMany fallback for the synthetic
      // id only (also the hr-shifts hard-delete). Never touches
      // any other row.
      if(id){
        try{ await withTimeout(runWithTenant(ctx,()=>c.remove(svc,id)),
          PROBE_TIMEOUT_MS,c.key+' cleanup-remove'); }catch(_){}
        try{ const del=await withTimeout(runWithTenant(ctx,
          ()=>prisma[c.model].deleteMany({where:{id}})),
          PROBE_TIMEOUT_MS,c.key+' cleanup-prisma');
          out(c.key+'-cleanup',{prismaDeleted:del?.count??null});
        }catch(e){ out(c.key+'-cleanup-error',String(e?.message||e).slice(0,160)); }
      }
      mem(c.key+'-memory');
    }
  }
  // Verdict BEFORE close (close can hang; run #8/#9 lesson),
  // explicit exit codes: 0 pass, 2 gate fail, 1 fatal/timeout.
  console.log(fail?'EVIDENCE FAIL part='+(REPLAY_PART||'all')+' closures='+C.length
    :'EVIDENCE DONE PASS part='+(REPLAY_PART||'all')+' closures='+C.length);
  try{ await withTimeout(app.close(),CLOSE_TIMEOUT_MS,'app-close'); }
  catch(e){ out('close-error',String(e?.message||e).slice(0,160)); }
  process.exit(fatal?1:(fail?2:0));
})().catch(e=>{console.error('EVIDENCE FAILED',String(e?.stack||e).slice(0,500));process.exit(1);});
