import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { DomainsService } from './domains.service';
import type { DnsLookupResult } from './dns-lookup.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const TENANT_ID = '33333333-3333-4333-8333-333333333333';
const config = {
  primaryDomain: 'ecomate.bd',
  baseDomains: ['ecomate.bd', 'alias.example'],
  customDomainCname: 'cname.ecomate.bd',
  customDomainEdgeIpv4: ['203.0.113.10'],
  customDomainEdgeIpv6: ['2001:db8::10'],
};

function dnsResult(
  overrides: Partial<DnsLookupResult> = {},
): DnsLookupResult {
  return { values: [], result: 'not-found', source: 'test-resolver', ...overrides };
}

function makeService(overrides: {
  tenant?: any;
  create?: any;
} = {}) {
  const prisma: any = {
    tenant: {
      findUnique: jest.fn().mockResolvedValue(
        overrides.tenant ?? {
          id: TENANT_ID,
          slug: 'acme',
          planVersion: null,
          subscription: null,
        },
      ),
    },
    tenantDomain: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(1),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn().mockResolvedValue(overrides.create ?? {
        id: 'dom-1',
        host: 'shop.example.com',
        type: 'CUSTOM',
        status: 'PENDING',
        verificationToken: 'token-1',
      }),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      delete: jest.fn().mockResolvedValue({}),
      count: jest.fn().mockResolvedValue(0),
    },
    subscriptionAddOn: {
      findMany: jest.fn().mockResolvedValue(
        (overrides.tenant?.subscription?.addOns ?? []).map((a: any) => ({
          subscriptionId: 'sub-1',
          slug: a.addOn?.slug ?? 'addon',
          features: a.addOn?.features,
          startedAt: new Date(Date.now() - 86_400_000),
          endedAt: null,
        })),
      ),
    },
    tenantPurchase: {
      findMany: jest.fn().mockResolvedValue(
        (overrides.tenant?.purchases ?? []).map((p: any) => ({
          tenantId: TENANT_ID, status: 'APPLIED', ...p,
        })),
      ),
    },
    $transaction: jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  };
  const domainConfig = {
    getConfig: () => config,
    resolveHost: jest.fn().mockReturnValue({ kind: 'custom', host: 'shop.example.com' }),
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const dnsLookup = {
    lookupTxt: jest.fn().mockResolvedValue(dnsResult()),
    lookupCname: jest.fn().mockResolvedValue(dnsResult()),
    lookupA: jest.fn().mockResolvedValue(dnsResult()),
    lookupAaaa: jest.fn().mockResolvedValue(dnsResult()),
    isZoneApex: jest.fn().mockResolvedValue(false),
  };
  const probe = { probe: jest.fn().mockResolvedValue(false) };
  return {
    prisma,
    domainConfig,
    audit,
    dnsLookup,
    probe,
    service: withActor(new DomainsService(domainConfig as any, audit as any, dnsLookup as any, probe as any, attachSqlFake(prisma, audit) as any)),
  };
}

