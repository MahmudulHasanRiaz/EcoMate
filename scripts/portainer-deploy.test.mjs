// Run: node --test scripts/portainer-deploy.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildRedeployPayload,
  configHashMatches,
  buildStackFilePayload,
  composeDefinesService,
  deploy,
  describeFetchError,
  mergeStackEnv,
  parseArgs,
  preflight,
  validateTag,
  verifyRollout,
  resolveEnvTemplate,
  imageHasTag,
  imageMatchesWant,
  resolveFetchAttempts,
} from './portainer-deploy.mjs';


const EXPECTED_SHA = '2774e17' + 'a'.repeat(33);
const composeFor = (...services) =>
  'services:\n' + services.map((svc) => `  ${svc}:\n    image: ghcr.io/x/${svc === 'db-migrate' ? 'ecomate-db-migrate' : 'backend'}:rust-2774e17\n`).join('');

// Rollout-verify mock: services + tasks already running the new tag.
function rolloutMock(url, service, tag, repo = 'backend') {
  if (String(url).includes('/docker/services')) {
    return { ok: true, json: async () => [{ ID: 'svc1', Spec: { Name: `ecomate-staging_${service}`, TaskTemplate: { ContainerSpec: { Image: `ghcr.io/x/${repo}:${tag}` } } } }] };
  }
  if (String(url).includes('/docker/tasks')) {
    return { ok: true, json: async () => [{ Status: { State: 'running' }, Spec: { ContainerSpec: { Image: `ghcr.io/x/${repo}:${tag}@sha256:abc` } } }] };
  }
  return null;
}

test('mutable latest is refused without the emergency flag', () => {
  assert.throws(() => validateTag('latest'), /Refusing mutable tag/);
  assert.equal(validateTag('latest', { allowLatest: true }), 'latest');
  assert.equal(validateTag('2774e17'), '2774e17');
  assert.throws(() => validateTag('main'), /Invalid image tag/);
});

test('parseArgs maps --tag/--services and --set, rejects unknowns', () => {
  const { updates } = parseArgs([
    '--tag',
    '2774e17',
    '--services',
    'tenant-api,tenant-storefront',
    '--set',
    'caddy=957e35c',
  ]);
  assert.deepEqual(
    [...updates.entries()],
    [
      ['caddy', '957e35c'],
      ['tenant-api', 'rust-2774e17'],
      ['tenant-storefront', '2774e17'],
      ['auth', 'rust-2774e17'],
      ['db-migrate', 'rust-2774e17'],
    ],
  );
  // tenant-worker has its OWN image/tag var (WORKER_IMAGE_TAG): separate
  // digests must never overwrite each other (Deploy #337 regression).
  const worker = parseArgs([
    '--tag',
    '2774e17',
    '--services',
    'tenant-api,tenant-worker',
  ]);
  assert.deepEqual(
    [...worker.updates.entries()],
    [
      ['tenant-api', 'rust-2774e17'],
      ['tenant-worker', 'rust-2774e17'],
      ['auth', 'rust-2774e17'],
      ['db-migrate', 'rust-2774e17'],
    ],
  );
  const pinned = mergeStackEnv(
    [],
    new Map([
      ['tenant-api', 'rust-2774e17@sha256:' + 'a'.repeat(64)],
      ['tenant-worker', 'rust-2774e17@sha256:' + 'b'.repeat(64)],
    ]),
  );
  assert.equal(
    pinned.env.find((i) => i.name === 'BACKEND_IMAGE_TAG').value,
    'rust-2774e17@sha256:' + 'a'.repeat(64),
  );
  assert.equal(
    pinned.env.find((i) => i.name === 'WORKER_IMAGE_TAG').value,
    'rust-2774e17@sha256:' + 'b'.repeat(64),
  );
  // shopify-app has its own image/tag var.
  const shopify = parseArgs(['--set', 'shopify-app=2774e17']);
  assert.deepEqual(
    [...shopify.updates.entries()],
    [['shopify-app', '2774e17']],
  );
  const shopifyEnv = mergeStackEnv([], shopify.updates);
  assert.equal(
    shopifyEnv.env.find((i) => i.name === 'SHOPIFY_APP_IMAGE_TAG').value,
    '2774e17',
  );
  // Removed Go services are unknown services now.
  assert.throws(() => parseArgs(['--set', 'go-api=2774e17']), /Unknown service/);
  assert.throws(
    () => parseArgs(['--set', 'realtime-fanout=2774e17']),
    /Unknown service/,
  );
  assert.throws(
    () => parseArgs(['--tag', '2774e17', '--services', 'nope']),
    /Unknown service/,
  );
  assert.throws(() => parseArgs([]), /Nothing to deploy/);
});

test('rust services map plain image_tag to rust-<sha>, others unchanged', () => {
  const { updates } = parseArgs([
    '--tag', '8a39284',
    '--services', 'tenant-api,saas-api,tenant-admin,auth,downloads-sync',
  ]);
  assert.equal(updates.get('tenant-api'), 'rust-8a39284');
  assert.equal(updates.get('saas-api'), 'rust-8a39284');
  assert.equal(updates.get('auth'), 'rust-8a39284');
  assert.equal(updates.get('downloads-sync'), 'rust-8a39284');
  assert.equal(updates.get('tenant-admin'), '8a39284');
  // Idempotent: already-prefixed and --set forms stay single-prefixed.
  const again = parseArgs(['--set', 'tenant-api=rust-8a39284', '--set', 'saas-api=8a39284']);
  assert.equal(again.updates.get('tenant-api'), 'rust-8a39284');
  assert.equal(again.updates.get('saas-api'), 'rust-8a39284');
  assert.equal(validateTag('rust-8a39284'), 'rust-8a39284');
  const { env } = mergeStackEnv([], updates);
  assert.equal(env.find((i) => i.name === 'BACKEND_IMAGE_TAG').value, 'rust-8a39284');
  assert.equal(env.find((i) => i.name === 'PLATFORM_API_IMAGE_TAG').value, 'rust-8a39284');
  assert.equal(env.find((i) => i.name === 'ADMIN_IMAGE_TAG').value, '8a39284');
  assert.equal(env.find((i) => i.name === 'DOWNLOADS_SYNC_IMAGE_TAG').value, 'rust-8a39284');
});

test('merge preserves unrelated env and records previous tags', () => {
  const { env, changes, seeded } = mergeStackEnv(
    [
      { name: 'JWT_SECRET', value: 'keep-me' },
      { name: 'STOREFRONT_IMAGE_TAG', value: '39221f1' },
    ],
    new Map([['tenant-storefront', '2774e17']]),
  );
  assert.deepEqual(seeded, []);
  assert.equal(env.find((i) => i.name === 'JWT_SECRET').value, 'keep-me');
  assert.equal(
    env.find((i) => i.name === 'STOREFRONT_IMAGE_TAG').value,
    '2774e17',
  );
  assert.deepEqual(changes, [
    {
      service: 'tenant-storefront',
      varName: 'STOREFRONT_IMAGE_TAG',
      previous: '39221f1',
      next: '2774e17',
    },
  ]);
});

