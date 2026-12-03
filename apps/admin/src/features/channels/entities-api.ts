import { apiClient } from '@/lib/api-client'

export interface ChannelEntity {
  id: string; channel: 'MESSAGING' | 'PHONE_CALL'; platform?: string | null
  name: string; username?: string | null; link?: string | null; phone?: string | null
  address?: string | null; note?: string | null; logoUrl?: string | null; icon?: string | null
  isActive: boolean; createdAt: string; updatedAt: string
}
export type PosRole = 'POS_ADMIN' | 'POS_MANAGER' | 'POS_CASHIER' | 'POS_SALESMAN'
export const POS_ROLE_LABELS: Record<PosRole, string> = {
  POS_ADMIN: 'POS Admin', POS_MANAGER: 'POS Manager', POS_CASHIER: 'POS Cashier', POS_SALESMAN: 'POS Salesman',
}
export interface StaffUser { id: string; firstName: string; lastName: string; email: string; role: string }
export interface ShowroomStaff { id: string; userId: string; roles: PosRole[]; user: StaffUser }
export interface PosTerminal {
  id: string; showroomId: string; name: string; device?: string | null; printer?: string | null
  cashDrawer?: string | null; barcodeScanner?: string | null; cardMachine?: string | null
  offlineSelling: boolean; shift?: string | null; isActive: boolean
}
export interface Showroom {
  id: string; name: string; slug: string; type: string; address?: string | null; city?: string | null
  phone?: string | null; hours?: string | null; logoUrl?: string | null; isActive: boolean
  posStaff: ShowroomStaff[]; posTerminals: PosTerminal[]
  posSessions: { id: string; cashierId: string; openedAt: string }[]
  ordersToday: number; salesToday: number
}
export interface ChannelsOverviewData {
  website: { total: number; connected: number; problems: number }
  pos: { showrooms: number }; messaging: { entities: number }; phone: { entities: number }
  ordersToday: { channel: string | null; orders: number; sales: number }[]
}
export interface ShowroomReport {
  orders: number; sales: number; avgOrder: number
  rows: { id: string; displayId: string; total: number; createdAt: string; staffId: string | null }[]
  byStaff: { staffId: string; orders: number; sales: number }[]
}

export const channelEntitiesApi = {
  overview: () => apiClient.get<ChannelsOverviewData>('/sales-channel/overview').then(r => r.data),
  entities: (channel: string) => apiClient.get<ChannelEntity[]>('/sales-channel/entities', { params: { channel } }).then(r => r.data),
  createEntity: (p: Partial<ChannelEntity>) => apiClient.post<ChannelEntity>('/sales-channel/entities', p).then(r => r.data),
  updateEntity: (id: string, p: Partial<ChannelEntity>) => apiClient.patch<ChannelEntity>(`/sales-channel/entities/${id}`, p).then(r => r.data),
  deleteEntity: (id: string) => apiClient.delete(`/sales-channel/entities/${id}`).then(r => r.data),
  showrooms: () => apiClient.get<Showroom[]>('/sales-channel/pos/showrooms').then(r => r.data),
  warehouses: () => apiClient.get<{ id: string; name: string; type: string; city?: string | null }[]>('/sales-channel/pos/warehouses').then(r => r.data),
  createShowroom: (p: Record<string, unknown>) => apiClient.post<Showroom>('/sales-channel/pos/showrooms', p).then(r => r.data),
  updateShowroom: (id: string, p: Record<string, unknown>) => apiClient.patch<Showroom>(`/sales-channel/pos/showrooms/${id}`, p).then(r => r.data),
  staffCandidates: () => apiClient.get<StaffUser[]>('/sales-channel/pos/staff-candidates').then(r => r.data),
  assignStaff: (id: string, userId: string, roles: PosRole[]) => apiClient.put(`/sales-channel/pos/showrooms/${id}/staff`, { userId, roles }).then(r => r.data),
  removeStaff: (id: string, userId: string) => apiClient.delete(`/sales-channel/pos/showrooms/${id}/staff/${userId}`).then(r => r.data),
  createTerminal: (id: string, p: Partial<PosTerminal>) => apiClient.post<PosTerminal>(`/sales-channel/pos/showrooms/${id}/terminals`, p).then(r => r.data),
  updateTerminal: (id: string, tid: string, p: Partial<PosTerminal>) => apiClient.patch<PosTerminal>(`/sales-channel/pos/showrooms/${id}/terminals/${tid}`, p).then(r => r.data),
  deleteTerminal: (id: string, tid: string) => apiClient.delete(`/sales-channel/pos/showrooms/${id}/terminals/${tid}`).then(r => r.data),
  report: (id: string, params: Record<string, string>) => apiClient.get<ShowroomReport>(`/sales-channel/pos/showrooms/${id}/report`, { params }).then(r => r.data),
}
