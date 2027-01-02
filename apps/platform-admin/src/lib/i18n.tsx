import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
export type Lang = 'en' | 'bn';
const KEY = 'ecomate.platform.lang';
// Shell strings stay inline so nav/account menu translate instantly;
// the full page-by-page dictionary (bn-dict.ts, ~4.8k entries) lazy-loads
// only in Bangla mode and drives the DOM translation layer below.
const SHELL_BN: Record<string, string> = {
  Overview: 'ওভারভিউ', Help: 'হেল্প', 'Help & tutorials': 'হেল্প ও টিউটোরিয়াল', Inbox: 'ইনবক্স', Tenants: 'টেন্যান্ট', Leads: 'লিড', Billing: 'বিলিং', Plans: 'প্ল্যান', Features: 'ফিচার',
  Pricing: 'প্রাইসিং', 'Rate cards': 'রেট কার্ড', Margin: 'মার্জিন', 'What-if': 'হোয়াট-ইফ', Approvals: 'অনুমোদন',
  Platform: 'প্ল্যাটফর্ম', Domains: 'ডোমেইন', Usage: 'ব্যবহার', Metrics: 'মেট্রিকস', 'Add-ons': 'অ্যাড-অন',
  Website: 'ওয়েবসাইট', Landing: 'ল্যান্ডিং', Media: 'মিডিয়া', 'Case studies': 'কেস স্টাডি', Blog: 'ব্লগ',
  'Client Reviews': 'ক্লায়েন্ট রিভিউ', Administration: 'অ্যাডমিনিস্ট্রেশন', Settings: 'সেটিংস', Users: 'ইউজার', Audit: 'অডিট',
  Profile: 'প্রোফাইল', 'Change password': 'পাসওয়ার্ড বদলান', Theme: 'থিম', System: 'সিস্টেম', Dark: 'ডার্ক', Light: 'লাইট',
  Language: 'ভাষা', Status: 'স্ট্যাটাস', 'All OK': 'সব ঠিক আছে', Unavailable: 'পাওয়া যাচ্ছে না',
  'Checking…': 'চেক হচ্ছে…', 'Sign out': 'সাইন আউট', 'Account menu': 'অ্যাকাউন্ট মেনু', Search: 'খুঁজুন',
  'Search tenants, users, invoices…': 'টেন্যান্ট, ইউজার, ইনভয়েস খুঁজুন…',
  'Search the console': 'কনসোলে খুঁজুন', 'SaaS console': 'SaaS কনসোল',
  'Expand menu': 'মেনু বড় করুন', 'Collapse menu': 'মেনু ছোট করুন',
  'Open navigation': 'নেভিগেশন খুলুন', 'Close navigation': 'নেভিগেশন বন্ধ করুন',
  Staging: 'স্টেজিং', Production: 'প্রোডাকশন', Local: 'লোকাল',
};

const MONTHS: Record<string, string> = {
  Jan: 'জানু', Feb: 'ফেব', Mar: 'মার্চ', Apr: 'এপ্রি', May: 'মে', Jun: 'জুন',
  Jul: 'জুলাই', Aug: 'আগ', Sep: 'সেপ', Oct: 'অক্টো', Nov: 'নভে', Dec: 'ডিসে',
  January: 'জানুয়ারি', February: 'ফেব্রুয়ারি', March: 'মার্চ', April: 'এপ্রিল',
  June: 'জুন', July: 'জুলাই', August: 'আগস্ট', September: 'সেপ্টেম্বর',
  October: 'অক্টোবর', November: 'নভেম্বর', December: 'ডিসেম্বর',
};

const BN_DIGITS = '০১২৩৪৫৬৭৮৯';
/** BN numerals (cycle-10: Latin/BN digit mix on one screen). Convert
 *  only when the string is Bangla (or purely numeric) and carries no
 *  Latin identifier — invoice numbers, ids, emails, hosts and version
 *  tags keep Latin digits. Common acronyms don't block conversion. */
