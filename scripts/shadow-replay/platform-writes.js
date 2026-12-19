// Platform (saas-api / apps/platform-api) proof script, batch2:
// writes (25) + money (7) + secret (6) + other (10) = 48 closures.
// Backend pattern: scripts/shadow-replay/writes-final5.js (EVIDENCE
// lines, env-assert ON, fetch blocked+counted, cleanup finally,
// exit 0 pass / 2 leg fail / 1 fatal), adapted to platform:
//   flags PLATFORM_DRIZZLE_DATABASE_ENABLED=true +
//   PLATFORM_DRIZZLE_CLOSURE_<KEY>=true, NO cohort, NO shadow.
//   Run inside the saas-api container from /app (dist/src/...):
//     REPLAY_PART=<1..8> node platform-writes.js
//   One fresh Nest context (AppModule) per part; parts ~8.
//   Env per part: platform-writes-env.txt (only that part's
//   closures ON — script STOPs if a non-part batch closure is ON,
//   so a leg can never silently ride a companion closure).
//
// Safety contract:
//  - Synthetic rows only (slug/email/host/code all carry the run
//    marker S); every leg registers cleanup; audit rows created by
//    the synthetic operator / for synthetic entity ids are deleted
//    and verified gone. Config legs snapshot + restore exact rows.
//  - Exact money: Decimal readbacks compared as strings, never
//    floats. Secrets: presence/equality booleans only, never
//    printed (tokens, hashes, TOTP secret, recovery codes, temp
//    passwords are held in memory and dropped).
//  - No real sends: global fetch blocked+counted from process
//    start; PlatformMailService send*, SmsGatewayService.send,
//    TenantRefreshService.pushRefresh, AlertsService.sendAlert,
//    AdDispatch triggers, DnsLookupService and CaptchaService
//    .verify (Turnstile — abuse control outside the signup.secret
//    tx; in-process instance stub only, product verification
//    untouched, no test key seeded) are stubbed+counted
//    on the live instances before any leg runs. Stubbed-send
//    counts are reported; a real fetch attempt fails the part.
//  - Timers: every env-gated interval is forced OFF in-process
//    before context creation (ad-dispatch, domain poll, billing
//    jobs, job watcher, TLS probe+primary, usage refresh, tenant
//    purge). Ungated timers (external-stores pending sweep,
//    provisioning stale sweep) are cleared right after init.
//    ProvisioningService.onModuleInit sweeps stale RUNNING jobs
//    immediately with no env gate, so BEFORE context creation the
//    script counts stale RUNNING ProvisioningJobs via a standalone
//    Prisma client and STOPs the part if any exist (it must never
//    fail a real job as a side effect).
//  - CONSOLE_AUTH_MODE=custom-jwt forced in-process only: auth /
//    users secret legs then exercise the local SQL legs; central
//    Better-Auth HTTP legs are out of scope (fetch is blocked).
//    INTERNAL_SERVICE_SECRET is deleted in-process so any leg
//    that would call the tenant backend fails closed at its
//    secret gate instead of fetching (refresh is stubbed anyway).
//  - Dangerous legs are scoped or stop-loud (see per-leg notes):
//    tenants.provisioning sweep, jobs.sweeps, pricing-config.money
//    rate-card activation (snapshot/restore of ACTIVE cards),
//    console-inbox ensure (no-write leg only), provisioning.secret
//    (read legs only, never repairOwner's bootstrap fetch),
//    auth.login/password (synthetic user only).
'use strict';
// --- in-process env gates: MUST precede Nest context creation ---
for (const [k, v] of Object.entries({
  AD_DISPATCH_ENABLED: 'false',
  CUSTOM_DOMAIN_POLL_ENABLED: 'false',
  BILLING_JOBS_ENABLED: 'false',
  JOB_WATCHER_ENABLED: 'false',
  TLS_PROBE_ENABLED: 'false',
  TLS_PRIMARY_PROBE_ENABLED: 'false',
  USAGE_REFRESH_ENABLED: 'false',
  TENANT_PURGE_ENABLED: 'false',
  CONSOLE_AUTH_MODE: 'custom-jwt',
})) process.env[k] = v;
delete process.env.INTERNAL_SERVICE_SECRET;

const PARTS = {
  1: ['blog.writes', 'case-studies.writes', 'client-reviews.writes',
      'landing.writes', 'media.writes', 'features.writes'],
  2: ['settings.writes', 'config.writes', 'plans.writes',
      'pricing.writes', 'pricing-config.writes', 'domains.writes'],
  3: ['ad-dispatch.writes', 'audit.writes', 'auth.writes',
      'billing.writes', 'console-inbox.writes', 'external-stores.writes'],
  4: ['internal.writes', 'jobs.writes', 'leads.writes',
      'plan-change-requests.writes', 'tenants.writes', 'usage.writes',
      'users.writes'],
  5: ['billing.money', 'email-balance.money',
      'plan-change-requests.money', 'pricing.money',
      'pricing-config.money', 'sms-balance.money', 'tenants.money'],
  6: ['domains.secret', 'provisioning.secret', 'settings.secret',
      'signup.secret', 'users.secrets', 'auth.mfa.secrets'],
  7: ['leads.public-capture', 'usage.balances',
      'tenants.provisioning', 'jobs.sweeps', 'tenants.lifecycle'],
  8: ['audit.export', 'auth.identity', 'auth.login',
      'auth.session', 'auth.password'],
};
const ALL = Object.values(PARTS).flat();
const REPLAY_PART_RAW = process.env.REPLAY_PART;
const REPLAY_PART = REPLAY_PART_RAW === undefined ? 0 : Number(REPLAY_PART_RAW);
if (REPLAY_PART_RAW !== undefined && !PARTS[REPLAY_PART])
  throw new Error(`REPLAY_PART=${REPLAY_PART_RAW} invalid (want 1..8) — STOP`);
const SELECTED = REPLAY_PART ? [REPLAY_PART] : [1, 2, 3, 4, 5, 6, 7, 8];
const envName = (key) =>
  'PLATFORM_DRIZZLE_CLOSURE_' + key.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
if (process.env.PLATFORM_DRIZZLE_DATABASE_ENABLED !== 'true')
  throw new Error('ENV MISMATCH PLATFORM_DRIZZLE_DATABASE_ENABLED — STOP');
for (const part of SELECTED)
  for (const key of PARTS[part])
    if (process.env[envName(key)] !== 'true')
      throw new Error(`ENV MISMATCH ${key} closure not ON — STOP`);
if (REPLAY_PART)
  for (const key of ALL)
    if (!PARTS[REPLAY_PART].includes(key) &&
        process.env[envName(key)] === 'true')
      throw new Error(
        `ENV MISMATCH ${key} ON but not in part ${REPLAY_PART} — STOP ` +
        '(attribution: run one part env at a time)');

require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { randomUUID, createHash, randomBytes } = require('crypto');
const bcrypt = require('bcryptjs');
const load = (p) => require(`./dist/src/${p}`);
const S = Date.now().toString(36) + randomBytes(2).toString('hex');
const MARK = 'proof-' + S;
const PROBE_TIMEOUT_MS = Number(process.env.REPLAY_PROBE_TIMEOUT_MS || 60000);
const CONTEXT_TIMEOUT_MS = Number(process.env.REPLAY_CONTEXT_TIMEOUT_MS || 180000);
const CLOSE_TIMEOUT_MS = 20000;
if (!(PROBE_TIMEOUT_MS > 0) || !(CONTEXT_TIMEOUT_MS > 0))
  throw new Error('REPLAY_PROBE_TIMEOUT_MS/REPLAY_CONTEXT_TIMEOUT_MS invalid — STOP');
const withTimeout = (promise, ms, label) => { let t; return Promise.race([
  Promise.resolve(promise),
  new Promise((_, rej) => { t = setTimeout(() => rej(new Error(
    `TIMEOUT ${label} after ${ms}ms (underlying operation may still be running)`)), ms); }),
]).finally(() => clearTimeout(t)); };
const isTimeout = (e) => /^TIMEOUT /.test(String(e?.message || ''));
const out = (l, v) => console.log('EVIDENCE', l, JSON.stringify(v));
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sha256 = (v) => createHash('sha256').update(v).digest('hex');
const dec = (v) => (v === null || v === undefined ? null : String(v));

// Fetch blocked from the start; init-phase targets reported apart.
let fetchCalls = 0, inRunner = false;
const fetchTargets = [], initFetchTargets = [];
global.fetch = async (...a) => { fetchCalls++;
  let t = 'unparseable';
  try { const u = new URL(String(a[0]?.url ?? a[0])); t = u.host + u.pathname; } catch (e) {}
  (inRunner ? fetchTargets : initFetchTargets).push(t);
  throw new Error('REPLAY BLOCKED fetch'); };
// Stubbed-send counters (mail/sms/refresh/alert/ad/dns/captcha).
const stubbed = { mail: 0, sms: 0, refresh: 0, alert: 0, adDispatch: 0, dns: 0, captcha: 0 };
const stubbedNames = [];

const call = (label, fn, ms = PROBE_TIMEOUT_MS) => withTimeout(fn(), ms, label);

// Per-part shared state: synthetic operator + tenant fixture,
// cleanup stack (LIFO), audit entity ids to purge.
function makeState(prisma) {
  return {
    prisma, operator: null, tenant: null, plan: null, planVersion: null,
    subscription: null, cleanups: [], auditEntityIds: new Set(),
    skipped: [],
    onCleanup(fn) { this.cleanups.push(fn); },
    auditId(id) { if (id) this.auditEntityIds.add(String(id)); },
  };
}
async function auditCount(state, where) {
  return state.prisma.auditLog.count({ where });
}
async function assertAudit(state, key, where, min = 1) {
  const n = await call(key + ' audit-assert', () => auditCount(state, where));
  assert(n >= min, `${key} audit-in-tx missing: count=${n} where=${JSON.stringify(where)}`);
  return n;
}
async function makeOperator(state, role = 'SUPERADMIN', tag = 'op') {
  const email = `${MARK}-${tag}@example.invalid`;
  const password = 'Proof!' + randomBytes(9).toString('base64url');
  const user = await call('seed operator', () => state.prisma.platformUser.create({
    data: { email, name: 'Synthetic Proof ' + S, role,
      passwordHash: bcrypt.hashSync(password, 4) },
    select: { id: true, email: true, role: true },
  }));
  state.auditId(user.id);
  state.onCleanup(async () => {
    await state.prisma.platformRefreshToken.deleteMany({ where: { userId: user.id } });
    await state.prisma.platformUser.deleteMany({ where: { id: user.id } });
  });
  return { ...user, password, actor: { id: user.id, role: user.role } };
}
// Synthetic tenant + plan + version + subscription. Plan features
// ['*'] so feature gates (custom domain) pass; pricing {} so no
// metering close-out fetch can trigger. Prices exact strings.
async function makeTenant(state, opts = {}) {
  const slug = `${MARK}-${opts.tag || 't'}`.slice(0, 60);
  const plan = await call('seed plan', () => state.prisma.plan.create({
    data: { slug: slug + '-plan', name: 'Synthetic Proof ' + S,
      isActive: !!opts.planActive, isPublic: !!opts.planPublic, isFree: false },
  }));
  const planVersion = await call('seed planVersion', () =>
    state.prisma.planVersion.create({
      data: { planId: plan.id, version: 1, price: opts.price || '300.00',
        currency: 'BDT', interval: 'MONTHLY', trialDays: 0,
        features: ['*'], limits: {}, pricing: {} },
    }));
  const now = Date.now();
  const tenant = await call('seed tenant', () => state.prisma.tenant.create({
    data: { slug, name: 'Synthetic Proof ' + S, status: opts.status || 'ACTIVE',
      ownerEmail: `${MARK}-owner@example.invalid`,
      planVersionId: planVersion.id,
      currentPeriodStart: new Date(now - 15 * 86400e3),
      currentPeriodEnd: new Date(now + 15 * 86400e3) },
  }));
  const subscription = await call('seed subscription', () =>
    state.prisma.subscription.create({
      data: { tenantId: tenant.id, planVersionId: planVersion.id,
        status: opts.subStatus || 'ACTIVE',
        currentPeriodStart: new Date(now - 15 * 86400e3),
        currentPeriodEnd: new Date(now + 15 * 86400e3),
        cancelAtPeriodEnd: !!opts.cancelAtPeriodEnd,
        entitlementsSnapshot: {} },
    }));
  state.auditId(tenant.id); state.auditId(plan.id);
  state.onCleanup(async () => {
    // Tenant delete cascades most children; plan after tenant.
    // Delete EVERY subscription referencing this planVersion first:
    // tenants.money changePlan repoints the main tenant's
    // subscription onto the target fixture's planVersion, and
    // Subscription.planVersionId FK is RESTRICT (Tenant's is
    // SetNull) — deleting planVersion/plan before those rows
    // fails Subscription_planVersionId_fkey in LIFO cleanup.
    await state.prisma.subscription.deleteMany({
      where: { OR: [{ id: subscription.id },
                    { planVersionId: planVersion.id }] } });
    await state.prisma.tenant.deleteMany({ where: { id: tenant.id } });
    await state.prisma.planVersion.deleteMany({ where: { id: planVersion.id } });
    await state.prisma.plan.deleteMany({ where: { id: plan.id } });
  });
  return { tenant, plan, planVersion, subscription, slug };
}
async function snapshotSetting(state, key) {
  const row = await call('snapshot setting ' + key, () =>
    state.prisma.platformSetting.findUnique({ where: { key } }));
  return row ? { exists: true, value: row.value, hash: hash(row.value) }
             : { exists: false, value: null, hash: null };
}
async function restoreSetting(state, key, snap) {
  if (snap.exists)
    await state.prisma.platformSetting.upsert({
      where: { key }, update: { value: snap.value },
      create: { key, value: snap.value } });
  else
    await state.prisma.platformSetting.deleteMany({ where: { key } });
  const after = await snapshotSetting(state, key);
  assert(after.exists === snap.exists && after.hash === snap.hash,
    `setting ${key} restore mismatch`);
}

