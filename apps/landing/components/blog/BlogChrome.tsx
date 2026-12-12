'use client';
import React, { useState } from 'react';
import { useLanding } from '@/components/shell/useLanding';
import { MkDock, MkFooter, MkHeader } from '@/components/v3/Chrome';

/** Blog chrome: same premium header/footer/dock as main landing. */
export function BlogChrome({ children }: { children: React.ReactNode }) {
  const { locale } = useLanding();
  const [drawerOpen, setDrawerOpen] = useState(false);
  return (
    <div key={locale} className={`mk-page motion-page-enter ${locale === 'bn' ? 'font-bangla' : ''}`}>
      <MkHeader drawerOpen={drawerOpen} onDrawerChange={setDrawerOpen} hasPricing />
      <main>{children}</main>
      <MkFooter hasPricing />
      <MkDock drawerOpen={drawerOpen} />
    </div>
  );
}
