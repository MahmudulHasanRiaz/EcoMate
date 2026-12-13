// EcoMate theme extension script — storefront-side jobs the web-pixel
// sandbox cannot do:
//  1. Read _fbp/_fbc cookies + click ids/UTMs, first-touch persist, and
//     write cart attributes (Shopify copies them to order note_attributes,
//     which is how attribution travels with the order to EcoMate).
//  2. Microsoft Clarity injection (script injection is impossible inside
//     the web-pixel sandbox; theme extension is the supported surface).
// No Purchase, no pixel events here — the web pixel owns events.
(function () {
  var script = document.currentScript;
  var appServerUrl = script && script.dataset.appServerUrl;
  var shop = script && script.dataset.shop;
  var KEY = 'ecomate_attribution';
  var CTX_KEY = 'ecomate_ctx_id';

  function cookie(name) {
    var m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : null;
  }
  function ctxId() {
    var id = null;
    try { id = localStorage.getItem(CTX_KEY); } catch (e) {}
    if (!id) {
      id = 'ctx_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      try { localStorage.setItem(CTX_KEY, id); } catch (e) {}
    }
    return id;
  }

  var params = new URLSearchParams(location.search);
  var incoming = {};
  ['fbclid', 'ttclid', 'gclid', 'gbraid', 'wbraid',
   'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']
    .forEach(function (k) { if (params.get(k)) incoming[k] = params.get(k); });
  if (cookie('_fbp')) incoming.fbp = cookie('_fbp');
  if (cookie('_fbc')) incoming.fbc = cookie('_fbc');
  if (!incoming.fbc && incoming.fbclid) incoming.fbc = 'fb.1.' + Date.now() + '.' + incoming.fbclid;
  incoming.ctx_id = ctxId();
  incoming.landing_url = location.origin + location.pathname;
  if (document.referrer) incoming.referrer = document.referrer.slice(0, 512);

  var existing = {};
  try { existing = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch (e) {}
  // First-touch wins for click ids/UTMs; fbp/fbc refresh to latest cookie.
  var merged = Object.assign({}, incoming, existing);
  if (incoming.fbp) merged.fbp = incoming.fbp;
  if (incoming.fbc) merged.fbc = incoming.fbc;
  merged.ctx_id = existing.ctx_id || incoming.ctx_id;
  try { localStorage.setItem(KEY, JSON.stringify(merged)); } catch (e) {}

  // Write cart attributes only when something changed (avoid cart churn).
  var payload = JSON.stringify(merged);
  var last = null;
  try { last = sessionStorage.getItem(KEY + '_sent'); } catch (e) {}
  if (payload !== last) {
    fetch('/cart/update.js', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      // Per-key _ecomate_<key> attributes are what EcoMate order ingest
      // reads from note_attributes; the JSON blob is for the app itself.
      body: JSON.stringify({ attributes: Object.assign(
        { _ecomate_attribution: payload },
        Object.fromEntries(Object.entries(merged).map(function (e) {
          return ['_ecomate_' + e[0], String(e[1]).slice(0, 512)];
        })),
      ) }),
    }).then(function () {
      try { sessionStorage.setItem(KEY + '_sent', payload); } catch (e) {}
    }).catch(function () {});
  }

  // Clarity: project id comes from EcoMate config via app server.
  if (appServerUrl && shop) {
    fetch(appServerUrl + '/api/config?shop=' + encodeURIComponent(shop))
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (cfg) {
        if (!cfg || !cfg.clarityProjectId || window.clarity) return;
        (function (c, l, a, r, i, t, y) {
          c[a] = c[a] || function () { (c[a].q = c[a].q || []).push(arguments); };
          t = l.createElement(r); t.async = 1; t.src = 'https://www.clarity.ms/tag/' + i;
          y = l.getElementsByTagName(r)[0]; y.parentNode.insertBefore(t, y);
        })(window, document, 'clarity', 'script', cfg.clarityProjectId);
      })
      .catch(function () {});
  }
})();
