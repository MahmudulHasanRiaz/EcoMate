import { BadRequestException } from '@nestjs/common';
import {
  assertHostResolvesPublic,
  fetchMediaUrl,
  filenameFromUrl,
  isPrivateOrReservedIp,
  parsePublicMediaUrl,
} from './media-url-import';

const publicLookup = async () => [{ address: '93.184.216.34' }];

function response(
  body: string,
  init: { status?: number; headers?: Record<string, string> } = {},
) {
  return new Response(body, {
    status: init.status ?? 200,
    headers: init.headers ?? { 'content-type': 'image/png' },
  });
}

describe('media URL import — SSRF guards', () => {
  it.each([
    '127.0.0.1',
    '10.0.0.5',
    '172.16.1.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
  ])('treats %s as private/reserved', (ip) => {
    expect(isPrivateOrReservedIp(ip)).toBe(true);
  });

  it.each(['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111'])(
    'treats %s as public',
    (ip) => {
      expect(isPrivateOrReservedIp(ip)).toBe(false);
    },
  );

  it.each([
    'ftp://example.com/logo.png',
    'https://user:pass@example.com/logo.png',
    'https://localhost/logo.png',
    'https://printer.local/logo.png',
    'https://metadata.internal/logo.png',
    'https://intranet/logo.png',
    'http://127.0.0.1/logo.png',
    'http://169.254.169.254/latest/meta-data',
    'not a url',
  ])('rejects %s before any fetch', (url) => {
    expect(() => parsePublicMediaUrl(url)).toThrow(BadRequestException);
  });

  it('rejects a hostname resolving to a private address', async () => {
    await expect(
      assertHostResolvesPublic('evil.example.com', async () => [
        { address: '93.184.216.34' },
        { address: '10.0.0.1' },
      ]),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('derives a filename from the path, else from the mime', () => {
    expect(
      filenameFromUrl(new URL('https://cdn.example.com/a/qr%20code.png'), 'image/png'),
    ).toBe('qr code.png');
    expect(filenameFromUrl(new URL('https://cdn.example.com/qr'), 'image/jpeg')).toBe(
      'qr.jpg',
    );
  });
});

describe('fetchMediaUrl', () => {
  it('downloads a public file', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(response('png-bytes'));
    const out = await fetchMediaUrl('https://cdn.example.com/qr.png', {
      maxBytes: 1024,
      fetchImpl: fetchImpl as any,
      lookupImpl: publicLookup,
    });
    expect(out.mimeType).toBe('image/png');
    expect(out.filename).toBe('qr.png');
    expect(out.bytes.toString()).toBe('png-bytes');
  });

  it('re-validates redirect hops (public -> private is refused)', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(
        response('', {
          status: 302,
          headers: { location: 'http://127.0.0.1/admin' },
        }),
      );
    await expect(
      fetchMediaUrl('https://cdn.example.com/qr.png', {
        maxBytes: 1024,
        fetchImpl: fetchImpl as any,
        lookupImpl: publicLookup,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('caps the streamed size even without content-length', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(response('x'.repeat(2048)));
    await expect(
      fetchMediaUrl('https://cdn.example.com/big.png', {
        maxBytes: 1024,
        fetchImpl: fetchImpl as any,
        lookupImpl: publicLookup,
      }),
    ).rejects.toThrow(/larger than the media library maximum/);
  });

  it('refuses a non-2xx answer', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(response('nope', { status: 404 }));
    await expect(
      fetchMediaUrl('https://cdn.example.com/missing.png', {
        maxBytes: 1024,
        fetchImpl: fetchImpl as any,
        lookupImpl: publicLookup,
      }),
    ).rejects.toThrow(/HTTP 404/);
  });
});
