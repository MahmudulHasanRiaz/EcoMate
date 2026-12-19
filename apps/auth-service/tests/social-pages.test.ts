// Social start + 2FA page scripts (roadmap 2026-12-05, item 1): the
// EXACT client script served to browsers is extracted from the rendered
// HTML and executed here with DOM/fetch stubs, proving the pages show a
// FRIENDLY error for empty bodies, non-JSON bodies and provider-not-
// ready JSON — never a raw `res.json()` SyntaxError — and still
// redirect on success.
//
// Run with: npm test (node --import tsx --test)
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  renderSocialStartPage,
  renderTwoFactorPage,
} from '../src/social-pages.js';

interface StubElement {
  textContent: string;
  style: Record<string, string>;
  disabled: boolean;
  value: string;
  attrs: Record<string, string>;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  handlers: Record<string, (e?: unknown) => void>;
  addEventListener(event: string, handler: (e?: unknown) => void): void;
}

interface PageHarness {
  elements: Record<string, StubElement>;
  location: { href: string };
  run(script: string, fetchImpl: (input: string, init?: unknown) => Promise<{
    ok: boolean;
    status: number;
    text: () => Promise<string>;
  }>): void;
  flush(): Promise<void>;
}

function makeHarness(): PageHarness {
  const elements: Record<string, StubElement> = {};
  const el = (id: string): StubElement => {
    if (!elements[id]) {
      elements[id] = {
        id,
        textContent: '',
        style: {},
        disabled: false,
        value: '654321',
        attrs: {},
        setAttribute(name: string, value: string) {
          this.attrs[name] = value;
        },
        getAttribute(name: string) {
          return this.attrs[name] ?? null;
        },
        handlers: {},
        addEventListener(event, handler) {
          this.handlers[event] = handler;
        },
      };
    }
    return elements[id];
  };
  const location = { href: '' };
  return {
    elements,
    location,
    run(script, fetchImpl) {
      // Execute the exact script served in the page with the stubs.
      const executor = new Function(
        'document',
        'window',
        'fetch',
        script,
      ) as (
        doc: { getElementById: (id: string) => StubElement },
        win: { location: { href: string } },
        f: typeof fetchImpl,
      ) => void;
      executor(
        { getElementById: el },
        { location },
        fetchImpl as unknown as typeof fetch,
      );
    },
    flush() {
      return new Promise((resolve) => setImmediate(resolve));
    },
  };
}

function extractScript(html: string): string {
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'rendered page contains an inline script');
  return match[1];
}

function renderStartPage(): string {
  return renderSocialStartPage({
    provider: 'google',
    providerLabel: 'Google',
    callbackURL: 'https://auth.example.test/api/better-auth/social/landing',
    errorCallbackURL: 'https://auth.example.test/api/better-auth/social/error',
    returnTo: 'https://app.example.test/auth/sign-in',
  });
}

test('start page: successful JSON {url} redirects to the provider', async () => {
  const page = makeHarness();
  page.run(
    extractScript(renderStartPage()),
    async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=g' }),
    }),
  );
  await page.flush();
  assert.equal(
    page.location.href,
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=g',
  );
  assert.equal(page.elements['error']?.textContent, '');
});

test('start page: empty body shows the friendly error, never a SyntaxError', async () => {
  const page = makeHarness();
  page.run(
    extractScript(renderStartPage()),
    async () => ({ ok: false, status: 500, text: async () => '' }),
  );
  await page.flush();
  const errorEl = page.elements['error'];
  assert.ok(errorEl, 'error element exists');
  assert.equal(
    errorEl.textContent,
    'Sign-in failed. Please try again in a moment.',
  );
  assert.notEqual(errorEl.textContent, '');
  assert.doesNotMatch(errorEl.textContent, /Unexpected|SyntaxError|JSON/i);
  assert.equal(page.elements['retry']?.style.display, '');
});

