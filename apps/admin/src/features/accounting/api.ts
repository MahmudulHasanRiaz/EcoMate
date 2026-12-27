import { apiClient } from '@/lib/api-client'
import { fetchAllPages } from '@/lib/fetch-all-pages'
import { formatDate } from '@/lib/format'

export interface AccountResponse {
  id: string
  code: string
  name: string
  type: 'asset' | 'liability' | 'equity' | 'income' | 'expense'
  parentId: string | null
  isActive: boolean
  isGroup: boolean
  /** D6: system accounts (auto-created) can be renamed/deactivated, never deleted. */
  isSystem?: boolean
  children?: AccountResponse[]
}

export interface FinancialPeriodResponse {
  id: string
  name: string
  startDate: string
  endDate: string
  isClosed: boolean
}

export interface JournalEntryResponse {
  id: string
  entryNo: string
  periodId: string
  entryDate: string
  description: string
  totalDebit: number
  totalCredit: number
  isOpening: boolean
  referenceNo: string | null
  lines?: JournalEntryLineResponse[]
  period?: FinancialPeriodResponse
}

export interface JournalEntryLineResponse {
  id: string
  entryId: string
  accountId: string
  debit: number
  credit: number
  description: string | null
  account?: AccountResponse
}

export interface TrialBalanceRow {
  type: string
  account_id: string
  account_code: string
  account_name: string
  total_debit: string
  total_credit: string
}

export interface TrialBalanceResponse {
  accounts: TrialBalanceRow[]
  totalDebit: number
  totalCredit: number
}

export interface PLRow {
  type: string
  account_id: string
  account_code: string
  account_name: string
  balance: number
}

export interface PLResponse {
  incomeAccounts: PLRow[]
  expenseAccounts: PLRow[]
  totalIncome: number
  totalExpense: number
  netProfit: number
}

export interface BSRow {
  type: string
  account_id: string
  account_code: string
  account_name: string
  balance: number
}

export interface BalanceSheetResponse {
  assetAccounts: BSRow[]
  liabilityAccounts: BSRow[]
  equityAccounts: BSRow[]
  totalAssets: number
  totalLiabilities: number
  totalEquity: number
}

export interface LedgerEntry {
  id: string
  entryId: string
  accountId: string
  debit: number
  credit: number
  description: string | null
  entry: { entryNo: string; entryDate: string; description: string }
}

export interface LedgerResponse {
  account: { id: string; code: string; name: string; type: string }
  entries: LedgerEntry[]
  totalDebit: number
  totalCredit: number
}

export interface PaginatedResponse<T> {
  data: T[]
  meta: { total: number; page: number; perPage: number; totalPages: number }
}

/**
 * Rust report contract: money totals arrive as exact-decimal STRINGS and
 * older builds nested the account under `account`. Reading them as numbers
 * made "0" !== "00" (liabilities+equity string-concat) render a 0=0 balance
 * sheet as red "Unbalanced", and blanked code/name cells. Normalize once
 * here so every tab sees flat rows + numeric totals.
 */
const num = (v: unknown): number => {
  const n = typeof v === 'string' ? Number(v) : (v as number)
  return typeof n === 'number' && Number.isFinite(n) ? n : 0
}
const flatRow = (r: any) => ({
  ...r,
  account_id: r?.account_id ?? r?.account?.id ?? '',
  account_code: r?.account_code ?? r?.account?.code ?? '',
  account_name: r?.account_name ?? r?.account?.name ?? '',
  type: r?.type ?? r?.account?.type ?? '',
})
export function normalizeTrialBalance(raw: any): TrialBalanceResponse {
  return {
    accounts: (Array.isArray(raw?.accounts) ? raw.accounts : []).map(flatRow),
    totalDebit: num(raw?.totalDebit),
    totalCredit: num(raw?.totalCredit),
  }
}
export function normalizeProfitAndLoss(raw: any): PLResponse {
  const rows = (v: any) => (Array.isArray(v) ? v : []).map((r: any) => ({ ...flatRow(r), balance: num(r?.balance) }))
  return {
    incomeAccounts: rows(raw?.incomeAccounts),
    expenseAccounts: rows(raw?.expenseAccounts),
    totalIncome: num(raw?.totalIncome),
    totalExpense: num(raw?.totalExpense),
    netProfit: num(raw?.netProfit),
  }
}
export function normalizeBalanceSheet(raw: any): BalanceSheetResponse {
  const rows = (v: any) => (Array.isArray(v) ? v : []).map((r: any) => ({ ...flatRow(r), balance: num(r?.balance) }))
  return {
    assetAccounts: rows(raw?.assetAccounts),
    liabilityAccounts: rows(raw?.liabilityAccounts),
    equityAccounts: rows(raw?.equityAccounts),
    totalAssets: num(raw?.totalAssets),
    totalLiabilities: num(raw?.totalLiabilities),
    totalEquity: num(raw?.totalEquity),
  }
}
export function normalizeLedger(raw: any): LedgerResponse {
  return {
    account: raw?.account ?? { id: '', code: '', name: '', type: '' },
    entries: (Array.isArray(raw?.entries) ? raw.entries : []).map((e: any) => ({
      ...e,
      debit: num(e?.debit),
      credit: num(e?.credit),
      entry: e?.entry ?? { entryNo: '', entryDate: e?.createdAt ?? '', description: e?.description ?? '' },
    })),
    totalDebit: num(raw?.totalDebit),
    totalCredit: num(raw?.totalCredit),
  }
}