test('legacy IMAGE_TAG seeds missing per-service vars (no silent :latest)', () => {
  const { env, seeded } = mergeStackEnv(
    [{ name: 'IMAGE_TAG', value: 'abc1234' }],
    new Map([['tenant-api', '2774e17']]),
  );
  assert.ok(seeded.includes('STOREFRONT_IMAGE_TAG'));
  assert.equal(
    env.find((i) => i.name === 'STOREFRONT_IMAGE_TAG').value,
    'abc1234',
  );
  assert.equal(env.find((i) => i.name === 'BACKEND_IMAGE_TAG').value, 'rust-2774e17');
});

test('describeFetchError flattens the Node fetch cause chain', () => {
  const tls = new Error('self-signed certificate');
  tls.code = 'DEPTH_ZERO_SELF_SIGNED_CERT';
  const fetchFailed = new TypeError('fetch failed');
  fetchFailed.cause = tls;
  const message = describeFetchError(fetchFailed);
  assert.match(message, /fetch failed/);
  assert.match(message, /self-signed certificate/);
  assert.match(message, /DEPTH_ZERO_SELF_SIGNED_CERT/);
});

test('preflight never throws on an unresolvable host', async () => {
  const logged = [];
  // Not a parseable URL at all, so the lookup path throws inside preflight.
  // (The sandbox DNS answers even for .invalid names, so an unresolvable
  // hostname cannot be used to exercise this path here.)
  const result = await preflight('::bad-url::', (m) => logged.push(m));
  assert.equal(result, null);
  assert.match(logged.join('\n'), /DNS preflight warning/);
});

test('deploy retries network failures and does not retry HTTP errors', async () => {
  const okStack = {
    ok: true,
    json: async () => ({
      Name: 'ecomate-staging',
      EndpointId: 6,
      Env: [],
      GitConfig: { URL: 'https://github.com/MahmudulHasanRiaz/EcoMate', ReferenceName: 'refs/heads/main', ConfigHash: EXPECTED_SHA },
    }),
  };
  const okPut = { ok: true, text: async () => '' };

  // Transient network failure on the first GET, then success.
  let calls = 0;
  const flaky = async (url) => {
    calls += 1;
    if (calls === 1) {
      const err = new TypeError('fetch failed');
      err.cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9443'), {
        code: 'ECONNREFUSED',
      });
      throw err;
    }
    if (calls <= 2) return okStack;
    if (calls === 3) return okPut;
    if (String(url).endsWith('/api/stacks/51/file')) {
      return { ok: true, json: async () => ({ StackFileContent: composeFor('tenant-api') }) };
    }
    if (String(url).endsWith('/api/stacks/51')) return okStack;
    return rolloutMock(url, 'tenant-api', 'rust-2774e17');
  };
  await deploy({
    baseUrl: 'https://portainer.invalid.test',
    apiKey: 'test-key',
    stackId: '51',
    endpointId: '6',
    updates: new Map([['tenant-api', '2774e17']]),
    composeContent: composeFor('tenant-api'), expectedSha: EXPECTED_SHA,
    fetchImpl: flaky,
    log: () => {},
    sleep: () => Promise.resolve(),
  });
  assert.equal(calls, 8); // GET retry + PUT + post-redeploy stack/file proof reads + spec-grace services + services/tasks verify (#344)

  // HTTP 401 is not retried: exactly one fetch call, error names the status.
  let httpCalls = 0;
  const unauthorised = async () => {
    httpCalls += 1;
    return { ok: false, status: 401, text: async () => 'Unauthorized' };
  };
  await assert.rejects(
    deploy({
      baseUrl: 'https://portainer.invalid.test',
      apiKey: 'bad-key',
      stackId: '51',
      endpointId: '6',
      updates: new Map([['tenant-api', '2774e17']]),
      fetchImpl: unauthorised,
      log: () => {},
      sleep: () => Promise.resolve(),
    }),
    /HTTP 401/,
  );
  assert.equal(httpCalls, 1);
});

test('redeploy payload re-pulls and never prunes', () => {
  const payload = buildRedeployPayload([{ name: 'A', value: '1' }]);
  assert.equal(payload.RepullImageAndRedeploy, true);
  assert.equal(payload.Prune, false);
});

test('deploy refuses the wrong stack and sends merged env on the right one', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    const roll = rolloutMock(url, 'tenant-storefront', '2774e17');
    if (roll) return roll;
    if (String(url).endsWith('/api/stacks') && (init.method ?? 'GET') === 'GET') {
      return { ok: true, json: async () => [
        { Id: 7, Name: 'ecomate-staging', EndpointId: 2 },
        { Id: 51, Name: 'ecomate-staging', EndpointId: 6 },
      ] };
    }
    if (String(url).endsWith('/api/stacks/51/file')) {
      return { ok: true, json: async () => ({ StackFileContent: composeFor('tenant-storefront') }) };
    }
    if ((init.method ?? 'GET') === 'GET') {
      return {
        ok: true,
        json: async () => ({
          Name: 'ecomate-staging',
          EndpointId: 6,
          Env: [{ name: 'CLIENT_DOMAIN', value: 'example.test' }],
          GitConfig: { URL: 'https://github.com/MahmudulHasanRiaz/EcoMate', ReferenceName: 'refs/heads/main', ConfigHash: EXPECTED_SHA },
        }),
      };
    }
    return { ok: true, text: async () => '' };
  };
  const base = {
    baseUrl: 'https://portainer.example.test',
    apiKey: 'test-key',
    stackId: '51',
    endpointId: '6',
    updates: new Map([['tenant-storefront', '2774e17']]),
    composeContent: composeFor('tenant-storefront'), expectedSha: EXPECTED_SHA,
    fetchImpl,
    log: () => {},
  };
  await assert.rejects(
    deploy({ ...base, expectedStackName: 'ecomate-web' }),
    /Refusing to deploy/,
  );
  await deploy({ ...base, expectedStackName: 'ecomate-staging' });
  const put = calls.filter((c) => (c.init.method ?? 'GET') === 'PUT').at(-1);
  assert.match(put.url, /\/api\/stacks\/51\/git\/redeploy\?endpointId=6$/);
  const body = JSON.parse(put.init.body);
  assert.equal(body.RepullImageAndRedeploy, true);
  assert.equal(
    body.Env.find((i) => i.name === 'CLIENT_DOMAIN').value,
    'example.test',
  );
  assert.equal(
    body.Env.find((i) => i.name === 'STOREFRONT_IMAGE_TAG').value,
    '2774e17',
  );
});

test('imageHasTag matches exact tag, ignores digest', () => {
  assert.equal(imageHasTag('ghcr.io/x/backend:7e43a52@sha256:abc', '7e43a52'), true);
  assert.equal(imageHasTag('ghcr.io/x/backend:9efe2bc', '7e43a52'), false);
  assert.equal(imageHasTag(null, '7e43a52'), false);
});

