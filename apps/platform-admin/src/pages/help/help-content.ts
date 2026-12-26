/**
 * Console Help & Tutorial content — the single source for /help.
 *
 * HOW BOSS ADDS A VIDEO (per topic):
 *   1. Upload the screen recording to YouTube (unlisted is fine) — or host
 *      an .mp4 anywhere reachable over https.
 *   2. Find the topic below by its `id` and add one line to it:
 *        videoUrl: 'https://www.youtube.com/watch?v=XXXXXXXXXXX',
 *      (a youtu.be / shorts / embed link, or a direct https .mp4 URL,
 *      also works — YouTube links embed, other URLs play as <video>).
 *   3. Commit + deploy as usual. The player appears on that topic only;
 *      topics without `videoUrl` show no player and no placeholder.
 *   To remove a video, delete the `videoUrl` line and redeploy.
 *
 * Content rules: every string exists natively in English AND Bangla
 * (never mixed on one surface); steps are short and numbered; only
 * real console options — no invented features or prices. `route` is
 * the deep link the topic's "Open" button follows. `icon` is a
 * lucide-react icon name, mapped to a component in ../help.tsx.
 */

export type HelpLang = 'en' | 'bn';
export type Localized = Record<HelpLang, string>;
export type LocalizedList = Record<HelpLang, string[]>;

export interface HelpCategory {
  id: string;
  icon: string;
  route: string;
  title: Localized;
  summary: Localized;
}

export interface HelpTopic {
  id: string;
  categoryId: string;
  icon: string;
  /** Deep link to the actual console screen this topic teaches. */
  route: string;
  keywords: LocalizedList;
  /** Optional: set to show a video player on this topic (see header). */
  videoUrl?: string;
  title: Localized;
  summary: Localized;
  steps: LocalizedList;
  tip?: Localized;
}

export const HELP_CATEGORIES: HelpCategory[] = [
  { id: 'overview', icon: 'LayoutDashboard', route: '/',
    title: { en: 'Overview', bn: 'ওভারভিউ' },
    summary: { en: 'Platform health at a glance', bn: 'এক নজরে প্ল্যাটফর্মের অবস্থা' } },
  { id: 'tenants', icon: 'Building', route: '/tenants',
    title: { en: 'Tenants', bn: 'টেন্যান্ট' },
    summary: { en: 'Find, filter and create tenants', bn: 'টেন্যান্ট খোঁজা, ফিল্টার ও তৈরি' } },
  { id: 'tenant-detail', icon: 'SlidersHorizontal', route: '/tenants',
    title: { en: 'Tenant detail', bn: 'টেন্যান্ট ডিটেইল' },
    summary: { en: 'One tenant: plan, features, usage, domains', bn: 'একটি টেন্যান্ট: প্ল্যান, ফিচার, ব্যবহার, ডোমেইন' } },
  { id: 'billing', icon: 'CreditCard', route: '/billing',
    title: { en: 'Billing', bn: 'বিলিং' },
    summary: { en: 'Invoices, proofs, coupons, plan requests', bn: 'ইনভয়েস, প্রুফ, কুপন, প্ল্যান রিকোয়েস্ট' } },
  { id: 'plans-features', icon: 'Layers', route: '/plans',
    title: { en: 'Plans, Features & Add-ons', bn: 'প্ল্যান, ফিচার ও অ্যাড-অন' },
    summary: { en: 'Packages and what they unlock', bn: 'প্যাকেজ আর তাতে যা আনলক হয়' } },
  { id: 'pricing', icon: 'Tags', route: '/pricing/rate-cards',
    title: { en: 'Pricing', bn: 'প্রাইসিং' },
    summary: { en: 'Rate cards, margin, what-if, approvals', bn: 'রেট কার্ড, মার্জিন, হোয়াট-ইফ, অনুমোদন' } },
  { id: 'platform', icon: 'Globe', route: '/domains',
    title: { en: 'Domains, Usage & Metrics', bn: 'ডোমেইন, ব্যবহার ও মেট্রিকস' },
    summary: { en: 'Routing, limits and revenue numbers', bn: 'রাউটিং, লিমিট আর আয়ের হিসাব' } },
  { id: 'website', icon: 'LayoutTemplate', route: '/landing',
    title: { en: 'Website', bn: 'ওয়েবসাইট' },
    summary: { en: 'Landing, media, blog, reviews', bn: 'ল্যান্ডিং, মিডিয়া, ব্লগ, রিভিউ' } },
  { id: 'inbox-leads', icon: 'MessagesSquare', route: '/inbox',
    title: { en: 'Inbox & Leads', bn: 'ইনবক্স ও লিড' },
    summary: { en: 'Sales conversations and new leads', bn: 'সেলস কথাবার্তা আর নতুন লিড' } },
  { id: 'settings', icon: 'Settings', route: '/settings',
    title: { en: 'Settings', bn: 'সেটিংস' },
    summary: { en: 'Platform-wide configuration', bn: 'পুরো প্ল্যাটফর্মের কনফিগারেশন' } },
  { id: 'users-audit', icon: 'Users', route: '/users',
    title: { en: 'Users, Audit & Account', bn: 'ইউজার, অডিট ও অ্যাকাউন্ট' },
    summary: { en: 'Console access and activity trail', bn: 'কনসোল অ্যাক্সেস আর কার্যক্রমের রেকর্ড' } },
];

