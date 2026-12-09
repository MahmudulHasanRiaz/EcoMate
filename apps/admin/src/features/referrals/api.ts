import { apiClient } from '@/lib/api-client'

export interface ReferralSettings {
  enabled: boolean
  rewardAmountPoisha: number
  friendRewardAmountPoisha: number
  minOrderPoisha: number
  rewardTrigger: 'delivered' | 'placed'
}

export const referralsApi = {
  list: (params?: { page?: number; perPage?: number }) =>
    apiClient.get('/referrals', { params }),
  get: (id: string) => apiClient.get(`/referrals/${id}`),
  getMy: () => apiClient.get('/referrals/my'),
  claim: (dto: { code: string; phone: string; name?: string }) =>
    apiClient.post('/referrals/claim', dto),
  getLeads: (id: string, params?: { page?: number; perPage?: number }) =>
    apiClient.get(`/referrals/${id}/leads`, { params }),
  getSettings: () => apiClient.get<ReferralSettings>('/referrals/settings'),
  updateSettings: (dto: Partial<ReferralSettings>) =>
    apiClient.patch<ReferralSettings>('/referrals/settings', dto),
  setActive: (id: string, isActive: boolean) =>
    apiClient.patch(`/referrals/${id}/active`, { isActive }),
  convertLead: (leadId: string) =>
    apiClient.post(`/referrals/leads/${leadId}/convert`),
}