test('verifyRollout fails when old task keeps serving past timeout', async () => {
  let t = 0;
  const fetchImpl = async (url) => {
    if (String(url).includes('/docker/services')) {
      return { ok: true, json: async () => [{ ID: 's1', Spec: { Name: 'ecomate-prod_tenant-api', TaskTemplate: { ContainerSpec: { Image: 'ghcr.io/x/backend:7e43a52' } } } }] };
    }
    return { ok: true, json: async () => [{ Status: { State: 'running' }, Spec: { ContainerSpec: { Image: 'ghcr.io/x/backend:9efe2bc' } } }] };
  };
  await assert.rejects(
    verifyRollout({
      fetchImpl, baseUrl: 'https://portainer.example.test', apiKey: 'k',
      endpointId: '6', stackName: 'ecomate-prod',
      changes: [{ service: 'tenant-api', next: '7e43a52' }],
      sleep: async (ms) => { t += ms; }, now: () => t,
      timeoutMs: 20000, intervalMs: 10000,
    }),
    /rollout not live.*old code may still be serving/,
  );
});

test('generic env-set: --env/--env-file parse, merge preserves, env-only deploy', async () => {
  const { envUpdates, updates } = parseArgs(['--env', 'DRIZZLE_SHADOW_ENABLED=true', '--env', 'EMPTY=']);
  assert.equal(updates.size, 0);
  assert.equal(envUpdates.get('DRIZZLE_SHADOW_ENABLED'), 'true');
  assert.equal(envUpdates.get('EMPTY'), '');
  assert.throws(() => parseArgs(['--env', 'NOEQUALS']), /NAME=VALUE/);
  const merged = mergeStackEnv(
    [{ name: 'JWT_SECRET', value: 'keep' }, { name: 'DRIZZLE_X', value: 'old' }],
    new Map(), new Map([['DRIZZLE_X', 'new'], ['DRIZZLE_Y', '1']]));
  assert.equal(merged.env.find((i) => i.name === 'JWT_SECRET').value, 'keep');
  assert.deepEqual(merged.envChanges, [
    { name: 'DRIZZLE_X', previous: 'old', next: 'new' },
    { name: 'DRIZZLE_Y', previous: null, next: '1' },
  ]);
  // env-only deploy: GET stack + PUT redeploy + compose proof reads,
  // no rollout poll (Deploy #343: proof runs even with no image change)
  let calls = 0;
  const fetchImpl = async (url, init = {}) => {
    calls += 1;
    if (String(url).endsWith('/api/stacks/51/file')) return { ok: true, json: async () => ({ StackFileContent: composeFor('tenant-api') }) };
    if ((init.method ?? 'GET') === 'GET') return { ok: true, json: async () => ({ Name: 'ecomate-staging', EndpointId: 6, Env: [], GitConfig: { URL: 'https://github.com/MahmudulHasanRiaz/EcoMate', ReferenceName: 'refs/heads/main', ConfigHash: EXPECTED_SHA } }) };
    const body = JSON.parse(init.body);
    assert.equal(body.Env.find((i) => i.name === 'DRIZZLE_X').value, 'new');
    return { ok: true, text: async () => '' };
  };
  const r = await deploy({ baseUrl: 'https://p.test', apiKey: 'k', stackId: '51', endpointId: '6',
    envUpdates: new Map([['DRIZZLE_X', 'new']]),
    composeContent: composeFor('tenant-api'), expectedSha: EXPECTED_SHA,
    fetchImpl, log: () => {}, sleep: () => Promise.resolve() });
  assert.equal(calls, 4);
  assert.equal(r.envChanges.length, 1);
});

test('digest pinning: --pin and --set tag@digest, strict validation', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const { updates } = parseArgs([
    '--tag', '2774e17', '--services', 'tenant-api,caddy',
    '--pin', `tenant-api=${digest}`,
  ]);
  assert.equal(updates.get('tenant-api'), `rust-2774e17@${digest}`);
  assert.equal(updates.get('caddy'), '2774e17'); // unpinned stays tag-only
  assert.equal(validateTag(`2774e17@${digest}`), `2774e17@${digest}`);
  const viaSet = parseArgs(['--set', `caddy=2774e17@${digest}`]);
  assert.equal(viaSet.updates.get('caddy'), `2774e17@${digest}`);
  assert.throws(() => validateTag('2774e17@sha256:xyz'), /Invalid image tag/);
  assert.throws(
    () => parseArgs(['--tag', '2774e17', '--services', 'caddy', '--pin', `tenant-api=${digest}`]),
    /not being deployed/,
  );
  assert.throws(
    () => parseArgs(['--tag', '2774e17', '--services', 'caddy', '--pin', 'caddy=sha256:xyz']),
    /invalid digest/,
  );
  assert.throws(
    () => parseArgs(['--set', `caddy=2774e17@${digest}`, '--pin', `caddy=${digest}`]),
    /already digest-pinned/,
  );
});

test('imageHasTag digest-pinned: exact digest required, tag alone fails', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const other = `sha256:${'b'.repeat(64)}`;
  assert.equal(imageHasTag(`ghcr.io/x/backend:2774e17@${digest}`, `2774e17@${digest}`), true);
  assert.equal(imageHasTag(`ghcr.io/x/backend@${digest}`, `2774e17@${digest}`), true);
  assert.equal(imageHasTag(`ghcr.io/x/backend:2774e17@${other}`, `2774e17@${digest}`), false);
  assert.equal(imageHasTag('ghcr.io/x/backend:2774e17', `2774e17@${digest}`), false);
});

test('imageMatchesWant: Swarm digest renderings match desired pin', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const other = `sha256:${'b'.repeat(64)}`;
  const want = `ghcr.io/x/backend:rust-2774e17@${digest}`;
  assert.equal(imageMatchesWant(want, want), true);
  // Swarm drops the tag when digest-pinned.
  assert.equal(imageMatchesWant(`ghcr.io/x/backend@${digest}`, want), true);
  assert.equal(imageMatchesWant(`ghcr.io/x/backend@${other}`, want), false);
  assert.equal(imageMatchesWant('ghcr.io/x/backend:rust-2774e17', want), false);
  assert.equal(imageMatchesWant(`ghcr.io/x/other@${digest}`, want), false);
  // Unpinned desired: Swarm-appended digest still matches tag.
  assert.equal(imageMatchesWant(
    `ghcr.io/x/backend:rust-2774e17@${digest}`,
    'ghcr.io/x/backend:rust-2774e17'), true);
  assert.equal(imageMatchesWant(
    'ghcr.io/x/backend:rust-0000000',
    'ghcr.io/x/backend:rust-2774e17'), false);
});

test('legacy IMAGE_TAG digest is never seeded across services', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const { env } = mergeStackEnv(
    [{ name: 'IMAGE_TAG', value: `abc1234@${digest}` }],
    new Map([['tenant-api', '2774e17']]),
  );
  assert.equal(env.find((i) => i.name === 'STOREFRONT_IMAGE_TAG').value, 'abc1234');
  assert.equal(env.find((i) => i.name === 'PLATFORM_API_IMAGE_TAG').value, 'rust-abc1234');
});


