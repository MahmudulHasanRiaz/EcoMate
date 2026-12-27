import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Download, FileSpreadsheet, FileText } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { accountingApi } from './api'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { GlobalSearchBar } from '@/components/global-search-bar'
import { ThemeSwitch } from '@/components/theme-switch'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { Table, TableHeader, TableRow, TableHead, TableBody, TableCell } from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { PageInfo } from '@/components/page-info'
import { QueryError } from '@/components/query-error'
import { formatDate as formatDateLib, formatMoney } from '@/lib/format'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { downloadCsv, toCsv } from '@/lib/csv'
import { toDhakaDateString } from '@/lib/dhaka-time'
import { periodLabel, pickDefaultPeriod } from './api'

function formatCurrency(amount: number) {
  return formatMoney(amount, 2)
}

function formatDate(dateStr: string) {
  return formatDateLib(dateStr)
}

function ExportButton({ filename, headers, rows }: { filename: string; headers: string[]; rows: (string | number)[][] }) {
  return (
    <Button variant='outline' size='sm' className='h-8 text-xs' disabled={rows.length === 0}
      onClick={() => downloadCsv(filename, toCsv(headers, rows))}>
      <Download className='me-1 h-3.5 w-3.5' aria-hidden /> Export
    </Button>
  )
}

function TrialBalanceTab({ periodId }: { periodId: string }) {
  const [search, setSearch] = useState('')
  const { data, isLoading, error } = useQuery({
    queryKey: ['trial-balance', periodId],
    queryFn: () => accountingApi.trialBalance(periodId).then(r => r.data),
    enabled: !!periodId,
  })

  if (!periodId) {
    return (
      <div className='flex flex-col items-center justify-center py-12 text-muted-foreground'>
        <FileSpreadsheet className='h-10 w-10 mb-2' />
        <p>Select a period to view trial balance</p>
      </div>
    )
  }

  if (isLoading) {
    return <div className='flex justify-center py-12'><EcoMateLoader size='md' /></div>
  }

  if (error) {
    return <div className='text-center py-8 text-destructive'>Error loading trial balance</div>
  }

  const allRows = data?.accounts || []
  const q = search.trim().toLowerCase()
  const rows = q
    ? allRows.filter((r) => `${r.account_code} ${r.account_name} ${r.type}`.toLowerCase().includes(q))
    : allRows
  const totalDebit = data?.totalDebit || 0
  const totalCredit = data?.totalCredit || 0

  return (
    <div className='space-y-4'>
      <div className='flex flex-wrap items-center gap-2'>
        <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder='Search accounts…'
          aria-label='Search trial balance accounts' className='h-8 w-64 text-xs' />
        <ExportButton filename='trial-balance.csv' headers={['Account Code', 'Account Name', 'Type', 'Debit', 'Credit']}
          rows={rows.map((r) => [r.account_code, r.account_name, r.type, parseFloat(r.total_debit) || 0, parseFloat(r.total_credit) || 0])} />
      </div>
      <Card className='chart-card rounded-[4px]'>
        <CardContent className='p-0'>
          <Table className='dash-table'>
            <TableHeader>
              <TableRow>
                <TableHead>Account Code</TableHead>
                <TableHead>Account Name</TableHead>
                <TableHead>Type</TableHead>
                <TableHead className='text-right'>Debit</TableHead>
                <TableHead className='text-right'>Credit</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className='text-center py-8 text-muted-foreground'>No data</TableCell>
                </TableRow>
              ) : (
                rows.map((row, i) => (
                  <TableRow key={row.account_id || i}>
                    <TableCell className='font-mono text-xs'>{row.account_code}</TableCell>
                    <TableCell>{row.account_name}</TableCell>
                    <TableCell>
                      <Badge variant='secondary' className='text-xs'>{row.type}</Badge>
                    </TableCell>
                    <TableCell className='text-right font-mono'>{formatCurrency(parseFloat(row.total_debit) || 0)}</TableCell>
                    <TableCell className='text-right font-mono'>{formatCurrency(parseFloat(row.total_credit) || 0)}</TableCell>
                  </TableRow>
                ))
              )}
              <TableRow className='border-t-2 font-medium'>
                <TableCell colSpan={3}>Total</TableCell>
                <TableCell className='text-right font-mono'>{formatCurrency(totalDebit)}</TableCell>
                <TableCell className='text-right font-mono'>{formatCurrency(totalCredit)}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </CardContent>
      </Card>
      {Math.abs(totalDebit - totalCredit) < 0.005 ? (
        <p className='text-sm text-success text-center'>Trial balance is balanced.</p>
      ) : (
        <p className='text-sm text-destructive text-center'>Trial balance is unbalanced!</p>
      )}
    </div>
  )
}

