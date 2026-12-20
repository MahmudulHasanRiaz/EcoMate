import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { ForbiddenException } from '@nestjs/common';
import { REQUIRES_FEATURE_KEY } from '@ecomate/feature-flags';
import { SystemSettingsController } from '../system-settings.controller';

describe('SystemSettingsController', () => {
  it('adds RequiresFeature(admin_settings) on getAll', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      SystemSettingsController.prototype.getAll,
    );
    expect(meta).toBe('admin_settings');
  });

  it('adds RequiresFeature(s3_storage) on getStorageConfig', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      SystemSettingsController.prototype.getStorageConfig,
    );
    expect(meta).toBe('s3_storage');
  });

  it('adds RequiresFeature(admin_settings) on set', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      SystemSettingsController.prototype.set,
    );
    expect(meta).toBe('admin_settings');
  });

  it('adds RequiresFeature(smtp_server) on getSmtpSettings', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      SystemSettingsController.prototype.getSmtpSettings,
    );
    expect(meta).toBe('smtp_server');
  });

  it('adds RequiresFeature(smtp_server) on updateSmtpSettings', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      SystemSettingsController.prototype.updateSmtpSettings,
    );
    expect(meta).toBe('smtp_server');
  });

  it('adds RequiresFeature(smtp_server) on testSmtp', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      SystemSettingsController.prototype.testSmtp,
    );
    expect(meta).toBe('smtp_server');
  });

  it('does not add RequiresFeature on public getPublicBranding', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      SystemSettingsController.prototype.getPublicBranding,
    );
    expect(meta).toBeUndefined();
  });

  it('does not add RequiresFeature on public getStorefrontConfig', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      SystemSettingsController.prototype.getStorefrontConfig,
    );
    expect(meta).toBeUndefined();
  });

  describe('getStorefrontConfig blocked-phone message', () => {
    function mockController(
      settings: { key: string; value: string }[] = [],
    ) {
      const prisma = {
        systemSetting: { findMany: jest.fn().mockResolvedValue(settings) },
        shippingOption: { findMany: jest.fn().mockResolvedValue([]) },
        shippingZoneGroup: { findMany: jest.fn().mockResolvedValue([]) },
        paymentOption: { findMany: jest.fn().mockResolvedValue([]) },
      };
      const cache = {
        get: jest.fn().mockResolvedValue(null),
        getStale: jest.fn(),
        set: jest.fn(),
      };
      return new SystemSettingsController(attachSqlFake(prisma as any), {} as any, {} as any, {} as any, cache as any, {} as any, {
          revalidateStorefront: jest.fn().mockResolvedValue({
            status: 'purged',
            detail: '',
          }),
        } as any, undefined, undefined, undefined, undefined, undefined, attachSqlFake(prisma as any) as never);
    }

    it('falls back to the default message when no key is configured', async () => {
      const cfg = await mockController().getStorefrontConfig();
      expect(cfg.order.blockedPhoneMessage).toBe(
        'This phone number has been blocked. Please contact support.',
      );
    });

    it('uses the configured blocked_phone_message value', async () => {
      const ctrl = mockController([
        { key: 'blocked_phone_message', value: 'Your number is on hold. Call us.' },
      ]);
      const cfg = await ctrl.getStorefrontConfig();
      expect(cfg.order.blockedPhoneMessage).toBe(
        'Your number is on hold. Call us.',
      );
    });
  });

  describe('getPublicBranding colours (login redesign Step 1)', () => {
    function mockController(
      settings: { key: string; value: string }[] = [],
    ) {
      const prisma = {
        systemSetting: { findMany: jest.fn().mockResolvedValue(settings) },
      };
      return new SystemSettingsController(attachSqlFake(prisma as any), {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, undefined, undefined, undefined, undefined, undefined, attachSqlFake(prisma as any) as never);
    }

    it('returns the storefront-default colour family when no brand keys are set', async () => {
      const branding = await mockController().getPublicBranding();
      expect(branding.colors).toEqual({
        primary: '#1446CB',
        primaryDark: '#0F3497',
        accent: '#E77250',
        text: '#0a0a0a',
        background: '#FFFFFF',
        success: '#22C55E',
        danger: '#EF4444',
        border: '#E5E7EB',
      });
    });

    it('returns the configured brand colours', async () => {
      const branding = await mockController([
        { key: 'brand_primary', value: '#123456' },
        { key: 'brand_accent', value: '#abcdef' },
      ]).getPublicBranding();
      expect(branding.colors.primary).toBe('#123456');
      expect(branding.colors.accent).toBe('#abcdef');
      // Untouched keys keep their defaults.
      expect(branding.colors.primaryDark).toBe('#0F3497');
    });

    it('falls back on invalid stored hex instead of passing it through', async () => {
      const branding = await mockController([
        { key: 'brand_primary', value: 'red' },
        { key: 'brand_accent', value: '#12' },
        { key: 'brand_text', value: 'javascript:alert(1)' },
      ]).getPublicBranding();
      expect(branding.colors.primary).toBe('#1446CB');
      expect(branding.colors.accent).toBe('#E77250');
      expect(branding.colors.text).toBe('#0a0a0a');
    });

    it('keeps the existing non-colour fields unchanged', async () => {
      const branding = await mockController([
        { key: 'store_name', value: 'My Shop' },
        { key: 'admin_tagline', value: 'Back office' },
      ]).getPublicBranding();
      expect(branding.storeName).toBe('My Shop');
      expect(branding.adminTagline).toBe('Back office');
    });

    it('defaults the brand display mode to name when no systems are set', async () => {
      const branding = await mockController().getPublicBranding();
      expect(branding.display).toBe('name');
    });

    it('returns the first brand system display mode, mirroring the storefront header', async () => {
      const branding = await mockController([
        {
          key: 'store_systems',
          value: JSON.stringify([
            { id: 's1', name: 'My Shop', logo: '/logo.png', display: 'logo' },
          ]),
        },
      ]).getPublicBranding();
      expect(branding.display).toBe('logo');
    });

    it('falls back to name on malformed or unknown display modes', async () => {
      for (const value of [
        'not-json',
        JSON.stringify([{ display: 'banner' }]),
        JSON.stringify([]),
        JSON.stringify({ display: 'logo' }),
      ]) {
        const branding = await mockController([
          { key: 'store_systems', value },
        ]).getPublicBranding();
        expect(branding.display).toBe('name');
      }
    });
  });

  describe('getPublicBranding loginMethods (login round 2)', () => {
    function mockController(
      settings: { key: string; value: string }[] = [],
      // SMS gateway phase: when provided, the 8th ctor arg is a stub
      // SmsAvailabilityService answering this value; when omitted the
      // service is undefined and phone OTP fails closed (off).
      smsAvailable?: boolean,
    ) {
      const prisma = {
        systemSetting: { findMany: jest.fn().mockResolvedValue(settings) },
      };
      const smsAvailability =
        smsAvailable === undefined
          ? undefined
          : {
              isSmsAvailable: jest.fn().mockResolvedValue(smsAvailable),
            };
      return new SystemSettingsController(attachSqlFake(prisma as any), {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, // 8th ctor param is the optional entitlements service; the
        // availability service is the 9th.
        {} as any, smsAvailability as any, undefined, undefined, undefined, attachSqlFake(prisma as any) as never);
    }

    const withMethods = (value: string, smsAvailable?: boolean) =>
      mockController([{ key: 'login_methods', value }], smsAvailable);

    it('defaults to password + email OTP on, phone off, default password when unset', async () => {
      const branding = await mockController().getPublicBranding();
      expect(branding.loginMethods).toEqual({
        password: true,
        emailOtp: true,
        phoneOtp: false,
        default: 'password',
      });
    });

    it('returns a stored email-OTP default', async () => {
      const branding = await withMethods(
        JSON.stringify({
          password: true,
          emailOtp: true,
          phoneOtp: false,
          default: 'emailOtp',
        }),
      ).getPublicBranding();
      expect(branding.loginMethods).toEqual({
        password: true,
        emailOtp: true,
        phoneOtp: false,
        default: 'emailOtp',
      });
    });

    it('falls back to the first enabled method when the default is disabled', async () => {
      const branding = await withMethods(
        JSON.stringify({
          password: false,
          emailOtp: true,
          phoneOtp: false,
          default: 'password',
        }),
      ).getPublicBranding();
      expect(branding.loginMethods.default).toBe('emailOtp');
      expect(branding.loginMethods.password).toBe(false);
    });

    it('never offers phone OTP when no gateway is available — stored phoneOtp:true is forced off', async () => {
      const branding = await withMethods(
        JSON.stringify({
          password: true,
          emailOtp: true,
          phoneOtp: true,
          default: 'phoneOtp',
        }),
        false,
      ).getPublicBranding();
      expect(branding.loginMethods.phoneOtp).toBe(false);
      // The phone default cannot survive either — it falls to password.
      expect(branding.loginMethods.default).toBe('password');
      expect(branding.smsAvailable).toBe(false);
    });

    it('offers phone OTP when stored on AND a gateway is available', async () => {
      const branding = await withMethods(
        JSON.stringify({
          password: true,
          emailOtp: true,
          phoneOtp: true,
          default: 'phoneOtp',
        }),
        true,
      ).getPublicBranding();
      expect(branding.loginMethods).toEqual({
        password: true,
        emailOtp: true,
        phoneOtp: true,
        default: 'phoneOtp',
      });
      expect(branding.smsAvailable).toBe(true);
    });

    it('keeps phone OTP off when stored off even with a gateway available', async () => {
      const branding = await withMethods(
        JSON.stringify({
          password: true,
          emailOtp: true,
          phoneOtp: false,
          default: 'password',
        }),
        true,
      ).getPublicBranding();
      expect(branding.loginMethods.phoneOtp).toBe(false);
      expect(branding.loginMethods.default).toBe('password');
      // The gateway flag itself is still true — the card can enable
      // the row; the stored preference is what stays off.
      expect(branding.smsAvailable).toBe(true);
    });

    it('fails closed to phone off when no availability service is wired (old constructions)', async () => {
      const branding = await withMethods(
        JSON.stringify({
          password: true,
          emailOtp: true,
          phoneOtp: true,
          default: 'phoneOtp',
        }),
      ).getPublicBranding();
      expect(branding.loginMethods.phoneOtp).toBe(false);
      expect(branding.smsAvailable).toBe(false);
    });

    it('falls back to the defaults when everything is off or the value is malformed', async () => {
      // All three off would lock every staff member out — reset.
      const allOff = await withMethods(
        JSON.stringify({
          password: false,
          emailOtp: false,
          phoneOtp: false,
          default: 'emailOtp',
        }),
      ).getPublicBranding();
      expect(allOff.loginMethods).toEqual({
        password: true,
        emailOtp: true,
        phoneOtp: false,
        default: 'password',
      });
      // Malformed JSON resets the same way.
      const malformed = await withMethods('not-json').getPublicBranding();
      expect(malformed.loginMethods).toEqual({
        password: true,
        emailOtp: true,
        phoneOtp: false,
        default: 'password',
      });
      // A bare { default } has no method flags: per-field defaults
      // (password + email OTP on) apply, so the stored default
      // survives there.
      const bareDefault = await withMethods(
        JSON.stringify({ default: 'emailOtp' }),
      ).getPublicBranding();
      expect(bareDefault.loginMethods).toEqual({
        password: true,
        emailOtp: true,
        phoneOtp: false,
        default: 'emailOtp',
      });
    });
  });

  describe('getPublicBranding socialProviders (login round 3)', () => {
    function mockController(
      settings: { key: string; value: string }[] = [],
      // Platform OAuth phase: when provided, the 9th ctor arg is a stub
      // PlatformOAuthProvidersService answering this list; when omitted
      // the service is undefined and the list is env-only.
      platformProviders?: string[],
    ) {
      const prisma = {
        systemSetting: { findMany: jest.fn().mockResolvedValue(settings) },
      };
      const platformOAuthProviders =
        platformProviders === undefined
          ? undefined
          : {
              getPlatformProviders: jest
                .fn()
                .mockResolvedValue(platformProviders),
            };
      return new SystemSettingsController(attachSqlFake(prisma as any), {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, undefined as any, undefined as any, platformOAuthProviders as any, undefined, undefined, attachSqlFake(prisma as any) as never);
    }

    const SOCIAL_VARS = [
      'AUTH_GOOGLE_ID',
      'AUTH_GOOGLE_SECRET',
      'AUTH_GITHUB_ID',
      'AUTH_GITHUB_SECRET',
      'AUTH_FACEBOOK_ID',
      'AUTH_FACEBOOK_SECRET',
    ] as const;
    const savedEnv: Record<string, string | undefined> = {};

    beforeEach(() => {
      for (const v of SOCIAL_VARS) {
        savedEnv[v] = process.env[v];
        delete process.env[v];
      }
    });

    afterEach(() => {
      for (const v of SOCIAL_VARS) {
        if (savedEnv[v] === undefined) delete process.env[v];
        else process.env[v] = savedEnv[v];
      }
    });

    it('returns no providers when nothing is configured (staging today)', async () => {
      const branding = await mockController().getPublicBranding();
      expect(branding.socialProviders).toEqual([]);
    });

    it('lists a provider only when BOTH its id and secret are set', async () => {
      process.env.AUTH_GOOGLE_ID = 'google-id';
      // Secret missing — Google must not render.
      let branding = await mockController().getPublicBranding();
      expect(branding.socialProviders).toEqual([]);

      process.env.AUTH_GOOGLE_SECRET = 'google-secret';
      branding = await mockController().getPublicBranding();
      expect(branding.socialProviders).toEqual(['google']);

      // Secret without an id does not count either.
      process.env.AUTH_GITHUB_SECRET = 'github-secret';
      branding = await mockController().getPublicBranding();
      expect(branding.socialProviders).toEqual(['google']);
    });

    it('lists all configured providers in canonical order', async () => {
      process.env.AUTH_FACEBOOK_ID = 'fb-id';
      process.env.AUTH_FACEBOOK_SECRET = 'fb-secret';
      process.env.AUTH_GITHUB_ID = 'gh-id';
      process.env.AUTH_GITHUB_SECRET = 'gh-secret';
      process.env.AUTH_GOOGLE_ID = 'g-id';
      process.env.AUTH_GOOGLE_SECRET = 'g-secret';

      const branding = await mockController().getPublicBranding();
      expect(branding.socialProviders).toEqual([
        'google',
        'github',
        'facebook',
      ]);
    });

    it('ignores whitespace-only values', async () => {
      process.env.AUTH_GOOGLE_ID = '   ';
      process.env.AUTH_GOOGLE_SECRET = 'google-secret';

      const branding = await mockController().getPublicBranding();
      expect(branding.socialProviders).toEqual([]);
    });

    it('lists platform-configured providers with no env configured', async () => {
      const branding = await mockController([], ['google']).getPublicBranding();
      expect(branding.socialProviders).toEqual(['google']);
    });

    it('lists all three platform providers when all are configured', async () => {
      const branding = await mockController([], [
        'google',
        'github',
        'facebook',
      ]).getPublicBranding();
      expect(branding.socialProviders).toEqual([
        'google',
        'github',
        'facebook',
      ]);
    });

    it('unions env and platform providers in canonical order', async () => {
      process.env.AUTH_GITHUB_ID = 'gh-id';
      process.env.AUTH_GITHUB_SECRET = 'gh-secret';
      const branding = await mockController([], [
        'google',
        'facebook',
      ]).getPublicBranding();
      expect(branding.socialProviders).toEqual([
        'google',
        'github',
        'facebook',
      ]);
    });

    it('dedupes a provider configured in both places', async () => {
      process.env.AUTH_GOOGLE_ID = 'g-id';
      process.env.AUTH_GOOGLE_SECRET = 'g-secret';
      const branding = await mockController([], ['google']).getPublicBranding();
      expect(branding.socialProviders).toEqual(['google']);
    });

    it('falls back to the env-only list when the platform list is empty', async () => {
      process.env.AUTH_GOOGLE_ID = 'g-id';
      process.env.AUTH_GOOGLE_SECRET = 'g-secret';
      const branding = await mockController([], []).getPublicBranding();
      expect(branding.socialProviders).toEqual(['google']);
    });
  });

  describe('getPublicBranding centralAuthHost (central-redirect OAuth)', () => {
    function mockController(
      settings: { key: string; value: string }[] = [],
    ) {
      const prisma = {
        systemSetting: { findMany: jest.fn().mockResolvedValue(settings) },
      };
      return new SystemSettingsController(attachSqlFake(prisma as any), {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, undefined, undefined, undefined, undefined, undefined, attachSqlFake(prisma as any) as never);
    }

    const saved = process.env['AUTH_PUBLIC_URL'];

    afterEach(() => {
      if (saved === undefined) delete process.env['AUTH_PUBLIC_URL'];
      else process.env['AUTH_PUBLIC_URL'] = saved;
    });

    it('defaults to the production central host when unset', async () => {
      delete process.env['AUTH_PUBLIC_URL'];
      const branding = await mockController().getPublicBranding();
      expect(branding.centralAuthHost).toBe('https://auth.em.commercians.com');
    });

    it('uses AUTH_PUBLIC_URL and strips a trailing slash', async () => {
      process.env['AUTH_PUBLIC_URL'] =
        'https://auth.staging.em.commercians.com/';
      const branding = await mockController().getPublicBranding();
      expect(branding.centralAuthHost).toBe(
        'https://auth.staging.em.commercians.com',
      );
    });

    it('falls back on http, malformed, or empty values', async () => {
      for (const bad of [
        'http://auth.em.commercians.com',
        'not a url',
        '   ',
        'javascript:alert(1)',
      ]) {
        process.env['AUTH_PUBLIC_URL'] = bad;
        const branding = await mockController().getPublicBranding();
        expect(branding.centralAuthHost).toBe(
          'https://auth.em.commercians.com',
        );
      }
    });
  });

  describe('POST :key admin-only guard (payments.* + default_variant_selected)', () => {
    function mockSetController() {
      const prisma = {
        systemSetting: {
          findFirst: jest.fn().mockResolvedValue(null),
          upsert: jest
            .fn()
            .mockImplementation(async ({ create }: any) => create),
        },
      };
      const cache = { delete: jest.fn().mockResolvedValue(undefined) };
      const ctrl = new SystemSettingsController(attachSqlFake(prisma as any), {} as any, {} as any, {} as any, cache as any, {} as any, {
          revalidateStorefront: jest.fn().mockResolvedValue({
            status: 'purged',
            detail: '',
          }),
        } as any, undefined, undefined, undefined, undefined, undefined, attachSqlFake(prisma as any) as never);
      return { ctrl, prisma, cache };
    }

    it.each([
      'payments.editAllowed',
      'payments.staffAutoVerified',
      // Tenant-wide storefront behaviour (every visitor incl. guests) —
      // admin-only since auto-select variant fix (Boss 2026-12-18).
      'default_variant_selected',
    ])(
      'employee write to %s → 403',
      async (key) => {
        const { ctrl, prisma } = mockSetController();
        await expect(
          ctrl.set(key, { value: 'true' }, { role: 'employee' } as any),
        ).rejects.toThrow(ForbiddenException);
        expect(prisma.systemSetting.upsert).not.toHaveBeenCalled();
      },
    );

    it('anonymous/roleless write to payments.* → 403 (fail-closed)', async () => {
      const { ctrl, prisma } = mockSetController();
      await expect(
        ctrl.set('payments.editAllowed', { value: 'true' }, undefined),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.systemSetting.upsert).not.toHaveBeenCalled();
    });

    it.each([{ role: 'admin' }, { role: 'superadmin' }])(
      'admin write to payments.editAllowed → ok ($role)',
      async (user) => {
        const { ctrl, prisma } = mockSetController();
        const res = await ctrl.set(
          'payments.editAllowed',
          { value: 'true' },
          user as any,
        );
        expect(res).toEqual({ key: 'payments.editAllowed', value: 'true' });
        expect(prisma.systemSetting.upsert).toHaveBeenCalledWith({
          where: { tenantId_key: expect.objectContaining({ key: 'payments.editAllowed' }) },
          create: { key: 'payments.editAllowed', value: 'true' },
          update: { value: 'true' },
        });
      },
    );

    it('admin write to default_variant_selected → ok', async () => {
      const { ctrl, prisma } = mockSetController();
      const res = await ctrl.set(
        'default_variant_selected',
        { value: 'false' },
        { role: 'admin' } as any,
      );
      expect(res).toEqual({ key: 'default_variant_selected', value: 'false' });
      expect(prisma.systemSetting.upsert).toHaveBeenCalled();
    });

    it('employee write to an ordinary key → ok (authz unchanged)', async () => {
      const { ctrl, prisma } = mockSetController();
      const res = await ctrl.set(
        'store_name',
        { value: 'EcoMate' },
        { role: 'employee' } as any,
      );
      expect(res).toEqual({ key: 'store_name', value: 'EcoMate' });
      expect(prisma.systemSetting.upsert).toHaveBeenCalled();
    });
  });

  // R-NULL-SETTINGS: the literal strings "null"/"undefined" must never be
  // stored — they render verbatim in the settings editors. They are
  // normalized to '' at write time (the display layer also sanitizes
  // already-poisoned rows on read).
  describe('POST :key literal "null" guard', () => {
    function mockSetController() {
      const prisma = {
        systemSetting: {
          findFirst: jest.fn().mockResolvedValue(null),
          upsert: jest
            .fn()
            .mockImplementation(async ({ create }: any) => create),
        },
      };
      const cache = { delete: jest.fn().mockResolvedValue(undefined) };
      const ctrl = new SystemSettingsController(attachSqlFake(prisma as any), {} as any, {} as any, {} as any, cache as any, {} as any, {
          revalidateStorefront: jest.fn().mockResolvedValue({
            status: 'purged',
            detail: '',
          }),
        } as any, undefined, undefined, undefined, undefined, undefined, attachSqlFake(prisma as any) as never);
      return { ctrl, prisma, cache };
    }

    it.each(['null', 'undefined'])(
      'value "%s" is stored as empty, not the literal string',
      async (poison) => {
        const { ctrl, prisma } = mockSetController();
        const res = await ctrl.set(
          'app_name',
          { value: poison },
          { role: 'admin' } as any,
        );
        expect(res).toEqual({ key: 'app_name', value: '' });
        expect(prisma.systemSetting.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            create: { key: 'app_name', value: '' },
            update: { value: '' },
          }),
        );
      },
    );

    it('a genuine value containing "null" is left untouched', async () => {
      const { ctrl, prisma } = mockSetController();
      const res = await ctrl.set(
        'app_name',
        { value: 'Null & Co' },
        { role: 'admin' } as any,
      );
      expect(res).toEqual({ key: 'app_name', value: 'Null & Co' });
      expect(prisma.systemSetting.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: { key: 'app_name', value: 'Null & Co' },
        }),
      );
    });
  });

  // SECURITY lock-in (2026-10-25, F9): getAll must never leak secrets.
  describe('getAll secret redaction', () => {
    it('redacts smtp_pass and tracking tokens, keeps presence flags', async () => {
      const prisma = {
        systemSetting: {
          findMany: jest.fn().mockResolvedValue([
            // SQL presence projection: secrets never leave Postgres.
            { key: 'smtp_pass', value: '********', isSet: false },
            { key: 'tracking_meta_access_token', value: '', isSet: true },
            {
              key: 'tracking_meta_destinations',
              value: JSON.stringify([
                { name: 'Main', accessToken: '', hasAccessToken: true },
              ]),
              isSet: false,
            },
            { key: 'store_name', value: 'EcoMate' },
          ]),
        },
      };
      const ctrl = new SystemSettingsController(attachSqlFake(prisma as any), {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, undefined, undefined, undefined, undefined, undefined, attachSqlFake(prisma as any) as never);
      const res: any = await ctrl.getAll();
      expect(res['smtp_pass']).toBe('********');
      expect(res['tracking_meta_access_token']).toBe('');
      expect(res['tracking_meta_access_token_set']).toBe('true');
      const dests = JSON.parse(res['tracking_meta_destinations']);
      expect(dests[0].accessToken).toBe('');
      expect(dests[0].hasAccessToken).toBe(true);
      expect(res['store_name']).toBe('EcoMate');
    });
  });

  describe('price_label key gate (admin_price_tags)', () => {
    function mockPriceLabelController(canUsePriceTags: boolean) {
      const prisma = {
        systemSetting: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue([
            { key: 'price_label', value: '{"width":50,"height":30}' },
            { key: 'store_name', value: 'EcoMate' },
          ]),
          upsert: jest
            .fn()
            .mockImplementation(async ({ create }: any) => create),
        },
      };
      const cache = { delete: jest.fn().mockResolvedValue(undefined) };
      const featureFlags = {
        canUse: jest.fn((f: string) =>
          f === 'admin_price_tags' ? canUsePriceTags : true,
        ),
      };
      const ctrl = new SystemSettingsController(attachSqlFake(prisma as any), {} as any, {} as any, {} as any, cache as any, featureFlags as any, {
          revalidateStorefront: jest.fn().mockResolvedValue({
            status: 'purged',
            detail: '',
          }),
        } as any, undefined, undefined, undefined, undefined, undefined, attachSqlFake(prisma as any) as never);
      return { ctrl, prisma };
    }

    it('write without admin_price_tags → 403, no upsert', async () => {
      const { ctrl, prisma } = mockPriceLabelController(false);
      await expect(
        ctrl.set('price_label', { value: '{"width":60,"height":40}' }, {
          role: 'admin',
        } as any),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.systemSetting.upsert).not.toHaveBeenCalled();
    });

    it('write with admin_price_tags → ok', async () => {
      const { ctrl, prisma } = mockPriceLabelController(true);
      const res = await ctrl.set(
        'price_label',
        { value: '{"width":60,"height":40}' },
        { role: 'admin' } as any,
      );
      expect(res).toEqual({
        key: 'price_label',
        value: '{"width":60,"height":40}',
      });
      expect(prisma.systemSetting.upsert).toHaveBeenCalled();
    });

    it('getAll hides price_label without admin_price_tags, keeps it with', async () => {
      const denied: any = await mockPriceLabelController(false).ctrl.getAll();
      expect(denied['price_label']).toBeUndefined();
      expect(denied['store_name']).toBe('EcoMate');
      const allowed: any = await mockPriceLabelController(true).ctrl.getAll();
      expect(allowed['price_label']).toBe('{"width":50,"height":30}');
    });
  });
});
