// Run: node --test scripts/portainer-deploy.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildRedeployPayload,
  deploy,
  mergeStackEnv,
  parseArgs,
  validateTag,
} from './portainer-deploy.mjs';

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
    'backend,storefront',
    '--set',
    'caddy=957e35c',
  ]);
  assert.deepEqual(
    [...updates.entries()],
    [
      ['caddy', '957e35c'],
      ['backend', '2774e17'],
      ['storefront', '2774e17'],
    ],
  );
  assert.throws(
    () => parseArgs(['--tag', '2774e17', '--services', 'nope']),
    /Unknown service/,
  );
  assert.throws(() => parseArgs([]), /Nothing to deploy/);
});

test('merge preserves unrelated env and records previous tags', () => {
  const { env, changes, seeded } = mergeStackEnv(
    [
      { name: 'JWT_SECRET', value: 'keep-me' },
      { name: 'STOREFRONT_IMAGE_TAG', value: '39221f1' },
    ],
    new Map([['storefront', '2774e17']]),
  );
  assert.deepEqual(seeded, []);
  assert.equal(env.find((i) => i.name === 'JWT_SECRET').value, 'keep-me');
  assert.equal(
    env.find((i) => i.name === 'STOREFRONT_IMAGE_TAG').value,
    '2774e17',
  );
  assert.deepEqual(changes, [
    {
      service: 'storefront',
      varName: 'STOREFRONT_IMAGE_TAG',
      previous: '39221f1',
      next: '2774e17',
    },
  ]);
});

test('legacy IMAGE_TAG seeds missing per-service vars (no silent :latest)', () => {
  const { env, seeded } = mergeStackEnv(
    [{ name: 'IMAGE_TAG', value: 'abc1234' }],
    new Map([['backend', '2774e17']]),
  );
  assert.ok(seeded.includes('STOREFRONT_IMAGE_TAG'));
  assert.equal(
    env.find((i) => i.name === 'STOREFRONT_IMAGE_TAG').value,
    'abc1234',
  );
  assert.equal(env.find((i) => i.name === 'BACKEND_IMAGE_TAG').value, '2774e17');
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
    if ((init.method ?? 'GET') === 'GET') {
      return {
        ok: true,
        json: async () => ({
          Name: 'ecomate-staging',
          EndpointId: 6,
          Env: [{ name: 'CLIENT_DOMAIN', value: 'example.test' }],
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
    updates: new Map([['storefront', '2774e17']]),
    fetchImpl,
    log: () => {},
  };
  await assert.rejects(
    deploy({ ...base, expectedStackName: 'ecomate-web' }),
    /Refusing to deploy/,
  );
  await deploy({ ...base, expectedStackName: 'ecomate-staging' });
  const put = calls.at(-1);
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
