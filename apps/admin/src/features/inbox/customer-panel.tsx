import { useEffect, useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, ExternalLink, Link2, MapPin, Send, Unlink, UserPlus } from 'lucide-react'
import { toast } from 'sonner'
import { CustomerContactActions } from '@/components/customer-contact-actions'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { CourierCustomerHistoryCard } from '@/features/orders/courier-customer-history-card'
import { CustomerAvatar } from './customer-avatar'
import {
  inboxApi,
  linkInboxCustomer,
  searchInboxCustomers,
  unlinkInboxCustomer,
  type CustomerAccount,
  type CustomerPanelData,
  type CustomerSearchResult,
  type OrderDispatch,
  type RecentOrder,
  type ResponseTimeStats,
} from './api'
import { useAdminLanguage } from '@/lib/language'
import {
  ChannelIdentityBadge,
  ResponseExperience,
  channelLabel,
  type ChannelIdentity,
} from './shared'

function ratio(part?: number, total?: number): string {
  if (part === undefined || !total) return ''
  return ` ${Math.round((part / total) * 100)}%`
}

function money(value?: number): string {
  return `৳${Number(value ?? 0).toLocaleString()}`
}

function shortDate(iso?: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Dhaka' })
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className='min-w-0'>
      <p className='truncate text-sm font-semibold'>{value}</p>
      <p className='truncate text-[11px] text-muted-foreground'>{label}</p>
    </div>
  )
}

/** Recent orders shown before "See all". */
const RECENT_LIMIT = 3

/** Courier display name from the dispatch courier value. */
function courierLabel(courier: string): string {
  const known: Record<string, string> = {
    steadfast: 'Steadfast',
    pathao: 'Pathao',
    redx: 'RedX',
    carrybee: 'Carrybee',
  }
  return known[courier.toLowerCase()] ?? courier
}

/**
 * Customer at a glance: order-history summary (count, per-status,
 * success ratio), limited recent orders with See all, tap to detail,
 * courier history by phone, and one-click tracking-link send
 * (choose the dispatch when an order has several). Everything shown
 * comes from the API payload; absent figures are hidden.
 */