test('start page: non-JSON (HTML) body shows the friendly error', async () => {
  const page = makeHarness();
  page.run(
    extractScript(renderStartPage()),
    async () => ({
      ok: false,
      status: 502,
      text: async () => '<html><body>Bad gateway</body></html>',
    }),
  );
  await page.flush();
  assert.equal(
    page.elements['error'].textContent,
    'Sign-in failed. Please try again in a moment.',
  );
  assert.doesNotMatch(page.elements['error'].textContent, /Bad gateway|</);
});

test('start page: provider-not-ready crash-guard JSON shows the temporary-unavailable message', async () => {
  const page = makeHarness();
  page.run(
    extractScript(renderStartPage()),
    async () => ({
      ok: false,
      status: 500,
      text: async () => JSON.stringify({ error: 'auth_handler_error' }),
    }),
  );
  await page.flush();
  assert.equal(
    page.elements['error'].textContent,
    'Sign-in is temporarily unavailable. Please try again in a moment.',
  );
});

test('start page: TWO_FACTOR_REQUIRED message is shown (kill-switch copy)', async () => {
  const page = makeHarness();
  page.run(
    extractScript(renderStartPage()),
    async () => ({
      ok: false,
      status: 403,
      text: async () =>
        JSON.stringify({
          code: 'TWO_FACTOR_REQUIRED',
          message:
            'Two-factor authentication is required. Sign in with email and password.',
        }),
    }),
  );
  await page.flush();
  assert.equal(
    page.elements['error'].textContent,
    'Two-factor authentication is required. Sign in with email and password.',
  );
});

test('start page: retried after a failure (Try again re-fetches)', async () => {
  const page = makeHarness();
  let fail = true;
  page.run(
    extractScript(renderStartPage()),
    async () => ({
      ok: !fail,
      status: fail ? 500 : 200,
      text: async () =>
        fail ? '' : JSON.stringify({ url: 'https://accounts.google.com/x' }),
    }),
  );
  await page.flush();
  assert.equal(page.location.href, '');
  fail = false;
  await page.elements['retry'].handlers['click']?.();
  await page.flush();
  assert.equal(page.location.href, 'https://accounts.google.com/x');
});

test('2FA page: successful verify navigates to the landing endpoint', async () => {
  const page = makeHarness();
  const html = renderTwoFactorPage({
    returnTo: 'https://app.example.test/op/overview',
  });
  page.run(extractScript(html), async (input) => {
    assert.equal(
      input,
      '/api/better-auth/two-factor/verify-totp',
      'verify posts to the TOTP endpoint',
    );
    return { ok: true, status: 200, text: async () => '{"success":true}' };
  });
  const totpForm = page.elements['totp-form'];
  await totpForm.handlers['submit']?.({ preventDefault: () => {} });
  await page.flush();
  assert.match(
    page.location.href,
    /^\/api\/better-auth\/social\/landing\?rt=/,
  );
});

test('2FA page: empty/non-JSON error body shows the friendly message', async () => {
  for (const body of ['', '<html>boom</html>']) {
    const page = makeHarness();
    page.run(extractScript(renderTwoFactorPage({ returnTo: '/' })), async () => ({
      ok: false,
      status: 500,
      text: async () => body,
    }));
    const totpForm = page.elements['totp-form'];
    await totpForm.handlers['submit']?.({ preventDefault: () => {} });
    await page.flush();
    assert.equal(
      page.elements['error'].textContent,
      'Verification failed. Please try again in a moment.',
    );
    assert.doesNotMatch(page.elements['error'].textContent, /SyntaxError|Unexpected/i);
    assert.equal(page.elements['submit'].disabled, false);
  }
});

test('2FA page: auth_handler_error JSON shows the temporary-unavailable message', async () => {
  const page = makeHarness();
  page.run(extractScript(renderTwoFactorPage({ returnTo: '/' })), async () => ({
    ok: false,
    status: 500,
    text: async () => JSON.stringify({ error: 'auth_handler_error' }),
  }));
  const totpForm = page.elements['totp-form'];
  await totpForm.handlers['submit']?.({ preventDefault: () => {} });
  await page.flush();
  assert.equal(
    page.elements['error'].textContent,
    'Verification is temporarily unavailable. Please try again in a moment.',
  );
});

