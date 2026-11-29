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
    justify-content: center; background: #e9edf5; color: #0f172a;
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  @media (prefers-color-scheme: dark) {
    body { background: #04060f; color: #e2e8f0; }
    .card { background: #0d1226 !important; border-color: #2b3559 !important; }
    .muted { color: #94a3b8 !important; }
    input { background: #131a35 !important; border-color: #2b3559 !important; color: #e2e8f0 !important; }
  }
  .card { width: 400px; max-width: calc(100vw - 32px); background: #fff;
    border: 1px solid #d3d9e6; border-radius: 8px; padding: 32px 28px;
    box-shadow: 0 12px 32px rgba(15, 23, 42, .12); text-align: center; }
  .logo { font-size: 20px; font-weight: 700; letter-spacing: -.02em; margin: 0 0 4px; }
  .muted { color: #64748b; font-size: 14px; margin: 0 0 20px; }
  .spinner { width: 28px; height: 28px; margin: 8px auto 16px;
    border: 3px solid #dbe3ef; border-top-color: #0078b5; border-radius: 50%;
    animation: spin 0.8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  input { width: 100%; height: 40px; padding: 0 12px; font-size: 15px;
    letter-spacing: .35em; text-align: center; border: 1px solid #cbd5e1;
    border-radius: 6px; margin-bottom: 12px; }
  button { width: 100%; height: 40px; border: 0; border-radius: 6px;
    background: #0078b5; color: #fff; font-size: 15px; font-weight: 600;
    cursor: pointer; }
  button:disabled { opacity: .6; cursor: default; }
  .link { display: inline-block; margin-top: 16px; font-size: 13px;
    color: #0078b5; background: none; border: 0; cursor: pointer; padding: 0; }
  .error { color: #dc2626; font-size: 13px; margin: 0 0 12px; min-height: 18px; }
  .foot { margin-top: 24px; font-size: 12px; color: #94a3b8; }
`;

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
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in with ${escapeHtml(providerLabel)} — EcoMate</title>
<style>${PAGE_CSS}</style></head>
<body><main class="card">
<p class="logo">EcoMate</p>
<p class="muted">Redirecting to ${escapeHtml(providerLabel)}…</p>
<div class="spinner" aria-hidden="true"></div>
<p class="error" id="error" role="alert"></p>
<button id="retry" type="button" style="display:none">Try again</button>
<p><a class="link" href="${escapeHtml(returnTo)}">Cancel — back to sign in</a></p>
<p class="foot">Secured by EcoMate</p>
</main>
<script>
(function () {
  var body = {
    provider: ${jsString(provider)},
    callbackURL: ${jsString(callbackURL)},
    errorCallbackURL: ${jsString(errorCallbackURL)}
  };
  var errorEl = document.getElementById('error');
  var retryBtn = document.getElementById('retry');
  function start() {
    errorEl.textContent = '';
    retryBtn.style.display = 'none';
    fetch('/api/better-auth/sign-in/social', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
      .then(function (res) { return res.json().then(function (data) { return { res: res, data: data }; }); })
      .then(function (out) {
        if (!out.res.ok || !out.data || !out.data.url) throw new Error((out.data && out.data.message) || 'Sign-in failed');
        window.location.href = out.data.url;
      })
      .catch(function (err) {
        errorEl.textContent = err && err.message ? err.message : 'Could not start sign-in. Please try again.';
        retryBtn.style.display = '';
      });
  }
  retryBtn.addEventListener('click', start);
  start();
})();
</script></body></html>`;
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
<script>
(function () {
  var returnTo = ${jsString(returnTo)};
  var landing = '/api/better-auth/social/landing?rt=' + encodeURIComponent(returnTo);
  var errorEl = document.getElementById('error');
  var submitBtn = document.getElementById('submit');
  function verify(path, code) {
    errorEl.textContent = '';
    submitBtn.disabled = true;
    fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: code })
    })
      .then(function (res) { return res.json().then(function (data) { return { res: res, data: data }; }); })
      .then(function (out) {
        if (!out.res.ok) throw new Error((out.data && out.data.message) || 'Verification failed');
        window.location.href = landing;
      })
      .catch(function (err) {
        errorEl.textContent = err && err.message ? err.message : 'Verification failed. Please try again.';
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
})();
</script></body></html>`;
}
