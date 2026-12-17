import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { BackupDrizzleRepository } from '../../src/backup/backup-drizzle.repository';
import { FeatureFlagsDrizzleRepository } from '../../src/feature-flags/feature-flags-drizzle.repository';
import { UsersDrizzleRepository } from '../../src/users/users-drizzle.repository';
import { assertZeroDiff } from './canonical';
import {
  bootPacket10,
  expectRlsPosture,
  TENANT_A,
  TENANT_B,
  W,
  type Packet10Db,
} from './packet10-harness';

/**
 * Golden equivalence + isolation, packet16-C (DEC-22): owed
 * real-DB proof for packet15-H dual-path reads backup.reads /
 * users.reads / feature-flags.reads (flags OFF). Old path =
 * REAL PrismaClient (adapter-pg, tenant GUC via pool options,
 * RLS alone, exact service where/select/orderBy shapes; id
 * tiebreaker added to old orderBy where the repo pins one).
 * New path = repositories on withTenant. Tenant B holds traps
 * (same ids/email/userId, B-SECRET markers). PII/secrets:
 * emailVerified seeded, must never appear; profile/settings/
 * backup key sets asserted exact.
 * Key semantics: users memberIds notIn vs NULL betterAuthUserId
 * (Prisma notIn excludes NULL — unlinked profile must NOT show
 * under customer filter on either path), in:[] / notIn:[],
 * backup manifest SQL-NULL vs JSON-null vs {} under
 * {not:null}, BigInt >2^53 exact, quota [from,to) boundaries.
 */

const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TABLES = ['BackupJob', 'User', 'UserSettings', 'Order'];
const zd = (label: string, a: unknown, b: unknown) =>
  assertZeroDiff(label, a, b);

let h: Packet10Db;
let backup: BackupDrizzleRepository;
let users: UsersDrizzleRepository;
let flags: FeatureFlagsDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
let prismaPool: Pool;

const bk = (id: string, over: Record<string, unknown> = {}) => ({
  id, type: 'manual', scope: 'db_only', status: 'completed',
  fileKey: `backups/${id}/dump.sql`, fileSize: '1024', checksum: 'abc',
  dbDumpSize: '512', filesSize: null, locked: false, errorMessage: null,
  progress: 100, stage: null, manifest: { format: 'v1', entries: 2 },
  createdBy: 'u-a1', expiresAt: null, startedAt: W('2026-12-03'),
  completedAt: W('2026-12-03'), createdAt: W('2026-12-03'),
  updatedAt: W('2026-12-03'), ...over,
});

const usr = (id: string, over: Record<string, unknown> = {}) => ({
  id, firstName: 'Karim', lastName: 'Hasan', username: id,
  email: `${id}@example.test`, phoneNumber: '+8801000000000',
  emailVerified: true, betterAuthUserId: null, status: 'active',
  createdAt: W('2026-12-02'), updatedAt: W('2026-12-02'), ...over,
});

const PROFILE_SELECT = {
  id: true, firstName: true, lastName: true, username: true,
  email: true, phoneNumber: true, status: true,
  betterAuthUserId: true, moduleAccess: true,
  createdAt: true, updatedAt: true,
};

