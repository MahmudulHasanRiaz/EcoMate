import { useState } from 'react'
import { format } from 'date-fns'
import { Search, Shield, ShieldOff, Ban, Plus } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { useBlockedEntries, useBlockEntryMutations } from './hooks'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger,
} from '@/components/ui/dialog'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { toast } from 'sonner'
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip'
import { useAdminLanguage } from '@/lib/language'

type FilterType = 'all' | 'ip' | 'phone' | 'active' | 'whitelisted'

export function BlockedListPage() {
  // Bangla labels are rendered directly (not left to the DOM translation
  // layer): the word-level fallback mangled this page ("Block টাইপ",
  // "ব্লক করা At", "না ব্লক করা আইটেম…") and left the title/tabs/search
  // in English (Boss screenshot, 2026-12-15).
  const { language } = useAdminLanguage()
  const bn = language === 'bn'
  const t = {
    title: bn ? 'ব্লক করা আইটেম' : 'Blocked Items',
    search: bn ? 'আইপি বা ফোন খুঁজুন…' : 'Search IP or phone...',
    blockIp: bn ? 'আইপি ব্লক' : 'Block IP',
    blockPhone: bn ? 'ফোন ব্লক' : 'Block Phone',
    blockIpTitle: bn ? 'আইপি অ্যাড্রেস ব্লক করুন' : 'Block IP Address',
    blockPhoneTitle: bn ? 'ফোন নাম্বার ব্লক করুন' : 'Block Phone Number',
    ipAddress: bn ? 'আইপি অ্যাড্রেস' : 'IP Address',
    phoneNumber: bn ? 'ফোন নাম্বার' : 'Phone Number',
    reason: bn ? 'কারণ' : 'Reason',
    reasonIp: bn ? 'সন্দেহজনক অ্যাক্টিভিটি' : 'Suspicious activity',
    reasonPhone: bn ? 'অর্ডার অপব্যবহার' : 'Order abuse',
    all: bn ? 'সব' : 'All',
    ips: bn ? 'আইপি' : 'IPs',
    phones: bn ? 'ফোন' : 'Phones',
    active: bn ? 'অ্যাক্টিভ' : 'Active',
    whitelisted: bn ? 'হোয়াইটলিস্ট করা' : 'Whitelisted',
    type: bn ? 'টাইপ' : 'Type',
    value: bn ? 'ভ্যালু' : 'Value',
    blockType: bn ? 'ব্লকের টাইপ' : 'Block Type',
    blockedAt: bn ? 'ব্লক করার সময়' : 'Blocked At',
    blockedBy: bn ? 'কে ব্লক করেছে' : 'Blocked By',
    auto: bn ? 'অটো' : 'Auto',
    wl: bn ? 'হোয়াইটলিস্ট' : 'WL',
    actions: bn ? 'অ্যাকশন' : 'Actions',
    empty: bn ? 'কোনো ব্লক করা আইটেম পাওয়া যায়নি' : 'No blocked items found',
    full: bn ? 'পুরো ব্লক' : 'Full',
    orderOnly: bn ? 'শুধু অর্ডার' : 'Order',
    yes: bn ? 'হ্যাঁ' : 'Yes',
    no: bn ? 'না' : 'No',
    unblock: bn ? 'আনব্লক করুন' : 'Unblock',
    addWl: bn ? 'হোয়াইটলিস্টে যোগ করুন' : 'Add to whitelist',
    removeWl: bn ? 'হোয়াইটলিস্ট থেকে সরান' : 'Remove from whitelist',
    ipBlocked: bn ? 'আইপি ব্লক করা হয়েছে' : 'IP blocked',
    phoneBlocked: bn ? 'ফোন ব্লক করা হয়েছে' : 'Phone blocked',
    blockFailed: bn ? 'ব্লক করা যায়নি' : 'Failed to block',
    unblocked: bn ? 'আনব্লক করা হয়েছে' : 'Unblocked',
    unblockFailed: bn ? 'আনব্লক করা যায়নি' : 'Failed to unblock',
    wlToggled: bn ? 'হোয়াইটলিস্ট বদলানো হয়েছে' : 'Whitelist toggled',
    wlFailed: bn ? 'হোয়াইটলিস্ট বদলানো যায়নি' : 'Failed to toggle whitelist',
  }

  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<FilterType>('all')
  const { data: entries, isLoading } = useBlockedEntries(filter === 'all' || filter === 'active' || filter === 'whitelisted' ? undefined : filter, search || undefined)
  const mut = useBlockEntryMutations()
  const [blockDialog, setBlockDialog] = useState<'ip' | 'phone' | null>(null)
  const [newValue, setNewValue] = useState('')
  const [newReason, setNewReason] = useState('')

  const filtered = entries?.filter(e => {
    if (filter === 'active') return e.isActive
    if (filter === 'whitelisted') return e.whitelisted
    return true
  }) || []

  const handleBlock = () => {
    if (!blockDialog || !newValue.trim()) return
    mut.create.mutate(
      { type: blockDialog, value: newValue.trim(), reason: newReason || undefined },
      {
        onSuccess: () => {
          toast.success(blockDialog === 'ip' ? t.ipBlocked : t.phoneBlocked)
          setBlockDialog(null)
          setNewValue('')
          setNewReason('')
        },
        onError: () => toast.error(t.blockFailed),
      }
    )
  }

  const handleUnblock = (type: string, id: string) => {
    mut.unblock.mutate({ type, id }, {
      onSuccess: () => toast.success(t.unblocked),
      onError: () => toast.error(t.unblockFailed),
    })
  }

  const handleWhitelist = (type: string, id: string) => {
    mut.whitelist.mutate({ type, id }, {
      onSuccess: () => toast.success(t.wlToggled),
      onError: () => toast.error(t.wlFailed),
    })
  }

  const tabs: { key: FilterType; label: string }[] = [
    { key: 'all', label: t.all },
    { key: 'ip', label: t.ips },
    { key: 'phone', label: t.phones },
    { key: 'active', label: t.active },
    { key: 'whitelisted', label: t.whitelisted },
  ]

  return (
    <>
      <Header fixed>
        {/* Mobile: search shrinks, both block buttons stay fully visible.
            The old fixed w-64 search pushed "Block IP" off-screen. */}
        <div className='me-auto flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2'>
          <div className='relative min-w-0 flex-1 sm:max-w-64'>
            <Search className='absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground' />
            <Input
              placeholder={t.search}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className='h-9 w-full pl-8'
            />
          </div>
          <Dialog open={blockDialog === 'ip'} onOpenChange={(o) => { setBlockDialog(o ? 'ip' : null); if (!o) { setNewValue(''); setNewReason('') } }}>
            <DialogTrigger asChild>
              <Button variant='outline' size='sm' className='shrink-0 px-2 sm:px-3' onClick={() => setBlockDialog('ip')}>
                <Plus className='h-4 w-4 sm:mr-1' /> {t.blockIp}
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader><DialogTitle>{t.blockIpTitle}</DialogTitle></DialogHeader>
              <div className='space-y-3'>
                <div>
                  <Label>{t.ipAddress}</Label>
                  <Input placeholder='192.168.1.1' value={newValue} onChange={(e) => setNewValue(e.target.value)} />
                </div>
                <div>
                  <Label>{t.reason}</Label>
                  <Input placeholder={t.reasonIp} value={newReason} onChange={(e) => setNewReason(e.target.value)} />
                </div>
                <Button onClick={handleBlock} disabled={!newValue.trim() || mut.create.isPending}>
                  {mut.create.isPending ? <EcoMateLoader size='sm' className='mr-1 text-white dark:text-white' /> : <Ban className='h-4 w-4 mr-1' />}
                  {t.blockIp}
                </Button>
              </div>
            </DialogContent>
          </Dialog>
          <Dialog open={blockDialog === 'phone'} onOpenChange={(o) => { setBlockDialog(o ? 'phone' : null); if (!o) { setNewValue(''); setNewReason('') } }}>
            <DialogTrigger asChild>
              <Button variant='outline' size='sm' className='shrink-0 px-2 sm:px-3' onClick={() => setBlockDialog('phone')}>
                <Plus className='h-4 w-4 sm:mr-1' /> {t.blockPhone}
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader><DialogTitle>{t.blockPhoneTitle}</DialogTitle></DialogHeader>
              <div className='space-y-3'>
                <div>
                  <Label>{t.phoneNumber}</Label>
                  <Input placeholder='017XXXXXXXX' value={newValue} onChange={(e) => setNewValue(e.target.value)} />
                </div>
                <div>
                  <Label>{t.reason}</Label>
                  <Input placeholder={t.reasonPhone} value={newReason} onChange={(e) => setNewReason(e.target.value)} />
                </div>
                <Button onClick={handleBlock} disabled={!newValue.trim() || mut.create.isPending}>
                  {mut.create.isPending ? <EcoMateLoader size='sm' className='mr-1 text-white dark:text-white' /> : <Ban className='h-4 w-4 mr-1' />}
                  {t.blockPhone}
                </Button>
              </div>
            </DialogContent>
          </Dialog>
        </div>
      </Header>

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <h2 className='text-xl font-bold tracking-tight sm:text-2xl'>{t.title}</h2>

        <div className='-mx-1 flex items-center gap-1.5 overflow-x-auto px-1 pb-1 sm:gap-2'>
          {tabs.map(tab => (
            <Button
              key={tab.key}
              variant={filter === tab.key ? 'default' : 'ghost'}
              size='sm'
              className='shrink-0'
              onClick={() => setFilter(tab.key)}
            >
              {tab.label}
            </Button>
          ))}
        </div>

        {isLoading ? (
          <div className='flex justify-center py-12'>
            <EcoMateLoader size='lg' />
          </div>
        ) : (
          <div className='overflow-hidden rounded-[4px] border'>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t.type}</TableHead>
                  <TableHead>{t.value}</TableHead>
                  <TableHead>{t.blockType}</TableHead>
                  {/* Secondary columns join from md up; on phones the
                      table fits the screen instead of cutting off. */}
                  <TableHead className='hidden md:table-cell'>{t.reason}</TableHead>
                  <TableHead>{t.blockedAt}</TableHead>
                  <TableHead className='hidden lg:table-cell'>{t.blockedBy}</TableHead>
                  <TableHead className='hidden md:table-cell'>{t.auto}</TableHead>
                  <TableHead>{t.active}</TableHead>
                  <TableHead className='hidden md:table-cell'>{t.wl}</TableHead>
                  <TableHead className='w-20 sm:w-32'>{t.actions}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={10} className='py-8 text-center text-muted-foreground'>
                      {t.empty}
                    </TableCell>
                  </TableRow>
                ) : filtered.map((entry) => (
                  <TableRow key={`${entry.entryType}-${entry.id}`}>
                    <TableCell>
                      <Badge variant='outline' className='text-xs uppercase'>
                        {bn ? (entry.entryType === 'ip' ? 'আইপি' : 'ফোন') : entry.entryType}
                      </Badge>
                    </TableCell>
                    <TableCell className='max-w-[110px] truncate font-mono text-xs sm:max-w-[180px]' title={entry.value} data-no-translate>
                      {entry.value}
                    </TableCell>
                    <TableCell>
                      <Badge variant={entry.blockType === 'full' ? 'destructive' : 'secondary'} className='text-xs'>
                        {entry.blockType === 'full' ? t.full : t.orderOnly}
                      </Badge>
                    </TableCell>
                    <TableCell className='hidden max-w-[200px] truncate text-xs text-muted-foreground md:table-cell' title={entry.reason || ''} data-no-translate>
                      {entry.reason || '-'}
                    </TableCell>
                    <TableCell className='text-nowrap text-xs'>
                      {format(new Date(entry.blockedAt), 'MMM d, HH:mm')}
                    </TableCell>
                    <TableCell className='hidden text-xs lg:table-cell' data-no-translate>{entry.blockedBy || '-'}</TableCell>
                    <TableCell className='hidden md:table-cell'>
                      {entry.autoBlocked ? <Badge variant='outline' className='text-xs text-amber-600'>{t.auto}</Badge> : '-'}
                    </TableCell>
                    <TableCell>
                      <Badge variant={entry.isActive ? 'default' : 'secondary'} className='text-xs'>
                        {entry.isActive ? t.yes : t.no}
                      </Badge>
                    </TableCell>
                    <TableCell className='hidden md:table-cell'>
                      {entry.whitelisted ? (
                        <Shield className='h-4 w-4 text-green-500' />
                      ) : '-'}
                    </TableCell>
                    <TableCell>
                      <div className='flex items-center gap-1'>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              variant='ghost'
                              size='icon'
                              className='h-7 w-7'
                              onClick={() => handleUnblock(entry.entryType, entry.id)}
                              disabled={!entry.isActive || mut.unblock.isPending}
                              aria-label={t.unblock}
                            >
                              <ShieldOff className='h-3.5 w-3.5' />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>{t.unblock}</TooltipContent>
                        </Tooltip>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              variant='ghost'
                              size='icon'
                              className='h-7 w-7'
                              onClick={() => handleWhitelist(entry.entryType, entry.id)}
                              disabled={mut.whitelist.isPending}
                              aria-label={entry.whitelisted ? t.removeWl : t.addWl}
                            >
                              <Shield className={`h-3.5 w-3.5 ${entry.whitelisted ? 'text-green-500' : 'text-muted-foreground'}`} />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>
                            {entry.whitelisted ? t.removeWl : t.addWl}
                          </TooltipContent>
                        </Tooltip>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Main>
    </>
  )
}
