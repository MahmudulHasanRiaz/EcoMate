import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAuthStore } from '@/stores/auth-store'

vi.mock('@/features/users/api', () => ({
  usersApi: { create: vi.fn() },
}))

/**
 * The User Creation page replaced the "Add User" dialog. The page initially
 * shipped with a 6-character, no-complexity password rule, no confirmation
 * field and no permission override matrix — all of which the dialog enforced.
 * These tests lock the restored rules in place.
 *
 * Imported lazily: a static import pulls the TanStack route module through the
 * router plugin transform, which does not resolve inside a browser-mode test.
 */
async function load() {
  return import('@/routes/_authenticated/mon/users/create')
}

describe('/mon/users/create route guard', () => {
  beforeEach(() => {
    useAuthStore.getState().auth.reset()
    localStorage.clear()
  })

  it('is gated on the create_users permission, with superadmin always allowed', async () => {
    const { Route } = await load()
    const beforeLoad = (Route.options as { beforeLoad?: () => void }).beforeLoad
    expect(beforeLoad).toBeTypeOf('function')

    // The gate reads the auth store, not localStorage: Phase 3 stores no
    // user JSON in localStorage (`eco_mate_user` is never written).
    const setup = (user: {
      id: string
      email: string
      role: string
      permissions: string[]
    } | null) => {
      useAuthStore.getState().auth.setUser(user)
    }

    // No signed-in user → redirect.
    setup(null)
    expect(() => beforeLoad!()).toThrow()

    // Permissions without create_users → redirect. This page previously had
    // no guard at all, so any authenticated user could render the create form.
    // (It was gated on view_hr before the preset-supremacy change 2026-10-24.)
    setup({ id: '1', email: 'e@example.com', role: 'employee', permissions: ['view_orders'] })
    expect(() => beforeLoad!()).toThrow()

    // create_users → allowed.
    setup({ id: '1', email: 'e@example.com', role: 'employee', permissions: ['create_users'] })
    expect(() => beforeLoad!()).not.toThrow()

    // superadmin → allowed regardless of permissions.
    setup({ id: '1', email: 'sa@example.com', role: 'superadmin', permissions: [] })
    expect(() => beforeLoad!()).not.toThrow()
  })

  it('loads for a superadmin with no eco_mate_user key in localStorage', async () => {
    // Regression: the old gate read localStorage `eco_mate_user`, a key
    // nothing writes, so every superadmin was bounced to /mon/users even
    // though the store held a superadmin user.
    const { Route } = await load()
    const beforeLoad = (Route.options as { beforeLoad?: () => void }).beforeLoad
    expect(beforeLoad).toBeTypeOf('function')

    expect(localStorage.getItem('eco_mate_user')).toBeNull()
    useAuthStore.getState().auth.setUser({
      id: '1',
      email: 'sa@example.com',
      role: 'superadmin',
      permissions: [],
    })

    expect(() => beforeLoad!()).not.toThrow()
    expect(localStorage.getItem('eco_mate_user')).toBeNull()
  })
})

describe('/mon/users/create password rules', () => {
  it('requires a password', async () => {
    const { passwordError } = await load()
    expect(passwordError('', '')).toBe('Password is required.')
  })

  it('enforces the 8-character minimum the dialog enforced', async () => {
    const { passwordError } = await load()
    // The page previously accepted 6 characters.
    expect(passwordError('Ab1', 'Ab1')).toBe(
      'Password must be at least 8 characters long.',
    )
    expect(passwordError('Ab1defgh', 'Ab1defgh')).toBeNull()
  })

  it('requires a lowercase letter', async () => {
    const { passwordError } = await load()
    expect(passwordError('UPPERCASE1', 'UPPERCASE1')).toBe(
      'Password must contain at least one lowercase letter.',
    )
  })

  it('requires a number', async () => {
    const { passwordError } = await load()
    expect(passwordError('lowercaseonly', 'lowercaseonly')).toBe(
      'Password must contain at least one number.',
    )
  })

  it('requires the confirmation to match', async () => {
    const { passwordError } = await load()
    expect(passwordError('S3cur3Pass', 'S3cur3Pasz')).toBe(
      "Passwords don't match.",
    )
    expect(passwordError('S3cur3Pass', 'S3cur3Pass')).toBeNull()
  })

  it('accepts a password that satisfies every rule', async () => {
    const { passwordError } = await load()
    expect(passwordError('S3cur3P@ss', 'S3cur3P@ss')).toBeNull()
  })
})