test('deploy heals stale stack git ref to main before redeploy (Deploy #341)', async () => {
  const calls = [];
  let stackGets = 0;
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/docker/tasks')) {
      return { ok: true, json: async () => [{ CreatedAt: new Date().toISOString(), Status: { State: 'complete', ContainerStatus: { ExitCode: 0 } }, Spec: { ContainerSpec: { Image: 'ghcr.io/x/ecomate-db-migrate:rust-2774e17' } } }] };
    }
    const roll = rolloutMock(url, 'db-migrate', 'rust-2774e17', 'ecomate-db-migrate');
    if (roll) return roll;
    if (String(url).endsWith('/api/stacks/51/file')) {
      return { ok: true, json: async () => ({ StackFileContent: composeFor('db-migrate') }) };
    }
    if ((init.method ?? 'GET') === 'GET') {
      stackGets += 1;
      return { ok: true, json: async () => ({
        Name: 'ecomate-staging', EndpointId: 6,
        Env: [{ name: 'JWT_SECRET', value: 'keep' }],
        AutoUpdate: { Interval: '5m', Webhook: 'wh' },
        GitConfig: {
          URL: 'https://github.com/MahmudulHasanRiaz/EcoMate',
          ReferenceName: stackGets === 1 ? 'refs/heads/feat/rust-backend' : 'refs/heads/main',
          ConfigHash: EXPECTED_SHA,
          Authentication: { Username: 'git-user', Password: '' },
        },
      }) };
    }
    return { ok: true, json: async () => ({}), text: async () => '' };
  };
  await deploy({
    baseUrl: 'https://p.test', apiKey: 'k', stackId: '51', endpointId: '6',
    updates: new Map([['db-migrate', '2774e17']]),
    composeContent: composeFor('db-migrate'), expectedSha: EXPECTED_SHA,
    fetchImpl, log: () => {}, sleep: () => Promise.resolve(),
  });
  const gitUpdate = calls.find((c) => /\/api\/stacks\/51\/git\?endpointId=6$/.test(c.url));
  assert.ok(gitUpdate, 'git config update call sent');
  const body = JSON.parse(gitUpdate.init.body);
  assert.equal(body.RepositoryReferenceName, 'refs/heads/main');
  assert.equal(body.Env.find((i) => i.name === 'JWT_SECRET').value, 'keep');
  assert.equal(body.Env.find((i) => i.name === 'DB_MIGRATE_IMAGE_TAG').value, 'rust-2774e17');
  assert.deepEqual(body.AutoUpdate, { Interval: '5m', Webhook: 'wh' });
  // Existing git auth preserved: username sent, empty password = keep stored.
  assert.equal(body.RepositoryAuthentication, true);
  assert.equal(body.RepositoryUsername, 'git-user');
  assert.equal(body.RepositoryPassword, '');
  const redeploy = calls.find((c) => c.url.includes('/git/redeploy'));
  assert.equal(JSON.parse(redeploy.init.body).RepositoryReferenceName, 'refs/heads/main');
});

test('verifyRollout accepts completed one-shot db-migrate task, rejects failed', async () => {
  const mk = (state, exitCode) => async (url) => {
    if (String(url).includes('/docker/services')) {
      return { ok: true, json: async () => [{ ID: 's1', Spec: { Name: 'ecomate-staging_db-migrate', TaskTemplate: { ContainerSpec: { Image: 'ghcr.io/x/ecomate-db-migrate:rust-2774e17' } } } }] };
    }
    assert.ok(!decodeURIComponent(String(url)).includes('desired-state'),
      'one-shot task query must not filter desired-state=running');
    return { ok: true, json: async () => [{
      CreatedAt: new Date().toISOString(),
      Status: { State: state, ContainerStatus: { ExitCode: exitCode } },
      Spec: { ContainerSpec: { Image: 'ghcr.io/x/ecomate-db-migrate:rust-2774e17' } },
    }] };
  };
  const base = {
    baseUrl: 'https://p.test', apiKey: 'k', endpointId: '6',
    stackName: 'ecomate-staging',
    changes: [{ service: 'db-migrate', next: 'rust-2774e17' }],
    sleep: () => Promise.resolve(), timeoutMs: 1000, intervalMs: 1,
  };
  assert.equal(await verifyRollout({ ...base, fetchImpl: mk('complete', 0) }), true);
  await assert.rejects(
    verifyRollout({ ...base, fetchImpl: mk('failed', 1) }),
    /db-migrate.*exit code 1/,
  );
});

test('redeploy payload carries stored git auth (Deploy #342 anonymous clone)', () => {
  const payload = buildRedeployPayload([{ name: 'A', value: '1' }], 'refs/heads/main',
    { Authentication: { Username: 'git-user', Password: '' } });
  assert.equal(payload.RepositoryAuthentication, true);
  assert.equal(payload.RepositoryUsername, 'git-user');
  assert.equal(payload.RepositoryPassword, '');
  const anon = buildRedeployPayload([], 'refs/heads/main', null);
  assert.equal(anon.RepositoryAuthentication, false);
});

test('composeDefinesService matches service-level keys only', () => {
  const compose = 'services:\n  db-migrate:\n    image: ghcr.io/x/backend:rust-2774e17\n  tenant-api:\n    depends_on:\n      db-migrate:\n        condition: service_completed_successfully\n';
  assert.equal(composeDefinesService(compose, 'db-migrate'), true);
  assert.equal(composeDefinesService(compose, 'downloads-sync'), false);
  assert.equal(composeDefinesService(null, 'db-migrate'), false);
  assert.equal(buildStackFilePayload([], compose).Prune, true, 'full compose is authoritative (#344)');
});

test('deploy falls back to direct stack-file update when git pull unproven (#342)', async () => {
  const calls = [];
  const compose = 'services:\n  db-migrate:\n    image: ghcr.io/x/ecomate-db-migrate:${DB_MIGRATE_IMAGE_TAG:-latest}\n';
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/docker/tasks')) {
      return { ok: true, json: async () => [{ CreatedAt: new Date().toISOString(), Status: { State: 'complete', ContainerStatus: { ExitCode: 0 } }, Spec: { ContainerSpec: { Image: 'ghcr.io/x/ecomate-db-migrate:rust-2774e17' } } }] };
    }
    const roll = rolloutMock(url, 'db-migrate', 'rust-2774e17', 'ecomate-db-migrate');
    if (roll) return roll;
    if (String(url).endsWith('/api/stacks/51/file')) {
      // Cached OLD compose: no db-migrate service.
      return { ok: true, json: async () => ({ StackFileContent: 'services:\n  tenant-api:\n    image: ghcr.io/x/backend:rust-2774e17\n' }) };
    }
    if ((init.method ?? 'GET') === 'GET') {
      return { ok: true, json: async () => ({
        Name: 'ecomate-staging', EndpointId: 6, Env: [],
        GitConfig: { URL: 'https://github.com/MahmudulHasanRiaz/EcoMate', ReferenceName: 'refs/heads/main', ConfigHash: '01efe6e000000000000000000000000000000000', Authentication: { Username: 'git-user', Password: '' } },
      }) };
    }
    return { ok: true, json: async () => ({}), text: async () => '' };
  };
  await deploy({
    baseUrl: 'https://p.test', apiKey: 'k', stackId: '51', endpointId: '6',
    updates: new Map([['db-migrate', '2774e17']]),
    composeContent: compose, expectedSha: '2774e17aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    fetchImpl, log: () => {}, sleep: () => Promise.resolve(),
  });
  const redeploy = calls.find((c) => c.url.includes('/git/redeploy'));
  assert.equal(JSON.parse(redeploy.init.body).RepositoryAuthentication, true);
  assert.equal(JSON.parse(redeploy.init.body).RepositoryUsername, 'git-user');
  const filePut = calls.find((c) => /\/api\/stacks\/51\?endpointId=6$/.test(c.url) && c.init.method === 'PUT');
  assert.ok(filePut, 'direct stack-file update sent');
  const body = JSON.parse(filePut.init.body);
  assert.equal(body.StackFileContent, compose);
  assert.equal(body.Prune, true);
  assert.equal(body.Env.find((i) => i.name === 'DB_MIGRATE_IMAGE_TAG').value, 'rust-2774e17');
});

