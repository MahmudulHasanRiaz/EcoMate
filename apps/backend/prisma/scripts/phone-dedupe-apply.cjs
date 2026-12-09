/**
 * Phone dedupe + central backfill — the runnable execution script.
 *
 * Why this exists (2026-12-09 audit of scripts 05/05b/05c in
 * apps/auth-service/scripts): those scripts cannot run the real staging
 * apply safely, or at all, from a service console:
 *  - They set no `app.tenant_id`. The tenant DB is ONE shared DB with
 *    FORCE RLS: with the app role (`ecomate_app`, what tenant-api runs
 *    as) they read ZERO profiles and 05 `--apply` would report a clean
 *    0; with the owner/superuser DSN they read EVERY tenant under one
 *    operator label, bypassing RLS. Neither is acceptable.
 *  - They are not in any runner image (auth-service runner carries only
 *    dist/; tenant-api carries apps/backend/prisma/), and their Prisma
 *    clients (platform + auth generated) do not exist in tenant-api.
 *  - tenant-api names the auth DSN AUTH_DATABASE_URL, not AUTH_DB_URL.
 *
 * This script is self-contained (`pg` only, present in tenant-api) and
 * lives under apps/backend/prisma/scripts/ so the tenant-api image
 * carries it at /app/prisma/scripts/phone-dedupe-apply.cjs.
 *
 * Safety contract:
 *  - Tenant profiles are read PER TENANT: one pool per tenant with
 *    options `-c app.tenant_id=<uuid>` (same mechanism as
 *    TenantPrismaManager), inside a READ ONLY transaction, as
 *    `ecomate_app` only. An owner/superuser/BYPASSRLS tenant DSN is
 *    refused before any query. Every returned row's tenant_id is
 *    asserted equal to the scope (RLS proof); a mismatch aborts.
 *  - The tenant DB is NEVER written. (The tenant_id_guard trigger
 *    overwrites tenant_id on any INSERT/UPDATE and raises without
 *    context — a cross-tenant UPDATE would silently reassign rows.)
 *  - Writes go ONLY to the central auth DB `user` table, only the
 *    phoneNumber / phoneNumberVerified columns, in ONE transaction:
 *    fill NULLs for conflict winners, and canonicalize a same-number
 *    non-canonical value (`017…` -> `+88017…`, verified flag untouched,
 *    because phone-OTP lookup is exact-string). Existing different
 *    numbers are never overwritten. Any planned write that does not
 *    affect exactly 1 row rolls the whole transaction back.
 *  - Conflict rules (Boss: do what's best, don't hang — no per-row
 *    approval): per normalized number the winner is the earliest
 *    createdAt ACTIVE profile (then earliest overall; tie: profile id).
 *    Losers for a different central user stay NULL and are reported
 *    `conflict_loser`. Same user + second different number: earliest
 *    active wins, the rest are `conflict_same_user`, left untouched.
 *    A number claimed only by a profile with no central user
 *    (`user_not_found` shadow claim) still goes to a real would-backfill
 *    user; the shadow is annotated in the report. Customers
 *    (CustomerProfile) are out of scope, as in script 05.
 *  - Dry-run (report) is the default and writes nothing to any DB.
 *    Every mode writes a PII-bearing JSON report + pre-apply snapshot
 *    of central phones + planned/applied manifest under --out
 *    (mode 0600). Treat that directory as sensitive; delete after
 *    sign-off. Console output is counts + masked phones only.
 *  - Rollback restores exactly the applied manifest rows, and only
 *    where the current value still equals what apply wrote (and, for
 *    backfills, phoneNumberVerified is still false) — a number the
 *    user has since OTP-verified is never clobbered.
 *
 * Usage (Portainer tenant-api console, cwd /app):
 *   node prisma/scripts/phone-dedupe-apply.cjs --out /tmp/phone-dedupe-run
 *   node prisma/scripts/phone-dedupe-apply.cjs --apply --out /tmp/phone-dedupe-run
 *   node prisma/scripts/phone-dedupe-apply.cjs --rollback /tmp/phone-dedupe-run/applied-manifest.json --out /tmp/phone-dedupe-run
 * Env (already in tenant-api): TENANT_DATABASE_URL (ecomate_app),
 * PLATFORM_DATABASE_URL, AUTH_DATABASE_URL (or AUTH_DB_URL).
 * NEVER point TENANT_DATABASE_URL at DATABASE_URL (owner DSN).
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** BD mobile -> +880 E.164, or null. Mirrors migration-common.ts. */
function normalizeBdPhoneNumber(raw) {
  if (raw == null) return null;
  const digits = String(raw).replace(/\D/g, '');
  if (/^008801[3-9]\d{8}$/.test(digits)) return `+${digits.slice(2)}`;
  if (/^8801[3-9]\d{8}$/.test(digits)) return `+${digits}`;
  if (/^01[3-9]\d{8}$/.test(digits)) return `+880${digits.slice(1)}`;
  return null;
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function maskPhone(p) {
  if (!p) return '-';
  return p.length > 7 ? `${p.slice(0, 6)}*****${p.slice(-2)}` : '*****';
}

/**
 * Pure planner. profiles: [{id, tenantId, tenantSlug, status, createdAt
 * (ISO string), email, phoneNumber, betterAuthUserId}]; centralUsers:
 * [{id, email, phoneNumber, phoneNumberVerified}].
 * Returns {decisions, writes, counts, countsByTenant, countsByStatus}.
 */
function planPhoneDedupe(profiles, centralUsers) {
  const centralById = new Map(centralUsers.map((u) => [u.id, u]));
  const centralByEmail = new Map();
  const ambiguousEmails = new Set();
  for (const u of centralUsers) {
    const key = normalizeEmail(u.email);
    if (centralByEmail.has(key)) ambiguousEmails.add(key);
    else centralByEmail.set(key, u);
  }
  const holderByPhone = new Map();
  for (const u of centralUsers) {
    if (!u.phoneNumber) continue;
    const key = normalizeBdPhoneNumber(u.phoneNumber) || u.phoneNumber;
    if (!holderByPhone.has(key)) holderByPhone.set(key, u.id);
  }

  const decisions = [];
  const candidates = [];
  const canonicalize = new Map(); // userId -> write
  const shadowClaims = new Map(); // phone -> profileId

  for (const profile of profiles) {
    const base = {
      profileId: profile.id,
      tenantId: profile.tenantId,
      tenantSlug: profile.tenantSlug || null,
      status: profile.status || null,
      profileCreatedAt: profile.createdAt,
      email: normalizeEmail(profile.email),
      rawPhone: profile.phoneNumber,
      normalizedPhone: null,
      centralUserId: null,
    };
    if (!profile.phoneNumber || String(profile.phoneNumber).trim() === '') {
      decisions.push({ ...base, decision: 'phone_missing' });
      continue;
    }
    const normalized = normalizeBdPhoneNumber(profile.phoneNumber);
    if (!normalized) {
      decisions.push({ ...base, decision: 'phone_invalid' });
      continue;
    }
    base.normalizedPhone = normalized;

    let central;
    if (profile.betterAuthUserId) {
      central = centralById.get(profile.betterAuthUserId);
    } else if (ambiguousEmails.has(base.email)) {
      decisions.push({ ...base, decision: 'ambiguous_email' });
      if (!shadowClaims.has(normalized)) shadowClaims.set(normalized, profile.id);
      continue;
    } else {
      central = centralByEmail.get(base.email);
    }
    if (!central) {
      decisions.push({ ...base, decision: 'user_not_found' });
      if (!shadowClaims.has(normalized)) shadowClaims.set(normalized, profile.id);
      continue;
    }
    base.centralUserId = central.id;

    const centralNormalized = central.phoneNumber
      ? normalizeBdPhoneNumber(central.phoneNumber) || central.phoneNumber
      : null;
    if (centralNormalized === normalized) {
      const needsCanonicalize = central.phoneNumber !== normalized;
      decisions.push({
        ...base,
        decision: needsCanonicalize ? 'already_same_noncanonical' : 'already_same',
      });
      if (needsCanonicalize && !canonicalize.has(central.id)) {
        canonicalize.set(central.id, {
          kind: 'canonicalize',
          centralUserId: central.id,
          from: central.phoneNumber,
          to: normalized,
          profileId: profile.id,
          tenantId: profile.tenantId,
        });
      }
      continue;
    }
    if (central.phoneNumber) {
      decisions.push({ ...base, decision: 'mismatch_central' });
      continue;
    }
    const holder = holderByPhone.get(normalized);
    if (holder && holder !== central.id) {
      decisions.push({ ...base, decision: 'conflict_central', holderCentralUserId: holder });
      continue;
    }
    candidates.push({ ...base, decision: 'candidate' });
  }

  // Winner selection: active first, then earliest createdAt, then id.
  const priority = (a, b) =>
    (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1) ||
    String(a.profileCreatedAt).localeCompare(String(b.profileCreatedAt)) ||
    a.profileId.localeCompare(b.profileId);
  candidates.sort(priority);

  const claimedPhone = new Map(); // phone -> candidate
  const claimedUser = new Map(); // centralUserId -> candidate
  const writes = [...canonicalize.values()];
  for (const c of candidates) {
    const phoneWinner = claimedPhone.get(c.normalizedPhone);
    if (phoneWinner) {
      c.decision =
        phoneWinner.centralUserId === c.centralUserId
          ? 'duplicate_same_user'
          : 'conflict_loser';
      c.winnerProfileId = phoneWinner.profileId;
      decisions.push(c);
      continue;
    }
    const userWinner = claimedUser.get(c.centralUserId);
    if (userWinner) {
      c.decision = 'conflict_same_user';
      c.winnerProfileId = userWinner.profileId;
      decisions.push(c);
      continue;
    }
    claimedPhone.set(c.normalizedPhone, c);
    claimedUser.set(c.centralUserId, c);
    c.decision = 'would_backfill';
    const shadow = shadowClaims.get(c.normalizedPhone);
    if (shadow && shadow !== c.profileId) c.shadowClaimedBy = shadow;
    decisions.push(c);
    writes.push({
      kind: 'backfill',
      centralUserId: c.centralUserId,
      from: null,
      to: c.normalizedPhone,
      profileId: c.profileId,
      tenantId: c.tenantId,
    });
  }

  const counts = {};
  const countsByTenant = {};
  const countsByStatus = {};
  for (const d of decisions) {
    counts[d.decision] = (counts[d.decision] || 0) + 1;
    const t = d.tenantSlug || d.tenantId;
    countsByTenant[t] = countsByTenant[t] || {};
    countsByTenant[t][d.decision] = (countsByTenant[t][d.decision] || 0) + 1;
    const s = d.status || 'unknown';
    countsByStatus[s] = (countsByStatus[s] || 0) + 1;
  }
  return { decisions, writes, counts, countsByTenant, countsByStatus };
}

function writeJson0600(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
}

function dsnUser(url) {
  try {
    return decodeURIComponent(new URL(url).username || '');
  } catch {
    return '';
  }
}

async function collect({ Pool }, env) {
  const tenantUrl = env.TENANT_DATABASE_URL;
  const platformUrl = env.PLATFORM_DATABASE_URL;
  const authUrl = env.AUTH_DATABASE_URL || env.AUTH_DB_URL;
  const missing = [];
  if (!tenantUrl) missing.push('TENANT_DATABASE_URL');
  if (!platformUrl) missing.push('PLATFORM_DATABASE_URL');
  if (!authUrl) missing.push('AUTH_DATABASE_URL (or AUTH_DB_URL)');
  if (missing.length) throw new Error(`Missing required env: ${missing.join(', ')}`);
  const tenantUser = dsnUser(tenantUrl);
  if (tenantUser !== 'ecomate_app') {
    throw new Error(
      `Refusing tenant DSN user "${tenantUser || '(none)'}": tenant profiles must be read as ecomate_app ` +
        'with per-tenant app.tenant_id (RLS). Never use the owner DATABASE_URL cross-tenant.',
    );
  }

  const platform = new Pool({ connectionString: platformUrl, max: 1 });
  const auth = new Pool({ connectionString: authUrl, max: 1 });
  try {
    const tenantsRes = await platform.query(
      'SELECT id, slug, status::text AS status FROM "Tenant" WHERE "deletedAt" IS NULL ORDER BY "createdAt", id',
    );
    const orgsRes = await auth.query('SELECT id, slug FROM organization ORDER BY slug');
    const centralRes = await auth.query(
      'SELECT id, email, "phoneNumber", "phoneNumberVerified" FROM "user" ORDER BY email',
    );

    const scopes = new Map(); // tenantId -> {slug, source, platformStatus}
    const excluded = [];
    for (const t of tenantsRes.rows) {
      if (t.status === 'DELETED' || t.status === 'CANCELLED') {
        excluded.push({ tenantId: t.id, slug: t.slug, status: t.status });
        continue;
      }
      scopes.set(t.id, { slug: t.slug, source: 'platform', platformStatus: t.status });
    }
    for (const o of orgsRes.rows) {
      if (!UUID_RE.test(o.id)) continue;
      if (!scopes.has(o.id) && !excluded.some((e) => e.tenantId === o.id)) {
        scopes.set(o.id, { slug: o.slug, source: 'auth-organization', platformStatus: null });
      }
    }
    if (scopes.size === 0) {
      throw new Error('Zero tenant scopes from platform Tenant + auth organization; aborting (nothing to dedupe, or wrong DSNs).');
    }

    const profiles = [];
    const perTenant = [];
    for (const [tenantId, scope] of scopes) {
      if (!UUID_RE.test(tenantId)) throw new Error(`Tenant id is not a UUID: ${tenantId}`);
      const pool = new Pool({
        connectionString: tenantUrl,
        max: 1,
        options: `-c app.tenant_id=${tenantId}`,
      });
      try {
        const client = await pool.connect();
        try {
          await client.query('BEGIN TRANSACTION READ ONLY');
          const role = await client.query(
            `SELECT current_user AS u,
                    current_setting('app.tenant_id', true) AS ctx,
                    (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass`,
          );
          const r = role.rows[0];
          if (r.u !== 'ecomate_app' || r.bypass) {
            throw new Error(`Tenant connection role ${r.u} bypasses RLS; aborting.`);
          }
          if (r.ctx !== tenantId) {
            throw new Error(`app.tenant_id context ${r.ctx} != scope ${tenantId}; aborting.`);
          }
          const res = await client.query(
            `SELECT id, tenant_id AS "tenantId", status::text AS status, email,
                    "phoneNumber", "betterAuthUserId", "createdAt"
               FROM "User" ORDER BY "createdAt", id`,
          );
          await client.query('COMMIT');
          for (const row of res.rows) {
            if (row.tenantId !== tenantId) {
              throw new Error(
                `RLS proof failed: profile ${row.id} tenant_id=${row.tenantId} inside scope ${tenantId}; aborting, nothing written.`,
              );
            }
            profiles.push({
              ...row,
              tenantSlug: scope.slug,
              createdAt: new Date(row.createdAt).toISOString(),
            });
          }
          perTenant.push({ tenantId, slug: scope.slug, source: scope.source, platformStatus: scope.platformStatus, profiles: res.rows.length });
        } catch (e) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw e;
        } finally {
          client.release();
        }
      } finally {
        await pool.end().catch(() => undefined);
      }
    }
    return {
      scopes: perTenant,
      excludedTenants: excluded,
      profiles,
      centralUsers: centralRes.rows,
    };
  } finally {
    await platform.end().catch(() => undefined);
    await auth.end().catch(() => undefined);
  }
}

