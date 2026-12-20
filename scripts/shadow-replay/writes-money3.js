// Writes synthetic proof, Money batch 3 (23 closures, parts of 8).
// Automated 20; EXCLUDED from env (SKIP evidence, never faked):
// - entitlements.writes: Boss-gated billing (storage gauge +
//   storefront meter increments). Script STOPs if it is ON.
// - reconciliation.writes + reconciliation.run-claim: only reachable
//   via ReconciliationApplyService.apply(), which gates on a real
//   restore-tested backupId (a synthetic id would fake the gate),
//   claimRun sweeps stale RUNNING runs tenant-wide, and the finder
//   buildReport scans the whole tenant twice. No row-scoped
//   synthetic leg exists for finishRun/claim alone.
// Prereq ON already (money1): accounting.journal-posting +
// customer-credit.grant-spend (registry requires for courier
// adjustments/finalize/accounting-posting + import-commit).
// Partial legs: payroll.payment journal skipped (no mapped account,
// by design); courier cost-project is the projection read leg
// (writeBack stays Prisma/money-repo twin); accounting.backfill-scan
// dryRun only (scan + guard chain, zero postings); order-sms
// preflight-failed log (invalid recipient, queue never added).
// Guardrails: WORKER_MODE=api (no Bull processors registered, so no
// order-sms/marketing/courier job can be consumed or sent by this
// process; marketing allocation via a local minimal module so the
// MarketingModule scheduler bootstrap never enqueues sync-all),
// MediaQueue stub, Bull root, real Security/Stock, env-assert
// ON+cohort+shadow-not-true, sends spied/blocked 0, synthetic rows
// only, exact poisha asserts, wrong-tenant must throw (documented
// read/no-op legs assert invisibility instead), cleanup/void
// synthetic only in finally, settings snapshot/restore.
process.env.WORKER_MODE = process.env.WORKER_MODE || 'api';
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
// key, modulePath, moduleName, servicePath, serviceName, prismaModel,
// svc2Path, svc2Name, skipReason (excluded: no module load, no env)
const CS = 'courier-settlement/courier-settlement.module';
const DEFS = [
 ['payroll.writes','payroll/payroll.module','PayrollModule','payroll/payroll.service','PayrollService','payslip'],
 ['payroll.salary-structure','payroll/payroll.module','PayrollModule','payroll/payroll.service','PayrollService','salaryStructure'],
 ['payroll.generate-pay','payroll/payroll.module','PayrollModule','payroll/payroll.service','PayrollService','payslip'],
 ['payroll.ledger','hr-ledgers/hr-ledgers.module','HrLedgersModule','hr-ledgers/hr-ledgers.service','HrLedgersService','employeeEarning'],
 ['payroll.payment','hr-payments/hr-payments.module','HrPaymentsModule','hr-payments/hr-payments.service','HrPaymentsService','payrollPayment'],
 ['payroll.finalize','payroll/payroll.module','PayrollModule','payroll/payroll.service','PayrollService','payslip'],
 ['courier-settlement.writes',CS,'CourierSettlementModule','courier-settlement/column-mapping.service','CourierSettlementMappingService','courierSettlementColumnAlias','courier-settlement/activity.service','CourierSettlementActivityService'],
 ['courier-settlement.import-commit',CS,'CourierSettlementModule','courier-settlement/courier-settlement-import.service','CourierSettlementImportService','courierSettlementInvoice'],
 ['courier-settlement.cost-project',CS,'CourierSettlementModule','courier-settlement/cost-projection.service','CourierSettlementCostService','courierSettlementRow'],
 ['courier-settlement.adjustments',CS,'CourierSettlementModule','courier-settlement/adjustments.service','CourierSettlementAdjustmentsService','courierSettlementAdjustment'],
 ['courier-settlement.finalize',CS,'CourierSettlementModule','courier-settlement/courier-settlement-finalize.service','CourierSettlementFinalizeService','courierSettlementInvoice'],
 ['courier-settlement.accounting-posting',CS,'CourierSettlementModule','courier-settlement/courier-settlement-accounting.service','CourierSettlementAccountingService','journalEntry'],
 ['commissions.engine','commissions/commissions.module','CommissionsModule','commissions/commissions.service','CommissionsService','commissionEarning'],
 ['commissions.delete-rule','commissions/commissions.module','CommissionsModule','commissions/commissions.service','CommissionsService','commissionRule'],
 ['coupons.validate-apply','coupons/coupons.module','CouponsModule','coupons/coupons.service','CouponsService','coupon'],
 ['reconciliation.writes',null,null,null,null,'reconciliationRun',null,null,
  'apply() gates on real restore-tested backupId + tenant-wide finder scan; no synthetic row-scoped leg'],
 ['reconciliation.run-claim',null,null,null,null,'reconciliationRun',null,null,
  'claimRun sweeps stale RUNNING tenant-wide inside apply(); same backupId gate'],
 ['marketing.allocation',null,'LocalAllocationModule','marketing/marketing-allocation.service','MarketingAllocationService','marketingCostAllocation'],
 ['order-sms.exactly-once','order-sms/order-sms.module','OrderSmsModule','order-sms/order-sms.service','OrderSmsService','orderSmsLog'],
 ['channel-entities.day-close','channel-entities/channel-entities.module','ChannelEntitiesModule','channel-entities/channel-entities.service','ChannelEntitiesService','posSession'],
 ['cod-mismatch.recompute','cod-mismatch/cod-mismatch.module','CodMismatchModule','cod-mismatch/cod-mismatch.service','CodMismatchService','codMismatchAlert'],
 ['accounting.backfill-scan','accounting/accounting.module','AccountingModule','accounting/payment-journal.service','PaymentJournalService','payrollPayment'],
 ['entitlements.writes',null,null,null,null,null,null,null,
  'Boss-gated billing (storage gauge + storefront meter); excluded by Boss order'],
];
const PART_KEYS = {1:DEFS.slice(0,8).map(d=>d[0]),2:DEFS.slice(8,16).map(d=>d[0]),3:DEFS.slice(16).map(d=>d[0])};
const SELECTED = REPLAY_PART===0 ? DEFS : DEFS.filter(d=>PART_KEYS[REPLAY_PART].includes(d[0]));
const C = SELECTED.map(([key,mp,mn,sp,sn,model,sp2,sn2,skip])=>({key,
 env:key.toUpperCase().replace(/[^A-Z0-9]/g,'_'),
 mod:skip?null:(mp?load(mp)[mn]:null),modName:mn,
 svc:skip?null:load(sp)[sn],model,svc2:sp2?load(sp2)[sn2]:null,skip:skip||null}));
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
// Local minimal allocation module: real service+repository, but NOT
// MarketingModule (its bootstrap enqueues sync-all + scheduler in
// api mode; provider sync must never fire from replay).
const { DatabaseModule } = require('./dist/src/database/database.module');
const { ClosureFlagsModule } = require('./dist/src/database/flags');
const { MarketingAllocationService } = require('./dist/src/marketing/marketing-allocation.service');
class LocalAllocationModule {}
Module({imports:[PrismaModule,DatabaseModule,ClosureFlagsModule],
 providers:[MarketingAllocationService],exports:[MarketingAllocationService]})(LocalAllocationModule);
for(const c of C) if(!c.skip && !c.mod && c.modName==='LocalAllocationModule') c.mod=LocalAllocationModule;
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
Module({ imports:[bullRootModule,PrismaModule,PermissionsModule,ConfigStubModule,MediaQueueStubModule,CacheModule,FeatureFlagsModule,SecurityModule,StockModule,
 ...new Set(C.filter(c=>!c.skip).map(c=>c.mod))] })(EvidenceModule);
