import { describe, it, expect, vi, beforeEach } from 'vitest';
import AccountPage from '../page';
import {
  renderInto,
  setInputValue,
  click,
  flush,
  waitFor,
} from '../../../../components/auth/__tests__/test-utils';

// The page's neighbours are not in the partial mirror — mock them.
// The auth context + api client are mocked so every flow is driven
// through the same calls the live page makes (login, requestLoginOtp,
// loginWithOtp, requestPasswordReset, resetPassword, register).
const authFake = vi.hoisted(() => ({
  user: null as null | { id: string; email: string },
  loading: false,
  twoFactorRequired: false,
  login: vi.fn(),
  requestLoginOtp: vi.fn(),
  loginWithOtp: vi.fn(),
  requestPasswordReset: vi.fn(),
  resetPassword: vi.fn(),
  register: vi.fn(),
  verifyTwoFactor: vi.fn(),
  verifyBackupCode: vi.fn(),
  clearTwoFactor: vi.fn(),
}));
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => authFake,
}));

const apiGet = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', () => ({ default: { get: apiGet } }));

vi.mock('@/lib/ba-auth-errors', () => {
  const SOCIAL_PROVIDERS = [
    { id: 'google', label: 'Google' },
    { id: 'github', label: 'GitHub' },
    { id: 'facebook', label: 'Facebook' },
  ] as const;
  return {
    SOCIAL_PROVIDERS,
    DEFAULT_CENTRAL_AUTH_HOST: 'https://auth.em.commercians.com',
    normalizeSocialProviders: (value: unknown) =>
      Array.isArray(value)
        ? (['google', 'github', 'facebook'] as const).filter((id) =>
            (value as unknown[]).includes(id),
          )
        : [],
    normalizeCentralAuthHost: (value: unknown) =>
      typeof value === 'string' && value.startsWith('https://')
        ? value.replace(/\/+$/, '')
        : 'https://auth.em.commercians.com',
    socialStartUrl: (provider: string, centralAuthHost: string, redirectTo?: string) => {
      const target = redirectTo && redirectTo.startsWith('/') ? redirectTo : '/account';
      return `${centralAuthHost}/auth/social/start?provider=${provider}&rt=${encodeURIComponent(
        `${window.location.origin}${target}`,
      )}`;
    },
  };
});

vi.mock('../Sidebar', () => ({ Sidebar: () => null }));
vi.mock('../sections/ProfileSection', () => ({ ProfileSection: () => null }));
vi.mock('../sections/OrdersSection', () => ({ OrdersSection: () => null }));
vi.mock('../sections/AddressesSection', () => ({ AddressesSection: () => null }));
vi.mock('../sections/SettingsSection', () => ({ SettingsSection: () => null }));
vi.mock('../sections/HrSection', () => ({ HrSection: () => null }));

const BRANDING = {
  socialProviders: ['google'],
  centralAuthHost: 'https://auth.staging.em.commercians.com',
  display: 'name+logo',
  storeLogo: '',
  storefrontFavicon: '',
  storeName: 'Features Test Store',
  loginMethods: { password: true, emailOtp: true, phoneOtp: false, default: 'password' },
  smsAvailable: false,
};

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === text,
  );
  if (!button) throw new Error(`button "${text}" not found`);
  return button as HTMLButtonElement;
}

function otpBoxes(container: HTMLElement, label: string): HTMLInputElement[] {
  return Array.from(
    container.querySelectorAll(`input[aria-label^="${label} digit"]`),
  ) as HTMLInputElement[];
}

function typeCode(boxes: HTMLInputElement[], code: string) {
  code.split('').forEach((digit, i) => {
    setInputValue(boxes[i], `${boxes[i].value}${digit}`);
  });
}

/** Render the logged-out page and wait for the branding fetch to land. */
async function renderPage() {
  const rendered = renderInto(<AccountPage />);
  await waitFor(() => rendered.container.textContent?.includes('Features Test Store'));
  return rendered;
}

async function goToPasswordStage(container: HTMLElement) {
  setInputValue(
    container.querySelector('input[type="email"]') as HTMLInputElement,
    'customer@example.com',
  );
  click(buttonByText(container, 'Continue'));
  await waitFor(() => container.textContent?.includes('Signing in as'));
}

