import { describe, expect, it, vi, beforeEach, type ReactElement } from 'vitest'
import { render } from 'vitest-browser-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AttendanceClock } from './attendance-clock'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))


vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: '/op/overview', href: '/op/overview' }),
  Link: ({ children, to, ...rest }: { children?: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>{children}</a>
  ),
}))

const auth = vi.hoisted(() => ({
  isSignedIn: true as boolean,
  permissions: ['view_hr'] as string[],
}))

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: any) => unknown) =>
    selector({
      auth: {
        isSignedIn: auth.isSignedIn,
        user: { id: 'u1', email: 'a@b.c', role: 'employee', permissions: auth.permissions },
      },
    }),
}))

const entitlements = vi.hoisted(() => ({
  features: ['admin_hr'] as string[],
  loaded: true,
}))
vi.mock('@/stores/entitlements-store', () => ({
  useEntitlementsStore: (selector: (s: any) => unknown) =>
    selector({ features: entitlements.features, loaded: entitlements.loaded }),
}))

const mockGet = vi.hoisted(() => vi.fn())
const mockPost = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api-client', () => ({
  apiClient: { get: mockGet, post: mockPost, patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))

type DayState = Record<string, unknown>

function mockRoutes(today: DayState | null, opts: { linked?: boolean } = {}) {
  const linked = opts.linked ?? true
  mockGet.mockImplementation((url: string) => {
    if (url === '/hr/my/profile') {
      return linked
        ? Promise.resolve({ data: { id: 'emp-1', attendanceMethod: 'APP' } })
        : Promise.reject({ response: { status: 404 } })
    }
    if (url === '/hr/my/attendance/today') return Promise.resolve({ data: today })
    return Promise.resolve({ data: {} })
  })
  mockPost.mockResolvedValue({ data: { id: 'x' } })
}

/** The widget portals into a <Header>-rendered slot; tests must provide one. */
function ensureHeaderSlot(): HTMLElement {
  let slot = document.querySelector<HTMLElement>('[data-attendance-clock-slot]')
  if (!slot) {
    slot = document.createElement('div')
    slot.setAttribute('data-attendance-clock-slot', '')
    document.body.appendChild(slot)
  }
  return slot
}

function wrap(ui: ReactElement) {
  const slot = ensureHeaderSlot()
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  const result = render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
  )
  return { ...result, slot }
}

const BASE = { workedMinutes: 0, breakMinutes: 0, appAllowed: true, appMethod: 'APP' }