export function CustomerPanel({
  customer,
  source,
  conversationId,
  responseTime,
}: {
  customer: CustomerPanelData
  /** This customer's response experience; rendered last. */
  responseTime?: ResponseTimeStats | null
  /** Where this customer came from — one badge, channel + source identity. */
  source?: ChannelIdentity
  /** Conversation the tracking link is sent into. Absent = no send. */
  conversationId?: string
}) {
  const queryClient = useQueryClient()
  const [showAllOrders, setShowAllOrders] = useState(false)
  const bn = useAdminLanguage().language === 'bn'
  const [linkOpen, setLinkOpen] = useState(false)
  // Boss 2027-01-01: New customer = real form (name defaulted
  // from the account, editable + phone mandatory), creating a
  // real customer-list record — never a silent dummy link.
  const [createOpen, setCreateOpen] = useState(false)
  const [createName, setCreateName] = useState('')
  const [createPhone, setCreatePhone] = useState('')
  const [identityBusy, setIdentityBusy] = useState(false)
  const accounts = customer.accounts ?? []
  const runIdentity = async (action: () => Promise<void>, done: string) => {
    setIdentityBusy(true)
    try {
      await action()
      toast.success(done)
      setLinkOpen(false)
      queryClient.invalidateQueries({
        queryKey: ['inbox-conversation', conversationId],
      })
      queryClient.invalidateQueries({ queryKey: ['inbox-conversations'] })
    } catch (error) {
      const message =
        (error as { response?: { data?: { message?: string } } })?.response
          ?.data?.message ??
        (bn ? 'কাজটি হয়নি। আবার চেষ্টা করুন।' : 'That did not work. Try again.')
      toast.error(message)
    } finally {
      setIdentityBusy(false)
    }
  }
  const openAccount = (account: CustomerAccount) => {
    if (account.isCurrent) return
    window.history.pushState({ inboxConversation: account.conversationId }, '')
    window.dispatchEvent(
      new PopStateEvent('popstate', { state: window.history.state }),
    )
  }
  /** Order whose dispatch staff must choose (multiple dispatches). */
  const [chooseFor, setChooseFor] = useState<RecentOrder | null>(null)
  const total = customer.totalOrders
  const avg =
    total && customer.totalSpent !== undefined
      ? customer.totalSpent / total
      : undefined
  const byStatus = Object.entries(customer.byStatus ?? {})
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
  const successPct =
    customer.successRatio !== undefined && customer.successRatio !== null
      ? Math.round(customer.successRatio * 100)
      : undefined
  const visibleOrders = showAllOrders
    ? customer.recentOrders
    : customer.recentOrders.slice(0, RECENT_LIMIT)

  const sendTracking = useMutation({
    mutationFn: ({ order, dispatch }: { order: RecentOrder; dispatch: OrderDispatch }) => {
      // Same tracking link the admin order/dispatch screens show.
      const body = [
        `আপনার অর্ডার ${order.label} (${courierLabel(dispatch.courier)}) ট্র্যাক করুন:`,
        dispatch.trackingUrl,
        dispatch.trackingCode ? `Tracking code: ${dispatch.trackingCode}` : '',
      ]
        .filter(Boolean)
        .join('\n')
      return inboxApi.sendMessage(
        conversationId!,
        body,
        'reply',
        globalThis.crypto?.randomUUID?.() ??
          `tracking-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      )
    },
    onSuccess: () => {
      toast.success('Tracking link sent to customer')
      setChooseFor(null)
      queryClient.invalidateQueries({
        queryKey: ['inbox-conversation', conversationId],
      })
    },
    onError: () => toast.error('Could not send the tracking link. Try again.'),
  })

  /** One dispatch with a link = one click sends it. Several =
   * staff chooses which dispatch's link goes to the customer. */
  const onSendTracking = (order: RecentOrder) => {
    const withLink = (order.dispatches ?? []).filter((d) => d.trackingUrl)
    if (withLink.length === 1) {
      sendTracking.mutate({ order, dispatch: withLink[0] })
    } else if (withLink.length > 1) {
      setChooseFor(order)
    }
  }

  return (
    <div className='flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3'>
      {/* Identity */}
      <div className='flex min-w-0 items-center gap-2.5'>
        <CustomerAvatar
          name={customer.name}
          profilePictureUrl={customer.profilePictureUrl}
          avatarSeed={customer.avatarSeed ?? customer.phone ?? customer.name}
          email={customer.email}
          className='size-10'
        />
        <div className='min-w-0 flex-1'>
          <p className='truncate text-sm font-semibold'>{customer.name}</p>
          {customer.phone && (
            <p className='flex items-center gap-1.5 truncate text-xs text-muted-foreground'>
              <a
                href={`tel:${customer.phone}`}
                className='truncate hover:text-primary'
              >
                {customer.phone}
              </a>
              <CustomerContactActions phone={customer.phone} />
            </p>
          )}
          {customer.email && (
            <p className='truncate text-xs text-muted-foreground'>{customer.email}</p>
          )}
          {(customer.company || customer.dateOfBirth) && (
            <p className='truncate text-xs text-muted-foreground'>
              {[customer.company, customer.dateOfBirth?.slice(0, 10)].filter(Boolean).join(' · ')}
            </p>
          )}
        </div>
      </div>
      {source && (
        <p className='flex items-center gap-1.5 text-xs text-muted-foreground'>
          <span className='shrink-0'>Source</span>
          <ChannelIdentityBadge {...source} />
        </p>
      )}

      {/* Order history summary — count, success ratio, value. */}
      {(total !== undefined || customer.totalSpent !== undefined || avg !== undefined) && (
        <div className='grid grid-cols-3 gap-2 rounded-[4px] border px-2.5 py-2'>
          {total !== undefined && <Stat label='Orders' value={String(total)} />}
          {successPct !== undefined && (
            <Stat label='Success ratio' value={`${successPct}%`} />
          )}
          {customer.totalSpent !== undefined && (
            <Stat label='Total spent' value={money(customer.totalSpent)} />
          )}
          {avg !== undefined && successPct === undefined && (
            <Stat label='Avg order' value={money(avg)} />
          )}
        </div>
      )}
      {byStatus.length > 0 && (
        <div className='flex flex-wrap gap-1.5' aria-label='Orders by status'>
          {byStatus.map(([status, count]) => (
            <span
              key={status}
              className='rounded-full border px-2 py-0.5 text-[11px] text-muted-foreground'
            >
              {status} <b className='text-foreground'>{count}</b>
            </span>
          ))}
        </div>
      )}
      {(customer.deliveredOrders !== undefined ||
        customer.returnedOrders !== undefined ||
        customer.totalConversations !== undefined) && (
        <div className='grid grid-cols-3 gap-2'>
          {customer.deliveredOrders !== undefined && (
            <Stat
              label={`Delivered${ratio(customer.deliveredOrders, total)}`}
              value={String(customer.deliveredOrders)}
            />
          )}
          {customer.returnedOrders !== undefined && (
            <Stat
              label={`Returned${ratio(customer.returnedOrders, total)}`}
              value={String(customer.returnedOrders)}
            />
          )}
          {customer.totalConversations !== undefined && (
            <Stat label='Chats' value={String(customer.totalConversations)} />
          )}
        </div>
      )}

      {/* Delivery + recency */}
      {(customer.address || customer.lastOrderAt || customer.firstSeenAt) && (
        <div className='flex flex-col gap-1.5 rounded-[4px] border px-2.5 py-2 text-xs'>
          {customer.address && (
            <p className='flex items-start gap-1.5'>
              <MapPin className='mt-0.5 size-3.5 shrink-0 text-muted-foreground' aria-hidden />
              <span className='min-w-0'>{customer.address}</span>
            </p>
          )}
          {(customer.lastOrderAt || customer.firstOrderAt) && (
            <p className='text-muted-foreground'>
              {customer.lastOrderAt ? `Last order ${shortDate(customer.lastOrderAt)}` : ''}
              {customer.firstOrderAt
                ? `${customer.lastOrderAt ? ' · ' : ''}First ${shortDate(customer.firstOrderAt)}`
                : ''}
            </p>
          )}
          {customer.lastSeenAt && (
            <p className='text-muted-foreground'>Last chat {shortDate(customer.lastSeenAt)}</p>
          )}
        </div>
      )}

      {/* All accounts of this customer — same list from any of
          them; each account keeps its own conversation. */}
      {accounts.length > 0 && (
        <div className='min-w-0'>
          <p className='mb-1.5 text-xs font-semibold'>
            {bn ? 'অ্যাকাউন্টসমূহ' : 'Accounts'} ({accounts.length})
          </p>
          <ul className='flex flex-col gap-1'>
            {accounts.map((account) => (
              <li key={account.conversationId}>
                <button
                  type='button'
                  disabled={account.isCurrent}
                  onClick={() => openAccount(account)}
                  className='flex w-full items-center gap-2 rounded-[4px] border px-2 py-1.5 text-left text-xs enabled:hover:bg-muted/60 disabled:cursor-default'
                >
                  <CustomerAvatar
                    name={account.customerName ?? customer.name}
                    profilePictureUrl={account.profilePictureUrl}
                    avatarSeed={account.avatarSeed ?? account.conversationId}
                    className='size-7 shrink-0'
                  />
                  <span className='min-w-0 flex-1'>
                    <span className='block truncate font-medium'>
                      {account.customerName || customer.name}
                      {account.isCurrent
                        ? bn
                          ? ' · এই চ্যাট'
                          : ' · this chat'
                        : ''}
                    </span>
                    <span className='block truncate text-[11px] text-muted-foreground'>
                      {[
                        channelLabel(account.channel),
                        account.entityUsername
                          ? `@${account.entityUsername}`
                          : account.entityName || account.accountName,
                        account.customerPhone,
                        !account.linked
                          ? bn
                            ? 'লিংক করা নয়'
                            : 'not linked'
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </span>
                  {Boolean(account.unreadCount) && (
                    <span className='shrink-0 rounded-full bg-primary px-1.5 text-[11px] font-semibold text-primary-foreground'>
                      {account.unreadCount}
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Link / unlink this account */}
      {conversationId && (
        <div className='flex flex-col gap-1.5'>
          {customer.matchedBy === 'phone' && customer.customerId && (
            <button
              type='button'
              disabled={identityBusy}
              onClick={() =>
                runIdentity(
                  () =>
                    linkInboxCustomer(conversationId, {
                      customerId: customer.customerId as string,
                    }),
                  bn ? 'কাস্টমারের সঙ্গে লিংক হয়েছে' : 'Linked to customer',
                )
              }
              className='inline-flex items-center gap-1.5 rounded-[4px] border px-2 py-1.5 text-xs font-medium hover:bg-muted/60 disabled:opacity-50'
            >
              <Link2 className='size-3.5' aria-hidden />
              {bn
                ? `ফোন মিলেছে — ${customer.name}-এর সঙ্গে লিংক করুন`
                : `Phone matches ${customer.name} — link this account`}
            </button>
          )}
          <div className='flex flex-wrap gap-1.5'>
            <button
              type='button'
              disabled={identityBusy}
              onClick={() => setLinkOpen((v) => !v)}
              className='inline-flex items-center gap-1.5 rounded-[4px] border px-2 py-1.5 text-xs font-medium hover:bg-muted/60 disabled:opacity-50'
            >
              <Link2 className='size-3.5' aria-hidden />
              {customer.linked
                ? bn
                  ? 'অন্য অ্যাকাউন্ট লিংক করুন'
                  : 'Link another account'
                : bn
                  ? 'কাস্টমারের সঙ্গে লিংক করুন'
                  : 'Link to customer'}
            </button>
            {!customer.linked && !customer.customerId && (
              <button
                type='button'
                disabled={identityBusy}
                onClick={() => {
                  const current = accounts.find((a) => a.isCurrent)
                  setCreateName(current?.customerName || customer.name || '')
                  setCreatePhone(current?.customerPhone || customer.phone || '')
                  setCreateOpen(true)
                }}
                className='inline-flex items-center gap-1.5 rounded-[4px] border px-2 py-1.5 text-xs font-medium hover:bg-muted/60 disabled:opacity-50'
              >
                <UserPlus className='size-3.5' aria-hidden />
                {bn ? 'নতুন কাস্টমার' : 'New customer'}
              </button>
            )}
            {customer.linked && (
              <button
                type='button'
                disabled={identityBusy}
                onClick={() =>
                  runIdentity(
                    () => unlinkInboxCustomer(conversationId),
                    bn ? 'এই অ্যাকাউন্ট আনলিংক হয়েছে' : 'This account unlinked',
                  )
                }
                className='inline-flex items-center gap-1.5 rounded-[4px] border px-2 py-1.5 text-xs font-medium hover:bg-muted/60 disabled:opacity-50'
              >
                <Unlink className='size-3.5' aria-hidden />
                {bn ? 'আনলিংক' : 'Unlink'}
              </button>
            )}
          </div>
          {linkOpen && (
            <LinkSearch
              bn={bn}
              busy={identityBusy}
              excludeConversationId={conversationId}
              onPickCustomer={(id) =>
                runIdentity(
                  () => linkInboxCustomer(conversationId, { customerId: id }),
                  bn ? 'কাস্টমারের সঙ্গে লিংক হয়েছে' : 'Linked to customer',
                )
              }
              onPickConversation={(id) =>
                runIdentity(
                  () =>
                    linkInboxCustomer(conversationId, { conversationId: id }),
                  bn ? 'অ্যাকাউন্ট লিংক হয়েছে' : 'Accounts linked',
                )
              }
            />
          )}
        </div>
      )}

      {/* Recent orders — limited, See all expands; tap opens detail. */}
      {customer.recentOrders.length > 0 && (
        <div className='min-w-0'>
          <div className='mb-1.5 flex items-center justify-between gap-2'>
            <p className='text-xs font-semibold'>Recent orders</p>
            {customer.recentOrders.length > RECENT_LIMIT && (
              <Button
                size='sm'
                variant='ghost'
                className='h-6 px-1.5 text-[11px]'
                aria-expanded={showAllOrders}
                onClick={() => setShowAllOrders((v) => !v)}
              >
                {showAllOrders ? 'Show less' : 'See all'}
                <ChevronDown
                  className={`size-3 transition-transform ${showAllOrders ? 'rotate-180' : ''}`}
                  aria-hidden
                />
              </Button>
            )}
          </div>
          <ul className='flex flex-col gap-1'>
            {visibleOrders.map((order) => {
              const trackable = (order.dispatches ?? []).filter(
                (d) => d.trackingUrl,
              )
              return (
                <li
                  key={order.id || order.label}
                  className='flex items-center gap-1 rounded-[4px] border px-2 py-1.5 text-xs'
                >
                  <Link
                    to='/op/orders/$id'
                    params={{ id: order.id }}
                    className='flex min-w-0 flex-1 items-center justify-between gap-2 hover:text-primary'
                    aria-label={`Open order ${order.label}`}
                  >
                    <span className='min-w-0'>
                      <span className='block truncate font-medium'>{order.label}</span>
                      <span className='block text-[11px] text-muted-foreground'>
                        {shortDate(order.createdAt)}
                      </span>
                    </span>
                    <span className='flex shrink-0 items-center gap-2 text-muted-foreground'>
                      {order.status && <span>{order.status}</span>}
                      {order.total !== undefined && (
                        <span className='font-medium text-foreground'>
                          {money(order.total)}
                        </span>
                      )}
                    </span>
                  </Link>
                  {conversationId && trackable.length > 0 && (
                    <Button
                      size='sm'
                      variant='ghost'
                      className='h-7 shrink-0 px-1.5 text-[11px]'
                      disabled={sendTracking.isPending}
                      aria-label={
                        trackable.length > 1
                          ? `Choose dispatch to send tracking for ${order.label}`
                          : `Send tracking link for ${order.label} to customer`
                      }
                      title={
                        trackable.length > 1
                          ? 'Send tracking — choose dispatch'
                          : 'Send tracking link to customer'
                      }
                      onClick={() => onSendTracking(order)}
                    >
                      <Send className='size-3.5' aria-hidden />
                      <span className='hidden sm:inline'>Tracking</span>
                    </Button>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      )}

      {/* Courier history by phone — same card as order detail. */}
      {customer.phone && (
        <CourierCustomerHistoryCard phone={customer.phone} defaultOpen={false} />
      )}

      {/* Response experience — deliberately last / low
          priority (Boss 2027-01-01), below orders + courier. */}
      <ResponseExperience stats={responseTime} />

      <Link
        to='/op/orders'
        className='inline-flex items-center gap-1 text-xs font-medium text-primary-ink hover:underline'
      >
        View order history
        <ExternalLink className='size-3' aria-hidden />
      </Link>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className='sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>{bn ? 'নতুন কাস্টমার' : 'New customer'}</DialogTitle>
          </DialogHeader>
          <form
            className='flex flex-col gap-3'
            onSubmit={(e) => {
              e.preventDefault()
              if (!conversationId) return
              const digits = createPhone.replace(/[^0-9+]/g, '')
              const local = digits.startsWith('+880')
                ? `0${digits.slice(4)}`
                : digits.startsWith('880')
                  ? `0${digits.slice(3)}`
                  : digits
              if (!createName.trim() || !/^01[3-9]\d{8}$/.test(local)) {
                toast.error(
                  bn
                    ? 'নাম ও সঠিক মোবাইল নম্বর দিন'
                    : 'Enter the name and a valid mobile number',
                )
                return
              }
              setCreateOpen(false)
              runIdentity(
                () =>
                  linkInboxCustomer(conversationId, {
                    create: true,
                    name: createName.trim(),
                    phone: createPhone.trim(),
                  }),
                bn ? 'কাস্টমার তৈরি ও লিংক হয়েছে' : 'Customer created and linked',
              )
            }}
          >
            <label className='flex flex-col gap-1 text-xs font-medium'>
              {bn ? 'কাস্টমারের নাম' : 'Customer name'}
              <input
                value={createName}
                onChange={(e) => setCreateName(e.target.value)}
                required
                className='rounded-[4px] border bg-background px-2.5 py-2 text-sm font-normal'
              />
            </label>
            <label className='flex flex-col gap-1 text-xs font-medium'>
              {bn ? 'মোবাইল নম্বর' : 'Mobile number'}
              <input
                value={createPhone}
                onChange={(e) => setCreatePhone(e.target.value)}
                required
                inputMode='tel'
                placeholder='01XXXXXXXXX'
                className='rounded-[4px] border bg-background px-2.5 py-2 text-sm font-normal'
              />
            </label>
            <Button type='submit' disabled={identityBusy}>
              <UserPlus className='size-4' aria-hidden />
              {bn ? 'কাস্টমার তৈরি করুন' : 'Create customer'}
            </Button>
          </form>
        </DialogContent>
      </Dialog>

      {/* Multiple dispatches: choose which tracking link to send. */}
      <Dialog
        open={!!chooseFor}
        onOpenChange={(open) => {
          if (!open) setChooseFor(null)
        }}
      >
        <DialogContent className='sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>
              Send tracking — {chooseFor?.label}
            </DialogTitle>
          </DialogHeader>
          <p className='text-xs text-muted-foreground'>
            This order has several dispatches. Choose the one whose
            tracking link goes to the customer.
          </p>
          <ul className='flex flex-col gap-1.5'>
            {(chooseFor?.dispatches ?? [])
              .filter((d) => d.trackingUrl)
              .map((dispatch) => (
                <li key={dispatch.id}>
                  <button
                    type='button'
                    className='flex w-full items-center justify-between gap-2 rounded-[4px] border px-2.5 py-2 text-left text-sm hover:bg-muted disabled:opacity-50'
                    disabled={sendTracking.isPending}
                    onClick={() =>
                      chooseFor &&
                      sendTracking.mutate({ order: chooseFor, dispatch })
                    }
                  >
                    <span className='min-w-0'>
                      <span className='block truncate font-medium'>
                        {courierLabel(dispatch.courier)}
                        {dispatch.trackingCode
                          ? ` · ${dispatch.trackingCode}`
                          : ''}
                      </span>
                      <span className='block truncate text-[11px] text-muted-foreground'>
                        {dispatch.courierStatus || dispatch.status || ''}
                        {dispatch.createdAt
                          ? ` · ${shortDate(dispatch.createdAt)}`
                          : ''}
                      </span>
                    </span>
                    <Send className='size-3.5 shrink-0 text-muted-foreground' aria-hidden />
                  </button>
                </li>
              ))}
          </ul>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/** Search customers + other accounts (same platform included) to
 * link this account to the same person. */
function LinkSearch({
  bn,
  busy,
  excludeConversationId,
  onPickCustomer,
  onPickConversation,
}: {
  bn: boolean
  busy: boolean
  excludeConversationId: string
  onPickCustomer: (id: string) => void
  onPickConversation: (id: string) => void
}) {
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<CustomerSearchResult | null>(null)
  useEffect(() => {
    if (query.trim().length < 2) {
      setResult(null)
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      searchInboxCustomers(query.trim(), excludeConversationId)
        .then((r) => {
          if (!cancelled) setResult(r)
        })
        .catch(() => {
          if (!cancelled) setResult({ customers: [], conversations: [] })
        })
    }, 300)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [query, excludeConversationId])
  return (
    <div className='flex flex-col gap-1.5 rounded-[4px] border p-2'>
      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={
          bn ? 'নাম, ফোন বা অ্যাকাউন্ট খুঁজুন' : 'Search name, phone or account'
        }
        className='w-full rounded-[4px] border bg-background px-2 py-1.5 text-xs outline-none focus:ring-1 focus:ring-primary'
      />
      {result && result.customers.length === 0 && result.conversations.length === 0 && (
        <p className='text-xs text-muted-foreground'>
          {bn ? 'কিছু পাওয়া যায়নি' : 'Nothing found'}
        </p>
      )}
      {result?.customers.map((c) => (
        <button
          key={`customer-${c.id}`}
          type='button'
          disabled={busy}
          onClick={() => onPickCustomer(c.id)}
          className='rounded-[4px] px-2 py-1.5 text-left text-xs hover:bg-muted/60 disabled:opacity-50'
        >
          <span className='block truncate font-medium'>{c.name || c.phone}</span>
          <span className='block truncate text-[11px] text-muted-foreground'>
            {[
              bn ? 'কাস্টমার' : 'Customer',
              c.phone,
              c.totalConversations
                ? bn
                  ? `${c.totalConversations}টি অ্যাকাউন্ট`
                  : `${c.totalConversations} accounts`
                : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </button>
      ))}
      {result?.conversations.map((a) => (
        <button
          key={`conversation-${a.conversationId}`}
          type='button'
          disabled={busy}
          onClick={() => onPickConversation(a.conversationId)}
          className='rounded-[4px] px-2 py-1.5 text-left text-xs hover:bg-muted/60 disabled:opacity-50'
        >
          <span className='block truncate font-medium'>
            {a.customerName || a.customerPhone || a.conversationId}
          </span>
          <span className='block truncate text-[11px] text-muted-foreground'>
            {[
              channelLabel(a.channel),
              a.entityUsername ? `@${a.entityUsername}` : a.entityName || a.accountName,
              a.customerPhone,
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </button>
      ))}
    </div>
  )
}
