import { describe, expect, it } from 'vitest';
import { translateString } from './i18n';
import { BN_DICT } from './bn-dict';

describe('console Bangla dictionary', () => {
  it('covers thousands of page strings', () => {
    expect(Object.keys(BN_DICT).length).toBeGreaterThan(4000);
  });
  it('translates exact UI strings', () => {
    expect(translateString('Save', BN_DICT)).not.toBe('Save');
    expect(translateString('Tenants', BN_DICT)).toBe('টেন্যান্ট');
  });
  it('preserves surrounding whitespace', () => {
    expect(translateString('  Tenants ', BN_DICT)).toBe('  টেন্যান্ট ');
  });
  it('translates date and relative patterns', () => {
    expect(translateString('19 Dec 2026', BN_DICT)).toContain('ডিসে');
    expect(translateString('5 minutes ago', BN_DICT)).toBe('৫ মিনিট আগে');
    expect(translateString('3 of 10', BN_DICT)).toBe('১০-এর মধ্যে ৩');
  });
  it('translates plural/count patterns', () => {
    expect(translateString('5 item(s)', BN_DICT)).toBe('৫টি আইটেম');
    expect(translateString('1 item', BN_DICT)).toBe('১টি আইটেম');
    expect(translateString('3 tenants', BN_DICT)).toBe('৩টি টেন্যান্ট');
    expect(translateString('Showing 1–10 of 25', BN_DICT)).toContain('২৫');
  });
  it('normalises BDT to ৳ and translates composite interval/limit words', () => {
    expect(translateString('BDT0', BN_DICT)).toBe('৳ ০');
    expect(translateString('Fee (BDT, empty = unchanged)', BN_DICT)).toContain('(৳,');
    expect(translateString('v2 · Monthly', BN_DICT)).toBe('v2 · মাসিক');
    expect(translateString('Products 10 · Staff 5', BN_DICT)).toBe('প্রোডাক্ট ১০ · স্টাফ ৫');
  });
  it('translates TLS/health composites and the search placeholder', () => {
    expect(translateString('Healthy 0/1', BN_DICT)).toBe('ঠিক আছে ০/১');
    expect(translateString('TLS not issued — HTTPS may fail', BN_DICT)).toContain('TLS ইস্যু করা হয়নি');
    expect(translateString('Search tenants, users, invoices…', BN_DICT)).not.toContain('Search');
  });
  it('translates Lane A error/empty strings and load-error pattern', () => {
    expect(translateString('This page could not be displayed', BN_DICT)).not.toContain('page');
    expect(translateString('Unnamed tenant', BN_DICT)).toBe('নামহীন টেন্যান্ট');
    expect(translateString('Unknown action', BN_DICT)).toBe('অজানা অ্যাকশন');
    const msg = translateString(
      'Users could not be loaded. The server returned an internal error (500). Retry in a moment; if it persists, the backend endpoint needs attention.',
      BN_DICT,
    );
    expect(msg).toContain('লোড করা যায়নি');
    expect(msg).toContain('৫০০');
    expect(msg).not.toContain('could not be loaded');
  });
  it('leaves unknown user data untouched', () => {
    expect(translateString('Panjabi Club', BN_DICT)).toBe('Panjabi Club');
  });
});

