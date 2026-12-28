import { formatSize, type AppRelease, type DownloadPlatform } from '@/lib/downloads';
import type { Locale } from '@/lib/landingTypes';

/**
 * Approved download design (Boss 2026-12-29, Space preview
 * ecomate-downloads-preview): platform-first selector with real
 * platform logos, five compact app cards, one big download button
 * per card for the selected platform, other variants expandable.
 * Rendered inside the existing public-site header/footer — this
 * section carries no EcoMate logo of its own (header/footer lockup
 * is the only one; the EcoMate card tile uses the exact official
 * brand mark geometry, unmodified).
 * Downloads come from the public EcoMate-Releases repo, fetched
 * server-side (fetchAppReleases) so latest is always automatic.
 */

const PF: Array<{ id: DownloadPlatform; name: string; icon: string }> = [
  {
    id: 'android', name: 'Android',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.5 3.5 9.6 6M16.5 3.5 14.4 6"/><path d="M5.5 10.5a6.5 6.5 0 0 1 13 0Z" fill="currentColor" stroke="none"/><circle cx="9.2" cy="8.6" r="1" fill="#1446cb" stroke="none"/><circle cx="14.8" cy="8.6" r="1" fill="#1446cb" stroke="none"/><path d="M5.5 12.5h13v6a1.8 1.8 0 0 1-1.8 1.8H7.3a1.8 1.8 0 0 1-1.8-1.8Z" fill="currentColor" stroke="none"/><path d="M3 13v4.5M21 13v4.5M9 20.3V22M15 20.3V22"/></svg>',
  },
  {
    id: 'windows', name: 'Windows',
    icon: '<svg viewBox="0 0 448 512" fill="currentColor" aria-hidden="true"><path d="M0 93.7l183.6-25.3v177.4H0V93.7zm0 324.6l183.6 25.3V268.4H0v149.9zm203.8 28L448 480V268.4H203.8v177.9zm0-380.6v180.1H448V0L203.8 65.7z"/></svg>',
  },
  {
    id: 'macos', name: 'macOS',
    icon: '<svg viewBox="0 0 384 512" fill="currentColor" aria-hidden="true"><path d="M318.7 268.7c-.2-36.7 16.4-64.4 50-84.8-18.8-26.9-47.2-41.7-84.7-44.6-35.5-2.8-74.3 20.7-88.5 20.7-15 0-49.4-19.7-76.4-19.7C63.3 141.2 4 184.8 4 273.5q0 39.3 14.4 81.2c12.8 36.7 59 126.7 107.2 125.2 25.2-.6 43-17.9 75.8-17.9 31.8 0 48.3 17.9 76.4 17.9 48.6-.7 90.4-82.5 102.6-119.3-65.2-30.7-61.7-90-61.7-91.9zm-56.6-164.2c27.3-32.4 24.8-61.9 24-72.5-24.1 1.4-52 16.4-67.9 34.9-17.5 19.8-27.8 44.3-25.6 71.9 26.1 2 49.9-11.4 69.5-34.3z"/></svg>',
  },
  { id: 'ios', name: 'iOS', icon: '' },
];
PF[3].icon = PF[2].icon;