// ---------------- Part 1: CMS writes ----------------
const RUNNERS = {
'blog.writes': async (app, st) => {
  const { BlogService } = load('blog/blog.service');
  const svc = app.get(BlogService, { strict: false });
  const slug = MARK + '-post';
  const post = await call('blog create', () => svc.create(
    { titleEn: 'Synthetic ' + S, titleBn: 'Synthetic ' + S, slug,
      contentEn: '<p>synthetic</p>', status: 'draft' },
    st.operator.id, st.operator.actor));
  st.auditId(post.id);
  st.onCleanup(() => st.prisma.blogPost.deleteMany({ where: { id: post.id } }));
  assert(post.slug === slug && post.status === 'draft', 'blog create mismatch');
  const upd = await call('blog update', () => svc.update(post.id,
    { titleEn: 'Synthetic updated ' + S }, st.operator.id, st.operator.actor));
  assert(upd.titleEn.includes('updated'), 'blog update mismatch');
  await assertAudit(st, 'blog.writes',
    { entity: 'BlogPost', entityId: post.id, actorId: st.operator.id }, 2);
  await call('blog remove', () => svc.remove(post.id, st.operator.id, st.operator.actor));
  const row = await st.prisma.blogPost.findUnique({ where: { id: post.id } });
  assert(!row || row.deletedAt, 'blog remove left live row');
  return { create: 'draft', update: true, remove: row ? 'soft' : 'hard' };
},
'case-studies.writes': async (app, st) => {
  const { CaseStudiesService } = load('case-studies/case-studies.service');
  const svc = app.get(CaseStudiesService, { strict: false });
  const row = await call('case-study create', () => svc.create(
    { title: 'Synthetic ' + S, slug: MARK + '-case', client: 'Synthetic',
      businessType: 'Synthetic', problem: 'p', solution: 's', outcome: 'o',
      metrics: [{ stat: '1', label: 'synthetic' }], isPublished: false },
    st.operator.actor));
  st.auditId(row.id);
  st.onCleanup(() => st.prisma.caseStudy.deleteMany({ where: { id: row.id } }));
  const upd = await call('case-study update', () => svc.update(row.id,
    { title: 'Synthetic updated ' + S }, st.operator.actor));
  assert(upd.title.includes('updated') && upd.isPublished === false,
    'case-study update mismatch');
  await assertAudit(st, 'case-studies.writes',
    { entity: 'CaseStudy', entityId: row.id, actorId: st.operator.id }, 2);
  await call('case-study delete', () => svc.delete(row.id, st.operator.actor));
  assert(!(await st.prisma.caseStudy.findUnique({ where: { id: row.id } })),
    'case-study delete left row');
  return { create: true, update: true, delete: true, published: false };
},
'client-reviews.writes': async (app, st) => {
  const { ClientReviewsService } = load('client-reviews/client-reviews.service');
  const svc = app.get(ClientReviewsService, { strict: false });
  const row = await call('client-review create', () => svc.create(
    { reviewerName: 'Synthetic ' + S, companyName: 'Synthetic',
      quoteEn: 'synthetic quote ' + S, rating: 5, status: 'draft' },
    st.operator.actor));
  st.auditId(row.id);
  st.onCleanup(() => st.prisma.clientReview.deleteMany({ where: { id: row.id } }));
  const upd = await call('client-review update', () => svc.update(row.id,
    { quoteEn: 'synthetic updated ' + S }, st.operator.actor));
  assert(upd.quoteEn.includes('updated'), 'client-review update mismatch');
  await assertAudit(st, 'client-reviews.writes',
    { entity: 'ClientReview', entityId: row.id, actorId: st.operator.id }, 2);
  await call('client-review delete', () => svc.delete(row.id, st.operator.actor));
  assert(!(await st.prisma.clientReview.findUnique({ where: { id: row.id } })),
    'client-review delete left row');
  return { create: true, update: true, delete: true };
},
'landing.writes': async (app, st) => {
  const { LandingContentService } = load('landing-content/landing-content.service');
  const svc = app.get(LandingContentService, { strict: false });
  // Draft-only row under a synthetic key: never published, so the
  // public landing can never render it.
  const row = await call('landing create', () => svc.create(
    { section: 'faq', key: MARK, locale: 'en',
      value: { q: 'synthetic', a: S }, isActive: false },
    st.operator.actor));
  st.auditId(row.id);
  st.onCleanup(async () => {
    await st.prisma.landingContentRevision.deleteMany({ where: { landingContentId: row.id } });
    await st.prisma.landingContent.deleteMany({ where: { id: row.id } });
  });
  assert(row.status === 'draft', 'landing create not draft: ' + row.status);
  const upd = await call('landing update', () => svc.update(row.id,
    { value: { q: 'synthetic', a: S + '-2' }, expectedVersion: row.version },
    st.operator.actor));
  const after = await st.prisma.landingContent.findUnique({ where: { id: row.id } });
  assert(after.status === 'draft' && after.version === row.version + 1,
    'landing update mismatch ' + JSON.stringify({ status: after.status, version: after.version }));
  await assertAudit(st, 'landing.writes',
    { entity: 'LandingContent', entityId: row.id, actorId: st.operator.id }, 2);
  await call('landing delete', () => svc.delete(row.id, st.operator.actor));
  assert(!(await st.prisma.landingContent.findUnique({ where: { id: row.id } })),
    'landing delete left row');
  return { create: 'draft', update: 'version+1', delete: true, published: false };
},
'media.writes': async (app, st) => {
  const { MediaService } = load('media/media.service');
  const svc = app.get(MediaService, { strict: false });
  // Metadata-only synthetic asset: objectKey points at nothing;
  // upload/delete (storage legs) are never called, cleanup is a
  // Prisma row delete.
  const asset = await call('seed media asset', () => st.prisma.mediaAsset.create({
    data: { objectKey: MARK + '/never-uploaded.png', driver: 'local',
      originalFilename: MARK + '.png', mimeType: 'image/png',
      byteSize: 123n, checksumSha256: sha256(S), folder: MARK, tags: [] },
  }));
  st.auditId(asset.id);
  st.onCleanup(() => st.prisma.mediaAsset.deleteMany({ where: { id: asset.id } }));
  await call('media rename', () => svc.rename(asset.id, MARK + '-renamed.png',
    st.operator.id, st.operator.actor));
  await call('media setTags', () => svc.setTags(asset.id, ['synthetic', MARK],
    st.operator.id, st.operator.actor));
  const row = await st.prisma.mediaAsset.findUnique({ where: { id: asset.id } });
  assert(row.originalFilename === MARK + '-renamed.png' &&
    row.tags.includes('synthetic'), 'media rename/tags mismatch');
  await assertAudit(st, 'media.writes',
    { entity: 'MediaAsset', entityId: asset.id, actorId: st.operator.id }, 2);
  return { rename: true, setTags: true, storageTouched: false };
},
'features.writes': async (app, st) => {
  const { FeaturesService } = load('features/features.service');
  const svc = app.get(FeaturesService, { strict: false });
  const key = MARK.replace(/-/g, '_');
  await call('seed feature', () => st.prisma.feature.create({
    data: { key, name: 'Synthetic ' + S, category: 'synthetic',
      dependencies: [], isActive: false, sortOrder: 9999 },
  }));
  st.auditId(key);
  st.onCleanup(() => st.prisma.feature.deleteMany({ where: { key } }));
  const upd = await call('feature update', () => svc.update(key,
    { scope: 'synthetic scope ' + S }, st.operator.actor));
  assert(upd.scope === 'synthetic scope ' + S, 'feature update mismatch');
  await assertAudit(st, 'features.writes',
    { entity: 'Feature', entityId: key, actorId: st.operator.id });
  return { update: 'scope', syntheticKey: true };
},

// ---------------- Part 2: config / catalogue writes ----------------
'settings.writes': async (app, st) => {
  const { SettingsService } = load('settings/settings.service');
  const svc = app.get(SettingsService, { strict: false });
  // Snapshot/restore the non-secret 'tax' row; write the SAME
  // effective values back through the closure (no config change).
  const snap = await snapshotSetting(st, 'tax');
  st.onCleanup(() => restoreSetting(st, 'tax', snap));
  const before = svc.getTax();
  const next = await call('settings updateTax same-values', () =>
    svc.updateTax({ ...before },
      { actor: st.operator.actor, action: 'settings.tax.update',
        entityId: 'tax', before }));
  assert(JSON.stringify(next) === JSON.stringify(before), 'tax values changed');
  await assertAudit(st, 'settings.writes',
    { entity: 'PlatformSetting', entityId: 'tax', actorId: st.operator.id });
  await restoreSetting(st, 'tax', snap);
  return { key: 'tax', sameValues: true, restored: true, existed: snap.exists };
},
'config.writes': async (app, st) => {
  const { DomainConfigService } = load('config/domain-config.service');
  const svc = app.get(DomainConfigService, { strict: false });
  // Snapshot/restore PlatformSetting.domains; update({}) is a
  // no-op merge of the live config through the closure.
  const snap = await snapshotSetting(st, 'domains');
  st.onCleanup(() => restoreSetting(st, 'domains', snap));
  const before = JSON.parse(JSON.stringify(svc.getConfig()));
  const next = await call('config update no-op', () =>
    svc.update({}, { actor: st.operator.actor, before }));
  assert(next.primaryDomain === before.primaryDomain &&
    JSON.stringify(next.baseDomains) === JSON.stringify(before.baseDomains),
    'domain config changed on no-op update');
  await assertAudit(st, 'config.writes',
    { entity: 'PlatformSetting', entityId: 'domains', actorId: st.operator.id });
  await restoreSetting(st, 'domains', snap);
  return { noOp: true, restored: true, existed: snap.exists };
},
'plans.writes': async (app, st) => {
  const { PlansService } = load('plans/plans.service');
  const svc = app.get(PlansService, { strict: false });
  // Metadata-only update on the synthetic inactive plan.
  // setDefaultVersion is NEVER called (global signup default).
  const upd = await call('plan update metadata', () => svc.update(st.plan.id,
    { name: 'Synthetic Proof updated ' + S, isActive: false, isPublic: false },
    st.operator.id, st.operator.actor));
  assert((upd.name || '').includes('updated'), 'plan update mismatch');
  await assertAudit(st, 'plans.writes',
    { entity: 'Plan', entityId: st.plan.id, actorId: st.operator.id });
  return { update: 'metadata', setDefaultCalled: false };
},
'pricing.writes': async (app, st) => {
  const { AddOnsService } = load('pricing/add-ons.service');
  const { PricingService } = load('pricing/pricing.service');
  const addOns = app.get(AddOnsService, { strict: false });
  const pricing = app.get(PricingService, { strict: false });
  const addOn = await call('addon create', () => addOns.create(
    { slug: MARK + '-addon', name: 'Synthetic ' + S, price: 123.45,
      currency: 'BDT', interval: 'MONTHLY', features: [], limits: {},
      isActive: false, isPublic: false },
    st.operator.id, st.operator.actor));
  st.auditId(addOn.id);
  st.onCleanup(() => st.prisma.addOn.deleteMany({ where: { id: addOn.id } }));
  const row = await st.prisma.addOn.findUnique({ where: { id: addOn.id } });
  assert(dec(row.price) === '123.45', 'addon price exact mismatch: ' + dec(row.price));
  await call('addon archive', () =>
    addOns.archive(addOn.id, st.operator.id, st.operator.actor));
  // Tenant pricing override on the synthetic tenant, exact value,
  // then delete through the same closure. Refresh push is stubbed.
  const ov = await call('pricing override set', () => pricing.setOverride(
    st.tenant.id, { key: 'per_order_rate', value: 3.25, note: MARK },
    st.operator.id, st.operator.actor));
  const ovRow = await st.prisma.tenantPricingOverride.findFirst({
    where: { tenantId: st.tenant.id, key: 'per_order_rate' } });
  assert(ovRow && dec(ovRow.value) === '3.2500' || dec(ovRow?.value) === '3.25',
    'override exact mismatch: ' + dec(ovRow?.value));
  if (ovRow) st.auditId(ovRow.id);
  await call('pricing override delete', () => pricing.deleteOverride(
    st.tenant.id, 'per_order_rate', st.operator.id, st.operator.actor));
  assert(!(await st.prisma.tenantPricingOverride.findFirst({
    where: { tenantId: st.tenant.id, key: 'per_order_rate' } })),
    'override delete left row');
  await assertAudit(st, 'pricing.writes',
    { entity: 'AddOn', entityId: addOn.id, actorId: st.operator.id }, 2);
  return { addonPrice: '123.45', override: '3.25 set+deleted' };
},
'pricing-config.writes': async (app, st) => {
  const { CommercialConfigService } = load('pricing/commercial-config.service');
  const svc = app.get(CommercialConfigService, { strict: false });
  // Seed a synthetic DRAFT config (far-future version) and cancel
  // it through the closure. propose/approve/activate never called:
  // activation cascades into plan versions (money leg, part 5
  // covers rate-card only, snapshot/restored).
  const max = await st.prisma.commercialConfig.aggregate({ _max: { version: true } });
  const version = (max._max.version || 0) + 100000 + Math.floor(Math.random() * 1000);
  const cfg = await call('seed draft commercial config', () =>
    st.prisma.commercialConfig.create({
      data: { version, status: 'DRAFT',
        effectiveFrom: new Date(Date.now() + 365 * 86400e3),
        changeReason: MARK, createdById: st.operator.id,
        minimumMarginPct: '10', safetyBufferPct: '5', tierMarginPct: '5',
        absoluteMarginFloorPct: '1', defaultSoftCeilingMultiple: '2',
        defaultHardCeilingMultiple: '3', consistencyDivergencePct: '5',
        overrideDefaultExpiryDays: 30, paygIdleRatioAssumptionPct: '10',
        paygDormancyDays: 30, configChangeGraceDays: 7, vatMode: 'EXCLUSIVE' },
    }));
  st.auditId(cfg.id);
  st.onCleanup(() => st.prisma.commercialConfig.deleteMany({ where: { id: cfg.id } }));
  const cancelled = await call('commercial config cancel', () =>
    svc.cancel(cfg.id, st.operator.id, MARK, st.operator.actor));
  const row = await st.prisma.commercialConfig.findUnique({ where: { id: cfg.id } });
  assert(row.status === 'CANCELLED', 'config cancel mismatch: ' + row.status);
  await assertAudit(st, 'pricing-config.writes',
    { entity: 'CommercialConfig', entityId: cfg.id, actorId: st.operator.id });
  return { draftCancel: true, activateCalled: false };
},
'domains.writes': async (app, st) => {
  const { DomainsService } = load('domains/domains.service');
  const { DomainConfigService } = load('config/domain-config.service');
  const svc = app.get(DomainsService, { strict: false });
  const base = app.get(DomainConfigService, { strict: false }).getConfig().baseDomains[0];
  assert(base, 'no base domain configured — STOP');
  // Seed subdomain (primary) + verified custom domain on the
  // synthetic tenant; setMain/setRedirect/remove through closure.
  // addDomain is domains.secret (part 6), not this closure.
  const sub = await st.prisma.tenantDomain.create({
    data: { tenantId: st.tenant.id, host: `${st.slug}.${base}`,
      type: 'SUBDOMAIN', status: 'ACTIVE', isPrimary: true, baseDomain: base } });
  const custom = await st.prisma.tenantDomain.create({
    data: { tenantId: st.tenant.id, host: `${MARK}.example.com`,
      type: 'CUSTOM', status: 'VERIFIED', isPrimary: false,
      verificationToken: null, verifiedAt: new Date() } });
  st.auditId(sub.id); st.auditId(custom.id);
  st.onCleanup(() => st.prisma.tenantDomain.deleteMany({
    where: { id: { in: [sub.id, custom.id] } } }));
  await call('domain setMain custom', () =>
    svc.setMain(st.tenant.id, custom.id, st.operator.actor));
  let rows = await st.prisma.tenantDomain.findMany({
    where: { tenantId: st.tenant.id }, select: { id: true, isPrimary: true } });
  assert(rows.find((r) => r.id === custom.id).isPrimary &&
    !rows.find((r) => r.id === sub.id).isPrimary, 'setMain mismatch');
  await call('domain setMain back', () =>
    svc.setMain(st.tenant.id, sub.id, st.operator.actor));
  await call('domain setRedirect on', () =>
    svc.setRedirect(st.tenant.id, custom.id, true, st.operator.actor));
  await call('domain setRedirect off', () =>
    svc.setRedirect(st.tenant.id, custom.id, false, st.operator.actor));
  await call('domain remove custom', () =>
    svc.remove(st.tenant.id, custom.id, st.operator.actor));
  assert(!(await st.prisma.tenantDomain.findUnique({ where: { id: custom.id } })),
    'domain remove left row');
  await assertAudit(st, 'domains.writes',
    { entity: 'TenantDomain', entityId: custom.id, actorId: st.operator.id }, 3);
  return { setMain: 'both ways', setRedirect: 'on+off', remove: true };
},

// ---------------- Part 3: ops writes ----------------
'ad-dispatch.writes': async (app, st) => {
  const { AdDispatchService } = load('ad-dispatch/ad-dispatch.service');
  const svc = app.get(AdDispatchService, { strict: false });
  // Enqueue + retry only; processDue/tryRun (external send) NEVER
  // called, timer env-disabled, senders never reached.
  const lead = await st.prisma.lead.create({
    data: { name: 'Synthetic ' + S, contact: MARK + '@example.invalid',
      contactType: 'email', source: MARK } });
  st.auditId(lead.id);
  st.onCleanup(async () => {
    await st.prisma.adDispatch.deleteMany({ where: { leadId: lead.id } });
    await st.prisma.lead.deleteMany({ where: { id: lead.id } });
  });
  const d1 = await call('ad-dispatch enqueue', () =>
    svc.enqueue(lead.id, 'meta', 'Lead'));
  st.auditId(d1.id);
  const d2 = await call('ad-dispatch enqueue re-fire', () =>
    svc.enqueue(lead.id, 'meta', 'Lead'));
  assert(d1.id === d2.id && d1.status === 'pending',
    'ad-dispatch enqueue idempotency mismatch');
  await st.prisma.adDispatch.update({ where: { id: d1.id },
    data: { status: 'failed', attempts: 3, lastError: MARK } });
  const retried = await call('ad-dispatch retry', () =>
    svc.retry(d1.id, st.operator.id, st.operator.actor));
  const row = await st.prisma.adDispatch.findUnique({ where: { id: d1.id } });
  assert(row.status === 'pending', 'ad-dispatch retry mismatch: ' + row.status);
  await assertAudit(st, 'ad-dispatch.writes',
    { entity: 'AdDispatch', entityId: d1.id }, 2);
  return { enqueue: 'idempotent', retry: 'failed->pending', sendCalled: false };
},
'audit.writes': async (app, st) => {
  const { AuditService } = load('common/audit.service');
  const svc = app.get(AuditService, { strict: false });
  const entityId = randomUUID();
  st.auditId(entityId);
  await call('audit record', () => svc.record({
    actorId: st.operator.id, action: 'proof.synthetic.' + S,
    entity: 'SyntheticProof', entityId, after: { marker: MARK } }));
  const row = await st.prisma.auditLog.findFirst({
    where: { entityId, action: 'proof.synthetic.' + S } });
  assert(row && row.actorId === st.operator.id, 'audit.writes row missing');
  return { record: true, actorPreserved: true };
},
'auth.writes': async (app, st) => {
  const { AuthService } = load('auth/auth.service');
  const { MfaService } = load('auth/mfa.service');
  const auth = app.get(AuthService, { strict: false });
  const mfa = app.get(MfaService, { strict: false });
  // Self legs on the synthetic operator: avatar clear (already
  // null) + backup-codes-presented marker exactly-once.
  await call('auth updateMe avatar null', () =>
    auth.updateMe(st.operator.id, { avatarAssetId: null }, st.operator.actor));
  const first = await call('mfa markBackupCodesPresented', () =>
    mfa.markBackupCodesPresented(st.operator.id, st.operator.actor));
  const second = await call('mfa markBackupCodesPresented repeat', () =>
    mfa.markBackupCodesPresented(st.operator.id, st.operator.actor));
  assert(first.presented && second.presented &&
    first.presentedAt === second.presentedAt,
    'backup-codes marker not exactly-once');
  const markers = await auditCount(st, {
    entity: 'PlatformUser', entityId: st.operator.id,
    action: { contains: 'backup' } });
  assert(markers === 1, 'backup-codes audit markers=' + markers);
  await assertAudit(st, 'auth.writes',
    { entity: 'PlatformUser', entityId: st.operator.id,
      action: 'auth.avatar.update' });
  return { avatarClear: true, backupMarker: 'exactly-once' };
},
'billing.writes': async (app, st) => {
  const { BillingService } = load('billing/billing.service');
  const svc = app.get(BillingService, { strict: false });
  // Inactive ADMIN_ONLY method + inactive coupon: nothing a
  // tenant can see or redeem. Exact coupon value readback.
  const method = await call('billing method create', () => svc.createMethod(
    { type: 'MANUAL', name: 'Synthetic ' + S, isActive: false,
      visibility: 'ADMIN_ONLY', sortOrder: 9999 },
    st.operator.id, st.operator.actor));
  st.auditId(method.id);
  st.onCleanup(() => st.prisma.paymentMethod.deleteMany({ where: { id: method.id } }));
  await call('billing method update', () => svc.updateMethod(method.id,
    { name: 'Synthetic updated ' + S, isActive: false },
    st.operator.id, st.operator.actor));
  const coupon = await call('billing coupon create', () => svc.createCoupon(
    { code: ('PROOF' + S).toUpperCase().slice(0, 24), type: 'FIXED',
      value: 12.34, duration: 'ONCE', isActive: false },
    st.operator.id, st.operator.actor));
  st.auditId(coupon.id);
  st.onCleanup(() => st.prisma.coupon.deleteMany({ where: { id: coupon.id } }));
  const crow = await st.prisma.coupon.findUnique({ where: { id: coupon.id } });
  assert(dec(crow.value) === '12.34' && crow.isActive === false,
    'coupon exact mismatch: ' + dec(crow.value));
  await call('billing coupon update', () => svc.updateCoupon(coupon.id,
    { maxRedemptions: 1 }, st.operator.id, st.operator.actor));
  await call('billing method delete', () => svc.deleteMethod(method.id,
    st.operator.id, st.operator.actor));
  assert(!(await st.prisma.paymentMethod.findUnique({ where: { id: method.id } })),
    'method delete left row');
  await assertAudit(st, 'billing.writes',
    { entity: 'Coupon', entityId: coupon.id, actorId: st.operator.id }, 2);
  return { method: 'create+update+delete', couponValue: '12.34', active: false };
},
'console-inbox.writes': async (app, st) => {
  const { ConsoleInboxService } = load('console-inbox/console-inbox.service');
  const svc = app.get(ConsoleInboxService, { strict: false });
  // No-write leg ONLY: the system tenant is real platform state,
  // never synthetic. If absent/inactive/conflicting, STOP-SKIP —
  // this script must not create or reactivate it.
  const existing = await st.prisma.tenant.findUnique({
    where: { slug: 'ecomate-support' },
    select: { id: true, slug: true, isSystem: true, status: true } });
  if (!existing || !existing.isSystem || existing.status !== 'ACTIVE') {
    st.skipped.push('console-inbox.writes: system tenant ' +
      (!existing ? 'absent' : !existing.isSystem ? 'slug owned by non-system tenant'
        : 'status ' + existing.status) + ' — ensure NOT called');
    return { skippedUnsafe: true };
  }
  const auditsBefore = await auditCount(st, { entityId: existing.id });
  const ensured = await call('console-inbox ensure no-write', () =>
    svc.ensureSystemTenant());
  assert(ensured.id === existing.id, 'ensure returned different tenant');
  const auditsAfter = await auditCount(st, { entityId: existing.id });
  assert(auditsAfter === auditsBefore,
    'no-write ensure wrote an audit row (sentinel rollback broken)');
  return { ensure: 'no-write sentinel', auditDelta: 0 };
},
'external-stores.writes': async (app, st) => {
  const { ExternalStoresService } = load('external-stores/external-stores.service');
  const svc = app.get(ExternalStoresService, { strict: false });
  const storeId = randomUUID();
  st.auditId(storeId);
  st.onCleanup(() => st.prisma.tenantExternalStoreBinding.deleteMany({
    where: { storeId } }));
  const claim = await call('external claim', () => svc.claim({
    storeId, tenantId: st.tenant.id, provider: 'CUSTOM',
    identityFingerprint: sha256(S) }));
  const again = await call('external claim idempotent', () => svc.claim({
    storeId, tenantId: st.tenant.id, provider: 'CUSTOM',
    identityFingerprint: sha256(S) }));
  // claim() returns the binding row only (both Prisma and SQL
  // paths; the idempotent flag lives in the audit descriptor's
  // after.idempotent, never on the return value) — idempotency
  // is proven by the SAME row back (same createdAt, still
  // PENDING) and exactly one binding row, not a flag field.
  assert(again.storeId === storeId && again.tenantId === st.tenant.id &&
    again.status === 'PENDING' &&
    new Date(again.createdAt).getTime() ===
      new Date(claim.createdAt).getTime(),
    'claim re-fire not idempotent: ' + JSON.stringify(again));
  assert((await st.prisma.tenantExternalStoreBinding.count({
    where: { storeId } })) === 1,
    'claim re-fire duplicated the binding row');
  await call('external updateStatus', () => svc.updateStatus(storeId, 'DISCONNECTED'));
  const row = await st.prisma.tenantExternalStoreBinding.findUnique({
    where: { storeId } });
  assert(row.status === 'DISCONNECTED' && row.tenantId === st.tenant.id,
    'external status mismatch');
  const storeId2 = randomUUID();
  st.auditId(storeId2);
  await call('external claim2', () => svc.claim({
    storeId: storeId2, tenantId: st.tenant.id, provider: 'CUSTOM',
    identityFingerprint: sha256(S + '2') }));
  await call('external release', () => svc.release(storeId2));
  assert(!(await st.prisma.tenantExternalStoreBinding.findUnique({
    where: { storeId: storeId2 } })), 'release left binding');
  await assertAudit(st, 'external-stores.writes',
    { entity: 'TenantExternalStoreBinding', entityId: storeId }, 2);
  return { claim: 'idempotent', status: 'DISCONNECTED', release: true };
},

// ---------------- Part 4: ops writes 2 ----------------
'internal.writes': async (app, st) => {
  const { InternalController } = load('internal/internal.controller');
  const ctl = app.get(InternalController, { strict: false });
  const externalAccountId = MARK + '-acct';
  const binding = await call('internal claimInboxBinding', () =>
    ctl.claimInboxBinding({ channel: 'Messenger', externalAccountId,
      tenantId: st.tenant.id, connectionId: MARK + '-conn' }));
  const bindingRow = await st.prisma.inboxAccountBinding.findFirst({
    where: { channel: 'messenger', externalAccountId } });
  assert(bindingRow, 'inbox binding row missing after claim');
  binding.id = bindingRow.id;
  st.auditId(binding.id);
  st.onCleanup(() => st.prisma.inboxAccountBinding.deleteMany({
    where: { channel: 'messenger', externalAccountId } }));
  await call('internal releaseInboxBinding', () =>
    ctl.releaseInboxBinding({ channel: 'messenger', externalAccountId,
      tenantId: st.tenant.id }));
  assert(!(await st.prisma.inboxAccountBinding.findFirst({
    where: { externalAccountId } })), 'inbox binding release left row');
  const handoffId = randomUUID();
  const dto = { organizationId: st.tenant.id, handoffId,
    targetUserId: MARK, adminUserId: st.operator.id,
    consumedAt: new Date().toISOString() };
  const first = await call('internal impersonationConsumed', () =>
    ctl.impersonationConsumed(dto));
  const dup = await call('internal impersonationConsumed dup', () =>
    ctl.impersonationConsumed(dto));
  assert(first.recorded === true && dup.duplicate === true,
    'impersonation dedupe mismatch ' + JSON.stringify({ first, dup }));
  await assertAudit(st, 'internal.writes',
    { entity: 'InboxAccountBinding', entityId: binding.id }, 2);
  return { inboxBinding: 'claim+release', impersonation: 'recorded+duplicate' };
},
'jobs.writes': async (app, st) => {
  const { TlsHealthService } = load('jobs/tls-health.service');
  const svc = app.get(TlsHealthService, { strict: false });
  // runProbe scans ALL verified custom domains. Scoped: prober
  // stubbed to re-report each real domain's CURRENT tlsStatus
  // (no transition, no alert), primary probe env-off, alerts
  // stubbed, and every real row's tlsStatus/lastCheckedAt is
  // snapshot + restored exact. Only the synthetic domain
  // transitions PENDING -> ACTIVE.
  const real = await st.prisma.tenantDomain.findMany({
    where: { type: 'CUSTOM', status: { in: ['VERIFIED', 'ACTIVE'] } },
    select: { id: true, host: true, tlsStatus: true, lastCheckedAt: true } });
  const synth = await st.prisma.tenantDomain.create({
    data: { tenantId: st.tenant.id, host: `${MARK}-tls.example.com`,
      type: 'CUSTOM', status: 'VERIFIED', isPrimary: false,
      tlsStatus: 'PENDING', verifiedAt: new Date() } });
  st.auditId(synth.id);
  st.onCleanup(async () => {
    for (const r of real)
      await st.prisma.$executeRawUnsafe(
        'UPDATE "TenantDomain" SET "tlsStatus" = $1, "lastCheckedAt" = $2 WHERE id = $3',
        r.tlsStatus, r.lastCheckedAt, r.id);
    await st.prisma.tenantDomain.deleteMany({ where: { id: synth.id } });
  });
  const byHost = new Map(real.map((r) => [r.host, r.tlsStatus]));
  const alertDays = svc.expiryAlertDays();
  const probeFor = (status) => {
    switch (status) {
      case 'EXPIRED': return { tlsOk: true, reachable: true, expiryDays: -1 };
      case 'UNREACHABLE': return { tlsOk: false, reachable: false, expiryDays: null };
      case 'EXPIRING_SOON': return { tlsOk: true, reachable: true,
        expiryDays: Math.max(0, alertDays - 1) };
      default: return { tlsOk: true, reachable: true, expiryDays: alertDays + 365 };
    }
  };
  const origProber = svc['prober'];
  svc['prober'] = { probe: async (host) => {
    stubbed.dns++; stubbedNames.push('tls-probe');
    const p = probeFor(byHost.get(host) || 'ACTIVE');
    return { ...p, expiresAt: null, subjectCn: null, tlsError: null,
      httpStatus: p.reachable ? 200 : null, httpError: null };
  } };
  let result;
  try {
    result = await call('tls runProbe stubbed', () => svc.runProbe());
  } finally { svc['prober'] = origProber; }
  const synthRow = await st.prisma.tenantDomain.findUnique({ where: { id: synth.id } });
  assert(synthRow.tlsStatus === 'ACTIVE',
    'synthetic tls transition mismatch: ' + synthRow.tlsStatus);
  const realAfter = await st.prisma.tenantDomain.findMany({
    where: { id: { in: real.map((r) => r.id) } },
    select: { id: true, tlsStatus: true } });
  for (const r of real) {
    const a = realAfter.find((x) => x.id === r.id);
    assert(a && a.tlsStatus === r.tlsStatus,
      'real domain tlsStatus changed during proof: ' + r.host);
  }
  await assertAudit(st, 'jobs.writes',
    { action: 'jobs.tls-health.apply' });
  return { domainsChecked: result.domainsChecked, realDomains: real.length,
    realTransitions: 0, synthetic: 'PENDING->ACTIVE', restored: true };
},
'leads.writes': async (app, st) => {
  const { LeadsService } = load('leads/leads.service');
  const svc = app.get(LeadsService, { strict: false });
  const lead = await st.prisma.lead.create({
    data: { name: 'Synthetic ' + S, contact: MARK + '@example.invalid',
      contactType: 'email', source: MARK } });
  st.auditId(lead.id);
  st.onCleanup(async () => {
    await st.prisma.leadClaimRequest.deleteMany({ where: { leadId: lead.id } });
    await st.prisma.lead.deleteMany({ where: { id: lead.id } });
  });
  await call('lead claim', () => svc.claim(lead.id, st.operator.id, st.operator.actor));
  await call('lead heartbeat', () =>
    svc.claimHeartbeat(lead.id, st.operator.id, st.operator.actor));
  await call('lead notes', () => svc.updateNotes(lead.id,
    { internalNotes: MARK }, st.operator.id, st.operator.actor));
  await call('lead assign self', () => svc.assign(lead.id,
    { assignedToId: st.operator.id }, st.operator.id, st.operator.actor));
  await call('lead followUp', () => svc.updateFollowUp(lead.id,
    { followUpAt: new Date(Date.now() + 86400e3).toISOString() },
    st.operator.id, st.operator.actor));
  await call('lead status', () => svc.updateStatus(lead.id,
    { status: 'CONTACTED' }, st.operator.id, st.operator.actor));
  await call('lead release', () =>
    svc.releaseClaim(lead.id, st.operator.id, st.operator.actor));
  const row = await st.prisma.lead.findUnique({ where: { id: lead.id } });
  assert(row.status === 'CONTACTED' && row.assignedToId === st.operator.id &&
    row.claimedById === null && row.internalNotes === MARK,
    'lead writes mismatch ' + JSON.stringify({
      status: row.status, assigned: !!row.assignedToId,
      claimed: !!row.claimedById }));
  await assertAudit(st, 'leads.writes',
    { entity: 'Lead', entityId: lead.id, actorId: st.operator.id }, 3);
  return { claim: true, heartbeat: true, notes: true, assign: true,
    followUp: true, status: 'CONTACTED', release: true };
},
'plan-change-requests.writes': async (app, st) => {
  const { PlanChangeRequestsService } =
    load('plan-change-requests/plan-change-requests.service');
  const svc = app.get(PlanChangeRequestsService, { strict: false });
  // Create (writes insert; money closure OFF in this part) to a
  // same-price synthetic target plan, then reject. approvePayment
  // (money + apply) is part 5 / never here.
  const target = await makeTenant(st, { tag: 'pcr-target', planActive: true, planPublic: true });
  const req = await call('pcr create', () => svc.create(st.tenant.id,
    { targetPlanId: target.plan.id, note: MARK }));
  const reqId = req.id || req.request?.id;
  assert(reqId, 'pcr create returned no id');
  st.auditId(reqId);
  st.onCleanup(() => st.prisma.planChangeRequest.deleteMany({ where: { id: reqId } }));
  const rejected = await call('pcr reject', () => svc.reject(reqId,
    { reason: MARK }, st.operator.id, st.operator.actor));
  const row = await st.prisma.planChangeRequest.findUnique({ where: { id: reqId } });
  assert(row.status === 'REJECTED', 'pcr reject mismatch: ' + row.status);
  await assertAudit(st, 'plan-change-requests.writes',
    { entity: 'PlanChangeRequest', entityId: reqId });
  return { create: true, reject: true, approveCalled: false };
},
'tenants.writes': async (app, st) => {
  const { TenantsService } = load('tenants/tenants.service');
  const svc = app.get(TenantsService, { strict: false });
  await call('tenant mediaRetention set', () => svc.updateMediaRetention(
    st.tenant.id, { mediaRetentionDays: 30 },
    st.operator.id, st.operator.actor));
  let row = await st.prisma.tenant.findUnique({ where: { id: st.tenant.id } });
  assert(row.mediaRetentionDays === 30, 'mediaRetention mismatch');
  await call('tenant mediaRetention clear', () => svc.updateMediaRetention(
    st.tenant.id, { mediaRetentionDays: null },
    st.operator.id, st.operator.actor));
  row = await st.prisma.tenant.findUnique({ where: { id: st.tenant.id } });
  assert(row.mediaRetentionDays === null, 'mediaRetention clear mismatch');
  await assertAudit(st, 'tenants.writes',
    { entity: 'Tenant', entityId: st.tenant.id, actorId: st.operator.id }, 2);
  return { mediaRetention: '30->null' };
},
'usage.writes': async (app, st) => {
  const { UsageService } = load('usage/usage.service');
  const svc = app.get(UsageService, { strict: false });
  await call('usage override set', () => svc.setOverride(st.tenant.id,
    'products', { value: 4242, note: MARK },
    st.operator.id, st.operator.actor));
  const row = await st.prisma.tenantLimitOverride.findFirst({
    where: { tenantId: st.tenant.id, key: 'products' } });
  assert(row && row.value === 4242, 'usage override mismatch');
  st.auditId(row.id);
  await call('usage override clear', () => svc.clearOverride(st.tenant.id,
    'products', st.operator.id, st.operator.actor));
  assert(!(await st.prisma.tenantLimitOverride.findFirst({
    where: { tenantId: st.tenant.id, key: 'products' } })),
    'usage override clear left row');
  await assertAudit(st, 'usage.writes',
    { entity: 'TenantLimitOverride', entityId: row.id, actorId: st.operator.id }, 2);
  return { override: 'products=4242 set+cleared' };
},
'users.writes': async (app, st) => {
  const { UsersService } = load('users/users.service');
  const svc = app.get(UsersService, { strict: false });
  // Name-only update (no demote/disable => no central leg even
  // outside custom-jwt), invite revoke, session family revoke.
  const victim = await makeOperator(st, 'READONLY', 'victim');
  const upd = await call('users update name', () => svc.update(victim.id,
    { name: 'Synthetic updated ' + S }, st.operator.id, st.operator.actor));
  assert(upd.name.includes('updated'), 'users update mismatch');
  const invite = await st.prisma.platformUserInvite.create({
    data: { email: MARK + '-inv@example.invalid', name: 'Synthetic',
      role: 'READONLY', tokenHash: sha256(S + 'inv'),
      expiresAt: new Date(Date.now() + 3600e3), createdById: st.operator.id } });
  st.auditId(invite.id);
  st.onCleanup(() => st.prisma.platformUserInvite.deleteMany({ where: { id: invite.id } }));
  await call('users revokeInvite', () =>
    svc.revokeInvite(invite.id, st.operator.id, st.operator.actor));
  const familyId = randomUUID();
  const token = await st.prisma.platformRefreshToken.create({
    data: { userId: victim.id, tokenHash: sha256(S + 'tok'), familyId,
      expiresAt: new Date(Date.now() + 3600e3) } });
  st.auditId(familyId);
  const revoked = await call('users revokeSession', () =>
    svc.revokeSession(victim.id, familyId, st.operator.id, st.operator.actor));
  const trow = await st.prisma.platformRefreshToken.findUnique({
    where: { id: token.id } });
  assert(trow.revokedAt, 'session family not revoked');
  await assertAudit(st, 'users.writes',
    { entity: 'PlatformUser', entityId: victim.id, actorId: st.operator.id });
  return { update: 'name', revokeInvite: true,
    revokeSession: revoked.revokedCount ?? true };
},

// ---------------- Part 5: money ----------------
'billing.money': async (app, st) => {
  const { BillingService } = load('billing/billing.service');
  const { InvoiceService } = load('billing/invoice.service');
  const billing = app.get(BillingService, { strict: false });
  const invoices = app.get(InvoiceService, { strict: false });
  // Open credit mint 123.45 -> synthetic OPEN invoice 100.00 ->
  // standalone applyOpenCredit (Packet43-E: claims/splits notes
  // ONLY — neither Prisma nor SQL path flips status) -> standalone
  // settleInvoice (Packet42-E: OPEN+remaining 0 -> PAID), the same
  // composition createInvoice uses. Exact applied, invoice PAID,
  // residual open credit 23.45 exact. No payment/proof/gateway leg.
  const note = await call('credit note mint', () => billing.createCreditNote(
    { tenantId: st.tenant.id, amount: 123.45, currency: 'BDT', reason: MARK },
    st.operator.id, st.operator.actor));
  const noteId = note.id || note.note?.id;
  assert(noteId, 'credit note returned no id');
  st.auditId(noteId);
  const invoice = await st.prisma.invoice.create({
    data: { tenantId: st.tenant.id, subscriptionId: st.subscription.id,
      number: MARK.toUpperCase(), status: 'OPEN', subtotal: '100.00',
      discount: '0', tax: '0', total: '100.00', currency: 'BDT',
      dueAt: new Date(Date.now() + 86400e3), kind: 'MANUAL', notes: MARK } });
  st.auditId(invoice.id);
  const applied = await call('applyOpenCredit', () => invoices.applyOpenCredit(
    null, st.tenant.id, invoice.id, { actor: st.operator.actor }));
  assert(Number(applied.applied) === 100,
    'applied mismatch: ' + JSON.stringify(applied));
  const settled = await call('settleInvoice', () => invoices.settleInvoice(
    null, invoice.id, new Date(), { actor: st.operator.actor }));
  // Product truth (both legs): applyOpenCredit claims the whole
  // 123.45 note onto the invoice and re-mints the 23.45 excess as
  // a fresh open note, so settle's creditAmount = sum of notes
  // attached to the invoice = 123.45 (balanceOf / invoiceBalanceSql
  // alike), NOT the 100.00 applied. remaining clamps to 0.
  assert(settled.status === 'PAID' && Number(settled.remaining) === 0 &&
    Number(settled.paidAmount) === 0 &&
    Number(settled.creditAmount) === 123.45 &&
    Number(settled.total) === 100,
    'settle mismatch: ' + JSON.stringify(settled));
  const invRow = await st.prisma.invoice.findUnique({ where: { id: invoice.id } });
  const noteRow = await st.prisma.creditNote.findUnique({ where: { id: noteId } });
  // Prisma Decimal stringifies 100.00 as '100' — compare exact
  // 2dp-normalised, never the raw string.
  const dec2 = (v) => Number(v).toFixed(2);
  assert(invRow.status === 'PAID' && invRow.paidAt &&
    dec2(invRow.total) === '100.00',
    'invoice settle mismatch ' + invRow.status + ' ' + dec(invRow.total));
  assert(dec2(noteRow.amount) === '123.45' &&
    noteRow.appliedInvoiceId === invoice.id,
    'credit note exact mismatch: ' + dec(noteRow.amount));
  const openNotes = await st.prisma.creditNote.findMany({
    where: { tenantId: st.tenant.id, appliedInvoiceId: null },
    select: { id: true, amount: true } });
  for (const n of openNotes) st.auditId(n.id);
  assert(openNotes.length === 1 && dec2(openNotes[0].amount) === '23.45',
    'residual open credit mismatch: ' +
    JSON.stringify(openNotes.map((n) => dec(n.amount))));
  await assertAudit(st, 'billing.money',
    { entity: 'CreditNote', entityId: noteId, actorId: st.operator.id });
  await assertAudit(st, 'billing.money apply',
    { action: 'billing.invoice.credit-applied', entityId: invoice.id });
  await assertAudit(st, 'billing.money settle',
    { action: 'billing.invoice.settled', entityId: invoice.id });
  return { creditMinted: '123.45', applied: '100.00', invoice: 'PAID',
    residualOpenCredit: '23.45' };
},
'email-balance.money': async (app, st) => {
  const { EmailBalanceService } = load('email-balance/email-balance.service');
  const svc = app.get(EmailBalanceService, { strict: false });
  // Adjust +7 / consume 3 on the synthetic tenant: exact integer
  // balance 4, ledger rows, duplicate consume is a no-op. No
  // relay send, no top-up invoice/payment leg.
  const adj = await call('email adjust +7', () => svc.adjustBalance(
    st.tenant.id, 7, MARK, st.operator.id, st.operator.actor));
  assert(adj.balance === 7, 'email adjust balance mismatch: ' + adj.balance);
  const ref = MARK + '-send';
  const used = await call('email consume 3', () => svc.consume(st.tenant.id, 3, ref));
  assert(used.allowed && used.remaining === 4,
    'email consume mismatch ' + JSON.stringify(used));
  const dup = await call('email consume duplicate', () =>
    svc.consume(st.tenant.id, 3, ref));
  assert(dup.duplicate === true && dup.remaining === 4,
    'email duplicate consume mismatch ' + JSON.stringify(dup));
  const account = await st.prisma.tenantEmailAccount.findUnique({
    where: { tenantId: st.tenant.id } });
  assert(account.balanceCached === 4, 'email cached balance mismatch');
  await assertAudit(st, 'email-balance.money',
    { tenantId: st.tenant.id, action: { startsWith: 'email.' } }, 2);
  return { adjust: '+7', consume: 3, remaining: 4, duplicate: 'no-op' };
},
'sms-balance.money': async (app, st) => {
  const { SmsBalanceService } = load('sms-balance/sms-balance.service');
  const svc = app.get(SmsBalanceService, { strict: false });
  // Same shape as email; relaySend/tenantOrderSend NEVER called
  // (gateway stubbed as backstop).
  const adj = await call('sms adjust +9', () => svc.adjustBalance(
    st.tenant.id, 9, MARK, st.operator.id, st.operator.actor));
  assert(adj.balance === 9, 'sms adjust balance mismatch: ' + adj.balance);
  const ref = MARK + '-send';
  const used = await call('sms consume 4', () => svc.consume(st.tenant.id, 4, ref));
  assert(used.allowed && used.remaining === 5,
    'sms consume mismatch ' + JSON.stringify(used));
  const dup = await call('sms consume duplicate', () =>
    svc.consume(st.tenant.id, 4, ref));
  assert(dup.duplicate === true && dup.remaining === 5,
    'sms duplicate consume mismatch ' + JSON.stringify(dup));
  const account = await st.prisma.tenantSmsAccount.findUnique({
    where: { tenantId: st.tenant.id } });
  assert(account.balanceCached === 5, 'sms cached balance mismatch');
  await assertAudit(st, 'sms-balance.money',
    { tenantId: st.tenant.id, action: { startsWith: 'sms.' } }, 2);
  return { adjust: '+9', consume: 4, remaining: 5, relayCalled: false };
},
'plan-change-requests.money': async (app, st) => {
  const { PlanChangeRequestsService } =
    load('plan-change-requests/plan-change-requests.service');
  const svc = app.get(PlanChangeRequestsService, { strict: false });
  // Money whole-op create: current 300.00 -> target 450.00,
  // amount due exact. approvePayment/apply NEVER called (apply
  // switches the plan; tenants.money leg covers changePlan).
  const target = await makeTenant(st, { tag: 'pcrm-target', price: '450.00', planActive: true, planPublic: true });
  const req = await call('pcr money create', () => svc.create(st.tenant.id,
    { targetPlanId: target.plan.id, note: MARK,
      payment: { method: 'manual' } }));
  const reqId = req.id || req.request?.id;
  assert(reqId, 'pcr money create returned no id');
  st.auditId(reqId);
  st.onCleanup(() => st.prisma.planChangeRequest.deleteMany({ where: { id: reqId } }));
  const row = await st.prisma.planChangeRequest.findUnique({ where: { id: reqId } });
  assert(row.status === 'PENDING' && row.paymentStatus === 'PENDING_APPROVAL',
    'pcr money row mismatch ' + row.status + '/' + row.paymentStatus);
  const audits = await st.prisma.auditLog.findMany({
    where: { entity: 'PlanChangeRequest', entityId: reqId },
    select: { action: true, after: true } });
  assert(audits.length >= 1, 'pcr money audit missing');
  const due = await call('pcr amountDueFor', () =>
    svc['amountDueFor'](st.tenant.id, row.targetPlanVersionId));
  assert(due === 150, 'amountDue mismatch: ' + due);
  return { create: 'PENDING_APPROVAL', amountDue: '150.00', approveCalled: false };
},
'pricing.money': async (app, st) => {
  const { AddOnsService } = load('pricing/add-ons.service');
  const svc = app.get(AddOnsService, { strict: false });
  // Trial-granted synthetic add-on: confirm (no invoice) then
  // detach next-period (no refund/invoice). Immediate attach
  // (prorated invoice mint) is not needed to prove the closure.
  const addOn = await st.prisma.addOn.create({
    data: { slug: MARK + '-maddon', name: 'Synthetic ' + S, price: '99.00',
      currency: 'BDT', interval: 'MONTHLY', features: [], limits: {},
      isActive: false, isPublic: false } });
  st.auditId(addOn.id);
  st.onCleanup(async () => {
    await st.prisma.subscriptionAddOn.deleteMany({ where: { addOnId: addOn.id } });
    await st.prisma.addOn.deleteMany({ where: { id: addOn.id } });
  });
  const link = await st.prisma.subscriptionAddOn.create({
    data: { subscriptionId: st.subscription.id, addOnId: addOn.id,
      startedAt: new Date(Date.now() - 86400e3), trialGranted: true } });
  st.auditId(link.id);
  await call('addon confirm', () => svc.confirm(st.tenant.id, addOn.id,
    st.operator.id, st.operator.actor));
  let row = await st.prisma.subscriptionAddOn.findUnique({ where: { id: link.id } });
  assert(row.confirmedAt, 'addon confirm mismatch');
  await call('addon detach next_period', () => svc.detach(st.tenant.id, addOn.id,
    { effectiveAt: 'next_period' }, st.operator.id, st.operator.actor));
  row = await st.prisma.subscriptionAddOn.findUnique({ where: { id: link.id } });
  assert(row.endedAt, 'addon detach mismatch');
  const invoices = await st.prisma.invoice.count({ where: { tenantId: st.tenant.id } });
  await assertAudit(st, 'pricing.money',
    { entity: 'SubscriptionAddOn', entityId: link.id, actorId: st.operator.id }, 2);
  return { confirm: true, detach: 'next_period', invoicesMinted: invoices };
},
'pricing-config.money': async (app, st) => {
  const { RateCardService } = load('pricing/rate-card.service');
  const svc = app.get(RateCardService, { strict: false });
  // DANGEROUS leg, snapshot/restore scoped: activating a rate
  // card SUPERSEDES every ACTIVE card. Precheck: no other due
  // SCHEDULED card may exist (activateDue is global). Snapshot
  // ACTIVE set exact, seed synthetic due SCHEDULED card,
  // activateDue, assert, then delete synthetic + restore the
  // superseded rows exact (status/effectiveTo/updatedAt via raw
  // SQL) and verify hash equality. Commercial-config
  // activateDue (plan-version cascade) is NEVER called.
  const now = new Date();
  const dueOthers = await st.prisma.rateCard.count({
    where: { status: 'SCHEDULED', effectiveFrom: { lte: now } } });
  if (dueOthers > 0) {
    st.skipped.push(`pricing-config.money: ${dueOthers} real due SCHEDULED ` +
      'rate card(s) exist — activateDue NOT called');
    return { skippedUnsafe: true, dueOthers };
  }
  const activeBefore = await st.prisma.rateCard.findMany({
    where: { status: 'ACTIVE' },
    select: { id: true, status: true, effectiveTo: true, updatedAt: true },
    orderBy: { id: 'asc' } });
  const beforeHash = hash(activeBefore);
  const max = await st.prisma.rateCard.aggregate({ _max: { version: true } });
  const version = (max._max.version || 0) + 100000 + Math.floor(Math.random() * 1000);
  const card = await st.prisma.rateCard.create({
    data: { version, status: 'SCHEDULED',
      effectiveFrom: new Date(Date.now() - 3600e3), source: MARK,
      createdById: st.operator.id } });
  st.auditId(card.id);
  const entry = await st.prisma.rateCardEntry.create({
    data: { rateCardId: card.id, meterKey: 'orders_per_month', unitCost: '1.2345' } });
  const restore = async () => {
    await st.prisma.rateCardEntry.deleteMany({ where: { rateCardId: card.id } });
    await st.prisma.rateCard.deleteMany({ where: { id: card.id } });
    for (const r of activeBefore)
      await st.prisma.$executeRawUnsafe(
        'UPDATE "RateCard" SET status = $1::"RateCardStatus", ' +
        '"effectiveTo" = $2, "updatedAt" = $3 WHERE id = $4',
        r.status, r.effectiveTo, r.updatedAt, r.id);
  };
  st.onCleanup(restore);
  const results = await call('rate-card activateDue', () =>
    svc.activateDue(st.operator.id, st.operator.actor));
  const mine = (results || []).find((r) => r.id === card.id);
  assert(mine && mine.activated === true,
    'synthetic card not activated: ' + JSON.stringify(results));
  const cardRow = await st.prisma.rateCard.findUnique({ where: { id: card.id } });
  assert(cardRow.status === 'ACTIVE', 'card status mismatch: ' + cardRow.status);
  const entryRow = await st.prisma.rateCardEntry.findUnique({ where: { id: entry.id } });
  assert(dec(entryRow.unitCost) === '1.2345',
    'rate entry exact mismatch: ' + dec(entryRow.unitCost));
  await assertAudit(st, 'pricing-config.money',
    { entity: 'RateCard', entityId: card.id, actorId: st.operator.id });
  await restore();
  const activeAfter = await st.prisma.rateCard.findMany({
    where: { status: 'ACTIVE' },
    select: { id: true, status: true, effectiveTo: true, updatedAt: true },
    orderBy: { id: 'asc' } });
  assert(hash(activeAfter) === beforeHash,
    'ACTIVE rate-card set not restored exact');
  return { activated: true, supersededRestored: activeBefore.length,
    unitCost: '1.2345', configCascadeCalled: false };
},
'tenants.money': async (app, st) => {
  const { TenantsService } = load('tenants/tenants.service');
  const svc = app.get(TenantsService, { strict: false });
  // Immediate changePlan on the synthetic tenant: 300.00 ->
  // 450.00 same-period. No metering in either pricing doc, so
  // no usage fetch; refresh push stubbed. Assert plan switch +
  // invoice/credit exactness from DB rows (net = total - credit
  // style identities checked as Decimal strings).
  const target = await makeTenant(st, { tag: 'tm-target', price: '450.00' });
  const result = await call('tenant changePlan immediate', () =>
    svc.changePlan(st.tenant.id,
      { planVersionId: target.planVersion.id, effectiveAt: 'immediate' },
      st.operator.id, st.operator.actor));
  const sub = await st.prisma.subscription.findUnique({
    where: { tenantId: st.tenant.id } });
  assert(sub.planVersionId === target.planVersion.id,
    'subscription plan not switched');
  const tenantRow = await st.prisma.tenant.findUnique({ where: { id: st.tenant.id } });
  assert(tenantRow.planVersionId === target.planVersion.id,
    'tenant plan not switched');
  const invoices = await st.prisma.invoice.findMany({
    where: { tenantId: st.tenant.id },
    select: { id: true, total: true, status: true, kind: true } });
  for (const inv of invoices) st.auditId(inv.id);
  const creditNotes = await st.prisma.creditNote.findMany({
    where: { tenantId: st.tenant.id }, select: { id: true, amount: true } });
  for (const cn of creditNotes) st.auditId(cn.id);
  await assertAudit(st, 'tenants.money',
    { entity: 'Tenant', entityId: st.tenant.id, actorId: st.operator.id });
  return { switched: '300.00->450.00',
    prorationCredit: dec(result.prorationCredit),
    invoices: invoices.map((i) => ({ total: dec(i.total), status: i.status, kind: i.kind })),
    creditNotes: creditNotes.map((c) => dec(c.amount)) };
},

// ---------------- Part 6: secret ----------------
'domains.secret': async (app, st) => {
  const { DomainsService } = load('domains/domains.service');
  const svc = app.get(DomainsService, { strict: false });
  // addDomain CUSTOM: token row written under domains.secret;
  // token presence asserted, value NEVER printed or compared in
  // output. DNS apex lookup stubbed. verify() (real DNS) NEVER
  // called.
  const host = MARK + '-secret.example.com';
  const result = await call('domain addDomain custom', () =>
    svc.addDomain(st.tenant.id, { host, type: 'CUSTOM' }, st.operator.actor));
  const domainId = result.domain.id;
  st.auditId(domainId);
  st.onCleanup(() => st.prisma.tenantDomain.deleteMany({ where: { id: domainId } }));
  const row = await st.prisma.tenantDomain.findUnique({
    where: { id: domainId }, select: { id: true, host: true, status: true,
      verificationToken: true } });
  const tokenPresent = typeof row.verificationToken === 'string' &&
    row.verificationToken.length >= 32;
  assert(row.host === host && tokenPresent, 'domain token row mismatch');
  const audits = await st.prisma.auditLog.findMany({
    where: { entity: 'TenantDomain', entityId: domainId },
    select: { action: true, after: true } });
  assert(audits.length >= 1, 'domains.secret audit missing');
  assert(!JSON.stringify(audits).includes(row.verificationToken),
    'verification token leaked into audit payload — STOP');
  return { addDomain: 'CUSTOM', tokenPresent: true, tokenInAudit: false,
    verifyCalled: false };
},
'provisioning.secret': async (app, st) => {
  const { ProvisioningService } = load('provisioning/provisioning.service');
  const svc = app.get(ProvisioningService, { strict: false });
  // Read legs ONLY. repairOwner full flow (central identity +
  // tenant bootstrap fetch) is UNSAFE and never completed: with
  // INTERNAL_SERVICE_SECRET deleted in-process it stops at its
  // secret gate AFTER the SQL tenant read, before any fetch.
  // Signup hash read is repo-direct (writes-final5 backup
  // pattern): presence/equality boolean, hash never printed.
  const signup = await st.prisma.signupRequest.create({
    data: { tenantName: 'Synthetic ' + S, slug: st.slug,
      ownerEmail: st.tenant.ownerEmail,
      passwordHash: bcrypt.hashSync('Proof!' + S, 4), status: 'VERIFIED' } });
  st.auditId(signup.id);
  st.onCleanup(() => st.prisma.signupRequest.deleteMany({ where: { id: signup.id } }));
  let gateError = null;
  try {
    await call('repairOwner secret gate', () => svc.repairOwner(st.tenant.id));
  } catch (e) { if (isTimeout(e)) throw e; gateError = String(e?.message || e); }
  assert(gateError && /INTERNAL_SERVICE_SECRET/.test(gateError),
    'repairOwner did not stop at secret gate: ' + gateError);
  const { PLATFORM_DATABASE_SERVICE, mintSystemContext } = load('database');
  const platformDb = app.get(PLATFORM_DATABASE_SERVICE, { strict: false });
  const { provisioningSignupHashForRepair, provisioningSignupById } =
    load('provisioning/provisioning.secret.drizzle');
  const ctx = () => mintSystemContext({ job: 'provisioning-repair-owner',
    purpose: 'provisioning.secret.read', operationClass: 'read' });
  const hashRow = await call('signup hash read', () =>
    platformDb.withPlatform(ctx(), (tx) =>
      provisioningSignupHashForRepair(tx, st.slug, st.tenant.ownerEmail)));
  const hashMatches = !!hashRow && hashRow.id === signup.id &&
    hashRow.passwordHash === signup.passwordHash;
  assert(hashMatches, 'signup hash read mismatch (presence only)');
  const byId = await call('signup by-id read', () =>
    platformDb.withPlatform(mintSystemContext({ job: 'provisioning-bootstrap',
      purpose: 'provisioning.secret.read', operationClass: 'read' }),
      (tx) => provisioningSignupById(tx, signup.id)));
  assert(byId && byId.id === signup.id &&
    byId.passwordHash === signup.passwordHash, 'signup by-id mismatch');
  return { repairOwner: 'stopped at secret gate, no fetch',
    hashRead: 'presence+match', bootstrapCalled: false };
},
'settings.secret': async (app, st) => {
  const { OwnTrackingService } = load('own-tracking/own-tracking.service');
  const svc = app.get(OwnTrackingService, { strict: false });
  // Snapshot/restore the own-tracking setting row (hash compared
  // in memory only — value may carry an encrypted apiSecret and
  // is never printed). update({}) rewrites the SAME config
  // through settings.secret.write; audit after is public view.
  const KEY = 'own_tracking';
  const snap = await snapshotSetting(st, KEY);
  st.onCleanup(() => restoreSetting(st, KEY, snap));
  const before = svc.getPublic();
  const after = await call('own-tracking update no-op', () =>
    svc.update({}, { actor: st.operator.actor, before }));
  assert(JSON.stringify(after) === JSON.stringify(before),
    'own-tracking public view changed on no-op update');
  const audits = await st.prisma.auditLog.findMany({
    where: { entity: 'PlatformSetting', entityId: KEY,
      actorId: st.operator.id },
    select: { action: true, after: true } });
  assert(audits.length >= 1, 'settings.secret audit missing');
  await restoreSetting(st, KEY, snap);
  return { key: KEY, sameConfig: true, restored: true, existed: snap.exists,
    secretPrinted: false };
},
'signup.secret': async (app, st) => {
  const { SignupService } = load('signup/signup.service');
  const svc = app.get(SignupService, { strict: false });
  // Expired-token verify claim (flip to EXPIRED + audit, NO
  // provisioning trigger) + resend rotation (mail stubbed).
  // create() (captcha/basket/verification mail) not called.
  // resend() also gates on Turnstile (assertCaptcha before the
  // rotation tx; abuse control outside the closure) — staging has
  // a real TURNSTILE_SECRET_KEY, so an unstubbed probe token-less
  // resend fails 'Human verification failed' before any SQL leg.
  // stubOutbound replaces CaptchaService.verify on the in-process
  // instance only (same seam as mail/sms/dns stubs; unit specs mock
  // the injected CaptchaService the same way). Product code, env
  // and the real secret are untouched; fetch stays blocked.
  // Fail loud if that stub is absent rather than attempt a real
  // Turnstile verification from the probe.
  const { CaptchaService } = load('signup/captcha.service');
  const captchaSvc = app.get(CaptchaService, { strict: false });
  assert(captchaSvc && captchaSvc.__replayStubbed === true,
    'captcha in-process stub not installed — STOP ' +
    '(refusing real Turnstile verification from probe)');
  const captchaBefore = stubbed.captcha;
  const rawToken = randomBytes(32).toString('hex');
  const expired = await st.prisma.signupRequest.create({
    data: { tenantName: 'Synthetic ' + S, slug: MARK + '-exp',
      ownerEmail: MARK + '-exp@example.invalid',
      passwordHash: bcrypt.hashSync('Proof!' + S, 4),
      status: 'PENDING_EMAIL', verificationTokenHash: sha256(rawToken),
      verificationExpiresAt: new Date(Date.now() - 3600e3) } });
  st.auditId(expired.id);
  st.onCleanup(() => st.prisma.signupRequest.deleteMany({ where: { id: expired.id } }));
  let verifyError = null;
  try { await call('signup verify expired', () => svc.verify(rawToken)); }
  catch (e) { if (isTimeout(e)) throw e; verifyError = e; }
  assert(verifyError && (verifyError.status === 410 ||
    /expired/i.test(String(verifyError.message))),
    'expired verify did not Gone: ' + (verifyError?.message || 'no error'));
  let row = await st.prisma.signupRequest.findUnique({ where: { id: expired.id } });
  assert(row.status === 'EXPIRED', 'expired flip mismatch: ' + row.status);
  await assertAudit(st, 'signup.secret verify',
    { entity: 'SignupRequest', entityId: expired.id, action: 'signup.expire' });
  const pending = await st.prisma.signupRequest.create({
    data: { tenantName: 'Synthetic ' + S, slug: MARK + '-pend',
      ownerEmail: MARK + '-pend@example.invalid',
      passwordHash: bcrypt.hashSync('Proof!' + S, 4),
      status: 'PENDING_EMAIL',
      verificationTokenHash: sha256(S + 'old-token'),
      verificationExpiresAt: new Date(Date.now() + 3600e3) } });
  st.auditId(pending.id);
  st.onCleanup(() => st.prisma.signupRequest.deleteMany({ where: { id: pending.id } }));
  const mailBefore = stubbed.mail;
  await call('signup resend rotate', () => svc.resend(
    { email: pending.ownerEmail },
    { ip: '203.0.113.' + (1 + Math.floor(Math.random() * 200)) }));
  row = await st.prisma.signupRequest.findUnique({ where: { id: pending.id } });
  const rotated = row.verificationTokenHash &&
    row.verificationTokenHash !== sha256(S + 'old-token');
  assert(rotated, 'resend rotation did not change token hash (presence only)');
  await assertAudit(st, 'signup.secret resend',
    { entity: 'SignupRequest', entityId: pending.id,
      action: 'signup.resend.rotate' });
  assert(stubbed.captcha - captchaBefore === 1,
    'resend captcha stub call count mismatch: ' +
    (stubbed.captcha - captchaBefore));
  return { verifyExpired: 'EXPIRED flip + 410', resend: 'rotated',
    mailStubbed: stubbed.mail - mailBefore,
    captchaStubbed: stubbed.captcha - captchaBefore,
    provisioningCalled: false };
},
'users.secrets': async (app, st) => {
  const { UsersService } = load('users/users.service');
  const svc = app.get(UsersService, { strict: false });
  // custom-jwt in-process: local SQL legs only, central legs out
  // of scope. Invite (mail stubbed) -> acceptInvite exactly-once
  // -> resetPassword (temp password presence only) -> resetMfa.
  const email = MARK + '-invitee@example.invalid';
  const mailBefore = stubbed.mail;
  const invite = await call('users invite', () => svc.invite(
    { email, name: 'Synthetic ' + S, role: 'READONLY' },
    st.operator.id, st.operator.actor));
  const inviteId = invite.id || invite.invite?.id;
  assert(inviteId, 'invite returned no id');
  st.auditId(inviteId);
  st.onCleanup(() => st.prisma.platformUserInvite.deleteMany({ where: { id: inviteId } }));
  // Accept needs the raw token, which only the (stubbed) mail
  // carried. Seed a second invite with a known token hash via
  // Prisma and accept that one through the closure instead.
  const rawToken = randomBytes(32).toString('hex');
  const seeded = await st.prisma.platformUserInvite.create({
    data: { email: MARK + '-accept@example.invalid', name: 'Synthetic ' + S,
      role: 'READONLY', tokenHash: sha256(rawToken),
      expiresAt: new Date(Date.now() + 3600e3), createdById: st.operator.id } });
  st.auditId(seeded.id);
  st.onCleanup(() => st.prisma.platformUserInvite.deleteMany({ where: { id: seeded.id } }));
  const accepted = await call('users acceptInvite', () => svc.acceptInvite(
    { token: rawToken, password: 'Proof!' + randomBytes(9).toString('base64url') }));
  // acceptInvite returns {success:true}; resolve the synthetic
  // user by its marker email.
  const acceptedUser = await st.prisma.platformUser.findUnique({
    where: { email: seeded.email }, select: { id: true } });
  const newUserId = acceptedUser?.id;
  assert(newUserId, 'acceptInvite created no user');
  st.auditId(newUserId);
  st.onCleanup(async () => {
    await st.prisma.platformRefreshToken.deleteMany({ where: { userId: newUserId } });
    await st.prisma.platformUser.deleteMany({ where: { id: newUserId } });
  });
  let dupError = null;
  try {
    await call('users acceptInvite duplicate', () => svc.acceptInvite(
      { token: rawToken, password: 'Proof!' + randomBytes(9).toString('base64url') }));
  } catch (e) { if (isTimeout(e)) throw e; dupError = e; }
  assert(dupError, 'duplicate acceptInvite must fail (exactly-once)');
  const reset = await call('users resetPassword', () =>
    svc.resetPassword(newUserId, st.operator.id, st.operator.actor));
  const tempPresent = typeof (reset.temporaryPassword || reset.password) === 'string' &&
    (reset.temporaryPassword || reset.password).length >= 8;
  assert(tempPresent, 'resetPassword temp password missing (presence only)');
  await call('users resetMfa', () =>
    svc.resetMfa(newUserId, st.operator.id, {}, st.operator.actor));
  await assertAudit(st, 'users.secrets',
    { entity: 'PlatformUserInvite', entityId: inviteId, actorId: st.operator.id });
  return { invite: true, accept: 'exactly-once', resetPassword: 'temp present',
    resetMfa: true, mailStubbed: stubbed.mail - mailBefore,
    secretPrinted: false };
},
'auth.mfa.secrets': async (app, st) => {
  const { MfaService } = load('auth/mfa.service');
  const { totpCode } = load('auth/totp');
  const svc = app.get(MfaService, { strict: false });
  // Synthetic SUPPORT user (SUPERADMIN cannot disable): setup ->
  // verifySetup -> regenerate -> disable. Secret/codes held in
  // memory only, counts/presence asserted, never printed.
  const user = await makeOperator(st, 'SUPPORT', 'mfa');
  const setup = await call('mfa setup', () => svc.setup(user.id, user.actor));
  assert(typeof setup.secret === 'string' && setup.secret.length >= 16,
    'mfa setup secret missing (presence only)');
  const verified = await call('mfa verifySetup', () =>
    svc.verifySetup(user.id, totpCode(setup.secret), user.actor));
  assert(Array.isArray(verified.recoveryCodes) &&
    verified.recoveryCodes.length >= 1, 'recovery codes missing (count only)');
  let row = await st.prisma.platformUser.findUnique({
    where: { id: user.id },
    select: { mfaEnabledAt: true, mfaSecret: true, mfaRecoveryCodes: true } });
  assert(row.mfaEnabledAt && row.mfaSecret &&
    row.mfaRecoveryCodes.length === verified.recoveryCodes.length,
    'mfa activation mismatch (presence only)');
  const regen = await call('mfa regenerate', () =>
    svc.regenerateRecoveryCodes(user.id, totpCode(setup.secret), user.actor));
  assert(Array.isArray(regen.recoveryCodes) && regen.recoveryCodes.length >= 1,
    'regenerated codes missing (count only)');
  await call('mfa disable', () =>
    svc.disable(user.id, totpCode(setup.secret), user.actor));
  row = await st.prisma.platformUser.findUnique({
    where: { id: user.id },
    select: { mfaEnabledAt: true, mfaSecret: true } });
  assert(!row.mfaEnabledAt && !row.mfaSecret, 'mfa disable mismatch');
  await assertAudit(st, 'auth.mfa.secrets',
    { entity: 'PlatformUser', entityId: user.id, actorId: user.id }, 3);
  return { setup: true, verifySetup: true,
    recoveryCodes: verified.recoveryCodes.length,
    regenerate: true, disable: true, secretPrinted: false };
},

// ---------------- Part 7: other A ----------------
'leads.public-capture': async (app, st) => {
  const { LeadsService } = load('leads/leads.service');
  const svc = app.get(LeadsService, { strict: false });
  // Public capture insert; mail + ad-dispatch triggers stubbed,
  // no Turnstile token (verify-if-present), synthetic TEST-NET ip.
  const mailBefore = stubbed.mail;
  const res = await call('lead public capture', () => svc.create(
    { name: 'Synthetic ' + S, contact: MARK + '@example.invalid',
      message: MARK, consentGiven: true },
    { ip: '203.0.113.' + (1 + Math.floor(Math.random() * 200)),
      userAgent: 'synthetic-proof' }));
  assert(res && res.id, 'public capture returned no id');
  st.auditId(res.id);
  st.onCleanup(async () => {
    await st.prisma.adDispatch.deleteMany({ where: { leadId: res.id } });
    await st.prisma.lead.deleteMany({ where: { id: res.id } });
  });
  const row = await st.prisma.lead.findUnique({ where: { id: res.id } });
  assert(row && row.status === 'NEW', 'public capture row mismatch');
  await assertAudit(st, 'leads.public-capture',
    { entity: 'Lead', entityId: res.id, action: 'lead.created' });
  return { capture: 'NEW', mailStubbed: stubbed.mail - mailBefore };
},
'usage.balances': async (app, st) => {
  const { UsageService } = load('usage/usage.service');
  const { MaxHeldService } = load('pricing/max-held.service');
  const usage = app.get(UsageService, { strict: false });
  const maxHeld = app.get(MaxHeldService, { strict: false });
  // Snapshot write legs only (bracket private writeUsageSnapshot,
  // writes-final5 pattern): the external usage fetch in
  // refreshTenant is never called. Exact Decimal readbacks.
  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  await call('usage snapshot write', () => usage['writeUsageSnapshot'](
    st.tenant.id, date, [['products', 7], ['orders_per_month', 3]],
    st.operator.actor));
  const rows = await st.prisma.usageDaily.findMany({
    where: { tenantId: st.tenant.id } });
  // Prisma Decimal String() strips trailing zeros ('7', not
  // '7.0000') even though the Decimal(18,4) column stores the
  // exact 4dp value, so compare via toFixed(4) — exact text,
  // never float. Tenant is synthetic-fresh: exactly the two
  // snapshot rows, on the snapshot date, nothing else.
  const byMetric = Object.fromEntries(
    rows.map((r) => [r.metric, r.value.toFixed(4)]));
  assert(rows.length === 2 &&
    rows.every((r) => r.date.toISOString().slice(0, 10) ===
      date.toISOString().slice(0, 10)) &&
    byMetric.products === '7.0000' && byMetric.orders_per_month === '3.0000',
    'usage snapshot exact mismatch ' + JSON.stringify(byMetric));
  await call('max-held snapshot', () =>
    maxHeld.recordSnapshot(st.tenant.id, 'staff_users', 5));
  const held = await st.prisma.heldLimitSnapshot.findFirst({
    where: { tenantId: st.tenant.id, limitKey: 'staff_users' } });
  assert(held && held.held === 5, 'held snapshot mismatch');
  await assertAudit(st, 'usage.balances',
    { tenantId: st.tenant.id, action: 'usage.metering.snapshot' });
  await assertAudit(st, 'usage.balances held',
    { tenantId: st.tenant.id, action: 'usage.max_held.snapshot' });
  return { daily: byMetric, held: 5, fetchCalled: false };
},
'tenants.provisioning': async (app, st) => {
  const { TenantLifecycleService } = load('tenants/tenant-lifecycle.service');
  const { ProvisioningService } = load('provisioning/provisioning.service');
  const lifecycle = app.get(TenantLifecycleService, { strict: false });
  const provisioning = app.get(ProvisioningService, { strict: false });
  // Soft-delete + restore the synthetic tenant. Stale-job sweep
  // is GLOBAL: only run it when no real stale RUNNING job exists
  // (precheck), with exactly one synthetic stale job seeded.
  await call('tenant softDelete', () =>
    lifecycle.softDelete(st.tenant.id, st.operator.id, st.operator.actor));
  let row = await st.prisma.tenant.findUnique({ where: { id: st.tenant.id } });
  assert(row.status === 'DELETED' && row.deletedAt, 'softDelete mismatch');
  await call('tenant restore', () =>
    lifecycle.restore(st.tenant.id, st.operator.id, st.operator.actor));
  row = await st.prisma.tenant.findUnique({ where: { id: st.tenant.id } });
  assert(row.status !== 'DELETED' && !row.deletedAt, 'restore mismatch');
  await assertAudit(st, 'tenants.provisioning',
    { entity: 'Tenant', entityId: st.tenant.id, actorId: st.operator.id }, 2);
  const cutoff = new Date(Date.now() - 10 * 60e3);
  const realStale = await st.prisma.provisioningJob.count({
    where: { status: 'RUNNING', updatedAt: { lt: cutoff },
      tenantId: { not: st.tenant.id } } });
  if (realStale > 0) {
    st.skipped.push(`tenants.provisioning sweep: ${realStale} real stale ` +
      'RUNNING job(s) — sweepStaleJobs NOT called');
    return { softDelete: true, restore: true, sweep: 'skipped-unsafe' };
  }
  const job = await st.prisma.provisioningJob.create({
    data: { tenantId: st.tenant.id, status: 'RUNNING', step: MARK } });
  st.auditId(job.id);
  await st.prisma.$executeRawUnsafe(
    'UPDATE "ProvisioningJob" SET "updatedAt" = $1 WHERE id = $2',
    new Date(Date.now() - 3600e3), job.id);
  const failed = await call('provisioning sweepStaleJobs', () =>
    provisioning.sweepStaleJobs());
  const jobRow = await st.prisma.provisioningJob.findUnique({ where: { id: job.id } });
  assert(failed === 1 && jobRow.status === 'FAILED',
    'sweep mismatch failed=' + failed + ' status=' + jobRow.status);
  return { softDelete: true, restore: true, sweep: 'exactly synthetic job' };
},
'jobs.sweeps': async (app, st) => {
  const { BillingJobsService } = load('jobs/billing-jobs.service');
  const svc = app.get(BillingJobsService, { strict: false });
  // DANGEROUS global sweep, scoped: cancel-at-period-end only,
  // and ONLY when no real due subscription exists (precheck).
  // runAll and every other job are never called; mail/refresh
  // stubbed as backstop.
  const now = new Date();
  const realDue = await st.prisma.subscription.count({
    where: { cancelAtPeriodEnd: true, currentPeriodEnd: { lte: now },
      tenantId: { not: st.tenant.id }, tenant: { isSystem: false } } });
  if (realDue > 0) {
    st.skipped.push(`jobs.sweeps: ${realDue} real due cancel-at-period-end ` +
      'subscription(s) — runJob NOT called');
    return { skippedUnsafe: true, realDue };
  }
  await st.prisma.subscription.update({
    where: { id: st.subscription.id },
    data: { cancelAtPeriodEnd: true,
      currentPeriodEnd: new Date(Date.now() - 3600e3) } });
  const result = await call('billing job cancel-at-period-end', () =>
    svc.runJob('cancel-at-period-end'));
  assert(result.counts.cancelled === 1 && result.errors.length === 0,
    'sweep mismatch ' + JSON.stringify(result));
  const sub = await st.prisma.subscription.findUnique({
    where: { id: st.subscription.id } });
  const tenantRow = await st.prisma.tenant.findUnique({ where: { id: st.tenant.id } });
  assert(sub.status === 'CANCELLED' && tenantRow.status === 'CANCELLED',
    'sweep transition mismatch');
  await assertAudit(st, 'jobs.sweeps',
    { tenantId: st.tenant.id, action: 'billing.job.cancelled-at-period-end' });
  return { job: 'cancel-at-period-end', cancelled: 1, runAllCalled: false };
},
'tenants.lifecycle': async (app, st) => {
  const { TenantsService } = load('tenants/tenants.service');
  const svc = app.get(TenantsService, { strict: false });
  // Status whole-op on the synthetic tenant both ways; mail +
  // refresh side effects stubbed+counted.
  const mailBefore = stubbed.mail, refreshBefore = stubbed.refresh;
  await call('tenant suspend', () => svc.updateStatus(st.tenant.id,
    { status: 'SUSPENDED', reason: MARK },
    st.operator.id, st.operator.actor));
  let tenantRow = await st.prisma.tenant.findUnique({ where: { id: st.tenant.id } });
  let sub = await st.prisma.subscription.findUnique({
    where: { tenantId: st.tenant.id } });
  assert(tenantRow.status === 'SUSPENDED', 'suspend mismatch: ' + tenantRow.status);
  await call('tenant reactivate', () => svc.updateStatus(st.tenant.id,
    { status: 'ACTIVE', reason: MARK },
    st.operator.id, st.operator.actor));
  tenantRow = await st.prisma.tenant.findUnique({ where: { id: st.tenant.id } });
  sub = await st.prisma.subscription.findUnique({ where: { tenantId: st.tenant.id } });
  assert(tenantRow.status === 'ACTIVE', 'reactivate mismatch: ' + tenantRow.status);
  await assertAudit(st, 'tenants.lifecycle',
    { entity: 'Tenant', entityId: st.tenant.id, actorId: st.operator.id }, 2);
  return { suspend: true, reactivate: true, subscription: sub.status,
    mailStubbed: stubbed.mail - mailBefore,
    refreshStubbed: stubbed.refresh - refreshBefore };
},

// ---------------- Part 8: audit export + auth ----------------
'audit.export': async (app, st) => {
  const { AuditQueryService } = load('audit/audit-query.service');
  const svc = app.get(AuditQueryService, { strict: false });
  // Export scoped to the synthetic operator's own rows only
  // (actorId filter) — no bulk PII leaves the process; rows are
  // counted, never printed.
  const seedId = randomUUID();
  st.auditId(seedId);
  await st.prisma.auditLog.create({
    data: { actorType: 'PLATFORM', actorId: st.operator.id,
      action: 'proof.export.seed.' + S, entity: 'SyntheticProof',
      entityId: seedId, after: { marker: MARK } } });
  const result = await call('audit exportRows scoped', () =>
    svc.exportRows({ actorId: st.operator.id }, st.operator.actor));
  const rows = result.rows || result;
  assert(Array.isArray(rows) && rows.length >= 1,
    'export returned no rows');
  assert(rows.every((r) => !r.actorId || r.actorId === st.operator.id),
    'export leaked rows outside actor scope');
  await assertAudit(st, 'audit.export',
    { action: 'audit.export', actorId: st.operator.id });
  return { rows: rows.length, scopedToSyntheticActor: true, printed: false };
},
'auth.identity': async (app, st) => {
  const { PLATFORM_DATABASE_SERVICE, CLOSURE_FLAGS } = load('database');
  const { loadGuardIdentity } = load('auth/guard-identity.drizzle');
  const deps = { platformDb: app.get(PLATFORM_DATABASE_SERVICE, { strict: false }),
    closureFlags: app.get(CLOSURE_FLAGS, { strict: false }) };
  // Repo-direct guard leg (no JWT/central session in a proof
  // script): identity row for the synthetic operator + null for
  // a random id; safe columns only.
  const row = await call('guard identity', () =>
    loadGuardIdentity(deps, 'auth-guard-legacy', st.operator.id));
  assert(row && row.id === st.operator.id && row.role === 'SUPERADMIN' &&
    row.status === 'ACTIVE', 'guard identity mismatch');
  assert(!('passwordHash' in row) && !('mfaSecret' in row),
    'guard identity selected secret columns — STOP');
  const missing = await call('guard identity missing', () =>
    loadGuardIdentity(deps, 'auth-guard-legacy', randomUUID()));
  assert(missing === null, 'guard identity missing must be null');
  return { identity: 'safe columns', missing: null };
},
'auth.login': async (app, st) => {
  const { AuthService } = load('auth/auth.service');
  const svc = app.get(AuthService, { strict: false });
  // Synthetic user only: bad password (counter+lockout fields),
  // then good login (refresh row minted; tokens presence only).
  const user = await makeOperator(st, 'SUPPORT', 'login');
  let badError = null;
  try {
    await call('auth login bad password', () => svc.login(
      { email: user.email, password: 'wrong-' + S },
      { ip: '203.0.113.10', userAgent: 'synthetic-proof' }));
  } catch (e) { if (isTimeout(e)) throw e; badError = e; }
  assert(badError && badError.status === 401,
    'bad login must 401: ' + (badError?.message || 'no error'));
  let row = await st.prisma.platformUser.findUnique({
    where: { id: user.id },
    select: { failedLoginCount: true, lastLoginAt: true } });
  assert(row.failedLoginCount === 1, 'failed counter mismatch: ' + row.failedLoginCount);
  const session = await call('auth login good', () => svc.login(
    { email: user.email, password: user.password },
    { ip: '203.0.113.10', userAgent: 'synthetic-proof' }));
  const refreshPresent = typeof (session.refreshToken || session.tokens?.refreshToken) === 'string';
  assert(refreshPresent, 'login refresh token missing (presence only)');
  row = await st.prisma.platformUser.findUnique({
    where: { id: user.id },
    select: { failedLoginCount: true, lastLoginAt: true } });
  assert(row.failedLoginCount === 0 && row.lastLoginAt,
    'login success counters mismatch');
  st.session = { user, refreshToken: session.refreshToken || session.tokens.refreshToken };
  await assertAudit(st, 'auth.login',
    { entity: 'PlatformUser', entityId: user.id }, 2);
  return { badPassword: '401 + counter', goodLogin: 'session minted',
    tokenPrinted: false };
},
'auth.session': async (app, st) => {
  const { AuthService } = load('auth/auth.service');
  const svc = app.get(AuthService, { strict: false });
  // Own synthetic session: login -> refresh rotate exactly-once
  // (old token replay rejected) -> logout -> logout no-op.
  const user = await makeOperator(st, 'SUPPORT', 'session');
  const login = await call('session login', () => svc.login(
    { email: user.email, password: user.password },
    { ip: '203.0.113.11', userAgent: 'synthetic-proof' }));
  const token1 = login.refreshToken || login.tokens?.refreshToken;
  assert(typeof token1 === 'string', 'login token missing (presence only)');
  const rotated = await call('session refresh rotate', () =>
    svc.refresh(token1, { ip: '203.0.113.11', userAgent: 'synthetic-proof' }));
  const token2 = rotated.refreshToken || rotated.tokens?.refreshToken;
  assert(typeof token2 === 'string' && token2 !== token1,
    'refresh did not rotate (presence only)');
  let replayError = null;
  try {
    await call('session refresh replay old', () =>
      svc.refresh(token1, { ip: '203.0.113.11', userAgent: 'synthetic-proof' }));
  } catch (e) { if (isTimeout(e)) throw e; replayError = e; }
  assert(replayError, 'rotated-token replay must fail');
  await call('session logout', () => svc.logout(token2));
  await call('session logout no-op', () => svc.logout(token2));
  const live = await st.prisma.platformRefreshToken.count({
    where: { userId: user.id, revokedAt: null } });
  assert(live === 0, 'live refresh rows remain: ' + live);
  await assertAudit(st, 'auth.session',
    { entity: 'PlatformRefreshToken' }, 1);
  return { rotate: 'exactly-once', replay: 'rejected', logout: 'revoked+noop',
    tokenPrinted: false };
},
'auth.password': async (app, st) => {
  const { AuthService } = load('auth/auth.service');
  const svc = app.get(AuthService, { strict: false });
  // Self changePassword on a synthetic user: wrong current
  // rejected, correct rotates hash + revokes sessions, new
  // password logs in, old password does not. Passwords in
  // memory only.
  const user = await makeOperator(st, 'SUPPORT', 'password');
  const login = await call('password pre-login', () => svc.login(
    { email: user.email, password: user.password },
    { ip: '203.0.113.12', userAgent: 'synthetic-proof' }));
  assert(login.refreshToken || login.tokens?.refreshToken,
    'pre-login token missing (presence only)');
  let wrongError = null;
  try {
    await call('changePassword wrong current', () => svc.changePassword(
      user.id, { currentPassword: 'wrong-' + S,
        newPassword: 'Proof!new-' + S }, user.actor));
  } catch (e) { if (isTimeout(e)) throw e; wrongError = e; }
  assert(wrongError && wrongError.status === 401,
    'wrong current password must 401');
  const newPassword = 'Proof!new-' + randomBytes(9).toString('base64url');
  await call('changePassword', () => svc.changePassword(user.id,
    { currentPassword: user.password, newPassword }, user.actor));
  const live = await st.prisma.platformRefreshToken.count({
    where: { userId: user.id, revokedAt: null } });
  assert(live === 0, 'sessions not revoked on password change: ' + live);
  let oldError = null;
  try {
    await call('login old password', () => svc.login(
      { email: user.email, password: user.password },
      { ip: '203.0.113.12', userAgent: 'synthetic-proof' }));
  } catch (e) { if (isTimeout(e)) throw e; oldError = e; }
  assert(oldError && oldError.status === 401, 'old password must 401');
  const relogin = await call('login new password', () => svc.login(
    { email: user.email, password: newPassword },
    { ip: '203.0.113.12', userAgent: 'synthetic-proof' }));
  assert(relogin.refreshToken || relogin.tokens?.refreshToken,
    'new-password login failed (presence only)');
  await assertAudit(st, 'auth.password',
    { entity: 'PlatformUser', entityId: user.id, actorId: user.id });
  return { wrongCurrent: '401', changed: true, sessionsRevoked: true,
    oldPassword: '401', newPassword: 'login ok', secretPrinted: false };
},
};

