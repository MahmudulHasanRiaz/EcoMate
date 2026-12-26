import { describe, expect, it } from 'vitest'
import { toCsv } from './csv'

describe('toCsv', () => {
  it('quotes commas, quotes and newlines', () => {
    expect(toCsv(['Name', 'Note'], [['A, B', 'say "hi"\nbye']])).toBe(
      'Name,Note\n"A, B","say ""hi""\nbye"',
    )
  })
  it('renders null/undefined as empty and keeps numbers numeric', () => {
    expect(toCsv(['A', 'B', 'C'], [[null, undefined, -500]])).toBe('A,B,C\n,,-500')
  })
  it('neutralises spreadsheet formula injection in text cells', () => {
    expect(toCsv(['Name'], [['=HYPERLINK("x")'], ['+880'], ['@cmd']])).toContain("'=HYPERLINK")
    expect(toCsv(['Name'], [['+880']])).toBe("Name\n'+880")
  })
})
