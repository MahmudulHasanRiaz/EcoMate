// Platform reads proof, batch 1: all 29 *.reads closures +
// plans.public-reads (30) in saas-api (apps/platform-api).
//
// Dual-path compare, in-process: every platform service checks
// closureFlags.isEnabled('<key>.reads') per call (readsEnabled()
// helpers, never cached at construction — verified in source), and
// ClosureFlagsModule is per-module (many instances), so the toggle
// is ClosureFlagsService.prototype.isEnabled: mode ON = original
// (env flags), mode OFF = always false (pure Prisma path). Each
// probe runs ON -> OFF -> ON (sandwich: ON1!=ON2 = data moved /
// volatile, not a path diff). Engagement is asserted, not assumed:
// the target key must be consulted returning true in ON legs and
// false in the OFF leg, else FAIL "closure not consulted".
//
// Compare is canonical-hash only: result bodies are NEVER printed
// (settings/auth/billing reads can carry secrets/PII); evidence is
// shape + byte length + sha256 prefix + first differing key paths
// (names/types only, no values). Exception: an ERROR leg also
// prints one plain EVIDENCE line with error class/code/status/msg
// (scrubbed, truncated; cause code/msg when wrapped) — canonical
// diffPaths hides the msg value, which made run94 internal.reads
// (ON error vs OFF success) undiagnosable from the log alone.
//
// Exec target: saas-api container, WORKDIR /app, dist at
// /app/dist (Dockerfile runner: COPY dist ./dist, start:prod =
// node dist/src/main). Place this file at /app/platform-reads.js
// (or pipe via stdin with cwd /app) so require('./dist/src/...')
// resolves. Proof does NOT need the live service flipped: inject
// flags into the exec process only, e.g.
//   docker exec -i -w /app --env-file platform-reads-env.txt \
//     <saas-api> node - < platform-reads.js   (REPLAY_PART=1..4)
// Applying platform-reads-env.txt to the stack instead flips the
// live service's reads to Drizzle — that is the rollout, not proof.
//
// One full AppModule context per part (DI exactly as prod), with
// every init timer/sweep neutralised BEFORE context creation:
// env gates off (ad-dispatch, domain poll, billing jobs, job
// watcher, TLS probe, tenant purge, usage refresh) + prototype
// no-op for the two ungated mutating inits (ProvisioningService
// stale-job sweep, ExternalStoresService pending-binding sweep).
// Remaining onModuleInit are read-only loads (settings, domain
// config, own-tracking, prisma connect). Fetch blocked+counted;
// PlatformMailService send* patched to count+throw. No writes are
// issued by probes; the one side effect is signup rate-limit
// counters (4 consumes) — noted, harmless.
// Env-assert: master + batch closures true, PLATFORM_DRIZZLE_
// CLOSURES list empty, and NO other closure flag true (a writes/
// secret closure left on in stack env would engage during init
// loads in ON mode) — STOP otherwise. No cohort, no shadow:
// platform flags have neither dimension.
// Exit: 0 pass, 2 diff/flaky/send, 1 fatal (env/timeout/context).

// Timer gates first, before any dist require / context creation.
for (const k of ['AD_DISPATCH_ENABLED', 'CUSTOM_DOMAIN_POLL_ENABLED',
  'BILLING_JOBS_ENABLED', 'JOB_WATCHER_ENABLED', 'TLS_PROBE_ENABLED',
  'TENANT_PURGE_ENABLED', 'USAGE_REFRESH_ENABLED'])
  process.env[k] = 'false';

const REPLAY_PART_RAW = process.env.REPLAY_PART;
const REPLAY_PART = REPLAY_PART_RAW === undefined ? 0 : Number(REPLAY_PART_RAW);
if (REPLAY_PART_RAW !== undefined && ![1, 2, 3, 4].includes(REPLAY_PART))
  throw new Error(`REPLAY_PART=${REPLAY_PART_RAW} invalid (want 1..4) — STOP`);

