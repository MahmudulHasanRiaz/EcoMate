import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import {
  AlertCircle,
  ChevronDown,
  LifeBuoy,
  LayoutDashboard,
  TrendingUp,
  UserCog,
  DollarSign,
  Percent,
  CalendarDays,
  CalendarCheck,
  Clock,
  Settings,
  ShieldCheck,
} from 'lucide-react'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { GlobalSearchBar } from '@/components/global-search-bar'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { useAdminLanguage } from '@/lib/language'
import { cn } from '@/lib/utils'

/**
 * HR Help follows the admin EN/BN switcher fully: every string on this page
 * exists in both languages and only the selected one renders — English mode
 * shows no Bangla, Bangla mode shows no English (literal error messages and
 * APP/MACHINE/BOTH mode values stay as the system prints them). Bangla is
 * everyday spoken Bangla with common English terms transliterated, matching
 * the language layer in `@/lib/language`.
 */
interface Localized {
  en: string
  bn: string
}

interface HelpSection {
  id: string
  title: Localized
  steps: Localized[]
}

/** Every HR sidebar destination, so the guide matches the real navigation. */
const PAGES = [
  {
    title: { en: 'Dashboard', bn: 'ড্যাশবোর্ড' },
    to: '/hr/overview',
    icon: LayoutDashboard,
    note: { en: "Today's workforce situation and KPIs", bn: 'আজকের কর্মী-পরিস্থিতি ও কেপিআই' },
  },
  {
    title: { en: 'Performance', bn: 'পারফরম্যান্স' },
    to: '/hr/performance',
    icon: TrendingUp,
    note: {
      en: 'Order funnel, task productivity, attendance log',
      bn: 'অর্ডার ফানেল, টাস্ক প্রোডাক্টিভিটি, অ্যাটেনড্যান্স লগ',
    },
  },
  {
    title: { en: 'Employees', bn: 'এমপ্লয়ি' },
    to: '/hr/employees',
    icon: UserCog,
    note: {
      en: 'All employees, access presets, departments, designations',
      bn: 'সব এমপ্লয়ি, অ্যাক্সেস প্রিসেট, ডিপার্টমেন্ট, ডেজিগনেশন',
    },
  },
  {
    title: { en: 'Payroll', bn: 'পে-রোল' },
    to: '/hr/payroll',
    icon: DollarSign,
    note: { en: 'Monthly payroll and payslips', bn: 'মাসিক পে-রোল ও পেসলিপ' },
  },
  {
    title: { en: 'Commissions', bn: 'কমিশন' },
    to: '/hr/commissions',
    icon: Percent,
    note: { en: 'Order-based commission rules', bn: 'অর্ডার-নির্ভর কমিশন নিয়ম' },
  },
  {
    title: { en: 'Leave', bn: 'ছুটি' },
    to: '/hr/leave',
    icon: CalendarDays,
    note: {
      en: 'Leave types, requests, balances',
      bn: 'ছুটির ধরন, আবেদন, ব্যালেন্স',
    },
  },
  {
    title: { en: 'Attendance', bn: 'অ্যাটেনড্যান্স' },
    to: '/hr/attendance',
    icon: CalendarCheck,
    note: {
      en: 'Today, adjustments, devices, settings',
      bn: 'আজ, অ্যাডজাস্টমেন্ট, ডিভাইস, সেটিংস',
    },
  },
  {
    title: { en: 'Shifts', bn: 'শিফট' },
    to: '/hr/shifts',
    icon: Clock,
    note: {
      en: 'Shift presets, rotation, overtime',
      bn: 'শিফট প্রিসেট, রোটেশন, ওভারটাইম',
    },
  },
  {
    title: { en: 'Settings', bn: 'সেটিংস' },
    to: '/hr/settings',
    icon: Settings,
    note: {
      en: 'Attendance mode (APP / MACHINE / BOTH)',
      bn: 'উপস্থিতি মোড (APP / MACHINE / BOTH)',
    },
  },
  {
    title: { en: 'My Employee Profile', bn: 'আমার এমপ্লয়ি প্রোফাইল' },
    to: '/op/my-profile',
    icon: UserCog,
    note: {
      en: 'Your own info, leave and payslips — no EcoMate Website needed',
      bn: 'নিজের তথ্য, ছুটি ও পেসলিপ — EcoMate Website-এর দরকার নেই',
    },
  },
] as const