test('deploy refuses when git pull unproven and no compose fallback given', async () => {
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith('/api/stacks/51/file')) {
      return { ok: true, json: async () => ({ StackFileContent: 'services:\n  tenant-api:\n    image: ghcr.io/x/backend:rust-2774e17\n' }) };
    }
    if ((init.method ?? 'GET') === 'GET') {
      return { ok: true, json: async () => ({
        Name: 'ecomate-staging', EndpointId: 6, Env: [],
        GitConfig: { URL: 'https://github.com/MahmudulHasanRiaz/EcoMate', ReferenceName: 'refs/heads/main', ConfigHash: '01efe6e000000000000000000000000000000000' },
      }) };
    }
    return { ok: true, json: async () => ({}), text: async () => '' };
  };
  await assert.rejects(deploy({
    baseUrl: 'https://p.test', apiKey: 'k', stackId: '51', endpointId: '6',
    updates: new Map([['db-migrate', '2774e17']]),
    expectedSha: '2774e17aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    fetchImpl, log: () => {}, sleep: () => Promise.resolve(),
  }), /did not apply the new compose/);
});

// Deploy #343 scenario: db-migrate deploy where the caller controls the
// pulled configHash, the expected SHA and the stored stack file.
async function deploy343Scenario({ pulledHash, expectedSha, fileContent, composeContent }) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/docker/tasks')) {
      return { ok: true, json: async () => [{ CreatedAt: new Date().toISOString(), Status: { State: 'complete', ContainerStatus: { ExitCode: 0 } }, Spec: { ContainerSpec: { Image: 'ghcr.io/x/ecomate-db-migrate:rust-2774e17' } } }] };
    }
    const roll = rolloutMock(url, 'db-migrate', 'rust-2774e17', 'ecomate-db-migrate');
    if (roll) return roll;
    if (String(url).endsWith('/api/stacks/51/file')) {
      return { ok: true, json: async () => ({ StackFileContent: fileContent }) };
    }
    if ((init.method ?? 'GET') === 'GET') {
      return { ok: true, json: async () => ({
        Name: 'ecomate-staging', EndpointId: 6, Env: [],
        GitConfig: { URL: 'https://github.com/MahmudulHasanRiaz/EcoMate', ReferenceName: 'refs/heads/main', ConfigHash: pulledHash },
      }) };
    }
    return { ok: true, json: async () => ({}), text: async () => '' };
  };
  await deploy({
    baseUrl: 'https://p.test', apiKey: 'k', stackId: '51', endpointId: '6',
    updates: new Map([['db-migrate', '2774e17']]),
    composeContent, expectedSha,
    fetchImpl, log: () => {}, sleep: () => Promise.resolve(),
  });
  return calls.filter((c) => /\/api\/stacks\/51\?endpointId=6$/.test(c.url) && c.init.method === 'PUT');
}

test('configHashMatches: unknown/missing/short is never proven (#343)', () => {
  assert.equal(configHashMatches('598227b', null), false);
  assert.equal(configHashMatches(null, EXPECTED_SHA), false);
  assert.equal(configHashMatches(undefined, undefined), false);
  assert.equal(configHashMatches('', EXPECTED_SHA), false);
  assert.equal(configHashMatches('2774e1', EXPECTED_SHA), false);
  assert.equal(configHashMatches('598227b000000000000000000000000000000000', EXPECTED_SHA), false);
  assert.equal(configHashMatches('2774e17', EXPECTED_SHA), true);
  assert.equal(configHashMatches(EXPECTED_SHA, '2774e17'), true);
  assert.equal(configHashMatches(EXPECTED_SHA.toUpperCase(), EXPECTED_SHA), true);
});

test('unknown expected + stale configHash still direct-applies compose (#343)', async () => {
  // Exact #343 shape: older image_tag dispatched, expected unknown,
  // configHash stuck at 598227b, stack file even contains the service.
  const direct = await deploy343Scenario({
    pulledHash: '598227b',
    expectedSha: null,
    fileContent: composeFor('db-migrate'),
    composeContent: composeFor('db-migrate'),
  });
  assert.equal(direct.length, 1, 'direct stack-file update sent despite unknown expected');
});

test('missing pulled hash direct-applies; proven hash+file does not (#343)', async () => {
  const missingHash = await deploy343Scenario({
    pulledHash: null,
    expectedSha: EXPECTED_SHA,
    fileContent: composeFor('db-migrate'),
    composeContent: composeFor('db-migrate'),
  });
  assert.equal(missingHash.length, 1);
  const proven = await deploy343Scenario({
    pulledHash: EXPECTED_SHA,
    expectedSha: EXPECTED_SHA,
    fileContent: composeFor('db-migrate'),
    composeContent: composeFor('db-migrate'),
  });
  assert.equal(proven.length, 0, 'no direct apply when hash and stack file prove compose');
});

test('hash matches but stack file missing service direct-applies (#343 OR)', async () => {
  const direct = await deploy343Scenario({
    pulledHash: EXPECTED_SHA,
    expectedSha: EXPECTED_SHA,
    fileContent: composeFor('tenant-api'),
    composeContent: composeFor('db-migrate'),
  });
  assert.equal(direct.length, 1);
  const unreadable = await deploy343Scenario({
    pulledHash: EXPECTED_SHA,
    expectedSha: EXPECTED_SHA,
    fileContent: null,
    composeContent: composeFor('db-migrate'),
  });
  assert.equal(unreadable.length, 1, 'unreadable stack file is unproven, never bypass');
});

test('unknown expected without compose fallback refuses, never bypasses (#343)', async () => {
  await assert.rejects(deploy343Scenario({
    pulledHash: '598227b',
    expectedSha: null,
    fileContent: composeFor('db-migrate'),
    composeContent: null,
  }), /did not apply the new compose/);
});

