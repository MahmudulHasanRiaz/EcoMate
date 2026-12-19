// Central-redirect OAuth — the two plain HTML pages the central host
// serves (plan §4.2 steps 3 and 5). No framework, no build step: the
// pages are small, static, and must work even when every frontend app
// is down — they are the auth service's own UI.
//
// Why a page at all (verified in BA 1.7.28 source, plan §3):
// - BA sets NO CORS headers, so a tenant page cannot fetch the central
//   sign-in/social endpoint cross-origin. The start page lives on the
//   CENTRAL host, so its fetch is same-origin.
// - signInSocial answers 200 JSON {url, redirect}, not a 3xx — a plain
//   auto-submit form POST cannot work. The page fetches, then navigates
//   in script.
// - Every hop is a top-level navigation, so every cookie is first-party
//   (central cookies on the central host, tenant cookies on the tenant
//   host) — no third-party-cookie dependency anywhere in the flow.
//
// Both pages take only values already validated by validateReturnTo
// (social-handoff.ts). Values embedded in the page are JSON-encoded
// with `<` escaped so a crafted return-to query param can never break
// out of the script block.

function jsString(value: string): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const PAGE_CSS = `
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center;
    justify-content: center; color: #0f172a;
    background-color: #dfe6f2;
    background-image:
      radial-gradient(640px 320px at 50% -60px, rgba(20,70,203,.20), transparent 70%),
      radial-gradient(520px 280px at 50% 112%, rgba(231,114,80,.14), transparent 70%);
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  @media (prefers-color-scheme: dark) {
    body { background-color: #04060f; color: #e2e8f0;
      background-image:
        radial-gradient(640px 320px at 50% -60px, rgba(20,70,203,.28), transparent 70%),
        radial-gradient(520px 280px at 50% 112%, rgba(231,114,80,.16), transparent 70%); }
    .card { background: #0d1226 !important; border-color: #2b3559 !important; }
    .muted { color: #94a3b8 !important; }
    input { background: #131a35 !important; border-color: #2b3559 !important; color: #e2e8f0 !important; }
  }
  .card { width: 400px; max-width: calc(100vw - 32px); background: #fff;
    border: 1px solid #c2cede; border-radius: 4px; padding: 32px 28px;
    box-shadow: 0 1px 2px rgba(15,22,48,.06), 0 8px 24px -8px rgba(15,22,48,.14),
      0 24px 48px -16px rgba(15,22,48,.12);
    text-align: center; animation: card-in .38s cubic-bezier(.22,1,.36,1) both; }
  @keyframes card-in { from { opacity: 0; transform: translateY(8px) scale(.99); }
    to { opacity: 1; transform: translateY(0) scale(1); } }
  .mark { width: 52px; height: 52px; margin: 4px auto 14px; display: flex;
    align-items: center; justify-content: center; border-radius: 50%;
    border: 1px solid #dbe3ef; background: #f8fafc;
    animation: mark-pulse 1.6s ease-in-out infinite; }
  .mark svg { width: 26px; height: 26px; }
  @keyframes mark-pulse { 0%,100% { transform: scale(1);
      box-shadow: 0 0 0 0 rgba(20,70,203,.18); }
    50% { transform: scale(1.05); box-shadow: 0 0 0 10px rgba(20,70,203,0); } }
  .progress { height: 3px; border-radius: 999px; overflow: hidden;
    background: #e5eaf3; margin: 18px 0 6px; }
  .progress i { display: block; height: 100%; width: 42%; border-radius: 999px;
    background: linear-gradient(90deg, transparent, #1446cb, #e77250, transparent);
    animation: sweep 1.1s ease-in-out infinite; }
  @keyframes sweep { from { transform: translateX(-115%); }
    to { transform: translateX(275%); } }
  .hint { color: #64748b; font-size: 13px; margin: 10px 0 0; }
  .dots span { animation: dot 1.2s ease-in-out infinite; }
  .dots span:nth-child(2) { animation-delay: .15s; }
  .dots span:nth-child(3) { animation-delay: .3s; }
  @keyframes dot { 0%,100% { opacity: .25; } 50% { opacity: 1; } }
  @media (prefers-reduced-motion: reduce) {
    .card, .mark, .progress i, .dots span, .spinner { animation: none !important; } }
  .logo { font-size: 20px; font-weight: 700; letter-spacing: -.02em; margin: 0 0 4px; }
  .muted { color: #64748b; font-size: 14px; margin: 0 0 20px; }
  .spinner { width: 28px; height: 28px; margin: 8px auto 16px;
    border: 3px solid #dbe3ef; border-top-color: #0078b5; border-radius: 50%;
    animation: spin 0.8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  input { width: 100%; height: 40px; padding: 0 12px; font-size: 15px;
    letter-spacing: .35em; text-align: center; border: 1px solid #cbd5e1;
    border-radius: 4px; margin-bottom: 12px; }
  button { width: 100%; height: 42px; border: 0; border-radius: 4px;
    background: #1446cb; color: #fff; font-size: 15px; font-weight: 600;
    cursor: pointer; transition: transform .18s ease, background .18s ease;
    box-shadow: 0 6px 16px -6px rgba(20,70,203,.55); }
  button:hover:not(:disabled) { background: #0f3497; transform: translateY(-1px); }
  button:active:not(:disabled) { transform: translateY(0) scale(.98); }
  button:disabled { opacity: .6; cursor: default; }
  .link { display: inline-block; margin-top: 16px; font-size: 13px;
    color: #0078b5; background: none; border: 0; cursor: pointer; padding: 0; }
  .error { color: #dc2626; font-size: 13px; margin: 0 0 12px; min-height: 18px; }
  .foot { margin-top: 24px; font-size: 12px; color: #94a3b8; }
`;

