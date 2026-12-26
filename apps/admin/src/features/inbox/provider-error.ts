/**
 * Provider-error display localisation (Boss 2026-12-17).
 *
 * The backend stores the provider's raw English error in
 * `message.lastError` (e.g. "(#100) This attachment format is not
 * supported…"). Rendering it verbatim under a Bangla "ফেইল হয়েছে —"
 * label mixed two languages in one line. Known errors are mapped to
 * a full sentence in the admin's language; the provider code is
 * kept — it is the fastest diagnosis handle. An UNKNOWN error in
 * Bangla mode shows a Bangla generic + code, never the raw English;
 * in English mode the raw text is kept for diagnosis.
 */

interface KnownError {
  match: RegExp
  bn: string
  en: string
}

const KNOWN_ERRORS: KnownError[] = [
  {
    // Instagram/Messenger attachment rejection (Boss live
    // 2026-12-17: Opus-in-MP4 voice) + our own voice-format guard.
    match:
      /attachment format is not supported|format is not supported|unsupported (attachment|media|file) (format|type)|opus-encoded|does not accept .* voice|only accepts ogg/i,
    bn: 'এই ফাইলের ফরম্যাট সাপোর্ট করা হয় না — আবার রেকর্ড করে পাঠান',
    en: 'This attachment format is not supported — please record and send again',
  },
  {
    match: /voice messages cannot be sent on tiktok/i,
    bn: 'TikTok-এ এখনো ভয়েস মেসেজ পাঠানো যায় না — লিখে পাঠান',
    en: 'Voice messages cannot be sent on TikTok yet — please type instead',
  },
  {
    match:
      /outside the \d+-hour messaging window|messaging window|re-engagement|\(#131047\)/i,
    bn: 'মেসেজ পাঠানোর সময়সীমা শেষ — কাস্টমার আবার মেসেজ দিলে তখন পাঠানো যাবে',
    en: 'Outside the messaging window — the customer needs to message again first',
  },
  {
    match: /template messages are only supported on whatsapp/i,
    bn: 'টেমপ্লেট মেসেজ শুধু WhatsApp-এ পাঠানো যায়',
    en: 'Template messages are only supported on WhatsApp',
  },
  {
    match: /not[_ ]connected|channel[_ ]disconnected/i,
    bn: 'চ্যানেল কানেক্ট করা নেই — আগে কানেক্ট করুন',
    en: 'Channel is not connected — connect it first',
  },
  {
    match:
      /token cannot be decrypted|reconnect the channel|access token|session has expired|oauth|\(#190\)/i,
    bn: 'চ্যানেলের অনুমতি শেষ হয়ে গেছে — আবার কানেক্ট করুন',
    en: 'Channel permission has expired — reconnect the channel',
  },
  {
    match: /account.*(locked|restricted)|\(#131031\)/i,
    bn: 'অ্যাকাউন্ট লক করা আছে — প্ল্যাটফর্ম থেকে ঠিক করে আবার চেষ্টা করুন',
    en: 'The account is locked — resolve it on the platform and try again',
  },
  {
    match:
      /rate limit|too many (calls|requests|messages)|\(#(?:4|17|32|613|80004|130429|131056|133016)\)/i,
    bn: 'অনেক বেশি মেসেজ পাঠানো হয়েছে — কিছুক্ষণ পরে আবার চেষ্টা করুন',
    en: 'Rate limit reached — please wait a while and try again',
  },
  {
    match:
      /service temporarily unavailable|provider unreachable|temporarily unavailable|\(#2\)/i,
    bn: 'সার্ভিস এখন পাওয়া যাচ্ছে না — কিছুক্ষণ পরে আবার চেষ্টা করুন',
    en: 'Service temporarily unavailable — please try again shortly',
  },
  {
    match:
      /user (is )?unavailable|recipient.*(unavailable|blocked)|blocked.*(page|account)|\(#551\)/i,
    bn: 'কাস্টমারকে এখন মেসেজ পাঠানো যাচ্ছে না',
    en: 'This customer cannot be messaged right now',
  },
  {
    match: /permission|not authorized|\(#(?:10|200)\)/i,
    bn: 'এই মেসেজ পাঠানোর অনুমতি নেই — চ্যানেল আবার কানেক্ট করে দেখুন',
    en: 'No permission to send this message — try reconnecting the channel',
  },
  {
    match: /is not included in your plan/i,
    bn: 'এই সুবিধা আপনার প্যাকেজে নেই',
    en: 'This feature is not included in your plan',
  },
  {
    match: /no deliverable content/i,
    bn: 'পাঠানোর মতো কিছু নেই — মেসেজ আবার লিখে পাঠান',
    en: 'Message has no deliverable content — please write it again',
  },
  {
    // Any other Meta invalid-parameter rejection: honest generic,
    // code kept, raw English never shown in Bangla mode.
    match: /\(#100\)|invalid (parameter|field|key)/i,
    bn: 'প্ল্যাটফর্ম এই মেসেজটি গ্রহণ করেনি — আবার চেষ্টা করুন',
    en: 'The platform rejected this message as invalid — please try again',
  },
]

/**
 * Localise one stored provider error for display. Returns '' for
 * empty input. The `(#code)` prefix, when present, is always kept.
 */
export function localizeProviderError(
  raw: string | null | undefined,
  bn: boolean,
): string {
  const text = (raw ?? '').trim()
  if (!text) return ''
  const code = /\(#\d+\)/.exec(text)?.[0]
  const prefix = code ? `${code} ` : ''
  const known = KNOWN_ERRORS.find((entry) => entry.match.test(text))
  if (known) return `${prefix}${bn ? known.bn : known.en}`
  // A bare machine code (WHATSAPP_NOT_CONNECTED style) is never
  // shown raw in either language.
  if (/^[A-Z][A-Z0-9_]+$/.test(text)) {
    return bn
      ? `${prefix}পাঠানো যায়নি — আবার চেষ্টা করুন`
      : `${prefix}Could not send — please try again`
  }
  // Unknown: English mode keeps the raw text for diagnosis; Bangla
  // mode must not mix — generic Bangla + code only.
  return bn ? `${prefix}পাঠানো যায়নি — আবার চেষ্টা করুন` : text
}

/** Full failed-status label in one language, never mixed. */
export function failedMessageLabel(
  lastError: string | null | undefined,
  bn: boolean,
): string {
  const detail = localizeProviderError(lastError, bn)
  const failed = bn ? 'ফেইল হয়েছে' : 'Failed'
  return detail ? `${failed} — ${detail}` : failed
}