export const HELP_TOPICS: HelpTopic[] = [
  // ---- Overview ----------------------------------------------------
  {
    id: 'overview-read', categoryId: 'overview', icon: 'LayoutDashboard', route: '/',
    keywords: { en: ['dashboard', 'total tenants', 'trial', 'paying', 'home'], bn: ['ড্যাশবোর্ড', 'মোট টেন্যান্ট', 'ট্রায়াল', 'পেয়িং'] },
    title: { en: 'Read the Overview', bn: 'ওভারভিউ পড়ুন' },
    summary: { en: 'Total, trial and paying tenants in one glance.', bn: 'মোট, ট্রায়ালে থাকা আর পেয়িং টেন্যান্ট এক নজরে।' },
    steps: {
      en: ['Open Overview from the sidebar.', 'Check total tenants, on-trial and paying counts at the top.', 'Scan the store list for plan, owner and status.', 'Click a store to open its tenant detail.'],
      bn: ['সাইডবার থেকে ওভারভিউ খুলুন।', 'উপরে মোট টেন্যান্ট, ট্রায়ালে থাকা আর পেয়িং সংখ্যা দেখুন।', 'স্টোরের তালিকায় প্ল্যান, ওনার আর স্ট্যাটাস দেখুন।', 'কোনো স্টোরে ক্লিক করলেই তার টেন্যান্ট ডিটেইল খুলবে।'],
    },
  },
  {
    id: 'overview-attention', categoryId: 'overview', icon: 'TriangleAlert', route: '/',
    keywords: { en: ['needs attention', 'low balance', 'sms balance', 'email balance', 'warning'], bn: ['নজর দেওয়া দরকার', 'ব্যালান্স কম', 'এসএমএস ব্যালান্স', 'ইমেইল ব্যালান্স'] },
    title: { en: 'Needs attention & low balances', bn: 'নজর দেওয়া দরকার ও ব্যালান্স কম' },
    summary: { en: 'Tenants running low on SMS or email credit.', bn: 'যেসব টেন্যান্টের এসএমএস বা ইমেইল ক্রেডিট কমে এসেছে।' },
    steps: {
      en: ['Open Overview.', 'Find the “Needs attention” / low-balance area.', 'Note which tenants are low on SMS or email.', 'Open the tenant to top up or check its usage.'],
      bn: ['ওভারভিউ খুলুন।', '“নজর দেওয়া দরকার” / ব্যালান্স কম অংশটি খুঁজুন।', 'কোন টেন্যান্টের এসএমএস বা ইমেইল কম, দেখে নিন।', 'টপ-আপ বা ব্যবহার দেখতে সেই টেন্যান্ট খুলুন।'],
    },
    tip: { en: 'Low balance stops tenant messages — clear this list first.', bn: 'ব্যালান্স কম থাকলে টেন্যান্টের মেসেজ বন্ধ হয়ে যায় — এই তালিকা আগে শেষ করুন।' },
  },
  {
    id: 'console-search', categoryId: 'overview', icon: 'Search', route: '/',
    keywords: { en: ['search', 'cmd k', 'ctrl k', 'find tenant', 'find user', 'invoice'], bn: ['খুঁজুন', 'সার্চ', 'টেন্যান্ট খোঁজা', 'ইউজার খোঁজা', 'ইনভয়েস'] },
    title: { en: 'Search the whole console (⌘K)', bn: 'পুরো কনসোলে খুঁজুন (⌘K)' },
    summary: { en: 'Jump to any tenant, user or invoice by name.', bn: 'নাম দিয়ে যেকোনো টেন্যান্ট, ইউজার বা ইনভয়েসে যান।' },
    steps: {
      en: ['Press ⌘K (or Ctrl+K), or click the search box in the header.', 'Type a tenant, user or invoice name/number.', 'Pick the result to jump straight to it.'],
      bn: ['⌘K (বা Ctrl+K) চাপুন, অথবা হেডারের সার্চ বক্সে ক্লিক করুন।', 'টেন্যান্ট, ইউজার বা ইনভয়েসের নাম/নম্বর লিখুন।', 'রেজাল্ট বেছে নিলেই সরাসরি সেখানে যাবেন।'],
    },
  },

  // ---- Tenants -----------------------------------------------------
  {
    id: 'tenants-find', categoryId: 'tenants', icon: 'Filter', route: '/tenants',
    keywords: { en: ['filter', 'status', 'search tenants', 'workspace', 'list'], bn: ['ফিল্টার', 'স্ট্যাটাস', 'টেন্যান্ট খোঁজা', 'তালিকা'] },
    title: { en: 'Find & filter tenants', bn: 'টেন্যান্ট খুঁজুন ও ফিল্টার করুন' },
    summary: { en: 'Search by name, narrow by status.', bn: 'নাম দিয়ে খুঁজুন, স্ট্যাটাস দিয়ে ছোট করুন।' },
    steps: {
      en: ['Open Tenants in the sidebar.', 'Type in the search box to match a store or owner.', 'Use the status filter to see only trial, active or suspended tenants.', 'Click a row to open that tenant.'],
      bn: ['সাইডবার থেকে টেন্যান্ট খুলুন।', 'স্টোর বা ওনারের নাম মেলাতে সার্চ বক্সে লিখুন।', 'শুধু ট্রায়াল, অ্যাক্টিভ বা সাসপেন্ডেড দেখতে স্ট্যাটাস ফিল্টার ব্যবহার করুন।', 'কোনো রো-তে ক্লিক করলেই সেই টেন্যান্ট খুলবে।'],
    },
  },
  {
    id: 'tenant-create', categoryId: 'tenants', icon: 'Plus', route: '/tenants/new',
    keywords: { en: ['new tenant', 'create store', 'add tenant', 'provision'], bn: ['নতুন টেন্যান্ট', 'স্টোর তৈরি', 'টেন্যান্ট যোগ'] },
    title: { en: 'Create a new tenant', bn: 'নতুন টেন্যান্ট তৈরি করুন' },
    summary: { en: 'Provision a store with owner and plan.', bn: 'ওনার আর প্ল্যানসহ একটি স্টোর চালু করুন।' },
    steps: {
      en: ['Open Tenants, then the new-tenant action.', 'Fill in store, owner and plan details.', 'Submit and wait for provisioning to finish.', 'Open the tenant to verify it is ready before handing over.'],
      bn: ['টেন্যান্ট খুলুন, তারপর নতুন টেন্যান্টের অপশনে যান।', 'স্টোর, ওনার আর প্ল্যানের তথ্য দিন।', 'সাবমিট করে প্রভিশনিং শেষ হওয়া পর্যন্ত অপেক্ষা করুন।', 'বুঝিয়ে দেওয়ার আগে টেন্যান্ট খুলে রেডি কিনা যাচাই করুন।'],
    },
    tip: { en: 'Converting a lead? Start from Leads so details pre-fill.', bn: 'লিড থেকে রূপান্তর করছেন? লিড থেকে শুরু করলে তথ্য আগে থেকে ভরা থাকবে।' },
  },

  // ---- Tenant detail -----------------------------------------------
  {
    id: 'tenant-subscription', categoryId: 'tenant-detail', icon: 'RefreshCw', route: '/tenants',
    keywords: { en: ['change plan', 'extend trial', 'cancel subscription', 'reactivate', 'suspend'], bn: ['প্ল্যান বদল', 'ট্রায়াল বাড়ানো', 'সাবস্ক্রিপশন বাতিল', 'আবার চালু', 'সাসপেন্ড'] },
    title: { en: 'Change plan, extend trial, cancel', bn: 'প্ল্যান বদল, ট্রায়াল বাড়ানো, বাতিল' },
    summary: { en: 'Subscription actions for one tenant.', bn: 'একটি টেন্যান্টের সাবস্ক্রিপশনের কাজ।' },
    steps: {
      en: ['Open the tenant from Tenants.', 'On Overview/Billing, choose Change plan, Extend trial or Cancel subscription.', 'Pick effective immediately or next period where offered.', 'Confirm, then re-check the subscription status shown.'],
      bn: ['টেন্যান্ট তালিকা থেকে টেন্যান্টটি খুলুন।', 'ওভারভিউ/বিলিং অংশে প্ল্যান বদল, ট্রায়াল বাড়ানো বা সাবস্ক্রিপশন বাতিল বেছে নিন।', 'যেখানে অপশন আছে, এখনই নাকি পরের পিরিয়ড থেকে — বেছে নিন।', 'কনফার্ম করে দেখানো সাবস্ক্রিপশন স্ট্যাটাস আবার যাচাই করুন।'],
    },
    tip: { en: 'Suspended or cancelled tenants can be reactivated from the same place.', bn: 'সাসপেন্ডেড বা বাতিল টেন্যান্ট একই জায়গা থেকে আবার চালু করা যায়।' },
  },
  {
    id: 'tenant-features', categoryId: 'tenant-detail', icon: 'ListChecks', route: '/tenants',
    keywords: { en: ['features tab', 'enable feature', 'disable feature', 'entitlement'], bn: ['ফিচার ট্যাব', 'ফিচার চালু', 'ফিচার বন্ধ'] },
    title: { en: 'Tenant features on/off', bn: 'টেন্যান্টের ফিচার চালু/বন্ধ' },
    summary: { en: 'What this tenant can actually use.', bn: 'এই টেন্যান্ট আসলে যা ব্যবহার করতে পারবে।' },
    steps: {
      en: ['Open the tenant, then the Features tab.', 'Review which features the plan includes vs. overrides.', 'Toggle a feature on or off for this tenant only.', 'Verify the change shows as effective.'],
      bn: ['টেন্যান্ট খুলুন, তারপর ফিচার ট্যাবে যান।', 'প্ল্যানে কোন ফিচার আছে আর কোনটা আলাদা করে দেওয়া, দেখুন।', 'শুধু এই টেন্যান্টের জন্য ফিচার চালু বা বন্ধ করুন।', 'পরিবর্তনটি কার্যকর দেখাচ্ছে কিনা যাচাই করুন।'],
    },
  },
  {
    id: 'tenant-addons', categoryId: 'tenant-detail', icon: 'Puzzle', route: '/tenants',
    keywords: { en: ['add-ons tab', 'attach add-on', 'remove add-on', 'extra module'], bn: ['অ্যাড-অন ট্যাব', 'অ্যাড-অন যোগ', 'অ্যাড-অন সরানো'] },
    title: { en: 'Tenant add-ons', bn: 'টেন্যান্টের অ্যাড-অন' },
    summary: { en: 'Attach or remove paid extras per tenant.', bn: 'টেন্যান্ট অনুযায়ী পেইড বাড়তি সুবিধা যোগ বা সরান।' },
    steps: {
      en: ['Open the tenant, then the Add-ons tab.', 'See attached add-ons and their billing state.', 'Attach a new add-on or remove an existing one.', 'Check the billing footprint reflects the change.'],
      bn: ['টেন্যান্ট খুলুন, তারপর অ্যাড-অন ট্যাবে যান।', 'যোগ করা অ্যাড-অন আর তার বিলিং অবস্থা দেখুন।', 'নতুন অ্যাড-অন যোগ করুন বা আগেরটি সরান।', 'বিলিং ফুটপ্রিন্টে পরিবর্তন এসেছে কিনা দেখুন।'],
    },
  },
  {
    id: 'tenant-usage-credits', categoryId: 'tenant-detail', icon: 'Gauge', route: '/tenants',
    keywords: { en: ['usage credits', 'override limit', 'sms balance', 'email balance', 'top up'], bn: ['ব্যবহার ও ক্রেডিট', 'লিমিট ওভাররাইড', 'এসএমএস ব্যালান্স', 'ইমেইল ব্যালান্স', 'টপ-আপ'] },
    title: { en: 'Usage, credits & limit overrides', bn: 'ব্যবহার, ক্রেডিট ও লিমিট ওভাররাইড' },
    summary: { en: 'Consumption vs. limit, SMS/email balance.', bn: 'লিমিটের বিপরীতে ব্যবহার, এসএমএস/ইমেইল ব্যালান্স।' },
    steps: {
      en: ['Open the tenant, then Usage & credits.', 'Compare used vs. plan limit per metric; watch near/over-limit marks.', 'Set an override only when this tenant needs a different limit.', 'Check SMS and email balances in the same area.'],
      bn: ['টেন্যান্ট খুলুন, তারপর ব্যবহার ও ক্রেডিটে যান।', 'প্রতিটি মেট্রিকে ব্যবহৃত বনাম প্ল্যান লিমিট মেলান; লিমিটের কাছে/উপরে চিহ্ন দেখুন।', 'এই টেন্যান্টের আলাদা লিমিট দরকার হলেই ওভাররাইড দিন।', 'একই জায়গায় এসএমএস আর ইমেইল ব্যালান্স দেখুন।'],
    },
  },
  {
    id: 'tenant-domains-stores', categoryId: 'tenant-detail', icon: 'Globe', route: '/tenants',
    keywords: { en: ['domains tab', 'primary domain', 'external store', 'sync error', 'hostname'], bn: ['ডোমেইন ট্যাব', 'প্রাইমারি ডোমেইন', 'বাইরের স্টোর', 'সিঙ্ক এরর'] },
    title: { en: 'Tenant domains & external stores', bn: 'টেন্যান্টের ডোমেইন ও বাইরের স্টোর' },
    summary: { en: 'Hostnames, primary domain, store bindings.', bn: 'হোস্টনেম, প্রাইমারি ডোমেইন, স্টোর বাইন্ডিং।' },
    steps: {
      en: ['Open the tenant, then Domains & stores.', 'Check each hostname and which one is primary.', 'Look for TLS or last-sync errors on bindings.', 'Fix DNS first if a domain is not healthy (see Domains help).'],
      bn: ['টেন্যান্ট খুলুন, তারপর ডোমেইন ও স্টোরে যান।', 'প্রতিটি হোস্টনেম আর কোনটি প্রাইমারি, দেখুন।', 'বাইন্ডিংয়ে TLS বা শেষ সিঙ্কের এরর আছে কিনা দেখুন।', 'ডোমেইন ঠিক না থাকলে আগে DNS ঠিক করুন (ডোমেইন হেল্প দেখুন)।'],
    },
  },
  {
    id: 'tenant-activity-delete', categoryId: 'tenant-detail', icon: 'History', route: '/tenants',
    keywords: { en: ['activity tab', 'delete tenant', 'owner access', 'history'], bn: ['অ্যাক্টিভিটি ট্যাব', 'টেন্যান্ট মুছুন', 'ওনার অ্যাক্সেস', 'ইতিহাস'] },
    title: { en: 'Activity, owner access & delete', bn: 'অ্যাক্টিভিটি, ওনার অ্যাক্সেস ও মুছে ফেলা' },
    summary: { en: 'What happened, who owns it, safe removal.', bn: 'কী ঘটেছে, ওনার কে, নিরাপদে সরানো।' },
    steps: {
      en: ['Open the tenant, then the Activity tab for its history.', 'Check owner access details on the Overview tab.', 'Delete only from the tenant actions, after confirming it is the right tenant.', 'Verify the tenant no longer appears in the list.'],
      bn: ['ইতিহাস দেখতে টেন্যান্ট খুলে অ্যাক্টিভিটি ট্যাবে যান।', 'ওভারভিউ ট্যাবে ওনার অ্যাক্সেসের তথ্য দেখুন।', 'সঠিক টেন্যান্ট নিশ্চিত হয়েই টেন্যান্ট অ্যাকশন থেকে মুছুন।', 'টেন্যান্টটি তালিকায় আর নেই কিনা যাচাই করুন।'],
    },
    tip: { en: 'Delete is destructive — prefer suspend/cancel when unsure.', bn: 'মুছে ফেলা ফেরানো যায় না — নিশ্চিত না হলে সাসপেন্ড/বাতিলই ভালো।' },
  },

  // ---- Billing -----------------------------------------------------
  {
    id: 'billing-invoices', categoryId: 'billing', icon: 'Receipt', route: '/billing',
    keywords: { en: ['invoices', 'open invoices', 'overdue', 'payments', 'collected'], bn: ['ইনভয়েস', 'খোলা ইনভয়েস', 'মেয়াদ পেরিয়েছে', 'পেমেন্ট', 'আদায়'] },
    title: { en: 'Invoices & payments', bn: 'ইনভয়েস ও পেমেন্ট' },
    summary: { en: 'Open, overdue and collected amounts.', bn: 'খোলা, মেয়াদ পেরোনো আর আদায় করা টাকা।' },
    steps: {
      en: ['Open Billing in the sidebar.', 'Check open and overdue invoice totals.', 'Open an invoice to see its lines, due date and status.', 'Cross-check recorded payments against the invoice.'],
      bn: ['সাইডবার থেকে বিলিং খুলুন।', 'খোলা আর মেয়াদ পেরোনো ইনভয়েসের মোট দেখুন।', 'লাইন, শেষ তারিখ আর স্ট্যাটাস দেখতে ইনভয়েস খুলুন।', 'ইনভয়েসের সঙ্গে রেকর্ড করা পেমেন্ট মিলিয়ে নিন।'],
    },
  },
  {
    id: 'billing-review-proof', categoryId: 'billing', icon: 'BadgeCheck', route: '/billing',
    keywords: { en: ['payment proof', 'review proof', 'screenshot', 'approve payment', 'pending proofs'], bn: ['পেমেন্ট প্রুফ', 'প্রুফ যাচাই', 'স্ক্রিনশট', 'পেমেন্ট অনুমোদন'] },
    title: { en: 'Review payment proofs', bn: 'পেমেন্ট প্রুফ যাচাই করুন' },
    summary: { en: 'Approve manual payments from evidence.', bn: 'প্রমাণ দেখে ম্যানুয়াল পেমেন্ট অনুমোদন করুন।' },
    steps: {
      en: ['Open Billing and find pending proofs awaiting review.', 'Open a proof: check amount, method, sender and screenshot.', 'Approve only when it matches the invoice; otherwise reject with care.', 'Confirm the invoice status updates after approval.'],
      bn: ['বিলিং খুলে যাচাইয়ের অপেক্ষায় থাকা প্রুফ খুঁজুন।', 'প্রুফ খুলুন: টাকা, মাধ্যম, পাঠানো ব্যক্তি আর স্ক্রিনশট দেখুন।', 'ইনভয়েসের সঙ্গে মিললেই অনুমোদন করুন; না মিললে সাবধানে বাতিল করুন।', 'অনুমোদনের পর ইনভয়েস স্ট্যাটাস বদলেছে কিনা নিশ্চিত করুন।'],
    },
  },
  {
    id: 'billing-coupons', categoryId: 'billing', icon: 'TicketPercent', route: '/billing',
    keywords: { en: ['coupons', 'discount code', 'percent', 'fixed', 'max uses', 'expires'], bn: ['কুপন', 'ডিসকাউন্ট কোড', 'শতাংশ', 'সর্বোচ্চ ব্যবহার', 'মেয়াদ'] },
    title: { en: 'Coupons', bn: 'কুপন' },
    summary: { en: 'Discount codes with limits and expiry.', bn: 'লিমিট আর মেয়াদসহ ডিসকাউন্ট কোড।' },
    steps: {
      en: ['Open Billing, then the Coupons area.', 'Create a code: percent or fixed, duration, max uses, expiry.', 'Save, then share the code with the intended tenant only.', 'Watch redeemed count so a code is not over-used.'],
      bn: ['বিলিং খুলুন, তারপর কুপন অংশে যান।', 'কোড তৈরি করুন: শতাংশ বা নির্দিষ্ট টাকা, মেয়াদকাল, সর্বোচ্চ ব্যবহার, শেষ তারিখ।', 'সেভ করে শুধু নির্দিষ্ট টেন্যান্টকেই কোড দিন।', 'কোড বেশি ব্যবহার হচ্ছে কিনা, রিডিম সংখ্যা দেখুন।'],
    },
  },
  {
    id: 'billing-plan-requests', categoryId: 'billing', icon: 'ClipboardList', route: '/billing',
    keywords: { en: ['plan requests', 'plan change', 'approve request', 'credit notes'], bn: ['প্ল্যান রিকোয়েস্ট', 'প্ল্যান বদল', 'রিকোয়েস্ট অনুমোদন', 'ক্রেডিট নোট'] },
    title: { en: 'Plan requests & credit notes', bn: 'প্ল্যান রিকোয়েস্ট ও ক্রেডিট নোট' },
    summary: { en: 'Tenant-requested changes awaiting a decision.', bn: 'সিদ্ধান্তের অপেক্ষায় টেন্যান্টের চাওয়া বদল।' },
    steps: {
      en: ['Open Billing and find plan requests.', 'Open a request: current plan, requested plan, effective timing.', 'Approve or decline; check any credit note created.', 'Verify the tenant subscription shows the result.'],
      bn: ['বিলিং খুলে প্ল্যান রিকোয়েস্ট খুঁজুন।', 'রিকোয়েস্ট খুলুন: বর্তমান প্ল্যান, চাওয়া প্ল্যান, কার্যকর হওয়ার সময়।', 'অনুমোদন বা বাতিল করুন; তৈরি হওয়া ক্রেডিট নোট দেখুন।', 'টেন্যান্টের সাবস্ক্রিপশনে ফলাফল দেখাচ্ছে কিনা যাচাই করুন।'],
    },
  },
  {
    id: 'billing-jobs', categoryId: 'billing', icon: 'CalendarClock', route: '/billing',
    keywords: { en: ['billing jobs', 'last run', 'last result', 'scheduled billing'], bn: ['বিলিং জব', 'শেষ রান', 'শেষ ফলাফল'] },
    title: { en: 'Billing jobs', bn: 'বিলিং জব' },
    summary: { en: 'Scheduled billing runs and their results.', bn: 'নির্ধারিত বিলিং রান আর তার ফলাফল।' },
    steps: {
      en: ['Open Billing, then Billing jobs.', 'Check last run time and last result per job.', 'If a run failed, note the error before retrying anything.', 'Re-check invoices after a successful run.'],
      bn: ['বিলিং খুলুন, তারপর বিলিং জবে যান।', 'প্রতিটি জবের শেষ রান আর শেষ ফলাফল দেখুন।', 'রান ব্যর্থ হলে আবার চেষ্টার আগে এররটি লিখে রাখুন।', 'সফল রানের পর ইনভয়েস আবার যাচাই করুন।'],
    },
  },

  // ---- Plans, Features & Add-ons -----------------------------------
  {
    id: 'plans-create-version', categoryId: 'plans-features', icon: 'Layers', route: '/plans',
    keywords: { en: ['new plan', 'plan version', 'pricing', 'limits', 'apply version'], bn: ['নতুন প্ল্যান', 'প্ল্যান ভার্সন', 'প্রাইসিং', 'লিমিট'] },
    title: { en: 'Create a plan / new version', bn: 'প্ল্যান তৈরি / নতুন ভার্সন' },
    summary: { en: 'Packages, limits and versioned pricing.', bn: 'প্যাকেজ, লিমিট আর ভার্সন অনুযায়ী প্রাইসিং।' },
    steps: {
      en: ['Open Plans in the sidebar.', 'Create a plan, or open one to add a new version.', 'Set pricing, billing cycle, features and limits.', 'Decide whether the version applies to existing subscriptions when asked.'],
      bn: ['সাইডবার থেকে প্ল্যান খুলুন।', 'প্ল্যান তৈরি করুন, অথবা একটি খুলে নতুন ভার্সন যোগ করুন।', 'প্রাইসিং, বিলিং সাইকেল, ফিচার আর লিমিট ঠিক করুন।', 'জিজ্ঞেস করলে ঠিক করুন ভার্সনটি চলমান সাবস্ক্রিপশনেও যাবে কিনা।'],
    },
    tip: { en: 'New version, not edits in place — old subscriptions keep their terms until applied.', bn: 'জায়গায় এডিট নয়, নতুন ভার্সন — প্রয়োগ না করা পর্যন্ত পুরোনো সাবস্ক্রিপশনের শর্ত একই থাকে।' },
  },
  {
    id: 'plans-visibility-default', categoryId: 'plans-features', icon: 'Eye', route: '/plans',
    keywords: { en: ['visibility', 'signup default', 'private plan', 'trial', 'public'], bn: ['দৃশ্যমানতা', 'সাইনআপ ডিফল্ট', 'প্রাইভেট প্ল্যান', 'ট্রায়াল'] },
    title: { en: 'Plan visibility & signup default', bn: 'প্ল্যানের দৃশ্যমানতা ও সাইনআপ ডিফল্ট' },
    summary: { en: 'Which plans shoppers see and start on.', bn: 'কোন প্ল্যান দেখা যাবে আর কোনটা দিয়ে শুরু হবে।' },
    steps: {
      en: ['Open Plans and pick the plan.', 'Set visibility (public/private) and trial behaviour.', 'Mark the signup default carefully — new signups land there.', 'Re-check the plan list badges after saving.'],
      bn: ['প্ল্যান খুলে নির্দিষ্ট প্ল্যানটি বেছে নিন।', 'দৃশ্যমানতা (পাবলিক/প্রাইভেট) আর ট্রায়ালের আচরণ ঠিক করুন।', 'সাইনআপ ডিফল্ট সাবধানে দিন — নতুন সাইনআপ সেখানেই যাবে।', 'সেভের পর প্ল্যান তালিকার ব্যাজ আবার দেখুন।'],
    },
  },
  {
    id: 'features-catalogue', categoryId: 'plans-features', icon: 'ListChecks', route: '/features',
    keywords: { en: ['features', 'catalogue', 'category', 'depends on', 'plans including'], bn: ['ফিচার', 'ক্যাটালগ', 'ক্যাটাগরি', 'নির্ভরতা'] },
    title: { en: 'Feature catalogue', bn: 'ফিচার ক্যাটালগ' },
    summary: { en: 'Every feature, its kind and dependencies.', bn: 'প্রতিটি ফিচার, তার ধরন আর নির্ভরতা।' },
    steps: {
      en: ['Open Features in the sidebar.', 'Filter by category or kind to find a feature.', 'Check “Depends on” and which plans include it before changing anything.', 'Convert to add-on only when it should be sold separately.'],
      bn: ['সাইডবার থেকে ফিচার খুলুন।', 'ক্যাটাগরি বা ধরন দিয়ে ফিল্টার করে ফিচার খুঁজুন।', 'কিছু বদলানোর আগে “নির্ভর করে” আর কোন প্ল্যানে আছে দেখুন।', 'আলাদা করে বিক্রি হলেই অ্যাড-অনে রূপান্তর করুন।'],
    },
  },
  {
    id: 'addons-create-convert', categoryId: 'plans-features', icon: 'Puzzle', route: '/add-ons',
    keywords: { en: ['new add-on', 'convert feature', 'dry run', 'monthly', 'one-time'], bn: ['নতুন অ্যাড-অন', 'ফিচার রূপান্তর', 'ড্রাই-রান', 'মাসিক', 'এককালীন'] },
    title: { en: 'Create / convert add-ons', bn: 'অ্যাড-অন তৈরি / রূপান্তর' },
    summary: { en: 'Sell extras monthly, yearly or one-time.', bn: 'বাড়তি সুবিধা মাসিক, বাৎসরিক বা এককালীন বিক্রি করুন।' },
    steps: {
      en: ['Open Add-ons in the sidebar.', 'Create a new add-on, or convert an existing feature.', 'Set price and cycle (monthly/yearly/one-time/custom days).', 'Read the dry-run preview before confirming a conversion.'],
      bn: ['সাইডবার থেকে অ্যাড-অন খুলুন।', 'নতুন অ্যাড-অন তৈরি করুন, অথবা চলমান ফিচার রূপান্তর করুন।', 'দাম আর সাইকেল ঠিক করুন (মাসিক/বাৎসরিক/এককালীন/কাস্টম দিন)।', 'রূপান্তর নিশ্চিত করার আগে ড্রাই-রান প্রিভিউ পড়ুন।'],
    },
  },
  {
    id: 'plans-metering', categoryId: 'plans-features', icon: 'CircleDollarSign', route: '/plans',
    keywords: { en: ['per-order', 'metering', 'over-limit', 'strict blocking', 'setup fee'], bn: ['প্রতি অর্ডার', 'মিটারিং', 'লিমিটের উপরে', 'কড়া ব্লক'] },
    title: { en: 'Per-order metering & over-limit', bn: 'প্রতি-অর্ডার মিটারিং ও লিমিটের উপরে' },
    summary: { en: 'How usage charges and limits behave.', bn: 'ব্যবহারের চার্জ আর লিমিট কীভাবে কাজ করে।' },
    steps: {
      en: ['Open Plans and edit the plan version.', 'Review metering: per-order rate tiers and calendar meters.', 'Set over-limit behaviour (for example strict blocking).', 'Save as a new version and check the margin preview.'],
      bn: ['প্ল্যান খুলে প্ল্যান ভার্সন এডিট করুন।', 'মিটারিং দেখুন: প্রতি-অর্ডার রেট টিয়ার আর ক্যালেন্ডার মিটার।', 'লিমিটের উপরে গেলে আচরণ ঠিক করুন (যেমন কড়া ব্লক)।', 'নতুন ভার্সন হিসেবে সেভ করে মার্জিন প্রিভিউ দেখুন।'],
    },
  },

  // ---- Pricing -----------------------------------------------------
  {
    id: 'pricing-rate-cards', categoryId: 'pricing', icon: 'Tags', route: '/pricing/rate-cards',
    keywords: { en: ['rate cards', 'new version', 'publish', 'meters', 'vendor invoice'], bn: ['রেট কার্ড', 'নতুন ভার্সন', 'প্রকাশ', 'মিটার'] },
    title: { en: 'Rate cards', bn: 'রেট কার্ড' },
    summary: { en: 'Cost rates behind pricing, versioned.', bn: 'প্রাইসিংয়ের পেছনের খরচের রেট, ভার্সনসহ।' },
    steps: {
      en: ['Open Pricing → Rate cards.', 'Review latest prices and history before changing.', 'Create a new version with effective-from date and source.', 'Publish only after checking meters and assumptions.'],
      bn: ['প্রাইসিং → রেট কার্ড খুলুন।', 'বদলানোর আগে সর্বশেষ দাম আর ইতিহাস দেখুন।', 'কার্যকর তারিখ আর উৎসসহ নতুন ভার্সন তৈরি করুন।', 'মিটার আর ধারণাগুলো যাচাই করেই প্রকাশ করুন।'],
    },
  },
  {
    id: 'pricing-margin', categoryId: 'pricing', icon: 'Scale', route: '/pricing/margin',
    keywords: { en: ['margin', 'loss-making', 'fleet margin', 'alerts', 'tenant cost'], bn: ['মার্জিন', 'লোকসানি', 'ফ্লিট মার্জিন', 'অ্যালার্ট'] },
    title: { en: 'Margin dashboard', bn: 'মার্জিন ড্যাশবোর্ড' },
    summary: { en: 'Fleet margin, loss-makers first.', bn: 'ফ্লিট মার্জিন, লোকসানিরা আগে।' },
    steps: {
      en: ['Open Pricing → Margin.', 'Read fleet summary, then alerts (critical first).', 'Open a loss-making tenant to see revenue vs. cost.', 'Act via plan/add-on pricing — not by editing numbers here.'],
      bn: ['প্রাইসিং → মার্জিন খুলুন।', 'ফ্লিট সারাংশ পড়ুন, তারপর অ্যালার্ট (গুরুতর আগে)।', 'আয় বনাম খরচ দেখতে লোকসানি টেন্যান্ট খুলুন।', 'এখানে সংখ্যা এডিট নয় — প্ল্যান/অ্যাড-অন প্রাইসিং দিয়ে ব্যবস্থা নিন।'],
    },
  },
  {
    id: 'pricing-what-if', categoryId: 'pricing', icon: 'FlaskConical', route: '/pricing/what-if',
    keywords: { en: ['what-if', 'simulation', 'floor', 'fleet impact', 'before after'], bn: ['হোয়াট-ইফ', 'সিমুলেশন', 'ফ্লোর', 'ফ্লিট প্রভাব'] },
    title: { en: 'What-if simulation', bn: 'হোয়াট-ইফ সিমুলেশন' },
    summary: { en: 'Test a price change before it is real.', bn: 'আসল করার আগে দাম বদল পরীক্ষা করুন।' },
    steps: {
      en: ['Open Pricing → What-if.', 'Adjust the simulated values.', 'Compare before/after fleet margin and loss-making tenants.', 'Only then apply the change through plans or rate cards.'],
      bn: ['প্রাইসিং → হোয়াট-ইফ খুলুন।', 'সিমুলেশনের মান বদলান।', 'আগে/পরের ফ্লিট মার্জিন আর লোকসানি টেন্যান্ট মেলান।', 'তারপরই প্ল্যান বা রেট কার্ড দিয়ে বদলটি প্রয়োগ করুন।'],
    },
    tip: { en: 'Simulation changes nothing live — it is a safe sandbox.', bn: 'সিমুলেশনে লাইভ কিছু বদলায় না — এটি নিরাপদ পরীক্ষার জায়গা।' },
  },
  {
    id: 'pricing-approvals', categoryId: 'pricing', icon: 'ShieldCheck', route: '/pricing/approvals',
    keywords: { en: ['approvals', 'publish approvals', 'maker', 'approve config'], bn: ['অনুমোদন', 'প্রকাশের অনুমোদন', 'মেকার'] },
    title: { en: 'Publish approvals', bn: 'প্রকাশের অনুমোদন' },
    summary: { en: 'Commercial configs awaiting approval.', bn: 'অনুমোদনের অপেক্ষায় বাণিজ্যিক কনফিগ।' },
    steps: {
      en: ['Open Pricing → Approvals.', 'Review each rate card / config: maker, version, effective-from.', 'Approve only what you have verified.', 'Confirm it leaves the awaiting list.'],
      bn: ['প্রাইসিং → অনুমোদন খুলুন।', 'প্রতিটি রেট কার্ড/কনফিগ দেখুন: মেকার, ভার্সন, কার্যকর তারিখ।', 'যাচাই করা জিনিসই অনুমোদন করুন।', 'অপেক্ষার তালিকা থেকে সরে গেছে কিনা নিশ্চিত করুন।'],
    },
  },

  // ---- Domains, Usage & Metrics ------------------------------------
  {
    id: 'domains-config', categoryId: 'platform', icon: 'Globe', route: '/domains',
    keywords: { en: ['domain configuration', 'base domain', 'console host', 'cname target', 'tls'], bn: ['ডোমেইন কনফিগারেশন', 'বেস ডোমেইন', 'কনসোল হোস্ট', 'TLS'] },
    title: { en: 'Domain configuration', bn: 'ডোমেইন কনফিগারেশন' },
    summary: { en: 'Base domains, hosts and routing targets.', bn: 'বেস ডোমেইন, হোস্ট আর রাউটিং টার্গেট।' },
    steps: {
      en: ['Open Domains in the sidebar.', 'Review base domains, console/landing hosts and the CNAME target.', 'Change one value at a time and save.', 'Verify public URLs still resolve after the change.'],
      bn: ['সাইডবার থেকে ডোমেইন খুলুন।', 'বেস ডোমেইন, কনসোল/ল্যান্ডিং হোস্ট আর CNAME টার্গেট দেখুন।', 'একবারে একটি মান বদলে সেভ করুন।', 'বদলের পর পাবলিক URL ঠিকমতো খুলছে কিনা যাচাই করুন।'],
    },
    tip: { en: 'Wrong base domain breaks every tenant URL — double-check before saving.', bn: 'ভুল বেস ডোমেইন সব টেন্যান্ট URL ভেঙে দেয় — সেভের আগে দুবার দেখুন।' },
  },
  {
    id: 'domains-tenant-dns', categoryId: 'platform', icon: 'Network', route: '/domains',
    keywords: { en: ['tenant domains', 'add domain', 'dns records', 'primary', 'redirect'], bn: ['টেন্যান্ট ডোমেইন', 'ডোমেইন যোগ', 'DNS রেকর্ড', 'প্রাইমারি'] },
    title: { en: 'Tenant domains & DNS', bn: 'টেন্যান্ট ডোমেইন ও DNS' },
    summary: { en: 'Add a hostname, check DNS and TLS health.', bn: 'হোস্টনেম যোগ করুন, DNS আর TLS অবস্থা দেখুন।' },
    steps: {
      en: ['Open Domains, then the tenant domains list.', 'Add the tenant domain and copy the DNS records shown.', 'Wait for DNS, then re-check status/TLS health.', 'Set primary / redirect-to-main only once healthy.'],
      bn: ['ডোমেইন খুলুন, তারপর টেন্যান্ট ডোমেইনের তালিকায় যান।', 'টেন্যান্ট ডোমেইন যোগ করে দেখানো DNS রেকর্ড কপি করুন।', 'DNS ছড়ানোর অপেক্ষা করে স্ট্যাটাস/TLS অবস্থা আবার দেখুন।', 'ঠিক হলেই প্রাইমারি / মেইনে রিডাইরেক্ট ঠিক করুন।'],
    },
  },
  {
    id: 'usage-over-limit', categoryId: 'platform', icon: 'Gauge', route: '/usage',
    keywords: { en: ['usage', 'over limit', 'warnings', 'per-tenant usage', 'consumption'], bn: ['ব্যবহার', 'লিমিটের উপরে', 'সতর্কতা', 'টেন্যান্ট অনুযায়ী ব্যবহার'] },
    title: { en: 'Usage & over-limit tenants', bn: 'ব্যবহার ও লিমিটের উপরের টেন্যান্ট' },
    summary: { en: 'Plan consumption across all tenants.', bn: 'সব টেন্যান্টের প্ল্যান ব্যবহার।' },
    steps: {
      en: ['Open Usage in the sidebar.', 'Check warnings and rows above their effective limit.', 'Search a tenant to see its per-metric usage.', 'Open the tenant to override a limit or change its plan.'],
      bn: ['সাইডবার থেকে ব্যবহার খুলুন।', 'সতর্কতা আর কার্যকর লিমিটের উপরের রো দেখুন।', 'মেট্রিক অনুযায়ী ব্যবহার দেখতে টেন্যান্ট খুঁজুন।', 'লিমিট ওভাররাইড বা প্ল্যান বদলাতে টেন্যান্টটি খুলুন।'],
    },
  },
  {
    id: 'metrics-read', categoryId: 'platform', icon: 'ChartColumn', route: '/metrics',
    keywords: { en: ['metrics', 'mrr', 'churn', 'collections', 'revenue', 'trials'], bn: ['মেট্রিকস', 'MRR', 'চার্ন', 'আদায়', 'আয়', 'ট্রায়াল'] },
    title: { en: 'Metrics: MRR, churn, collections', bn: 'মেট্রিকস: MRR, চার্ন, আদায়' },
    summary: { en: 'Recurring revenue, trials and churn.', bn: 'নিয়মিত আয়, ট্রায়াল আর চার্ন।' },
    steps: {
      en: ['Open Metrics in the sidebar.', 'Read MRR, paying subscriptions and open/overdue invoices.', 'Check churn and unconverted trials for the window shown.', 'Use top plans by MRR to see what actually sells.'],
      bn: ['সাইডবার থেকে মেট্রিকস খুলুন।', 'MRR, পেয়িং সাবস্ক্রিপশন আর খোলা/মেয়াদ পেরোনো ইনভয়েস দেখুন।', 'দেখানো সময়ের চার্ন আর রূপান্তর না হওয়া ট্রায়াল দেখুন।', 'আসলে কী বিক্রি হয়, MRR অনুযায়ী শীর্ষ প্ল্যানে দেখুন।'],
    },
  },

  // ---- Website -----------------------------------------------------
  {
    id: 'website-landing', categoryId: 'website', icon: 'LayoutTemplate', route: '/landing',
    keywords: { en: ['landing', 'draft', 'publish', 'snapshot', 'homepage content'], bn: ['ল্যান্ডিং', 'ড্রাফট', 'প্রকাশ', 'হোমপেজ কনটেন্ট'] },
    title: { en: 'Landing page content', bn: 'ল্যান্ডিং পেজের কনটেন্ট' },
    summary: { en: 'Edit draft, publish when ready.', bn: 'ড্রাফট এডিট করুন, রেডি হলে প্রকাশ করুন।' },
    steps: {
      en: ['Open Website → Landing.', 'Edit the draft content; watch for “not saved yet”.', 'Save, review, then publish the snapshot.', 'Open the public site to verify what visitors see.'],
      bn: ['ওয়েবসাইট → ল্যান্ডিং খুলুন।', 'ড্রাফট কনটেন্ট এডিট করুন; “এখনো সেভ হয়নি” খেয়াল করুন।', 'সেভ করে দেখে নিয়ে স্ন্যাপশট প্রকাশ করুন।', 'ভিজিটর যা দেখে, পাবলিক সাইট খুলে যাচাই করুন।'],
    },
  },
  {
    id: 'website-media', categoryId: 'website', icon: 'Images', route: '/media',
    keywords: { en: ['media', 'upload', 'folders', 'tags', 'storage', 'rename'], bn: ['মিডিয়া', 'আপলোড', 'ফোল্ডার', 'ট্যাগ', 'স্টোরেজ'] },
    title: { en: 'Media library', bn: 'মিডিয়া লাইব্রেরি' },
    summary: { en: 'Upload, organise and reuse files.', bn: 'ফাইল আপলোড, সাজানো আর আবার ব্যবহার।' },
    steps: {
      en: ['Open Website → Media.', 'Drop files to upload, or pick them manually.', 'Organise with folders and tags; rename when unclear.', 'Check “Used in” before deleting anything.'],
      bn: ['ওয়েবসাইট → মিডিয়া খুলুন।', 'ফাইল টেনে ছাড়ুন, অথবা নিজে বেছে আপলোড করুন।', 'ফোল্ডার আর ট্যাগ দিয়ে সাজান; অস্পষ্ট হলে নাম বদলান।', 'কিছু মোছার আগে “কোথায় ব্যবহৃত” দেখুন।'],
    },
  },
  {
    id: 'website-blog', categoryId: 'website', icon: 'Newspaper', route: '/blog',
    keywords: { en: ['blog', 'post', 'category', 'tag', 'publish post'], bn: ['ব্লগ', 'পোস্ট', 'ক্যাটাগরি', 'ট্যাগ', 'পোস্ট প্রকাশ'] },
    title: { en: 'Blog posts, categories & tags', bn: 'ব্লগ পোস্ট, ক্যাটাগরি ও ট্যাগ' },
    summary: { en: 'Publish articles on the public site.', bn: 'পাবলিক সাইটে আর্টিকেল প্রকাশ করুন।' },
    steps: {
      en: ['Open Website → Blog.', 'Create or edit a post: title, slug, category, tags.', 'Set status to published when ready.', 'Verify the post on the public site.'],
      bn: ['ওয়েবসাইট → ব্লগ খুলুন।', 'পোস্ট তৈরি বা এডিট করুন: শিরোনাম, স্লাগ, ক্যাটাগরি, ট্যাগ।', 'রেডি হলে স্ট্যাটাস প্রকাশিত করুন।', 'পাবলিক সাইটে পোস্টটি যাচাই করুন।'],
    },
  },
  {
    id: 'website-case-reviews', categoryId: 'website', icon: 'BookOpen', route: '/case-studies',
    keywords: { en: ['case studies', 'client reviews', 'testimonial', 'logo', 'youtube'], bn: ['কেস স্টাডি', 'ক্লায়েন্ট রিভিউ', 'প্রশংসাপত্র', 'লোগো'] },
    title: { en: 'Case studies & client reviews', bn: 'কেস স্টাডি ও ক্লায়েন্ট রিভিউ' },
    summary: { en: 'Proof content for the public site.', bn: 'পাবলিক সাইটের জন্য প্রমাণ কনটেন্ট।' },
    steps: {
      en: ['Open Website → Case studies or Client Reviews.', 'Add/edit the entry with client, title and status.', 'Attach the company logo from media where asked.', 'Publish, then verify it on the public site.'],
      bn: ['ওয়েবসাইট → কেস স্টাডি বা ক্লায়েন্ট রিভিউ খুলুন।', 'ক্লায়েন্ট, শিরোনাম আর স্ট্যাটাসসহ এন্ট্রি যোগ/এডিট করুন।', 'যেখানে চাওয়া হয়েছে, মিডিয়া থেকে কোম্পানির লোগো দিন।', 'প্রকাশ করে পাবলিক সাইটে যাচাই করুন।'],
    },
  },

  // ---- Inbox & Leads -----------------------------------------------
  {
    id: 'leads-work', categoryId: 'inbox-leads', icon: 'UserPlus', route: '/leads',
    keywords: { en: ['leads', 'follow-up', 'assigned', 'status', 'attempts', 'overdue'], bn: ['লিড', 'ফলো-আপ', 'দায়িত্বপ্রাপ্ত', 'স্ট্যাটাস', 'চেষ্টা'] },
    title: { en: 'Work the leads list', bn: 'লিডের তালিকা সামলান' },
    summary: { en: 'Follow-ups, assignment and status.', bn: 'ফলো-আপ, দায়িত্ব আর স্ট্যাটাস।' },
    steps: {
      en: ['Open Leads in the sidebar.', 'Filter by status; clear overdue follow-ups first.', 'Open a lead: contact, source, message, attempts.', 'Update status and next follow-up after each contact.'],
      bn: ['সাইডবার থেকে লিড খুলুন।', 'স্ট্যাটাস দিয়ে ফিল্টার করুন; মেয়াদ পেরোনো ফলো-আপ আগে শেষ করুন।', 'লিড খুলুন: যোগাযোগ, উৎস, মেসেজ, চেষ্টার সংখ্যা।', 'প্রতিটি যোগাযোগের পর স্ট্যাটাস আর পরের ফলো-আপ আপডেট করুন।'],
    },
  },
  {
    id: 'lead-convert', categoryId: 'inbox-leads', icon: 'Rocket', route: '/leads',
    keywords: { en: ['convert lead', 'lead to tenant', 'converted'], bn: ['লিড রূপান্তর', 'লিড থেকে টেন্যান্ট'] },
    title: { en: 'Convert a lead to a tenant', bn: 'লিডকে টেন্যান্টে রূপান্তর করুন' },
    summary: { en: 'Pre-filled tenant creation from a lead.', bn: 'লিড থেকে আগে-ভরা তথ্যে টেন্যান্ট তৈরি।' },
    steps: {
      en: ['Open Leads and pick the ready lead.', 'Use its convert action — the tenant form pre-fills.', 'Complete plan/owner details and submit.', 'Confirm the lead shows as converted to that tenant.'],
      bn: ['লিড খুলে রেডি লিডটি বেছে নিন।', 'তার রূপান্তর অপশন ব্যবহার করুন — টেন্যান্ট ফর্ম আগে থেকে ভরা থাকবে।', 'প্ল্যান/ওনারের তথ্য শেষ করে সাবমিট করুন।', 'লিডটি সেই টেন্যান্টে রূপান্তরিত দেখাচ্ছে কিনা নিশ্চিত করুন।'],
    },
  },
  {
    id: 'inbox-reply', categoryId: 'inbox-leads', icon: 'MessagesSquare', route: '/inbox',
    keywords: { en: ['inbox', 'reply', 'conversation', 'channel', 'assign'], bn: ['ইনবক্স', 'উত্তর', 'কথাবার্তা', 'চ্যানেল', 'দায়িত্ব'] },
    title: { en: 'Inbox: read, assign, reply', bn: 'ইনবক্স: পড়ুন, দায়িত্ব দিন, উত্তর দিন' },
    summary: { en: 'Sales & support conversations in one place.', bn: 'সেলস ও সাপোর্ট কথাবার্তা এক জায়গায়।' },
    steps: {
      en: ['Open Inbox in the sidebar.', 'Filter by channel/status; unassigned first.', 'Open a conversation, assign an owner, then reply.', 'Set the status so the next person sees where it stands.'],
      bn: ['সাইডবার থেকে ইনবক্স খুলুন।', 'চ্যানেল/স্ট্যাটাস দিয়ে ফিল্টার করুন; দায়িত্বহীন আগে।', 'কথাবার্তা খুলে দায়িত্বপ্রাপ্ত ঠিক করে উত্তর দিন।', 'স্ট্যাটাস ঠিক করুন যাতে পরের জন অবস্থা বুঝতে পারে।'],
    },
  },
  {
    id: 'inbox-new-whatsapp', categoryId: 'inbox-leads', icon: 'MessageSquare', route: '/inbox',
    keywords: { en: ['new whatsapp', 'template', 'start conversation', 'whatsapp number'], bn: ['নতুন হোয়াটসঅ্যাপ', 'টেমপ্লেট', 'কথা শুরু'] },
    title: { en: 'Start a WhatsApp conversation', bn: 'হোয়াটসঅ্যাপ কথাবার্তা শুরু করুন' },
    summary: { en: 'Message a number first, with a template.', bn: 'টেমপ্লেট দিয়ে আগে নম্বরে মেসেজ পাঠান।' },
    steps: {
      en: ['Open Inbox, then the new WhatsApp conversation action.', 'Enter the WhatsApp number.', 'Pick a template name if the flow asks for one.', 'Send, then continue in the conversation thread.'],
      bn: ['ইনবক্স খুলুন, তারপর নতুন হোয়াটসঅ্যাপ কথাবার্তার অপশনে যান।', 'হোয়াটসঅ্যাপ নম্বর দিন।', 'ফ্লো চাইলে টেমপ্লেটের নাম বেছে নিন।', 'পাঠিয়ে কথাবার্তার থ্রেডেই চালিয়ে যান।'],
    },
  },

  // ---- Settings ----------------------------------------------------
  {
    id: 'settings-branding', categoryId: 'settings', icon: 'Palette', route: '/settings/branding',
    keywords: { en: ['branding', 'platform name', 'logo', 'general settings'], bn: ['ব্র্যান্ডিং', 'প্ল্যাটফর্মের নাম', 'লোগো'] },
    title: { en: 'Branding', bn: 'ব্র্যান্ডিং' },
    summary: { en: 'Platform name and logo shown in the console.', bn: 'কনসোলে দেখানো প্ল্যাটফর্মের নাম আর লোগো।' },
    steps: {
      en: ['Open Settings → Branding.', 'Update platform name / logo.', 'Save and check the sidebar brand updates.', 'Verify light and dark themes both look right.'],
      bn: ['সেটিংস → ব্র্যান্ডিং খুলুন।', 'প্ল্যাটফর্মের নাম / লোগো আপডেট করুন।', 'সেভ করে সাইডবারের ব্র্যান্ড বদলেছে কিনা দেখুন।', 'লাইট আর ডার্ক দুই থিমেই ঠিক দেখাচ্ছে কিনা যাচাই করুন।'],
    },
  },
  {
    id: 'settings-trial-org-limit', categoryId: 'settings', icon: 'Clock', route: '/settings/trial',
    keywords: { en: ['trial defaults', 'organization limit', 'general'], bn: ['ট্রায়াল ডিফল্ট', 'অর্গানাইজেশন লিমিট'] },
    title: { en: 'Trial defaults & organization limit', bn: 'ট্রায়াল ডিফল্ট ও অর্গানাইজেশন লিমিট' },
    summary: { en: 'What new signups start with.', bn: 'নতুন সাইনআপ যা দিয়ে শুরু করে।' },
    steps: {
      en: ['Open Settings → Trial defaults.', 'Set the default trial behaviour for new tenants.', 'Open Organization limit for the per-account cap.', 'Save each section and re-check the values shown.'],
      bn: ['সেটিংস → ট্রায়াল ডিফল্ট খুলুন।', 'নতুন টেন্যান্টের ডিফল্ট ট্রায়াল আচরণ ঠিক করুন।', 'অ্যাকাউন্ট প্রতি সীমার জন্য অর্গানাইজেশন লিমিট খুলুন।', 'প্রতিটি অংশ সেভ করে দেখানো মান আবার যাচাই করুন।'],
    },
  },
  {
    id: 'settings-payment-tax', categoryId: 'settings', icon: 'CreditCard', route: '/settings/payment-methods',
    keywords: { en: ['payment methods', 'tax', 'gateway', 'manual payment'], bn: ['পেমেন্ট মাধ্যম', 'ট্যাক্স', 'গেটওয়ে', 'ম্যানুয়াল পেমেন্ট'] },
    title: { en: 'Payment methods & tax', bn: 'পেমেন্ট মাধ্যম ও ট্যাক্স' },
    summary: { en: 'How tenants can pay, and tax applied.', bn: 'টেন্যান্ট কীভাবে পেমেন্ট করবে, আর ট্যাক্স।' },
    steps: {
      en: ['Open Settings → Payment methods.', 'Enable/configure only methods that are truly ready to collect.', 'Open Tax and review the rate applied to invoices.', 'Run a test invoice check in Billing after changes.'],
      bn: ['সেটিংস → পেমেন্ট মাধ্যম খুলুন।', 'সত্যিই আদায়ের জন্য রেডি মাধ্যমই চালু/কনফিগার করুন।', 'ট্যাক্স খুলে ইনভয়েসে বসানো হার দেখুন।', 'বদলের পর বিলিংয়ে পরীক্ষামূলক ইনভয়েস যাচাই করুন।'],
    },
    tip: { en: 'Never enable a method whose collection path is unverified.', bn: 'আদায়ের পথ যাচাই না হওয়া মাধ্যম কখনো চালু করবেন না।' },
  },
  {
    id: 'settings-email-sms', categoryId: 'settings', icon: 'Mail', route: '/settings/smtp',
    keywords: { en: ['smtp', 'sms gateway', 'tenant email pricing', 'tenant sms pricing'], bn: ['SMTP', 'এসএমএস গেটওয়ে', 'টেন্যান্ট ইমেইল প্রাইসিং', 'টেন্যান্ট এসএমএস প্রাইসিং'] },
    title: { en: 'Email & SMS gateways and pricing', bn: 'ইমেইল ও এসএমএস গেটওয়ে এবং প্রাইসিং' },
    summary: { en: 'Platform sending, and what tenants pay.', bn: 'প্ল্যাটফর্মের পাঠানো, আর টেন্যান্ট যা দেয়।' },
    steps: {
      en: ['Open Settings → Platform email (SMTP) / Platform SMS gateway.', 'Configure the sender and test before relying on it.', 'Set tenant-side prices in Tenant email pricing / Tenant SMS pricing.', 'Watch tenant balances on Overview after changes.'],
      bn: ['সেটিংস → প্ল্যাটফর্ম ইমেইল (SMTP) / প্ল্যাটফর্ম এসএমএস গেটওয়ে খুলুন।', 'পাঠানোর ব্যবস্থা কনফিগার করে নির্ভর করার আগে পরীক্ষা করুন।', 'টেন্যান্ট ইমেইল প্রাইসিং / টেন্যান্ট এসএমএস প্রাইসিংয়ে টেন্যান্টের দাম ঠিক করুন।', 'বদলের পর ওভারভিউতে টেন্যান্ট ব্যালান্স খেয়াল করুন।'],
    },
  },
  {
    id: 'settings-auth-channels', categoryId: 'settings', icon: 'KeyRound', route: '/settings/oauth',
    keywords: { en: ['oauth', 'security', 'inbox channels', 'marketing attribution', 'sales inbox'], bn: ['OAuth', 'সিকিউরিটি', 'ইনবক্স চ্যানেল', 'মার্কেটিং অ্যাট্রিবিউশন'] },
    title: { en: 'OAuth, security & inbox channels', bn: 'OAuth, সিকিউরিটি ও ইনবক্স চ্যানেল' },
    summary: { en: 'Sign-in providers and channel connections.', bn: 'সাইন-ইন প্রোভাইডার আর চ্যানেল সংযোগ।' },
    steps: {
      en: ['Open Settings → OAuth for sign-in providers.', 'Security (superadmin) holds platform security policy.', 'Inbox channels / Sales & support inbox configure messaging.', 'Test sign-in and a channel message after any change.'],
      bn: ['সাইন-ইন প্রোভাইডারের জন্য সেটিংস → OAuth খুলুন।', 'সিকিউরিটি (সুপারঅ্যাডমিন) অংশে প্ল্যাটফর্ম সিকিউরিটি নীতি থাকে।', 'ইনবক্স চ্যানেল / সেলস ও সাপোর্ট ইনবক্সে মেসেজিং কনফিগার হয়।', 'যেকোনো বদলের পর সাইন-ইন আর চ্যানেল মেসেজ পরীক্ষা করুন।'],
    },
  },
  {
    id: 'settings-maintenance-retention', categoryId: 'settings', icon: 'Wrench', route: '/settings/maintenance',
    keywords: { en: ['maintenance', 'media retention', 'media storage', 'ad tracking', 'own-site tracking'], bn: ['মেইনটেন্যান্স', 'মিডিয়া রিটেনশন', 'মিডিয়া স্টোরেজ', 'অ্যাড ট্র্যাকিং'] },
    title: { en: 'Maintenance, retention, storage & tracking', bn: 'মেইনটেন্যান্স, রিটেনশন, স্টোরেজ ও ট্র্যাকিং' },
    summary: { en: 'Platform operations switches.', bn: 'প্ল্যাটফর্ম পরিচালনার সুইচগুলো।' },
    steps: {
      en: ['Open Settings → Maintenance for platform maintenance controls.', 'Tenant media retention sets how long tenant media is kept.', 'Media storage, Ad tracking and Own-site tracking live under Website settings.', 'Change one switch at a time and note the effect.'],
      bn: ['প্ল্যাটফর্ম মেইনটেন্যান্স নিয়ন্ত্রণে সেটিংস → মেইনটেন্যান্স খুলুন।', 'টেন্যান্ট মিডিয়া রিটেনশনে টেন্যান্ট মিডিয়া কতদিন থাকবে ঠিক হয়।', 'মিডিয়া স্টোরেজ, অ্যাড ট্র্যাকিং আর নিজের সাইট ট্র্যাকিং ওয়েবসাইট সেটিংসে থাকে।', 'একবারে একটি সুইচ বদলে ফলাফল লিখে রাখুন।'],
    },
  },

  // ---- Users, Audit & Account --------------------------------------
  {
    id: 'users-invite', categoryId: 'users-audit', icon: 'UserPlus', route: '/users',
    keywords: { en: ['invite user', 'create user', 'pending invites', 'platform users'], bn: ['ইউজার আমন্ত্রণ', 'ইউজার তৈরি', 'অপেক্ষমাণ আমন্ত্রণ'] },
    title: { en: 'Invite / create console users', bn: 'কনসোল ইউজার আমন্ত্রণ / তৈরি' },
    summary: { en: 'Give staff access with the right role.', bn: 'সঠিক রোলে স্টাফকে অ্যাক্সেস দিন।' },
    steps: {
      en: ['Open Users in the sidebar.', 'Invite by email, or create the user directly.', 'Assign the least role that does the job.', 'Track pending invites until accepted.'],
      bn: ['সাইডবার থেকে ইউজার খুলুন।', 'ইমেইলে আমন্ত্রণ পাঠান, অথবা সরাসরি ইউজার তৈরি করুন।', 'কাজ চলবে এমন সবচেয়ে ছোট রোল দিন।', 'গ্রহণ না করা পর্যন্ত অপেক্ষমাণ আমন্ত্রণ খেয়াল করুন।'],
    },
  },
  {
    id: 'users-roles-sessions', categoryId: 'users-audit', icon: 'ShieldCheck', route: '/users',
    keywords: { en: ['role matrix', 'disable user', 'sessions', 'last login', 'edit user'], bn: ['রোল ম্যাট্রিক্স', 'ইউজার বন্ধ', 'সেশন', 'শেষ লগইন'] },
    title: { en: 'Roles, sessions & disabling users', bn: 'রোল, সেশন ও ইউজার বন্ধ করা' },
    summary: { en: 'Who can do what, and cutting access.', bn: 'কে কী করতে পারে, আর অ্যাক্সেস বন্ধ করা।' },
    steps: {
      en: ['Open Users and read the role matrix first.', 'Edit a user to change role or disable access.', 'Open sessions to see devices/IPs and last use.', 'Disable immediately when someone leaves.'],
      bn: ['ইউজার খুলে আগে রোল ম্যাট্রিক্স পড়ুন।', 'রোল বদলাতে বা অ্যাক্সেস বন্ধ করতে ইউজার এডিট করুন।', 'ডিভাইস/IP আর শেষ ব্যবহার দেখতে সেশন খুলুন।', 'কেউ চলে গেলেই সঙ্গে সঙ্গে বন্ধ করুন।'],
    },
  },
  {
    id: 'audit-filters', categoryId: 'users-audit', icon: 'ScrollText', route: '/audit',
    keywords: { en: ['audit log', 'actor', 'action', 'before after', 'filters'], bn: ['অডিট লগ', 'কর্তা', 'অ্যাকশন', 'আগে পরে', 'ফিল্টার'] },
    title: { en: 'Audit log filters', bn: 'অডিট লগ ফিল্টার' },
    summary: { en: 'Who changed what, before and after.', bn: 'কে কী বদলেছে, আগে আর পরে।' },
    steps: {
      en: ['Open Audit in the sidebar.', 'Filter by actor, action, entity or tenant, then apply filters.', 'Open an entry to compare before/after values.', 'Use time and user-agent to confirm the source.'],
      bn: ['সাইডবার থেকে অডিট খুলুন।', 'কর্তা, অ্যাকশন, এন্টিটি বা টেন্যান্ট দিয়ে ফিল্টার করে প্রয়োগ করুন।', 'আগে/পরের মান মেলাতে এন্ট্রি খুলুন।', 'উৎস নিশ্চিত করতে সময় আর ইউজার-এজেন্ট দেখুন।'],
    },
  },
  {
    id: 'account-mfa', categoryId: 'users-audit', icon: 'Fingerprint', route: '/account',
    keywords: { en: ['my account', 'change password', 'two-factor', 'mfa', 'profile'], bn: ['আমার অ্যাকাউন্ট', 'পাসওয়ার্ড বদল', 'টু-ফ্যাক্টর', 'প্রোফাইল'] },
    title: { en: 'My account, password & 2FA', bn: 'আমার অ্যাকাউন্ট, পাসওয়ার্ড ও 2FA' },
    summary: { en: 'Your own profile and sign-in security.', bn: 'নিজের প্রোফাইল আর সাইন-ইন সিকিউরিটি।' },
    steps: {
      en: ['Open your account from the header account menu.', 'Update profile details if needed.', 'Change password, and set up two-factor authentication.', 'Store recovery codes somewhere safe, offline.'],
      bn: ['হেডারের অ্যাকাউন্ট মেনু থেকে নিজের অ্যাকাউন্ট খুলুন।', 'দরকার হলে প্রোফাইলের তথ্য আপডেট করুন।', 'পাসওয়ার্ড বদলান, আর টু-ফ্যাক্টর অথেনটিকেশন চালু করুন।', 'রিকভারি কোড নিরাপদ জায়গায়, অফলাইনে রাখুন।'],
    },
  },
];

