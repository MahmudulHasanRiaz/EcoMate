//! Central pages: exact port of Node `social-pages.ts` (CSS,
//! BN/EN strings, scripts, provider marks). No external assets.

const PAGE_CSS: &str = r##"
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center;
    justify-content: center; color: #0f172a;
    background-color: #dfe6f2;
    background-image:
      radial-gradient(640px 320px at 50% -60px, rgba(20,70,203,.20), transparent 70%),
      radial-gradient(520px 280px at 50% 112%, rgba(231,114,80,.14), transparent 70%);
    font-family: "Anek Bangla", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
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
  .lang-switch { display: flex; justify-content: flex-end; gap: 4px; margin-bottom: 12px; }
  .lang-switch button { width: auto; height: 28px; padding: 0 10px; font-size: 12px;
    background: transparent; color: #64748b; border: 1px solid #cbd5e1; box-shadow: none; }
  .lang-switch button[aria-pressed="true"] { background: #1446cb; color: #fff; border-color: #1446cb; }
"##;

const PAGE_STRINGS_JSON: &str = r##"{"en": {"redirecting": "Redirecting to {provider}", "hint": "Connecting securely — choose your account on the next screen and you will come right back.", "tryAgain": "Try again", "cancel": "Cancel — back to sign in", "secured": "Secured by EcoMate", "twoFactorTitle": "Two-factor authentication — EcoMate", "enterCode": "Enter the 6-digit code from your authenticator app.", "verifyContinue": "Verify and continue", "useBackup": "Use a backup code instead", "useAuthenticator": "Use authenticator code instead", "backupPlaceholder": "Backup code", "verifyBackup": "Verify backup code", "sessionExpired": "Your sign-in session expired. Please sign in again.", "twoFactorRequired": "Two-factor authentication is required. Sign in with email and password.", "invalidCode": "Invalid code. Please check and try again.", "locked": "Too many attempts. Please wait a while and try again.", "signInFailed": "Sign-in failed. Please try again in a moment.", "signInUnavailable": "Sign-in is temporarily unavailable. Please try again in a moment.", "couldNotStart": "Could not start sign-in. Please try again.", "verifyFailed": "Verification failed. Please try again in a moment.", "verifyUnavailable": "Verification is temporarily unavailable. Please try again in a moment.", "timeout": "This is taking too long. Check your connection and try again.", "offline": "You appear to be offline. Check your connection and try again."}, "bn": {"redirecting": "{provider}-এ রিডাইরেক্ট হচ্ছে", "hint": "নিরাপদে কানেক্ট হচ্ছে — পরের স্ক্রিনে আপনার অ্যাকাউন্টটা সিলেক্ট করুন, তারপর এখানেই ফিরে আসবেন।", "tryAgain": "আবার চেষ্টা করুন", "cancel": "বাতিল — সাইন ইনে ফিরুন", "secured": "EcoMate দিয়ে সুরক্ষিত", "twoFactorTitle": "টু-ফ্যাক্টর অথেনটিকেশন — EcoMate", "enterCode": "অথেনটিকেটর অ্যাপের ৬ ডিজিটের কোডটা দিন।", "verifyContinue": "ভেরিফাই করে এগিয়ে যান", "useBackup": "ব্যাকআপ কোড ব্যবহার করুন", "useAuthenticator": "অথেনটিকেটর কোড ব্যবহার করুন", "backupPlaceholder": "ব্যাকআপ কোড", "verifyBackup": "ব্যাকআপ কোড ভেরিফাই করুন", "sessionExpired": "আপনার সাইন ইন সেশনের মেয়াদ শেষ। আবার সাইন ইন করুন।", "twoFactorRequired": "টু-ফ্যাক্টর অথেনটিকেশন লাগবে। ইমেইল আর পাসওয়ার্ড দিয়ে সাইন ইন করুন।", "invalidCode": "কোডটা ঠিক না। দেখে আবার চেষ্টা করুন।", "locked": "অনেকবার চেষ্টা হয়েছে। একটু অপেক্ষা করে আবার চেষ্টা করুন।", "signInFailed": "সাইন ইন হয়নি। একটু পরে আবার চেষ্টা করুন।", "signInUnavailable": "সাইন ইন এখন পাওয়া যাচ্ছে না। একটু পরে আবার চেষ্টা করুন।", "couldNotStart": "সাইন ইন শুরু করা যায়নি। আবার চেষ্টা করুন।", "verifyFailed": "ভেরিফাই হয়নি। একটু পরে আবার চেষ্টা করুন।", "verifyUnavailable": "ভেরিফাই এখন পাওয়া যাচ্ছে না। একটু পরে আবার চেষ্টা করুন।", "timeout": "অনেক সময় লাগছে। কানেকশন দেখে আবার চেষ্টা করুন।", "offline": "মনে হচ্ছে আপনি অফলাইন। কানেকশন দেখে আবার চেষ্টা করুন।"}}"##;

const LANG_SWITCH_HTML: &str = r#"<div class="lang-switch" role="group" aria-label="Language / ভাষা">
<button type="button" id="lang-en" aria-pressed="true">English</button>
<button type="button" id="lang-bn" aria-pressed="false">বাংলা</button>
</div>"#;

const START_SCRIPT: &str = r##"(function () {
  var body = {
    provider: __PROVIDER__,
    callbackURL: __CALLBACK_URL__,
    errorCallbackURL: __ERROR_CALLBACK_URL__
  };
  var errorEl = document.getElementById('error');
  var retryBtn = document.getElementById('retry');
  
  var STRINGS = __STRINGS__;
  var lang = 'en';
  try {
    var saved = window.localStorage && window.localStorage.getItem('ecomate-auth-language');
    if (saved === 'bn' || saved === 'en') lang = saved;
    else if (window.navigator && /^bn/i.test(window.navigator.language || '')) lang = 'bn';
  } catch (e) { /* private mode */ }
  function t(key) { return (STRINGS[lang] && STRINGS[lang][key]) || STRINGS.en[key] || key; }
  function applyLang() {
    if (document.documentElement) document.documentElement.lang = lang;
    if (document.querySelectorAll) {
      var nodes = document.querySelectorAll('[data-i18n]');
      for (var i = 0; i < nodes.length; i++) {
        var key = nodes[i].getAttribute('data-i18n');
        var text = t(key);
        var provider = nodes[i].getAttribute('data-provider');
        if (provider) text = text.replace('{provider}', provider);
        nodes[i].textContent = text;
      }
      var ph = document.querySelectorAll('[data-i18n-placeholder]');
      for (var j = 0; j < ph.length; j++) {
        ph[j].setAttribute('placeholder', t(ph[j].getAttribute('data-i18n-placeholder')));
      }
    }
    var enBtn = document.getElementById('lang-en');
    var bnBtn = document.getElementById('lang-bn');
    if (enBtn && enBtn.setAttribute) enBtn.setAttribute('aria-pressed', lang === 'en' ? 'true' : 'false');
    if (bnBtn && bnBtn.setAttribute) bnBtn.setAttribute('aria-pressed', lang === 'bn' ? 'true' : 'false');
    if (document.title !== undefined && document.getElementById('page-title')) {
      document.title = t(document.getElementById('page-title').getAttribute('data-i18n'));
    }
  }
  function setLang(next) {
    lang = next;
    try { window.localStorage.setItem('ecomate-auth-language', next); } catch (e) {}
    applyLang();
  }
  var langEnBtn = document.getElementById('lang-en');
  var langBnBtn = document.getElementById('lang-bn');
  if (langEnBtn) langEnBtn.addEventListener('click', function () { setLang('en'); });
  if (langBnBtn) langBnBtn.addEventListener('click', function () { setLang('bn'); });
  applyLang();
  function parseResponse(res) {
    return res.text().then(function (text) {
      var data = null;
      if (text) {
        try { data = JSON.parse(text); } catch (e) { data = null; }
      }
      return { res: res, data: data && typeof data === 'object' ? data : null };
    });
  }
  // Raw server messages never reach the user: known codes map to our
  // own copy (both languages), everything else is the page fallback.
  function friendlyError(data, fallback, unavailable) {
    if (data && data.code === 'INVALID_TWO_FACTOR_COOKIE') return t('sessionExpired');
    if (data && data.code === 'TWO_FACTOR_REQUIRED') return t('twoFactorRequired');
    if (data && data.code === 'INVALID_CODE') return t('invalidCode');
    if (data && (data.code === 'ACCOUNT_LOCKED' || data.code === 'TOO_MANY_REQUESTS')) return t('locked');
    if (data && data.error === 'auth_handler_error') return unavailable;
    return fallback;
  }
  // Every fetch is time-boxed: a hung request must end in a retryable
  // error state, never an eternal "Redirecting…".
  function fetchWithTimeout(url, init) {
    if (typeof AbortController === 'undefined') return fetch(url, init);
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, 15000);
    init = init || {};
    init.signal = controller.signal;
    return fetch(url, init).then(
      function (res) { clearTimeout(timer); return res; },
      function (err) { clearTimeout(timer); throw err; }
    );
  }
  function networkErrorMessage(err, fallback) {
    if (err && err.name === 'AbortError') return t('timeout');
    if (err && err.name === 'TypeError') return t('offline');
    return (err && err.message) || fallback;
  }

  function start() {
    errorEl.textContent = '';
    retryBtn.style.display = 'none';
    fetchWithTimeout('/api/better-auth/sign-in/social', {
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
        throw new Error(friendlyError(out.data, t('signInFailed'), t('signInUnavailable')));
      })
      .catch(function (err) {
        errorEl.textContent = networkErrorMessage(err, t('couldNotStart'));
        retryBtn.style.display = '';
      });
  }
  retryBtn.addEventListener('click', start);
  start();
})();"##;

