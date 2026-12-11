import { Injectable, Optional } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { request as httpRequest } from 'http';
import { request as httpsRequest } from 'https';
import { isPublicEdgeIp } from '../config/domain-config.service';
import { DnsLookupService } from './dns-lookup.service';

/**
 * HTTP-probe traffic proof for proxied custom domains (Cloudflare
 * orange-cloud): public DNS returns the proxy's IPs, so the origin
 * CNAME/A record is invisible and must not be required to verify.
 *
 * Flow: TXT ownership has already passed (DomainsService only probes
 * after that). The verifier resolves the host, connects DIRECTLY to a
 * resolved public IP (never a hostname — no DNS-rebinding window, no
 * private/reserved targets, no redirects, capped body/timeout) with
 * the tenant Host header, and asks /.well-known/ecomate-domain-probe
 * for an HMAC signature over host+nonce. Only the EcoMate edge (Caddy
 * routes that path to platform-api) can produce it. A domain owner
 * could relay the challenge, but TXT already proved they control the
 * domain — the probe's job is proving the proxied path reaches
 * EcoMate, not re-proving ownership.
 */

export const DOMAIN_PROBE_PATH = '/.well-known/ecomate-domain-probe';

export interface ProbeHttpResponse {
  status: number;
  body: string;
}

export type ProbeRequestFn = (
  ip: string,
  host: string,
  path: string,
  secure: boolean,
) => Promise<ProbeHttpResponse>;

const PROBE_TIMEOUT_MS = 4_000;
const PROBE_MAX_BODY = 4_096;
const MAX_PROBE_IPS = 2;

export function domainProbeSignature(
  secret: string,
  host: string,
  nonce: string,
): string {
  return createHmac('sha256', secret)
    .update(`ecomate-domain-probe:${host}:${nonce}`)
    .digest('hex');
}

function defaultProbeRequest(
  ip: string,
  host: string,
  path: string,
  secure: boolean,
): Promise<ProbeHttpResponse> {
  return new Promise((resolve, reject) => {
    const request = secure ? httpsRequest : httpRequest;
    const req = request(
      {
        host: ip,
        port: secure ? 443 : 80,
        path,
        method: 'GET',
        headers: { host, 'user-agent': 'EcoMate-Domain-Probe' },
        timeout: PROBE_TIMEOUT_MS,
        // SNI must carry the tenant host so a proxied/edge TLS stack
        // routes the right zone/vhost. Certificate validity is NOT the
        // proof here (origin cert may still be issuing — Flexible/Full
        // stage); the HMAC signature is.
        ...(secure ? { servername: host, rejectUnauthorized: false } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > PROBE_MAX_BODY) {
            req.destroy(new Error('probe response too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('timeout', () => req.destroy(new Error('probe timeout')));
    req.on('error', reject);
    req.end();
  });
}

@Injectable()
export class DomainProbeService {
  private readonly requestFn: ProbeRequestFn;

  constructor(
    private readonly dnsLookup: DnsLookupService,
    @Optional() requestFn: ProbeRequestFn = defaultProbeRequest,
  ) {
    this.requestFn = requestFn;
  }

  private secret(): string | null {
    return (
      process.env.INTERNAL_SERVICE_SECRET ||
      process.env.TLS_ASK_TOKEN ||
      null
    );
  }

  /** Signature for the probe endpoint; null when no secret configured. */
  sign(host: string, nonce: string): string | null {
    const secret = this.secret();
    if (!secret || !/^[a-f0-9]{32,64}$/.test(nonce)) return null;
    return domainProbeSignature(secret, host, nonce);
  }

  async probe(host: string): Promise<boolean> {
    const secret = this.secret();
    if (!secret) return false;
    const [a, aaaa] = await Promise.all([
      this.dnsLookup.lookupA(host),
      this.dnsLookup.lookupAaaa(host),
    ]);
    const ips = [
      ...a.values.filter((ip) => isPublicEdgeIp(ip, 4)),
      ...aaaa.values.filter((ip) => isPublicEdgeIp(ip, 6)),
    ].slice(0, MAX_PROBE_IPS);
    if (ips.length === 0) return false;

    const nonce = randomBytes(16).toString('hex');
    const expected = domainProbeSignature(secret, host, nonce);
    const path = `${DOMAIN_PROBE_PATH}?nonce=${nonce}`;
    for (const ip of ips) {
      // HTTP first (Flexible / DNS-only), then HTTPS (Full / Always
      // Use HTTPS). Redirects are never followed.
      for (const secure of [false, true]) {
        try {
          const response = await this.requestFn(ip, host, path, secure);
          if (response.status !== 200) continue;
          const parsed = JSON.parse(response.body) as {
            host?: unknown;
            nonce?: unknown;
            signature?: unknown;
          };
          if (parsed.host !== host || parsed.nonce !== nonce) continue;
          if (typeof parsed.signature !== 'string') continue;
          const given = Buffer.from(parsed.signature);
          const wanted = Buffer.from(expected);
          if (given.length === wanted.length && timingSafeEqual(given, wanted)) {
            return true;
          }
        } catch {
          // Try next scheme/IP; probe failure is not an error state.
        }
      }
    }
    return false;
  }
}
