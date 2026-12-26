const KEY = 'ecomate:last-dispatch-courier'

/** Last courier staff dispatched with — preselected next time (fewest clicks). */
export function getLastCourier(allowed?: string[]): string {
  try {
    const v = localStorage.getItem(KEY) || ''
    return !allowed || allowed.includes(v) ? v : ''
  } catch {
    return ''
  }
}

export function setLastCourier(courier: string) {
  try {
    if (courier) localStorage.setItem(KEY, courier)
  } catch {
    /* storage unavailable — default simply won't persist */
  }
}
