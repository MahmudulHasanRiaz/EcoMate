// Generalized paced shadow replay (next-10 authenticated reads).
// Sequential per closure, drain after every read (global shadow cap).
// Seed-if-empty via Prisma services (closures OFF); list-only closures
// allow empty. Fast-mode gates (Boss 2026-12-19): TARGET=20 shadowRuns>=15 diff0 dropped<=0.05, no p95 gate (p95 reported only)
// shadowErrors0 wrong-tenant list0/detail404. Run tenant-api /app.
require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { Module, Global } = require('@nestjs/common');
const { PrismaModule } = require('./dist/src/prisma/prisma.module');
const { PermissionsModule } = require('./dist/src/permissions/permissions.module');
const { PrismaService } = require('./dist/src/prisma/prisma.service');
const { MediaQueueService } = require('./dist/src/media/media-queue/media-queue.service');
const { SHADOW_COMPARE } = require('./dist/src/database/shadow');
const { runWithTenant } = require('./dist/src/tenancy/tenant-context');
const { randomUUID } = require('crypto');
const load = (p) => require(`./dist/src/${p}`);
const TENANT = process.env.REPLAY_TENANT || 'b06fb91f-57c4-41d6-b334-750996783b95';
const SLUG = process.env.REPLAY_SLUG || 'features-test-store';
const TARGET = Number(process.env.REPLAY_TARGET || 20);
const rowsOf = (r) => (Array.isArray(r) ? r : r?.data || r?.items || []);
// key, module, service, list, one|null, seed|null
const DEFS = [
 ['hr-shifts.reads','hr-shifts/hr-shifts.module','HrShiftsModule','hr-shifts/hr-shifts.service','ShiftService',
  s=>s.listPresets(true),(s,id)=>s.getPreset(id),
  s=>s.createPreset({name:'Shadow Shift',code:'SHADOW_SHIFT',startTime:'09:00',endTime:'17:00',graceMinutes:10,breakMinutes:60})],
 ['tasks.reads','tasks/tasks.module','TasksModule','tasks/tasks.service','TasksService',
  s=>s.findAll({page:1,perPage:20}),(s,id)=>s.findOne(id),
  async(s,app)=>{const u=await app.get(PrismaService).userProfile.findFirst({where:{tenantId:TENANT},select:{id:true}});if(!u)throw new Error('no UserProfile in tenant for tasks seed');await s.create({title:'Shadow Task',status:'todo',label:'documentation',priority:'low'},u.id);}],
 ['accounts.reads','accounts/accounts.module','AccountsModule','accounts/accounts.service','AccountsService',
  s=>s.findAll(),(s,id)=>s.findOne(id),
  s=>s.create({code:'SHADOW-ACC',name:'Shadow Account',type:'expense'})],
 ['financial-periods.reads','financial-periods/financial-periods.module','FinancialPeriodsModule','financial-periods/financial-periods.service','FinancialPeriodsService',
  s=>s.findAll(),(s,id)=>s.findOne(id),
  s=>s.create({name:'Shadow Period',startDate:new Date('2099-01-01'),endDate:new Date('2099-01-31')})],
 ['hr-leave.reads','hr-leave/hr-leave.module','HrLeaveModule','hr-leave/hr-leave.service','HrLeaveService',
  s=>s.listTypes({}),null,
  s=>s.createType({name:'Shadow Leave',code:'SHADOW_LEAVE',daysPerYear:1})],
 ['channel-entities.reads','channel-entities/channel-entities.module','ChannelEntitiesModule','channel-entities/channel-entities.service','ChannelEntitiesService',
  s=>s.listEntities(),null,
  s=>s.createEntity({channel:'PHONE_CALL',name:'Shadow Entity'})],
 ['activity-logs.reads','activity-logs/activity-logs.module','ActivityLogsModule','activity-logs/activity-logs.service','ActivityLogsService',
  s=>s.list({page:1,perPage:20}),null,null],
 ['media.reads','media/media.module','MediaModule','media/media.service','MediaService',
  s=>s.findAll({page:1,perPage:20}),(s,id)=>s.findOne(id),null],
 ['shipment.reads','shipment/shipment.module','ShipmentModule','shipment/shipment.service','ShipmentService',
  s=>s.findAll({page:1,perPage:20}),null,null],
 ['expenses.reads','expenses/expenses.module','ExpensesModule','expenses/expenses.service','ExpensesService',
  s=>s.findAll(1,20),(s,id)=>s.findOne(id),null],
];
const CLOSURES = DEFS.map(([key,mp,mn,sp,sn,list,one,seed])=>({
  key, env:key.toUpperCase().replace(/[^A-Z0-9]/g,'_'),
  mod:load(mp)[mn], svc:load(sp)[sn], list, one, seed }));
