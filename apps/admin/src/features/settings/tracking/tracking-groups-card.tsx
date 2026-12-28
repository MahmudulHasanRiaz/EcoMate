import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Pencil, Plus, Radio, Save, Trash2, Undo2 } from 'lucide-react'
import { apiClient } from '@/lib/api-client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { SecretInput } from '../components/secret-input'
import { InfoTip } from './tracking-ui'

/**
 * Centralized tracking groups (Boss 2026-12-28): multiple groups per
 * platform, default groups apply to every connected store/website,
 * per-target assignment overrides. Server is authoritative for
 * limits (console per-platform cap), secret masking/merge and
 * entitlement gating — unentitled platforms never render here.
 * Text-less: labels + ⓘ only.
 */

export type TrackingPlatform = 'meta' | 'tiktok' | 'ga4' | 'clarity'

export interface TrackingGroup {
  id: string
  name: string
  enabled: boolean
  isDefault: boolean
  browserEnabled: boolean
  removedAt?: string | null
  // meta
  pixelId?: string
  testEventCode?: string
  // tiktok
  pixelCode?: string
  testCode?: string
  // shared server secret (masked on read)
  accessToken?: string
  hasAccessToken?: boolean
  testMode?: boolean
  // ga4
  measurementId?: string
  apiSecret?: string
  hasApiSecret?: boolean
  serverEventsEnabled?: boolean
  // clarity
  projectId?: string
}

export interface TrackingAssignment {
  targetKind: string
  targetId: string
  platform: string
  groupIds: string[]
}

export interface TrackingGroupsResponse {
  groups: Partial<Record<TrackingPlatform, TrackingGroup[]>>
  limits: Partial<Record<TrackingPlatform, number | null>>
  usage: Partial<Record<TrackingPlatform, number>>
  assignments: TrackingAssignment[]
  targets: {
    websites: { id: string; name?: string; slug?: string; host?: string }[]
    landingPages: { id: string; name?: string; slug?: string }[]
    stores: { id: string; name?: string; kind?: string; status?: string }[]
  }
  dispatchedByGroup: { platform: string; groupId: string; sent: number }[]
}

export const trackingGroupsApi = {
  get: () =>
    apiClient
      .get<TrackingGroupsResponse>('/tracking/admin/groups')
      .then((r) => r.data),
  put: (body: {
    groups?: Partial<Record<TrackingPlatform, TrackingGroup[]>>
    assignments?: (TrackingAssignment | {
      targetKind: string
      targetId: string
      platform: string
      groupIds: null
    })[]
  }) => apiClient.put('/tracking/admin/groups', body),
}

export function useTrackingGroups() {
  return useQuery({
    queryKey: ['tracking-groups'],
    queryFn: trackingGroupsApi.get,
  })
}

const PLATFORM_FIELDS: Record<
  TrackingPlatform,
  {
    title: string
    browserIdKey: 'pixelId' | 'pixelCode' | 'measurementId' | 'projectId'
    browserIdLabel: string
    browserIdPlaceholder: string
    secretLabel?: string
    testCodeKey?: 'testEventCode' | 'testCode'
  }
> = {
  meta: {
    title: 'Meta Groups',
    browserIdKey: 'pixelId',
    browserIdLabel: 'Pixel ID',
    browserIdPlaceholder: '123456789012345',
    secretLabel: 'Access Token',
    testCodeKey: 'testEventCode',
  },
  tiktok: {
    title: 'TikTok Groups',
    browserIdKey: 'pixelCode',
    browserIdLabel: 'Pixel Code',
    browserIdPlaceholder: 'CABC12345',
    secretLabel: 'Access Token',
    testCodeKey: 'testCode',
  },
  ga4: {
    title: 'GA4 Groups',
    browserIdKey: 'measurementId',
    browserIdLabel: 'Measurement ID',
    browserIdPlaceholder: 'G-XXXXXXXXXX',
    secretLabel: 'API Secret',
  },
  clarity: {
    title: 'Clarity Groups',
    browserIdKey: 'projectId',
    browserIdLabel: 'Project ID',
    browserIdPlaceholder: 'abc123xyz9',
  },
}

