import { ConflictException, NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { MediaService } from '../media.service';

/** Dual-path writes (packet17-F, 'media.writes', metadata only).
 * Storage closures (remove/renameMedia) must stay Prisma even
 * with the flag on. */
const mediaRow = {
  tenantId: 'x',
  id: 'm-1',
  filename: 't/x/a.jpg',
  url: '/api/files?key=a',
  mimeType: 'image/jpeg',
  size: 10,
  hash: null,
  alt: 'old',
  width: null,
  height: null,
  sourceUrl: null,
  uploadedBy: null,
  processingStatus: 'READY',
  processingError: null,
  derivativeManifest: null,
  blurUrl: null,
  folder: '',
  createdAt: new Date(),
  updatedAt: new Date(),
};
function makePrisma() {
  return {
    media: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ ...mediaRow, _count: { attachments: 0 } }),
      update: jest.fn().mockResolvedValue(mediaRow),
      delete: jest.fn(),
    },
    mediaAttachment: { upsert: jest.fn(), deleteMany: jest.fn() },
    mediaFolder: {
      findFirst: jest.fn().mockResolvedValue(null),
      upsert: jest.fn(),
      delete: jest.fn(),
    },
  };
}
function makeSvc(prisma: unknown, database: unknown, flags: unknown) {
  return new MediaService(
    prisma as never,
    { delete: jest.fn() } as never,
    { deleteDerivatives: jest.fn() } as never,
    undefined,
    database as never,
    flags as never,
  );
}

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
function makeFlags(closure: string, env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: {
      [closure]: {
        owner: 'drizzle-migration',
        description: 'test',
        expiry: 'test',
      },
    },
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = (closure: string) =>
  makeFlags(closure, {
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: closure,
  });
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(
    async (
      _t: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      options.push(opts);
      return fn({ query });
    },
  );
  return { database: { withTenant }, withTenant, calls, options };
}
function inTenant<T>(fn: () => Promise<T>, tenantId = TENANT_ID): Promise<T> {
  return runWithTenant({ tenantId, slug: 'test' }, fn);
}
const WRITE_OPTS = { accessMode: 'read-write', operationClass: 'write' };

describe('media.writes selection', () => {
  it('default off: updateMeta stays Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = makeSvc(prisma, database, makeFlags('media.writes', {}));
    await inTenant(() => svc.updateMeta('m-1', { alt: 'new' }));
    expect(prisma.media.update).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
  it('enabled: updateMeta/moveMedia/attach tenant_id=$1 write opts, no updatedAt bump', async () => {
    const { database, calls, options } = makeDatabase((t) =>
      t.startsWith('UPDATE')
        ? [{ ...mediaRow, tenantId: TENANT_ID, alt: 'new' }]
        : t.startsWith('INSERT INTO "MediaAttachment"')
          ? [
              {
                tenantId: TENANT_ID,
                id: 'a-1',
                mediaId: 'm-1',
                entityType: 'product',
                entityId: 'p-1',
                createdAt: new Date(),
              },
            ]
          : [{ id: 'm-1', alt: 'old' }],
    );
    const svc = makeSvc(makePrisma(), database, enabled('media.writes'));
    await inTenant(() => svc.updateMeta('m-1', { alt: 'new' }));
    await inTenant(() => svc.attach('m-1', 'product', 'p-1'));
    expect(options).toEqual([WRITE_OPTS, WRITE_OPTS]);
    expect(calls.every((c) => c.params?.[0] === TENANT_ID)).toBe(true);
    expect(calls.find((c) => c.text.startsWith('UPDATE'))!.text).not.toContain(
      '"updatedAt" =',
    );
  });
  it('enabled: folder conflict + missing media messages preserved', async () => {
    const conflict = makeDatabase(() => [{ id: 'f-1' }]);
    const svc = makeSvc(
      makePrisma(),
      conflict.database,
      enabled('media.writes'),
    );
    await expect(inTenant(() => svc.createFolder('summer'))).rejects.toThrow(
      ConflictException,
    );
    const missing = makeDatabase(() => []);
    const svc2 = makeSvc(
      makePrisma(),
      missing.database,
      enabled('media.writes'),
    );
    await expect(inTenant(() => svc2.moveMedia('nope', 'x'))).rejects.toThrow(
      NotFoundException,
    );
  });
  it('enabled: remove() stays Prisma-pinned (storage side-effects)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = makeSvc(prisma, database, enabled('media.writes'));
    await inTenant(() => svc.remove('m-1'));
    expect(prisma.media.delete).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
});