/**
 * Client script shared shape: both pages fetch a JSON API and must
 * never surface a raw `res.json()` SyntaxError when the service (or a
 * proxy in front of it) answers empty/non-JSON — the body is read as
 * TEXT and parsed defensively; any failure collapses to the page's
 * friendly fallback message. Exported as consts so tests can execute
 * the EXACT script served to browsers (see tests/social-pages.test.ts).
 */

const PARSE_RESPONSE_FN = `
  function parseResponse(res) {
    return res.text().then(function (text) {
      var data = null;
      if (text) {
        try { data = JSON.parse(text); } catch (e) { data = null; }
      }
      return { res: res, data: data && typeof data === 'object' ? data : null };
    });
  }
  function friendlyError(data, fallback, unavailable) {
    // An expired/consumed challenge cookie is NOT a wrong code —
    // saying 'Invalid two factor cookie' (or collapsing it into the
    // code message) sends the user re-typing codes that can never
    // pass. Name the real recovery: sign in again.
    if (data && data.code === 'INVALID_TWO_FACTOR_COOKIE') {
      return 'Your sign-in session expired. Please sign in again.';
    }
    if (data && typeof data.message === 'string' && data.message) return data.message;
    if (data && data.error === 'auth_handler_error') return unavailable;
    return fallback;
  }
`;

export const SOCIAL_START_PAGE_SCRIPT = `(function () {
  var body = {
    provider: __PROVIDER__,
    callbackURL: __CALLBACK_URL__,
    errorCallbackURL: __ERROR_CALLBACK_URL__
  };
  var errorEl = document.getElementById('error');
  var retryBtn = document.getElementById('retry');
  ${PARSE_RESPONSE_FN}
  function start() {
    errorEl.textContent = '';
    retryBtn.style.display = 'none';
    fetch('/api/better-auth/sign-in/social', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
      .then(parseResponse)
      .then(function (out) {
        if (out.res.ok && out.data && out.data.url) {
          window.location.href = out.data.url;
          return;
        }
        throw new Error(friendlyError(
          out.data,
          'Sign-in failed. Please try again in a moment.',
          'Sign-in is temporarily unavailable. Please try again in a moment.'
        ));
      })
      .catch(function (err) {
        errorEl.textContent = (err && err.message) || 'Could not start sign-in. Please try again.';
        retryBtn.style.display = '';
      });
  }
  retryBtn.addEventListener('click', start);
  start();
})();`;

export const TWO_FACTOR_PAGE_SCRIPT = `(function () {
  var returnTo = __RETURN_TO__;
  var landing = '/api/better-auth/social/landing?rt=' + encodeURIComponent(returnTo);
  var errorEl = document.getElementById('error');
  var submitBtn = document.getElementById('submit');
  ${PARSE_RESPONSE_FN}
  function verify(path, code) {
    errorEl.textContent = '';
    submitBtn.disabled = true;
    fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: code })
    })
      .then(parseResponse)
      .then(function (out) {
        if (out.res.ok) {
          window.location.href = landing;
          return;
        }
        throw new Error(friendlyError(
          out.data,
          'Verification failed. Please try again in a moment.',
          'Verification is temporarily unavailable. Please try again in a moment.'
        ));
      })
      .catch(function (err) {
        errorEl.textContent = (err && err.message) || 'Verification failed. Please try again.';
        submitBtn.disabled = false;
      });
  }
  document.getElementById('totp-form').addEventListener('submit', function (e) {
    e.preventDefault();
    verify('/api/better-auth/two-factor/verify-totp', document.getElementById('code').value.trim());
  });
  document.getElementById('backup-form').addEventListener('submit', function (e) {
    e.preventDefault();
    verify('/api/better-auth/two-factor/verify-backup-code', document.getElementById('backup-code').value.trim());
  });
  document.getElementById('backup-toggle').addEventListener('click', function () {
    var f = document.getElementById('backup-form');
    var show = f.style.display === 'none';
    f.style.display = show ? '' : 'none';
    document.getElementById('totp-form').style.display = show ? 'none' : '';
    this.textContent = show ? 'Use authenticator code instead' : 'Use a backup code instead';
  });
})();`;

