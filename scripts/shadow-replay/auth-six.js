'use strict';
/* EcoMate auth six non-adapter closure flow proofs (shadow-replay).
 *
 * Closures (apps/auth-service/src/database/flags.ts), one part each:
 *   1 social-handoff        auth.social-handoff
 *   2 impersonation-handoff auth.impersonation-handoff
 *   3 login-lockout         auth.login-lockout
 *   4 direct-reads          auth.direct-reads
 *   5 internal-writes       auth.internal-writes
 *   6 org-limits            auth.org-limits
 * (auth.adapter is proven separately; it must be OFF here.)
 *
 * Run INSIDE the auth container only, one part per container env:
 *   node auth-six.js <part-name|1..6>     (or REPLAY_PART=<name|1..6>)
 * Apply the matching auth-six-<part>-on-env.txt to the auth service
 * first and restart it: flags are snapshotted once per process
 * (snapshotAuthDrizzleEnv), so a live env edit proves nothing.
 * NOTE: auth-service package.json is "type":"module" — this file is
 * written parseable as both CJS and ESM (dynamic import only), so it
 * runs as .js under /app and as a copied .cjs elsewhere.
 *
 * Method per part: synthetic-only fixtures (per-run suffix emails /
 * slugs / ids, generated password) created through the OFF/Prisma
 * paths, the target closure exercised through its real HTTP flow
 * (ON leg), and the result checked against direct-DB truth (pg,
 * AUTH_DB_URL) — i.e. what the Prisma path would read back. Legs
 * that cannot be exercised safely on synthetic data are reported
 * SKIPPED-UNSAFE with the reason, never forced.
 *
 * Safety rails:
 *  - Env-assert BEFORE any network/DB work: master ON and ONLY the
 *    target closure ON (companion key or AUTH_DRIZZLE_CLOSURES list;
 *    adapter + other five must be OFF by both mechanisms).
 *  - Secrets presence-only: INTERNAL_SERVICE_SECRET / AUTH_DB_URL
 *    are checked for presence, never printed. Generated passwords,
 *    session cookies, handoff codes/tokens are never printed
 *    (presence/shape only).
 *  - External fetch blocked: global fetch is replaced with a throw,
 *    and the only transport is http.request to 127.0.0.1:AUTH_PORT
 *    with an explicit Host header (BA allowed-hosts / origin checks
 *    still run server-side). Redirect Locations are parsed, never
 *    followed. (The auth service itself may still call platform-api
 *    internally — org-limit resolution, registry, impersonation
 *    consumed-callback; that is existing service behaviour, not
 *    this script, and touches only synthetic ids.)
 *  - Cleanup is a LIFO stack registered as each synthetic resource
 *    is created; it runs on success AND failure, deletes synthetic
 *    keys only, and verifies removal. A cleanup failure is a FAIL.
 *  - No sweeper legs: sweepSocial/ImpersonationHandoffs delete by
 *    age cutoff across ALL rows — never invoked from a proof.
 */