describe('tenant-detail BN fix (2026-12-27)', () => {
  const t = (s: string) => translateString(s, BN_DICT);
  it('reported strings: offline note, need attention, Staff users, TLS', () => {
    expect(
      t('The store is offline while suspended. Reactivating resumes the store and its subscription.'),
    ).toBe('সাসপেন্ড থাকা অবস্থায় স্টোর অফলাইন থাকে। আবার চালু করলে স্টোর ও সাবস্ক্রিপশন চলতে শুরু করবে।');
    expect(t('3 items need attention')).toBe('৩টি বিষয়ে মনোযোগ দরকার');
    expect(t('1 item need attention')).toBe('১টি বিষয়ে মনোযোগ দরকার');
    expect(t('Staff users is over its limit.')).toBe('স্টাফ ইউজার লিমিটের উপরে।');
    expect(t('shop.example.com TLS not issued — HTTPS may fail for customers.')).toContain('ইস্যু করা হয়নি');
    expect(t('shop.example.com TLS Pending — HTTPS not ready yet.')).toContain('পেন্ডিং');
    expect(t('Reactivating…')).toBe('আবার চালু হচ্ছে…');
  });
  it('derived-state details + static labels', () => {
    expect(t('This tenant is soft-deleted. Restore it to bring the store back.')).toContain('সফট-ডিলিট');
    expect(t('The subscription is cancelled and the paid period has ended.')).toContain('বাতিল');
    expect(t('The store is offline. Reactivate to resume the store and its subscription.')).toContain('অফলাইন');
    expect(t('Activity type')).toBe('অ্যাক্টিভিটির ধরন');
    expect(t('Feature groups')).toBe('ফিচার গ্রুপ');
    expect(t('Issued')).toBe('ইস্যু হয়েছে');
    expect(t('Issuing')).toBe('ইস্যু হচ্ছে');
    expect(t('Subdomain')).toBe('সাবডোমেইন');
    expect(t('Primary')).toBe('প্রাইমারি');
    expect(t('Redirect')).toBe('রিডাইরেক্ট');
    expect(t(' — low')).toBe(' — কম');
    expect(t('Expiring soon:')).toContain('মেয়াদ');
    expect(t('1,000 (currency unknown)')).toBe('১,০০০ (কারেন্সি জানা নেই)');
    expect(t('Amount (BDT)')).toBe('পরিমাণ (৳)');
    expect(t('No WooCommerce, Shopify or custom-bridge store is bound to this tenant. Bindings appear here once the tenant connects one.')).toContain('যুক্ত নেই');
    expect(t('Pick a one-time fee from the plan')).toContain('এককালীন');
    expect(t('Enter a per-order rate of 0 or more')).toContain('প্রতি অর্ডারে');
  });
  it('trial / period / next-bill family', () => {
    expect(t('Trial ended 19 Dec 2026')).toContain('ট্রায়াল শেষ হয়েছে');
    expect(t('Trial ended 19 Dec 2026.')).toContain('।');
    expect(t('Trial ends today · 19 Dec 2026')).toContain('আজ শেষ হবে');
    expect(t('Trial ends tomorrow · 20 Dec 2026')).toContain('আগামীকাল শেষ হবে');
    expect(t('Trial ends in 5 days · 24 Dec 2026')).toContain('৫ দিনে শেষ হবে');
    expect(t('· Period ended 19 Dec 2026')).toContain('পিরিয়ড শেষ');
    expect(t('· Next bill 19 Jan 2027')).toContain('পরের বিল');
    expect(t('next 19 Jan 2027')).toContain('পরের');
    expect(t('At period end (19 Jan 2027)')).toContain('পিরিয়ড শেষে');
    expect(t('Change scheduled for 19 Jan 2027')).toContain('শিডিউল করা হয়েছে');
    expect(t(' since 19 Dec 2026')).toContain('থেকে');
  });
  it('invoices / attention metrics', () => {
    expect(t('2 open invoices · ৳ 1,000 due.')).toBe('২টি খোলা ইনভয়েস · ৳ ১,০০০ বাকি।');
    expect(t('2 open invoices · next 19 Jan 2027')).toContain('খোলা ইনভয়েস');
    expect(t('4 invoices, 3 payments — check Billing.')).toContain('বিলিং দেখুন');
    expect(t('SMS credits exhausted — 0 left. Top up or raise the limit.')).toContain('শেষ');
    expect(t('Email credits almost out — 5 left.')).toContain('প্রায় শেষ');
    expect(t('Products running low — 5 left.')).toContain('প্রোডাক্ট কমে আসছে');
    expect(t('Products is near its limit.')).toContain('কাছাকাছি');
    expect(t('2 trial add-ons unconfirmed · ৳ 1,000/month pipeline at risk when the trial ends.')).toContain('ঝুঁকিতে');
  });
  it('TLS summary label + detail counts', () => {
    expect(t('TLS healthy 1/1')).toBe('TLS ঠিক আছে ১/১');
    expect(t('healthy 0/1')).toBe('ঠিক আছে ০/১');
    expect(t('issuing 0/2')).toBe('ইস্যু হচ্ছে ০/২');
    expect(t('not issued 0/1')).toBe('ইস্যু করা হয়নি ০/১');
    expect(t('TLS failed 0/1')).toBe('TLS ব্যর্থ ০/১');
    expect(t('1 domain still issuing — HTTPS is not ready there yet.')).toContain('ইস্যু হচ্ছে');
    expect(t('2 domains without working HTTPS — first: shop.example.com.')).toContain('প্রথমটি');
    expect(t('HTTPS is serving on every domain.')).toContain('HTTPS চলছে');
  });
  it('date-prefixed + confirm/select family', () => {
    expect(t('Starts 19 Jan 2027')).toContain('শুরু হবে');
    expect(t('Ended 19 Dec 2026')).toContain('শেষ হয়েছে');
    expect(t('Since 19 Dec 2026')).toContain('থেকে');
    expect(t('Granted 19 Dec 2026')).toContain('দেওয়া হয়েছে');
    expect(t('Last collected 19 Dec 2026, 14:30')).toContain('সর্বশেষ সংগ্রহ');
    expect(t('Confirm 3 trial add-ons?')).toContain('কনফার্ম করবেন');
    expect(t('Confirm 3 add-ons')).toContain('অ্যাড-অন কনফার্ম');
    expect(t('Confirm 4')).toBe('৪টি কনফার্ম করুন');
    expect(t('Select Custom Domain for bulk confirm')).toContain('বাল্ক কনফার্মের জন্য');
    expect(t('Select all unconfirmed (4)')).toContain('সব আনকনফার্মড বাছুন');
  });
  it('override / balance / invoice notices', () => {
    expect(t('Products override saved. The tenant registry was refreshed immediately.')).toContain('ওভাররাইড সেভ হয়েছে');
    expect(t('Products override cleared; the plan value applies again.')).toContain('মুছে গেছে');
    expect(t('Per-order rate override removed — the plan value applies again.')).toContain('সরানো হয়েছে');
    expect(t('Balance adjusted by +100 SMS (now 1,100).')).toContain('ব্যালান্স');
    expect(t('Top-up invoice INV-1 created for 1,000 SMS. The SMS land in the balance once the payment proof is approved.')).toContain('টপ-আপ ইনভয়েস INV-1');
    expect(t('Deposit invoice INV-2 created — tenant pays it to activate held deposit.')).toContain('ডিপোজিট ইনভয়েস INV-2');
    expect(t('Media retention override saved: 45 days.')).toContain('৪৫ দিন');
    expect(t('Operator ab12cd34')).toBe('অপারেটর ab12cd34');
    expect(t('Reset code sent to owner@example.com.')).toContain('রিসেট কোড');
  });
  it('plan composites + KPI/summary fragments', () => {
    expect(t('v2 · Weekly')).toBe('v2 · সাপ্তাহিক');
    expect(t('v2 · Daily')).toBe('v2 · দৈনিক');
    expect(t('৳ 500 one-time')).toBe('৳ ৫০০ এককালীন');
    expect(t('/month · 3 attached')).toContain('যুক্ত');
    expect(t('/month at risk · 2 unconfirmed')).toContain('ঝুঁকিতে');
    expect(t('3 billed · 2 trial unconfirmed')).toContain('বিল করা');
    expect(t('5 invoices total')).toContain('ইনভয়েস মোট');
    expect(t('2 sync errors')).toContain('সিঙ্ক এরর');
    expect(t('3 capped')).toContain('ক্যাপ করা');
    expect(t('2 unlimited: Staff users, Products')).toContain('স্টাফ ইউজার');
    expect(t('1 over limit')).toContain('লিমিটের উপরে');
    expect(t('1 near limit')).toContain('কাছাকাছি');
    expect(t('2 credit balances low')).toContain('ক্রেডিট ব্যালান্স কম');
    expect(t('Unlimited limits (2) — set an override to cap one')).toContain('আনলিমিটেড লিমিট (২)');
    expect(t('7 features match.')).toBe('৭টি ফিচার মিলেছে।');
    expect(t('Staff users 5 · Products 10')).toContain('স্টাফ ইউজার ৫');
  });
  it('confirm dialogs + provisioning + add-on notices', () => {
    expect(t('Sign in to "Panjabi Club" as its owner for 15 minutes? This is audited.')).toContain('Panjabi Club');
    expect(t('Soft-delete "Panjabi Club"? Data stays recoverable for 30 days, then the purge job removes it.')).toContain('সফট-ডিলিট করবেন');
    expect(t('Suspend "Panjabi Club"? The store stops immediately and the owner is emailed.')).toContain('সাসপেন্ড করবেন');
    expect(t('Reactivate "Panjabi Club"? The store and its subscription resume.')).toContain('আবার চালু করবেন');
    expect(t('Switch "Panjabi Club" to Growth v2 at the next billing period. Nothing changes until renewal.')).toContain('Growth v2');
    expect(t('Switch "Panjabi Club" to Growth v2 immediately. Unused paid days become credit and a new billing period starts.')).toContain('সাথে সাথে');
    expect(t('Release the WooCommerce binding for "shop.example.com"? The store\'s identity becomes claimable by another tenant and its webhooks stop resolving. The tenant\'s store data is untouched.')).toContain('বাইন্ডিং ছেড়ে দেবেন');
    expect(t('Provisioning failed at step "seed" The store is not live yet — retry to resume.')).toContain('প্রভিশনিং ব্যর্থ');
    expect(t('Provisioning is running (step: seed). The store becomes live once it succeeds.')).toContain('প্রভিশনিং');
    expect(t('Custom Domain pricing saved for this tenant — ৳ 500 / month.')).toContain('প্রাইসিং এই টেন্যান্টের জন্য সেভ হয়েছে');
    expect(t('Custom Domain reset to the default price.')).toContain('রিসেট হয়েছে');
    expect(t('Custom Domain confirmed — it bills from the next renewal.')).toContain('কনফার্ম হয়েছে');
    expect(t('Add-on "Custom Domain" detached.')).toContain('ডিট্যাচ করা হয়েছে');
    expect(t('Scheduled add-on "Custom Domain" cancelled — it never took effect.')).toContain('বাতিল করা হয়েছে');
    expect(t('Together ৳ 1,000/month. They bill from the next renewal, not retroactively.')).toContain('সব মিলিয়ে');
  });
  it('add-on pricing units + aria composites', () => {
    expect(t('৳ 500 / every 30 days')).toContain('প্রতি ৩০ দিনে');
    expect(t('৳ 500 / week')).toContain('/ সপ্তাহ');
    expect(t('৳ 500 / period')).toContain('/ পিরিয়ড');
    expect(t('৳ 500 / month + ৳ 2/order after 100 included')).toContain('১০০ অন্তর্ভুক্তের পরে');
    expect(t('৳ 2/email')).toContain('/ইমেইল');
    expect(t('৳ 2/sync')).toContain('/সিঙ্ক');
    expect(t('৳ 2/event')).toContain('/ইভেন্ট');
    expect(t('Collapse Custom Domain')).toContain('গুটিয়ে নিন');
    expect(t('Edit pricing for Custom Domain')).toContain('প্রাইসিং এডিট করুন');
    expect(t('Override price for Custom Domain')).toContain('ওভাররাইড করুন');
    expect(t('Metered pricing for Custom Domain')).toContain('মিটারড প্রাইসিং');
    expect(t('Staff users override')).toBe('স্টাফ ইউজার ওভাররাইড');
    expect(t('55% of recurring add-on value is billed, 45% is unconfirmed trial pipeline')).toContain('৫৫%');
    expect(t('Redirects to main')).toContain('রিডাইরেক্ট করে');
    expect(t('Needs Admin HR')).toContain('দরকার');
    expect(t('Remove image 1')).toContain('সরান');
    expect(t('Could not load the feature catalogue: boom')).toContain('ফিচার ক্যাটালগ লোড করা যায়নি');
    expect(t('SMS rate could not be loaded: boom')).toContain('SMS রেট লোড করা যায়নি');
    expect(t('plan says')).toBe('প্ল্যানে আছে');
    expect(t('Effective:')).toBe('কার্যকর:');
    expect(t('Currently blocked:')).toBe('বর্তমানে ব্লক করা:');
  });
});