const stroke = (inner: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;

// Exact official brand mark geometry (brand/04_App-Tile-and-Favicon),
// white on brand tile — never redrawn.
const ECOMATE_TILE =
  '<svg viewBox="0 0 192 192" aria-hidden="true"><rect width="192" height="192" rx="43" fill="#1446CB"/><g transform="translate(-8.45,-10.16) scale(1.0993)" fill="#FFFFFF"><path d="M 98.33 26.71 C 75.42 43.69 34.42 82.87 66.20 107.43 C 59.44 98.66 60.88 81.85 86.90 61.92 C 102.94 49.73 105.11 36.19 98.33 26.71 Z"/><path d="M 115.08 56.21 C 92.17 73.19 51.17 112.37 82.95 136.93 C 76.19 128.16 77.63 111.35 103.65 91.42 C 119.69 79.23 121.86 65.69 115.08 56.21 Z"/><path d="M 131.83 85.71 C 108.92 102.69 67.92 141.87 99.70 166.43 C 92.94 157.66 94.38 140.85 120.40 120.92 C 136.44 108.73 138.61 95.19 131.83 85.71 Z"/></g></svg>';

const APPS = [
  { id: 'inbox', name: 'Inbox', color: 'linear-gradient(135deg,#7c3aed,#a855f7)',
    icon: stroke('<path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5c-1.5 0-3-.4-4.3-1.1L3 20l1.1-5.2A8.5 8.5 0 1 1 21 11.5Z"/><path d="M8.5 10.5h7M8.5 13.5h4"/>'),
    bn: 'Messenger, WhatsApp, Instagram — সব চ্যানেলের মেসেজ এক জায়গায়।',
    en: 'Messenger, WhatsApp and Instagram messages, all in one place.' },
  { id: 'ecomate', name: 'EcoMate', color: 'transparent', icon: ECOMATE_TILE,
    bn: 'পুরো অ্যাডমিন প্যানেল — অর্ডার, পণ্য, ইনবক্স সব এক অ্যাপে।',
    en: 'The full admin panel — orders, products and inbox in one app.' },
  { id: 'orders', name: 'Orders', color: 'linear-gradient(135deg,#f59e0b,#f97316)',
    icon: stroke('<path d="M6 2.8h12V21l-2-1.4L14 21l-2-1.4L10 21l-2-1.4L6 21Z"/><path d="M9 7.5h6M9 11h6M9 14.5h3.5"/>'),
    bn: 'অর্ডার দেখা, স্ট্যাটাস বদল আর কুরিয়ার — দ্রুত হাতে।',
    en: 'View orders, update status and book couriers, fast.' },
  { id: 'packing', name: 'Packing', color: 'linear-gradient(135deg,#0e9f6e,#14b8a6)',
    icon: stroke('<path d="M12 2.8 21 7.6v8.8l-9 4.8-9-4.8V7.6Z"/><path d="M3.2 7.7 12 12.4l8.8-4.7M12 12.4v8.7"/>'),
    bn: 'প্যাকিং আর লেবেল প্রিন্ট — গুদামের কাজ সহজে।',
    en: 'Packing and label printing, made easy for the warehouse.' },
  { id: 'pos', name: 'POS', color: 'linear-gradient(135deg,#e11d63,#f43f5e)',
    icon: stroke('<rect x="5" y="2.8" width="14" height="18.4" rx="2"/><path d="M8.5 6.8h7"/><path d="M8.5 11h.01M12 11h.01M15.5 11h.01M8.5 14.5h.01M12 14.5h.01M15.5 14.5h.01M8.5 18h.01M12 18h.01M15.5 18h.01" stroke-width="2.6"/>'),
    bn: 'দোকানের বিক্রি আর হিসাব — ক্যাশ কাউন্টারের জন্য।',
    en: 'In-store sales and billing for the cash counter.' },
];

const T = {
  bn: {
    title: 'EcoMate অ্যাপ ডাউনলোড',
    sub: 'Android, Windows, macOS আর iOS — সবসময় সর্বশেষ প্রোডাকশন সংস্করণ, সরাসরি আমাদের রিলিজ থেকে।',
    detected: 'আপনার ডিভাইস অনুযায়ী বাছাই করা হয়েছে',
    latest: 'সর্বশেষ', soon: 'শীঘ্রই আসছে', other: 'অন্য সংস্করণ', recommended: 'প্রস্তাবিত',
    dl: (p: string) => `${p}-এর জন্য ডাউনলোড`,
    install: 'ইনস্টল গাইড',
    steps: ['আপনার ডিভাইসের প্ল্যাটফর্ম বাছুন', 'অ্যাপের ডাউনলোড বাটনে চাপ দিন', 'ফাইল খুলে ইনস্টল করুন, একই লগইনে ঢুকুন'],
    faq: 'সাধারণ প্রশ্ন',
    faqs: [
      ['কোন Android সংস্করণ নেব?', 'বেশিরভাগ ফোনে arm64 — ডাউনলোড বাটন সেটাই দেয়। পুরনো ফোনে কাজ না করলে “অন্য সংস্করণ” থেকে armeabi-v7a নিন।'],
      ['আপডেট কীভাবে পাব?', 'এই পেজে সবসময় সর্বশেষ সংস্করণ থাকে। নতুন সংস্করণ এলে এখান থেকে আবার ডাউনলোড করে ইনস্টল করলেই হবে।'],
      ['iOS / macOS কবে আসবে?', 'তৈরি হলেই এই পেজেই ডাউনলোড চালু হয়ে যাবে — আলাদা করে খুঁজতে হবে না।'],
    ],
  },
  en: {
    title: 'Download EcoMate apps',
    sub: 'Android, Windows, macOS and iOS — always the latest production build, straight from our releases.',
    detected: 'Selected for your device',
    latest: 'Latest', soon: 'Coming soon', other: 'Other versions', recommended: 'Recommended',
    dl: (p: string) => `Download for ${p}`,
    install: 'Install guide',
    steps: ['Pick your device platform', 'Tap the app download button', 'Open the file, install, sign in with the same login'],
    faq: 'Common questions',
    faqs: [
      ['Which Android version should I take?', 'arm64 for most phones — that is what the download button gives. If it does not work on an older phone, take armeabi-v7a from “Other versions”.'],
      ['How do I get updates?', 'This page always carries the latest build. When a new one lands, download and install it from here.'],
      ['When are iOS / macOS coming?', 'Downloads switch on right here as soon as they are ready — nothing else to look for.'],
    ],
  },
};

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

export function renderDownloadSection(locale: Locale, releases: AppRelease[]): string {
  const t = T[locale === 'en' ? 'en' : 'bn'];
  const byApp = new Map(releases.map((r) => [r.app, r]));
  const dateFmt = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString(locale === 'en' ? 'en-GB' : 'bn-BD', {
      day: 'numeric', month: 'long', year: 'numeric',
    });
  };

  const selector = PF.map((p, i) =>
    `<button type="button" role="tab" data-dlx-pf="${p.id}" class="${i === 0 ? 'on' : ''}" aria-selected="${i === 0}">${p.icon}<span>${p.name}</span></button>`,
  ).join('');

  const cards = APPS.map((app, idx) => {
    const rel = byApp.get(app.id);
    const main: Record<string, { url: string; size: string }> = {};
    for (const p of PF) {
      const cands = (rel?.assets ?? []).filter((a) => a.platform === p.id);
      const pick = cands.find((a) => a.recommended) ?? cands[0];
      if (pick) main[p.id] = { url: pick.url, size: formatSize(pick.size) };
    }
    const first = main.android;
    const variants = (rel?.assets ?? []).map((a) =>
      `<a class="dlx-var" href="${esc(a.url)}"><span>${esc(a.label)}${a.recommended ? ` <em>${t.recommended}</em>` : ''}</span><span>${esc(formatSize(a.size))}</span></a>`,
    ).join('');
    const meta = rel
      ? `<span class="dlx-dot"></span>${t.latest} · ${esc(dateFmt(rel.publishedAt))}`
      : t.soon;
    return `<article class="dlx-card" style="animation-delay:${idx * 40}ms" data-dlx-main='${esc(JSON.stringify(main))}'>
      <div class="dlx-top">
        <span class="dlx-tile" style="background:${app.color}">${app.icon}</span>
        <div>
          <h2>${app.name} <span class="dlx-badge ${rel ? 'live' : 'soon'}">${rel ? t.latest : t.soon}</span></h2>
          <p class="dlx-desc">${locale === 'en' ? app.en : app.bn}</p>
          <p class="dlx-meta">${meta}</p>
        </div>
      </div>
      ${first
        ? `<a class="dlx-btn" data-dlx-btn href="${esc(first.url)}"><span data-dlx-btn-icon>${PF[0].icon}</span><span data-dlx-btn-label>${t.dl('Android')}</span><span class="dlx-size" data-dlx-btn-size>${esc(first.size)}</span></a>`
        : `<span class="dlx-btn off" data-dlx-btn><span data-dlx-btn-icon>${PF[0].icon}</span><span data-dlx-btn-label>${t.soon}</span><span class="dlx-size" data-dlx-btn-size></span></span>`}
      ${variants ? `<details class="dlx-other"><summary>${t.other}</summary><div>${variants}</div></details>` : ''}
    </article>`;
  }).join('');

  return `<style>${DLX_CSS}</style>
<section class="dlx" aria-label="${esc(t.title)}">
  <div class="dlx-hero">
    <div class="dlx-hero-in">
      <h1>${t.title}</h1>
      <p>${t.sub}</p>
      <div class="dlx-detected"><span class="dlx-dot"></span><span data-dlx-detected>${t.detected}</span></div>
      <div class="dlx-selector" role="tablist" aria-label="Platform">
        <span class="dlx-pill" data-dlx-pill></span>${selector}
      </div>
    </div>
  </div>
  <div class="dlx-grid">${cards}</div>
  <section class="dlx-block"><h2>${t.install}</h2>
    <div class="dlx-steps">${t.steps.map((s, i) => `<div class="dlx-step"><span>${i + 1}</span><p>${s}</p></div>`).join('')}</div>
  </section>
  <section class="dlx-block"><h2>${t.faq}</h2>
    ${t.faqs.map(([q, a]) => `<details class="dlx-faq"><summary>${q}</summary><p>${a}</p></details>`).join('')}
  </section>
</section>`;
}

