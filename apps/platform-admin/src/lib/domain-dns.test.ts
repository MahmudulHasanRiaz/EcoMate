import { describe, expect, it } from 'vitest';
import { domainDnsInstructions } from './domain-dns';
import type { DomainConfig, TenantDomain } from '../types';

const config = {
  customDomainCname: 'cname.example.net',
  customDomainEdgeIpv4: ['203.0.113.10'],
  customDomainEdgeIpv6: ['2001:db8::10'],
} as DomainConfig;

const domain = (over: Partial<TenantDomain>): TenantDomain => ({
  id: 'd1',
  host: 'example.com',
  type: 'CUSTOM',
  status: 'PENDING',
  isPrimary: false,
  isApex: true,
  verificationToken: 'full-verification-token-value',
  ...over,
});

describe('domainDnsInstructions', () => {
  it('shows apex A/AAAA plus the full TXT token', () => {
    expect(domainDnsInstructions(domain({}), config)).toEqual({
      missingEdgeIp: false,
      records: [
        { type: 'A', name: 'example.com', value: '203.0.113.10' },
        { type: 'AAAA', name: 'example.com', value: '2001:db8::10' },
        {
          type: 'TXT',
          name: '_ecomate-verify.example.com',
          value: 'full-verification-token-value',
        },
      ],
    });
  });

  it('shows subdomain CNAME plus TXT for failed domains', () => {
    const result = domainDnsInstructions(
      domain({ host: 'shop.example.com', isApex: false, status: 'FAILED' }),
      config,
    );
    expect(result?.records).toEqual([
      { type: 'CNAME', name: 'shop.example.com', value: 'cname.example.net' },
      {
        type: 'TXT',
        name: '_ecomate-verify.shop.example.com',
        value: 'full-verification-token-value',
      },
    ]);
  });

  it('flags a missing edge IP instead of inventing an apex record', () => {
    const result = domainDnsInstructions(domain({}), {
      ...config,
      customDomainEdgeIpv4: [],
      customDomainEdgeIpv6: [],
    });
    expect(result?.missingEdgeIp).toBe(true);
    expect(result?.records.map((r) => r.type)).toEqual(['TXT']);
  });

  it('returns null for verified and platform domains', () => {
    expect(domainDnsInstructions(domain({ status: 'VERIFIED' }), config)).toBeNull();
    expect(domainDnsInstructions(domain({ type: 'SUBDOMAIN' }), config)).toBeNull();
  });
});
