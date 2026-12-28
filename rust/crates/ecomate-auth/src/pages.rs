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
  .logo { font-size: 20px; font-weight: 700; letter-spacing: -.02em; margin: 0 0 4px;
    display: flex; align-items: center; justify-content: center; gap: 8px; }
  .logo svg { width: 26px; height: 26px; color: #1446cb; }
  .logo .eco { color: #1446cb; } .logo .mate { color: #031233; }
  @media (prefers-color-scheme: dark) {
    .logo svg, .logo .eco { color: #5b8cff; } .logo .mate { color: #fff; } }
  .muted { color: #64748b; font-size: 14px; margin: 0 0 20px; }
  .spinner { width: 28px; height: 28px; margin: 8px auto 16px;
    border: 3px solid #dbe3ef; border-top-color: #1446cb; border-radius: 50%;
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
    color: #1446cb; background: none; border: 0; cursor: pointer; padding: 0; }
  .error { color: #dc2626; font-size: 13px; margin: 0 0 12px; min-height: 18px; }
  .field { letter-spacing: normal; text-align: left; }
  .success { color: #15803d; font-size: 14px; margin: 0 0 12px; }
  .foot { margin-top: 24px; font-size: 12px; color: #94a3b8; }
"##;

const PAGE_STRINGS_JSON: &str = r##"{"en": {"redirecting": "Redirecting to {provider}", "hint": "Connecting securely — choose your account on the next screen and you will come right back.", "tryAgain": "Try again", "cancel": "Cancel — back to sign in", "secured": "Secured by EcoMate", "twoFactorTitle": "Two-factor authentication — EcoMate", "enterCode": "Enter the 6-digit code from your authenticator app.", "verifyContinue": "Verify and continue", "useBackup": "Use a backup code instead", "useAuthenticator": "Use authenticator code instead", "backupPlaceholder": "Backup code", "verifyBackup": "Verify backup code", "sessionExpired": "Your sign-in session expired. Please sign in again.", "twoFactorRequired": "Two-factor authentication is required. Sign in with email and password.", "invalidCode": "Invalid code. Please check and try again.", "locked": "Too many attempts. Please wait a while and try again.", "signInFailed": "Sign-in failed. Please try again in a moment.", "signInUnavailable": "Sign-in is temporarily unavailable. Please try again in a moment.", "couldNotStart": "Could not start sign-in. Please try again.", "verifyFailed": "Verification failed. Please try again in a moment.", "verifyUnavailable": "Verification is temporarily unavailable. Please try again in a moment.", "timeout": "This is taking too long. Check your connection and try again.", "offline": "You appear to be offline. Check your connection and try again.", "forgotTitle": "Forgot password — EcoMate", "forgotHint": "Enter your email and we will send you a password reset link.", "emailPlaceholder": "Email address", "sendResetLink": "Send reset link", "resetLinkSent": "If this email exists in our system, check your email for the reset link.", "forgotFailed": "Could not send the reset link. Please try again in a moment.", "resetTitle": "Reset password — EcoMate", "resetHint": "Enter a new password for your account.", "newPasswordPlaceholder": "New password", "resetPassword": "Reset password", "passwordResetDone": "Password reset. You can now sign in with your new password.", "resetFailed": "Password reset failed. Please try again in a moment.", "invalidResetToken": "This reset link is invalid or expired. Request a new one.", "passwordTooShort": "Password must be at least 8 characters.", "requestNewLink": "Request a new reset link"}, "bn": {"redirecting": "{provider}-এ রিডাইরেক্ট হচ্ছে", "hint": "নিরাপদে কানেক্ট হচ্ছে — পরের স্ক্রিনে আপনার অ্যাকাউন্টটা সিলেক্ট করুন, তারপর এখানেই ফিরে আসবেন।", "tryAgain": "আবার চেষ্টা করুন", "cancel": "বাতিল — সাইন ইনে ফিরুন", "secured": "EcoMate দিয়ে সুরক্ষিত", "twoFactorTitle": "টু-ফ্যাক্টর অথেনটিকেশন — EcoMate", "enterCode": "অথেনটিকেটর অ্যাপের ৬ ডিজিটের কোডটা দিন।", "verifyContinue": "ভেরিফাই করে এগিয়ে যান", "useBackup": "ব্যাকআপ কোড ব্যবহার করুন", "useAuthenticator": "অথেনটিকেটর কোড ব্যবহার করুন", "backupPlaceholder": "ব্যাকআপ কোড", "verifyBackup": "ব্যাকআপ কোড ভেরিফাই করুন", "sessionExpired": "আপনার সাইন ইন সেশনের মেয়াদ শেষ। আবার সাইন ইন করুন।", "twoFactorRequired": "টু-ফ্যাক্টর অথেনটিকেশন লাগবে। ইমেইল আর পাসওয়ার্ড দিয়ে সাইন ইন করুন।", "invalidCode": "কোডটা ঠিক না। দেখে আবার চেষ্টা করুন।", "locked": "অনেকবার চেষ্টা হয়েছে। একটু অপেক্ষা করে আবার চেষ্টা করুন।", "signInFailed": "সাইন ইন হয়নি। একটু পরে আবার চেষ্টা করুন।", "signInUnavailable": "সাইন ইন এখন পাওয়া যাচ্ছে না। একটু পরে আবার চেষ্টা করুন।", "couldNotStart": "সাইন ইন শুরু করা যায়নি। আবার চেষ্টা করুন।", "verifyFailed": "ভেরিফাই হয়নি। একটু পরে আবার চেষ্টা করুন।", "verifyUnavailable": "ভেরিফাই এখন পাওয়া যাচ্ছে না। একটু পরে আবার চেষ্টা করুন।", "timeout": "অনেক সময় লাগছে। কানেকশন দেখে আবার চেষ্টা করুন।", "offline": "মনে হচ্ছে আপনি অফলাইন। কানেকশন দেখে আবার চেষ্টা করুন।", "forgotTitle": "পাসওয়ার্ড ভুলে গেছেন — EcoMate", "forgotHint": "আপনার ইমেইলটা দিন, পাসওয়ার্ড রিসেটের লিংক পাঠিয়ে দিচ্ছি।", "emailPlaceholder": "ইমেইল অ্যাড্রেস", "sendResetLink": "রিসেট লিংক পাঠান", "resetLinkSent": "এই ইমেইলটা আমাদের সিস্টেমে থাকলে রিসেট লিংকের জন্য ইমেইল চেক করুন।", "forgotFailed": "রিসেট লিংক পাঠানো যায়নি। একটু পরে আবার চেষ্টা করুন।", "resetTitle": "পাসওয়ার্ড রিসেট — EcoMate", "resetHint": "আপনার অ্যাকাউন্টের জন্য নতুন পাসওয়ার্ড দিন।", "newPasswordPlaceholder": "নতুন পাসওয়ার্ড", "resetPassword": "পাসওয়ার্ড রিসেট করুন", "passwordResetDone": "পাসওয়ার্ড রিসেট হয়েছে। এখন নতুন পাসওয়ার্ড দিয়ে সাইন ইন করতে পারবেন।", "resetFailed": "পাসওয়ার্ড রিসেট হয়নি। একটু পরে আবার চেষ্টা করুন।", "invalidResetToken": "এই রিসেট লিংকটা ঠিক না অথবা মেয়াদ শেষ। নতুন একটা চেয়ে নিন।", "passwordTooShort": "পাসওয়ার্ড কমপক্ষে ৮ ক্যারেক্টারের হতে হবে।", "requestNewLink": "নতুন রিসেট লিংক চান"}}"##;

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
    if (document.title !== undefined && document.getElementById('page-title')) {
      document.title = t(document.getElementById('page-title').getAttribute('data-i18n'));
    }
  }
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
    if (document.title !== undefined && document.getElementById('page-title')) {
      document.title = t(document.getElementById('page-title').getAttribute('data-i18n'));
    }
  }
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
            r##"<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d=\"M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d=\"M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d=\"M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/><path fill="#EA4335" d=\"M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/></svg>"##
        }
        "facebook" => {
            r##"<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#1877F2" d=\"M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>"##
        }
        "github" => {
            r##"<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d=\"M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>"##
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
        "<!DOCTYPE html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><link rel=\"icon\" type=\"image/svg+xml\" href=\"data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22192%22%20height%3D%22192%22%20viewBox%3D%220%200%20192%20192%22%3E%0A%20%20%3Ctitle%3EEcoMate%20-%20Final%20White%20on%20Brand%3C%2Ftitle%3E%0A%20%20%3Crect%20x%3D%220%22%20y%3D%220%22%20width%3D%22192%22%20height%3D%22192%22%20rx%3D%2243%22%20fill%3D%22%231446CB%22%2F%3E%0A%20%20%3Cg%20transform%3D%22translate%28-8.42%2C-10.13%29%20scale%281.099%29%22%20fill%3D%22%23FFFFFF%22%3E%3Cpath%20d%3D%22M%2098.33%2026.71%20C%2075.42%2043.69%2034.42%2082.87%2066.20%20107.43%20C%2059.44%2098.66%2060.88%2081.85%2086.90%2061.92%20C%20102.94%2049.73%20105.11%2036.19%2098.33%2026.71%20Z%22%2F%3E%3Cpath%20d%3D%22M%20115.08%2056.21%20C%2092.17%2073.19%2051.17%20112.37%2082.95%20136.93%20C%2076.19%20128.16%2077.63%20111.35%20103.65%2091.42%20C%20119.69%2079.23%20121.86%2065.69%20115.08%2056.21%20Z%22%2F%3E%3Cpath%20d%3D%22M%20131.83%2085.71%20C%20108.92%20102.69%2067.92%20141.87%2099.70%20166.43%20C%2092.94%20157.66%2094.38%20140.85%20120.40%20120.92%20C%20136.44%20108.73%20138.61%2095.19%20131.83%2085.71%20Z%22%2F%3E%3C%2Fg%3E%0A%3C%2Fsvg%3E\">\n<title>Sign in with {label} — EcoMate</title>\n<style>{PAGE_CSS}</style></head>\n<body><main class=\"card\">\n\n<p class=\"logo\"><svg viewBox=\"0 0 192 192\" fill=\"currentColor\" aria-hidden=\"true\"><path d=\"M 98.33 26.71 C 75.42 43.69 34.42 82.87 66.20 107.43 C 59.44 98.66 60.88 81.85 86.90 61.92 C 102.94 49.73 105.11 36.19 98.33 26.71 Z\"/><path d=\"M 115.08 56.21 C 92.17 73.19 51.17 112.37 82.95 136.93 C 76.19 128.16 77.63 111.35 103.65 91.42 C 119.69 79.23 121.86 65.69 115.08 56.21 Z\"/><path d=\"M 131.83 85.71 C 108.92 102.69 67.92 141.87 99.70 166.43 C 92.94 157.66 94.38 140.85 120.40 120.92 C 136.44 108.73 138.61 95.19 131.83 85.71 Z\"/></svg><span><span class=\"eco\">Eco</span><span class=\"mate\">Mate</span></span></p>\n<div class=\"mark\" aria-hidden=\"true\">{mark}</div>\n<p class=\"muted\" role=\"status\"><span data-i18n=\"redirecting\" data-provider=\"{label}\">Redirecting to {label}</span><span class=\"dots\" aria-hidden=\"true\"><span>.</span><span>.</span><span>.</span></span></p>\n<div class=\"progress\" aria-hidden=\"true\"><i></i></div>\n<p class=\"hint\" data-i18n=\"hint\">Connecting securely — choose your account on the next screen and you will come right back.</p>\n<p class=\"error\" id=\"error\" role=\"alert\"></p>\n<button id=\"retry\" type=\"button\" style=\"display:none\" data-i18n=\"tryAgain\">Try again</button>\n<p><a class=\"link\" href=\"{cancel}\" data-i18n=\"cancel\">Cancel — back to sign in</a></p>\n<p class=\"foot\" data-i18n=\"secured\">Secured by EcoMate</p>\n</main>\n<script>{script}</script></body></html>",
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
        "<!DOCTYPE html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><link rel=\"icon\" type=\"image/svg+xml\" href=\"data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22192%22%20height%3D%22192%22%20viewBox%3D%220%200%20192%20192%22%3E%0A%20%20%3Ctitle%3EEcoMate%20-%20Final%20White%20on%20Brand%3C%2Ftitle%3E%0A%20%20%3Crect%20x%3D%220%22%20y%3D%220%22%20width%3D%22192%22%20height%3D%22192%22%20rx%3D%2243%22%20fill%3D%22%231446CB%22%2F%3E%0A%20%20%3Cg%20transform%3D%22translate%28-8.42%2C-10.13%29%20scale%281.099%29%22%20fill%3D%22%23FFFFFF%22%3E%3Cpath%20d%3D%22M%2098.33%2026.71%20C%2075.42%2043.69%2034.42%2082.87%2066.20%20107.43%20C%2059.44%2098.66%2060.88%2081.85%2086.90%2061.92%20C%20102.94%2049.73%20105.11%2036.19%2098.33%2026.71%20Z%22%2F%3E%3Cpath%20d%3D%22M%20115.08%2056.21%20C%2092.17%2073.19%2051.17%20112.37%2082.95%20136.93%20C%2076.19%20128.16%2077.63%20111.35%20103.65%2091.42%20C%20119.69%2079.23%20121.86%2065.69%20115.08%2056.21%20Z%22%2F%3E%3Cpath%20d%3D%22M%20131.83%2085.71%20C%20108.92%20102.69%2067.92%20141.87%2099.70%20166.43%20C%2092.94%20157.66%2094.38%20140.85%20120.40%20120.92%20C%20136.44%20108.73%20138.61%2095.19%20131.83%2085.71%20Z%22%2F%3E%3C%2Fg%3E%0A%3C%2Fsvg%3E\">\n<title id=\"page-title\" data-i18n=\"twoFactorTitle\">Two-factor authentication — EcoMate</title>\n<style>{PAGE_CSS}</style></head>\n<body><main class=\"card\">\n\n<p class=\"logo\"><svg viewBox=\"0 0 192 192\" fill=\"currentColor\" aria-hidden=\"true\"><path d=\"M 98.33 26.71 C 75.42 43.69 34.42 82.87 66.20 107.43 C 59.44 98.66 60.88 81.85 86.90 61.92 C 102.94 49.73 105.11 36.19 98.33 26.71 Z\"/><path d=\"M 115.08 56.21 C 92.17 73.19 51.17 112.37 82.95 136.93 C 76.19 128.16 77.63 111.35 103.65 91.42 C 119.69 79.23 121.86 65.69 115.08 56.21 Z\"/><path d=\"M 131.83 85.71 C 108.92 102.69 67.92 141.87 99.70 166.43 C 92.94 157.66 94.38 140.85 120.40 120.92 C 136.44 108.73 138.61 95.19 131.83 85.71 Z\"/></svg><span><span class=\"eco\">Eco</span><span class=\"mate\">Mate</span></span></p>\n<p class=\"muted\" data-i18n=\"enterCode\">Enter the 6-digit code from your authenticator app.</p>\n<p class=\"error\" id=\"error\" role=\"alert\"></p>\n<form id=\"totp-form\">\n<input id=\"code\" name=\"code\" inputmode=\"numeric\" autocomplete=\"one-time-code\" maxlength=\"6\" pattern=\"[0-9]{{6}}\" placeholder=\"••••••\" required autofocus>\n<button id=\"submit\" type=\"submit\" data-i18n=\"verifyContinue\">Verify and continue</button>\n</form>\n<button class=\"link\" id=\"backup-toggle\" type=\"button\" data-i18n=\"useBackup\">Use a backup code instead</button>\n<form id=\"backup-form\" style=\"display:none\">\n<input id=\"backup-code\" name=\"code\" autocomplete=\"off\" placeholder=\"Backup code\" data-i18n-placeholder=\"backupPlaceholder\" required>\n<button id=\"backup-submit\" type=\"submit\" data-i18n=\"verifyBackup\">Verify backup code</button>\n</form>\n<p><a class=\"link\" href=\"{cancel}\" data-i18n=\"cancel\">Cancel — back to sign in</a></p>\n<p class=\"foot\" data-i18n=\"secured\">Secured by EcoMate</p>\n</main>\n<script>{script}</script></body></html>",
        cancel = escape_html(return_to),
    )
}

/// Shared BN/EN auto-detect (saved choice, else browser language;
/// Boss: no visible switcher on auth pages) + fetch helpers, same
/// behaviour as the inlined copies in START/TWO_FACTOR scripts.
const PAGE_COMMON_JS: &str = r##"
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
        nodes[i].textContent = t(nodes[i].getAttribute('data-i18n'));
      }
      var ph = document.querySelectorAll('[data-i18n-placeholder]');
      for (var j = 0; j < ph.length; j++) {
        ph[j].setAttribute('placeholder', t(ph[j].getAttribute('data-i18n-placeholder')));
      }
    }
    if (document.title !== undefined && document.getElementById('page-title')) {
      document.title = t(document.getElementById('page-title').getAttribute('data-i18n'));
    }
  }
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
"##;

const FORGOT_PASSWORD_SCRIPT: &str = r##"(function () {
  var errorEl = document.getElementById('error');
  var successEl = document.getElementById('success');
  var submitBtn = document.getElementById('submit');
  __COMMON__
  document.getElementById('forgot-form').addEventListener('submit', function (e) {
    e.preventDefault();
    errorEl.textContent = '';
    submitBtn.disabled = true;
    fetchWithTimeout('/api/better-auth/request-password-reset', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: document.getElementById('email').value.trim(),
        redirectTo: '/auth/reset-password'
      })
    })
      .then(parseResponse)
      .then(function (out) {
        if (out.res.ok) {
          document.getElementById('forgot-form').style.display = 'none';
          successEl.textContent = t('resetLinkSent');
          successEl.style.display = '';
          return;
        }
        if (out.data && out.data.code === 'TOO_MANY_REQUESTS') throw new Error(t('locked'));
        throw new Error(t('forgotFailed'));
      })
      .catch(function (err) {
        errorEl.textContent = networkErrorMessage(err, t('forgotFailed'));
        submitBtn.disabled = false;
      });
  });
})();"##;

