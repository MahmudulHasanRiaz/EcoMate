import { DnsLookupService, type ResolverFactory } from '../dns-lookup.service';

interface FakeResolver {
  resolveTxt: jest.Mock;
  resolveCname: jest.Mock;
  resolveNs: jest.Mock;
  resolve4: jest.Mock;
  resolve6: jest.Mock;
}

function makeFakeResolver(): FakeResolver {
  return {
    resolveTxt: jest.fn(),
    resolveCname: jest.fn(),
    resolveNs: jest.fn(),
    resolve4: jest.fn(),
    resolve6: jest.fn(),
  };
}

/**
 * Fake factory keyed by the servers list, mirroring the real behaviour:
 * public resolvers get the default/env server list, authoritative
 * resolvers get a nameserver's address.
 */
function makeFactory() {
  const resolvers = new Map<string, FakeResolver>();
  const created: Array<{ servers: string[]; resolver: FakeResolver }> = [];
  const getOrCreate = (servers: string[]): FakeResolver => {
    const key = servers.join(',') || 'default';
    let resolver = resolvers.get(key);
    if (!resolver) {
      resolver = makeFakeResolver();
      resolvers.set(key, resolver);
      created.push({ servers, resolver });
    }
    return resolver;
  };
  const factory: ResolverFactory = (servers) => getOrCreate(servers ?? []);
  // Lazy-create so tests can configure behaviour before the first lookup.
  const publicResolver = () => getOrCreate(['1.1.1.1', '8.8.8.8']);
  const authoritativeResolver = (nsIp: string) => getOrCreate([nsIp]);
  return { factory, created, publicResolver, authoritativeResolver };
}

const err = (code: string) => Object.assign(new Error(code), { code });

