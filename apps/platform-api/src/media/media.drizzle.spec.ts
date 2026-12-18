import type { PlatformTx } from '../database';
import {
  avatarKeyForUser,
  listMediaAssets,
  listMediaFolders,
  mediaAssetById,
  mediaStats,
  mediaUsageData,
  storedMediaSettings,
} from './media.drizzle';

/**
 * Fake-tx spec for media.reads (P3-B): SQL/param capture, ILIKE
 * escaping, BigInt/Date mapping, groupBy shape, and the
 * credential-safe storage-settings select (driver/localPath
 * scalars only — never the whole value JSON).
 */

interface CapturedCall {
  text: string;
  params: unknown[];
}

function fakeTx(responses: Array<Array<Record<string, unknown>>>) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params: [...params] });
      return queue.shift() ?? [];
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

const RAW_ASSET: Record<string, unknown> = {
  id: 'asset-1',
  objectKey: 'key-1',
  driver: 'local',
  originalFilename: 'logo.png',
  mimeType: 'image/png',
  byteSize: '12345',
  checksumSha256: 'abc',
  width: 10,
  height: null,
  folder: 'branding',
  tags: ['logo'],
  uploadedByUserId: null,
  createdAt: '2026-12-01 09:00:00.000',
  updatedAt: new Date('2026-12-02T09:00:00.000Z'),
};

describe('media.drizzle (media.reads)', () => {
  it('list escapes ILIKE wildcards and binds mime/folder/limit', async () => {
    const { tx, calls } = fakeTx([[{ total: '1' }], [RAW_ASSET]]);
    const { rows, total } = await listMediaAssets(tx, {
      q: 'a%b_c\\d',
      mimeFilter: ['image/png', 'image/jpeg'],
      folder: 'branding',
      limit: 50,
      offset: 0,
    });
    expect(total).toBe(1);
    expect(rows[0].byteSize).toBe(12345n);
    expect(rows[0].createdAt.toISOString()).toBe('2026-12-01T09:00:00.000Z');
    expect(calls[0].params).toEqual([
      '%a\\%b\\_c\\\\d%',
      'image/png',
      'image/jpeg',
      'branding',
    ]);
    expect(calls[0].text).toContain("ESCAPE '\\'");
    expect(calls[0].text).toContain('unnest(tags)');
    expect(calls[1].text).toContain('ORDER BY "createdAt" DESC, id DESC');
    expect(calls[1].params.slice(-2)).toEqual([50, 0]);
  });

  it('list with empty mime filter matches nothing (ANY parity)', async () => {
    const { tx, calls } = fakeTx([[{ total: '0' }], []]);
    await listMediaAssets(tx, { q: '', mimeFilter: [], limit: 10, offset: 0 });
    expect(calls[0].text).toContain('WHERE FALSE');
  });

  it('byId returns null when absent', async () => {
    const { tx } = fakeTx([[]]);
    await expect(mediaAssetById(tx, 'x')).resolves.toBeNull();
  });

  it('stats maps groupBy shape with BigInt sums and folder count', async () => {
    const { tx } = fakeTx([
      [
        { mimeType: 'image/png', files: '2', bytes: '300' },
        { mimeType: 'video/mp4', files: '1', bytes: null },
      ],
      [{ total: '3' }],
    ]);
    const stats = await mediaStats(tx);
    expect(stats.groups).toEqual([
      {
        mimeType: 'image/png',
        _count: { _all: 2 },
        _sum: { byteSize: 300n },
      },
      {
        mimeType: 'video/mp4',
        _count: { _all: 1 },
        _sum: { byteSize: null },
      },
    ]);
    expect(stats.folderCount).toBe(3);
  });

  it('folders are distinct + sorted by SQL', async () => {
    const { tx, calls } = fakeTx([[{ folder: '' }, { folder: 'a' }]]);
    await expect(listMediaFolders(tx)).resolves.toEqual(['', 'a']);
    expect(calls[0].text).toContain('ORDER BY folder ASC');
  });

  it('usage data short-circuits on missing asset', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(mediaUsageData(tx, 'x')).resolves.toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('usage data parses branding/content JSON text', async () => {
    const { tx } = fakeTx([
      [RAW_ASSET],
      [{ value: '{"logoUrl":"/api/public/media/asset-1"}' }],
      [{ section: 'hero', key: 'img', locale: 'en', value: '{"u":1}' }],
    ]);
    const data = await mediaUsageData(tx, 'asset-1');
    expect(data?.brandingValue).toEqual({
      logoUrl: '/api/public/media/asset-1',
    });
    expect(data?.contentRows[0].value).toEqual({ u: 1 });
  });

  it('avatar key select touches only avatarKey (no secret columns)', async () => {
    const { tx, calls } = fakeTx([[{ avatarKey: 'k' }]]);
    await expect(avatarKeyForUser(tx, 'u')).resolves.toEqual({
      avatarKey: 'k',
    });
    expect(calls[0].text).not.toMatch(/passwordHash|mfaSecret/);
  });

  it('stored settings select only driver/localPath scalars', async () => {
    const { tx, calls } = fakeTx([[{ driver: 'r2', localPath: null }]]);
    await expect(storedMediaSettings(tx, 'media')).resolves.toEqual({
      driver: 'r2',
    });
    expect(calls[0].text).toContain("value->>'driver'");
    expect(calls[0].text).toContain("value->>'localPath'");
    expect(calls[0].text).not.toMatch(/SELECT value\b/);
  });

  it('stored settings missing row reads as {}', async () => {
    const { tx } = fakeTx([[]]);
    await expect(storedMediaSettings(tx, 'media')).resolves.toEqual({});
  });
});
