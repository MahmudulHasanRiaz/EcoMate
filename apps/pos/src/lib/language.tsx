import {
  createContext,
  useContext,
  useLayoutEffect,
  useState,
  type ReactNode,
} from 'react'

export type PosLanguage = 'en' | 'bn'
const STORAGE_KEY = 'ecomate-pos-language'

/**
 * POS Bangla layer — same pattern as the tenant admin
 * (apps/admin/src/lib/language.tsx): the terminal has no i18n
 * framework and hundreds of hardcoded labels, so translation runs
 * as a DOM layer. One language at a time, user-switchable, persisted
 * per terminal. Everyday spoken Bangla; words Bangladesh already
 * uses daily (অর্ডার, পেমেন্ট, স্টক, ক্যাশিয়ার…) stay, in Bangla
 * script. User data is protected: inputs, code, emails, URLs, phone
 * numbers and [data-no-translate] are never touched; unknown words
 * (names, SKUs, product titles) are left exactly as they are.
 * Receipt paper is [data-no-translate] — a printed receipt must not
 * change language mid-print.
 */
const PHRASES: Record<string, string> = {
  // Login / auth
  'EcoMate POS': 'EcoMate POS',
  'Sign in to your checkout terminal': 'আপনার চেকআউট টার্মিনালে সাইন ইন করুন',
  'Two-factor authentication': 'টু-ফ্যাক্টর অথেনটিকেশন',
  'Sign in with an OTP code': 'OTP কোড দিয়ে সাইন ইন করুন',
  'Enter the 6-digit code': '৬ ডিজিটের কোডটা দিন',
  'Email Address': 'ইমেইল ঠিকানা',
  'Enter email address': 'ইমেইল ঠিকানা দিন',
  Password: 'পাসওয়ার্ড',
  'Enter password': 'পাসওয়ার্ড দিন',
  'Launch POS Terminal': 'POS টার্মিনাল চালু করুন',
  'Signing you in...': 'সাইন ইন হচ্ছে...',
  'Sign in with OTP': 'OTP দিয়ে সাইন ইন করুন',
  '— a 6-digit code was sent to this email. The code is valid for 15 minutes.':
    '— এই ইমেইলে একটা ৬ ডিজিটের কোড পাঠানো হয়েছে। কোডটা ১৫ মিনিট পর্যন্ত চলবে।',
  'A 6-digit code will be sent to your email. Sign in with the code — no password needed.':
    'আপনার ইমেইলে একটা ৬ ডিজিটের কোড পাঠানো হবে। কোড দিয়ে সাইন ইন করুন — পাসওয়ার্ড লাগবে না।',
  'Send OTP': 'OTP পাঠান',
  'Sending...': 'পাঠানো হচ্ছে...',
  'Sending…': 'পাঠানো হচ্ছে…',
  'Back to password sign-in': 'পাসওয়ার্ড দিয়ে সাইন ইনে ফিরুন',
  'Login code': 'লগইন কোড',
  'Verify and sign in': 'ভেরিফাই করে সাইন ইন করুন',
  'Verifying...': 'ভেরিফাই হচ্ছে...',
  'Resend code': 'আবার কোড পাঠান',
  'Use a different email': 'অন্য ইমেইল ব্যবহার করুন',
  'Authentication code': 'অথেনটিকেশন কোড',
  'Recovery code': 'রিকভারি কোড',
  'Use a recovery code instead': 'রিকভারি কোড ব্যবহার করুন',
  'Use authenticator code instead': 'অথেনটিকেটর কোড ব্যবহার করুন',
  'Back to sign-in': 'সাইন ইনে ফিরুন',
  'Two-factor authentication is on for this account. Enter the 6-digit code from your authenticator app to continue.':
    'এই অ্যাকাউন্টে টু-ফ্যাক্টর অথেনটিকেশন চালু আছে। অথেনটিকেটর অ্যাপের ৬ ডিজিটের কোডটা দিয়ে এগিয়ে যান।',
  'or continue with': 'অথবা এভাবে এগিয়ে যান',
  'Continue with social account': 'সোশ্যাল অ্যাকাউন্ট দিয়ে এগিয়ে যান',
  'Redirecting — please wait': 'রিডাইরেক্ট হচ্ছে — একটু অপেক্ষা করুন',
  'Social sign-in was cancelled. Please try again or sign in with email.':
    'সোশ্যাল সাইন ইন বাতিল হয়েছে। আবার চেষ্টা করুন, অথবা ইমেইল দিয়ে সাইন ইন করুন।',
  'Social sign-in failed. Please try again or sign in with email.':
    'সোশ্যাল সাইন ইন হয়নি। আবার চেষ্টা করুন, অথবা ইমেইল দিয়ে সাইন ইন করুন।',
  'That Google account uses a different email than your EcoMate account. Sign in with the Google account for your EcoMate email, or use your password.':
    'ওই Google অ্যাকাউন্টের ইমেইল আপনার EcoMate অ্যাকাউন্টের ইমেইলের সঙ্গে মেলে না। EcoMate ইমেইলের Google অ্যাকাউন্ট দিয়ে সাইন ইন করুন, অথবা পাসওয়ার্ড ব্যবহার করুন।',
  'Access denied. This account does not have POS permission.':
    'অ্যাক্সেস দেওয়া হয়নি। এই অ্যাকাউন্টের POS অনুমতি নেই।',
  'Could not load your account. Please try again.':
    'আপনার অ্যাকাউন্ট লোড করা যায়নি। আবার চেষ্টা করুন।',
  'Could not load your account. Check the connection and try again — you are still signed in.':
    'আপনার অ্যাকাউন্ট লোড করা যায়নি। কানেকশন দেখে আবার চেষ্টা করুন — আপনি এখনো সাইন ইন করা আছেন।',
  'Checking POS access…': 'POS অ্যাক্সেস চেক হচ্ছে…',
  'Invalid code. Please try again.': 'কোডটা ঠিক না। আবার চেষ্টা করুন।',
  'Invalid recovery code. Please try again.': 'রিকভারি কোডটা ঠিক না। আবার চেষ্টা করুন।',
  'Could not send the code. Please try again.': 'কোড পাঠানো যায়নি। আবার চেষ্টা করুন।',
  'Could not resend the code. Please try again.': 'আবার কোড পাঠানো যায়নি। আবার চেষ্টা করুন।',
  'Login failed': 'লগইন হয়নি',
  'Invalid email or password': 'ইমেইল বা পাসওয়ার্ড ঠিক না',
  Retry: 'আবার চেষ্টা করুন',
  'Could not load payment methods. Check the connection and retry.':
    'পেমেন্ট মেথড লোড করা যায়নি। কানেকশন দেখে আবার চেষ্টা করুন।',
  'Load more products': 'আরও প্রোডাক্ট দেখুন',
  'Loading...': 'লোড হচ্ছে...',
  'Could not load categories.': 'ক্যাটাগরি লোড করা যায়নি।',
  'Could not load session orders. Check the connection and retry.':
    'সেশনের অর্ডার লোড করা যায়নি। কানেকশন দেখে আবার চেষ্টা করুন।',
  // Session select / open / close
  'Select Showroom': 'শোরুম সিলেক্ট করুন',
  'Choose a physical terminal to open your session':
    'সেশন খুলতে একটা টার্মিনাল সিলেক্ট করুন',
  'Loading showrooms...': 'শোরুম লোড হচ্ছে...',
  'Search by showroom name or location...': 'শোরুমের নাম বা জায়গা দিয়ে খুঁজুন...',
  'No Showrooms Found': 'কোনো শোরুম পাওয়া যায়নি',
  'No showroom matches your search': 'আপনার সার্চে কোনো শোরুম মেলেনি',
  'No showroom yet': 'এখনো কোনো শোরুম নেই',
  'Could not load showrooms. Check the connection and try again.':
    'শোরুম লোড করা যায়নি। কানেকশন দেখে আবার চেষ্টা করুন।',
  'Log out': 'লগ আউট',
  'Open Session': 'সেশন খুলুন',
  'Opening Cash Drawer Balance (৳)': 'শুরুর ক্যাশ ড্রয়ার ব্যালান্স (৳)',
  'Count the drawer, then type the amount': 'ড্রয়ার গুনে টাকার পরিমাণটা লিখুন',
  'Quick Selection': 'দ্রুত সিলেক্ট করুন',
  'Start Business Session': 'বিজনেস সেশন শুরু করুন',
  'Opening drawer...': 'ড্রয়ার খোলা হচ্ছে...',
  'Failed to open session': 'সেশন খোলা যায়নি',
  'Enter the opening drawer balance (0 if the drawer is empty).':
    'শুরুর ড্রয়ার ব্যালান্সটা দিন (ড্রয়ার খালি থাকলে ০)।',
  'Close Session': 'সেশন বন্ধ করুন',
  'Closing this session will finalize the active drawer, summarize all payments, and lock cash registers. Verify actual cash before closing.':
    'সেশন বন্ধ করলে চলতি ড্রয়ার ফাইনাল হয়ে যাবে, সব পেমেন্টের হিসাব মিলবে আর ক্যাশ রেজিস্টার লক হয়ে যাবে। বন্ধ করার আগে আসল ক্যাশটা মিলিয়ে নিন।',
  'Closing Drawer Cash Balance (৳)': 'বন্ধের সময় ড্রয়ারের ক্যাশ ব্যালান্স (৳)',
  'Enter cash in drawer': 'ড্রয়ারে কত ক্যাশ আছে লিখুন',
  'Closing Notes (optional)': 'বন্ধের নোট (ঐচ্ছিক)',
  'Any notes about adjustments, sales count discrepancies...':
    'অ্যাডজাস্টমেন্ট বা বিক্রির হিসাবের গরমিল নিয়ে কোনো নোট থাকলে লিখুন...',
  'Lock & Close Session': 'লক করে সেশন বন্ধ করুন',
  'Closing session...': 'সেশন বন্ধ হচ্ছে...',
  'Session closed successfully': 'সেশন বন্ধ হয়েছে',
  'Failed to close session': 'সেশন বন্ধ করা যায়নি',
  'Enter the closing drawer balance (0 if the drawer is empty).':
    'বন্ধের ড্রয়ার ব্যালান্সটা দিন (ড্রয়ার খালি থাকলে ০)।',
  'Back to terminal': 'টার্মিনালে ফিরুন',
  // Terminal chrome
  'Toggle Categories': 'ক্যাটাগরি খুলুন/বন্ধ করুন',
  'Online Terminal': 'অনলাইন টার্মিনাল',
  'Offline — sales unavailable': 'অফলাইন — বিক্রি করা যাবে না',
  'Session Dashboard': 'সেশন ড্যাশবোর্ড',
  'Sales Analytics': 'সেলস অ্যানালিটিক্স',
  'Cashier Profile': 'ক্যাশিয়ার প্রোফাইল',
  Cashier: 'ক্যাশিয়ার',
  Categories: 'ক্যাটাগরি',
  'All Categories': 'সব ক্যাটাগরি',
  'Search products by name, SKU or scan barcode...':
    'নাম বা SKU দিয়ে প্রোডাক্ট খুঁজুন, অথবা বারকোড স্ক্যান করুন...',
  'F2 focuses search for scan': 'স্ক্যানের জন্য F2 চাপলে সার্চে যাবে',
  'No products found': 'কোনো প্রোডাক্ট পাওয়া যায়নি',
  'Try adjusting your search criteria, scanning a different barcode, or selecting another category.':
    'সার্চটা বদলে দেখুন, অন্য বারকোড স্ক্যান করুন, অথবা অন্য ক্যাটাগরি সিলেক্ট করুন।',
  'Unable to load products': 'প্রোডাক্ট লোড করা যায়নি',
  'Failed to load products': 'প্রোডাক্ট লোড হয়নি',
  'You appear to be offline or the server is unreachable. Previously cached products will still be available.':
    'মনে হচ্ছে আপনি অফলাইন, অথবা সার্ভারে পৌঁছানো যাচ্ছে না। আগে ক্যাশ করা প্রোডাক্টগুলো পাওয়া যাবে।',
  'Search barcode lookup failed': 'বারকোড খোঁজা যায়নি',
  'Select Variant': 'ভ্যারিয়েন্ট সিলেক্ট করুন',
  Variable: 'ভ্যারিয়েবল',
  'In stock': 'স্টকে আছে',
  'Low stock': 'স্টক কম',
  'Not in stock': 'স্টকে নেই',
  'Image unavailable': 'ছবি নেই',
  Refresh: 'রিফ্রেশ',
  'Open cart': 'কার্ট খুলুন',
  // Cart
  'Your cart is empty': 'আপনার কার্ট খালি',
  'Select category or search products above to add items.':
    'আইটেম যোগ করতে ক্যাটাগরি সিলেক্ট করুন, অথবা উপরে প্রোডাক্ট খুঁজুন।',
  'Remove from cart': 'কার্ট থেকে বাদ দিন',
  Customer: 'কাস্টমার',
  'Add Customer Details': 'কাস্টমারের তথ্য যোগ করুন',
  'Assign Customer': 'কাস্টমার অ্যাসাইন করুন',
  'Guest Customer': 'গেস্ট কাস্টমার',
  'Anonymous Customer': 'নাম ছাড়া কাস্টমার',
  'Customer Name (optional)': 'কাস্টমারের নাম (ঐচ্ছিক)',
  'Phone No': 'ফোন নম্বর',
  'Enter a valid BD phone number': 'ঠিকমতো একটা BD ফোন নম্বর দিন',
  'Could not assign customer — check connection and try again':
    'কাস্টমার অ্যাসাইন করা যায়নি — কানেকশন দেখে আবার চেষ্টা করুন',
  Add: 'যোগ করুন',
  Note: 'নোট',
  '+ Add Order Note': '+ অর্ডার নোট যোগ করুন',
  'Remove note': 'নোট বাদ দিন',
  'Write internal order instructions or delivery notes...':
    'অর্ডারের ভেতরের নির্দেশনা বা ডেলিভারি নোট লিখুন...',
  Discount: 'ডিসকাউন্ট',
  'Add discount': 'ডিসকাউন্ট যোগ করুন',
  Subtotal: 'সাবটোটাল',
  Total: 'টোটাল',
  Items: 'আইটেম',
  Qty: 'পরিমাণ',
  'Checking stock...': 'স্টক চেক হচ্ছে...',
  'Checking stock…': 'স্টক চেক হচ্ছে…',
  'Stock check unavailable — please try again.':
    'স্টক চেক করা যাচ্ছে না — আবার চেষ্টা করুন।',
  'Stock check unavailable. Proceeding to payment.':
    'স্টক চেক করা যাচ্ছে না। পেমেন্টে এগিয়ে যাওয়া হচ্ছে।',
  'Counter Sale': 'কাউন্টার সেল',
  Takeaway: 'টেকঅ্যাওয়ে',
  'Home Delivery': 'হোম ডেলিভারি',
  Courier: 'কুরিয়ার',
  'Walk-in (legacy)': 'ওয়াক-ইন (আগের)',
  Call: 'কল',
  Website: 'ওয়েবসাইট',
  Offline: 'অফলাইন',
  Other: 'অন্য',
  // Discount modal
  'Order Discount': 'অর্ডার ডিসকাউন্ট',
  '৳ Flat Cash': '৳ ফ্ল্যাট ক্যাশ',
  '% Percentage': '% পার্সেন্টেজ',
  'Quick Presets': 'দ্রুত প্রিসেট',
  Cancel: 'বাতিল',
  'Apply Discount': 'ডিসকাউন্ট দিন',
  'Add an item before applying a discount.':
    'ডিসকাউন্ট দেওয়ার আগে কার্টে পণ্য যোগ করুন।',
  'A full discount needs an admin or the Apply Discounts permission.':
    'পুরো ডিসকাউন্ট দিতে অ্যাডমিন, অথবা Apply Discounts অনুমতি লাগবে।',
  // Payment modal
  'Checkout Settlement': 'চেকআউট সেটেলমেন্ট',
  'Payable Total': 'দিতে হবে মোট',
  'Quick Cash Presets': 'দ্রুত ক্যাশ প্রিসেট',
  'Payment Breakdown': 'পেমেন্টের হিসাব',
  'Loading payment methods...': 'পেমেন্ট মেথড লোড হচ্ছে...',
  'Add split payment': 'ভাগে পেমেন্ট যোগ করুন',
  'Settlement matches total': 'পেমেন্ট মোটের সঙ্গে মিলেছে',
  'Complete Checkout': 'চেকআউট শেষ করুন',
  'Settling...': 'সেটেল হচ্ছে...',
  'Payment failed': 'পেমেন্ট হয়নি',
  Payment: 'পেমেন্ট',
  'Payment Methods': 'পেমেন্ট মেথড',
  // Stock / alternatives
  'Items Not Available': 'আইটেম পাওয়া যাচ্ছে না',
  'Checking availability...': 'পাওয়া যাবে কি না চেক হচ্ছে...',
  'Continue with available items': 'যে আইটেমগুলো আছে সেগুলো দিয়ে এগিয়ে যান',
  'Items without another location must be removed to continue.':
    'যে আইটেম অন্য জায়গায় নেই, এগিয়ে যেতে সেগুলো বাদ দিতে হবে।',
  'Not available in any other location — remove this item':
    'অন্য কোনো জায়গায় নেই — এই আইটেমটা বাদ দিন',
  'Not available in any other location': 'অন্য কোনো জায়গায় নেই',
  'Available at': 'পাওয়া যাবে',
  'Current location': 'এই জায়গায়',
  'Current showroom': 'এই শোরুম',
  'current showroom': 'এই শোরুম',
  'Where is it available?': 'কোথায় পাওয়া যাবে?',
  'See where →': 'কোথায় দেখুন →',
  'Request from': 'রিকোয়েস্ট করুন',
  'Request transfer': 'ট্রান্সফার রিকোয়েস্ট করুন',
  Requested: 'রিকোয়েস্ট করা হয়েছে',
  Arrived: 'এসে গেছে',
  Failed: 'হয়নি',
  'Could not send transfer request': 'ট্রান্সফার রিকোয়েস্ট পাঠানো যায়নি',
  'This location has the product under a different variant':
    'এই জায়গায় প্রোডাক্টটা অন্য ভ্যারিয়েন্টে আছে',
  'This location has the product under a different variant. Request it, then confirm the variant before transferring.':
    'এই জায়গায় প্রোডাক্টটা অন্য ভ্যারিয়েন্টে আছে। রিকোয়েস্ট করুন, তারপর ট্রান্সফারের আগে ভ্যারিয়েন্টটা নিশ্চিত করুন।',
  'Transfer not approved yet — stock has not arrived.':
    'ট্রান্সফার এখনো অ্যাপ্রুভ হয়নি — স্টক এসে পৌঁছায়নি।',
  'A transfer request does not move stock. It is queued for approval in':
    'ট্রান্সফার রিকোয়েস্টে স্টক সরে না। অ্যাপ্রুভালের জন্য এটা লাইনে থাকে',
  'where an admin approves it and the stock moves.':
    'যেখানে অ্যাডমিন অ্যাপ্রুভ করলে স্টক সরে।',
  'Inventory → Transfers': 'ইনভেন্টরি → ট্রান্সফার',
  'other variant': 'অন্য ভ্যারিয়েন্ট',
  // Dashboard / analytics
  'My Sales': 'আমার বিক্রি',
  'Overall Sales': 'মোট বিক্রি',
  Revenue: 'রেভিনিউ',
  Orders: 'অর্ডার',
  Transactions: 'ট্রানজাকশন',
  'Recent Orders': 'সাম্প্রতিক অর্ডার',
  'No orders yet': 'এখনো কোনো অর্ডার নেই',
  'Your completed orders will appear here': 'আপনার শেষ করা অর্ডারগুলো এখানে দেখাবে',
  'Active Session': 'চলতি সেশন',
  'all staff in this showroom': 'এই শোরুমের সব স্টাফ',
  Staff: 'স্টাফ',
  Status: 'স্ট্যাটাস',
  'Order No': 'অর্ডার নম্বর',
  'Date / Time': 'তারিখ / সময়',
  'Export Excel': 'Excel এক্সপোর্ট করুন',
  'Excel exported.': 'Excel এক্সপোর্ট হয়েছে।',
  'Export failed. Try again or narrow the date range.':
    'এক্সপোর্ট হয়নি। আবার চেষ্টা করুন, অথবা তারিখের রেঞ্জটা কমান।',
  'Failed to load sales overview.': 'বিক্রির ওভারভিউ লোড হয়নি।',
  'Failed to load transactions.': 'ট্রানজাকশন লোড হয়নি।',
  'Could not load sales overview. Check your connection and retry.':
    'বিক্রির ওভারভিউ লোড করা যায়নি। কানেকশন দেখে আবার চেষ্টা করুন।',
  'Could not load transactions. Check your connection and retry.':
    'ট্রানজাকশন লোড করা যায়নি। কানেকশন দেখে আবার চেষ্টা করুন।',
  'Last 7 Days': 'শেষ ৭ দিন',
  'Last 30 Days': 'শেষ ৩০ দিন',
  'This Month': 'এই মাস',
  'Previous Month': 'আগের মাস',
  From: 'থেকে',
  'Highest total': 'সবচেয়ে বেশি টোটাল',
  'Lowest total': 'সবচেয়ে কম টোটাল',
  'Newest first': 'নতুন আগে',
  'Oldest first': 'পুরোনো আগে',
  // Receipt modal chrome (paper itself is data-no-translate)
  'Print Thermal Receipt': 'থার্মাল রিসিট প্রিন্ট করুন',
  'Print thermal invoice': 'থার্মাল ইনভয়েস প্রিন্ট করুন',
  '80mm roll paper · choose your thermal printer in the print dialog':
    '80mm রোল পেপার · প্রিন্ট ডায়ালগে আপনার থার্মাল প্রিন্টারটা সিলেক্ট করুন',
  'Could not load order for printing.': 'প্রিন্টের জন্য অর্ডার লোড করা যায়নি।',
  Close: 'বন্ধ করুন',
  // Misc
  'Something went wrong': 'কিছু একটা ভুল হয়েছে',
  'Reload POS': 'POS আবার লোড করুন',
  Loading: 'লোড হচ্ছে',
  'No items': 'কোনো আইটেম নেই',
  'Unknown item': 'অজানা আইটেম',
  'Session expired — please log in again.': 'সেশনের মেয়াদ শেষ — আবার লগইন করুন।',
  'Request failed': 'রিকোয়েস্ট হয়নি',
  'Previous session still open': 'আগের সেশন এখনো খোলা আছে',
  'Resume this session': 'এই সেশনটাই আবার শুরু করুন',
  'or close it': 'অথবা এটা বন্ধ করুন',
  'Close old session & start new': 'পুরোনো সেশন বন্ধ করে নতুন শুরু করুন',
  'Return': 'রিটার্ন',
  'Create return': 'রিটার্ন তৈরি করুন',
  'Return / refund': 'রিটার্ন / রিফান্ড',
  'Reason (optional)': 'কারণ (ঐচ্ছিক)',
  'Return created': 'রিটার্ন তৈরি হয়েছে',
  'Search customer': 'কাস্টমার খুঁজুন',
  'Discount kept': 'ডিসকাউন্ট রাখা আছে',
  'This account does not have permission to view POS analytics.':
    'এই অ্যাকাউন্টের POS অ্যানালিটিক্স দেখার অনুমতি নেই।',
  'This account does not have permission to load POS products.':
    'এই অ্যাকাউন্টের POS প্রোডাক্ট লোড করার অনুমতি নেই।',
  'The server returned an error loading products. This is not a connection problem — retry, and report it if it persists.':
    'প্রোডাক্ট লোড করতে সার্ভারে এরর হয়েছে। এটা কানেকশনের সমস্যা না — আবার চেষ্টা করুন, বারবার হলে জানান।',
  'You are offline and no products are cached yet.':
    'আপনি অফলাইন, আর এখনো কোনো প্রোডাক্ট ক্যাশ করা নেই।',
}