const TWO_FACTOR_SCRIPT: &str = r##"(function () {
  var returnTo = __RETURN_TO__;
  var landing = '/api/better-auth/social/landing?rt=' + encodeURIComponent(returnTo);
  var errorEl = document.getElementById('error');
  var submitBtn = document.getElementById('submit');
  var backupSubmitBtn = document.getElementById('backup-submit');
  function setBusy(busy) {
    submitBtn.disabled = busy;
    if (backupSubmitBtn) backupSubmitBtn.disabled = busy;
  }
  
  var STRINGS = __STRINGS__;
  var lang = 'en';
  try {
    var saved = window.localStorage && window.localStorage.getItem('ecomate-auth-language');
    if (saved === 'bn' || saved === 'en') lang = saved;
    else if (window.navigator && /^bn/i.test(window.navigator.language || '')) lang = 'bn';
  } catch (e) { /* private mode */ }
  function t(key) { return (STRINGS[lang] && STRINGS[lang][key]) || STRINGS.en[key] || key; }
  function applyLang() {
    if (document.documentElement) document.documentElement.lang = lang;
    if (document.querySelectorAll) {
      var nodes = document.querySelectorAll('[data-i18n]');
      for (var i = 0; i < nodes.length; i++) {
        var key = nodes[i].getAttribute('data-i18n');
        var text = t(key);
        var provider = nodes[i].getAttribute('data-provider');
        if (provider) text = text.replace('{provider}', provider);
        nodes[i].textContent = text;
      }
      var ph = document.querySelectorAll('[data-i18n-placeholder]');
      for (var j = 0; j < ph.length; j++) {
        ph[j].setAttribute('placeholder', t(ph[j].getAttribute('data-i18n-placeholder')));
      }
    }
    var enBtn = document.getElementById('lang-en');
    var bnBtn = document.getElementById('lang-bn');
    if (enBtn && enBtn.setAttribute) enBtn.setAttribute('aria-pressed', lang === 'en' ? 'true' : 'false');
    if (bnBtn && bnBtn.setAttribute) bnBtn.setAttribute('aria-pressed', lang === 'bn' ? 'true' : 'false');
    if (document.title !== undefined && document.getElementById('page-title')) {
      document.title = t(document.getElementById('page-title').getAttribute('data-i18n'));
    }
  }
  function setLang(next) {
    lang = next;
    try { window.localStorage.setItem('ecomate-auth-language', next); } catch (e) {}
    applyLang();
  }
  var langEnBtn = document.getElementById('lang-en');
  var langBnBtn = document.getElementById('lang-bn');
  if (langEnBtn) langEnBtn.addEventListener('click', function () { setLang('en'); });
  if (langBnBtn) langBnBtn.addEventListener('click', function () { setLang('bn'); });
  applyLang();
  function parseResponse(res) {
    return res.text().then(function (text) {
      var data = null;
      if (text) {
        try { data = JSON.parse(text); } catch (e) { data = null; }
      }
      return { res: res, data: data && typeof data === 'object' ? data : null };
    });
  }
  // Raw server messages never reach the user: known codes map to our
  // own copy (both languages), everything else is the page fallback.
  function friendlyError(data, fallback, unavailable) {
    if (data && data.code === 'INVALID_TWO_FACTOR_COOKIE') return t('sessionExpired');
    if (data && data.code === 'TWO_FACTOR_REQUIRED') return t('twoFactorRequired');
    if (data && data.code === 'INVALID_CODE') return t('invalidCode');
    if (data && (data.code === 'ACCOUNT_LOCKED' || data.code === 'TOO_MANY_REQUESTS')) return t('locked');
    if (data && data.error === 'auth_handler_error') return unavailable;
    return fallback;
  }
  // Every fetch is time-boxed: a hung request must end in a retryable
  // error state, never an eternal "Redirecting…".
  function fetchWithTimeout(url, init) {
    if (typeof AbortController === 'undefined') return fetch(url, init);
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, 15000);
    init = init || {};
    init.signal = controller.signal;
    return fetch(url, init).then(
      function (res) { clearTimeout(timer); return res; },
      function (err) { clearTimeout(timer); throw err; }
    );
  }
  function networkErrorMessage(err, fallback) {
    if (err && err.name === 'AbortError') return t('timeout');
    if (err && err.name === 'TypeError') return t('offline');
    return (err && err.message) || fallback;
  }

  function verify(path, code) {
    errorEl.textContent = '';
    setBusy(true);
    fetchWithTimeout(path, {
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
        throw new Error(friendlyError(out.data, t('verifyFailed'), t('verifyUnavailable')));
      })
      .catch(function (err) {
        errorEl.textContent = networkErrorMessage(err, t('verifyFailed'));
        setBusy(false);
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
    errorEl.textContent = '';
    document.getElementById('code').value = '';
    document.getElementById('backup-code').value = '';
    this.setAttribute('data-i18n', show ? 'useAuthenticator' : 'useBackup');
    this.textContent = t(show ? 'useAuthenticator' : 'useBackup');
  });
})();"##;

