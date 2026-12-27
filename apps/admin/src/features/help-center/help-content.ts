/**
 * Help & Tutorial content — static, no CMS, no backend.
 *
 * ── HOW BOSS ADDS A VIDEO TO A TOPIC ─────────────────────────────────────
 * 1. Record the screen (YouTube unlisted/public, or an .mp4/.webm file URL).
 * 2. Find the topic below by its `id` (e.g. `id: 'create-order'`).
 * 3. Add ONE line inside that topic object:
 *        videoUrl: 'https://www.youtube.com/watch?v=XXXXXXXXXXX',
 *    A direct file also works: videoUrl: 'https://…/create-order.mp4',
 * 4. Save + deploy as usual. The player appears on that topic only.
 *    Topics without `videoUrl` show no player at all (absent = hidden).
 * To remove a video, delete the `videoUrl` line. Nothing else changes.
 * ──────────────────────────────────────────────────────────────────────────
 *
 * Language: every string carries BOTH `en` and `bn`; the page renders only
 * the panel's current language (never mixed). Bangla is everyday spoken
 * Bangla; common English terms stay transliterated (অর্ডার, স্টক, কুরিয়ার).
 * `route` must be a real admin route (checked by help-content.test.ts).
 */

export type HelpLang = 'en' | 'bn'
export type Localized = Record<HelpLang, string>
export type LocalizedList = Record<HelpLang, string[]>

export interface HelpCategory {
  id: string
  /** lucide-react icon name — must exist in HELP_ICONS (help-icons.tsx). */
  icon: string
  title: Localized
  summary: Localized
}

export interface HelpTopic {
  id: string
  categoryId: string
  /** lucide-react icon name — must exist in HELP_ICONS (help-icons.tsx). */
  icon: string
  /** Deep link to the real admin screen this topic teaches. */
  route: string
  keywords: LocalizedList
  /** Optional. Absent = no player. See header comment for how to add. */
  videoUrl?: string
  title: Localized
  summary: Localized
  steps: LocalizedList
  tip?: Localized
}

export const HELP_CATEGORIES: HelpCategory[] = [
  {
    id: 'orders-dispatch',
    icon: 'ListTodo',
    title: { en: 'Orders & Dispatch', bn: 'অর্ডার ও ডিসপ্যাচ' },
    summary: { en: 'Sell, confirm, send', bn: 'বিক্রি, কনফার্ম, পাঠানো' },
  },
  {
    id: 'products-inventory',
    icon: 'Package',
    title: { en: 'Products & Inventory', bn: 'প্রোডাক্ট ও ইনভেন্টরি' },
    summary: { en: 'Catalog and stock', bn: 'ক্যাটালগ আর স্টক' },
  },
  {
    id: 'customers',
    icon: 'Users',
    title: { en: 'Customers', bn: 'কাস্টমার' },
    summary: { en: 'Buyers, reviews, blocks', bn: 'ক্রেতা, রিভিউ, ব্লক' },
  },
  {
    id: 'channels-inbox',
    icon: 'MessagesSquare',
    title: { en: 'Channels & Inbox', bn: 'চ্যানেল ও ইনবক্স' },
    summary: {
      en: 'Where you sell and reply',
      bn: 'কোথায় বিক্রি, কোথায় রিপ্লাই',
    },
  },
  {
    id: 'marketing-coupons',
    icon: 'Megaphone',
    title: { en: 'Marketing & Coupons', bn: 'মার্কেটিং ও কুপন' },
    summary: { en: 'Offers and ads', bn: 'অফার আর বিজ্ঞাপন' },
  },
  {
    id: 'payments-accounting',
    icon: 'Coins',
    title: { en: 'Payments & Accounting', bn: 'পেমেন্ট ও অ্যাকাউন্টিং' },
    summary: { en: 'Money in, money out', bn: 'টাকা আসা-যাওয়া' },
  },
  {
    id: 'courier-packing-pos',
    icon: 'Truck',
    title: { en: 'Courier, Packing & POS', bn: 'কুরিয়ার, প্যাকিং ও POS' },
    summary: { en: 'Pack, ship, settle', bn: 'প্যাক, পাঠানো, হিসাব মেলানো' },
  },
  {
    id: 'hr-people',
    icon: 'UserCog',
    title: { en: 'HR & People', bn: 'HR ও টিম' },
    summary: { en: 'Team, time, payroll', bn: 'টিম, সময়, পে-রোল' },
  },
  {
    id: 'analytics',
    icon: 'BarChart3',
    title: { en: 'Analytics', bn: 'অ্যানালিটিক্স' },
    summary: { en: 'See how the shop is doing', bn: 'দোকান কেমন চলছে দেখুন' },
  },
  {
    id: 'settings',
    icon: 'Settings',
    title: { en: 'Settings', bn: 'সেটিংস' },
    summary: { en: 'Shop setup', bn: 'দোকানের সেটআপ' },
  },
  {
    id: 'billing-plan',
    icon: 'CreditCard',
    title: { en: 'Billing & Plan', bn: 'বিলিং ও প্ল্যান' },
    summary: { en: 'Plan and usage', bn: 'প্ল্যান আর ব্যবহার' },
  },
]

