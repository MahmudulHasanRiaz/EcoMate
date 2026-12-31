import { describe, expect, it } from 'vitest'
import {
  clearOrderDraft,
  emptyOrderDraft,
  isDraftMeaningful,
  loadOrderDraft,
  orderDraftKey,
  saveOrderDraft,
  type OrderDraft,
} from './order-draft'

function fakeStorage() {
  const map = new Map<string, string>()
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  }
}

const prefill = emptyOrderDraft({
  name: 'Abdul Karim',
  phone: '01712345678',
  address: 'House 5, Mirpur',
})

function draftWithCart(): OrderDraft {
  return {
    ...prefill,
    step: 2,
    lines: [
      { productId: 'p1', variantId: 'v1', name: 'Panjabi (L)', quantity: 2, price: 990 },
    ],
  }
}

describe('order draft persistence', () => {
  it('round-trips per conversation', () => {
    const storage = fakeStorage()
    saveOrderDraft('conv-1', draftWithCart(), prefill, storage)
    const loaded = loadOrderDraft('conv-1', Date.now(), storage)
    expect(loaded?.lines).toHaveLength(1)
    expect(loaded?.lines[0].quantity).toBe(2)
    expect(loaded?.step).toBe(2)
    // Another conversation has its own (empty) draft slot.
    expect(loadOrderDraft('conv-2', Date.now(), storage)).toBeNull()
  })

  it('smart-discards an untouched prefill', () => {
    const storage = fakeStorage()
    expect(isDraftMeaningful(prefill, prefill)).toBe(false)
    saveOrderDraft('conv-1', { ...prefill }, prefill, storage)
    expect(storage.map.has(orderDraftKey('conv-1'))).toBe(false)
  })

  it('discards when staff removes everything again', () => {
    const storage = fakeStorage()
    saveOrderDraft('conv-1', draftWithCart(), prefill, storage)
    saveOrderDraft('conv-1', { ...prefill }, prefill, storage)
    expect(loadOrderDraft('conv-1', Date.now(), storage)).toBeNull()
  })

  it('drops a stale draft instead of resurrecting it', () => {
    const storage = fakeStorage()
    const old = { ...draftWithCart(), savedAt: Date.now() - 8 * 24 * 3600_000 }
    storage.setItem(orderDraftKey('conv-1'), JSON.stringify(old))
    expect(loadOrderDraft('conv-1', Date.now(), storage)).toBeNull()
    expect(storage.map.has(orderDraftKey('conv-1'))).toBe(false)
  })

  it('clear removes the draft (order submitted / manual discard)', () => {
    const storage = fakeStorage()
    saveOrderDraft('conv-1', draftWithCart(), prefill, storage)
    clearOrderDraft('conv-1', storage)
    expect(loadOrderDraft('conv-1', Date.now(), storage)).toBeNull()
  })
})
