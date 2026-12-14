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

export default function Footer({ config }: { config: StorefrontConfig }) {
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
    <footer className="bg-white pt-16 pb-24 md:pb-0 border-t border-gray-100">
      <div className="max-w-7xl mx-auto px-4">
        {/* Top Grid */}
        <div className="grid grid-cols-1 md:grid-cols-5 gap-10 md:gap-8 mb-12">

          {/* Brand Info */}
          <div className="md:col-span-2">
            <div className="flex items-center gap-2 mb-6">
              <FooterBrand config={config} />
            </div>
            <p className="text-[13px] text-gray-500 leading-relaxed mb-6 max-w-sm">
              {footerConfig.description || `${store.name} — delivering quality products and service.`}
            </p>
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
                  <span className="text-[13px] text-gray-600">{store.phone}</span>
                </div>
              )}
              {store.email && (
                <div className="flex items-start gap-3">
                  <Mail size={18} className="text-brand-blue shrink-0 mt-0.5" />
                  <span className="text-[13px] text-gray-600">{store.email}</span>
                </div>
              )}
            </div>

            {/* Social Icons */}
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
              {social.youtube && (
                <a href={social.youtube} target="_blank" rel="noreferrer" aria-label="YouTube" className="w-8 h-8 rounded-full border border-gray-100 flex items-center justify-center text-gray-400 hover:bg-brand-blue hover:text-white hover:border-brand-blue transition-all">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
                </a>
              )}
            </div>
          </div>

          {/* Tenant-configured link groups */}
          {colCount > 0 && (
            <div className={`grid grid-cols-2 md:col-span-3 md:grid-cols-3 gap-8 md:gap-4 ${colClass}`}>
              {groups.map((group: any) => (
                <FooterColumn key={group.id} title={group.title} items={group.items} />
              ))}
            </div>
          )}

        </div>

        <FooterAppLinks playStoreUrl={playStoreUrl} appStoreUrl={appStoreUrl} />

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
        {items.map((item: any) => (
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
