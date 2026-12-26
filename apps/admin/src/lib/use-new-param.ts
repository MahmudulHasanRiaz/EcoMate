import { useEffect, useRef } from 'react'
import { useLocation } from '@tanstack/react-router'

/**
 * Command-palette create deep links: palette actions navigate to a
 * list page with `?new=1` (or `?import=1`); the page auto-opens its
 * create/import dialog and the param is consumed cleanly (removed
 * from the URL without a navigation, so refresh/back never
 * re-opens the dialog).
 *
 * Pure core for tests: given a search string and the param name,
 * returns whether it fired and the cleaned search string.
 */
export function consumeActionParam(
  search: string,
  param: string,
): { fired: boolean; cleanedSearch: string } {
  const params = new URLSearchParams(search)
  if (params.get(param) !== '1') {
    return { fired: false, cleanedSearch: search }
  }
  params.delete(param)
  const rest = params.toString()
  return { fired: true, cleanedSearch: rest ? `?${rest}` : '' }
}

/**
 * Fire `open` once when the URL carries `?<param>=1`, including
 * when the palette navigates to the page the user is already on
 * (location search changes without a remount).
 */
export function useActionParam(param: string, open: () => void) {
  const searchStr = useLocation({ select: (location) => location.searchStr })
  const openRef = useRef(open)
  openRef.current = open

  useEffect(() => {
    const { fired, cleanedSearch } = consumeActionParam(searchStr, param)
    if (!fired) return
    const url = `${window.location.pathname}${cleanedSearch}${window.location.hash}`
    window.history.replaceState(window.history.state, '', url)
    openRef.current()
  }, [searchStr, param])
}

/** `?new=1` — auto-open the page's create dialog. */
export function useNewParam(open: () => void) {
  useActionParam('new', open)
}
