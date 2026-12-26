import api from '../api/client'
import { useSessionStore } from '../stores/session-store'

/**
 * Who may use the POS terminal — mirrors the backend gate exactly
 * (pos sessions/orders controllers): role cashier/employee/admin/
 * superadmin AND the `manage_pos_sessions` effective permission
 * (admin/superadmin hold it implicitly; a legacy cashier without an
 * employee link gets the POS module keys from the backend's
 * compatibility mapping, so /auth/me reports the permission).
 *
 * The old client gate was role-only [cashier, admin, superadmin] and
 * ran only on the password/TOTP/OTP path: an employee with the exact
 * POS permission was refused, while a social/restored customer
 * session walked straight into the terminal and died on API 403s.
 * This check now runs for EVERY signed-in session (App gate) as well
 * as after credential sign-in (login page).
 */
export interface PosProfile {
  role?: string
  permissions?: string[]
  name?: string
  firstName?: string
  lastName?: string
  email?: string
}

export function profileDisplayName(profile: PosProfile): string {
  const full = [profile.firstName, profile.lastName].filter(Boolean).join(' ').trim()
  return (profile.name || '').trim() || full || (profile.email || '').trim()
}

export type PosAccessResult =
  | { status: 'allowed'; profile: PosProfile }
  | { status: 'denied'; profile: PosProfile }
  /** Profile could not be read (network/5xx) — retry, never enter. */
  | { status: 'error' }

const POS_ROLES = ['cashier', 'employee', 'admin', 'superadmin']

export function canUsePos(profile: PosProfile): boolean {
  if (!profile.role || !POS_ROLES.includes(profile.role)) return false
  if (profile.role === 'admin' || profile.role === 'superadmin') return true
  const permissions = profile.permissions
  if (Array.isArray(permissions)) {
    return permissions.includes('manage_pos_sessions')
  }
  // Older backend without a permissions array on /auth/me: the legacy
  // cashier role is the only non-admin role that ever held POS access.
  return profile.role === 'cashier'
}

/** Full (100% / whole-subtotal) discount needs an explicit grant. */
export function canGiveFullDiscount(profile: PosProfile): boolean {
  if (profile.role === 'admin' || profile.role === 'superadmin') return true
  return Array.isArray(profile.permissions) &&
    profile.permissions.includes('apply_discounts')
}

export async function checkPosAccess(): Promise<PosAccessResult> {
  let profile: PosProfile
  try {
    const res = await api.get('/auth/me')
    profile = res.data?.user || res.data
    if (!profile || !profile.role) return { status: 'error' }
  } catch (err: any) {
    // A 403 here means the session is real but not POS-capable;
    // anything else (offline, 5xx) is a retryable read failure.
    if (err?.response?.status === 403) {
      return { status: 'denied', profile: {} }
    }
    return { status: 'error' }
  }
  if (!canUsePos(profile)) return { status: 'denied', profile }
  useSessionStore.getState().setAccess({
    role: profile.role ?? null,
    permissions: Array.isArray(profile.permissions) ? profile.permissions : [],
    identityName: profileDisplayName(profile) || null,
  })
  return { status: 'allowed', profile }
}
