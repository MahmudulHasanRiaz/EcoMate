import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Notifications } from './index'
import { notifApi } from './api'

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}))

vi.mock('sonner', () => ({ toast: toastMocks }))

vi.mock('./api', () => ({
  notifApi: {
    listSettings: vi.fn(),
    createSetting: vi.fn(),
    updateSetting: vi.fn(),
    deleteSetting: vi.fn(),
    send: vi.fn(),
    logs: vi.fn(),
  },
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: '/op/notifications', href: '/op/notifications', search: {} }),
  useParams: () => ({}),
  useSearch: () => ({}),
  useRouter: () => ({ navigate: vi.fn() }),
  Outlet: () => null,
  Link: ({ children, to, params: _params, ...rest }: { children?: React.ReactNode; to: string; params?: unknown }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))
vi.mock('@/components/layout/header', () => ({ Header: () => null }))
vi.mock('@/components/layout/main', () => ({ Main: ({ children }: { children?: React.ReactNode }) => <>{children}</> }))

const mockedApi = vi.mocked(notifApi, true)

function settingFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'set-1',
    channel: 'email' as const,
    type: 'order_confirmation' as const,
    enabled: true,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  }
}

async function renderNotifications(settings: unknown[]) {
  mockedApi.listSettings.mockResolvedValue({ data: settings })
  mockedApi.logs.mockResolvedValue({
    data: [],
    meta: { total: 0, page: 1, perPage: 10, totalPages: 0 },
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const page = await render(
    <QueryClientProvider client={client}>
      <Notifications />
    </QueryClientProvider>,
  )
  // Human event label, never the raw order_confirmation key.
  await expect.element(page.getByText('Order Confirmation', { exact: true })).toBeInTheDocument()
  return page
}

describe('Notifications settings delete confirm (§0.1 regression)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('manual send starts collapsed behind Send manually', async () => {
    const page = await renderNotifications([settingFixture()])
    await expect
      .element(page.getByRole('button', { name: 'Send manually' }))
      .toBeInTheDocument()
    await expect
      .element(page.getByPlaceholder('Recipient email'))
      .not.toBeInTheDocument()
  })

  it('trash opens ConfirmDialog naming the type and channel', async () => {
    const page = await renderNotifications([settingFixture()])
    await userEvent.click(page.getByRole('button', { name: 'Delete order confirmation email setting' }))

    const dialog = page.getByRole('alertdialog')
    await expect.element(dialog).toBeInTheDocument()
    await expect.element(page.getByText('Delete notification setting')).toBeInTheDocument()
    // The description names the type ("order confirmation") and the
    // channel ("email") — scoped to the dialog (the table row shows the
    // same type string).
    await expect.element(dialog.getByText(/Delete the/)).toBeInTheDocument()
    await expect.element(dialog.getByText(/order confirmation/)).toBeInTheDocument()
    await expect.element(dialog.getByText(/email setting\? Notifications using it will stop\./)).toBeInTheDocument()
  })

  it('cancel deletes nothing', async () => {
    const page = await renderNotifications([settingFixture()])
    await userEvent.click(page.getByRole('button', { name: 'Delete order confirmation email setting' }))
    await expect.element(page.getByRole('alertdialog')).toBeInTheDocument()

    await userEvent.click(page.getByRole('button', { name: 'Cancel' }))
    await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument()

    expect(mockedApi.deleteSetting).not.toHaveBeenCalled()
  })

  it('confirm calls the delete mutation with the setting id', async () => {
    const page = await renderNotifications([settingFixture()])
    await userEvent.click(page.getByRole('button', { name: 'Delete order confirmation email setting' }))
    await expect.element(page.getByRole('alertdialog')).toBeInTheDocument()

    mockedApi.deleteSetting.mockResolvedValue({ data: { id: 'set-1' } })
    await userEvent.click(page.getByRole('button', { name: 'Delete' }))

    await vi.waitFor(() => {
      expect(mockedApi.deleteSetting).toHaveBeenCalledTimes(1)
    })
    // TanStack passes a mutation context as the 2nd argument; the first
    // must be the setting id.
    expect(mockedApi.deleteSetting.mock.calls[0][0]).toBe('set-1')
  })

  it('delete failure toasts instead of failing silently', async () => {
    const page = await renderNotifications([settingFixture()])
    await userEvent.click(page.getByRole('button', { name: 'Delete order confirmation email setting' }))
    await expect.element(page.getByRole('alertdialog')).toBeInTheDocument()

    mockedApi.deleteSetting.mockRejectedValue({
      response: { data: { message: 'Cannot delete the last setting' } },
    })
    await userEvent.click(page.getByRole('button', { name: 'Delete' }))

    await vi.waitFor(() => {
      expect(mockedApi.deleteSetting).toHaveBeenCalledTimes(1)
    })
    await vi.waitFor(() => {
      expect(toastMocks.error).toHaveBeenCalledWith('Cannot delete the last setting')
    })
  })
})