export function bnNumerals(text: string): string {
  const isBangla = /[\u0980-\u09FF]/.test(text);
  const isNumeric = /^[\d\s,.\/%\u09F3+\-\u2013\u2014:()\u00D7]+$/.test(text.trim());
  if (!isBangla && !isNumeric) return text;
  const toBn = (run: string) => run.replace(/\d/g, (d) => BN_DIGITS[Number(d)]!);
  const withoutAcronyms = text.replace(
    /\b(TLS|SSL|SMS|OTP|API|MB|GB|KB|SMTP|OAuth|URL|ID)\b/g,
    '',
  );
  if (!/[A-Za-z]/.test(withoutAcronyms)) return toBn(text);
  // Bangla sentence carrying a Latin name/code (§15 digit policy):
  // quantities still take BN digits — "ZAMMAM-এর জন্য ৳ 500" must not
  // mix scripts — while identifiers stay Latin: digit runs glued to a
  // Latin word/hyphen code (INV-1042, v2, tenant1.faah.net, emails)
  // and numbers naming an invoice/order/id are left untouched.
  return text.replace(
    /(?<![A-Za-z0-9_@.\/-])\d[\d,]*(?:\.\d+)?%?(?![A-Za-z0-9])/g,
    (run, offset: number) => {
      const before = text.slice(Math.max(0, offset - 16), offset);
      if (/(invoice|order|id|no\.?|#)\s*$/i.test(before)) return run;
      return toBn(run);
    },
  );
}

/** Translate one UI string: exact dictionary hit first, then safe patterns
 *  (dates, "X of Y", relative time, per-unit suffixes) for interpolated text. */
export function translateString(s: string, dict: Record<string, string>): string {
  const trimmed = s.trim();
  if (!trimmed) return s;
  const hit = dict[trimmed] ?? SHELL_BN[trimmed];
  if (hit !== undefined) return bnNumerals(s.replace(trimmed, hit));
  // Raw enums (snake_case / SCREAMING_SNAKE rendered directly, e.g.
  // past_due, PARTIALLY_PAID): humanise, then dictionary per whole/part.
  // Only when every part is known — user data/ids stay untouched.
  if (/^[A-Za-z][A-Za-z0-9]*(_[A-Za-z0-9]+)+$/.test(trimmed)) {
    const parts = trimmed.toLowerCase().split('_');
    const whole = parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
    const sentence = whole.charAt(0) + whole.slice(1).toLowerCase();
    const wholeHit = dict[whole] ?? dict[sentence] ?? SHELL_BN[whole] ?? SHELL_BN[sentence];
    if (wholeHit !== undefined) return bnNumerals(s.replace(trimmed, wholeHit));
    const mapped = parts.map(
      (p) => dict[p.charAt(0).toUpperCase() + p.slice(1)] ?? dict[p] ?? SHELL_BN[p],
    );
    if (mapped.every((x) => x !== undefined))
      return bnNumerals(s.replace(trimmed, mapped.join(' ')));
    return s;
  }
  // Load-error sentences (Lane A): "<What> could not be loaded. The
  // server returned an internal error (500). …" — subject varies per
  // page, so pattern-translate; known subjects use the dictionary.
  const loadError = trimmed.match(
    /^(.+?) could not be loaded\. The server returned an internal error \(500\)\. Retry in a moment; if it persists, the backend endpoint needs attention\.$/,
  );
  if (loadError) {
    const subject = dict[loadError[1]] ?? SHELL_BN[loadError[1]] ?? loadError[1];
    return bnNumerals(
      s.replace(
        trimmed,
        `${subject} লোড করা যায়নি। সার্ভার ইন্টারনাল এরর (500) দিয়েছে। একটু পরে আবার চেষ্টা করুন; বারবার হলে ব্যাকএন্ড এন্ডপয়েন্টে নজর দেওয়া দরকার।`,
      ),
    );
  }
  const couldNotLoad = trimmed.match(/^(.+?) could not be loaded\.?$/);
  if (couldNotLoad) {
    const subject = dict[couldNotLoad[1]] ?? SHELL_BN[couldNotLoad[1]] ?? couldNotLoad[1];
    return bnNumerals(s.replace(trimmed, `${subject} লোড করা যায়নি।`));
  }
  // ---- Tenant-detail interpolated strings (2026-12-27 BN fix) ----
  // Template literals / backend labels never exact-match the dict, so
  // each family gets an anchored pattern with capture groups, specific
  // before generic. Captured labels go through the dict (e.g. metric
  // "Staff users"); captured dates get month names translated; user
  // data (names, hosts, emails, invoice numbers) passes through raw.
  const label = (v: string): string => dict[v] ?? SHELL_BN[v] ?? v;
  const trDate = (v: string): string =>
    v
      .replace(
        /\b(January|February|March|April|June|July|August|September|October|November|December)\b/g,
        (x) => MONTHS[x] ?? x,
      )
      .replace(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/g, (x) => MONTHS[x] ?? x);
  const trMoney = (v: string): string =>
    v.replace(/\(currency unknown\)/g, '(কারেন্সি জানা নেই)').replace(/\bBDT\b/g, '৳');
  const done = (v: string): string => bnNumerals(s.replace(trimmed, v));
  let m: RegExpMatchArray | null;
  // "N item(s) need attention" (health KPI)
  if ((m = trimmed.match(/^(\d[\d,]*) items? need attention$/)))
    return done(`${m[1]}টি বিষয়ে মনোযোগ দরকার`);
  // Trial label family (badge + attention line, optional full stop)
  if ((m = trimmed.match(/^Trial ended (.+?)(\.)?$/)))
    return done(`ট্রায়াল শেষ হয়েছে ${trDate(m[1])}${m[2] ? '।' : ''}`);
  if ((m = trimmed.match(/^Trial ends (today|tomorrow) · (.+?)(\.)?$/)))
    return done(`ট্রায়াল ${m[1] === 'today' ? 'আজ' : 'আগামীকাল'} শেষ হবে · ${trDate(m[2])}${m[3] ? '।' : ''}`);
  if ((m = trimmed.match(/^Trial ends in (\d+) days? · (.+?)(\.)?$/)))
    return done(`ট্রায়াল ${m[1]} দিনে শেষ হবে · ${trDate(m[2])}${m[3] ? '।' : ''}`);
  // Header / KPI period fragments: "· Period ended <date>", "· Next bill <date>", "next <date>"
  if ((m = trimmed.match(/^·?\s*(Period ended|Next bill|next) (.+)$/)))
    return done(
      `${trimmed.startsWith('·') ? '· ' : ''}${m[1] === 'Period ended' ? 'পিরিয়ড শেষ' : m[1] === 'Next bill' ? 'পরের বিল' : 'পরের'} ${trDate(m[2])}`,
    );
  // Open-invoice attention + amount-due KPI
  if ((m = trimmed.match(/^(\d[\d,]*) open invoices? · (.+) due\.$/)))
    return done(`${m[1]}টি খোলা ইনভয়েস · ${trMoney(m[2])} বাকি।`);
  if ((m = trimmed.match(/^(\d[\d,]*) open invoices?(?: · next (.+))?$/)))
    return done(`${m[1]}টি খোলা ইনভয়েস${m[2] ? ` · পরের ${trDate(m[2])}` : ''}`);
  if ((m = trimmed.match(/^(\d[\d,]*) trial add-ons? unconfirmed · (.+?)\/month pipeline at risk when the trial ends\.$/)))
    return done(`${m[1]}টি ট্রায়াল অ্যাড-অন আনকনফার্মড · ${trMoney(m[2])}/মাস পাইপলাইন ট্রায়াল শেষ হলে ঝুঁকিতে থাকবে।`);
  if ((m = trimmed.match(/^(\d[\d,]*) invoices, (\d[\d,]*) payments — check Billing\.$/)))
    return done(`${m[1]}টি ইনভয়েস, ${m[2]}টি পেমেন্ট — বিলিং দেখুন।`);
  // Attention metric family (label = backend metric label, dict lookup)
  if ((m = trimmed.match(/^(.+?) exhausted — 0 left\. Top up or raise the limit\.$/)))
    return done(`${label(m[1])} শেষ — ০ বাকি। টপ-আপ করুন বা লিমিট বাড়ান।`);
  if ((m = trimmed.match(/^(.+?) (almost out|running low) — (.+?) left\.$/)))
    return done(`${label(m[1])} ${m[2] === 'almost out' ? 'প্রায় শেষ' : 'কমে আসছে'} — ${m[3]} বাকি।`);
  if ((m = trimmed.match(/^(.+?) is (over|near) its limit\.$/)))
    return done(`${label(m[1])} লিমিটের ${m[2] === 'over' ? 'উপরে' : 'কাছাকাছি'}।`);
  // TLS attention lines + summary label/detail (tenant-logic tlsSummary)
  const TLS_WORD: Record<string, string> = {
    healthy: 'ঠিক আছে', issuing: 'ইস্যু হচ্ছে', pending: 'পেন্ডিং',
    'not issued': 'ইস্যু করা হয়নি', 'not checked': 'চেক করা হয়নি',
    failed: 'ব্যর্থ', issued: 'ইস্যু হয়েছে',
    active: 'অ্যাক্টিভ', valid: 'ভ্যালিড',
  };
  if ((m = trimmed.match(/^(.+?) TLS (.+?) — HTTPS (not ready yet|may fail for customers)\.$/)))
    return done(
      `${m[1]} TLS ${TLS_WORD[m[2].toLowerCase()] ?? label(m[2])} — HTTPS ${m[3] === 'not ready yet' ? 'এখনো প্রস্তুত নয়' : 'কাস্টমারদের জন্য ব্যর্থ হতে পারে'}।`,
    );
  if ((m = trimmed.match(/^(TLS )?(healthy|issuing|not issued|not checked|failed) (\d+\/\d+)$/i)))
    return done(`${m[1] ?? ''}${TLS_WORD[m[2].toLowerCase()]} ${m[3]}`);
  if ((m = trimmed.match(/^TLS (healthy|issuing|not issued|not checked|failed)$/i)))
    return done(`TLS ${TLS_WORD[m[1].toLowerCase()]}`);
  if ((m = trimmed.match(/^(\d[\d,]*) domains? still issuing — HTTPS is not ready there yet\.$/)))
    return done(`${m[1]}টি ডোমেইনে এখনো ইস্যু হচ্ছে — সেখানে HTTPS এখনো প্রস্তুত নয়।`);
  if ((m = trimmed.match(/^(\d[\d,]*) domains? without working HTTPS(?: — first: (.+))?\.$/)))
    return done(`${m[1]}টি ডোমেইনে কাজ করা HTTPS নেই${m[2] ? ` — প্রথমটি: ${m[2]}` : ''}।`);
  if ((m = trimmed.match(/^(.+?) sync error: (.+)$/s)))
    return done(`${label(m[1])} সিঙ্ক এরর: ${m[2]}`);
  // Date-prefixed fragments
  if ((m = trimmed.match(/^(Starts|Ended|Since|Granted|Last collected) (.+)$/))) {
    const word: Record<string, string> = {
      Starts: 'শুরু হবে', Ended: 'শেষ হয়েছে', Since: 'থেকে',
      Granted: 'দেওয়া হয়েছে', 'Last collected': 'সর্বশেষ সংগ্রহ',
    };
    return done(
      m[1] === 'Since'
        ? `${trDate(m[2])} থেকে`
        : `${word[m[1]]} ${trDate(m[2])}`,
    );
  }
  if ((m = trimmed.match(/^since (.+)$/))) return done(`${trDate(m[1])} থেকে`);
  if ((m = trimmed.match(/^At period end \((.+)\)$/)))
    return done(`পিরিয়ড শেষে (${trDate(m[1])})`);
  if ((m = trimmed.match(/^Change scheduled for (.+)$/)))
    return done(`পরিবর্তন শিডিউল করা হয়েছে ${trDate(m[1])}`);
  // Confirm / select family (add-ons bulk confirm + aria)
  if ((m = trimmed.match(/^Confirm (\d[\d,]*) trial add-ons?\?$/)))
    return done(`${m[1]}টি ট্রায়াল অ্যাড-অন কনফার্ম করবেন?`);
  if ((m = trimmed.match(/^Confirm (\d[\d,]*) add-ons?$/)))
    return done(`${m[1]}টি অ্যাড-অন কনফার্ম করুন`);
  if ((m = trimmed.match(/^Confirm (\d[\d,]*)(?:…)?$/)))
    return done(`${m[1]}টি কনফার্ম করুন`);
  if ((m = trimmed.match(/^Select (.+) for bulk confirm$/)))
    return done(`বাল্ক কনফার্মের জন্য ${m[1]} বাছুন`);
  if ((m = trimmed.match(/^Select all unconfirmed \((\d[\d,]*)\)$/)))
    return done(`সব আনকনফার্মড বাছুন (${m[1]})`);
  if ((m = trimmed.match(/^(\d[\d,]*) selected ·$/)))
    return done(`${m[1]}টি বাছাই করা ·`);
  if ((m = trimmed.match(/^(\d[\d,]*) selected · (.+)$/)))
    return done(`${m[1]}টি বাছাই করা · ${trMoney(m[2]).replace(/\/month\b/g, '/মাস')}`);
  // Override notices (usage metrics + tenant-pricing labels)
  if ((m = trimmed.match(/^(.+?) override saved\. The tenant registry was refreshed immediately\.$/)))
    return done(`${label(m[1])} ওভাররাইড সেভ হয়েছে। টেন্যান্ট রেজিস্ট্রি সাথে সাথে রিফ্রেশ হয়েছে।`);
  if ((m = trimmed.match(/^(.+?) override (saved|cleared)\. Immediate tenant refresh failed \((.+)\); it applies on the next 60s registry poll\.$/)))
    return done(
      `${label(m[1])} ওভাররাইড ${m[2] === 'saved' ? 'সেভ হয়েছে' : 'মুছে গেছে'}। সাথে সাথে টেন্যান্ট রিফ্রেশ ব্যর্থ হয়েছে (${m[3]}); পরের 60s রেজিস্ট্রি পোলে এটি প্রয়োগ হবে।`,
    );
  if ((m = trimmed.match(/^(.+?) override cleared; the plan value applies again\.$/)))
    return done(`${label(m[1])} ওভাররাইড মুছে গেছে; আবার প্ল্যানের মান প্রয়োগ হবে।`);
  if ((m = trimmed.match(/^(.+?) override (saved|removed|cleared)(?: — the plan value applies again)?\.$/)))
    return done(
      `${label(m[1])} ওভাররাইড ${m[2] === 'saved' ? 'সেভ হয়েছে' : m[2] === 'removed' ? 'সরানো হয়েছে — আবার প্ল্যানের মান প্রয়োগ হবে' : 'মুছে গেছে'}।`,
    );
  if ((m = trimmed.match(/^(.+?) must be a number of 0 or more\.$/)))
    return done(`${label(m[1])} ০ বা তার বেশি সংখ্যা হতে হবে।`);
  // Balance / invoice / retention notices
  if ((m = trimmed.match(/^Balance adjusted by ([+-]?[\d,]+) (SMS|emails) \(now ([\d,]+)\)\.$/)))
    return done(`ব্যালান্স ${m[1]} ${m[2] === 'SMS' ? 'SMS' : 'ইমেইল'} অ্যাডজাস্ট করা হয়েছে (এখন ${m[3]})।`);
  if ((m = trimmed.match(/^Top-up invoice (\S+) created for ([\d,]+) (SMS|emails)\. The (?:SMS|emails) land in the balance once the payment proof is approved\.$/)))
    return done(
      `টপ-আপ ইনভয়েস ${m[1]} তৈরি হয়েছে ${m[2]} ${m[3] === 'SMS' ? 'SMS' : 'ইমেইল'}ের জন্য। পেমেন্ট প্রুফ অনুমোদন হলেই ব্যালান্সে যোগ হবে।`,
    );
  if ((m = trimmed.match(/^Deposit invoice (\S+) created — tenant pays it to activate held deposit\.$/)))
    return done(`ডিপোজিট ইনভয়েস ${m[1]} তৈরি হয়েছে — ধরে রাখা ডিপোজিট চালু করতে টেন্যান্ট এটি পরিশোধ করবে।`);
  if ((m = trimmed.match(/^Media retention override saved: (\d[\d,]*) days\.$/)))
    return done(`মিডিয়া রিটেনশন ওভাররাইড সেভ হয়েছে: ${m[1]} দিন।`);
  if ((m = trimmed.match(/^One-time purchase "(.+)" created — invoice (\S*) is open\. The effect applies once the payment proof is approved\.$/)))
    return done(`এককালীন কেনাকাটা "${m[1]}" তৈরি হয়েছে — ইনভয়েস ${m[2]} খোলা আছে। পেমেন্ট প্রুফ অনুমোদন হলেই প্রভাব প্রয়োগ হবে।`);
  if ((m = trimmed.match(/^Purchase "(.+)" cancelled and its open invoice voided\.$/)))
    return done(`কেনাকাটা "${m[1]}" বাতিল করা হয়েছে ও এর খোলা ইনভয়েস বাতিল করা হয়েছে।`);
  if ((m = trimmed.match(/^Operator (.+)$/))) return done(`অপারেটর ${m[1]}`);
  // KPI / summary count composites
  if ((m = trimmed.match(/^\/month · (\d[\d,]*) attached$/)))
    return done(`/মাস · ${m[1]}টি যুক্ত`);
  if ((m = trimmed.match(/^\/month at risk · (\d[\d,]*) unconfirmed$/)))
    return done(`/মাস ঝুঁকিতে · ${m[1]}টি আনকনফার্মড`);
  if ((m = trimmed.match(/^(\d[\d,]*) billed(?: · (\d[\d,]*) trial unconfirmed)?$/)))
    return done(`${m[1]}টি বিল করা${m[2] ? ` · ${m[2]}টি ট্রায়াল আনকনফার্মড` : ''}`);
  if ((m = trimmed.match(/^(\d[\d,]*) invoices total$/)))
    return done(`${m[1]}টি ইনভয়েস মোট`);
  if ((m = trimmed.match(/^(\d[\d,]*) sync errors?$/)))
    return done(`${m[1]}টি সিঙ্ক এরর`);
  if ((m = trimmed.match(/^(\d[\d,]*) capped$/))) return done(`${m[1]}টি ক্যাপ করা`);
  if ((m = trimmed.match(/^(\d[\d,]*) unlimited(?:: (.+))?$/)))
    return done(
      `${m[1]}টি আনলিমিটেড${m[2] ? `: ${m[2].split(', ').map(label).join(', ')}` : ''}`,
    );
  if ((m = trimmed.match(/^(\d[\d,]*) (over|near) limit$/)))
    return done(`${m[1]}টি লিমিটের ${m[2] === 'over' ? 'উপরে' : 'কাছাকাছি'}`);
  if ((m = trimmed.match(/^(\d[\d,]*) credit balances? low$/)))
    return done(`${m[1]}টি ক্রেডিট ব্যালান্স কম`);
  if ((m = trimmed.match(/^Unlimited limits \((\d[\d,]*)\) — set an override to cap one$/)))
    return done(`আনলিমিটেড লিমিট (${m[1]}) — একটিতে ক্যাপ দিতে ওভাররাইড সেট করুন`);
  if ((m = trimmed.match(/^(\d[\d,]*) features? match\.$/)))
    return done(`${m[1]}টি ফিচার মিলেছে।`);
  if ((m = trimmed.match(/^(\d[\d,]*) total$/))) return done(`${m[1]} মোট`);
  if ((m = trimmed.match(/^(.+) · (\d+\/\d+) on$/)))
    return done(`${label(m[1])} · ${m[2]} চালু`);
  if ((m = trimmed.match(/^(\d+\/\d+) on$/))) return done(`${m[1]} চালু`);
  if ((m = trimmed.match(/^(\d[\d,]*) billing from next renewal$/)))
    return done(`${m[1]}টি পরের রিনিউয়াল থেকে বিল হবে`);
  if ((m = trimmed.match(/^(\d[\d,]*) unconfirmed — at risk$/)))
    return done(`${m[1]}টি আনকনফার্মড — ঝুঁকিতে`);
  if ((m = trimmed.match(/^one-time total · (\d[\d,]*) metered rates? on top$/)))
    return done(`এককালীন মোট · উপরে ${m[1]}টি মিটারড রেট যোগ`);
  if ((m = trimmed.match(/^(\d[\d,]*) · (.+)$/)) && /\/month$/.test(m[2]))
    return done(`${m[1]} · ${trMoney(m[2]).replace(/\/month\b/g, '/মাস')}`);
  // Domain role / feature dependency / remove aria
  if ((m = trimmed.match(/^Redirects to (.+)$/)))
    return done(`${label(m[1])}-এ রিডাইরেক্ট করে`);
  if ((m = trimmed.match(/^Needs (.+)$/)))
    return done(`দরকার ${m[1].split(', ').map(label).join(', ')}`);
  if ((m = trimmed.match(/^Remove (.+)$/))) return done(`${label(m[1])} সরান`);
  if ((m = trimmed.match(/^Could not load the feature catalogue: (.+)$/s)))
    return done(`ফিচার ক্যাটালগ লোড করা যায়নি: ${m[1]}`);
  if ((m = trimmed.match(/^SMS rate could not be loaded: (.+)$/s)))
    return done(`SMS রেট লোড করা যায়নি: ${m[1]}`);
  if ((m = trimmed.match(/^Reset code sent to (.+)\.$/)))
    return done(`রিসেট কোড পাঠানো হয়েছে ${m[1]}-এ।`);
  // Confirm-dialog templates (quoted tenant/store name captured raw)
  if ((m = trimmed.match(/^Sign in to "(.+)" as its owner for 15 minutes\? This is audited\.$/)))
    return done(`"${m[1]}"-এ মালিক হিসেবে ১৫ মিনিট সাইন ইন করবেন? এটি অডিট হয়।`);
  if ((m = trimmed.match(/^Soft-delete "(.+)"\? Data stays recoverable for 30 days, then the purge job removes it\.$/)))
    return done(`"${m[1]}" সফট-ডিলিট করবেন? ডেটা ৩০ দিন ফিরিয়ে আনা যাবে, তারপর পার্জ জব এটি সরিয়ে ফেলবে।`);
  if ((m = trimmed.match(/^Suspend "(.+)"\? The store stops immediately and the owner is emailed\.$/)))
    return done(`"${m[1]}" সাসপেন্ড করবেন? স্টোর সাথে সাথে বন্ধ হবে এবং মালিককে ইমেইল করা হবে।`);
  if ((m = trimmed.match(/^Reactivate "(.+)"\? The store and its subscription resume\.$/)))
    return done(`"${m[1]}" আবার চালু করবেন? স্টোর ও এর সাবস্ক্রিপশন আবার চলবে।`);
  if ((m = trimmed.match(/^Switch "(.+)" to (.+) v(\d+)(?: \((.+?)\))? at the next billing period(?: on (.+?))?\. Nothing changes until renewal\.$/)))
    return done(`"${m[1]}"-কে পরের বিলিং পিরিয়ডে${m[5] ? ` (${trDate(m[5])})` : ''} ${m[2]} v${m[3]}${m[4] ? ` (${trMoney(m[4])})` : ''}-এ বদলান। রিনিউয়াল পর্যন্ত কিছু বদলাবে না।`);
  if ((m = trimmed.match(/^Switch "(.+)" to (.+) v(\d+)(?: \((.+?)\))? immediately\. Unused paid days become credit and a new billing period starts\.$/)))
    return done(`"${m[1]}"-কে সাথে সাথে ${m[2]} v${m[3]}${m[4] ? ` (${trMoney(m[4])})` : ''}-এ বদলান। অব্যবহৃত পেইড দিন ক্রেডিট হবে এবং নতুন বিলিং পিরিয়ড শুরু হবে।`);
  if ((m = trimmed.match(/^Release the (.+) binding for "(.+)"\? The store's identity becomes claimable by another tenant and its webhooks stop resolving\. The tenant's store data is untouched\.$/)))
    return done(
      `"${m[2]}"-এর ${label(m[1])} বাইন্ডিং ছেড়ে দেবেন? স্টোরের পরিচয় অন্য টেন্যান্ট দাবি করতে পারবে এবং এর ওয়েবহুক রিজলভ হওয়া বন্ধ হবে। টেন্যান্টের স্টোর ডেটা অপরিবর্তিত থাকবে।`,
    );
  if ((m = trimmed.match(/^Detach "(.+)"\?$/))) return done(`"${m[1]}" ডিট্যাচ করবেন?`);
  if ((m = trimmed.match(/^Cancel scheduled "(.+)"\?$/)))
    return done(`শিডিউল করা "${m[1]}" বাতিল করবেন?`);
  // Confirm-gate bodies (2026-12-27 P0): price/date consequence
  // sentences; names, money and dates captured raw, money/dates
  // re-localised.
  if ((m = trimmed.match(/^Confirm "(.+)"\?$/)))
    return done(`"${m[1]}" কনফার্ম করবেন?`);
  if ((m = trimmed.match(/^(.+?) joins the billed subtotal from the next renewal — not retroactively\. Until then it stays free\.$/)))
    return done(`${translateString(m[1], dict)} পরের রিনিউয়াল থেকে বিল করা সাবটোটালে যোগ হবে — আগের তারিখ থেকে নয়। ততদিন ফ্রি থাকবে।`);
  if ((m = trimmed.match(/^Placeholder price: this is the flat seed price, not yet approved\. Confirming bills it as-is\.$/)))
    return done('প্লেসহোল্ডার দাম: এটি ফ্ল্যাট সিড দাম, এখনো অনুমোদিত নয়। কনফার্ম করলে এই দামেই বিল হবে।');
  if ((m = trimmed.match(/^Save pricing for "(.+)"\?$/)))
    return done(`"${m[1]}"-এর প্রাইসিং সেভ করবেন?`);
  if ((m = trimmed.match(/^This tenant pays (.+?) now\. After saving: (.+?)\. The new price applies from the next invoice\.$/)))
    return done(`এই টেন্যান্ট এখন ${translateString(m[1], dict)} দেয়। সেভের পরে: ${translateString(m[2], dict)}। নতুন দাম পরের ইনভয়েস থেকে কার্যকর হবে।`);
  if ((m = trimmed.match(/^The add-on \((.+?)\) stops billing immediately and its features and limits leave the tenant at once\.$/)))
    return done(`অ্যাড-অন (${translateString(m[1], dict)}) সাথে সাথে বিল বন্ধ হবে এবং এর ফিচার ও লিমিট টেন্যান্ট থেকে সাথে সাথে চলে যাবে।`);
  if ((m = trimmed.match(/^It never takes effect and is never billed \((.+?)\)\.$/)))
    return done(`এটি কখনো কার্যকর হবে না এবং কখনো বিল হবে না (${translateString(m[1], dict)})।`);
  if ((m = trimmed.match(/^Extend "(.+)" trial by (\d+) days?\? The trial then ends (.+?)\. No charge now; billing starts when the trial converts\.$/)))
    return done(`"${m[1]}"-এর ট্রায়াল ${m[2]} দিন বাড়াবেন? ট্রায়াল তখন ${trDate(m[3])} শেষ হবে। এখন কোনো চার্জ নেই; ট্রায়াল কনভার্ট হলে বিলিং শুরু হবে।`);
  if ((m = trimmed.match(/^Send a 6-digit reset code to (.+?)\? The owner can set a new password with it; the current password keeps working until they do\.$/)))
    return done(`${m[1]}-এ ৬-ডিজিটের রিসেট কোড পাঠাবেন? মালিক এটি দিয়ে নতুন পাসওয়ার্ড সেট করতে পারবেন; ততদিন বর্তমান পাসওয়ার্ড কাজ করবে।`);
  if ((m = trimmed.match(/^Restore "(.+)"\? Routing and the subscription resume(?:; next bill (.+?))?\.$/)))
    return done(`"${m[1]}" ফিরিয়ে আনবেন? রাউটিং ও সাবস্ক্রিপশন আবার চলবে${m[2] ? `; পরের বিল ${trDate(m[2])}` : ''}।`);
  if ((m = trimmed.match(/^Repair owner access for "(.+)" and set the owner password you entered\? The owner signs in with it immediately\.$/)))
    return done(`"${m[1]}"-এর মালিকের অ্যাক্সেস ঠিক করে আপনার দেওয়া পাসওয়ার্ড সেট করবেন? মালিক সাথে সাথে এটি দিয়ে সাইন ইন করবেন।`);
  if ((m = trimmed.match(/^Repair owner access for "(.+)"\? This creates\/relinks the owner account and organization so the owner can sign in\.$/)))
    return done(`"${m[1]}"-এর মালিকের অ্যাক্সেস ঠিক করবেন? এটি মালিকের অ্যাকাউন্ট ও অর্গানাইজেশন তৈরি/আবার লিংক করবে যাতে মালিক সাইন ইন করতে পারেন।`);
  if ((m = trimmed.match(/^Reactivate "(.+)"\? The store and its subscription resume; next bill (.+?)\.$/)))
    return done(`"${m[1]}" আবার চালু করবেন? স্টোর ও এর সাবস্ক্রিপশন আবার চলবে; পরের বিল ${trDate(m[2])}।`);
  if ((m = trimmed.match(/^The subscription cancels at the end of the current period \((.+?)\)\; the tenant keeps access until then and is not billed again\.$/)))
    return done(`সাবস্ক্রিপশন বর্তমান পিরিয়ডের শেষে (${trDate(m[1])}) বাতিল হবে; ততদিন টেন্যান্ট অ্যাক্সেস পাবেন এবং আর বিল হবে না।`);
  if ((m = trimmed.match(/^Cancels immediately — the tenant loses access now and no further period is billed\.$/)))
    return done('সাথে সাথে বাতিল হবে — টেন্যান্ট এখনই অ্যাক্সেস হারাবেন এবং আর কোনো পিরিয়ড বিল হবে না।');
  if ((m = trimmed.match(/^Invoice (.+?) for (\d[\d,]*) (SMS|emails)\. The (?:SMS|emails) land in the balance once the payment proof is approved\. Non-refundable\.$/)))
    return done(`${m[2]} ${m[3] === 'SMS' ? 'SMS' : 'ইমেইল'}-এর জন্য ${trMoney(m[1])} ইনভয়েস। পেমেন্ট প্রুফ অনুমোদিত হলে ব্যালান্সে যোগ হবে। রিফান্ড হবে না।`);
  if ((m = trimmed.match(/^Turn off (.+)\?$/)))
    return done(`${label(m[1])} বন্ধ করবেন?`);
  if ((m = trimmed.match(/^It disappears from the tenant admin and the backend blocks it, from the next registry refresh\. Turning it back on here restores it\.$/)))
    return done('পরের রেজিস্ট্রি রিফ্রেশ থেকে এটি টেন্যান্ট অ্যাডমিন থেকে অদৃশ্য হবে এবং ব্যাকএন্ড ব্লক করবে। এখান থেকে আবার চালু করলে ফিরে আসবে।');
  // Provisioning banner
  if ((m = trimmed.match(/^Provisioning failed at step "([^"]+)"(?:: (.*))? The store is not live yet — retry to resume\.$/s)))
    return done(
      `"${m[1]}" ধাপে প্রভিশনিং ব্যর্থ হয়েছে${m[2] ? `: ${m[2]}` : ''} স্টোর এখনো লাইভ নয় — আবার শুরু করতে রিট্রাই করুন।`,
    );
  if ((m = trimmed.match(/^Provisioning is (\w+) \(step: ([^)]+)\)\. The store becomes live once it succeeds\.$/)))
    return done(`প্রভিশনিং ${label(m[1])} (ধাপ: ${m[2]})। সফল হলেই স্টোর লাইভ হবে।`);
  // Add-on notices (name captured raw; pricing summary re-translated)
  if ((m = trimmed.match(/^(.+?) pricing saved for this tenant — (.+)\.$/)))
    return done(`${m[1]}-এর প্রাইসিং এই টেন্যান্টের জন্য সেভ হয়েছে — ${translateString(m[2], dict)}।`);
  if ((m = trimmed.match(/^(.+?) reset to the default price\.$/)))
    return done(`${m[1]} ডিফল্ট দামে রিসেট হয়েছে।`);
  if ((m = trimmed.match(/^(.+?) confirmed — it bills from the next renewal\.$/)))
    return done(`${m[1]} কনফার্ম হয়েছে — পরের রিনিউয়াল থেকে বিল হবে।`);
  if ((m = trimmed.match(/^Add-on "(.+)" detached\.$/)))
    return done(`অ্যাড-অন "${m[1]}" ডিট্যাচ করা হয়েছে।`);
  if ((m = trimmed.match(/^Scheduled add-on "(.+)" cancelled — it never took effect\.$/)))
    return done(`শিডিউল করা অ্যাড-অন "${m[1]}" বাতিল করা হয়েছে — এটি কখনো কার্যকর হয়নি।`);
  if ((m = trimmed.match(/^(\d[\d,]*) confirmed\. Failed: (.+) — they stay unconfirmed, retry them individually\.$/)))
    return done(`${m[1]}টি কনফার্ম হয়েছে। ব্যর্থ: ${m[2]} — সেগুলো আনকনফার্মড থাকবে, আলাদা আলাদা করে আবার চেষ্টা করুন।`);
  if ((m = trimmed.match(/^(\d[\d,]*) add-ons? confirmed — (.+?)\/month joins the billed subtotal from the next renewal\.$/)))
    return done(`${m[1]}টি অ্যাড-অন কনফার্ম হয়েছে — ${trMoney(m[2])}/মাস পরের রিনিউয়াল থেকে বিল করা সাবটোটালে যোগ হবে।`);
  if ((m = trimmed.match(/^Together (.+?)\/month\. They bill from the next renewal, not retroactively\.$/)))
    return done(`সব মিলিয়ে ${trMoney(m[1])}/মাস। এগুলো পরের রিনিউয়াল থেকে বিল হবে, আগের তারিখ থেকে নয়।`);
  if ((m = trimmed.match(/^Default (.+) \((from plan|from add-on)\)$/)))
    return done(`ডিফল্ট ${translateString(m[1], dict)} (${m[2] === 'from plan' ? 'প্ল্যান থেকে' : 'অ্যাড-অন থেকে'})`);
  if ((m = trimmed.match(/^Price \(([^)]+)\)(?: \/ (.+))?$/)))
    return done(`দাম (${m[1] === 'BDT' ? '৳' : m[1]})${m[2] ? ` / ${translateString(m[2], dict)}` : ''}`);
  if ((m = trimmed.match(/^Rate \/ unit \(([^)]+)\)$/)))
    return done(`রেট / ইউনিট (${m[1] === 'BDT' ? '৳' : m[1]})`);
  // Aria composites
  if ((m = trimmed.match(/^Collapse (.+)$/))) return done(`গুটিয়ে নিন: ${m[1]}`);
  if ((m = trimmed.match(/^Edit pricing for (.+)$/)))
    return done(`${m[1]}-এর প্রাইসিং এডিট করুন`);
  if ((m = trimmed.match(/^Override price for (.+)$/)))
    return done(`${m[1]}-এর দাম ওভাররাইড করুন`);
  if ((m = trimmed.match(/^Metered pricing for (.+)$/)))
    return done(`${m[1]}-এর মিটারড প্রাইসিং`);
  if ((m = trimmed.match(/^(\d+)% of recurring add-on value is billed, (\d+)% is unconfirmed trial pipeline$/)))
    return done(`রিকারিং অ্যাড-অন মূল্যের ${m[1]}% বিল হচ্ছে, ${m[2]}% আনকনফার্মড ট্রায়াল পাইপলাইন`);
  if ((m = trimmed.match(/^(.+?) for this tenant$/)))
    return done(`এই টেন্যান্টের জন্য ${label(m[1])}`);
  if ((m = trimmed.match(/^(.+?) override$/)))
    return done(`${label(m[1])} ওভাররাইড`);
  // Expiring-lot chip + effect/source composites (pricing card)
  if ((m = trimmed.match(/^(\d[\d,]*) on (.+)$/)) && /\d{4}/.test(m[2]))
    return done(`${m[1]}টি ${trDate(m[2])} তারিখে`);
  if ((m = trimmed.match(/^Limit increase: (.+)$/)))
    return done(`লিমিট বৃদ্ধি: ${m[1]}`);
  if ((m = trimmed.match(/^Unlocks (.+)$/))) return done(`আনলক করে ${m[1]}`);
  if ((m = trimmed.match(/^(One-time purchase|Add-on) \((.+)\)$/)))
    return done(`${m[1] === 'Add-on' ? 'অ্যাড-অন' : 'এককালীন কেনাকাটা'} (${m[2]})`);
  if ((m = trimmed.match(/^(\d[\d,]*) periods? at (.+)$/)))
    return done(`${m[1]} পিরিয়ড ${trMoney(m[2])}-তে`);
  if ((m = trimmed.match(/^Plan: (.+)$/))) return done(`প্ল্যান: ${m[1]}`);
  // Palette settings rows + audit action/entity labels ("Tenant ·
  // Created"): translate each segment word-by-word via the dictionary;
  // only when every word is known, so user data is never mangled.
  if (trimmed.includes(' · ')) {
    const segments = trimmed.split(' · ');
    const translated = segments.map((segment) => {
      const words = segment.split(' ');
      const mapped = words.map(
        (word) =>
          dict[word] ??
          SHELL_BN[word] ??
          // Identifier segment (build SHA, slug, version): passes
          // through Latin so "Staging · 2fc5456" still translates.
          (/^[A-Za-z0-9][A-Za-z0-9._-]*\d[A-Za-z0-9._-]*$/.test(word)
            ? word
            : undefined),
      );
      return mapped.every((word) => word !== undefined)
        ? mapped.join(' ')
        : null;
    });
    if (translated.every((segment) => segment !== null)) {
      return done(translated.join(' · '));
    }
    if (segments[0] === 'Settings' && segments.length === 2) {
      return done(`সেটিংস · ${label(segments[1]!)}`);
    }
  }
  // Trial chips: "14d trial" / "7d grace"
  if ((m = trimmed.match(/^(\d+)d (trial|grace)$/)))
    return done(`${m[1]} দিন ${m[2] === 'trial' ? 'ট্রায়াল' : 'গ্রেস'}`);
  // Clock suffixes in datetimes
  if ((m = trimmed.match(/^(.+?) (AM|PM)$/)) && /\d/.test(m[1]!))
    return done(`${trDate(m[1]!)} ${m[2] === 'AM' ? 'সকাল' : 'বিকেল'}`);
  let out = s;
  // Dates: 19 Dec 2026 / Dec 19, 2026
  out = out.replace(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/g, (m) => MONTHS[m] ?? m);
  out = out.replace(
    /\b(January|February|March|April|June|July|August|September|October|November|December)\b/g,
    (m) => MONTHS[m] ?? m,
  );
  out = out
    .replace(/\bjust now\b/gi, 'এইমাত্র')
    .replace(/(\d+)\s*(min|mins|minute|minutes)\s+ago\b/gi, '$1 মিনিট আগে')
    .replace(/(\d+)\s*(hr|hrs|hour|hours)\s+ago\b/gi, '$1 ঘণ্টা আগে')
    .replace(/(\d+)\s*(day|days)\s+ago\b/gi, '$1 দিন আগে')
    .replace(/\byesterday\b/gi, 'গতকাল')
    .replace(/\btoday\b/gi, 'আজ')
    .replace(/\btomorrow\b/gi, 'আগামীকাল')
    .replace(/Showing (\d[\d,]*)–(\d[\d,]*) of (\d[\d,]*)/g, '$3-এর মধ্যে $1–$2 দেখানো হচ্ছে')
    .replace(/(\d[\d,]*)\s+of\s+(\d[\d,]*)/g, '$2-এর মধ্যে $1')
    .replace(/\/mo\b/g, '/মাস')
    .replace(/\/yr\b/g, '/বছর')
    .replace(/\/month\b/g, '/মাস')
    .replace(/\/year\b/g, '/বছর')
    .replace(/\/day\b/g, '/দিন')
    .replace(/\/order\b/g, '/অর্ডার')
    .replace(/\/(week|period|email|sync|event)\b/g, (x) =>
      x === '/week' ? '/সপ্তাহ' : x === '/period' ? '/পিরিয়ড' : x === '/email' ? '/ইমেইল' : x === '/sync' ? '/সিঙ্ক' : '/ইভেন্ট',
    )
    .replace(/\/ (day|week|month|year|period)\b/g, (_x, u: string) =>
      `/ ${{ day: 'দিন', week: 'সপ্তাহ', month: 'মাস', year: 'বছর', period: 'পিরিয়ড' }[u]}`,
    )
    .replace(/\bevery (\d[\d,]*) days?\b/g, 'প্রতি $1 দিনে')
    .replace(/\bafter (\d[\d,]*) included\b/g, '$1 অন্তর্ভুক্তের পরে')
    .replace(/\bper month\b/gi, 'প্রতি মাসে')
    .replace(/\bper year\b/gi, 'প্রতি বছরে')
    .replace(/\bper day\b/gi, 'প্রতি দিনে')
    .replace(/\bLoad more\b/g, 'আরও লোড করুন')
    // Plural / count patterns: "5 item(s)", "5 items", "1 item" — the
    // dictionary only holds exact strings, so interpolated counts fell
    // back to English (audit 2026-12-26). Bangla uses the same form for
    // singular and plural after a numeral.
    .replace(/(\d[\d,]*)\s+item\(s\)/gi, '$1টি আইটেম')
    .replace(/(\d[\d,]*)\s+items?\b/gi, '$1টি আইটেম')
    .replace(/(\d[\d,]*)\s+tenants?\b/gi, '$1টি টেন্যান্ট')
    .replace(/(\d[\d,]*)\s+invoices?\b/gi, '$1টি ইনভয়েস')
    .replace(/(\d[\d,]*)\s+subscriptions?\b/gi, '$1টি সাবস্ক্রিপশন')
    .replace(/(\d[\d,]*)\s+versions?\b/gi, '$1টি ভার্সন')
    .replace(/(\d[\d,]*)\s+days?\b/gi, '$1 দিন')
    .replace(/(\d[\d,]*)\s+months?\b/gi, '$1 মাস')
    .replace(/(\d[\d,]*)\s+lines?\b/gi, '$1 লাইন')
    .replace(/(\d[\d,]*)\s+selected\b/gi, '$1টি সিলেক্ট করা')
    .replace(/(\d[\d,]*)\s+users?\b/gi, '$1টি ইউজার')
    .replace(/(\d[\d,]*)\s+features?\b/gi, '$1টি ফিচার')
    .replace(/(\d[\d,]*)\s+add-ons?\b/gi, '$1টি অ্যাড-অন')
    .replace(/(\d[\d,]*)\s+domains?\b/gi, '$1টি ডোমেইন')
    .replace(/(\d[\d,]*)\s+plans?\b/gi, '$1টি প্ল্যান')
    .replace(/(\d[\d,]*)\s+coupons?\b/gi, '$1টি কুপন')
    .replace(/(\d[\d,]*)\s+leads?\b/gi, '$1টি লিড')
    .replace(/(\d[\d,]*)\s+payments?\b/gi, '$1টি পেমেন্ট')
    .replace(/(\d[\d,]*)\s+orders?\b/gi, '$1টি অর্ডার')
    .replace(/(\d[\d,]*)\s+products?\b/gi, '$1টি প্রোডাক্ট')
    .replace(/(\d[\d,]*)\s+customers?\b/gi, '$1টি কাস্টমার')
    .replace(/(\d[\d,]*)\s+rows?\b/gi, '$1টি রো')
    .replace(/(\d[\d,]*)\s+results?\b/gi, '$1টি রেজাল্ট')
    .replace(/(\d[\d,]*)\s+years?\b/gi, '$1 বছর')
    .replace(/(\d[\d,]*)\s+hours?\b/gi, '$1 ঘণ্টা')
    .replace(/(\d[\d,]*)\s+minutes?\b/gi, '$1 মিনিট')
    .replace(/(\d[\d,]*)\s+seconds?\b/gi, '$1 সেকেন্ড')
    // Currency: BDT and ৳ mixed in the same cards; normalise to ৳.
    .replace(/\bBDT\s?(?=[\d-])/g, '৳ ')
    .replace(/\(BDT\)/g, '(৳)')
    .replace(/\bBDT\b/g, '৳')
    // Interval / limit words inside composite strings ("v2 · Monthly",
    // "Products 10 · Staff 5") never exact-match the dictionary.
    .replace(/\bMonthly\b/g, 'মাসিক')
    .replace(/\bYearly\b/g, 'বাৎসরিক')
    .replace(/\bWeekly\b/g, 'সাপ্তাহিক')
    .replace(/\bDaily\b/g, 'দৈনিক')
    .replace(/\bOne-time\b/g, 'এককালীন')
    .replace(/\bone-time\b/g, 'এককালীন')
    .replace(/\bStaff users\b/g, 'স্টাফ ইউজার')
    .replace(/\bOrders per month\b/g, 'মাসে অর্ডার')
    .replace(/\bMedia storage \(MB\)/g, 'মিডিয়া স্টোরেজ (MB)')
    .replace(/\bWooCommerce stores\b/g, 'WooCommerce স্টোর')
    .replace(/\bShopify stores\b/g, 'Shopify স্টোর')
    .replace(/\bCustom stores\b/g, 'কাস্টম স্টোর')
    .replace(/\bCourier accounts per courier\b/g, 'প্রতি কুরিয়ারে কুরিয়ার অ্যাকাউন্ট')
    .replace(/\bWarehouses\b/g, 'ওয়্যারহাউস')
    .replace(/\bProducts\b/g, 'প্রোডাক্ট')
    .replace(/\bStaff\b/g, 'স্টাফ')
    .replace(/\bOrders\b/g, 'অর্ডার')
    .replace(/\bat risk\b/g, 'ঝুঁকিতে')
    .replace(/\bbilled\b/g, 'বিল করা')
    .replace(/\bover limit\b/g, 'লিমিটের উপরে')
    .replace(/\bnear limit\b/g, 'লিমিটের কাছাকাছি')
    .replace(/(\d[\d,]*) credit balances? low\b/g, '$1টি ক্রেডিট ব্যালান্স কম')
    .replace(/(\d[\d,]*) features? match\./g, '$1টি ফিচার মিলেছে।')
    .replace(/\bplan says\b/g, 'প্ল্যানে আছে')
    .replace(/\bEffective:/g, 'কার্যকর:')
    .replace(/\bCurrently blocked:/g, 'বর্তমানে ব্লক করা:')
    .replace(/\bTogether\b/g, 'সব মিলিয়ে')
    .replace(/\btrial unconfirmed\b/g, 'ট্রায়াল আনকনফার্মড')
    .replace(/\bunconfirmed\b/g, 'আনকনফার্মড')
    .replace(/\(currency unknown\)/g, '(কারেন্সি জানা নেই)')
    // TLS / domain health composites ("Healthy 0/1", "Issues 1").
    .replace(/\bTLS healthy\b/gi, 'TLS ঠিক আছে')
    .replace(/\bTLS pending\b/gi, 'TLS পেন্ডিং')
    .replace(/\bTLS not issued\b/gi, 'TLS ইস্যু করা হয়নি')
    .replace(/\bHealthy\b/g, 'ঠিক আছে')
    .replace(/\bNot issued yet\b/g, 'এখনো ইস্যু করা হয়নি')
    .replace(/(\d[\d,]*)\s+issues?\b/gi, '$1টি সমস্যা')
    .replace(/\bIssues\b/g, 'সমস্যা');
  return bnNumerals(out);
}

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'CODE', 'PRE', 'TEXTAREA', 'NOSCRIPT']);
const ATTRS = ['placeholder', 'title', 'aria-label', 'alt'] as const;