describe('DomainsService — add', () => {
  it('creates a custom domain with a verification token and DNS instructions', async () => {
    const { service, prisma } = makeService();

    const result = await service.addDomain(
      TENANT_ID,
      { host: 'Shop.Example.com', type: 'CUSTOM' } as any,
    );

    expect(prisma.tenantDomain.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: TENANT_ID,
        host: 'shop.example.com',
        type: 'CUSTOM',
        status: 'PENDING',
        isPrimary: false,
        verificationToken: expect.stringMatching(/^[0-9a-f]{48}$/),
      }),
    });
    expect(result.dns).toMatchObject({
      mode: 'cname',
      cname: { name: 'shop.example.com', value: 'cname.ecomate.bd' },
      txt: {
        name: '_ecomate-verify.shop.example.com',
        value: expect.stringMatching(/^[0-9a-f]{48}$/),
      },
      records: [
        { type: 'CNAME', name: 'shop.example.com', value: 'cname.ecomate.bd' },
        {
          type: 'TXT',
          name: '_ecomate-verify.shop.example.com',
          value: expect.stringMatching(/^[0-9a-f]{48}$/),
        },
      ],
    });
  });

  it('rejects platform and base-domain hosts when added as custom', async () => {
    const { service, domainConfig } = makeService();

    domainConfig.resolveHost.mockReturnValueOnce({
      kind: 'platform',
      role: 'landing',
      host: 'www.ecomate.bd',
    });
    await expect(
      service.addDomain(TENANT_ID, {
        host: 'www.ecomate.bd',
        type: 'CUSTOM',
      } as any),
    ).rejects.toBeInstanceOf(BadRequestException);

    domainConfig.resolveHost.mockReturnValueOnce({
      kind: 'tenant',
      slug: 'acme',
      baseDomain: 'ecomate.bd',
      canonicalHost: 'acme.ecomate.bd',
      isAlias: false,
    });
    await expect(
      service.addDomain(TENANT_ID, {
        host: 'acme.ecomate.bd',
        type: 'CUSTOM',
      } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('infers SUBDOMAIN for the tenant own base-domain host', async () => {
    const { service, prisma, domainConfig } = makeService();
    domainConfig.resolveHost.mockReturnValueOnce({
      kind: 'tenant',
      slug: 'acme',
      baseDomain: 'ecomate.bd',
      canonicalHost: 'acme.ecomate.bd',
      isAlias: false,
    });

    const result = await service.addDomain(TENANT_ID, {
      host: 'acme.ecomate.bd',
    } as any);

    expect(prisma.tenantDomain.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        host: 'acme.ecomate.bd',
        type: 'SUBDOMAIN',
        verificationToken: null,
      }),
    });
    expect(result.dns).toBeNull();
  });

  it('rejects a base-domain host that belongs to another tenant', async () => {
    const { service, domainConfig } = makeService();
    domainConfig.resolveHost.mockReturnValueOnce({
      kind: 'tenant',
      slug: 'other',
      baseDomain: 'ecomate.bd',
      canonicalHost: 'other.ecomate.bd',
      isAlias: false,
    });

    await expect(
      service.addDomain(TENANT_ID, { host: 'other.ecomate.bd' } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each(['localhost', 'backend', '127.0.0.1', 'not_a_host', 'no-dot'])(
    'rejects internal/invalid host %s',
    async (host) => {
      const { service } = makeService();
      await expect(
        service.addDomain(TENANT_ID, { host } as any),
      ).rejects.toBeInstanceOf(BadRequestException);
    },
  );

  it('maps a duplicate host to a generic conflict', async () => {
    const { service, prisma } = makeService();
    prisma.tenantDomain.create.mockRejectedValue({ code: 'P2002' });

    await expect(
      service.addDomain(TENANT_ID, { host: 'shop.example.com' } as any),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('lists all tenant domains with tenant context', async () => {
    const { service, prisma } = makeService();
    prisma.tenantDomain.findMany.mockResolvedValue([
      {
        id: 'dom-1',
        host: 'shop.example.com',
        status: 'PENDING',
        tenant: { id: TENANT_ID, name: 'Acme', slug: 'acme' },
      },
    ]);
    prisma.tenantDomain.count.mockResolvedValue(1);

    const result = await service.listAll({
      status: 'PENDING',
      search: 'acme',
    });

    const call = prisma.__sqlCalls.find((c: any) => c.sql.includes('TenantDomain'));
    expect(JSON.stringify(call.params)).toContain('PENDING');
    expect(JSON.stringify(call.params)).toContain('acme');
    expect(result.meta.total).toBe(1);
  });

  it('forces a recheck and audits the result', async () => {
    const { service, prisma, audit } = makeService();
    prisma.tenantDomain.findUnique.mockResolvedValue({
      id: 'dom-1',
      tenantId: TENANT_ID,
    });
    prisma.tenantDomain.findFirst.mockResolvedValue({
      id: 'dom-1',
      tenantId: TENANT_ID,
      host: 'acme.ecomate.bd',
      type: 'SUBDOMAIN',
      status: 'VERIFIED',
      verificationToken: null,
    });

    const result = await service.recheck('dom-1');

    expect(result.verified).toBe(true);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'tenant.domain.recheck' }),
    );
  });

  it('enforces the custom_domain plan feature when a plan exists', async () => {
    const { service } = makeService({
      tenant: {
        id: TENANT_ID,
        slug: 'acme',
        planVersion: null,
        subscription: { planVersion: { features: ['admin_products'] } },
      },
    });

    await expect(
      service.addDomain(TENANT_ID, { host: 'shop.example.com' } as any),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it.each([['custom_domain'], ['*']])(
    'allows custom domains for plan features %s',
    async (feature) => {
      const { service } = makeService({
        tenant: {
          id: TENANT_ID,
          slug: 'acme',
          planVersion: null,
          subscription: { planVersion: { features: [feature] } },
        },
      });

      await expect(
        service.addDomain(TENANT_ID, { host: 'shop.example.com' } as any),
      ).resolves.toMatchObject({ domain: expect.any(Object) });
    },
  );

  it('allows custom domains when an ACTIVE add-on grants custom_domain (live bug 2026-12-04)', async () => {
    // Regression: attaching the custom-domain add-on showed "Attached" in
    // the console while this gate read PLAN features alone and 403'd the
    // exact domain the add-on grants. The gate must use the same
    // effective union (plan + active add-ons + feature unlocks) the
    // registry enforces from.
    const { service } = makeService({
      tenant: {
        id: TENANT_ID,
        slug: 'acme',
        planVersion: null,
        subscription: {
          planVersion: { features: ['admin_products'] },
          addOns: [{ addOn: { features: ['custom_domain'] } }],
        },
        purchases: [],
      },
    });

    await expect(
      service.addDomain(TENANT_ID, { host: 'shop.example.com' } as any),
    ).resolves.toMatchObject({ domain: expect.any(Object) });
  });

  it('allows custom domains when an APPLIED feature-unlock purchase grants custom_domain', async () => {
    const { service } = makeService({
      tenant: {
        id: TENANT_ID,
        slug: 'acme',
        planVersion: null,
        subscription: { planVersion: { features: ['admin_products'] } },
        purchases: [
          { type: 'FEATURE_UNLOCK', effect: { features: ['custom_domain'] } },
        ],
      },
    });

    await expect(
      service.addDomain(TENANT_ID, { host: 'shop.example.com' } as any),
    ).resolves.toMatchObject({ domain: expect.any(Object) });
  });

  it('still 403s when neither the plan nor any add-on grants custom_domain', async () => {
    const { service } = makeService({
      tenant: {
        id: TENANT_ID,
        slug: 'acme',
        planVersion: null,
        subscription: {
          planVersion: { features: ['admin_products'] },
          addOns: [{ addOn: { features: ['inbox'] } }],
        },
        purchases: [],
      },
    });

    await expect(
      service.addDomain(TENANT_ID, { host: 'shop.example.com' } as any),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('DomainsService — verify', () => {
  const customDomain = {
    id: 'dom-1',
    tenantId: TENANT_ID,
    host: 'shop.example.com',
    type: 'CUSTOM',
    status: 'PENDING',
    verificationToken: 'abc123',
    isPrimary: false,
    role: 'STANDARD',
    isApex: false,
    makePrimaryOnVerify: false,
  };

  it('verifies ownership + routing and promotes the custom domain to primary', async () => {
    const { service, prisma, dnsLookup } = makeService();
    prisma.tenantDomain.findFirst.mockResolvedValue(customDomain);
    dnsLookup.lookupTxt.mockResolvedValue(
      dnsResult({ values: ['abc123'], result: 'found', source: 'public-resolver' }),
    );
    dnsLookup.lookupCname.mockResolvedValue(
      dnsResult({ values: ['cname.ecomate.bd.'], result: 'found', source: 'public-resolver' }),
    );
    prisma.tenantDomain.update.mockResolvedValue({
      ...customDomain,
      status: 'VERIFIED',
      isPrimary: true,
    });

    const result = await service.verify(TENANT_ID, 'dom-1');

    expect(result.verified).toBe(true);
    expect(result.checks.txt.found).toEqual(['abc123']);
    expect(prisma.tenantDomain.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: TENANT_ID }),
        data: { isPrimary: false },
      }),
    );
    expect(prisma.tenantDomain.update).toHaveBeenCalledWith({
      where: { id: 'dom-1' },
      data: expect.objectContaining({
        status: 'VERIFIED',
        isPrimary: true,
        tlsStatus: 'PENDING',
      }),
    });
  });

  it('verifies via the authoritative nameserver without waiting out a negative cache (live bug 2026-12-04)', async () => {
    // The lookup service already did the cache-busting escalation: the
    // public resolver negative-cached the pre-creation NXDOMAIN, the
    // zone's authoritative nameserver answered. verify() must honour a
    // found result regardless of which source answered.
    const { service, prisma, dnsLookup } = makeService();
    prisma.tenantDomain.findFirst.mockResolvedValue(customDomain);
    dnsLookup.lookupTxt.mockResolvedValue(
      dnsResult({ values: ['abc123'], result: 'found', source: 'authoritative:ns1.zone.example' }),
    );
    dnsLookup.lookupCname.mockResolvedValue(
      dnsResult({ values: ['cname.ecomate.bd'], result: 'found', source: 'authoritative:ns1.zone.example' }),
    );
    prisma.tenantDomain.update.mockResolvedValue({
      ...customDomain,
      status: 'VERIFIED',
      isPrimary: true,
    });

    const result = await service.verify(TENANT_ID, 'dom-1');

    expect(result.verified).toBe(true);
    expect(result.checks.txt.source).toBe('authoritative:ns1.zone.example');
    expect(result.checks.cname.source).toBe('authoritative:ns1.zone.example');
  });

  it('keeps the domain pending and records the check when DNS is incomplete', async () => {
    const { service, prisma, dnsLookup } = makeService();
    prisma.tenantDomain.findFirst.mockResolvedValue(customDomain);
    dnsLookup.lookupTxt.mockResolvedValue(
      dnsResult({ values: ['wrong'], result: 'found' }),
    );
    dnsLookup.lookupCname.mockResolvedValue(dnsResult({ result: 'not-found' }));
    prisma.tenantDomain.update.mockResolvedValue(customDomain);

    const result = await service.verify(TENANT_ID, 'dom-1');

    expect(result.verified).toBe(false);
    expect(result.checks.txt.ok).toBe(false);
    expect(result.checks.cname.ok).toBe(false);
    expect(prisma.tenantDomain.update).toHaveBeenCalledWith({
      where: { id: 'dom-1' },
      data: { lastCheckedAt: expect.any(Date), isApex: false },
    });
    expect(prisma.tenantDomain.updateMany).not.toHaveBeenCalled();
  });

  it('surfaces a resolver error as a retryable checking state, never as verified', async () => {
    const { service, prisma, dnsLookup } = makeService();
    prisma.tenantDomain.findFirst.mockResolvedValue(customDomain);
    dnsLookup.lookupTxt.mockResolvedValue(
      dnsResult({ result: 'resolver-error', source: 'authoritative-unreachable' }),
    );
    dnsLookup.lookupCname.mockResolvedValue(
      dnsResult({ result: 'resolver-error', source: 'authoritative-unreachable' }),
    );
    prisma.tenantDomain.update.mockResolvedValue(customDomain);

    const result = await service.verify(TENANT_ID, 'dom-1');

    expect(result.verified).toBe(false);
    expect(result.checks.txt.result).toBe('resolver-error');
    expect(result.checks.cname.result).toBe('resolver-error');
    expect(prisma.tenantDomain.updateMany).not.toHaveBeenCalled();
  });

  it('requires both the TXT proof and the CNAME target', async () => {
    const { service, prisma, dnsLookup } = makeService();
    prisma.tenantDomain.findFirst.mockResolvedValue(customDomain);
    dnsLookup.lookupTxt.mockResolvedValue(
      dnsResult({ values: ['abc123'], result: 'found' }),
    );
    dnsLookup.lookupCname.mockResolvedValue(
      dnsResult({ values: ['other.example.com'], result: 'found' }),
    );
    prisma.tenantDomain.update.mockResolvedValue(customDomain);

    const result = await service.verify(TENANT_ID, 'dom-1');
    expect(result.verified).toBe(false);
    expect(result.checks.txt.ok).toBe(true);
    expect(result.checks.cname.ok).toBe(false);
  });

  it('logs the result class and source but never the TXT token', async () => {
    const { service, prisma, dnsLookup } = makeService();
    prisma.tenantDomain.findFirst.mockResolvedValue(customDomain);
    dnsLookup.lookupTxt.mockResolvedValue(
      dnsResult({ values: ['abc123'], result: 'found', source: 'public-resolver' }),
    );
    dnsLookup.lookupCname.mockResolvedValue(
      dnsResult({ values: ['cname.ecomate.bd.'], result: 'found', source: 'public-resolver' }),
    );
    prisma.tenantDomain.update.mockResolvedValue(customDomain);
    const logSpy = jest.spyOn((service as any).logger, 'log').mockImplementation(() => {});

    await service.verify(TENANT_ID, 'dom-1');

    expect(logSpy).toHaveBeenCalledTimes(1);
    const message = logSpy.mock.calls[0][0] as string;
    expect(message).toContain('txt=found');
    expect(message).toContain('cname=found');
    expect(message).not.toContain('abc123');
    logSpy.mockRestore();
  });

  it('rejects an unknown tenant/domain pair', async () => {
    const { service, prisma } = makeService();
    prisma.tenantDomain.findFirst.mockResolvedValue(null);
    await expect(service.verify(TENANT_ID, 'dom-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});


describe('DomainsService — main/redirect/apex/proxied', () => {
  const base = {
    id: 'dom-1',
    tenantId: TENANT_ID,
    host: 'example.com',
    type: 'CUSTOM',
    status: 'PENDING',
    verificationToken: 'abc123',
    isPrimary: false,
    role: 'REDIRECT',
    isApex: true,
    makePrimaryOnVerify: false,
  };

  it('verifies apex by A record and never promotes a redirect alias', async () => {
    const { service, prisma, dnsLookup } = makeService();
    prisma.tenantDomain.findFirst.mockResolvedValue(base);
    prisma.tenantDomain.findMany.mockResolvedValue([
      { id: 'www', type: 'CUSTOM', status: 'VERIFIED', isPrimary: true, role: 'STANDARD' },
      base,
    ]);
    dnsLookup.isZoneApex.mockResolvedValue(true);
    dnsLookup.lookupTxt.mockResolvedValue(dnsResult({ values: ['abc123'], result: 'found' }));
    dnsLookup.lookupA.mockResolvedValue(dnsResult({ values: ['203.0.113.10'], result: 'found' }));
    prisma.tenantDomain.update.mockResolvedValue({ ...base, status: 'VERIFIED' });

    const result = await service.verify(TENANT_ID, 'dom-1');

    expect(result.verified).toBe(true);
    expect(result.checks.traffic.via).toBe('a');
    expect(result.dns?.mode).toBe('apex');
    expect(result.dns?.records).toContainEqual({ type: 'A', name: 'example.com', value: '203.0.113.10' });
    expect(prisma.tenantDomain.updateMany).not.toHaveBeenCalled();
    expect(prisma.tenantDomain.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ isPrimary: false }) }),
    );
  });

  it('verifies proxied host by HTTP probe only after TXT passes', async () => {
    const { service, prisma, dnsLookup, probe } = makeService();
    const proxied = { ...base, host: 'www.example.com', role: 'STANDARD', isApex: false };
    prisma.tenantDomain.findFirst.mockResolvedValue(proxied);
    dnsLookup.lookupTxt.mockResolvedValue(dnsResult({ values: ['abc123'], result: 'found' }));
    dnsLookup.lookupA.mockResolvedValue(dnsResult({ values: ['104.21.1.1'], result: 'found' }));
    probe.probe.mockResolvedValue(true);
    prisma.tenantDomain.update.mockResolvedValue({ ...proxied, status: 'VERIFIED', isPrimary: true });

    const result = await service.verify(TENANT_ID, 'dom-1');
    expect(result.verified).toBe(true);
    expect(result.checks.traffic.via).toBe('http-probe');
    expect(probe.probe).toHaveBeenCalledWith('www.example.com');
  });

  it('does not probe when TXT ownership fails', async () => {
    const { service, prisma, dnsLookup, probe } = makeService();
    prisma.tenantDomain.findFirst.mockResolvedValue(base);
    dnsLookup.lookupTxt.mockResolvedValue(dnsResult({ values: ['wrong'], result: 'found' }));
    prisma.tenantDomain.update.mockResolvedValue(base);
    const result = await service.verify(TENANT_ID, 'dom-1');
    expect(result.verified).toBe(false);
    expect(probe.probe).not.toHaveBeenCalled();
  });

  it('standard domain beside an existing main does not steal main', async () => {
    const { service, prisma, dnsLookup } = makeService();
    const shop = { ...base, host: 'shop.example.com', role: 'STANDARD', isApex: false };
    prisma.tenantDomain.findFirst.mockResolvedValue(shop);
    prisma.tenantDomain.findMany.mockResolvedValue([
      { id: 'www', type: 'CUSTOM', status: 'VERIFIED', isPrimary: true, role: 'STANDARD' },
      shop,
    ]);
    dnsLookup.lookupTxt.mockResolvedValue(dnsResult({ values: ['abc123'], result: 'found' }));
    dnsLookup.lookupCname.mockResolvedValue(dnsResult({ values: ['cname.ecomate.bd'], result: 'found' }));
    prisma.tenantDomain.update.mockResolvedValue({ ...shop, status: 'VERIFIED' });
    await service.verify(TENANT_ID, 'dom-1');
    expect(prisma.tenantDomain.updateMany).not.toHaveBeenCalled();
  });

  it('setMain and setRedirect enforce verified/non-main rules', async () => {
    const { service, prisma } = makeService();
    prisma.tenantDomain.findFirst.mockResolvedValue({ ...base, status: 'VERIFIED' });
    prisma.tenantDomain.update.mockResolvedValue({ ...base, status: 'VERIFIED', isPrimary: true, role: 'STANDARD' });
    await service.setMain(TENANT_ID, 'dom-1');
    expect(prisma.tenantDomain.updateMany).toHaveBeenCalled();

    prisma.tenantDomain.findFirst.mockResolvedValue({ ...base, status: 'VERIFIED', isPrimary: true, role: 'STANDARD' });
    await expect(service.setRedirect(TENANT_ID, 'dom-1', true)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses removing main while redirects point to it', async () => {
    const { service, prisma } = makeService();
    prisma.tenantDomain.findFirst.mockResolvedValue({ ...base, status: 'VERIFIED', isPrimary: true, role: 'STANDARD' });
    prisma.tenantDomain.count.mockResolvedValue(1);
    await expect(service.remove(TENANT_ID, 'dom-1')).rejects.toBeInstanceOf(ConflictException);
  });

  it('resolves redirect target only for verified explicit aliases', async () => {
    const { service, prisma } = makeService();
    prisma.tenantDomain.findUnique.mockResolvedValue({
      tenantId: TENANT_ID, type: 'CUSTOM', role: 'REDIRECT', status: 'VERIFIED', isPrimary: false,
      tenant: { status: 'ACTIVE' },
    });
    prisma.tenantDomain.findFirst.mockImplementation(async ({ where }: any) =>
      where?.host
        ? {
            tenantId: TENANT_ID, type: 'CUSTOM', role: 'REDIRECT',
            status: 'VERIFIED', isPrimary: false, tenant_status: 'ACTIVE',
            tenant: { status: 'ACTIVE' },
          }
        : { host: 'www.example.com', tenantId: TENANT_ID, isPrimary: true },
    );
    await expect(service.resolveRedirectTarget('example.com')).resolves.toBe('www.example.com');
  });

  it('redirects the platform apex to the canonical www host', async () => {
    const { service, prisma } = makeService();
    // No TenantDomain row for the apex: the redirect comes from the
    // primary-domain config, not the database (2026-12-07: the staging
    // apex staging.ecomate.bd served nothing while www worked).
    prisma.tenantDomain.findUnique.mockResolvedValue(null);
    await expect(service.resolveRedirectTarget('ecomate.bd')).resolves.toBe('www.ecomate.bd');
    await expect(service.resolveRedirectTarget('Ecomate.BD.')).resolves.toBe('www.ecomate.bd');
    // The www host itself is canonical — it must not redirect.
    await expect(service.resolveRedirectTarget('www.ecomate.bd')).resolves.toBe(null);
    expect(prisma.tenantDomain.findUnique).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { host: 'ecomate.bd' } }),
    );
  });
});

describe('DomainsService — remove + TLS allowlist', () => {
  it('removes a custom domain and restores the subdomain as primary', async () => {
    const { service, prisma } = makeService();
    prisma.tenantDomain.findFirst.mockImplementation(async ({ where }: any) =>
      where?.type === 'SUBDOMAIN'
        ? { id: 'sub-1', tenantId: TENANT_ID, type: 'SUBDOMAIN' }
        : {
            id: 'dom-1',
            tenantId: TENANT_ID,
            host: 'shop.example.com',
            type: 'CUSTOM',
            isPrimary: true,
          },
    );

    const result = await service.remove(TENANT_ID, 'dom-1');
    expect(result.deleted).toBe(true);
    expect(prisma.tenantDomain.delete).toHaveBeenCalledWith({
      where: { id: 'dom-1' },
    });
    expect(
      prisma.tenantDomain.update.mock.calls.length +
        prisma.tenantDomain.updateMany.mock.calls.length,
    ).toBeGreaterThan(0);
    expect(
      JSON.stringify([
        ...prisma.tenantDomain.update.mock.calls,
        ...prisma.tenantDomain.updateMany.mock.calls,
      ]),
    ).toContain('isPrimary');
  });

  it('refuses to remove the tenant subdomain', async () => {
    const { service, prisma } = makeService();
    prisma.tenantDomain.findFirst.mockResolvedValue({
      id: 'sub-1',
      tenantId: TENANT_ID,
      type: 'SUBDOMAIN',
    });
    await expect(service.remove(TENANT_ID, 'sub-1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('allows known tenant hosts for on-demand TLS only', async () => {
    const { service, prisma } = makeService();

    prisma.tenantDomain.findUnique.mockResolvedValue({
      type: 'SUBDOMAIN',
      status: 'PENDING',
      tenant: { status: 'ACTIVE' },
    });
    expect(await service.isTlsHostAllowed('ACME.ecomate.bd.')).toBe(true);

    prisma.tenantDomain.findUnique.mockResolvedValue({
      type: 'CUSTOM',
      status: 'PENDING',
      tenant: { status: 'ACTIVE' },
    });
    expect(await service.isTlsHostAllowed('shop.example.com')).toBe(false);

    prisma.tenantDomain.findUnique.mockResolvedValue({
      type: 'CUSTOM',
      status: 'VERIFIED',
      tenant: { status: 'ACTIVE' },
    });
    expect(await service.isTlsHostAllowed('shop.example.com')).toBe(true);

    prisma.tenantDomain.findUnique.mockResolvedValue({
      type: 'SUBDOMAIN',
      status: 'PENDING',
      tenant: { status: 'DELETED' },
    });
    expect(await service.isTlsHostAllowed('gone.ecomate.bd')).toBe(false);

    prisma.tenantDomain.findUnique.mockResolvedValue(null);
    expect(await service.isTlsHostAllowed('unknown.example.com')).toBe(false);
  });

  it('allows the platform apex for on-demand TLS', async () => {
    const { service, prisma } = makeService();
    // No TenantDomain row for the apex and resolveHost() reports it as
    // platform/landing, not tenant — the apex must still get a
    // certificate so the :443 edge can 308 it to www (2026-12-07:
    // staging.ecomate.bd had no cert and served nothing).
    prisma.tenantDomain.findUnique.mockResolvedValue(null);
    expect(await service.isTlsHostAllowed('ecomate.bd')).toBe(true);
    expect(await service.isTlsHostAllowed('Ecomate.BD.')).toBe(true);
    expect(prisma.tenantDomain.findUnique).not.toHaveBeenCalled();
  });
});

describe('DomainsService — TLS allowlist for unstored base-domain hosts', () => {
  // A primary-domain move leaves stored SUBDOMAIN rows on the OLD base,
  // so {slug}.{new base} has no TenantDomain row — but the backend
  // resolver is dynamic and serves it, so the TLS ask gate must allow it
  // (otherwise Caddy aborts the handshake for the new host).
  function tenantResolution(slug: string) {
    return {
      kind: 'tenant',
      slug,
      baseDomain: 'staging.faah.net',
      canonicalHost: `${slug}.staging.faah.net`,
      isAlias: false,
    };
  }

  it('allows a {slug}.{base} host with no stored row when the tenant exists', async () => {
    const { service, prisma, domainConfig } = makeService();
    prisma.tenantDomain.findUnique.mockResolvedValue(null);
    (domainConfig.resolveHost as jest.Mock).mockReturnValue(
      tenantResolution('acme'),
    );
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: 'acme',
      status: 'ACTIVE',
    });

    expect(await service.isTlsHostAllowed('acme.staging.faah.net')).toBe(
      true,
    );
    // Slug lookup hits the unique index on Tenant.slug.
    const call = prisma.__sqlCalls.find(
      (c: any) => c.sql.includes('"Tenant"') && c.params.includes('acme'),
    );
    expect(call).toBeDefined();
  });

  it('denies a {slug}.{base} host when no tenant owns the slug', async () => {
    const { service, prisma, domainConfig } = makeService();
    prisma.tenantDomain.findUnique.mockResolvedValue(null);
    (domainConfig.resolveHost as jest.Mock).mockReturnValue(
      tenantResolution('ghost'),
    );
    prisma.tenant.findUnique.mockResolvedValue(null);

    expect(await service.isTlsHostAllowed('ghost.staging.faah.net')).toBe(
      false,
    );
  });

  it('denies a {slug}.{base} host whose tenant is deleted', async () => {
    const { service, prisma, domainConfig } = makeService();
    prisma.tenantDomain.findUnique.mockResolvedValue(null);
    (domainConfig.resolveHost as jest.Mock).mockReturnValue(
      tenantResolution('gone'),
    );
    prisma.tenant.findUnique.mockResolvedValue({
      id: 'tenant-9',
      slug: 'gone',
      status: 'DELETED',
    });

    expect(await service.isTlsHostAllowed('gone.staging.faah.net')).toBe(
      false,
    );
  });

  it('denies non-tenant resolutions even when a tenant row exists', async () => {
    const { service, prisma, domainConfig } = makeService();
    prisma.tenantDomain.findUnique.mockResolvedValue(null);
    // Reserved/dotted slugs resolve as 'unknown' in DomainConfigService —
    // the gate must never fall through to a tenant lookup for them.
    (domainConfig.resolveHost as jest.Mock).mockReturnValue({
      kind: 'unknown',
      host: 'www.staging.faah.net',
    });
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: 'www',
      status: 'ACTIVE',
    });

    expect(await service.isTlsHostAllowed('www.staging.faah.net')).toBe(
      false,
    );
    expect(prisma.tenant.findUnique).not.toHaveBeenCalled();
  });

  it('keeps custom-domain rules: unverified denied, verified/active allowed', async () => {
    const { service, prisma } = makeService();

    prisma.tenantDomain.findUnique.mockResolvedValue({
      type: 'CUSTOM',
      status: 'PENDING',
      tenant: { status: 'ACTIVE' },
    });
    expect(await service.isTlsHostAllowed('shop.example.com')).toBe(false);

    prisma.tenantDomain.findUnique.mockResolvedValue({
      type: 'CUSTOM',
      status: 'ACTIVE',
      tenant: { status: 'ACTIVE' },
    });
    expect(await service.isTlsHostAllowed('shop.example.com')).toBe(true);
  });
});
