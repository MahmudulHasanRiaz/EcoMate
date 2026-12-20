import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
import { Readable, Writable } from 'stream';
import { createWriteStream, existsSync } from 'fs';
import { copyFile, mkdir, rename, stat, unlink, writeFile } from 'fs/promises';
import { pipeline } from 'stream/promises';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { StorageService } from './storage.service';
import { verifyLocalMediaSignature } from './storage-keys';

const mockS3Send = jest.fn();
const mockUploadDone = jest.fn();
const mockUploadAbort = jest.fn();

jest.mock('uuid', () => ({ v4: () => 'temp-id' }));

jest.mock('@aws-sdk/lib-storage', () => ({
  Upload: jest.fn().mockImplementation(() => ({
    done: mockUploadDone,
    abort: mockUploadAbort,
  })),
}));

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(),
}));

jest.mock('@aws-sdk/client-s3', () => {
  class Command {
    constructor(public input: any) {}
  }
  return {
    S3Client: jest.fn().mockImplementation(() => ({ send: mockS3Send })),
    PutObjectCommand: Command,
    GetObjectCommand: Command,
    CopyObjectCommand: Command,
    HeadObjectCommand: Command,
    DeleteObjectCommand: Command,
    DeleteObjectsCommand: Command,
    ListObjectsV2Command: Command,
  };
});

jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return {
    ...actual,
    existsSync: jest.fn(),
    createWriteStream: jest.fn(),
  };
});

jest.mock('fs/promises', () => {
  const actual = jest.requireActual('fs/promises');
  return {
    ...actual,
    writeFile: jest.fn(),
    unlink: jest.fn(),
    mkdir: jest.fn(),
    rename: jest.fn(),
    copyFile: jest.fn(),
    stat: jest.fn(),
  };
});

jest.mock('stream/promises', () => ({
  pipeline: jest.fn(),
}));