const WORDS: Record<string, string> = {
  remaining: 'বাকি', capped: 'সীমা', backend: 'ব্যাকএন্ড', limit: 'লিমিট',
  order: 'অর্ডার', orders: 'অর্ডার', payment: 'পেমেন্ট', payments: 'পেমেন্ট',
  discount: 'ডিসকাউন্ট', total: 'টোটাল', subtotal: 'সাবটোটাল',
  customer: 'কাস্টমার', customers: 'কাস্টমার', product: 'প্রোডাক্ট',
  products: 'প্রোডাক্ট', stock: 'স্টক', session: 'সেশন', showroom: 'শোরুম',
  cashier: 'ক্যাশিয়ার', sales: 'বিক্রি', sale: 'বিক্রি', checkout: 'চেকআউট',
  receipt: 'রিসিট', print: 'প্রিন্ট', search: 'খুঁজুন', cancel: 'বাতিল',
  close: 'বন্ধ করুন', open: 'খুলুন', failed: 'হয়নি', loading: 'লোড হচ্ছে',
  available: 'পাওয়া যাবে', quantity: 'পরিমাণ', price: 'দাম',
  today: 'আজ', yesterday: 'গতকাল', custom: 'কাস্টম', range: 'রেঞ্জ',
}

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'CODE', 'PRE', 'TEXTAREA', 'INPUT', 'SELECT'])
const originals = new WeakMap<Text, string>()
const attrOriginals = new WeakMap<Element, Map<string, string>>()
const ATTRS = ['placeholder', 'title', 'aria-label']

