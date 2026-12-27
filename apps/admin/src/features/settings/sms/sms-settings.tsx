import { useEffect, useMemo, useRef, useState } from 'react'
import { isSyntheticStatus } from '@/features/order-statuses/api'
import { UnsavedChangesGuard } from '@/components/unsaved-changes-guard'
import { PageInfo } from '@/components/page-info'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { format } from 'date-fns'
import { toast } from 'sonner'
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  MessageSquare,
  Search,
} from 'lucide-react'

import { EcoMateLoader } from '@/assets/ecomate-loader'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { smsApi } from './api'
import {
  errorMessage,
  humanizeKey,
  insertVariable,
  smsSegments,
  type SmsSettings,
  type SmsStatusSetting,
} from './lib'

const LOG_PAGE_SIZE = 20

const STATUS_OPTIONS = [
  { id: '', label: 'All statuses' },
  { id: 'queued', label: 'Queued' },
  { id: 'sent', label: 'Sent' },
  { id: 'failed', label: 'Failed' },
]

function statusVariant(status: string) {
  if (status === 'sent' || status === 'delivered') return 'default' as const
  if (status === 'failed') return 'destructive' as const
  return 'secondary' as const
}

function TemplateRow({
  setting,
  variables,
  onChange,
}: {
  setting: SmsStatusSetting
  variables: string[]
  onChange: (next: SmsStatusSetting) => void
}) {
  const [open, setOpen] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const { chars, segments, unicode } = smsSegments(setting.template)

  const addVariable = (variable: string) => {
    const el = textareaRef.current
    const start = el?.selectionStart ?? setting.template.length
    const end = el?.selectionEnd ?? setting.template.length
    const { value, caret } = insertVariable(
      setting.template,
      variable,
      start,
      end,
    )
    onChange({ ...setting, template: value })
    requestAnimationFrame(() => {
      el?.focus()
      el?.setSelectionRange(caret, caret)
    })
  }

  return (
    <div className="border-b border-border/60 py-2.5 last:border-b-0">
      <div className="flex items-center gap-3">
        <button
          type="button"
          className="min-w-0 flex-1 text-left"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          <span className="flex items-center gap-2 text-sm font-medium">
            <span className="truncate">{setting.status}</span>
            {setting.recommended && (
              <Badge variant="secondary" className="shrink-0 text-[10px]">
                Recommended
              </Badge>
            )}
            {!setting.isDefaultTemplate && (
              <span className="shrink-0 text-[10px] text-muted-foreground">
                Custom
              </span>
            )}
          </span>
          {!open && (
            <span className="block truncate text-xs text-muted-foreground">
              {setting.template || 'No template set'}
            </span>
          )}
        </button>
        <Switch
          checked={setting.enabled}
          onCheckedChange={(enabled) => onChange({ ...setting, enabled })}
          aria-label={`${setting.status} SMS`}
        />
      </div>

      {open && (
        <div className="mt-2 space-y-2">
          <Textarea
            ref={textareaRef}
            value={setting.template}
            onChange={(e) =>
              onChange({
                ...setting,
                template: e.target.value,
                isDefaultTemplate: e.target.value === setting.defaultTemplate,
              })
            }
            rows={3}
            className="text-sm"
            aria-label={`${setting.status} template`}
            placeholder="Write the SMS text…"
          />
          <div className="flex flex-wrap items-center gap-1">
            {variables.map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => addVariable(v)}
                className="rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary hover:text-primary"
              >
                {`{{${v.replace(/^\{|\}$/g, '')}}}`}
              </button>
            ))}
            {!setting.isDefaultTemplate && (
              <button
                type="button"
                onClick={() =>
                  onChange({
                    ...setting,
                    template: setting.defaultTemplate,
                    isDefaultTemplate: true,
                  })
                }
                className="rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary hover:text-primary"
              >
                Reset to default
              </button>
            )}
            <span className="ms-auto text-[11px] text-muted-foreground">
              {chars} chars · {segments} SMS{unicode ? ' · Unicode' : ''}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}

