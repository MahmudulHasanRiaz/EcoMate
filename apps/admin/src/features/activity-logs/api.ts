import { apiClient } from '@/lib/api-client'

export interface ActivityLogItem {
  id: string
  actorUserId: string | null
  actorName: string
  actorEmail: string | null
  actorRole: string | null
  action: string
  category: string
  entityType: string | null
  entityId: string | null
  entityLabel: string | null
  summary: string
  method: string | null
  path: string | null
  statusCode: number | null
  ipAddress: string | null
  metadata: Record<string, unknown> | null
  createdAt: string
}

export interface ActivityLogPage {
  items: ActivityLogItem[]
  total: number
  page: number
  perPage: number
  totalPages: number
}

export interface ActivityActor {
  userId: string
  name: string
  email: string | null
  count: number
}

export interface ActivityCategory {
  category: string
  count: number
}

export const activityLogsApi = {
  list: (params: Record<string, string | number | undefined>) =>
    apiClient
      .get<ActivityLogPage>('/activity-logs', { params })
      .then((r: { data: ActivityLogPage }) => r.data),
  actors: () =>
    apiClient
      .get<ActivityActor[]>('/activity-logs/actors')
      .then((r: { data: ActivityActor[] }) => r.data),
  categories: () =>
    apiClient
      .get<ActivityCategory[]>('/activity-logs/categories')
      .then((r: { data: ActivityCategory[] }) => r.data),
}
