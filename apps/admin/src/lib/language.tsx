import {
  createContext,
  useContext,
  useLayoutEffect,
  useState,
  type ReactNode,
} from 'react'

export type AdminLanguage = 'en' | 'bn'
const STORAGE_KEY = 'ecomate-admin-language'

/**
 * Tenant-admin Bangla layer.
 *
 * Boss's language rule: everyday spoken Bangla, never bookish/literary
 * words. English words people in Bangladesh already use every day
 * (অর্ডার, ড্যাশবোর্ড, পেমেন্ট, কুরিয়ার, স্টক…) stay — written in Bangla
 * script, not force-translated. Only plain everyday Bangla is used for
 * the rest (নাম, ঠিকানা, তারিখ, খুঁজুন, মুছে ফেলুন…).
 *
 * The admin has no i18n framework and thousands of hardcoded labels, so
 * translation runs as a DOM layer over the whole panel (sidebar, pages,
 * dialogs, toasts, Help): known phrases first, then known words inside
 * compound labels. User data is protected — inputs, textareas, code,
 * emails, URLs, phone numbers and anything marked data-no-translate are
 * never touched, and unknown words (names, SKUs, product titles) are
 * left exactly as they are.
 */
const PHRASES: Record<string, string> = {
  // Account menu / profile
  'Account menu': 'অ্যাকাউন্ট মেনু',
  'My Profile': 'আমার প্রোফাইল',
  'My Employee Profile': 'আমার এমপ্লয়ি প্রোফাইল',
  Profile: 'প্রোফাইল',
  'Profile Settings': 'প্রোফাইল সেটিংস',
  'Account & Security': 'অ্যাকাউন্ট ও সিকিউরিটি',
  Preferences: 'পছন্দ',
  'Install app': 'অ্যাপ ইনস্টল করুন',
  'Purge cache': 'ক্যাশ পরিষ্কার করুন',
  Theme: 'থিম',
  System: 'সিস্টেম',
  Dark: 'ডার্ক',
  Light: 'লাইট',
  Language: 'ভাষা',
  English: 'English',
  Bangla: 'বাংলা',
  'Sign out': 'সাইন আউট',
  'Sign in': 'সাইন ইন',
  'View Profile': 'প্রোফাইল দেখুন',
  'Confirm your password': 'পাসওয়ার্ডটা আবার দিন',
  Password: 'পাসওয়ার্ড',
  'Recovery codes': 'রিকভারি কোড',
  // Sidebar / navigation
  Dashboard: 'ড্যাশবোর্ড',
  Overview: 'ওভারভিউ',
  'Business Overview': 'বিজনেস ওভারভিউ',
  Orders: 'অর্ডার',
  'All Orders': 'সব অর্ডার',
  'Sales & Orders': 'সেলস ও অর্ডার',
  'Incomplete Leads': 'ইনকমপ্লিট লিড',
  Products: 'প্রোডাক্ট',
  'All Products': 'সব প্রোডাক্ট',
  Categories: 'ক্যাটাগরি',
  Brands: 'ব্র্যান্ড',
  Attributes: 'অ্যাট্রিবিউট',
  Combos: 'কম্বো',
  'Media Gallery': 'মিডিয়া গ্যালারি',
  Customers: 'কাস্টমার',
  Inventory: 'ইনভেন্টরি',
  Stock: 'স্টক',
  Warehouses: 'ওয়্যারহাউস',
  'Warehouse Hierarchy': 'ওয়্যারহাউস হায়ারার্কি',
  'Bin Locations': 'বিন লোকেশন',
  Adjustments: 'অ্যাডজাস্টমেন্ট',
  'Purchase Orders': 'পারচেজ অর্ডার',
  Suppliers: 'সাপ্লায়ার',
  Valuation: 'ভ্যালুয়েশন',
  Dispatch: 'ডিসপ্যাচ',
  'Dispatch List': 'ডিসপ্যাচ লিস্ট',
  Scanner: 'স্ক্যানার',
  'Point of Sale': 'পয়েন্ট অব সেল',
  'POS Terminal': 'POS টার্মিনাল',
  'Store Locations': 'স্টোর লোকেশন',
  'Store Availability': 'স্টোর অ্যাভেইলেবিলিটি',
  Payments: 'পেমেন্ট',
  Refunds: 'রিফান্ড',
  'Courier Settlement': 'কুরিয়ার সেটেলমেন্ট',
  Expenses: 'খরচ',
  'All Expenses': 'সব খরচ',
  Accounting: 'অ্যাকাউন্টিং',
  'Chart of Accounts': 'চার্ট অব অ্যাকাউন্টস',
  'Journal Entries': 'জার্নাল এন্ট্রি',
  Reports: 'রিপোর্ট',
  Analytics: 'অ্যানালিটিক্স',
  Marketing: 'মার্কেটিং',
  'Marketing Attribution': 'মার্কেটিং অ্যাট্রিবিউশন',
  Campaigns: 'ক্যাম্পেইন',
  'Ad Accounts': 'অ্যাড অ্যাকাউন্ট',
  Attribution: 'অ্যাট্রিবিউশন',
  'Coupons & Discounts': 'কুপন ও ডিসকাউন্ট',
  Referrals: 'রেফারেল',
  Reviews: 'রিভিউ',
  'Landing Pages': 'ল্যান্ডিং পেজ',
  Inbox: 'ইনবক্স',
  Messaging: 'মেসেজিং',
  Connections: 'কানেকশন',
  'Sales Channels': 'সেলস চ্যানেল',
  Website: 'ওয়েবসাইট',
  Pages: 'পেজ',
  'Product Catalogs': 'প্রোডাক্ট ক্যাটালগ',
  Employees: 'এমপ্লয়ি',
  'All Employees': 'সব এমপ্লয়ি',
  'Create Employee': 'এমপ্লয়ি তৈরি করুন',
  Departments: 'ডিপার্টমেন্ট',
  Designations: 'ডেজিগনেশন',
  Attendance: 'অ্যাটেনড্যান্স',
  Shifts: 'শিফট',
  Leave: 'ছুটি',
  Payroll: 'পে-রোল',
  Commissions: 'কমিশন',
  Tasks: 'টাস্ক',
  'User Management': 'ইউজার ম্যানেজমেন্ট',
  'All Users': 'সব ইউজার',
  'User Creation': 'ইউজার তৈরি',
  'Access Presets': 'অ্যাক্সেস প্রিসেট',
  Settings: 'সেটিংস',
  Notifications: 'নোটিফিকেশন',
  Help: 'হেল্প',
  'Help Center': 'হেল্প সেন্টার',
  'Support Enquiries': 'সাপোর্ট জিজ্ঞাসা',
  Careers: 'ক্যারিয়ার',
  'Job Postings': 'জব পোস্টিং',
  Applications: 'অ্যাপ্লিকেশন',
  Reservations: 'রিজার্ভেশন',
  Returns: 'রিটার্ন',
  Exchanges: 'এক্সচেঞ্জ',
  Blocked: 'ব্লক করা',
  'Blocking Settings': 'ব্লকিং সেটিংস',
  'Duplication Review': 'ডুপ্লিকেশন রিভিউ',
  'Movement History': 'মুভমেন্ট হিস্ট্রি',
  'Security Dashboard': 'সিকিউরিটি ড্যাশবোর্ড',
  'Size Charts': 'সাইজ চার্ট',
  Tags: 'ট্যাগ',
  Transfers: 'ট্রান্সফার',
  Funding: 'ফান্ডিং',
  'Activity Logs': 'অ্যাক্টিভিটি লগ',
  'Analytics & Performance': 'অ্যানালিটিক্স ও পারফরম্যান্স',
  'Auth & Integrations': 'অথ ও ইন্টিগ্রেশন',
  'Auto Replies': 'অটো রিপ্লাই',
  'Saved Replies': 'সেভ করা রিপ্লাই',
  Backup: 'ব্যাকআপ',
  'Branding & Identity': 'ব্র্যান্ডিং ও পরিচিতি',
  Channels: 'চ্যানেল',
  'Custom Domains': 'কাস্টম ডোমেইন',
  'Homepage Sections': 'হোমপেজ সেকশন',
  Menu: 'মেনু',
  'Order Statuses': 'অর্ডার স্ট্যাটাস',
  'Payment Gateways': 'পেমেন্ট গেটওয়ে',
  Performance: 'পারফরম্যান্স',
  'Price Label': 'দামের লেবেল',
  Reconciliation: 'রিকনসিলিয়েশন',
  'SMS Notifications': 'SMS নোটিফিকেশন',
  'SMTP / Email': 'SMTP / ইমেইল',
  Secondary: 'সেকেন্ডারি',
  Storage: 'স্টোরেজ',
  'Store Availability Rules': 'স্টোর অ্যাভেইলেবিলিটির নিয়ম',
  Storefront: 'স্টোরফ্রন্ট',
  'System Settings': 'সিস্টেম সেটিংস',
  'Tracking & Analytics': 'ট্র্যাকিং ও অ্যানালিটিক্স',
  // Common actions
  Cancel: 'ক্যানসেল',
  Save: 'সেভ করুন',
  Delete: 'মুছে ফেলুন',
  Edit: 'এডিট করুন',
  Close: 'বন্ধ করুন',
  Retry: 'আবার চেষ্টা করুন',
  Next: 'পরের',
  Previous: 'আগের',
  Prev: 'আগের',
  Back: 'পেছনে',
  Continue: 'চালিয়ে যান',
  Confirm: 'কনফার্ম করুন',
  Done: 'হয়ে গেছে',
  Add: 'যোগ করুন',
  Remove: 'সরিয়ে ফেলুন',
  Create: 'তৈরি করুন',
  Update: 'আপডেট করুন',
  View: 'দেখুন',
  Open: 'খুলুন',
  Search: 'খুঁজুন',
  Filter: 'ফিল্টার',
  Clear: 'পরিষ্কার করুন',
  Reset: 'রিসেট',
  Refresh: 'রিফ্রেশ',
  Import: 'ইমপোর্ট',
  Export: 'এক্সপোর্ট',
  'Export CSV': 'CSV এক্সপোর্ট',
  Select: 'সিলেক্ট করুন',
  'Select all': 'সব সিলেক্ট করুন',
  Approve: 'অ্যাপ্রুভ করুন',
  Reject: 'রিজেক্ট করুন',
  Change: 'বদলান',
  Adjust: 'অ্যাডজাস্ট করুন',
  Unblock: 'আনব্লক করুন',
  Assign: 'অ্যাসাইন করুন',
  Unassign: 'আনঅ্যাসাইন করুন',
  'Sync now': 'এখন সিঙ্ক করুন',
  'Test connection': 'কানেকশন টেস্ট করুন',
  'Record payment': 'পেমেন্ট রেকর্ড করুন',
  'Track shipment': 'শিপমেন্ট ট্র্যাক করুন',
  'Import products': 'প্রোডাক্ট ইমপোর্ট করুন',
  'Update status': 'স্ট্যাটাস আপডেট করুন',
  'Update priority': 'প্রায়োরিটি আপডেট করুন',
  'Are you sure you want to delete': 'সত্যিই মুছে ফেলতে চান',
  // Common labels
  Status: 'স্ট্যাটাস',
  'All statuses': 'সব স্ট্যাটাস',
  'All Statuses': 'সব স্ট্যাটাস',
  Type: 'টাইপ',
  'All Types': 'সব টাইপ',
  'Select type': 'টাইপ সিলেক্ট করুন',
  Name: 'নাম',
  'First Name': 'প্রথম নাম',
  'Last Name': 'শেষ নাম',
  Actions: 'অ্যাকশন',
  Action: 'অ্যাকশন',
  Date: 'তারিখ',
  'Start Date': 'শুরুর তারিখ',
  'End Date': 'শেষের তারিখ',
  'Pick date': 'তারিখ বাছুন',
  Total: 'মোট',
  Amount: 'টাকার পরিমাণ',
  Product: 'প্রোডাক্ট',
  Order: 'অর্ডার',
  'Order ID': 'অর্ডার আইডি',
  Courier: 'কুরিয়ার',
  Email: 'ইমেইল',
  Phone: 'ফোন',
  'Phone Number': 'ফোন নাম্বার',
  'Phone Call': 'ফোন কল',
  Description: 'বিবরণ',
  Reason: 'কারণ',
  'No data': 'কোনো ডেটা নেই',
  Qty: 'পরিমাণ',
  Quantity: 'পরিমাণ',
  Slug: 'স্লাগ',
  Employee: 'এমপ্লয়ি',
  'All employees': 'সব এমপ্লয়ি',
  Warehouse: 'ওয়্যারহাউস',
  'All Warehouses': 'সব ওয়্যারহাউস',
  Title: 'টাইটেল',
  All: 'সব',
  Account: 'অ্যাকাউন্ট',
  Customer: 'কাস্টমার',
  None: 'কিছু না',
  Category: 'ক্যাটাগরি',
  'All categories': 'সব ক্যাটাগরি',
  Today: 'আজ',
  Channel: 'চ্যানেল',
  Loading: 'লোড হচ্ছে',
  'Loading conversations…': 'কনভারসেশন লোড হচ্ছে…',
  'Loading conversation…': 'কনভারসেশন লোড হচ্ছে…',
  'Loading channels…': 'চ্যানেল লোড হচ্ছে…',
  'Loading products…': 'প্রোডাক্ট লোড হচ্ছে…',
  'Loading auto-reply rules…': 'অটো-রিপ্লাই রুল লোড হচ্ছে…',
  'Loading saved replies…': 'সেভ করা রিপ্লাই লোড হচ্ছে…',
  'Loading performance…': 'পারফরম্যান্স লোড হচ্ছে…',
  'Loading queue counts…': 'কিউ সংখ্যা লোড হচ্ছে…',
  'No conversations yet': 'এখনো কোনো কনভারসেশন নেই',
  'No conversations match these filters.': 'এই ফিল্টারে কোনো কনভারসেশন মিললো না।',
  'Connect a channel and customer messages will appear here.': 'চ্যানেল কানেক্ট করলে কাস্টমারের মেসেজ এখানে দেখা যাবে।',
  'Set up channels': 'চ্যানেল সেটআপ করুন',
  'Clear filters': 'ফিল্টার মুছুন',
  'Select a conversation to read and reply.': 'পড়তে ও রিপ্লাই দিতে একটা কনভারসেশন সিলেক্ট করুন।',
  Code: 'কোড',
  Items: 'আইটেম',
  Notes: 'নোট',
  Note: 'নোট',
  'Note (optional)': 'নোট (না দিলেও চলবে)',
  'Coupon code (optional)': 'কুপন কোড (না দিলেও চলবে)',
  'Coupon code': 'কুপন কোড',
  'Enter coupon code': 'কুপন কোড দিন',
  'Apply coupon': 'কুপন প্রয়োগ করুন',
  'Applying…': 'প্রয়োগ হচ্ছে…',
  'The discount is applied to your plan invoice. A 100% coupon activates the plan with no payment needed.':
    'ডিসকাউন্ট আপনার প্ল্যান ইনভয়েসে যোগ হবে। ১০০% কুপন হলে পেমেন্ট ছাড়াই প্ল্যান চালু হয়ে যাবে।',
  'Have a coupon? Apply it to this invoice — a 100% coupon pays the invoice in full and activates your plan.':
    'কুপন আছে? এই ইনভয়েসে প্রয়োগ করুন — ১০০% কুপন হলে ইনভয়েস পুরো পরিশোধ হয়ে প্ল্যান চালু হয়ে যাবে।',
  'Notes (optional)': 'নোট (না দিলেও চলবে)',
  Optional: 'না দিলেও চলবে',
  Unassigned: 'অ্যাসাইন করা হয়নি',
  Source: 'সোর্স',
  Value: 'ভ্যালু',
  Message: 'মেসেজ',
  Field: 'ফিল্ড',
  Department: 'ডিপার্টমেন্ট',
  Designation: 'ডেজিগনেশন',
  Campaign: 'ক্যাম্পেইন',
  Username: 'ইউজারনেম',
  'Employment Type': 'চাকরির টাইপ',
  Price: 'দাম',
  'Sale Price': 'সেলের দাম',
  Discount: 'ডিসকাউন্ট',
  Other: 'অন্য',
  Label: 'লেবেল',
  New: 'নতুন',
  'Back to store': 'স্টোরে ফিরে যান',
  Manual: 'ম্যানুয়াল',
  Created: 'তৈরি হয়েছে',
  Sent: 'পাঠানো হয়েছে',
  Period: 'সময়কাল',
  Custom: 'কাস্টম',
  Location: 'লোকেশন',
  Role: 'রোল',
  Reserved: 'রিজার্ভ করা',
  City: 'শহর',
  Address: 'ঠিকানা',
  'Present Address': 'বর্তমান ঠিকানা',
  'Permanent Address': 'স্থায়ী ঠিকানা',
  'Shipping Address': 'ডেলিভারির ঠিকানা',
  Shipping: 'শিপিং',
  Subtotal: 'সাবটোটাল',
  Staff: 'স্টাফ',
  'Select employee': 'এমপ্লয়ি সিলেক্ট করুন',
  Priority: 'প্রায়োরিটি',
  Subject: 'বিষয়',
  General: 'জেনারেল',
  Break: 'বিরতি',
  Contact: 'যোগাযোগ',
  Zone: 'জোন',
  Variant: 'ভ্যারিয়েন্ট',
  History: 'হিস্ট্রি',
  Review: 'রিভিউ',
  'Not found': 'পাওয়া যায়নি',
  'Needs attention': 'নজর দেওয়া দরকার',
  'Confirmation Date': 'কনফার্মের তারিখ',
  'Attendance Method': 'অ্যাটেনড্যান্সের নিয়ম',
  'Check In': 'চেক ইন',
  'Check Out': 'চেক আউট',
  Collected: 'কালেক্ট হয়েছে',
  Charges: 'চার্জ',
  Net: 'নেট',
  'Net Sales': 'নেট সেলস',
  Revenue: 'রেভিনিউ',
  'Total Orders': 'মোট অর্ডার',
  'Total Inventory Value': 'মোট ইনভেন্টরির ভ্যালু',
  'Low Stock Alert': 'স্টক কমের অ্যালার্ট',
  Invoice: 'ইনভয়েস',
  Invoices: 'ইনভয়েস',
  Link: 'লিংক',
  Images: 'ছবি',
  Default: 'ডিফল্ট',
  'Not set': 'সেট করা নেই',
  Browse: 'ব্রাউজ করুন',
  Page: 'পেজ',
  From: 'থেকে',
  Provider: 'প্রোভাইডার',
  Debit: 'ডেবিট',
  Credit: 'ক্রেডিট',
  Salary: 'স্যালারি',
  'Joining Date': 'জয়েনের তারিখ',
  'Date of Birth': 'জন্ম তারিখ',
  Gender: 'জেন্ডার',
  Nationality: 'জাতীয়তা',
  'Full Payment': 'পুরো পেমেন্ট',
  Current: 'বর্তমান',
  'Last sync': 'শেষ সিঙ্ক',
  'Inbox settings': 'ইনবক্স সেটিংস',
  'Add Account': 'অ্যাকাউন্ট যোগ করুন',
  'Account Type': 'অ্যাকাউন্ট টাইপ',
  Reference: 'রেফারেন্স',
  'Bank Name': 'ব্যাংকের নাম',
  'Routing Number': 'রাউটিং নাম্বার',
  'House Allowance': 'বাসা ভাতা',
  'Medical Allowance': 'মেডিকেল ভাতা',
  'Transport Allowance': 'যাতায়াত ভাতা',
  'Other Allowance': 'অন্য ভাতা',
  Deductions: 'কাটা টাকা',
  'Total Deductions': 'মোট কাটা',
  Earnings: 'আয়',
  'Total Earnings': 'মোট আয়',
  'Net Pay': 'নেট পে',
  'Reporting Manager': 'রিপোর্টিং ম্যানেজার',
  'Access Preset': 'অ্যাক্সেস প্রিসেট',
  'Invite selected users': 'সিলেক্ট করা ইউজারদের ইনভাইট করুন',
  'Activate selected users': 'সিলেক্ট করা ইউজারদের অ্যাক্টিভ করুন',
  'Deactivate selected users': 'সিলেক্ট করা ইউজারদের ডিঅ্যাক্টিভ করুন',
  // Statuses
  Active: 'অ্যাক্টিভ',
  Inactive: 'ইনঅ্যাক্টিভ',
  Pending: 'পেন্ডিং',
  Delivered: 'ডেলিভারি হয়েছে',
  Cancelled: 'ক্যানসেল হয়েছে',
  Paid: 'পে করা হয়েছে',
  Draft: 'ড্রাফট',
  Available: 'পাওয়া যাচ্ছে',
  Enabled: 'চালু আছে',
  Disabled: 'বন্ধ আছে',
  Confirmed: 'কনফার্ম হয়েছে',
  Received: 'পাওয়া গেছে',
  Approved: 'অ্যাপ্রুভ হয়েছে',
  Rejected: 'রিজেক্ট হয়েছে',
  Failed: 'ফেইল হয়েছে',
  Completed: 'শেষ হয়েছে',
  Returned: 'ফেরত এসেছে',
  Packed: 'প্যাক করা হয়েছে',
  Skipped: 'বাদ দেওয়া হয়েছে',
  Assigned: 'অ্যাসাইন করা হয়েছে',
  Off: 'বন্ধ',
  On: 'চালু',
  Yes: 'হ্যাঁ',
  No: 'না',
  // Help page
  'How can we help': 'কীভাবে সাহায্য করতে পারি',
  'Search help articles': 'হেল্প আর্টিকেল খুঁজুন',
  'Frequently asked questions': 'সাধারণ জিজ্ঞাসা',
  'Contact support': 'সাপোর্টে যোগাযোগ করুন',
  'Getting started': 'শুরু করা',
  'Read more': 'আরো পড়ুন',
  'No results found': 'কিছু পাওয়া যায়নি',
}

