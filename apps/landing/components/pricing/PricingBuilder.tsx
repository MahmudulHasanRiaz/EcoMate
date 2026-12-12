'use client';
/**
 * Pricing page — exact port of the Boss-approved preview space
 * (ecomate-pricing-offer-preview): same markup structure, CSS tokens,
 * Bangla copy, sliders, billing toggle, showcase, modules and builder.
 * Plan price/credit/rate/trial come from the console public API;
 * module prices come from public add-ons when published, otherwise the
 * approved preview price is shown (console add-ons are still private).
 */
import React, { useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import type { PublicAddOn, PublicPlan } from '@/lib/plans';
import { WhatsAppIcon } from '@/components/v3/BrandIcons';
import { Reveal } from '@/components/motion/Reveal';
import { staggerDelayMs } from '@/lib/motion';
import { useLanding } from '@/components/shell/useLanding';
import { buildWhatsAppUrl, fillMessageTemplate } from '@/lib/contact';

const CSS = `.prx{
    --bg:#07080e;
    --bg-2:#0b0d16;
    --surface:#10121e;
    --surface-2:#151828;
    --surface-3:#1b1e33;
    --ink:#f2f3fa;
    --ink-2:#a6adc2;
    --ink-3:#6d7490;
    --line:#23263a;
    --line-bright:#343856;
    --brand:#a5b4fc;
    --brand-2:#818cf8;
    --brand-solid:#6366f1;
    --brand-deep:#4f46e5;
    --brand-soft:rgba(99,102,241,.14);
    --on-brand:#ffffff;
    --glow:rgba(99,102,241,.28);
    --radius:4px;
    --radius-lg:6px;
    --shadow:0 1px 0 rgba(255,255,255,.04) inset, 0 12px 32px rgba(0,0,0,.28);
    --shadow-pop:0 1px 0 rgba(255,255,255,.08) inset, 0 20px 48px rgba(79,70,229,.28), 0 8px 20px rgba(0,0,0,.35);
  }
  @media (prefers-color-scheme: light){.prx{
      --bg:#f6f6fb;
      --bg-2:#eef0fa;
      --surface:#ffffff;
      --surface-2:#f4f4fa;
      --surface-3:#ececf8;
      --ink:#12131f;
      --ink-2:#52586e;
      --ink-3:#8a90a6;
      --line:#e2e3ef;
      --line-bright:#c9cbe2;
      --brand:#4f46e5;
      --brand-2:#4338ca;
      --brand-solid:#4f46e5;
      --brand-deep:#4338ca;
      --brand-soft:#eeeefc;
      --glow:rgba(79,70,229,.16);
      --shadow:0 1px 2px rgba(18,19,31,.04), 0 12px 32px rgba(18,19,31,.06);
      --shadow-pop:0 16px 40px rgba(79,70,229,.16), 0 4px 14px rgba(18,19,31,.08);
    }
  }.prx *{box-sizing:border-box;scrollbar-width:none}.prx *::-webkit-scrollbar{display:none;width:0;height:0}.prx{scroll-behavior:smooth}.prx{
    margin:0;color:var(--ink);
    font-family:var(--font-bangla,"Hind Siliguri"),system-ui,-apple-system,"Segoe UI",sans-serif;
    line-height:1.55;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;
    background:
      radial-gradient(900px 480px at 50% -120px, var(--glow), transparent 62%),
      radial-gradient(700px 380px at 92% 18%, rgba(99,102,241,.07), transparent 60%),
      linear-gradient(180deg, var(--bg-2), var(--bg) 420px);
    background-color:var(--bg);
    padding-bottom:max(env(safe-area-inset-bottom,0px),var(--bottom-padding,0px));
  }.prx button,.prx [role="button"],.prx select,.prx summary,.prx input:not([type="checkbox"],[type="radio"]){min-height:2.25rem}.prx .wrap{max-width:1120px;margin:0 auto;padding:0 20px}
  @media(max-width:480px){.prx .wrap{padding:0 16px}}.prx h1,.prx h2,.prx h3{font-family:var(--font-baloo,"Baloo Da 2"),var(--font-bangla,"Hind Siliguri"),sans-serif;line-height:1.15;margin:0;text-wrap:balance}.prx p{margin:0}.prx .num{font-variant-numeric:tabular-nums;letter-spacing:.01em}.prx ::selection{background:var(--brand-solid);color:#fff}.prx .hero{padding:56px 0 8px;text-align:center;position:relative}
  @media(max-width:640px){.prx .hero{padding:38px 0 4px}}.prx .trial-pill{
    display:inline-flex;align-items:center;gap:8px;
    color:var(--brand);border:1px solid var(--line-bright);border-radius:999px;
    padding:5px 13px 5px 11px;font-weight:600;font-size:13px;background:color-mix(in srgb, var(--surface) 82%, transparent);
    box-shadow:0 1px 0 rgba(255,255,255,.05) inset, 0 6px 18px rgba(0,0,0,.14);backdrop-filter:blur(8px);
  }.prx .trial-pill .dot{width:7px;height:7px;border-radius:50%;background:var(--brand-2);flex:none;box-shadow:0 0 0 4px var(--brand-soft), 0 0 12px var(--brand-2)}.prx .hero h1{font-size:clamp(32px,6vw,52px);font-weight:800;margin:20px auto 12px;max-width:680px;letter-spacing:-.01em}.prx .hero h1 em{font-style:normal;background:linear-gradient(92deg,var(--brand) 0%,var(--brand-2) 45%,#c7d2fe 100%);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:transparent}
  @media (prefers-color-scheme: light){.prx .hero h1 em{background:linear-gradient(92deg,#4f46e5,#6366f1 55%,#818cf8);-webkit-background-clip:text;background-clip:text}}.prx .hero .sub{color:var(--ink-2);font-size:clamp(15.5px,2.4vw,17.5px);line-height:1.65;max-width:560px;margin:0 auto;font-weight:500}.prx .finder{
    margin:30px auto 0;max-width:760px;text-align:left;
    background:linear-gradient(180deg, color-mix(in srgb, var(--surface) 92%, var(--brand-solid) 8%), var(--surface));
    border:1px solid var(--line-bright);border-radius:var(--radius-lg);
    padding:18px 20px 16px;box-shadow:var(--shadow);position:relative;overflow:hidden;
  }.prx .finder::before{content:"";position:absolute;inset:0 0 auto 0;height:1px;background:linear-gradient(90deg,transparent,var(--brand),transparent);opacity:.65}
  @media(max-width:640px){.prx .finder{padding:16px}}.prx .finder-top{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;flex-wrap:wrap}.prx .finder-label{font-size:13px;font-weight:700;color:var(--ink-3);letter-spacing:.04em}.prx .finder-value{font-family:var(--font-baloo,"Baloo Da 2"),sans-serif;font-size:30px;font-weight:800;line-height:1;margin-top:2px}.prx .finder-value small{font-family:var(--font-bangla,"Hind Siliguri"),sans-serif;font-size:14px;font-weight:600;color:var(--ink-2)}.prx .finder-rec{text-align:right}
  @media(max-width:520px){.prx .finder-rec{text-align:left}}.prx .finder-rec .rlabel{font-size:12.5px;color:var(--ink-3);font-weight:600}.prx .finder-rec .rplan{font-weight:700;font-size:16px;color:var(--brand)}.prx .finder-rec .rrate{font-size:13.5px;color:var(--ink-2)}.prx .finder-rec .rrate b{color:var(--ink)}.prx .slider-wrap{margin-top:14px}.prx input[type="range"].vol{
    -webkit-appearance:none;appearance:none;width:100%;height:28px;min-height:28px;background:transparent;cursor:pointer;--fill:12%;
  }.prx input[type="range"].vol::-webkit-slider-runnable-track{height:6px;border-radius:999px;background:linear-gradient(90deg,var(--brand-solid),var(--brand-2) var(--fill),var(--line) var(--fill))}.prx input[type="range"].vol::-webkit-slider-thumb{-webkit-appearance:none;width:22px;height:22px;margin-top:-8px;border-radius:50%;background:#fff;border:2px solid var(--brand-solid);box-shadow:0 2px 10px rgba(79,70,229,.45), 0 0 0 5px var(--brand-soft);transition:box-shadow .18s, transform .18s}.prx input[type="range"].vol:active::-webkit-slider-thumb{transform:scale(1.12);box-shadow:0 2px 12px rgba(79,70,229,.55), 0 0 0 8px var(--brand-soft)}.prx input[type="range"].vol::-moz-range-track{height:6px;border-radius:999px;background:var(--line)}.prx input[type="range"].vol::-moz-range-progress{height:6px;border-radius:999px;background:linear-gradient(90deg,var(--brand-solid),var(--brand-2))}.prx input[type="range"].vol::-moz-range-thumb{width:20px;height:20px;border-radius:50%;background:#fff;border:2px solid var(--brand-solid);box-shadow:0 2px 10px rgba(79,70,229,.45), 0 0 0 5px var(--brand-soft)}.prx input[type="range"].vol:focus-visible{outline:2px solid var(--brand);outline-offset:4px;border-radius:999px}.prx .slider-scale{display:flex;justify-content:space-between;font-size:12px;color:var(--ink-3);font-weight:600;margin-top:1px}.prx .finder-note{margin-top:8px;font-size:13px;color:var(--ink-3)}.prx .finder-note b{color:var(--ink-2);font-weight:600}.prx .plans{display:grid;grid-template-columns:1fr;gap:12px;margin:22px 0 0;align-items:stretch}
  @media(min-width:640px){.prx .plans{grid-template-columns:1fr 1fr}}
  @media(min-width:1024px){.prx .plans{grid-template-columns:repeat(4,1fr)}}.prx .plan{
    background:linear-gradient(180deg, var(--surface), var(--bg-2));
    border:1px solid var(--line);border-radius:var(--radius-lg);
    padding:20px 18px 18px;display:flex;flex-direction:column;position:relative;
    box-shadow:var(--shadow);transition:transform .22s ease, border-color .22s ease, box-shadow .22s ease;
  }.prx .plan:hover{transform:translateY(-3px);border-color:var(--line-bright)}.prx .plan.popular{
    border-color:var(--brand-solid);
    background:linear-gradient(180deg, color-mix(in srgb, var(--surface-3) 70%, var(--brand-solid) 12%), var(--surface));
    box-shadow:var(--shadow-pop);
  }
  @media(min-width:1024px){.prx .plan.popular{transform:translateY(-8px)}.prx .plan.popular:hover{transform:translateY(-11px)}}.prx .plan.recommended{border-color:var(--brand);box-shadow:var(--shadow-pop), 0 0 0 1px var(--brand) inset}.prx .plan .pname{
    display:flex;justify-content:space-between;align-items:center;gap:8px;
    font-weight:700;font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:var(--ink-2);
  }.prx .plan .pop-tag{
    color:#fff;background:linear-gradient(90deg,var(--brand-deep),var(--brand-solid));
    font-size:11.5px;font-weight:700;letter-spacing:0;text-transform:none;white-space:nowrap;
    padding:3px 8px;border-radius:999px;box-shadow:0 4px 12px rgba(79,70,229,.35);
  }.prx .plan .rec-tag{display:none;color:var(--brand);font-size:11.5px;font-weight:700;white-space:nowrap;border:1px solid var(--brand);padding:2px 7px;border-radius:999px}.prx .plan.recommended:not(.popular) .rec-tag{display:inline-block}.prx .plan .price{display:flex;align-items:baseline;gap:5px;margin:14px 0 0}.prx .plan .price .amt{font-family:var(--font-baloo,"Baloo Da 2"),sans-serif;font-size:42px;font-weight:800;line-height:.95;letter-spacing:-.01em}.prx .plan.popular .price .amt{background:linear-gradient(180deg,var(--ink),var(--brand));-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:transparent}.prx .plan .price .per{color:var(--ink-3);font-size:14px;font-weight:600}.prx .plan .meta{
    margin-top:10px;font-size:14px;line-height:1.5;color:var(--ink-2);
    padding:12px;border:1px solid var(--line);border-radius:var(--radius);background:color-mix(in srgb, var(--surface-2) 72%, transparent);
  }.prx .plan .meta b{color:var(--ink);font-weight:700}.prx .plan .meta .sep{color:var(--ink-3);margin:0 3px}.prx .extra{margin-top:12px;padding:12px;border:1px solid var(--line);border-radius:var(--radius);background:color-mix(in srgb, var(--surface-2) 60%, transparent)}.prx .extra-head{display:flex;justify-content:space-between;align-items:baseline;gap:8px}.prx .extra-head .elabel{font-size:12.5px;font-weight:700;color:var(--ink-2);letter-spacing:.02em}.prx .extra-head .eval{font-size:13px;font-weight:800;color:var(--brand);white-space:nowrap}.prx .extra-head .eval.zero{color:var(--ink-3);font-weight:600}.prx input[type="range"].mini{-webkit-appearance:none;appearance:none;width:100%;height:22px;min-height:22px;background:transparent;cursor:pointer;--fill:0%;margin:2px 0 0;display:block}.prx input[type="range"].mini::-webkit-slider-runnable-track{height:4px;border-radius:999px;background:linear-gradient(90deg,var(--brand-solid),var(--brand-2) var(--fill),var(--line) var(--fill))}.prx input[type="range"].mini::-webkit-slider-thumb{-webkit-appearance:none;width:16px;height:16px;margin-top:-6px;border-radius:50%;background:#fff;border:2px solid var(--brand-solid);box-shadow:0 1px 6px rgba(79,70,229,.45),0 0 0 3px var(--brand-soft);transition:transform .15s,box-shadow .15s}.prx input[type="range"].mini:active::-webkit-slider-thumb{transform:scale(1.15);box-shadow:0 1px 8px rgba(79,70,229,.55),0 0 0 5px var(--brand-soft)}.prx input[type="range"].mini::-moz-range-track{height:4px;border-radius:999px;background:var(--line)}.prx input[type="range"].mini::-moz-range-progress{height:4px;border-radius:999px;background:linear-gradient(90deg,var(--brand-solid),var(--brand-2))}.prx input[type="range"].mini::-moz-range-thumb{width:14px;height:14px;border-radius:50%;background:#fff;border:2px solid var(--brand-solid);box-shadow:0 1px 6px rgba(79,70,229,.45),0 0 0 3px var(--brand-soft)}.prx input[type="range"].mini:focus-visible{outline:2px solid var(--brand);outline-offset:3px;border-radius:999px}.prx .extra-live{display:flex;gap:8px;margin-top:6px}.prx .extra-live>div{flex:1;background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:6px 8px;text-align:center}.prx .extra-live span{display:block;font-size:11px;font-weight:600;color:var(--ink-3);line-height:1.3}.prx .extra-live b{display:block;font-size:14.5px;font-weight:800;color:var(--ink);line-height:1.35;font-variant-numeric:tabular-nums}.prx .extra-live b.hl{color:var(--brand)}.prx .extra-note{margin-top:8px;font-size:11.5px;line-height:1.45;color:var(--ink-3);text-align:center}.prx .extra-note b{color:var(--ink-2);font-weight:700}.prx .plan.trial-card{
    grid-column:1/-1;flex-direction:row;align-items:center;gap:22px;
    border-color:rgba(34,197,94,.42);
    background:linear-gradient(120deg, rgba(34,197,94,.10), color-mix(in srgb, var(--surface) 88%, var(--brand-solid) 12%) 55%, var(--surface));
  }.prx .plan.trial-card:hover{border-color:rgba(34,197,94,.65)}
  @media(max-width:639px){.prx .plan.trial-card{flex-direction:column;align-items:stretch;gap:14px}}.prx .trial-main{flex:1;min-width:0}.prx .trial-tag{color:#052e16;background:linear-gradient(135deg,#4ade80,#22c55e);font-size:11.5px;font-weight:800;letter-spacing:0;text-transform:none;white-space:nowrap;padding:3px 9px;border-radius:999px;box-shadow:0 4px 12px rgba(34,197,94,.35)}.prx .trial-head{font-family:var(--font-baloo,"Baloo Da 2"),sans-serif;font-size:clamp(22px,3.4vw,28px);font-weight:800;margin-top:10px;line-height:1.2}.prx .trial-head span{color:#4ade80}
  @media (prefers-color-scheme: light){.prx .trial-head span{color:#16a34a}}.prx .trial-desc{color:var(--ink-2);font-size:14.5px;line-height:1.6;margin-top:6px;max-width:560px}.prx .plan.trial-card .cta{margin-top:0;width:auto;flex:none;padding:11px 24px;background:linear-gradient(90deg,var(--brand-deep),var(--brand-solid));border-color:transparent;color:var(--on-brand);box-shadow:0 8px 20px rgba(79,70,229,.32)}.prx .plan.trial-card .cta:hover{background:linear-gradient(90deg,var(--brand-deep),var(--brand-solid));border-color:transparent;filter:brightness(1.08)}
  @media(max-width:639px){.prx .plan.trial-card .cta{width:100%}}.prx .plan .cta{
    margin-top:12px;width:100%;border:1px solid var(--line-bright);cursor:pointer;border-radius:var(--radius);
    font-family:inherit;font-size:15px;font-weight:700;padding:9px 12px;min-height:42px;
    background:var(--surface-2);color:var(--ink);transition:background .18s, border-color .18s, transform .12s, box-shadow .18s;
  }.prx .plan .cta:hover{border-color:var(--brand);background:var(--surface-3)}.prx .plan.popular .cta{background:linear-gradient(90deg,var(--brand-deep),var(--brand-solid));border-color:transparent;color:var(--on-brand);box-shadow:0 8px 20px rgba(79,70,229,.32)}.prx .plan.popular .cta:hover{filter:brightness(1.08)}.prx .plan .cta:active{transform:scale(.98)}.prx .credit-note{
    margin:18px auto 0;max-width:640px;text-align:center;color:var(--ink-2);font-size:14px;line-height:1.65;
  }.prx .credit-note b{color:var(--ink);font-weight:700}.prx .billing-wrap{display:flex;flex-direction:column;align-items:center;gap:10px;margin:36px auto 4px}.prx .billing-toggle{display:inline-flex;flex-wrap:nowrap;justify-content:center;align-items:center;gap:2px;background:color-mix(in srgb, var(--surface) 88%, var(--brand-solid) 12%);border:1px solid var(--line-bright);border-radius:999px;padding:3px;box-shadow:var(--shadow), 0 1px 0 rgba(255,255,255,.05) inset}.prx .billing-toggle button{position:relative;overflow:visible;border:0;background:transparent;color:var(--ink-2);font-family:inherit;font-weight:700;font-size:13.5px;padding:6px 18px;border-radius:999px;cursor:pointer;min-height:32px;line-height:1.2;white-space:nowrap;transition:background .18s, color .18s, box-shadow .18s}.prx .billing-toggle button:hover{color:var(--ink)}.prx .billing-toggle button:focus-visible{outline:2px solid var(--brand);outline-offset:2px}.prx .billing-toggle button[aria-checked="true"]{background:linear-gradient(135deg,var(--brand-deep),var(--brand-solid) 60%,var(--brand-2));color:#fff;box-shadow:0 4px 14px rgba(79,70,229,.38), 0 1px 0 rgba(255,255,255,.22) inset}.prx .billing-toggle button[aria-checked="true"]:hover{color:#fff}.prx .free-badge{
    position:absolute;top:-11px;right:-2px;z-index:2;pointer-events:none;white-space:nowrap;
    font-size:10px;font-weight:800;letter-spacing:.01em;line-height:1;
    color:#ecfdf5;background:linear-gradient(135deg,#22c55e,#16a34a);
    padding:4px 7px 3px;border-radius:999px;
    border:1.5px solid var(--bg);
    box-shadow:0 4px 10px rgba(22,163,74,.45);
    transition:transform .18s ease, box-shadow .18s ease;
  }.prx .free-badge.best{background:linear-gradient(135deg,#4ade80,#22c55e 45%,#6366f1);box-shadow:0 4px 12px rgba(34,197,94,.5)}.prx .billing-toggle button[aria-checked="true"] .free-badge{transform:translateY(-1px) scale(1.06)}
  @media(max-width:640px){.prx .billing-wrap{align-items:stretch}.prx .billing-toggle{display:flex;width:100%}.prx .billing-toggle button{flex:1 1 0;padding:6px 8px}
  }
  @media(max-width:480px){.prx .billing-toggle button{padding:6px 8px;font-size:13px}.prx .free-badge{top:-10px;right:4px;font-size:9.5px;padding:3.5px 6px 2.5px}
  }.prx .billing-hint{font-size:12.5px;color:var(--ink-3);text-align:center}.prx .billing-hint b{color:var(--brand)}.prx .plan .per-day{margin-top:6px;font-size:13px;font-weight:700;color:var(--brand)}.prx .plan .bill-note{font-size:12px;color:var(--ink-3);margin-top:2px;line-height:1.4}.prx .never-block{margin:18px auto 0;max-width:760px;background:linear-gradient(90deg,rgba(34,197,94,.14),rgba(99,102,241,.14));border:1px solid rgba(34,197,94,.35);color:var(--ink);border-radius:var(--radius-lg);padding:14px 16px;text-align:center;font-size:15px;line-height:1.65;font-weight:600}.prx .never-block b{color:#4ade80}
  @media (prefers-color-scheme: light){.prx .never-block b{color:#15803d}.prx .never-block{border-color:#bbf7d0}}.prx .wa-row{display:flex;justify-content:center;margin-top:14px}.prx .wa-btn{display:inline-flex;align-items:center;gap:8px;background:#25D366;color:#052e16;font-weight:800;font-size:14.5px;text-decoration:none;padding:10px 18px;border-radius:999px;min-height:44px;box-shadow:0 8px 20px rgba(37,211,102,.28);transition:filter .15s,transform .12s}.prx .wa-btn:hover{filter:brightness(1.05)}.prx .wa-btn:active{transform:scale(.98)}.prx .wa-btn svg{width:19px;height:19px;flex:none}.prx .wa-ico{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;flex:none;border-radius:50%;background:#075e54;box-shadow:0 4px 12px rgba(7,94,84,.35)}.prx .wa-ico svg{width:19px;height:19px}.prx .wa-ico-sm{width:22px;height:22px;background:#25D366;box-shadow:0 3px 9px rgba(37,211,102,.35)}.prx .wa-ico-sm svg{width:14px;height:14px}.prx .builder-links a.wa-link{display:inline-flex;align-items:center;gap:7px}.prx .wa-btn.light{width:100%;justify-content:center;border-radius:var(--radius)}.prx .trust-line{margin:22px auto 0;max-width:760px;text-align:center;color:var(--ink-2);font-size:13.5px;line-height:1.7;padding:14px 16px;border:1px dashed var(--line-bright);border-radius:var(--radius-lg);background:color-mix(in srgb,var(--surface) 70%,transparent)}.prx .trust-line b{color:var(--ink)}.prx section{padding:64px 0 0}
  @media(max-width:640px){.prx section{padding:48px 0 0}}.prx .sec-head{max-width:620px;margin:0 auto 24px;text-align:center}.prx .sec-head .rule{width:36px;height:3px;border-radius:999px;background:linear-gradient(90deg,var(--brand-deep),var(--brand-2));margin:0 auto 14px}.prx .sec-head h2{font-size:clamp(24px,4.4vw,32px);font-weight:800;letter-spacing:-.01em}.prx .sec-head p{color:var(--ink-2);margin-top:8px;font-size:15.5px;line-height:1.65}.prx .groups{display:grid;grid-template-columns:1fr;gap:12px}
  @media(min-width:700px){.prx .groups{grid-template-columns:1fr 1fr}}.prx .groups.more{margin-top:12px}.prx .groups.more[hidden]{display:none}.prx .feat{
    background:linear-gradient(180deg,var(--surface),var(--bg-2));border:1px solid var(--line);border-radius:var(--radius-lg);
    padding:20px;box-shadow:var(--shadow);position:relative;overflow:hidden;
    transition:border-color .2s ease;
  }.prx .feat:hover{border-color:var(--line-bright)}.prx .feat .watermark{
    position:absolute;right:-14px;top:-14px;width:104px;height:104px;color:var(--brand);opacity:.07;pointer-events:none;
  }.prx .feat .watermark svg{width:100%;height:100%}.prx .feat-top{display:flex;align-items:center;gap:12px;position:relative}.prx .feat .icon-tile{
    width:46px;height:46px;flex:none;border-radius:12px;display:flex;align-items:center;justify-content:center;
    color:var(--brand);background:var(--brand-soft);border:1px solid var(--line-bright);
    box-shadow:0 1px 0 rgba(255,255,255,.06) inset, 0 6px 16px rgba(79,70,229,.14);
  }.prx .feat .icon-tile svg{width:24px;height:24px}.prx .feat .flabel{font-size:12px;font-weight:700;letter-spacing:.07em;text-transform:uppercase;color:var(--ink-3)}.prx .feat h3{
    font-family:var(--font-baloo,"Baloo Da 2"),var(--font-bangla,"Hind Siliguri"),sans-serif;font-size:clamp(19px,2.6vw,21.5px);font-weight:800;line-height:1.3;
    margin-top:14px;position:relative;text-wrap:balance;
  }.prx .feat ul{list-style:none;margin:12px 0 0;padding:12px 0 0;border-top:1px solid var(--line);position:relative}.prx .feat li{font-size:14px;line-height:1.55;color:var(--ink-2);padding:3px 0 3px 16px;position:relative}.prx .feat li::before{content:"";position:absolute;left:1px;top:11px;width:6px;height:6px;border-radius:50%;background:var(--brand-2);flex:none}.prx .feat li b{color:var(--ink);font-weight:700}.prx .more-wrap{display:flex;justify-content:center;margin-top:20px}.prx .more-btn{
    display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-family:inherit;
    font-size:14.5px;font-weight:700;color:var(--brand);
    background:color-mix(in srgb, var(--surface) 80%, transparent);border:1px solid var(--line-bright);
    padding:8px 20px;min-height:40px;border-radius:999px;box-shadow:var(--shadow);
    transition:border-color .18s, background .18s, color .18s, transform .12s;
  }.prx .more-btn:hover{border-color:var(--brand);background:var(--brand-soft);color:var(--ink)}.prx .more-btn:active{transform:scale(.98)}.prx .more-btn:focus-visible{outline:2px solid var(--brand);outline-offset:3px}.prx .more-btn svg{width:16px;height:16px;transition:transform .25s ease}.prx .more-btn[aria-expanded="true"] svg{transform:rotate(180deg)}.prx .trial-slot{max-width:860px;margin:0 auto}.prx .trial-slot .plan.trial-card{width:100%}.prx .mods{display:grid;grid-template-columns:1fr;gap:12px}
  @media(min-width:640px){.prx .mods{grid-template-columns:1fr 1fr}}
  @media(min-width:1024px){.prx .mods{grid-template-columns:repeat(3,1fr)}}.prx .mod{background:linear-gradient(180deg,var(--surface),var(--bg-2));border:1px solid var(--line);border-radius:var(--radius-lg);padding:18px;display:flex;flex-direction:column;box-shadow:var(--shadow);transition:border-color .2s, transform .2s, box-shadow .2s}.prx .mod:hover{border-color:var(--line-bright);transform:translateY(-2px)}.prx .mod .top{display:flex;justify-content:space-between;align-items:center;gap:10px}.prx .mod h3{font-size:17px;font-weight:700}.prx .mod-badge{flex:none;font-size:11.5px;font-weight:700;color:var(--brand);border:1px solid var(--line-bright);background:var(--brand-soft);padding:3px 8px;border-radius:999px}.prx .mod .desc{color:var(--ink-2);font-size:14px;line-height:1.6;margin:7px 0 16px}.prx .mod .mprice{margin-top:auto;display:flex;align-items:baseline;gap:4px;padding-top:12px;border-top:1px solid var(--line)}.prx .mod .mprice .amt{font-family:var(--font-baloo,"Baloo Da 2"),sans-serif;font-size:24px;font-weight:800}.prx .mod .mprice .per{color:var(--ink-3);font-size:13.5px;font-weight:600}.prx .mod .usage{font-size:12.5px;color:var(--ink-3);margin-top:3px}.prx .builder{
    background:linear-gradient(180deg, color-mix(in srgb, var(--surface) 94%, var(--brand-solid) 6%), var(--surface));
    border:1px solid var(--line-bright);border-radius:var(--radius-lg);
    padding:20px;margin-top:4px;box-shadow:var(--shadow-pop);position:relative;overflow:hidden;
  }.prx .builder::before{content:"";position:absolute;inset:0 0 auto 0;height:1px;background:linear-gradient(90deg,transparent,var(--brand),transparent);opacity:.7}
  @media(min-width:900px){.prx .builder{padding:28px}}.prx .builder h3.blabel{font-size:15px;font-weight:700;margin-bottom:12px;display:flex;align-items:center;gap:9px}.prx .builder h3.blabel .step{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:50%;background:linear-gradient(135deg,var(--brand-deep),var(--brand-solid));color:#fff;font-size:12.5px;font-weight:800;flex:none;box-shadow:0 4px 10px rgba(79,70,229,.35)}.prx .plan-pick{display:grid;grid-template-columns:1fr 1fr;gap:9px}
  @media(min-width:900px){.prx .plan-pick{grid-template-columns:repeat(4,1fr)}}.prx .pick{
    text-align:left;cursor:pointer;font-family:inherit;color:var(--ink);
    background:var(--surface-2);border:1px solid var(--line);border-radius:var(--radius);
    padding:12px;min-height:60px;width:100%;transition:border-color .18s, background .18s, box-shadow .18s, transform .12s;
  }.prx .pick:hover{border-color:var(--line-bright)}.prx .pick:active{transform:scale(.99)}.prx .pick .pn{font-weight:700;font-size:15px;display:block}.prx .pick .pp{color:var(--ink-2);font-size:13.5px;display:block;margin-top:2px}.prx .pick[aria-checked="true"]{border-color:var(--brand-solid);background:var(--brand-soft);box-shadow:0 0 0 1px var(--brand-solid) inset, 0 8px 18px rgba(79,70,229,.14)}.prx .mod-rows{margin-top:8px;display:flex;flex-direction:column}.prx .mrow{
    display:flex;align-items:center;gap:12px;padding:12px 2px;flex-wrap:wrap;
    border-top:1px solid var(--line);transition:background .15s;
  }.prx .mrow .info{flex:1 1 180px;min-width:0}.prx .qty[hidden]{display:none}.prx .mrow .info .mn{font-weight:700;font-size:15px}.prx .mrow .info .mp{color:var(--ink-2);font-size:13.5px;margin-top:1px}.prx .qty{display:flex;align-items:center;gap:3px}.prx .qty button{
    width:34px;height:34px;min-height:34px;border-radius:var(--radius);border:1px solid var(--line-bright);
    background:var(--surface);color:var(--ink);font-size:18px;cursor:pointer;font-family:inherit;line-height:1;transition:border-color .15s, background .15s;
  }.prx .qty button:hover{border-color:var(--brand);background:var(--brand-soft)}.prx .qty button:active{transform:scale(.94)}.prx .qty .qv{min-width:28px;text-align:center;font-weight:700;font-size:15px}.prx .qty .qlabel{font-size:12.5px;color:var(--ink-3);margin-right:4px;font-weight:600}.prx .switch{flex:none;display:flex;align-items:center;min-height:40px;cursor:pointer}.prx .switch input{
    appearance:none;-webkit-appearance:none;flex:none;width:46px;height:26px;margin:0;cursor:pointer;
    border-radius:999px;background:var(--line);border:1px solid var(--line-bright);position:relative;transition:background .2s, border-color .2s, box-shadow .2s;
  }.prx .switch input::after{
    content:"";position:absolute;top:2px;left:2px;width:20px;height:20px;border-radius:50%;background:#fff;
    box-shadow:0 1px 4px rgba(0,0,0,.3);transition:transform .2s;
  }.prx .switch input:checked{background:linear-gradient(90deg,var(--brand-deep),var(--brand-solid));border-color:transparent;box-shadow:0 4px 12px rgba(79,70,229,.35)}.prx .switch input:checked::after{transform:translateX(20px)}.prx .switch input:focus-visible{outline:2px solid var(--brand);outline-offset:2px}.prx .summary{
    margin-top:18px;background:var(--bg-2);border:1px solid var(--line-bright);
    border-radius:var(--radius-lg);padding:16px 18px;box-shadow:0 1px 0 rgba(255,255,255,.04) inset;
  }.prx .sum-line{display:flex;justify-content:space-between;gap:12px;font-size:14.5px;padding:4px 0;color:var(--ink-2)}.prx .sum-line span:last-child{color:var(--ink);font-weight:700;white-space:nowrap}.prx .sum-total{
    display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap;
    border-top:1px solid var(--line);margin-top:10px;padding-top:12px;
  }.prx .sum-total .tl{font-weight:700;font-size:16px}.prx .sum-total .tv{font-family:var(--font-baloo,"Baloo Da 2"),sans-serif;font-size:32px;font-weight:800;white-space:nowrap;background:linear-gradient(90deg,var(--ink),var(--brand));-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:transparent}.prx .sum-total .tv small{font-size:14px;font-weight:600;color:var(--ink-2);-webkit-text-fill-color:var(--ink-2)}.prx .builder-note{margin-top:12px;font-size:13.5px;color:var(--ink-3);text-align:center;line-height:1.6}.prx .builder-cta{
    display:block;width:100%;margin-top:16px;border:0;cursor:pointer;border-radius:var(--radius);
    background:linear-gradient(90deg,var(--brand-deep),var(--brand-solid) 55%,var(--brand-2));color:var(--on-brand);font-family:inherit;font-weight:700;font-size:16px;
    padding:12px;min-height:48px;text-align:center;text-decoration:none;box-shadow:0 10px 24px rgba(79,70,229,.32);transition:filter .18s, transform .12s;
  }.prx .builder-cta:hover{filter:brightness(1.09)}.prx .builder-cta:active{transform:scale(.99)}.prx .builder-links{display:flex;align-items:center;justify-content:center;gap:10px;flex-wrap:wrap;margin-top:12px}.prx .builder-links a{font-size:14px;font-weight:700;color:var(--brand);text-decoration:none;padding:4px 2px;min-height:auto;line-height:1.4;border-bottom:1px solid transparent;transition:color .15s, border-color .15s}.prx .builder-links a:hover{color:var(--ink);border-bottom-color:var(--brand)}.prx .builder-links .bl-sep{color:var(--ink-3);font-weight:700}.prx .builder-links a.wa-link{color:#4ade80}
  @media (prefers-color-scheme: light){.prx .builder-links a.wa-link{color:#15803d}}.prx .builder-links a.wa-link:hover{color:var(--ink)}.prx .trial-banner{
    margin:14px 0 0;display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;
    padding:14px 16px;border:1px solid rgba(34,197,94,.38);border-radius:var(--radius-lg);
    background:linear-gradient(90deg, rgba(34,197,94,.10), color-mix(in srgb, var(--surface) 90%, var(--brand-solid) 10%));
    box-shadow:var(--shadow);
  }.prx .trial-banner-text{flex:1 1 320px;min-width:0}.prx .tb-title{font-weight:800;font-size:16.5px;line-height:1.35}.prx .tb-title span{color:#4ade80}
  @media (prefers-color-scheme: light){.prx .tb-title span{color:#16a34a}}.prx .tb-sub{font-size:13.5px;color:var(--ink-2);line-height:1.55;margin-top:2px}.prx .trial-banner-btn,.prx .trial-closing-btn{
    flex:none;border:0;cursor:pointer;font-family:inherit;font-weight:700;font-size:14.5px;color:#fff;
    background:linear-gradient(90deg,var(--brand-deep),var(--brand-solid));border-radius:var(--radius);
    padding:9px 18px;min-height:40px;box-shadow:0 6px 16px rgba(79,70,229,.30);transition:filter .15s, transform .12s;
  }.prx .trial-banner-btn:hover,.prx .trial-closing-btn:hover{filter:brightness(1.08)}.prx .trial-banner-btn:active,.prx .trial-closing-btn:active{transform:scale(.98)}
  @media(max-width:560px){.prx .trial-banner{flex-direction:column;align-items:stretch;justify-content:flex-start}.prx .trial-banner-text{flex:0 1 auto}.prx .trial-banner-btn{width:100%}
  }.prx .trial-closing{
    max-width:760px;margin:0 auto;text-align:center;padding:20px 18px;
    border:1px dashed var(--line-bright);border-radius:var(--radius-lg);
    background:color-mix(in srgb, var(--surface) 72%, transparent);
  }.prx .trial-closing p{font-size:15.5px;line-height:1.65;color:var(--ink-2)}.prx .trial-closing p strong{color:var(--ink)}.prx .trial-closing-btn{margin-top:12px}.prx footer{padding:52px 0 30px;text-align:center;color:var(--ink-3);font-size:13.5px}.prx footer .fmark{font-family:var(--font-baloo,"Baloo Da 2"),sans-serif;font-weight:800;color:var(--ink-2);font-size:15px}
  @media (prefers-reduced-motion: reduce){.prx{scroll-behavior:auto}.prx .switch input,.prx .switch input::after,.prx .plan,.prx .feat,.prx .mod,.prx .pick,.prx .qty button,.prx .free-badge,.prx .billing-toggle button,.prx .more-btn,.prx .more-btn svg{transition:none}.prx .plan:hover,.prx .feat:hover,.prx .mod:hover{transform:none}
    @media(min-width:1024px){.prx .plan.popular{transform:none}.prx .plan.popular:hover{transform:none}}
  }
`;

type Plan = { id: string; name: string; price: number; creditsNum: number; rateNum: number; popular: boolean; extraMax: number; extraStep: number };
type Mod = { id: string; name: string; price: number; unit: string; per: string; qtyLabel?: string; usage?: string; desc: string; match: RegExp };

const FALLBACK_PLANS: Plan[] = [
  { id: 'starter', name: 'Starter', price: 999, creditsNum: 330, rateNum: 3.0, popular: false, extraMax: 1000, extraStep: 10 },
  { id: 'growth', name: 'Growth', price: 2499, creditsNum: 1000, rateNum: 2.5, popular: true, extraMax: 3000, extraStep: 50 },
  { id: 'scale', name: 'Scale', price: 4999, creditsNum: 2500, rateNum: 2.0, popular: false, extraMax: 5000, extraStep: 50 },
  { id: 'advanced', name: 'Advanced', price: 9999, creditsNum: 6250, rateNum: 1.6, popular: false, extraMax: 10000, extraStep: 100 },
];
const MODULES: Mod[] = [
  { id: 'storefront', name: 'Storefront', price: 999, unit: 'মাস', per: '/মাস', match: /storefront/i, desc: 'নিজের ব্র্যান্ডের অনলাইন দোকান — কাস্টম ডোমেইনসহ, অর্ডার সরাসরি বেস সফটওয়্যারে।' },
  { id: 'inbox', name: 'Unified Inbox', price: 499, unit: 'চ্যানেল/মাস', per: '/চ্যানেল/মাস', qtyLabel: 'চ্যানেল', usage: 'ব্যবহার অনুযায়ী চার্জ আলাদা', match: /inbox/i, desc: 'Facebook, Instagram ও WhatsApp — সব মেসেজ আর কমেন্ট এক ইনবক্সে, টিম মিলে রিপ্লাই।' },
  { id: 'pos', name: 'POS', price: 999, unit: 'শোরুম/মাস', per: '/শোরুম/মাস', qtyLabel: 'শোরুম', match: /\bpos\b/i, desc: 'শোরুমে দ্রুত বিলিং — বারকোড স্ক্যান, রিসিপ্ট প্রিন্ট, স্টক অটো আপডেট।' },
  { id: 'hr', name: 'HR Management', price: 999, unit: 'মাস', per: '/মাস', match: /hr|human/i, desc: 'কর্মীর তথ্য, উপস্থিতি, ছুটি আর বেতনের হিসাব — সব এক জায়গায়।' },
  { id: 'accounting', name: 'Accounting', price: 799, unit: 'মাস', per: '/মাস', match: /accounting/i, desc: 'আয়-ব্যয়ের খাতা, লাভ-ক্ষতির হিসাব আর ব্যাংক-ক্যাশ মেলানো।' },
  { id: 'landing', name: 'Landing Pages', price: 499, unit: 'মাস', per: '/মাস', match: /landing/i, desc: 'ক্যাম্পেইনের জন্য আলাদা ল্যান্ডিং পেজ — এক প্রোডাক্টের অফারে বেশি কনভার্সন।' },
];
const ICONS: Record<string, string> = {
  orders: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 8h14l-1.1 11.2a2 2 0 0 1-2 1.8H8.1a2 2 0 0 1-2-1.8L5 8Z"/><path d="M8.5 10.5V6.8a3.5 3.5 0 0 1 7 0v3.7"/></svg>',
  inventory: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 4 7v10l8 4 8-4V7l-8-4Z"/><path d="M4 7l8 4 8-4"/><path d="M12 11v10"/></svg>',
  courier: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6h11v10h-11z"/><path d="M13.5 10h4l3 3v3h-7"/><circle cx="6.5" cy="17.8" r="1.9"/><circle cx="16.8" cy="17.8" r="1.9"/></svg>',
  payments: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.8" y="5.5" width="18.4" height="13" rx="2.4"/><path d="M2.8 10h18.4"/><path d="M6 15h4"/></svg>',
  tracking: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.6"/><circle cx="12" cy="12" r="4.6"/><circle cx="12" cy="12" r="1.1" fill="currentColor" stroke="none"/></svg>',
  marketing: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 12.5v-9h9l8 8-9 9-8-8Z"/><circle cx="8" cy="8" r="1.4" fill="currentColor" stroke="none"/></svg>',
  reports: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 3.5V20h16.5"/><path d="M8.5 16.5v-4.5"/><path d="M12.5 16.5v-8"/><path d="M16.5 16.5V7"/></svg>',
  security: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 2.5V11c0 4.6-3 8.2-7 9.7C8 19.2 5 15.6 5 11V5.5L12 3Z"/><path d="m9.2 11.6 2 2 3.8-4"/></svg>',
};
const GROUPS = [
  { label: 'Orders & Customers', icon: 'orders', headline: 'সব অর্ডার এক পর্দায় — একটাও হারাবে না', points: ['<b>Facebook, ওয়েবসাইট, ফোন</b> — সব চ্যানেলের অর্ডার এক জায়গায়', 'কাস্টমারের আগের কেনাকাটা এক ক্লিকে সামনে', 'আধা-পূরণ অর্ডারে ফলো-আপের কথা মনে করিয়ে দেবে'] },
  { label: 'Inventory', icon: 'inventory', headline: 'স্টক শেষ হওয়ার আগেই আপনি জানবেন', points: ['<b>লাইভ স্টক</b> — পুরনো ক্যাশ করা সংখ্যা নয়, Advanced Inventory বেসেই', 'কম স্টকে নিজে থেকে অ্যালার্ট পাবেন', 'একাধিক গোডাউনের স্টক একসাথে দেখা যাবে'] },
  { label: 'Courier & Packing', icon: 'courier', headline: 'কুরিয়ার বুকিংয়ে আপনার ঘণ্টা বাঁচবে', points: ['<b>Steadfast, Pathao, RedX, Carrybee</b> — এক ক্লিকে বুকিং', 'লেবেল প্রিন্ট আর প্যাকিং লিস্ট নিজে থেকেই তৈরি', 'একাধিক কুরিয়ার অ্যাকাউন্ট এক জায়গা থেকে'] },
  { label: 'Payments', icon: 'payments', headline: 'প্রতিটা টাকার হিসাব আপনার মিলবে', points: ['<b>COD আর ম্যানুয়াল পেমেন্ট</b> যাচাই করে অনুমোদন', 'ডেলিভারির পেমেন্ট অটো মিলিয়ে দেবে', 'কে পেমেন্ট পাস করল — পুরো রেকর্ড থাকবে'] },
  { label: 'Tracking', icon: 'tracking', headline: 'কোন বিজ্ঞাপনে সেল এলো, ঠিকঠাক জানবেন', points: ['<b>Meta ও TikTok</b> সার্ভার-সাইড ট্র্যাকিং', 'Google, GA4 ইভেন্ট আর Clarity হিটম্যাপ', 'বিজ্ঞাপনের খরচ বনাম আসল সেলের হিসাব'] },
  { label: 'Marketing', icon: 'marketing', headline: 'অফার দিলে কাজ করছে কিনা, চোখে দেখবেন', points: ['<b>কুপন ও ডিসকাউন্ট</b> ক্যাম্পেইন সহজে চালানো', 'প্রোডাক্ট ফিড এক ক্লিকে তৈরি', 'প্রতিটা অফারের পারফরম্যান্স রিপোর্ট'] },
  { label: 'Reports & Analytics', icon: 'reports', headline: 'দিন শেষে লাভ কত — এক নজরে দেখবেন', points: ['<b>দৈনিক সেলস ও লাভের</b> রিপোর্ট হাতের কাছে', 'কুরিয়ারের ডেলিভারি সাফল্যের হার পরিষ্কার', 'প্রোডাক্ট আর টিম — কার পারফরম্যান্স কেমন'] },
  { label: 'Security', icon: 'security', headline: 'আপনার দোকানের ডেটা আপনারই থাকবে', points: ['<b>2FA</b> দিয়ে লগইন সুরক্ষিত', 'কে কী করল — পুরো অ্যাক্টিভিটি লগ', 'অটোমেটিক ব্যাকআপ আর রোলভিত্তিক অ্যাক্সেস'] },
];
const BILLING = {
  monthly: { months: 1, payMonths: 1, hint: 'মাসিক পেমেন্ট — যেকোনো সময় আপগ্রেড করা যাবে।' },
  y12: { months: 12, payMonths: 11, hint: '<b>১২ মাসের পেমেন্টে ১ মাস ফ্রি</b> — ১১ মাসের দামে পুরো ১২ মাস।' },
  y24: { months: 24, payMonths: 22, hint: '<b>২৪ মাসের পেমেন্টে ২ মাস ফ্রি</b> — ২২ মাসের দামে পুরো ২৪ মাস।' },
} as const;
type BillingId = keyof typeof BILLING;
const fmt = (n: number) => '৳' + Math.round(n).toLocaleString('en-US');
const fmtNum = (n: number) => n.toLocaleString('en-US');
const rateFmt = (n: number) => '৳' + n.toFixed(2);

export function PricingBuilder({ plans, addOns }: { plans: PublicPlan[]; addOns: PublicAddOn[] }) {
  const PLANS: Plan[] = useMemo(() => {
    const live = [...plans].filter((p) => (p.baseFee ?? p.price ?? 0) > 0).sort((a, b) => a.sortOrder - b.sortOrder);
    if (!live.length) return FALLBACK_PLANS;
    return live.map((p, i) => {
      const fb = FALLBACK_PLANS.find((f) => f.name.toLowerCase() === p.name.toLowerCase()) ?? FALLBACK_PLANS[Math.min(i, 3)];
      return {
        id: p.slug || fb.id, name: p.name,
        price: p.baseFee ?? p.price ?? fb.price,
        creditsNum: p.includedOrders ?? fb.creditsNum,
        rateNum: p.perOrderRate ?? fb.rateNum,
        popular: /growth/i.test(p.name) || i === 1,
        extraMax: fb.extraMax, extraStep: fb.extraStep,
      };
    });
  }, [plans]);
  const MODS: Mod[] = useMemo(() => MODULES.map((m) => {
    const a = addOns.find((x) => m.match.test(x.name) || m.match.test(x.slug));
    return a && a.price ? { ...m, price: a.interval === 'YEARLY' ? Math.round(a.price / 12) : a.price } : m;
  }), [addOns]);
  const trialDays = Math.max(0, ...plans.map((p) => p.trialDays || 0)) || 14;

  const [billingId, setBillingId] = useState<BillingId>('monthly');
  const [volume, setVolume] = useState(800);
  const [extras, setExtras] = useState<Record<string, number>>({});
  const [planId, setPlanId] = useState<string>(PLANS.find((p) => p.popular)?.id ?? PLANS[0].id);
  const [fromSlider, setFromSlider] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [modState, setModState] = useState<Record<string, { on: boolean; qty: number }>>(
    () => Object.fromEntries(MODULES.map((m) => [m.id, { on: false, qty: 1 }])),
  );
  const plansRef = useRef<HTMLDivElement>(null);
  const builderRef = useRef<HTMLHeadingElement>(null);

  const b = BILLING[billingId];
  const effMonthly = (t: number) => Math.round((t * b.payMonths) / b.months);
  const periodTotal = (t: number) => t * b.payMonths;
  const perDay = (t: number) => Math.max(1, Math.round(effMonthly(t) / 30));
  const extraOf = (p: Plan) => extras[p.id] ?? 0;
  const extraCost = (p: Plan) => Math.round(extraOf(p) * p.rateNum);
  const planTotal = (p: Plan) => p.price + extraCost(p);
  const planCredits = (p: Plan) => p.creditsNum + extraOf(p);
  const rec = PLANS.find((p) => volume <= p.creditsNum) ?? PLANS[PLANS.length - 1];
  const plan = PLANS.find((p) => p.id === planId) ?? PLANS[0];

  const onVolume = (v: number) => {
    setVolume(v);
    const p = PLANS.find((x) => v <= x.creditsNum) ?? PLANS[PLANS.length - 1];
    setPlanId(p.id); setFromSlider(true);
  };
  const pickPlan = (id: string, scroll = false) => {
    setPlanId(id); setFromSlider(false);
    if (scroll) builderRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  let total = plan.price + extraCost(plan);
  const sumLines: { label: string; amount: string }[] = [
    { label: `${plan.name} প্ল্যান (${fmtNum(plan.creditsNum)} অর্ডার ক্রেডিট)`, amount: fmt(plan.price) },
  ];
  if (extraOf(plan) > 0) {
    sumLines.push({ label: `Extra credit +${fmtNum(extraOf(plan))} (${rateFmt(plan.rateNum)}/অর্ডার · মোট ${fmtNum(planCredits(plan))} ক্রেডিট)`, amount: fmt(extraCost(plan)) });
  }
  for (const m of MODS) {
    const s = modState[m.id];
    if (!s?.on) continue;
    const cost = m.price * s.qty; total += cost;
    sumLines.push({ label: m.name + (m.qtyLabel ? ` × ${s.qty} ${m.qtyLabel}` : '') + (m.usage ? ' + ব্যবহার অনুযায়ী' : ''), amount: fmt(cost) });
  }
  if (b.months > 1) {
    sumLines.push({ label: `বিলিং: ${b.months === 12 ? '১২' : '২৪'} মাস — ${b.months === 12 ? '১' : '২'} মাস ফ্রি ছাড়`, amount: '−' + fmt(total * (b.months - b.payMonths)) });
    sumLines.push({ label: `একসাথে পেমেন্ট (${b.months === 12 ? '১২' : '২৪'} মাসের জন্য)`, amount: fmt(periodTotal(total)) });
  }

  // WhatsApp target + per-placement prefill come from the console
  // Contact settings (managed landing content); unconfigured = hidden.
  const { content } = useLanding();
  const dock = content.dock;
  const waPricing = buildWhatsAppUrl(dock.whatsapp, dock.whatsappPricingMessage);
  const chosenModules = MODS.filter((m) => modState[m.id]?.on)
    .map((m) => m.name + (m.qtyLabel ? ` × ${modState[m.id].qty}` : ''))
    .join(', ') || 'নেই';
  const waPackage = buildWhatsAppUrl(
    dock.whatsapp,
    fillMessageTemplate(dock.whatsappPackageMessage, {
      plan: plan.name,
      modules: chosenModules,
      total: fmt(effMonthly(total)),
      billing: b.months === 1 ? 'মাসিক' : `${b.months === 12 ? '১২' : '২৪'} মাস`,
    }),
  );

  const featCard = (g: (typeof GROUPS)[number]) => (
    <article className="feat" key={g.label}>
      <span className="watermark" aria-hidden="true" dangerouslySetInnerHTML={{ __html: ICONS[g.icon] }} />
      <div className="feat-top">
        <span className="icon-tile" dangerouslySetInnerHTML={{ __html: ICONS[g.icon] }} />
        <span className="flabel">{g.label}</span>
      </div>
      <h3>{g.headline}</h3>
      <ul>{g.points.map((pt) => <li key={pt} dangerouslySetInnerHTML={{ __html: pt }} />)}</ul>
    </article>
  );

  return (
    <div className="prx">
      <style>{CSS}</style>
      <div className="wrap">
        <Reveal><header className="hero">
          <span className="trial-pill"><span className="dot" />{trialDays} দিন ফ্রি ট্রায়াল — কার্ড লাগবে না</span>
          <h1>প্রতিটি plan-এ<br /><em>সমান feature সুবিধা</em></h1>
          <p className="sub">পার্থক্য শুধু order credit-এ।</p>
        </header></Reveal>

        <Reveal delay={staggerDelayMs(1)}><div className="finder" aria-label="অর্ডার অনুযায়ী প্ল্যান খুঁজুন">
          <div className="finder-top">
            <div>
              <div className="finder-label">মাসে আপনার অর্ডার কত?</div>
              <div className="finder-value num">{fmtNum(volume)} <small>অর্ডার / মাস</small></div>
            </div>
            <div className="finder-rec" aria-live="polite">
              <div className="rlabel">আপনার জন্য সেরা প্ল্যান</div>
              <div className="rplan">{rec.name}</div>
              <div className="rrate num"><b>{fmt(effMonthly(rec.price))}</b>/মাস · <b>{rateFmt(rec.rateNum)}</b>/অর্ডার · <b>{fmtNum(rec.creditsNum)}</b> ক্রেডিট</div>
            </div>
          </div>
          <div className="slider-wrap">
            <input type="range" className="vol" min={100} max={8000} step={50} value={volume}
              aria-label="মাসিক অর্ডার সংখ্যা"
              style={{ '--fill': `${((volume - 100) / 7900) * 100}%` } as React.CSSProperties}
              onChange={(e) => onVolume(+e.target.value)} />
            <div className="slider-scale num"><span>100</span><span>2,000</span><span>4,000</span><span>6,000</span><span>8,000+</span></div>
          </div>
          <p className="finder-note">
            {volume > rec.creditsNum
              ? <><b>{rec.name}</b>-এর {fmtNum(rec.creditsNum)} ক্রেডিটের পর বাকি অর্ডার টপ-আপে চলবে — <b>{rateFmt(rec.rateNum)}/অর্ডার</b> রেটেই।</>
              : <><b>{rec.name}</b> প্ল্যানে আরও <b>{fmtNum(rec.creditsNum - volume)}টা</b> অর্ডারের জায়গা থাকবে। স্লাইডার টানলেই কার্ডে highlight হবে, builder-এও ওই প্ল্যান বসে যাবে।</>}
          </p>
        </div></Reveal>

        <Reveal delay={staggerDelayMs(1)}><div className="billing-wrap">
          <div className="billing-toggle" role="radiogroup" aria-label="বিলিং মেয়াদ">
            <button type="button" role="radio" aria-checked={billingId === 'monthly'} onClick={() => setBillingId('monthly')}>মাসিক</button>
            <button type="button" role="radio" aria-checked={billingId === 'y12'} aria-label="১২ মাস — ১ মাস ফ্রি" onClick={() => setBillingId('y12')}>১২ মাস<span className="free-badge" aria-hidden="true">১ মাস ফ্রি</span></button>
            <button type="button" role="radio" aria-checked={billingId === 'y24'} aria-label="২৪ মাস — ২ মাস ফ্রি" onClick={() => setBillingId('y24')}>২৪ মাস<span className="free-badge best" aria-hidden="true">২ মাস ফ্রি</span></button>
          </div>
          <p className="billing-hint" dangerouslySetInnerHTML={{ __html: b.hint }} />
        </div>

        <div className="plans" ref={plansRef}>
          {PLANS.map((p) => {
            const ex = extraOf(p);
            return (
              <article key={p.id} data-plan-card={p.id}
                className={`plan${p.popular ? ' popular' : ''}${fromSlider && planId === p.id ? ' recommended' : ''}`}
                onClick={() => pickPlan(p.id)}>
                <div className="pname"><span>{p.name}</span>
                  {p.popular ? <span className="pop-tag">সবচেয়ে জনপ্রিয়</span> : <span className="rec-tag">আপনার জন্য</span>}
                </div>
                <div className="price"><span className="amt num">{fmt(effMonthly(planTotal(p)))}</span><span className="per">/মাস</span></div>
                <div className="per-day num">দিনে মাত্র {fmt(perDay(planTotal(p)))}</div>
                <div className="bill-note num">{b.months === 1 ? '' : `${fmt(periodTotal(planTotal(p)))} একসাথে / ${b.months === 12 ? '১২' : '২৪'} মাস · ${b.months === 12 ? '১' : '২'} মাস ফ্রি`}</div>
                <div className="meta num"><b>{fmtNum(p.creditsNum)}</b> অর্ডার ক্রেডিট<span className="sep">·</span><b>{rateFmt(p.rateNum)}</b>/অর্ডার</div>
                <div className="extra">
                  <div className="extra-head"><span className="elabel">Extra credit যোগ করুন</span>
                    <span className={`eval num${ex === 0 ? ' zero' : ''}`}>{ex > 0 ? `+${fmtNum(ex)} ক্রেডিট · ${fmt(extraCost(p))}` : '+0 ক্রেডিট'}</span></div>
                  <input type="range" className="mini" min={0} max={p.extraMax} step={p.extraStep} value={ex}
                    aria-label={`${p.name} প্ল্যানে extra অর্ডার ক্রেডিট`}
                    style={{ '--fill': `${p.extraMax ? (ex / p.extraMax) * 100 : 0}%` } as React.CSSProperties}
                    onChange={(e) => setExtras((s) => ({ ...s, [p.id]: +e.target.value }))} />
                  <div className="extra-live">
                    <div><span>মোট ক্রেডিট</span><b className={`num${ex > 0 ? ' hl' : ''}`}>{fmtNum(planCredits(p))}</b></div>
                    <div><span>মোট দাম / মাস</span><b className={`num${ex > 0 ? ' hl' : ''}`}>{fmt(effMonthly(planTotal(p)))}</b></div>
                  </div>
                  <p className="extra-note">ক্রেডিট শেষ হলে <b>একই {rateFmt(p.rateNum)} rate-এ</b> বাড়ানো যাবে</p>
                </div>
                <button className="cta" type="button" onClick={(e) => { e.stopPropagation(); pickPlan(p.id, true); }}>এই plan নিন</button>
              </article>
            );
          })}
        </div></Reveal>

        <Reveal><div className="trial-banner">
          <div className="trial-banner-text">
            <div className="tb-title">ঝুঁকি ছাড়া শুরু করুন — <span>{trialDays} দিন ফ্রি ট্রায়াল</span></div>
            <p className="tb-sub">কার্ড লাগবে না, সব core feature খোলা থাকবে। পছন্দ হলে যেকোনো plan কিনে ঠিক সেখান থেকেই চালিয়ে যান।</p>
          </div>
          <Link href="/signup" className="trial-banner-btn" style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center' }}>ফ্রি trial শুরু করুন</Link>
        </div>

        <div className="never-block"><b>ক্রেডিট শেষ হলেও অর্ডার কখনো আটকাবে না</b> — অর্ডার ঢুকতেই থাকবে, পেমেন্ট করে top-up করলেই চলবে।</div>

        <p className="credit-note">ক্রেডিট শেষ হলে আপনার প্ল্যানের <b>একই per-order rate-এ টপ-আপ</b> করলেই হবে — প্ল্যান বদলাতে বাধ্য নন। চাইলে যেকোনো সময় <b>বড় প্ল্যানে আপগ্রেড</b>ও করতে পারেন। প্রতিটা কার্ডের slider টেনেই extra credit-সহ মোট দাম দেখে নিন।</p>

        {waPricing && (
        <div className="wa-row">
          <a className="wa-btn" href={waPricing} target="_blank" rel="noopener">
            <span className="wa-ico" aria-hidden="true"><WhatsAppIcon size={20} /></span>
            WhatsApp-এ জিজ্ঞেস করুন</a>
        </div>
        )}

        <p className="trust-line"><b>স্বচ্ছ প্রাইসিং — কোনো লুকানো চার্জ নেই।</b> যা দেখছেন, তাই-ই পে করবেন। {trialDays} দিন ফ্রি ট্রায়াল, কার্ড ছাড়াই শুরু, যেকোনো সময় আপগ্রেড বা ক্যান্সেল করা যাবে।</p></Reveal>

        <Reveal><section aria-labelledby="inc-h">
          <div className="sec-head">
            <div className="rule" aria-hidden="true" />
            <h2 id="inc-h">সব plan-এ যা পাচ্ছেন</h2>
            <p>প্রতিটি plan-এ সমান feature সুবিধা — পার্থক্য শুধু order credit-এ। এক নজরেই দেখুন কোনটা আপনার কী কাজে লাগবে।</p>
          </div>
          <div className="groups">{GROUPS.slice(0, 4).map(featCard)}</div>
          <div className="groups more" hidden={!moreOpen}>{GROUPS.slice(4).map(featCard)}</div>
          <div className="more-wrap">
            <button type="button" className="more-btn" aria-expanded={moreOpen} onClick={() => setMoreOpen((o) => !o)}>
              <span>{moreOpen ? 'কম দেখুন' : 'আরও দেখুন'}</span>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 9 7 7 7-7" /></svg>
            </button>
          </div>
        </section></Reveal>

        <Reveal><section aria-labelledby="mod-h">
          <div className="sec-head">
            <div className="rule" aria-hidden="true" />
            <h2 id="mod-h">দরকার হলে module যোগ করুন</h2>
            <p>এগুলো বেস সফটওয়্যারের অংশ নয় — যার যেটা লাগবে, শুধু সেটার জন্যই পে করবেন।</p>
          </div>
          <div className="mods">
            {MODS.map((m) => (
              <article className="mod" key={m.id}>
                <div className="top"><h3>{m.name}</h3><span className="mod-badge">আলাদা module</span></div>
                <p className="desc">{m.desc}</p>
                <div className="mprice"><span className="amt num">{fmt(m.price)}</span><span className="per">{m.per}</span></div>
                {m.usage && <div className="usage">+ {m.usage}</div>}
              </article>
            ))}
          </div>
        </section></Reveal>

        <Reveal><section aria-labelledby="bld-h">
          <div className="sec-head">
            <div className="rule" aria-hidden="true" />
            <h2 id="bld-h" ref={builderRef}>নিজের প্যাকেজ নিজে সাজান</h2>
            <p>একটা বেস প্ল্যান বেছে নিন, দরকারি module চালু করুন — মোট খরচ সাথে সাথে দেখে নিন।</p>
          </div>
          <div className="builder">
            <h3 className="blabel"><span className="step">১</span>বেস প্ল্যান বেছে নিন</h3>
            <div className="plan-pick" role="radiogroup" aria-label="বেস প্ল্যান">
              {PLANS.map((p) => (
                <button key={p.id} type="button" className="pick" role="radio" aria-checked={planId === p.id} onClick={() => pickPlan(p.id)}>
                  <span className="pn">{p.name}</span>
                  <span className="pp num">{extraOf(p) > 0
                    ? `${fmt(effMonthly(planTotal(p)))}/মাস · ${fmtNum(planCredits(p))} ক্রেডিট (extra সহ)`
                    : `${fmt(effMonthly(p.price))}/মাস · ${fmtNum(p.creditsNum)} ক্রেডিট`}</span>
                </button>
              ))}
            </div>

            <h3 className="blabel" style={{ marginTop: 24 }}><span className="step">২</span>Module যোগ করুন (ঐচ্ছিক)</h3>
            <div className="mod-rows">
              {MODS.map((m) => {
                const s = modState[m.id];
                return (
                  <div className="mrow" key={m.id}>
                    <div className="info">
                      <div className="mn">{m.name}</div>
                      <div className="mp num">{fmt(m.price)}/{m.unit}{m.usage ? ' + ব্যবহার অনুযায়ী' : ''}</div>
                    </div>
                    {m.qtyLabel && (
                      <span className="qty" hidden={!s.on}>
                        <span className="qlabel">{m.qtyLabel}</span>
                        <button type="button" aria-label="কম করুন" onClick={() => setModState((st) => ({ ...st, [m.id]: { ...st[m.id], qty: Math.max(1, st[m.id].qty - 1) } }))}>−</button>
                        <span className="qv num">{s.qty}</span>
                        <button type="button" aria-label="বাড়ান" onClick={() => setModState((st) => ({ ...st, [m.id]: { ...st[m.id], qty: Math.min(10, st[m.id].qty + 1) } }))}>+</button>
                      </span>
                    )}
                    <label className="switch">
                      <input type="checkbox" checked={s.on} aria-label={`${m.name} চালু করুন`}
                        onChange={(e) => setModState((st) => ({ ...st, [m.id]: { ...st[m.id], on: e.target.checked } }))} />
                    </label>
                  </div>
                );
              })}
            </div>

            <div className="summary" aria-live="polite">
              <div>{sumLines.map((l) => (
                <div className="sum-line" key={l.label}><span>{l.label}</span><span className="num">{l.amount}</span></div>
              ))}</div>
              <div className="sum-total">
                <span className="tl">{b.months > 1 ? 'মোট কার্যকর প্রতি মাসে' : 'মোট প্রতি মাসে'}</span>
                <span className="tv num">{fmt(effMonthly(total))} <small>/মাস{b.months > 1 ? ' (কার্যকর)' : ''}</small></span>
              </div>
            </div>
            <Link href="/signup" className="builder-cta">এই package দিয়ে free trial শুরু করুন</Link>
            <div className="builder-links">
              <Link href="/signup">এখনই কিনুন</Link>
              {waPackage && (<>
              <span className="bl-sep" aria-hidden="true">·</span>
              <a className="wa-link" href={waPackage} target="_blank" rel="noopener"><span className="wa-ico wa-ico-sm" aria-hidden="true"><WhatsAppIcon size={14} /></span>WhatsApp-এ জিজ্ঞেস করুন</a>
              </>)}
            </div>
            <p className="builder-note">{b.months > 1
              ? `${b.months === 12 ? '১২' : '২৪'} মাসের প্যাকেজে ${b.months === 12 ? '১' : '২'} মাস ফ্রি — একসাথে ${fmt(periodTotal(total))} পেমেন্ট। ট্রায়ালের ${trialDays} দিন বেস প্ল্যান সম্পূর্ণ ফ্রি।`
              : `ট্রায়ালের ${trialDays} দিন বেস প্ল্যান সম্পূর্ণ ফ্রি। Module ট্রায়ালেও আলাদা — চালু করলেই শুধু সেটার বিল আসবে।`}</p>
          </div>
        </section></Reveal>

        <Reveal><section aria-labelledby="trial-h">
          <div className="trial-closing">
            <p id="trial-h"><strong>এখনো ভাবছেন?</strong> আগে নিজের দোকানে {trialDays} দিন ফ্রি ট্রায়ালে চালিয়ে দেখুন — কার্ড লাগবে না, পছন্দ না হলে কিনতে হবে না।</p>
            <Link href="/signup" className="trial-closing-btn" style={{ textDecoration: 'none', display: 'inline-block' }}>ফ্রি trial শুরু করুন</Link>
          </div>
        </section></Reveal>
      </div>
    </div>
  );
}