test('mergeStackEnv collapses duplicate env names, last wins (#344)', () => {
  const { env } = mergeStackEnv(
    [{ name: 'BACKEND_IMAGE_TAG', value: 'rust-01efe6e' },
     { name: 'BACKEND_IMAGE_TAG', value: 'rust-c2050c6' },
     { name: 'OTHER', value: 'x' }],
    new Map([['tenant-api', 'b999b7e']]),
  );
  const tags = env.filter((i) => i.name === 'BACKEND_IMAGE_TAG');
  assert.equal(tags.length, 1, 'exactly one BACKEND_IMAGE_TAG sent');
  assert.equal(tags[0].value, 'rust-b999b7e');
});

test('PUT accepted but specs unchanged escalates via Docker API (#344)', async () => {
  const calls = [];
  let tenantImage = 'ghcr.io/x/ecomate-tenant-api:rust-01efe6e';
  let migrateCreated = false;
  const compose = [
    'services:',
    '  db-migrate:',
    '    image: ghcr.io/x/ecomate-db-migrate:${DB_MIGRATE_IMAGE_TAG:-latest}',
    '    command: ["all"]',
    '    environment:',
    '      DEPLOYMENT_ENV: ${DEPLOYMENT_ENV:-staging}',
    '  tenant-api:',
    '    image: ghcr.io/x/ecomate-tenant-api:${BACKEND_IMAGE_TAG:-latest}',
    '',
  ].join('\n');
  const fetchImpl = async (url, init = {}) => {
    const u = String(url); const method = init.method ?? 'GET';
    calls.push({ url: u, init });
    if (u.includes('/docker/tasks')) {
      return { ok: true, json: async () => [
        { CreatedAt: new Date().toISOString(), Status: { State: 'complete', ContainerStatus: { ExitCode: 0 } }, Spec: { ContainerSpec: { Image: 'ghcr.io/x/ecomate-db-migrate:rust-b999b7e' } } },
        { Status: { State: 'running' }, Spec: { ContainerSpec: { Image: tenantImage } } },
      ] };
    }
    if (u.endsWith('/docker/services') && method === 'GET') {
      const list = [{ ID: 'svc-api', Version: { Index: 7 }, Spec: { Name: 'ecomate-staging_tenant-api', TaskTemplate: { ContainerSpec: { Image: tenantImage } } } }];
      if (migrateCreated) list.push({ ID: 'svc-mig', Version: { Index: 1 }, Spec: { Name: 'ecomate-staging_db-migrate', TaskTemplate: { ContainerSpec: { Image: 'ghcr.io/x/ecomate-db-migrate:rust-b999b7e', Args: ['all'], Env: ['DEPLOYMENT_ENV=staging'] } } } });
      return { ok: true, json: async () => list };
    }
    if (u.includes('/docker/services/svc-api/update')) {
      tenantImage = JSON.parse(init.body).TaskTemplate.ContainerSpec.Image;
      return { ok: true, json: async () => ({}), text: async () => '' };
    }
    if (u.endsWith('/docker/services/svc-api')) {
      return { ok: true, json: async () => ({ ID: 'svc-api', Version: { Index: 7 }, Spec: { Name: 'ecomate-staging_tenant-api', TaskTemplate: { ForceUpdate: 3, ContainerSpec: { Image: tenantImage, Env: ['A=1'] } } } }) };
    }
    if (u.endsWith('/docker/services/create')) {
      migrateCreated = true;
      return { ok: true, json: async () => ({ ID: 'svc-mig' }), text: async () => '' };
    }
    if (u.endsWith('/docker/networks')) {
      return { ok: true, json: async () => [{ Id: 'net1', Name: 'ecomate-staging_ecomate-network' }] };
    }
    if (u.endsWith('/api/stacks/51/file')) {
      return { ok: true, json: async () => ({ StackFileContent: compose }) };
    }
    if (method === 'GET') {
      return { ok: true, json: async () => ({
        Name: 'ecomate-staging', EndpointId: 6,
        Env: [{ name: 'DEPLOYMENT_ENV', value: 'staging' }],
        GitConfig: { URL: 'https://github.com/MahmudulHasanRiaz/EcoMate', ReferenceName: 'refs/heads/main', ConfigHash: '598227b3a58b65f726dd8970f83956746b31a7f4', Authentication: { Username: 'git-user', Password: '' } },
      }) };
    }
    return { ok: true, json: async () => ({ Status: 1, Env: [] }), text: async () => '' };
  };
  await deploy({
    baseUrl: 'https://p.test', apiKey: 'k', stackId: '51', endpointId: '6',
    updates: new Map([['db-migrate', 'b999b7e'], ['tenant-api', 'b999b7e']]),
    composeContent: compose,
    expectedSha: '3597663c26b5e03e879fd413d0a773bf147a1d12',
    fetchImpl, log: () => {}, sleep: () => Promise.resolve(), specGraceMs: 0,
  });
  const update = calls.find((c) => c.url.includes('/docker/services/svc-api/update?version=7'));
  assert.ok(update, 'existing service spec updated via Docker API');
  assert.equal(JSON.parse(update.init.body).TaskTemplate.ContainerSpec.Image,
    'ghcr.io/x/ecomate-tenant-api:rust-b999b7e');
  assert.deepEqual(JSON.parse(update.init.body).TaskTemplate.ContainerSpec.Env, ['A=1'], 'spec preserved');
  const create = calls.find((c) => c.url.endsWith('/docker/services/create'));
  assert.ok(create, 'missing db-migrate created via Docker API');
  const spec = JSON.parse(create.init.body);
  assert.equal(spec.Name, 'ecomate-staging_db-migrate');
  assert.equal(spec.TaskTemplate.ContainerSpec.Image, 'ghcr.io/x/ecomate-db-migrate:rust-b999b7e');
  assert.deepEqual(spec.TaskTemplate.ContainerSpec.Args, ['all']); // #346: command=Args, Command is entrypoint
  assert.equal(spec.TaskTemplate.ContainerSpec.Command, undefined);
  assert.ok(spec.TaskTemplate.ContainerSpec.Env.includes('DEPLOYMENT_ENV=staging'));
  assert.equal(spec.TaskTemplate.RestartPolicy.Condition, 'none');
});

// Deploy #345: configured stack id pointed at a stack with no GitConfig
// while the real ecomate-staging (id 51, KVM4 endpoint 6) existed.
// Resolution must be by exact name+endpoint from the stack list.
import { resolveStack } from './portainer-deploy.mjs';

test('resolveStack picks exact name+endpoint among many stacks', () => {
  const stacks = [
    { Id: 7, Name: 'ecomate-staging', EndpointId: 2 },
    { Id: 51, Name: 'ecomate-staging', EndpointId: 6 },
    { Id: 52, Name: 'ecomate-prod', EndpointId: 6 },
    { Id: 9, Name: 'ecomate-staging-old', EndpointId: 6 },
  ];
  assert.equal(resolveStack(stacks, 'ecomate-staging', '6').Id, 51);
  assert.equal(resolveStack(stacks, 'ecomate-prod', 6).Id, 52);
});