/** Word-level fallback for compound labels: everyday transliteration. */
const WORDS: Record<string, string> = {
  order: 'অর্ডার', orders: 'অর্ডার', product: 'প্রোডাক্ট', products: 'প্রোডাক্ট',
  customer: 'কাস্টমার', customers: 'কাস্টমার', payment: 'পেমেন্ট', payments: 'পেমেন্ট',
  courier: 'কুরিয়ার', stock: 'স্টক', inventory: 'ইনভেন্টরি', warehouse: 'ওয়্যারহাউস',
  delivery: 'ডেলিভারি', shipping: 'শিপিং', discount: 'ডিসকাউন্ট', coupon: 'কুপন',
  campaign: 'ক্যাম্পেইন', marketing: 'মার্কেটিং', report: 'রিপোর্ট', reports: 'রিপোর্ট',
  analytics: 'অ্যানালিটিক্স', dashboard: 'ড্যাশবোর্ড', settings: 'সেটিংস',
  setting: 'সেটিং', account: 'অ্যাকাউন্ট', accounts: 'অ্যাকাউন্ট', profile: 'প্রোফাইল',
  employee: 'এমপ্লয়ি', employees: 'এমপ্লয়ি', attendance: 'অ্যাটেনড্যান্স',
  salary: 'স্যালারি', payroll: 'পে-রোল', inbox: 'ইনবক্স', message: 'মেসেজ',
  messages: 'মেসেজ', notification: 'নোটিফিকেশন', notifications: 'নোটিফিকেশন',
  category: 'ক্যাটাগরি', categories: 'ক্যাটাগরি', brand: 'ব্র্যান্ড', brands: 'ব্র্যান্ড',
  price: 'দাম', total: 'মোট', amount: 'টাকার পরিমাণ', date: 'তারিখ', time: 'সময়',
  name: 'নাম', phone: 'ফোন', email: 'ইমেইল', address: 'ঠিকানা', status: 'স্ট্যাটাস',
  type: 'টাইপ', list: 'লিস্ট', details: 'বিস্তারিত', detail: 'বিস্তারিত',
  history: 'হিস্ট্রি', activity: 'অ্যাক্টিভিটি', search: 'খুঁজুন', filter: 'ফিল্টার',
  export: 'এক্সপোর্ট', import: 'ইমপোর্ট', create: 'তৈরি করুন', add: 'যোগ করুন',
  edit: 'এডিট', delete: 'মুছে ফেলুন', remove: 'সরিয়ে ফেলুন', save: 'সেভ',
  update: 'আপডেট', view: 'দেখুন', manage: 'ম্যানেজ করুন', management: 'ম্যানেজমেন্ট',
  new: 'নতুন', all: 'সব', today: 'আজ', yesterday: 'গতকাল', month: 'মাস',
  monthly: 'মাসিক', daily: 'প্রতিদিনের', weekly: 'সাপ্তাহিক', year: 'বছর',
  sales: 'সেলস', sale: 'সেল', revenue: 'রেভিনিউ', expense: 'খরচ', expenses: 'খরচ',
  profit: 'লাভ', loss: 'লস', refund: 'রিফান্ড', refunds: 'রিফান্ড',
  return: 'রিটার্ন', returns: 'রিটার্ন', exchange: 'এক্সচেঞ্জ', invoice: 'ইনভয়েস',
  channel: 'চ্যানেল', channels: 'চ্যানেল', store: 'স্টোর', stores: 'স্টোর',
  website: 'ওয়েবসাইট', page: 'পেজ', pages: 'পেজ', media: 'মিডিয়া',
  image: 'ছবি', images: 'ছবি', file: 'ফাইল', files: 'ফাইল', user: 'ইউজার',
  users: 'ইউজার', role: 'রোল', roles: 'রোল', permission: 'পারমিশন',
  permissions: 'পারমিশন', security: 'সিকিউরিটি', password: 'পাসওয়ার্ড',
  help: 'হেল্প', support: 'সাপোর্ট', guide: 'গাইড', article: 'আর্টিকেল',
  articles: 'আর্টিকেল', question: 'প্রশ্ন', questions: 'প্রশ্ন', answer: 'উত্তর',
  contact: 'যোগাযোগ', about: 'সম্পর্কে', general: 'জেনারেল', advanced: 'অ্যাডভান্সড',
  basic: 'বেসিক', custom: 'কাস্টম', default: 'ডিফল্ট', active: 'অ্যাক্টিভ',
  inactive: 'ইনঅ্যাক্টিভ', pending: 'পেন্ডিং', confirmed: 'কনফার্ম হয়েছে',
  delivered: 'ডেলিভারি হয়েছে', cancelled: 'ক্যানসেল হয়েছে', paid: 'পে করা হয়েছে',
  unpaid: 'পে করা হয়নি', draft: 'ড্রাফট', published: 'পাবলিশ হয়েছে',
  available: 'পাওয়া যাচ্ছে', quantity: 'পরিমাণ', qty: 'পরিমাণ', item: 'আইটেম',
  items: 'আইটেম', variant: 'ভ্যারিয়েন্ট', variants: 'ভ্যারিয়েন্ট',
  supplier: 'সাপ্লায়ার', suppliers: 'সাপ্লায়ার', purchase: 'পারচেজ',
  transfer: 'ট্রান্সফার', adjustment: 'অ্যাডজাস্টমেন্ট', adjustments: 'অ্যাডজাস্টমেন্ট',
  task: 'টাস্ক', tasks: 'টাস্ক', note: 'নোট', notes: 'নোট', tag: 'ট্যাগ',
  tags: 'ট্যাগ', review: 'রিভিউ', reviews: 'রিভিউ', rating: 'রেটিং',
  offer: 'অফার', offers: 'অফার', free: 'ফ্রি', trial: 'ট্রায়াল',
  plan: 'প্ল্যান', plans: 'প্ল্যান', package: 'প্যাকেজ', billing: 'বিলিং',
  subscription: 'সাবস্ক্রিপশন', feature: 'ফিচার', features: 'ফিচার',
  integration: 'ইন্টিগ্রেশন', integrations: 'ইন্টিগ্রেশন', connect: 'কানেক্ট করুন',
  connected: 'কানেক্ট করা আছে', disconnect: 'ডিসকানেক্ট করুন', sync: 'সিঙ্ক',
  last: 'শেষ', first: 'প্রথম', recent: 'সাম্প্রতিক', top: 'টপ', best: 'সেরা',
  low: 'কম', high: 'বেশি', more: 'আরো', less: 'কম', other: 'অন্য',
  and: 'ও', or: 'অথবা', of: 'এর', for: 'জন্য', to: 'তে', in: 'এ',
  on: 'এ', by: 'দিয়ে', with: 'সহ', without: 'ছাড়া', from: 'থেকে',
  select: 'সিলেক্ট করুন', choose: 'বাছুন', enter: 'লিখুন', upload: 'আপলোড করুন',
  download: 'ডাউনলোড করুন', print: 'প্রিন্ট করুন', share: 'শেয়ার করুন',
  copy: 'কপি করুন', send: 'পাঠান', sent: 'পাঠানো হয়েছে', received: 'পাওয়া গেছে',
  approve: 'অ্যাপ্রুভ করুন', approved: 'অ্যাপ্রুভ হয়েছে', reject: 'রিজেক্ট করুন',
  rejected: 'রিজেক্ট হয়েছে', assign: 'অ্যাসাইন করুন', assigned: 'অ্যাসাইন করা হয়েছে',
  start: 'শুরু', end: 'শেষ', startdate: 'শুরুর তারিখ', summary: 'সামারি',
  overview: 'ওভারভিউ', performance: 'পারফরম্যান্স', growth: 'গ্রোথ',
  target: 'টার্গেট', limit: 'লিমিট', balance: 'ব্যালান্স', credit: 'ক্রেডিট',
  debit: 'ডেবিট', cash: 'ক্যাশ', bank: 'ব্যাংক', card: 'কার্ড',
  checkout: 'চেকআউট', cart: 'কার্ট', tracking: 'ট্র্যাকিং', label: 'লেবেল',
  packing: 'প্যাকিং', packed: 'প্যাক করা হয়েছে', dispatch: 'ডিসপ্যাচ',
  zone: 'জোন', city: 'শহর', area: 'এলাকা', district: 'জেলা',
  department: 'ডিপার্টমেন্ট', designation: 'ডেজিগনেশন', shift: 'শিফট',
  shifts: 'শিফট', leave: 'ছুটি', holiday: 'ছুটির দিন', holidays: 'ছুটির দিন',
  commission: 'কমিশন', bonus: 'বোনাস', allowance: 'ভাতা', deduction: 'কাটা',
  deductions: 'কাটা', earnings: 'আয়', present: 'উপস্থিত', absent: 'অনুপস্থিত',
  late: 'দেরি', early: 'আগে', overtime: 'ওভারটাইম', working: 'কাজের',
  hours: 'ঘণ্টা', hour: 'ঘণ্টা', minutes: 'মিনিট', days: 'দিন', day: 'দিন',
  language: 'ভাষা', theme: 'থিম', dark: 'ডার্ক', light: 'লাইট', system: 'সিস্টেম',
  notificationcentre: 'নোটিফিকেশন সেন্টার', centre: 'সেন্টার', center: 'সেন্টার',
  information: 'তথ্য', info: 'তথ্য', description: 'বিবরণ', reason: 'কারণ',
  subject: 'বিষয়', title: 'টাইটেল', code: 'কোড', id: 'আইডি',
  number: 'নাম্বার', count: 'সংখ্যা', rate: 'রেট', percent: 'পারসেন্ট',
  percentage: 'পারসেন্টেজ', average: 'গড়', maximum: 'সবচেয়ে বেশি',
  minimum: 'সবচেয়ে কম', required: 'লাগবেই', optional: 'না দিলেও চলবে',
  enabled: 'চালু আছে', disabled: 'বন্ধ আছে', visible: 'দেখা যাবে',
  hidden: 'লুকানো', public: 'পাবলিক', private: 'প্রাইভেট',
  success: 'সফল হয়েছে', successful: 'সফল হয়েছে', error: 'এরর',
  failed: 'ফেইল হয়েছে', warning: 'সতর্কতা', loading: 'লোড হচ্ছে',
  please: 'দয়া করে', wait: 'অপেক্ষা করুন', try: 'চেষ্টা করুন', again: 'আবার',
  no: 'না', yes: 'হ্যাঁ', not: 'না', found: 'পাওয়া গেছে', data: 'ডেটা',
  result: 'রেজাল্ট', results: 'রেজাল্ট', empty: 'খালি', none: 'কিছু না',
  unknown: 'জানা নেই', verified: 'ভেরিফাই করা', verification: 'ভেরিফিকেশন',
  otp: 'OTP', login: 'লগইন', logout: 'লগআউট', register: 'রেজিস্টার',
  signup: 'সাইন আপ', signin: 'সাইন ইন', signout: 'সাইন আউট',
  forgot: 'ভুলে গেছেন', reset: 'রিসেট', change: 'বদলান', changed: 'বদলানো হয়েছে',
  saved: 'সেভ হয়েছে', deleted: 'মুছে ফেলা হয়েছে', created: 'তৈরি হয়েছে',
  updated: 'আপডেট হয়েছে', added: 'যোগ করা হয়েছে', removed: 'সরিয়ে ফেলা হয়েছে',
  completed: 'শেষ হয়েছে', processing: 'প্রসেস হচ্ছে', shipped: 'শিপ হয়েছে',
  returned: 'ফেরত এসেছে', refunded: 'রিফান্ড হয়েছে', blocked: 'ব্লক করা',
  unblocked: 'আনব্লক করা হয়েছে', priority: 'প্রায়োরিটি', urgent: 'জরুরি',
  normal: 'সাধারণ', manual: 'ম্যানুয়াল', automatic: 'অটোমেটিক', auto: 'অটো',
  activity2: 'অ্যাক্টিভিটি', logs: 'লগ', log: 'লগ', saved2: 'সেভ করা',
  replies: 'রিপ্লাই', reply: 'রিপ্লাই', conversation: 'কনভারসেশন', conversations: 'কনভারসেশন', backup: 'ব্যাকআপ', branding: 'ব্র্যান্ডিং',
  identity: 'পরিচিতি', domains: 'ডোমেইন', domain: 'ডোমেইন', homepage: 'হোমপেজ',
  sections: 'সেকশন', section: 'সেকশন', statuses: 'স্ট্যাটাস', gateways: 'গেটওয়ে',
  gateway: 'গেটওয়ে', reconciliation: 'রিকনসিলিয়েশন', storage: 'স্টোরেজ',
  storefront: 'স্টোরফ্রন্ট', rules: 'নিয়ম', rule: 'নিয়ম', menu: 'মেনু',
  secondary: 'সেকেন্ডারি', auth: 'অথ', sms: 'SMS', smtp: 'SMTP',
}

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'CODE', 'PRE', 'TEXTAREA', 'INPUT', 'SELECT'])
const originals = new WeakMap<Text, string>()
const attrOriginals = new WeakMap<Element, Map<string, string>>()
const ATTRS = ['placeholder', 'title', 'aria-label']