export const HELP_TOPICS: HelpTopic[] = [
  // ── Orders & Dispatch ────────────────────────────────────────────────
  {
    id: 'all-orders',
    categoryId: 'orders-dispatch',
    icon: 'ListTodo',
    route: '/op/orders',
    keywords: {
      en: ['orders', 'confirm', 'status', 'filter', 'search order'],
      bn: ['অর্ডার', 'কনফার্ম', 'স্ট্যাটাস', 'খুঁজুন'],
    },
    title: { en: 'Work the order list', bn: 'অর্ডার লিস্টে কাজ করুন' },
    summary: {
      en: 'Find, check and move every order forward.',
      bn: 'প্রতিটা অর্ডার খুঁজুন, দেখুন, এগিয়ে নিন।',
    },
    steps: {
      en: [
        'Open Orders → All Orders.',
        'Filter by status or search by phone / order number.',
        'Open an order to see items, address and payment.',
        'Change the status as the order moves: confirm, pack, dispatch.',
        'Use bulk actions to update many orders at once.',
      ],
      bn: [
        'Orders → All Orders খুলুন।',
        'স্ট্যাটাস দিয়ে ফিল্টার করুন, বা ফোন / অর্ডার নম্বর দিয়ে খুঁজুন।',
        'অর্ডার খুললে আইটেম, ঠিকানা আর পেমেন্ট দেখবেন।',
        'অর্ডার এগোলে স্ট্যাটাস বদলান: কনফার্ম, প্যাক, ডিসপ্যাচ।',
        'একসাথে অনেক অর্ডার আপডেট করতে বাল্ক অ্যাকশন ব্যবহার করুন।',
      ],
    },
    tip: {
      en: 'New orders stay Pending until you confirm — nothing confirms itself.',
      bn: 'নতুন অর্ডার আপনি কনফার্ম না করা পর্যন্ত Pending থাকে — নিজে নিজে কনফার্ম হয় না।',
    },
  },
  {
    id: 'create-order',
    categoryId: 'orders-dispatch',
    icon: 'PlusCircle',
    route: '/op/orders/create',
    keywords: {
      en: ['new order', 'manual order', 'phone order', 'add order'],
      bn: ['নতুন অর্ডার', 'ম্যানুয়াল অর্ডার', 'ফোনে অর্ডার'],
    },
    title: { en: 'Create an order manually', bn: 'নিজে অর্ডার তৈরি করুন' },
    summary: {
      en: 'Phone, Messenger or walk-in order — enter it here.',
      bn: 'ফোন, মেসেঞ্জার বা সরাসরি আসা অর্ডার এখানে তুলুন।',
    },
    steps: {
      en: [
        'Open Orders and press create / new order.',
        'Add the customer name, phone and address.',
        'Pick products and quantities; check the total.',
        'Set delivery charge and any advance payment.',
        'Save — the order joins the normal order list.',
      ],
      bn: [
        'Orders খুলে নতুন অর্ডার তৈরির বাটন চাপুন।',
        'কাস্টমারের নাম, ফোন আর ঠিকানা দিন।',
        'প্রোডাক্ট আর পরিমাণ বাছুন; মোট টাকা দেখে নিন।',
        'ডেলিভারি চার্জ আর অগ্রিম পেমেন্ট থাকলে বসান।',
        'সেভ করুন — অর্ডারটা সাধারণ লিস্টেই চলে যাবে।',
      ],
    },
  },
  {
    id: 'returns',
    categoryId: 'orders-dispatch',
    icon: 'RefreshCw',
    route: '/op/returns',
    keywords: {
      en: ['return', 'returned parcel', 'refund return'],
      bn: ['রিটার্ন', 'ফেরত', 'পার্সেল ফিরে'],
    },
    title: { en: 'Handle returns', bn: 'রিটার্ন সামলান' },
    summary: {
      en: 'Parcels that came back, checked and closed.',
      bn: 'ফিরে আসা পার্সেল চেক করে বন্ধ করুন।',
    },
    steps: {
      en: [
        'Open Orders → Returns.',
        'Find the returned order by number or phone.',
        'Check the item condition when it reaches you.',
        'Confirm the return so stock goes back.',
        'Refund the customer from Refunds if money is due.',
      ],
      bn: [
        'Orders → Returns খুলুন।',
        'নম্বর বা ফোন দিয়ে ফেরত আসা অর্ডারটা খুঁজুন।',
        'জিনিস হাতে পেলে অবস্থা চেক করুন।',
        'রিটার্ন কনফার্ম করুন, যাতে স্টক ফিরে যায়।',
        'টাকা ফেরত দিতে হলে Refunds থেকে রিফান্ড করুন।',
      ],
    },
  },
  {
    id: 'exchanges',
    categoryId: 'orders-dispatch',
    icon: 'ArrowLeftRight',
    route: '/op/exchanges',
    keywords: {
      en: ['exchange', 'swap size', 'replace item'],
      bn: ['এক্সচেঞ্জ', 'সাইজ বদল', 'বদলে দেওয়া'],
    },
    title: { en: 'Handle exchanges', bn: 'এক্সচেঞ্জ সামলান' },
    summary: {
      en: 'Wrong size or colour — swap it cleanly.',
      bn: 'ভুল সাইজ বা রং — পরিষ্কারভাবে বদলে দিন।',
    },
    steps: {
      en: [
        'Open Orders → Exchanges.',
        'Pick the original order.',
        'Choose the replacement item / variant.',
        'Check any price difference with the customer.',
        'Confirm — a linked exchange order is created.',
      ],
      bn: [
        'Orders → Exchanges খুলুন।',
        'আসল অর্ডারটা বাছুন।',
        'বদলি আইটেম / ভ্যারিয়েন্ট বাছুন।',
        'দামের পার্থক্য থাকলে কাস্টমারের সাথে মিলিয়ে নিন।',
        'কনফার্ম করুন — লিংক করা এক্সচেঞ্জ অর্ডার তৈরি হবে।',
      ],
    },
  },
  {
    id: 'incomplete-leads',
    categoryId: 'orders-dispatch',
    icon: 'Inbox',
    route: '/op/orders/incomplete-leads',
    keywords: {
      en: ['incomplete', 'abandoned', 'lead', 'half checkout'],
      bn: ['ইনকমপ্লিট', 'লিড', 'অর্ধেক চেকআউট'],
    },
    title: { en: 'Recover incomplete leads', bn: 'ইনকমপ্লিট লিড ফিরিয়ে আনুন' },
    summary: {
      en: 'Shoppers who started checkout but did not finish.',
      bn: 'চেকআউট শুরু করে শেষ করেননি যারা।',
    },
    steps: {
      en: [
        'Open Orders → Incomplete Leads.',
        'See who left, with phone and cart items.',
        'Call or message them while it is still fresh.',
        'Convert the lead into a real order when they agree.',
        'Mark dead leads so the list stays clean.',
      ],
      bn: [
        'Orders → Incomplete Leads খুলুন।',
        'কে রেখে গেছেন, ফোন আর কার্টের আইটেমসহ দেখুন।',
        'তাজা থাকতেই কল বা মেসেজ করুন।',
        'রাজি হলে লিডটাকে আসল অর্ডারে বদলে নিন।',
        'মরা লিড মার্ক করে লিস্ট পরিষ্কার রাখুন।',
      ],
    },
  },
  {
    id: 'dispatch',
    categoryId: 'orders-dispatch',
    icon: 'Truck',
    route: '/op/dispatch',
    keywords: {
      en: ['dispatch', 'courier booking', 'duplicate', 'send parcel'],
      bn: ['ডিসপ্যাচ', 'কুরিয়ার বুকিং', 'ডুপ্লিকেট', 'পার্সেল পাঠানো'],
    },
    title: {
      en: 'Dispatch orders to courier',
      bn: 'কুরিয়ারে অর্ডার ডিসপ্যাচ করুন',
    },
    summary: {
      en: 'Book confirmed orders with your courier.',
      bn: 'কনফার্ম অর্ডার কুরিয়ারে বুক করুন।',
    },
    steps: {
      en: [
        'Open Dispatch → Dispatch List.',
        'Select confirmed, packed orders.',
        'Choose the courier and book them.',
        'Print labels / invoices for the parcels.',
        'Check Duplication Review if a booking looks doubled.',
      ],
      bn: [
        'Dispatch → Dispatch List খুলুন।',
        'কনফার্ম আর প্যাক করা অর্ডার বাছুন।',
        'কুরিয়ার বেছে বুক করুন।',
        'পার্সেলের লেবেল / ইনভয়েস প্রিন্ট করুন।',
        'বুকিং ডাবল মনে হলে Duplication Review দেখুন।',
      ],
    },
    tip: {
      en: 'Never book the same order twice — check Duplication Review first when unsure.',
      bn: 'একই অর্ডার দুবার বুক করবেন না — সন্দেহ হলে আগে Duplication Review দেখুন।',
    },
  },
  {
    id: 'scanner',
    categoryId: 'orders-dispatch',
    icon: 'ScanLine',
    route: '/op/scanner',
    keywords: {
      en: ['scanner', 'barcode', 'scan parcel', 'qr'],
      bn: ['স্ক্যানার', 'বারকোড', 'স্ক্যান'],
    },
    title: { en: 'Scan barcodes fast', bn: 'বারকোড দ্রুত স্ক্যান করুন' },
    summary: {
      en: 'Find or update orders by scanning the label.',
      bn: 'লেবেল স্ক্যান করে অর্ডার খুঁজুন বা আপডেট করুন।',
    },
    steps: {
      en: [
        'Open Scanner.',
        'Allow camera access, or use a barcode scanner device.',
        'Scan the parcel label / barcode.',
        'The matching order opens — update its status.',
        'Keep scanning; each scan is handled one by one.',
      ],
      bn: [
        'Scanner খুলুন।',
        'ক্যামেরার অনুমতি দিন, বা বারকোড স্ক্যানার ডিভাইস ব্যবহার করুন।',
        'পার্সেলের লেবেল / বারকোড স্ক্যান করুন।',
        'মিলে যাওয়া অর্ডার খুলবে — স্ট্যাটাস আপডেট করুন।',
        'স্ক্যান চালিয়ে যান; প্রতিটা একে একে হ্যান্ডেল হবে।',
      ],
    },
  },
  {
    id: 'tasks-media',
    categoryId: 'orders-dispatch',
    icon: 'ListTodo',
    route: '/op/tasks',
    keywords: {
      en: ['tasks', 'todo', 'media', 'gallery', 'images'],
      bn: ['টাস্ক', 'কাজের লিস্ট', 'মিডিয়া', 'ছবি'],
    },
    title: { en: 'Tasks and media gallery', bn: 'টাস্ক আর মিডিয়া গ্যালারি' },
    summary: {
      en: 'Team to-dos, and all uploaded images in one place.',
      bn: 'টিমের কাজের লিস্ট, আর সব আপলোড করা ছবি এক জায়গায়।',
    },
    steps: {
      en: [
        'Open Tasks to see and assign team work.',
        'Add a task with owner and due date.',
        'Mark tasks done as work finishes.',
        'Open Media Gallery to reuse uploaded images.',
        'Delete unused media to keep storage tidy.',
      ],
      bn: [
        'টিমের কাজ দেখতে আর দিতে Tasks খুলুন।',
        'দায়িত্ব আর তারিখসহ টাস্ক যোগ করুন।',
        'কাজ শেষ হলে টাস্ক done মার্ক করুন।',
        'আপলোড করা ছবি আবার ব্যবহার করতে Media Gallery খুলুন।',
        'স্টোরেজ পরিষ্কার রাখতে অপ্রয়োজনীয় মিডিয়া মুছুন।',
      ],
    },
  },

  // ── Products & Inventory ─────────────────────────────────────────────
  {
    id: 'products',
    categoryId: 'products-inventory',
    icon: 'Package',
    route: '/op/products',
    keywords: {
      en: ['product', 'add product', 'price', 'variant', 'draft'],
      bn: ['প্রোডাক্ট', 'প্রোডাক্ট যোগ', 'দাম', 'ভ্যারিয়েন্ট'],
    },
    title: { en: 'Add and edit products', bn: 'প্রোডাক্ট যোগ আর এডিট করুন' },
    summary: {
      en: 'Name, price, photos, variants — the full catalog entry.',
      bn: 'নাম, দাম, ছবি, ভ্যারিয়েন্ট — পুরো ক্যাটালগ এন্ট্রি।',
    },
    steps: {
      en: [
        'Open Products → All Products.',
        'Press add product and fill name, price and photos.',
        'Add variants (size / colour) if the product has them.',
        'Set stock, or leave stock management off if you do not track it.',
        'Save as draft to finish later, or publish to go live.',
      ],
      bn: [
        'Products → All Products খুলুন।',
        'প্রোডাক্ট যোগের বাটন চেপে নাম, দাম আর ছবি দিন।',
        'সাইজ / রং থাকলে ভ্যারিয়েন্ট যোগ করুন।',
        'স্টক বসান, বা স্টক না রাখলে ম্যানেজমেন্ট বন্ধ রাখুন।',
        'পরে শেষ করতে ড্রাফট সেভ করুন, বা লাইভ করতে পাবলিশ করুন।',
      ],
    },
  },
  {
    id: 'catalog-structure',
    categoryId: 'products-inventory',
    icon: 'Layers',
    route: '/op/categories',
    keywords: {
      en: ['category', 'brand', 'tag', 'attribute', 'size chart'],
      bn: ['ক্যাটাগরি', 'ব্র্যান্ড', 'ট্যাগ', 'অ্যাট্রিবিউট', 'সাইজ চার্ট'],
    },
    title: {
      en: 'Categories, brands, tags & size charts',
      bn: 'ক্যাটাগরি, ব্র্যান্ড, ট্যাগ ও সাইজ চার্ট',
    },
    summary: {
      en: 'The structure shoppers browse by.',
      bn: 'ক্রেতারা যে কাঠামো ধরে খোঁজেন।',
    },
    steps: {
      en: [
        'Open Products → Categories to build your category tree.',
        'Add Brands, Tags and Attributes from the same menu.',
        'Create Size Charts once, then attach them to products.',
        'Assign category / brand / tags inside each product.',
        'Keep names short — shoppers see them on the website.',
      ],
      bn: [
        'ক্যাটাগরির কাঠামো বানাতে Products → Categories খুলুন।',
        'একই মেনু থেকে Brands, Tags আর Attributes যোগ করুন।',
        'Size Charts একবার বানিয়ে প্রোডাক্টে লাগান।',
        'প্রতিটা প্রোডাক্টের ভেতরে ক্যাটাগরি / ব্র্যান্ড / ট্যাগ বসান।',
        'নাম ছোট রাখুন — ওয়েবসাইটে ক্রেতারা এগুলোই দেখেন।',
      ],
    },
  },
  {
    id: 'combos',
    categoryId: 'products-inventory',
    icon: 'Gift',
    route: '/op/combos',
    keywords: {
      en: ['combo', 'bundle', 'package deal'],
      bn: ['কম্বো', 'বান্ডল', 'প্যাকেজ অফার'],
    },
    title: { en: 'Create combo offers', bn: 'কম্বো অফার তৈরি করুন' },
    summary: {
      en: 'Sell several items together at one price.',
      bn: 'কয়েকটা আইটেম এক দামে একসাথে বিক্রি করুন।',
    },
    steps: {
      en: [
        'Open Products → Combos.',
        'Create a combo and pick its items.',
        'Set the combo price below the separate total.',
        'Publish — it sells like a normal product.',
        'Stock follows the items inside the combo.',
      ],
      bn: [
        'Products → Combos খুলুন।',
        'কম্বো তৈরি করে আইটেমগুলো বাছুন।',
        'আলাদা মোটের চেয়ে কম্বোর দাম কম রাখুন।',
        'পাবলিশ করুন — সাধারণ প্রোডাক্টের মতোই বিক্রি হবে।',
        'স্টক কম্বোর ভেতরের আইটেম অনুযায়ী চলবে।',
      ],
    },
  },
  {
    id: 'import-products',
    categoryId: 'products-inventory',
    icon: 'Upload',
    route: '/op/import-products',
    keywords: {
      en: ['import', 'csv', 'bulk products', 'excel'],
      bn: ['ইমপোর্ট', 'CSV', 'একসাথে প্রোডাক্ট', 'এক্সেল'],
    },
    title: {
      en: 'Import products in bulk',
      bn: 'একসাথে অনেক প্রোডাক্ট ইমপোর্ট করুন',
    },
    summary: {
      en: 'Bring a whole catalog in from a file.',
      bn: 'ফাইল থেকে পুরো ক্যাটালগ নিয়ে আসুন।',
    },
    steps: {
      en: [
        'Open the product import screen.',
        'Download / follow the sample format first.',
        'Upload your file and map the columns.',
        'Review errors row by row before confirming.',
        'Confirm — imported products appear in All Products.',
      ],
      bn: [
        'প্রোডাক্ট ইমপোর্টের স্ক্রিন খুলুন।',
        'আগে স্যাম্পল ফরম্যাটটা দেখে নিন।',
        'ফাইল আপলোড করে কলাম মিলিয়ে দিন।',
        'কনফার্মের আগে সারি ধরে ভুলগুলো দেখুন।',
        'কনফার্ম করুন — ইমপোর্ট করা প্রোডাক্ট All Products-এ আসবে।',
      ],
    },
    tip: {
      en: 'Try 5 products first before importing the whole catalog.',
      bn: 'পুরো ক্যাটালগের আগে ৫টা প্রোডাক্ট দিয়ে পরীক্ষা করুন।',
    },
  },
  {
    id: 'inventory-stock',
    categoryId: 'products-inventory',
    icon: 'Boxes',
    route: '/op/inventory',
    keywords: {
      en: ['stock', 'inventory', 'warehouse', 'low stock'],
      bn: ['স্টক', 'ইনভেন্টরি', 'ওয়্যারহাউস', 'স্টক কম'],
    },
    title: { en: 'Check stock and warehouses', bn: 'স্টক আর ওয়্যারহাউস দেখুন' },
    summary: {
      en: 'What you have, where it is, what is running low.',
      bn: 'কী আছে, কোথায় আছে, কী কমে যাচ্ছে।',
    },
    steps: {
      en: [
        'Open Inventory → Stock for current quantities.',
        'Use Overview for low-stock warnings.',
        'Manage Warehouses and bin locations if you use them.',
        'Transfer stock between warehouses from Transfers.',
        'Check Movement History to trace any change.',
      ],
      bn: [
        'বর্তমান পরিমাণ দেখতে Inventory → Stock খুলুন।',
        'স্টক কমের সতর্কতা Overview-তে দেখুন।',
        'ওয়্যারহাউস ব্যবহার করলে Warehouses আর বিন লোকেশন সামলান।',
        'Transfers থেকে ওয়্যারহাউসের মধ্যে স্টক পাঠান।',
        'যেকোনো বদল খুঁজতে Movement History দেখুন।',
      ],
    },
  },
  {
    id: 'stock-adjustments',
    categoryId: 'products-inventory',
    icon: 'ArrowRightLeft',
    route: '/op/inventory/adjustments',
    keywords: {
      en: ['adjust stock', 'damage', 'correction', 'reconciliation'],
      bn: ['স্টক ঠিক করা', 'নষ্ট', 'সংশোধন', 'মিলিয়ে দেখা'],
    },
    title: {
      en: 'Adjust stock when counts differ',
      bn: 'হিসাব না মিললে স্টক ঠিক করুন',
    },
    summary: {
      en: 'Damage, loss or counting mistakes — fix with a reason.',
      bn: 'নষ্ট, হারানো বা গোনার ভুল — কারণসহ ঠিক করুন।',
    },
    steps: {
      en: [
        'Open Inventory → Adjustments.',
        'Pick the product / variant and warehouse.',
        'Enter the corrected quantity and a reason.',
        'Save — the change is recorded in history.',
        'Use Reconciliation for a full physical count.',
      ],
      bn: [
        'Inventory → Adjustments খুলুন।',
        'প্রোডাক্ট / ভ্যারিয়েন্ট আর ওয়্যারহাউস বাছুন।',
        'ঠিক পরিমাণ আর কারণ দিন।',
        'সেভ করুন — বদলটা হিস্ট্রিতে থেকে যাবে।',
        'পুরো গোনার জন্য Reconciliation ব্যবহার করুন।',
      ],
    },
  },
  {
    id: 'purchases-suppliers',
    categoryId: 'products-inventory',
    icon: 'ShoppingCart',
    route: '/op/purchases',
    keywords: {
      en: ['purchase order', 'supplier', 'buy stock'],
      bn: ['পারচেজ অর্ডার', 'সাপ্লায়ার', 'স্টক কেনা'],
    },
    title: {
      en: 'Purchase orders and suppliers',
      bn: 'পারচেজ অর্ডার আর সাপ্লায়ার',
    },
    summary: {
      en: 'Buy stock in, track what is coming.',
      bn: 'স্টক কিনুন, কী আসছে হিসাব রাখুন।',
    },
    steps: {
      en: [
        'Add your suppliers under Suppliers.',
        'Create a purchase order with items and costs.',
        'Mark it received when the goods arrive.',
        'Received stock joins inventory automatically.',
        'Track supplier dues from the purchase list.',
      ],
      bn: [
        'Suppliers-এর নিচে সাপ্লায়ার যোগ করুন।',
        'আইটেম আর খরচসহ পারচেজ অর্ডার তৈরি করুন।',
        'মাল এলে received মার্ক করুন।',
        'পাওয়া স্টক নিজে নিজে ইনভেন্টরিতে যোগ হবে।',
        'পারচেজ লিস্ট থেকে সাপ্লায়ারের বাকি দেখুন।',
      ],
    },
  },

  // ── Customers ────────────────────────────────────────────────────────
  {
    id: 'customers',
    categoryId: 'customers',
    icon: 'Users',
    route: '/op/customers',
    keywords: {
      en: ['customer', 'buyer history', 'phone search'],
      bn: ['কাস্টমার', 'ক্রেতার হিস্ট্রি', 'ফোন দিয়ে খোঁজা'],
    },
    title: { en: 'Know your customers', bn: 'কাস্টমারকে চিনুন' },
    summary: {
      en: 'Order history and behaviour per buyer.',
      bn: 'প্রতি ক্রেতার অর্ডার হিস্ট্রি আর আচরণ।',
    },
    steps: {
      en: [
        'Open Customers and search by name or phone.',
        'Open a customer to see all their orders.',
        'Check delivery success before confirming big COD orders.',
        'Add notes so the team knows the story.',
        'Use the history when the customer calls.',
      ],
      bn: [
        'Customers খুলে নাম বা ফোন দিয়ে খুঁজুন।',
        'কাস্টমার খুললে তার সব অর্ডার দেখবেন।',
        'বড় COD অর্ডার কনফার্মের আগে ডেলিভারি সফলতার হিসাব দেখুন।',
        'টিম যাতে জানে, নোট যোগ করুন।',
        'কাস্টমার কল করলে এই হিস্ট্রি কাজে লাগান।',
      ],
    },
  },
  {
    id: 'reviews',
    categoryId: 'customers',
    icon: 'Star',
    route: '/op/reviews',
    keywords: {
      en: ['review', 'rating', 'approve review'],
      bn: ['রিভিউ', 'রেটিং', 'রিভিউ অ্যাপ্রুভ'],
    },
    title: { en: 'Approve product reviews', bn: 'প্রোডাক্ট রিভিউ অ্যাপ্রুভ করুন' },
    summary: {
      en: 'Real reviews build trust — spam stays out.',
      bn: 'আসল রিভিউ বিশ্বাস বাড়ায় — স্প্যাম বাইরে থাকুক।',
    },
    steps: {
      en: [
        'Open Orders → Reviews.',
        'Read new reviews waiting for approval.',
        'Approve genuine ones so they show on the website.',
        'Reject spam or abusive reviews.',
        'Reply where a customer needs an answer.',
      ],
      bn: [
        'Orders → Reviews খুলুন।',
        'অ্যাপ্রুভের অপেক্ষায় থাকা নতুন রিভিউ পড়ুন।',
        'আসলগুলো অ্যাপ্রুভ করুন, ওয়েবসাইটে দেখাবে।',
        'স্প্যাম বা খারাপ রিভিউ রিজেক্ট করুন।',
        'কাস্টমারের উত্তর দরকার হলে রিপ্লাই দিন।',
      ],
    },
  },
  {
    id: 'blocked',
    categoryId: 'customers',
    icon: 'ShieldBan',
    route: '/op/blocked',
    keywords: {
      en: ['block', 'fake order', 'blocked phone', 'ip block'],
      bn: ['ব্লক', 'ভুয়া অর্ডার', 'ব্লক করা ফোন'],
    },
    title: { en: 'Block fake-order numbers', bn: 'ভুয়া অর্ডারের নম্বর ব্লক করুন' },
    summary: {
      en: 'Stop repeat fake orders at the door.',
      bn: 'বারবার ভুয়া অর্ডার দরজাতেই আটকান।',
    },
    steps: {
      en: [
        'Open Blocked from the Tools section.',
        'Add the phone number (or IP) with a reason.',
        'Blocked numbers cannot place EcoMate Website orders.',
        'Staff can still create orders manually if needed.',
        'Unblock anytime from the same list.',
      ],
      bn: [
        'Tools অংশ থেকে Blocked খুলুন।',
        'কারণসহ ফোন নম্বর (বা IP) যোগ করুন।',
        'ব্লক করা নম্বর ওয়েবসাইট থেকে অর্ডার দিতে পারবে না।',
        'দরকার হলে স্টাফ নিজে অর্ডার তৈরি করতে পারবেন।',
        'একই লিস্ট থেকে যেকোনো সময় আনব্লক করুন।',
      ],
    },
  },

  // ── Channels & Inbox ─────────────────────────────────────────────────
  {
    id: 'sales-channels',
    categoryId: 'channels-inbox',
    icon: 'Store',
    route: '/op/channels',
    keywords: {
      en: ['sales channel', 'website channel', 'where orders come from'],
      bn: ['সেলস চ্যানেল', 'ওয়েবসাইট চ্যানেল', 'অর্ডার কোথা থেকে'],
    },
    title: { en: 'See your sales channels', bn: 'আপনার সেলস চ্যানেল দেখুন' },
    summary: {
      en: 'Website, POS, messaging, phone — one overview.',
      bn: 'ওয়েবসাইট, POS, মেসেজিং, ফোন — এক ওভারভিউ।',
    },
    steps: {
      en: [
        'Open Sales Channels → Overview.',
        'See orders and sales per channel.',
        'Open Website for your online store channel.',
        'Open Messaging / Phone Call for those channels.',
        'Use this to know where sales really come from.',
      ],
      bn: [
        'Sales Channels → Overview খুলুন।',
        'চ্যানেল অনুযায়ী অর্ডার আর বিক্রি দেখুন।',
        'অনলাইন দোকানের জন্য Website খুলুন।',
        'ওই চ্যানেলগুলোর জন্য Messaging / Phone Call খুলুন।',
        'বিক্রি আসলে কোথা থেকে আসে, এখান থেকে জানুন।',
      ],
    },
  },
  {
    id: 'inbox',
    categoryId: 'channels-inbox',
    icon: 'MessagesSquare',
    route: '/inbox',
    keywords: {
      en: ['inbox', 'messenger', 'instagram', 'whatsapp', 'reply customer'],
      bn: ['ইনবক্স', 'মেসেঞ্জার', 'ইনস্টাগ্রাম', 'হোয়াটসঅ্যাপ', 'রিপ্লাই'],
    },
    title: {
      en: 'Reply from the unified inbox',
      bn: 'ইউনিফাইড ইনবক্স থেকে রিপ্লাই দিন',
    },
    summary: {
      en: 'Messenger, Instagram and more in one inbox.',
      bn: 'মেসেঞ্জার, ইনস্টাগ্রামসহ সব এক ইনবক্সে।',
    },
    steps: {
      en: [
        'Open Inbox from the workspace switcher.',
        'Pick a conversation; customer info sits beside it.',
        'Reply, send photos or a voice note.',
        'Create an order from the chat when they buy.',
        'Assign the chat so two people do not reply twice.',
      ],
      bn: [
        'ওয়ার্কস্পেস সুইচার থেকে Inbox খুলুন।',
        'কথোপকথন বাছুন; পাশে কাস্টমারের তথ্য থাকবে।',
        'রিপ্লাই দিন, ছবি বা ভয়েস নোট পাঠান।',
        'কিনতে চাইলে চ্যাট থেকেই অর্ডার তৈরি করুন।',
        'দুজন যাতে দুবার রিপ্লাই না দেন, চ্যাট অ্যাসাইন করুন।',
      ],
    },
  },
  {
    id: 'inbox-channels',
    categoryId: 'channels-inbox',
    icon: 'Plug',
    route: '/inbox/channels',
    keywords: {
      en: [
        'connect page',
        'facebook page',
        'instagram connect',
        'whatsapp connect',
      ],
      bn: ['পেজ কানেক্ট', 'ফেসবুক পেজ', 'ইনস্টাগ্রাম কানেক্ট'],
    },
    title: {
      en: 'Connect Facebook / Instagram / WhatsApp',
      bn: 'ফেসবুক / ইনস্টাগ্রাম / হোয়াটসঅ্যাপ কানেক্ট করুন',
    },
    summary: {
      en: 'Bring your pages into the inbox.',
      bn: 'আপনার পেজগুলো ইনবক্সে নিয়ে আসুন।',
    },
    steps: {
      en: [
        'Open Inbox, then Channels from the settings gear.',
        'Press connect for the channel you want.',
        'Sign in and approve with the page admin account.',
        'Pick the page / account to connect.',
        'Send a test message and watch it land in Inbox.',
      ],
      bn: [
        'Inbox খুলুন, তারপর সেটিংস গিয়ার থেকে Channels।',
        'যে চ্যানেল চান, তার connect চাপুন।',
        'পেজ অ্যাডমিন অ্যাকাউন্ট দিয়ে সাইন ইন করে অ্যাপ্রুভ করুন।',
        'কানেক্ট করার পেজ / অ্যাকাউন্ট বাছুন।',
        'টেস্ট মেসেজ পাঠিয়ে Inbox-এ আসে কিনা দেখুন।',
      ],
    },
    tip: {
      en: 'Use the account that owns the page — a staff login without page access will fail.',
      bn: 'পেজের মালিক অ্যাকাউন্ট ব্যবহার করুন — পেজ অ্যাক্সেস ছাড়া স্টাফ লগইনে হবে না।',
    },
  },
  {
    id: 'saved-auto-replies',
    categoryId: 'channels-inbox',
    icon: 'Reply',
    route: '/inbox/saved-replies',
    keywords: {
      en: ['saved reply', 'auto reply', 'quick reply', 'template'],
      bn: ['সেভ করা রিপ্লাই', 'অটো রিপ্লাই', 'কুইক রিপ্লাই'],
    },
    title: { en: 'Saved and auto replies', bn: 'সেভ করা আর অটো রিপ্লাই' },
    summary: {
      en: 'Answer common questions in one tap.',
      bn: 'সাধারণ প্রশ্নের উত্তর এক ট্যাপে দিন।',
    },
    steps: {
      en: [
        'Open Inbox settings → Saved Replies.',
        'Write replies for price, delivery charge, address.',
        'In a chat, insert a saved reply instead of typing.',
        'Set Auto Replies for greetings / off-hours.',
        'Keep replies short and friendly.',
      ],
      bn: [
        'Inbox সেটিংস → Saved Replies খুলুন।',
        'দাম, ডেলিভারি চার্জ, ঠিকানার রিপ্লাই লিখে রাখুন।',
        'চ্যাটে টাইপ না করে সেভ করা রিপ্লাই বসান।',
        'শুভেচ্ছা / বন্ধের সময়ের জন্য Auto Replies সেট করুন।',
        'রিপ্লাই ছোট আর বন্ধুসুলভ রাখুন।',
      ],
    },
  },
  {
    id: 'shopify-connect',
    categoryId: 'channels-inbox',
    icon: 'Store',
    route: '/op/channels/stores',
    keywords: {
      en: ['shopify', 'woocommerce', 'connect store', 'external store'],
      bn: ['শপিফাই', 'উকমার্স', 'স্টোর কানেক্ট', 'বাইরের স্টোর'],
    },
    title: {
      en: 'How to connect your Shopify store',
      bn: 'আপনার Shopify স্টোর কানেক্ট করুন',
    },
    summary: {
      en: 'One-click connect, approve, then Test Connection.',
      bn: 'এক ক্লিকে কানেক্ট, অ্যাপ্রুভ, তারপর Test Connection।',
    },
    steps: {
      en: [
        'Go to Sales Channels → Stores and press Connect store.',
        'Pick Shopify; fill Store name and Shop domain (your-shop.myshopify.com).',
        'Press Connect with Shopify and approve on Shopify.',
        'Press Test connection — webhooks are created for you.',
        'Press Save & Complete in the sync configuration.',
      ],
      bn: [
        'Sales Channels → Stores গিয়ে Connect store চাপুন।',
        'Shopify বাছুন; Store name আর Shop domain (your-shop.myshopify.com) দিন।',
        'Connect with Shopify চেপে Shopify-তে অ্যাপ্রুভ করুন।',
        'Test connection চাপুন — ওয়েবহুক নিজে নিজে তৈরি হবে।',
        'সিঙ্ক কনফিগারেশনে Save & Complete চাপুন।',
      ],
    },
    tip: {
      en: 'WooCommerce is one-click too: Connect store → WooCommerce → approve. No keys to copy.',
      bn: 'WooCommerce-ও এক ক্লিকে: Connect store → WooCommerce → অ্যাপ্রুভ। কোনো কী কপি করতে হয় না।',
    },
  },
  {
    id: 'sync-center',
    categoryId: 'channels-inbox',
    icon: 'RefreshCw',
    route: '/op/channels/sync-center',
    keywords: {
      en: ['sync', 'push products', 'store sync error'],
      bn: ['সিঙ্ক', 'প্রোডাক্ট পাঠানো', 'সিঙ্ক এরর'],
    },
    title: {
      en: 'Sync with connected stores',
      bn: 'কানেক্ট করা স্টোরের সাথে সিঙ্ক করুন',
    },
    summary: {
      en: 'Products and orders flowing both ways.',
      bn: 'প্রোডাক্ট আর অর্ডার দুদিকেই চলাচল।',
    },
    steps: {
      en: [
        'Open the Sync Center from Sales Channels.',
        'See each connected store and its last sync.',
        'Push products to the store when you add new ones.',
        'Check sync errors and retry after fixing.',
        'External orders arrive as Pending — confirm as usual.',
      ],
      bn: [
        'Sales Channels থেকে Sync Center খুলুন।',
        'প্রতিটা কানেক্ট করা স্টোর আর শেষ সিঙ্ক দেখুন।',
        'নতুন প্রোডাক্ট যোগ করলে স্টোরে পুশ করুন।',
        'সিঙ্ক এরর দেখে ঠিক করে আবার চেষ্টা করুন।',
        'বাইরের অর্ডার Pending হয়ে আসে — যথারীতি কনফার্ম করুন।',
      ],
    },
  },

  // ── Marketing & Coupons ──────────────────────────────────────────────
  {
    id: 'coupons',
    categoryId: 'marketing-coupons',
    icon: 'Percent',
    route: '/op/coupons',
    keywords: {
      en: ['coupon', 'discount code', 'offer code'],
      bn: ['কুপন', 'ডিসকাউন্ট কোড', 'অফার কোড'],
    },
    title: {
      en: 'Create coupons and discounts',
      bn: 'কুপন আর ডিসকাউন্ট তৈরি করুন',
    },
    summary: {
      en: 'Codes shoppers use at checkout.',
      bn: 'চেকআউটে ক্রেতারা যে কোড ব্যবহার করেন।',
    },
    steps: {
      en: [
        'Open Coupons & Discounts.',
        'Create a coupon: code, percent or fixed amount.',
        'Set minimum order and expiry date if needed.',
        'Limit total uses so the offer cannot run away.',
        'Share the code; watch usage on the same screen.',
      ],
      bn: [
        'Coupons & Discounts খুলুন।',
        'কুপন তৈরি করুন: কোড, শতাংশ বা নির্দিষ্ট টাকা।',
        'দরকার হলে সর্বনিম্ন অর্ডার আর মেয়াদ বসান।',
        'মোট ব্যবহারের সীমা দিন, যাতে অফার হাতের বাইরে না যায়।',
        'কোড শেয়ার করুন; একই স্ক্রিনে ব্যবহার দেখুন।',
      ],
    },
  },
  {
    id: 'campaigns',
    categoryId: 'marketing-coupons',
    icon: 'Megaphone',
    route: '/op/campaigns',
    keywords: {
      en: ['campaign', 'sms campaign', 'offer message'],
      bn: ['ক্যাম্পেইন', 'SMS ক্যাম্পেইন', 'অফারের মেসেজ'],
    },
    title: { en: 'Run a marketing campaign', bn: 'মার্কেটিং ক্যাম্পেইন চালান' },
    summary: {
      en: 'Reach past customers with an offer.',
      bn: 'অফার নিয়ে পুরনো কাস্টমারের কাছে পৌঁছান।',
    },
    steps: {
      en: [
        'Open Marketing → Campaigns.',
        'Create a campaign and pick the audience.',
        'Write a short, clear offer message.',
        'Check the estimated cost before sending.',
        'Send, then watch orders come in.',
      ],
      bn: [
        'Marketing → Campaigns খুলুন।',
        'ক্যাম্পেইন তৈরি করে অডিয়েন্স বাছুন।',
        'ছোট, পরিষ্কার অফারের মেসেজ লিখুন।',
        'পাঠানোর আগে আনুমানিক খরচ দেখুন।',
        'পাঠান, তারপর অর্ডার আসা দেখুন।',
      ],
    },
    tip: {
      en: 'Test on your own number first — one message, full check.',
      bn: 'আগে নিজের নম্বরে টেস্ট করুন — একটা মেসেজ, পুরো চেক।',
    },
  },
  {
    id: 'marketing-attribution',
    categoryId: 'marketing-coupons',
    icon: 'Target',
    route: '/op/marketing',
    keywords: {
      en: ['attribution', 'ad spend', 'roas', 'meta ads', 'connections'],
      bn: ['অ্যাট্রিবিউশন', 'বিজ্ঞাপন খরচ', 'মেটা বিজ্ঞাপন'],
    },
    title: {
      en: 'See which ads bring sales',
      bn: 'কোন বিজ্ঞাপনে বিক্রি আসে দেখুন',
    },
    summary: {
      en: 'Ad spend next to real orders.',
      bn: 'আসল অর্ডারের পাশে বিজ্ঞাপনের খরচ।',
    },
    steps: {
      en: [
        'Open Marketing Attribution → Dashboard.',
        'Connect ad accounts under Connections first.',
        'Pick a date range and compare spend vs sales.',
        'Open Campaigns / Reports for detail.',
        'Move budget to what actually sells.',
      ],
      bn: [
        'Marketing Attribution → Dashboard খুলুন।',
        'আগে Connections-এর নিচে অ্যাড অ্যাকাউন্ট কানেক্ট করুন।',
        'তারিখ বেছে খরচ বনাম বিক্রি মিলিয়ে দেখুন।',
        'বিস্তারিত দেখতে Campaigns / Reports খুলুন।',
        'যেটা আসলে বিক্রি আনে, বাজেট সেখানে নিন।',
      ],
    },
  },
  {
    id: 'referrals',
    categoryId: 'marketing-coupons',
    icon: 'UserPlus',
    route: '/op/referrals',
    keywords: {
      en: ['referral', 'invite friend', 'refer earn'],
      bn: ['রেফারেল', 'বন্ধুকে ডাকুন'],
    },
    title: { en: 'Referral rewards', bn: 'রেফারেল পুরস্কার' },
    summary: { en: 'Customers bring customers.', bn: 'কাস্টমারই কাস্টমার আনেন।' },
    steps: {
      en: [
        'Open Referrals.',
        'Set what the referrer and friend each get.',
        'Turn the program on.',
        'Watch referral orders and rewards here.',
        'Adjust the reward if it is too rich or too thin.',
      ],
      bn: [
        'Referrals খুলুন।',
        'যিনি রেফার করবেন আর বন্ধু — কে কী পাবেন বসান।',
        'প্রোগ্রামটা চালু করুন।',
        'এখানে রেফারেল অর্ডার আর পুরস্কার দেখুন।',
        'পুরস্কার বেশি বা কম হলে ঠিক করুন।',
      ],
    },
  },
  {
    id: 'landing-pages',
    categoryId: 'marketing-coupons',
    icon: 'FileText',
    route: '/op/landing-pages',
    keywords: {
      en: ['landing page', 'campaign page', 'single product page'],
      bn: ['ল্যান্ডিং পেজ', 'ক্যাম্পেইনের পেজ'],
    },
    title: { en: 'Build a landing page', bn: 'ল্যান্ডিং পেজ বানান' },
    summary: {
      en: 'One focused page for one campaign.',
      bn: 'এক ক্যাম্পেইনের জন্য এক মনোযোগী পেজ।',
    },
    steps: {
      en: [
        'Open Landing Pages and create a page.',
        'Pick the product / offer it promotes.',
        'Add headline, photos and order form.',
        'Publish and copy the page link.',
        'Use that link in your ads.',
      ],
      bn: [
        'Landing Pages খুলে পেজ তৈরি করুন।',
        'যে প্রোডাক্ট / অফার প্রচার করবে বাছুন।',
        'হেডলাইন, ছবি আর অর্ডার ফর্ম যোগ করুন।',
        'পাবলিশ করে পেজের লিংক কপি করুন।',
        'বিজ্ঞাপনে ওই লিংক ব্যবহার করুন।',
      ],
    },
  },
  {
    id: 'product-catalogs',
    categoryId: 'marketing-coupons',
    icon: 'LayoutGrid',
    route: '/mon/marketing/catalog',
    keywords: {
      en: ['catalog feed', 'facebook catalog', 'product feed'],
      bn: ['ক্যাটালগ ফিড', 'ফেসবুক ক্যাটালগ'],
    },
    title: { en: 'Product catalog feeds', bn: 'প্রোডাক্ট ক্যাটালগ ফিড' },
    summary: {
      en: 'Your products, fed to ad platforms.',
      bn: 'আপনার প্রোডাক্ট বিজ্ঞাপন প্ল্যাটফর্মে পাঠানো।',
    },
    steps: {
      en: [
        'Open Product Catalogs in the Admin panel.',
        'Create / open a catalog feed.',
        'Copy the feed link into the ad platform.',
        'Keep prices and stock updated in Products.',
        'Re-check the feed after big catalog changes.',
      ],
      bn: [
        'Admin প্যানেলে Product Catalogs খুলুন।',
        'ক্যাটালগ ফিড তৈরি করুন / খুলুন।',
        'ফিড লিংক বিজ্ঞাপন প্ল্যাটফর্মে বসান।',
        'Products-এ দাম আর স্টক আপডেট রাখুন।',
        'বড় ক্যাটালগ বদলের পর ফিড আবার দেখুন।',
      ],
    },
  },

  // ── Payments & Accounting ────────────────────────────────────────────
  {
    id: 'payments',
    categoryId: 'payments-accounting',
    icon: 'Coins',
    route: '/op/payments',
    keywords: {
      en: ['payment', 'advance', 'bkash', 'cod collected', 'verify payment'],
      bn: ['পেমেন্ট', 'অগ্রিম', 'বিকাশ', 'টাকা পেয়েছি'],
    },
    title: {
      en: 'Record and verify payments',
      bn: 'পেমেন্ট রেকর্ড আর যাচাই করুন',
    },
    summary: {
      en: 'Advance, partial and full payments, tracked.',
      bn: 'অগ্রিম, আংশিক আর পুরো পেমেন্টের হিসাব।',
    },
    steps: {
      en: [
        'Open Payments.',
        'Find the order / payment to check.',
        'Verify advance payments before dispatch.',
        'Record cash or mobile-banking payments received.',
        'The order balance updates everywhere.',
      ],
      bn: [
        'Payments খুলুন।',
        'যে অর্ডার / পেমেন্ট দেখবেন খুঁজুন।',
        'ডিসপ্যাচের আগে অগ্রিম পেমেন্ট যাচাই করুন।',
        'পাওয়া ক্যাশ বা মোবাইল ব্যাংকিং পেমেন্ট রেকর্ড করুন।',
        'অর্ডারের বাকি সব জায়গায় আপডেট হয়ে যাবে।',
      ],
    },
  },
  {
    id: 'refunds',
    categoryId: 'payments-accounting',
    icon: 'RefreshCw',
    route: '/op/refunds',
    keywords: {
      en: ['refund', 'money back', 'return money'],
      bn: ['রিফান্ড', 'টাকা ফেরত'],
    },
    title: { en: 'Give a refund', bn: 'রিফান্ড দিন' },
    summary: {
      en: 'Money back, recorded properly.',
      bn: 'টাকা ফেরত, ঠিকমতো রেকর্ডসহ।',
    },
    steps: {
      en: [
        'Open Refunds.',
        'Create a refund against the order.',
        'Enter amount and reason.',
        'Send the money by the agreed method.',
        'Mark it completed once the customer confirms.',
      ],
      bn: [
        'Refunds খুলুন।',
        'অর্ডারের বিপরীতে রিফান্ড তৈরি করুন।',
        'টাকার পরিমাণ আর কারণ দিন।',
        'ঠিক করা মাধ্যমে টাকা পাঠান।',
        'কাস্টমার নিশ্চিত করলে completed মার্ক করুন।',
      ],
    },
  },
  {
    id: 'expenses',
    categoryId: 'payments-accounting',
    icon: 'Receipt',
    route: '/op/expenses',
    keywords: {
      en: ['expense', 'cost', 'rent', 'salary cost'],
      bn: ['খরচ', 'ভাড়া', 'খরচের হিসাব'],
    },
    title: { en: 'Track expenses', bn: 'খরচের হিসাব রাখুন' },
    summary: {
      en: 'Rent, packaging, ads — every cost in one list.',
      bn: 'ভাড়া, প্যাকেজিং, বিজ্ঞাপন — সব খরচ এক লিস্টে।',
    },
    steps: {
      en: [
        'Open Expenses → All Expenses.',
        'Add an expense with amount, date and category.',
        'Manage categories under Expenses → Categories.',
        'Attach a note / receipt reference.',
        'Review monthly totals in Analytics → Expenses.',
      ],
      bn: [
        'Expenses → All Expenses খুলুন।',
        'পরিমাণ, তারিখ আর ক্যাটাগরিসহ খরচ যোগ করুন।',
        'Expenses → Categories-এ ক্যাটাগরি সামলান।',
        'নোট / রসিদের রেফারেন্স যোগ করুন।',
        'মাসের মোট Analytics → Expenses-এ দেখুন।',
      ],
    },
  },
  {
    id: 'accounting',
    categoryId: 'payments-accounting',
    icon: 'BookOpen',
    route: '/op/accounting',
    keywords: {
      en: ['accounting', 'journal', 'chart of accounts', 'ledger', 'profit'],
      bn: ['অ্যাকাউন্টিং', 'জার্নাল', 'লেজার', 'লাভ'],
    },
    title: { en: 'Accounting basics', bn: 'অ্যাকাউন্টিংয়ের মূল বিষয়' },
    summary: {
      en: 'Accounts, journals and reports behind the shop.',
      bn: 'দোকানের পেছনের অ্যাকাউন্ট, জার্নাল আর রিপোর্ট।',
    },
    steps: {
      en: [
        'Open Accounting → Chart of Accounts.',
        'Sales and payments post entries automatically.',
        'Add manual Journal Entries only when needed.',
        'Open Reports for profit / balance views.',
        'Ask your accountant before editing old entries.',
      ],
      bn: [
        'Accounting → Chart of Accounts খুলুন।',
        'বিক্রি আর পেমেন্ট নিজে নিজে এন্ট্রি বসায়।',
        'দরকার হলেই শুধু ম্যানুয়াল Journal Entries যোগ করুন।',
        'লাভ / ব্যালেন্স দেখতে Reports খুলুন।',
        'পুরনো এন্ট্রি বদলানোর আগে অ্যাকাউন্ট্যান্টকে জিজ্ঞেস করুন।',
      ],
    },
  },
  {
    id: 'payment-gateways',
    categoryId: 'payments-accounting',
    icon: 'CreditCard',
    route: '/mon/settings/gateways',
    keywords: {
      en: [
        'gateway',
        'online payment',
        'sslcommerz',
        'bkash gateway',
        'card payment',
      ],
      bn: ['গেটওয়ে', 'অনলাইন পেমেন্ট', 'কার্ড পেমেন্ট'],
    },
    title: {
      en: 'Set up online payment gateways',
      bn: 'অনলাইন পেমেন্ট গেটওয়ে সেটআপ করুন',
    },
    summary: {
      en: 'Let shoppers pay online at checkout.',
      bn: 'চেকআউটে ক্রেতারা অনলাইনে পেমেন্ট করুন।',
    },
    steps: {
      en: [
        'Open Settings → Payment Gateways (Admin panel).',
        'Pick a gateway and enter its credentials.',
        'Enable only gateways you have tested.',
        'Place a small test order and pay online.',
        'Confirm the payment lands in Payments.',
      ],
      bn: [
        'Settings → Payment Gateways খুলুন (Admin প্যানেল)।',
        'গেটওয়ে বেছে তার ক্রেডেনশিয়াল দিন।',
        'শুধু পরীক্ষা করা গেটওয়ে চালু করুন।',
        'ছোট টেস্ট অর্ডার দিয়ে অনলাইনে পেমেন্ট করুন।',
        'পেমেন্ট Payments-এ এসেছে কিনা নিশ্চিত করুন।',
      ],
    },
    tip: {
      en: 'Never share gateway secret keys in chat or screenshots.',
      bn: 'গেটওয়ের সিক্রেট কী চ্যাটে বা স্ক্রিনশটে কখনো শেয়ার করবেন না।',
    },
  },

  // ── Courier, Packing & POS ───────────────────────────────────────────
  {
    id: 'courier-settlement',
    categoryId: 'courier-packing-pos',
    icon: 'Wallet',
    route: '/op/courier-settlement',
    keywords: {
      en: [
        'settlement',
        'cod reconciliation',
        'courier invoice',
        'courier due',
      ],
      bn: ['সেটেলমেন্ট', 'কুরিয়ার হিসাব', 'কুরিয়ার ইনভয়েস', 'বাকি'],
    },
    title: { en: 'Match courier settlement', bn: 'কুরিয়ার সেটেলমেন্ট মেলান' },
    summary: {
      en: 'Courier COD money vs your orders, taka by taka.',
      bn: 'কুরিয়ারের COD টাকা বনাম আপনার অর্ডার, টাকায় টাকায়।',
    },
    steps: {
      en: [
        'Open Courier Settlement.',
        'Import the courier invoice / statement file.',
        'Review matched rows and exceptions.',
        'Resolve exceptions: missing, short or extra amounts.',
        'Finalize only when the totals agree.',
      ],
      bn: [
        'Courier Settlement খুলুন।',
        'কুরিয়ারের ইনভয়েস / স্টেটমেন্ট ফাইল ইমপোর্ট করুন।',
        'মিলে যাওয়া সারি আর ব্যতিক্রমগুলো দেখুন।',
        'ব্যতিক্রম মেটান: নেই, কম বা বেশি টাকা।',
        'মোট মিললেই শুধু ফাইনাল করুন।',
      ],
    },
  },
  {
    id: 'packing-print',
    categoryId: 'courier-packing-pos',
    icon: 'PackageCheck',
    route: '/op/packing',
    keywords: {
      en: ['packing', 'pack order', 'print label', 'invoice print', 'sticker'],
      bn: ['প্যাকিং', 'প্যাক করা', 'লেবেল প্রিন্ট', 'ইনভয়েস প্রিন্ট'],
    },
    title: {
      en: 'Pack orders and print labels',
      bn: 'অর্ডার প্যাক করে লেবেল প্রিন্ট করুন',
    },
    summary: {
      en: 'Right items, right parcel, right label.',
      bn: 'ঠিক আইটেম, ঠিক পার্সেল, ঠিক লেবেল।',
    },
    steps: {
      en: [
        'Open the packing screen for confirmed orders.',
        'Scan / open each order and check items off.',
        'Pack, then mark the order packed.',
        'Print invoice / sticker / price labels as needed.',
        'Hand packed parcels to dispatch.',
      ],
      bn: [
        'কনফার্ম অর্ডারের জন্য প্যাকিং স্ক্রিন খুলুন।',
        'প্রতিটা অর্ডার স্ক্যান / খুলে আইটেম মিলিয়ে টিক দিন।',
        'প্যাক করে অর্ডার packed মার্ক করুন।',
        'দরকারমতো ইনভয়েস / স্টিকার / দামের লেবেল প্রিন্ট করুন।',
        'প্যাক করা পার্সেল ডিসপ্যাচে দিন।',
      ],
    },
  },
  {
    id: 'shipments',
    categoryId: 'courier-packing-pos',
    icon: 'Truck',
    route: '/op/shipments',
    keywords: {
      en: ['shipment', 'tracking', 'parcel status'],
      bn: ['শিপমেন্ট', 'ট্র্যাকিং', 'পার্সেলের অবস্থা'],
    },
    title: { en: 'Track shipments', bn: 'শিপমেন্ট ট্র্যাক করুন' },
    summary: {
      en: 'Where every parcel is right now.',
      bn: 'প্রতিটা পার্সেল এখন কোথায়।',
    },
    steps: {
      en: [
        'Open Shipments.',
        'Search by order or tracking number.',
        'See the latest courier status.',
        'Follow up on parcels stuck too long.',
        'Share tracking with the customer when asked.',
      ],
      bn: [
        'Shipments খুলুন।',
        'অর্ডার বা ট্র্যাকিং নম্বর দিয়ে খুঁজুন।',
        'কুরিয়ারের সর্বশেষ স্ট্যাটাস দেখুন।',
        'বেশি দিন আটকে থাকা পার্সেলের খোঁজ নিন।',
        'কাস্টমার চাইলে ট্র্যাকিং শেয়ার করুন।',
      ],
    },
  },
  {
    id: 'pos',
    categoryId: 'courier-packing-pos',
    icon: 'MonitorSmartphone',
    route: '/op/channels/pos',
    keywords: {
      en: ['pos', 'point of sale', 'counter sale', 'showroom'],
      bn: ['POS', 'পয়েন্ট অব সেল', 'কাউন্টার বিক্রি', 'শোরুম'],
    },
    title: {
      en: 'Sell at the counter with POS',
      bn: 'POS দিয়ে কাউন্টারে বিক্রি করুন',
    },
    summary: {
      en: 'Walk-in sales that join the same stock and reports.',
      bn: 'সরাসরি বিক্রি, একই স্টক আর রিপোর্টে যোগ হয়।',
    },
    steps: {
      en: [
        'Open Sales Channels → Point of Sale for setup.',
        'Launch POS Terminal from the Tools section.',
        'Scan or search products, take payment.',
        'Print / send the receipt.',
        'POS sales appear in orders and analytics.',
      ],
      bn: [
        'সেটআপের জন্য Sales Channels → Point of Sale খুলুন।',
        'Tools অংশ থেকে POS Terminal চালু করুন।',
        'প্রোডাক্ট স্ক্যান বা খুঁজুন, পেমেন্ট নিন।',
        'রসিদ প্রিন্ট / পাঠান।',
        'POS বিক্রি অর্ডার আর অ্যানালিটিক্সে দেখাবে।',
      ],
    },
  },
  {
    id: 'courier-shipping-settings',
    categoryId: 'courier-packing-pos',
    icon: 'Settings',
    route: '/mon/settings/courier',
    keywords: {
      en: [
        'courier account',
        'steadfast',
        'pathao',
        'delivery charge',
        'shipping zone',
      ],
      bn: ['কুরিয়ার অ্যাকাউন্ট', 'ডেলিভারি চার্জ', 'শিপিং'],
    },
    title: {
      en: 'Courier accounts and delivery charges',
      bn: 'কুরিয়ার অ্যাকাউন্ট আর ডেলিভারি চার্জ',
    },
    summary: {
      en: 'Connect couriers; set what delivery costs.',
      bn: 'কুরিয়ার কানেক্ট করুন; ডেলিভারির খরচ বসান।',
    },
    steps: {
      en: [
        'Open Settings → Courier (Admin panel).',
        'Add each courier account you use.',
        'Test the connection before dispatching.',
        'Set delivery charges under Settings → Shipping.',
        'Place a test order to see the charge at checkout.',
      ],
      bn: [
        'Settings → Courier খুলুন (Admin প্যানেল)।',
        'যে কুরিয়ার ব্যবহার করেন, প্রতিটার অ্যাকাউন্ট যোগ করুন।',
        'ডিসপ্যাচের আগে কানেকশন টেস্ট করুন।',
        'Settings → Shipping-এ ডেলিভারি চার্জ বসান।',
        'টেস্ট অর্ডার দিয়ে চেকআউটে চার্জ দেখুন।',
      ],
    },
  },

  // ── HR & People ──────────────────────────────────────────────────────
  {
    id: 'employees',
    categoryId: 'hr-people',
    icon: 'UserCog',
    route: '/hr/employees',
    keywords: {
      en: ['employee', 'staff', 'department', 'designation', 'careers'],
      bn: ['এমপ্লয়ি', 'স্টাফ', 'ডিপার্টমেন্ট', 'পদবি'],
    },
    title: { en: 'Add employees', bn: 'এমপ্লয়ি যোগ করুন' },
    summary: {
      en: 'Team records, departments and designations.',
      bn: 'টিমের রেকর্ড, ডিপার্টমেন্ট আর পদবি।',
    },
    steps: {
      en: [
        'Open HR → Employees → All Employees.',
        'Create Employee with name, phone and role info.',
        'Set department and designation (manage lists beside it).',
        'Link a login user if they use the panel.',
        'Job postings and applications live under Careers.',
      ],
      bn: [
        'HR → Employees → All Employees খুলুন।',
        'নাম, ফোন আর ভূমিকার তথ্যসহ Create Employee করুন।',
        'ডিপার্টমেন্ট আর পদবি বসান (পাশেই লিস্ট সামলানো যায়)।',
        'প্যানেল ব্যবহার করলে লগইন ইউজার লিংক করুন।',
        'জব পোস্টিং আর আবেদন Careers-এর নিচে থাকে।',
      ],
    },
  },
  {
    id: 'access-presets-users',
    categoryId: 'hr-people',
    icon: 'ShieldCheck',
    route: '/mon/users',
    keywords: {
      en: ['user', 'permission', 'access preset', 'role', 'who can see'],
      bn: ['ইউজার', 'পারমিশন', 'অ্যাক্সেস প্রিসেট', 'কে কী দেখবে'],
    },
    title: {
      en: 'Users, roles and access presets',
      bn: 'ইউজার, রোল আর অ্যাক্সেস প্রিসেট',
    },
    summary: {
      en: 'Who can open what — nothing more.',
      bn: 'কে কী খুলতে পারবেন — তার বেশি নয়।',
    },
    steps: {
      en: [
        'Open User Management → All Users (Admin panel).',
        'Create a user with only the access they need.',
        'Use Access Presets for repeatable permission sets.',
        'Apply a preset instead of ticking boxes one by one.',
        'Review users when someone leaves the team.',
      ],
      bn: [
        'User Management → All Users খুলুন (Admin প্যানেল)।',
        'শুধু দরকারি অ্যাক্সেসসহ ইউজার তৈরি করুন।',
        'বারবার ব্যবহারের পারমিশন সেটের জন্য Access Presets ব্যবহার করুন।',
        'একটা একটা টিক না দিয়ে প্রিসেট লাগান।',
        'কেউ টিম ছাড়লে ইউজার লিস্ট দেখে নিন।',
      ],
    },
    tip: {
      en: 'Give the least access that still lets the job be done.',
      bn: 'কাজ চলার মতো সবচেয়ে কম অ্যাক্সেস দিন।',
    },
  },
  {
    id: 'attendance',
    categoryId: 'hr-people',
    icon: 'CalendarCheck',
    route: '/hr/attendance',
    keywords: {
      en: ['attendance', 'clock in', 'present', 'late'],
      bn: ['অ্যাটেনড্যান্স', 'হাজিরা', 'দেরি'],
    },
    title: { en: 'Attendance and clock-in', bn: 'অ্যাটেনড্যান্স আর ক্লক-ইন' },
    summary: {
      en: 'Who came, when, and who is late.',
      bn: 'কে এলেন, কখন, কে দেরি করলেন।',
    },
    steps: {
      en: [
        'Open HR → Attendance.',
        'Employees clock in from their panel header.',
        'Review present / late / absent per day.',
        'Fix a wrong entry with a note.',
        'Attendance feeds payroll — keep it clean.',
      ],
      bn: [
        'HR → Attendance খুলুন।',
        'এমপ্লয়িরা নিজের প্যানেল হেডার থেকে ক্লক-ইন করেন।',
        'দিন অনুযায়ী উপস্থিত / দেরি / অনুপস্থিত দেখুন।',
        'ভুল এন্ট্রি নোটসহ ঠিক করুন।',
        'অ্যাটেনড্যান্স পে-রোলে যায় — পরিষ্কার রাখুন।',
      ],
    },
  },
  {
    id: 'leave-shifts',
    categoryId: 'hr-people',
    icon: 'CalendarDays',
    route: '/hr/leave',
    keywords: {
      en: ['leave', 'holiday', 'shift', 'roster'],
      bn: ['ছুটি', 'শিফট', 'রোস্টার'],
    },
    title: { en: 'Leave and shifts', bn: 'ছুটি আর শিফট' },
    summary: {
      en: 'Time off approved, shifts planned.',
      bn: 'ছুটি অ্যাপ্রুভ, শিফট পরিকল্পনা।',
    },
    steps: {
      en: [
        'Open HR → Leave to approve requests.',
        'Check the team calendar before approving.',
        'Plan working hours under Shifts.',
        'Assign shifts to employees.',
        'Leave and shifts flow into payroll.',
      ],
      bn: [
        'অনুরোধ অ্যাপ্রুভ করতে HR → Leave খুলুন।',
        'অ্যাপ্রুভের আগে টিম ক্যালেন্ডার দেখুন।',
        'Shifts-এর নিচে কাজের সময় পরিকল্পনা করুন।',
        'এমপ্লয়িদের শিফট অ্যাসাইন করুন।',
        'ছুটি আর শিফট পে-রোলে যায়।',
      ],
    },
  },
  {
    id: 'payroll',
    categoryId: 'hr-people',
    icon: 'DollarSign',
    route: '/hr/payroll',
    keywords: {
      en: ['payroll', 'salary', 'payslip'],
      bn: ['পে-রোল', 'বেতন', 'পে-স্লিপ'],
    },
    title: { en: 'Run payroll', bn: 'পে-রোল চালান' },
    summary: {
      en: 'Salaries calculated from attendance and rules.',
      bn: 'অ্যাটেনড্যান্স আর নিয়ম থেকে বেতন হিসাব।',
    },
    steps: {
      en: [
        'Open HR → Payroll.',
        'Pick the month and generate payroll.',
        'Review each employee: salary, deductions, bonus.',
        'Fix attendance first if a figure looks wrong.',
        'Approve and mark paid after payment.',
      ],
      bn: [
        'HR → Payroll খুলুন।',
        'মাস বেছে পে-রোল তৈরি করুন।',
        'প্রতি এমপ্লয়ি দেখুন: বেতন, কাটা, বোনাস।',
        'সংখ্যা ভুল মনে হলে আগে অ্যাটেনড্যান্স ঠিক করুন।',
        'পেমেন্টের পর অ্যাপ্রুভ করে paid মার্ক করুন।',
      ],
    },
  },
  {
    id: 'commissions',
    categoryId: 'hr-people',
    icon: 'Percent',
    route: '/hr/commissions',
    keywords: {
      en: ['commission', 'sales bonus', 'incentive'],
      bn: ['কমিশন', 'বিক্রির বোনাস'],
    },
    title: { en: 'Sales commissions', bn: 'বিক্রির কমিশন' },
    summary: {
      en: 'Reward the people who bring orders.',
      bn: 'যারা অর্ডার আনেন, তাদের পুরস্কার দিন।',
    },
    steps: {
      en: [
        'Open HR → Commissions.',
        'Set commission rules per employee / team.',
        'Preview the rule in plain language before saving.',
        'Review earned commission for the period.',
        'Pay it with payroll or separately, recorded.',
      ],
      bn: [
        'HR → Commissions খুলুন।',
        'এমপ্লয়ি / টিম অনুযায়ী কমিশনের নিয়ম বসান।',
        'সেভের আগে সহজ ভাষায় নিয়মটা দেখে নিন।',
        'সময়ের অর্জিত কমিশন দেখুন।',
        'পে-রোলের সাথে বা আলাদা, রেকর্ডসহ দিন।',
      ],
    },
  },

  // ── Analytics ────────────────────────────────────────────────────────
  {
    id: 'analytics-overview',
    categoryId: 'analytics',
    icon: 'BarChart3',
    route: '/mon/analytics',
    keywords: {
      en: ['analytics', 'dashboard', 'business overview', 'kpi'],
      bn: ['অ্যানালিটিক্স', 'ড্যাশবোর্ড', 'বিজনেস ওভারভিউ'],
    },
    title: {
      en: 'Business overview at a glance',
      bn: 'এক নজরে বিজনেস ওভারভিউ',
    },
    summary: {
      en: 'The health of the shop on one screen.',
      bn: 'এক স্ক্রিনে দোকানের অবস্থা।',
    },
    steps: {
      en: [
        'Open Analytics → Business Overview (Admin panel).',
        'Pick a date range; compare with the period before.',
        'Read sales, orders and delivery success together.',
        'Drill into Sales / Products / Customers for detail.',
        'Check weekly — trends beat single days.',
      ],
      bn: [
        'Analytics → Business Overview খুলুন (Admin প্যানেল)।',
        'তারিখ বাছুন; আগের সময়ের সাথে মিলিয়ে দেখুন।',
        'বিক্রি, অর্ডার আর ডেলিভারি সফলতা একসাথে পড়ুন।',
        'বিস্তারিত দেখতে Sales / Products / Customers-এ যান।',
        'সাপ্তাহিক দেখুন — একদিনের চেয়ে ধারা বেশি গুরুত্বপূর্ণ।',
      ],
    },
  },
  {
    id: 'sales-analytics',
    categoryId: 'analytics',
    icon: 'TrendingUp',
    route: '/mon/analytics/sales',
    keywords: {
      en: ['sales report', 'revenue', 'order trend'],
      bn: ['বিক্রির রিপোর্ট', 'আয়', 'অর্ডারের ধারা'],
    },
    title: { en: 'Sales and orders report', bn: 'বিক্রি আর অর্ডারের রিপোর্ট' },
    summary: {
      en: 'Revenue and order flow over time.',
      bn: 'সময়ের সাথে আয় আর অর্ডারের প্রবাহ।',
    },
    steps: {
      en: [
        'Open Analytics → Sales & Orders.',
        'Choose the date range.',
        'Watch confirmed vs cancelled / returned share.',
        'Spot slow days and plan offers around them.',
        'Export / note figures for your records.',
      ],
      bn: [
        'Analytics → Sales & Orders খুলুন।',
        'তারিখের পরিসর বাছুন।',
        'কনফার্ম বনাম ক্যানসেল / রিটার্নের হার দেখুন।',
        'ধীর দিন চিনে সেই অনুযায়ী অফার সাজান।',
        'রেকর্ডের জন্য সংখ্যা এক্সপোর্ট / নোট করুন।',
      ],
    },
  },
  {
    id: 'product-customer-analytics',
    categoryId: 'analytics',
    icon: 'Package',
    route: '/mon/analytics/products',
    keywords: {
      en: ['best seller', 'product report', 'customer report', 'repeat buyer'],
      bn: ['সেরা বিক্রি', 'প্রোডাক্ট রিপোর্ট', 'কাস্টমার রিপোর্ট'],
    },
    title: {
      en: 'Product and customer insights',
      bn: 'প্রোডাক্ট আর কাস্টমারের ধারণা',
    },
    summary: {
      en: 'What sells, who buys again.',
      bn: 'কী বিক্রি হয়, কে আবার কেনেন।',
    },
    steps: {
      en: [
        'Open Analytics → Products for best sellers.',
        'Open a product for its own detail page.',
        'Open Analytics → Customers for repeat buyers.',
        'Stock more of winners; fix or drop dead items.',
        'Reward repeat customers with offers.',
      ],
      bn: [
        'সেরা বিক্রি দেখতে Analytics → Products খুলুন।',
        'প্রোডাক্ট খুললে তার নিজের বিস্তারিত পেজ পাবেন।',
        'বারবার কেনা ক্রেতা দেখতে Analytics → Customers খুলুন।',
        'বিজয়ীদের স্টক বাড়ান; মরা আইটেম ঠিক করুন বা বাদ দিন।',
        'বারবার কেনা কাস্টমারকে অফার দিয়ে পুরস্কৃত করুন।',
      ],
    },
  },
  {
    id: 'marketing-inventory-analytics',
    categoryId: 'analytics',
    icon: 'Target',
    route: '/mon/analytics/marketing',
    keywords: {
      en: [
        'marketing report',
        'inventory report',
        'expense report',
        'activity log',
        'security',
      ],
      bn: [
        'মার্কেটিং রিপোর্ট',
        'ইনভেন্টরি রিপোর্ট',
        'খরচের রিপোর্ট',
        'অ্যাক্টিভিটি লগ',
      ],
    },
    title: {
      en: 'Marketing, inventory & expense reports',
      bn: 'মার্কেটিং, ইনভেন্টরি ও খরচের রিপোর্ট',
    },
    summary: {
      en: 'The rest of the numbers, plus who did what.',
      bn: 'বাকি সংখ্যাগুলো, আর কে কী করেছেন।',
    },
    steps: {
      en: [
        'Open Analytics → Marketing for campaign results.',
        'Analytics → Inventory shows stock value and movement.',
        'Analytics → Expenses totals your costs.',
        'Activity Logs show who changed what, and when.',
        'Security Dashboard flags risky sign-ins.',
      ],
      bn: [
        'ক্যাম্পেইনের ফল দেখতে Analytics → Marketing খুলুন।',
        'Analytics → Inventory স্টকের মূল্য আর চলাচল দেখায়।',
        'Analytics → Expenses খরচের মোট দেখায়।',
        'Activity Logs দেখায় কে কখন কী বদলেছেন।',
        'Security Dashboard ঝুঁকিপূর্ণ সাইন-ইন চিহ্নিত করে।',
      ],
    },
  },

  // ── Settings ─────────────────────────────────────────────────────────
  {
    id: 'general-branding',
    categoryId: 'settings',
    icon: 'Palette',
    route: '/mon/settings/general',
    keywords: {
      en: ['general settings', 'branding', 'logo', 'shop name', 'colour'],
      bn: ['সাধারণ সেটিংস', 'ব্র্যান্ডিং', 'লোগো', 'দোকানের নাম'],
    },
    title: {
      en: 'Shop name, logo and branding',
      bn: 'দোকানের নাম, লোগো আর ব্র্যান্ডিং',
    },
    summary: {
      en: 'How your shop presents itself everywhere.',
      bn: 'সব জায়গায় আপনার দোকান যেভাবে দেখায়।',
    },
    steps: {
      en: [
        'Open Settings → System Settings (Admin panel).',
        'Set shop name and basic details.',
        'Open Branding & Identity for logo and colours.',
        'Check light and dark logo versions.',
        'Save, then view the website as a customer.',
      ],
      bn: [
        'Settings → System Settings খুলুন (Admin প্যানেল)।',
        'দোকানের নাম আর মূল তথ্য বসান।',
        'লোগো আর রঙের জন্য Branding & Identity খুলুন।',
        'লাইট আর ডার্ক — দুই লোগোই দেখে নিন।',
        'সেভ করে ক্রেতা হিসেবে ওয়েবসাইট দেখুন।',
      ],
    },
  },
  {
    id: 'domains',
    categoryId: 'settings',
    icon: 'Globe',
    route: '/mon/settings/domains',
    keywords: {
      en: ['domain', 'custom domain', 'dns', 'ssl'],
      bn: ['ডোমেইন', 'কাস্টম ডোমেইন', 'DNS'],
    },
    title: { en: 'Connect your own domain', bn: 'নিজের ডোমেইন কানেক্ট করুন' },
    summary: {
      en: 'Your shop on your own address.',
      bn: 'নিজের ঠিকানায় আপনার দোকান।',
    },
    steps: {
      en: [
        'Open Settings → Custom Domains.',
        'Add your domain and copy the DNS records shown.',
        'Add those records where you bought the domain.',
        'Wait for DNS, then recheck from this screen.',
        'Make it the main domain once verified.',
      ],
      bn: [
        'Settings → Custom Domains খুলুন।',
        'ডোমেইন যোগ করে দেখানো DNS রেকর্ড কপি করুন।',
        'যেখান থেকে ডোমেইন কিনেছেন, সেখানে রেকর্ড বসান।',
        'DNS-এর জন্য অপেক্ষা করে এই স্ক্রিন থেকে আবার চেক করুন।',
        'যাচাই হলে এটাকে মূল ডোমেইন করুন।',
      ],
    },
    tip: {
      en: 'DNS can take a few hours — do not keep changing records while waiting.',
      bn: 'DNS-এ কয়েক ঘণ্টা লাগতে পারে — অপেক্ষার সময় বারবার রেকর্ড বদলাবেন না।',
    },
  },
  {
    id: 'storefront-homepage',
    categoryId: 'settings',
    icon: 'LayoutTemplate',
    route: '/mon/settings/storefront',
    keywords: {
      en: ['ecomate website', 'storefront', 'homepage', 'menu', 'pages', 'website design'],
      bn: ['EcoMate Website', 'হোমপেজ', 'মেনু', 'পেজ', 'ওয়েবসাইট ডিজাইন'],
    },
    title: {
      en: 'EcoMate Website, homepage, menu and pages',
      bn: 'EcoMate Website, হোমপেজ, মেনু আর পেজ',
    },
    summary: {
      en: 'Shape what shoppers see first.',
      bn: 'ক্রেতারা প্রথমে যা দেখেন, তা সাজান।',
    },
    steps: {
      en: [
        'Open Settings → EcoMate Website for website options.',
        'Arrange Homepage Sections in the order you want.',
        'Edit Menu and footer links under Menu.',
        'Write policy / about pages under Pages.',
        'Preview on mobile — most shoppers are there.',
      ],
      bn: [
        'ওয়েবসাইটের অপশনের জন্য Settings → EcoMate Website খুলুন।',
        'Homepage Sections নিজের পছন্দের ক্রমে সাজান।',
        'Menu-এর নিচে মেনু আর ফুটার লিংক এডিট করুন।',
        'Pages-এর নিচে পলিসি / পরিচিতি পেজ লিখুন।',
        'মোবাইলে প্রিভিউ দেখুন — বেশিরভাগ ক্রেতা সেখানেই।',
      ],
    },
  },
  {
    id: 'sms-email-settings',
    categoryId: 'settings',
    icon: 'MessageSquare',
    route: '/mon/settings/sms',
    keywords: {
      en: ['sms', 'email', 'smtp', 'order notification', 'otp'],
      bn: ['SMS', 'ইমেইল', 'নোটিফিকেশন'],
    },
    title: { en: 'SMS and email notifications', bn: 'SMS আর ইমেইল নোটিফিকেশন' },
    summary: {
      en: 'Order updates customers actually receive.',
      bn: 'অর্ডারের আপডেট ক্রেতারা সত্যিই পান।',
    },
    steps: {
      en: [
        'Open Settings → SMS Notifications.',
        'Choose which order statuses send an SMS.',
        'Keep messages short, with order number.',
        'Set email under Settings → SMTP / Email.',
        'Place a test order and confirm both arrive.',
      ],
      bn: [
        'Settings → SMS Notifications খুলুন।',
        'কোন অর্ডার স্ট্যাটাসে SMS যাবে বাছুন।',
        'মেসেজ ছোট রাখুন, অর্ডার নম্বরসহ।',
        'Settings → SMTP / Email-এ ইমেইল সেট করুন।',
        'টেস্ট অর্ডার দিয়ে দুটোই আসে কিনা নিশ্চিত করুন।',
      ],
    },
  },
  {
    id: 'auth-security',
    categoryId: 'settings',
    icon: 'ShieldCheck',
    route: '/mon/settings/security',
    keywords: {
      en: ['security', 'mfa', 'two factor', 'password', 'login methods'],
      bn: ['সিকিউরিটি', 'টু-ফ্যাক্টর', 'পাসওয়ার্ড', 'লগইন'],
    },
    title: { en: 'Login security and MFA', bn: 'লগইন সিকিউরিটি আর MFA' },
    summary: {
      en: 'Keep staff accounts safe.',
      bn: 'স্টাফ অ্যাকাউন্ট নিরাপদ রাখুন।',
    },
    steps: {
      en: [
        'Open Settings → Security (Admin panel).',
        'Set the MFA policy for your team.',
        'Check allowed login methods under Auth & Integrations.',
        'Each person sets up MFA from their own profile.',
        'Keep recovery codes somewhere safe, offline.',
      ],
      bn: [
        'Settings → Security খুলুন (Admin প্যানেল)।',
        'টিমের জন্য MFA নীতি বসান।',
        'Auth & Integrations-এ অনুমোদিত লগইন পদ্ধতি দেখুন।',
        'প্রত্যেকে নিজের প্রোফাইল থেকে MFA সেটআপ করেন।',
        'রিকভারি কোড নিরাপদ জায়গায়, অফলাইনে রাখুন।',
      ],
    },
  },
  {
    id: 'order-statuses',
    categoryId: 'settings',
    icon: 'ListOrdered',
    route: '/mon/settings/order-statuses',
    keywords: {
      en: ['order status', 'status flow', 'custom status'],
      bn: ['অর্ডার স্ট্যাটাস', 'স্ট্যাটাসের ধাপ'],
    },
    title: { en: 'Order statuses', bn: 'অর্ডার স্ট্যাটাস' },
    summary: {
      en: 'The steps every order walks through.',
      bn: 'প্রতিটা অর্ডার যে ধাপগুলো পার হয়।',
    },
    steps: {
      en: [
        'Open Settings → Order Statuses.',
        'Review the status list and order.',
        'Rename labels to words your team uses.',
        'Keep the flow simple — fewer, clearer steps.',
        'Train the team before changing live statuses.',
      ],
      bn: [
        'Settings → Order Statuses খুলুন।',
        'স্ট্যাটাসের লিস্ট আর ক্রম দেখুন।',
        'টিম যে শব্দ ব্যবহার করে, নাম সেভাবে রাখুন।',
        'ধাপ সরল রাখুন — কম, পরিষ্কার ধাপ।',
        'লাইভ স্ট্যাটাস বদলানোর আগে টিমকে শেখান।',
      ],
    },
  },
  {
    id: 'tracking-storage-backup',
    categoryId: 'settings',
    icon: 'HardDrive',
    route: '/mon/settings/tracking',
    keywords: {
      en: [
        'tracking',
        'pixel',
        'analytics id',
        'storage',
        'backup',
        'migration',
      ],
      bn: ['ট্র্যাকিং', 'পিক্সেল', 'স্টোরেজ', 'ব্যাকআপ'],
    },
    title: {
      en: 'Tracking, storage, backup & migration',
      bn: 'ট্র্যাকিং, স্টোরেজ, ব্যাকআপ ও মাইগ্রেশন',
    },
    summary: {
      en: 'Measure visits; keep data safe and movable.',
      bn: 'ভিজিট মাপুন; ডেটা নিরাপদ আর সরানো যায় এমন রাখুন।',
    },
    steps: {
      en: [
        'Open Settings → Tracking & Analytics.',
        'Add pixel / analytics IDs from your ad accounts.',
        'Check Storage usage under Settings → Storage.',
        'Backup and Migration live in the same Settings area.',
        'Test tracking with a real visit after saving.',
      ],
      bn: [
        'Settings → Tracking & Analytics খুলুন।',
        'অ্যাড অ্যাকাউন্ট থেকে পিক্সেল / অ্যানালিটিক্স আইডি যোগ করুন।',
        'Settings → Storage-এ স্টোরেজ ব্যবহার দেখুন।',
        'Backup আর Migration একই Settings এলাকায় থাকে।',
        'সেভের পর আসল ভিজিট দিয়ে ট্র্যাকিং টেস্ট করুন।',
      ],
    },
  },

  // ── Billing & Plan ───────────────────────────────────────────────────
  {
    id: 'billing-plan',
    categoryId: 'billing-plan',
    icon: 'CreditCard',
    route: '/mon/subscription',
    keywords: {
      en: ['billing', 'plan', 'subscription', 'upgrade', 'invoice'],
      bn: ['বিলিং', 'প্ল্যান', 'সাবস্ক্রিপশন', 'আপগ্রেড'],
    },
    title: { en: 'Your plan and billing', bn: 'আপনার প্ল্যান আর বিলিং' },
    summary: {
      en: 'Current plan, credits and invoices.',
      bn: 'বর্তমান প্ল্যান, ক্রেডিট আর ইনভয়েস।',
    },
    steps: {
      en: [
        'Open Billing & Plan in the Admin panel.',
        'See your current plan and what it includes.',
        'Check remaining credit / usage before campaigns.',
        'Upgrade or renew from the same screen.',
        'Download invoices for your records.',
      ],
      bn: [
        'Admin প্যানেলে Billing & Plan খুলুন।',
        'বর্তমান প্ল্যান আর তাতে কী আছে দেখুন।',
        'ক্যাম্পেইনের আগে বাকি ক্রেডিট / ব্যবহার দেখুন।',
        'একই স্ক্রিন থেকে আপগ্রেড বা রিনিউ করুন।',
        'রেকর্ডের জন্য ইনভয়েস ডাউনলোড করুন।',
      ],
    },
  },
  {
    id: 'plan-usage',
    categoryId: 'billing-plan',
    icon: 'BarChart3',
    route: '/mon/settings/plan',
    keywords: {
      en: ['usage', 'limits', 'quota', 'plan usage'],
      bn: ['ব্যবহার', 'সীমা', 'কোটা'],
    },
    title: {
      en: 'Check plan usage and limits',
      bn: 'প্ল্যানের ব্যবহার আর সীমা দেখুন',
    },
    summary: {
      en: 'How much of your plan you have used.',
      bn: 'প্ল্যানের কতটা ব্যবহার করেছেন।',
    },
    steps: {
      en: [
        'Open Settings → Plan (Admin panel).',
        'Review usage against each limit.',
        'Plan upgrades before a big campaign, not during.',
        'Modules are separate — check what is enabled.',
        'Contact support if a limit looks wrong.',
      ],
      bn: [
        'Settings → Plan খুলুন (Admin প্যানেল)।',
        'প্রতিটা সীমার বিপরীতে ব্যবহার দেখুন।',
        'বড় ক্যাম্পেইনের আগে আপগ্রেডের পরিকল্পনা করুন, মাঝখানে নয়।',
        'মডিউল আলাদা — কী চালু আছে দেখুন।',
        'সীমা ভুল মনে হলে সাপোর্টে যোগাযোগ করুন।',
      ],
    },
  },
]

