import { describe, it, expect, vi, beforeEach } from 'vitest'
import { apiClient } from '@/lib/api-client'
import {
  MULTIPLE_COURIER_ACCOUNTS_FEATURE,
  buildAccountPayload,
  courierAccountsApi,
  groupByKind,
  normalizeChannelKind,
  storeShopIdLabel,
  usesStoreShopId,
  validateAccountForm,
  type AccountFormValues,
} from './courier-accounts-api'

vi.mock('@/lib/api-client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

const getMock = vi.mocked(apiClient.get)
const postMock = vi.mocked(apiClient.post)
const putMock = vi.mocked(apiClient.put)
const deleteMock = vi.mocked(apiClient.delete)

const form = (over: Partial<AccountFormValues> = {}): AccountFormValues => ({
  name: 'Dhaka Shop',
  enabled: true,
  mode: 'live',
  credentials: {},
  webhookSecret: '',
  ...over,
})

describe('courier accounts api helpers', () => {
  it('normalises channel kinds incl. legacy spellings', () => {
    expect(normalizeChannelKind('website')).toBe('website')
    expect(normalizeChannelKind('POS')).toBe('showroom')
    expect(normalizeChannelKind('MESSAGING')).toBe('messaging')
    expect(normalizeChannelKind('PHONE_CALL')).toBe('call_center')
    expect(normalizeChannelKind('landing')).toBe('landing')
    expect(normalizeChannelKind('WOOCOMMERCE')).toBe('woocommerce')
    expect(normalizeChannelKind('shopify')).toBe('shopify')
    expect(normalizeChannelKind('custom')).toBe('custom')
    expect(normalizeChannelKind(undefined)).toBe('website')
  })

  it('groups in display order and drops empty groups', () => {
    const groups = groupByKind(
      [
        { kind: 'call_center' as const, name: 'Hotline' },
        { kind: 'website' as const, name: 'Main site' },
        { kind: 'website' as const, name: 'Landing' },
      ],
      (i) => i.kind,
    )
    expect(groups.map((g) => g.label)).toEqual(['EcoMate Websites', 'Call centers'])
    expect(groups[0].items).toHaveLength(2)
  })

  it('steadfast never asks for a Store/Shop ID; redx says Shop, others Store', () => {
    expect(usesStoreShopId('steadfast')).toBe(false)
    expect(usesStoreShopId('pathao')).toBe(true)
    expect(storeShopIdLabel('redx')).toBe('Shop ID')
    expect(storeShopIdLabel('carrybee')).toBe('Store ID')
  })

  it('feature key is the canonical catalogue key', () => {
    expect(MULTIPLE_COURIER_ACCOUNTS_FEATURE).toBe('multiple_courier_accounts')
  })

  it('create payload speaks backend vocabulary: label, production mode, typed credentials only', () => {
    const payload = buildAccountPayload(
      'pathao',
      form({
        credentials: { clientId: ' cid ', clientSecret: 'sec', storeId: '  ' },
        webhookSecret: ' whsec ',
      }),
      false,
    )
    expect(payload).toEqual({
      label: 'Dhaka Shop',
      enabled: true,
      mode: 'production',
      // Webhook secret rides inside credentials; courier is in the path.
      credentials: { clientId: 'cid', clientSecret: 'sec', webhookSecret: 'whsec' },
    })
  })

  it('edit payload omits blank credentials and webhook secret (blank = keep)', () => {
    const payload = buildAccountPayload(
      'steadfast',
      form({ mode: 'sandbox', credentials: { apiKey: '' } }),
      true,
    )
    expect(payload).toEqual({
      label: 'Dhaka Shop',
      enabled: true,
      mode: 'sandbox',
      credentials: {},
    })
  })

  it('validates name and required credentials on create only', () => {
    expect(validateAccountForm('pathao', form({ name: ' ' }), false)).toMatch(/name/)
    expect(validateAccountForm('pathao', form(), false)).toMatch(/Client ID/)
    expect(
      validateAccountForm(
        'pathao',
        form({ credentials: { clientId: 'a', clientSecret: 'b', username: 'c', password: 'd' } }),
        false,
      ),
    ).toBeNull()
    // Edit: blank credentials keep stored values, so no required check.
    expect(validateAccountForm('pathao', form(), true)).toBeNull()
  })
})

describe('courier accounts api contract (backend /couriers routes)', () => {
  beforeEach(() => vi.clearAllMocks())

  it('list merges separately fetched assignments into accounts (label/mode mapped)', async () => {
    getMock.mockImplementation(async (url: string) => {
      if (url === '/couriers/accounts') {
        return {
          data: [
            {
              id: 'acc-1', courier: 'pathao', label: 'Main Account', isDefault: true,
              enabled: true, mode: 'production', fieldsPresent: ['clientId'], hasStoreShopId: true,
            },
            {
              id: 'acc-2', courier: 'pathao', label: 'Outlet', isDefault: false,
              enabled: false, mode: 'sandbox', fieldsPresent: [], hasStoreShopId: false,
            },
          ],
        } as never
      }
      if (url === '/couriers/channel-assignments') {
        return {
          data: [
            {
              id: 'as-1', courier: 'pathao', accountId: 'acc-1', channelKind: 'messaging',
              channelRefId: 'page-1', channelName: 'FB Page', separateStoreShopId: '777',
            },
            {
              id: 'as-2', courier: 'pathao', accountId: 'acc-1', channelKind: 'website',
              channelRefId: 'native', channelName: 'Native Website', separateStoreShopId: null,
            },
          ],
        } as never
      }
      throw new Error(`unexpected GET ${url}`)
    })

    const accounts = await courierAccountsApi.list('pathao')
    expect(getMock).toHaveBeenCalledWith('/couriers/accounts', { params: { courier: 'pathao' } })
    expect(getMock).toHaveBeenCalledWith('/couriers/channel-assignments', {
      params: { courier: 'pathao' },
    })
    expect(accounts[0]).toMatchObject({ name: 'Main Account', mode: 'live', isDefault: true })
    expect(accounts[0].assignments).toEqual([
      { id: 'as-1', channelKind: 'messaging', channelId: 'page-1', channelName: 'FB Page', storeShopId: '777' },
      { id: 'as-2', channelKind: 'website', channelId: 'native', channelName: 'Native Website', storeShopId: null },
    ])
    expect(accounts[1]).toMatchObject({ name: 'Outlet', mode: 'sandbox', enabled: false, assignments: [] })
  })

  it('create/update/setEnabled/makeDefault/remove hit the backend routes', async () => {
    postMock.mockResolvedValue({ data: {} } as never)
    putMock.mockResolvedValue({ data: {} } as never)
    deleteMock.mockResolvedValue({ data: {} } as never)

    await courierAccountsApi.create('pathao', form({ credentials: { clientId: 'cid' } }))
    expect(postMock).toHaveBeenCalledWith('/couriers/accounts/pathao', {
      label: 'Dhaka Shop', enabled: true, mode: 'production', credentials: { clientId: 'cid' },
    })

    await courierAccountsApi.update('acc-1', 'pathao', form())
    expect(putMock).toHaveBeenCalledWith('/couriers/accounts/acc-1', {
      label: 'Dhaka Shop', enabled: true, mode: 'production', credentials: {},
    })

    await courierAccountsApi.setEnabled('acc-1', false)
    expect(putMock).toHaveBeenCalledWith('/couriers/accounts/acc-1', { enabled: false })

    await courierAccountsApi.makeDefault('acc-2')
    expect(postMock).toHaveBeenCalledWith('/couriers/accounts/acc-2/make-default', {})

    await courierAccountsApi.remove('acc-2')
    expect(deleteMock).toHaveBeenCalledWith('/couriers/accounts/acc-2')
  })

  it('assign posts channel-assignments with replace (move semantics); unassign deletes by id', async () => {
    postMock.mockResolvedValue({ data: {} } as never)
    deleteMock.mockResolvedValue({ data: {} } as never)

    await courierAccountsApi.assign(
      'pathao',
      'acc-1',
      { id: 'site-2', kind: 'website', name: 'Second Website', assignedAccountId: 'acc-2', assignedAccountName: 'Outlet' },
      '555',
    )
    expect(postMock).toHaveBeenCalledWith('/couriers/channel-assignments', {
      courier: 'pathao',
      accountId: 'acc-1',
      channelKind: 'website',
      channelRefId: 'site-2',
      channelName: 'Second Website',
      separateStoreShopId: '555',
      replace: true,
    })

    await courierAccountsApi.unassign('as-1')
    expect(deleteMock).toHaveBeenCalledWith('/couriers/channel-assignments/as-1')
  })

  it('channelOptions passes the courier so assignment state is per-courier', async () => {
    getMock.mockResolvedValue({
      data: [
        { id: 'native', kind: 'website', name: 'Native Website', assignedAccountId: 'acc-1', assignedAccountName: 'Main Account', assignmentId: 'as-2' },
        { id: 'cc-1', kind: 'call_center', name: 'Hotline', assignedAccountId: null, assignedAccountName: null, assignmentId: null },
      ],
    } as never)

    const options = await courierAccountsApi.channelOptions('steadfast')
    expect(getMock).toHaveBeenCalledWith('/couriers/channel-options', {
      params: { courier: 'steadfast' },
    })
    expect(options[0]).toMatchObject({ assignedAccountId: 'acc-1', assignedAccountName: 'Main Account' })
    expect(options[1].assignedAccountId).toBeNull()
  })
})
