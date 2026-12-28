// Run: node --test scripts/release-manifest.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';

import {
  aggregateManifest,
  expectedServices,
  pinsForServices,
} from './release-manifest.mjs';

const SHA = '2774e17aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'.slice(0, 40);
const DIGEST = `sha256:${'a'.repeat(64)}`;
const DIGEST2 = `sha256:${'b'.repeat(64)}`;

function fragment(service, digest = DIGEST) {
  return {
    service,
    image: `ghcr.io/mahmudulhasanriaz/ecomate-saas-${service}`,
    tag: SHA.slice(0, 7),
    digest,
  };
}

test('expectedServices: all/push expect everything, toggles expect ticked', () => {
  assert.equal(expectedServices({ all: true }, 'workflow_dispatch').length, 14);
  assert.equal(expectedServices({}, 'push').length, 14);
  assert.deepEqual(
    expectedServices({ all: false, backend: true, caddy: true }, 'workflow_dispatch'),
    ['backend', 'caddy', 'worker', 'db-migrate'],
  );
  assert.deepEqual(
    expectedServices({ all: false, 'downloads-sync': true }, 'workflow_dispatch'),
    ['downloads-sync'],
  );
});

test('aggregate records digests and flags partial manifests', () => {
  const manifest = aggregateManifest({
    fragments: [fragment('backend'), fragment('caddy', DIGEST2)],
    sha: SHA,
    expected: ['backend', 'caddy', 'admin'],
  });
  assert.equal(manifest.shortSha, '2774e1' + SHA[6]);
  assert.equal(manifest.complete, false);
  assert.deepEqual(manifest.missing, ['admin']);
  assert.equal(
    manifest.services.backend.ref,
    `ghcr.io/mahmudulhasanriaz/ecomate-saas-backend:${SHA.slice(0, 7)}@${DIGEST}`,
  );
});

test('aggregate rejects wrong-SHA, bad-digest and conflicting fragments', () => {
  assert.throws(
    () => aggregateManifest({ fragments: [{ ...fragment('backend'), tag: '0000000' }], sha: SHA }),
    /tag .* != short SHA/,
  );
  assert.throws(
    () => aggregateManifest({ fragments: [fragment('backend', 'sha256:xyz')], sha: SHA }),
    /invalid digest/,
  );
  assert.throws(
    () =>
      aggregateManifest({
        fragments: [fragment('backend'), fragment('backend', DIGEST2)],
        sha: SHA,
      }),
    /conflicting digests/,
  );
  assert.throws(() => aggregateManifest({ fragments: [], sha: SHA }), /nothing was built/);
});

test('pins map compose services to image suffixes and fail closed', () => {
  const manifest = aggregateManifest({
    fragments: [fragment('backend'), fragment('worker', DIGEST2), fragment('platform-admin', DIGEST2)],
    sha: SHA,
    expected: ['backend', 'worker', 'platform-admin'],
  });
  assert.deepEqual(
    pinsForServices(manifest, ['tenant-api', 'tenant-worker', 'saas-console-admin'], SHA.slice(0, 7)),
    [
      { service: 'tenant-api', suffix: 'backend', digest: DIGEST },
      { service: 'tenant-worker', suffix: 'worker', digest: DIGEST2 },
      { service: 'saas-console-admin', suffix: 'platform-admin', digest: DIGEST2 },
    ],
  );
  // Service not in the manifest: refuse, never fall back to tag-only.
  assert.throws(
    () => pinsForServices(manifest, ['caddy'], SHA.slice(0, 7)),
    /has no caddy image/,
  );
  // Manifest from another build than the deployed tag: refuse.
  assert.throws(
    () => pinsForServices(manifest, ['tenant-api'], '0000000'),
    /refusing to pin digests from another build/,
  );
  assert.throws(
    () => pinsForServices(manifest, ['nope'], SHA.slice(0, 7)),
    /unknown compose service/,
  );
});

test('aggregate accepts Rust backend/platform image names and rust- tags', () => {
  const rust = (service, image) => ({
    service,
    image: `ghcr.io/mahmudulhasanriaz/${image}`,
    tag: `rust-${SHA.slice(0, 7)}`,
    digest: DIGEST,
  });
  const manifest = aggregateManifest({
    fragments: [
      rust('backend', 'ecomate-tenant-api'),
      rust('worker', 'ecomate-worker'),
      rust('platform-api', 'ecomate-saas-api'),
      rust('auth-service', 'ecomate-auth'),
      rust('downloads-sync', 'ecomate-downloads-sync'),
      rust('db-migrate', 'ecomate-db-migrate'),
    ],
    sha: SHA,
    expected: ['backend', 'worker', 'platform-api', 'auth-service', 'downloads-sync', 'db-migrate'],
  });
  assert.equal(manifest.complete, true);
  assert.equal(
    manifest.services.backend.ref,
    `ghcr.io/mahmudulhasanriaz/ecomate-tenant-api:rust-${SHA.slice(0, 7)}@${DIGEST}`,
  );
});


test('compose Rust image names match CI-published names (Deploy #337)', () => {
  const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  for (const image of ['ecomate-tenant-api', 'ecomate-worker', 'ecomate-saas-api', 'ecomate-auth', 'ecomate-downloads-sync', 'ecomate-db-migrate']) {
    assert.ok(compose.includes(`/${image}:`), `compose missing ${image}`);
  }
  for (const stale of ['ecomate-saas-backend', 'ecomate-saas-platform-api', 'ecomate-saas-auth-service']) {
    assert.ok(!compose.includes(stale), `compose still references unpublished ${stale}`);
  }
});
