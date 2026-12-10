import { apiClient } from '@/lib/api-client'
import {
  normalizeBalance,
  normalizeLogs,
  normalizeSettings,
  settingsPayloads,
  type SmsSettings,
} from './lib'

export interface SmsLogParams {
  page: number
  perPage: number
  status?: string
  eventType?: string
  search?: string
}

export const smsApi = {
  settings: () =>
    apiClient
      .get('/order-sms/settings')
      .then((r) => normalizeSettings(r.data)),

  // Backend stores one setting per event type, so saving is two PUTs
  // (order_confirmed, then order_status). If the second fails the first
  // is already saved — the page refetches on error so the draft never
  // silently diverges from the server.
  saveSettings: async (settings: SmsSettings) => {
    const [confirmed, status] = settingsPayloads(settings)
    const first = await apiClient.put('/order-sms/settings', confirmed)
    const second = await apiClient.put('/order-sms/settings', status)
    return normalizeSettings([first.data, second.data])
  },

  balance: () =>
    apiClient
      .get('/order-sms/balance')
      .then((r) => normalizeBalance(r.data)),

  logs: (params: SmsLogParams) =>
    apiClient
      .get('/order-sms/logs', {
        params: {
          page: params.page,
          perPage: params.perPage,
          ...(params.status ? { status: params.status } : {}),
          ...(params.eventType ? { eventType: params.eventType } : {}),
          ...(params.search ? { search: params.search } : {}),
        },
      })
      .then((r) => normalizeLogs(r.data, params.page, params.perPage)),
}
