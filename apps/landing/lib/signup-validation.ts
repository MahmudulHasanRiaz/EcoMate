export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$/;

// Kept in sync with the platform's tenant-host resolver. The server is
// authoritative; this is instant client-side feedback only.
export const RESERVED_SLUGS = new Set([
  'www',
  'api',
  'saas',
  'console',
  'admin',
  'app',
  'status',
  'docs',
  'mail',
  'webhooks',
  'cname',
  'support',
  'blog',
]);

export function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 30)
    .replace(/-+$/, '');
}

export type FieldErrors = Record<string, string>;
export type SignupLocale = 'en' | 'bn';

/**
 * Every message in exactly one language: the BN surface never shows an
 * English error and vice versa (Boss rule — languages are never mixed
 * on one surface). Loanwords are transliterated into Bangla script.
 */
const MESSAGES = {
  en: {
    tenantNameRequired: 'Enter your store name.',
    tenantNameTooLong: 'Keep the store name under 80 characters.',
    slugFormat:
      'Use 3–30 lowercase letters, numbers or hyphens (no leading/trailing hyphen).',
    slugReserved: 'This store address is reserved. Choose another.',
    emailInvalid: 'Enter a valid email address.',
    passwordTooShort: 'Use at least 12 characters.',
    passwordTooLong: 'Keep the password under 72 characters.',
    passwordMismatch: 'Passwords do not match.',
    phoneInvalid: 'Enter a valid Bangladesh mobile number, e.g. 01700 000000.',
    acceptTerms: 'Accept the terms to continue.',
  },
  bn: {
    tenantNameRequired: 'আপনার স্টোরের নাম দিন।',
    tenantNameTooLong: 'স্টোরের নাম ৮০ অক্ষরের মধ্যে রাখুন।',
    slugFormat:
      '৩–৩০টি ছোট হাতের ইংরেজি অক্ষর, সংখ্যা বা হাইফেন ব্যবহার করুন (শুরুতে বা শেষে হাইফেন নয়)।',
    slugReserved: 'এই স্টোর ঠিকানাটি সংরক্ষিত। অন্য একটি বেছে নিন।',
    emailInvalid: 'সঠিক ইমেইল ঠিকানা দিন।',
    passwordTooShort: 'কমপক্ষে ১২টি অক্ষর ব্যবহার করুন।',
    passwordTooLong: 'পাসওয়ার্ড ৭২ অক্ষরের মধ্যে রাখুন।',
    passwordMismatch: 'দুটি পাসওয়ার্ড মিলছে না।',
    phoneInvalid: 'সঠিক বাংলাদেশি মোবাইল নম্বর দিন, যেমন ০১৭০০ ০০০০০০।',
    acceptTerms: 'এগিয়ে যেতে শর্তে সম্মতি দিন।',
  },
} as const;

export function validateStoreStep(
  input: {
    tenantName: string;
    slug: string;
  },
  locale: SignupLocale = 'en',
): FieldErrors {
  const m = MESSAGES[locale];
  const errors: FieldErrors = {};
  const name = input.tenantName.trim();
  if (name.length < 2) errors.tenantName = m.tenantNameRequired;
  if (name.length > 80) errors.tenantName = m.tenantNameTooLong;

  const slug = input.slug.trim().toLowerCase();
  if (!SLUG_PATTERN.test(slug)) {
    errors.slug = m.slugFormat;
  } else if (RESERVED_SLUGS.has(slug)) {
    errors.slug = m.slugReserved;
  }
  return errors;
}

export function validateAccountStep(
  input: {
    ownerEmail: string;
    password: string;
    confirmPassword: string;
    ownerPhone?: string;
  },
  locale: SignupLocale = 'en',
): FieldErrors {
  const m = MESSAGES[locale];
  const errors: FieldErrors = {};
  const email = input.ownerEmail.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors.ownerEmail = m.emailInvalid;
  }
  if (input.password.length < 12) {
    errors.password = m.passwordTooShort;
  } else if (input.password.length > 72) {
    errors.password = m.passwordTooLong;
  }
  if (input.confirmPassword !== input.password) {
    errors.confirmPassword = m.passwordMismatch;
  }
  if (input.ownerPhone && input.ownerPhone.trim() && !normalizeBdPhone(input.ownerPhone)) {
    errors.ownerPhone = m.phoneInvalid;
  }
  return errors;
}

export function validateSignup(
  input: {
    tenantName: string;
    slug: string;
    ownerEmail: string;
    password: string;
    confirmPassword: string;
    ownerPhone?: string;
    acceptTerms: boolean;
  },
  locale: SignupLocale = 'en',
): FieldErrors {
  const errors = {
    ...validateStoreStep(input, locale),
    ...validateAccountStep(input, locale),
  };
  if (!input.acceptTerms) {
    errors.acceptTerms = MESSAGES[locale].acceptTerms;
  }
  return errors;
}

/**
 * Bangla digits (০১২৩৪৫৬৭৮৯) → ASCII. BD customers routinely type their
 * mobile in Bangla digits; JS \d / [0-9] are ASCII-only, so every phone
 * path folds first, then validates/normalizes exactly as before.
 */
export function foldBanglaDigits(input: string): string {
  return input.replace(/[০-৯]/g, (d) => String(d.charCodeAt(0) - 0x09e6));
}

export function normalizeBdPhone(value: string): string | null {
  const digits = foldBanglaDigits(value).replace(/\D/g, '');
  const local = digits.startsWith('880') ? digits.slice(3) : digits.startsWith('0') ? digits.slice(1) : digits;
  return /^1[3-9]\d{8}$/.test(local) ? `+880${local}` : null;
}
