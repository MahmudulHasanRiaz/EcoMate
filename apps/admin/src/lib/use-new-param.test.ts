import { describe, expect, it } from 'vitest'
import { consumeActionParam } from './use-new-param'

describe('consumeActionParam', () => {
  it('fires on ?new=1 and cleans the URL', () => {
    expect(consumeActionParam('?new=1', 'new')).toEqual({
      fired: true,
      cleanedSearch: '',
    })
  })

  it('keeps other params', () => {
    expect(consumeActionParam('?status=draft&new=1', 'new')).toEqual({
      fired: true,
      cleanedSearch: '?status=draft',
    })
  })

  it('does not fire without the param or with another value', () => {
    expect(consumeActionParam('', 'new').fired).toBe(false)
    expect(consumeActionParam('?new=0', 'new').fired).toBe(false)
    expect(consumeActionParam('?import=1', 'new').fired).toBe(false)
    expect(consumeActionParam('?import=1', 'import').fired).toBe(true)
  })
})
