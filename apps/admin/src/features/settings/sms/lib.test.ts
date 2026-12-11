import { describe, expect, it } from 'vitest'
import {
  insertVariable,
  normalizeBalance,
  normalizeLogs,
  normalizeSettings,
  normalizeStatusSettings,
  settingsPayloads,
  statusSettingsPayload,
  smsSegments,
} from './lib'

describe('normalizeSettings', () => {
  it('reads the backend array shape', () => {
    const s = normalizeSettings([
      {
        eventType: 'order_confirmed',
        enabled: true,
        template: 'Hi {{customer_name}}',
        statuses: null,
        isDefaultTemplate: false,
      },
      {
        eventType: 'order_status',
        enabled: true,
        template: 'Now {{status}}',
        statuses: ['Shipping', 'Delivered'],
        isDefaultTemplate: false,
      },
    ])
    expect(s.confirmation).toMatchObject({
      key: 'confirmation',
      enabled: true,
    })
    expect(s.statusUpdates).toHaveLength(1)
    expect(s.statusUpdates[0]).toMatchObject({
      key: 'order_status',
      label: 'Order status updates',
      statuses: ['Shipping', 'Delivered'],
    })
    expect(s.variables).toContain('tracking_code')
    expect(s.variables).not.toContain('order_total')
  })

  it('survives empty/garbage input with usable defaults', () => {
    for (const raw of [null, undefined, 42, {}, { data: null }, []]) {
      const s = normalizeSettings(raw)
      expect(s.confirmation.enabled).toBe(false)
      expect(s.confirmation.template).toContain('{{order_id}}')
      expect(s.statusUpdates[0].statuses).toEqual([
        'Shipping',
        'Delivered',
        'Cancelled',
      ])
    }
  })

  it('round-trips through the two PUT payloads', () => {
    const s = normalizeSettings([
      {
        eventType: 'order_confirmed',
        enabled: true,
        template: 'C {{order_id}}',
      },
      {
        eventType: 'order_status',
        enabled: false,
        template: 'S {{status}}',
        statuses: ['Shipping'],
      },
    ])
    expect(settingsPayloads(s)).toEqual([
      {
        eventType: 'order_confirmed',
        enabled: true,
        template: 'C {{order_id}}',
      },
      {
        eventType: 'order_status',
        enabled: false,
        template: 'S {{status}}',
        statuses: ['Shipping'],
      },
    ])
  })
})

describe('per-status settings', () => {
  it('defaults: every status ready, recommended pre-selected', () => {
    const rows = normalizeStatusSettings(null)
    expect(rows).toHaveLength(16)
    expect(rows.find((r) => r.status === 'Shipping')).toMatchObject({
      enabled: true,
      recommended: true,
    })
    expect(rows.find((r) => r.status === 'Shipping')?.template).toContain(
      '{{tracking_code}}',
    )
    expect(rows.find((r) => r.status === 'Recall')?.enabled).toBe(false)
    for (const r of rows) expect(r.template.length).toBeGreaterThan(10)
  })

  it('reads backend rows incl. custom statuses and builds PUT payload', () => {
    const rows = normalizeStatusSettings([
      {
        status: 'Packed',
        enabled: true,
        template: 'Packed {{order_id}}',
        defaultTemplate: 'Default {{order_id}}',
        isDefaultTemplate: false,
        recommended: false,
      },
      { status: 'VIP Review', enabled: false },
    ])
    expect(rows[0]).toMatchObject({ status: 'Packed', enabled: true })
    expect(rows[1].template).toContain('{{status}}')
    expect(statusSettingsPayload(rows)).toEqual({
      settings: [
        { status: 'Packed', enabled: true, template: 'Packed {{order_id}}' },
        { status: 'VIP Review', enabled: false, template: rows[1].template },
      ],
    })
  })

  it('legacy settings derive per-status rows', () => {
    const s = normalizeSettings([
      {
        eventType: 'order_confirmed',
        enabled: true,
        template: 'C {{order_id}}',
      },
      {
        eventType: 'order_status',
        enabled: true,
        template: 'S {{status}}',
        statuses: ['Shipping'],
      },
    ])
    expect(s.statuses).toHaveLength(16)
    expect(s.statuses.find((r) => r.status === 'Confirmed')?.enabled).toBe(true)
    expect(s.statuses.find((r) => r.status === 'Shipping')?.enabled).toBe(true)
    expect(s.statuses.find((r) => r.status === 'Delivered')?.enabled).toBe(
      false,
    )
  })
})

describe('normalizeBalance', () => {
  it('reads the platform balance shape and derives low state', () => {
    expect(
      normalizeBalance({ balance: 120, lowBalance: false, threshold: 50 }),
    ).toEqual({ balance: 120, lowBalance: false, threshold: 50 })
    expect(normalizeBalance({ balance: 5, threshold: 10 }).lowBalance).toBe(
      true,
    )
    expect(normalizeBalance(null).balance).toBeNull()
  })
})

describe('normalizeLogs', () => {
  it('reads the backend paginated shape', () => {
    const page = normalizeLogs(
      {
        data: [
          {
            id: '1',
            recipient: '+8801712345678',
            eventType: 'order_confirmed',
            status: 'sent',
            message: 'Order confirmed',
            segments: 2,
            error: null,
            createdAt: '2026-12-10T04:00:00Z',
          },
        ],
        meta: { total: 41, page: 2, perPage: 20, totalPages: 3 },
      },
      2,
      20,
    )
    expect(page.total).toBe(41)
    expect(page.data[0]).toMatchObject({
      recipient: '+8801712345678',
      eventType: 'order_confirmed',
      status: 'sent',
      segments: 2,
    })
    expect(normalizeLogs([], 1, 20).totalPages).toBe(1)
  })
})

describe('smsSegments', () => {
  it('counts GSM-7 at 160/153 and Unicode at 70/67', () => {
    expect(smsSegments('')).toEqual({ chars: 0, segments: 0, unicode: false })
    expect(smsSegments('a'.repeat(160)).segments).toBe(1)
    expect(smsSegments('a'.repeat(161)).segments).toBe(2)
    expect(smsSegments('a'.repeat(307)).segments).toBe(3)
    const bn = smsSegments('ক'.repeat(71))
    expect(bn.unicode).toBe(true)
    expect(bn.segments).toBe(2)
  })
})

describe('insertVariable', () => {
  it('inserts {{variable}} at the caret and replaces a selection', () => {
    expect(insertVariable('Hi , ok', 'customer_name', 3, 3)).toEqual({
      value: 'Hi {{customer_name}}, ok',
      caret: 20,
    })
    expect(insertVariable('Hi X', '{{order_id}}', 3, 4).value).toBe(
      'Hi {{order_id}}',
    )
  })
})
