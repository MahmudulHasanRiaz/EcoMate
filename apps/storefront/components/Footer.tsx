// P5 (JS diet): Footer is now a SERVER Component. It used to be a client
// only to read the storefront config from context and the current pathname —
// both boundary-too-high reasons. The config now arrives as a prop from the
// (main) layout (which reads the React-cached server config fetch, so no
// extra request), the /checkout suppression lives in the tiny HideOnCheckout
// client island in the layout, and the one genuinely browser-dependent part
// (platform-specific app-store links) is the FooterAppLinks client island.
// The brand block below replicates StoreBrand's markup/logic server-side
// from the same config (StoreBrand itself stays a hook-based component for
// the client Header).

import React from 'react';
import { MapPin, Phone, Mail } from 'lucide-react';
import EcoMateAttribution from "./EcoMateAttribution";
import FooterAppLinks from "./FooterAppLinks";
import { BrandMark } from "./BrandMark";
import { resolveBrandMark } from "@/lib/brand-mark";
import type { StorefrontConfig } from "@/lib/api/storefront-config";
import { resolveDerivativeUrl } from "@/lib/image-derivative";
import Link from 'next/link';

function FooterBrand({ config }: { config: StorefrontConfig }) {
  // The brand block renders the SAME mark the storefront header renders
  // for this tenant, from the same display mode — tenant logo when one
  // is set up, else the V2 EcoMate mark (never the bare name alone when
  // the tenant has no logo at all; see resolveBrandMark, the same rules
  // as the tenant admin login). Tenant images keep their small /
  // thumbnail derivatives, exactly as before.
  const mark = resolveBrandMark({
    display: config.systems?.[0]?.display,
    storeLogo: config.branding?.storeLogo
      ? resolveDerivativeUrl(config._mediaMeta, config.branding.storeLogo, 'small')
      : '',
    storefrontFavicon: config.branding?.storefrontFavicon
      ? resolveDerivativeUrl(config._mediaMeta, config.branding.storefrontFavicon, 'thumbnail')
      : '',
    name: config.store.name,
  });

  return (
    <BrandMark
      mark={mark}
      logoClassName="h-8 w-auto object-contain"
      faviconClassName="w-8 h-8 rounded object-contain"
      ecomateClassName="h-8 w-auto text-[#1446CB]"
      nameClassName="text-xl font-black text-brand-blue tracking-tight"
    />
  );
}