/** DOM translation layer: every page renders English source strings; in
 *  Bangla mode text nodes + placeholder/title/aria-label/alt attributes are
 *  swapped via the dictionary, and a MutationObserver keeps new content
 *  (route changes, dialogs, toasts, async data labels) translated.
 *  Originals are remembered so switching back to English restores exactly.
 *  User data is protected: input/textarea values are never touched, and
 *  anything under [data-no-translate] is skipped. */
function startDomTranslation(dict: Record<string, string>): () => void {
  const originals = new WeakMap<Text, string>();
  const attrOriginals = new WeakMap<Element, Map<string, string>>();
  let stopped = false;

  const translateText = (node: Text) => {
    const parent = node.parentElement;
    if (!parent || SKIP_TAGS.has(parent.tagName) || parent.closest('[data-no-translate]')) return;
    const current = node.nodeValue ?? '';
    if (!current.trim()) return;
    const original = originals.get(node);
    // React re-rendered this node with fresh English: treat as new original.
    const source = original !== undefined && current === translateString(original, dict) ? original : current;
    const translated = translateString(source, dict);
    if (translated !== current) {
      originals.set(node, source);
      node.nodeValue = translated;
    } else if (original !== undefined && current !== original) {
      originals.set(node, current);
    }
  };

  const translateAttrs = (el: Element) => {
    if (el.closest('[data-no-translate]')) return;
    for (const attr of ATTRS) {
      const current = el.getAttribute(attr);
      if (!current || !current.trim()) continue;
      let map = attrOriginals.get(el);
      const original = map?.get(attr);
      const source = original !== undefined && current === translateString(original, dict) ? original : current;
      const translated = translateString(source, dict);
      if (translated !== current) {
        if (!map) { map = new Map(); attrOriginals.set(el, map); }
        map.set(attr, source);
        el.setAttribute(attr, translated);
      }
    }
  };

  const walk = (root: Node) => {
    if (root.nodeType === Node.TEXT_NODE) { translateText(root as Text); return; }
    if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let n: Node | null;
    while ((n = walker.nextNode())) {
      if (n.nodeType === Node.TEXT_NODE) translateText(n as Text);
      else translateAttrs(n as Element);
    }
    if (root.nodeType === Node.ELEMENT_NODE) translateAttrs(root as Element);
  };

  walk(document.body);
  const observer = new MutationObserver((mutations) => {
    if (stopped) return;
    observer.disconnect();
    for (const m of mutations) {
      if (m.type === 'characterData') translateText(m.target as Text);
      else if (m.type === 'attributes') translateAttrs(m.target as Element);
      else m.addedNodes.forEach(walk);
    }
    if (!stopped) observe();
  });
  const observe = () => observer.observe(document.body, {
    subtree: true, childList: true, characterData: true,
    attributes: true, attributeFilter: [...ATTRS],
  });
  observe();

  return () => {
    stopped = true;
    observer.disconnect();
    // Restore English exactly.
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let n: Node | null;
    while ((n = walker.nextNode())) {
      if (n.nodeType === Node.TEXT_NODE) {
        const original = originals.get(n as Text);
        if (original !== undefined) (n as Text).nodeValue = original;
      } else {
        const map = attrOriginals.get(n as Element);
        if (map) for (const [attr, value] of map) (n as Element).setAttribute(attr, value);
      }
    }
  };
}

