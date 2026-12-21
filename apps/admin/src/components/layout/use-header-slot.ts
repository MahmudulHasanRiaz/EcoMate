import { useEffect, useState } from 'react'

/**
 * Find the current page's <Header> placeholder for a global control.
 *
 * Some controls belong to the app shell (mounted once in
 * AuthenticatedLayout) but must render inside whatever <Header> the current
 * page draws — that keeps them in the bar's flex row instead of floating over
 * page content, toasts or dialogs. The header mounts with the route, so the
 * lookup has to re-run after every navigation, not just on mount.
 *
 * Shared by every such control (attendance clock, cache purge) so there is one
 * implementation of the re-attach rule.
 */
export function useHeaderSlot(selector: string): HTMLElement | null {
  // Synchronous first lookup: the slot is usually already in the DOM
  // (header rendered before the shell control), so the control paints
  // in place on first paint instead of popping in up to 250ms later.
  const [slot, setSlot] = useState<HTMLElement | null>(() =>
    typeof document === 'undefined'
      ? null
      : document.querySelector<HTMLElement>(selector)
  )

  useEffect(() => {
    setSlot((prev) =>
      prev?.isConnected
        ? prev
        : document.querySelector<HTMLElement>(selector)
    )
    const id = setInterval(() => {
      setSlot((prev) => {
        if (prev?.isConnected) return prev
        return document.querySelector<HTMLElement>(selector)
      })
    }, 250)
    return () => clearInterval(id)
  }, [selector])

  return slot
}
