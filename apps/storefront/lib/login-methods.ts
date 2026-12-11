/**
 * Sign-in methods for the storefront customer login — a port of the
 * tenant admin login's `normalizeLoginMethods`
 * (apps/admin/src/features/auth/branding.ts, login round 2). ONE JSON
 * `SystemSetting` row (`login_methods`) is the single source of truth,
 * served by `GET /system-settings/branding` as `loginMethods` — the
 * same endpoint this page already reads for the social providers and
 * the brand header. Keep the two ports in sync.
 *
 * - `password`: Email + Password sign-in.
 * - `emailOtp`: Email OTP sign-in (6-digit code, in-widget).
 * - `phoneOtp`: Phone-number OTP — NOT offered anywhere until an SMS
 *   provider exists (forced off here, same as the admin).
 * - `default`: the method open by default on first view.
 */

/** The sign-in methods the login widget can offer. */
export type LoginMethod = 'password' | 'emailOtp' | 'phoneOtp';

export interface LoginMethods {
  password: boolean;
  emailOtp: boolean;
  phoneOtp: boolean;
  default: LoginMethod;
}

/** Unset tenant: password + email OTP on, phone off, password default. */
export const DEFAULT_LOGIN_METHODS: LoginMethods = {
  password: true,
  emailOtp: true,
  phoneOtp: false,
  default: 'password',
};

/**
 * Fail-soft normalizer for the `loginMethods` payload — same rules as
 * the admin port and the backend's `loginMethods()` in
 * `apps/backend/src/system-settings/system-settings.controller.ts`:
 * - Missing / malformed / non-object → DEFAULT_LOGIN_METHODS.
 * - `phoneOtp` is on only when the tenant stored it on AND a usable
 *   SMS gateway exists (`smsAvailable`, from the branding payload's
 *   `smsAvailable` flag). Old backends send no flag → false.
 * - The default must name an enabled method, else the first enabled
 *   method in order password → emailOtp → phoneOtp wins.
 * - All three off → DEFAULT_LOGIN_METHODS (a tenant must never be
 *   able to lock every customer out of the storefront).
 */
export function normalizeLoginMethods(
  data: unknown,
  smsAvailable = false,
): LoginMethods {
  if (!data || typeof data !== 'object') return { ...DEFAULT_LOGIN_METHODS };
  const record = data as Record<string, unknown>;
  const bool = (key: string, def: boolean): boolean =>
    typeof record[key] === 'boolean' ? (record[key] as boolean) : def;
  const password = bool('password', true);
  const emailOtp = bool('emailOtp', true);
  // SMS gateway phase: stored on + a usable gateway, else never
  // offered — a stored `true` must never render a dead phone option.
  const phoneOtp = bool('phoneOtp', false) && smsAvailable;
  if (!password && !emailOtp && !phoneOtp) return { ...DEFAULT_LOGIN_METHODS };
  const enabled: LoginMethod[] = [];
  if (password) enabled.push('password');
  if (emailOtp) enabled.push('emailOtp');
  if (phoneOtp) enabled.push('phoneOtp');
  const requested = record['default'];
  const def: LoginMethod =
    requested === 'password' ||
    requested === 'emailOtp' ||
    requested === 'phoneOtp'
      ? requested
      : 'password';
  return {
    password,
    emailOtp,
    phoneOtp,
    default: enabled.includes(def) ? def : enabled[0],
  };
}