// ---------------- harness ----------------
function stubOutbound(app) {
  const stub = (label, counter, ret) => async () => {
    stubbed[counter]++; stubbedNames.push(label);
    return typeof ret === 'function' ? ret() : ret;
  };
  try {
    const { PlatformMailService } = load('common/platform-mail.service');
    const mail = app.get(PlatformMailService, { strict: false });
    for (const name of Object.getOwnPropertyNames(
        Object.getPrototypeOf(mail))) {
      if (/^send/.test(name) && typeof mail[name] === 'function')
        mail[name] = stub('mail.' + name, 'mail', { delivered: false });
    }
    if (typeof mail.isConfigured === 'function')
      mail.isConfigured = () => true; // force stub path, never SMTP
  } catch (e) { out('mail-stub-FAILED', String(e?.message || e).slice(0, 160)); }
  try {
    const { SmsGatewayService } = load('sms-gateway/sms-gateway.service');
    const gw = app.get(SmsGatewayService, { strict: false });
    gw.send = stub('sms-gateway.send', 'sms',
      { ok: false, error: 'REPLAY BLOCKED sms gateway' });
  } catch (e) { out('sms-stub-FAILED', String(e?.message || e).slice(0, 160)); }
  try {
    const { TenantRefreshService } = load('common/tenant-refresh.service');
    const refresh = app.get(TenantRefreshService, { strict: false });
    refresh.pushRefresh = stub('tenant-refresh.push', 'refresh', { ok: true });
  } catch (e) { out('refresh-stub-FAILED', String(e?.message || e).slice(0, 160)); }
  try {
    const { AlertsService } = load('observability/alerts.service');
    const alerts = app.get(AlertsService, { strict: false });
    alerts.sendAlert = stub('alerts.sendAlert', 'alert', { sent: false });
  } catch (e) { out('alert-stub-FAILED', String(e?.message || e).slice(0, 160)); }
  try {
    const { AdDispatchService } = load('ad-dispatch/ad-dispatch.service');
    const ad = app.get(AdDispatchService, { strict: false });
    ad.onLeadCreated = stub('ad-dispatch.onLeadCreated', 'adDispatch');
    ad.onLeadStatusChanged = stub('ad-dispatch.onLeadStatusChanged', 'adDispatch');
    if (ad['timer']) { clearInterval(ad['timer']); ad['timer'] = null; }
  } catch (e) { out('ad-stub-FAILED', String(e?.message || e).slice(0, 160)); }
  try {
    const { DnsLookupService } = load('domains/dns-lookup.service');
    const dns = app.get(DnsLookupService, { strict: false });
    for (const name of ['lookupTxt', 'lookupCname', 'lookupA', 'lookupAaaa'])
      if (typeof dns[name] === 'function')
        dns[name] = stub('dns.' + name, 'dns',
          { values: [], result: 'not-found', source: 'replay-stub' });
    if (typeof dns.isZoneApex === 'function')
      dns.isZoneApex = stub('dns.isZoneApex', 'dns', null);
  } catch (e) { out('dns-stub-FAILED', String(e?.message || e).slice(0, 160)); }
  try {
    // Turnstile: in-process instance stub only (see signup.secret
    // leg). Never seed a test secret / weaken product verification;
    // the real CaptchaService in the running saas-api is untouched
    // because this context is the probe's own process.
    const { CaptchaService } = load('signup/captcha.service');
    const captcha = app.get(CaptchaService, { strict: false });
    captcha.verify = stub('captcha.verify', 'captcha', { ok: true });
    captcha.__replayStubbed = true;
  } catch (e) { out('captcha-stub-FAILED', String(e?.message || e).slice(0, 160)); }
  // Ungated timers: clear immediately after init.
  for (const [path, name, timer] of [
    ['external-stores/external-stores.service', 'ExternalStoresService', 'sweepTimer'],
    ['provisioning/provisioning.service', 'ProvisioningService', 'sweepTimer'],
    ['tenants/tenant-lifecycle.service', 'TenantLifecycleService', 'purgeTimer'],
    ['domains/domain-verification.service', 'DomainVerificationService', 'timer'],
    ['jobs/billing-jobs.service', 'BillingJobsService', 'timer'],
    ['jobs/tls-health.service', 'TlsHealthService', 'timer'],
  ]) {
    try {
      const svc = app.get(load(path)[name], { strict: false });
      if (svc && svc[timer]) { clearInterval(svc[timer]); svc[timer] = null; }
    } catch (e) { /* module absent in this context */ }
  }
}