/** Platform switching: auto-detect, sliding pill, per-card button. */
export const DOWNLOAD_JS = `
(function(){
  var root=document.querySelector('.dlx'); if(!root) return;
  var names={android:'Android',windows:'Windows',macos:'macOS',ios:'iOS'};
  var en=document.documentElement.lang==='en';
  var soon=en?'Coming soon':'শীঘ্রই আসছে';
  var btns=[].slice.call(root.querySelectorAll('[data-dlx-pf]'));
  var pill=root.querySelector('[data-dlx-pill]');
  function pick(pf,focus){
    btns.forEach(function(b,i){
      var on=b.getAttribute('data-dlx-pf')===pf;
      b.classList.toggle('on',on); b.setAttribute('aria-selected',on?'true':'false');
      if(on&&pill) pill.style.transform='translateX('+(i*100)+'%)';
    });
    root.querySelectorAll('.dlx-card').forEach(function(card){
      var main={}; try{main=JSON.parse(card.getAttribute('data-dlx-main')||'{}');}catch(e){}
      var hit=main[pf];
      var old=card.querySelector('[data-dlx-btn]'); if(!old) return;
      var el=document.createElement(hit?'a':'span');
      el.className='dlx-btn'+(hit?'':' off'); el.setAttribute('data-dlx-btn','');
      if(hit) el.href=hit.url;
      var icon=btns.filter(function(b){return b.getAttribute('data-dlx-pf')===pf;})[0];
      el.innerHTML='<span data-dlx-btn-icon>'+(icon?icon.querySelector('svg').outerHTML:'')+'</span>'
        +'<span data-dlx-btn-label>'+(hit?(en?'Download for ':'')+names[pf]+(en?'':'-এর জন্য ডাউনলোড'):soon)+'</span>'
        +'<span class="dlx-size" data-dlx-btn-size>'+(hit?hit.size:'')+'</span>';
      old.replaceWith(el);
    });
    try{localStorage.setItem('ecomate-dl-platform',pf);}catch(e){}
  }
  btns.forEach(function(b){b.addEventListener('click',function(){pick(b.getAttribute('data-dlx-pf'));});});
  var ua=navigator.userAgent||'';
  var detected=/Android/i.test(ua)?'android':/iPhone|iPad|iPod/i.test(ua)?'ios':/Macintosh|Mac OS/i.test(ua)?'macos':'windows';
  var saved=null; try{saved=localStorage.getItem('ecomate-dl-platform');}catch(e){}
  pick(names[saved]?saved:detected);
})();`;

