/**
 * CSV formula-injection guard (OWASP CSV Injection cheat sheet).
 *
 * Spreadsheet apps (Excel, Sheets, LibreOffice) evaluate a cell as a
 * formula when its first non-whitespace character is one of
 * `= + - @ | %` — including bypasses padded with leading spaces, tabs
 * or CR/LF, which the spreadsheet trims before parsing. RFC-4180
 * quoting alone does NOT neutralise this: the quotes are stripped by
 * the CSV parser before the formula check. Attacker-controlled fields
 * (lead/tenant/actor names, user agents, messages) must therefore be
 * prefixed with a single quote, which forces text interpretation; the
 * quote is hidden by spreadsheet apps.
 *
 * Legitimate plain numbers are preserved untouched so numeric columns
 * are not corrupted: `-5`, `+42`, `-.5`, `-1.5e3`, `-12.5%` (after
 * optional surrounding whitespace) pass through. Anything else behind
 * a dangerous lead (`-5+cmd`, `=2+5`, `@SUM(...)`, `\t=cmd`) is
 * guarded. Non-string values (numbers, booleans, JSON payloads) are
 * never guarded — a numeric `-5` stays `-5`.
 */
const FORMULA_LEAD = /^[ \t\r\n\f\v]*[=+\-@|%]/;
const PLAIN_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?%?$/;

/** Prefix a dangerous string cell with `'` so it opens as text. */
export function guardCsvFormula(text: string): string {
  if (!FORMULA_LEAD.test(text)) return text;
  if (PLAIN_NUMBER.test(text.trim())) return text;
  return `'${text}`;
}

/**
 * RFC 4180 cell: quote when the field holds a comma, quote or newline
 * (semicolon too, so `;`-delimiter locales cannot split a cell into a
 * formula), after neutralising formula injection in string values.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text =
    typeof value === 'string'
      ? guardCsvFormula(value)
      : (JSON.stringify(value) ?? '');
  if (/[",;\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}