const RESET_PASSWORD_SCRIPT: &str = r##"(function () {
  var token = __TOKEN__;
  var errorEl = document.getElementById('error');
  var successEl = document.getElementById('success');
  var submitBtn = document.getElementById('submit');
  __COMMON__
  document.getElementById('reset-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var password = document.getElementById('new-password').value;
    if (password.length < 8) {
      errorEl.textContent = t('passwordTooShort');
      return;
    }
    errorEl.textContent = '';
    submitBtn.disabled = true;
    fetchWithTimeout('/api/better-auth/reset-password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ newPassword: password, token: token })
    })
      .then(parseResponse)
      .then(function (out) {
        if (out.res.ok) {
          document.getElementById('reset-form').style.display = 'none';
          successEl.textContent = t('passwordResetDone');
          successEl.style.display = '';
          return;
        }
        if (out.data && out.data.code === 'INVALID_TOKEN') throw new Error(t('invalidResetToken'));
        if (out.data && out.data.code === 'PASSWORD_TOO_SHORT') throw new Error(t('passwordTooShort'));
        if (out.data && out.data.code === 'TOO_MANY_REQUESTS') throw new Error(t('locked'));
        throw new Error(t('resetFailed'));
      })
      .catch(function (err) {
        errorEl.textContent = networkErrorMessage(err, t('resetFailed'));
        submitBtn.disabled = false;
      });
  });
})();"##;

