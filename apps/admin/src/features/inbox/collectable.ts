import { normalizePhone } from '@/lib/phone-utils'

export type CollectKind =
  | 'email'
  | 'phone'
  | 'address'
  | 'birthday'
  | 'company'
  | 'order'
  | 'payment'
  | 'product'

export interface Collectable {
  kind: CollectKind
  /** Canonical value to save / look up (phone normalized, birthday ISO). */
  value: string
  /** What staff sees on the chip. */
  display: string
  /** Exact text as it appeared in the message (for the server's presence check). */
  sourceText: string
  start: number
  end: number
  confidence: 'high' | 'likely'
  /** One-line smart suggestion, e.g. "Likely an address — add as delivery address?" */
  suggestion: string
}

export type CollectSegment =
  | { text: string }
  | { collectable: Collectable }

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
// Bangla digits included: customers write their number as ০১৭… in chat;
// normalizePhone folds them to the canonical +880 form.
const PHONE_RE = /(?:\+?(?:880|৮৮০)(?:1|১)[3-9৩-৯][0-9০-৯]{8}|(?:01|০১)[3-9৩-৯][0-9০-৯]{8}|[1১][3-9৩-৯][0-9০-৯]{8})/g
const ORDER_ID_RE = /ORD-\d{6}-\d{4}/gi

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9,
  sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11,
  dec: 12, december: 12,
}
const MONTH_NAME = Object.keys(MONTHS).join('|')

function toIsoDate(year: number, month: number, day: number): string | null {
  if (year < 1900 || year > new Date().getFullYear()) return null
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const date = new Date(Date.UTC(year, month - 1, day))
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null
  }
  const now = new Date()
  if (date.getTime() > now.getTime()) return null
  if (now.getUTCFullYear() - year > 120) return null
  return date.toISOString().slice(0, 10)
}

function formatBirthday(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number)
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return `${d} ${names[m - 1]} ${y}`
}

/** Parse a date written in chat into ISO. Month-name dates are read as-is; numeric dates are DD/MM (BD convention) and only trusted with a birthday label. */
function parseChatDate(text: string): string | null {
  const trimmed = text.trim()
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed)
  if (m) return toIsoDate(Number(m[1]), Number(m[2]), Number(m[3]))
  m = new RegExp(`^(\\d{1,2})\\s+(${MONTH_NAME})\\s+(\\d{4})$`, 'i').exec(trimmed)
  if (m) return toIsoDate(Number(m[3]), MONTHS[m[2].toLowerCase()], Number(m[1]))
  m = new RegExp(`^(${MONTH_NAME})\\s+(\\d{1,2}),?\\s+(\\d{4})$`, 'i').exec(trimmed)
  if (m) return toIsoDate(Number(m[3]), MONTHS[m[1].toLowerCase()], Number(m[2]))
  return null
}

function parseLabelledDate(text: string): string | null {
  const iso = parseChatDate(text)
  if (iso) return iso
  const m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(text.trim())
  if (m) return toIsoDate(Number(m[3]), Number(m[2]), Number(m[1]))
  return null
}

/**
 * Find collectable values in a chat message. Detection is deliberately
 * conservative — only patterns that are reasonably accurate become chips:
 * emails, BD mobiles, label-prefixed addresses/companies/birthdays, the
 * distinctive ORD-YYMMDD-NNNN order format, label-prefixed transaction
 * and SKU tokens, and month-name dates as *likely* birthdays. A bare
 * number, a date without a year, or "my company is great" never becomes
 * a chip. Staff always confirms (and can edit) before anything saves.
 */
