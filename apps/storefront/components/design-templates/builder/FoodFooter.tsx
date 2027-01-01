/** Food footer — exact Space DOM (foot-bg/grid/mid/bot) with
 * verbatim food-space.css. Content is tenant config truth;
 * absent = hidden. No fake newsletter (no engine backend),
 * no contact block and no app links — Space footer has
 * neither, and rendering store email/phone here leaked demo
 * identity values into the brand column. */
import React from "react";
import Link from "next/link";
import { BrandMark } from "@/components/BrandMark";
import { resolveBrandMark } from "@/lib/brand-mark";
import { resolveDerivativeUrl } from "@/lib/image-derivative";
import type { StorefrontConfig } from "@/lib/api/storefront-config";
import "./food-space.css";

// Space ICO paths verbatim (food.js): fb blue glyph, yt red
// rounded rect; Instagram is the shipped Space SVG asset.
const FbIcon = (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="#1877f2" aria-hidden="true"><path d="M13.5 21v-7h2.4l.4-3h-2.8V9.1c0-.9.3-1.5 1.6-1.5h1.3V4.9c-.6-.1-1.4-.2-2.2-.2-2.2 0-3.7 1.3-3.7 3.8V11H8v3h2.5v7h3Z" /></svg>
);
const YtIcon = (
  <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="5.5" width="20" height="13" rx="3.5" fill="#ff0033" /><path d="m10 9.5 5 2.5-5 2.5v-5Z" fill="#fff" /></svg>
);
const featIcon = (paths: React.ReactNode) => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#FBBB14" strokeWidth="1.6" aria-hidden="true">{paths}</svg>
);
export default function FoodFooter({ config, settings }: {
  config: StorefrontConfig;
  settings?: { showContact?: boolean; showSocial?: boolean };
}) {
  const { store, social, footer: footerConfig } = config;
  const groups = (config.menu?.footer?.groups || config.menu?.footer?.columns || [])
    .filter((g: any) => g && Array.isArray(g.items) && g.items.length > 0).slice(0, 3);
  const mark = resolveBrandMark({
    display: config.systems?.[0]?.display,
    storeLogo: config.branding?.storeLogo ? resolveDerivativeUrl(config._mediaMeta, config.branding.storeLogo, "small") : "",
    storefrontFavicon: config.branding?.storefrontFavicon ? resolveDerivativeUrl(config._mediaMeta, config.branding.storefrontFavicon, "thumbnail") : "",
    name: store.name,
  });
  const socials = settings?.showSocial === false ? [] : ([
    ["facebook", social.facebook, "Facebook"],
    ["instagram", social.instagram, "Instagram"],
    ["youtube", social.youtube, "Youtube"],
  ] as const).filter(([, url]) => url);
  const codEnabled = (config as any).checkout?.paymentOptions?.CASH_ON_DELIVERY === true;
  const feats = [
    ...(codEnabled ? [{
      label: "ক্যাশ অন ডেলিভারি",
      icon: featIcon(<><rect x="2.5" y="6" width="19" height="12" rx="2" /><circle cx="12" cy="12" r="3" /></>),
    }] : []),
    {
      label: "দ্রুত ডেলিভারি",
      icon: featIcon(<><path d="M2 6h13v11H2zM15 10h4l3 3v4h-7" strokeLinejoin="round" /><circle cx="6.5" cy="18.5" r="1.8" /><circle cx="17.5" cy="18.5" r="1.8" /></>),
    },
    {
      label: "নিরাপদ পেমেন্ট",
      icon: featIcon(<><path d="M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z" strokeLinejoin="round" /><path d="m9 12 2 2 4-4" /></>),
    },
    {
      label: "মান নিশ্চিত",
      icon: featIcon(<><circle cx="12" cy="10" r="6" strokeLinejoin="round" /><path d="m8.5 15-2 6 5.5-3 5.5 3-2-6" strokeLinejoin="round" /><path d="m9.5 10 2 2 3.5-3.5" /></>),
    },
  ];
  const bst = new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Dhaka", hour: "2-digit", minute: "2-digit" });
  const copy = footerConfig.copyright?.trim()
    || `© ${new Date().getFullYear()} ${store.name}`;
  return (
    <div className="food-space">
      <footer data-footer-variant="food">
        <div className="foot-bg" style={{ backgroundImage: "url(/templates/food/footer-bg.webp)" }}></div>
        <div className="foot-veil"></div>
        <div className="foot-grid">
          <div className="foot-brand">
            <BrandMark mark={mark} logoClassName="foot-logo-m" faviconClassName="foot-logo-m" ecomateClassName="foot-logo-m" nameClassName="foot-name" />
            {footerConfig.description ? <p>{footerConfig.description}</p> : null}
            {socials.length > 0 && (
              <div className="socials">
                {socials.map(([key, url, label]) => (
                  <a key={key} href={url as string} target="_blank" rel="noopener noreferrer" aria-label={label} className={key === "youtube" ? "yt" : undefined}>
                    {key === "facebook" ? FbIcon
                      : key === "youtube" ? YtIcon
                      : <img src="/templates/food/instagram.svg" alt="" />}
                  </a>
                ))}
              </div>
            )}
          </div>
          {groups.length > 0 && (
            <div className="foot-cols">
              {groups.map((group: any) => (
                <div key={group.id}>
                  {group.title ? <h4>{group.title}</h4> : null}
                  <ul className={group.title === "Information" ? undefined : "big-list"}>
                    {group.items.filter((i: any) => i?.url && i.url !== "#").map((item: any) => (
                      <li key={item.id}><Link href={item.url}>{item.label}</Link></li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="foot-mid">
          <div className="foot-orn"><span className="ln"></span><span className="dm"></span><span className="ln"></span></div>
          <p className="foot-name">{store.name}</p>
          <div className="foot-feats">
            {feats.map(({ icon, label }) => <div key={label}>{icon}<span>{label}</span></div>)}
          </div>
        </div>
        <div className="foot-bot"><div className="foot-bot-in">
          <div style={{ textAlign: "center" }}>
            <a className="arc" href="https://www.arc-bangladesh.com/" target="_blank" rel="noopener noreferrer"><span className="by">Designed &amp; Engineered by</span><span className="sep"></span><img src="/templates/food/arc.webp" alt="Arc Labs Corporation" loading="lazy" /></a>
            <span className="copy">{copy}</span>
          </div>
          <div className="foot-loc">
            <div><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3Z" /></svg> {store.address || "Dhaka, Bangladesh"}</div>
            <div className="bst">{bst} BST</div>
          </div>
        </div></div>
      </footer>
    </div>
  );
}
