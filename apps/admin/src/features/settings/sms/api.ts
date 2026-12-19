import { apiClient } from '@/lib/api-client'
import {
  DEFAULT_VARIABLES,
  normalizeBalance,
  normalizeLogs,
  normalizeSettings,
  normalizeStatusSettings,
  statusSettingsPayload,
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
  // Per-status settings are the primary contract; fall back to the
  // legacy two-template shape if an older backend is still serving.
  settings: async (): Promise<SmsSettings> => {
    try {
      const r = await apiClient.get('/order-sms/settings/statuses')
      const statuses = normalizeStatusSettings(r.data)
      const legacy = normalizeSettings([])
      return { ...legacy, statuses, variables: DEFAULT_VARIABLES }
    } catch (err) {
      // Only an older backend without the per-status route (404) may
      // fall back to the legacy shape. Auth/server/network failures
      // must surface, not silently load stale-shaped settings that a
      // later save would write back over the real config.
      const status = (err as { response?: { status?: number } })?.response?.status
      if (status !== 404) throw err
      const r = await apiClient.get('/order-sms/settings')
      return normalizeSettings(r.data)
    }
  },

  // One PUT with the full per-status list.
  saveSettings: async (settings: SmsSettings) => {
    const r = await apiClient.put(
      '/order-sms/settings/statuses',
      statusSettingsPayload(settings.statuses),
    )
    return {
      ...settings,
      statuses: normalizeStatusSettings(r.data),
    }
  },

  balance: () =>
    apiClient.get('/order-sms/balance').then((r) => normalizeBalance(r.data)),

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
