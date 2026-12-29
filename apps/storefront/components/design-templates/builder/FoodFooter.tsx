/**
 * A3 Food footer anatomy (plan §3.1): own server component, not
 * Classic footer with a brown background. Mangolover structure:
 * dark-brown field, brand + description + contact pills left,
 * cream link columns right, amber social circles, giant brand
 * watermark cropped at the base, attribution bar. Every colour
 * is the food palette — no Classic grey/blue text on brown
 * (the old skin left text-gray-500 links unreadable here).
 * All content is tenant config; absent = hidden.
 */
import React from "react";
import Link from "next/link";
import { Mail, MapPin, Phone } from "lucide-react";
import EcoMateAttribution from "@/components/EcoMateAttribution";
import FooterAppLinks from "@/components/FooterAppLinks";
import { BrandMark } from "@/components/BrandMark";
import { resolveBrandMark } from "@/lib/brand-mark";
import { resolveDerivativeUrl } from "@/lib/image-derivative";
import type { StorefrontConfig } from "@/lib/api/storefront-config";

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
    .filter((g: any) => g && Array.isArray(g.items) && g.items.length > 0)
    .slice(0, 4);
  const mark = resolveBrandMark({
    display: config.systems?.[0]?.display,
    storeLogo: config.branding?.storeLogo
      ? resolveDerivativeUrl(config._mediaMeta, config.branding.storeLogo, "small") : "",
    storefrontFavicon: config.branding?.storefrontFavicon
      ? resolveDerivativeUrl(config._mediaMeta, config.branding.storefrontFavicon, "thumbnail") : "",
    name: store.name,
  });
  const socials = settings?.showSocial === false ? [] : ([
    ["facebook", social.facebook, "Facebook"],
    ["instagram", social.instagram, "Instagram"],
    ["youtube", social.youtube, "YouTube"],
  ] as const).filter(([, url]) => url);
  const whatsapp = (social as any).whatsapp as string | undefined;

  return (
    <footer data-footer-variant="food"
      className="overflow-hidden bg-[#2a1205] text-[#f4eee3] pt-14 pb-24 md:pb-0">
      <div className="mx-auto max-w-[1500px] px-4 md:px-8 xl:px-12">
        <div className="grid gap-10 md:grid-cols-5 md:gap-8">
          <div className="md:col-span-2">
            <BrandMark mark={mark}
              logoClassName="h-10 w-auto object-contain"
              faviconClassName="w-10 h-10 rounded-[8px] object-contain"
              ecomateClassName="h-10 w-auto text-[#fbbb14]"
              nameClassName="text-2xl font-extrabold text-[#fbbb14] tracking-tight" />
            {footerConfig.description && (
              <p className="mt-5 max-w-sm text-[14px] leading-relaxed text-[#f4eee3]/75">
                {footerConfig.description}
              </p>
            )}
            {settings?.showContact !== false && (store.phone || store.address || store.email) && (
              <div className="mt-6 flex flex-wrap gap-2">
                {store.phone && (
                  <a href={`tel:${store.phone}`}
                    className="flex h-11 items-center gap-2 rounded-full bg-[#fbbb14] px-4 text-[13px] font-extrabold text-[#1a0e04] hover:bg-[#e5a80f]">
                    <Phone size={15} /> {store.phone}
                  </a>
                )}
                {whatsapp && (
                  <a href={`https://wa.me/${String(whatsapp).replace(/[^0-9]/g, "")}`}
                    target="_blank" rel="noreferrer"
                    className="flex h-11 items-center rounded-full border border-[#f4eee3]/30 px-4 text-[13px] font-bold text-[#f4eee3] hover:border-[#fbbb14] hover:text-[#fbbb14]">
                    WhatsApp
                  </a>
                )}
                {store.email && (
                  <a href={`mailto:${store.email}`}
                    className="flex h-11 items-center gap-2 rounded-full border border-[#f4eee3]/30 px-4 text-[13px] font-bold text-[#f4eee3] hover:border-[#fbbb14] hover:text-[#fbbb14]">
                    <Mail size={15} className="text-[#fbbb14]" /> {store.email}
                  </a>
                )}
                {store.address && (
                  <span className="flex min-h-11 items-center gap-2 rounded-full border border-[#f4eee3]/30 px-4 py-2 text-[13px] font-medium text-[#f4eee3]/85">
                    <MapPin size={15} className="shrink-0 text-[#fbbb14]" /> {store.address}
                  </span>
                )}
              </div>
            )}
            {socials.length > 0 && (
              <div className="mt-7 flex items-center gap-3">
                {socials.map(([key, url, label]) => (
                  <a key={key} href={url as string} target="_blank" rel="noreferrer" aria-label={label}
                    className="flex h-11 w-11 items-center justify-center rounded-full bg-[#fbbb14]/15 text-[#fbbb14] hover:bg-[#fbbb14] hover:text-[#1a0e04] transition-colors">
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor"><path d={SOCIAL_PATHS[key]} /></svg>
                  </a>
                ))}
              </div>
            )}
          </div>
          {groups.length > 0 && (
            <div className="grid grid-cols-2 gap-8 md:col-span-3 md:grid-cols-4">
              {groups.map((group: any) => (
                <div key={group.id}>
                  {group.title ? (
                    <h4 className="mb-4 text-[14px] font-extrabold text-[#fbbb14]">{group.title}</h4>
                  ) : null}
                  <ul className="space-y-2.5">
                    {group.items.filter((i: any) => i?.url && i.url !== "#").map((item: any) => (
                      <li key={item.id}>
                        <Link href={item.url}
                          className="text-[13px] text-[#f4eee3]/75 hover:text-[#fbbb14] transition-colors">
                          {item.label}
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="mt-10">
          <FooterAppLinks playStoreUrl={(config as any).playStoreUrl || ""}
            appStoreUrl={(config as any).appStoreUrl || ""} />
        </div>
        <div aria-hidden="true"
          className="mt-8 -mb-[0.18em] select-none text-center text-[clamp(3rem,12vw,10rem)] font-extrabold leading-none tracking-tight text-[#fbbb14]/20">
          {store.name}
        </div>
        <div className="border-t border-[#f4eee3]/15 [&_*]:!text-[#f4eee3]/60">
          <EcoMateAttribution storeName={store.name} />
        </div>
      </div>
    </footer>
  );
}