export function getHelpCategory(id: string): HelpCategory | undefined {
  return HELP_CATEGORIES.find((category) => category.id === id);
}

export function getHelpTopic(id: string | null | undefined): HelpTopic | undefined {
  if (!id) return undefined;
  return HELP_TOPICS.find((topic) => topic.id === id);
}

function topicHaystack(topic: HelpTopic): string {
  const category = getHelpCategory(topic.categoryId);
  return [
    topic.id,
    topic.title.en, topic.title.bn,
    topic.summary.en, topic.summary.bn,
    ...topic.keywords.en, ...topic.keywords.bn,
    ...topic.steps.en, ...topic.steps.bn,
    topic.tip?.en ?? '', topic.tip?.bn ?? '',
    category?.title.en ?? '', category?.title.bn ?? '',
  ].join(' ').toLowerCase();
}

/**
 * Search topics in BOTH languages at once (a Bangla query finds topics
 * even in English mode and vice versa). Every whitespace-separated term
 * must appear somewhere in title/summary/keywords/steps/tip/category.
 * Empty query returns all topics.
 */
export function searchHelpTopics(query: string): HelpTopic[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return HELP_TOPICS;
  return HELP_TOPICS.filter((topic) => {
    const haystack = topicHaystack(topic);
    return terms.every((term) => haystack.includes(term));
  });
}

/**
 * YouTube watch/shorts/youtu.be/embed URL -> privacy-enhanced embed URL.
 * Returns null for non-YouTube URLs (those play via a plain <video>).
 */
export function youtubeEmbedUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.replace(/^www\./, '').replace(/^m\./, '');
  let videoId: string | null = null;
  if (host === 'youtu.be') {
    videoId = parsed.pathname.split('/').filter(Boolean)[0] ?? null;
  } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (parsed.pathname === '/watch') videoId = parsed.searchParams.get('v');
    else {
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live') {
        videoId = parts[1] ?? null;
      }
    }
  }
  if (!videoId || !/^[\w-]{6,}$/.test(videoId)) return null;
  return `https://www.youtube-nocookie.com/embed/${videoId}`;
}
