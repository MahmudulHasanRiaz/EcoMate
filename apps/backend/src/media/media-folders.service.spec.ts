import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
import { MediaService } from './media.service';
import { getTenantContext, runWithTenant } from '../tenancy/tenant-context';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222';
const CTX = { tenantId: TENANT_ID, slug: 'acme' };

function withTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant(CTX, fn);
}

/**
 * Folder + tenant-scoping behaviour of MediaService.
 *
 * The mocks simulate the RLS boundary in the negative direction: a
 * findFirst implementation that only returns a row when the service
 * actually passed the caller's tenantId — so a missing tenant predicate
 * reads as a 404, exactly as it would against the other tenant's rows.
 */
describe('MediaService folders + tenant scoping', () => {
  let prisma: any;
  let storage: any;
  let mediaQueue: any;
  let service: MediaService;

  beforeEach(() => {
    jest.clearAllMocks();
    prisma = {
      media: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
        groupBy: jest.fn(),
        count: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        delete: jest.fn(),
      },
      mediaFolder: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
        upsert: jest.fn(),
        delete: jest.fn(),
      },
      mediaAttachment: {
        upsert: jest.fn(),
        deleteMany: jest.fn(),
      },
    };
    storage = {
      upload: jest.fn(),
      uploadFromBuffer: jest.fn(),
      delete: jest.fn(),
      renameObject: jest.fn(),
      resolveFilename: jest.fn((key: string) => Promise.resolve(key)),
    };
    mediaQueue = {
      deleteDerivatives: jest.fn().mockResolvedValue(undefined),
      schedule: jest.fn().mockResolvedValue(undefined),
    };
    service = new MediaService(attachSqlFake(prisma), storage, mediaQueue, undefined, attachSqlFake(prisma) as never);
  });

  it('findAll always predicates on the caller tenant', async () => {
    prisma.media.findMany.mockResolvedValue([]);
    prisma.media.count.mockResolvedValue(0);

    await withTenant(() => service.findAll({ page: 1 }));

    const calls = (prisma as any).__sqlCalls;
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c: any) => c.params[0] === TENANT_ID)).toBe(true);
  });

  it('findAll filters by exact folder and by category subtree', async () => {
    prisma.media.findMany.mockResolvedValue([]);
    prisma.media.count.mockResolvedValue(0);

    await withTenant(() => service.findAll({ folder: 'products/summer' }));
    let calls = (prisma as any).__sqlCalls;
    expect(calls.some((c: any) => c.params.includes('products/summer'))).toBe(true);

    await withTenant(() => service.findAll({ category: 'products' }));
    calls = (prisma as any).__sqlCalls;
    expect(calls.some((c: any) => c.params.includes('products') && c.params.some((v: any) => typeof v === 'string' && v.startsWith('products/')))).toBe(true);
  });

  it('findAll rejects an unknown category and a traversal folder', async () => {
    await expect(
      withTenant(() => service.findAll({ category: 'nope' })),
    ).rejects.toThrow('category must be products, branding, inbox or general');
    await expect(
      withTenant(() => service.findAll({ folder: '../etc' })),
    ).rejects.toThrow('Invalid folder name');
  });

  it('findOne returns 404 for another tenant row', async () => {
    // Only the owning tenant's rows are visible.
    prisma.media.findFirst.mockImplementation(async () =>
      getTenantContext()?.tenantId === TENANT_ID
        ? {
      id: 'm-1',
      tenantId: TENANT_ID,
      filename: 't/x/products/a.png',
      url: '/uploads/t/x/products/a.png',
      mimeType: 'image/png',
      size: 10,
      folder: 'products',
      createdAt: new Date(),
      updatedAt: new Date(),
      attachments: [],
      _count: { attachments: 0 },
          }
        : null,
    );

    await expect(withTenant(() => service.findOne('m-1'))).resolves.toMatchObject({
      id: 'm-1',
      category: 'products',
    });
    await expect(
      runWithTenant({ tenantId: OTHER_TENANT_ID, slug: 'other' }, () =>
        service.findOne('m-1'),
      ),
    ).rejects.toThrow('Media not found');
  });

  it('listFolders merges built-ins, custom rows and media folders with counts', async () => {
    prisma.mediaFolder.findMany.mockResolvedValue([
      { path: 'products/summer' },
      { path: 'my-folder' },
    ]);
    prisma.media.groupBy.mockResolvedValue([
      { folder: 'products', _count: { _all: 1 } },
      { folder: 'products/summer', _count: { _all: 2 } },
      { folder: '', _count: { _all: 1 } },
      { folder: 'branding', _count: { _all: 1 } },
      { folder: 'inbox/voice', _count: { _all: 1 } },
      { folder: 'my-folder', _count: { _all: 1 } },
    ]);

    const result = await withTenant(() => service.listFolders());

    const byPath = new Map(result.folders.map((f) => [f.path, f]));
    // Built-in roots always exist, even the empty ones are listed.
    expect(byPath.get('products')).toMatchObject({
      builtin: true,
      fileCount: 1,
      totalCount: 3,
      parent: '',
      depth: 1,
    });
    expect(byPath.get('products/summer')).toMatchObject({
      builtin: false,
      fileCount: 2,
      totalCount: 2,
      parent: 'products',
      depth: 2,
    });
    expect(byPath.get('inbox')).toMatchObject({
      builtin: true,
      fileCount: 0,
      totalCount: 1,
    });
    expect(byPath.get('inbox/voice')).toMatchObject({
      parent: 'inbox',
      totalCount: 1,
    });
    expect(byPath.get('my-folder')).toMatchObject({
      builtin: false,
      fileCount: 1,
    });
    expect(result.rootFileCount).toBe(1);
    expect(result.folders.some((f) => f.path === '')).toBe(false);
  });

  it('createFolder creates missing ancestors and refuses duplicates', async () => {
    prisma.mediaFolder.findFirst.mockResolvedValue(null);
    prisma.media.findFirst.mockResolvedValue(null);
    prisma.mediaFolder.upsert.mockResolvedValue({});

    await expect(
      withTenant(() => service.createFolder('my-folder/sub')),
    ).resolves.toEqual({ path: 'my-folder/sub' });
    expect(prisma.mediaFolder.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId_path: { tenantId: TENANT_ID, path: 'my-folder' },
        },
      }),
    );
    expect(prisma.mediaFolder.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId_path: { tenantId: TENANT_ID, path: 'my-folder/sub' },
        },
      }),
    );

    prisma.mediaFolder.findFirst.mockResolvedValue({ id: 'f-1' });
    await expect(
      withTenant(() => service.createFolder('my-folder')),
    ).rejects.toThrow('already exists');
    await expect(
      withTenant(() => service.createFolder('products')),
    ).rejects.toThrow('already exists');
    await expect(
      withTenant(() => service.createFolder('../escape')),
    ).rejects.toThrow('Invalid folder name');
  });

  it('deleteFolder refuses non-empty folders and built-in categories', async () => {
    // Non-empty: media in the subtree.
    prisma.media.findFirst.mockResolvedValue({ id: 'm-1' });
    prisma.mediaFolder.findFirst.mockResolvedValue(null);
    await expect(
      withTenant(() => service.deleteFolder('my-folder')),
    ).rejects.toThrow('not empty');

    // Empty custom folder deletes its row.
    prisma.media.findFirst.mockResolvedValue(null);
    prisma.mediaFolder.findFirst
      .mockResolvedValueOnce(null) // no subfolders
      .mockResolvedValueOnce({ id: 'f-1' }); // the folder row
    prisma.mediaFolder.delete.mockResolvedValue({});
    await expect(
      withTenant(() => service.deleteFolder('my-folder')),
    ).resolves.toEqual({ message: 'Folder deleted' });
    expect(prisma.mediaFolder.delete).toHaveBeenCalledWith({
      where: { path: 'my-folder' },
    });

    await expect(
      withTenant(() => service.deleteFolder('products')),
    ).rejects.toThrow('Cannot delete the "products" category');
    await expect(
      withTenant(() => service.deleteFolder('')),
    ).rejects.toThrow('Cannot delete the library root');
  });

  it('renameFolder re-points media and folder rows, never into itself', async () => {
    prisma.mediaFolder.findFirst.mockImplementation(({ where }: any) => {
      if (where.path === 'my-folder') return Promise.resolve({ id: 'f-1' });
      return Promise.resolve(null);
    });
    prisma.media.findFirst.mockImplementation(({ where }: any) => {
      if (where.OR) return Promise.resolve({ id: 'm-1' });
      return Promise.resolve(null);
    });
    prisma.media.findMany.mockResolvedValue([
      { folder: 'my-folder' },
      { folder: 'my-folder/sub' },
    ]);
    prisma.mediaFolder.findMany.mockResolvedValue([
      { id: 'f-1', path: 'my-folder' },
      { id: 'f-2', path: 'my-folder/sub' },
    ]);
    prisma.media.updateMany.mockResolvedValue({});
    prisma.mediaFolder.upsert.mockResolvedValue({});
    prisma.mediaFolder.delete.mockResolvedValue({});

    await expect(
      withTenant(() => service.renameFolder('my-folder', 'renamed')),
    ).resolves.toEqual({ path: 'renamed' });
    const calls = (prisma as any).__sqlCalls;
    const upd = calls.find((c: any) => c.sql.startsWith('UPDATE "Media"'));
    expect(upd.sql).toContain('substr(folder');
    expect(upd.params).toEqual([TENANT_ID, 'my-folder', 'renamed', 'my-folder/']);

    await expect(
      withTenant(() => service.renameFolder('my-folder', 'my-folder/sub')),
    ).rejects.toThrow('cannot be moved inside itself');
    await expect(
      withTenant(() => service.renameFolder('products', 'goods')),
    ).rejects.toThrow('Cannot rename the "products" category');
  });

  it('moveMedia is a logical move: folder changes, URL untouched', async () => {
    prisma.media.findFirst.mockImplementation(async () =>
      getTenantContext()?.tenantId === TENANT_ID
        ? {
            id: 'm-1', tenantId: TENANT_ID, filename: 'a.png', url: '/uploads/a.png',
            mimeType: 'image/png', size: 10, folder: 'products',
            createdAt: new Date(), updatedAt: new Date(), attachments: [],
            _count: { attachments: 0 },
          }
        : null,
    );
    prisma.media.update.mockResolvedValue({ id: 'm-1', folder: 'branding' });

    await expect(
      withTenant(() => service.moveMedia('m-1', 'branding')),
    ).resolves.toMatchObject({ folder: 'branding' });
    expect(prisma.media.update).toHaveBeenCalledWith({
      where: { id: 'm-1' },
      data: { folder: 'branding' },
    });
    expect(storage.renameObject).not.toHaveBeenCalled();

    (prisma as any).__sqlClear();
    await expect(
      runWithTenant({ tenantId: OTHER_TENANT_ID, slug: 'other' }, () =>
        service.moveMedia('m-1', 'branding'),
      ),
    ).rejects.toThrow('Media not found');
  });

  it('renameMedia refuses attached files and renames unattached ones in place', async () => {
    const key = `t/${TENANT_ID}/products/old.png`;
    prisma.media.findFirst.mockResolvedValue({
      id: 'm-1', tenantId: TENANT_ID, mimeType: 'image/png', size: 10,
      folder: 'products', createdAt: new Date(), updatedAt: new Date(),
      filename: key,
      url: `/uploads/${key}`,
      attachments: [{ id: 'a-1', entityType: 'product', entityId: 'p-1' }],
      _count: { attachments: 1 },
    });
    prisma.mediaAttachment.findMany = jest.fn().mockResolvedValue([
      { id: 'a-1', tenantId: TENANT_ID, mediaId: 'm-1', entityType: 'product', entityId: 'p-1', createdAt: new Date() },
    ]);
    prisma.mediaAttachment.count = jest.fn().mockResolvedValue(1);
    await expect(
      withTenant(() => service.renameMedia('m-1', 'new.png')),
    ).rejects.toThrow('attached');
    prisma.mediaAttachment.findMany.mockResolvedValue([]);
    prisma.mediaAttachment.count.mockResolvedValue(0);

    prisma.media.findFirst.mockResolvedValue({
      id: 'm-1', tenantId: TENANT_ID, mimeType: 'image/png', size: 10,
      folder: 'products', createdAt: new Date(), updatedAt: new Date(),
      filename: key,
      url: `/uploads/${key}`,
      attachments: [],
      _count: { attachments: 0 },
    });
    prisma.media.update.mockResolvedValue({ id: 'm-1' });
    await withTenant(() => service.renameMedia('m-1', 'new-name.png'));
    expect(storage.renameObject).toHaveBeenCalledWith(
      key,
      `t/${TENANT_ID}/products/new-name.png`,
    );
    expect(prisma.media.update).toHaveBeenCalledWith({
      where: { id: 'm-1' },
      data: {
        filename: `t/${TENANT_ID}/products/new-name.png`,
        url: `/uploads/t/${TENANT_ID}/products/new-name.png`,
      },
    });

    await expect(
      withTenant(() => service.renameMedia('m-1', 'new-name.jpg')),
    ).rejects.toThrow('must keep its ".png" extension');

    // New-form delivery URLs (`/api/files?key=<encoded key>`) rebuild
    // from the new key — a plain string replace would never match.
    prisma.media.findFirst.mockResolvedValue({
      id: 'm-1', tenantId: TENANT_ID, mimeType: 'image/png', size: 10,
      folder: 'products', createdAt: new Date(), updatedAt: new Date(),
      filename: key,
      url: `/api/files?key=${encodeURIComponent(key)}`,
      attachments: [],
      _count: { attachments: 0 },
    });
    (prisma as any).__sqlClear();
    await withTenant(() => service.renameMedia('m-1', 'other-name.png'));
    expect(prisma.media.update).toHaveBeenCalledWith({
      where: { id: 'm-1' },
      data: {
        filename: `t/${TENANT_ID}/products/other-name.png`,
        url: `/api/files?key=${encodeURIComponent(`t/${TENANT_ID}/products/other-name.png`)}`,
      },
    });
  });

  it('remove deletes by the stored key, never by URL basename', async () => {
    const key = `t/${TENANT_ID}/products/old.png`;
    prisma.media.findFirst.mockResolvedValue({
      id: 'm-1',
      filename: key,
      url: `/uploads/${key}`,
      _count: { attachments: 0 },
    });
    prisma.media.delete.mockResolvedValue({});

    await withTenant(() => service.remove('m-1'));

    expect(storage.delete).toHaveBeenCalledWith(key);
    expect(storage.delete).not.toHaveBeenCalledWith('old.png');
  });

  it('ingest dedup is tenant-scoped: same hash in another tenant re-uploads', async () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(64, 0),
    ]);
    // No row for THIS tenant (another tenant's identical bytes must not
    // be returned): findFirst resolves null for the caller tenant.
    prisma.media.findFirst.mockImplementation(async () =>
      getTenantContext()?.tenantId === TENANT_ID
        ? null
        : { id: 'other-tenant-row', tenantId: OTHER_TENANT_ID },
    );
    storage.upload.mockResolvedValue({
      url: `/uploads/t/${TENANT_ID}/products/new.png`,
      filename: `t/${TENANT_ID}/products/new.png`,
      size: png.length,
    });
    prisma.media.create.mockResolvedValue({ id: 'm-new' });

    const result = await withTenant(() =>
      service.ingestFromMulter(
        { buffer: png, mimetype: 'image/png', size: png.length, originalname: 'new.png' },
        { folder: 'products' },
      ),
    );

    expect(result.id).toBe('m-new');
    expect(storage.upload).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      'products',
    );
    expect(prisma.media.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ folder: 'products' }),
      }),
    );
  });
});