describe('StorageService streaming writes', () => {
  const mockedExistsSync = jest.mocked(existsSync);
  const mockedCreateWriteStream = jest.mocked(createWriteStream);
  const mockedWriteFile = jest.mocked(writeFile);
  const mockedRename = jest.mocked(rename);
  const mockedCopyFile = jest.mocked(copyFile);
  const mockedStat = jest.mocked(stat);
  const mockedUnlink = jest.mocked(unlink);
  const mockedMkdir = jest.mocked(mkdir);
  const mockedPipeline = jest.mocked(pipeline);
  const mockedUpload = jest.mocked(Upload);

  const localService = () =>
    new StorageService(attachSqlFake({
      systemSetting: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    } as any), undefined, attachSqlFake({
      systemSetting: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    } as any) as never);

  const r2Service = () =>
    new StorageService(attachSqlFake({
      systemSetting: {
        findMany: jest.fn().mockResolvedValue([
          { key: 'storage_provider', value: 'r2' },
          { key: 'storage_r2_endpoint', value: 'https://r2.example.test' },
          { key: 'storage_r2_access_key', value: 'access' },
          { key: 'storage_r2_secret_key', value: 'secret' },
          { key: 'storage_r2_bucket', value: 'bucket' },
          { key: 'storage_r2_public_url', value: 'https://cdn.example.test' },
        ]),
      },
    } as any), undefined, attachSqlFake({
      systemSetting: {
        findMany: jest.fn().mockResolvedValue([
          { key: 'storage_provider', value: 'r2' },
          { key: 'storage_r2_endpoint', value: 'https://r2.example.test' },
          { key: 'storage_r2_access_key', value: 'access' },
          { key: 'storage_r2_secret_key', value: 'secret' },
          { key: 'storage_r2_bucket', value: 'bucket' },
          { key: 'storage_r2_public_url', value: 'https://cdn.example.test' },
        ]),
      },
    } as any) as never);

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.BACKUP_STORAGE_DIR;
    delete process.env.BACKUP_R2_ENDPOINT;
    delete process.env.BACKUP_R2_ACCESS_KEY;
    delete process.env.BACKUP_R2_SECRET_KEY;
    delete process.env.BACKUP_R2_BUCKET;
    mockedExistsSync.mockReturnValue(true);
    mockedMkdir.mockResolvedValue(undefined);
    mockedWriteFile.mockResolvedValue(undefined);
    mockedRename.mockResolvedValue(undefined);
    mockedCopyFile.mockResolvedValue(undefined);
    mockS3Send.mockResolvedValue({});
    mockedUnlink.mockResolvedValue(undefined);
    mockedPipeline.mockResolvedValue(undefined);
    mockedCreateWriteStream.mockReturnValue(
      new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
      }) as any,
    );
    mockUploadDone.mockResolvedValue({});
    mockUploadAbort.mockResolvedValue(undefined);
  });

  it('stores new local backups outside the public uploads tree', async () => {
    const service = localService();
    const key = service.createBackupKey('job', 'archive.tar.gz');
    const source = Readable.from(Buffer.from('private-backup'));

    expect(key).toBe('private-local/job/archive.tar.gz');
    await service.storeBackupStream(key, source, 'application/gzip');

    expect(mockedCreateWriteStream).toHaveBeenCalledWith(
      `${process.cwd()}/backup-storage/private-local/job/.archive.tar.gz.temp-id.tmp`,
      { flags: 'wx' },
    );
    expect(mockedRename).toHaveBeenCalledWith(
      `${process.cwd()}/backup-storage/private-local/job/.archive.tar.gz.temp-id.tmp`,
      `${process.cwd()}/backup-storage/private-local/job/archive.tar.gz`,
    );
  });

  it('uses a dedicated non-public R2 bucket for private backups', async () => {
    process.env.BACKUP_R2_ENDPOINT = 'https://private-r2.example.test';
    process.env.BACKUP_R2_ACCESS_KEY = 'backup-access';
    process.env.BACKUP_R2_SECRET_KEY = 'backup-secret';
    process.env.BACKUP_R2_BUCKET = 'private-backups';
    const service = localService();
    const key = service.createBackupKey('job', 'archive.tar.gz');

    expect(key).toBe('private-r2/job/archive.tar.gz');
    await service.storeBackupStream(
      key,
      Readable.from(Buffer.from('private-r2-backup')),
      'application/gzip',
    );

    expect(mockedUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({
          Bucket: 'private-backups',
          Key: key,
        }),
      }),
    );
  });

  it('publishes local buffers only after the temp write completes', async () => {
    const service = localService();
    const body = Buffer.from('backup-data');

    await expect(
      service.store('backups/job/archive.tar.gz', body, 'application/gzip'),
    ).resolves.toBe(
      `/api/files?key=${encodeURIComponent('backups/job/archive.tar.gz')}`,
    );

    const finalPath = `${process.cwd()}/uploads/backups/job/archive.tar.gz`;
    const tmpPath = `${process.cwd()}/uploads/backups/job/.archive.tar.gz.temp-id.tmp`;
    expect(mockedWriteFile).toHaveBeenCalledWith(tmpPath, body, { flag: 'wx' });
    expect(mockedRename).toHaveBeenCalledWith(tmpPath, finalPath);
    expect(mockedUnlink).not.toHaveBeenCalled();
  });

  it('removes a partial local buffer temp file when writing fails', async () => {
    const service = localService();
    mockedWriteFile.mockRejectedValueOnce(new Error('disk full'));

    await expect(
      service.store(
        'backups/job/archive.tar.gz',
        Buffer.from('data'),
        'application/gzip',
      ),
    ).rejects.toThrow('disk full');

    const tmpPath = `${process.cwd()}/uploads/backups/job/.archive.tar.gz.temp-id.tmp`;
    expect(mockedUnlink).toHaveBeenCalledWith(tmpPath);
    expect(mockedRename).not.toHaveBeenCalled();
  });

  it('atomically publishes local streams and cleans a failed stream temp file', async () => {
    const service = localService();
    const source = Readable.from(Buffer.from('streamed-backup'));

    await service.storeStream(
      'backups/job/archive.tar.gz',
      source,
      'application/gzip',
    );

    const finalPath = `${process.cwd()}/uploads/backups/job/archive.tar.gz`;
    const tmpPath = `${process.cwd()}/uploads/backups/job/.archive.tar.gz.temp-id.tmp`;
    expect(mockedCreateWriteStream).toHaveBeenCalledWith(tmpPath, {
      flags: 'wx',
    });
    expect(mockedPipeline).toHaveBeenCalledWith(source, expect.any(Writable));
    expect(mockedRename).toHaveBeenCalledWith(tmpPath, finalPath);

    mockedPipeline.mockRejectedValueOnce(new Error('stream failed'));
    await expect(
      service.storeStream(
        'backups/job/second.tar.gz',
        Readable.from(Buffer.from('broken')),
        'application/gzip',
      ),
    ).rejects.toThrow('stream failed');
    expect(mockedUnlink).toHaveBeenCalledWith(
      `${process.cwd()}/uploads/backups/job/.second.tar.gz.temp-id.tmp`,
    );
  });

  it('uses managed multipart upload for R2 streams and aborts on failure', async () => {
    const service = r2Service();
    const source = Readable.from(Buffer.from('r2-stream'));

    await expect(
      service.storeStream(
        'backups/job/archive.tar.gz',
        source,
        'application/gzip',
      ),
    ).resolves.toBe(
      `/api/files?key=${encodeURIComponent('backups/job/archive.tar.gz')}`,
    );

    expect(mockedUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        client: expect.anything(),
        params: {
          Bucket: 'bucket',
          Key: 'backups/job/archive.tar.gz',
          Body: source,
          ContentType: 'application/gzip',
        },
        partSize: 16 * 1024 * 1024,
        queueSize: 4,
        leavePartsOnError: false,
      }),
    );
    expect(mockUploadAbort).not.toHaveBeenCalled();

    mockUploadDone.mockRejectedValueOnce(new Error('R2 failed'));
    await expect(
      service.storeStream(
        'backups/job/failed.tar.gz',
        Readable.from(Buffer.from('broken')),
        'application/gzip',
      ),
    ).rejects.toThrow('R2 failed');
    expect(mockUploadAbort).toHaveBeenCalledTimes(1);
  });

  it('no longer requires an R2 public URL (legacy only) and accepts provider s3', async () => {
    const noPublicUrl = new StorageService(attachSqlFake({
      systemSetting: {
        findMany: jest.fn().mockResolvedValue([
          { key: 'storage_provider', value: 'r2' },
          { key: 'storage_r2_endpoint', value: 'https://r2.example.test' },
          { key: 'storage_r2_access_key', value: 'access' },
          { key: 'storage_r2_secret_key', value: 'secret' },
          { key: 'storage_r2_bucket', value: 'bucket' },
        ]),
      },
    } as any), undefined, attachSqlFake({
      systemSetting: {
        findMany: jest.fn().mockResolvedValue([
          { key: 'storage_provider', value: 'r2' },
          { key: 'storage_r2_endpoint', value: 'https://r2.example.test' },
          { key: 'storage_r2_access_key', value: 'access' },
          { key: 'storage_r2_secret_key', value: 'secret' },
          { key: 'storage_r2_bucket', value: 'bucket' },
        ]),
      },
    } as any) as never);
    await expect(noPublicUrl.getConfig()).resolves.toMatchObject({
      provider: 'r2',
      r2PublicUrl: undefined,
    });

    const s3 = new StorageService(attachSqlFake({
      systemSetting: {
        findMany: jest.fn().mockResolvedValue([
          { key: 'storage_provider', value: 's3' },
          { key: 'storage_r2_endpoint', value: 'http://127.0.0.1:9000' },
          { key: 'storage_r2_access_key', value: 'minio' },
          { key: 'storage_r2_secret_key', value: 'minio-secret' },
          { key: 'storage_r2_bucket', value: 'media' },
        ]),
      },
    } as any), undefined, attachSqlFake({
      systemSetting: {
        findMany: jest.fn().mockResolvedValue([
          { key: 'storage_provider', value: 's3' },
          { key: 'storage_r2_endpoint', value: 'http://127.0.0.1:9000' },
          { key: 'storage_r2_access_key', value: 'minio' },
          { key: 'storage_r2_secret_key', value: 'minio-secret' },
          { key: 'storage_r2_bucket', value: 'media' },
        ]),
      },
    } as any) as never);
    await expect(s3.getConfig()).resolves.toMatchObject({ provider: 's3' });
  });

  it('mints SigV4 presigned URLs for S3-compatible providers, never a public URL', async () => {
    const mockedGetSignedUrl = jest.mocked(getSignedUrl);
    mockedGetSignedUrl.mockResolvedValue(
      'https://r2.example.test/bucket/tenants/x/products/a.jpg?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=fake',
    );
    const service = r2Service();
    const url = await service.createSignedUrl('tenants/x/products/a.jpg');
    expect(url).toContain('X-Amz-Signature=fake');
    expect(url).not.toContain('cdn.example.test');
    expect(mockedGetSignedUrl).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        input: expect.objectContaining({
          Bucket: 'bucket',
          Key: 'tenants/x/products/a.jpg',
        }),
      }),
      { expiresIn: 900 },
    );
  });

  it('mints HMAC-signed local URLs that verify, and fails closed without a secret', async () => {
    process.env.JWT_SECRET = 'test-jwt-secret';
    const service = localService();
    const key = 'tenants/x/products/a.jpg';
    const url = await service.createSignedUrl(key);
    expect(url).toMatch(/^\/api\/files\?key=/);
    expect(url).not.toContain('/uploads/');
    const parsed = new URL(url, 'http://localhost');
    expect(
      verifyLocalMediaSignature(
        key,
        parsed.searchParams.get('exp')!,
        parsed.searchParams.get('sig')!,
        'test-jwt-secret',
      ),
    ).toBe(true);

    delete process.env.JWT_SECRET;
    delete process.env.BACKUP_DOWNLOAD_SECRET;
    delete process.env.STORAGE_SIGNING_SECRET;
    await expect(service.createSignedUrl(key)).rejects.toThrow(
      'signing secret is not configured',
    );
  });

  it('copyObject copies across directories locally without deleting the source', async () => {
    const service = localService();
    await service.copyObject(
      't/11111111-1111-4111-8111-111111111111/photo.jpg',
      'tenants/11111111-1111-4111-8111-111111111111/products/photo.jpg',
    );
    expect(mockedCopyFile).toHaveBeenCalledWith(
      `${process.cwd()}/uploads/t/11111111-1111-4111-8111-111111111111/photo.jpg`,
      `${process.cwd()}/uploads/tenants/11111111-1111-4111-8111-111111111111/products/photo.jpg`,
    );
    expect(mockedUnlink).not.toHaveBeenCalled();
    expect(mockedRename).not.toHaveBeenCalled();
  });

  it('copyObject uses S3 CopyObject on R2 and never deletes the source', async () => {
    const service = r2Service();
    await service.copyObject(
      'legacy flat/photo.jpg',
      'tenants/11111111-1111-4111-8111-111111111111/media/photo.jpg',
    );
    expect(mockS3Send).toHaveBeenCalledTimes(1);
    expect(mockS3Send.mock.calls[0][0].input).toEqual({
      Bucket: 'bucket',
      CopySource: 'bucket/legacy%20flat/photo.jpg',
      Key: 'tenants/11111111-1111-4111-8111-111111111111/media/photo.jpg',
    });
  });

  it('copyObject refuses private/backup namespaces and unsafe keys; same key is a no-op', async () => {
    const service = localService();
    await expect(
      service.copyObject('backups/job/a.tar.gz', 'tenants/x/media/a.tar.gz'),
    ).rejects.toThrow('private/backup');
    await expect(
      service.copyObject('photo.jpg', 'private-local/job/photo.jpg'),
    ).rejects.toThrow('private/backup');
    await expect(
      service.copyObject('../photo.jpg', 'tenants/x/media/photo.jpg'),
    ).rejects.toThrow('Unsafe storage key');
    await service.copyObject('photo.jpg', 'photo.jpg');
    expect(mockedCopyFile).not.toHaveBeenCalled();
  });
  it('statObject returns local size, null on ENOENT, refuses private namespaces', async () => {
    const service = localService();
    mockedStat.mockResolvedValue({ size: 1234 } as any);
    await expect(service.statObject('t/x/photo.jpg')).resolves.toEqual({
      size: 1234,
    });
    mockedStat.mockRejectedValue(Object.assign(new Error('nope'), { code: 'ENOENT' }));
    await expect(service.statObject('t/x/missing.jpg')).resolves.toBeNull();
    await expect(service.statObject('backups/a.tar.gz')).rejects.toThrow(
      'private/backup',
    );
  });

  it('statObject heads R2 objects and maps 404 to null', async () => {
    const service = r2Service();
    mockS3Send.mockResolvedValue({ ContentLength: 99 });
    await expect(
      service.statObject('tenants/x/media/photo.jpg'),
    ).resolves.toEqual({ size: 99 });
    expect(mockS3Send.mock.calls[0][0].input).toEqual({
      Bucket: 'bucket',
      Key: 'tenants/x/media/photo.jpg',
    });
    mockS3Send.mockRejectedValue(
      Object.assign(new Error('not found'), {
        name: 'NotFound',
        $metadata: { httpStatusCode: 404 },
      }),
    );
    await expect(service.statObject('tenants/x/media/gone.jpg')).resolves.toBeNull();
  });

});