function BalanceStrip() {
  const { data, isLoading, isError, refetch, isFetching } = useQuery({
    queryKey: ['sms-balance'],
    queryFn: smsApi.balance,
    staleTime: 30_000,
  })

  if (isLoading) {
    return (
      <div className="h-9 animate-pulse rounded-lg bg-muted/60" aria-hidden />
    )
  }
  if (isError || !data || data.balance === null) {
    return (
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        SMS balance could not be loaded.
        <button
          type="button"
          className="font-medium text-primary hover:underline disabled:opacity-50"
          disabled={isFetching}
          onClick={() => void refetch()}
        >
          Retry
        </button>
      </p>
    )
  }

  const empty = data.balance <= 0
  return (
    <div
      className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-sm ${
        empty || data.lowBalance
          ? 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100'
          : 'border-border/60 bg-card'
      }`}
    >
      {(empty || data.lowBalance) && (
        <AlertTriangle className="h-4 w-4 shrink-0" />
      )}
      <MessageSquare className="h-4 w-4 shrink-0 text-muted-foreground" />
      <span>
        <span className="font-semibold">{data.balance.toLocaleString()}</span>{' '}
        SMS remaining
      </span>
      {empty && (
        <span className="text-xs">— messages are paused until you top up.</span>
      )}
      {!empty && data.lowBalance && (
        <span className="text-xs">— running low.</span>
      )}
    </div>
  )
}

function SettingsTab() {
  const queryClient = useQueryClient()
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['sms-settings'],
    queryFn: smsApi.settings,
  })
  const [draft, setDraft] = useState<SmsSettings | null>(null)

  useEffect(() => {
    if (data) setDraft(data)
  }, [data])

  const dirty = useMemo(
    () => !!data && !!draft && JSON.stringify(draft) !== JSON.stringify(data),
    [data, draft],
  )

  const save = useMutation({
    mutationFn: (settings: SmsSettings) => smsApi.saveSettings(settings),
    onSuccess: (saved) => {
      queryClient.setQueryData(['sms-settings'], saved)
      setDraft(saved)
      toast.success('SMS settings saved')
    },
    onError: (e) => {
      toast.error(errorMessage(e, 'Could not save SMS settings'))
      void queryClient.invalidateQueries({ queryKey: ['sms-settings'] })
    },
  })

  if (isError && !draft) {
    return (
      <div className="space-y-2 py-6 text-center">
        <p className="text-sm text-muted-foreground">
          Could not load SMS settings.
        </p>
        <Button size="sm" variant="outline" onClick={() => refetch()}>
          Retry
        </Button>
      </div>
    )
  }

  if (isLoading || !draft) {
    return (
      <div className="flex justify-center py-10">
        <EcoMateLoader size="lg" />
      </div>
    )
  }

  const patchStatus = (status: string, next: SmsStatusSetting) =>
    setDraft((d) =>
      d
        ? {
            ...d,
            statuses: d.statuses.map((s) => (s.status === status ? next : s)),
          }
        : d,
    )
  const visibleDraftStatuses = draft.statuses.filter(
    (s) => !isSyntheticStatus({ name: s.status }),
  )
  const enabledCount = visibleDraftStatuses.filter((s) => s.enabled).length

  return (
    <div className="space-y-4">
      <UnsavedChangesGuard isDirty={dirty} />
      <BalanceStrip />

      <section className="rounded-lg border border-border/60 bg-card px-4 py-2">
        <div className="flex items-baseline justify-between pt-2">
          <h3 className="text-sm font-medium">Order status messages</h3>
          <span className="text-[11px] text-muted-foreground">
            {enabledCount} of {visibleDraftStatuses.length} on
          </span>
        </div>
        <p className="pb-1 text-xs text-muted-foreground">
          Switch each status on or off and customise its message. Tap a status
          to edit its text.
        </p>
        {visibleDraftStatuses.map((s) => (
          <TemplateRow
            key={s.status}
            setting={s}
            variables={draft.variables}
            onChange={(next) => patchStatus(s.status, next)}
          />
        ))}
      </section>

      {dirty && (
        <div className="sticky bottom-3 flex items-center justify-end gap-2 rounded-lg border border-border bg-card px-3 py-2 shadow-sm">
          <span className="me-auto text-xs text-muted-foreground">
            Unsaved changes
          </span>
          <Button
            size="sm"
            variant="outline"
            onClick={() => data && setDraft(data)}
          >
            Reset
          </Button>
          <Button
            size="sm"
            disabled={save.isPending}
            onClick={() => save.mutate(draft)}
          >
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </div>
      )}
    </div>
  )
}

function LogsTab() {
  const [page, setPage] = useState(1)
  const [status, setStatus] = useState('')
  const [eventType, setEventType] = useState('')
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(search.trim())
      setPage(1)
    }, 300)
    return () => clearTimeout(t)
  }, [search])

  const eventOptions = [
    { id: '', label: 'All events' },
    { id: 'order_confirmed', label: 'Order confirmation' },
    { id: 'order_status', label: 'Order status update' },
  ]

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['sms-logs', page, status, eventType, debouncedSearch],
    queryFn: () =>
      smsApi.logs({
        page,
        perPage: LOG_PAGE_SIZE,
        status: status || undefined,
        eventType: eventType || undefined,
        search: debouncedSearch || undefined,
      }),
  })

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-44 flex-1 sm:max-w-60">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search phone number…"
            className="h-8 ps-8 text-sm"
            aria-label="Search SMS logs by phone number"
          />
        </div>
        <SearchableSelect
          options={eventOptions}
          value={eventType}
          onChange={(v) => {
            setEventType(v)
            setPage(1)
          }}
          placeholder="All events"
          searchPlaceholder="Search events…"
          triggerClassName="h-8 w-44 text-sm"
        />
        <SearchableSelect
          options={STATUS_OPTIONS}
          value={status}
          onChange={(v) => {
            setStatus(v)
            setPage(1)
          }}
          placeholder="All statuses"
          searchPlaceholder="Search statuses…"
          triggerClassName="h-8 w-40 text-sm"
        />
      </div>

      <div className="overflow-x-auto rounded-lg border border-border/60 bg-card">
        {isLoading ? (
          <div className="flex justify-center py-10">
            <EcoMateLoader size="lg" />
          </div>
        ) : isError ? (
          <div className="space-y-2 py-8 text-center">
            <p className="text-sm text-muted-foreground">
              Could not load SMS logs.
            </p>
            <Button size="sm" variant="outline" onClick={() => refetch()}>
              Retry
            </Button>
          </div>
        ) : !data || data.data.length === 0 ? (
          <p className="py-10 text-center text-sm text-muted-foreground">
            No SMS messages yet.
          </p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border/60 text-left text-xs text-muted-foreground">
                <th className="px-3 py-2 font-medium">Recipient</th>
                <th className="px-3 py-2 font-medium">Event</th>
                <th className="hidden px-3 py-2 font-medium md:table-cell">
                  Message
                </th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="hidden px-3 py-2 font-medium sm:table-cell">
                  SMS
                </th>
                <th className="px-3 py-2 text-right font-medium">Time</th>
              </tr>
            </thead>
            <tbody>
              {data.data.map((log) => (
                <tr
                  key={log.id}
                  className="border-b border-border/40 last:border-b-0"
                >
                  <td className="whitespace-nowrap px-3 py-2">
                    {log.recipient || '—'}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2">
                    {humanizeKey(log.eventType)}
                  </td>
                  <td className="hidden max-w-72 truncate px-3 py-2 text-muted-foreground md:table-cell">
                    {log.error ?? log.message ?? '—'}
                  </td>
                  <td className="px-3 py-2">
                    <Badge
                      variant={statusVariant(log.status)}
                      className="capitalize"
                    >
                      {log.status}
                    </Badge>
                  </td>
                  <td className="hidden px-3 py-2 text-muted-foreground sm:table-cell">
                    {log.segments ?? '—'}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right text-muted-foreground">
                    {log.createdAt
                      ? format(new Date(log.createdAt), 'dd MMM, h:mm a')
                      : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {data && data.totalPages > 1 && (
        <div className="flex items-center justify-end gap-2 text-xs text-muted-foreground">
          <span>
            Page {data.page} of {data.totalPages} ·{' '}
            {data.total.toLocaleString()} total
          </span>
          <Button
            size="icon"
            variant="outline"
            className="h-7 w-7"
            disabled={page <= 1}
            onClick={() => setPage((p) => p - 1)}
            aria-label="Previous page"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </Button>
          <Button
            size="icon"
            variant="outline"
            className="h-7 w-7"
            disabled={page >= data.totalPages}
            onClick={() => setPage((p) => p + 1)}
            aria-label="Next page"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}
    </div>
  )
}

export function SmsSettingsPage() {
  return (
    <div className="w-full max-w-3xl space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-lg font-semibold tracking-tight">SMS Notifications<PageInfo text='Text customers at each order status — choose which statuses send and what each message says.' /></h2>
      </div>
      <Tabs defaultValue="settings">
        <TabsList>
          <TabsTrigger value="settings">Templates</TabsTrigger>
          <TabsTrigger value="logs">Send log</TabsTrigger>
        </TabsList>
        <TabsContent value="settings" className="pt-3">
          <SettingsTab />
        </TabsContent>
        <TabsContent value="logs" className="pt-3">
          <LogsTab />
        </TabsContent>
      </Tabs>
    </div>
  )
}
