import { Injectable, Optional } from '@nestjs/common';
import { isIP } from 'net';
import { Resolver } from 'node:dns/promises';

/**
 * Cache-busting DNS lookups for custom-domain verification.
 *
 * Live bug (2026-12-04, roadmap §0.2 item 5): verification used the
 * top-level `node:dns/promises` functions, which resolve through the OS
 * resolver. The OS resolver negative-caches the pre-creation
 * NXDOMAIN/NODATA answer for up to the zone's SOA minimum (1800 s on the
 * affected zones), so a domain whose records were publicly correct kept
 * reporting "not found" for ~30 minutes.
 *
 * Fix, per roadmap (a)-(d):
 * - (a) every lookup goes to explicit fresh resolvers — public resolvers
 *   first (`CUSTOM_DOMAIN_DNS_SERVERS`, default 1.1.1.1/8.8.8.8, fresh
 *   `Resolver` instances so no OS negative cache is involved), and when
 *   the answer is negative, the zone's AUTHORITATIVE nameservers
 *   directly (an authoritative answer cannot be a stale negative cache).
 * - (b) retries are bounded: public lookups retry once after 250 ms on
 *   resolver errors only (never on clean answers), authoritative fan-out
 *   is capped at 2 nameservers from up to 3 zone levels, and every
 *   resolver has a 2 s timeout with 2 tries. Cross-recheck pacing stays
 *   with the verification poller (lastCheckedAt gate) — this service
 *   never polls.
 * - (c) this service only LOOKS UP records; value comparison (exact TXT
 *   token and traffic target) stays in DomainsService — a pass is never
 *   faked here.
 * - (d) results carry a source ('public-resolver' | 'authoritative:<ns>')
 *   and a result class ('found' | 'not-found' | 'resolver-error') for
 *   logging and honest UI states. Callers must never log TXT values
 *   (they carry the verification token).
 */

export type DnsResultClass = 'found' | 'not-found' | 'resolver-error';

export interface DnsLookupResult {
  values: string[];
  result: DnsResultClass;
  /** Which source answered: 'public-resolver' | 'authoritative:<ns>'. */
  source: string;
}

const DEFAULT_PUBLIC_DNS_SERVERS = ['1.1.1.1', '8.8.8.8'];
const RESOLVER_TIMEOUT_MS = 2000;
const RESOLVER_TRIES = 2;
/** Only for resolver errors — clean answers are never retried. */
const PUBLIC_RETRY_BACKOFF_MS = 250;
const MAX_NAMESERVERS = 2;
/** Zone levels to walk up when discovering nameservers. */
const ZONE_WALK_LIMIT = 3;

interface MinimalResolver {
  resolveTxt(name: string): Promise<string[][]>;
  resolveCname(name: string): Promise<string[]>;
  resolveNs(name: string): Promise<string[]>;
  resolve4(name: string): Promise<string[]>;
  resolve6(name: string): Promise<string[]>;
  resolveSoa(name: string): Promise<{ nsname: string }>;
}

export type ResolverFactory = (servers?: string[]) => MinimalResolver;

export function defaultResolverFactory(servers?: string[]): MinimalResolver {
  const resolver = new Resolver({
    timeout: RESOLVER_TIMEOUT_MS,
    tries: RESOLVER_TRIES,
  });
  const validServers = (servers ?? []).filter((s) => isIP(s) !== 0);
  if (validServers.length > 0) {
    resolver.setServers(validServers);
  }
  return resolver;
}

function classifyError(err: unknown): DnsResultClass {
  const code = (err as { code?: string })?.code ?? '';
  // ENOTFOUND = NXDOMAIN, ENODATA = NOERROR without records of the
  // requested type — both are DEFINITIVE answers from the asked server,
  // not lookup failures.
  if (code === 'ENOTFOUND' || code === 'ENODATA') return 'not-found';
  return 'resolver-error';
}

function parentZoneOf(host: string): string | null {
  const dot = host.indexOf('.');
  if (dot === -1 || dot === host.length - 1) return null;
  return host.slice(dot + 1);
}

@Injectable()
export class DnsLookupService {
  private readonly resolverFactory: ResolverFactory;

  // @Optional: the factory is a test seam, not a Nest provider. Without
  // it Nest tries to resolve the bare Function type and crash-loops boot.
  constructor(
    @Optional() resolverFactory: ResolverFactory = defaultResolverFactory,
  ) {
    this.resolverFactory = resolverFactory;
  }

  async lookupTxt(name: string): Promise<DnsLookupResult> {
    return this.lookup(name, (resolver, n) =>
      resolver.resolveTxt(n).then((chunks) => chunks.map((c) => c.join(''))),
    );
  }

  async lookupCname(name: string): Promise<DnsLookupResult> {
    return this.lookup(name, (resolver, n) => resolver.resolveCname(n));
  }

  async lookupA(name: string): Promise<DnsLookupResult> {
    return this.lookup(name, (resolver, n) => resolver.resolve4(n));
  }

  async lookupAaaa(name: string): Promise<DnsLookupResult> {
    return this.lookup(name, (resolver, n) => resolver.resolve6(n));
  }

