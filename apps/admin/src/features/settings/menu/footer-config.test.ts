import { describe, expect, it } from 'vitest'
import {
  addFooterItems,
  emptyFooterConfig,
  moveFooterItem,
  reorder,
  type FooterConfig,
} from './footer-config'

const config: FooterConfig = {
  version: 1,
  configured: false,
  groups: [
    {
      id: 'g1',
      title: 'Information',
      visible: true,
      items: [{ id: 'i1', type: 'page', refId: 'p1', visible: true }],
    },
    { id: 'g2', title: 'Shop', visible: true, items: [] },
  ],
}

describe('footer builder helpers', () => {
  it('adds items deduped by entity and marks configured', () => {
    const next = addFooterItems(config, 'g2', [
      { id: 'i2', type: 'page', refId: 'p1', visible: true },
      { id: 'i3', type: 'category', refId: 'c1', visible: true },
      { id: 'i4', type: 'brand', refId: 'b1', visible: true },
    ])
    expect(next.configured).toBe(true)
    expect(next.groups[1].items.map((i) => i.id)).toEqual(['i3', 'i4'])
  })

  it('moves an item between groups', () => {
    const next = moveFooterItem(config, 'i1', 'g2')
    expect(next.groups[0].items).toEqual([])
    expect(next.groups[1].items.map((i) => i.id)).toEqual(['i1'])
  })

  it('reorders within bounds only', () => {
    expect(reorder(['a', 'b', 'c'], 0, 1)).toEqual(['b', 'a', 'c'])
    expect(reorder(['a', 'b'], 0, -1)).toEqual(['a', 'b'])
  })

  it('clear produces configured-empty (stays empty)', () => {
    expect(emptyFooterConfig()).toEqual({ version: 1, configured: true, groups: [] })
  })
})
