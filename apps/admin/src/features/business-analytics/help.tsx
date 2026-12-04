'use client'

import { HelpCircle } from 'lucide-react'
import { Link } from '@tanstack/react-router'
import { Badge } from '@/components/ui/badge'
import { AnalyticsPageHeader, AnalyticsSection } from './components/analytics-ui'

/** Question → page rows for the "which page" table. Destinations are canonical sidebar routes. */
const QUESTION_ROWS: { q: string; page: string; to: string; note?: string }[] = [
  { q: 'How did the business do?', page: 'Business Overview', to: '/mon/analytics' },
  { q: 'Sales/Return/Refund?', page: 'Sales & Orders', to: '/mon/analytics/sales' },
  { q: 'Which products are profitable?', page: 'Products', to: '/mon/analytics/products' },
  { q: 'Customer performance?', page: 'Customers', to: '/mon/analytics/customers' },
  { q: 'Is marketing spend working?', page: 'Marketing', to: '/mon/analytics/marketing', note: 'ROAS, CAC, CPA' },
  { q: 'Stock situation?', page: 'Inventory', to: '/mon/analytics/inventory' },
  { q: 'Where is the money going?', page: 'Expenses', to: '/mon/analytics/expenses' },
]

const bodyClass = 'text-sm text-muted-foreground space-y-1.5 leading-relaxed'
const listClass = 'space-y-1.5'

/**
 * Analytics Help (onboarding guide): what Analytics is, where to start, which
 * page answers which question, how to trace a problem, what the data states
 * mean, and the Dashboard-vs-Analytics rule. Names only real badges and links
 * — never promises every number is clickable.
 */
export default function AnalyticsHelp() {
  return (
    <div className="p-4 sm:p-6">
      <div className="mx-auto max-w-3xl space-y-6" data-testid="analytics-help">
        <AnalyticsPageHeader
          icon={HelpCircle}
          title="Analytics — Help"
          subtitle="Where to find each number, and how much to trust each one."
        />

        <AnalyticsSection title="What is Analytics?">
          <div className={bodyClass}>
            <p>Analytics is the running tally of what has happened so far — how much was sold, how much profit was made, and where money was spent.</p>
            <p>Only Delivered orders count as revenue; orders that have not been delivered yet are not sales yet.</p>
            <p>The full path from Net Sales to Net Profit lives in Business Overview.</p>
          </div>
        </AnalyticsSection>

        <AnalyticsSection title="Where to start">
          <ol className={`${bodyClass} ${listClass} list-decimal pl-5`}>
            <li>Set the date range — today, last 7 days, this month, or a custom range.</li>
            <li>Open Business Overview — see the Net Sales, profit and collection summary.</li>
            <li>Spot the changes — compare against the previous period to locate the swing.</li>
            <li>Pick a page from the table below by question (Inventory supports a warehouse scope).</li>
            <li>Use Drill Down to go from the number to the actual orders.</li>
          </ol>
        </AnalyticsSection>

        <AnalyticsSection title="Which page answers which question?">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className="pb-2 pr-3 font-medium">Question</th>
                <th className="pb-2 font-medium">Page</th>
              </tr>
            </thead>
            <tbody>
              {QUESTION_ROWS.map((r) => (
                <tr key={r.to} className="border-t border-border">
                  <td className="py-2 pr-3 text-muted-foreground">{r.q}</td>
                  <td className="py-2">
                    <Link to={r.to}>
                      <Badge variant="outline" className="cursor-pointer hover:bg-muted">
                        {r.page}
                      </Badge>
                    </Link>
                    {r.note ? <span className="ml-2 text-xs text-muted-foreground">{r.note}</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </AnalyticsSection>

        <AnalyticsSection title="Problem-tracing workflow">
          <ol className={`${bodyClass} ${listClass} list-decimal pl-5`}>
            <li>Spot the unusual number in Business Overview.</li>
            <li>Break it down to see which part drives the problem.</li>
            <li>Open the matching section and pin down the entity — product, customer or campaign.</li>
            <li>Follow the Drill Down link to the orders.</li>
            <li>If there is a fix-list, resolve it first — the fix-list is the list of data gaps that can be filled.</li>
          </ol>
        </AnalyticsSection>

        <AnalyticsSection title="What do the data statuses mean?">
          <div className={bodyClass}>
            <ul className={`${listClass} list-disc pl-5`}>
              <li>Actual — calculated from verified data.</li>
              <li>Estimated — an approximation from partial data; flagged with a badge.</li>
              <li>Unavailable — no data in this scope; that is not zero.</li>
              <li>No Data — no records in this period; blank is not zero either.</li>
            </ul>
            <p>Undated expenses are never included — fix their dates from the fix-list. Inventory&apos;s closing-only basis means the end-of-period stock position only.</p>
          </div>
        </AnalyticsSection>

        <AnalyticsSection title="Dashboard vs Analytics">
          <div className={bodyClass}>
            <p>Dashboard means what needs doing now — pending orders, low stock, alerts.</p>
            <p>Take every profit-and-loss question to Analytics; use the Dashboard for today&apos;s work.</p>
          </div>
        </AnalyticsSection>

        <AnalyticsSection title="Final note">
          <div className={bodyClass}>
            <p>ⓘ If any number looks doubtful, follow the Drill Down link, Low margin badge, uncosted badge or coverage badge to reach the source.</p>
          </div>
        </AnalyticsSection>
      </div>
    </div>
  )
}