const Ctx = createContext<{ lang: Lang; setLang: (l: Lang) => void; t: (s: string) => string }>({
  lang: 'en', setLang: () => {}, t: (s) => s,
});

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(() => {
    try { return localStorage.getItem(KEY) === 'bn' ? 'bn' : 'en'; } catch { return 'en'; }
  });
  const [dict, setDict] = useState<Record<string, string> | null>(null);
  const setLang = useCallback((l: Lang) => {
    setLangState(l);
    try { localStorage.setItem(KEY, l); } catch { /* private mode */ }
  }, []);

  useEffect(() => {
    document.documentElement.lang = lang === 'bn' ? 'bn' : 'en';
    document.documentElement.dataset.lang = lang;
  }, [lang]);

  useEffect(() => {
    if (lang !== 'bn') return;
    let stop: (() => void) | undefined;
    let cancelled = false;
    import('./bn-dict').then(({ BN_DICT }) => {
      if (cancelled) return;
      setDict(BN_DICT);
      stop = startDomTranslation(BN_DICT);
    }).catch(() => { /* shell dictionary still applies via t() */ });
    return () => { cancelled = true; stop?.(); };
  }, [lang]);

  const t = useCallback(
    (s: string) => (lang === 'bn' ? translateString(s, dict ?? {}) : s),
    [lang, dict],
  );
  return <Ctx.Provider value={{ lang, setLang, t }}>{children}</Ctx.Provider>;
}
export const useLanguage = () => useContext(Ctx);