/// GET /auth/forgot-password — central page: email form posting
/// to /api/better-auth/request-password-reset with
/// redirectTo=/auth/reset-password (mail link callbackURL).
pub fn render_forgot_password_page() -> String {
    let script = fill(
        FORGOT_PASSWORD_SCRIPT,
        &[
            ("__COMMON__", PAGE_COMMON_JS.to_string()),
            ("__STRINGS__", PAGE_STRINGS_JSON.replace('<', "\\u003c")),
        ],
    );
    format!(
        "<!DOCTYPE html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><link rel=\"icon\" type=\"image/svg+xml\" href=\"data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22192%22%20height%3D%22192%22%20viewBox%3D%220%200%20192%20192%22%3E%0A%20%20%3Ctitle%3EEcoMate%20-%20Final%20White%20on%20Brand%3C%2Ftitle%3E%0A%20%20%3Crect%20x%3D%220%22%20y%3D%220%22%20width%3D%22192%22%20height%3D%22192%22%20rx%3D%2243%22%20fill%3D%22%231446CB%22%2F%3E%0A%20%20%3Cg%20transform%3D%22translate%28-8.42%2C-10.13%29%20scale%281.099%29%22%20fill%3D%22%23FFFFFF%22%3E%3Cpath%20d%3D%22M%2098.33%2026.71%20C%2075.42%2043.69%2034.42%2082.87%2066.20%20107.43%20C%2059.44%2098.66%2060.88%2081.85%2086.90%2061.92%20C%20102.94%2049.73%20105.11%2036.19%2098.33%2026.71%20Z%22%2F%3E%3Cpath%20d%3D%22M%20115.08%2056.21%20C%2092.17%2073.19%2051.17%20112.37%2082.95%20136.93%20C%2076.19%20128.16%2077.63%20111.35%20103.65%2091.42%20C%20119.69%2079.23%20121.86%2065.69%20115.08%2056.21%20Z%22%2F%3E%3Cpath%20d%3D%22M%20131.83%2085.71%20C%20108.92%20102.69%2067.92%20141.87%2099.70%20166.43%20C%2092.94%20157.66%2094.38%20140.85%20120.40%20120.92%20C%20136.44%20108.73%20138.61%2095.19%20131.83%2085.71%20Z%22%2F%3E%3C%2Fg%3E%0A%3C%2Fsvg%3E\">\n<title id=\"page-title\" data-i18n=\"forgotTitle\">Forgot password — EcoMate</title>\n<style>{PAGE_CSS}</style></head>\n<body><main class=\"card\">\n\n<p class=\"logo\"><svg viewBox=\"0 0 192 192\" fill=\"currentColor\" aria-hidden=\"true\"><path d=\"M 98.33 26.71 C 75.42 43.69 34.42 82.87 66.20 107.43 C 59.44 98.66 60.88 81.85 86.90 61.92 C 102.94 49.73 105.11 36.19 98.33 26.71 Z\"/><path d=\"M 115.08 56.21 C 92.17 73.19 51.17 112.37 82.95 136.93 C 76.19 128.16 77.63 111.35 103.65 91.42 C 119.69 79.23 121.86 65.69 115.08 56.21 Z\"/><path d=\"M 131.83 85.71 C 108.92 102.69 67.92 141.87 99.70 166.43 C 92.94 157.66 94.38 140.85 120.40 120.92 C 136.44 108.73 138.61 95.19 131.83 85.71 Z\"/></svg><span><span class=\"eco\">Eco</span><span class=\"mate\">Mate</span></span></p>\n<p class=\"muted\" data-i18n=\"forgotHint\">Enter your email and we will send you a password reset link.</p>\n<p class=\"error\" id=\"error\" role=\"alert\"></p>\n<p class=\"success\" id=\"success\" role=\"status\" style=\"display:none\"></p>\n<form id=\"forgot-form\">\n<input class=\"field\" id=\"email\" name=\"email\" type=\"email\" autocomplete=\"email\" placeholder=\"Email address\" data-i18n-placeholder=\"emailPlaceholder\" required autofocus>\n<button id=\"submit\" type=\"submit\" data-i18n=\"sendResetLink\">Send reset link</button>\n</form>\n<p class=\"foot\" data-i18n=\"secured\">Secured by EcoMate</p>\n</main>\n<script>{script}</script></body></html>"
    )
}