const DLX_CSS = `
.dlx{--brand:#1446cb;--deep:#0a2e8f;--bright:#1f6bff;--card:#fff;--ink:#0e1a33;--muted:#5a6a8a;--line:#dbe4f7;--grey:#e7ecf6;--grey-ink:#7c8aa8;--green:#0e9f6e;max-width:1060px;margin:0 auto;padding:0 0 8px}
[data-theme="dark"] .dlx{--card:#101c38;--ink:#eef3ff;--muted:#9db0d4;--line:#22345e;--grey:#1a2949;--grey-ink:#7f93ba}
.dlx-hero{margin-top:16px;border-radius:26px;position:relative;overflow:hidden;color:#fff;background:linear-gradient(128deg,var(--deep),var(--brand) 52%,var(--bright) 115%);padding:34px 22px 26px;box-shadow:0 22px 44px rgba(10,46,143,.35)}
.dlx-hero-in{position:relative;animation:dlx-rise .7s cubic-bezier(.2,.8,.25,1) both}
@keyframes dlx-rise{from{opacity:0;transform:translateY(18px)}to{opacity:1;transform:none}}
.dlx-hero h1{font-size:clamp(32px,7.4vw,52px);font-weight:800;line-height:1.14;margin:0}
.dlx-hero p{margin-top:10px;font-size:clamp(16px,3.6vw,19px);color:rgba(255,255,255,.86);max-width:34em;line-height:1.55}
.dlx-detected{margin-top:16px;font-size:14px;font-weight:600;color:rgba(255,255,255,.78);display:flex;align-items:center;gap:7px}
.dlx-dot{width:8px;height:8px;border-radius:50%;background:#3ddc97;box-shadow:0 0 0 4px rgba(61,220,151,.25);display:inline-block;flex:none}
.dlx-selector{margin-top:14px;background:rgba(255,255,255,.16);border:1px solid rgba(255,255,255,.28);border-radius:18px;padding:5px;display:grid;grid-template-columns:repeat(4,1fr);position:relative}
.dlx-pill{position:absolute;top:5px;bottom:5px;left:5px;width:calc((100% - 10px)/4);background:#fff;border-radius:14px;box-shadow:0 6px 16px rgba(6,24,74,.35);transition:transform .45s cubic-bezier(.34,1.35,.4,1)}
.dlx-selector button{position:relative;z-index:1;min-height:58px;border-radius:14px;color:#fff;background:none;border:0;cursor:pointer;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;font:inherit;font-weight:700;font-size:14px;transition:color .25s;padding:6px 2px}
.dlx-selector button svg{width:21px;height:21px;flex:none}
.dlx-selector button.on{color:var(--brand)}
.dlx-grid{display:grid;gap:14px;margin-top:18px}
.dlx-card{background:var(--card);border:1px solid var(--line);border-radius:20px;padding:18px;box-shadow:0 10px 30px rgba(20,70,203,.10);animation:dlx-rise .55s cubic-bezier(.2,.8,.25,1) both;color:var(--ink)}
.dlx-top{display:flex;gap:14px;align-items:flex-start}
.dlx-tile{width:54px;height:54px;border-radius:16px;flex:none;display:grid;place-items:center;color:#fff;overflow:hidden}
.dlx-tile svg{width:27px;height:27px}
.dlx-tile svg[viewBox="0 0 192 192"]{width:54px;height:54px}
.dlx-card h2{font-size:21px;font-weight:800;line-height:1.2;display:flex;align-items:center;gap:9px;flex-wrap:wrap;margin:0}
.dlx-badge{font-size:12.5px;font-weight:700;padding:2px 10px;border-radius:999px;line-height:1.5}
.dlx-badge.live{background:rgba(14,159,110,.13);color:var(--green)}
.dlx-badge.soon{background:var(--grey);color:var(--grey-ink)}
.dlx-desc{color:var(--muted);font-size:16px;line-height:1.5;margin-top:3px}
.dlx-meta{margin-top:7px;font-size:14px;color:var(--muted);font-weight:600;display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.dlx-btn{margin-top:16px;min-height:52px;border-radius:14px;background:var(--brand);color:#fff!important;display:flex;align-items:center;gap:10px;padding:0 18px;font-weight:700;font-size:16.5px;text-decoration:none;box-shadow:0 8px 20px rgba(20,70,203,.35);transition:transform .16s}
.dlx-btn:active{transform:scale(.97)}
.dlx-btn svg{width:20px;height:20px;flex:none}
.dlx-btn .dlx-size{margin-left:auto;background:rgba(255,255,255,.2);padding:2px 10px;border-radius:999px;font-size:13.5px}
.dlx-btn.off{background:var(--grey);color:var(--grey-ink)!important;box-shadow:none;cursor:default}
.dlx-other{margin-top:10px}
.dlx-other summary{cursor:pointer;font-weight:700;color:var(--brand);font-size:15px;padding:6px 0}
.dlx-var{display:flex;justify-content:space-between;gap:12px;padding:10px 4px;border-top:1px solid var(--line);color:var(--ink);text-decoration:none;font-weight:600}
.dlx-var em{font-style:normal;color:var(--green);font-size:13px}
.dlx-block{margin-top:26px;color:var(--ink)}
.dlx-block h2{font-size:24px;font-weight:800;margin:0 0 12px}
.dlx-steps{display:grid;gap:12px}
.dlx-step{display:flex;gap:12px;align-items:center;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:14px 16px}
.dlx-step span{width:30px;height:30px;border-radius:50%;background:var(--brand);color:#fff;display:grid;place-items:center;font-weight:800;flex:none}
.dlx-step p{margin:0;font-size:16px}
.dlx-faq{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:6px 16px;margin-bottom:10px}
.dlx-faq summary{cursor:pointer;font-weight:700;font-size:16.5px;padding:10px 0}
.dlx-faq p{color:var(--muted);line-height:1.6;margin:0 0 12px}
@media(min-width:760px){.dlx-grid{grid-template-columns:1fr 1fr}.dlx-steps{grid-template-columns:repeat(3,1fr)}.dlx-selector{max-width:620px}.dlx-selector button{flex-direction:row;gap:9px;min-height:54px;font-size:16px}}
@media(prefers-reduced-motion:reduce){.dlx-hero-in,.dlx-card{animation:none}.dlx-pill{transition:none}}
`;