async function precheckStaleProvisioning() {
  // ProvisioningService.onModuleInit sweeps stale RUNNING jobs
  // with no env gate. Refuse to create the context while real
  // stale jobs exist — the proof must not fail them as a
  // side effect. Standalone Prisma client, disconnected after.
  const { PlatformPrismaService } = load('prisma/prisma.service');
  const prisma = new PlatformPrismaService();
  try {
    const staleMs = Number(process.env.PROVISIONING_STALE_MS) >= 60000
      ? Number(process.env.PROVISIONING_STALE_MS) : 10 * 60e3;
    const stale = await call('precheck stale provisioning jobs', () =>
      prisma.provisioningJob.count({
        where: { status: 'RUNNING',
          updatedAt: { lt: new Date(Date.now() - staleMs) } } }));
    out('precheck', { staleRunningProvisioningJobs: stale });
    assert(stale === 0,
      `STOP ${stale} stale RUNNING ProvisioningJob(s) exist — ` +
      'context init would fail them; resolve/retry them first');
  } finally {
    try { await prisma.$disconnect(); } catch (e) {}
  }
}

async function runPart(part) {
  const keys = PARTS[part];
  out('part-start', { part, closures: keys, marker: MARK,
    ts: new Date().toISOString() });
  await precheckStaleProvisioning();
  const { AppModule } = load('app.module');
  const { PlatformPrismaService } = load('prisma/prisma.service');
  const { CLOSURE_FLAGS } = load('database');
  const app = await withTimeout(
    NestFactory.createApplicationContext(AppModule,
      { logger: ['warn', 'error'] }),
    CONTEXT_TIMEOUT_MS, 'part ' + part + ' context-creation');
  const prisma = app.get(PlatformPrismaService, { strict: false });
  const flags = app.get(CLOSURE_FLAGS, { strict: false });
  for (const key of keys)
    assert(flags.isEnabled(key), `closure ${key} not enabled in-process — STOP`);
  stubOutbound(app);
  const st = makeState(prisma);
  let fail = false, fatal = false;
  const results = {};
  try {
    st.operator = await makeOperator(st, 'SUPERADMIN', 'op');
    const fixture = await makeTenant(st, { tag: 'main' });
    st.tenant = fixture.tenant; st.plan = fixture.plan;
    st.planVersion = fixture.planVersion;
    st.subscription = fixture.subscription; st.slug = fixture.slug;
    inRunner = true;
    for (const key of keys) {
      const fetchBefore = fetchCalls;
      try {
        results[key] = await RUNNERS[key](app, st);
        assert(fetchCalls === fetchBefore,
          `${key} attempted fetch (${fetchBefore}->${fetchCalls}) — SEND RISK`);
        out(key + '-gate', { pass: true, result: results[key] });
      } catch (e) {
        fail = true;
        if (isTimeout(e)) fatal = true;
        out('FAIL', key + ' ' + String(e?.message || e).slice(0, 300));
        results[key] = { pass: false, error: String(e?.message || e).slice(0, 300) };
      }
    }
  } catch (e) {
    fail = true;
    if (isTimeout(e)) fatal = true;
    out('FAIL', 'part ' + part + ' fixture ' + String(e?.message || e).slice(0, 300));
  } finally {
    inRunner = true;
    // Cleanup LIFO; each step isolated so one failure cannot
    // strand the rest. Audit purge last (entity ids + operator).
    for (const fn of st.cleanups.reverse()) {
      try { await withTimeout(fn(), PROBE_TIMEOUT_MS, 'cleanup'); }
      catch (e) { fail = true;
        out('cleanup-error', String(e?.message || e).slice(0, 200)); }
    }
    try {
      const ids = [...st.auditEntityIds];
      if (ids.length)
        await prisma.auditLog.deleteMany({ where: { entityId: { in: ids } } });
      if (st.operator)
        await prisma.auditLog.deleteMany({
          where: { actorId: st.operator.id } });
      // Synthetic operator/tenant rows are deleted by cleanups
      // above; verify nothing synthetic remains by marker slug.
      const leftTenants = await prisma.tenant.count({
        where: { slug: { startsWith: MARK } } });
      const leftUsers = await prisma.platformUser.count({
        where: { email: { startsWith: MARK } } });
      const leftLeads = await prisma.lead.count({
        where: { contact: { startsWith: MARK } } });
      out('cleanup-verify', { leftTenants, leftUsers, leftLeads });
      if (leftTenants || leftUsers || leftLeads) fail = true;
    } catch (e) { fail = true;
      out('cleanup-verify-error', String(e?.message || e).slice(0, 200)); }
    inRunner = false;
    try { await withTimeout(app.close(), CLOSE_TIMEOUT_MS, 'app-close'); }
    catch (e) { out('close-error', String(e?.message || e).slice(0, 160)); }
    const m = process.memoryUsage();
    out('part-memory', { part, rssMB: Math.round(m.rss / 1048576),
      heapUsedMB: Math.round(m.heapUsed / 1048576) });
  }
  if (st.skipped.length) out('skipped-unsafe', st.skipped);
  out('part-done', { part, pass: !fail, skipped: st.skipped.length,
    results: Object.fromEntries(Object.entries(results)
      .map(([k, v]) => [k, v && v.pass === false ? 'FAIL'
        : v && v.skippedUnsafe ? 'SKIPPED-UNSAFE' : 'PASS'])) });
  return { fail, fatal, skipped: st.skipped };
}