export function translatePosText(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || !/[A-Za-z]/.test(trimmed)) return raw
  if (/^\S+@\S+\.\S+$/.test(trimmed)) return raw
  if (/^(https?:\/\/|www\.)/i.test(trimmed)) return raw
  if (/^[+\d][\d\s-]{6,}$/.test(trimmed)) return raw
  const exact = PHRASES[trimmed]
  if (exact) return raw.replace(trimmed, exact)
  const tokens = trimmed.split(/(\s+)/)
  const words = tokens.filter((t) => /[A-Za-z]/.test(t))
  if (!words.length) return raw
  let known = 0
  const out = tokens.map((t) => {
    const m = t.match(/^([^A-Za-z]*)([A-Za-z][A-Za-z'-]*)([^A-Za-z]*)$/)
    if (!m) return t
    const hit = WORDS[m[2].toLowerCase()]
    if (!hit) return t
    known++
    return m[1] + hit + m[3]
  })
  if (known === 0 || known / words.length < 0.5) return raw
  return raw.replace(trimmed, out.join(''))
}

function translateNode(root: Node) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const texts: Text[] = []
  let n: Node | null
  while ((n = walker.nextNode())) texts.push(n as Text)
  for (const t of texts) {
    const parent = t.parentElement
    if (!parent || SKIP_TAGS.has(parent.tagName)) continue
    if (parent.closest('[data-no-translate], [contenteditable="true"]')) continue
    if (!originals.has(t)) originals.set(t, t.data)
    const next = translatePosText(originals.get(t)!)
    if (t.data !== next) t.data = next
  }
  if (root instanceof Element) translateAttrs(root)
  if (root instanceof Element || root instanceof Document) {
    root.querySelectorAll?.('[placeholder], [title], [aria-label]').forEach(translateAttrs)
  }
}

function translateAttrs(el: Element) {
  if (el.closest('[data-no-translate]')) return
  for (const attr of ATTRS) {
    const val = el.getAttribute(attr)
    if (!val) continue
    let map = attrOriginals.get(el)
    if (!map) attrOriginals.set(el, (map = new Map()))
    if (!map.has(attr)) map.set(attr, val)
    const next = translatePosText(map.get(attr)!)
    if (val !== next) el.setAttribute(attr, next)
  }
}

function restoreNode(root: Node) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let n: Node | null
  while ((n = walker.nextNode())) {
    const t = n as Text
    const orig = originals.get(t)
    if (orig !== undefined && t.data !== orig) t.data = orig
  }
  const els: Element[] = []
  if (root instanceof Element) els.push(root)
  if (root instanceof Element || root instanceof Document) {
    root.querySelectorAll?.('[placeholder], [title], [aria-label]').forEach((e) => els.push(e))
  }
  for (const el of els) {
    const map = attrOriginals.get(el)
    if (!map) continue
    for (const [attr, orig] of map) {
      if (el.getAttribute(attr) !== orig) el.setAttribute(attr, orig)
    }
  }
}