describe('cycle-10 BN: numerals, audit labels, palette settings', () => {
  const t = (s: string) => translateString(s, BN_DICT);
  it('BN numerals in Bangla strings, Latin kept in identifiers', () => {
    expect(t('535')).toBe('৫৩৫');
    expect(t('19 Dec 2026')).toBe('১৯ ডিসে ২০২৬');
    expect(t('INV-2026-001')).toBe('INV-2026-001');
    expect(t('Panjabi Club')).toBe('Panjabi Club');
    expect(t('Showing 1–10 of 25')).toBe('২৫-এর মধ্যে ১–১০ দেখানো হচ্ছে');
  });
  it('audit action/entity segment labels translate', () => {
    expect(t('Tenant · Created')).toBe('টেন্যান্ট · তৈরি হয়েছে');
    expect(t('Tls · Renewed')).toContain('রিনিউ');
    expect(t('Settings · OAuth')).toBe('সেটিংস · OAuth');
    expect(t('Past due')).toBe('বকেয়া');
  });
  it('trial chips and clock suffixes', () => {
    expect(t('14d trial')).toBe('১৪ দিন ট্রায়াল');
    expect(t('Unsaved changes')).toBe('আনসেভড পরিবর্তন');
  });
});

describe('Lane C BN sweep (console)', () => {
  const t = (s: string) => translateString(s, BN_DICT);
  it('raw enums humanise to Bangla; unknown enums stay raw', () => {
    expect(t('past_due')).toContain('বকেয়া');
    expect(t('PENDING_PAYMENT')).toBe('পেমেন্ট পেন্ডিং');
    expect(t('some_custom_value_xyz')).toBe('some_custom_value_xyz');
  });
  it('count patterns cover users/features/add-ons/domains with BN numerals', () => {
    expect(t('5 users')).toBe('৫টি ইউজার');
    expect(t('12 features')).toBe('১২টি ফিচার');
    expect(t('3 add-ons')).toBe('৩টি অ্যাড-অন');
    expect(t('2 domains')).toBe('২টি ডোমেইন');
  });
  it('residual sentences are Bangla', () => {
    expect(t('Deleted tenant')).toBe('মুছে ফেলা টেন্যান্ট');
    expect(t('Danger zone')).toBe('ডেঞ্জার জোন');
    expect(t('Read-only for your role')).not.toMatch(/[A-Za-z]/);
    expect(t('MFA setup is required for this account and cannot be skipped.')).toContain('MFA');
  });
  it('user data untouched', () => {
    expect(t('Panjabi Club')).toBe('Panjabi Club');
    expect(t('INV-2026-001')).toBe('INV-2026-001');
  });
});

describe('BN digit policy in mixed strings (§15)', () => {
  const t = (s: string) => translateString(s, BN_DICT);
  it('converts quantities beside a Latin tenant name', () => {
    expect(t('ZAMMAM-এর জন্য ৳ 1,500 বাকি')).toBe('ZAMMAM-এর জন্য ৳ ১,৫০০ বাকি');
    expect(t('ব্যবহার 33%')).toBe('ব্যবহার ৩৩%');
  });
  it('keeps identifiers Latin', () => {
    expect(t('ইনভয়েস INV-1042')).toBe('ইনভয়েস INV-1042');
    expect(t('v2 · মাসিক')).toBe('v2 · মাসিক');
    expect(t('হোস্ট tenant1.faah.net')).toBe('হোস্ট tenant1.faah.net');
  });
  it('translates the build stamp environment, SHA stays Latin', () => {
    expect(t('Staging · 2fc5456')).toBe('স্টেজিং · 2fc5456');
    expect(t('Production · 2fc5456')).toBe('প্রোডাকশন · 2fc5456');
  });
});