const SECTIONS: HelpSection[] = [
  {
    id: 'getting-started',
    title: { en: 'Getting Started', bn: 'শুরুর আগে' },
    steps: [
      {
        en: '1. Log in to the admin panel with your account.',
        bn: '১. আপনার অ্যাকাউন্ট দিয়ে অ্যাডমিন প্যানেলে লগ ইন করুন।',
      },
      {
        en: '2. Pick the HR panel from the sidebar on the left.',
        bn: '২. বাম পাশের সাইডবার থেকে এইচআর প্যানেল বেছে নিন।',
      },
      {
        en: '3. Use the "What is on each page" list below to go to the page you need.',
        bn: '৩. নিচের "কোন পেজে কী আছে" তালিকা থেকে দরকারি পেজে যান।',
      },
      {
        en: '4. If a menu is missing, your permission does not include it — ask the HR admin for it.',
        bn: '৪. কোনো মেনু না পেলে আপনার পারমিশনে তা নেই — এইচআর অ্যাডমিনের কাছে চেয়ে নিন।',
      },
    ],
  },
  {
    id: 'dashboard-tour',
    title: { en: 'Reading the Dashboard', bn: 'ড্যাশবোর্ড কীভাবে পড়বেন' },
    steps: [
      {
        en: '1. Workforce Today shows Present, Working, Break, Absent, Leave, Late and Missing Checkout.',
        bn: '১. "আজকের কর্মী" অংশে উপস্থিত, কাজ করছেন, বিরতি, অনুপস্থিত, ছুটি, দেরি ও মিসিং চেকআউট দেখা যায়।',
      },
      {
        en: '2. The "Working Now" and "On Break" numbers are live — there is no cache, they always show the current state.',
        bn: '২. "এখন কাজ করছেন" ও "বিরতিতে আছেন" সংখ্যা লাইভ — কোনো ক্যাশ নেই, সবসময় বর্তমান অবস্থা দেখায়।',
      },
      {
        en: '3. The Time section shows total Worked, Break and Overtime.',
        bn: '৩. সময় অংশে মোট কাজ, বিরতি ও ওভারটাইম দেখায়।',
      },
      {
        en: '4. Every percentage in Order Operations is shown with its count (for example 80% (80 / 100)) — never the percentage alone.',
        bn: '৪. অর্ডার অপারেশনের প্রতিটি শতাংশের সাথে গণনা দেখানো থাকে (যেমন ৮০% (৮০ / ১০০)) — শুধু শতাংশ নয়।',
      },
      {
        en: '5. The Compensation & Payroll section is shown only to users with the "Manage Payroll" permission; everyone else does not see the payroll part.',
        bn: '৫. বেতন ও পে-রোল অংশটি শুধু "ম্যানেজ পে-রোল" পারমিশন আছে এমন ব্যবহারকারীকে দেখায়; অন্যরা পে-রোল অংশ পাবেন না।',
      },
    ],
  },
  {
    id: 'shift-presets',
    title: { en: 'Shift Presets', bn: 'শিফট প্রিসেট' },
    steps: [
      {
        en: '1. Go to the Shifts page and create a shift preset — name, time (Start–End) and standard hours.',
        bn: '১. শিফট পেজে গিয়ে একটি শিফট প্রিসেট তৈরি করুন — নাম, সময় (শুরু–শেষ) ও স্ট্যান্ডার্ড ঘণ্টা।',
      },
      {
        en: '2. If you set standard hours, that value is used; otherwise it is worked out from Start–End.',
        bn: '২. স্ট্যান্ডার্ড ঘণ্টা দিলে ওই সময়টাই ধরা হয়; না দিলে শুরু–শেষ থেকে বের হবে।',
      },
      {
        en: '3. If the end time is before the start, it is marked as an overnight shift — night work is counted normally.',
        bn: '৩. শেষ সময় শুরুর আগে হলে সেটি রাতের শিফট হিসেবে চিহ্নিত হয় — রাতের কাজ স্বাভাবিকভাবেই গণনা হবে।',
      },
      {
        en: '4. To give an employee a shift: Employees → edit the employee → Schedule tab, or while creating the employee.',
        bn: '৪. কর্মীকে শিফট দিতে: এমপ্লয়ি → কর্মীর এডিট → শিডিউল ট্যাব, অথবা এমপ্লয়ি তৈরির সময়।',
      },
      {
        en: '5. There are three methods — Template (one preset for every day), Rotation (a different shift each day), Custom (specific times).',
        bn: '৫. তিনটি পদ্ধতি আছে — টেমপ্লেট (একটি প্রিসেট সব দিনে), রোটেশন (প্রতিদিন আলাদা শিফট), কাস্টম (নির্দিষ্ট সময়)।',
      },
      {
        en: '6. Grace minutes mean arriving that late still does not count as Late.',
        bn: '৬. গ্রেস মিনিট দিলে ততটুকু দেরিতে এলেও সেটি দেরি ধরা হবে না।',
      },
      {
        en: '7. Deactivating a preset stops it being given to new employees; existing employees keep their calculation unchanged.',
        bn: '৭. প্রিসেট বন্ধ করলে নতুন কর্মীকে দেওয়া যাবে না; আগের কর্মীর হিসাব অপরিবর্তিত থাকে।',
      },
    ],
  },
  {
    id: 'overtime-rules',
    title: { en: 'How Overtime Is Calculated', bn: 'ওভারটাইম কীভাবে হিসাব হয়' },
    steps: [
      {
        en: '1. Overtime = time worked − scheduled time, but it never goes below zero.',
        bn: '১. ওভারটাইম = কাজ করা সময় − নির্ধারিত সময়, তবে শূন্যের নিচে নামবে না।',
      },
      {
        en: '2. So on an 8-hour shift, arriving 1 hour late and leaving 1 hour late gives overtime 0 — because no extra work was done.',
        bn: '২. অর্থাৎ ৮ ঘণ্টার শিফটে ১ ঘণ্টা দেরি করে ঢুকে ১ ঘণ্টা দেরি করে বের হলে ওভারটাইম ০ — কারণ বাড়তি কাজ হয়নি।',
      },
      {
        en: '3. A short day never gives overtime, because a shortfall is not overtime.',
        bn: '৩. ছোট দিন কখনো ওভারটাইম দেয় না, কারণ ঘাটতি ওভারটাইম নয়।',
      },
      {
        en: '4. Only when there is no overlap with the shift window does the day get an "Outside Shift" badge — work outside the shift.',
        bn: '৪. শিফটের সময়ের সাথে কোনো মিল না থাকলেই সেদিন "শিফটের বাইরে" ব্যাজ পড়ে — শিফটের বাইরে কাজ।',
      },
      {
        en: '5. With no shift assigned, neither overtime nor Late is calculated (— is shown).',
        bn: '৫. শিফট দেওয়া না থাকলে ওভারটাইম ও দেরি কোনোটাই হিসাব হয় না (— দেখাবে)।',
      },
      {
        en: '6. Overtime pay does not go into payroll yet — it is reporting only.',
        bn: '৬. ওভারটাইমের বেতন হিসাব এখনো পে-রোলে যায় না — এটি কেবল রিপোর্টিং।',
      },
    ],
  },
  {
    id: 'attendance-modes',
    title: { en: 'Attendance — APP / MACHINE / BOTH', bn: 'উপস্থিতি — APP / MACHINE / BOTH' },
    steps: [
      {
        en: '1. APP mode: everyone checks in from the app/admin; the machine is inactive.',
        bn: '১. APP মোড: সবাই অ্যাপ/অ্যাডমিন থেকে চেক-ইন করে; মেশিন বন্ধ থাকে।',
      },
      {
        en: '2. MACHINE mode: attendance comes only from the device; app check-in is off.',
        bn: '২. MACHINE মোড: শুধু ডিভাইস থেকে উপস্থিতি হয়; অ্যাপ চেক-ইন বন্ধ।',
      },
      {
        en: '3. BOTH mode: each employee follows their own method (APP or MACHINE).',
        bn: '৩. BOTH মোড: প্রতিটি কর্মী নিজের পদ্ধতি অনুযায়ী (APP বা MACHINE)।',
      },
      {
        en: '4. Change the mode from the Settings tab — the "Manage HR Settings" permission is required.',
        bn: '৪. সেটিংস ট্যাব থেকে মোড বদলান — "ম্যানেজ এইচআর সেটিংস" পারমিশন লাগবে।',
      },
      {
        en: '5. In MACHINE mode the app attendance widget is hidden completely, because there is nothing to do there.',
        bn: '৫. MACHINE মোডে অ্যাপের উপস্থিতি উইজেট পুরোপুরি লুকিয়ে থাকে, কারণ সেখানে করার কিছু নেই।',
      },
      {
        en: '6. In BOTH mode the app widget shows only when that employee\'s mode is APP.',
        bn: '৬. BOTH মোডে অ্যাপের উইজেট শুধু তখনই দেখাবে, যখন ওই কর্মীর মোড APP।',
      },
      {
        en: '7. When a device is connected, live time shows in the attendance widget — it works across the whole admin app, not only in the HR panel.',
        bn: '৭. ডিভাইস সংযোগ থাকলে উপস্থিতি উইজেটে লাইভ সময় দেখা যায় — এটি পুরো অ্যাডমিন অ্যাপে কাজ করে, এইচআর প্যানেলে সীমাবদ্ধ নয়।',
      },
    ],
  },
  {
    id: 'employee-management',
    title: { en: 'Employee Management', bn: 'কর্মচারী ব্যবস্থাপনা' },
    steps: [
      {
        en: '1. Go to Employees → All Employees.',
        bn: '১. এমপ্লয়ি → সব এমপ্লয়ি পেজে যান।',
      },
      {
        en: '2. Click Create Employee and give the name, employee ID, department, designation, attendance method and shift.',
        bn: '২. "এমপ্লয়ি তৈরি করুন" বাটনে ক্লিক করে নাম, এমপ্লয়ি আইডি, ডিপার্টমেন্ট, ডেজিগনেশন, উপস্থিতির পদ্ধতি ও শিফট দিন।',
      },
      {
        en: '3. Leave the employee ID empty and it is created automatically; type one and that is used.',
        bn: '৩. এমপ্লয়ি আইডি খালি রাখলে নিজে নিজেই তৈরি হয়; হাতে দিলে সেটাই ব্যবহার হবে।',
      },
      {
        en: '4. Create departments and designations first — otherwise the lists in the create/edit form stay empty.',
        bn: '৪. ডিপার্টমেন্ট ও ডেজিগনেশন আগে তৈরি রাখুন — নয়তো তৈরি/এডিট ফর্মে তালিকা খালি থাকবে।',
      },
      {
        en: '5. An employee profile has 6 tabs — Overview, Attendance, Tasks, Orders, Leave and Payroll — all info in one place.',
        bn: '৫. কর্মীর প্রোফাইলে ৬টি ট্যাব — ওভারভিউ, অ্যাটেনড্যান্স, টাস্ক, অর্ডার, ছুটি ও পে-রোল — সব তথ্য এক জায়গায়।',
      },
      {
        en: '6. When someone leaves the job, change their status — no need to remove them from the day list, old records stay saved.',
        bn: '৬. কারো চাকরি শেষ হলে স্ট্যাটাস বদলে দিন — তালিকা থেকে সরানো লাগবে না, পুরানো হিসাব সংরক্ষিত থাকে।',
      },
    ],
  },
  {
    id: 'access-presets',
    title: { en: 'Access Presets', bn: 'অ্যাক্সেস প্রিসেট' },
    steps: [
      {
        en: '1. From Employees → Access Presets, create a fixed set of permissions (for example "Warehouse Staff").',
        bn: '১. এমপ্লয়ি → অ্যাক্সেস প্রিসেট থেকে পারমিশনের নির্দিষ্ট সেট তৈরি করুন (যেমন "ওয়্যারহাউস স্টাফ")।',
      },
      {
        en: '2. One preset bundles several permissions together.',
        bn: '২. একটি প্রিসেটে একাধিক পারমিশন একসাথে বাঁধা থাকে।',
      },
      {
        en: '3. Picking an access preset while creating or editing an employee applies those permissions automatically.',
        bn: '৩. কর্মী তৈরি বা এডিটের সময় অ্যাক্সেস প্রিসেট বেছে নিলে ওই পারমিশনগুলো নিজে নিজেই বসে যায়।',
      },
      {
        en: '4. Deactivating a preset stops it being given to new employees; existing employees keep their permissions unchanged.',
        bn: '৪. প্রিসেট বন্ধ করলে নতুন কর্মীকে দেওয়া যাবে না; আগের কর্মীর পারমিশন অপরিবর্তিত থাকে।',
      },
      {
        en: '5. If an employee needs their own permissions, use those directly instead of an access preset.',
        bn: '৫. কর্মীর নিজস্ব পারমিশন চাইলে অ্যাক্সেস প্রিসেটের বদলে সরাসরি সেটাই ব্যবহার করুন।',
      },
    ],
  },
  {
    id: 'task-tracking',
    title: { en: 'Task Time Tracking', bn: 'টাস্ক ও সময় ট্র্যাকিং' },
    steps: [
      {
        en: '1. Task time is never guessed — it is not taken from created/updated timestamps alone.',
        bn: '১. টাস্কের সময় অনুমান করা হয় না — শুধু তৈরি/আপডেটের সময় থেকে ধরা হয় না।',
      },
      {
        en: '2. The employee starts the timer when work actually begins, Pause stops it, Resume runs it again.',
        bn: '২. কর্মী সত্যি কাজ শুরু করলে টাইমার চালু করে, বিরতি দিলে থামে, আবার চালু করলে চলে।',
      },
      {
        en: '3. One task can have several work sessions; each is saved separately, so mistakes can be corrected.',
        bn: '৩. এক টাস্কে একাধিক কাজের সেশন হতে পারে; প্রতিটি আলাদাভাবে সংরক্ষিত হয়, তাই ভুল হলে ঠিক করা যায়।',
      },
      {
        en: '4. One employee cannot run two timers on one task at the same time — the database itself blocks it.',
        bn: '৪. এক কর্মীর এক টাস্কে একসাথে দুটো টাইমার চলতে পারে না — ডেটাবেজেই এটি আটকানো আছে।',
      },
      {
        en: '5. Set estimated minutes to compare against the actual time.',
        bn: '৫. আনুমানিক মিনিট দিলে আসল সময়ের সাথে তুলনা করা যায়।',
      },
      {
        en: '6. "Average session duration" means the average length of each work session — not of the whole task.',
        bn: '৬. "গড় সেশনের সময়" মানে প্রতি কাজের সেশনের গড় সময় — পুরো টাস্কের নয়।',
      },
    ],
  },
  {
    id: 'performance-page',
    title: { en: 'Performance — Order Funnel', bn: 'পারফরম্যান্স — অর্ডার ফানেল' },
    steps: [
      {
        en: '1. On the Performance page, the Order Funnel tab shows each employee\'s order conversion rate.',
        bn: '১. পারফরম্যান্স পেজে অর্ডার ফানেল ট্যাবে প্রতিটি কর্মীর অর্ডারের কনভার্সন রেট দেখা যায়।',
      },
      {
        en: '2. The calculation does not use the current assignee — it comes from the history of who worked on which order, when.',
        bn: '২. হিসাবটি বর্তমান দায়িত্বপ্রাপ্ত দিয়ে নয় — কোন কর্মী কখন কোন অর্ডার নিয়ে কাজ করেছে তার ইতিহাস থেকে বের করা হয়।',
      },
      {
        en: '3. So even if an order is later reassigned to someone else, the earlier employee\'s performance stays correct.',
        bn: '৩. তাই অর্ডার পরে অন্য কর্মীর কাছে গেলেও আগের কর্মীর পারফরম্যান্স সঠিক থাকে।',
      },
      {
        en: '4. Every number shows its breakdown next to it — for example 80% (80 / 100).',
        bn: '৪. প্রতিটি সংখ্যার পাশে ভাঙা হিসাব দেখানো থাকে — যেমন ৮০% (৮০ / ১০০)।',
      },
      {
        en: '5. Click any number to open the list of the actual orders behind it (drill-down).',
        bn: '৫. যেকোনো সংখ্যায় ক্লিক করলে সেই সংখ্যার আসল অর্ডারগুলোর তালিকা খুলবে।',
      },
      {
        en: '6. With the date range unchanged, Delivery Rate means "the later delivery outcome of orders confirmed this month".',
        bn: '৬. তারিখের সীমা অপরিবর্তিত রাখলে ডেলিভারি রেট মানে "এই মাসে কনফার্ম করা অর্ডারগুলোর পরবর্তী ডেলিভারি ফলাফল"।',
      },
    ],
  },
  {
    id: 'performance-tasks',
    title: { en: 'Performance — Task Productivity', bn: 'পারফরম্যান্স — টাস্ক প্রোডাক্টিভিটি' },
    steps: [
      {
        en: '1. Each employee\'s assigned, completed and pending tasks are shown.',
        bn: '১. প্রতিটি কর্মীর দেওয়া, শেষ করা ও বাকি টাস্ক দেখা যায়।',
      },
      {
        en: '2. The highest completion figure is for the whole result — it does not change when you change page.',
        bn: '২. সর্বোচ্চ শেষ করার হিসাব পুরো ফলাফলের — পাতা বদলালেও সেটি বদলায় না।',
      },
      {
        en: '3. With no tasks, "—" is shown instead of a completion rate, because a rate means nothing then.',
        bn: '৩. কোনো টাস্ক না থাকলে শেষ করার রেটের বদলে "—" দেখানো হয়, কারণ তখন রেটের কোনো অর্থ নেই।',
      },
      {
        en: '4. "Assigned" counts when the task was created, and "Completed" counts when it finished — the two dates can differ.',
        bn: '৪. "দেওয়া হয়েছে" হিসাব হয় কখন টাস্কটি তৈরি হয়েছে, আর "শেষ হয়েছে" হিসাব হয় কখন শেষ হয়েছে — দুটির তারিখ আলাদা হতে পারে।',
      },
    ],
  },
  {
    id: 'date-ranges',
    title: { en: 'Date Ranges & Filters', bn: 'তারিখ ও ফিল্টার' },
    steps: [
      {
        en: '1. Today, Yesterday, This Week, This Month, Last 30 Days and Custom — all calculated by Dhaka calendar days.',
        bn: '১. আজ, গতকাল, এই সপ্তাহ, এই মাস, শেষ ৩০ দিন ও কাস্টম — সবগুলো ঢাকার ক্যালেন্ডার দিন অনুযায়ী হিসাব করে।',
      },
      {
        en: '2. Before 6 in the morning, "Today" never shows the previous day — the Dhaka date is always used.',
        bn: '২. সকাল ৬টার আগে "আজ" আগের দিন দেখাবে না — সবসময় ঢাকার তারিখ ধরা হয়।',
      },
      {
        en: '3. The business week starts on Saturday, matching the weekly off in attendance.',
        bn: '৩. কাজের সপ্তাহ শনিবার থেকে শুরু হয়, যেমনটি উপস্থিতির সাপ্তাহিক ছুটির সাথে মেলে।',
      },
      {
        en: '4. Narrow the view further by department and employee.',
        bn: '৪. ডিপার্টমেন্ট ও কর্মী দিয়ে আরও ছোট করে দেখা যায়।',
      },
      {
        en: '5. Date and filters work together — use both and both apply.',
        bn: '৫. তারিখ ও ফিল্টার একসাথে কাজ করে — দুটোই ব্যবহার করলে দুটোই প্রয়োগ হবে।',
      },
    ],
  },
  {
    id: 'salary-payroll',
    title: { en: 'Salary & Payroll', bn: 'বেতন ও পে-রোল' },
    steps: [
      {
        en: '1. Set the salary structure in Employees → the employee\'s Compensation tab.',
        bn: '১. এমপ্লয়ি → কর্মচারীর বেতন-কাঠামো ট্যাবে বেতনের কাঠামো সেট করুন।',
      },
      {
        en: '2. From the Payroll page, pick the month and press Run Payroll.',
        bn: '২. পে-রোল পেজ থেকে মাস বেছে "পে-রোল চালান" চাপুন।',
      },
      {
        en: '3. Payslips are created automatically — the employee sees them in the Salary & Income tab of My Employee Profile.',
        bn: '৩. পেসলিপ নিজে নিজেই তৈরি হয় — কর্মী নিজের প্রোফাইলের "বেতন ও আয়" ট্যাবে দেখতে পায়।',
      },
      {
        en: '4. If a salary looks wrong, fix it and run again; the history stays saved.',
        bn: '৪. ভুল বেতন দেখালে ঠিক করে আবার চালান; ইতিহাস সংরক্ষিত থাকে।',
      },
      {
        en: '5. Viewing and running payroll need a separate permission; seeing HR alone does not show salaries.',
        bn: '৫. পে-রোল দেখা ও চালানোর জন্য আলাদা পারমিশন লাগে; শুধু এইচআর দেখলেই বেতন দেখা যায় না।',
      },
    ],
  },
  {
    id: 'commission',
    title: { en: 'Commission', bn: 'কমিশন' },
    steps: [
      {
        en: '1. See each employee\'s commission rules on the Commissions page.',
        bn: '১. কমিশন পেজে প্রতিটি কর্মীর কমিশন নিয়ম দেখুন।',
      },
      {
        en: '2. To create a new rule, click Add and give the rate and the applicable order type.',
        bn: '২. নতুন নিয়ম তৈরি করতে "যোগ করুন"-এ ক্লিক করে রেট ও কোন ধরনের অর্ডারে প্রযোজ্য তা দিন।',
      },
      {
        en: '3. On every successful order, commission is calculated automatically and shows in the employee\'s own profile.',
        bn: '৩. প্রতিটি সফল অর্ডরে কমিশন নিজে নিজেই হিসাব হয়ে কর্মীর নিজের প্রোফাইলে দেখা যায়।',
      },
      {
        en: '4. For a custom commission amount, use Earnings / Deductions.',
        bn: '৪. কাস্টম কমিশন দিতে চাইলে আয়/কর্তন দিয়ে দিন।',
      },
      {
        en: '5. If an order is refunded or cancelled, commission reverses automatically — proportionally for a partial refund, fully for a full cancel.',
        bn: '৫. অর্ডার ফেরত বা বাতিল হলে কমিশন নিজে নিজেই উল্টে যায় — আংশিক ফেরতে আনুপাতিক, পুরো বাতিলে পুরোটা।',
      },
      {
        en: '6. Once a payslip is approved, commission no longer reverses — so settle all orders before running payroll.',
        bn: '৬. পেসলিপ অনুমোদিত হলে পরে কমিশন আর উল্টায় না — তাই পে-রোল চালানোর আগে সব অর্ডার মিটিয়ে নিন।',
      },
    ],
  },
  {
    id: 'leave',
    title: { en: 'Leave', bn: 'ছুটি' },
    steps: [
      {
        en: '1. The Leave page has three tabs — Leave Types (how many days per year), Requests and Balances.',
        bn: '১. ছুটি পেজে তিনটি ট্যাব — ছুটির ধরন (প্রতি বছরে কত দিন), আবেদন ও ব্যালেন্স।',
      },
      {
        en: '2. The employee applies from My Employee Profile → Leaves & Applications in the admin app (it can also be done from the EcoMate Website).',
        bn: '২. কর্মী নিজে অ্যাডমিন অ্যাপের "আমার এমপ্লয়ি প্রোফাইল" → "ছুটি ও আবেদন" থেকে আবেদন করে (EcoMate Website থেকেও করা যায়)।',
      },
      {
        en: '3. Approve or reject in the admin Leave Requests tab.',
        bn: '৩. অ্যাডমিনের ছুটির আবেদন ট্যাবে অনুমোদন বা বাতিল করুন।',
      },
      {
        en: '4. The balance updates automatically — taken leave is accounted in payroll.',
        bn: '৪. ব্যালেন্স নিজে নিজেই আপডেট হয় — ছুটি কাটলে পে-রোলে হিসাব হবে।',
      },
      {
        en: '5. The Leave tab on the employee profile shows balance, history and upcoming leave.',
        bn: '৫. কর্মীর প্রোফাইলের ছুটি ট্যাবে ব্যালেন্স, ইতিহাস ও আসন্ন ছুটি দেখা যায়।',
      },
    ],
  },
  {
    id: 'devices',
    title: { en: 'Devices', bn: 'ডিভাইস' },
    steps: [
      {
        en: '1. In Attendance → Devices, use Add Device to give the name, IP and port.',
        bn: '১. অ্যাটেনড্যান্স → ডিভাইস ট্যাবে "ডিভাইস যোগ করুন" দিয়ে নাম, আইপি ও পোর্ট দিন।',
      },
      {
        en: '2. Use Test Connection to confirm the device is reachable.',
        bn: '২. "সংযোগ পরীক্ষা" দিয়ে নিশ্চিত হোন ডিভাইসে পৌঁছানো যাচ্ছে।',
      },
      {
        en: '3. In Mappings, bind each employee\'s device ID.',
        bn: '৩. ম্যাপিংয়ে কর্মীর ডিভাইস আইডি বাঁধুন।',
      },
      {
        en: '4. Use the Sync button to pull events from the device; it works in MACHINE or BOTH mode.',
        bn: '৪. সিঙ্ক বাটনে ডিভাইস থেকে ইভেন্ট আনুন; MACHINE বা BOTH মোডে কাজ করে।',
      },
      {
        en: '5. An "Unmapped" badge means a device event matched no employee — add the mapping in Mappings and press Sync again.',
        bn: '৫. "ম্যাপ হয়নি" ব্যাজ মানে ডিভাইসের ইভেন্ট কোনো কর্মীর সাথে মেলেনি — ম্যাপিংয়ে ম্যাপিং করে আবার সিঙ্ক চাপুন।',
      },
    ],
  },
  {
    id: 'my-profile',
    title: { en: 'My Employee Profile', bn: 'নিজের তথ্য দেখা ও ছুটির আবেদন' },
    steps: [
      {
        en: '1. Everything can be done in this admin app — there is no need to go to the EcoMate Website.',
        bn: '১. সবকিছু এই অ্যাডমিন অ্যাপেই করা যায় — EcoMate Website-এ যাওয়ার দরকার নেই।',
      },
      {
        en: '2. Use the avatar at the bottom right → "My Employee Profile", or the "My Attendance & Leaves" link in the clock widget popover at the top.',
        bn: '২. নিচের ডান পাশের ছবিতে (অ্যাভাটার) → "আমার এমপ্লয়ি প্রোফাইল", অথবা উপরের ঘড়ি-উইজেটের পপআপে "আমার উপস্থিতি ও ছুটি" লিংকে ক্লিক করুন।',
      },
      {
        en: '3. The page has 5 tabs — Performance Overview, Leaves & Applications, Attendance & Log, Salary & Income and Profile & Details.',
        bn: '৩. পেজে ৫টি ট্যাব — পারফরম্যান্স ওভারভিউ, ছুটি ও আবেদন, অ্যাটেনড্যান্স ও লগ, বেতন ও আয় এবং প্রোফাইল ও বিবরণ।',
      },
      {
        en: '4. The Attendance tab has today\'s live time, Check In / Break / Check Out and the full attendance history — all in one place.',
        bn: '৪. অ্যাটেনড্যান্স ট্যাবে আজকের লাইভ সময়, চেক-ইন / বিরতি / চেক-আউট এবং পুরো উপস্থিতির ইতিহাস — সব এক জায়গায়।',
      },
      {
        en: '5. In the Leaves tab you can see your balance and apply for new leave (the balance is checked when you apply).',
        bn: '৫. ছুটি ট্যাবে ব্যালেন্স দেখা ও নতুন ছুটির আবেদন করা যায় (আবেদনের সময় ব্যালেন্স যাচাই করা হয়)।',
      },
      {
        en: '6. The Salary & Income tab shows your salary structure, payslips and commission.',
        bn: '৬. বেতন ও আয় ট্যাবে নিজের বেতন কাঠামো, পেসলিপ ও কমিশন দেখা যায়।',
      },
      {
        en: '7. The Profile & Details tab holds NID, date of birth, address, bank account and emergency contact — these are not on the EcoMate Website.',
        bn: '৭. প্রোফাইল ও বিবরণ ট্যাবে এনআইডি, জন্মদিন, ঠিকানা, ব্যাংক অ্যাকাউন্ট ও জরুরি যোগাযোগ — EcoMate Website-এ এগুলো নেই।',
      },
      {
        en: '8. To change your own address or phone, use Settings → Personal (the password can be changed there too).',
        bn: '৮. নিজের ঠিকানা বা ফোন বদলাতে চাইলে সেটিংস → ব্যক্তিগত থেকে করুন (পাসওয়ার্ডও এখানেই বদলানো যায়)।',
      },
      {
        en: '9. It works as the alternative to Account → My HR on the EcoMate Website, though there Deductions and Schedule are separate tabs.',
        bn: '৯. EcoMate Website-এর অ্যাকাউন্ট → "আমার এইচআর"-এর বিকল্প হিসেবে কাজ করে, তবে সেখানে কর্তন ও শিডিউল আলাদা ট্যাবে আছে।',
      },
    ],
  },
  {
    id: 'my-attendance-widget',
    title: { en: 'Attendance Widget — Where to Find It', bn: 'উপস্থিতি উইজেট — কোথায় পাবেন' },
    steps: [
      {
        en: '1. The clock widget in the admin app header works across the whole app — you do not need to be in the HR panel.',
        bn: '১. অ্যাডমিন অ্যাপের উপরের হেডারে ঘড়ি উইজেটটি পুরো অ্যাপে কাজ করে — এইচআর প্যানেলে থাকার দরকার নেই।',
      },
      {
        en: '2. The widget shows live time and your current state (Working / On Break / Checked Out).',
        bn: '২. উইজেটে লাইভ সময় ও আপনার বর্তমান অবস্থা (কাজ করছেন / বিরতিতে / চেক-আউট করা) দেখা যায়।',
      },
      {
        en: '3. Check In / Break / Check Out can be done right from the widget popover.',
        bn: '৩. উইজেটের পপআপ থেকেই চেক-ইন / বিরতি / চেক-আউট করা যায়।',
      },
      {
        en: '4. The link at the bottom of the popover opens the full My Employee Profile page.',
        bn: '৪. চাইলে পপআপের নিচের লিংকে পুরো "আমার এমপ্লয়ি প্রোফাইল" পেজও খোলা যায়।',
      },
      {
        en: '5. If your attendance mode is MACHINE, the widget stays hidden — there is nothing to do in the app. In BOTH mode it shows only when your mode is APP.',
        bn: '৫. নিজের উপস্থিতির মোড MACHINE হলে উইজেট লুকিয়ে থাকে — কারণ অ্যাপে করার কিছু নেই। BOTH মোডে মোড APP হলেই দেখাবে।',
      },
      {
        en: '6. The widget works even with no permission, because it is for the employee themselves.',
        bn: '৬. কোনো পারমিশন না থাকলেও উইজেট কাজ করে, কারণ এটি কর্মীর নিজের জন্য।',
      },
      {
        en: '7. Checking out with a blocked phone shows a popup — use another number.',
        bn: '৭. ব্লক করা ফোন দিয়ে চেক-আউট করলে পপআপ আসে — অন্য নম্বর ব্যবহার করুন।',
      },
    ],
  },
  {
    id: 'attendance-corrections',
    title: { en: 'Corrections & Missing Checkout', bn: 'উপস্থিতি সংশোধন' },
    steps: [
      {
        en: '1. If someone forgot to check in or worked remotely, use "Add Day" in the Adjustments tab with the employee, date, status and reason.',
        bn: '১. ভুলে চেক-ইন না করলে বা দূর থেকে কাজ হলে অ্যাডজাস্টমেন্ট ট্যাবের "দিন যোগ করুন" দিয়ে কর্মী, তারিখ, স্ট্যাটাস ও কারণ দিন।',
      },
      {
        en: '2. Without the "Manage Attendance Adjustments" permission, this button is not shown.',
        bn: '২. "ম্যানেজ অ্যাটেনড্যান্স অ্যাডজাস্টমেন্ট" পারমিশন ছাড়া এই বাটন দেখাবে না।',
      },
      {
        en: '3. A "Missing Checkout" badge means the session is still open — press "Close Session" on the Today tab to record the time.',
        bn: '৩. "মিসিং চেকআউট" ব্যাজ মানে সেশন এখনো খোলা — আজ ট্যাবে "সেশন বন্ধ করুন" চেপে সময় রেকর্ড করুন।',
      },
      {
        en: '4. A missing checkout can make reports and payroll wrong — resolve it in time.',
        bn: '৪. মিসিং চেকআউট রিপোর্ট ও পে-রোলে হিসাব ভুল করতে পারে — তাই সময়মতো ঠিক করুন।',
      },
      {
        en: '5. A manually changed status is final — it does not affect the automatic Late calculation.',
        bn: '৫. হাতে করে স্ট্যাটাস বদলালে সেটাই চূড়ান্ত — স্বয়ংক্রিয় দেরির গণনায় প্রভাব ফেলে না।',
      },
    ],
  },
  {
    id: 'glossary',
    title: { en: 'Glossary', bn: 'পরিভাষা তালিকা' },
    steps: [
      { en: 'Attendance — an employee\'s presence at work', bn: 'অ্যাটেনড্যান্স — কর্মচারীর কাজের হাজিরা' },
      { en: 'Session — the period from check-in to checkout', bn: 'সেশন — চেক-ইন থেকে চেক-আউট পর্যন্ত সময়কাল' },
      { en: 'Punch — an attendance event recorded on a device', bn: 'পাঞ্চ — ডিভাইসে হাজিরা নির্দেশক ইভেন্ট' },
      { en: 'Shift Preset — a reusable work-time pattern', bn: 'শিফট প্রিসেট — বারবার ব্যবহারযোগ্য কাজের সময়ের ছক' },
      { en: 'Rotation — a different shift on each day of the week', bn: 'রোটেশন — সপ্তাহের প্রতিদিন আলাদা শিফট' },
      { en: 'Scheduled Minutes — the scheduled time overtime is measured against', bn: 'নির্ধারিত সময় — শিফট অনুযায়ী ওভারটাইমের মাপকাঠি' },
      { en: 'Overtime — work beyond the scheduled time (never below zero)', bn: 'ওভারটাইম — নির্ধারিতের বেশি কাজ (শূন্যের নিচে নামে না)' },
      { en: 'Outside Shift — work with no overlap with the shift', bn: 'শিফটের বাইরে — শিফটের সাথে কোনো মিল ছিল না' },
      { en: 'Grace Period — arriving this late still does not count as Late', bn: 'গ্রেস সময় — এতটুকু দেরি এলেও দেরি ধরা হয় না' },
      { en: 'Commission — an order-based bonus', bn: 'কমিশন — অর্ডার নির্ভর বোনাস' },
      { en: 'Void — cancelling a payment or transaction (the audit trail is kept)', bn: 'বাতিল — পেমেন্ট বা লেনদেন অচল করা (অডিট হিসাব সংরক্ষিত থাকে)' },
      { en: 'Rehire — employing someone again after they resigned', bn: 'পুনর্নিয়োগ — পদত্যাগকারী কর্মীকে আবার নিয়োগ দেওয়া' },
    ],
  },
  {
    id: 'troubleshooting',
    title: { en: 'Troubleshooting', bn: 'সমস্যা সমাধান' },
    steps: [
      { en: '"Session expired" → sign in again.', bn: '"Session expired" → আবার সাইন ইন করুন।' },
      { en: '"403 Forbidden" → check your role permission.', bn: '"403 Forbidden" → আপনার রোলের পারমিশন পরীক্ষা করুন।' },
      { en: 'Menu missing → no permission; ask the HR admin.', bn: 'মেনু নেই → পারমিশন নেই; এইচআর অ্যাডমিনের কাছে চেয়ে নিন।' },
      { en: '"No employee record" → create the employee first.', bn: '"No employee record" → আগে এমপ্লয়ি তৈরি করুন।' },
      { en: 'Salary not visible → the "Manage Payroll" permission is required.', bn: 'বেতন দেখা যাচ্ছে না → "ম্যানেজ পে-রোল" পারমিশন লাগবে।' },
      { en: 'Overtime shows 0 → check whether the employee has a shift assigned; with no shift there is no calculation.', bn: 'ওভারটাইম ০ দেখাচ্ছে → কর্মীর শিফট দেওয়া আছে কিনা দেখুন; শিফট না থাকলে হিসাব হয় না।' },
      { en: 'Overtime earned but not added to salary → it is reporting only for now; salary must be calculated separately.', bn: 'ওভারটাইম এলেও বেতনে যোগ হয়নি → এটি এখনো শুধু রিপোর্টিং; বেতন হিসাব আলাদাভাবে করতে হবে।' },
      { en: 'Completion rate changed → that should not be possible; report it.', bn: 'শেষ করার রেট বদলে গেল → এটি হওয়ার কথা নয়; রিপোর্ট করুন।' },
      { en: '"Missing checkout" badge → use Close Session on the Today tab.', bn: '"মিসিং চেকআউট" ব্যাজ → আজ ট্যাবে "সেশন বন্ধ করুন" ব্যবহার করুন।' },
      { en: '"Unmapped" events → create the mapping in Devices → Mappings, then Sync again.', bn: '"ম্যাপ হয়নি" ইভেন্ট → ডিভাইস → ম্যাপিংয়ে নতুন ম্যাপিং তৈরি করে আবার সিঙ্ক করুন।' },
      { en: '"409 Overlapping leave" → cancel the earlier leave request and create a new one.', bn: '"409 Overlapping leave" → আগের ছুটির আবেদন বাতিল করে নতুন করুন।' },
      { en: '"Salary structure in the future" → check the Compensation tab (an amber chip is shown).', bn: '"বেতন কাঠামো ভবিষ্যতে" → বেতন-কাঠামো ট্যাবে দেখুন (হলুদ চিপ দেখাবে)।' },
    ],
  },
]