/// GET /auth/reset-password?token= — central page: new-password
/// form posting to /api/better-auth/reset-password. No token
/// (or `?error=INVALID_TOKEN` from the mailed-link redirect)
/// renders the invalid-link state with a path to request a new
/// link, never a dead form.
pub fn render_reset_password_page(token: Option<&str>) -> String {
    let token = token.filter(|v| !v.trim().is_empty());
    let script = fill(
        RESET_PASSWORD_SCRIPT,
        &[
            ("__COMMON__", PAGE_COMMON_JS.to_string()),
            ("__STRINGS__", PAGE_STRINGS_JSON.replace('<', "\\u003c")),
            ("__TOKEN__", js_string(token.unwrap_or_default())),
        ],
    );
    // data-i18n only in the invalid state: applyLang would
    // otherwise always fill the error line, token or not.
    let (error_text, error_i18n, form_style) = if token.is_some() {
        ("", "", "")
    } else {
        (
            "This reset link is invalid or expired. Request a new one.",
            " data-i18n=\"invalidResetToken\"",
            " style=\"display:none\"",
        )
    };
    format!(
        "<!DOCTYPE html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><link rel=\"icon\" type=\"image/svg+xml\" href=\"data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22192%22%20height%3D%22192%22%20viewBox%3D%220%200%20192%20192%22%3E%0A%20%20%3Ctitle%3EEcoMate%20-%20Final%20White%20on%20Brand%3C%2Ftitle%3E%0A%20%20%3Crect%20x%3D%220%22%20y%3D%220%22%20width%3D%22192%22%20height%3D%22192%22%20rx%3D%2243%22%20fill%3D%22%231446CB%22%2F%3E%0A%20%20%3Cg%20transform%3D%22translate%28-8.42%2C-10.13%29%20scale%281.099%29%22%20fill%3D%22%23FFFFFF%22%3E%3Cpath%20d%3D%22M%2098.33%2026.71%20C%2075.42%2043.69%2034.42%2082.87%2066.20%20107.43%20C%2059.44%2098.66%2060.88%2081.85%2086.90%2061.92%20C%20102.94%2049.73%20105.11%2036.19%2098.33%2026.71%20Z%22%2F%3E%3Cpath%20d%3D%22M%20115.08%2056.21%20C%2092.17%2073.19%2051.17%20112.37%2082.95%20136.93%20C%2076.19%20128.16%2077.63%20111.35%20103.65%2091.42%20C%20119.69%2079.23%20121.86%2065.69%20115.08%2056.21%20Z%22%2F%3E%3Cpath%20d%3D%22M%20131.83%2085.71%20C%20108.92%20102.69%2067.92%20141.87%2099.70%20166.43%20C%2092.94%20157.66%2094.38%20140.85%20120.40%20120.92%20C%20136.44%20108.73%20138.61%2095.19%20131.83%2085.71%20Z%22%2F%3E%3C%2Fg%3E%0A%3C%2Fsvg%3E\">\n<title id=\"page-title\" data-i18n=\"resetTitle\">Reset password — EcoMate</title>\n<style>{PAGE_CSS}</style></head>\n<body><main class=\"card\">\n\n<p class=\"logo\"><svg viewBox=\"0 0 192 192\" fill=\"currentColor\" aria-hidden=\"true\"><path d=\"M 98.33 26.71 C 75.42 43.69 34.42 82.87 66.20 107.43 C 59.44 98.66 60.88 81.85 86.90 61.92 C 102.94 49.73 105.11 36.19 98.33 26.71 Z\"/><path d=\"M 115.08 56.21 C 92.17 73.19 51.17 112.37 82.95 136.93 C 76.19 128.16 77.63 111.35 103.65 91.42 C 119.69 79.23 121.86 65.69 115.08 56.21 Z\"/><path d=\"M 131.83 85.71 C 108.92 102.69 67.92 141.87 99.70 166.43 C 92.94 157.66 94.38 140.85 120.40 120.92 C 136.44 108.73 138.61 95.19 131.83 85.71 Z\"/></svg><span><span class=\"eco\">Eco</span><span class=\"mate\">Mate</span></span></p>\n<p class=\"muted\" data-i18n=\"resetHint\">Enter a new password for your account.</p>\n<p class=\"error\" id=\"error\" role=\"alert\"{error_i18n}>{error_text}</p>\n<p class=\"success\" id=\"success\" role=\"status\" style=\"display:none\"></p>\n<form id=\"reset-form\"{form_style}>\n<input class=\"field\" id=\"new-password\" name=\"newPassword\" type=\"password\" autocomplete=\"new-password\" minlength=\"8\" placeholder=\"New password\" data-i18n-placeholder=\"newPasswordPlaceholder\" required autofocus>\n<button id=\"submit\" type=\"submit\" data-i18n=\"resetPassword\">Reset password</button>\n</form>\n<p><a class=\"link\" href=\"/auth/forgot-password\" data-i18n=\"requestNewLink\">Request a new reset link</a></p>\n<p class=\"foot\" data-i18n=\"secured\">Secured by EcoMate</p>\n</main>\n<script>{script}</script></body></html>"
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
        assert!(!html.contains("lang-switch")); // Boss: no visible toggle, auto-detect only
        assert!(html.contains("রিডাইরেক্ট"));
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

    #[test]
    fn forgot_password_page_bilingual_no_switcher_no_placeholders() {
        let html = render_forgot_password_page();
        assert!(html.contains("class=\"card\""));
        assert!(html.contains("id=\"forgot-form\""));
        assert!(html.contains("/api/better-auth/request-password-reset"));
        assert!(html.contains("redirectTo: '/auth/reset-password'"));
        assert!(html.contains("Send reset link"));
        assert!(html.contains("রিসেট লিংক পাঠান"));
        assert!(!html.contains("lang-switch"));
        assert!(!html.contains("__STRINGS__"));
        assert!(!html.contains("__COMMON__"));
    }

    #[test]
    fn reset_password_page_with_token_posts_new_password() {
        let html = render_reset_password_page(Some("tok123"));
        assert!(html.contains("id=\"reset-form\""));
        assert!(html.contains("/api/better-auth/reset-password"));
        assert!(html.contains("newPassword: password, token: token"));
        assert!(html.contains("var token = \"tok123\";"));
        assert!(html.contains("Reset password"));
        assert!(html.contains("পাসওয়ার্ড রিসেট করুন"));
        assert!(!html.contains("__TOKEN__"));
        assert!(!html.contains("lang-switch"));
    }

    #[test]
    fn reset_password_page_without_token_shows_invalid_state() {
        let html = render_reset_password_page(None);
        assert!(html.contains("This reset link is invalid or expired."));
        assert!(html.contains("href=\"/auth/forgot-password\""));
        // form hidden, not a dead end
        assert!(html.contains("id=\"reset-form\" style=\"display:none\""));
    }
}