test('resolveStack fails closed on ambiguous or missing stack', () => {
  const dup = [
    { Id: 51, Name: 'ecomate-staging', EndpointId: 6 },
    { Id: 77, Name: 'ecomate-staging', EndpointId: 6 },
  ];
  assert.throws(() => resolveStack(dup, 'ecomate-staging', 6), /ambiguous.*51.*77/s);
  assert.throws(() => resolveStack(dup, 'ecomate-prod', 6), /no stack named "ecomate-prod" on endpoint 6/);
  assert.throws(() => resolveStack([], 'ecomate-staging', 6), /no stack/);
  assert.throws(() => resolveStack(null, 'ecomate-staging', 6), /no stack/);
});

test('deploy resolves wrong configured id by name+endpoint and file-stack (no GitConfig) deploys via direct PUT', async () => {
  const calls = [];
  const compose = composeFor('tenant-api');
  const fetchImpl = async (url, init = {}) => {
    const u = String(url); const method = init.method ?? 'GET';
    calls.push({ url: u, method });
    if (u.endsWith('/api/stacks') && method === 'GET') {
      return { ok: true, json: async () => [
        { Id: 7, Name: 'ecomate-staging', EndpointId: 2 },
        { Id: 51, Name: 'ecomate-staging', EndpointId: 6 },
        { Id: 52, Name: 'ecomate-prod', EndpointId: 6 },
      ] };
    }
    if (u.includes('/docker/tasks')) {
      return { ok: true, json: async () => [{ Status: { State: 'running' }, Spec: { ContainerSpec: { Image: 'ghcr.io/x/backend:rust-2774e17' } } }] };
    }
    if (u.endsWith('/docker/services')) {
      return { ok: true, json: async () => [{ ID: 'svc1', Spec: { Name: 'ecomate-staging_tenant-api', TaskTemplate: { ContainerSpec: { Image: 'ghcr.io/x/backend:rust-2774e17' } } } }] };
    }
    if (u.endsWith('/api/stacks/51/file')) {
      return { ok: true, json: async () => ({ StackFileContent: compose }) };
    }
    if (u.endsWith('/api/stacks/51') && method === 'GET') {
      // No GitConfig: #344 direct PUT converted it to a file stack.
      return { ok: true, json: async () => ({ Id: 51, Name: 'ecomate-staging', EndpointId: 6, Env: [] }) };
    }
    return { ok: true, json: async () => ({ Status: 1, Env: [] }), text: async () => '' };
  };
  await deploy({
    baseUrl: 'https://p.test', apiKey: 'k', stackId: '7', endpointId: '6',
    expectedStackName: 'ecomate-staging',
    updates: new Map([['tenant-api', 'rust-2774e17']]),
    composeContent: compose, expectedSha: EXPECTED_SHA,
    fetchImpl, log: () => {}, sleep: () => Promise.resolve(), specGraceMs: 0,
  });
  assert.ok(!calls.some((c) => c.url.includes('/api/stacks/7')), 'never touches wrong stack 7');
  assert.ok(calls.some((c) => c.url.includes('/api/stacks/51?endpointId=6') && c.method === 'PUT'),
    'direct stack-file PUT on resolved stack 51');
  assert.ok(!calls.some((c) => c.url.includes('/git/redeploy')), 'no git redeploy without GitConfig');
});

test('deploy with no GitConfig and no compose content still refuses', async () => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith('/api/stacks')) return { ok: true, json: async () => [{ Id: 51, Name: 'ecomate-staging', EndpointId: 6 }] };
    return { ok: true, json: async () => ({ Id: 51, Name: 'ecomate-staging', EndpointId: 6, Env: [] }) };
  };
  await assert.rejects(deploy({
    baseUrl: 'https://p.test', apiKey: 'k', stackId: '51', endpointId: '6',
    expectedStackName: 'ecomate-staging',
    updates: new Map([['tenant-api', 'rust-2774e17']]),
    fetchImpl, log: () => {}, sleep: () => Promise.resolve(),
  }), /no GitConfig/);
});

test('Deploy #346: compose repo wins, command is Args not entrypoint', async () => {
  const { escalateSpecs, composeServiceBlock, desiredImage } = await import('./portainer-deploy.mjs');
  const compose = [
    'services:',
    '  db-migrate:',
    '    image: ghcr.io/owner/ecomate-db-migrate:${DB_MIGRATE_IMAGE_TAG:-latest}',
    '    command: ["all"]',
    '    environment:',
    '      DEPLOYMENT_ENV: staging',
    '  downloads-sync:',
    '    image: ghcr.io/owner/ecomate-downloads-sync:${DOWNLOADS_SYNC_IMAGE_TAG:-latest}',
    '    environment:',
    '      DOWNLOADS_SYNC_INTERVAL_SECONDS: "300"',
    '',
  ].join('\n');
  const env = [
    { name: 'DB_MIGRATE_IMAGE_TAG', value: 'rust-2774e17' },
    { name: 'DOWNLOADS_SYNC_IMAGE_TAG', value: 'rust-2774e17' },
  ];
  assert.equal(
    desiredImage({ service: 'downloads-sync', next: 'rust-2774e17' },
      composeServiceBlock(compose, 'downloads-sync'), env, 'python:3.12-alpine'),
    'ghcr.io/owner/ecomate-downloads-sync:rust-2774e17');
  const updates = []; const creates = [];
  const services = [{
    ID: 'dl1',
    Spec: { Name: 'ecomate-staging_downloads-sync', TaskTemplate: { ContainerSpec: {
      Image: 'python:3.12-alpine', Command: ['python', '-c', 'sync'], Env: ['OLD=1'],
    } } },
  }];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/docker/services') && !init.method) return { ok: true, json: async () => services };
    if (u.endsWith('/docker/services/dl1')) return { ok: true, json: async () => ({ ID: 'dl1', Version: { Index: 7 }, Spec: services[0].Spec }) };
    if (u.includes('/docker/services/dl1/update')) { updates.push(JSON.parse(init.body)); return { ok: true, json: async () => ({}) }; }
    if (u.endsWith('/docker/networks')) return { ok: true, json: async () => [{ Name: 'ecomate-staging_ecomate-network', Id: 'net1' }] };
    if (u.endsWith('/docker/services/create')) { creates.push(JSON.parse(init.body)); return { ok: true, json: async () => ({}) }; }
    throw new Error(`unexpected ${u}`);
  };
  await escalateSpecs({
    fetchImpl, baseUrl: 'https://p.test', apiKey: 'k', endpointId: '6',
    stackName: 'ecomate-staging',
    changes: [
      { service: 'db-migrate', next: 'rust-2774e17' },
      { service: 'downloads-sync', next: 'rust-2774e17' },
    ],
    env, composeContent: compose, graceMs: 0, sleep: () => Promise.resolve(),
  });
  // downloads: repo from compose (never python:rust-…), stale python
  // entrypoint cleared, compose env merged.
  const dl = updates[0].TaskTemplate.ContainerSpec;
  assert.equal(dl.Image, 'ghcr.io/owner/ecomate-downloads-sync:rust-2774e17');
  assert.equal(dl.Command, undefined);
  assert.ok(dl.Env.includes('DOWNLOADS_SYNC_INTERVAL_SECONDS=300'));
  // db-migrate create: ["all"] is Args; Command (entrypoint) untouched.
  const mig = creates[0].TaskTemplate.ContainerSpec;
  assert.equal(mig.Image, 'ghcr.io/owner/ecomate-db-migrate:rust-2774e17');
  assert.deepEqual(mig.Args, ['all']);
  assert.equal(mig.Command, undefined);
  assert.ok(mig.Env.includes('DEPLOYMENT_ENV=staging'));
});