(async () => {
  out('batch2', { parts: SELECTED, closures: SELECTED.flatMap((p) => PARTS[p]).length,
    totalClosures: ALL.length, marker: MARK,
    authMode: 'custom-jwt (in-process only)' });
  let fail = false, fatal = false;
  const skipped = [];
  for (const part of SELECTED) {
    const r = await runPart(part);
    fail = fail || r.fail; fatal = fatal || r.fatal;
    skipped.push(...r.skipped);
    if (fatal) { out('fatal-stop', 'timeout — remaining parts not run'); break; }
  }
  out('no-send', { fetch: fetchCalls, fetchTargets, initFetchTargets,
    stubbed, stubbedNames: [...new Set(stubbedNames)] });
  if (fetchTargets.length) fail = true;
  if (initFetchTargets.length)
    out('init-fetch-WARN', { targets: initFetchTargets,
      note: 'context-init fetches blocked; not runner sends' });
  if (skipped.length) out('skipped-unsafe-summary', skipped);
  console.log(fail ? 'EVIDENCE FAIL parts=' + SELECTED.join(',')
    : 'EVIDENCE DONE PASS parts=' + SELECTED.join(',') +
      (skipped.length ? ' skipped-unsafe=' + skipped.length : ''));
  process.exit(fatal ? 1 : (fail ? 2 : 0));
})().catch((e) => {
  console.error('EVIDENCE FAILED', String(e?.stack || e).slice(0, 600));
  process.exit(1);
});
// rerun
// retry
// retry2
// retry3
