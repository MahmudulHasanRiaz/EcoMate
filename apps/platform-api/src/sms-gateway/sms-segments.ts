/**
 * SMS segment counting (pure helpers, no NestJS dependencies).
 *
 * Providers bill per SEGMENT, not per message:
 * - GSM-7 (plain ASCII incl. the standard GSM punctuation set): 160
 *   chars in a single segment, 153 per segment when concatenated.
 * - UCS-2 / Unicode (anything outside GSM-7 — Bengali text is always
 *   Unicode): 70 chars in a single segment, 67 per segment when
 *   concatenated.
 *
 * BTRC context: promotional SMS must be Bengali (Unicode) — only
 * machine-generated SMS (OTP, financial/transactional) may be English.
 * An OTP is one short ASCII segment; a long Bengali promotional message
 * consumes several balance units, which is what the provider charges.
 * The balance service consumes `smsSegments(message)` units per send.
 */

// GSM 03.38 7-bit default alphabet (basic set). Anything not in here
// (or in the extension table below) forces the whole message to UCS-2.
const GSM7_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ ' +
  '!"#¤%&\'()*+,-./0123456789:;<=>?¡ÄÖÑÜ§¿äöñüà' +
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const GSM7_EXTENDED = new Set(['^', '{', '}', '\\', '[', '~', ']', '|', '€']);

/** True when every character fits the GSM-7 alphabet (single-byte). */
export function isGsm7(message: string): boolean {
  for (const ch of message) {
    if (GSM7_BASIC.includes(ch) || GSM7_EXTENDED.has(ch)) continue;
    return false;
  }
  return true;
}

/**
 * Length in billable units: GSM-7 extension-table characters occupy
 * two septets; UCS-2 counts UTF-16 code units (Bengali is BMP, so one
 * code point == one unit for the messages we send).
 */
export function smsBillableLength(message: string): number {
  if (isGsm7(message)) {
    let length = 0;
    for (const ch of message) {
      length += GSM7_EXTENDED.has(ch) ? 2 : 1;
    }
    return length;
  }
  return message.length;
}

/**
 * Segments a message will be billed as. Empty message = 0 segments
 * (callers validate non-empty before sending).
 */
export function smsSegments(message: string): number {
  const length = smsBillableLength(message);
  if (length === 0) return 0;
  if (isGsm7(message)) {
    if (length <= 160) return 1;
    return Math.ceil(length / 153);
  }
  if (length <= 70) return 1;
  return Math.ceil(length / 67);
}