/** Topics in one category, in content order. */
export function topicsInCategory(categoryId: string): HelpTopic[] {
  return HELP_TOPICS.filter((t) => t.categoryId === categoryId)
}

/**
 * Search topics in BOTH languages regardless of the panel language, so a
 * Bangla query finds topics while the panel is English and vice versa.
 * Matches title, summary, keywords and category title.
 */
export function searchHelpTopics(query: string): HelpTopic[] {
  const q = query.trim().toLowerCase()
  if (!q) return HELP_TOPICS
  const categoryTitle = new Map(
    HELP_CATEGORIES.map((c) => [
      c.id,
      `${c.title.en} ${c.title.bn}`.toLowerCase(),
    ])
  )
  return HELP_TOPICS.filter((t) => {
    const haystack = [
      t.title.en,
      t.title.bn,
      t.summary.en,
      t.summary.bn,
      ...t.keywords.en,
      ...t.keywords.bn,
      categoryTitle.get(t.categoryId) ?? '',
    ]
      .join(' ')
      .toLowerCase()
    return q.split(/\s+/).every((word) => haystack.includes(word))
  })
}

/**
 * YouTube watch / share / shorts / embed URL → privacy-enhanced embed URL.
 * Returns null for anything else (direct .mp4/.webm files render in <video>).
 */
export function getVideoEmbedUrl(videoUrl: string): string | null {
  const match = videoUrl.match(
    /(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([\w-]{6,})/
  )
  return match ? `https://www.youtube-nocookie.com/embed/${match[1]}` : null
}
