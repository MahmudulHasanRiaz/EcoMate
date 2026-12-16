import { useEffect, useState } from 'react'
import { cleanupOldServiceWorker } from '@/lib/sw-cleanup'

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

/**
 * Two installable apps share the /admin/ base: the tenant admin
 * (manifest.webmanifest, scope /admin/) and the Unified Inbox
 * (inbox-manifest.webmanifest, scope /admin/inbox). Both manifests are
 * built per-tenant by the backend and exposed by Caddy; the shell
 * points its single <link rel="manifest"> at the inbox one on inbox
 * routes (index.html does it before first paint on a direct load, the
 * inbox workspace keeps it swapped while mounted).
 */
export const ADMIN_MANIFEST_HREF = '/admin/manifest.webmanifest'
export const INBOX_MANIFEST_HREF = '/admin/inbox-manifest.webmanifest'

let deferredPrompt: BeforeInstallPromptEvent | null = null
// Which manifest was linked when the prompt was captured. A prompt
// captured under the admin manifest installs the ADMIN app, so it must
// never be offered as "Install Inbox" (and vice versa).
let deferredManifest: string | null = null
let installed = false
const listeners = new Set<() => void>()

function notify() {
  listeners.forEach((listener) => listener())
}

export function currentManifestHref(
  doc: Pick<Document, 'querySelector'> = document,
): string | null {
  const link = doc.querySelector<HTMLLinkElement>('link[rel="manifest"]')
  if (!link) return null
  try {
    return new URL(link.href).pathname
  } catch {
    return link.getAttribute('href')
  }
}

/**
 * Point the shell's manifest link (and iOS home-screen title) at
 * `href`; returns a restore function. Used by the inbox workspace so
 * SPA navigation into the inbox also presents the inbox identity —
 * Chrome re-checks installability when the manifest link changes and
 * fires a fresh beforeinstallprompt for the inbox app.
 */
export function swapManifestHref(
  href: string,
  appleTitle?: string,
  doc: Document = document,
): () => void {
  const link = doc.querySelector<HTMLLinkElement>('link[rel="manifest"]')
  const titleMeta = doc.querySelector<HTMLMetaElement>(
    'meta[name="apple-mobile-web-app-title"]',
  )
  const prevHref = link?.getAttribute('href') ?? null
  const prevTitle = titleMeta?.getAttribute('content') ?? null
  link?.setAttribute('href', href)
  if (appleTitle) titleMeta?.setAttribute('content', appleTitle)
  return () => {
    if (link && prevHref) link.setAttribute('href', prevHref)
    if (titleMeta && prevTitle) titleMeta.setAttribute('content', prevTitle)
  }
}

export function isStandaloneDisplay(
  win: Pick<Window, 'matchMedia'> & { navigator: Navigator } = window,
): boolean {
  return (
    win.matchMedia?.('(display-mode: standalone)').matches === true ||
    (win.navigator as Navigator & { standalone?: boolean }).standalone === true
  )
}

export function isIosDevice(nav: Navigator = navigator): boolean {
  return (
    /iPad|iPhone|iPod/.test(nav.userAgent) ||
    (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1)
  )
}

export function shouldCacheAdminRequest(input: {
  method: string
  pathname: string
  mode?: string
}): boolean {
  if (input.method !== 'GET') return false
  if (!input.pathname.startsWith('/admin/')) return false
  if (
    input.pathname.startsWith('/api/') ||
    input.pathname.includes('/better-auth/') ||
    input.pathname === ADMIN_MANIFEST_HREF ||
    input.pathname === INBOX_MANIFEST_HREF ||
    input.pathname === '/admin/sw.js'
  ) {
    return false
  }
  return (
    input.pathname.startsWith('/admin/assets/') ||
    input.pathname === '/admin/pwa-icon-192.png' ||
    input.pathname === '/admin/pwa-icon-512.png' ||
    input.pathname === '/admin/pwa-maskable-icon-512.png' ||
    input.pathname === '/admin/apple-touch-icon.png'
  )
}

export function initPwaInstallCapture() {
  if (typeof window === 'undefined') return
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault()
    deferredPrompt = event as BeforeInstallPromptEvent
    deferredManifest = currentManifestHref()
    notify()
  })
  window.addEventListener('appinstalled', () => {
    installed = true
    deferredPrompt = null
    deferredManifest = null
    notify()
  })
}

export async function registerAdminPwa() {
  if (
    typeof window === 'undefined' ||
    !import.meta.env.PROD ||
    !('serviceWorker' in navigator)
  ) {
    return null
  }
  await cleanupOldServiceWorker()
  try {
    // One worker, scope /admin/: it also covers the inbox app's
    // /admin/inbox scope, so the inbox needs no worker of its own.
    const registration = await navigator.serviceWorker.register('/admin/sw.js', {
      scope: '/admin/',
      updateViaCache: 'none',
    })
    const check = () => void registration.update().catch(() => undefined)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') check()
    })
    window.setInterval(check, 60 * 60 * 1000)
    return registration
  } catch {
    return null
  }
}

/**
 * Install state for one of the /admin/ apps. `manifestHref` selects
 * which app the prompt must belong to (defaults to the admin app, so
 * existing callers keep their behaviour).
 */
export function usePwaInstall(manifestHref: string = ADMIN_MANIFEST_HREF) {
  const [, force] = useState(0)
  useEffect(() => {
    const listener = () => force((value) => value + 1)
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }, [])

  const standalone =
    typeof window !== 'undefined' && isStandaloneDisplay(window)
  const ios = typeof navigator !== 'undefined' && isIosDevice(navigator)
  const canPrompt =
    !!deferredPrompt &&
    deferredManifest === manifestHref &&
    !installed &&
    !standalone

  return {
    canPrompt,
    showIosGuidance: ios && !installed && !standalone && !canPrompt,
    installed: installed || standalone,
    async promptInstall() {
      if (!deferredPrompt || deferredManifest !== manifestHref) {
        return 'unavailable' as const
      }
      const prompt = deferredPrompt
      deferredPrompt = null
      deferredManifest = null
      notify()
      await prompt.prompt()
      const choice = await prompt.userChoice
      if (choice.outcome === 'accepted') installed = true
      notify()
      return choice.outcome
    },
  }
}