describe('AttendanceClock', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    auth.isSignedIn = true
    auth.permissions = ['view_hr']
    entitlements.features = ['admin_hr']
    entitlements.loaded = true
    localStorage.clear()
  })

  it('renders nothing when signed out', async () => {
    auth.isSignedIn = false
    mockRoutes({ state: 'before_work', ...BASE })
    wrap(<AttendanceClock />)
    expect(document.querySelector('[aria-label^="Attendance:"]')).toBeNull()
  })

  it('renders nothing when no Employee record is linked to the account', async () => {
    mockRoutes({ state: 'before_work', ...BASE }, { linked: false })
    wrap(<AttendanceClock />)
    // Give the 404 probe a chance to resolve.
    await new Promise((r) => setTimeout(r, 50))
    expect(document.querySelector('[aria-label^="Attendance:"]')).toBeNull()
  })

  it('renders nothing when HR entitlement is absent, even with an Employee profile', async () => {
    entitlements.features = []
    mockRoutes({ state: 'before_work', ...BASE })
    wrap(<AttendanceClock />)
    await new Promise((r) => setTimeout(r, 50))
    expect(document.querySelector('[aria-label^="Attendance:"]')).toBeNull()
    expect(document.querySelector('[data-attendance-clock-skeleton]')).toBeNull()
    expect(mockGet).not.toHaveBeenCalledWith('/hr/my/profile')
  })

  it('shows a same-size skeleton while applicability is unknown on first visit', async () => {
    entitlements.features = []
    entitlements.loaded = false
    mockRoutes({ state: 'before_work', ...BASE })
    wrap(<AttendanceClock />)
    // Portal render flushes asynchronously in the browser runner; wait for
    // the skeleton instead of asserting synchronously after render().
    await vi.waitFor(() => {
      expect(document.querySelector('[data-attendance-clock-skeleton]')).not.toBeNull()
    })
    expect(document.querySelector('[aria-label^="Attendance:"]')).toBeNull()
  })

  it('paints from cached non-applicability without a skeleton on reload', async () => {
    entitlements.features = []
    entitlements.loaded = false
    localStorage.setItem(
      `ecomate_attendance_clock_applicable:${window.location.hostname}:u1`,
      '0'
    )
    mockRoutes({ state: 'before_work', ...BASE })
    wrap(<AttendanceClock />)
    // Let the portal flush, then prove no skeleton ever painted.
    await new Promise((r) => setTimeout(r, 50))
    expect(document.querySelector('[data-attendance-clock-skeleton]')).toBeNull()
    expect(document.querySelector('[aria-label^="Attendance:"]')).toBeNull()
  })

  it('still renders for a staff member with NO access preset permissions', async () => {
    // Employees without an AccessPreset legitimately carry `permissions: []`.
    // Gating on that array hid the widget from exactly the people it is for.
    auth.permissions = []
    mockRoutes({ state: 'before_work', ...BASE })
    wrap(<AttendanceClock />)
    await vi.waitFor(() => {
      expect(document.querySelector('[aria-label^="Attendance:"]')).not.toBeNull()
    })
  })

  it('hides entirely when the system mode blocks app attendance', async () => {
    mockRoutes({
      state: 'before_work',
      ...BASE,
      appAllowed: false,
      appBlockedReason: 'Application attendance is disabled in MACHINE mode.',
    })
    wrap(<AttendanceClock />)
    await vi.waitFor(() => {
      expect(document.querySelector('[aria-label^="Attendance:"]')).toBeNull()
    })
  })

  it('shows the compact clock pill with colour-only status before work', async () => {
    mockRoutes({ state: 'before_work', ...BASE })
    wrap(<AttendanceClock />)
    const trigger = await vi.waitFor(() => {
      const el = document.querySelector('[aria-label^="Attendance:"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    // No status text in the pill; state is colour + aria-label only.
    expect(trigger.textContent).not.toContain('Not In')
    expect(trigger.getAttribute('aria-label')).toBe('Attendance: Not In')
    expect(trigger.hasAttribute('data-attendance-clock')).toBe(true)
    // Soft 12px radius, not a full-round pill (Boss 2026-12-21).
    expect(trigger.className).toContain('rounded-[12px]')
    expect(trigger.className).not.toContain('rounded-full')
  })

  it('renders a ticking Dhaka clock', async () => {
    mockRoutes({ state: 'before_work', ...BASE })
    wrap(<AttendanceClock />)
    const trigger = await vi.waitFor(() => {
      const el = document.querySelector('[aria-label^="Attendance:"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    // en-GB 24h HH:mm — two digits, a colon, two digits.
    expect(trigger.textContent).toMatch(/\d{2}:\d{2}/)
  })

  it('shows green pulse pill once checked in, no status text', async () => {
    mockRoutes({
      state: 'working',
      checkInAt: '2026-08-24T03:02:00.000Z',
      workedSeconds: 3725,
      ...BASE,
    })
    wrap(<AttendanceClock />)
    await vi.waitFor(() => {
      const el = document.querySelector('[aria-label^="Attendance:"]')
      expect(el?.getAttribute('aria-label')).toBe('Attendance: Working')
      expect(el?.textContent).not.toContain('Working')
      expect(el?.className).toContain('emerald')
      expect(el?.querySelector('.animate-ping')).not.toBeNull()
      // Working pill counts worked elapsed up (1:02:05 + tick), not wall time.
      expect(el?.textContent).toMatch(/1:02:0\d/)
    })
  })

  it('counts the current break up while on break', async () => {
    mockRoutes({
      state: 'on_break',
      checkInAt: '2026-08-24T03:02:00.000Z',
      breakStartedAt: new Date(Date.now() - 65_000).toISOString(),
      workedSeconds: 7200,
      breakSeconds: 3665,
      ...BASE,
    })
    wrap(<AttendanceClock />)
    await vi.waitFor(() => {
      const el = document.querySelector('[aria-label^="Attendance:"]')
      expect(el?.getAttribute('aria-label')).toBe('Attendance: On Break')
      expect(el?.className).toContain('amber')
      expect(el?.querySelector('.animate-ping')).not.toBeNull()
      // This break (0:01:05+), not the day's accumulated break total.
      expect(el?.textContent).toMatch(/0:01:0\d/)
    })
  })

  it('shows soft-red still pill after checkout, no status text', async () => {
    mockRoutes({
      state: 'checked_out',
      checkInAt: '2026-08-24T03:02:00.000Z',
      checkOutAt: '2026-08-24T12:44:00.000Z',
      workedSeconds: 29700,
      ...BASE,
    })
    wrap(<AttendanceClock />)
    await vi.waitFor(() => {
      const el = document.querySelector('[aria-label^="Attendance:"]')
      expect(el?.getAttribute('aria-label')).toBe('Attendance: Checked Out')
      // Static total worked until the next check-in.
      expect(el?.textContent).toContain('8:15:00')
      expect(el?.textContent).not.toContain('Checked Out')
      expect(el?.className).toContain('rose')
      expect(el?.querySelector('.animate-ping')).toBeNull()
    })
  })
})

describe('AttendanceClock actions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    auth.isSignedIn = true
    auth.permissions = ['view_hr']
    entitlements.features = ['admin_hr']
    entitlements.loaded = true
    localStorage.clear()
  })

  it('offers only Check In before work', async () => {
    mockRoutes({ state: 'before_work', ...BASE })
    wrap(<AttendanceClock />)
    const trigger = await vi.waitFor(() => {
      const el = document.querySelector('[aria-label^="Attendance:"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    trigger.click()
    await vi.waitFor(() => {
      const labels = [...document.querySelectorAll('button')].map((b) => b.textContent)
      expect(labels).toContain('Check In')
      expect(labels).not.toContain('Check Out')
      expect(labels).not.toContain('Start Break')
    })
  })

  it('offers Start Break and Check Out while working', async () => {
    mockRoutes({ state: 'working', checkInAt: '2026-08-24T03:02:00.000Z', ...BASE })
    wrap(<AttendanceClock />)
    const trigger = await vi.waitFor(() => {
      const el = document.querySelector('[aria-label^="Attendance:"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    trigger.click()
    await vi.waitFor(() => {
      const labels = [...document.querySelectorAll('button')].map((b) => b.textContent)
      expect(labels).toContain('Start Break')
      expect(labels).toContain('Check Out')
      expect(labels).not.toContain('Check In')
    })
  })

  it('offers only End Break while on break', async () => {
    mockRoutes({ state: 'on_break', checkInAt: '2026-08-24T03:02:00.000Z', ...BASE })
    wrap(<AttendanceClock />)
    const trigger = await vi.waitFor(() => {
      const el = document.querySelector('[aria-label^="Attendance:"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    trigger.click()
    await vi.waitFor(() => {
      const labels = [...document.querySelectorAll('button')].map((b) => b.textContent)
      expect(labels).toContain('End Break')
      expect(labels).not.toContain('Start Break')
    })
  })

  it('offers no action buttons once checked out', async () => {
    mockRoutes({
      state: 'checked_out',
      checkInAt: '2026-08-24T03:02:00.000Z',
      checkOutAt: '2026-08-24T12:44:00.000Z',
      ...BASE,
    })
    wrap(<AttendanceClock />)
    const trigger = await vi.waitFor(() => {
      const el = document.querySelector('[aria-label^="Attendance:"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    trigger.click()
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Your attendance for today is complete.')
    })
  })

  it('links to /op/my-profile in the popover footer', async () => {
    mockRoutes({ state: 'before_work', ...BASE })
    wrap(<AttendanceClock />)
    const trigger = await vi.waitFor(() => {
      const el = document.querySelector('[aria-label^="Attendance:"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    trigger.click()
    await vi.waitFor(() => {
      const link = document.querySelector('a[href="/op/my-profile"]')
      expect(link).not.toBeNull()
      expect(link?.textContent).toContain('My Attendance & Leaves')
    })
  })
})