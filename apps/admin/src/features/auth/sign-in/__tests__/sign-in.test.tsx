import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render } from 'vitest-browser-react'
import { SignIn, SIGN_IN_BOOT_TIMEOUT_MS } from '../index'
// Browser-mode suite: node:fs is unavailable, Vite ?raw is the
// source-pin equivalent (same pattern as convert-lead tests).
import signInSource from '../index.tsx?raw'

const search = vi.hoisted(() => ({ value: {}, blocked: false }))
const boot = vi.hoisted(() => ({
  session: null as null | { session: { id: string } },
  pending: false,
  navigate: vi.fn(),
}))

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return {
    ...actual,
    useSearch: () => search.value,
    useNavigate: () => boot.navigate,
    Link: ({ children, to, className }: { children?: React.ReactNode; to: string; className?: string }) => (
      <a href={to} className={className}>{children}</a>
    ),
  }
})

vi.mock('@/lib/better-auth-client', () => ({
  authClient: {
    useSession: () => ({
      data: boot.session,
      isPending: boot.pending,
      refetch: vi.fn().mockResolvedValue(undefined),
    }),
  },
}))

vi.mock('../components/user-auth-form', async () => {
  const { useEffect } = await import('react')
  return {
    UserAuthForm: ({
      onBlockedChange,
    }: {
      onBlockedChange?: (blocked: boolean) => void
    }) => {
      useEffect(() => {
        onBlockedChange?.(search.blocked)
      }, [onBlockedChange])
      return <div data-testid='user-auth-form' />
    },
  }
})

vi.mock('@/assets/ecomate-logo', () => ({
  EcoMateLogo: () => <span>EcoMateLogo</span>,
}))

// AuthLayout fetches the public tenant branding; the fetch itself is
// not under test here — the header falls back to the generic mark.
vi.mock('../../use-public-branding', () => ({
  usePublicBranding: () => ({
    branding: null,
    isLoading: true,
    isError: false,
  }),
}))

describe('SignIn session-expired banner (G-21)', () => {
  beforeEach(() => {
    search.value = {}
    search.blocked = false
    boot.session = null
    boot.pending = false
    boot.navigate.mockClear()
  })

  it('renders the friendly expired banner when ?expired=1 is present', async () => {
    search.value = { expired: '1' }
    const { getByText } = await render(<SignIn />)

    await expect
      .element(getByText('Your session has expired. Please sign in again.'))
      .toBeInTheDocument()
  })

  it('suppresses the expired banner when the no-access banner shows', async () => {
    search.value = { expired: '1' }
    search.blocked = true
    const { getByText } = await render(<SignIn />)

    const matches = await getByText('Your session has expired. Please sign in again.').all()
    expect(matches.length).toBe(0)
  })

  it('shows the branded splash, not the form, while the boot session check runs', async () => {
    boot.pending = true
    const { getByRole, getByTestId } = await render(<SignIn />)

    await expect.element(getByRole('status', { name: 'Loading' })).toBeInTheDocument()
    expect((await getByTestId('user-auth-form').all()).length).toBe(0)
  })

  it('redirects a signed-in operator away instead of flashing the form', async () => {
    boot.session = { session: { id: 's1' } }
    await render(<SignIn />)

    await vi.waitFor(() =>
      expect(boot.navigate).toHaveBeenCalledWith({ to: '/', replace: true }),
    )
  })

  it('caps the boot check so a hung session fetch cannot strand sign-in on loading', () => {
    // Staging 2026-12-22: sign-in stuck on the splash. The BA fetch
    // has no timeout, so the boot phase itself must expire to the
    // form after the cap.
    expect(SIGN_IN_BOOT_TIMEOUT_MS).toBe(8_000)
    expect(signInSource).toContain('SIGN_IN_BOOT_TIMEOUT_MS')
    expect(signInSource).toContain("setBootPhase('form')")
    expect(signInSource).toContain('clearTimeout(timer)')
  })

  it('does not render the expired banner on a normal sign-in visit', async () => {
    const { getByText } = await render(<SignIn />)

    const matches = await getByText('Your session has expired. Please sign in again.').all()
    expect(matches.length).toBe(0)
  })
})