export function HelpSection({
  section,
  lang,
  defaultOpen = false,
}: {
  section: HelpSection
  lang: 'en' | 'bn'
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className='rounded-lg border bg-card text-card-foreground shadow-sm'>
      <button
        type='button'
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className='flex w-full items-center justify-between gap-3 px-4 py-3 text-left font-semibold text-sm'
      >
        <span>{section.title[lang]}</span>
        <ChevronDown className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <ol className='grid gap-2 border-t px-4 py-3 text-sm text-muted-foreground'>
          {section.steps.map((step) => (
            <li
              key={step.en}
              className={cn('leading-relaxed', section.id === 'troubleshooting' && 'flex gap-2')}
            >
              {section.id === 'troubleshooting' && (
                <AlertCircle
                  className='mt-1 h-3.5 w-3.5 shrink-0 text-destructive'
                  aria-hidden='true'
                />
              )}
              <span>{step[lang]}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

export function HelpPage() {
  const { language } = useAdminLanguage()
  const lang = language === 'bn' ? 'bn' : 'en'
  const t = (text: Localized) => text[lang]
  return (
    <>
      <Header fixed>
        <GlobalSearchBar className='me-auto' />
        <ThemeSwitch />
        <ProfileDropdown />
      </Header>

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <div>
          <h2 className='flex items-center gap-2 text-2xl font-bold tracking-tight'>
            <LifeBuoy className='h-6 w-6 text-muted-foreground' />{' '}
            {t({ en: 'HR Help', bn: 'এইচআর সাহায্য' })}
          </h2>
          <p className='mt-1 text-sm text-muted-foreground'>
            {t({
              en: 'A step-by-step guide to using the HR panel.',
              bn: 'এইচআর প্যানেল ব্যবহারের ধাপে ধাপে গাইড।',
            })}
          </p>
        </div>

        {/* Where everything lives — mirrors sidebar-data.ts so the guide cannot
            drift from the real navigation. */}
        <Card>
          <CardHeader>
            <CardTitle>{t({ en: 'What is on each page', bn: 'কোন পেজে কী আছে' })}</CardTitle>
            <CardDescription>
              {t({
                en: 'Click any menu to go straight there.',
                bn: 'প্রতিটি মেনুতে সরাসরি ক্লিক করে যান।',
              })}
            </CardDescription>
          </CardHeader>
          <CardContent className='grid gap-2 sm:grid-cols-2 lg:grid-cols-3'>
            {PAGES.map((page) => (
              <Link
                key={page.to}
                to={page.to}
                className='flex items-start gap-3 rounded-lg border bg-card p-3 transition-colors hover:bg-muted/50'
              >
                <page.icon className='mt-0.5 h-4 w-4 shrink-0 text-muted-foreground' />
                <div className='min-w-0'>
                  <p className='text-sm font-semibold'>{t(page.title)}</p>
                  <p className='text-xs text-muted-foreground'>{t(page.note)}</p>
                </div>
              </Link>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t({ en: 'Index', bn: 'বিষয়সূচি' })}</CardTitle>
            <CardDescription>
              {t({
                en: 'Click any section to see the details.',
                bn: 'যেকোনো বিভাগে ক্লিক করে বিস্তারিত দেখুন।',
              })}
            </CardDescription>
          </CardHeader>
          <CardContent className='grid gap-3'>
            {SECTIONS.map((section, i) => (
              <HelpSection key={section.id} section={section} lang={lang} defaultOpen={i === 0} />
            ))}
          </CardContent>
        </Card>

        <p className='flex items-start gap-2 text-xs text-muted-foreground'>
          <ShieldCheck className='mt-0.5 h-3.5 w-3.5 shrink-0' />
          <span>
            {t({
              en: 'The formulas described in this guide match the calculation in the code exactly. When in doubt, the numbers on the Attendance and Performance pages are the reliable answer — the guide only explains.',
              bn: 'এই গাইডে বর্ণিত হিসাবের সূত্র কোডের হিসাবের সাথে হুবহু মেলে। সন্দেহ হলে অ্যাটেনড্যান্স ও পারফরম্যান্স পেজের সংখ্যাগুলোই নির্ভরযোগ্য উত্তর — গাইড কেবল ব্যাখ্যা করে।',
            })}
          </span>
        </p>
      </Main>
    </>
  )
}
