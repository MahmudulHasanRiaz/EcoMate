// OAuth settings loader: platform-api row + env fallback + enabled toggle.
// Self-contained: a tiny local HTTP server stands in for platform-api, so
// this runs without booting the auth service. Run with: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  __resetOAuthSettingsCache,
  getOAuthSettings,
  OAUTH_SETTINGS_CACHE_TTL_MS,
} from '../src/oauth-settings-loader.js';

const INTERNAL_SECRET = 'test-internal-secret';

const ENV = {
  google: { clientId: 'env-google-id', clientSecret: 'env-google-secret' },
  github: { clientId: '', clientSecret: '' },
  facebook: { clientId: '', clientSecret: '' },
};

const STORED = {
  google: { enabled: true, clientId: 'stored-google-id', clientSecret: 'stored-google-secret' },
  github: { enabled: true, clientId: 'stored-gh-id', clientSecret: 'stored-gh-secret' },
  facebook: { enabled: false, clientId: 'stored-fb-id', clientSecret: 'stored-fb-secret' },
};

test.beforeEach(() => {
  __resetOAuthSettingsCache();
});

/** A stub platform-api serving one JSON body (or status) at /internal/settings/oauth. */
async function serveOAuth(body: unknown, status = 200): Promise<{
  url: string;
  seenAuth: string | null;
  close: () => Promise<void>;
}> {
  let seenAuth: string | null = null;
  const server = http.createServer((_req, res) => {
    seenAuth = _req.headers['x-platform-service-token'] as string | undefined ?? null;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    get seenAuth() {
      return seenAuth;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

test('no platform-api configured: env credentials rule', async () => {
  const resolved = await getOAuthSettings({ env: ENV });
  assert.deepEqual(resolved.google, {
    clientId: 'env-google-id',
    clientSecret: 'env-google-secret',
  });
  assert.deepEqual(resolved.github, { clientId: '', clientSecret: '' });
});

test('stored row: env pair wins, otherwise the setting wins, disabled stays off', async () => {
  const api = await serveOAuth(STORED);
  try {
    const resolved = await getOAuthSettings({
      platformApiUrl: api.url,
      internalSecret: INTERNAL_SECRET,
      env: ENV,
    });
    // Env pair wins for google.
    assert.deepEqual(resolved.google, {
      clientId: 'env-google-id',
      clientSecret: 'env-google-secret',
    });
    // No env pair for github: the stored setting wins.
    assert.deepEqual(resolved.github, {
      clientId: 'stored-gh-id',
      clientSecret: 'stored-gh-secret',
    });
    // Disabled in the setting: off even though a stored pair exists.
    assert.deepEqual(resolved.facebook, { clientId: '', clientSecret: '' });
    assert.equal(api.seenAuth, INTERNAL_SECRET);
  } finally {
    await api.close();
  }
});

test('stored row without an env pair: a half-set env never splits the pair', async () => {
  const api = await serveOAuth(STORED);
  try {
    const resolved = await getOAuthSettings({
      platformApiUrl: api.url,
      internalSecret: INTERNAL_SECRET,
      env: {
        google: { clientId: 'env-only-id', clientSecret: '' },
      },
    });
    // Env id without env secret: the stored pair wins whole.
    assert.deepEqual(resolved.google, {
      clientId: 'stored-google-id',
      clientSecret: 'stored-google-secret',
    });
  } finally {
    await api.close();
  }
});

test('fetch 404 / failure / malformed: env fallback, last-good value kept', async () => {
  const notFound = await serveOAuth({ error: 'nope' }, 404);
  try {
    const resolved = await getOAuthSettings({
      platformApiUrl: notFound.url,
      internalSecret: INTERNAL_SECRET,
      env: ENV,
    });
    assert.deepEqual(resolved.google, {
      clientId: 'env-google-id',
      clientSecret: 'env-google-secret',
    });
  } finally {
    await notFound.close();
  }

  const malformed = await serveOAuth('not json');
  try {
    const resolved = await getOAuthSettings({
      platformApiUrl: malformed.url,
      internalSecret: INTERNAL_SECRET,
      env: ENV,
    });
    assert.deepEqual(resolved.github, { clientId: '', clientSecret: '' });
  } finally {
    await malformed.close();
  }
});

test('60 s cache: a second call does not re-fetch', async () => {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(STORED));
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const opts = {
      platformApiUrl: `http://127.0.0.1:${port}`,
      internalSecret: INTERNAL_SECRET,
      env: ENV,
    };
    await getOAuthSettings(opts);
    await getOAuthSettings(opts);
    assert.equal(hits, 1);
    assert.ok(OAUTH_SETTINGS_CACHE_TTL_MS >= 60_000);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});