test('2FA page: INVALID_TWO_FACTOR_COOKIE shows session-expired, not invalid code', async () => {
  const page = makeHarness();
  page.run(extractScript(renderTwoFactorPage({ returnTo: '/' })), async () => ({
    ok: false,
    status: 401,
    text: async () =>
      JSON.stringify({
        code: 'INVALID_TWO_FACTOR_COOKIE',
        message: 'Invalid two factor cookie',
      }),
  }));
  const totpForm = page.elements['totp-form'];
  await totpForm.handlers['submit']?.({ preventDefault: () => {} });
  await page.flush();
  assert.equal(
    page.elements['error'].textContent,
    'Your sign-in session expired. Please sign in again.',
  );
});

test('2FA page: INVALID_CODE shows our invalid-code copy, not raw server text', async () => {
  const page = makeHarness();
  page.run(extractScript(renderTwoFactorPage({ returnTo: '/' })), async () => ({
    ok: false,
    status: 401,
    text: async () =>
      JSON.stringify({ code: 'INVALID_CODE', message: 'Invalid code' }),
  }));
  const totpForm = page.elements['totp-form'];
  await totpForm.handlers['submit']?.({ preventDefault: () => {} });
  await page.flush();
  assert.equal(page.elements['error'].textContent, 'Invalid code. Please check and try again.');
});

test('pages carry the EN/বাংলা switch and Bangla strings', () => {
  const start = renderStartPage();
  assert.match(start, /id="lang-bn"/);
  assert.match(start, /বাংলা/);
  assert.match(start, /রিডাইরেক্ট হচ্ছে/);
  const twoFactor = renderTwoFactorPage({ returnTo: '/' });
  assert.match(twoFactor, /id="lang-en"/);
  assert.match(twoFactor, /অথেনটিকেটর অ্যাপের/);
  assert.match(twoFactor, /data-i18n="verifyContinue"/);
});

test('start page: raw server message is never surfaced', async () => {
  const page = makeHarness();
  page.run(
    extractScript(renderStartPage()),
    async () => ({
      ok: false,
      status: 500,
      text: async () =>
        JSON.stringify({ code: 'SOMETHING_INTERNAL', message: 'pg connection refused at 10.0.0.1' }),
    }),
  );
  await page.flush();
  assert.equal(
    page.elements['error'].textContent,
    'Sign-in failed. Please try again in a moment.',
  );
  assert.doesNotMatch(page.elements['error'].textContent, /pg connection/);
});

test('start page: network failure shows the offline message', async () => {
  const page = makeHarness();
  page.run(extractScript(renderStartPage()), async () => {
    const err = new Error('Failed to fetch');
    err.name = 'TypeError';
    throw err;
  });
  await page.flush();
  assert.equal(
    page.elements['error'].textContent,
    'You appear to be offline. Check your connection and try again.',
  );
  assert.equal(page.elements['retry']?.style.display, '');
});

test('2FA page: backup submit is disabled while verifying (no double-submit)', async () => {
  const page = makeHarness();
  let resolveFetch: ((v: unknown) => void) | undefined;
  page.run(
    extractScript(renderTwoFactorPage({ returnTo: '/' })),
    () => new Promise((resolve) => { resolveFetch = resolve as (v: unknown) => void; }),
  );
  const backupForm = page.elements['backup-form'];
  const pending = backupForm.handlers['submit']?.({ preventDefault: () => {} });
  assert.equal(page.elements['submit'].disabled, true);
  assert.equal(page.elements['backup-submit'].disabled, true);
  resolveFetch?.({ ok: false, status: 500, text: async () => '' });
  await pending;
  await page.flush();
  assert.equal(page.elements['submit'].disabled, false);
  assert.equal(page.elements['backup-submit'].disabled, false);
});
