import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
import { MediaService } from './media.service';
import { runWithTenant } from '../tenancy/tenant-context';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const MEDIA_ID = '22222222-2222-4222-8222-222222222222';

function makeRow(overrides: Record<string, any> = {}) {
  return {
    id: MEDIA_ID,
    filename: 'shoe.jpg',
    url: `/api/files?key=tenants%2F${TENANT_ID}%2Fproducts%2Fshoe.jpg`,
    mimeType: 'image/jpeg',
    size: 1200,
    alt: null,
    width: 800,
    height: 600,
    folder: 'products',
    createdAt: new Date('2026-12-01T10:00:00Z'),
    attachments: [{ entityType: 'product', entityId: 'prod-1' }],
    _count: { attachments: 0 },
    ...overrides,
  };
}

function makeService() {
  // Mutable library state so move/rename re-reads observe the write.
  const state = {
    folder: 'products',
    filename: 'shoe.jpg',
    url: `/api/files?key=tenants%2F${TENANT_ID}%2Fproducts%2Fshoe.jpg`,
  };
  const row = () => makeRow(state);
  const rows = [
    row(),
    makeRow({
      id: '33333333-3333-4333-8333-333333333333',
      filename: 'note.txt',
      url: `/uploads/t/${TENANT_ID}/note.txt`,
      mimeType: 'text/plain',
      size: 10,
      width: null,
      height: null,
      folder: '',
      attachments: [],
      _count: { attachments: 0 },
    }),
  ];
  const prisma: any = {
    media: {
      findMany: jest.fn().mockImplementation(async () => [row(), rows[1]]),
      groupBy: jest.fn().mockImplementation(async (opts: any) => {
        if (opts?.by?.includes('folder'))
          return [
            { folder: state.folder, _count: { _all: 1 } },
            { folder: '', _count: { _all: 1 } },
          ];
        return rows.map((r) => ({
          mimeType: r.mimeType,
          _count: { _all: 1 },
          _sum: { size: r.size },
        }));
      }),
      count: jest.fn().mockResolvedValue(2),
      findFirst: jest.fn().mockImplementation(async (opts: any) => {
        if (opts?.where?.id) {
          if (opts.where.id !== MEDIA_ID) return null;
          if (opts?.include?._count || opts?.include?.attachments)
            return row();
          return { id: MEDIA_ID };
        }
        return row();
      }),
      update: jest.fn().mockImplementation(async ({ where, data }: any) => {
        if (typeof data.folder === 'string') state.folder = data.folder;
        if (typeof data.filename === 'string') {
          state.filename = data.filename;
          state.url = data.url ?? state.url;
        }
        return { ...row(), ...data };
      }),
    },
    mediaFolder: {
      findMany: jest.fn().mockResolvedValue([{ path: 'products/summer-sale' }]),
    },
  };
  const storage: any = {
    read: jest.fn().mockResolvedValue(Buffer.from('bytes')),
    resolveFilename: jest.fn().mockImplementation(async (key: string) => key),
    renameObject: jest.fn().mockResolvedValue(undefined),
  };
  const queue: any = {};
  const service = new MediaService(attachSqlFake(prisma), storage, queue, undefined, attachSqlFake(prisma) as never);
  return { prisma, storage, service };
}

function asOperator<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant(
    { tenantId: TENANT_ID, slug: 'acme', status: 'active' },
    fn,
  );
}

describe('MediaService operator access (console tenant media)', () => {
  it('lists through findAll with scope paths and canonical categories', async () => {
    const { service } = makeService();
    const result = await asOperator(() =>
      service.listForOperator(TENANT_ID, { page: 1, perPage: 48 }),
    );
    expect(result.meta.total).toBe(2);
    expect(result.data[0]).toMatchObject({
      id: MEDIA_ID,
      category: 'products',
      folder: 'products',
      scopePath: `tenants/${TENANT_ID}/products`,
      kind: 'image',
      attachedCount: 0,
    });
    expect(result.data[1]).toMatchObject({
      category: 'general',
      folder: '',
      scopePath: `tenants/${TENANT_ID}`,
      kind: 'other',
    });
  });

  it('filters by the canonical general category', async () => {
    const { service, prisma } = makeService();
    await asOperator(() =>
      service.listForOperator(TENANT_ID, { category: 'general' }),
    );
    expect(prisma.media.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: TENANT_ID }),
      }),
    );
  });

  it('returns the tenant folder tree plus totals', async () => {
    const { service } = makeService();
    const result = await asOperator(() => service.foldersForOperator(TENANT_ID));
    expect(result.folders.map((f: any) => f.path)).toContain('products');
    expect(result.folders.map((f: any) => f.path)).toContain(
      'products/summer-sale',
    );
    expect(result.totalFiles).toBe(2);
    expect(result.totalBytes).toBe(1210);
    expect(result.byKind).toMatchObject({ image: 1, other: 1 });
  });

  it('moves logically (folder only) and renames physically via the tenant operations', async () => {
    const { service, prisma, storage } = makeService();
    const moved = await asOperator(() =>
      service.moveForOperator(TENANT_ID, MEDIA_ID, 'branding'),
    );
    expect(prisma.media.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { folder: 'branding' } }),
    );
    expect(moved.folder).toBe('branding');

    const renamed = await asOperator(() =>
      service.renameForOperator(TENANT_ID, MEDIA_ID, 'shoe-2.jpg'),
    );
    expect(storage.renameObject).toHaveBeenCalled();
    expect(renamed.filename).toBe('shoe-2.jpg');
  });

  it('serves content bytes through the canonical storage-key parser', async () => {
    const { service, storage } = makeService();
    const content = await asOperator(() =>
      service.contentForOperator(MEDIA_ID),
    );
    expect(storage.read).toHaveBeenCalledWith(
      `tenants/${TENANT_ID}/products/shoe.jpg`,
    );
    expect(content.mimeType).toBe('image/jpeg');
    expect(content.bytes).toBeInstanceOf(Buffer);
  });
});