export function findCollectables(body: string): Collectable[] {
  if (!body) return []
  const found: Collectable[] = []
  const claimed: Array<[number, number]> = []
  const overlaps = (start: number, end: number) =>
    claimed.some(([s, e]) => start < e && end > s)
  const claim = (c: Collectable) => {
    if (overlaps(c.start, c.end)) return
    claimed.push([c.start, c.end])
    found.push(c)
  }

  for (const m of body.matchAll(EMAIL_RE)) {
    const value = m[0].toLowerCase()
    claim({
      kind: 'email',
      value,
      display: value,
      sourceText: m[0],
      start: m.index,
      end: m.index + m[0].length,
      confidence: 'high',
      suggestion: 'Save as email?',
    })
  }

  for (const m of body.matchAll(PHONE_RE)) {
    const normalized = normalizePhone(m[0])
    if (!normalized) continue
    claim({
      kind: 'phone',
      value: normalized,
      display: normalized,
      sourceText: m[0],
      start: m.index,
      end: m.index + m[0].length,
      confidence: 'high',
      suggestion: 'Save as a second number?',
    })
  }

  // Label-prefixed lines: Address: / Company: / Birthday: / DOB: — the
  // label is what makes free text trustworthy enough to suggest.
  const lineRe = /^.*$/gm
  for (const line of body.matchAll(lineRe)) {
    const text = line[0]
    const offset = line.index
    let m = /^\s*(?:address|delivery address|shipping address)\s*[:\-]\s*(.+?)\s*$/i.exec(text)
    if (m && m[1].length >= 8 && m[1].length <= 500) {
      claim({
        kind: 'address',
        value: m[1],
        display: m[1],
        sourceText: m[1],
        start: offset + text.indexOf(m[1]),
        end: offset + text.indexOf(m[1]) + m[1].length,
        confidence: 'likely',
        suggestion: 'Likely an address — add as delivery address?',
      })
    }
    m = /^\s*(?:company|organisation|organization|business)\s*[:\-]\s*(.+?)\s*$/i.exec(text)
    if (m && m[1].length >= 2 && m[1].length <= 120) {
      claim({
        kind: 'company',
        value: m[1],
        display: m[1],
        sourceText: m[1],
        start: offset + text.indexOf(m[1]),
        end: offset + text.indexOf(m[1]) + m[1].length,
        confidence: 'likely',
        suggestion: 'Save as company?',
      })
    }
    m = /^\s*(?:birthday|dob|date of birth)\s*[:\-]\s*(.+?)\s*$/i.exec(text)
    if (m) {
      const iso = parseLabelledDate(m[1])
      if (iso) {
        claim({
          kind: 'birthday',
          value: iso,
          display: formatBirthday(iso),
          sourceText: m[1].trim(),
          start: offset + text.indexOf(m[1]),
          end: offset + text.indexOf(m[1]) + m[1].trim().length,
          confidence: 'likely',
          suggestion: 'Likely a birthday — save as birthday?',
        })
      }
    }
    // Order / payment / SKU labels can sit mid-sentence ("TrxID: …"),
    // so these three are unanchored — the colon after the label is what
    // makes them trustworthy, not the line position.
    m = /(?:^|[\s,;])(?:order(?:\s*id)?|tracking(?:\s*id)?)\s*[:\-]\s*([A-Za-z0-9][A-Za-z0-9\-]{3,31})/i.exec(text)
    if (m) {
      const at = offset + m.index + m[0].indexOf(m[1])
      claim({
        kind: 'order',
        value: m[1].toUpperCase(),
        display: m[1].toUpperCase(),
        sourceText: m[1],
        start: at,
        end: at + m[1].length,
        confidence: 'likely',
        suggestion: 'Look up this order?',
      })
    }
    m = /(?:^|[\s,;])(?:trx\s*id|txn\s*id|transaction\s*(?:id|no\.?)|payment\s*(?:id|ref\.?))\s*[:\-]\s*([A-Za-z0-9]{6,32})/i.exec(text)
    if (m) {
      const at = offset + m.index + m[0].indexOf(m[1])
      claim({
        kind: 'payment',
        value: m[1],
        display: m[1],
        sourceText: m[1],
        start: at,
        end: at + m[1].length,
        confidence: 'likely',
        suggestion: 'Look up this payment?',
      })
    }
    m = /(?:^|[\s,;])sku\s*[:\-]\s*([A-Za-z0-9][A-Za-z0-9\-_]{2,31})/i.exec(text)
    if (m) {
      const at = offset + m.index + m[0].indexOf(m[1])
      claim({
        kind: 'product',
        value: m[1],
        display: m[1],
        sourceText: m[1],
        start: at,
        end: at + m[1].length,
        confidence: 'likely',
        suggestion: 'Find this product to add to an order?',
      })
    }
  }

  for (const m of body.matchAll(ORDER_ID_RE)) {
    claim({
      kind: 'order',
      value: m[0].toUpperCase(),
      display: m[0].toUpperCase(),
      sourceText: m[0],
      start: m.index,
      end: m.index + m[0].length,
      confidence: 'high',
      suggestion: 'Look up this order?',
    })
  }

  // Month-name dates ("12 Jan 1990") read as likely birthdays — the
  // suggestion copy says "likely" and staff confirms before saving.
  const dateRe = new RegExp(`\\b(\\d{1,2})\\s+(${MONTH_NAME})\\s+(\\d{4})\\b`, 'gi')
  for (const m of body.matchAll(dateRe)) {
    const iso = toIsoDate(Number(m[3]), MONTHS[m[2].toLowerCase()], Number(m[1]))
    if (!iso) continue
    claim({
      kind: 'birthday',
      value: iso,
      display: formatBirthday(iso),
      sourceText: m[0],
      start: m.index,
      end: m.index + m[0].length,
      confidence: 'likely',
      suggestion: 'Likely a birthday — save as birthday?',
    })
  }

  return found.sort((a, b) => a.start - b.start)
}

export function splitCollectableText(body: string): CollectSegment[] {
  const items = findCollectables(body)
  if (!items.length) return [{ text: body }]
  const segments: CollectSegment[] = []
  let cursor = 0
  for (const item of items) {
    if (item.start > cursor) segments.push({ text: body.slice(cursor, item.start) })
    segments.push({ collectable: item })
    cursor = item.end
  }
  if (cursor < body.length) segments.push({ text: body.slice(cursor) })
  return segments
}
