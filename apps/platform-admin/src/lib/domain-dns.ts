import type { DomainConfig, TenantDomain } from '../types';

export interface DomainDnsRecord {
  type: 'A' | 'AAAA' | 'CNAME' | 'TXT';
  name: string;
  value: string;
}

export interface DomainDnsInstructions {
  records: DomainDnsRecord[];
  /** Apex host but no edge IP configured yet — traffic record cannot be shown. */
  missingEdgeIp: boolean;
}

/**
 * Full DNS setup records for a pending/failed custom domain.
 * Apex hosts cannot CNAME, so they publish A/AAAA from the configured
 * edge IPs; subdomains CNAME to the configured target. Ownership is
 * always the TXT record with the complete verification token.
 */
export function domainDnsInstructions(
  domain: TenantDomain,
  config: DomainConfig,
): DomainDnsInstructions | null {
  if (domain.type !== 'CUSTOM') return null;
  if (domain.status !== 'PENDING' && domain.status !== 'FAILED') return null;

  const records: DomainDnsRecord[] = [];
  const isApex = domain.isApex ?? domain.host.split('.').length === 2;
  let missingEdgeIp = false;

  if (isApex) {
    const ipv4 = config.customDomainEdgeIpv4 ?? [];
    const ipv6 = config.customDomainEdgeIpv6 ?? [];
    for (const value of ipv4) records.push({ type: 'A', name: domain.host, value });
    for (const value of ipv6) records.push({ type: 'AAAA', name: domain.host, value });
    missingEdgeIp = records.length === 0;
  } else if (config.customDomainCname) {
    records.push({
      type: 'CNAME',
      name: domain.host,
      value: config.customDomainCname,
    });
  }

  if (domain.verificationToken) {
    records.push({
      type: 'TXT',
      name: `_ecomate-verify.${domain.host}`,
      value: domain.verificationToken,
    });
  }

  return { records, missingEdgeIp };
}
