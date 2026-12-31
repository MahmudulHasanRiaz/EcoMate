/** Food footer — exact Space DOM (foot-bg/grid/mid/bot) with
 * verbatim food-space.css. Content is tenant config truth;
 * absent = hidden. No fake newsletter (no engine backend). */
import React from "react";
import Link from "next/link";
import { BadgeCheck, Banknote, ShieldCheck, Truck } from "lucide-react";
import FooterAppLinks from "@/components/FooterAppLinks";
import { BrandMark } from "@/components/BrandMark";
import { resolveBrandMark } from "@/lib/brand-mark";
import { resolveDerivativeUrl } from "@/lib/image-derivative";
import type { StorefrontConfig } from "@/lib/api/storefront-config";
import "./food-space.css";

const SOCIAL_PATHS: Record<string, string> = {
  facebook: "M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z",
  instagram: "M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zm0-2.163c-3.259 0-3.667.014-4.947.072-4.358.2-6.78 2.618-6.98 6.98-.059 1.281-.073 1.689-.073 4.948 0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98 1.281.058 1.689.072 4.948.072 3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98-1.281-.059-1.69-.073-4.949-.073zm0 5.838c-3.403 0-6.162 2.759-6.162 6.162s2.759 6.163 6.162 6.163 6.162-2.759 6.162-6.163c0-3.403-2.759-6.162-6.162-6.162zm0 10.162c-2.209 0-4-1.79-4-4 0-2.209 1.791-4 4-4s4 1.791 4 4c0 2.21-1.791 4-4 4zm6.406-11.845c-.796 0-1.441.645-1.441 1.44s.645 1.44 1.441 1.44c.795 0 1.439-.645 1.439-1.44s-.644-1.44-1.439-1.44z",
  youtube: "M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z",
};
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
    ["youtube", social.youtube, "YouTube"],
  ] as const).filter(([, url]) => url);
  const codEnabled = (config as any).checkout?.paymentOptions?.CASH_ON_DELIVERY === true;
  const feats = [
    ...(codEnabled ? [{ Icon: Banknote, label: "ক্যাশ অন ডেলিভারি" }] : []),
    { Icon: Truck, label: "দ্রুত ডেলিভারি" },
    { Icon: ShieldCheck, label: "নিরাপদ পেমেন্ট" },
    { Icon: BadgeCheck, label: "মান নিশ্চিত" },
  ];
  const bst = new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Dhaka", hour: "2-digit", minute: "2-digit" });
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
                  <a key={key} href={url as string} target="_blank" rel="noreferrer" aria-label={label} className={key === "youtube" ? "yt" : undefined}>
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d={SOCIAL_PATHS[key]} /></svg>
                  </a>
                ))}
              </div>
            )}
            {settings?.showContact !== false && (store.phone || store.email || store.address) && (
              <p>
                {store.phone ? <><a href={`tel:${store.phone}`}>{store.phone}</a><br /></> : null}
                {store.email ? <><a href={`mailto:${store.email}`}>{store.email}</a><br /></> : null}
                {store.address || null}
              </p>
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
            {feats.map(({ Icon, label }) => <div key={label}><Icon size={22} color="#FBBB14" strokeWidth={1.6} /><span>{label}</span></div>)}
          </div>
          <FooterAppLinks playStoreUrl={(config as any).playStoreUrl || ""} appStoreUrl={(config as any).appStoreUrl || ""} tone="light" />
        </div>
        <div className="foot-bot"><div className="foot-bot-in">
          <div style={{ textAlign: "center" }}>
            <a className="arc" href="https://www.arc-bangladesh.com/" target="_blank" rel="noopener noreferrer"><span className="by">Designed &amp; Engineered by</span><span className="sep"></span><img src="/templates/food/arc.webp" alt="Arc Labs Corporation" loading="lazy" /></a>
            <span className="copy">© {new Date().getFullYear()} {store.name}</span>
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