async function seedAll() {
  await h.seed(TENANT_A, 'BackupJob', [
    bk('bk-a1', {
      scope: 'db_files', fileKey: 'backups/bk-a1/Dump.SQL',
      fileSize: '9007199254740993', dbDumpSize: '0', locked: true,
      expiresAt: W('2027-01-03'),
    }),
    // createdAt tie with bk-a1 -> id DESC first; manifest JSON-null below.
    bk('bk-a2', {
      type: 'tenant_snapshot', status: 'running', fileKey: null,
      fileSize: null, checksum: null, dbDumpSize: null, progress: 0,
      stage: 'dumping', manifest: null, createdBy: null,
      completedAt: null,
    }),
    bk('bk-a3', {
      type: 'scheduled', manifest: null,
      errorMessage: 'Disk FULL %_\\ error', createdAt: W('2026-12-02'),
      updatedAt: W('2026-12-02'),
    }),
    bk('bk-a4', {
      status: 'failed', manifest: null, fileKey: null, fileSize: null,
      errorMessage: 'ব্যাকআপ ব্যর্থ', progress: 42, stage: 'archiving',
      createdAt: W('2026-12-04'), updatedAt: W('2026-12-04'),
      completedAt: null,
    }),
    bk('bk-a5', {
      type: 'tenant_snapshot', manifest: {},
      createdAt: W('2026-12-01'), updatedAt: W('2026-12-01'),
    }),
  ]);
  await h.seed(TENANT_B, 'BackupJob', [
    bk('bk-a1', { manifest: { secret: 'B-SECRET' }, fileKey: 'b/secret' }),
    bk('bk-b1', { manifest: { secret: 'B-SECRET' }, createdAt: W('2026-12-05') }),
  ]);
  // bk-a2 manifest must be JSON-null ('null'::jsonb), not SQL NULL.
  await h.db.withTenant(TENANT_A, async (tx) => {
    await tx.query(
      `UPDATE "BackupJob" SET manifest = 'null'::jsonb WHERE id = $1`,
      ['bk-a2'],
    );
  });

  await h.seed(TENANT_A, 'User', [
    usr('u-a1', {
      firstName: 'রহিম', lastName: 'Uddin', username: 'rahim%_x',
      email: 'Rahim@Example.test', betterAuthUserId: 'bau-1',
    }),
    usr('u-a2', { betterAuthUserId: 'bau-2', status: 'inactive' }),
    // Unlinked legacy profile: NULL betterAuthUserId (notIn trap).
    usr('u-a3', {
      firstName: 'Nusrat', status: 'invited', emailVerified: false,
      createdAt: W('2026-12-03'), updatedAt: W('2026-12-03'),
    }),
    // firstName tie with u-a2 (sort tiebreaker), older createdAt.
    usr('u-a4', {
      betterAuthUserId: 'bau-3', createdAt: W('2026-12-01'),
      updatedAt: W('2026-12-05'),
    }),
    // Linked non-member (customer with central id).
    usr('u-a5', {
      firstName: 'Sakib', betterAuthUserId: 'bau-9',
      createdAt: W('2026-12-04'), updatedAt: W('2026-12-04'),
    }),
  ]);
  await h.seed(TENANT_B, 'User', [
    usr('u-a1', {
      firstName: 'B-SECRET', email: 'Rahim@Example.test',
      betterAuthUserId: 'bau-1',
    }),
    usr('u-b1', { firstName: 'B-SECRET', betterAuthUserId: 'bau-9' }),
  ]);
  // moduleAccess TEXT[]: harness JSON-stringifies arrays, set raw.
  await h.db.withTenant(TENANT_A, async (tx) => {
    await tx.query(`UPDATE "User" SET "moduleAccess" = $1 WHERE id = $2`,
      [['pos', 'packing'], 'u-a1']);
    await tx.query(`UPDATE "User" SET "moduleAccess" = $1 WHERE id = $2`,
      [[], 'u-a2']);
    await tx.query(`UPDATE "User" SET "moduleAccess" = $1 WHERE id = $2`,
      [['orders'], 'u-a3']);
    await tx.query(`UPDATE "User" SET "moduleAccess" = $1 WHERE id = $2`,
      [[], 'u-a4']);
    await tx.query(`UPDATE "User" SET "moduleAccess" = $1 WHERE id = $2`,
      [[], 'u-a5']);
  });
  await h.db.withTenant(TENANT_B, async (tx) => {
    await tx.query(`UPDATE "User" SET "moduleAccess" = $1`, [[]]);
  });

  await h.seed(TENANT_A, 'UserSettings', [{
    id: 's-a1', userId: 'u-a1', theme: 'dark', font: 'inter',
    username: 'rahim', email: 'Rahim@Example.test', bio: 'হ্যালো',
    urls: null, accountName: 'রহিম উদ্দিন', accountDob: '1990-01-01',
    accountLanguage: 'bn', notificationType: 'all',
    notificationMobile: true, notificationCommunicationEmail: false,
    notificationSocialEmail: false, notificationMarketingEmail: true,
    notificationSecurityEmail: true, displayItems: null,
    autoVariantSelect: false, createdAt: W('2026-12-02'),
    updatedAt: W('2026-12-03'),
  }]);
  await h.seed(TENANT_B, 'UserSettings', [{
    id: 's-b1', userId: 'u-a1', theme: 'B-SECRET', font: 'x',
    username: null, email: null, bio: null, urls: null,
    accountName: null, accountDob: null, accountLanguage: null,
    notificationType: 'all', notificationMobile: false,
    notificationCommunicationEmail: false,
    notificationSocialEmail: false, notificationMarketingEmail: false,
    notificationSecurityEmail: true, displayItems: null,
    autoVariantSelect: true, createdAt: W('2026-12-02'),
    updatedAt: W('2026-12-02'),
  }]);

  const ord = (id: string, createdAt: string, trashedAt: string | null = null) =>
    ({ id, createdAt, trashedAt });
  await h.seed(TENANT_A, 'Order', [
    ord('o-before', '2026-11-30 23:59:59'),
    ord('o-from', '2026-12-01 00:00:00'),
    ord('o-mid', '2026-12-15 12:00:00'),
    ord('o-trashed', '2026-12-15 12:00:00', '2026-12-16 10:00:00'),
    ord('o-before-to', '2026-12-30 23:59:59'),
    ord('o-to', '2026-12-31 00:00:00'),
    ord('o-after', '2027-01-05 10:00:00'),
  ]);
  await h.seed(TENANT_B, 'Order', [
    ord('o-from', '2026-12-01 00:00:00'),
    ord('o-b1', '2026-12-15 12:00:00'),
  ]);
}

