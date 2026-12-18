import {
  PLATFORM_CLOSURE_REGISTRY,
  closureOverrideEnvName,
} from './closure-flags.registry';
import {
  ClosureFlagsService,
  UnknownClosureError,
} from './closure-flags.service';

function makeFlags(
  env: NodeJS.ProcessEnv,
  nodeEnv = 'test',
): { flags: ClosureFlagsService; warnings: string[]; audit: string[] } {
  const warnings: string[] = [];
  const audit: string[] = [];
  const flags = new ClosureFlagsService({
    env,
    nodeEnv,
    auditLog: (line) => audit.push(line),
    warnLog: (line) => warnings.push(line),
  });
  return { flags, warnings, audit };
}

describe('ClosureFlagsService (platform)', () => {
  it('registry holds leads.reads (P1) + 10 P2 + 15 P3 reads + 12 P4 + 11 P5 + 5 P6 + 2 P7 + 1 P8 + 3 P9 + 5 P10 + 11 P12 + 1 packet33 + 1 packet40 closures (78)', () => {
    expect(Object.keys(PLATFORM_CLOSURE_REGISTRY)).toEqual([
      'leads.reads',
      'tenants.reads',
      'plans.reads',
      'billing.reads',
      'blog.reads',
      'landing-content.reads',
      'case-studies.reads',
      'client-reviews.reads',
      'domains.reads',
      'features.reads',
      'pricing.reads',
      'users.reads',
      'audit.reads',
      'search.reads',
      'media.reads',
      'usage.reads',
      'metrics.reads',
      'retention.reads',
      'plan-change-requests.reads',
      'external-stores.reads',
      'internal.reads',
      'ad-dispatch.reads',
      'settings.reads',
      'config.reads',
      'email-balance.reads',
      'sms-balance.reads',
      'blog.writes',
      'case-studies.writes',
      'client-reviews.writes',
      'landing.writes',
      'media.writes',
      'external-stores.writes',
      'domains.writes',
      'features.writes',
      'settings.writes',
      'config.writes',
      'plans.writes',
      'plan-change-requests.writes',
      'billing.writes',
      'tenants.writes',
      'pricing.writes',
      'pricing-config.writes',
      'usage.writes',
      'users.writes',
      'auth.writes',
      'jobs.writes',
      'internal.writes',
      'ad-dispatch.writes',
      'leads.public-capture',
      'leads.writes',
      'billing.money',
      'pricing.money',
      'pricing-config.money',
      'usage.balances',
      'email-balance.money',
      'sms-balance.money',
      'plan-change-requests.money',
      'tenants.provisioning',
      'jobs.reads',
      'jobs.sweeps',
      'tenants.money',
      'signup.reads',
      'auth.reads',
      'tenants.lifecycle',
      'plans.public-reads',
      'audit.export',
      'auth.identity',
      'auth.login',
      'auth.session',
      'auth.password',
      'auth.mfa.secrets',
      'users.secrets',
      'signup.secret',
      'provisioning.secret',
      'settings.secret',
      'domains.secret',
      'console-inbox.writes',
      'audit.writes',
    ]);
    expect(closureOverrideEnvName('leads.reads')).toBe(
      'PLATFORM_DRIZZLE_CLOSURE_LEADS_READS',
    );
  });

  it('default off: no env = Prisma path', () => {
    const { flags } = makeFlags({});
    expect(flags.masterEnabled).toBe(false);
    expect(flags.isEnabled('leads.reads')).toBe(false);
    expect(flags.snapshot()).toEqual(
      Object.keys(PLATFORM_CLOSURE_REGISTRY).map((key) => ({
        key,
        configuredEnabled: false,
        source: 'default-off',
      })),
    );
    for (const key of Object.keys(PLATFORM_CLOSURE_REGISTRY)) {
      expect(flags.isEnabled(key as never)).toBe(false);
    }
  });

  it('isEnabled requires the master gate (list + override both gated)', () => {
    const listed = makeFlags({ PLATFORM_DRIZZLE_CLOSURES: 'leads.reads' });
    expect(listed.flags.isEnabled('leads.reads')).toBe(false);
    expect(listed.flags.snapshot()[0].source).toBe('master-off');
    expect(listed.warnings.join('\n')).toMatch(
      /PLATFORM_DRIZZLE_DATABASE_ENABLED is not true/,
    );

    const overridden = makeFlags({
      PLATFORM_DRIZZLE_CLOSURE_LEADS_READS: 'true',
    });
    expect(overridden.flags.isEnabled('leads.reads')).toBe(false);
  });

  it('master + list enables; master alone does not', () => {
    expect(
      makeFlags({
        PLATFORM_DRIZZLE_DATABASE_ENABLED: 'true',
        PLATFORM_DRIZZLE_CLOSURES: 'leads.reads',
      }).flags.isEnabled('leads.reads'),
    ).toBe(true);
    expect(
      makeFlags({ PLATFORM_DRIZZLE_DATABASE_ENABLED: 'true' }).flags.isEnabled(
        'leads.reads',
      ),
    ).toBe(false);
  });

  it('per-closure override wins over the list in both directions', () => {
    const on = makeFlags({
      PLATFORM_DRIZZLE_DATABASE_ENABLED: 'true',
      PLATFORM_DRIZZLE_CLOSURE_LEADS_READS: 'true',
    });
    expect(on.flags.isEnabled('leads.reads')).toBe(true);
    expect(on.flags.snapshot()[0].source).toBe('override');

    const off = makeFlags({
      PLATFORM_DRIZZLE_DATABASE_ENABLED: 'true',
      PLATFORM_DRIZZLE_CLOSURES: 'leads.reads',
      PLATFORM_DRIZZLE_CLOSURE_LEADS_READS: 'false',
    });
    expect(off.flags.isEnabled('leads.reads')).toBe(false);
  });

  it('garbled override fails to Prisma and does not fall back to list', () => {
    const { flags, warnings } = makeFlags({
      PLATFORM_DRIZZLE_DATABASE_ENABLED: 'true',
      PLATFORM_DRIZZLE_CLOSURES: 'leads.reads',
      PLATFORM_DRIZZLE_CLOSURE_LEADS_READS: 'yes-please',
    });
    expect(flags.isEnabled('leads.reads')).toBe(false);
    expect(flags.snapshot()[0].source).toBe('invalid-override');
    expect(warnings.join('\n')).toMatch(/fail-to-Prisma/);
  });

  it('garbled master flag is treated as false', () => {
    const { flags, warnings } = makeFlags({
      PLATFORM_DRIZZLE_DATABASE_ENABLED: 'on',
      PLATFORM_DRIZZLE_CLOSURES: 'leads.reads',
    });
    expect(flags.masterEnabled).toBe(false);
    expect(flags.isEnabled('leads.reads')).toBe(false);
    expect(warnings.join('\n')).toMatch(/PLATFORM_DRIZZLE_DATABASE_ENABLED/);
  });

  it('unknown key throws in dev/test (env list and isEnabled)', () => {
    expect(() =>
      makeFlags({ PLATFORM_DRIZZLE_CLOSURES: 'leads.unknown-closure' }),
    ).toThrow(UnknownClosureError);
    const { flags } = makeFlags({});
    expect(() =>
      flags.isEnabled('leads.unknown-closure' as never),
    ).toThrow(UnknownClosureError);
  });

  it('unknown key warns + fails to Prisma in production', () => {
    const { flags, warnings } = makeFlags(
      {
        PLATFORM_DRIZZLE_DATABASE_ENABLED: 'true',
        PLATFORM_DRIZZLE_CLOSURES: 'leads.unknown-closure,leads.reads',
      },
      'production',
    );
    expect(flags.isEnabled('leads.reads')).toBe(true);
    expect(flags.isEnabled('leads.unknown-closure' as never)).toBe(false);
    expect(warnings.join('\n')).toMatch(/Unknown platform Drizzle closure/);
  });

  it('requires dependencies must also be enabled', () => {
    const registry = {
      'leads.reads': {
        owner: 'test',
        description: 'reads',
        expiry: 'test',
      },
      'leads.writes': {
        owner: 'test',
        description: 'writes',
        requires: ['leads.reads'],
        expiry: 'test',
      },
    };
    const flags = new ClosureFlagsService({
      env: {
        PLATFORM_DRIZZLE_DATABASE_ENABLED: 'true',
        PLATFORM_DRIZZLE_CLOSURES: 'leads.writes',
      },
      registry,
      auditLog: () => undefined,
      warnLog: () => undefined,
    });
    expect(flags.isEnabled('leads.writes' as never)).toBe(false);
  });

  it('emits one structured boot audit line per closure', () => {
    const { audit } = makeFlags({
      PLATFORM_DRIZZLE_DATABASE_ENABLED: 'true',
      PLATFORM_DRIZZLE_CLOSURES: 'leads.reads',
    });
    expect(audit).toHaveLength(Object.keys(PLATFORM_CLOSURE_REGISTRY).length);
    expect(JSON.parse(audit[0])).toMatchObject({
      event: 'platform.drizzle.closure_flag',
      key: 'leads.reads',
      enabled: true,
      source: 'list',
      masterEnabled: true,
    });
  });
});
