import {
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Eye, Keyboard, MessagesSquare, Search, SlidersHorizontal, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { useAuthStore } from '@/stores/auth-store'
import { cn } from '@/lib/utils'
import { useAdminLanguage } from '@/lib/language'
import {
  CHANNEL_LABELS,
  CONVERSATION_STATUSES,
  applyInboxMessage,
  inboxApi,
  overviewTotal,
  sortConversations,
  subscribeInboxConnection,
  subscribeInboxEvents,
  type InboxChannel,
} from './api'
import {
  ChannelIdentityBadge,
  InboxErrorState,
  InboxGate,
  InboxShell,
  ResponseTimeBadge,
  isDisconnectedConversation,
  relativeTime,
} from './shared'
import { CustomerAvatar } from './customer-avatar'
import { ThreadView } from './thread-view'
import { useInboxChannelFilter } from './channel-filter-store'
import { InboxInstallButton, useInboxPwaManifest } from './install-button'
import { useInboxSelection } from './use-inbox-selection'

const selectClass =
  'h-8 min-w-0 flex-1 rounded-[4px] border border-input bg-background px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50'

const QUEUES = [
  { id: 'all', label: 'All' },
  { id: 'waiting', label: 'Waiting' },
  { id: 'unread', label: 'Unread' },
  { id: 'unassigned', label: 'Unassigned' },
  { id: 'mine', label: 'Mine' },
] as const

function waitingLabel(minutes?: number | null): string | null {
  if (minutes === null || minutes === undefined) return null
  if (minutes < 1) return 'waiting now'
  if (minutes < 60) return `waiting ${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `waiting ${hours}h`
  return `waiting ${Math.floor(hours / 24)}d`
}

function ConversationList({
  selectedId,
  onSelect,
}: {
  selectedId: string | null
  onSelect: (id: string) => void
}) {
  const queryClient = useQueryClient()
  const bn = useAdminLanguage().language === 'bn'
  const currentUserId = useAuthStore((s) => s.auth.user?.id)
  const [search, setSearch] = useState('')
  const [newPhone, setNewPhone] = useState('')
  const [newTemplate, setNewTemplate] = useState('hello_world')
  const startMut = useMutation({ mutationFn: () => inboxApi.startConversation({ phone: newPhone.trim(), templateName: newTemplate.trim() || 'hello_world' }), onSuccess: (r) => { toast.success('Template message queued'); setNewPhone(''); queryClient.invalidateQueries({ queryKey: ['inbox'] }); onSelect(r.conversationId) }, onError: (e: any) => toast.error(e?.response?.data?.message ?? 'Could not start conversation') })
  // Platform filter: single shared state with the app-sidebar platform
  // list (default '' = All). The Filters popover select below writes
  // the same store, so mobile keeps its filter path.
  const channel = useInboxChannelFilter((s) => s.channel)
  const setChannel = useInboxChannelFilter((s) => s.setChannel)
  const websiteId = useInboxChannelFilter((s) => s.websiteId)
  // Encoded `entity:<id>` or `connection:<id>`; entity selection also
  // works from All channels and then sets the channel.
  const [account, setAccount] = useState('')
  const [status, setStatus] = useState('')
  const [queue, setQueue] = useState<string>('all')
  const [sort, setSort] = useState('newest')
  const [assigned, setAssigned] = useState('')
  const [tag, setTag] = useState('')
  const [activityFrom, setActivityFrom] = useState('')
  const [activityTo, setActivityTo] = useState('')
  const [customerState, setCustomerState] = useState('')
  const [orderState, setOrderState] = useState('')
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [filtersOpen, setFiltersOpen] = useState(false)
  // Mobile selection mode: no checkbox column until a long-press enters
  // it (desktop keeps the hover checkbox). Clear / bulk-bar close exits.
  const [selectionMode, setSelectionMode] = useState(false)
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const longPressStart = useRef<{
    pointerId: number
    x: number
    y: number
  } | null>(null)
  const suppressClick = useRef<{ id: string; at: number } | null>(null)
  const deferredSearch = useDeferredValue(search.trim())

  const exitSelection = () => {
    setChecked(new Set())
    setSelectionMode(false)
  }
  const toggleChecked = (id: string) =>
    setChecked((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const cancelLongPress = () => {
    if (longPressTimer.current) clearTimeout(longPressTimer.current)
    longPressTimer.current = null
    longPressStart.current = null
  }
  useEffect(() => () => cancelLongPress(), [])
  const onRowPointerDown =
    (id: string) => (event: ReactPointerEvent) => {
      if (selectionMode || event.pointerType === 'mouse') return
      cancelLongPress()
      longPressStart.current = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
      }
      longPressTimer.current = setTimeout(() => {
        longPressTimer.current = null
        longPressStart.current = null
        // The release after a long-press still fires click — swallow it
        // so entering selection mode never opens the conversation.
        suppressClick.current = { id, at: Date.now() }
        setChecked(new Set([id]))
        setSelectionMode(true)
      }, 500)
    }
  const onRowPointerMove = (event: ReactPointerEvent) => {
    const start = longPressStart.current
    if (!start || event.pointerId !== start.pointerId) return
    // Scrolling (or any real movement) cancels: long-press is a still hold.
    if (
      Math.abs(event.clientX - start.x) > 10 ||
      Math.abs(event.clientY - start.y) > 10
    ) {
      cancelLongPress()
    }
  }
  const onRowPointerEnd = (event: ReactPointerEvent) => {
    if (longPressStart.current?.pointerId === event.pointerId) {
      cancelLongPress()
    }
  }
  const onRowClick = (id: string) => () => {
    const suppress = suppressClick.current
    if (suppress?.id === id && Date.now() - suppress.at < 1000) {
      suppressClick.current = null
      return
    }
    if (selectionMode) {
      toggleChecked(id)
      return
    }
    onSelect(id)
  }

  const entityId = account.startsWith('entity:') ? account.slice(7) : ''
  const connectionId = account.startsWith('connection:')
    ? account.slice(11)
    : ''

  const overviewQuery = useQuery({
    queryKey: ['inbox-overview'],
    queryFn: inboxApi.overview,
    staleTime: 30_000,
  })
  const entitiesQuery = useQuery({
    queryKey: ['inbox-channel-entities'],
    queryFn: () => inboxApi.channelEntities(),
    staleTime: 60_000,
  })
  const channelsQuery = useQuery({
    queryKey: ['inbox-channels'],
    queryFn: inboxApi.channels,
    staleTime: 60_000,
  })
  const staffQuery = useQuery({
    queryKey: ['inbox-staff-candidates'],
    queryFn: inboxApi.staffCandidates,
    staleTime: 60_000,
  })
  const tagsQuery = useQuery({
    queryKey: ['inbox-tags'],
    queryFn: inboxApi.tags,
    staleTime: 60_000,
  })

  const filters = {
    search: deferredSearch || undefined,
    channel: channel || undefined,
    websiteId: websiteId || undefined,
    connectionId: connectionId || undefined,
    salesChannelEntityId: entityId || undefined,
    status: status || undefined,
    assigned: assigned || undefined,
    queue,
    unread: unreadOnly || undefined,
    tag: tag || undefined,
    activityFrom: activityFrom || undefined,
    activityTo: activityTo || undefined,
    customerState: customerState || undefined,
    orderState: orderState || undefined,
    sort,
  }
  const conversationsQuery = useInfiniteQuery({
    queryKey: ['inbox-conversations', filters],
    queryFn: ({ pageParam }) =>
      inboxApi.conversationsPage({ ...filters, cursor: pageParam, limit: 50 }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    staleTime: 15_000,
    // History must never blank back to a loading screen on refetch
    // (e.g. right after disconnect invalidates this query).
    placeholderData: (previous) => previous,
  })

  const overview = overviewQuery.data
  const rawConversations =
    conversationsQuery.data?.pages.flatMap((p) => p.data) ?? []
  // Freeze row order for the current filter set: selecting/marking a
  // conversation read must not reshuffle the list under the user.
  // New conversations still appear (at the top); a filter change
  // resets the frozen order.
  const orderRef = useRef<{ key: string; ids: string[] }>({
    key: '',
    ids: [],
  })
  const filterKey = JSON.stringify(filters)
  const conversations = useMemo(() => {
    if (orderRef.current.key !== filterKey) {
      // Establish the order chronologically (Newest = latest first)
      // even if the page arrived unsorted; an empty first paint
      // (query pending) must not freeze an empty order.
      if (rawConversations.length === 0) return rawConversations
      const sorted = sortConversations(rawConversations, sort)
      orderRef.current = { key: filterKey, ids: sorted.map((c) => c.id) }
      return sorted
    }
    const known = new Set(orderRef.current.ids)
    const fresh = rawConversations.filter((c) => !known.has(c.id))
    if (fresh.length > 0) {
      const byIdAll = new Map(rawConversations.map((c) => [c.id, c]))
      const merged = sortConversations(
        [...orderRef.current.ids, ...fresh.map((c) => c.id)]
          .map((id) => byIdAll.get(id))
          .filter((c): c is NonNullable<typeof c> => !!c),
        sort,
      )
      orderRef.current.ids = merged.map((c) => c.id)
    }
    const byId = new Map(rawConversations.map((c) => [c.id, c]))
    return orderRef.current.ids
      .map((id) => byId.get(id))
      .filter((c): c is NonNullable<typeof c> => !!c)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawConversations, filterKey, sort])
  const total = conversationsQuery.data?.pages[0]?.total
  const whatsappConnected = (channelsQuery.data ?? []).some(
    (c) => c.channel === 'WHATSAPP' && c.connected,
  )
  const staff = staffQuery.data ?? []
  const tags = tagsQuery.data ?? []

  const accountOptions = useMemo(() => {
    const entities = (entitiesQuery.data ?? []).filter(
      (e) => !channel || e.inboxChannel === channel,
    )
    const connections = (channelsQuery.data ?? []).filter(
      (c) =>
        c.connectionId &&
        !c.salesChannelEntityId &&
        (!channel || c.channel === channel),
    )
    return [
      ...entities.map((e) => ({
        id: `entity:${e.id}`,
        label: e.name,
        subLabel: [
          e.inboxChannel ? CHANNEL_LABELS[e.inboxChannel] : e.platform,
          e.username ?? e.phone,
          e.linkedConnectionId ? 'connected' : 'not connected',
        ]
          .filter(Boolean)
          .join(' · '),
      })),
      ...connections.map((c) => ({
        id: `connection:${c.connectionId}`,
        label: c.displayName ?? c.externalAccountId ?? 'Account',
        subLabel: `${CHANNEL_LABELS[c.channel]} · not linked to an entity`,
      })),
    ]
  }, [entitiesQuery.data, channelsQuery.data, channel])

  const pickAccount = (value: string) => {
    setAccount(value)
    if (value.startsWith('entity:')) {
      const entity = (entitiesQuery.data ?? []).find(
        (e) => e.id === value.slice(7),
      )
      if (entity?.inboxChannel) setChannel(entity.inboxChannel)
    }
    if (value.startsWith('connection:')) {
      const connection = (channelsQuery.data ?? []).find(
        (c) => c.connectionId === value.slice(11),
      )
      if (connection) setChannel(connection.channel)
    }
  }

  // Sidebar platform pick: an account/entity filter from another
  // platform would blank the list, so drop it when it no longer
  // matches the selected platform.
  useEffect(() => {
    if (!channel || !account) return
    if (account.startsWith('entity:')) {
      const entity = (entitiesQuery.data ?? []).find(
        (e) => e.id === account.slice(7),
      )
      if (entity?.inboxChannel && entity.inboxChannel !== channel) {
        setAccount('')
      }
    }
    if (account.startsWith('connection:')) {
      const connection = (channelsQuery.data ?? []).find(
        (c) => c.connectionId === account.slice(11),
      )
      if (connection && connection.channel !== channel) setAccount('')
    }
  }, [channel, account, entitiesQuery.data, channelsQuery.data])

  const advancedCount = [
    assigned, tag, activityFrom, activityTo, customerState, orderState,
    unreadOnly ? 'unread' : '',
  ].filter(Boolean).length
  const filterCount =
    advancedCount +
    [channel, account, status, sort !== 'newest' ? sort : ''].filter(Boolean).length
  const hasFilters = Boolean(
    deferredSearch || channel || account || status || queue !== 'all' ||
      sort !== 'newest' || advancedCount,
  )
  const clearAll = () => {
    setSearch(''); setChannel(''); setAccount(''); setStatus('')
    setQueue('all'); setSort('newest'); setAssigned(''); setTag('')
    setActivityFrom(''); setActivityTo(''); setCustomerState('')
    setOrderState(''); setUnreadOnly(false)
  }

  const chips: { label: string; clear: () => void }[] = []
  if (channel) chips.push({ label: CHANNEL_LABELS[channel as InboxChannel] ?? channel, clear: () => { setChannel(''); setAccount('') } })
  if (account) {
    const label = accountOptions.find((o) => o.id === account)?.label ?? 'Account'
    chips.push({ label, clear: () => setAccount('') })
  }
  if (status) chips.push({ label: status, clear: () => setStatus('') })
  if (queue !== 'all') chips.push({ label: QUEUES.find((q) => q.id === queue)?.label ?? queue, clear: () => setQueue('all') })
  if (assigned) chips.push({ label: assigned === 'me' ? 'Assigned to me' : assigned === 'unassigned' ? 'Unassigned' : staff.find((s) => s.id === assigned)?.name ?? 'Assigned', clear: () => setAssigned('') })
  if (tag) chips.push({ label: `Tag: ${tag}`, clear: () => setTag('') })
  if (activityFrom || activityTo) chips.push({ label: `${activityFrom || '…'} → ${activityTo || '…'}`, clear: () => { setActivityFrom(''); setActivityTo('') } })
  if (customerState) chips.push({ label: customerState === 'matched' ? 'Known customer' : 'Unknown customer', clear: () => setCustomerState('') })
  if (orderState) chips.push({ label: orderState === 'has_orders' ? 'Has orders' : 'No orders', clear: () => setOrderState('') })
  if (unreadOnly) chips.push({ label: 'Unread only', clear: () => setUnreadOnly(false) })
  if (sort !== 'newest') chips.push({ label: `Sort: ${sort}`, clear: () => setSort('newest') })

  const bulkMutation = useMutation({
    mutationFn: (input: Parameters<typeof inboxApi.bulkConversations>[0]) =>
      inboxApi.bulkConversations(input),
    onSuccess: (result) => {
      toast.success(`${result.updated} conversation${result.updated === 1 ? '' : 's'} updated.`)
      exitSelection()
      queryClient.invalidateQueries({ queryKey: ['inbox-conversations'] })
      queryClient.invalidateQueries({ queryKey: ['inbox-overview'] })
      queryClient.invalidateQueries({ queryKey: ['inbox-conversation'] })
    },
    onError: () => toast.error('Bulk update failed.'),
  })
  const bulk = (input: Omit<Parameters<typeof inboxApi.bulkConversations>[0], 'ids'>) =>
    bulkMutation.mutate({ ...input, ids: [...checked] })

  // Keyboard: / search, j/k move through the queue. Ignored while typing.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const typing =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.tagName === 'SELECT' ||
        target?.isContentEditable
      if (event.key === '/' && !typing) {
        event.preventDefault()
        document.getElementById('inbox-search')?.focus()
        return
      }
      if (typing || (event.key !== 'j' && event.key !== 'k')) return
      if (!conversations.length) return
      const index = conversations.findIndex((c) => c.id === selectedId)
      const next =
        event.key === 'j'
          ? Math.min(conversations.length - 1, index + 1)
          : Math.max(0, index - 1)
      onSelect(conversations[next].id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [conversations, selectedId, onSelect])

  const [realtimeConnected, setRealtimeConnected] = useState<boolean | null>(null)
  useEffect(() => subscribeInboxConnection(setRealtimeConnected), [])

  const queueCount = (id: string) =>
    overview?.queues?.[id as keyof NonNullable<typeof overview.queues>]

  return (
    <div className='flex min-h-0 w-full flex-col md:w-80 md:shrink-0 md:border-r lg:w-96'>
      <div className='shrink-0 border-b px-2.5 py-2'>
        <div className='flex items-center gap-2'>
          <h2 className='text-sm font-semibold'>Conversations</h2>
          {total !== undefined && (
            <span className='text-[11px] text-muted-foreground tabular-nums'>
              {hasFilters && overviewTotal(overview) !== undefined && overviewTotal(overview) !== total
                ? `${total} of ${overviewTotal(overview)}`
                : total}
            </span>
          )}
          {realtimeConnected !== null && (
            <span
              className='inline-flex items-center gap-1 text-[10px] font-medium text-muted-foreground'
              role='status'
              title={realtimeConnected ? 'Realtime connected — new messages arrive instantly' : 'Realtime disconnected — reconnecting…'}
            >
              <span
                className={cn('size-1.5 rounded-full', realtimeConnected ? 'bg-success' : 'bg-destructive')}
                aria-hidden
              />
              {realtimeConnected ? 'Live' : 'Offline'}
            </span>
          )}
          <span className='flex-1' />
          <InboxInstallButton />
          <span
            className='hidden items-center gap-1 text-[10px] text-muted-foreground lg:inline-flex'
            title='Keyboard: / search, j/k next/previous conversation'
          >
            <Keyboard className='size-3' aria-hidden /> / · j/k
          </span>
        </div>

        <div className='mt-1.5 flex gap-1 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden' role='tablist' aria-label='Work queues'>
          {QUEUES.map((q) => (
            <button
              key={q.id}
              type='button'
              role='tab'
              aria-selected={queue === q.id}
              onClick={() => setQueue(q.id)}
              className={cn(
                'h-6 shrink-0 rounded-full border px-2 text-[11px] font-medium',
                queue === q.id
                  ? 'border-primary bg-primary-soft text-primary-ink'
                  : 'text-muted-foreground hover:bg-muted',
              )}
            >
              {q.label}
              {queueCount(q.id) !== undefined && queueCount(q.id)! > 0 && (
                <span className='ml-1 tabular-nums'>{queueCount(q.id)}</span>
              )}
            </button>
          ))}
        </div>

        <div className='mt-1.5 flex items-center gap-1.5'>
          <div className='relative min-w-0 flex-1'>
            <Search
              className='pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground'
              aria-hidden
            />
            <Input
              id='inbox-search'
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder='Search name, phone, email, ID…'
              aria-label='Search conversations'
              className='h-8 pl-7 text-sm'
            />
          </div>
          <Popover>
            <PopoverTrigger asChild>
              <Button size='sm' className='h-8 shrink-0 px-2 text-xs'>New</Button>
            </PopoverTrigger>
            <PopoverContent align='end' className='w-[min(300px,calc(100vw-16px))] p-3'>
              <div className='flex flex-col gap-2'>
                <p className='text-xs font-semibold'>New WhatsApp conversation</p>
                {!whatsappConnected && !channelsQuery.isPending ? (
                  <p className='text-[11px] text-muted-foreground' role='status'>
                    WhatsApp is not connected. Connect it in Channels first.
                  </p>
                ) : (
                  <>
                    <Input value={newPhone} onChange={(e) => setNewPhone(e.target.value)} placeholder='01XXXXXXXXX' aria-label='Phone number' className='h-8 text-sm' />
                    <label className='flex flex-col gap-1 text-[11px] font-medium'>
                      Approved template
                      <Input value={newTemplate} onChange={(e) => setNewTemplate(e.target.value)} placeholder='Template name' aria-label='Template name' title='First message outside 24h must be an approved template.' className='h-8 text-sm' />
                    </label>
                    <Button size='sm' disabled={!newPhone.trim() || !whatsappConnected || startMut.isPending} onClick={() => startMut.mutate()}>Send template</Button>
                  </>
                )}
              </div>
            </PopoverContent>
          </Popover>
          <Popover open={filtersOpen} onOpenChange={setFiltersOpen}>
            <PopoverTrigger asChild>
              <Button size='sm' variant='outline' className='relative h-8 shrink-0 px-2 text-xs' aria-label='Filters'>
                <SlidersHorizontal className='size-3.5' aria-hidden />
                <span className='hidden sm:inline'>Filters</span>
                {filterCount > 0 && (
                  <span className='rounded-full bg-primary px-1.5 py-px text-[10px] font-semibold text-primary-foreground tabular-nums'>
                    {filterCount}
                  </span>
                )}
              </Button>
            </PopoverTrigger>
            <PopoverContent align='end' className='max-h-[min(560px,calc(100dvh-96px))] w-[min(340px,calc(100vw-16px))] overflow-y-auto p-3'>
              <div className='flex flex-col gap-2.5'>
                <div className='flex items-center gap-2'>
                  <p className='flex-1 text-xs font-semibold'>Filters</p>
                  {filterCount > 0 && (
                    <button type='button' onClick={clearAll} className='text-[11px] font-medium text-primary-ink hover:underline'>
                      Clear all
                    </button>
                  )}
                </div>
                <label className='flex flex-col gap-1 text-[11px] font-medium'>
                  Shop / Page account
                  <SearchableSelect
                    options={accountOptions}
                    value={account}
                    onChange={pickAccount}
                    placeholder={channel ? 'All accounts in channel' : 'All shops / pages'}
                    searchPlaceholder='Search page, account…'
                    emptyMessage='No connected shop / page or account'
                    loading={entitiesQuery.isPending || channelsQuery.isPending}
                  />
                </label>
                <div className='grid grid-cols-2 gap-2'>
                  <label className='flex flex-col gap-1 text-[11px] font-medium'>
                    Status
                    <select aria-label='Filter by status' className={selectClass} value={status} onChange={(e) => setStatus(e.target.value)}>
                      <option value=''>All statuses</option>
                      {CONVERSATION_STATUSES.map((st) => (
                        <option key={st} value={st}>{st.charAt(0) + st.slice(1).toLowerCase()}</option>
                      ))}
                    </select>
                  </label>
                  <label className='flex flex-col gap-1 text-[11px] font-medium'>
                    Sort
                    <select aria-label='Sort conversations' className={selectClass} value={sort} onChange={(e) => setSort(e.target.value)}>
                      <option value='newest'>Newest</option>
                      <option value='waiting'>Waiting longest</option>
                      <option value='unread'>Most unread</option>
                      <option value='oldest'>Oldest</option>
                    </select>
                  </label>
                </div>
                <label className='flex flex-col gap-1 text-[11px] font-medium'>
                  Assigned
                  {staff.length > 5 ? (
                    <SearchableSelect
                      options={[
                        { id: 'me', label: 'Assigned to me' },
                        { id: 'unassigned', label: 'Unassigned' },
                        ...staff.map((st) => ({ id: st.id, label: st.name })),
                      ]}
                      value={assigned}
                      onChange={setAssigned}
                      placeholder='Anyone'
                      searchPlaceholder='Search staff…'
                    />
                  ) : (
                    <select aria-label='Filter by assignee' className={selectClass} value={assigned} onChange={(e) => setAssigned(e.target.value)}>
                      <option value=''>Anyone</option>
                      <option value='me'>Assigned to me</option>
                      <option value='unassigned'>Unassigned</option>
                      {staff.map((st) => <option key={st.id} value={st.id}>{st.name}</option>)}
                    </select>
                  )}
                </label>
                <label className='flex flex-col gap-1 text-[11px] font-medium'>
                  Tag
                  {tags.length > 5 ? (
                    <SearchableSelect options={tags.map((t) => ({ id: t, label: t }))} value={tag} onChange={setTag} placeholder='Any tag' searchPlaceholder='Search tags…' />
                  ) : (
                    <select aria-label='Filter by tag' className={selectClass} value={tag} onChange={(e) => setTag(e.target.value)}>
                      <option value=''>Any tag</option>
                      {tags.map((t) => <option key={t} value={t}>{t}</option>)}
                    </select>
                  )}
                </label>
                <div className='grid grid-cols-2 gap-2'>
                  <label className='flex flex-col gap-1 text-[11px] font-medium'>
                    Activity from
                    <Input type='date' value={activityFrom} onChange={(e) => setActivityFrom(e.target.value)} className='h-8 text-xs' aria-label='Activity from' />
                  </label>
                  <label className='flex flex-col gap-1 text-[11px] font-medium'>
                    Activity to
                    <Input type='date' value={activityTo} onChange={(e) => setActivityTo(e.target.value)} className='h-8 text-xs' aria-label='Activity to' />
                  </label>
                </div>
                <div className='grid grid-cols-2 gap-2'>
                  <label className='flex flex-col gap-1 text-[11px] font-medium'>
                    Customer
                    <select aria-label='Filter by customer state' className={selectClass} value={customerState} onChange={(e) => setCustomerState(e.target.value)}>
                      <option value=''>Any customer</option>
                      <option value='matched'>Known customer</option>
                      <option value='unmatched'>Unknown customer</option>
                    </select>
                  </label>
                  <label className='flex flex-col gap-1 text-[11px] font-medium'>
                    Orders
                    <select aria-label='Filter by order state' className={selectClass} value={orderState} onChange={(e) => setOrderState(e.target.value)}>
                      <option value=''>Any order history</option>
                      <option value='has_orders'>Has orders</option>
                      <option value='no_orders'>No orders</option>
                    </select>
                  </label>
                </div>
                <label className='flex items-center gap-2 text-xs'>
                  <input type='checkbox' checked={unreadOnly} onChange={(e) => setUnreadOnly(e.target.checked)} />
                  Unread only
                </label>
                <div className='flex items-center gap-2 border-t pt-2'>
                  <Button size='sm' variant='ghost' className='h-7 px-2 text-xs' disabled={filterCount === 0} onClick={clearAll}>
                    Clear
                  </Button>
                  <span className='flex-1' />
                  <Button size='sm' className='h-7 px-3 text-xs' onClick={() => setFiltersOpen(false)}>
                    Done
                  </Button>
                </div>
              </div>
            </PopoverContent>
          </Popover>
        </div>

        {chips.length > 0 && (
          <div className='mt-1.5 flex items-center gap-1 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'>
            {chips.map((chip) => (
              <button
                key={chip.label}
                type='button'
                onClick={chip.clear}
                className='inline-flex h-6 shrink-0 items-center gap-1 rounded-full bg-muted px-2 text-[11px] font-medium hover:bg-muted/70'
                aria-label={`Clear filter ${chip.label}`}
              >
                {chip.label}
                <X className='size-3' aria-hidden />
              </button>
            ))}
            <button type='button' onClick={clearAll} className='shrink-0 text-[11px] font-medium text-primary-ink hover:underline'>
              Clear all
            </button>
          </div>
        )}
      </div>

      {(checked.size > 0 || selectionMode) && (
        <div className='flex shrink-0 flex-wrap items-center gap-1.5 border-b bg-muted/50 px-3 py-2'>
          <span className='text-xs font-medium'>{checked.size} selected</span>
          <Button size='sm' variant='outline' className='h-7 px-2 text-xs' disabled={bulkMutation.isPending || checked.size === 0 || !currentUserId}
            onClick={() => currentUserId && bulk({ action: 'assign', assignedToUserId: currentUserId })}>
            Assign to me
          </Button>
          <Button size='sm' variant='outline' className='h-7 px-2 text-xs' disabled={bulkMutation.isPending || checked.size === 0}
            onClick={() => bulk({ action: 'assign', assignedToUserId: null })}>
            Unassign
          </Button>
          <Button size='sm' variant='outline' className='h-7 px-2 text-xs' disabled={bulkMutation.isPending || checked.size === 0}
            onClick={() => bulk({ action: 'markRead' })}>
            Mark read
          </Button>
          <Button size='sm' variant='outline' className='h-7 px-2 text-xs' disabled={bulkMutation.isPending || checked.size === 0}
            onClick={() => bulk({ action: 'status', status: 'PENDING' })}>
            Pending
          </Button>
          <Button size='sm' variant='outline' className='h-7 px-2 text-xs' disabled={bulkMutation.isPending || checked.size === 0}
            onClick={() => bulk({ action: 'status', status: 'RESOLVED' })}>
            Resolve
          </Button>
          <Button size='sm' variant='ghost' className='h-7 px-2 text-xs' onClick={exitSelection}>
            Clear
          </Button>
          <Button
            size='sm'
            variant='ghost'
            className='ml-auto h-7 w-7 px-0'
            aria-label='Exit selection mode'
            onClick={exitSelection}
          >
            <X className='size-3.5' aria-hidden />
          </Button>
        </div>
      )}

      <div className='min-h-0 flex-1 overflow-y-auto'>
        {conversationsQuery.isPending ? (
          <p className='p-4 text-sm text-muted-foreground' role='status'>
            Loading conversations…
          </p>
        ) : conversationsQuery.isError ? (
          <InboxErrorState
            error={conversationsQuery.error}
            onRetry={() => conversationsQuery.refetch()}
          />
        ) : conversations.length === 0 ? (
          <div className='flex flex-col items-center gap-2 p-6 text-center'>
            <MessagesSquare className='size-6 text-muted-foreground' aria-hidden />
            {hasFilters ? (
              <>
                <p className='text-sm text-muted-foreground'>
                  No conversations match these filters.
                </p>
                <button type='button' onClick={clearAll} className='text-sm font-medium text-primary-ink hover:underline'>
                  Clear filters
                </button>
              </>
            ) : (
              <>
                <p className='text-sm font-medium'>No conversations yet</p>
                <Link to='/inbox/channels' className='text-sm font-medium text-primary-ink hover:underline'>
                  Set up channels
                </Link>
              </>
            )}
          </div>
        ) : (
          <ul className='flex flex-col'>
            {conversations.map((conversation) => {
              const waiting = waitingLabel(conversation.waitingMinutes)
              return (
                <li
                  key={conversation.id}
                  className={cn(
                    'group flex touch-pan-y items-start gap-2 border-b px-3 py-2.5 select-none [-webkit-touch-callout:none] hover:bg-muted/50',
                    selectedId === conversation.id && 'bg-primary-soft/60',
                    selectionMode &&
                      checked.has(conversation.id) &&
                      'bg-primary-soft/40',
                  )}
                  onPointerDown={onRowPointerDown(conversation.id)}
                  onPointerMove={onRowPointerMove}
                  onPointerUp={onRowPointerEnd}
                  onPointerCancel={onRowPointerEnd}
                  onContextMenu={(e) => {
                    // Touch long-press is selection mode, not a context menu.
                    if (
                      (e.nativeEvent as PointerEvent).pointerType === 'touch'
                    ) {
                      e.preventDefault()
                    }
                  }}
                >
                  <input
                    type='checkbox'
                    className={cn(
                      'mt-1.5 shrink-0 transition-opacity',
                      // Mobile: no checkbox column at all until selection
                      // mode. Desktop: hover/focus reveal as before.
                      selectionMode ? 'block' : 'hidden md:block',
                      checked.size === 0 &&
                        !selectionMode &&
                        'opacity-100',
                    )}
                    checked={checked.has(conversation.id)}
                    aria-label={`Select conversation with ${conversation.customerName}`}
                    onChange={() => toggleChecked(conversation.id)}
                  />
                  <button
                    type='button'
                    onClick={onRowClick(conversation.id)}
                    aria-current={selectedId === conversation.id || undefined}
                    aria-pressed={
                      selectionMode
                        ? checked.has(conversation.id)
                        : undefined
                    }
                    className='flex min-w-0 flex-1 flex-col gap-0.5 text-left'
                  >
                    <span className='flex items-center gap-2'>
                      <CustomerAvatar
                        name={conversation.customerName}
                        profilePictureUrl={conversation.customerProfilePictureUrl}
                        avatarSeed={conversation.customerAvatarSeed ?? conversation.id}
                        className='size-8'
                      />
                      {conversation.priority === 'urgent' && (
                        <span className='size-2 shrink-0 rounded-full bg-destructive' title='Urgent: waiting over 1 hour' role='img' aria-label='Urgent: waiting over 1 hour' />
                      )}
                      {conversation.priority === 'high' && (
                        <span className='size-2 shrink-0 rounded-full bg-warning' title='High priority' role='img' aria-label='High priority' />
                      )}
                      <span data-no-translate className={cn('min-w-0 flex-1 truncate text-sm', conversation.unreadCount > 0 ? 'font-semibold' : 'font-medium')}>
                        {conversation.customerName}
                      </span>
                      {conversation.unreadCount > 0 && (
                        <span className='shrink-0 rounded-full bg-primary px-1.5 py-px text-[10px] font-semibold text-primary-foreground'>
                          {conversation.unreadCount}
                        </span>
                      )}
                      <span className='shrink-0 text-[11px] text-muted-foreground'>
                        {relativeTime(conversation.lastMessageAt)}
                      </span>
                    </span>
                    {conversation.lastMessagePreview && (
                      <span data-no-translate className='line-clamp-1 text-xs text-muted-foreground'>
                        {conversation.lastMessagePreview}
                      </span>
                    )}
                    <span className='flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap'>
                      <ChannelIdentityBadge
                        channel={conversation.channel}
                        entityName={conversation.salesChannelEntityName}
                        entityUsername={conversation.salesChannelEntityUsername}
                        entityPhone={conversation.salesChannelEntityPhone}
                        accountName={conversation.accountName}
                      />
                      <ResponseTimeBadge stats={conversation.responseTime} />
                      {isDisconnectedConversation(conversation) && (
                        <span
                          data-no-translate
                          className='inline-flex shrink-0 items-center rounded-full bg-warning-soft px-1.5 py-px text-[10px] font-medium text-muted-foreground'
                        >
                          {bn ? 'ডিসকানেক্ট' : 'Disconnected'}
                        </span>
                      )}
                      {conversation.viewer && conversation.viewer.userId !== currentUserId && (
                        <span className='inline-flex shrink-0 items-center gap-1 rounded-full bg-warning-soft px-1.5 py-px text-[10px] font-medium text-muted-foreground'>
                          <Eye className='size-3' aria-hidden />
                          {conversation.viewer.name} viewing
                        </span>
                      )}
                      {waiting && (
                        <span className={cn('text-[11px] font-medium', conversation.priority === 'urgent' ? 'text-destructive' : 'text-muted-foreground')}>
                          {waiting}
                        </span>
                      )}
                      {conversation.assigneeName && (
                        <span className='truncate text-[11px] text-muted-foreground'>
                          {conversation.assigneeName}
                        </span>
                      )}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
        {conversationsQuery.hasNextPage && (
          <div className='p-3 text-center'>
            <Button
              variant='outline'
              size='sm'
              disabled={conversationsQuery.isFetchingNextPage}
              onClick={() => conversationsQuery.fetchNextPage()}
            >
              {conversationsQuery.isFetchingNextPage ? 'Loading…' : 'Load more conversations'}
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}

function ThreadPane({
  conversationId,
  onBack,
}: {
  conversationId: string
  onBack: () => void
}) {
  const query = useQuery({
    queryKey: ['inbox-conversation', conversationId],
    queryFn: () => inboxApi.conversation(conversationId),
    staleTime: 10_000,
  })

  if (query.isPending) {
    return (
      <p className='flex-1 p-4 text-sm text-muted-foreground' role='status'>
        Loading conversation…
      </p>
    )
  }
  if (query.isError) {
    return (
      <InboxErrorState error={query.error} onRetry={() => query.refetch()} />
    )
  }
  return (
    <ThreadView
      key={conversationId}
      conversation={query.data}
      onBack={onBack}
    />
  )
}

/**
 * Unified Inbox operations workspace: work queues + conversation list,
 * thread, customer/order context. Full-page chat; setup/analytics live
 * under the sidebar settings gear, not in this surface.
 */
export function InboxWorkspace() {
  // Present the separate Inbox PWA identity while in the workspace.
  useInboxPwaManifest()
  const { selectedId, select, back } = useInboxSelection()
  const queryClient = useQueryClient()

  useEffect(
    () =>
      subscribeInboxEvents((event) => {
        if (event.type === 'inbox.message' && event.conversationId && event.message) {
          const message = event.message
          queryClient.setQueryData(
            ['inbox-conversation', event.conversationId],
            (current: { messages?: typeof message[] } | undefined) => {
              if (!current?.messages) return current
              // Same id = status update (QUEUED -> SENT/FAILED), not a
              // duplicate: merge it in place so Sending… clears
              // promptly without a reload (Boss 2026-12-16).
              return {
                ...current,
                messages: applyInboxMessage(current.messages, message),
              }
            },
          )
        }
        queryClient.invalidateQueries({ queryKey: ['inbox-conversations'] })
        queryClient.invalidateQueries({ queryKey: ['inbox-overview'] })
        if (event.type !== 'inbox.message') {
          queryClient.invalidateQueries({
            queryKey: event.conversationId
              ? ['inbox-conversation', event.conversationId]
              : ['inbox-conversation'],
          })
        }
      }),
    [queryClient],
  )

  return (
    <InboxShell title='Inbox' flush>
      <InboxGate>
        <div className='flex min-h-0 flex-1'>
          <div
            className={cn(
              'min-h-0 w-full md:w-auto',
              selectedId ? 'hidden md:flex' : 'flex',
            )}
          >
            <ConversationList
              selectedId={selectedId}
              onSelect={select}
            />
          </div>
          <div
            className={cn(
              'min-h-0 min-w-0 flex-1',
              selectedId ? 'flex' : 'hidden md:flex',
            )}
          >
            {selectedId ? (
              <ThreadPane
                conversationId={selectedId}
                onBack={back}
              />
            ) : (
              <div className='flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center'>
                <MessagesSquare className='size-6 text-muted-foreground' aria-hidden />
                <p className='text-sm text-muted-foreground'>
                  Select a conversation to read and reply.
                </p>
              </div>
            )}
          </div>
        </div>
      </InboxGate>
    </InboxShell>
  )
}