beforeAll(async () => {
  h = await bootPacket10(
    'packet16c-backup-users-flags-schema.sql', 'packet16c',
  );
  backup = new BackupDrizzleRepository(h.db);
  users = new UsersDrizzleRepository(h.db);
  flags = new FeatureFlagsDrizzleRepository(h.db);
  await seedAll();
  prismaPool = new Pool({
    connectionString: h.golden.appUrl,
    options: `-c app.tenant_id=${TENANT_A}`,
    max: 2,
  });
  prismaPool.on('error', () => undefined);
  prismaA = new PrismaClient({ adapter: new PrismaPg(prismaPool) });
}, 120_000);

afterAll(async () => {
  await prismaA?.$disconnect().catch(() => undefined);
  await prismaPool?.end().catch(() => undefined);
  await h?.stop();
});

describe('packet16c backup/users/feature-flags golden', () => {
  it('RLS posture FORCE + policy + no-GUC 0 rows', async () => {
    await expectRlsPosture(h, TABLES, 'User');
  });

  it('backup listBackups zero-diff vs Prisma: shape, BigInt>2^53, tie id DESC, pagination', async () => {
    const oldItems = await prismaA.backupJob.findMany({
      where: {}, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: 0, take: 3,
    });
    const page1 = await backup.listBackups(TENANT_A, {}, 1, 3);
    expect(page1.total).toBe(5);
    expect(page1.total).toBe(await prismaA.backupJob.count({ where: {} }));
    zd('listBackups page1', oldItems, page1.items);
    expect(page1.items.map((r) => r.id)).toEqual(['bk-a4', 'bk-a2', 'bk-a1']);
    expect(page1.items[2].fileSize).toBe(9007199254740993n);
    expect(page1.items[2].dbDumpSize).toBe(0n);
    expect(page1.items[1].manifest).toBeNull(); // JSON-null reads null
    const page2 = await backup.listBackups(TENANT_A, {}, 2, 3);
    zd('listBackups page2', await prismaA.backupJob.findMany({
      where: {}, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: 3, take: 3,
    }), page2.items);
    expect(JSON.stringify(page1, (_, v) =>
      typeof v === 'bigint' ? String(v) : v)).not.toContain('B-SECRET');
    expect(Object.keys(page1.items[0]).sort()).toEqual([
      'checksum', 'completedAt', 'createdAt', 'createdBy', 'dbDumpSize',
      'errorMessage', 'expiresAt', 'fileKey', 'fileSize', 'filesSize',
      'id', 'locked', 'manifest', 'progress', 'scope', 'stage',
      'startedAt', 'status', 'tenantId', 'type', 'updatedAt',
    ]);
    expect(await backup.listBackups(TENANT_C, {}, 1, 20))
      .toEqual({ items: [], total: 0 });
  });

  it('backup listBackups filters + ILIKE search (insensitive, literal %_\\, Bangla, NULL cols)', async () => {
    const cases: [Record<string, string>, string[]][] = [
      [{ type: 'manual' }, ['bk-a4', 'bk-a1']],
      [{ scope: 'db_files' }, ['bk-a1']],
      [{ status: 'running' }, ['bk-a2']],
      [{ type: 'manual', status: 'completed' }, ['bk-a1']],
      [{ search: 'dump.sql' }, ['bk-a1', 'bk-a3', 'bk-a5']],
      [{ search: 'FULL' }, ['bk-a3']],
      [{ search: 'ব্যাকআপ' }, ['bk-a4']],
      [{ search: 'bk-a' }, ['bk-a4', 'bk-a2', 'bk-a1', 'bk-a3', 'bk-a5']],
      [{ search: '   ' }, ['bk-a4', 'bk-a2', 'bk-a1', 'bk-a3', 'bk-a5']],
      [{ search: 'no-such' }, []],
    ];
    for (const [filters, ids] of cases) {
      const got = await backup.listBackups(TENANT_A, filters, 1, 20);
      expect(got.items.map((r) => r.id)).toEqual(ids);
      expect(got.total).toBe(ids.length);
      const search = filters.search?.trim();
      const where: Record<string, unknown> = {};
      if (filters.type) where.type = filters.type;
      if (filters.scope) where.scope = filters.scope;
      if (filters.status) where.status = filters.status;
      if (search) {
        where.OR = [
          { id: { contains: search, mode: 'insensitive' } },
          { fileKey: { contains: search, mode: 'insensitive' } },
          { errorMessage: { contains: search, mode: 'insensitive' } },
        ];
      }
      zd(`listBackups ${JSON.stringify(filters)}`,
        await prismaA.backupJob.findMany({
          where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        }), got.items);
    }
  });

  it('backup search %_ : INTENTIONAL divergence — Prisma contains treats %_ as wildcards, repo escapes literal', async () => {
    const got = await backup.listBackups(TENANT_A, { search: '%_' }, 1, 20);
    expect(got.items.map((r) => r.id)).toEqual(['bk-a3']);
    const old = await prismaA.backupJob.findMany({
      where: { OR: [
        { id: { contains: '%_', mode: 'insensitive' } },
        { fileKey: { contains: '%_', mode: 'insensitive' } },
        { errorMessage: { contains: '%_', mode: 'insensitive' } },
      ] },
    });
    expect(old).toHaveLength(5); // unescaped LIKE wildcards
  });

  it('backup getBackup zero-diff + isolation (B id invisible, C null)', async () => {
    zd('getBackup bk-a1',
      await prismaA.backupJob.findFirst({ where: { id: 'bk-a1' } }),
      await backup.getBackup(TENANT_A, 'bk-a1'));
    expect(await backup.getBackup(TENANT_A, 'bk-b1')).toBeNull();
    expect(await backup.getBackup(TENANT_C, 'bk-a1')).toBeNull();
  });

  it('backup listTenantBackups: type+manifest-not-null (JSON-null AND SQL-NULL out) zero-diff', async () => {
    const got = await backup.listTenantBackups(TENANT_A);
    zd('listTenantBackups', await prismaA.backupJob.findMany({
      where: {
        type: { in: ['manual', 'tenant_snapshot'] },
        manifest: { not: null },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 100,
    }), got);
    // bk-a2 JSON-null manifest: Prisma {not:null} EXCLUDES it
    // (repo fixed packet16c); bk-a4 SQL-NULL, bk-a3 scheduled out.
    expect(got.map((r) => r.id)).toEqual(['bk-a1', 'bk-a5']);
    expect(await backup.listTenantBackups(TENANT_C)).toEqual([]);
  });

  it('users findAll zero-diff vs Prisma: shape, moduleAccess, tie id DESC, no emailVerified', async () => {
    const got = await users.findAll(TENANT_A,
      { sortField: 'createdAt', sortOrder: 'desc' }, 1, 3);
    expect(got.total).toBe(5);
    zd('findAll page1', await prismaA.userProfile.findMany({
      where: {}, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: 0, take: 3, select: PROFILE_SELECT,
    }), got.users);
    expect(got.users.map((u) => u.id)).toEqual(['u-a5', 'u-a3', 'u-a2']);
    const page2 = await users.findAll(TENANT_A,
      { sortField: 'createdAt', sortOrder: 'desc' }, 2, 3);
    zd('findAll page2', await prismaA.userProfile.findMany({
      where: {}, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: 3, take: 3, select: PROFILE_SELECT,
    }), page2.users);
    expect(page2.users.map((u) => u.id)).toEqual(['u-a1', 'u-a4']);
    expect(page2.users[0].moduleAccess).toEqual(['pos', 'packing']);
    expect(Object.keys(got.users[0]).sort()).toEqual([
      'betterAuthUserId', 'createdAt', 'email', 'firstName', 'id',
      'lastName', 'moduleAccess', 'phoneNumber', 'status', 'updatedAt',
      'username',
    ]);
    expect(JSON.stringify(got)).not.toContain('emailVerified');
    expect(JSON.stringify(got)).not.toContain('B-SECRET');
    expect(await users.findAll(TENANT_C,
      { sortField: 'createdAt', sortOrder: 'desc' }, 1, 20))
      .toEqual({ users: [], total: 0 });
  });

  it('users memberIds in/notIn NULL semantics vs real Prisma (customer filter)', async () => {
    const members = ['bau-1', 'bau-2', 'bau-3'];
    const cases: [{ mode: 'in' | 'notIn'; ids: string[] }, string[]][] = [
      [{ mode: 'in', ids: members }, ['u-a2', 'u-a1', 'u-a4']],
      // KEY: notIn excludes NULL betterAuthUserId (u-a3 unlinked)
      // on BOTH paths; only linked non-member u-a5 remains.
      [{ mode: 'notIn', ids: members }, ['u-a5']],
      [{ mode: 'in', ids: [] }, []],
      [{ mode: 'notIn', ids: [] }, ['u-a5', 'u-a3', 'u-a2', 'u-a1', 'u-a4']], // no filter
      [{ mode: 'in', ids: ['bau-9'] }, ['u-a5']],
      [{ mode: 'notIn', ids: ['bau-1', 'bau-2', 'bau-3', 'bau-9'] }, []],
    ];
    for (const [memberIds, ids] of cases) {
      const got = await users.findAll(TENANT_A,
        { memberIds, sortField: 'createdAt', sortOrder: 'desc' }, 1, 20);
      expect(got.users.map((u) => u.id)).toEqual(ids);
      expect(got.total).toBe(ids.length);
      zd(`memberIds ${memberIds.mode} [${memberIds.ids}]`,
        await prismaA.userProfile.findMany({
          where: { betterAuthUserId: { [memberIds.mode]: memberIds.ids } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: PROFILE_SELECT,
        }), got.users);
    }
  });

  it('users search/status/sort zero-diff vs Prisma', async () => {
    const run = async (
      label: string,
      filters: Parameters<UsersDrizzleRepository['findAll']>[1],
      where: Record<string, unknown>,
      orderBy: Record<string, string>[],
    ) => {
      const got = await users.findAll(TENANT_A, filters, 1, 20);
      zd(label, await prismaA.userProfile.findMany({
        where, orderBy, select: PROFILE_SELECT,
      }), got.users);
      return got.users.map((u) => u.id);
    };
    const searchWhere = (s: string) => ({
      OR: [
        { firstName: { contains: s, mode: 'insensitive' } },
        { lastName: { contains: s, mode: 'insensitive' } },
        { username: { contains: s, mode: 'insensitive' } },
        { email: { contains: s, mode: 'insensitive' } },
      ],
    });
    const byCreated = [{ createdAt: 'desc' }, { id: 'desc' }];
    expect(await run('search RAHIM',
      { search: 'RAHIM', sortField: 'createdAt', sortOrder: 'desc' },
      searchWhere('RAHIM'), byCreated)).toEqual(['u-a1']);
    // INTENTIONAL divergence: Prisma insensitive contains does
    // not escape %_ (wildcards -> all rows); repo escapes literal.
    const lit = await users.findAll(TENANT_A,
      { search: '%_', sortField: 'createdAt', sortOrder: 'desc' }, 1, 20);
    expect(lit.users.map((u) => u.id)).toEqual(['u-a1']);
    expect(await prismaA.userProfile.findMany({
      where: searchWhere('%_'), select: PROFILE_SELECT,
    })).toHaveLength(5);
    expect(await run('search Bangla',
      { search: 'রহিম', sortField: 'createdAt', sortOrder: 'desc' },
      searchWhere('রহিম'), byCreated)).toEqual(['u-a1']);
    expect(await run('search karim',
      { search: 'karim', sortField: 'createdAt', sortOrder: 'desc' },
      searchWhere('karim'), byCreated)).toEqual(['u-a2', 'u-a4']);
    expect(await run('status active',
      { status: 'active', sortField: 'createdAt', sortOrder: 'desc' },
      { status: 'active' }, byCreated)).toEqual(['u-a5', 'u-a1', 'u-a4']);
    // firstName asc: Karim tie u-a2/u-a4 -> id ASC; Bangla last (collation C? assert vs Prisma only)
    const asc = await run('sort firstName asc',
      { sortField: 'firstName', sortOrder: 'asc' }, {},
      [{ firstName: 'asc' }, { id: 'asc' }]);
    expect(asc.indexOf('u-a2')).toBeLessThan(asc.indexOf('u-a4'));
    const desc = await run('sort firstName desc',
      { sortField: 'firstName', sortOrder: 'desc' }, {},
      [{ firstName: 'desc' }, { id: 'desc' }]);
    expect(desc.indexOf('u-a4')).toBeLessThan(desc.indexOf('u-a2'));
    await run('sort email asc',
      { sortField: 'email', sortOrder: 'asc' }, {},
      [{ email: 'asc' }, { id: 'asc' }]);
    await run('sort status desc',
      { sortField: 'status', sortOrder: 'desc' }, {},
      [{ status: 'desc' }, { id: 'desc' }]);
    await run('sort updatedAt asc',
      { sortField: 'updatedAt', sortOrder: 'asc' }, {},
      [{ updatedAt: 'asc' }, { id: 'asc' }]);
    await run('sort username asc',
      { sortField: 'username', sortOrder: 'asc' }, {},
      [{ username: 'asc' }, { id: 'asc' }]);
    // Unknown sort field falls back to createdAt (repo whitelist).
    const fb = await users.findAll(TENANT_A,
      { sortField: 'role; DROP', sortOrder: 'desc' }, 1, 20);
    expect(fb.users.map((u) => u.id))
      .toEqual(['u-a5', 'u-a3', 'u-a2', 'u-a1', 'u-a4']);
  });

  it('users findById/findByEmail/settingsByUserId zero-diff + isolation + exact keys', async () => {
    zd('findById u-a1', await prismaA.userProfile.findFirst({
      where: { id: 'u-a1' }, select: PROFILE_SELECT,
    }), await users.findById(TENANT_A, 'u-a1'));
    zd('findByEmail exact case', await prismaA.userProfile.findFirst({
      where: { email: 'Rahim@Example.test' }, select: PROFILE_SELECT,
    }), await users.findByEmail(TENANT_A, 'Rahim@Example.test'));
    // Email lookup is exact (Prisma eq): lowercase variant misses both.
    expect(await users.findByEmail(TENANT_A, 'rahim@example.test')).toBeNull();
    expect(await prismaA.userProfile.findFirst({
      where: { email: 'rahim@example.test' }, select: PROFILE_SELECT,
    })).toBeNull();
    expect(await users.findById(TENANT_A, 'u-b1')).toBeNull();
    expect(await users.findById(TENANT_C, 'u-a1')).toBeNull();
    expect(await users.findByEmail(TENANT_C, 'Rahim@Example.test')).toBeNull();

    const settings = await users.settingsByUserId(TENANT_A, 'u-a1');
    zd('settingsByUserId', await prismaA.userSettings.findFirst({
      where: { userId: 'u-a1' },
    }), settings);
    expect(settings?.theme).toBe('dark');
    expect(JSON.stringify(settings)).not.toContain('B-SECRET');
    expect(await users.settingsByUserId(TENANT_A, 'u-a2')).toBeNull();
    expect(await users.settingsByUserId(TENANT_C, 'u-a1')).toBeNull();
  });

  it('feature-flags countQuotaOrders [from,to) boundaries + trashed + isolation vs Prisma', async () => {
    const from = new Date('2026-12-01T00:00:00.000Z');
    const to = new Date('2026-12-31T00:00:00.000Z');
    const cases: [Date | null, Date | null, number][] = [
      [from, to, 3], // o-from, o-mid, o-before-to (trashed/to excluded)
      [from, null, 5],
      [null, to, 4],
      [null, null, 6],
      [to, null, 2], // o-to, o-after
      [null, from, 1], // o-before only
    ];
    for (const [f, t, expected] of cases) {
      const got = await flags.countQuotaOrders(TENANT_A, f, t);
      expect(got).toBe(expected);
      const where: Record<string, unknown> = { trashedAt: null };
      if (f || t) {
        where.createdAt = {
          ...(f ? { gte: f } : {}), ...(t ? { lt: t } : {}),
        };
      }
      expect(got).toBe(await prismaA.order.count({ where }));
    }
    expect(await flags.countQuotaOrders(TENANT_B, from, to)).toBe(2);
    expect(await flags.countQuotaOrders(TENANT_C, from, to)).toBe(0);
    expect(await flags.countQuotaOrders(TENANT_C, null, null)).toBe(0);
  });
});