describe('AccountPage — customer login widget (tenant-admin design, storefront language)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authFake.user = null;
    authFake.loading = false;
    authFake.twoFactorRequired = false;
    authFake.login.mockResolvedValue(undefined);
    authFake.requestLoginOtp.mockResolvedValue(undefined);
    authFake.loginWithOtp.mockResolvedValue(undefined);
    authFake.requestPasswordReset.mockResolvedValue(undefined);
    authFake.resetPassword.mockResolvedValue(undefined);
    authFake.register.mockResolvedValue(undefined);
    authFake.verifyTwoFactor.mockResolvedValue(undefined);
    authFake.verifyBackupCode.mockResolvedValue(undefined);
    apiGet.mockResolvedValue({ data: BRANDING });
  });

  it('renders the compact widget: 400px card, 34px fields, 3px radius, brand header', async () => {
    const { container, unmount } = await renderPage();
    const card = container.querySelector('.max-w-\\[400px\\]');
    expect(card).not.toBeNull();
    expect(container.querySelector('input[type="email"]')?.className).toContain('h-[34px]');
    expect(container.querySelector('input[type="email"]')?.className).toContain(
      'rounded-[3px]',
    );
    expect(container.textContent).toContain('Features Test Store');
    // One full-width social button for the single configured provider.
    expect(container.textContent).toContain('Login with Google');
    // The shared footer: switch row + "Secured by {store}" strip.
    expect(container.textContent).toContain("Don't have an account?");
    expect(container.textContent).toContain('Secured by Features Test Store');
    unmount();
  });

  it('is English-only: no Bangla anywhere on the auth cards', async () => {
    const { container, unmount } = await renderPage();
    expect(container.textContent).not.toMatch(/[\u0980-\u09FF]/);
    expect(container.textContent).not.toContain('OTP diye login');
    // The old "Welcome Back" heading block is gone — the brand header
    // is the card's header, like the tenant admin widget.
    expect(container.textContent).not.toContain('Welcome Back');
    // The OTP entry point lives on the password stage, in English —
    // the tenant admin's wording, not the old "OTP diye login" button.
    await goToPasswordStage(container);
    expect(container.textContent).not.toMatch(/[\u0980-\u09FF]/);
    expect(container.textContent).toContain('Email me a sign-in code instead');
    unmount();
  });

  it('email → password: Continue opens the password step; Change goes back with the email kept', async () => {
    const { container, unmount } = await renderPage();
    await goToPasswordStage(container);
    expect(container.textContent).toContain('customer@example.com');
    expect(container.textContent).toContain('Forgot password?');
    expect(container.textContent).toContain('Email me a sign-in code instead');
    click(buttonByText(container, 'Change'));
    await waitFor(() => container.textContent?.includes('Continue'));
    expect(
      (container.querySelector('input[type="email"]') as HTMLInputElement).value,
    ).toBe('customer@example.com');
    unmount();
  });

  it('password sign-in calls login with the typed credentials', async () => {
    const { container, unmount } = await renderPage();
    await goToPasswordStage(container);
    setInputValue(
      container.querySelector('input[type="password"]') as HTMLInputElement,
      'secret123',
    );
    click(buttonByText(container, 'Sign in'));
    await flush();
    expect(authFake.login).toHaveBeenCalledWith('customer@example.com', 'secret123');
    unmount();
  });

  it('email OTP: switcher sends the code, code step verifies it, resend cools down', async () => {
    const { container, unmount } = await renderPage();
    await goToPasswordStage(container);
    click(buttonByText(container, 'Email me a sign-in code instead'));
    await waitFor(() => container.textContent?.includes('a 6-digit code was sent'));
    expect(authFake.requestLoginOtp).toHaveBeenCalledWith('customer@example.com');
    // 30s cooldown immediately after the code is sent.
    const resend = buttonByText(container, 'Resend code (30s)');
    expect(resend.disabled).toBe(true);
    expect(container.textContent).toContain('Use a different email');
    expect(container.textContent).toContain('Use password instead');
    // Six-box code input, then verify.
    typeCode(otpBoxes(container, 'Login code'), '123456');
    click(buttonByText(container, 'Verify and sign in'));
    await flush();
    expect(authFake.loginWithOtp).toHaveBeenCalledWith('customer@example.com', '123456');
    unmount();
  });

  it('email-OTP default: Continue sends the code straight away', async () => {
    apiGet.mockResolvedValue({
      data: {
        ...BRANDING,
        loginMethods: {
          password: true,
          emailOtp: true,
          phoneOtp: false,
          default: 'emailOtp',
        },
      },
    });
    const { container, unmount } = await renderPage();
    setInputValue(
      container.querySelector('input[type="email"]') as HTMLInputElement,
      'otp@example.com',
    );
    click(buttonByText(container, 'Continue'));
    await waitFor(() => container.textContent?.includes('a 6-digit code was sent'));
    expect(authFake.requestLoginOtp).toHaveBeenCalledWith('otp@example.com');
    unmount();
  });

  it('email OTP disabled in settings → no switcher link on the password step', async () => {
    apiGet.mockResolvedValue({
      data: {
        ...BRANDING,
        loginMethods: {
          password: true,
          emailOtp: false,
          phoneOtp: false,
          default: 'password',
        },
      },
    });
    const { container, unmount } = await renderPage();
    await goToPasswordStage(container);
    expect(container.textContent).not.toContain('Email me a sign-in code instead');
    unmount();
  });

  it('forgot password: email → code → new password → done, then back to sign-in', async () => {
    const { container, unmount } = await renderPage();
    await goToPasswordStage(container);
    click(buttonByText(container, 'Forgot password?'));
    await waitFor(() => container.textContent?.includes('Send reset code'));
    setInputValue(
      container.querySelector('input[type="email"]') as HTMLInputElement,
      'customer@example.com',
    );
    click(buttonByText(container, 'Send reset code'));
    await waitFor(() => container.textContent?.includes('Enter the 6-digit code sent to'));
    expect(authFake.requestPasswordReset).toHaveBeenCalledWith('customer@example.com');
    typeCode(otpBoxes(container, 'Reset code'), '654321');
    click(buttonByText(container, 'Continue'));
    await waitFor(() => container.textContent?.includes('Choose a new password'));
    const [newPw, confirmPw] = Array.from(
      container.querySelectorAll('input[type="password"]'),
    ) as HTMLInputElement[];
    setInputValue(newPw, 'weak');
    setInputValue(confirmPw, 'weak');
    click(buttonByText(container, 'Reset password'));
    await flush();
    expect(container.textContent).toContain(
      'Password must be at least 8 characters long.',
    );
    expect(authFake.resetPassword).not.toHaveBeenCalled();
    setInputValue(newPw, 'NewPass1!');
    setInputValue(confirmPw, 'NewPass1!');
    click(buttonByText(container, 'Reset password'));
    await waitFor(() => container.textContent?.includes('Your password has been reset'));
    expect(authFake.resetPassword).toHaveBeenCalledWith(
      'customer@example.com',
      '654321',
      'NewPass1!',
    );
    click(buttonByText(container, 'Back to sign-in'));
    await waitFor(() => container.textContent?.includes('Continue'));
    unmount();
  });

  it('sign-up card matches the widget and calls register', async () => {
    const { container, unmount } = await renderPage();
    click(buttonByText(container, 'Sign up'));
    await waitFor(() => container.textContent?.includes('Create account'));
    expect(container.textContent).toContain('Already have an account?');
    expect(container.textContent).toContain('Secured by Features Test Store');
    setInputValue(
      container.querySelector('input[autocomplete="given-name"]') as HTMLInputElement,
      'John',
    );
    setInputValue(
      container.querySelector('input[autocomplete="family-name"]') as HTMLInputElement,
      'Doe',
    );
    setInputValue(
      container.querySelector('input[autocomplete="username"]') as HTMLInputElement,
      'johndoe',
    );
    setInputValue(
      container.querySelector('input[autocomplete="tel"]') as HTMLInputElement,
      '+8801700000000',
    );
    setInputValue(
      container.querySelector('input[type="email"]') as HTMLInputElement,
      'john@example.com',
    );
    setInputValue(
      container.querySelector('input[type="password"]') as HTMLInputElement,
      'secret123',
    );
    click(buttonByText(container, 'Create Account'));
    await flush();
    expect(authFake.register).toHaveBeenCalledWith({
      firstName: 'John',
      lastName: 'Doe',
      username: 'johndoe',
      email: 'john@example.com',
      phoneNumber: '+8801700000000',
      password: 'secret123',
    });
    unmount();
  });

  it('TOTP challenge uses the six-box code input', async () => {
    authFake.twoFactorRequired = true;
    const { container, unmount } = await renderPage();
    await waitFor(() =>
      container.textContent?.includes('Two-factor authentication'),
    );
    expect(otpBoxes(container, 'Authentication code')).toHaveLength(6);
    typeCode(otpBoxes(container, 'Authentication code'), '123456');
    click(buttonByText(container, 'Verify and sign in'));
    await flush();
    expect(authFake.verifyTwoFactor).toHaveBeenCalledWith('123456');
    unmount();
  });

  it('no configured providers → no social row and no "or" divider', async () => {
    apiGet.mockResolvedValue({ data: { ...BRANDING, socialProviders: [] } });
    const { container, unmount } = await renderPage();
    expect(container.textContent).not.toContain('Login with Google');
    expect(container.textContent).not.toContain('or continue with');
    unmount();
  });
});
