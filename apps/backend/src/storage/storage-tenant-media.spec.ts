import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { StorageService } from './storage.service';
import { runWithTenant, tenantStorage } from '../tenancy/tenant-context';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222';

/**
 * Minimal fake S3: ListObjectsV2 (prefix) + DeleteObjects + PutObject.
 * The real @aws-sdk client talks to it over HTTP, so the R2 prefix delete
 * is exercised end-to-end without an R2 account.
 */
class FakeS3 {
  readonly objects = new Map<string, Buffer>();
  server: Server | null = null;
  port = 0;

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        res.writeHead(500, { 'content-type': 'application/xml' });
        res.end(`<Error><Code>InternalError</Code></Error>`);
      });
    });
    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => {
        this.port = (this.server!.address() as { port: number }).port;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  endpoint(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  private async readBody(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }

  private async handle(req: IncomingMessage, res: any): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    // Path-style: /<bucket>/<key...>
    const parts = url.pathname.split('/').filter(Boolean);
    const key = decodeURIComponent(parts.slice(1).join('/'));
    if (req.method === 'PUT') {
      // R2 rename is copy + delete: the SDK sends a PUT with
      // x-amz-copy-source naming the object to copy from.
      const copySource = req.headers['x-amz-copy-source'];
      if (typeof copySource === 'string' && copySource) {
        const sourceKey = decodeURIComponent(
          copySource.replace(/^[^/]+\//, ''),
        );
        const body = this.objects.get(sourceKey);
        if (body === undefined) {
          res.writeHead(404, { 'content-type': 'application/xml' });
          res.end(`<Error><Code>NoSuchKey</Code></Error>`);
          return;
        }
        this.objects.set(key, body);
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(`<CopyObjectResult></CopyObjectResult>`);
        return;
      }
      this.objects.set(key, await this.readBody(req));
      res.writeHead(200, { ETag: '"fake"' });
      res.end();
      return;
    }
    if (req.method === 'GET' && url.searchParams.has('list-type')) {
      const prefix = url.searchParams.get('prefix') ?? '';
      const matches = [...this.objects.keys()]
        .filter((k) => k.startsWith(prefix))
        .sort();
      const contents = matches
        .map((k) => `<Contents><Key>${k}</Key></Contents>`)
        .join('');
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(
        `<ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
      );
      return;
    }
    if (req.method === 'DELETE') {
      this.objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'POST' && url.searchParams.has('delete')) {
      const body = (await this.readBody(req)).toString('utf8');
      const keys = [...body.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
      for (const k of keys) this.objects.delete(k);
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(`<DeleteResult></DeleteResult>`);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/xml' });
    res.end(`<Error><Code>NoSuchKey</Code></Error>`);
  }
}

describe('StorageService tenant key scheme', () => {
  const originalCwd = process.cwd();
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'p8e-storage-'));
    process.chdir(dir);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await rm(dir, { recursive: true, force: true });
  });

  function localPrisma(overrides: Record<string, any> = {}) {
    return {
      systemSetting: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      media: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      courierSettlementInvoice: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      ...overrides,
    } as any;
  }

  function withTenant<T>(fn: () => Promise<T>): Promise<T> {
    return runWithTenant(
      { tenantId: TENANT_ID, slug: 'acme', status: 'ACTIVE' },
      fn,
    );
  }

  it('prefixes uploads with the tenant id inside a tenant context', async () => {
    const service = new StorageService(attachSqlFake(localPrisma()), undefined, attachSqlFake(localPrisma()) as never);
    const result = await withTenant(() =>
      service.upload({
        buffer: Buffer.from('png-bytes'),
        mimetype: 'image/png',
        size: 9,
      } as any),
    );
    expect(result.filename).toMatch(
      new RegExp(`^tenants/${TENANT_ID}/media/[0-9a-f-]+\\.png$`),
    );
    expect(result.url).toBe(
      `/api/files?key=${encodeURIComponent(result.filename)}`,
    );
    expect(
      existsSync(join(dir, 'uploads', 'tenants', TENANT_ID, 'media')),
    ).toBe(true);
  });

  it('without a tenant context upload fails closed (pinned SQL config)', async () => {
    const service = new StorageService(attachSqlFake(localPrisma()), undefined, attachSqlFake(localPrisma()) as never);
    await expect(
      tenantStorage.exit(() =>
        service.upload({
          buffer: Buffer.from('png-bytes'),
          mimetype: 'image/png',
          size: 9,
        } as any),
      ),
    ).rejects.toThrow(/Tenant context required/);
  });

  it('prefixes caller keys in store() and does not double-prefix', async () => {
    const service = new StorageService(attachSqlFake(localPrisma()), undefined, attachSqlFake(localPrisma()) as never);
    const url = await withTenant(() =>
      service.store(
        'derivatives/media-1/thumbnail.webp',
        Buffer.from('webp'),
        'image/webp',
      ),
    );
    expect(url).toBe(
      `/api/files?key=${encodeURIComponent(`tenants/${TENANT_ID}/derivatives/media-1/thumbnail.webp`)}`,
    );
    // Already-new keys pass through unchanged (no double-prefixing).
    const again = await withTenant(() =>
      service.store(
        `tenants/${TENANT_ID}/derivatives/media-1/thumbnail.webp`,
        Buffer.from('webp'),
        'image/webp',
      ),
    );
    expect(again).toBe(url);
  });

  it('prefixes uploadFromBuffer in a tenant context', async () => {
    const service = new StorageService(attachSqlFake(localPrisma()), undefined, attachSqlFake(localPrisma()) as never);
    const result = await withTenant(() =>
      service.uploadFromBuffer(Buffer.from('jpg'), 'photo.jpg', 'image/jpeg'),
    );
    expect(result.filename.startsWith(`tenants/${TENANT_ID}/media/`)).toBe(true);
  });

  it('stores uploads inside the requested folder under the tenant prefix', async () => {
    const service = new StorageService(attachSqlFake(localPrisma()), undefined, attachSqlFake(localPrisma()) as never);
    const result = await withTenant(() =>
      service.upload(
        {
          buffer: Buffer.from('png-bytes'),
          mimetype: 'image/png',
          size: 9,
        } as any,
        'photo',
        'products/summer',
      ),
    );
    expect(result.filename).toBe(`tenants/${TENANT_ID}/products/summer/photo.png`);
    expect(
      existsSync(join(dir, 'uploads', 'tenants', TENANT_ID, 'products', 'summer', 'photo.png')),
    ).toBe(true);
  });

  it('renames an object in place locally and refuses cross-folder renames', async () => {
    const service = new StorageService(attachSqlFake(localPrisma()), undefined, attachSqlFake(localPrisma()) as never);
    await withTenant(async () => {
      await service.store(
        `tenants/${TENANT_ID}/products/old.png`,
        Buffer.from('png'),
        'image/png',
      );
    });
    await service.renameObject(
      `tenants/${TENANT_ID}/products/old.png`,
      `tenants/${TENANT_ID}/products/new.png`,
    );
    expect(
      existsSync(join(dir, 'uploads', 'tenants', TENANT_ID, 'products', 'new.png')),
    ).toBe(true);
    expect(
      existsSync(join(dir, 'uploads', 'tenants', TENANT_ID, 'products', 'old.png')),
    ).toBe(false);
    await expect(
      service.renameObject(
        `tenants/${TENANT_ID}/products/new.png`,
        `tenants/${TENANT_ID}/branding/new.png`,
      ),
    ).rejects.toThrow('same folder');
    await expect(
      service.renameObject(
        `tenants/${TENANT_ID}/products/new.png`,
        `tenants/${OTHER_TENANT_ID}/products/new.png`,
      ),
    ).rejects.toThrow('same folder');
  });

  it('purges legacy + prefixed local files and leaves other tenants alone', async () => {
    const prisma = localPrisma();
    // Legacy flat files referenced by Media rows.
    await mkdir(join(dir, 'uploads'), { recursive: true });
    await writeFile(join(dir, 'uploads', 'legacy-1.png'), 'legacy');
    await writeFile(join(dir, 'uploads', 'legacy-blur.webp'), 'blur');
    await mkdir(join(dir, 'uploads', 'derivatives', 'media-1'), {
      recursive: true,
    });
    await writeFile(
      join(dir, 'uploads', 'derivatives', 'media-1', 'thumbnail.webp'),
      'thumb',
    );
    // Prefixed files (new scheme) — deleted by prefix, no Media row needed.
    await mkdir(join(dir, 'uploads', 't', TENANT_ID), { recursive: true });
    await writeFile(
      join(dir, 'uploads', 't', TENANT_ID, 'new-1.png'),
      'new',
    );
    // Another tenant's files must survive.
    await mkdir(join(dir, 'uploads', 't', OTHER_TENANT_ID), {
      recursive: true,
    });
    await writeFile(
      join(dir, 'uploads', 't', OTHER_TENANT_ID, 'other-1.png'),
      'other',
    );
    prisma.media.findMany.mockResolvedValue([
      {
        id: 'media-1',
        url: '/uploads/legacy-1.png',
        blurUrl: '/uploads/legacy-blur.webp',
        derivativeManifest: {
          thumbnail: '/uploads/derivatives/media-1/thumbnail.webp',
        },
      },
    ]);

    const service = new StorageService(attachSqlFake(prisma), undefined, attachSqlFake(prisma) as never);
    const result = await service.deleteTenantMedia(TENANT_ID);

    expect(result.failedFiles).toEqual([]);
    expect(existsSync(join(dir, 'uploads', 'legacy-1.png'))).toBe(false);
    expect(existsSync(join(dir, 'uploads', 'legacy-blur.webp'))).toBe(false);
    expect(
      existsSync(
        join(dir, 'uploads', 'derivatives', 'media-1', 'thumbnail.webp'),
      ),
    ).toBe(false);
    expect(existsSync(join(dir, 'uploads', 't', TENANT_ID))).toBe(false);
    expect(
      existsSync(join(dir, 'uploads', 't', OTHER_TENANT_ID, 'other-1.png')),
    ).toBe(true);
  });

  it('skips never-stored URLs (foreign originals, data: blur) without failing', async () => {
    const prisma = localPrisma();
    prisma.media.findMany.mockResolvedValue([
      {
        id: 'media-1',
        url: 'https://cdn.someone-else.example/photo.png',
        blurUrl: 'data:image/webp;base64,UklGRlgAAABXRUJQVlA4WAoAAAAQAAAADwAADwAA',
        derivativeManifest: null,
      },
    ]);
    const service = new StorageService(attachSqlFake(prisma), undefined, attachSqlFake(prisma) as never);
    const result = await service.deleteTenantMedia(TENANT_ID);
    // Neither URL was ever stored, so there is nothing to delete and
    // nothing to report as a failure.
    expect(result.failedFiles).toEqual([]);
  });

  it('rejects a non-UUID tenant id', async () => {
    const service = new StorageService(attachSqlFake(localPrisma()), undefined, attachSqlFake(localPrisma()) as never);
    await expect(
      service.deleteTenantMedia('../../etc'),
    ).rejects.toThrow('Invalid tenant id');
  });

  it('deletes courier-settlement files enumerated from invoice rows', async () => {
    const prisma = localPrisma();
    await mkdir(join(dir, 'uploads', 'courier-settlement'), {
      recursive: true,
    });
    await writeFile(
      join(dir, 'uploads', 'courier-settlement', 'abc-invoice.pdf'),
      'pdf',
    );
    prisma.courierSettlementInvoice.findMany.mockResolvedValue([
      {
        fileStorageId: '/uploads/courier-settlement/abc-invoice.pdf',
      },
    ]);
    const service = new StorageService(attachSqlFake(prisma), undefined, attachSqlFake(prisma) as never);
    const result = await service.deleteTenantMedia(TENANT_ID);
    expect(result.failedFiles).toEqual([]);
    expect(
      existsSync(
        join(dir, 'uploads', 'courier-settlement', 'abc-invoice.pdf'),
      ),
    ).toBe(false);
  });
});

describe('StorageService tenant media purge (R2)', () => {
  let fake: FakeS3;

  beforeAll(async () => {
    fake = new FakeS3();
    await fake.start();
  });

  afterAll(async () => {
    await fake.stop();
  });

  beforeEach(() => {
    fake.objects.clear();
  });

  function r2Prisma() {
    const rows = [
      { key: 'storage_provider', value: 'r2' },
      { key: 'storage_r2_endpoint', value: fake.endpoint() },
      { key: 'storage_r2_access_key', value: 'access' },
      { key: 'storage_r2_secret_key', value: 'secret' },
      { key: 'storage_r2_bucket', value: 'bucket' },
      { key: 'storage_r2_public_url', value: 'https://cdn.example.test' },
    ];
    return {
      systemSetting: { findMany: jest.fn().mockResolvedValue(rows) },
      media: { findMany: jest.fn().mockResolvedValue([]) },
      courierSettlementInvoice: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    } as any;
  }

  it('batch-deletes the tenant prefix and legacy R2 keys', async () => {
    const prisma = r2Prisma();
    // Prefixed objects (deleted by prefix listing) + one legacy object
    // referenced by a Media row + another tenant's object (must survive).
    fake.objects.set(`t/${TENANT_ID}/a.png`, Buffer.from('a'));
    fake.objects.set(`t/${TENANT_ID}/b.png`, Buffer.from('b'));
    fake.objects.set('legacy-r2.png', Buffer.from('legacy'));
    fake.objects.set(`t/${OTHER_TENANT_ID}/c.png`, Buffer.from('c'));
    prisma.media.findMany.mockResolvedValue([
      {
        id: 'media-1',
        url: 'https://cdn.example.test/legacy-r2.png',
        blurUrl: null,
        derivativeManifest: null,
      },
    ]);

    const service = new StorageService(attachSqlFake(prisma), undefined, attachSqlFake(prisma) as never);
    const result = await service.deleteTenantMedia(TENANT_ID);

    expect(result.failedFiles).toEqual([]);
    expect(fake.objects.has(`t/${TENANT_ID}/a.png`)).toBe(false);
    expect(fake.objects.has(`t/${TENANT_ID}/b.png`)).toBe(false);
    expect(fake.objects.has('legacy-r2.png')).toBe(false);
    expect(fake.objects.has(`t/${OTHER_TENANT_ID}/c.png`)).toBe(true);
  });

  it('renames an object in place on R2 via copy + delete', async () => {
    const prisma = r2Prisma();
    fake.objects.set(`tenants/${TENANT_ID}/products/old.png`, Buffer.from('png'));
    const service = new StorageService(attachSqlFake(prisma), undefined, attachSqlFake(prisma) as never);

    await service.renameObject(
      `tenants/${TENANT_ID}/products/old.png`,
      `tenants/${TENANT_ID}/products/new.png`,
    );

    expect(fake.objects.has(`tenants/${TENANT_ID}/products/old.png`)).toBe(false);
    expect(
      fake.objects.get(`tenants/${TENANT_ID}/products/new.png`)?.toString(),
    ).toBe('png');
  });
});
