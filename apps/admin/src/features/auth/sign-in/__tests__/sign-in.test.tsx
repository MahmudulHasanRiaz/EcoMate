import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render } from 'vitest-browser-react'
import { SignIn } from '../index'

const search = vi.hoisted(() => ({ value: {}, blocked: false }))

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return {
    ...actual,
    useSearch: () => search.value,
    Link: ({ children, to, className }: { children?: React.ReactNode; to: string; className?: string }) => (
      <a href={to} className={className}>{children}</a>
    ),
  }
})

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

  it('does not render the expired banner on a normal sign-in visit', async () => {
    const { getByText } = await render(<SignIn />)

    const matches = await getByText('Your session has expired. Please sign in again.').all()
    expect(matches.length).toBe(0)
  })
})
