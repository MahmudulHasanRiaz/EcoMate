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

export function validateStoreStep(input: {
  tenantName: string;
  slug: string;
}): FieldErrors {
  const errors: FieldErrors = {};
  const name = input.tenantName.trim();
  if (name.length < 2) errors.tenantName = 'Enter your store name.';
  if (name.length > 80) errors.tenantName = 'Keep the store name under 80 characters.';

  const slug = input.slug.trim().toLowerCase();
  if (!SLUG_PATTERN.test(slug)) {
    errors.slug =
      'Use 3–30 lowercase letters, numbers or hyphens (no leading/trailing hyphen).';
  } else if (RESERVED_SLUGS.has(slug)) {
    errors.slug = 'This store address is reserved. Choose another.';
  }
  return errors;
}

export function validateAccountStep(input: {
  ownerEmail: string;
  password: string;
  confirmPassword: string;
  ownerPhone?: string;
}): FieldErrors {
  const errors: FieldErrors = {};
  const email = input.ownerEmail.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors.ownerEmail = 'Enter a valid email address.';
  }
  if (input.password.length < 12) {
    errors.password = 'Use at least 12 characters.';
  } else if (input.password.length > 72) {
    errors.password = 'Keep the password under 72 characters.';
  }
  if (input.confirmPassword !== input.password) {
    errors.confirmPassword = 'Passwords do not match.';
  }
  if (input.ownerPhone && input.ownerPhone.trim() && !normalizeBdPhone(input.ownerPhone)) {
    errors.ownerPhone = 'Enter a valid Bangladesh mobile number, e.g. 01700 000000.';
  }
  return errors;
}

export function validateSignup(input: {
  tenantName: string;
  slug: string;
  ownerEmail: string;
  password: string;
  confirmPassword: string;
  ownerPhone?: string;
  acceptTerms: boolean;
}): FieldErrors {
  const errors = {
    ...validateStoreStep(input),
    ...validateAccountStep(input),
  };
  if (!input.acceptTerms) {
    errors.acceptTerms = 'Accept the terms to continue.';
  }
  return errors;
}

export function normalizeBdPhone(value: string): string | null {
  const digits = value.replace(/\D/g, '');
  const local = digits.startsWith('880') ? digits.slice(3) : digits.startsWith('0') ? digits.slice(1) : digits;
  return /^1[3-9]\d{8}$/.test(local) ? `+880${local}` : null;
}