fn provider_mark(provider: &str) -> &'static str {
    match provider {
        "google" => {
            r##"<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/></svg>"##
        }
        "facebook" => {
            r##"<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#1877F2" d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>"##
        }
        "github" => {
            r##"<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>"##
        }
        _ => "",
    }
}

fn js_string(value: &str) -> String {
    serde_json::to_string(value)
        .unwrap_or_else(|_| "\"\"".to_string())
        .replace('<', "\\u003c")
}

fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn fill(script: &str, values: &[(&str, String)]) -> String {
    let mut out = script.to_string();
    for (token, value) in values {
        out = out.replace(token, value);
    }
    out
}

/// GET /auth/social/start page (Node renderSocialStartPage).
pub fn render_social_start_page(
    provider: &str,
    provider_label: &str,
    callback_url: &str,
    error_callback_url: &str,
    return_to: &str,
) -> String {
    let script = fill(
        START_SCRIPT,
        &[
            ("__STRINGS__", PAGE_STRINGS_JSON.replace('<', "\\u003c")),
            ("__PROVIDER__", js_string(provider)),
            ("__CALLBACK_URL__", js_string(callback_url)),
            ("__ERROR_CALLBACK_URL__", js_string(error_callback_url)),
        ],
    );
    format!(
        "<!DOCTYPE html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Sign in with {label} — EcoMate</title>\n<style>{PAGE_CSS}</style></head>\n<body><main class=\"card\">\n{LANG_SWITCH_HTML}\n<p class=\"logo\">EcoMate</p>\n<div class=\"mark\" aria-hidden=\"true\">{mark}</div>\n<p class=\"muted\" role=\"status\"><span data-i18n=\"redirecting\" data-provider=\"{label}\">Redirecting to {label}</span><span class=\"dots\" aria-hidden=\"true\"><span>.</span><span>.</span><span>.</span></span></p>\n<div class=\"progress\" aria-hidden=\"true\"><i></i></div>\n<p class=\"hint\" data-i18n=\"hint\">Connecting securely — choose your account on the next screen and you will come right back.</p>\n<p class=\"error\" id=\"error\" role=\"alert\"></p>\n<button id=\"retry\" type=\"button\" style=\"display:none\" data-i18n=\"tryAgain\">Try again</button>\n<p><a class=\"link\" href=\"{cancel}\" data-i18n=\"cancel\">Cancel — back to sign in</a></p>\n<p class=\"foot\" data-i18n=\"secured\">Secured by EcoMate</p>\n</main>\n<script>{script}</script></body></html>",
        label = escape_html(provider_label),
        mark = provider_mark(provider),
        cancel = escape_html(return_to),
    )
}

