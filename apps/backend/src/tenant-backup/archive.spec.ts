import { Readable } from 'stream';
import {
  archiveEncryptionKey,
  collectBody,
  createArchiveStream,
  decryptArchiveStream,
  parseSegments,
  type ArchiveSegmentSource,
} from './archive';

const TENANT = '11111111-1111-4111-8111-111111111111';
const KEY = archiveEncryptionKey({ TENANT_BACKUP_ENCRYPTION_KEY: 'test-key' });

async function buildArchive(): Promise<Buffer> {
  async function* segments(): AsyncGenerator<ArchiveSegmentSource> {
    yield {
      header: { kind: 'meta' },
      body: Readable.from([Buffer.from(JSON.stringify({ tenantId: TENANT }))]),
    };
    yield {
      header: { kind: 'table', name: 'Order' },
      body: Readable.from([
        Buffer.from(`${TENANT}\to1\n${TENANT}\to2\n`),
      ]),
    };
    yield {
      header: { kind: 'file', key: `tenants/${TENANT}/media/a.txt` },
      body: Readable.from([Buffer.from('hello file')]),
    };
    yield {
      header: { kind: 'manifest' },
      body: Readable.from([
        Buffer.from(JSON.stringify({ tenantId: TENANT, tables: {}, files: [] })),
      ]),
    };
  }
  const stream = createArchiveStream({
    header: {
      tenantId: TENANT,
      scope: 'db_files',
      backupId: 'bk1',
      createdAt: new Date().toISOString(),
    },
    key: KEY,
    segments: segments(),
  });
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function readAll(archive: Buffer, key: Buffer) {
  const { header, framed } = await decryptArchiveStream(
    Readable.from([archive]),
    key,
  );
  const segments: Array<{ header: any; body: string }> = [];
  for await (const segment of parseSegments(framed)) {
    segments.push({
      header: segment.header,
      body: (await collectBody(segment.body)).toString('utf8'),
    });
  }
  return { header, segments };
}

describe('tenant backup archive', () => {
  it('round-trips header and segments', async () => {
    const archive = await buildArchive();
    // Header line is plaintext and tenant-bound.
    const headerLine = archive.subarray(0, archive.indexOf(0x0a)).toString();
    expect(JSON.parse(headerLine)).toMatchObject({
      magic: 'ECOBAK',
      tenantId: TENANT,
      scope: 'db_files',
    });
    // Payload is not plaintext.
    expect(archive.includes(Buffer.from('hello file'))).toBe(false);

    const { header, segments } = await readAll(archive, KEY);
    expect(header.backupId).toBe('bk1');
    expect(segments.map((s) => s.header.kind)).toEqual([
      'meta',
      'table',
      'file',
      'manifest',
    ]);
    expect(segments[1].body).toContain('o1');
    expect(segments[2].body).toBe('hello file');
  });

  it('rejects a tampered ciphertext byte (GCM tag)', async () => {
    const archive = await buildArchive();
    const tampered = Buffer.from(archive);
    tampered[tampered.length - 20] ^= 0xff;
    await expect(readAll(tampered, KEY)).rejects.toThrow();
  });

  it('rejects a swapped header tenant (AAD binding)', async () => {
    const archive = await buildArchive();
    const nl = archive.indexOf(0x0a);
    const header = JSON.parse(archive.subarray(0, nl).toString());
    header.tenantId = '22222222-2222-4222-8222-222222222222';
    const swapped = Buffer.concat([
      Buffer.from(`${JSON.stringify(header)}\n`),
      archive.subarray(nl + 1),
    ]);
    await expect(readAll(swapped, KEY)).rejects.toThrow();
  });

  it('rejects the wrong key and truncated archives', async () => {
    const archive = await buildArchive();
    const wrong = archiveEncryptionKey({ TENANT_BACKUP_ENCRYPTION_KEY: 'nope' });
    await expect(readAll(archive, wrong)).rejects.toThrow();
    await expect(
      readAll(archive.subarray(0, archive.length - 40), KEY),
    ).rejects.toThrow();
  });

  it('fails closed without an encryption key', () => {
    expect(() => archiveEncryptionKey({})).toThrow(/not configured/);
    expect(
      archiveEncryptionKey({ INTERNAL_SERVICE_SECRET: 'fallback' }),
    ).toHaveLength(32);
  });
});