function ProfitLossTab({ periodId }: { periodId: string }) {
  const { data, isLoading } = useQuery({
    queryKey: ['profit-loss', periodId],
    queryFn: () => accountingApi.profitAndLoss(periodId).then(r => r.data),
    enabled: !!periodId,
  })

  if (!periodId) {
    return (
      <div className='flex flex-col items-center justify-center py-12 text-muted-foreground'>
        <FileSpreadsheet className='h-10 w-10 mb-2' />
        <p>Select a period to view profit & loss</p>
      </div>
    )
  }

  if (isLoading) {
    return <div className='flex justify-center py-12'><EcoMateLoader size='md' /></div>
  }

  const income = data?.incomeAccounts || []
  const expenses = data?.expenseAccounts || []
  const totalIncome = data?.totalIncome || 0
  const totalExpense = data?.totalExpense || 0
  const netProfit = data?.netProfit || 0

  return (
    <div className='space-y-4'>
      <div className='flex justify-end'>
        <ExportButton filename='profit-and-loss.csv' headers={['Section', 'Account', 'Amount']}
          rows={[
            ...income.map((r) => ['Income', r.account_name, Math.abs(Number(r.balance) || 0)] as (string | number)[]),
            ...expenses.map((r) => ['Expenses', r.account_name, Math.abs(Number(r.balance) || 0)] as (string | number)[]),
            ['Net', netProfit >= 0 ? 'Profit' : 'Loss', netProfit],
          ]} />
      </div>
      <Card className='chart-card rounded-[4px]'>
        <CardHeader><CardTitle className='text-base'>Income</CardTitle></CardHeader>
        <CardContent className='p-0'>
          <Table className='dash-table'>
            <TableHeader>
              <TableRow>
                <TableHead>Account</TableHead>
                <TableHead className='text-right'>Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {income.length === 0 ? (
                <TableRow><TableCell colSpan={2} className='text-center py-4 text-muted-foreground'>No income accounts</TableCell></TableRow>
              ) : (
                income.map((row, i) => (
                  <TableRow key={i}>
                    <TableCell>{row.account_name}</TableCell>
                    <TableCell className='text-right font-mono'>{formatCurrency(Math.abs(Number(row.balance) || 0))}</TableCell>
                  </TableRow>
                ))
              )}
              <TableRow className='border-t-2 font-medium'>
                <TableCell>Total Income</TableCell>
                <TableCell className='text-right font-mono'>{formatCurrency(totalIncome)}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card className='chart-card rounded-[4px]'>
        <CardHeader><CardTitle className='text-base'>Expenses</CardTitle></CardHeader>
        <CardContent className='p-0'>
          <Table className='dash-table'>
            <TableHeader>
              <TableRow>
                <TableHead>Account</TableHead>
                <TableHead className='text-right'>Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {expenses.length === 0 ? (
                <TableRow><TableCell colSpan={2} className='text-center py-4 text-muted-foreground'>No expense accounts</TableCell></TableRow>
              ) : (
                expenses.map((row, i) => (
                  <TableRow key={i}>
                    <TableCell>{row.account_name}</TableCell>
                    <TableCell className='text-right font-mono'>{formatCurrency(Math.abs(Number(row.balance) || 0))}</TableCell>
                  </TableRow>
                ))
              )}
              <TableRow className='border-t-2 font-medium'>
                <TableCell>Total Expenses</TableCell>
                <TableCell className='text-right font-mono'>{formatCurrency(totalExpense)}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card className={netProfit >= 0 ? 'chart-card rounded-[4px] border-success/30' : 'chart-card rounded-[4px] border-danger/30'}>
        <CardContent className='py-4'>
          <div className='flex justify-between items-center'>
            <span className='font-semibold text-lg'>Net {netProfit >= 0 ? 'Profit' : 'Loss'}</span>
            <span className={`font-bold text-lg font-mono ${netProfit >= 0 ? 'text-success' : 'text-destructive'}`}>
              {formatCurrency(netProfit)}
            </span>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

function BalanceSheetTab({ periodId }: { periodId: string }) {
  const { data, isLoading } = useQuery({
    queryKey: ['balance-sheet', periodId],
    queryFn: () => accountingApi.balanceSheet(periodId).then(r => r.data),
    enabled: !!periodId,
  })

  if (!periodId) {
    return (
      <div className='flex flex-col items-center justify-center py-12 text-muted-foreground'>
        <FileSpreadsheet className='h-10 w-10 mb-2' />
        <p>Select a period to view balance sheet</p>
      </div>
    )
  }

  if (isLoading) {
    return <div className='flex justify-center py-12'><EcoMateLoader size='md' /></div>
  }

  const assets = data?.assetAccounts || []
  const liabilities = data?.liabilityAccounts || []
  const equity = data?.equityAccounts || []
  const totalAssets = data?.totalAssets || 0
  const totalLiabilities = data?.totalLiabilities || 0
  const totalEquity = data?.totalEquity || 0

  return (
    <div className='space-y-4'>
      <div className='flex justify-end'>
        <ExportButton filename='balance-sheet.csv' headers={['Section', 'Account', 'Amount']}
          rows={[
            ...assets.map((r) => ['Assets', r.account_name, Math.abs(Number(r.balance) || 0)] as (string | number)[]),
            ...liabilities.map((r) => ['Liabilities', r.account_name, Math.abs(Number(r.balance) || 0)] as (string | number)[]),
            ...equity.map((r) => ['Equity', r.account_name, Math.abs(Number(r.balance) || 0)] as (string | number)[]),
          ]} />
      </div>
      <Card className='chart-card rounded-[4px]'>
        <CardHeader><CardTitle className='text-base'>Assets</CardTitle></CardHeader>
        <CardContent className='p-0'>
          <Table className='dash-table'>
            <TableHeader>
              <TableRow>
                <TableHead>Account</TableHead>
                <TableHead className='text-right'>Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {assets.length === 0 ? (
                <TableRow><TableCell colSpan={2} className='text-center py-4 text-muted-foreground'>No asset accounts</TableCell></TableRow>
              ) : (
                assets.map((row, i) => (
                  <TableRow key={i}>
                    <TableCell>{row.account_name}</TableCell>
                    <TableCell className='text-right font-mono'>{formatCurrency(Math.abs(Number(row.balance) || 0))}</TableCell>
                  </TableRow>
                ))
              )}
              <TableRow className='border-t-2 font-medium'>
                <TableCell>Total Assets</TableCell>
                <TableCell className='text-right font-mono'>{formatCurrency(totalAssets)}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card className='chart-card rounded-[4px]'>
        <CardHeader><CardTitle className='text-base'>Liabilities</CardTitle></CardHeader>
        <CardContent className='p-0'>
          <Table className='dash-table'>
            <TableHeader>
              <TableRow>
                <TableHead>Account</TableHead>
                <TableHead className='text-right'>Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {liabilities.length === 0 ? (
                <TableRow><TableCell colSpan={2} className='text-center py-4 text-muted-foreground'>No liability accounts</TableCell></TableRow>
              ) : (
                liabilities.map((row, i) => (
                  <TableRow key={i}>
                    <TableCell>{row.account_name}</TableCell>
                    <TableCell className='text-right font-mono'>{formatCurrency(Math.abs(Number(row.balance) || 0))}</TableCell>
                  </TableRow>
                ))
              )}
              <TableRow className='border-t-2 font-medium'>
                <TableCell>Total Liabilities</TableCell>
                <TableCell className='text-right font-mono'>{formatCurrency(totalLiabilities)}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card className='chart-card rounded-[4px]'>
        <CardHeader><CardTitle className='text-base'>Equity</CardTitle></CardHeader>
        <CardContent className='p-0'>
          <Table className='dash-table'>
            <TableHeader>
              <TableRow>
                <TableHead>Account</TableHead>
                <TableHead className='text-right'>Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {equity.length === 0 ? (
                <TableRow><TableCell colSpan={2} className='text-center py-4 text-muted-foreground'>No equity accounts</TableCell></TableRow>
              ) : (
                equity.map((row, i) => (
                  <TableRow key={i}>
                    <TableCell>{row.account_name}</TableCell>
                    <TableCell className='text-right font-mono'>{formatCurrency(Math.abs(Number(row.balance) || 0))}</TableCell>
                  </TableRow>
                ))
              )}
              <TableRow className='border-t-2 font-medium'>
                <TableCell>Total Equity</TableCell>
                <TableCell className='text-right font-mono'>{formatCurrency(totalEquity)}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card className='chart-card rounded-[4px] border-success/30'>
        <CardContent className='py-4'>
          <div className='flex justify-between items-center'>
            <span className='font-semibold'>Total Liabilities & Equity</span>
            <span className='font-bold font-mono'>{formatCurrency(totalLiabilities + totalEquity)}</span>
          </div>
          <div className='flex justify-between items-center mt-1 text-sm text-muted-foreground'>
            <span>Assets must equal Liabilities + Equity</span>
            <span className={Math.abs(totalAssets - (totalLiabilities + totalEquity)) < 0.005 ? 'text-success' : 'text-destructive'}>
              {Math.abs(totalAssets - (totalLiabilities + totalEquity)) < 0.005 ? 'Balanced' : 'Unbalanced'}
            </span>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

function AccountLedgerTab({ periodId, accountId: selectedAccountId }: { periodId: string; accountId: string }) {
  const [search, setSearch] = useState('')
  const { data, isLoading } = useQuery({
    queryKey: ['account-ledger', selectedAccountId, periodId],
    queryFn: () => accountingApi.accountLedger(selectedAccountId, periodId || undefined).then(r => r.data),
    enabled: !!selectedAccountId,
  })

  if (!selectedAccountId) {
    return (
      <div className='flex flex-col items-center justify-center py-12 text-muted-foreground'>
        <FileText className='h-10 w-10 mb-2' />
        <p>Select an account above to view ledger</p>
      </div>
    )
  }

  if (isLoading) {
    return <div className='flex justify-center py-12'><EcoMateLoader size='md' /></div>
  }

  const allEntries = data?.entries || []
  const q = search.trim().toLowerCase()
  const entries = q
    ? allEntries.filter((e) => `${e.entry.entryNo} ${e.entry.description} ${e.description ?? ''}`.toLowerCase().includes(q))
    : allEntries
  const totalDebit = data?.totalDebit || 0
  const totalCredit = data?.totalCredit || 0
  let runningBalance = 0

  return (
    <div className='space-y-4'>
      <div className='flex flex-wrap items-center justify-between gap-2 text-sm'>
        <span>
        <span className='text-muted-foreground'>Account:</span>{' '}
        <span className='font-medium'>{data?.account?.code} - {data?.account?.name}</span>
        <Badge variant='secondary' className='ml-2'>{data?.account?.type}</Badge>
        </span>
        <span className='flex items-center gap-2'>
        <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder='Search entries…'
          aria-label='Search ledger entries' className='h-8 w-52 text-xs' />
        <ExportButton filename='account-ledger.csv' headers={['Date', 'Entry No.', 'Description', 'Debit', 'Credit']}
          rows={entries.map((e) => [String(e.entry.entryDate).slice(0, 10), e.entry.entryNo, e.entry.description, e.debit, e.credit])} />
        </span>
      </div>

      <Card className='chart-card rounded-[4px]'>
        <CardContent className='p-0'>
          <Table className='dash-table'>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Entry No.</TableHead>
                <TableHead>Description</TableHead>
                <TableHead className='text-right'>Debit</TableHead>
                <TableHead className='text-right'>Credit</TableHead>
                <TableHead className='text-right'>Balance</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {entries.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className='text-center py-8 text-muted-foreground'>No entries found</TableCell>
                </TableRow>
              ) : (
                entries.map(entry => {
                  runningBalance += entry.debit - entry.credit
                  return (
                    <TableRow key={entry.id}>
                      <TableCell className='whitespace-nowrap'>{formatDate(entry.entry.entryDate)}</TableCell>
                      <TableCell className='font-mono text-xs'>{entry.entry.entryNo}</TableCell>
                      <TableCell>{entry.entry.description}</TableCell>
                      <TableCell className='text-right font-mono'>{entry.debit > 0 ? formatCurrency(entry.debit) : ''}</TableCell>
                      <TableCell className='text-right font-mono'>{entry.credit > 0 ? formatCurrency(entry.credit) : ''}</TableCell>
                      <TableCell className='text-right font-mono font-medium'>{formatCurrency(runningBalance)}</TableCell>
                    </TableRow>
                  )
                })
              )}
              <TableRow className='border-t-2 font-medium'>
                <TableCell colSpan={3}>Total</TableCell>
                <TableCell className='text-right font-mono'>{formatCurrency(totalDebit)}</TableCell>
                <TableCell className='text-right font-mono'>{formatCurrency(totalCredit)}</TableCell>
                <TableCell className='text-right font-mono'>{formatCurrency(totalDebit - totalCredit)}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  )
}

export function Reports() {
  const [selectedPeriodId, setSelectedPeriodId] = useState('')
  const [selectedLedgerAccountId, setSelectedLedgerAccountId] = useState('')

  const { data: periodsData } = useQuery({
    queryKey: ['periods'],
    queryFn: () => accountingApi.listFinancialPeriods({ perPage: 50 }).then(r => r.data),
  })

  const { data: accountsData, isLoading: accountsLoading, isError, refetch } = useQuery({
    queryKey: ['accounts-flat'],
    queryFn: () => accountingApi.listAllAccounts(),
  })

  const periods = Array.isArray(periodsData?.data) ? periodsData.data : []
  // Land on the current month, not an empty "Select period" wall.
  useEffect(() => {
    if (!selectedPeriodId && periods.length > 0) {
      const def = pickDefaultPeriod(periods, toDhakaDateString(new Date()))
      if (def) setSelectedPeriodId(def.id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [periodsData])
  const accountsList = Array.isArray(accountsData?.data) ? accountsData.data : []
  // Ledger lands on the first postable account instead of an empty picker.
  useEffect(() => {
    if (!selectedLedgerAccountId && accountsList.length > 0) {
      const first = accountsList.find((a) => !a.isGroup)
      if (first) setSelectedLedgerAccountId(first.id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountsData])

  return (
    <>
      <Header fixed>
        <GlobalSearchBar className='me-auto' />
        <ThemeSwitch />
        <ProfileDropdown />
      </Header>

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        {isError && <QueryError message='Failed to load accounting reports.' onRetry={() => refetch()} />}
        <div className='flex flex-wrap items-end justify-between gap-2'>
          <div className='flex items-center gap-1.5'>
            <h2 className='text-2xl font-bold tracking-tight'>Accounting Reports</h2>
            </div>
        </div>

        <div className='flex items-center gap-2'>
          <Select value={selectedPeriodId} onValueChange={setSelectedPeriodId}>
            <SelectTrigger className='w-[340px] max-w-full' aria-label='Accounting period'>
              <SelectValue placeholder='Select period' />
            </SelectTrigger>
            <SelectContent>
              {periods.map(p => (
                <SelectItem key={p.id} value={p.id}>{periodLabel(p)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <Tabs defaultValue='trial-balance'>
          <TabsList>
            <TabsTrigger value='trial-balance'>Trial Balance</TabsTrigger>
            <TabsTrigger value='profit-loss'>Profit & Loss</TabsTrigger>
            <TabsTrigger value='balance-sheet'>Balance Sheet</TabsTrigger>
            <TabsTrigger value='ledger'>Account Ledger</TabsTrigger>
          </TabsList>
          <TabsContent value='trial-balance' className='mt-4'>
            <TrialBalanceTab periodId={selectedPeriodId} />
          </TabsContent>
          <TabsContent value='profit-loss' className='mt-4'>
            <ProfitLossTab periodId={selectedPeriodId} />
          </TabsContent>
          <TabsContent value='balance-sheet' className='mt-4'>
            <BalanceSheetTab periodId={selectedPeriodId} />
          </TabsContent>
          <TabsContent value='ledger' className='mt-4'>
            <div className='mb-4'>
              <SearchableSelect
                triggerClassName='w-[350px]'
                value={selectedLedgerAccountId || undefined}
                onChange={v => setSelectedLedgerAccountId(v || '')}
                options={accountsList
                  .filter(a => !a.isGroup)
                  .map(a => ({ id: a.id, label: `${a.code} - ${a.name}`, subLabel: a.type }))}
                placeholder='Select account'
                searchPlaceholder='Search accounts…'
                emptyMessage='No accounts found'
                loading={accountsLoading}
              />
            </div>
            <AccountLedgerTab periodId={selectedPeriodId} accountId={selectedLedgerAccountId} />
          </TabsContent>
        </Tabs>
      </Main>
    </>
  )
}