test('verifyRollout ignores stale failed one-shot task from previous deploy (#346)', async () => {
  let polls = 0;
  const fetchImpl = async (url) => {
    if (String(url).includes('/docker/services')) {
      return { ok: true, json: async () => [{ ID: 's1', Spec: { Name: 'ecomate-staging_db-migrate', TaskTemplate: { ContainerSpec: { Image: 'ghcr.io/x/ecomate-db-migrate:rust-2774e17', Args: ['all'] } } } }] };
    }
    polls += 1;
    const fresh = polls > 1;
    return { ok: true, json: async () => [
      { CreatedAt: '2026-12-28T09:00:00Z', Status: { State: 'failed', ContainerStatus: { ExitCode: 127 } }, Spec: { ContainerSpec: { Image: 'ghcr.io/x/ecomate-db-migrate:rust-2774e17' } } },
      ...(fresh ? [{ CreatedAt: new Date().toISOString(), Status: { State: 'complete', ContainerStatus: { ExitCode: 0 } }, Spec: { ContainerSpec: { Image: 'ghcr.io/x/ecomate-db-migrate:rust-2774e17' } } }] : []),
    ] };
  };
  assert.equal(await verifyRollout({
    fetchImpl, baseUrl: 'https://p.test', apiKey: 'k', endpointId: '6',
    stackName: 'ecomate-staging',
    changes: [{ service: 'db-migrate', next: 'rust-2774e17' }],
    sleep: () => Promise.resolve(), timeoutMs: 5000, intervalMs: 1,
  }), true);
});

test('saas-api/tenant-api deploy force-includes auth (impersonation 404 skew)', () => {
  assert.equal(parseArgs(['--tag','2774e17','--services','saas-api']).updates.get('auth'),'rust-2774e17');
  assert.equal(parseArgs(['--set','tenant-api=2774e17']).updates.get('auth'),'rust-2774e17');
  assert.equal(parseArgs(['--tag','2774e17','--services','tenant-admin,tenant-storefront']).updates.has('auth'),false);
  assert.equal(parseArgs(['--tag','2774e17','--services','auth']).updates.get('auth'),'rust-2774e17');
});

test('backend deploy force-includes db-migrate (#353), frontend/env do not', () => {
  assert.equal(parseArgs(['--tag','2774e17','--services','tenant-api,tenant-worker']).updates.get('db-migrate'),'rust-2774e17');
  assert.equal(parseArgs(['--set','saas-api=2774e17']).updates.get('db-migrate'),'rust-2774e17');
  assert.equal(parseArgs(['--tag','2774e17','--services','tenant-admin,tenant-storefront']).updates.has('db-migrate'),false);
  assert.equal(parseArgs(['--env','X=1']).updates.size,0);
  assert.throws(()=>parseArgs(['--set','tenant-api=2774e17','--set','saas-api=957e35c']),/include auth/);
  const digest='sha256:'+'c'.repeat(64);
  assert.equal(parseArgs(['--tag','2774e17','--services','tenant-api','--pin',`db-migrate=${digest}`]).updates.get('db-migrate'),`rust-2774e17@${digest}`);
});

test('empty ACME_EMAIL heals to ops default, never expands empty', () => {
  const { env } = mergeStackEnv([{name:'ACME_EMAIL',value:''}], new Map());
  assert.equal(env.find((i)=>i.name==='ACME_EMAIL').value,'commerciansbd@gmail.com');
  const set = mergeStackEnv([], new Map(), new Map([['ACME_EMAIL','']]));
  assert.equal(set.env.find((i)=>i.name==='ACME_EMAIL').value,'commerciansbd@gmail.com');
  const keep = mergeStackEnv([{name:'ACME_EMAIL',value:'ops@example.com'}], new Map());
  assert.equal(keep.env.find((i)=>i.name==='ACME_EMAIL').value,'ops@example.com');
  assert.equal(resolveEnvTemplate('${ACME_EMAIL:-commerciansbd@gmail.com}',[{name:'ACME_EMAIL',value:''}]),'commerciansbd@gmail.com');
});

test('Deploy #433: unchanged db-migrate digest is force re-run, not left taskless', async () => {
  const { escalateSpecs } = await import('./portainer-deploy.mjs');
  const compose = [
    'services:',
    '  db-migrate:',
    '    image: ghcr.io/owner/ecomate-db-migrate:${DB_MIGRATE_IMAGE_TAG:-latest}',
    '    command: ["all"]',
    '    environment:',
    '      DEPLOYMENT_ENV: staging',
    '',
  ].join('\n');
  const tag = 'rust-54e52e2@sha256:' + '9'.repeat(64);
  const services = [{
    ID: 'mig1',
    Spec: { Name: 'ecomate-staging_db-migrate', TaskTemplate: {
      ForceUpdate: 3,
      ContainerSpec: {
        Image: `ghcr.io/owner/ecomate-db-migrate:${tag}`,
        Args: ['all'], Env: ['DEPLOYMENT_ENV=staging'],
      },
    } },
  }];
  const updates = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/docker/services') && !init.method) return { ok: true, json: async () => services };
    if (u.endsWith('/docker/services/mig1')) return { ok: true, json: async () => ({ ID: 'mig1', Version: { Index: 9 }, Spec: structuredClone(services[0].Spec) }) };
    if (u.includes('/docker/services/mig1/update')) { updates.push(JSON.parse(init.body)); return { ok: true, json: async () => ({}) }; }
    throw new Error(`unexpected ${u}`);
  };
  const { escalated } = await escalateSpecs({
    fetchImpl, baseUrl: 'https://p.test', apiKey: 'k', endpointId: '6',
    stackName: 'ecomate-staging',
    changes: [{ service: 'db-migrate', previous: tag, next: tag }],
    env: [{ name: 'DB_MIGRATE_IMAGE_TAG', value: tag }],
    composeContent: compose,
    // Grace must not be waited out for an identical spec.
    graceMs: 60000, intervalMs: 1,
    sleep: () => { throw new Error('must not sleep in spec grace'); },
  });
  assert.deepEqual(escalated, ['db-migrate']);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].TaskTemplate.ForceUpdate, 4);
  assert.equal(updates[0].TaskTemplate.ContainerSpec.Image,
    `ghcr.io/owner/ecomate-db-migrate:${tag}`);
});

test('fetch attempts fail fast by default, env override bounded', () => {
  assert.equal(resolveFetchAttempts({}), 8);
  assert.equal(resolveFetchAttempts({ PORTAINER_FETCH_ATTEMPTS: '20' }), 20);
  assert.equal(resolveFetchAttempts({ PORTAINER_FETCH_ATTEMPTS: '99' }), 8);
  assert.equal(resolveFetchAttempts({ PORTAINER_FETCH_ATTEMPTS: 'x' }), 8);
});