class MediaQueueStubModule {}
Global()(MediaQueueStubModule);
Module({providers:[{provide:MediaQueueService,useValue:{}}],exports:[MediaQueueService]})(MediaQueueStubModule);
class EvidenceModule {}
Module({ imports:[PrismaModule,PermissionsModule,MediaQueueStubModule,...CLOSURES.map(c=>c.mod)] })(EvidenceModule);
(async()=>{
  for(const k of ['DRIZZLE_DATABASE_ENABLED','DRIZZLE_SHADOW_ENABLED'])
    if(process.env[k]!=='true') throw new Error(`ENV MISMATCH ${k} — STOP`);
  for(const c of CLOSURES){
    const need={[`DRIZZLE_SHADOW_CLOSURE_${c.env}`]:'true',
      [`DRIZZLE_SHADOW_CLOSURE_${c.env}_TENANTS`]:TENANT,
      [`DRIZZLE_SHADOW_CLOSURE_${c.env}_SAMPLE_RATE`]:'1'};
    for(const [k,v] of Object.entries(need))
      if(process.env[k]!==v) throw new Error(`ENV MISMATCH ${k}=${process.env[k]} expected ${v} — STOP`);
    if(process.env[`DRIZZLE_CLOSURE_${c.env}`]) throw new Error(`${c.key} closure ON — STOP`);
  }
  const app=await NestFactory.createApplicationContext(EvidenceModule,{logger:['log','warn','error']});
  const shadow=app.get(SHADOW_COMPARE), ctx={tenantId:TENANT,slug:SLUG};
  const out=(l,v)=>console.log('EVIDENCE',l,JSON.stringify(v)); let fail=false;
  try{
    for(const c of CLOSURES){
      const svc=app.get(c.svc,{strict:false}); let id;
      let rows;
      await runWithTenant(ctx,async()=>{rows=rowsOf(await c.list(svc));});
      await shadow.drain(); // seed must not race queued shadow read (hr-shifts diff)
      if(!rows.length&&c.seed){
        await runWithTenant(ctx,async()=>{await c.seed(svc,app);rows=rowsOf(await c.list(svc));});
        await shadow.drain(); out(c.key+'-seeded',rows.length);
      }
      id=rows[0]?.id; out(c.key+'-seed-count',rows.length);
      await shadow.drain(); const t0=Date.now();
      for(let i=0;i<TARGET;i++){
        await runWithTenant(ctx,async()=>{ i%2&&c.one&&id?await c.one(svc,id):await c.list(svc); });
        await shadow.drain();
        if((i+1)%25===0) out(c.key+'-paced-'+(i+1),shadow.metrics(c.key).shadowRuns);
      }
      await runWithTenant({tenantId:randomUUID(),slug:'evidence-wrong-tenant'},async()=>{
        const n=rowsOf(await c.list(svc)).length; out(c.key+'-wrong-tenant-list',n);
        if(n) fail=true;
        if(c.one&&id){ try{await c.one(svc,id);out(c.key+'-wrong-tenant-detail','LEAK-FAIL');fail=true;}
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
    }
    console.log(fail?'EVIDENCE FAIL':'EVIDENCE DONE PASS');
    if(fail) process.exitCode=2;
  } finally { await app.close(); }
})().catch(e=>{console.error('EVIDENCE FAILED',e);process.exit(1);});