const PROVIDER_MARKS: Record<string, string> = {
  google:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/></svg>',
  facebook:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#1877F2" d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>',
  github:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>',
};

/** Placeholder tokens the page renderer substitutes (already escaped). */
function fillScript(
  script: string,
  values: Record<string, string>,
): string {
  let out = script;
  for (const [token, value] of Object.entries(values)) {
    out = out.split(token).join(value);
  }
  return out;
}

/**
 * Start page: fetched as a top-level navigation from the tenant login
 * (GET /auth/social/start?provider=google&rt=...). On load it POSTs
 * sign-in/social same-origin and navigates to the provider URL BA
 * returns. `callbackURL`/`errorCallbackURL` are the central landing
 * and error endpoints (plan §4.2 steps 3–4).
 */
export function renderSocialStartPage(opts: {
  provider: string;
  providerLabel: string;
  callbackURL: string;
  errorCallbackURL: string;
  returnTo: string;
}): string {
  const { provider, providerLabel, callbackURL, errorCallbackURL, returnTo } = opts;
  const script = fillScript(SOCIAL_START_PAGE_SCRIPT, {
    __PROVIDER__: jsString(provider),
    __CALLBACK_URL__: jsString(callbackURL),
    __ERROR_CALLBACK_URL__: jsString(errorCallbackURL),
  });
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in with ${escapeHtml(providerLabel)} — EcoMate</title>
<style>${PAGE_CSS}</style></head>
<body><main class="card">
<p class="logo">EcoMate</p>
<div class="mark" aria-hidden="true">${PROVIDER_MARKS[provider] ?? ''}</div>
<p class="muted" role="status">Redirecting to ${escapeHtml(providerLabel)}<span class="dots" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span></p>
<div class="progress" aria-hidden="true"><i></i></div>
<p class="hint">Connecting securely — choose your account on the next screen and you will come right back.</p>
<p class="error" id="error" role="alert"></p>
<button id="retry" type="button" style="display:none">Try again</button>
<p><a class="link" href="${escapeHtml(returnTo)}">Cancel — back to sign in</a></p>
<p class="foot">Secured by EcoMate</p>
</main>
<script>${script}</script></body></html>`;
}

/**
 * Central 2FA page: BA's redirectOnError lands here with
 * TWO_FACTOR_REQUIRED when the session.create.before TOTP gate fires
 * on the central callback (§7 S8). After a successful code the page
 * navigates to the landing endpoint, which mints the handoff code
 * from the now-established central session.
 */
export function renderTwoFactorPage(opts: { returnTo: string }): string {
  const { returnTo } = opts;
  const script = fillScript(TWO_FACTOR_PAGE_SCRIPT, {
    __RETURN_TO__: jsString(returnTo),
  });
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Two-factor authentication — EcoMate</title>
<style>${PAGE_CSS}</style></head>
<body><main class="card">
<p class="logo">EcoMate</p>
<p class="muted">Enter the 6-digit code from your authenticator app.</p>
<p class="error" id="error" role="alert"></p>
<form id="totp-form">
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code"
  maxlength="6" pattern="[0-9]{6}" placeholder="••••••" required autofocus>
<button id="submit" type="submit">Verify and continue</button>
</form>
<button class="link" id="backup-toggle" type="button">Use a backup code instead</button>
<form id="backup-form" style="display:none">
<input id="backup-code" name="code" autocomplete="off"
  placeholder="Backup code" required>
<button type="submit">Verify backup code</button>
</form>
<p><a class="link" href="${escapeHtml(returnTo)}">Cancel — back to sign in</a></p>
<p class="foot">Secured by EcoMate</p>
</main>
<script>${script}</script></body></html>`;
}
