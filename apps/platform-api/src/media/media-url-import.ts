import { BadRequestException } from '@nestjs/common';
import { lookup } from 'dns/promises';
import { isIP } from 'net';

/**
 * URL import for the media picker ("upload from URL" inside the
 * picker dialog): the operator pastes a public http(s) URL and the
 * server downloads the file INTO the media library, so every image
 * field stores a library asset — never a hotlinked raw URL typed
 * into the field itself.
 *
 * SSRF posture (operator-only endpoint, SUPERADMIN/BILLING):
 * - http/https only, no embedded credentials;
 * - hostname must not be localhost / *.local / *.internal / a bare
 *   single-label name, and an IP literal must be public;
 * - the hostname is resolved and EVERY answer must be a public IP
 *   (checked again on each redirect hop, max 3 hops);
 * - response size is capped while streaming (content-length is only
 *   an early hint, never trusted);
 * - the bytes then go through the same verifyMediaBytes allowlist +
 *   magic-byte check as a local upload (in MediaService.upload).
 * Residual risk: DNS rebinding between the resolve check and the
 * fetch (TOCTOU) — accepted for an operator-only import, same stance
 * as the SMS gateway endpoint guard; the fetched bytes are still
 * content-verified and stored as a public media asset, and no
 * credentials or internal headers are ever sent.
 */

export function isPrivateOrReservedIp(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if ([a, b, Number(v4[3]), Number(v4[4])].some((n) => n > 255)) {
      return true;
    }
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) || // link-local / cloud metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) || // 192.0.0.0/24 + TEST-NET-1 192.0.2.0/24
      (a === 198 && (b === 18 || b === 19)) || // benchmarking
      (a === 198 && b === 51) || // TEST-NET-2
      (a === 203 && b === 0) || // TEST-NET-3
      (a === 100 && b >= 64 && b <= 127) // CGNAT
    );
  }
  if (h.includes(':')) {
    // IPv6: loopback, unspecified, link-local fe80::/10,
    // unique-local fc00::/7, documentation 2001:db8::/32, and
    // IPv4-mapped forms of any private IPv4 above.
    if (h === '::1' || h === '::') return true;
    if (/^fe[89ab]/.test(h) || /^f[cd]/.test(h)) return true;
    if (h.startsWith('2001:db8:') || h === '2001:db8::') return true;
    const mapped = h.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
    if (mapped) return isPrivateOrReservedIp(mapped[1]);
    return false;
  }
  return false;
}

/** Parse + host-shape check. Throws BadRequestException with a plain reason. */
export function parsePublicMediaUrl(value: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new BadRequestException('That is not a valid URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BadRequestException('Only http:// or https:// URLs can be imported.');
  }
  if (parsed.username || parsed.password) {
    throw new BadRequestException('URLs with embedded credentials cannot be imported.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    (!host.includes('.') && !host.includes(':'))
  ) {
    throw new BadRequestException('That host is not a public internet host.');
  }
  if (isIP(host.replace(/^\[|\]$/g, '')) && isPrivateOrReservedIp(host)) {
    throw new BadRequestException('That host is not a public internet host.');
  }
  return parsed;
}

export type LookupImpl = (
  hostname: string,
) => Promise<Array<{ address: string }>>;

const defaultLookup: LookupImpl = async (hostname) =>
  lookup(hostname, { all: true, verbatim: true });

/** Every DNS answer for the host must be a public IP. */
export async function assertHostResolvesPublic(
  hostname: string,
  lookupImpl: LookupImpl = defaultLookup,
): Promise<void> {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new BadRequestException('That host is not a public internet host.');
    }
    return;
  }
  let answers: Array<{ address: string }>;
  try {
    answers = await lookupImpl(host);
  } catch {
    throw new BadRequestException(`Could not resolve ${host}.`);
  }
  if (
    answers.length === 0 ||
    answers.some((a) => isPrivateOrReservedIp(a.address))
  ) {
    throw new BadRequestException('That host is not a public internet host.');
  }
}

/** Last path segment as the filename; a stable fallback by mime. */
export function filenameFromUrl(url: URL, mimeType: string): string {
  const segment = url.pathname.split('/').filter(Boolean).pop() ?? '';
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // keep the raw segment
  }
  if (decoded && decoded.includes('.')) return decoded;
  const ext =
    mimeType === 'image/png'
      ? 'png'
      : mimeType === 'image/jpeg'
        ? 'jpg'
        : mimeType === 'image/webp'
          ? 'webp'
          : mimeType === 'image/gif'
            ? 'gif'
            : mimeType === 'image/svg+xml'
              ? 'svg'
              : mimeType === 'video/mp4'
                ? 'mp4'
                : mimeType === 'video/webm'
                  ? 'webm'
                  : 'bin';
  return `${decoded || 'imported-file'}.${ext}`;
}

export interface FetchedMediaUrl {
  bytes: Buffer;
  mimeType: string;
  filename: string;
  finalUrl: string;
}

const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 20_000;

/**
 * Download a public URL with redirect re-validation and a streaming
 * size cap. `fetchImpl`/`lookupImpl` are injectable for unit tests.
 */
export async function fetchMediaUrl(
  value: string,
  opts: {
    maxBytes: number;
    fetchImpl?: typeof fetch;
    lookupImpl?: LookupImpl;
  },
): Promise<FetchedMediaUrl> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  let current = parsePublicMediaUrl(value);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await assertHostResolvesPublic(current.hostname, opts.lookupImpl);
    let response: Response;
    try {
      response = await fetchImpl(current.toString(), {
        redirect: 'manual',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { accept: 'image/*,video/*,audio/*,application/pdf,*/*;q=0.1' },
      });
    } catch {
      throw new BadRequestException(
        'Could not download that URL — check it is reachable and try again.',
      );
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location || hop === MAX_REDIRECTS) {
        throw new BadRequestException('That URL redirects too many times.');
      }
      current = parsePublicMediaUrl(new URL(location, current).toString());
      continue;
    }
    if (!response.ok) {
      throw new BadRequestException(
        `That URL answered HTTP ${response.status} — nothing was imported.`,
      );
    }
    const declared = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > opts.maxBytes) {
      throw new BadRequestException(
        `That file is larger than the media library maximum of ${opts.maxBytes} bytes.`,
      );
    }
    const mimeType = (response.headers.get('content-type') ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (!mimeType) {
      throw new BadRequestException(
        'That URL did not declare a file type — nothing was imported.',
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const body = response.body;
    if (!body) {
      throw new BadRequestException('That URL returned no file.');
    }
    const reader = body.getReader();
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      if (!chunk) continue;
      total += chunk.byteLength;
      if (total > opts.maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new BadRequestException(
          `That file is larger than the media library maximum of ${opts.maxBytes} bytes.`,
        );
      }
      chunks.push(Buffer.from(chunk));
    }
    if (total === 0) {
      throw new BadRequestException('That URL returned an empty file.');
    }
    return {
      bytes: Buffer.concat(chunks),
      mimeType,
      filename: filenameFromUrl(current, mimeType),
      finalUrl: current.toString(),
    };
  }
  throw new BadRequestException('That URL redirects too many times.');
}
