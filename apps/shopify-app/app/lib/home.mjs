// Embedded app home (Boss decision 2026-12-13): connection/sync status +
// MAIN toggles only. Detailed configuration (thank-you content, upsells,
// guard rules, tracking destinations) lives in EcoMate tenant admin — this
// page links there conceptually via the EcoMate link, it does not duplicate
// those editors. Dependency-free HTML; App Bridge (Shopify CDN) provides
// the session/ID token every admin API call carries. The page shell itself
// contains no merchant data or secrets — all data loads through the
// authenticated /api/admin/* endpoints.

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

export function renderEmbeddedHome({ apiKey = '', shop = '' } = {}) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="shopify-api-key" content="${esc(apiKey)}">
<title>EcoMate</title>
<script src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script>
<style>
  :root{color-scheme:light dark}
  body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;padding:20px;max-width:760px}
  h1{font-size:20px;margin:0 0 4px} h2{font-size:15px;margin:0 0 8px}
  .sub{opacity:.75;font-size:13px;margin:0 0 16px}
  section{border:1px solid rgba(128,128,128,.35);border-radius:4px;padding:14px;margin:0 0 12px}
  label{display:block;font-size:13px;margin:8px 0 4px}
  input[type=text],input[type=password],input[type=url]{width:100%;box-sizing:border-box;padding:7px 9px;border:1px solid rgba(128,128,128,.5);border-radius:4px;background:transparent;color:inherit}
  .row{display:flex;gap:14px;flex-wrap:wrap;align-items:center}
  .check{display:flex;gap:8px;align-items:flex-start;font-size:13px;margin:8px 0}
  .check input{margin-top:2px}
  button{padding:7px 14px;border:0;border-radius:4px;background:#1446cb;color:#fff;cursor:pointer;font-size:13px}
  button.secondary{background:transparent;color:inherit;border:1px solid rgba(128,128,128,.5)}
  .warn{border-left:3px solid #d97706;padding:8px 10px;font-size:13px;margin:10px 0}
  .ok{color:#15803d}.bad{color:#dc2626}.muted{opacity:.75;font-size:13px}
  #msg{font-size:13px;margin:10px 0;min-height:18px}
  ul{margin:6px 0;padding-left:18px;font-size:13px}
</style></head><body>
<h1>EcoMate</h1>
<p class="sub">${shop ? `Shop: ${esc(shop)} · ` : ''}Connection, sync and main toggles. Detailed settings (thank-you block, upsells, guard rules, tracking) are managed in EcoMate tenant admin.</p>
<div id="msg" role="status"></div>

<section><h2>Connection &amp; sync</h2>
  <div id="status" class="muted">Loading…</div>
  <ul id="warnings"></ul>
  <div class="row"><button id="sync" class="secondary" type="button">Sync config from EcoMate</button></div>
</section>

<section><h2>Link EcoMate store</h2>
  <p class="muted">Connect the store in EcoMate first (Sales Channels → Shopify), then enter its store ID and bridge secret here. The secret is stored encrypted on the app server and never shown again.</p>
  <label>EcoMate API base URL<input id="link-base" type="url" placeholder="https://your-tenant.example/api"></label>
  <label>Store ID<input id="link-store" type="text" autocomplete="off"></label>
  <label>Bridge secret<input id="link-secret" type="password" autocomplete="new-password"></label>
  <div class="row" style="margin-top:10px"><button id="link" type="button">Link store</button></div>
</section>

<section><h2>Checkout</h2>
  <label>Cash on delivery mode</label>
  <div class="row" id="cod-mode">
    <label class="check"><input type="radio" name="codMode" value="popup"> COD popup form</label>
    <label class="check"><input type="radio" name="codMode" value="native"> Shopify native checkout</label>
    <label class="check"><input type="radio" name="codMode" value="both"> Both</label>
  </div>
  <label>If EcoMate is unreachable during checkout</label>
  <div class="row" id="fail-mode">
    <label class="check"><input type="radio" name="failMode" value="open"> Fail open — allow the order (recommended)</label>
    <label class="check"><input type="radio" name="failMode" value="closed"> Fail closed — block checkout</label>
  </div>
  <div class="warn">Native checkout setup (Shopify admin → Settings → Checkout): set customer
  contact method to <strong>Phone number or email</strong> so email is optional, and set
  <strong>shipping address phone number = Required</strong>. Shopify's native phone field
  accepts many formats (017…, 88017…, +88017…, 0088017…, 17…) and auto-formats them;
  strict Bangladeshi operator/digit validation is enforced by EcoMate's validation
  Function and COD form, and EcoMate stores the number as +8801….</div>
  <h2 style="margin-top:14px">Guards</h2>
  <div id="guards"></div>
  <div class="row" style="margin-top:10px"><button id="save-checkout" type="button">Save checkout settings</button></div>
</section>

<section><h2>Tracking</h2>
  <div class="warn">Before enabling tracking, turn Shopify built-in data sharing <strong>OFF</strong>:
  Facebook &amp; Instagram channel, Google &amp; YouTube channel, TikTok channel, and
  Settings → Customer events (remove/disable their pixels). Leaving it on duplicates events
  and fires an instant Purchase outside EcoMate control. Shopify does not expose this toggle
  via API, so EcoMate cannot check it for you.</div>
  <label class="check"><input type="checkbox" id="tracking-confirm">
    <span>I confirm Shopify built-in data sharing is OFF for this store.</span></label>
  <label class="check"><input type="checkbox" id="tracking-enabled">
    <span>Enable EcoMate tracking (pre-purchase events; Purchase is sent by EcoMate only).</span></label>
  <p class="muted">This confirmation gates tracking only — install, COD, guards and orders work without it.</p>
  <div class="row"><button id="save-tracking" type="button">Save tracking settings</button></div>
</section>

<script>
var SHOP = ${JSON.stringify(shop)};
var GUARDS = [
  ['phoneValidation','Bangladeshi phone validation'],
  ['blocklist','Phone/IP block check'],
  ['orderRestriction','Repeat-order restriction'],
  ['codCeiling','COD ceiling (hide COD above limit)'],
  ['incompleteCapture','Incomplete checkout capture']
];
function msg(t, ok){ var el=document.getElementById('msg'); el.textContent=t||''; el.className=ok?'ok':'bad'; }
async function api(path, opts){
  opts = opts || {}; opts.headers = Object.assign({'content-type':'application/json'}, opts.headers||{});
  try { if (window.shopify && shopify.idToken) opts.headers.authorization = 'Bearer ' + await shopify.idToken(); } catch(e){}
  var res = await fetch(path, opts);
  var data = await res.json().catch(function(){ return {}; });
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}
function radio(name, value){ document.querySelectorAll('input[name="'+name+'"]').forEach(function(r){ r.checked = r.value===value; }); }
function radioVal(name){ var r=document.querySelector('input[name="'+name+'"]:checked'); return r?r.value:null; }
async function load(){
  try {
    var s = await api('/api/admin/status' + (SHOP ? '?shop='+encodeURIComponent(SHOP) : ''));
    var el = document.getElementById('status');
    el.textContent = s.linked
      ? 'Linked to EcoMate store ' + (s.storeId||'') + ' · tracking ' + (s.settings.trackingEnabled?'on':'off')
        + ' · server events: ' + (s.serverMode||'n/a') + (s.lastSyncAt ? ' · last sync ' + s.lastSyncAt : ' · not synced yet')
      : 'Installed, not linked yet — link your EcoMate store below. The app stays inert until linked.';
    document.getElementById('warnings').innerHTML = (s.warnings||[]).map(function(w){
      return '<li>' + String(w.message||w.code||'').replace(/</g,'&lt;') + '</li>';
    }).join('');
    if (s.settings) {
      radio('codMode', s.settings.codMode); radio('failMode', s.settings.failMode);
      document.getElementById('guards').innerHTML = GUARDS.map(function(g){
        return '<label class="check"><input type="checkbox" data-guard="'+g[0]+'"'+(s.settings.guards[g[0]]?' checked':'')+'><span>'+g[1]+'</span></label>';
      }).join('');
      document.getElementById('tracking-confirm').checked = !!s.settings.tracking.builtInDataSharingOffConfirmed;
      document.getElementById('tracking-enabled').checked = !!s.settings.tracking.enabled;
    }
    msg('');
  } catch(e) {
    document.getElementById('status').textContent = 'Could not load status. Open this app from inside Shopify admin so it can authenticate.';
    msg(e.message);
  }
}
document.getElementById('sync').onclick = async function(){
  try { var r = await api('/api/admin/sync', {method:'POST', body: JSON.stringify({shop:SHOP||undefined})});
    msg('Synced. Web pixel: ' + (r.webPixelId||'ok'), true); load();
  } catch(e){ msg(e.message); }
};
document.getElementById('link').onclick = async function(){
  try { await api('/api/admin/link', {method:'POST', body: JSON.stringify({
      shop: SHOP||undefined,
      baseUrl: document.getElementById('link-base').value.trim(),
      storeId: document.getElementById('link-store').value.trim(),
      secret: document.getElementById('link-secret').value
    })});
    document.getElementById('link-secret').value='';
    msg('EcoMate store linked. Sync config to activate pixel + guards + thank-you block.', true); load();
  } catch(e){ msg(e.message); }
};
document.getElementById('save-checkout').onclick = async function(){
  var guards = {};
  document.querySelectorAll('[data-guard]').forEach(function(c){ guards[c.dataset.guard]=c.checked; });
  try { await api('/api/admin/settings', {method:'POST', body: JSON.stringify({
      shop: SHOP||undefined, codMode: radioVal('codMode'), failMode: radioVal('failMode'), guards: guards })});
    msg('Checkout settings saved.', true);
  } catch(e){ msg(e.message); }
};
document.getElementById('save-tracking').onclick = async function(){
  try { await api('/api/admin/settings', {method:'POST', body: JSON.stringify({
      shop: SHOP||undefined,
      tracking: {
        builtInDataSharingOffConfirmed: document.getElementById('tracking-confirm').checked,
        enabled: document.getElementById('tracking-enabled').checked
      } })});
    msg('Tracking settings saved. Sync config to push them to the pixel.', true); load();
  } catch(e){ msg(e.message); }
};
load();
</script></body></html>`;
}