export function translateText(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || !/[A-Za-z]/.test(trimmed)) return raw
  if (/^\S+@\S+\.\S+$/.test(trimmed)) return raw
  if (/^(https?:\/\/|www\.)/i.test(trimmed)) return raw
  if (/^[+\d][\d\s-]{6,}$/.test(trimmed)) return raw
  const exact = PHRASES[trimmed]
  if (exact) return raw.replace(trimmed, exact)
  // Compound label: translate known words, leave unknown (names/SKUs) alone.
  // Only when at least half the words are known, so user content that
  // happens to contain an English word is not half-translated.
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
    const next = translateText(originals.get(t)!)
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
    const next = translateText(map.get(attr)!)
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
  language: AdminLanguage
  setLanguage: (l: AdminLanguage) => void
}>({ language: 'en', setLanguage: () => {} })

export function useAdminLanguage() {
  return useContext(LanguageContext)
}

function initialLanguage(): AdminLanguage {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'bn' ? 'bn' : 'en'
  } catch {
    return 'en'
  }
}

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, setLanguageState] = useState<AdminLanguage>(initialLanguage)

  const setLanguage = (l: AdminLanguage) => {
    setLanguageState(l)
    try {
      localStorage.setItem(STORAGE_KEY, l)
    } catch {
      /* private mode — session-only language */
    }
  }

  useLayoutEffect(() => {
    document.documentElement.lang = language === 'bn' ? 'bn' : 'en'
    document.documentElement.classList.toggle('admin-lang-bn', language === 'bn')
    if (language !== 'bn') {
      restoreNode(document.body)
      return
    }
    translateNode(document.body)
    const observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.type === 'characterData') {
            const t = m.target as Text
            // React wrote new English — forget the old original.
            if (originals.get(t) !== undefined && t.data !== translateText(originals.get(t)!)) {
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
