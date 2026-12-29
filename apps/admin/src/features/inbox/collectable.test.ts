import { describe, expect, it } from 'vitest'
import { findCollectables, splitCollectableText } from './collectable'

describe('findCollectables', () => {
  it('detects emails and BD phones, normalized', () => {
    const items = findCollectables('Reach me at Riaz@Example.com or 01712345678, second 8801812345678')
    expect(items.map((i) => [i.kind, i.value])).toEqual([
      ['email', 'riaz@example.com'],
      ['phone', '+8801712345678'],
      ['phone', '+8801812345678'],
    ])
    expect(items[0].confidence).toBe('high')
  })

  it('detects Bangla-digit BD phones, normalized', () => {
    const items = findCollectables('আমার নম্বর ০১৭১২৩৪৫৬৭৮')
    expect(items.map((i) => [i.kind, i.value, i.sourceText])).toEqual([
      ['phone', '+8801712345678', '০১৭১২৩৪৫৬৭৮'],
    ])
  })

  it('detects label-prefixed address, company and birthday', () => {
    const items = findCollectables(
      'Address: House 12, Road 5, Dhanmondi, Dhaka\nCompany: Panjabi Club\nBirthday: 12 Jan 1990',
    )
    expect(items.map((i) => i.kind)).toEqual(['address', 'company', 'birthday'])
    expect(items[2].value).toBe('1990-01-12')
    expect(items[0].suggestion).toContain('Likely an address')
  })

  it('detects month-name dates as likely birthdays, and DD/MM only with a label', () => {
    expect(findCollectables('I was born 12 Jan 1990').map((i) => [i.kind, i.value])).toEqual([
      ['birthday', '1990-01-12'],
    ])
    expect(findCollectables('DOB: 12/01/1990').map((i) => [i.kind, i.value])).toEqual([
      ['birthday', '1990-01-12'],
    ])
    // A bare numeric date with no label is not claimed — it could be anything.
    expect(findCollectables('Deliver on 12/01/1990 please')).toEqual([])
    // A month-name date without a year is not a birthday.
    expect(findCollectables('See you 12 Jan!')).toEqual([])
  })

  it('detects ORD order ids, labelled tracking, txn ids and SKUs', () => {
    const items = findCollectables(
      'Order ORD-261207-0001 please. TrxID: 9HX7K2M4QW. SKU: PANJABI-RED-L. Tracking ID: ST12345678',
    )
    expect(items.map((i) => [i.kind, i.value])).toEqual([
      ['order', 'ORD-261207-0001'],
      ['payment', '9HX7K2M4QW'],
      ['product', 'PANJABI-RED-L'],
      ['order', 'ST12345678'],
    ])
  })

  it('never guesses wildly', () => {
    expect(findCollectables('Call me tomorrow, my company is great')).toEqual([])
    expect(findCollectables('My number is 12345')).toEqual([])
    expect(findCollectables('Order 1234 please')).toEqual([])
    expect(findCollectables('I was born 31 Feb 1990')).toEqual([])
    expect(findCollectables('Birthday: someday')).toEqual([])
  })

  it('splits text into plain and collectable segments', () => {
    const segments = splitCollectableText('Hi, mail me at a@b.com thanks')
    expect(segments).toEqual([
      { text: 'Hi, mail me at ' },
      { collectable: expect.objectContaining({ kind: 'email', value: 'a@b.com' }) },
      { text: ' thanks' },
    ])
  })
})
