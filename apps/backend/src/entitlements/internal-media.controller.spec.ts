import { BadRequestException, StreamableFile } from '@nestjs/common';
import { getTenantContext } from '../tenancy/tenant-context';
import { InternalMediaController } from './internal-media.controller';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const MEDIA_ID = '22222222-2222-4222-8222-222222222222';

function makeController() {
  const media = {
    listForOperator: jest.fn().mockImplementation(async (_tenantId: string) => ({
      data: [{ id: MEDIA_ID, filename: 'shoe.jpg', category: 'products' }],
      meta: { total: 1, page: 1, perPage: 48, totalPages: 1 },
      context: getTenantContext()?.tenantId ?? null,
    })),
    foldersForOperator: jest.fn().mockResolvedValue({
      folders: [
        {
          path: 'products',
          name: 'products',
          parent: '',
          depth: 1,
          builtin: true,
          fileCount: 1,
          totalCount: 1,
        },
      ],
      rootFileCount: 0,
      totalFiles: 1,
      totalBytes: 100,
      byKind: { image: 1, video: 0, audio: 0, other: 0 },
    }),
    detailForOperator: jest
      .fn()
      .mockResolvedValue({ id: MEDIA_ID, filename: 'shoe.jpg' }),
    contentForOperator: jest.fn().mockResolvedValue({
      bytes: Buffer.from('fake-image'),
      mimeType: 'image/png',
      filename: 'shoe.jpg',
    }),
    renameForOperator: jest
      .fn()
      .mockImplementation(async (_t: string, id: string, filename: string) => ({
        id,
        filename,
      })),
    moveForOperator: jest
      .fn()
      .mockImplementation(async (_t: string, id: string, folder: string) => ({
        id,
        folder,
      })),
    remove: jest.fn().mockResolvedValue({ message: 'Media deleted' }),
  };
  return { media, controller: new InternalMediaController(media as any) };
}

const QUERY = { tenantId: TENANT_ID, slug: 'acme' } as any;

describe('InternalMediaController', () => {
  it('lists inside the requested tenant context', async () => {
    const { controller, media } = makeController();
    const result = await controller.list({
      ...QUERY,
      q: 'shoe',
      category: 'products',
      page: 1,
      perPage: 48,
    });
    expect(media.listForOperator).toHaveBeenCalledWith(TENANT_ID, {
      search: 'shoe',
      type: undefined,
      category: 'products',
      folder: undefined,
      page: 1,
      perPage: 48,
    });
    expect(result).toMatchObject({ meta: { total: 1 } });
  });

  it('refuses a request without a tenant id before touching the database', async () => {
    const { controller, media } = makeController();
    await expect(
      controller.list({ tenantId: '', slug: 'acme' } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(media.listForOperator).not.toHaveBeenCalled();
  });

  it('refuses a request without a slug', async () => {
    const { controller, media } = makeController();
    await expect(
      controller.folders({ tenantId: TENANT_ID, slug: '' } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(media.foldersForOperator).not.toHaveBeenCalled();
  });

  it('returns folders and detail for the tenant', async () => {
    const { controller, media } = makeController();
    const folders = await controller.folders(QUERY);
    expect(media.foldersForOperator).toHaveBeenCalledWith(TENANT_ID);
    expect(folders.totalFiles).toBe(1);
    expect(folders.folders[0]!.path).toBe('products');
    const detail = await controller.detail(MEDIA_ID, QUERY);
    expect(media.detailForOperator).toHaveBeenCalledWith(TENANT_ID, MEDIA_ID);
    expect(detail.id).toBe(MEDIA_ID);
  });

  it('moves through the tenant context (logical move, URL unchanged)', async () => {
    const { controller, media } = makeController();
    const moved = await controller.move(
      MEDIA_ID,
      QUERY,
      { folder: 'products/summer-sale' } as any,
    );
    expect(media.moveForOperator).toHaveBeenCalledWith(
      TENANT_ID,
      MEDIA_ID,
      'products/summer-sale',
    );
    expect(moved.folder).toBe('products/summer-sale');
  });

  it('renames through the tenant context and deletes without force by default', async () => {
    const { controller, media } = makeController();
    const renamed = await controller.rename(
      MEDIA_ID,
      QUERY,
      { filename: 'shoe-2.jpg' } as any,
    );
    expect(media.renameForOperator).toHaveBeenCalledWith(
      TENANT_ID,
      MEDIA_ID,
      'shoe-2.jpg',
    );
    expect(renamed.filename).toBe('shoe-2.jpg');
    await controller.remove(MEDIA_ID, QUERY);
    expect(media.remove).toHaveBeenCalledWith(MEDIA_ID, false);
    await controller.remove(MEDIA_ID, { ...QUERY, force: 'true' } as any);
    expect(media.remove).toHaveBeenCalledWith(MEDIA_ID, true);
  });

  it('serves content as an inline file with the stored MIME type', async () => {
    const { controller } = makeController();
    const file = await controller.content(MEDIA_ID, QUERY);
    expect(file).toBeInstanceOf(StreamableFile);
    expect(file.getHeaders()).toEqual(
      expect.objectContaining({
        type: 'image/png',
        disposition: 'inline; filename="shoe.jpg"',
      }),
    );
  });
});
