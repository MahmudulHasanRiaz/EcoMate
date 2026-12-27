import { describe, expect, it } from 'vitest'
import { render } from 'vitest-browser-react'
import { PayrollSummaryBar } from '../payroll-summary-bar'
import type { PayslipListSummary } from '../../api'

const summary: PayslipListSummary = {
  employeeCount: 12,
  totalEarnings: 500000,
  totalDeductions: 60000,
  totalCommission: 45000,
  netPay: 440000,
  totalPaid: 300000,
  outstanding: 140000,
}

describe('PayrollSummaryBar', () => {
  it('renders all seven summary stats with tabular numbers', async () => {
    const { getByText } = await render(
      <PayrollSummaryBar summary={summary} employeeCount={12} />,
    )

    await expect.element(getByText('Employees')).toBeInTheDocument()
    await expect.element(getByText('12', { exact: true })).toBeInTheDocument()
    await expect.element(getByText('Gross Earnings')).toBeInTheDocument()
    await expect.element(getByText('৳500,000')).toBeInTheDocument()
    await expect.element(getByText('Commission')).toBeInTheDocument()
    await expect.element(getByText('৳45,000')).toBeInTheDocument()
    await expect.element(getByText('Deductions')).toBeInTheDocument()
    await expect.element(getByText('৳60,000')).toBeInTheDocument()
    await expect.element(getByText('Net Pay')).toBeInTheDocument()
    await expect.element(getByText('৳440,000')).toBeInTheDocument()
    await expect.element(getByText('Paid')).toBeInTheDocument()
    await expect.element(getByText('৳300,000')).toBeInTheDocument()
    await expect.element(getByText('Outstanding')).toBeInTheDocument()
    await expect.element(getByText('৳140,000')).toBeInTheDocument()
  })

  it('unknown headcount shows —, never the payslip-derived count', async () => {
    const { getByText } = await render(<PayrollSummaryBar summary={summary} />)
    await expect.element(getByText('—', { exact: true })).toBeInTheDocument()
  })

  it('headcount comes from the employees list, zeros are neutral ৳0', async () => {
    const zero = { ...summary, employeeCount: 0, totalDeductions: 0, totalPaid: 0 }
    const { getByText, container } = await render(
      <PayrollSummaryBar summary={zero} employeeCount={2} />,
    )
    await expect.element(getByText('2', { exact: true })).toBeInTheDocument()
    const zeros = [...container.querySelectorAll('p')].filter(
      (p) => p.textContent === '৳0',
    )
    expect(zeros).toHaveLength(2)
    for (const z of zeros) {
      expect(z.className).toContain('text-muted-foreground')
      expect(z.className).not.toContain('text-destructive')
      expect(z.className).not.toContain('text-emerald')
    }
  })

  it('renders nothing when there is no summary', async () => {
    const { container } = await render(<PayrollSummaryBar summary={null} />)
    expect(container.childElementCount).toBe(0)
  })
})