function printSummary(label, plan, extra) {
  console.log(`[${label}] counts=${JSON.stringify(plan.counts)}`);
  console.log(`[${label}] byTenant=${JSON.stringify(plan.countsByTenant)}`);
  console.log(`[${label}] byStatus=${JSON.stringify(plan.countsByStatus)}`);
  console.log(
    `[${label}] plannedWrites backfill=${plan.writes.filter((w) => w.kind === 'backfill').length} ` +
      `canonicalize=${plan.writes.filter((w) => w.kind === 'canonicalize').length}`,
  );
  const conflicts = plan.decisions.filter((d) =>
    ['conflict_loser', 'conflict_central', 'conflict_same_user', 'mismatch_central'].includes(d.decision),
  );
  for (const d of conflicts) {
    console.log(
      `  CONFLICT ${d.decision} tenant=${d.tenantSlug || d.tenantId} profile=${d.profileId} phone=${maskPhone(d.normalizedPhone)} status=${d.status}`,
    );
  }
  if (extra) console.log(extra);
}

async function applyWrites({ Pool }, env, writes) {
  const authUrl = env.AUTH_DATABASE_URL || env.AUTH_DB_URL;
  const pool = new Pool({ connectionString: authUrl, max: 1 });
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const w of writes) {
        let res;
        if (w.kind === 'backfill') {
          res = await client.query(
            'UPDATE "user" SET "phoneNumber" = $2, "phoneNumberVerified" = false WHERE id = $1 AND "phoneNumber" IS NULL RETURNING id',
            [w.centralUserId, w.to],
          );
        } else {
          res = await client.query(
            'UPDATE "user" SET "phoneNumber" = $2 WHERE id = $1 AND "phoneNumber" = $3 RETURNING id',
            [w.centralUserId, w.to, w.from],
          );
        }
        if (res.rowCount !== 1) {
          throw new Error(
            `Planned ${w.kind} for central user ${w.centralUserId} affected ${res.rowCount} rows (concurrent change?); rolling back ALL writes.`,
          );
        }
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } finally {
    await pool.end().catch(() => undefined);
  }
}