(async () => {
  const http = (await import('node:http')).default;
  const crypto = await import('node:crypto');
  const { createRequire } = await import('node:module');

  const PARTS = [
    'social-handoff',
    'impersonation-handoff',
    'login-lockout',
    'direct-reads',
    'internal-writes',
    'org-limits',
  ];
  const ALL_CLOSURES = ['adapter', ...PARTS];
  const envKey = (name) =>
    'AUTH_DRIZZLE_CLOSURE_AUTH_' + name.toUpperCase().replace(/-/g, '_');

  const rawPart = process.argv[2] || process.env.REPLAY_PART || '';
  const part = /^[1-6]$/.test(rawPart)
    ? PARTS[Number(rawPart) - 1]
    : PARTS.includes(rawPart)
      ? rawPart
      : null;
  if (!part) {
    console.error(
      'STOP usage: node auth-six.js <' + PARTS.join('|') + '|1..6>',
    );
    process.exit(2);
  }

  // ---- Env-assert: master + ONLY target closure ON -------------------
  const listed = (process.env.AUTH_DRIZZLE_CLOSURES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const isOn = (name) =>
    process.env.AUTH_DRIZZLE_DATABASE_ENABLED === 'true' &&
    (listed.includes('auth.' + name) ||
      process.env[envKey(name)] === 'true');
  const flagState = { master: process.env.AUTH_DRIZZLE_DATABASE_ENABLED || '' };
  for (const name of ALL_CLOSURES) flagState['auth.' + name] = isOn(name);
  console.log(
    'EVIDENCE auth-six part=' + part + ' flags=' + JSON.stringify(flagState),
  );
  const envErrors = [];
  if (process.env.AUTH_DRIZZLE_DATABASE_ENABLED !== 'true')
    envErrors.push('AUTH_DRIZZLE_DATABASE_ENABLED must be exactly "true"');
  if (!isOn(part)) envErrors.push('target closure auth.' + part + ' is not ON');
  for (const name of ALL_CLOSURES) {
    if (name !== part && isOn(name))
      envErrors.push('auth.' + name + ' must be OFF for this part');
  }
  for (const entry of listed) {
    if (entry !== 'auth.' + part)
      envErrors.push('AUTH_DRIZZLE_CLOSURES lists unexpected "' + entry + '"');
  }
  const PORT = Number(process.env.AUTH_PORT || 4200);
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535)
    envErrors.push('AUTH_PORT invalid');
  // Secrets: presence only, values never printed.
  const SECRET = process.env.INTERNAL_SERVICE_SECRET || '';
  const DB_URL = process.env.AUTH_DB_URL || '';
  console.log(
    'EVIDENCE auth-six secrets-present ' +
      JSON.stringify({
        INTERNAL_SERVICE_SECRET: SECRET.length > 0,
        AUTH_DB_URL: DB_URL.length > 0,
      }),
  );
  if (!SECRET) envErrors.push('INTERNAL_SERVICE_SECRET missing');
  if (!DB_URL) envErrors.push('AUTH_DB_URL missing (truth/cleanup leg)');
  if (envErrors.length) {
    for (const e of envErrors) console.error('STOP env-assert: ' + e);
    process.exit(2);
  }

  // ---- External fetch blocked ---------------------------------------
  globalThis.fetch = () => {
    throw new Error('external fetch blocked in auth-six proof');
  };

  // Host presented to BA (allowed-hosts/origin checks run server-side;
  // transport stays on 127.0.0.1). AUTH_SIX_HOST overrides for staging
  // host shapes; default is the staging central auth host.
  const HOST = process.env.AUTH_SIX_HOST || 'auth.staging.em.commercians.com';
  const CENTRAL_HOSTS = [
    'auth.em.commercians.com',
    'auth.staging.em.commercians.com',
  ];
  const CENTRAL_HOST = CENTRAL_HOSTS.includes(process.env.AUTH_SIX_CENTRAL_HOST)
    ? process.env.AUTH_SIX_CENTRAL_HOST
    : 'auth.staging.em.commercians.com';

  const S =
    Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  const password = () =>
    'Six-' + crypto.randomBytes(12).toString('hex') + '!aA1';
  const email = (tag) =>
    'auth-six-' + part + '-' + tag + '-' + S + '@staging.ecomate.local';
  const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');

  // ---- Result / leg bookkeeping --------------------------------------
  const results = [];
  const leg = async (name, fn) => {
    try {
      const detail = await fn();
      results.push({ name, status: 'PASS' });
      console.log(
        'EVIDENCE PASS ' + part + '/' + name + (detail ? ' ' + detail : ''),
      );
    } catch (e) {
      results.push({ name, status: 'FAIL' });
      console.log(
        'EVIDENCE FAIL ' + part + '/' + name + ' ' + String(e && e.message || e),
      );
    }
  };
  const skip = (name, reason) => {
    results.push({ name, status: 'SKIPPED-UNSAFE' });
    console.log('EVIDENCE SKIPPED-UNSAFE ' + part + '/' + name + ' ' + reason);
  };
  const assert = (cond, msg) => {
    if (!cond) throw new Error(msg);
  };

  // ---- Cleanup stack (LIFO) ------------------------------------------
  const cleanups = [];
  const onCleanup = (label, fn) => cleanups.push({ label, fn });
  let cleanupFailed = false;
  const runCleanups = async () => {
    while (cleanups.length) {
      const { label, fn } = cleanups.pop();
      try {
        await fn();
        console.log('EVIDENCE cleanup-ok ' + label);
      } catch (e) {
        cleanupFailed = true;
        console.log(
          'EVIDENCE cleanup-FAIL ' + label + ' ' + String(e && e.message || e),
        );
      }
    }
  };

  // ---- HTTP transport: 127.0.0.1 only, redirects never followed -------
  const request = (method, path, opts = {}) =>
    new Promise((resolve, reject) => {
      assert(path.startsWith('/'), 'path must be relative: ' + path);
      const body =
        opts.body === undefined ? null : JSON.stringify(opts.body);
      const headers = {
        host: opts.host || HOST,
        'user-agent': 'auth-six-proof/' + part,
        ...(body
          ? {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
            }
          : {}),
        ...(opts.headers || {}),
      };
      const req = http.request(
        { host: '127.0.0.1', port: PORT, method, path, headers },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try {
              json = JSON.parse(text);
            } catch {
              /* redirect/HTML bodies stay unparsed; never logged raw */
            }
            resolve({ status: res.statusCode, headers: res.headers, text, json });
          });
        },
      );
      req.setTimeout(15000, () =>
        req.destroy(new Error('TIMEOUT ' + method + ' ' + path.split('?')[0])),
      );
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  const internal = (method, path, body, extraHeaders) =>
    request(method, path, {
      body,
      headers: { 'x-platform-service-token': SECRET, ...(extraHeaders || {}) },
    });
  const ba = (method, path, body, cookie, host) =>
    request(method, '/api/better-auth' + path, {
      body,
      host: host || HOST,
      headers: {
        origin: 'https://' + (host || HOST),
        ...(cookie ? { cookie } : {}),
      },
    });
  const cookieHeader = (res) =>
    (res.headers['set-cookie'] || [])
      .map((c) => c.split(';')[0].trim())
      .filter(Boolean)
      .join('; ');

  // ---- Direct-DB truth (Prisma-equivalent readback) ------------------
  let pool = null;
  const truth = async (sql, params) => {
    if (!pool) {
      let pg = null;
      for (const base of [process.cwd(), '/app']) {
        try {
          pg = createRequire(base + '/package.json')('pg');
          break;
        } catch {
          /* try next base */
        }
      }
      assert(pg, 'pg module not resolvable from cwd or /app — run in auth container');
      pool = new pg.Pool({
        connectionString: DB_URL,
        max: 1,
        connectionTimeoutMillis: 10000,
      });
    }
    const r = await pool.query(sql, params);
    return r.rows;
  };
  const truthOne = async (sql, params) => (await truth(sql, params))[0] || null;

  // ---- Shared synthetic fixtures --------------------------------------
  // In every part except internal-writes these creates run on the
  // OFF/Prisma path (seed); in internal-writes they ARE the ON leg.
  const createUser = async (tag, extra = {}) => {
    const pw = password();
    const res = await internal('POST', '/internal/users', {
      name: 'Auth Six ' + tag + ' ' + S,
      email: email(tag),
      password: pw,
      emailVerified: true,
      ...extra,
    });
    assert(
      res.status === 201 && res.json && res.json.id,
      'create user ' + tag + ' -> ' + res.status +
        ' ' + ((res.json && res.json.error) || ''),
    );
    const user = { id: res.json.id, email: res.json.email, password: pw };
    onCleanup('delete-user-' + tag, async () => {
      const del = await internal('DELETE', '/internal/users/' + user.id);
      if (del.status !== 200 && del.status !== 404) {
        // Synthetic-id-only DB fallback (internal delete is itself a
        // closure leg in the internal-writes part; never leave residue).
        await truth('DELETE FROM "user" WHERE id = $1', [user.id]);
      }
      const row = await truthOne('SELECT id FROM "user" WHERE id = $1', [
        user.id,
      ]);
      assert(!row, 'user ' + tag + ' still present after cleanup');
    });
    return user;
  };
  const signIn = async (user, pw) => {
    const res = await ba('POST', '/sign-in/email', {
      email: user.email,
      password: pw || user.password,
    });
    return { res, cookie: cookieHeader(res) };
  };
  const provisionOrg = async (owner, tag) => {
    const organizationId = crypto.randomUUID();
    const slug = 'synth-auth-six-' + part + '-' + tag + '-' + S;
    const res = await internal('POST', '/internal/organizations/provision', {
      userId: owner.id,
      name: 'Auth Six Org ' + tag + ' ' + S,
      slug,
      organizationId,
    });
    assert(
      res.status === 201 && res.json && res.json.id === organizationId,
      'provision org ' + tag + ' -> ' + res.status +
        ' ' + ((res.json && res.json.error) || ''),
    );
    onCleanup('delete-org-' + tag, async () => {
      await truth('DELETE FROM "member" WHERE "organizationId" = $1', [
        organizationId,
      ]);
      await truth('DELETE FROM "organization" WHERE id = $1', [
        organizationId,
      ]);
      const row = await truthOne(
        'SELECT id FROM "organization" WHERE id = $1',
        [organizationId],
      );
      assert(!row, 'org ' + tag + ' still present after cleanup');
    });
    return { id: organizationId, slug };
  };

  // =====================================================================
  // Part 1: auth.social-handoff (service-tables create/claim)
  // ON flow: app-return landing mint -> app-exchange claim -> replay.
  // =====================================================================
  const partSocialHandoff = async () => {
    const user = await createUser('social');
    const { res: signInRes, cookie } = await signIn(user);
    assert(signInRes.status === 200 && cookie, 'seed sign-in -> ' + signInRes.status);

    let code = null;
    await leg('mint-app-handoff', async () => {
      const rt =
        'https://' + CENTRAL_HOST + '/auth/social/app-return';
      const res = await ba(
        'GET',
        '/social/landing?rt=' + encodeURIComponent(rt),
        undefined,
        cookie,
        CENTRAL_HOST,
      );
      assert(res.status >= 300 && res.status < 400, 'landing -> ' + res.status);
      const loc = new URL(res.headers.location || '');
      assert(loc.protocol === 'ecomate:', 'landing redirect scheme ' + loc.protocol);
      code = loc.searchParams.get('code') || '';
      assert(/^[0-9a-f]{64}$/.test(code), 'handoff code shape');
      onCleanup('delete-social-handoff-row', async () => {
        await truth('DELETE FROM social_handoff WHERE "codeHash" = $1', [
          sha256(code),
        ]);
        const row = await truthOne(
          'SELECT id FROM social_handoff WHERE "codeHash" = $1',
          [sha256(code)],
        );
        assert(!row, 'social_handoff row still present after cleanup');
      });
      const row = await truthOne(
        'SELECT "userId", "organizationId", "returnTo", "usedAt", "expiresAt" ' +
          'FROM social_handoff WHERE "codeHash" = $1',
        [sha256(code)],
      );
      assert(row, 'truth: social_handoff row missing after ON mint');
      assert(row.userId === user.id, 'truth: userId mismatch');
      assert(row.organizationId === 'platform', 'truth: sentinel org mismatch');
      assert(row.returnTo === 'app', 'truth: returnTo mismatch');
      assert(row.usedAt === null, 'truth: usedAt must be null before claim');
      assert(new Date(row.expiresAt) > new Date(), 'truth: expiresAt not future');
      return 'row=present usedAt=null org=platform';
    });

    await leg('claim-app-exchange', async () => {
      assert(code, 'no code from mint leg');
      const res = await ba(
        'POST',
        '/social/app-exchange',
        { code },
        undefined,
        CENTRAL_HOST,
      );
      assert(res.status === 200, 'app-exchange -> ' + res.status);
      assert(
        res.json && res.json.user && res.json.user.id === user.id,
        'app-exchange user mismatch',
      );
      assert(
        typeof res.json.token === 'string' && res.json.token.length > 0,
        'app-exchange token missing (presence-only check)',
      );
      const row = await truthOne(
        'SELECT "usedAt", "consumedUserAgent" FROM social_handoff WHERE "codeHash" = $1',
        [sha256(code)],
      );
      assert(row && row.usedAt, 'truth: usedAt not set after ON claim');
      return 'usedAt=set token=present';
    });

    await leg('replay-rejected', async () => {
      assert(code, 'no code from mint leg');
      const res = await ba(
        'POST',
        '/social/app-exchange',
        { code },
        undefined,
        CENTRAL_HOST,
      );
      assert(res.status === 400, 'replay app-exchange -> ' + res.status);
      return 'second claim 400';
    });

    await leg('unknown-code-rejected', async () => {
      const unknown = crypto.randomBytes(32).toString('hex');
      const res = await ba(
        'POST',
        '/social/app-exchange',
        { code: unknown },
        undefined,
        CENTRAL_HOST,
      );
      assert(res.status === 400, 'unknown code -> ' + res.status);
      const row = await truthOne(
        'SELECT id FROM social_handoff WHERE "codeHash" = $1',
        [sha256(unknown)],
      );
      assert(!row, 'truth: unknown code created a row');
      return '400, no row';
    });

    skip(
      'web-consume',
      'tenant-host consume needs a return-to on a real registry tenant ' +
        'host (mint would bind to a real org) — not synthetic-only; ' +
        'claim SQL is the same claimSocialHandoff proven via app-exchange',
    );
    skip(
      'sweeper',
      'sweepSocialHandoffs deletes by age cutoff across all rows; ' +
        'invoking it would delete real audit rows',
    );
  };

  // =====================================================================
  // Part 2: auth.impersonation-handoff (issue create + consume claim)
  // =====================================================================
  const partImpersonationHandoff = async () => {
    const operator = await createUser('operator');
    const target = await createUser('target');
    const org = await provisionOrg(target, 'imp');
    const sync = await internal('POST', '/internal/users/role-sync', {
      userId: operator.id,
      platformRole: 'SUPERADMIN',
    });
    assert(sync.status === 200, 'seed role-sync -> ' + sync.status);
    const { res: signInRes, cookie } = await signIn(operator);
    assert(signInRes.status === 200 && cookie, 'operator sign-in -> ' + signInRes.status);

    let token = null;
    let consumeHost = null;
    await leg('issue', async () => {
      const res = await internal(
        'POST',
        '/internal/impersonation/issue',
        { organizationId: org.id },
        { cookie, host: HOST, origin: 'https://' + HOST },
      );
      assert(
        res.status === 200 && res.json && res.json.url,
        'issue -> ' + res.status + ' ' + ((res.json && res.json.error) || ''),
      );
      const url = new URL(res.json.url);
      token = url.searchParams.get('token') || '';
      consumeHost = url.hostname;
      assert(/^[0-9a-f]{64}$/i.test(token), 'handoff token shape');
      onCleanup('delete-impersonation-handoff-row', async () => {
        await truth(
          'DELETE FROM impersonation_handoff WHERE "tokenHash" = $1',
          [sha256(token)],
        );
        const row = await truthOne(
          'SELECT id FROM impersonation_handoff WHERE "tokenHash" = $1',
          [sha256(token)],
        );
        assert(!row, 'impersonation_handoff row still present after cleanup');
      });
      const row = await truthOne(
        'SELECT "organizationId", "targetUserId", "adminUserId", "usedAt", ' +
          '("adminSessionTokenEnc" IS NOT NULL AND length("adminSessionTokenEnc") > 0) AS enc_present ' +
          'FROM impersonation_handoff WHERE "tokenHash" = $1',
        [sha256(token)],
      );
      assert(row, 'truth: impersonation_handoff row missing after ON issue');
      assert(row.organizationId === org.id, 'truth: organizationId mismatch');
      assert(row.targetUserId === target.id, 'truth: targetUserId mismatch');
      assert(row.adminUserId === operator.id, 'truth: adminUserId mismatch');
      assert(row.usedAt === null, 'truth: usedAt must be null before consume');
      assert(row.enc_present === true, 'truth: encrypted admin token missing');
      return 'row=present usedAt=null enc=present';
    });

    await leg('consume', async () => {
      assert(token && consumeHost, 'no token from issue leg');
      // Host = the slug host the issue URL itself named (strict slug
      // proof); transport stays on 127.0.0.1, redirect never followed.
      const res = await ba(
        'GET',
        '/impersonation/consume?token=' + encodeURIComponent(token),
        undefined,
        undefined,
        consumeHost,
      );
      assert(res.status >= 300 && res.status < 400, 'consume -> ' + res.status);
      assert(
        (res.headers.location || '') === '/admin/',
        'consume redirect ' + (res.headers.location || '(none)'),
      );
      assert(cookieHeader(res).length > 0, 'consume set no session cookie');
      const row = await truthOne(
        'SELECT "usedAt" FROM impersonation_handoff WHERE "tokenHash" = $1',
        [sha256(token)],
      );
      assert(row && row.usedAt, 'truth: usedAt not set after ON consume');
      const sess = await truthOne(
        'SELECT count(*)::int AS n FROM "session" ' +
          'WHERE "userId" = $1 AND "impersonatedBy" = $2',
        [target.id, operator.id],
      );
      assert(sess && sess.n >= 1, 'truth: impersonation session missing');
      return 'redirect=/admin/ usedAt=set session=present';
    });

    await leg('replay-rejected', async () => {
      assert(token && consumeHost, 'no token from issue leg');
      const res = await ba(
        'GET',
        '/impersonation/consume?token=' + encodeURIComponent(token),
        undefined,
        undefined,
        consumeHost,
      );
      assert(
        (res.headers.location || '').includes('impersonation_failed'),
        'replay redirect ' + (res.headers.location || '(none)'),
      );
      return 'second consume failed-redirect';
    });

    await leg('unknown-token-rejected', async () => {
      const unknown = crypto.randomBytes(32).toString('hex');
      const res = await ba(
        'GET',
        '/impersonation/consume?token=' + unknown,
        undefined,
        undefined,
        consumeHost || HOST,
      );
      assert(
        (res.headers.location || '').includes('impersonation_failed'),
        'unknown token redirect ' + (res.headers.location || '(none)'),
      );
      return 'failed-redirect, no claim';
    });

    skip(
      'sweeper',
      'sweepImpersonationHandoffs deletes by age cutoff across all rows; ' +
        'invoking it would delete real audit rows',
    );
  };

  // =====================================================================
  // Part 3: auth.login-lockout (find/upsert/delete via sign-in flow)
  // =====================================================================
  const partLoginLockout = async () => {
    const user = await createUser('lockout');
    onCleanup('delete-lockout-row', async () => {
      await truth('DELETE FROM login_lockout WHERE email = $1', [user.email]);
      const row = await truthOne(
        'SELECT email FROM login_lockout WHERE email = $1',
        [user.email],
      );
      assert(!row, 'login_lockout row still present after cleanup');
    });
    const max = Number(process.env.AUTH_LOCKOUT_MAX_ATTEMPTS || 4);
    const wrong = () => signIn(user, password()).then((r) => r.res);
    const lockoutRow = () =>
      truthOne(
        'SELECT "failedAttempts", "lockoutUntil" FROM login_lockout WHERE email = $1',
        [user.email],
      );

    await leg('failures-upsert', async () => {
      for (let i = 0; i < 2; i++) {
        const res = await wrong();
        assert(res.status === 401, 'wrong password #' + (i + 1) + ' -> ' + res.status);
      }
      const row = await lockoutRow();
      assert(row, 'truth: login_lockout row missing after failures');
      assert(row.failedAttempts === 2, 'truth: failedAttempts=' + row.failedAttempts);
      assert(row.lockoutUntil === null, 'truth: lockoutUntil set too early');
      return 'failedAttempts=2 lockoutUntil=null';
    });

    await leg('success-clears', async () => {
      const { res } = await signIn(user);
      assert(res.status === 200, 'correct sign-in -> ' + res.status);
      const row = await lockoutRow();
      assert(!row, 'truth: login_lockout row not deleted after success');
      return 'row deleted on success';
    });

    if (!Number.isInteger(max) || max < 1 || max > 7) {
      skip(
        'lock-threshold',
        'AUTH_LOCKOUT_MAX_ATTEMPTS=' + process.env.AUTH_LOCKOUT_MAX_ATTEMPTS +
          ' would need >7 failures and risks the per-IP sign-in block ' +
          '(default 10/60s) for the container loopback bucket',
      );
    } else {
      await leg('lock-threshold', async () => {
        for (let i = 0; i < max; i++) {
          const res = await wrong();
          assert(res.status === 401, 'failure #' + (i + 1) + ' -> ' + res.status);
        }
        const row = await lockoutRow();
        assert(row && row.failedAttempts === max,
          'truth: failedAttempts=' + (row && row.failedAttempts));
        assert(
          row.lockoutUntil && new Date(row.lockoutUntil) > new Date(),
          'truth: lockoutUntil not in future at threshold',
        );
        return 'failedAttempts=' + max + ' lockoutUntil=future';
      });
      await leg('locked-rejects-correct-password', async () => {
        const { res } = await signIn(user);
        assert(res.status === 429, 'locked correct sign-in -> ' + res.status);
        assert(
          res.json && res.json.code === 'ACCOUNT_LOCKED',
          'locked code=' + ((res.json && res.json.code) || '(none)'),
        );
        const row = await lockoutRow();
        assert(
          row && row.failedAttempts === max,
          'truth: counter moved while locked (' +
            (row && row.failedAttempts) + ')',
        );
        return '429 ACCOUNT_LOCKED counter unchanged';
      });
    }
  };

  // =====================================================================
  // Part 4: auth.direct-reads (direct-reads.ts + internal-ops reads,
  // which dispatch on this same closure). Seeds are Prisma-path writes.
  // =====================================================================
  const partDirectReads = async () => {
    const owner = await createUser('owner');
    const org = await provisionOrg(owner, 'reads');
    const memberUser = await createUser('member', {
      organizationId: org.id,
      orgRole: 'employee',
    });
    const truthUser = (id) =>
      truthOne(
        'SELECT id, name, email, "emailVerified", role, "platformRole" ' +
          'FROM "user" WHERE id = $1',
        [id],
      );

    await leg('get-user-by-id', async () => {
      const res = await internal('GET', '/internal/users/' + memberUser.id);
      assert(res.status === 200, 'by-id -> ' + res.status);
      const row = await truthUser(memberUser.id);
      assert(row, 'truth user missing');
      for (const k of ['id', 'name', 'email', 'emailVerified', 'role', 'platformRole'])
        assert(res.json[k] === row[k], 'field ' + k + ' differs from truth');
      const missing = await internal(
        'GET',
        '/internal/users/' + crypto.randomUUID(),
      );
      assert(missing.status === 404, 'unknown id -> ' + missing.status);
      return 'shape matches truth, unknown 404';
    });

    await leg('get-user-by-email', async () => {
      const res = await internal(
        'GET',
        '/internal/users/by-email?email=' + encodeURIComponent(memberUser.email),
      );
      assert(res.status === 200 && res.json.id === memberUser.id,
        'by-email -> ' + res.status);
      const missing = await internal(
        'GET',
        '/internal/users/by-email?email=' +
          encodeURIComponent(email('nobody')),
      );
      assert(missing.status === 404, 'unknown email -> ' + missing.status);
      return 'found + unknown 404';
    });

    await leg('search-users', async () => {
      const res = await internal(
        'GET',
        '/internal/users/search?q=' + encodeURIComponent(S) + '&limit=20',
      );
      assert(res.status === 200 && Array.isArray(res.json.users),
        'search -> ' + res.status);
      const ids = res.json.users.map((u) => u.id);
      assert(ids.includes(owner.id) && ids.includes(memberUser.id),
        'search missing synthetic users');
      return 'both synthetic users found by suffix';
    });

    await leg('membership-and-memberships', async () => {
      const one = await internal(
        'GET',
        '/internal/membership?organizationId=' + org.id +
          '&userId=' + memberUser.id,
      );
      assert(one.status === 200 && one.json.role === 'employee',
        'membership -> ' + one.status + ' role=' + (one.json && one.json.role));
      const none = await internal(
        'GET',
        '/internal/membership?organizationId=' + org.id +
          '&userId=' + crypto.randomUUID(),
      );
      assert(none.status === 200 && none.json.role === null,
        'non-member role must be null');
      const list = await internal(
        'GET',
        '/internal/memberships?organizationId=' + org.id,
      );
      assert(list.status === 200 && Array.isArray(list.json.members),
        'memberships -> ' + list.status);
      const truthMembers = await truth(
        'SELECT "userId", role FROM "member" WHERE "organizationId" = $1',
        [org.id],
      );
      assert(list.json.members.length === truthMembers.length,
        'memberships count differs from truth');
      for (const tm of truthMembers)
        assert(
          list.json.members.some(
            (m) => m.userId === tm.userId && m.role === tm.role,
          ),
          'membership row missing vs truth',
        );
      return 'role + list match truth (' + truthMembers.length + ' rows)';
    });

    await leg('list-sessions', async () => {
      const { res: signInRes } = await signIn(memberUser);
      assert(signInRes.status === 200, 'seed sign-in -> ' + signInRes.status);
      const res = await internal(
        'GET',
        '/internal/users/' + memberUser.id + '/sessions',
      );
      assert(res.status === 200 && Array.isArray(res.json.data),
        'sessions -> ' + res.status);
      const truthCount = await truthOne(
        'SELECT count(*)::int AS n FROM "session" WHERE "userId" = $1',
        [memberUser.id],
      );
      assert(res.json.data.length === truthCount.n && truthCount.n >= 1,
        'session count differs from truth');
      assert(
        res.json.data.every((s) => !('token' in s)),
        'session list leaked a token field',
      );
      const missing = await internal(
        'GET',
        '/internal/users/' + crypto.randomUUID() + '/sessions',
      );
      assert(missing.status === 404, 'unknown user sessions -> ' + missing.status);
      return 'count matches truth, no token field';
    });

    await leg('get-account-id', async () => {
      const res = await internal(
        'GET',
        '/internal/users/' + memberUser.id + '/accounts?providerId=credential',
      );
      const row = await truthOne(
        'SELECT "accountId" FROM "account" WHERE "userId" = $1 AND "providerId" = $2',
        [memberUser.id, 'credential'],
      );
      assert(row, 'truth credential account missing');
      assert(res.status === 200 && res.json.accountId === row.accountId,
        'account lookup -> ' + res.status);
      const missing = await internal(
        'GET',
        '/internal/users/' + memberUser.id + '/accounts?providerId=facebook',
      );
      assert(missing.status === 404, 'unlinked provider -> ' + missing.status);
      return 'credential accountId matches truth, unlinked 404';
    });

    await leg('otp-send-unknown-email-gate', async () => {
      // findUserIdByEmailInsensitive miss leg only: a known email
      // would send a real OTP mail (external) — see skip below.
      const res = await ba('POST', '/email-otp/send-verification-otp', {
        email: email('otp-nobody').toUpperCase(),
        type: 'sign-in',
      });
      assert(res.status === 400, 'otp unknown email -> ' + res.status);
      assert(res.json && res.json.code === 'USER_NOT_FOUND',
        'otp code=' + ((res.json && res.json.code) || '(none)'));
      return '400 USER_NOT_FOUND (insensitive miss)';
    });
    skip(
      'otp-send-known-email',
      'known-email leg sends a real OTP email via SMTP (external send); ' +
        'insensitive-hit SQL differs from the proven miss only by row presence',
    );
    skip(
      'social-login-hint-totp-gate',
      'findUserByEmailInsensitive hit leg needs AUTH_SOCIAL_TOTP_STRICT ' +
        'plus a TOTP-enabled user, and the non-rejected path redirects ' +
        'to an external OAuth provider',
    );
    skip(
      'phone-and-consume-member-reads',
      'findUserIdByPhone/findMemberId sit behind SMS OTP send (external ' +
        'SMS) and social/impersonation consume (session mint on a tenant ' +
        'host); findOrganizationSlugById behind social web consume ' +
        'host check — none synthetic-only reachable in this part',
    );

    // findOrganizationById + findOwnerMember + findUserById are also
    // exercised by impersonation issue; here that closure is OFF
    // (Prisma create) while the reads under test are ON. The issued
    // token is never consumed and the row is cleanup-deleted.
    await leg('impersonation-issue-reads', async () => {
      const operator = await createUser('operator');
      const sync = await internal('POST', '/internal/users/role-sync', {
        userId: operator.id,
        platformRole: 'SUPERADMIN',
      });
      assert(sync.status === 200, 'seed role-sync -> ' + sync.status);
      const { res: signInRes, cookie } = await signIn(operator);
      assert(signInRes.status === 200 && cookie,
        'operator sign-in -> ' + signInRes.status);
      const res = await internal(
        'POST',
        '/internal/impersonation/issue',
        { organizationId: org.id },
        { cookie, host: HOST, origin: 'https://' + HOST },
      );
      assert(res.status === 200, 'issue -> ' + res.status +
        ' ' + ((res.json && res.json.error) || ''));
      onCleanup('delete-issue-reads-handoff-row', async () => {
        await truth(
          'DELETE FROM impersonation_handoff WHERE "organizationId" = $1',
          [org.id],
        );
      });
      const row = await truthOne(
        'SELECT "targetUserId", "adminUserId", "usedAt" FROM impersonation_handoff ' +
          'WHERE "organizationId" = $1',
        [org.id],
      );
      assert(row && row.targetUserId === owner.id,
        'truth: owner resolution mismatch');
      assert(row.adminUserId === operator.id, 'truth: admin mismatch');
      assert(row.usedAt === null, 'truth: token must stay unconsumed');
      return 'org/owner/target reads resolved synthetic rows';
    });
  };

  // =====================================================================
  // Part 5: auth.internal-writes (internal-ops writes; reads stay
  // Prisma/direct-reads OFF and serve as truth alongside pg).
  // =====================================================================
  const partInternalWrites = async () => {
    const owner = await createUser('owner'); // ON create leg
    const org = await provisionOrg(owner, 'writes'); // org-limits OFF seed

    await leg('create-duplicate-and-unknown-org', async () => {
      const dup = await internal('POST', '/internal/users', {
        name: 'Auth Six Dup ' + S,
        email: owner.email,
        password: password(),
      });
      assert(dup.status === 409, 'duplicate email -> ' + dup.status);
      const badOrg = await internal('POST', '/internal/users', {
        name: 'Auth Six BadOrg ' + S,
        email: email('badorg'),
        password: password(),
        organizationId: crypto.randomUUID(),
        orgRole: 'employee',
      });
      assert(badOrg.status === 404, 'unknown org -> ' + badOrg.status);
      const row = await truthOne('SELECT id FROM "user" WHERE email = $1', [
        email('badorg'),
      ]);
      assert(!row, 'truth: rejected create left a user row');
      return '409 duplicate, 404 unknown org, no residue';
    });

    const memberUser = await createUser('member', {
      organizationId: org.id,
      orgRole: 'employee',
    });
    await leg('create-with-membership', async () => {
      const row = await truthOne(
        'SELECT role FROM "member" WHERE "organizationId" = $1 AND "userId" = $2',
        [org.id, memberUser.id],
      );
      assert(row && row.role === 'employee', 'truth: member row/role mismatch');
      const acct = await truthOne(
        'SELECT id FROM "account" WHERE "userId" = $1 AND "providerId" = $2',
        [memberUser.id, 'credential'],
      );
      assert(acct, 'truth: credential account missing');
      return 'member=employee credential account present';
    });
    skip(
      'create-member-limit',
      'organization_member_limit leg needs filling the org to ' +
        'AUTH_MEMBERSHIP_LIMIT (default 100) synthetic users; ' +
        'count branch is shared with the proven create tx',
    );

    await leg('update-user', async () => {
      const newEmail = email('member-renamed');
      const newPassword = password();
      const res = await internal('PATCH', '/internal/users/' + memberUser.id, {
        name: 'Auth Six Member Renamed ' + S,
        email: newEmail,
        password: newPassword,
        organizationId: org.id,
        orgRole: 'admin',
      });
      assert(res.status === 200 && res.json.email === newEmail,
        'patch -> ' + res.status);
      const row = await truthOne(
        'SELECT name, email FROM "user" WHERE id = $1',
        [memberUser.id],
      );
      assert(row.email === newEmail && row.name.includes('Renamed'),
        'truth: patched fields mismatch');
      const m = await truthOne(
        'SELECT role FROM "member" WHERE "organizationId" = $1 AND "userId" = $2',
        [org.id, memberUser.id],
      );
      assert(m && m.role === 'admin', 'truth: orgRole not updated');
      const oldLogin = await ba('POST', '/sign-in/email', {
        email: newEmail,
        password: memberUser.password,
      });
      assert(oldLogin.status === 401, 'old password -> ' + oldLogin.status);
      onCleanup('delete-renamed-lockout-row', async () => {
        await truth('DELETE FROM login_lockout WHERE email = $1', [newEmail]);
      });
      const newLogin = await ba('POST', '/sign-in/email', {
        email: newEmail,
        password: newPassword,
      });
      assert(newLogin.status === 200, 'new password -> ' + newLogin.status);
      memberUser.email = newEmail;
      memberUser.password = newPassword;
      const missing = await internal(
        'PATCH',
        '/internal/users/' + crypto.randomUUID(),
        { name: 'Nobody ' + S },
      );
      assert(missing.status === 404, 'patch unknown -> ' + missing.status);
      const clash = await internal('PATCH', '/internal/users/' + memberUser.id, {
        email: owner.email,
      });
      assert(clash.status === 409, 'patch email clash -> ' + clash.status);
      return 'fields+role+password rotated, 404/409 guards hold';
    });

    await leg('update-membership-remove-and-readd', async () => {
      const removed = await internal('PATCH', '/internal/users/' + memberUser.id, {
        organizationId: org.id,
        orgRole: null,
      });
      assert(removed.status === 200, 'remove membership -> ' + removed.status);
      let row = await truthOne(
        'SELECT id FROM "member" WHERE "organizationId" = $1 AND "userId" = $2',
        [org.id, memberUser.id],
      );
      assert(!row, 'truth: member row survived orgRole=null');
      const readded = await internal('PATCH', '/internal/users/' + memberUser.id, {
        organizationId: org.id,
        orgRole: 'employee',
      });
      assert(readded.status === 200, 're-add membership -> ' + readded.status);
      row = await truthOne(
        'SELECT role FROM "member" WHERE "organizationId" = $1 AND "userId" = $2',
        [org.id, memberUser.id],
      );
      assert(row && row.role === 'employee', 'truth: re-added role mismatch');
      return 'member removed then re-added employee';
    });

    await leg('role-sync', async () => {
      const res = await internal('POST', '/internal/users/role-sync', {
        userId: memberUser.id,
        platformRole: 'SUPPORT',
      });
      assert(res.status === 200 && res.json.role === 'operator',
        'role-sync -> ' + res.status);
      const row = await truthOne(
        'SELECT role, "platformRole" FROM "user" WHERE id = $1',
        [memberUser.id],
      );
      assert(row.platformRole === 'SUPPORT' && row.role === 'operator',
        'truth: role-sync fields mismatch');
      const missing = await internal('POST', '/internal/users/role-sync', {
        userId: crypto.randomUUID(),
        platformRole: 'SUPPORT',
      });
      assert(missing.status === 404, 'role-sync unknown -> ' + missing.status);
      return 'platformRole=SUPPORT role=operator, unknown 404';
    });

    await leg('revoke-one-session', async () => {
      const { res: signInRes } = await signIn(memberUser);
      assert(signInRes.status === 200, 'seed sign-in -> ' + signInRes.status);
      const list = await internal(
        'GET',
        '/internal/users/' + memberUser.id + '/sessions',
      );
      assert(list.status === 200 && list.json.data.length >= 1,
        'list sessions -> ' + list.status);
      const sessionId = list.json.data[0].id;
      const res = await internal(
        'DELETE',
        '/internal/users/' + memberUser.id + '/sessions/' + sessionId,
      );
      assert(res.status === 200 && res.json.revoked === true,
        'revoke one -> ' + res.status);
      const row = await truthOne('SELECT id FROM "session" WHERE id = $1', [
        sessionId,
      ]);
      assert(!row, 'truth: revoked session row still present');
      const again = await internal(
        'DELETE',
        '/internal/users/' + memberUser.id + '/sessions/' + sessionId,
      );
      assert(again.status === 404, 'revoke again -> ' + again.status);
      return 'session deleted, second revoke 404';
    });

    await leg('revoke-all-sessions', async () => {
      const { res: signInRes } = await signIn(memberUser);
      assert(signInRes.status === 200, 'seed sign-in -> ' + signInRes.status);
      const res = await internal(
        'POST',
        '/internal/users/' + memberUser.id + '/sessions/revoke-all',
        {},
      );
      assert(res.status === 200 && res.json.revokedCount >= 1,
        'revoke-all -> ' + res.status);
      const row = await truthOne(
        'SELECT count(*)::int AS n FROM "session" WHERE "userId" = $1',
        [memberUser.id],
      );
      assert(row.n === 0, 'truth: sessions remain after revoke-all');
      const missing = await internal(
        'POST',
        '/internal/users/' + crypto.randomUUID() + '/sessions/revoke-all',
        {},
      );
      assert(missing.status === 404, 'revoke-all unknown -> ' + missing.status);
      return 'revokedCount>=1, truth 0 sessions';
    });

    await leg('mfa-reset', async () => {
      // Synthetic dummy twoFactor row (never a real secret) so the
      // delete leg has something to delete; reset must clear it and
      // twoFactorEnabled.
      await truth(
        'INSERT INTO "twoFactor" (id, secret, "backupCodes", "userId", verified) ' +
          'VALUES ($1, $2, $3, $4, true)',
        [
          crypto.randomUUID(),
          'synthetic-dummy-' + S,
          '[]',
          memberUser.id,
        ],
      );
      await truth(
        'UPDATE "user" SET "twoFactorEnabled" = true WHERE id = $1',
        [memberUser.id],
      );
      const res = await internal(
        'POST',
        '/internal/users/' + memberUser.id + '/mfa/reset',
        {},
      );
      assert(res.status === 200 && res.json.reset === true,
        'mfa reset -> ' + res.status);
      const tf = await truthOne(
        'SELECT count(*)::int AS n FROM "twoFactor" WHERE "userId" = $1',
        [memberUser.id],
      );
      assert(tf.n === 0, 'truth: twoFactor rows remain');
      const u = await truthOne(
        'SELECT "twoFactorEnabled" FROM "user" WHERE id = $1',
        [memberUser.id],
      );
      assert(u.twoFactorEnabled === false, 'truth: twoFactorEnabled not cleared');
      const missing = await internal(
        'POST',
        '/internal/users/' + crypto.randomUUID() + '/mfa/reset',
        {},
      );
      assert(missing.status === 404, 'mfa reset unknown -> ' + missing.status);
      return 'dummy twoFactor deleted, flag cleared';
    });

    await leg('delete-user', async () => {
      const res = await internal('DELETE', '/internal/users/' + memberUser.id);
      assert(res.status === 200 && res.json.deleted === true,
        'delete -> ' + res.status);
      for (const [table, col] of [
        ['"user"', 'id'],
        ['"account"', '"userId"'],
        ['"member"', '"userId"'],
        ['"session"', '"userId"'],
      ]) {
        const row = await truthOne(
          'SELECT count(*)::int AS n FROM ' + table + ' WHERE ' + col + ' = $1',
          [memberUser.id],
        );
        assert(row.n === 0, 'truth: ' + table + ' rows remain after delete');
      }
      const again = await internal('DELETE', '/internal/users/' + memberUser.id);
      assert(again.status === 404, 'delete again -> ' + again.status);
      return 'user+account+member+session gone, second delete 404';
    });
  };

  // =====================================================================
  // Part 6: auth.org-limits (count + provisionOrganization whole-op).
  // NOTE: the service resolves the limit from platform-api settings
  // (internal fetch, 60s cache) with AUTH_ORG_LIMIT fallback; the
  // resolved value is not observable from here, so the limit-reached
  // leg is scoped SKIPPED-UNSAFE rather than guessed.
  // =====================================================================
  const partOrgLimits = async () => {
    const owner = await createUser('owner');
    const org1 = await provisionOrg(owner, 'one'); // ON provision leg

    await leg('provision-creates-org-and-owner', async () => {
      const org = await truthOne(
        'SELECT id, name, slug FROM "organization" WHERE id = $1',
        [org1.id],
      );
      assert(org && org.slug === org1.slug, 'truth: org row/slug mismatch');
      const member = await truthOne(
        'SELECT role FROM "member" WHERE "organizationId" = $1 AND "userId" = $2',
        [org1.id, owner.id],
      );
      assert(member && member.role === 'owner', 'truth: owner member missing');
      return 'org + owner member present';
    });

    await leg('provision-idempotent-repair-noop', async () => {
      const res = await internal('POST', '/internal/organizations/provision', {
        userId: owner.id,
        name: 'Auth Six Org one ' + S,
        slug: org1.slug,
        organizationId: org1.id,
      });
      assert(res.status === 201 && res.json.id === org1.id,
        're-provision -> ' + res.status);
      const count = await truthOne(
        'SELECT count(*)::int AS n FROM "member" WHERE "organizationId" = $1',
        [org1.id],
      );
      assert(count.n === 1, 'truth: duplicate member after re-provision');
      return 'same id, still 1 member';
    });

    await leg('provision-conflicts', async () => {
      const slugClash = await internal(
        'POST',
        '/internal/organizations/provision',
        {
          userId: owner.id,
          name: 'Auth Six Clash ' + S,
          slug: org1.slug,
          organizationId: crypto.randomUUID(),
        },
      );
      assert(slugClash.status === 409, 'slug clash -> ' + slugClash.status);
      const idClash = await internal(
        'POST',
        '/internal/organizations/provision',
        {
          userId: owner.id,
          name: 'Auth Six Clash ' + S,
          slug: 'synth-auth-six-clash-' + S,
          organizationId: org1.id,
        },
      );
      assert(idClash.status === 409, 'id/slug mismatch -> ' + idClash.status);
      const noUser = await internal(
        'POST',
        '/internal/organizations/provision',
        {
          userId: crypto.randomUUID(),
          name: 'Auth Six NoUser ' + S,
          slug: 'synth-auth-six-nouser-' + S,
          organizationId: crypto.randomUUID(),
        },
      );
      assert(noUser.status === 404, 'unknown user -> ' + noUser.status);
      return '409 slug clash, 409 id mismatch, 404 unknown user';
    });

    const org2 = await provisionOrg(owner, 'two');
    await leg('provision-second-org-count-under-limit', async () => {
      const count = await truthOne(
        'SELECT count(*)::int AS n FROM "member" WHERE "userId" = $1',
        [owner.id],
      );
      assert(count.n === 2, 'truth: member count=' + count.n);
      return 'count leg allowed 2nd org (member rows=2)';
    });

    await leg('provision-repair-missing-owner-member', async () => {
      // Synthetic-only tamper: drop org2's member row, re-provision
      // must recreate the owner member (repair branch).
      await truth('DELETE FROM "member" WHERE "organizationId" = $1', [
        org2.id,
      ]);
      const res = await internal('POST', '/internal/organizations/provision', {
        userId: owner.id,
        name: 'Auth Six Org two ' + S,
        slug: org2.slug,
        organizationId: org2.id,
      });
      assert(res.status === 201, 'repair provision -> ' + res.status);
      const member = await truthOne(
        'SELECT role FROM "member" WHERE "organizationId" = $1 AND "userId" = $2',
        [org2.id, owner.id],
      );
      assert(member && member.role === 'owner', 'truth: owner not repaired');
      return 'owner member recreated';
    });

    await leg('provision-repair-demoted-owner', async () => {
      await truth(
        'UPDATE "member" SET role = $1 WHERE "organizationId" = $2 AND "userId" = $3',
        ['employee', org2.id, owner.id],
      );
      const res = await internal('POST', '/internal/organizations/provision', {
        userId: owner.id,
        name: 'Auth Six Org two ' + S,
        slug: org2.slug,
        organizationId: org2.id,
      });
      assert(res.status === 201, 'demote-repair provision -> ' + res.status);
      const member = await truthOne(
        'SELECT role FROM "member" WHERE "organizationId" = $1 AND "userId" = $2',
        [org2.id, owner.id],
      );
      assert(member && member.role === 'owner', 'truth: role not restored');
      return 'role restored to owner';
    });

    skip(
      'limit-reached',
      'resolved limit comes from platform-api setting (internal fetch, ' +
        'cached) clamped [1,1000] and is not observable here; creating ' +
        'orgs until rejection could mint up to 1000 synthetic orgs and ' +
        'still not prove the boundary value',
    );
    skip(
      'plugin-organization-limit-checker',
      'countUserOrganizations via BA createOrganization is unreachable ' +
        'for system provisioning (allowUserToCreateOrganization=false); ' +
        'the same count op runs inside the proven provision create branch',
    );
  };

  // ---- Dispatch -------------------------------------------------------
  const runners = {
    'social-handoff': partSocialHandoff,
    'impersonation-handoff': partImpersonationHandoff,
    'login-lockout': partLoginLockout,
    'direct-reads': partDirectReads,
    'internal-writes': partInternalWrites,
    'org-limits': partOrgLimits,
  };
  let fatal = null;
  try {
    const health = await request('GET', '/health');
    assert(health.status === 200, 'auth /health -> ' + health.status);
    console.log('EVIDENCE auth-six health=200 part=' + part + ' suffix=' + S);
    await runners[part]();
  } catch (e) {
    fatal = e;
    console.log('EVIDENCE FAIL ' + part + '/fatal ' + String(e && e.message || e));
  } finally {
    await runCleanups();
    if (pool) await pool.end().catch(() => {});
  }
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const skipped = results.filter((r) => r.status === 'SKIPPED-UNSAFE').length;
  const passed = results.filter((r) => r.status === 'PASS').length;
  console.log(
    'EVIDENCE DONE ' +
      (fatal || failed || cleanupFailed ? 'FAIL' : 'PASS') +
      ' auth-six part=' + part +
      ' pass=' + passed + ' fail=' + failed + ' skipped-unsafe=' + skipped +
      ' cleanup=' + (cleanupFailed ? 'FAIL' : 'ok'),
  );
  process.exit(fatal || failed || cleanupFailed ? 1 : 0);
})().catch((e) => {
  console.error('EVIDENCE FAIL auth-six ' + String(e && e.message || e));
  process.exit(1);
});

// retry social after Portainer ETIMEDOUT run135

// retry impersonation after Portainer ETIMEDOUT run137

// retry internal-writes after Portainer ETIMEDOUT run140
