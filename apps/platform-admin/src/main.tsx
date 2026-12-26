import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from '@tanstack/react-router';
import { AuthProvider } from './auth';
import { ToastProvider } from './components/ui';
import { BrandingProvider } from './lib/branding';
import { LanguageProvider } from './lib/i18n';
import { applyTheme, resolveThemeChoice } from './lib/theme';
import { initOwnTracking } from './lib/own-tracking';
import { router } from './router';
import { LaneAErrorBoundary } from './components/lane-a-error';
import './styles.css';

// The theme is also applied by an inline script in index.html BEFORE
// React mounts (no flash of the wrong theme); re-apply here so the
// system-preference listener is attached for the "system" choice.
applyTheme(resolveThemeChoice());

// EcoMate's own tracking tags (Settings → Tracking): async, after the
// public config fetch; unconfigured platforms load nothing.
initOwnTracking(
  (import.meta.env.VITE_PLATFORM_API_URL || '/api').replace(/\/+$/, ''),
);

const root = document.getElementById('root');
if (!root) throw new Error('Root element is missing');

createRoot(root).render(
  <StrictMode>
    <AuthProvider>
      <LanguageProvider><BrandingProvider>
        <ToastProvider>
          {/* Last-resort boundary: route errorComponents keep the
              shell for page failures; this only catches a throw in
              the shell/router itself instead of a black screen. */}
          <LaneAErrorBoundary title="The console could not be displayed">
            <RouterProvider router={router} />
          </LaneAErrorBoundary>
        </ToastProvider>
      </BrandingProvider></LanguageProvider>
    </AuthProvider>
  </StrictMode>,
);