const GROUP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

function newGroupId(platform: TrackingPlatform, existing: TrackingGroup[]): string {
  const taken = new Set(existing.map((g) => g.id))
  for (let i = 0; i < 500; i++) {
    const candidate = `${platform}-${Math.random().toString(36).slice(2, 8)}`
    if (!taken.has(candidate) && GROUP_ID_RE.test(candidate)) return candidate
  }
  return `${platform}-${Date.now().toString(36)}`
}

/** Live groups count toward the console limit; removed ids stay reserved. */
export function liveCount(groups: TrackingGroup[]): number {
  return groups.filter((g) => !g.removedAt).length
}

export function atLimit(groups: TrackingGroup[], limit: number | null | undefined): boolean {
  return limit != null && liveCount(groups) >= limit
}

export function TrackingGroupsCard({ platform }: { platform: TrackingPlatform }) {
  const queryClient = useQueryClient()
  const { data } = useTrackingGroups()
  const fields = PLATFORM_FIELDS[platform]
  const serverGroups = useMemo(
    () => data?.groups?.[platform] ?? [],
    [data, platform],
  )
  const limit = data?.limits?.[platform] ?? null
  const dispatched = useMemo(() => {
    const map = new Map<string, number>()
    for (const row of data?.dispatchedByGroup ?? []) {
      if (row.platform === platform) map.set(row.groupId, row.sent)
    }
    return map
  }, [data, platform])

  const [drafts, setDrafts] = useState<TrackingGroup[] | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const groups = drafts ?? serverGroups
  const dirty = drafts !== null && JSON.stringify(drafts) !== JSON.stringify(serverGroups)
  const full = atLimit(groups, limit)

  const save = useMutation({
    mutationFn: () => trackingGroupsApi.put({ groups: { [platform]: groups } }),
    onSuccess: () => {
      setDrafts(null)
      queryClient.invalidateQueries({ queryKey: ['tracking-groups'] })
      queryClient.invalidateQueries({ queryKey: ['system-settings'] })
      toast.success('Tracking groups saved')
    },
    onError: (e: any) =>
      toast.error(e?.response?.data?.message || 'Failed to save tracking groups'),
  })

  // Loading or unentitled platform (server omits it): hide entirely.
  if (!data || !(platform in (data.groups ?? {}))) return null

  const update = (index: number, patch: Partial<TrackingGroup>) =>
    setDrafts(groups.map((g, i) => (i === index ? { ...g, ...patch } : g)))

  const addGroup = () => {
    if (full) return
    const id = newGroupId(platform, groups)
    setDrafts([
      ...groups,
      {
        id,
        name: `${fields.title.replace(' Groups', '')} ${liveCount(groups) + 1}`,
        enabled: true,
        isDefault: liveCount(groups) === 0,
        browserEnabled: true,
        removedAt: null,
        testMode: false,
        serverEventsEnabled: false,
      },
    ])
    setExpandedId(id)
  }

  return (
    <Card className='overflow-hidden border-none shadow-md bg-gradient-to-br from-background to-muted/20'>
      <CardHeader className='pb-4'>
        <div className='flex items-center justify-between gap-2'>
          <div className='flex items-center gap-2'>
            <Radio className='h-5 w-5 text-primary' />
            <CardTitle className='text-xl'>{fields.title}</CardTitle>
            <InfoTip
              label={fields.title}
              text='Default groups apply to every connected store and EcoMate Website. Assign specific groups per website, landing page or store below.'
            />
            <Badge variant='secondary'>
              {liveCount(groups)}
              {limit != null ? ` / ${limit}` : ''}
            </Badge>
          </div>
          <div className='flex items-center gap-2'>
            {!full && (
              <Button type='button' variant='outline' size='sm' onClick={addGroup}>
                <Plus className='h-4 w-4 mr-1' /> Add Group
              </Button>
            )}
            {dirty && (
              <Button
                type='button'
                size='sm'
                onClick={() => save.mutate()}
                disabled={save.isPending}
              >
                <Save className='h-4 w-4 mr-1' /> Save
              </Button>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent className='space-y-3'>
        {groups.map((g, index) => {
          const expanded = expandedId === g.id
          const sent = dispatched.get(g.id)
          return (
            <div
              key={g.id}
              className={`rounded-lg border ${g.removedAt ? 'opacity-60 border-dashed' : ''} ${expanded ? 'p-4 space-y-3' : 'px-3 py-2.5'}`}
            >
              <div className='flex items-center gap-2'>
                <div className='min-w-0 flex-1'>
                  <div className='flex min-w-0 flex-wrap items-center gap-2'>
                    <span className='truncate text-sm font-medium'>{g.name || g.id}</span>
                    {g.removedAt ? (
                      <Badge variant='secondary'>Removed</Badge>
                    ) : g.enabled ? (
                      <Badge>Enabled</Badge>
                    ) : (
                      <Badge variant='secondary'>Disabled</Badge>
                    )}
                    {!g.removedAt && g.isDefault && <Badge variant='outline'>Default</Badge>}
                    {!g.removedAt && g.testMode && <Badge variant='outline'>Test</Badge>}
                    {sent != null && (
                      <Badge variant='outline' data-no-translate>
                        {sent.toLocaleString()} sent
                      </Badge>
                    )}
                  </div>
                  <div className='mt-0.5 truncate font-mono text-xs text-muted-foreground' data-no-translate>
                    {g[fields.browserIdKey] || '—'}
                    <span className='ml-2'>· {g.id}</span>
                  </div>
                </div>
                {g.removedAt ? (
                  <Button
                    type='button'
                    variant='ghost'
                    size='sm'
                    onClick={() => update(index, { removedAt: null, enabled: true })}
                    aria-label={`Restore group ${g.name || g.id}`}
                  >
                    <Undo2 className='h-4 w-4 mr-1' /> Restore
                  </Button>
                ) : (
                  <>
                    <Button
                      type='button'
                      variant='ghost'
                      size='sm'
                      onClick={() => setExpandedId(expanded ? null : g.id)}
                      aria-expanded={expanded}
                      aria-label={`${expanded ? 'Close' : 'Edit'} group ${g.name || g.id}`}
                    >
                      <Pencil className='h-4 w-4 mr-1' /> {expanded ? 'Close' : 'Edit'}
                    </Button>
                    <Button
                      type='button'
                      variant='ghost'
                      size='sm'
                      onClick={() =>
                        update(index, {
                          removedAt: new Date().toISOString(),
                          enabled: false,
                          isDefault: false,
                        })
                      }
                      aria-label={`Remove group ${g.name || g.id}`}
                    >
                      <Trash2 className='h-4 w-4' />
                    </Button>
                  </>
                )}
              </div>

              {!g.removedAt && expanded && (
                <>
                  <div className='grid gap-4 sm:grid-cols-2'>
                    <div className='space-y-2'>
                      <Label htmlFor={`${platform}-${g.id}-name`}>Group Name</Label>
                      <Input
                        id={`${platform}-${g.id}-name`}
                        value={g.name}
                        onChange={(e) => update(index, { name: e.target.value })}
                      />
                    </div>
                    <div className='space-y-2'>
                      <Label htmlFor={`${platform}-${g.id}-browser-id`}>{fields.browserIdLabel}</Label>
                      <Input
                        id={`${platform}-${g.id}-browser-id`}
                        value={g[fields.browserIdKey] ?? ''}
                        onChange={(e) =>
                          update(index, { [fields.browserIdKey]: e.target.value.trim() })
                        }
                        placeholder={fields.browserIdPlaceholder}
                      />
                    </div>
                  </div>
                  {(fields.secretLabel || fields.testCodeKey) && (
                    <div className='grid gap-4 sm:grid-cols-2'>
                      {fields.secretLabel &&
                        (platform === 'ga4' ? (
                          <SecretInput
                            id={`${platform}-${g.id}-secret`}
                            label={fields.secretLabel}
                            value={g.apiSecret ?? ''}
                            onChange={(v) => update(index, { apiSecret: v })}
                            saved={Boolean(g.hasApiSecret)}
                          />
                        ) : (
                          <SecretInput
                            id={`${platform}-${g.id}-secret`}
                            label={fields.secretLabel}
                            value={g.accessToken ?? ''}
                            onChange={(v) => update(index, { accessToken: v })}
                            saved={Boolean(g.hasAccessToken)}
                          />
                        ))}
                      {fields.testCodeKey && (
                        <div className='space-y-2'>
                          <Label htmlFor={`${platform}-${g.id}-test-code`}>Test Event Code</Label>
                          <Input
                            id={`${platform}-${g.id}-test-code`}
                            value={g[fields.testCodeKey] ?? ''}
                            onChange={(e) =>
                              update(index, {
                                [fields.testCodeKey!]: e.target.value.trim(),
                              })
                            }
                            placeholder='TEST12345'
                          />
                        </div>
                      )}
                    </div>
                  )}
                  <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
                    {(
                      [
                        ['enabled', 'Enabled'],
                        ['isDefault', 'Default'],
                        ['browserEnabled', 'Browser'],
                        ...(fields.testCodeKey
                          ? [['testMode', 'Test Mode'] as const]
                          : []),
                        ...(platform === 'ga4'
                          ? [['serverEventsEnabled', 'Server Events'] as const]
                          : []),
                      ] as const
                    ).map(([key, label]) => (
                      <div
                        key={key}
                        className='flex items-center justify-between rounded-lg border bg-background/50 px-3 py-2'
                      >
                        <Label className='text-sm'>{label}</Label>
                        <Switch
                          checked={Boolean(g[key])}
                          onCheckedChange={(v) => update(index, { [key]: v })}
                          aria-label={`${label} ${g.name || g.id}`}
                        />
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          )
        })}
      </CardContent>
    </Card>
  )
}

/** Per website / landing / store group assignment (override defaults). */
export function TrackingAssignmentsCard() {
  const queryClient = useQueryClient()
  const { data } = useTrackingGroups()
  const [target, setTarget] = useState<string>('')
  const [draft, setDraft] = useState<Record<string, string[] | null>>({})

  const targets = useMemo(() => {
    if (!data) return []
    const rows: { value: string; kind: string; id: string; label: string }[] = []
    for (const w of data.targets.websites) {
      rows.push({
        value: `website:${w.id}`,
        kind: 'website',
        id: w.id,
        label: w.name || w.host || w.slug || w.id,
      })
    }
    for (const l of data.targets.landingPages) {
      rows.push({
        value: `landing:${l.id}`,
        kind: 'landing',
        id: l.id,
        label: l.name || l.slug || l.id,
      })
    }
    for (const s of data.targets.stores) {
      const kind =
        s.kind === 'WOOCOMMERCE'
          ? 'woocommerce'
          : s.kind === 'SHOPIFY'
            ? 'shopify'
            : 'custom'
      rows.push({
        value: `${kind}:${s.id}`,
        kind,
        id: s.id,
        label: s.name || s.id,
      })
    }
    return rows
  }, [data])

  const selected = targets.find((t) => t.value === target) ?? targets[0]
  const platforms = (Object.keys(data?.groups ?? {}) as TrackingPlatform[]).filter(
    (p) => (data?.groups?.[p]?.length ?? 0) > 0,
  )

  const assignmentFor = (platform: TrackingPlatform): string[] | null => {
    if (!selected || !data) return null
    const key = `${selected.value}:${platform}`
    if (key in draft) return draft[key]
    const row = data.assignments.find(
      (a) =>
        a.targetId === selected.id &&
        a.platform === platform &&
        (a.targetKind === selected.kind || a.targetKind === 'store'),
    )
    return row ? row.groupIds : null
  }

  const save = useMutation({
    mutationFn: () => {
      const rows = Object.entries(draft).map(([key, groupIds]) => {
        const [kind, id, platform] = key.split(':')
        return { targetKind: kind, targetId: id, platform, groupIds }
      })
      return trackingGroupsApi.put({ assignments: rows as any })
    },
    onSuccess: () => {
      setDraft({})
      queryClient.invalidateQueries({ queryKey: ['tracking-groups'] })
      toast.success('Tracking assignment saved')
    },
    onError: (e: any) =>
      toast.error(e?.response?.data?.message || 'Failed to save assignment'),
  })

  if (!data || targets.length === 0 || platforms.length === 0) return null

  return (
    <Card className='overflow-hidden border-none shadow-md bg-gradient-to-br from-background to-muted/20'>
      <CardHeader className='pb-4'>
        <div className='flex items-center justify-between gap-2'>
          <div className='flex items-center gap-2'>
            <Radio className='h-5 w-5 text-primary' />
            <CardTitle className='text-xl'>Store Assignment</CardTitle>
            <InfoTip
              label='Store Assignment'
              text='No assignment means the default groups apply. Assign groups here to override for one EcoMate Website, landing page or connected store.'
            />
          </div>
          {Object.keys(draft).length > 0 && (
            <Button
              type='button'
              size='sm'
              onClick={() => save.mutate()}
              disabled={save.isPending}
            >
              <Save className='h-4 w-4 mr-1' /> Save
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className='space-y-4'>
        <Select
          value={selected?.value}
          onValueChange={(v) => setTarget(v)}
        >
          <SelectTrigger aria-label='Store Assignment'>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {targets.map((t) => (
              <SelectItem key={t.value} value={t.value}>
                <span data-no-translate>{t.label}</span>
                {' · '}
                {t.kind === 'website'
                  ? 'EcoMate Website'
                  : t.kind === 'landing'
                    ? 'Landing Page'
                    : t.kind}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {selected &&
          platforms.map((platform) => {
            const assigned = assignmentFor(platform)
            const groups = (data.groups[platform] ?? []).filter((g) => !g.removedAt)
            const key = `${selected.value}:${platform}`
            return (
              <div key={platform} className='space-y-2'>
                <div className='flex items-center gap-2'>
                  <Label className='capitalize'>{platform}</Label>
                  {assigned === null ? (
                    <Badge variant='outline'>Default</Badge>
                  ) : (
                    <Button
                      type='button'
                      variant='ghost'
                      size='sm'
                      className='h-6 px-2 text-xs'
                      onClick={() => setDraft({ ...draft, [key]: null })}
                    >
                      <Undo2 className='h-3 w-3 mr-1' /> Default
                    </Button>
                  )}
                </div>
                <div className='flex flex-wrap gap-3'>
                  {groups.map((g) => {
                    const checked =
                      assigned === null ? g.isDefault && g.enabled : assigned.includes(g.id)
                    return (
                      <label
                        key={g.id}
                        className='flex items-center gap-2 rounded-lg border bg-background/50 px-3 py-2 text-sm'
                      >
                        <Checkbox
                          checked={checked}
                          onCheckedChange={(v) => {
                            const base =
                              assigned ??
                              groups
                                .filter((x) => x.isDefault && x.enabled)
                                .map((x) => x.id)
                            setDraft({
                              ...draft,
                              [key]: v
                                ? [...new Set([...base, g.id])]
                                : base.filter((id) => id !== g.id),
                            })
                          }}
                          aria-label={`${platform} ${g.name || g.id}`}
                        />
                        <span data-no-translate>{g.name || g.id}</span>
                      </label>
                    )
                  })}
                </div>
              </div>
            )
          })}
      </CardContent>
    </Card>
  )
}