  /**
   * Zone-apex detection: an SOA record at the host itself means a
   * standard CNAME cannot live there (apex/root or delegated zone), so
   * traffic DNS must be A/AAAA. Resolver errors return null (unknown)
   * rather than guessing from label count — `example.co.uk` is an apex
   * with three labels and `shop.example.com` is not.
   */
  async isZoneApex(name: string): Promise<boolean | null> {
    const result = await this.lookup(name, (resolver, n) =>
      resolver.resolveSoa(n).then((soa) => [soa.nsname]),
    );
    if (result.result === 'found') return true;
    if (result.result === 'not-found') return false;
    return null;
  }

  private async lookup(
    name: string,
    query: (resolver: MinimalResolver, name: string) => Promise<string[]>,
  ): Promise<DnsLookupResult> {
    const publicResult = await this.publicQuery(name, query);
    if (publicResult.result === 'found') {
      return { values: publicResult.values, result: 'found', source: 'public-resolver' };
    }
    // Negative public answer → escalate to the zone's authoritative
    // nameservers: only they can rule out a negative cache.
    const authoritative = await this.authoritativeQuery(name, query);
    if (authoritative.result === 'found') {
      return { values: authoritative.values, result: 'found', source: authoritative.source };
    }
    if (authoritative.result === 'not-found') {
      return { values: [], result: 'not-found', source: authoritative.source };
    }
    // Authoritative unreachable/unanswerable: the negative public answer
    // could still be a negative cache — report a retryable lookup error,
    // never a confident "not found".
    return { values: [], result: 'resolver-error', source: authoritative.source };
  }

  /** Fresh public resolvers; bounded retry on resolver errors only. */
  private async publicQuery(
    name: string,
    query: (resolver: MinimalResolver, name: string) => Promise<string[]>,
  ): Promise<{ values: string[]; result: DnsResultClass }> {
    let lastClass: DnsResultClass = 'resolver-error';
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, PUBLIC_RETRY_BACKOFF_MS));
      }
      let resolver: MinimalResolver;
      try {
        resolver = this.resolverFactory(this.publicServers());
      } catch {
        lastClass = 'resolver-error';
        continue;
      }
      try {
        const values = await query(resolver, name);
        return { values, result: 'found' };
      } catch (err) {
        lastClass = classifyError(err);
        if (lastClass === 'not-found') {
          // Clean negative from a fresh public resolver — retrying now
          // would only hammer it; the authoritative pass decides next.
          return { values: [], result: 'not-found' };
        }
      }
    }
    return { values: [], result: lastClass };
  }

  /**
   * Ask the zone's authoritative nameservers directly. A clean answer
   * (records, NXDOMAIN or NODATA) from the zone's own servers is by
   * construction free of resolver negative caching.
   */
  private async authoritativeQuery(
    name: string,
    query: (resolver: MinimalResolver, name: string) => Promise<string[]>,
  ): Promise<DnsLookupResult> {
    const nameservers = await this.discoverNameservers(name);
    if (nameservers.length === 0) {
      return { values: [], result: 'resolver-error', source: 'authoritative-unreachable' };
    }

    for (const ns of nameservers.slice(0, MAX_NAMESERVERS)) {
      const addresses = await this.resolveHostAddresses(ns);
      if (addresses.length === 0) continue;

      let resolver: MinimalResolver;
      try {
        resolver = this.resolverFactory(addresses);
      } catch {
        continue;
      }
      try {
        const values = await query(resolver, name);
        return { values, result: 'found', source: `authoritative:${ns}` };
      } catch (err) {
        const cls = classifyError(err);
        if (cls === 'not-found') {
          // Definitive NODATA/NXDOMAIN from the zone's own server.
          return { values: [], result: 'not-found', source: `authoritative:${ns}` };
        }
        // Try the next nameserver.
      }
    }
    return { values: [], result: 'resolver-error', source: 'authoritative-unreachable' };
  }

  /** NS discovery via the public resolvers, walking up the zone. */
  private async discoverNameservers(name: string): Promise<string[]> {
    let zone: string | null = name;
    for (let level = 0; level < ZONE_WALK_LIMIT && zone; level++) {
      try {
        const ns = await this.resolverFactory(this.publicServers()).resolveNs(zone);
        const cleaned = ns.map((n) => n.replace(/\.$/, '')).filter(Boolean);
        if (cleaned.length > 0) return cleaned;
      } catch {
        // Try the parent zone.
      }
      zone = parentZoneOf(zone);
    }
    return [];
  }

  private async resolveHostAddresses(host: string): Promise<string[]> {
    const publicResolver = this.resolverFactory(this.publicServers());
    try {
      const v4 = await publicResolver.resolve4(host);
      if (v4.length > 0) return v4;
    } catch {
      // Fall through to IPv6.
    }
    try {
      return await publicResolver.resolve6(host);
    } catch {
      return [];
    }
  }

  private publicServers(): string[] {
    const raw = process.env.CUSTOM_DOMAIN_DNS_SERVERS ?? '';
    const parsed = raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => isIP(s) !== 0);
    return parsed.length > 0 ? parsed : DEFAULT_PUBLIC_DNS_SERVERS;
  }
}
