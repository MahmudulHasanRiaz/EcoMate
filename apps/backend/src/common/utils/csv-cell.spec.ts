import { csvCell, guardCsvFormula } from './csv-cell';

describe('guardCsvFormula / csvCell (CSV formula injection)', () => {
  it.each([
    '=2+5+cmd|calc',
    '+2+5',
    '-2+5',
    '@SUM(1+1)',
    '|calc',
    '%calc',
    '=HYPERLINK("https://evil.test","x")',
    // Whitespace-trimmed bypass variants spreadsheets still parse.
    '  =2+5',
    '\t=2+5',
    '\r=2+5',
    '\n@SUM(1+1)',
    ' \t +2+5',
    '\r\n-2+5',
    '-5+cmd',
    '+8801712345678x',
  ])('guards dangerous string cell %j', (value) => {
    expect(guardCsvFormula(value)).toBe(`'${value}`);
    expect(csvCell(value).replace(/^"|"$/g, '')).toContain(`'${value.split('"')[0]}`);
  });

  it.each([
    '-5',
    '+42',
    '-.5',
    '-1.5e3',
    '-12.5%',
    '  -5  ',
    '+8801712345678',
    'plain',
    'Ayesha Khan',
    '2026-12-10',
    "'=already text",
    '',
  ])('preserves legitimate string cell %j', (value) => {
    expect(guardCsvFormula(value)).toBe(value);
  });

  it('never guards non-string values (numeric negatives stay numeric)', () => {
    expect(csvCell(-5)).toBe('-5');
    expect(csvCell(42)).toBe('42');
    expect(csvCell(true)).toBe('true');
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell({ note: '=not-a-formula' })).toBe('"{""note"":""=not-a-formula""}"');
  });

  it('guards before RFC-4180 quoting so quoted formulas stay text', () => {
    expect(csvCell('=cmd, with comma')).toBe("\"'=cmd, with comma\"");
    expect(csvCell('has,comma')).toBe('"has,comma"');
    expect(csvCell('has;semi')).toBe('"has;semi"');
    expect(csvCell('has "quotes"')).toBe('"has ""quotes"""');
  });
});
