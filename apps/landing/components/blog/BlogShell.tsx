import React from 'react';
import { fetchBranding } from '@/lib/branding';
import { fetchManagedLandingContent } from '@/lib/landing-content';
import { fetchLandingSettings } from '@/lib/landing-settings';
import { LandingProvider } from '@/components/shell/LandingProvider';
import { BlogChrome } from './BlogChrome';

/** Server shell for every blog surface: console branding/content/settings. */
export async function BlogShell({ children }: { children: React.ReactNode }) {
  const [managed, branding, settings] = await Promise.all([
    fetchManagedLandingContent(), fetchBranding(), fetchLandingSettings(),
  ]);
  return (
    <LandingProvider initialLocale={settings.defaultLocale} managed={managed}
      branding={{ siteName: branding.platformName, logoUrl: branding.logoUrl ?? '' }}>
      <BlogChrome>{children}</BlogChrome>
    </LandingProvider>
  );
}