describe('DnsLookupService (cache-busting custom-domain lookups)', () => {
  beforeEach(() => {
    delete process.env.CUSTOM_DOMAIN_DNS_SERVERS;
  });

  describe('TXT', () => {
    it('beats a negative-cached resolver: public says NXDOMAIN, authoritative returns the record', async () => {
      const { factory, publicResolver, authoritativeResolver } = makeFactory();
      const pub = publicResolver();
      pub.resolveTxt.mockRejectedValue(err('ENOTFOUND'));
      pub.resolveNs.mockResolvedValue(['ns1.zone.example.']);
      pub.resolve4.mockResolvedValue(['203.0.113.10']);
      const auth = authoritativeResolver('203.0.113.10');
      auth.resolveTxt.mockResolvedValue([['token-abc']]);

      const service = new DnsLookupService(factory);
      const result = await service.lookupTxt('_ecomate-verify.shop.example.com');

      expect(result.result).toBe('found');
      expect(result.source).toBe('authoritative:ns1.zone.example');
      expect(result.values).toEqual(['token-abc']);
      // The authoritative query went straight to the nameserver address.
      expect(auth.resolveTxt).toHaveBeenCalledWith('_ecomate-verify.shop.example.com');
    });

    it('short-circuits on a clean public answer without touching nameservers', async () => {
      const { factory, publicResolver } = makeFactory();
      const pub = publicResolver();
      pub.resolveTxt.mockResolvedValue([['ok', '123']]);

      const service = new DnsLookupService(factory);
      const result = await service.lookupTxt('_ecomate-verify.shop.example.com');

      expect(result.result).toBe('found');
      expect(result.source).toBe('public-resolver');
      expect(result.values).toEqual(['ok123']);
      expect(pub.resolveNs).not.toHaveBeenCalled();
    });

    it('reports a confident not-found when both public and authoritative cleanly answer NXDOMAIN/NODATA', async () => {
      const { factory, publicResolver, authoritativeResolver } = makeFactory();
      const pub = publicResolver();
      pub.resolveTxt.mockRejectedValue(err('ENOTFOUND'));
      pub.resolveNs.mockResolvedValue(['ns1.zone.example.']);
      pub.resolve4.mockResolvedValue(['203.0.113.10']);
      const auth = authoritativeResolver('203.0.113.10');
      auth.resolveTxt.mockRejectedValue(err('ENODATA'));

      const service = new DnsLookupService(factory);
      const result = await service.lookupTxt('_ecomate-verify.shop.example.com');

      expect(result.result).toBe('not-found');
      expect(result.source).toBe('authoritative:ns1.zone.example');
    });

    it('never fakes a pass on resolver errors: all sources failing yields the retryable resolver-error class', async () => {
      const { factory, publicResolver } = makeFactory();
      const pub = publicResolver();
      pub.resolveTxt.mockRejectedValue(err('ETIMEOUT'));
      pub.resolveNs.mockRejectedValue(err('ETIMEOUT'));

      const service = new DnsLookupService(factory);
      const result = await service.lookupTxt('_ecomate-verify.shop.example.com');

      expect(result.result).toBe('resolver-error');
      expect(result.source).toBe('authoritative-unreachable');
      // Bounded: exactly one in-call retry, and the NS walk stops after
      // the zone-walk limit (name + 2 parents = 3 discovery queries).
      expect(pub.resolveTxt).toHaveBeenCalledTimes(2);
      expect(pub.resolveNs).toHaveBeenCalledTimes(3);
    });

    it('retries once after a resolver error and succeeds', async () => {
      const { factory, publicResolver } = makeFactory();
      const pub = publicResolver();
      pub.resolveTxt
        .mockRejectedValueOnce(err('ESERVFAIL'))
        .mockResolvedValueOnce([['token']]);

      const service = new DnsLookupService(factory);
      const result = await service.lookupTxt('_ecomate-verify.shop.example.com');

      expect(result.result).toBe('found');
      expect(result.source).toBe('public-resolver');
      expect(pub.resolveTxt).toHaveBeenCalledTimes(2);
    });

    it('falls back to the authoritative server when the public resolvers keep erroring', async () => {
      const { factory, publicResolver, authoritativeResolver } = makeFactory();
      const pub = publicResolver();
      pub.resolveTxt.mockRejectedValue(err('ETIMEOUT'));
      pub.resolveNs.mockResolvedValue(['ns2.zone.example.']);
      pub.resolve4.mockRejectedValue(err('ENOTFOUND'));
      pub.resolve6.mockResolvedValue(['2001:db8::53']);
      const auth = authoritativeResolver('2001:db8::53');
      auth.resolveTxt.mockResolvedValue([['token-xyz']]);

      const service = new DnsLookupService(factory);
      const result = await service.lookupTxt('_ecomate-verify.shop.example.com');

      expect(result.result).toBe('found');
      expect(result.source).toBe('authoritative:ns2.zone.example');
    });

    it('walks up to the parent zone when the host itself has no NS answer', async () => {
      const { factory, publicResolver, authoritativeResolver } = makeFactory();
      const pub = publicResolver();
      pub.resolveTxt.mockRejectedValue(err('ENOTFOUND'));
      pub.resolveNs
        .mockRejectedValueOnce(err('ENODATA')) // shop.example.com
        .mockResolvedValueOnce(['ns1.example.com.']); // example.com
      pub.resolve4.mockResolvedValue(['203.0.113.99']);
      const auth = authoritativeResolver('203.0.113.99');
      auth.resolveTxt.mockResolvedValue([['deep-token']]);

      const service = new DnsLookupService(factory);
      const result = await service.lookupTxt('_ecomate-verify.shop.example.com');

      expect(result.result).toBe('found');
      expect(result.source).toBe('authoritative:ns1.example.com');
      expect(pub.resolveNs).toHaveBeenCalledTimes(2);
    });

    it('caps the nameserver fan-out at two servers', async () => {
      const { factory, publicResolver } = makeFactory();
      const pub = publicResolver();
      pub.resolveTxt.mockRejectedValue(err('ENOTFOUND'));
      pub.resolveNs.mockResolvedValue(['ns1.', 'ns2.', 'ns3.', 'ns4.']);
      pub.resolve4.mockResolvedValue(['203.0.113.1']);

      const service = new DnsLookupService(factory);
      await service.lookupTxt('_ecomate-verify.shop.example.com');

      // 1 NS discovery + up to 2 A lookups for the 2 capped nameservers.
      expect(pub.resolve4).toHaveBeenCalledTimes(2);
    });
  });

  describe('CNAME', () => {
    it('returns the CNAME chain from the authoritative server when the public resolver negative-caches', async () => {
      const { factory, publicResolver, authoritativeResolver } = makeFactory();
      const pub = publicResolver();
      pub.resolveCname.mockRejectedValue(err('ENOTFOUND'));
      pub.resolveNs.mockResolvedValue(['ns1.zone.example.']);
      pub.resolve4.mockResolvedValue(['203.0.113.10']);
      const auth = authoritativeResolver('203.0.113.10');
      auth.resolveCname.mockResolvedValue(['cname.ecomate.bd.']);

      const service = new DnsLookupService(factory);
      const result = await service.lookupCname('www.customer-site.com');

      expect(result.result).toBe('found');
      expect(result.values).toEqual(['cname.ecomate.bd.']);
      expect(result.source).toBe('authoritative:ns1.zone.example');
    });

    it('reports not-found when the host has no CNAME anywhere', async () => {
      const { factory, publicResolver, authoritativeResolver } = makeFactory();
      const pub = publicResolver();
      pub.resolveCname.mockRejectedValue(err('ENODATA'));
      pub.resolveNs.mockResolvedValue(['ns1.zone.example.']);
      pub.resolve4.mockResolvedValue(['203.0.113.10']);
      const auth = authoritativeResolver('203.0.113.10');
      auth.resolveCname.mockRejectedValue(err('ENODATA'));

      const service = new DnsLookupService(factory);
      const result = await service.lookupCname('www.customer-site.com');

      expect(result.result).toBe('not-found');
      expect(result.values).toEqual([]);
    });
  });

  describe('server configuration', () => {
    it('uses CUSTOM_DOMAIN_DNS_SERVERS when valid IPs are configured', async () => {
      const created: Array<{ servers: string[]; resolver: FakeResolver }> = [];
      process.env.CUSTOM_DOMAIN_DNS_SERVERS = '9.9.9.9,not-an-ip,149.112.112.112';
      const factory: ResolverFactory = (servers) => {
        const resolver = makeFakeResolver();
        created.push({ servers: servers ?? [], resolver });
        return resolver;
      };

      const service = new DnsLookupService(factory);
      await service.lookupTxt('_ecomate-verify.shop.example.com');

      expect(created[0].servers).toEqual(['9.9.9.9', '149.112.112.112']);
    });

    it('falls back to the defaults when nothing valid is configured', async () => {
      const created: Array<{ servers: string[]; resolver: FakeResolver }> = [];
      process.env.CUSTOM_DOMAIN_DNS_SERVERS = 'garbage';
      const factory: ResolverFactory = (servers) => {
        const resolver = makeFakeResolver();
        created.push({ servers: servers ?? [], resolver });
        return resolver;
      };

      const service = new DnsLookupService(factory);
      await service.lookupTxt('_ecomate-verify.shop.example.com');

      expect(created[0].servers).toEqual(['1.1.1.1', '8.8.8.8']);
    });
  });
});
