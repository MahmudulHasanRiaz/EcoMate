import { useEffect, useState } from 'react'
import { cleanupOldServiceWorker } from '@/lib/sw-cleanup'

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

let deferredPrompt: BeforeInstallPromptEvent | null = null
let installed = false
const listeners = new Set<() => void>()

function notify() {
  listeners.forEach((listener) => listener())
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
    input.pathname === '/admin/manifest.webmanifest' ||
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
    notify()
  })
  window.addEventListener('appinstalled', () => {
    installed = true
    deferredPrompt = null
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

export function usePwaInstall() {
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
  const canPrompt = !!deferredPrompt && !installed && !standalone

  return {
    canPrompt,
    showIosGuidance: ios && !installed && !standalone && !canPrompt,
    installed: installed || standalone,
    async promptInstall() {
      if (!deferredPrompt) return 'unavailable' as const
      const prompt = deferredPrompt
      deferredPrompt = null
      notify()
      await prompt.prompt()
      const choice = await prompt.userChoice
      if (choice.outcome === 'accepted') installed = true
      notify()
      return choice.outcome
    },
  }
}
