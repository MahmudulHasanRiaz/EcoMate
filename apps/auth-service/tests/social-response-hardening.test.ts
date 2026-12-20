// JSON-API error hardening (roadmap 2026-12-05, item 1): a request that
// sends an application/json body must NEVER receive an empty or
// non-JSON error body from the service — the central social start /
// 2FA pages parse the body, so raw HTML/empty 500s surfaced as raw
// SyntaxError text to users. This boots the REAL server wrapper
// (createServer) with a stub auth.handler that answers exactly the
// degraded shapes Better Auth could produce, and asserts the response
// the browser sees.
//
// Regression matrix: empty 500 → JSON; non-JSON 500 → JSON; JSON error
// → passes through unchanged; 200 JSON url → passes through byte-identical;
// 302 redirect → untouched; non-JSON-API requests → untouched.
//
// Run with: npm test (node --import tsx --test)
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

process.env['NODE_ENV'] = 'test';
process.env['AUTH_DB_URL'] =
  process.env['AUTH_DB_URL'] ??
  'postgresql://postgres@127.0.0.1:55432/ecomate_auth';
process.env['BETTER_AUTH_SECRET'] ??= 'hardening-test-secret-0123456789abcdef';
process.env['AUTH_BASE_PROTOCOL'] = 'http';

import { createServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';

type HandlerReply = () => Response;

function makeServer(reply: HandlerReply): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const stubAuth = {
    handler: async () => reply(),
  } as unknown as Parameters<typeof createServer>[0]['auth'];
  const config = loadConfig();
  const server = createServer({
    auth: stubAuth,
    serviceTables: { authDb: { rawQuery: async () => ({ rows: [], rowCount: 0 }) } } as unknown as Parameters<typeof createServer>[0]['serviceTables'],
    config,
    registry: null,
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((r) => {
            server.close(() => r());
          }),
      });
    });
  });
}

async function postSocialSignIn(
  baseUrl: string,
): Promise<{ status: number; contentType: string; text: string }> {
  const res = await fetch(`${baseUrl}/api/better-auth/sign-in/social`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'google' }),
  });
  return {
    status: res.status,
    contentType: res.headers.get('content-type') ?? '',
    text: await res.text(),
  };
}

test('empty 500 body is rewritten to the crash-guard JSON', async () => {
  const srv = await makeServer(() => new Response('', { status: 500 }));
  try {
    const out = await postSocialSignIn(srv.url);
    assert.equal(out.status, 500);
    assert.ok(out.contentType.includes('application/json'));
    assert.deepEqual(JSON.parse(out.text), { error: 'auth_handler_error' });
  } finally {
    await srv.close();
  }
});

test('non-JSON (HTML) 500 body is rewritten to the crash-guard JSON', async () => {
  const srv = await makeServer(() =>
    new Response('<html>boom</html>', {
      status: 500,
      headers: { 'content-type': 'text/html' },
    }),
  );
  try {
    const out = await postSocialSignIn(srv.url);
    assert.equal(out.status, 500);
    assert.ok(out.contentType.includes('application/json'));
    assert.deepEqual(JSON.parse(out.text), { error: 'auth_handler_error' });
  } finally {
    await srv.close();
  }
});

test('a JSON error body passes through unchanged', async () => {
  const srv = await makeServer(() =>
    new Response(JSON.stringify({ code: 'TWO_FACTOR_REQUIRED', message: 'Two-factor required.' }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    }),
  );
  try {
    const out = await postSocialSignIn(srv.url);
    assert.equal(out.status, 403);
    assert.deepEqual(JSON.parse(out.text), {
      code: 'TWO_FACTOR_REQUIRED',
      message: 'Two-factor required.',
    });
  } finally {
    await srv.close();
  }
});

test('200 JSON {url} (successful provider redirect) passes through byte-identical', async () => {
  const body = JSON.stringify({
    url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=conv-google-id',
    redirect: true,
  });
  const srv = await makeServer(() =>
    new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
  );
  try {
    const out = await postSocialSignIn(srv.url);
    assert.equal(out.status, 200);
    assert.equal(out.text, body);
  } finally {
    await srv.close();
  }
});

test('302 redirects are never rewritten', async () => {
  const srv = await makeServer(() =>
    new Response(null, {
      status: 302,
      headers: { location: 'https://accounts.google.com/o/oauth2/v2/auth' },
    }),
  );
  try {
    const res = await fetch(`${srv.url}/api/better-auth/sign-in/social`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'google' }),
      redirect: 'manual',
    });
    assert.equal(res.status, 302);
    assert.equal(
      res.headers.get('location'),
      'https://accounts.google.com/o/oauth2/v2/auth',
    );
  } finally {
    await srv.close();
  }
});

test('non-JSON-API requests (no JSON content-type) are not rewritten', async () => {
  const srv = await makeServer(() =>
    new Response('<html>boom</html>', {
      status: 500,
      headers: { 'content-type': 'text/html' },
    }),
  );
  try {
    // A browser navigation (no JSON request body) keeps BA's own body —
    // the hardening rule is scoped to JSON-API callers.
    const res = await fetch(`${srv.url}/api/better-auth/ok`, {
      method: 'POST',
    });
    assert.equal(res.status, 500);
    assert.equal(await res.text(), '<html>boom</html>');
  } finally {
    await srv.close();
  }
});