require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { randomUUID, createHash } = require('crypto');
const load = (p) => require(`./dist/src/${p}`);
const { AppModule } = load('app.module');
const { PlatformPrismaService } = load('prisma/prisma.service');
const { ClosureFlagsService } =
  load('database/flags/closure-flags.service');
const { ExternalStoresService } =
  load('external-stores/external-stores.service');
const { ProvisioningService } =
  load('provisioning/provisioning.service');
const { PlatformMailService } = load('common/platform-mail.service');

const PROBE_TIMEOUT_MS = Number(process.env.REPLAY_PROBE_TIMEOUT_MS || 30000);
const CONTEXT_TIMEOUT_MS =
  Number(process.env.REPLAY_CONTEXT_TIMEOUT_MS || 120000);
const CLOSE_TIMEOUT_MS = 15000;
if (!(PROBE_TIMEOUT_MS > 0) || !(CONTEXT_TIMEOUT_MS > 0))
  throw new Error('REPLAY_PROBE_TIMEOUT_MS/REPLAY_CONTEXT_TIMEOUT_MS invalid — STOP');
const withTimeout = (promise, ms, label) => { let t; return Promise.race([
  Promise.resolve(promise),
  new Promise((_, rej) => { t = setTimeout(() => rej(new Error(
    `TIMEOUT ${label} after ${ms}ms (underlying operation may still be running)`)), ms); }),
]).finally(() => clearTimeout(t)); };
const isTimeout = (e) => /^TIMEOUT /.test(String(e?.message || ''));
const sha = (s) => createHash('sha256').update(s).digest('hex');

// ---- canonicalisation (hash-compare; bodies never printed) ----
const VOLATILE_KEYS = new Set(['generatedAt', 'computedAt', 'asOf',
  'fetchedAt', 'serverTime']);