(async()=>{
  const out=(l,v)=>console.log('EVIDENCE',l,JSON.stringify(v));
  if(process.env.DRIZZLE_DATABASE_ENABLED!=='true')
    throw new Error('ENV MISMATCH DRIZZLE_DATABASE_ENABLED — STOP');
  // Boss-gated billing: never grouped-ON with this batch.
  if(process.env.DRIZZLE_CLOSURE_ENTITLEMENTS_WRITES==='true')
    throw new Error('ENV MISMATCH entitlements.writes ON (Boss-gated billing, excluded) — STOP');
  const assertOn=(key)=>{
    const env=key.toUpperCase().replace(/[^A-Z0-9]/g,'_');
    if(process.env[`DRIZZLE_CLOSURE_${env}`]!=='true')
      throw new Error(`ENV MISMATCH ${key} closure not ON — STOP`);
    const cohort=(process.env[`DRIZZLE_CLOSURE_${env}_TENANTS`]||'')
      .split(',').map(x=>x.trim());
    if(!cohort.includes(TENANT))
      throw new Error(`ENV MISMATCH ${key} cohort lacks test tenant — STOP`);
    if(process.env[`DRIZZLE_SHADOW_CLOSURE_${env}`]==='true')
      throw new Error(`ENV MISMATCH ${key} shadow companion still ON — STOP`);
  };
  for(const c of C) if(!c.skip) assertOn(c.key);
  // Registry requires already ON from money1 (not in this env file).
  assertOn('accounting.journal-posting');
  assertOn('customer-credit.grant-spend');
  out('part',{part:REPLAY_PART||'all',of:3,closures:C.map(c=>c.key),
    skipped:C.filter(c=>c.skip).map(c=>c.key)});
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
    ent.canUse=()=>true; out('entitlements-stub','canUse=()=>true replay-only (feature gate only, not entitlements.writes)');
  }catch(e){ out('entitlements-stub-FAILED',String(e?.message||e).slice(0,160)); }
  // Email sends spied+blocked for the whole run; asserted 0 at end.
  let emailSendCalls=0;
  try{ const eq=app.get(EmailQueueService,{strict:false});
    eq.send=async()=>{ emailSendCalls++; throw new Error('REPLAY BLOCKED emailQueue.send'); };
    out('email-spy','EmailQueueService.send blocked');
  }catch(e){ out('email-spy-FAILED',String(e?.message||e).slice(0,160)); }
  const call=(label,fn,ms=PROBE_TIMEOUT_MS)=>withTimeout(fn(),ms,label);
  const inCtx=(label,fn)=>call(label,()=>runWithTenant(ctx,fn));
  const inWrong=(label,fn)=>call(label,()=>runWithTenant(wrongCtx,fn));
  const assert=(cond,msg)=>{ if(!cond) throw new Error(msg); };
  const dec=(v)=>v===null||v===undefined?null:Number(v).toFixed(2);
  const rowExists=async(model,id)=>!!await inCtx(model+' row-exists',
    ()=>prisma[model].findFirst({where:{id},select:{id:true}}));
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
    assert(threw,c.key+' '+label+' expected throw (exactly-once/guard unproven)');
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
  const seedOrder=async(c,total,opts={})=>{
    const st=await inCtx(c.key+' seed-status',()=>prisma.orderStatus.upsert({
      where:{tenantId_name:{tenantId:TENANT,name:opts.statusName||'SyntheticProof'}},update:{},
      create:{tenantId:TENANT,name:opts.statusName||'SyntheticProof'},select:{id:true}}));
    const cust=await inCtx(c.key+' seed-customer',()=>prisma.customerProfile.create({data:{
      tenantId:TENANT,phone:opts.phone||('019'+String(Date.now()).slice(-8)),
      name:'Synth Customer '+S},select:{id:true}}));
    const ord=await inCtx(c.key+' seed-order',()=>prisma.order.create({data:{
      tenantId:TENANT,displayId:'SYNTH-'+S+'-'+randomUUID().slice(0,8),statusId:st.id,
      customerId:cust.id,subtotal:total,total,timeline:[],
      ...(opts.extra||{})},select:{id:true}}));
    return {statusId:st.id,customerId:cust.id,orderId:ord.id};
  };
  const cleanupOrder=async(c,seed)=>{
    await cleanupPrisma(c,'order',seed.orderId);
    await cleanupPrisma(c,'customerProfile',seed.customerId);
  };
  const seedPayslip=async(c,empId,status,net,totalEarnings,items=[],periodKey='2099-02')=>{
    const slip=await inCtx(c.key+' seed-payslip',()=>prisma.payslip.create({data:{
      tenantId:TENANT,employeeId:empId,
      periodStart:new Date('2099-02-01T00:00:00.000Z'),
      periodEnd:new Date('2099-02-28T00:00:00.000Z'),
      totalEarnings,totalDeductions:Number(totalEarnings)-Number(net),
      netPay:net,status,periodKey},select:{id:true}}));
    for(const it of items)
      await inCtx(c.key+' seed-payslip-item',()=>prisma.payslipItem.create({data:{
        tenantId:TENANT,payslipId:slip.id,type:it.type,label:it.label,amount:it.amount}}));
    return slip.id;
  };
  const cleanupPayslip=async(c,id)=>{
    if(!id) return;
    await inCtx(c.key+' cleanup-slip-items',()=>prisma.payslipItem.deleteMany({where:{payslipId:id}})).catch(()=>{});
    await inCtx(c.key+' cleanup-slip-payments',()=>prisma.payrollPayment.deleteMany({where:{payslipId:id}})).catch(()=>{});
    await cleanupPrisma(c,'payslip',id);
  };
  const seedInvoice=async(c,state,row)=>{
    const inv=await inCtx(c.key+' seed-invoice',()=>prisma.courierSettlementInvoice.create({data:{
      tenantId:TENANT,displayId:'SYNTH-'+S+'-'+randomUUID().slice(0,8),
      courier:'pathao',provider:'pathao',invoiceDate:new Date(),
      rowCount:row?1:0,state},select:{id:true}}));
    let rowId=null;
    if(row){
      const r=await inCtx(c.key+' seed-invoice-row',()=>prisma.courierSettlementRow.create({data:{
        tenantId:TENANT,invoiceId:inv.id,rowNumber:1,rowClass:'DATA',rowKind:'DELIVERY',
        consignmentId:'SYN-'+S+'-'+randomUUID().slice(0,8),
        orderId:row.orderId||null,matchMethod:row.orderId?'BY_CONSIGNMENT':'NONE',
        declaredCollected:row.collected,declaredCharges:row.charges,declaredNet:row.net,
        declaredResidual:Number(row.collected)-Number(row.charges)-Number(row.net),
        effectiveCollected:row.collected,effectiveCharges:row.charges,effectiveNet:row.net,
        effectiveResidual:Number(row.collected)-Number(row.charges)-Number(row.net),
        rawJson:{synthetic:S},normalized:{}},select:{id:true}}));
      rowId=r.id;
    }
    return {invoiceId:inv.id,rowId};
  };
  const cleanupInvoice=async(c,id)=>{
    if(!id) return;
    // Adjustments/snapshots/activity/exceptions/rows cascade on invoice.
    await cleanupPrisma(c,'courierSettlementInvoice',id);
  };
  // SystemSetting snapshot/set/restore (fixed keys only).
  const settingSnapshot=async(c,key)=>{
    const before=await inCtx(c.key+' setting-before-'+key,()=>
      prisma.systemSetting.findFirst({where:{key},select:{value:true}}));
    const restore=async()=>{
      if(before) await inCtx(c.key+' setting-restore-'+key,()=>
        prisma.systemSetting.updateMany({where:{key},data:{value:before.value}}));
      else await inCtx(c.key+' setting-restore-'+key,()=>
        prisma.systemSetting.deleteMany({where:{key}}));
    };
    const set=async(value)=>{
      if(before) await inCtx(c.key+' setting-set-'+key,()=>
        prisma.systemSetting.updateMany({where:{key},data:{value}}));
      else await inCtx(c.key+' setting-set-'+key,()=>
        prisma.systemSetting.create({data:{tenantId:TENANT,key,value}}));
    };
    return {before,restore,set};
  };
  const COURIER_CODES=['courier-expense','courier-cod-clearing',
    'courier-settlement-variance','courier-cash'];
  const courierAccountsBefore=async(c)=>{
    const rows=await inCtx(c.key+' courier-accounts-before',()=>
      prisma.account.findMany({where:{code:{in:COURIER_CODES}},select:{id:true,code:true}}));
    return new Set(rows.map(r=>r.id));
  };
  const cleanupCreatedCourierAccounts=async(c,beforeIds)=>{
    // Lazy system accounts created by the posting leg only; journals
    // must already be deleted. Pre-existing accounts untouched.
    try{ const rows=await inCtx(c.key+' courier-accounts-after',()=>
      prisma.account.findMany({where:{code:{in:COURIER_CODES}},select:{id:true,code:true}}));
      for(const r of rows) if(!beforeIds.has(r.id))
        await cleanupPrisma(c,'account',r.id);
    }catch(e){ out(c.key+'-courier-account-cleanup-error',String(e?.message||e).slice(0,160)); }
  };
  const cleanupJournal=async(c,id)=>{
    if(!id) return;
    await inCtx(c.key+' cleanup-journal-lines',()=>
      prisma.journalEntryLine.deleteMany({where:{journalEntryId:id}})).catch(()=>{});
    await cleanupPrisma(c,'journalEntry',id);
  };
  const RUNNERS = {
  'payroll.writes': async(c,svc,state)=>{
    const empId=await seedEmployee(c);
    const slipId=await seedPayslip(c,empId,'draft',1000.25,1000.25);
    state.id=slipId;
    state.cleanupFns.push(async()=>{ await cleanupPayslip(c,slipId);
      await cleanupPrisma(c,'employee',empId); });
    await wrongMustThrow(c,'setStatus-reviewed',()=>svc.setStatus(slipId,'reviewed'));
    let row=await inCtx(c.key+' readback',()=>prisma.payslip.findFirst(
      {where:{id:slipId},select:{status:true,netPay:true}}));
    assert(row.status==='draft'&&dec(row.netPay)==='1000.25','wrong-tenant mutated payslip');
    const reviewed=await inCtx(c.key+' setStatus-reviewed',()=>svc.setStatus(slipId,'reviewed'));
    assert(reviewed.status==='reviewed','not reviewed');
    await mustThrow(c,'replay-reviewed',()=>svc.setStatus(slipId,'reviewed'));
    await cleanupPayslip(c,slipId); await cleanupPrisma(c,'employee',empId);
    state.done=true;
  },
  'payroll.salary-structure': async(c,svc,state)=>{
    const empId=await seedEmployee(c);
    state.cleanupFns.push(async()=>{
      await inCtx(c.key+' cleanup-structures',()=>prisma.salaryStructure.deleteMany({where:{employeeId:empId}})).catch(()=>{});
      await cleanupPrisma(c,'employee',empId); });
    const dto={employeeId:empId,effectiveFrom:new Date().toISOString(),
      basicSalary:30000.25,houseAllowance:5000.50,medicalAllowance:1000,
      transportAllowance:500,taxDeduction:750.25,insuranceDeduction:250,
      otherDeduction:100};
    await wrongMustThrow(c,'setSalaryStructure',()=>svc.setSalaryStructure(dto));
    const first=await inCtx(c.key+' setSalaryStructure',()=>svc.setSalaryStructure(dto));
    state.id=first.id;
    assert(dec(first.totalEarnings)==='36500.75'&&dec(first.totalDeductions)==='1100.25'
      &&dec(first.netSalary)==='35400.50','structure poisha mismatch '+JSON.stringify(first));
    const second=await inCtx(c.key+' setSalaryStructure-again',()=>svc.setSalaryStructure(
      {...dto,basicSalary:31000.25}));
    assert(dec(second.netSalary)==='36400.50','second net mismatch');
    const rows=await inCtx(c.key+' readback',()=>prisma.salaryStructure.findMany(
      {where:{employeeId:empId},select:{id:true,isActive:true,effectiveTo:true}}));
    const old=rows.find(r=>r.id===first.id), cur=rows.find(r=>r.id===second.id);
    assert(old&&old.isActive===false&&old.effectiveTo,'old structure not closed');
    assert(cur&&cur.isActive===true,'new structure not active');
    const emp=await inCtx(c.key+' employee-mirror',()=>prisma.employee.findFirst(
      {where:{id:empId},select:{salary:true}}));
    assert(dec(emp.salary)==='36400.50','employee salary mirror mismatch');
    await inCtx(c.key+' cleanup-structures2',()=>prisma.salaryStructure.deleteMany({where:{employeeId:empId}}));
    await cleanupPrisma(c,'employee',empId);
    state.done=true;
  },
  'payroll.generate-pay': async(c,svc,state)=>{
    const empId=await seedEmployee(c);
    const structure=await inCtx(c.key+' seed-structure',()=>prisma.salaryStructure.create({data:{
      tenantId:TENANT,employeeId:empId,basicSalary:30000.25,houseAllowance:5000.50,
      medicalAllowance:1000,transportAllowance:500,taxDeduction:750.25,
      insuranceDeduction:250,otherDeduction:100,totalEarnings:36500.75,
      totalDeductions:1100.25,netSalary:35400.50,effectiveFrom:new Date(),
      isActive:true},select:{id:true}}));
    state.cleanupFns.push(async()=>{
      await inCtx(c.key+' cleanup-slips',()=>prisma.payslip.deleteMany({where:{employeeId:empId}})).catch(()=>{});
      await cleanupPrisma(c,'salaryStructure',structure.id);
      await cleanupPrisma(c,'employee',empId); });
    const start=new Date('2099-01-01T00:00:00.000Z'), end=new Date('2099-01-31T00:00:00.000Z');
    await wrongMustThrow(c,'generatePayslip',()=>svc.generatePayslip(empId,start,end));
    const slip=await inCtx(c.key+' generatePayslip',()=>svc.generatePayslip(empId,start,end));
    state.id=slip.id; assert(state.id,'no payslip id');
    const row=await inCtx(c.key+' readback',()=>prisma.payslip.findFirst(
      {where:{id:state.id},select:{totalEarnings:true,totalDeductions:true,netPay:true,periodKey:true,status:true}}));
    assert(dec(row.totalEarnings)==='36500.75'&&dec(row.totalDeductions)==='1100.25'
      &&dec(row.netPay)==='35400.50'&&row.periodKey==='2099-01'&&row.status==='draft',
      'generated payslip mismatch '+JSON.stringify(row));
    await mustThrow(c,'duplicate-generate',()=>svc.generatePayslip(empId,start,end));
    await cleanupPayslip(c,state.id);
    await cleanupPrisma(c,'salaryStructure',structure.id);
    await cleanupPrisma(c,'employee',empId);
    state.done=true;
  },
  'payroll.ledger': async(c,svc,state)=>{
    const empId=await seedEmployee(c);
    let earningId=null,deductionId=null;
    state.cleanupFns.push(async()=>{
      await cleanupPrisma(c,'employeeEarning',earningId);
      await cleanupPrisma(c,'employeeDeduction',deductionId);
      await cleanupPrisma(c,'employee',empId); });
    await wrongMustThrow(c,'createEarning',()=>svc.createEarning(
      {employeeId:empId,type:'bonus',amount:1,reason:'synth-leak'}));
    const earning=await inCtx(c.key+' createEarning',()=>svc.createEarning(
      {employeeId:empId,type:'bonus',amount:1250.75,reason:'Synth bonus '+S}));
    earningId=earning.id; state.id=earningId;
    assert(dec(earning.amount)==='1250.75'&&earning.status==='draft','earning mismatch');
    await wrongMustThrow(c,'approveEarning',()=>svc.approveEarning(earningId));
    await inCtx(c.key+' approveEarning',()=>svc.approveEarning(earningId));
    await mustThrow(c,'replay-approveEarning',()=>svc.approveEarning(earningId));
    const deduction=await inCtx(c.key+' createDeduction',()=>svc.createDeduction(
      {employeeId:empId,type:'fine',amount:200.25,reason:'Synth fine '+S}));
    deductionId=deduction.id;
    await inCtx(c.key+' approveDeduction',()=>svc.approveDeduction(deductionId));
    const rows=await inCtx(c.key+' readback',async()=>({
      e:await prisma.employeeEarning.findFirst({where:{id:earningId},select:{amount:true,status:true}}),
      d:await prisma.employeeDeduction.findFirst({where:{id:deductionId},select:{amount:true,status:true}})}));
    assert(dec(rows.e.amount)==='1250.75'&&rows.e.status==='approved'
      &&dec(rows.d.amount)==='200.25'&&rows.d.status==='approved','ledger readback mismatch');
    await cleanupPrisma(c,'employeeEarning',earningId);
    await cleanupPrisma(c,'employeeDeduction',deductionId);
    await cleanupPrisma(c,'employee',empId);
    state.done=true;
  },
  'payroll.payment': async(c,svc,state)=>{
    const empId=await seedEmployee(c);
    const slipId=await seedPayslip(c,empId,'approved',1000.25,1000.25);
    state.id=slipId;
    state.cleanupFns.push(async()=>{ await cleanupPayslip(c,slipId);
      await cleanupPrisma(c,'employee',empId); });
    await mustThrow(c,'overpay',()=>svc.createPayment(
      {payslipId:slipId,amount:1000.26,referenceNo:'SYNTH-'+S}));
    await wrongMustThrow(c,'createPayment',()=>svc.createPayment(
      {payslipId:slipId,amount:1}));
    // No method/accountId: journal leg skips (no_mapped_account) by design.
    const part=await inCtx(c.key+' createPayment-part',()=>svc.createPayment(
      {payslipId:slipId,amount:400.10,referenceNo:'SYNTH-'+S}));
    assert(part.payslip.status==='partially_paid'&&dec(part.payment.amount)==='400.10'
      &&!part.payment.journalEntryId,'partial payment mismatch');
    await wrongMustThrow(c,'voidPayment',()=>svc.voidPayment(slipId,part.payment.id,'synth-leak'));
    const voided=await inCtx(c.key+' voidPayment',()=>svc.voidPayment(
      slipId,part.payment.id,'synthetic probe void'));
    assert(voided.payslip.status==='approved'&&voided.payment.voidedAt,'void mismatch');
    await mustThrow(c,'replay-void',()=>svc.voidPayment(
      slipId,part.payment.id,'synthetic probe void'));
    const full=await inCtx(c.key+' createPayment-full',()=>svc.createPayment(
      {payslipId:slipId,amount:1000.25,referenceNo:'SYNTH-FULL-'+S}));
    assert(full.payslip.status==='paid','full payment not paid');
    const live=await inCtx(c.key+' live-sum',()=>prisma.payrollPayment.aggregate(
      {where:{payslipId:slipId,voidedAt:null},_sum:{amount:true}}));
    assert(dec(live._sum.amount)==='1000.25','live payment sum mismatch');
    await cleanupPayslip(c,slipId); await cleanupPrisma(c,'employee',empId);
    state.done=true;
  },
  'payroll.finalize': async(c,svc,state)=>{
    const empId=await seedEmployee(c);
    const slipId=await seedPayslip(c,empId,'reviewed',2000.50,2100.50,[
      {type:'earnings',label:'Basic Salary',amount:2000.50},
      {type:'earnings',label:'Commission',amount:100.00}]);
    const cancelId=await seedPayslip(c,empId,'draft',500,500,[],'2099-03');
    state.id=slipId;
    const cleanupExpenses=async()=>inCtx(c.key+' cleanup-expenses',()=>
      prisma.expense.deleteMany({where:{sourceId:{in:[slipId,cancelId]}}})).catch(()=>{});
    state.cleanupFns.push(async()=>{ await cleanupExpenses();
      await cleanupPayslip(c,slipId); await cleanupPayslip(c,cancelId);
      await cleanupPrisma(c,'employee',empId); });
    await wrongMustThrow(c,'setStatus-approved',()=>svc.setStatus(slipId,'approved'));
    const approved=await inCtx(c.key+' setStatus-approved',()=>svc.setStatus(slipId,'approved'));
    assert(approved.status==='approved','not approved');
    const expense=await inCtx(c.key+' expense-readback',()=>prisma.expense.findFirst(
      {where:{sourceType:'payroll',sourceId:slipId},select:{amount:true}}));
    // Salary cost excludes the Commission item (own accrual expense).
    assert(expense&&dec(expense.amount)==='2000.50','salary expense mismatch '+JSON.stringify(expense));
    await mustThrow(c,'replay-approved',()=>svc.setStatus(slipId,'approved'));
    const expCount=await inCtx(c.key+' expense-count',()=>prisma.expense.count(
      {where:{sourceType:'payroll',sourceId:slipId}}));
    assert(expCount===1,'salary expense not exactly-once');
    const cancelled=await inCtx(c.key+' setStatus-cancelled',()=>svc.setStatus(cancelId,'cancelled'));
    assert(cancelled.status==='cancelled','not cancelled');
    const reversal=await inCtx(c.key+' reversal-readback',()=>prisma.expense.findFirst(
      {where:{sourceType:'payroll_reversal',sourceId:cancelId},select:{id:true}}));
    assert(!reversal,'reversal invented without original expense');
    await cleanupExpenses();
    await cleanupPayslip(c,slipId); await cleanupPayslip(c,cancelId);
    await cleanupPrisma(c,'employee',empId);
    state.done=true;
  },
  'courier-settlement.writes': async(c,svc,state,activity)=>{
    const {invoiceId}=await seedInvoice(c,'ANALYZED',null);
    const header='Synth_Header_'+S;
    let aliasId=null;
    state.cleanupFns.push(async()=>{
      await cleanupPrisma(c,'courierSettlementColumnAlias',aliasId);
      await cleanupInvoice(c,invoiceId); });
    // Pick a mappable field with no active rival (activate leg);
    // candidate propose is safe regardless (inactive on rival).
    const fields=['collectable','trackingCode','charges','net','collected','consignmentId','displayId','orderId'];
    let field=fields[0], rivalFree=false;
    for(const f of fields){
      const rival=await inCtx(c.key+' rival-check',()=>prisma.courierSettlementColumnAlias.findFirst(
        {where:{courier:'pathao',field:f,active:true},select:{id:true}}));
      if(!rival){ field=f; rivalFree=true; break; }
    }
    out(c.key+'-field',{field,rivalFree});
    const proposed=await inCtx(c.key+' propose',()=>svc.propose(
      {courier:'pathao',sourceHeader:header,field,invoiceId},'synthetic-probe'));
    aliasId=proposed.id; state.id=aliasId;
    assert(aliasId&&proposed.active===false,'candidate alias not inactive');
    const again=await inCtx(c.key+' propose-again',()=>svc.propose(
      {courier:'pathao',sourceHeader:header,field,invoiceId},'synthetic-probe'));
    assert(again.id===aliasId,'propose not idempotent');
    await wrongMustThrow(c,'activate',()=>svc.activate(aliasId,{},'synthetic-probe'));
    await wrongMustThrow(c,'deactivate',()=>svc.deactivate(aliasId,{},'synthetic-probe'));
    if(rivalFree){
      await inCtx(c.key+' activate',()=>svc.activate(aliasId,{invoiceId},'synthetic-probe'));
      let row=await inCtx(c.key+' alias-readback',()=>prisma.courierSettlementColumnAlias.findFirst(
        {where:{id:aliasId},select:{active:true,confidence:true}}));
      assert(row.active===true&&dec(row.confidence)==='1.00','activate mismatch');
      await inCtx(c.key+' deactivate',()=>svc.deactivate(aliasId,{invoiceId},'synthetic-probe'));
      row=await inCtx(c.key+' alias-readback2',()=>prisma.courierSettlementColumnAlias.findFirst(
        {where:{id:aliasId},select:{active:true}}));
      assert(row.active===false,'deactivate mismatch');
    } else out(c.key+'-activate-SKIP','active rival exists for every mappable field');
    const dedupeKey='synth-'+S;
    const rec=await inCtx(c.key+' activity-record',()=>activity.record(
      {invoiceId,action:'ACKNOWLEDGED',actor:'synthetic-probe',
       detail:{synthetic:S},dedupeKey}));
    assert(rec&&rec.id,'activity not recorded');
    const replay=await inCtx(c.key+' activity-replay',()=>activity.record(
      {invoiceId,action:'ACKNOWLEDGED',actor:'synthetic-probe',
       detail:{synthetic:S},dedupeKey}));
    const actCount=await inCtx(c.key+' activity-count',()=>prisma.courierSettlementActivity.count(
      {where:{invoiceId,dedupeKey}}));
    assert(actCount===1,'activity dedupe not exactly-once replay='+JSON.stringify(replay));
    await cleanupPrisma(c,'courierSettlementColumnAlias',aliasId);
    await cleanupInvoice(c,invoiceId);
    state.done=true;
  },
  'courier-settlement.import-commit': async(c,svc,state)=>{
    // Synthetic Pathao CSV, unmatched consignment/order: no dispatch,
    // no settlement payment, no customer credit can fire.
    const cons='SYN'+S.toUpperCase()+randomUUID().slice(0,6).toUpperCase();
    const csv=Buffer.from([
      'Consignment_ID,Created_Date,Invoice type,Collected_Amount,Recipient_Name,Recipient_Phone,Collectable_Amount,COD_fee,Delivery_Fee,Final_Fee,Discount,Additional_Charge,Compensation_Cost,Promo_Discount,Payout,Merchant_Order_ID,Store_name',
      cons+',2026-09-26 12:10:09,delivery,770.25,Synthetic,01XXXXXXXXX,770.25,0.00,60.00,55.25,4.75,0.00,0.00,0.00,715.00,SYNTH-'+S+',Synthetic',
    ].join('\n'));
    const analyzed=await inCtx(c.key+' analyze',()=>svc.analyze(
      {buffer:csv,filename:'synth-'+S+'.csv',mimeType:'text/csv',
       courier:'pathao',storeFile:false}));
    const invoiceId=analyzed.invoiceId; state.id=invoiceId;
    assert(invoiceId,'no draft invoice id');
    state.cleanupFns.push(async()=>cleanupInvoice(c,invoiceId));
    await wrongMustThrow(c,'commit',()=>svc.commit(invoiceId,'synthetic-probe',csv));
    const committed=await inCtx(c.key+' commit',()=>svc.commit(
      invoiceId,'synthetic-probe',csv));
    out(c.key+'-committed',{state:committed.state,rowCount:committed.rowCount});
    const rows=await inCtx(c.key+' rows-readback',()=>prisma.courierSettlementRow.findMany(
      {where:{invoiceId},select:{consignmentId:true,declaredCollected:true,
        declaredCharges:true,declaredNet:true,orderId:true}}));
    const data=rows.filter(r=>r.consignmentId===cons);
    assert(data.length===1,'synthetic row not imported exactly once: '+rows.length);
    assert(dec(data[0].declaredCollected)==='770.25'&&dec(data[0].declaredNet)==='715.00'
      &&!data[0].orderId,'imported row poisha/match mismatch '+JSON.stringify(data[0]));
    await mustThrow(c,'replay-commit',()=>svc.commit(invoiceId,'synthetic-probe',csv));
    const rowCount=await inCtx(c.key+' rows-count',()=>prisma.courierSettlementRow.count(
      {where:{invoiceId,consignmentId:cons}}));
    assert(rowCount===1,'replay duplicated rows');
    await cleanupInvoice(c,invoiceId);
    state.done=true;
  },
  'courier-settlement.cost-project': async(c,svc,state)=>{
    const seed=await seedOrder(c,770.25);
    const {invoiceId,rowId}=await seedInvoice(c,'ACCOUNTING_POSTED',
      {orderId:seed.orderId,collected:770.25,charges:55.25,net:715.00});
    state.id=rowId;
    state.cleanupFns.push(async()=>{ await cleanupInvoice(c,invoiceId);
      await cleanupOrder(c,seed); });
    const proj=await inCtx(c.key+' project',()=>svc.project(seed.orderId));
    assert(proj.hasContributingRows===true&&dec(proj.projection)==='55.25'
      &&proj.zeroCostReview===false,'projection mismatch '+JSON.stringify(proj));
    const again=await inCtx(c.key+' project-again',()=>svc.project(seed.orderId));
    assert(dec(again.projection)==='55.25','projection not deterministic');
    const wrong=await inWrong(c.key+' wrong-tenant-project',()=>svc.project(seed.orderId));
    assert(wrong.hasContributingRows===false&&dec(wrong.projection)==='0.00',
      'wrong-tenant projection LEAK '+JSON.stringify(wrong));
    out(c.key+'-wrong-tenant-project',{invisible:true});
    await cleanupInvoice(c,invoiceId); await cleanupOrder(c,seed);
    state.done=true;
  },
  'courier-settlement.adjustments': async(c,svc,state)=>{
    const beforeAccounts=await courierAccountsBefore(c);
    // Adjustment journals post at entryDate=today; test tenant has no
    // open period covering today (run70). Seed synthetic open period
    // only if none exists; never touch real periods. Deleted in cleanup.
    const now=new Date();
    const openPeriod=await inCtx(c.key+' open-period-check',()=>prisma.financialPeriod.findFirst(
      {where:{startDate:{lte:now},endDate:{gte:now},isClosed:false},select:{id:true}}));
    const synthPeriod=openPeriod?null:await inCtx(c.key+' seed-period',()=>prisma.financialPeriod.create({data:{
      tenantId:TENANT,name:'Synth adj '+S,
      startDate:new Date(now.getTime()-86400000),
      endDate:new Date(now.getTime()+86400000)},select:{id:true}}));
    out(c.key+'-period',{existing:!!openPeriod,synthetic:!!synthPeriod});
    const {invoiceId,rowId}=await seedInvoice(c,'READY_FOR_REVIEW',
      {collected:770.25,charges:55.25,net:715.00});
    let adjId=null,revId=null; const journals=[];
    const cleanupAll=async()=>{
      await cleanupInvoice(c,invoiceId); // adjustments cascade
      for(const j of journals) await cleanupJournal(c,j);
      if(synthPeriod) await cleanupPrisma(c,'financialPeriod',synthPeriod.id);
      await cleanupCreatedCourierAccounts(c,beforeAccounts);
    };
    state.cleanupFns.push(cleanupAll);
    await wrongMustThrow(c,'create',()=>svc.create(
      {invoiceId,rowId,adjustmentClass:'cost',field:'effectiveCharges',
       adjustedValue:60.25,reason:'synth-leak',actor:'synthetic-probe'}));
    // Cost +5.00 with net counterpart: deltaC +5, deltaN -5, balanced.
    const adj=await inCtx(c.key+' create',()=>svc.create(
      {invoiceId,rowId,adjustmentClass:'cost',field:'effectiveCharges',
       adjustedValue:60.25,counterpart:'net',reason:'Synth correction '+S,
       actor:'synthetic-probe'}));
    adjId=adj.id; state.id=adjId;
    if(adj.journalEntryId) journals.push(adj.journalEntryId);
    assert(dec(adj.difference)==='5.00','adjustment difference mismatch '+JSON.stringify(adj));
    let row=await inCtx(c.key+' row-readback',()=>prisma.courierSettlementRow.findFirst(
      {where:{id:rowId},select:{effectiveCharges:true,effectiveResidual:true}}));
    assert(dec(row.effectiveCharges)==='60.25','effectiveCharges not adjusted');
    if(adj.journalEntryId){
      const je=await inCtx(c.key+' journal-readback',()=>prisma.journalEntry.findFirst(
        {where:{id:adj.journalEntryId},select:{totalDebit:true,totalCredit:true}}));
      assert(je&&dec(je.totalDebit)===dec(je.totalCredit),'correction journal unbalanced');
      out(c.key+'-journal',{id:adj.journalEntryId,total:dec(je.totalDebit)});
    }
    await wrongMustThrow(c,'reverse',()=>svc.reverse(adjId,'synth-leak','synthetic-probe'));
    const rev=await inCtx(c.key+' reverse',()=>svc.reverse(
      adjId,'Synthetic probe reversal','synthetic-probe'));
    revId=rev.id;
    if(rev.journalEntryId) journals.push(rev.journalEntryId);
    assert(dec(rev.difference)==='-5.00','reversal difference mismatch');
    await mustThrow(c,'replay-reverse',()=>svc.reverse(
      adjId,'Synthetic probe reversal','synthetic-probe'));
    row=await inCtx(c.key+' row-readback2',()=>prisma.courierSettlementRow.findFirst(
      {where:{id:rowId},select:{effectiveCharges:true}}));
    assert(dec(row.effectiveCharges)==='55.25','reversal did not restore charges');
    await cleanupAll();
    state.done=true;
  },
  'courier-settlement.finalize': async(c,svc,state)=>{
    // Accounting disabled for this leg only (snapshot/restore): the
    // finalize tx/snapshot/totals are the closure; posting is the
    // separate accounting-posting closure below.
    const acctSetting=await settingSnapshot(c,'accounting_enabled');
    const seed=await seedOrder(c,770.25);
    const {invoiceId}=await seedInvoice(c,'READY_FOR_REVIEW',
      {orderId:seed.orderId,collected:770.25,charges:55.25,net:715.00});
    state.id=invoiceId;
    state.cleanupFns.push(async()=>{ await acctSetting.restore();
      await cleanupInvoice(c,invoiceId); await cleanupOrder(c,seed); });
    await acctSetting.set('false');
    await wrongMustThrow(c,'finalize',()=>svc.finalize(invoiceId,'synthetic-probe'));
    let inv=await inCtx(c.key+' invoice-readback',()=>prisma.courierSettlementInvoice.findFirst(
      {where:{id:invoiceId},select:{state:true}}));
    assert(inv.state==='READY_FOR_REVIEW','wrong-tenant finalized invoice');
    const result=await inCtx(c.key+' finalize',()=>svc.finalize(invoiceId,'synthetic-probe'));
    out(c.key+'-result',{state:result.state,accountingStatus:result.accountingStatus,
      totals:result.totals,costWrites:result.costWrites});
    assert(result.state==='ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED',
      'finalize state mismatch '+result.state);
    assert(dec(result.totals.collected)==='770.25'&&dec(result.totals.charges)==='55.25'
      &&dec(result.totals.net)==='715.00'&&dec(result.totals.residual)==='0.00',
      'finalize totals mismatch '+JSON.stringify(result.totals));
    const snap=await inCtx(c.key+' snapshot-count',()=>
      prisma.courierSettlementFinalizationSnapshot.count({where:{invoiceId}}));
    assert(snap===1,'snapshot not exactly once');
    const order=await inCtx(c.key+' order-cost',()=>prisma.order.findFirst(
      {where:{id:seed.orderId},select:{shippingCost:true}}));
    assert(dec(order.shippingCost)==='55.25','cost write-back mismatch');
    await mustThrow(c,'replay-finalize',()=>svc.finalize(invoiceId,'synthetic-probe'));
    await acctSetting.restore();
    await cleanupInvoice(c,invoiceId); await cleanupOrder(c,seed);
    state.done=true;
  },
  'courier-settlement.accounting-posting': async(c,svc,state)=>{
    const beforeAccounts=await courierAccountsBefore(c);
    const cashSetting=await settingSnapshot(c,'courier_settlement_cash_account_id');
    const cash=await inCtx(c.key+' seed-cash-account',()=>prisma.account.create({data:{
      tenantId:TENANT,code:'SYNCS-'+S,name:'Synth Courier Cash',type:'asset',
      isActive:true},select:{id:true}}));
    const period=await inCtx(c.key+' seed-period',()=>prisma.financialPeriod.create({data:{
      tenantId:TENANT,name:'Synth 2096 '+S,
      startDate:new Date('2096-01-01T00:00:00.000Z'),
      endDate:new Date('2096-12-31T00:00:00.000Z')},select:{id:true}}));
    const {invoiceId}=await seedInvoice(c,'FINALIZED_PENDING_ACCOUNTING',
      {collected:770.25,charges:55.25,net:715.00});
    let journalId=null;
    const cleanupAll=async()=>{
      await cleanupInvoice(c,invoiceId);
      await cleanupJournal(c,journalId);
      await cashSetting.restore();
      await cleanupPrisma(c,'account',cash.id);
      await cleanupPrisma(c,'financialPeriod',period.id);
      await cleanupCreatedCourierAccounts(c,beforeAccounts);
    };
    state.cleanupFns.push(cleanupAll);
    await cashSetting.set(cash.id);
    const input={invoiceId,gross:770.25,charges:55.25,net:715.00,
      entryDate:new Date('2096-06-15T00:00:00.000Z'),
      referenceNo:'SYNTH-'+S,description:'Synth courier posting '+S,
      actor:'synthetic-probe'};
    await wrongMustThrow(c,'postFinalization',()=>svc.postFinalization(input));
    const posted=await inCtx(c.key+' postFinalization',()=>svc.postFinalization(input));
    journalId=posted.journalEntryId; state.id=journalId;
    assert(journalId&&posted.adopted===false,'posting mismatch '+JSON.stringify(posted));
    const je=await inCtx(c.key+' journal-readback',()=>prisma.journalEntry.findFirst(
      {where:{id:journalId},select:{totalDebit:true,totalCredit:true,periodId:true}}));
    assert(je&&dec(je.totalDebit)==='770.25'&&dec(je.totalCredit)==='770.25'
      &&je.periodId===period.id,'journal mismatch '+JSON.stringify(je));
    const again=await inCtx(c.key+' postFinalization-again',()=>svc.postFinalization(input));
    assert(again.journalEntryId===journalId&&again.adopted===true,
      'posting not idempotent/adopted');
    const inv=await inCtx(c.key+' invoice-readback',()=>prisma.courierSettlementInvoice.findFirst(
      {where:{id:invoiceId},select:{journalEntryId:true,accountingStatus:true}}));
    assert(inv.journalEntryId===journalId&&inv.accountingStatus==='POSTED',
      'invoice accounting link mismatch');
    await cleanupAll();
    state.done=true;
  },
  'commissions.engine': async(c,svc,state)=>{
    // Unique synthetic trigger status: only this rule can match the
    // synthetic order (null-trigger rules require Confirmed).
    const empId=await seedEmployee(c);
    const statusName='SyntheticProof-'+S;
    const seed=await seedOrder(c,1000.25,{statusName});
    const rule=await inCtx(c.key+' seed-rule',()=>prisma.commissionRule.create({data:{
      tenantId:TENANT,employeeId:empId,triggerStatusId:seed.statusId,
      amountType:'percent',amount:10,isActive:true},select:{id:true}}));
    const cleanupAll=async()=>{
      await inCtx(c.key+' cleanup-earnings',()=>prisma.commissionEarning.deleteMany(
        {where:{orderId:seed.orderId}})).catch(()=>{});
      await inCtx(c.key+' cleanup-expenses',()=>prisma.expense.deleteMany(
        {where:{sourceType:'commission',sourceId:seed.orderId+':'+rule.id}})).catch(()=>{});
      await cleanupPrisma(c,'commissionRule',rule.id);
      await cleanupOrder(c,seed);
      await cleanupPrisma(c,'employee',empId);
    };
    state.cleanupFns.push(cleanupAll);
    const wrongCount=await inWrong(c.key+' wrong-tenant-process',
      ()=>svc.processOrderCommissions(seed.orderId));
    assert(wrongCount===0,'wrong-tenant engine LEAK count='+wrongCount);
    out(c.key+'-wrong-tenant-process',{count:0});
    const count=await inCtx(c.key+' processOrderCommissions',
      ()=>svc.processOrderCommissions(seed.orderId));
    assert(count===1,'engine count mismatch '+count);
    const earning=await inCtx(c.key+' earning-readback',()=>prisma.commissionEarning.findFirst(
      {where:{orderId:seed.orderId,ruleId:rule.id},select:{id:true,amount:true,status:true}}));
    state.id=earning?.id;
    // 10% of 1000.25 = 100.025 -> exact HALF_UP 100.03.
    assert(earning&&dec(earning.amount)==='100.03'&&earning.status==='approved',
      'earning poisha mismatch '+JSON.stringify(earning));
    const replay=await inCtx(c.key+' process-again',
      ()=>svc.processOrderCommissions(seed.orderId));
    const earnCount=await inCtx(c.key+' earning-count',()=>prisma.commissionEarning.count(
      {where:{orderId:seed.orderId,ruleId:rule.id}}));
    assert(earnCount===1,'engine replay duplicated earning replayCount='+replay);
    await cleanupAll();
    state.done=true;
  },
  'commissions.delete-rule': async(c,svc,state)=>{
    const empId=await seedEmployee(c);
    const seed=await seedOrder(c,500);
    const rule=await inCtx(c.key+' seed-rule',()=>prisma.commissionRule.create({data:{
      tenantId:TENANT,employeeId:empId,triggerStatusId:seed.statusId,
      amountType:'fixed',amount:75.50,isActive:false},select:{id:true}}));
    state.id=rule.id;
    const earning=await inCtx(c.key+' seed-earning',()=>prisma.commissionEarning.create({data:{
      tenantId:TENANT,employeeId:empId,ruleId:rule.id,orderId:seed.orderId,
      amount:75.50,status:'approved'},select:{id:true}}));
    state.cleanupFns.push(async()=>{
      await cleanupPrisma(c,'commissionEarning',earning.id);
      await cleanupPrisma(c,'commissionRule',rule.id);
      await cleanupOrder(c,seed);
      await cleanupPrisma(c,'employee',empId); });
    await wrongMustThrow(c,'deleteRule',()=>svc.deleteRule(rule.id));
    assert(await rowExists('commissionRule',rule.id),'rule gone after wrong-tenant');
    const deleted=await inCtx(c.key+' deleteRule',()=>svc.deleteRule(rule.id));
    assert(deleted.success===true,'deleteRule mismatch');
    assert(!(await rowExists('commissionRule',rule.id)),'rule still exists');
    assert(!(await rowExists('commissionEarning',earning.id)),
      'earning not FK-cascaded with rule');
    await mustThrow(c,'replay-deleteRule',()=>svc.deleteRule(rule.id));
    await cleanupOrder(c,seed);
    await cleanupPrisma(c,'employee',empId);
    state.done=true;
  },
  'coupons.validate-apply': async(c,svc,state)=>{
    const code='SYNVA'+S.toUpperCase();
    const coupon=await inCtx(c.key+' seed-coupon',()=>prisma.coupon.create({data:{
      tenantId:TENANT,code,type:'flat',value:50.25,minOrderValue:200,
      maxUses:1,maxUsesPerCustomer:1,isActive:true},select:{id:true}}));
    state.id=coupon.id;
    const seed=await seedOrder(c,500);
    const phone='017'+String(Date.now()).slice(-8);
    const cleanupAll=async()=>{
      await inCtx(c.key+' cleanup-usages',()=>prisma.couponUsage.deleteMany(
        {where:{couponId:coupon.id}})).catch(()=>{});
      await cleanupPrisma(c,'coupon',coupon.id);
      await cleanupOrder(c,seed);
    };
    state.cleanupFns.push(cleanupAll);
    const valid=await inCtx(c.key+' validate',()=>svc.validate(code,null,phone));
    assert(valid.valid===true&&dec(valid.coupon.value)==='50.25',
      'validate mismatch '+JSON.stringify(valid));
    const wrongValid=await inWrong(c.key+' wrong-tenant-validate',
      ()=>svc.validate(code,null,phone));
    assert(wrongValid.valid===false,'wrong-tenant coupon LEAK');
    out(c.key+'-wrong-tenant-validate',{valid:false});
    await wrongMustThrow(c,'apply',()=>svc.apply(code,seed.orderId,null,50.25,phone));
    const applied=await inCtx(c.key+' apply',()=>svc.apply(
      code,seed.orderId,null,50.25,phone));
    assert(applied.success===true&&dec(applied.discount)==='50.25','apply mismatch');
    const row=await inCtx(c.key+' coupon-readback',()=>prisma.coupon.findFirst(
      {where:{id:coupon.id},select:{usedCount:true}}));
    const usage=await inCtx(c.key+' usage-readback',()=>prisma.couponUsage.findFirst(
      {where:{couponId:coupon.id,orderId:seed.orderId},select:{discount:true,userId:true}}));
    assert(row.usedCount===1&&usage&&dec(usage.discount)==='50.25',
      'usage/usedCount mismatch');
    await mustThrow(c,'replay-apply-maxUses',()=>svc.apply(
      code,seed.orderId,null,50.25,phone));
    const after=await inCtx(c.key+' coupon-readback2',()=>prisma.coupon.findFirst(
      {where:{id:coupon.id},select:{usedCount:true}}));
    assert(after.usedCount===1,'replay incremented usedCount');
    await cleanupAll();
    state.done=true;
  },
  'marketing.allocation': async(c,svc,state)=>{
    // Provider absent/disconnected by construction: synthetic
    // connection is disconnected with a non-token placeholder, ad
    // account inactive, campaign paused+archived. Allocation is a
    // pure DB split; no provider call exists on this path.
    const platform=await inCtx(c.key+' seed-platform',()=>prisma.marketingPlatform.upsert({
      where:{slug:'facebook'},update:{},
      create:{name:'Facebook',slug:'facebook'},select:{id:true}}));
    const connection=await inCtx(c.key+' seed-connection',()=>prisma.marketingConnection.create({data:{
      tenantId:TENANT,platformId:platform.id,accessTokenEnc:'synthetic-not-a-token',
      status:'disconnected'},select:{id:true}}));
    const adAccount=await inCtx(c.key+' seed-ad-account',()=>prisma.adAccount.create({data:{
      tenantId:TENANT,connectionId:connection.id,
      providerAccountId:'act_synth_'+S,name:'Synth Ad Account '+S,
      currency:'BDT',status:'PAUSED',isActive:false},select:{id:true}}));
    const campaign=await inCtx(c.key+' seed-campaign',()=>prisma.marketingCampaign.create({data:{
      tenantId:TENANT,adAccountId:adAccount.id,providerCampaignId:'synth-'+S,
      name:'Synth Campaign '+S,status:'PAUSED',isArchived:true},select:{id:true}}));
    const seed=await seedOrder(c,1000.25);
    await inCtx(c.key+' seed-item',()=>prisma.orderItem.create({data:{
      tenantId:TENANT,orderId:seed.orderId,quantity:2,price:500.12,
      isManual:true,manualName:'Synth item '+S}}));
    const attribution=await inCtx(c.key+' seed-attribution',()=>prisma.orderAttribution.create({data:{
      tenantId:TENANT,orderId:seed.orderId,campaignId:campaign.id,
      method:'manual',confidence:100},select:{id:true}}));
    const cleanupAll=async()=>{
      await inCtx(c.key+' cleanup-allocations',()=>prisma.marketingCostAllocation.deleteMany(
        {where:{campaignId:campaign.id}})).catch(()=>{});
      await cleanupPrisma(c,'orderAttribution',attribution.id);
      await cleanupOrder(c,seed); // items cascade
      await cleanupPrisma(c,'marketingCampaign',campaign.id);
      await cleanupPrisma(c,'adAccount',adAccount.id);
      await cleanupPrisma(c,'marketingConnection',connection.id);
      // Platform row is global seed data; never deleted.
    };
    state.cleanupFns.push(cleanupAll);
    const entry={campaignId:campaign.id,date:new Date(),spend:123.45};
    const wrong=await inWrong(c.key+' wrong-tenant-allocate',
      ()=>svc.allocateCampaignDate(entry));
    assert(wrong.allocated===0&&wrong.orders===0,'wrong-tenant allocation LEAK');
    out(c.key+'-wrong-tenant-allocate',{allocated:0,orders:0});
    const result=await inCtx(c.key+' allocateCampaignDate',
      ()=>svc.allocateCampaignDate(entry));
    assert(dec(result.allocated)==='123.45'&&result.orders===1,
      'allocation result mismatch '+JSON.stringify(result));
    const alloc=await inCtx(c.key+' allocation-readback',()=>
      prisma.marketingCostAllocation.findFirst(
        {where:{orderId:seed.orderId,campaignId:campaign.id},
         select:{id:true,allocatedSpend:true,allocatedCost:true,allocatedCurrency:true}}));
    state.id=alloc?.id;
    // No spend_sync consumption => dayRate 0 => allocatedCost 0.00.
    assert(alloc&&dec(alloc.allocatedSpend)==='123.45'
      &&dec(alloc.allocatedCost)==='0.00'&&alloc.allocatedCurrency==='BDT',
      'allocation row mismatch '+JSON.stringify(alloc));
    const replay=await inCtx(c.key+' allocate-again',
      ()=>svc.allocateCampaignDate(entry));
    const allocCount=await inCtx(c.key+' allocation-count',()=>
      prisma.marketingCostAllocation.count({where:{campaignId:campaign.id}}));
    assert(allocCount===1&&dec(replay.allocated)==='123.45',
      'allocation replay duplicated');
    await cleanupAll();
    state.done=true;
  },
  'order-sms.exactly-once': async(c,svc,state)=>{
    // Sends 0 by construction: synthetic status enabled only in a
    // snapshot-restored perStatus config, synthetic order has no
    // valid BD mobile => preflight-failed log, queue never added.
    // Queue add also spied+blocked; processors not registered (api).
    let queueCalls=0;
    try{ const q=svc.queue; if(q){
      q.add=async()=>{ queueCalls++; throw new Error('REPLAY BLOCKED order-sms queue.add'); }; } }
    catch(e){ out(c.key+'-queue-spy-FAILED',String(e?.message||e).slice(0,120)); }
    const statusName='SyntheticProof-'+S;
    const seed=await seedOrder(c,250.75,{statusName,phone:'000'+String(Date.now()).slice(-8)});
    await inCtx(c.key+' order-phone-clear',()=>prisma.order.update(
      {where:{id:seed.orderId},data:{customerPhone:null,guestPhone:null}}));
    const before=await inCtx(c.key+' setting-before',()=>
      prisma.notificationSetting.findFirst(
        {where:{channel:'sms',type:'order_status'},
         select:{id:true,enabled:true,config:true}}));
    const restore=async()=>{
      if(before) await inCtx(c.key+' setting-restore',()=>prisma.notificationSetting.update(
        {where:{id:before.id},data:{enabled:before.enabled,config:before.config}}));
      else await inCtx(c.key+' setting-restore',()=>prisma.notificationSetting.deleteMany(
        {where:{channel:'sms',type:'order_status'}}));
    };
    const cleanupAll=async()=>{ await restore();
      await inCtx(c.key+' cleanup-logs',()=>prisma.orderSmsLog.deleteMany(
        {where:{orderId:seed.orderId}})).catch(()=>{});
      await cleanupOrder(c,seed); };
    state.cleanupFns.push(cleanupAll);
    const config={...((before?.config&&typeof before.config==='object')?before.config:{}),
      perStatus:{...(((before?.config||{}).perStatus)||{}),
        [statusName]:{enabled:true,template:'Synth {{order_id}} {{total}}'}}};
    if(before) await inCtx(c.key+' setting-set',()=>prisma.notificationSetting.update(
      {where:{id:before.id},data:{enabled:true,config}}));
    else await inCtx(c.key+' setting-set',()=>prisma.notificationSetting.create(
      {data:{tenantId:TENANT,channel:'sms',type:'order_status',enabled:true,config}}));
    const input={orderId:seed.orderId,fromStatus:'SyntheticProof',toStatus:statusName};
    await inWrong(c.key+' wrong-tenant-enqueue',()=>svc.enqueueForTransition(input));
    let logs=await inCtx(c.key+' logs-after-wrong',()=>prisma.orderSmsLog.findMany(
      {where:{orderId:seed.orderId},select:{id:true,status:true}}));
    assert(logs.length===0,'wrong-tenant SMS log LEAK');
    out(c.key+'-wrong-tenant-enqueue',{logs:0});
    await inCtx(c.key+' enqueueForTransition',()=>svc.enqueueForTransition(input));
    logs=await inCtx(c.key+' logs-readback',()=>prisma.orderSmsLog.findMany(
      {where:{orderId:seed.orderId},select:{id:true,status:true,error:true,costUnits:true,message:true}}));
    state.id=logs[0]?.id;
    assert(logs.length===1&&logs[0].status==='failed'
      &&String(logs[0].error).startsWith('invalid_recipient')
      &&logs[0].costUnits===0,'sms log mismatch '+JSON.stringify(logs));
    assert(logs[0].message.includes('250.75'),'exact total not rendered: '+logs[0].message);
    await inCtx(c.key+' enqueue-replay',()=>svc.enqueueForTransition(input));
    const logCount=await inCtx(c.key+' log-count',()=>prisma.orderSmsLog.count(
      {where:{orderId:seed.orderId}}));
    assert(logCount===1,'exactly-once dedupe failed');
    assert(queueCalls===0,'order-sms queue.add called '+queueCalls);
    out(c.key+'-no-send',{queueCalls,logs:logCount});
    await cleanupAll();
    state.done=true;
  },
  'channel-entities.day-close': async(c,svc,state)=>{
    const warehouse=await inCtx(c.key+' seed-showroom',()=>prisma.warehouse.create({data:{
      tenantId:TENANT,name:'Synth Showroom '+S,slug:'synth-showroom-'+S,
      type:'showroom',isActive:false},select:{id:true}}));
    const cashier=await inCtx(c.key+' seed-cashier',()=>prisma.userProfile.create({data:{
      tenantId:TENANT,firstName:'Synth',lastName:'Cashier',
      username:'synthcashier-'+S,email:'synthcashier-'+S+'@example.invalid',
      phoneNumber:'015'+String(Date.now()).slice(-8)},select:{id:true}}));
    const day='2099-01-15';
    const session=await inCtx(c.key+' seed-session',()=>prisma.posSession.create({data:{
      tenantId:TENANT,showroomId:warehouse.id,cashierId:cashier.id,
      openingBalance:100.25,status:'open',
      openedAt:new Date(day+'T04:00:00.000Z')},select:{id:true}}));
    state.id=session.id;
    const seed=await seedOrder(c,250.75,{extra:{
      showroomId:warehouse.id,posSessionId:session.id,paymentStatus:'PAID'}});
    const cleanupAll=async()=>{ await cleanupOrder(c,seed);
      await cleanupPrisma(c,'posSession',session.id);
      await cleanupPrisma(c,'userProfile',cashier.id);
      await cleanupPrisma(c,'warehouse',warehouse.id); };
    state.cleanupFns.push(cleanupAll);
    await wrongMustThrow(c,'dayClose',()=>svc.dayClose(warehouse.id,{date:day}));
    let row=await inCtx(c.key+' session-readback',()=>prisma.posSession.findFirst(
      {where:{id:session.id},select:{status:true}}));
    assert(row.status==='open','wrong-tenant closed session');
    const result=await inCtx(c.key+' dayClose',()=>svc.dayClose(
      warehouse.id,{date:day,closingBalance:351.00,notes:'Synth close '+S}));
    assert(result.closedSessions===1,'closedSessions mismatch '+JSON.stringify(result.closedSessions));
    row=await inCtx(c.key+' session-readback2',()=>prisma.posSession.findFirst(
      {where:{id:session.id},select:{status:true,expectedBalance:true,closingBalance:true}}));
    assert(row.status==='closed'&&dec(row.expectedBalance)==='351.00'
      &&dec(row.closingBalance)==='351.00','day-close poisha mismatch '+JSON.stringify(row));
    const replay=await inCtx(c.key+' dayClose-again',()=>svc.dayClose(
      warehouse.id,{date:day,closingBalance:999}));
    assert(replay.closedSessions===0,'day-close replay not idempotent');
    row=await inCtx(c.key+' session-readback3',()=>prisma.posSession.findFirst(
      {where:{id:session.id},select:{expectedBalance:true,closingBalance:true}}));
    assert(dec(row.expectedBalance)==='351.00'&&dec(row.closingBalance)==='351.00',
      'replay rewrote balances');
    await cleanupAll();
    state.done=true;
  },
  'cod-mismatch.recompute': async(c,svc,state)=>{
    const seed=await seedOrder(c,750.25);
    const cons='SYN-'+S+'-'+randomUUID().slice(0,8);
    const dispatch=await inCtx(c.key+' seed-dispatch',()=>prisma.dispatch.create({data:{
      tenantId:TENANT,orderId:seed.orderId,courier:'pathao',consignmentId:cons,
      status:'DISPATCHED',courierStatus:'delivered',courierAmount:700.25},
      select:{id:true}}));
    const cleanupAll=async()=>{
      await inCtx(c.key+' cleanup-alerts',()=>prisma.codMismatchAlert.deleteMany(
        {where:{orderId:seed.orderId}})).catch(()=>{});
      await cleanupPrisma(c,'dispatch',dispatch.id);
      await cleanupOrder(c,seed); };
    state.cleanupFns.push(cleanupAll);
    const wrong=await inWrong(c.key+' wrong-tenant-recompute',
      ()=>svc.recompute(seed.orderId));
    assert(Array.isArray(wrong)&&wrong.length===0,'wrong-tenant recompute LEAK');
    out(c.key+'-wrong-tenant-recompute',{alerts:0});
    const alerts=await inCtx(c.key+' recompute',()=>svc.recompute(seed.orderId));
    assert(alerts.length===1,'alert count mismatch '+alerts.length);
    state.id=alerts[0].id;
    assert(dec(alerts[0].courierAmount)==='700.25'&&dec(alerts[0].systemDue)==='750.25'
      &&alerts[0].status==='open','alert poisha mismatch '+JSON.stringify(alerts[0]));
    const replay=await inCtx(c.key+' recompute-again',()=>svc.recompute(seed.orderId));
    const openCount=await inCtx(c.key+' open-count',()=>prisma.codMismatchAlert.count(
      {where:{orderId:seed.orderId,status:'open'}}));
    assert(openCount===1&&replay[0].id===state.id,'recompute replay duplicated alert');
    // Courier amount corrected to due: stale alert clears, no new row.
    await inCtx(c.key+' dispatch-fix',()=>prisma.dispatch.update(
      {where:{id:dispatch.id},data:{courierAmount:750.25}}));
    await inCtx(c.key+' recompute-cleared',()=>svc.recompute(seed.orderId));
    const row=await inCtx(c.key+' alert-readback',()=>prisma.codMismatchAlert.findFirst(
      {where:{id:state.id},select:{status:true}}));
    assert(row.status==='cleared','stale alert not cleared');
    await cleanupAll();
    state.done=true;
  },
  'accounting.backfill-scan': async(c,svc,state)=>{
    // dryRun ONLY: scan + real guard chain, zero postings. Synthetic
    // payroll payment paidAt 2099 sorts first in its kind (limit 1).
    const empId=await seedEmployee(c);
    const slipId=await seedPayslip(c,empId,'paid',432.10,432.10);
    const account=await inCtx(c.key+' seed-account',()=>prisma.account.create({data:{
      tenantId:TENANT,code:'SYNBF-'+S,name:'Synth Backfill Cash',type:'asset',
      isActive:true},select:{id:true}}));
    const payment=await inCtx(c.key+' seed-payment',()=>prisma.payrollPayment.create({data:{
      tenantId:TENANT,payslipId:slipId,amount:432.10,accountId:account.id,
      paidAt:new Date('2099-06-15T00:00:00.000Z'),referenceNo:'SYNTH-'+S},
      select:{id:true}}));
    state.id=payment.id;
    const cleanupAll=async()=>{ await cleanupPayslip(c,slipId);
      await cleanupPrisma(c,'account',account.id);
      await cleanupPrisma(c,'employee',empId); };
    state.cleanupFns.push(cleanupAll);
    const journalsBefore=await inCtx(c.key+' journals-before',()=>
      prisma.journalEntry.count());
    const result=await inCtx(c.key+' backfill-dryRun',
      ()=>svc.backfillRecordedPayments({dryRun:true,limit:1}));
    out(c.key+'-result',{dryRun:result.dryRun,scanned:result.scanned,
      posted:result.posted,wouldPost:result.wouldPost,skipped:result.skipped});
    assert(result.dryRun===true&&result.posted===0,'dryRun posted journals');
    const mine=result.items.find(i=>i.paymentId===payment.id);
    assert(mine&&mine.kind==='payroll'&&dec(mine.amount)==='432.10',
      'synthetic candidate not scanned '+JSON.stringify(result.items));
    assert(['would_post','skipped'].includes(mine.outcome.status),
      'unexpected dryRun outcome '+JSON.stringify(mine.outcome));
    const replay=await inCtx(c.key+' backfill-dryRun-again',
      ()=>svc.backfillRecordedPayments({dryRun:true,limit:1}));
    assert(replay.posted===0&&replay.items.some(i=>i.paymentId===payment.id),
      'dryRun replay mismatch');
    const wrong=await inWrong(c.key+' wrong-tenant-backfill',
      ()=>svc.backfillRecordedPayments({dryRun:true,limit:1}));
    assert(!wrong.items.some(i=>i.paymentId===payment.id)&&wrong.posted===0,
      'wrong-tenant backfill LEAK');
    out(c.key+'-wrong-tenant-backfill',{scanned:wrong.scanned,posted:0});
    const journalsAfter=await inCtx(c.key+' journals-after',()=>
      prisma.journalEntry.count());
    assert(journalsAfter===journalsBefore,'dryRun wrote journal entries');
    const payRow=await inCtx(c.key+' payment-readback',()=>prisma.payrollPayment.findFirst(
      {where:{id:payment.id},select:{journalEntryId:true,amount:true}}));
    assert(!payRow.journalEntryId&&dec(payRow.amount)==='432.10','payment mutated');
    await cleanupAll();
    state.done=true;
  },
  };
  for(const c of C){
    out('start',{key:c.key,part:REPLAY_PART||'all',ts:new Date().toISOString()});
    if(c.skip){
      out(c.key+'-SKIP',{excluded:true,reason:c.skip});
      out(c.key+'-gate',{pass:false,skip:true});
      continue;
    }
    const svc=app.get(c.svc,{strict:false});
    const state={id:null,done:false,cleanupFns:[]};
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
        if(state.id&&c.model) await cleanupPrisma(c,c.model,state.id);
      }
      mem(c.key+'-memory');
    }
  }
  out('sends',{emailSendCalls,mediaQueueCalls:mediaQueueCalls.length});
  if(emailSendCalls!==0) fail=true;
  console.log(fail?'EVIDENCE FAIL part='+(REPLAY_PART||'all')+' closures='+C.length
    :'EVIDENCE DONE PASS part='+(REPLAY_PART||'all')+' closures='+C.length
      +' automated='+C.filter(c=>!c.skip).length
      +' skipped='+C.filter(c=>c.skip).length);
  try{ await withTimeout(app.close(),CLOSE_TIMEOUT_MS,'app-close'); }
  catch(e){ out('close-error',String(e?.message||e).slice(0,160)); }
  process.exit(fatal?1:(fail?2:0));
})().catch(e=>{console.error('EVIDENCE FAILED',String(e?.stack||e).slice(0,500));process.exit(1);});