const LanguageContext = createContext<{
  language: PosLanguage
  setLanguage: (l: PosLanguage) => void
}>({ language: 'en', setLanguage: () => {} })

export function usePosLanguage() {
  return useContext(LanguageContext)
}

function initialLanguage(): PosLanguage {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'bn' ? 'bn' : 'en'
  } catch {
    return 'en'
  }
}

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, setLanguageState] = useState<PosLanguage>(initialLanguage)

  const setLanguage = (l: PosLanguage) => {
    setLanguageState(l)
    try {
      localStorage.setItem(STORAGE_KEY, l)
    } catch {
      /* private mode — session-only language */
    }
  }

  useLayoutEffect(() => {
    document.documentElement.lang = language === 'bn' ? 'bn' : 'en'
    if (language !== 'bn') {
      restoreNode(document.body)
      return
    }
    translateNode(document.body)
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'characterData') {
          const t = m.target as Text
          if (originals.get(t) !== undefined && t.data !== translatePosText(originals.get(t)!)) {
            originals.set(t, t.data)
          }
          translateNode(t.parentNode ?? document.body)
        } else {
          m.addedNodes.forEach((node) => translateNode(node))
          if (m.type === 'attributes' && m.target instanceof Element) {
            const map = attrOriginals.get(m.target)
            if (map && m.attributeName) map.delete(m.attributeName)
            translateAttrs(m.target)
          }
        }
      }
    })
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ATTRS,
    })
    return () => observer.disconnect()
  }, [language])

  return (
    <LanguageContext.Provider value={{ language, setLanguage }}>
      {children}
    </LanguageContext.Provider>
  )
}

/** Always-reachable EN/বাংলা toggle, bottom-left, above every screen. */
export function LanguageSwitch() {
  const { language, setLanguage } = usePosLanguage()
  return (
    <div
      data-no-translate
      className="fixed bottom-3 left-3 z-[60] flex overflow-hidden rounded border border-slate-300 bg-white/95 text-xs font-bold shadow-lg backdrop-blur"
      role="group"
      aria-label="Language / ভাষা"
    >
      <button
        type="button"
        onClick={() => setLanguage('en')}
        aria-pressed={language === 'en'}
        className={`px-3 py-2 cursor-pointer ${language === 'en' ? 'bg-emerald-500 text-slate-950' : 'text-slate-600 hover:bg-slate-100'}`}
      >
        English
      </button>
      <button
        type="button"
        onClick={() => setLanguage('bn')}
        aria-pressed={language === 'bn'}
        className={`px-3 py-2 cursor-pointer ${language === 'bn' ? 'bg-emerald-500 text-slate-950' : 'text-slate-600 hover:bg-slate-100'}`}
      >
        বাংলা
      </button>
    </div>
  )
}
