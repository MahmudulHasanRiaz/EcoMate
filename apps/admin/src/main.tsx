import { StrictMode } from 'react'
import ReactDOM from 'react-dom/client'
import { AxiosError } from 'axios'
import {
  QueryCache,
  QueryClient,
  QueryClientProvider,
  keepPreviousData,
} from '@tanstack/react-query'
import { RouterProvider, createRouter } from '@tanstack/react-router'
import { toast } from 'sonner'
import { handleServerError } from '@/lib/handle-server-error'
import { handleQueryError } from '@/lib/query-error-handler'
import { queryRetryDelay, shouldRetryQuery } from '@/lib/api-error'
import { APP_BASEPATH } from '@/lib/app-href'
import { initPwaInstallCapture, registerAdminPwa } from '@/lib/pwa'
import { initCacheVersionCheck } from '@/lib/cache-version'
import { applyBuildStamp } from '@/lib/build-stamp'
import { LanguageProvider } from '@/lib/language'
import { ThemeProvider } from './context/theme-provider'
import { FeaturesProvider } from './context/features-provider'
import { routeTree } from './routeTree.gen'
import { GeneralError } from '@/features/errors/general-error'
// Styles
import './styles/index.css'
// Low-radius tokens + sidebar finishing; after index.css so they win.
import './styles/admin-theme.css'
import { applyCachedBrandPaint, applyInitialThemeClass } from '@/lib/brand-paint'

// First paint = final paint (no branding/theme flash on reload): the tenant
// accent and the stored theme are applied to :root from the previous visit's
// cache BEFORE React renders, so nothing swaps colour after the first frame.
// Both read the same sources the providers read (brand-accent.ts vars, the
// vite-ui-theme cookie) and are idempotent when React takes over.
applyCachedBrandPaint()
applyInitialThemeClass()

// Minimal tenant-admin PWA: installable standalone feel only. Capture
// the browser prompt early; register the /admin/ worker in production
// after legacy-worker migration. No offline business data is cached.
initPwaInstallCapture()
void registerAdminPwa()

// "Purge all cache" version check (P0 stale-bundle round): reload once
// when the backend's cache_version changes (see lib/cache-version).
// The SW-fix builder on this branch reuses the same mechanism.
initCacheVersionCheck()
applyBuildStamp()

const queryClient = new QueryClient({  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      retry: import.meta.env.PROD ? shouldRetryQuery : 0,
      retryDelay: queryRetryDelay,
      networkMode: 'online',
      refetchOnWindowFocus: false, // WS invalidation + safety poll; focus storms on query-heavy pages
      // Keep previous page/filter data visible while the next loads
      // instead of table flicker to empty on every page change.
      placeholderData: keepPreviousData,
    },
    mutations: {
      onError: (error) => {
        if (import.meta.env.DEV) console.error('[Mutation Error]', error)
        handleServerError(error)

        if (error instanceof AxiosError) {
          if (error.response?.status === 304) {
            toast.error('Content not modified!')
          }
        }
      },
    },
  },
  queryCache: new QueryCache({
    // A failed query must never hijack the app to the /500 page — see
    // lib/query-error-handler.ts (2026-10-31 presets-incident fix).
    onError: handleQueryError,
  }),
})

// Create a new router instance
const router = createRouter({
  routeTree,
  context: { queryClient, userRole: null },
  defaultErrorComponent: GeneralError,
  // 'intent' = preload when user hovers/focuses a link. Previously this
  // caused many modulepreload links to be added to the initial HTML, which
  // slowed first paint on slow connections. Keep intent for in-app links but
  // don't preload on render.
  defaultPreload: 'intent',
  defaultPreloadStaleTime: 30_000,
  basepath: APP_BASEPATH,
  // Pending indicator for in-app navigation. On full page reload the HTML
  // boot skeleton (z-index 9999) covers it, so the user sees one continuous
  // loader; on client-side navigation it gives instant feedback while the
  // next route chunk loads.
  // Top progress bar only — a full-screen white wash read as a ghost
  // overlay over the previous workspace (and broke dark mode).
  defaultPendingComponent: () => (
    <div
      role='status'
      aria-label='Loading'
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        height: 2,
        zIndex: 60,
        overflow: 'hidden',
        pointerEvents: 'none',
      }}
    >
      <div
        style={{
          height: '100%',
          width: '40%',
          background: 'var(--primary, #2563eb)',
          animation: 'pending-slide 0.9s ease-in-out infinite',
        }}
      />
      <style>{`@keyframes pending-slide { 0% { transform: translateX(-100%);} 100% { transform: translateX(350%);} }`}</style>
    </div>
  ),
})

// Register the router instance for type safety
declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }

  // Router history state carried between auth pages: the password-reset
  // JWT from OTP verification to /reset-password (never in the URL).
  interface HistoryState {
    resetToken?: string
  }
}

// Remove the boot skeleton the moment React commits the first paint.
// This way the skeleton is replaced by real UI, not just hidden.
function dismissBootSkeleton() {
  const boot = document.getElementById('app-boot')
  if (!boot) return
  boot.classList.add('app-boot--hidden')
  // Remove from DOM after the CSS transition completes.
  setTimeout(() => {
    if (boot.parentNode) boot.parentNode.removeChild(boot)
  }, 250)
}

// Render the app
const rootElement = document.getElementById('root')!
if (!rootElement.innerHTML) {
  const root = ReactDOM.createRoot(rootElement)
  root.render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <LanguageProvider>
            <FeaturesProvider>
              <RouterProvider router={router} />
            </FeaturesProvider>
          </LanguageProvider>
        </ThemeProvider>
      </QueryClientProvider>
    </StrictMode>
  )
  // Keep the boot skeleton until the first route resolves — one continuous
  // loading state instead of skeleton → spinner → dashboard.
  const unsubscribe = router.subscribe('onResolved', () => {
    dismissBootSkeleton()
    unsubscribe()
  })
  // Safety net: never leave the skeleton stuck on a failed load.
  setTimeout(dismissBootSkeleton, 10_000)
}