export const accountingApi = {
  getAccountTree: () => apiClient.get<AccountResponse[]>('/accounts/tree'),

  listAccounts: (params?: { page?: number; perPage?: number }) =>
    apiClient.get<PaginatedResponse<AccountResponse>>('/accounts', { params }),

  // Full chart for pickers: page through the 100 cap instead of
  // truncating accounts beyond the first page.
  listAllAccounts: async (): Promise<PaginatedResponse<AccountResponse>> => {
    const data = await fetchAllPages<AccountResponse>((page, perPage) =>
      accountingApi.listAccounts({ page, perPage }).then((r) => r.data),
    )
    return { data, meta: { total: data.length, page: 1, perPage: data.length, totalPages: 1 } }
  },

  createAccount: (data: { code: string; name: string; type: string; parentId?: string | null; isGroup?: boolean }) =>
    apiClient.post<AccountResponse>('/accounts', data),

  updateAccount: (id: string, data: { code?: string; name?: string; type?: string; parentId?: string | null; isGroup?: boolean; isActive?: boolean }) =>
    apiClient.put<AccountResponse>(`/accounts/${id}`, data),

  deleteAccount: (id: string) => apiClient.delete(`/accounts/${id}`),

  listFinancialPeriods: (params?: { page?: number; perPage?: number }) =>
    apiClient.get<PaginatedResponse<FinancialPeriodResponse>>('/financial-periods', { params }),

  createFinancialPeriod: (data: { name: string; startDate: string; endDate: string }) =>
    apiClient.post<FinancialPeriodResponse>('/financial-periods', data),

  closePeriod: (id: string) => apiClient.patch<FinancialPeriodResponse>(`/financial-periods/${id}/close`),

  openPeriod: (id: string) => apiClient.patch<FinancialPeriodResponse>(`/financial-periods/${id}/open`),

  setOpeningBalance: (data: { periodId: string; accountId: string; debit: number; credit: number }) =>
    apiClient.post('/opening-balances', data),

  getOpeningBalances: (periodId: string) =>
    apiClient.get(`/opening-balances/${periodId}`),

  listJournalEntries: (params?: { page?: number; perPage?: number; periodId?: string }) =>
    apiClient.get<PaginatedResponse<JournalEntryResponse>>('/accounting/entries', { params }),

  getJournalEntry: (id: string) =>
    apiClient.get<JournalEntryResponse>(`/accounting/entries/${id}`),

  createJournalEntry: (data: {
    periodId: string
    entryDate: string
    description: string
    referenceNo?: string
    lines: { accountId: string; debit: number; credit: number; description?: string }[]
  }) => apiClient.post<JournalEntryResponse>('/accounting/entries', data),

  deleteJournalEntry: (id: string) => apiClient.delete(`/accounting/entries/${id}`),

  trialBalance: (periodId: string) =>
    apiClient.get('/accounting/reports/trial-balance', { params: { periodId } })
      .then((r) => ({ ...r, data: normalizeTrialBalance(r.data) })),

  profitAndLoss: (periodId: string) =>
    apiClient.get('/accounting/reports/profit-and-loss', { params: { periodId } })
      .then((r) => ({ ...r, data: normalizeProfitAndLoss(r.data) })),

  balanceSheet: (periodId: string) =>
    apiClient.get('/accounting/reports/balance-sheet', { params: { periodId } })
      .then((r) => ({ ...r, data: normalizeBalanceSheet(r.data) })),

  accountLedger: (accountId: string, periodId?: string) =>
    apiClient.get(`/accounting/reports/ledger/${accountId}`, { params: periodId ? { periodId } : {} })
      .then((r) => ({ ...r, data: normalizeLedger(r.data) })),
}

/**
 * Default period = the one containing today (current month in practice);
 * else the most recent period that has already started; else the earliest
 * upcoming one. Never an empty "Select period" wall on first open.
 */
export function pickDefaultPeriod(
  periods: FinancialPeriodResponse[],
  todayIso: string,
): FinancialPeriodResponse | undefined {
  const day = (d: string) => String(d).slice(0, 10)
  const sorted = [...periods].sort((a, b) => day(a.startDate).localeCompare(day(b.startDate)))
  return (
    sorted.find((p) => day(p.startDate) <= todayIso && todayIso <= day(p.endDate)) ??
    [...sorted].reverse().find((p) => day(p.startDate) <= todayIso) ??
    sorted[0]
  )
}

/** "Dec 2026 · 1 Dec 2026 – 31 Dec 2026" — a period name alone hides its dates. */
export function periodLabel(p: FinancialPeriodResponse) {
  return `${p.name} · ${formatDate(p.startDate)} – ${formatDate(p.endDate)}`
}