const canonNumStr = (s) => {
  let [i, f = ''] = s.split('.');
  const neg = i.startsWith('-'); i = i.replace(/^-/, '').replace(/^0+(?=\d)/, '');
  f = f.replace(/0+$/, '');
  const out = (neg && (i !== '0' || f) ? '-' : '') + i + (f ? '.' + f : '');
  return out;
};
const canon = (v) => {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (v instanceof Date) return { $date: v.toISOString() };
  if (typeof v === 'bigint') return { $num: v.toString() };
  if (typeof v === 'number')
    return { $num: Number.isFinite(v) ? canonNumStr(String(v)) : String(v) };
  if (typeof v === 'string')
    return /^-?\d+(\.\d+)?$/.test(v) ? { $num: canonNumStr(v) } : v;
  if (typeof v === 'boolean') return v;
  if (Buffer.isBuffer(v)) return { $buf: sha(v) };
  if (Array.isArray(v)) return v.map((x) => canon(x) ?? null);
  if (typeof v === 'object') {
    if (v.constructor && v.constructor.name === 'Decimal')
      return { $num: canonNumStr(v.toString()) };
    const out = {};
    for (const k of Object.keys(v).sort()) {
      if (VOLATILE_KEYS.has(k)) continue;
      const c = canon(v[k]);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  return String(v);
};
const canonJson = (v) => JSON.stringify(canon(v));
// First differing paths (key names + types only, never values).
const diffPaths = (a, b, path = '$', acc = []) => {
  if (acc.length >= 5) return acc;
  const ta = Array.isArray(a) ? 'array' : a === null ? 'null' : typeof a;
  const tb = Array.isArray(b) ? 'array' : b === null ? 'null' : typeof b;
  if (ta !== tb) { acc.push(`${path}: ${ta}!=${tb}`); return acc; }
  if (ta === 'array') {
    if (a.length !== b.length)
      acc.push(`${path}: len ${a.length}!=${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length) && acc.length < 5; i++)
      diffPaths(a[i], b[i], `${path}[${i}]`, acc);
    return acc;
  }
  if (ta === 'object') {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (acc.length >= 5) break;
      if (!(k in a) || !(k in b)) acc.push(`${path}.${k}: ${k in a ? 'only-on' : 'only-off'}`);
      else diffPaths(a[k], b[k], `${path}.${k}`, acc);
    }
    return acc;
  }
  if (a !== b) acc.push(`${path}: value-diff(${ta})`);
  return acc;
};
const shapeOf = (v) => Array.isArray(v) ? `array(${v.length})`
  : v && typeof v === 'object' ? `object(${Object.keys(v).length} keys)`
  : v === null ? 'null' : typeof v;
// Plain error evidence (class/code/status/msg only, never bodies):
// scrub URL credentials + long token-like runs, cap length. Cause
// included because pg/Drizzle errors often wrap the real code/msg.
const scrubMsg = (s) => String(s || '')
  .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1<redacted>@')
  .replace(/\b[A-Za-z0-9+/=_-]{40,}\b/g, '<redacted>')
  .slice(0, 240);
const errEvidence = (e) => {
  const one = (x) => ({
    err: x?.constructor?.name || x?.name || 'Error',
    code: x?.code ?? null,
    status: x?.status ?? x?.getStatus?.() ?? null,
    msg: scrubMsg(x?.message || x),
  });
  const ev = one(e);
  if (e?.cause && e.cause !== e) ev.cause = one(e.cause);
  return ev;
};

// ---- probe table: key, [servicePath, className], fn(svc, app, x) ----
// x = { actor:{id,role}, tenant:{id,slug}, leadId, storeId, reminder }
// discovered via Prisma (ids hashed in evidence, never printed raw
// except role). Synthetic fallbacks flagged weak in evidence.
const svc = (app, p, n) => {
  const s = app.get(load(p)[n], { strict: false });
  if (!s) throw new Error(`${n} not resolvable — STOP`);
  return s;
};
const PROBES = [
 ['ad-dispatch.reads', 'ad-dispatch/ad-dispatch.service', 'AdDispatchService',
   (s, app, x) => s.listForLead(x.leadId, x.actor)],
 ['audit.reads', 'audit/audit-query.service', 'AuditQueryService',
   (s, app, x) => s.list({ page: '1', limit: '5' }, x.actor)],
 ['auth.reads', 'auth/auth.service', 'AuthService',
   async (s, app, x) => ({
     me: await s.me(x.actor.id, undefined, x.actor),
     mfa: await svc(app, 'auth/mfa.service', 'MfaService')
       .status(x.actor.id, x.actor) })],
 ['billing.reads', 'billing/billing.service', 'BillingService',
   async (s, app, x) => ({
     summary: await s.summary(x.actor),
     methods: await s.methods(x.actor),
     coupons: await s.coupons({ page: '1', limit: '5' }) })],
 ['blog.reads', 'blog/blog.service', 'BlogService',
   async (s, app, x) => ({
     publicList: await s.publicList({ page: '1', limit: '5' }),
     publicCategories: await s.publicCategories(),
     categories: await s.listCategories(x.actor),
     tags: await s.listTags(x.actor) })],
 ['case-studies.reads', 'case-studies/case-studies.service', 'CaseStudiesService',
   async (s, app, x) => ({
     publicList: await s.publicList(),
     list: await s.list({ page: '1', limit: '5' }, x.actor) })],
 ['client-reviews.reads', 'client-reviews/client-reviews.service', 'ClientReviewsService',
   (s) => s.publicList()],
 ['config.reads', 'config/domain-config.service', 'DomainConfigService',
   // private load() via bracket: the boot read closure itself.
   (s) => s['load']()],
 ['domains.reads', 'domains/domains.service', 'DomainsService',
   (s, app, x) => s.list(x.tenant.id, x.actor)],
 ['email-balance.reads', 'email-balance/email-balance.service', 'EmailBalanceService',
   async (s, app, x) => ({
     overview: await s.overview(x.actor),
     balance: await s.getBalance(x.tenant.id),
     spendable: await s.spendableBalance(x.tenant.id) })],
 ['external-stores.reads', 'external-stores/external-stores.service', 'ExternalStoresService',
   (s, app, x) => s.resolveByStoreId(x.storeId)],
 ['features.reads', 'features/features.service', 'FeaturesService',
   (s, app, x) => s.list({}, x.actor)],
 ['internal.reads', 'internal/internal.controller', 'InternalController',
   async (s) => ({
     registry: await s.registry(),
     organizationLimit: await s.organizationLimit() })],
 ['jobs.reads', 'jobs/billing-jobs.service', 'BillingJobsService',
   // No public read surface: private reminderSent (dedupe existence)
   // via bracket, real reminder row when one exists. Job name MUST
   // be a production jobs.read allowlist entry (P12-D fail-closed
   // PLATFORM_PURPOSE_SYSTEM_JOBS): an invented proof name makes the
   // Drizzle leg throw PlatformPurposeMismatchError at mint while
   // Prisma returns boolean (run90 jobs.reads object!=boolean).
   // 'billing-reminders' is the real reminder job caller.
   (s, app, x) => s['reminderSent']('billing-reminders',
     x.reminder.tenantId, x.reminder.kind, x.reminder.referenceId)],
 ['landing-content.reads', 'landing-content/landing-content.service', 'LandingContentService',
   async (s, app, x) => ({
     publicGrouped: await s.publicGrouped(),
     health: await s.health(x.actor) })],
 ['leads.reads', 'leads/leads.service', 'LeadsService',
   async (s, app, x) => ({
     list: await s.list({ page: '1', limit: '5' }, x.actor),
     assignees: await s.assignees(x.actor) })],
 ['media.reads', 'media/media.service', 'MediaService',
   async (s, app, x) => ({
     list: await s.list({ limit: 5, offset: 0 }, x.actor),
     folders: await s.listFolders(x.actor),
     stats: await s.stats(x.actor) })],
 ['metrics.reads', 'metrics/metrics.service', 'MetricsService',
   (s, app, x) => s.overview(7, x.actor)],
 ['plan-change-requests.reads', 'plan-change-requests/plan-change-requests.service', 'PlanChangeRequestsService',
   async (s, app, x) => ({
     console: await s.listForConsole({}, x.actor),
     mine: await s.listMine(x.tenant.id) })],
 ['plans.reads', 'plans/plans.service', 'PlansService',
   (s, app, x) => s.list(x.actor)],
 ['plans.public-reads', 'plans/public-plans.controller', 'PublicPlansController',
   async (s) => ({ list: await s.list(), addOns: await s.addOns() })],
 ['pricing.reads', 'pricing/add-ons.service', 'AddOnsService',
   async (s, app, x) => ({
     addOns: await s.list(false, x.actor),
     attached: await s.listAttached(x.tenant.id, x.actor) })],
 ['retention.reads', 'retention/retention.service', 'RetentionService',
   async (s, app, x) => ({
     tenant: await s.resolveTenantRetention(x.tenant.id),
     platformMonths: await s.getPlatformRetentionMonths() })],
 ['search.reads', 'search/search.service', 'SearchService',
   (s, app, x) => s.search(x.searchQ, x.actor.role, { limit: 5 }, x.actor)],
 ['settings.reads', 'settings/settings.service', 'SettingsService',
   // private readStored via bracket; non-secret allowlisted keys
   // only (saas_smtp/saas_sms deliberately excluded).
   async (s) => {
     const out = {};
     for (const k of ['landing', 'trial_defaults', 'billing_settings',
       'tax', 'branding', 'maintenance', 'organization_limit',
       'retention_settings'])
       out[k] = await s['readStored'](k);
     return out;
   }],
 ['signup.reads', 'signup/signup.service', 'SignupService',
   async (s, app, x) => ({
     taken: await s.checkSubdomainAvailability(x.tenant.slug, '127.0.0.1'),
     free: await s.checkSubdomainAvailability(x.freeSlug, '127.0.0.1') })],
 ['sms-balance.reads', 'sms-balance/sms-balance.service', 'SmsBalanceService',
   async (s, app, x) => ({
     overview: await s.overview(x.actor),
     balance: await s.getBalance(x.tenant.id),
     availability: await s.getAvailability(x.tenant.id) })],
 ['tenants.reads', 'tenants/tenants.service', 'TenantsService',
   async (s, app, x) => ({
     list: await s.list({ page: '1', limit: '5' }, x.actor),
     detail: await s.detail(x.tenant.id, x.actor) })],
 ['usage.reads', 'usage/usage.service', 'UsageService',
   async (s, app, x) => ({
     overview: await s.overview(7, x.actor),
     tenant: await s.getTenantUsage(x.tenant.id, 7, x.actor) })],
 ['users.reads', 'users/users.service', 'UsersService',
   async (s, app, x) => ({
     list: await s.list({ page: '1', limit: '5' }, x.actor),
     invites: await s.listInvites(x.actor) })],
];
const PARTS = { 1: PROBES.slice(0, 8), 2: PROBES.slice(8, 16),
  3: PROBES.slice(16, 23), 4: PROBES.slice(23, 30) };
const SELECTED = REPLAY_PART ? PARTS[REPLAY_PART] : PROBES;
const envName = (key) =>
  'PLATFORM_DRIZZLE_CLOSURE_' + key.toUpperCase().replace(/[^A-Z0-9]/g, '_');

(async () => {
  const out = (l, v) => console.log('EVIDENCE', l, JSON.stringify(v));
  const started = Date.now();
  let current = 'env-assert';
  const heartbeat = setInterval(() => out('heartbeat',
    { current, elapsedMs: Date.now() - started }), 15000);
  heartbeat.unref?.();
  try {
    // ---- env assert ----
    if (process.env.PLATFORM_DRIZZLE_DATABASE_ENABLED !== 'true')
      throw new Error('ENV MISMATCH PLATFORM_DRIZZLE_DATABASE_ENABLED != true — STOP');
    if ((process.env.PLATFORM_DRIZZLE_CLOSURES || '').trim() !== '')
      throw new Error('ENV MISMATCH PLATFORM_DRIZZLE_CLOSURES list set — STOP (per-closure flags only)');
    const batchEnv = new Set(PROBES.map(([k]) => envName(k)));
    const stray = Object.keys(process.env).filter((k) =>
      k.startsWith('PLATFORM_DRIZZLE_CLOSURE_') &&
      process.env[k] === 'true' && !batchEnv.has(k));
    if (stray.length)
      throw new Error('ENV MISMATCH non-batch closures ON: ' +
        stray.join(',') + ' — STOP');
    for (const [key] of SELECTED)
      if (process.env[envName(key)] !== 'true')
        throw new Error(`ENV MISMATCH ${key} (${envName(key)}) not ON — STOP`);
    out('part', { part: REPLAY_PART || 'all', of: 4,
      closures: SELECTED.map(([k]) => k),
      dbUrlPresent: !!(process.env.PLATFORM_APP_DATABASE_URL ||
        process.env.PLATFORM_DATABASE_URL) });

    // ---- neutralise sends + ungated mutating inits ----
    let fetchCalls = 0; const fetchTargets = [];
    global.fetch = async (...a) => { fetchCalls++;
      let t = 'unparseable';
      try { const u = new URL(String(a[0]?.url ?? a[0]));
        t = u.host + u.pathname; } catch (e) {}
      fetchTargets.push(t);
      throw new Error('REPLAY BLOCKED fetch'); };
    let mailCalls = 0;
    for (const m of Object.getOwnPropertyNames(PlatformMailService.prototype))
      if (/^send/.test(m)) PlatformMailService.prototype[m] =
        async () => { mailCalls++;
          throw new Error('REPLAY BLOCKED PlatformMailService.' + m); };
    const patchedInits = [];
    for (const [Cls, name] of [[ExternalStoresService, 'ExternalStoresService'],
        [ProvisioningService, 'ProvisioningService']]) {
      Cls.prototype.onModuleInit = function () {
        patchedInits.push(name); };
    }
    out('neutralised', { timerGatesOff: 7,
      initNoop: ['ExternalStoresService', 'ProvisioningService'],
      fetch: 'blocked', mail: 'send* blocked' });

    // ---- flag toggle (prototype; covers every module instance) ----
    const origIsEnabled = ClosureFlagsService.prototype.isEnabled;
    let mode = 'on';
    const consulted = new Map(); // key -> {onTrue, offFalse}
    ClosureFlagsService.prototype.isEnabled = function (key) {
      const r = mode === 'on' ? origIsEnabled.call(this, key) : false;
      const c = consulted.get(key) || { onTrue: 0, offFalse: 0 };
      if (mode === 'on' && r) c.onTrue++;
      if (mode === 'off' && !r) c.offFalse++;
      consulted.set(key, c);
      return r;
    };

    // ---- context ----
    current = 'context-creation';
    const app = await withTimeout(
      NestFactory.createApplicationContext(AppModule,
        { logger: ['warn', 'error'] }),
      CONTEXT_TIMEOUT_MS, 'context-creation');
    out('context', { created: true, patchedInits,
      rssMB: Math.round(process.memoryUsage().rss / 1048576) });
    const prisma = app.get(PlatformPrismaService, { strict: false });
    if (!prisma) throw new Error('PlatformPrismaService not resolvable — STOP');

    // ---- discovery (real rows preferred; ids hashed in evidence) ----
    current = 'discovery';
    const call = (label, fn) => withTimeout(fn(), PROBE_TIMEOUT_MS, label);
    const actorRow = await call('discover actor', async () =>
      (await prisma.platformUser.findFirst({
        where: { status: 'ACTIVE', role: 'SUPERADMIN' },
        select: { id: true, role: true }, orderBy: { createdAt: 'asc' } })) ||
      (await prisma.platformUser.findFirst({
        where: { status: 'ACTIVE' },
        select: { id: true, role: true }, orderBy: { createdAt: 'asc' } })));
    if (!actorRow)
      throw new Error('no ACTIVE PlatformUser — operator-actor probes cannot engage Drizzle reads — STOP');
    const tenantRow = await call('discover tenant', () =>
      prisma.tenant.findFirst({ where: { isSystem: false },
        select: { id: true, slug: true }, orderBy: { createdAt: 'asc' } }));
    if (!tenantRow) throw new Error('no non-system Tenant — STOP');
    const leadRow = await call('discover lead', () =>
      prisma.lead.findFirst({ select: { id: true },
        orderBy: { createdAt: 'desc' } }));
    const bindingRow = await call('discover binding', () =>
      prisma.tenantExternalStoreBinding.findFirst({
        select: { storeId: true }, orderBy: { createdAt: 'asc' } }));
    const reminderRow = await call('discover reminder', () =>
      prisma.invoiceReminder.findFirst({
        select: { tenantId: true, kind: true, referenceId: true },
        orderBy: { sentAt: 'desc' } }));
    const x = {
      actor: { id: actorRow.id, role: actorRow.role },
      tenant: tenantRow,
      leadId: leadRow?.id || randomUUID(),
      storeId: bindingRow?.storeId || 'proof-' + randomUUID(),
      reminder: reminderRow || { tenantId: tenantRow.id,
        kind: 'proof', referenceId: randomUUID() },
      searchQ: (tenantRow.slug || 'store').slice(0, 4),
      freeSlug: 'proof-free-' + randomUUID().slice(0, 8),
    };
    out('discovery', { actorRole: x.actor.role,
      actorHash: sha(x.actor.id).slice(0, 12),
      tenantHash: sha(x.tenant.id).slice(0, 12),
      lead: leadRow ? 'real' : 'synthetic(weak)',
      binding: bindingRow ? 'real' : 'synthetic(weak:404-leg)',
      reminder: reminderRow ? 'real' : 'synthetic(weak:false-leg)' });

    // ---- probes ----
    let fail = false, fatal = false;
    const results = [];
    for (const [key, path, className, fn] of SELECTED) {
      current = key;
      out('start', { key, ts: new Date().toISOString() });
      consulted.delete(key);
      const leg = async (m) => {
        mode = m;
        try {
          const v = await call(`${key} ${m}`, () =>
            fn(svc(app, path, className), app, x));
          return { ok: true, json: canonJson(v), shape: shapeOf(v) };
        } catch (e) {
          if (isTimeout(e)) throw e;
          // Plain line first: canonical compare below hashes the
          // msg, so without this the log shows only key names.
          out(key + '-error', { key, leg: m, ...errEvidence(e) });
          // Error leg is comparable: status + class only.
          const err = { $err: e?.constructor?.name || 'Error',
            status: e?.status ?? e?.getStatus?.() ?? null,
            code: e?.code ?? null,
            msg: String(e?.message || '').slice(0, 160) };
          return { ok: false, json: canonJson(err), shape: 'error' };
        } finally { mode = 'on'; }
      };
      try {
        const on1 = await leg('on');
        const off = await leg('off');
        const on2 = await leg('on');
        const c = consulted.get(key) || { onTrue: 0, offFalse: 0 };
        const engaged = c.onTrue > 0 && c.offFalse > 0;
        let verdict;
        if (!engaged) verdict = 'FAIL-not-consulted';
        else if (on1.json === off.json && on1.json === on2.json)
          verdict = 'PASS';
        else if (on1.json !== on2.json) verdict = 'FLAKY-data-moved';
        else verdict = 'FAIL-diff';
        if (verdict !== 'PASS') fail = true;
        const ev = { key, verdict, shape: on1.shape,
          bytes: on1.json.length, hash: sha(on1.json).slice(0, 16),
          consulted: c };
        if (verdict === 'FAIL-diff' || verdict === 'FLAKY-data-moved')
          ev.diffPaths = diffPaths(JSON.parse(on1.json),
            JSON.parse(verdict === 'FAIL-diff' ? off.json : on2.json));
        if (verdict === 'FAIL-not-consulted')
          ev.note = 'selector never consulted target key — probe wrong, platformDb missing, or result cached';
        out(key + '-result', ev);
        results.push(verdict);
      } catch (e) {
        out('FAIL', key + ' ' + String(e?.message || e).slice(0, 240));
        results.push('FAIL-exception'); fail = true;
        if (isTimeout(e)) { fatal = true; break; }
      }
    }

    current = 'close';
    try { await withTimeout(app.close(), CLOSE_TIMEOUT_MS, 'app-close'); }
    catch (e) { out('close-error', String(e?.message || e).slice(0, 160)); }
    out('no-send', { fetch: fetchCalls, fetchTargets, mail: mailCalls });
    if (fetchCalls || mailCalls) fail = true;
    const pass = results.filter((r) => r === 'PASS').length;
    console.log(fail
      ? `EVIDENCE FAIL part=${REPLAY_PART || 'all'} pass=${pass}/${SELECTED.length}`
      : `EVIDENCE DONE PASS part=${REPLAY_PART || 'all'} closures=${SELECTED.length}`);
    clearInterval(heartbeat);
    process.exit(fatal ? 1 : fail ? 2 : 0);
  } catch (e) {
    clearInterval(heartbeat);
    console.error('EVIDENCE FAILED', String(e?.stack || e).slice(0, 500));
    process.exit(1);
  }
})();
// rerun reads
// rerun2
// rerun3