/// GET /auth/two-factor page (Node renderTwoFactorPage).
pub fn render_two_factor_page(return_to: &str) -> String {
    let script = fill(
        TWO_FACTOR_SCRIPT,
        &[
            ("__STRINGS__", PAGE_STRINGS_JSON.replace('<', "\\u003c")),
            ("__RETURN_TO__", js_string(return_to)),
        ],
    );
    format!(
        "<!DOCTYPE html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title id=\"page-title\" data-i18n=\"twoFactorTitle\">Two-factor authentication — EcoMate</title>\n<style>{PAGE_CSS}</style></head>\n<body><main class=\"card\">\n{LANG_SWITCH_HTML}\n<p class=\"logo\">EcoMate</p>\n<p class=\"muted\" data-i18n=\"enterCode\">Enter the 6-digit code from your authenticator app.</p>\n<p class=\"error\" id=\"error\" role=\"alert\"></p>\n<form id=\"totp-form\">\n<input id=\"code\" name=\"code\" inputmode=\"numeric\" autocomplete=\"one-time-code\" maxlength=\"6\" pattern=\"[0-9]{{6}}\" placeholder=\"••••••\" required autofocus>\n<button id=\"submit\" type=\"submit\" data-i18n=\"verifyContinue\">Verify and continue</button>\n</form>\n<button class=\"link\" id=\"backup-toggle\" type=\"button\" data-i18n=\"useBackup\">Use a backup code instead</button>\n<form id=\"backup-form\" style=\"display:none\">\n<input id=\"backup-code\" name=\"code\" autocomplete=\"off\" placeholder=\"Backup code\" data-i18n-placeholder=\"backupPlaceholder\" required>\n<button id=\"backup-submit\" type=\"submit\" data-i18n=\"verifyBackup\">Verify backup code</button>\n</form>\n<p><a class=\"link\" href=\"{cancel}\" data-i18n=\"cancel\">Cancel — back to sign in</a></p>\n<p class=\"foot\" data-i18n=\"secured\">Secured by EcoMate</p>\n</main>\n<script>{script}</script></body></html>",
        cancel = escape_html(return_to),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn start_page_styled_bilingual_no_placeholders() {
        let html = render_social_start_page(
            "google",
            "Google",
            "https://auth.example/api/better-auth/social/landing?rt=x",
            "https://auth.example/api/better-auth/social/error?rt=x",
            "https://saas.example/login",
        );
        assert!(html.contains("class=\"card\""));
        assert!(html.contains("বাংলা"));
        assert!(html.contains("Redirecting to Google"));
        assert!(!html.contains("__PROVIDER__"));
        assert!(!html.contains("__STRINGS__"));
    }

    #[test]
    fn two_factor_page_styled_backup_no_placeholders() {
        let html = render_two_factor_page("https://saas.example/login");
        assert!(html.contains("class=\"card\""));
        assert!(html.contains("backup-form"));
        assert!(html.contains("Verify and continue"));
        assert!(!html.contains("__RETURN_TO__"));
    }
}
