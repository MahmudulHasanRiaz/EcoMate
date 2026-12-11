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
  lastSeenAt?: string | null; offlineQueueCount: number
}
export interface Showroom {
  id: string; name: string; slug: string; type: string; address?: string | null; city?: string | null
  phone?: string | null; hours?: string | null; logoUrl?: string | null; isActive: boolean
  posStaff: ShowroomStaff[]; posTerminals: PosTerminal[]
  posSessions: { id: string; cashierId: string; openedAt: string; terminalId?: string | null }[]
  ordersToday: number; salesToday: number
}
export interface ChannelsOverviewData {
  website: { total: number; connected: number; problems: number; openIssues?: number }
  landing?: { total: number; published: number; draft: number }
  pos: { showrooms: number; openNow?: number; terminalsOnline: number; terminalsTotal: number; offlineQueue: number }
  messaging: { entities: number; active?: number; paused?: number }; phone: { entities: number; active?: number; paused?: number }
  attention: { kind: string; id: string; title: string; detail: string; href: string }[]
  ordersToday: { channel: string | null; orders: number; sales: number }[]
}
export interface ShowroomReport {
  orders: number; sales: number; avgOrder: number; refunds: number; refundCount: number
  rows: { id: string; displayId: string; total: number; createdAt: string; staffId: string | null; paymentMethods: string[] }[]
  byStaff: { staffId: string; orders: number; sales: number }[]
  byDay: { date: string; orders: number; sales: number }[]
}

export interface DayCloseZ {
  date: string; orders: number; sales: number; refunds: number; refundCount: number
  byPayment: { method: string; amount: number }[]; openingBalance: number; expectedCash: number
  openSessions: number
  sessions: { id: string; cashierId: string; terminalId?: string | null; status: string
    openingBalance: number; closingBalance: number | null; expectedBalance: number | null
    openedAt: string; closedAt: string | null }[]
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
  deleteShowroom: (id: string) => apiClient.delete(`/sales-channel/pos/showrooms/${id}`).then(r => r.data),
  staffCandidates: () => apiClient.get<StaffUser[]>('/sales-channel/pos/staff-candidates').then(r => r.data),
  assignStaff: (id: string, userId: string, roles: PosRole[]) => apiClient.put(`/sales-channel/pos/showrooms/${id}/staff`, { userId, roles }).then(r => r.data),
  removeStaff: (id: string, userId: string) => apiClient.delete(`/sales-channel/pos/showrooms/${id}/staff/${userId}`).then(r => r.data),
  createTerminal: (id: string, p: Partial<PosTerminal>) => apiClient.post<PosTerminal>(`/sales-channel/pos/showrooms/${id}/terminals`, p).then(r => r.data),
  updateTerminal: (id: string, tid: string, p: Partial<PosTerminal>) => apiClient.patch<PosTerminal>(`/sales-channel/pos/showrooms/${id}/terminals/${tid}`, p).then(r => r.data),
  deleteTerminal: (id: string, tid: string) => apiClient.delete(`/sales-channel/pos/showrooms/${id}/terminals/${tid}`).then(r => r.data),
  report: (id: string, params: Record<string, string>) => apiClient.get<ShowroomReport>(`/sales-channel/pos/showrooms/${id}/report`, { params }).then(r => r.data),
  dayCloseReport: (id: string, date?: string) => apiClient.get<DayCloseZ>(`/sales-channel/pos/showrooms/${id}/day-close`, { params: date ? { date } : {} }).then(r => r.data),
  dayClose: (id: string, p: { date?: string; closingBalance?: number }) =>
    apiClient.post<{ closedSessions: number; z: DayCloseZ }>(`/sales-channel/pos/showrooms/${id}/day-close`, p).then(r => r.data),
}
