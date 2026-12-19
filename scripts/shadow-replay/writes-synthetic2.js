// Writes synthetic proof, SKIP-7 closures (safe-15 companion).
// Prereq: writes-skip7-env.txt applied (7 closures ON test tenant,
// shadow companions cleared), DRIZZLE_DATABASE_ENABLED=true.
// Per closure: create synthetic (inactive/draft/unpublished) ->
// readback -> update -> wrong-tenant update/remove MUST throw +
// row still exists -> remove/unpublish cleanup -> verify gone or
// invisible. Cleanup in finally, synthetic ids only. Unique
// names/slugs carry per-run suffix. Parts: 1=addresses,campaigns,
// cms-pages,job-postings 2=landing-pages,media,reviews.
// Guardrails (mirror evidence 2026-12-19):
// - addresses userId=UserProfile.id (schema:461,474; guard stamps
//   profile.id central-session-auth.guard.ts:193-195), create
//   isDefault:false explicit (create defaults count===0 -> true
//   and clears others, addresses.service.ts:175-182); existing
//   default verified unchanged; delete never promotes (:212-214).
// - campaigns template+campaign draft only, NEVER send/schedule:
//   create status='draft' even with scheduledAt (schema:1510, repo
//   hardcodes draft); only sendCampaign/sendTest enqueue
//   (campaigns.service.ts:496,581) — EmailQueueService.send is
//   spied+blocked in this process and must stay 0 calls.
// - cms-pages isActive:false+showInFooter:false+type:'content',
//   unique non-template slug (onModuleInit seeds fixed template
//   slugs active, cms-pages.service.ts:133-175; remove hard delete
//   :425-440). Public proof findBySlug 404 + findActivePublic
//   absent (:242-249,316-322).
// - job-postings DRAFT->CLOSED, no hard delete exists (service/
//   controller/repo create+update only); cleanup Prisma
//   deleteMany synthetic id only, evidence printed. Public
//   listPublic/findPublicBySlug PUBLISHED-only (:69-74,289-314).
//   assertCareersFeature in service: entitlements canUse patched
//   replay-only (batch B pattern), writes gate still genuine.
// - landing-pages draft only: create defaults isActive=false,
//   isDraft=true (repo:467-471), publish() NEVER called;
//   findPublishedBySlug requires isActive&&!isDraft (:363-368).
//   pageType omitted (custom is entitlement-gated :389).
// - media: ingestFromMulter unique ID3 audio buffer (magic
//   file-validation.ts:57-66; dedup by (tenantId,hash)
//   media.service.ts:1086-1100 so buffer unique per run). Real
//   storage write happens (no memory provider, storage.service
//   :322-330) and remove() deletes storage key (:553) — that is
//   the cleanup. media.writes covers updateMeta/move/attach/
//   folders only (:387,774,793,816,1707,1755,1831,1867); ingest
//   + remove are pinned Prisma/ingest-sync. MediaQueue stub
//   records schedule/deleteDerivatives, never enqueues.
// - reviews: product auto-lookup (none => FAIL evidence, never
//   fabricate), unique name+mobile (dup guard productId+(mobile
//   OR name) reviews.service.ts:345-356), approved:false always
//   (:364), public list approved-only (:166); approve is the
//   update leg (briefly public on TEST tenant only), then
//   remove. notifyBridgeReview resolves via ModuleRef — no
//   StoresModule in this context, swallowed (bridge-notify:57-63).
const REPLAY_PART_RAW = process.env.REPLAY_PART;
const REPLAY_PART = REPLAY_PART_RAW === undefined ? 0 : Number(REPLAY_PART_RAW);
if (REPLAY_PART_RAW !== undefined && ![1,2].includes(REPLAY_PART))
  throw new Error(`REPLAY_PART=${REPLAY_PART_RAW} invalid (want 1|2) — STOP`);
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
 ['addresses.writes','addresses/addresses.module','AddressesModule','addresses/addresses.service','AddressesService','address'],
 ['campaigns.writes','campaigns/campaigns.module','CampaignsModule','campaigns/campaigns.service','CampaignsService','emailCampaign'],
 ['cms-pages.writes','cms-pages/cms-pages.module','CmsPagesModule','cms-pages/cms-pages.service','CmsPagesService','cmsPage'],
 ['job-postings.writes','job-postings/job-postings.module','JobPostingsModule','job-postings/job-postings.service','JobPostingsService','jobPosting'],
 ['landing-pages.writes','landing-pages/landing-pages.module','LandingPagesModule','landing-pages/landing-pages.service','LandingPagesService','landingPage'],
 ['media.writes','media/media.module','MediaModule','media/media.service','MediaService','media'],
 ['reviews.writes','reviews/reviews.module','ReviewsModule','reviews/reviews.service','ReviewsService','review'],
];
const PART_KEYS = {1:DEFS.slice(0,4).map(d=>d[0]),2:DEFS.slice(4).map(d=>d[0])};
const SELECTED = REPLAY_PART===0 ? DEFS : DEFS.filter(d=>PART_KEYS[REPLAY_PART].includes(d[0]));
const C = SELECTED.map(([key,mp,mn,sp,sn,model])=>({key,
 env:key.toUpperCase().replace(/[^A-Z0-9]/g,'_'),mod:load(mp)[mn],svc:load(sp)[sn],model}));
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
  out('part',{part:REPLAY_PART||'all',of:2,closures:C.map(c=>c.key)});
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

  const RUNNERS = {
  'addresses.writes': async(c,svc,state)=>{
    const profile=await call('seed:address-profile',()=>runWithTenant(ctx,
      ()=>prisma.userProfile.findFirst({orderBy:{createdAt:'asc'},select:{id:true}})),SEED_TIMEOUT_MS);
    assert(profile,'no UserProfile in test tenant — seed one first');
    const userId=profile.id;
    const before=rowsOf(await inCtx('addresses findAll-before',()=>svc.findAll(userId)));
    const defaultBefore=before.find(a=>a.isDefault)?.id||null;
    const created=await inCtx('addresses create',()=>svc.create(userId,
      {label:'Synth '+S,fullName:'Synth Replay',phoneNumber:'01700000000',
       street:'Synthetic street',city:'Dhaka',isDefault:false}));
    state.id=created.id; assert(state.id,'no id from create');
    assert(created.isDefault===false,'synthetic address became default');
    const back=await inCtx('addresses readback',()=>svc.findOne(userId,state.id));
    assert(back?.id===state.id,'readback mismatch');
    await inCtx('addresses update',()=>svc.update(userId,state.id,{label:'Synth2 '+S}));
    const after=rowsOf(await inCtx('addresses findAll-after',()=>svc.findAll(userId)));
    const defaultAfter=after.find(a=>a.isDefault)?.id||null;
    out(c.key+'-default-unchanged',{defaultBefore,defaultAfter});
    assert(defaultBefore===defaultAfter,'existing default address changed');
    await wrongMustThrow(c,'update',()=>svc.update(userId,state.id,{label:'Leak'}));
    await wrongMustThrow(c,'remove',()=>svc.remove(userId,state.id));
    assert(await rowExists(c.model,state.id),'row gone after wrong-tenant attempts');
    await inCtx('addresses remove',()=>svc.remove(userId,state.id));
    assert(!(await rowExists(c.model,state.id)),'row still exists after remove');
    state.done=true;
  },
  'campaigns.writes': async(c,svc,state)=>{
    // Spy+block the only enqueue entry point in this process.
    let sendCalls=0;
    try{ const eq=app.get(EmailQueueService,{strict:false});
      eq.send=async()=>{ sendCalls++; throw new Error('REPLAY BLOCKED emailQueue.send'); };
      out(c.key+'-email-queue-spy','installed');
    }catch(e){ out(c.key+'-email-queue-spy-FAILED',String(e?.message||e).slice(0,160)); }
    const tpl=await inCtx('campaigns createTemplate',()=>svc.createTemplate(
      {name:'Synth Template '+S,subject:'Synth subject',body:'Synth body',isActive:false}));
    state.templateId=tpl.id; assert(state.templateId,'no template id');
    const tplBack=await inCtx('campaigns findTemplate',()=>svc.findTemplate(state.templateId));
    assert(tplBack?.id===state.templateId,'template readback mismatch');
    await inCtx('campaigns updateTemplate',()=>svc.updateTemplate(state.templateId,
      {subject:'Synth subject 2'}));
    const camp=await inCtx('campaigns create',()=>svc.create(
      {name:'Synth Campaign '+S,subject:'Synth subject',templateId:state.templateId,
       content:'Synth body',recipients:[],
       scheduledAt:new Date(Date.now()+86400000)}));
    state.id=camp.id; assert(state.id,'no campaign id');
    assert(camp.status==='draft','campaign not draft: '+camp.status);
    const back=await inCtx('campaigns readback',()=>svc.findOne(state.id));
    assert(back?.status==='draft'&&!back.sentAt,'campaign sent/scheduled state leaked');
    await inCtx('campaigns update',()=>svc.update(state.id,{subject:'Synth subject 2'}));
    const after=await inCtx('campaigns readback2',()=>svc.findOne(state.id));
    out(c.key+'-no-send-state',{status:after.status,sentAt:after.sentAt||null,
      totalSent:after.totalSent??null,totalFailed:after.totalFailed??null,sendCalls});
    assert(after.status==='draft'&&!after.sentAt&&sendCalls===0,
      'campaign send/schedule side effect detected');
    await wrongMustThrow(c,'update',()=>svc.update(state.id,{subject:'Leak'}));
    await wrongMustThrow(c,'remove',()=>svc.remove(state.id));
    await wrongMustThrow(c,'removeTemplate',()=>svc.removeTemplate(state.templateId));
    assert(await rowExists(c.model,state.id),'campaign gone after wrong-tenant attempts');
    assert(await rowExists('emailTemplate',state.templateId),'template gone after wrong-tenant attempts');
    await inCtx('campaigns remove',()=>svc.remove(state.id));
    assert(!(await rowExists(c.model,state.id)),'campaign still exists after remove');
    state.id=null;
    await inCtx('campaigns removeTemplate',()=>svc.removeTemplate(state.templateId));
    assert(!(await rowExists('emailTemplate',state.templateId)),'template still exists after remove');
    state.templateId=null; state.done=true;
  },
  'cms-pages.writes': async(c,svc,state)=>{
    const slug='synth-page-'+S;
    const created=await inCtx('cms create',()=>svc.create(
      {slug,title:'Synth Page '+S,content:'',isActive:false,showInFooter:false,type:'content'}));
    state.id=created.id; assert(state.id,'no id from create');
    const back=await inCtx('cms readback',()=>svc.findOne(state.id));
    assert(back?.id===state.id&&back.isActive===false,'readback mismatch/inactive unproven');
    await mustThrow(c,'public-findBySlug',()=>svc.findBySlug(slug));
    const pub=rowsOf(await inCtx('cms findActivePublic',()=>svc.findActivePublic()));
    assert(!pub.some(p=>p.id===state.id||p.slug===slug),'inactive page in public list');
    await inCtx('cms update',()=>svc.update(state.id,{title:'Synth Page2 '+S}));
    await wrongMustThrow(c,'update',()=>svc.update(state.id,{title:'Leak'}));
    await wrongMustThrow(c,'remove',()=>svc.remove(state.id));
    assert(await rowExists(c.model,state.id),'row gone after wrong-tenant attempts');
    await inCtx('cms remove',()=>svc.remove(state.id));
    assert(!(await rowExists(c.model,state.id)),'row still exists after remove');
    state.done=true;
  },
  'job-postings.writes': async(c,svc,state)=>{
    const created=await inCtx('job create',()=>svc.create(
      {title:'Synth Job '+S,location:'Dhaka',description:'Synthetic replay posting',status:'DRAFT'}));
    state.id=created.id; assert(state.id,'no id from create');
    assert(created.status==='DRAFT','posting not DRAFT: '+created.status);
    const back=await inCtx('job readback',()=>svc.findAdmin(state.id));
    assert(back?.id===state.id,'readback mismatch');
    const slug=back.slug||created.slug;
    if(slug) await mustThrow(c,'public-findBySlug',()=>svc.findPublicBySlug(slug));
    const pub=rowsOf(await inCtx('job listPublic',()=>svc.listPublic({})));
    assert(!pub.some(p=>p.id===state.id),'draft posting in public list');
    await inCtx('job update-close',()=>svc.update(state.id,
      {title:'Synth Job2 '+S,status:'CLOSED'}));
    const closed=await inCtx('job readback-closed',()=>svc.findAdmin(state.id));
    assert(closed?.status==='CLOSED','posting not CLOSED after update');
    await wrongMustThrow(c,'update',()=>svc.update(state.id,{status:'PUBLISHED'}));
    assert(await rowExists(c.model,state.id),'row gone after wrong-tenant attempt');
    // No hard-delete route exists; synthetic-id Prisma cleanup.
    out(c.key+'-cleanup-note','no service delete; prisma deleteMany synthetic id only');
    await cleanupPrisma(c,c.model,state.id);
    assert(!(await rowExists(c.model,state.id)),'row still exists after cleanup');
    state.done=true;
  },
  'landing-pages.writes': async(c,svc,state)=>{
    const slug='synth-landing-'+S;
    const created=await inCtx('landing create',()=>svc.create(
      {title:'Synth Landing '+S,slug}));
    state.id=created.id; assert(state.id,'no id from create');
    const back=await inCtx('landing readback',()=>svc.findById(state.id));
    assert(back?.id===state.id,'readback mismatch');
    out(c.key+'-draft-state',{isActive:back.isActive??null,isDraft:back.isDraft??null,
      publishedAt:back.publishedAt||null});
    assert(back.isActive!==true&&back.isDraft!==false,'landing page not draft/inactive');
    await mustThrow(c,'public-findPublishedBySlug',()=>svc.findPublishedBySlug(slug));
    await inCtx('landing update',()=>svc.update(state.id,{title:'Synth Landing2 '+S}));
    const after=await inCtx('landing readback2',()=>svc.findById(state.id));
    assert(after.isActive!==true&&after.isDraft!==false,'update published the page');
    await wrongMustThrow(c,'update',()=>svc.update(state.id,{title:'Leak'}));
    await wrongMustThrow(c,'remove',()=>svc.remove(state.id));
    assert(await rowExists(c.model,state.id),'row gone after wrong-tenant attempts');
    await inCtx('landing remove',()=>svc.remove(state.id));
    assert(!(await rowExists(c.model,state.id)),'row still exists after remove');
    state.done=true;
  },
  'media.writes': async(c,svc,state)=>{
    const buffer=Buffer.concat([Buffer.from('ID3'),Buffer.from('synth-'+S+'-'+randomUUID())]);
    const created=await inCtx('media ingest',()=>svc.ingestFromMulter(
      {buffer,mimetype:'audio/mpeg',size:buffer.length,originalname:'synth-'+S+'.mp3'},
      {filename:'synth-'+S+'.mp3',alt:'Synth media '+S}));
    state.id=created.id; assert(state.id,'no id from ingest (dedup hit?)');
    const back=await inCtx('media readback',()=>svc.findOne(state.id));
    assert(back?.id===state.id,'readback mismatch');
    await inCtx('media updateMeta',()=>svc.updateMeta(state.id,{alt:'Synth media2 '+S}));
    const after=await inCtx('media readback2',()=>svc.findOne(state.id));
    assert((after.alt||'').includes('Synth media2'),'updateMeta not persisted');
    await wrongMustThrow(c,'updateMeta',()=>svc.updateMeta(state.id,{alt:'Leak'}));
    await wrongMustThrow(c,'remove',()=>svc.remove(state.id));
    assert(await rowExists(c.model,state.id),'row gone after wrong-tenant attempts');
    await inCtx('media remove',()=>svc.remove(state.id));
    assert(!(await rowExists(c.model,state.id)),'row still exists after remove');
    out(c.key+'-queue-stub-calls',{calls:mediaQueueCalls.filter(([,id])=>id===state.id)});
    state.done=true;
  },
  'reviews.writes': async(c,svc,state)=>{
    const product=await call('seed:review-product',()=>runWithTenant(ctx,
      ()=>prisma.product.findFirst({orderBy:{createdAt:'asc'},select:{id:true,slug:true}})),SEED_TIMEOUT_MS);
    assert(product,'no product in test tenant — BLOCKER, seed a product first');
    const mobile='017'+String(Date.now()).slice(-8);
    const created=await inCtx('reviews create',()=>svc.create(
      {productId:product.id,customerName:'Synth Reviewer '+S,rating:5,
       text:'Synthetic replay review',mobile}));
    state.id=created.id; assert(state.id,'no id from create');
    assert(created.approved===false,'review auto-approved');
    const pending=await inCtx('reviews findAll-pending',
      ()=>svc.findAll({status:'pending',productId:product.id,page:1,perPage:50}));
    assert(rowsOf(pending).some(r=>r.id===state.id),'pending review not in admin list');
    if(product.slug){
      const pub=await inCtx('reviews public-before-approve',
        ()=>svc.findByProductSlug(product.slug,1,50));
      assert(!rowsOf(pub).some(r=>r.id===state.id),'unapproved review is public');
    }
    await wrongMustThrow(c,'approve',()=>svc.approve(state.id));
    await wrongMustThrow(c,'remove',()=>svc.remove(state.id));
    assert(await rowExists(c.model,state.id),'row gone after wrong-tenant attempts');
    const stillPending=await inCtx('reviews findAll-pending2',
      ()=>svc.findAll({status:'pending',productId:product.id,page:1,perPage:50}));
    assert(rowsOf(stillPending).some(r=>r.id===state.id),
      'wrong-tenant approve flipped the review');
    // Update leg = approve (test tenant only), then remove.
    const approved=await inCtx('reviews approve',()=>svc.approve(state.id));
    assert(approved?.approved===true,'approve did not persist');
    if(product.slug){
      const pub=await inCtx('reviews public-after-approve',
        ()=>svc.findByProductSlug(product.slug,1,50));
      assert(rowsOf(pub).some(r=>r.id===state.id),'approved review not public');
    }
    await inCtx('reviews remove',()=>svc.remove(state.id));
    assert(!(await rowExists(c.model,state.id)),'row still exists after remove');
    state.done=true;
  },
  };

  for(const c of C){
    out('start',{key:c.key,part:REPLAY_PART||'all',ts:new Date().toISOString()});
    const svc=app.get(c.svc,{strict:false});
    const state={id:null,templateId:null,done:false};
    try{
      await RUNNERS[c.key](c,svc,state);
      out(c.key+'-gate',{pass:true});
    }catch(e){
      out('FAIL',c.key+' '+String(e?.message||e).slice(0,240)); fail=true;
      if(isTimeout(e)) fatal=true;
    }finally{
      if(!state.done){
        // Service-remove first where a safe remove exists, then
        // Prisma deleteMany synthetic ids only. Media service
        // remove also deletes the storage object; Prisma-only
        // cleanup would orphan it (evidence if that path taken).
        if(state.id&&c.key==='media.writes'){
          try{ await inCtx(c.key+' cleanup-remove',()=>svc.remove(state.id,true)); }
          catch(e){ out(c.key+'-cleanup-remove-error',String(e?.message||e).slice(0,160)); }
        }
        await cleanupPrisma(c,c.model,state.id);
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