async function rollbackWrites({ Pool }, env, manifest) {
  const authUrl = env.AUTH_DATABASE_URL || env.AUTH_DB_URL;
  if (!authUrl) throw new Error('Missing AUTH_DATABASE_URL (or AUTH_DB_URL)');
  const pool = new Pool({ connectionString: authUrl, max: 1 });
  const restored = [];
  const skipped = [];
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const w of manifest.writes) {
        let res;
        if (w.kind === 'backfill') {
          res = await client.query(
            'UPDATE "user" SET "phoneNumber" = NULL, "phoneNumberVerified" = false WHERE id = $1 AND "phoneNumber" = $2 AND "phoneNumberVerified" = false RETURNING id',
            [w.centralUserId, w.to],
          );
        } else {
          res = await client.query(
            'UPDATE "user" SET "phoneNumber" = $2 WHERE id = $1 AND "phoneNumber" = $3 RETURNING id',
            [w.centralUserId, w.from, w.to],
          );
        }
        (res.rowCount === 1 ? restored : skipped).push(w.centralUserId);
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } finally {
    await pool.end().catch(() => undefined);
  }
  return { restored, skipped };
}

async function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const allowEmpty = argv.includes('--allow-empty');
  const outIdx = argv.indexOf('--out');
  const outDir = outIdx >= 0 ? argv[outIdx + 1] : '/tmp/phone-dedupe-run';
  const rbIdx = argv.indexOf('--rollback');
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const pg = require('pg');
  const env = process.env;

  if (rbIdx >= 0) {
    const manifestPath = argv[rbIdx + 1];
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!Array.isArray(manifest.writes)) throw new Error(`${manifestPath}: no writes[] manifest`);
    const result = await rollbackWrites(pg, env, manifest);
    writeJson0600(path.join(outDir, 'rollback-result.json'), {
      runAt: new Date().toISOString(),
      manifestPath,
      ...result,
    });
    console.log(
      `[rollback] restored=${result.restored.length} skippedChangedSinceApply=${result.skipped.length}` +
        (result.skipped.length ? ` skippedUsers=${result.skipped.join(',')}` : ''),
    );
    return;
  }

  const before = await collect(pg, env);
  if (before.profiles.length === 0 && !allowEmpty) {
    throw new Error(
      'ZERO tenant profiles across all scopes — possible RLS silent-zero or wrong DSN; aborting. ' +
        'Pass --allow-empty only if staging genuinely has no staff profiles.',
    );
  }
  const plan = planPhoneDedupe(before.profiles, before.centralUsers);
  const stamp = new Date().toISOString();
  writeJson0600(path.join(outDir, 'snapshot-central-phones.before.json'), {
    runAt: stamp,
    centralUsers: before.centralUsers,
  });
  writeJson0600(path.join(outDir, 'phone-dedupe-report.json'), {
    runAt: stamp,
    mode: apply ? 'apply' : 'dry-run',
    scopes: before.scopes,
    excludedTenants: before.excludedTenants,
    totalProfiles: before.profiles.length,
    totalCentralUsers: before.centralUsers.length,
    counts: plan.counts,
    countsByTenant: plan.countsByTenant,
    countsByStatus: plan.countsByStatus,
    decisions: plan.decisions,
    plannedWrites: plan.writes,
  });
  console.log(
    `[phone-dedupe] mode=${apply ? 'APPLY' : 'dry-run'} tenants=${before.scopes.length} ` +
      `profiles=${before.profiles.length} centralUsers=${before.centralUsers.length} out=${outDir}`,
  );
  for (const s of before.scopes) {
    console.log(`  tenant ${s.slug} (${s.tenantId}) source=${s.source} profiles=${s.profiles}`);
  }
  printSummary('before', plan);

  if (!apply) {
    console.log('[phone-dedupe] dry-run only; nothing written to any DB. Re-run with --apply to write central phones.');
    return;
  }

  await applyWrites(pg, env, plan.writes);
  writeJson0600(path.join(outDir, 'applied-manifest.json'), {
    runAt: stamp,
    writes: plan.writes,
    countsBefore: plan.counts,
  });
  console.log(`[phone-dedupe] APPLIED writes=${plan.writes.length} manifest=${path.join(outDir, 'applied-manifest.json')}`);

  const after = await collect(pg, env);
  const afterPlan = planPhoneDedupe(after.profiles, after.centralUsers);
  writeJson0600(path.join(outDir, 'verify-after.json'), {
    runAt: new Date().toISOString(),
    counts: afterPlan.counts,
    countsByTenant: afterPlan.countsByTenant,
    plannedWrites: afterPlan.writes,
    decisions: afterPlan.decisions,
  });
  printSummary('after', afterPlan);
  if (afterPlan.writes.length !== 0) {
    throw new Error(
      `Post-apply verify: ${afterPlan.writes.length} writes still planned (expected 0; concurrent signups?). Inspect verify-after.json before re-applying.`,
    );
  }
  console.log('[phone-dedupe] verify OK: no further writes planned; conflicts above are the reported losers/mismatches left untouched by design.');
}

if (require.main === module) {
  main().catch((error) => {
    console.error('[phone-dedupe] FAILED:', error && error.message ? error.message : error);
    process.exit(1);
  });
}

module.exports = { normalizeBdPhoneNumber, normalizeEmail, planPhoneDedupe, maskPhone };