export default function Footer({ config, variant = "classic", settings }: {
  config: StorefrontConfig;
  /** Builder footer variant (S2); classic = today's footer. */
  variant?: string;
  settings?: { showContact?: boolean; showSocial?: boolean };
}) {
  const { store, social, footer: footerConfig } = config;
  const playStoreUrl = (config as any).playStoreUrl || '';
  const appStoreUrl = (config as any).appStoreUrl || '';

  // Tenant-configured footer groups, resolved server-side by the backend
  // (single source of truth in menu_config). No runtime default merge:
  // an unconfigured tenant gets content-aware starter groups from the
  // backend, a configured-empty footer stays empty.
  const groups = (config.menu?.footer?.groups || config.menu?.footer?.columns || [])
    .filter((g: any) => g && Array.isArray(g.items) && g.items.length > 0)
    .slice(0, 6);
  const colCount = groups.length;
  const colClass =
    colCount <= 1 ? 'xl:grid-cols-1'
    : colCount === 2 ? 'xl:grid-cols-2'
    : colCount === 3 ? 'xl:grid-cols-3'
    : colCount === 4 ? 'xl:grid-cols-4'
    : colCount === 5 ? 'xl:grid-cols-5'
    : 'xl:grid-cols-6';

  return (
    <footer className={`${variant === "food" ? "bg-[#2a1205] text-[#f4eee3] pt-16" : `bg-white ${variant === "compact-contact" ? "pt-8" : "pt-16"}`} pb-24 md:pb-0 border-t border-gray-100 overflow-hidden`} data-footer-variant={variant}>
      <div className="max-w-7xl mx-auto px-4">
        {/* Top Grid */}
        <div className="grid grid-cols-1 md:grid-cols-5 gap-10 md:gap-8 mb-12">

          {/* Brand Info */}
          <div className="md:col-span-2">
            <div className="flex items-center gap-2 mb-6">
              <FooterBrand config={config} />
            </div>
            {footerConfig.description && (
              <p className="text-[13px] text-gray-500 leading-relaxed mb-6 max-w-sm">
                {footerConfig.description}
              </p>
            )}
            {settings?.showContact !== false && (
            <div className="space-y-4">
              {store.address && (
                <div className="flex items-start gap-3">
                  <MapPin size={18} className="text-brand-blue shrink-0 mt-0.5" />
                  <span className="text-[13px] text-gray-600">{store.address}</span>
                </div>
              )}
              {store.phone && (
                <div className="flex items-start gap-3">
                  <Phone size={18} className="text-brand-blue shrink-0 mt-0.5" />
                  <a href={`tel:${store.phone}`} className="text-[13px] text-gray-600 hover:text-brand-blue">{store.phone}</a>
                </div>
              )}
              {store.email && (
                <div className="flex items-start gap-3">
                  <Mail size={18} className="text-brand-blue shrink-0 mt-0.5" />
                  <a href={`mailto:${store.email}`} className="text-[13px] text-gray-600 hover:text-brand-blue">{store.email}</a>
                </div>
              )}
            </div>
            )}

            {/* Social Icons */}
            {settings?.showSocial !== false && (
            <div className="flex items-center gap-4 mt-8">
              {social.facebook && (
                <a href={social.facebook} target="_blank" rel="noreferrer" aria-label="Facebook" className="w-8 h-8 rounded-full border border-gray-100 flex items-center justify-center text-gray-400 hover:bg-brand-blue hover:text-white hover:border-brand-blue transition-all">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>
                </a>
              )}
              {social.instagram && (
                <a href={social.instagram} target="_blank" rel="noreferrer" aria-label="Instagram" className="w-8 h-8 rounded-full border border-gray-100 flex items-center justify-center text-gray-400 hover:bg-brand-blue hover:text-white hover:border-brand-blue transition-all">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zm0-2.163c-3.259 0-3.667.014-4.947.072-4.358.2-6.78 2.618-6.98 6.98-.059 1.281-.073 1.689-.073 4.948 0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98 1.281.058 1.689.072 4.948.072 3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98-1.281-.059-1.69-.073-4.949-.073zm0 5.838c-3.403 0-6.162 2.759-6.162 6.162s2.759 6.163 6.162 6.163 6.162-2.759 6.162-6.163c0-3.403-2.759-6.162-6.162-6.162zm0 10.162c-2.209 0-4-1.79-4-4 0-2.209 1.791-4 4-4s4 1.791 4 4c0 2.21-1.791 4-4 4zm6.406-11.845c-.796 0-1.441.645-1.441 1.44s.645 1.44 1.441 1.44c.795 0 1.439-.645 1.439-1.44s-.644-1.44-1.439-1.44z"/></svg>
                </a>
              )}
              {(social as any).whatsapp && (
                <a href={`https://wa.me/${String((social as any).whatsapp).replace(/[^0-9]/g, '')}`} target="_blank" rel="noreferrer" aria-label="WhatsApp" className="w-8 h-8 rounded-full border border-gray-100 flex items-center justify-center text-gray-400 hover:bg-brand-blue hover:text-white hover:border-brand-blue transition-all">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M17.5 14.4c-.3-.15-1.76-.87-2.03-.97-.27-.1-.47-.15-.67.15-.2.3-.77.97-.94 1.17-.17.2-.35.22-.65.07-.3-.15-1.26-.46-2.4-1.48-.89-.79-1.48-1.77-1.65-2.07-.17-.3-.02-.46.13-.61.13-.13.3-.35.45-.52.15-.17.2-.3.3-.5.1-.2.05-.37-.02-.52-.08-.15-.67-1.62-.92-2.22-.24-.58-.49-.5-.67-.51h-.57c-.2 0-.52.07-.8.35-.27.3-1.04 1.02-1.04 2.5 0 1.47 1.07 2.9 1.22 3.1.15.2 2.11 3.22 5.11 4.51.71.31 1.27.49 1.7.63.72.23 1.37.2 1.88.12.57-.09 1.76-.72 2.01-1.42.25-.7.25-1.3.17-1.42-.07-.12-.27-.2-.57-.35M12.04 2C6.56 2 2.1 6.45 2.1 11.93c0 1.75.46 3.47 1.33 4.98L2 22l5.24-1.37a9.94 9.94 0 0 0 4.79 1.22h.01c5.47 0 9.93-4.45 9.93-9.93C21.97 6.45 17.52 2 12.04 2"/></svg>
                </a>
              )}
              {(social as any).messengerUsername && (
                <a href={`https://m.me/${String((social as any).messengerUsername).replace(/^@/, '')}`} target="_blank" rel="noreferrer" aria-label="Messenger" className="w-8 h-8 rounded-full border border-gray-100 flex items-center justify-center text-gray-400 hover:bg-brand-blue hover:text-white hover:border-brand-blue transition-all">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.36 2 2 6.13 2 11.7c0 2.91 1.19 5.44 3.14 7.17V22l2.87-1.58c1.22.34 2.53.53 3.99.53 5.64 0 10-4.13 10-9.7S17.64 2 12 2m6.24 7.46-3.06 4.86a1.5 1.5 0 0 1-2.13.41l-2.43-1.82a.6.6 0 0 0-.72 0l-3.28 2.49c-.44.33-1-.19-.72-.67l3.06-4.86a1.5 1.5 0 0 1 2.13-.41l2.43 1.82c.21.16.5.16.72 0l3.28-2.49c.44-.33 1 .19.72.67"/></svg>
                </a>
              )}
              {(social as any).tiktok && (
                <a href={(social as any).tiktok} target="_blank" rel="noreferrer" aria-label="TikTok" className="w-8 h-8 rounded-full border border-gray-100 flex items-center justify-center text-gray-400 hover:bg-brand-blue hover:text-white hover:border-brand-blue transition-all">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-5.2 1.74 2.89 2.89 0 0 1 2.31-4.64 2.93 2.93 0 0 1 .88.13V9.4a6.84 6.84 0 0 0-1-.05A6.33 6.33 0 0 0 5 20.1a6.34 6.34 0 0 0 10.86-4.43v-7a8.16 8.16 0 0 0 4.77 1.52v-3.4a4.85 4.85 0 0 1-1-.1"/></svg>
                </a>
              )}
              {social.youtube && (
                <a href={social.youtube} target="_blank" rel="noreferrer" aria-label="YouTube" className="w-8 h-8 rounded-full border border-gray-100 flex items-center justify-center text-gray-400 hover:bg-brand-blue hover:text-white hover:border-brand-blue transition-all">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
                </a>
              )}
            </div>
            )}
          </div>

          {/* Tenant-configured link groups: compact-contact hides them */}
          {colCount > 0 && variant !== "compact-contact" && (
            <div className={`grid grid-cols-2 md:col-span-3 md:grid-cols-3 gap-8 md:gap-4 ${colClass}`}>
              {groups.map((group: any) => (
                <FooterColumn key={group.id} title={group.title} items={group.items} />
              ))}
            </div>
          )}

        </div>

        <FooterAppLinks playStoreUrl={playStoreUrl} appStoreUrl={appStoreUrl} />

        {variant === "food" && (
          <div aria-hidden="true" className="mt-10 -mb-2 text-center font-extrabold leading-none tracking-tight text-[#fbbb14]/25 select-none text-[clamp(3rem,12vw,10rem)]">
            {store.name}
          </div>
        )}
        <EcoMateAttribution storeName={store.name} />
      </div>
    </footer>
  );
}

function FooterColumn({ title, items }: { title: string, items: any[] }) {
  return (
    <div>
      {title ? <h4 className="font-bold text-[14px] text-gray-800 mb-4">{title}</h4> : null}
      <ul className="space-y-2.5">
        {items.filter((item: any) => item?.url && item.url !== '#').map((item: any) => (
          <li key={item.id}>
            <Link href={item.url} className="text-[12px] text-gray-500 hover:text-brand-blue transition-colors text-left">
              {item.label}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
