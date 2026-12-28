import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { CourierAccountsManager } from './courier-accounts-manager'
import { apiClient } from '@/lib/api-client'
import { toast } from 'sonner'

vi.mock('@/lib/api-client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}))

const getMock = vi.mocked(apiClient.get)
const postMock = vi.mocked(apiClient.post)
const putMock = vi.mocked(apiClient.put)
const deleteMock = vi.mocked(apiClient.delete)

// Backend shapes: accounts carry label + mode 'production'; assignments
// come from GET /couriers/channel-assignments and are merged by the api file.
const pathaoAccounts = [
  {
    id: 'acc-1', courier: 'pathao', label: 'Main Account', isDefault: true,
    enabled: true, mode: 'production', fieldsPresent: ['clientId', 'storeId'],
    hasStoreShopId: true,
  },
  {
    id: 'acc-2', courier: 'pathao', label: 'Outlet Account', isDefault: false,
    enabled: true, mode: 'sandbox', fieldsPresent: [], hasStoreShopId: false,
  },
]

const pathaoAssignments = [
  { id: 'as-1', courier: 'pathao', accountId: 'acc-1', channelKind: 'website', channelRefId: 'site-1', channelName: 'Main Website', separateStoreShopId: null },
  { id: 'as-2', courier: 'pathao', accountId: 'acc-1', channelKind: 'messaging', channelRefId: 'page-1', channelName: 'FB Page', separateStoreShopId: '777' },
  { id: 'as-3', courier: 'pathao', accountId: 'acc-2', channelKind: 'showroom', channelRefId: 'sr-1', channelName: 'Mirpur Showroom', separateStoreShopId: null },
]

function mockGets(accounts: unknown[], assignments: unknown[] = pathaoAssignments) {
  getMock.mockImplementation(async (url: string) => {
    if (url === '/couriers/accounts') return { data: accounts } as never
    if (url === '/couriers/channel-assignments') return { data: assignments } as never
    if (url === '/couriers/channel-options') {
      return {
        data: [
          { id: 'site-2', kind: 'website', name: 'Second Website', assignedAccountId: null, assignedAccountName: null, assignmentId: null },
          { id: 'cc-1', kind: 'call_center', name: 'Hotline', assignedAccountId: 'acc-2', assignedAccountName: 'Outlet Account', assignmentId: 'as-4' },
        ],
      } as never
    }
    throw new Error(`unexpected GET ${url}`)
  })
}

function renderManager(courier = 'pathao', courierName = 'Pathao') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <CourierAccountsManager courier={courier} courierName={courierName} />
    </QueryClientProvider>,
  )
}

describe('CourierAccountsManager', () => {
  beforeEach(() => vi.clearAllMocks())

  it('lists accounts compactly: default badge, mode, grouped channels with separate/default Store ID', async () => {
    mockGets(pathaoAccounts)
    const screen = await renderManager()
    await expect.element(screen.getByText('Main Account')).toBeInTheDocument()
    await expect.element(screen.getByText('Default', { exact: true })).toBeInTheDocument()
    await expect.element(screen.getByText('Live')).toBeInTheDocument()
    await expect.element(screen.getByText('EcoMate Websites')).toBeInTheDocument()
    await expect.element(screen.getByText('Messaging / Pages')).toBeInTheDocument()
    await expect.element(screen.getByText('Showrooms')).toBeInTheDocument()
    await expect.element(screen.getByText('· Store ID 777')).toBeInTheDocument()
    await expect.element(screen.getByText('· Default').first()).toBeInTheDocument()
  })

  it('blocks deleting and disabling the default account with a clear message', async () => {
    mockGets(pathaoAccounts)
    const screen = await renderManager()
    await expect.element(screen.getByText('Main Account')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Delete Main Account' }))
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("can't be deleted")))
    expect(deleteMock).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('switch', { name: 'Main Account enabled' }))
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("can't be disabled")))
    expect(putMock).not.toHaveBeenCalled()
  })

  it('assign flow asks separate Store ID; Yes sends it, grouped picker shows current owner', async () => {
    mockGets(pathaoAccounts)
    postMock.mockResolvedValue({ data: {} } as never)
    const screen = await renderManager()
    await expect.element(screen.getByText('Main Account')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Assign channel to Main Account' }))
    await expect.element(screen.getByText('Second Website')).toBeInTheDocument()
    expect(getMock).toHaveBeenCalledWith('/couriers/channel-options', {
      params: { courier: 'pathao' },
    })
    await expect.element(screen.getByText('Call centers')).toBeInTheDocument()
    await expect.element(screen.getByText(/Outlet Account \(will move\)/)).toBeInTheDocument()

    await userEvent.click(screen.getByText('Second Website'))
    await expect.element(screen.getByText('Send with a separate Store ID?')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Yes, separate Store ID' }))
    await userEvent.fill(screen.getByLabelText('Separate Store ID'), '555')
    await userEvent.click(screen.getByRole('button', { name: 'Assign', exact: true }))

    await vi.waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/couriers/channel-assignments', {
        courier: 'pathao', accountId: 'acc-1', channelKind: 'website',
        channelRefId: 'site-2', channelName: 'Second Website',
        separateStoreShopId: '555', replace: true,
      }))
  })

  it('steadfast assign never asks for a Store/Shop ID', async () => {
    mockGets(
      [{
        id: 'sf-1', courier: 'steadfast', label: 'SF Main', isDefault: true,
        enabled: true, mode: 'production', fieldsPresent: ['apiKey'],
        hasStoreShopId: false,
      }],
      [
        { id: 'as-9', courier: 'steadfast', accountId: 'sf-1', channelKind: 'website', channelRefId: 'site-1', channelName: 'Main Website', separateStoreShopId: null },
      ],
    )
    postMock.mockResolvedValue({ data: {} } as never)
    const screen = await renderManager('steadfast', 'Steadfast')
    await expect.element(screen.getByText('SF Main')).toBeInTheDocument()
    // No Default/ID suffix on steadfast channel chips.
    expect(screen.getByText('· Default').elements()).toHaveLength(0)

    await userEvent.click(screen.getByRole('button', { name: 'Assign channel to SF Main' }))
    await userEvent.click(await screen.getByText('Second Website'))
    expect(screen.getByText(/separate .* ID\?/).elements()).toHaveLength(0)
    await userEvent.click(screen.getByRole('button', { name: 'Assign', exact: true }))
    await vi.waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/couriers/channel-assignments', {
        courier: 'steadfast', accountId: 'sf-1', channelKind: 'website',
        channelRefId: 'site-2', channelName: 'Second Website',
        separateStoreShopId: null, replace: true,
      }))
  })

  it('disables Add at the console per-courier limit and shows usage', async () => {
    getMock.mockImplementation(async (url: string) => {
      if (url === '/couriers/accounts') return { data: pathaoAccounts } as never
      if (url === '/couriers/channel-assignments') return { data: [] } as never
      if (url === '/entitlements/me') {
        return { data: { limits: { courier_accounts_per_courier: 2 } } } as never
      }
      throw new Error(`unexpected GET ${url}`)
    })
    const screen = await renderManager()
    await expect.element(screen.getByText('Main Account')).toBeInTheDocument()
    await expect.element(screen.getByText('2/2')).toBeInTheDocument()
    await expect
      .element(screen.getByRole('button', { name: /Add Account/ }))
      .toBeDisabled()
  })
})
