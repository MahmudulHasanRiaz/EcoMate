import {
  Inject,
  Injectable,
  Logger,
  InternalServerErrorException,
  BadRequestException,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { FeatureFlagsService } from '@ecomate/feature-flags';
import { PrismaService } from '../prisma/prisma.service';
import { signLocalMediaBatch } from '../media/media-compute-rs.adapter';
import { getTenantContext, runWithTenant } from '../tenancy/tenant-context';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  StorageDrizzleRepository,
  storageExternalConfig,
} from './storage-drizzle.repository';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import {
  StorageConfigPresenceDrizzleRepository,
  selectStorageConfigPresence,
  type StorageConfigPresenceRow,
} from './storage-config-presence-drizzle.repository';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  CopyObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Upload } from '@aws-sdk/lib-storage';
import {
  categorizeStorageKey,
  storageKeyFromUrl as parseStorageKeyFromUrl,
  buildFileUrl,
  signLocalMediaUrl,
  verifyLocalMediaSignature,
  canServeMediaFile,
  legacyPublicUploadsEnabled,
  parseStorageKey,
  tenantStoragePrefixes,
  mimeTypeForKey,
  SIGNED_URL_TTL_SECONDS,
  type StorageCategory,
  type StorageScope,
} from './storage-keys';
import {
  readFile,
  writeFile,
  unlink,
  mkdir,
  rename,
  copyFile,
  rm,
  stat,
  opendir,
} from 'fs/promises';
import { createReadStream, createWriteStream } from 'fs';
import {
  join,
  extname,
  dirname,
  basename,
  resolve,
  relative,
  isAbsolute,
  sep,
} from 'path';
import { v4 as uuid } from 'uuid';
import { existsSync } from 'fs';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';

const R2_MULTIPART_PART_SIZE = 16 * 1024 * 1024;
const R2_MULTIPART_QUEUE_SIZE = 4;
const PRIVATE_LOCAL_BACKUP_PREFIX = 'private-local/';
const PRIVATE_R2_BACKUP_PREFIX = 'private-r2/';
/**
 * Categorized storage key scheme (Slice 2 — signed URLs only).
 *
 * New uploads are stored under `tenants/<tenantId>/<category>/…`
 * (platform uploads under `platform/<category>/…`) — see
 * storage-keys.ts for the category list and the legacy-key table.
 * The tenant id comes from the ALS context; uploads without a tenant
 * (system jobs, seeds) keep the legacy flat key. Legacy keys
 * (`t/<tenantId>/…`, flat files) stay readable forever; the purge
 * enumerates them from the tenant's Media rows and deletes BOTH the
 * legacy `t/<tenantId>/` and the new `tenants/<tenantId>/` prefixes.
 *
 * No URL minted by this service is ever public: R2/MinIO objects live
 * in a PRIVATE bucket and are served via SigV4 presigned URLs, local
 * files via HMAC-signed `/api/files` URLs (or the stable
 * `/api/files?key=…` delivery URL, enforced by the files endpoint).
 * The legacy R2 public base URL is parsed for old media only — it is
 * never required and never used to mint a URL.
 */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Rows fetched per page when enumerating a tenant's media for purge. */
const MEDIA_PURGE_PAGE_SIZE = 500;
/** S3 DeleteObjects accepts at most 1000 keys per call. */
const R2_DELETE_BATCH_SIZE = 1000;

const MIME_EXT_MAP: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/avif': '.avif',
  // Types the magic-byte validator accepts (file-validation.ts) — the map
  // must cover them, or F13's MIME-only extension rule would strip their
  // extensions entirely.
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'video/webm': '.webm',
  'video/x-msvideo': '.avi',
  'video/quicktime': '.mov',
  'video/x-matroska': '.mkv',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/html': '.html',
  'text/csv': '.csv',
  'application/json': '.json',
  'application/zip': '.zip',
  'application/gzip': '.gz',
  'video/mp4': '.mp4',
  'audio/mpeg': '.mp3',
};

export interface StorageConfig {
  /**
   * 'local' — server disk (`uploads/`), served only via /api/files.
   * 'r2'    — Cloudflare R2 (S3-compatible, private bucket).
   * 's3'    — generic S3-compatible object storage (e.g. local MinIO).
   * 'r2' and 's3' share one code path; the name only records which
   * provider the operator configured.
   */
  provider: 'local' | 'r2' | 's3';
  r2Endpoint?: string;
  r2AccessKey?: string;
  r2SecretKey?: string;
  r2Bucket?: string;
  /** LEGACY ONLY — base URL of media uploaded before Slice 2. Never
   *  required, never used to mint a URL. */
  r2PublicUrl?: string;
}

/**
 * HTTP-safe config view (packet47-C): secret replaced by
 * presence. Exactly the shape GET /system-settings/storage
 * returns today.
 */
export type StorageConfigPresence = Omit<StorageConfig, 'r2SecretKey'> & {
  r2SecretKey: undefined;
  r2SecretKeySet: boolean;
};

/**
 * Options for placing a new upload / caller-supplied key in the
 * categorized hierarchy (`tenants/<tenantId>/<category>/…`,
 * `platform/<category>/…`). `category` defaults to the key's first
 * segment when it is a known category, else `media`.
 */
export interface StorageStoreOptions {
  category?: StorageCategory;
  scope?: StorageScope;
}

function isS3Provider(
  config: Pick<StorageConfig, 'provider'>,
): config is StorageConfig & { provider: 'r2' | 's3' } {
  return config.provider === 'r2' || config.provider === 's3';
}

export interface UploadFile {
  buffer: Buffer;
  mimetype: string;
  size: number;
  originalname: string;
}

interface PrivateBackupR2Config {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
}

export interface StorageByteRange {
  start: number;
  end: number;
}

export type LegacyBackupProvider = 'local' | 'r2';

const CONFIG_KEYS = [
  'storage_provider',
  'storage_r2_endpoint',
  'storage_r2_access_key',
  'storage_r2_secret_key',
  'storage_r2_bucket',
  'storage_r2_public_url',
] as const;

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private s3Client: S3Client | null = null;
  private backupS3Client: S3Client | null = null;
  private backupS3ConfigKey = '';
  private config: StorageConfig = { provider: 'local' };

  constructor(
    private readonly prisma: PrismaService,
    // Global FeatureFlagsModule in the app; optional so unit
    // constructions keep working (absent = no entitlement gate).
    @Optional() private readonly featureFlags?: FeatureFlagsService,
    // Packet32-E dual-path ('storage.external-config', flag OFF):
    // trailing @Optional — modules providing StorageService wire
    // Database/ClosureFlags; manual constructions stay Prisma.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private readonly flags?: ClosureFlagsService,
    // Packet60-G shadow (OFF): config-presence dual-read.
    // Optional: modules providing StorageService without
    // ShadowModule keep the exact Prisma leg.
    @Optional()
    @Inject(SHADOW_COMPARE)
    private readonly shadow?: ShadowCompareService,
  ) {
    this.drizzle = database
      ? new StorageDrizzleRepository(database)
      : undefined;
    this.drizzlePresence = database
      ? new StorageConfigPresenceDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzle?: StorageDrizzleRepository;
  private readonly drizzlePresence?: StorageConfigPresenceDrizzleRepository;

  private drizzleExternal(explicitTenantId?: string) {
    return storageExternalConfig(this.flags, this.drizzle, explicitTenantId);
  }

  async getConfig(): Promise<StorageConfig> {
    const drizzleCfg = this.drizzleExternal();
    if (!drizzleCfg) {
      // Packet66-G shadow (OFF): masked config-row
      // dual-read compare only (access/secret values
      // presence-only, discarded before compare on
      // the Prisma leg and never selected on the SQL
      // leg); the live config read below runs exactly
      // once, deletes/writes/file ops never
      // dual-executed. OFF = no probe query.
      const prismaLeg = async () => {
        const rows = await this.prisma.systemSetting.findMany({
          where: { key: { in: [...CONFIG_KEYS] } },
          select: { key: true, value: true },
        });
        return rows
          .map((r) => ({
            key: r.key,
            value:
              r.key === 'storage_r2_access_key' ||
              r.key === 'storage_r2_secret_key'
                ? null
                : r.value,
            hasValue: Boolean(r.value),
          }))
          .sort((a, b) => a.key.localeCompare(b.key));
      };
      const tenantId = getTenantContext()?.tenantId;
      const repo = this.drizzle;
      await shadowReadOrNull(
        this.shadow,
        'storage.external-config',
        tenantId,
        prismaLeg,
        repo && tenantId
          ? () => repo.configRowsPresence(tenantId, CONFIG_KEYS)
          : null,
      );
    }
    const rows = drizzleCfg
      ? await drizzleCfg.repository.configRows(drizzleCfg.tenantId, CONFIG_KEYS)
      : await this.prisma.systemSetting.findMany({
          where: { key: { in: [...CONFIG_KEYS] } },
        });
    const map = new Map(rows.map((r) => [r.key, r.value]));

    const rawProvider = map.get('storage_provider');
    // Own R2/S3 storage is the s3_storage add-on: a tenant without the
    // entitlement falls back to platform/local storage even when own-
    // bucket settings are stored (kept intact for re-upgrade). New
    // uploads land on local; the stored config surface is gated in
    // system-settings (GET /storage + storage_* generic keys).
    const ownStorageEntitled =
      !this.featureFlags || this.featureFlags.canUse('s3_storage');
    const cfg: StorageConfig = {
      // Unknown values fail closed to local (never to an S3 provider
      // whose credentials were never verified).
      provider:
        ownStorageEntitled && (rawProvider === 'r2' || rawProvider === 's3')
          ? rawProvider
          : 'local',
      r2Endpoint: map.get('storage_r2_endpoint'),
      r2AccessKey: map.get('storage_r2_access_key'),
      r2SecretKey: map.get('storage_r2_secret_key'),
      r2Bucket: map.get('storage_r2_bucket'),
      r2PublicUrl: map.get('storage_r2_public_url'),
    };

    if (
      isS3Provider(cfg) &&
      (!cfg.r2Endpoint || !cfg.r2AccessKey || !cfg.r2SecretKey || !cfg.r2Bucket)
    ) {
      throw new InternalServerErrorException(
        'S3-compatible storage provider selected but endpoint, credentials, or bucket is missing',
      );
    }
    // NOTE (Slice 2): storage_r2_public_url is LEGACY ONLY — it is
    // parsed when reading media uploaded before signed-only delivery,
    // but it is never required and never used to mint a URL again.

    return cfg;
  }

  /**
   * Packet47-C 'storage.config-presence' (flag OFF): the
   * HTTP-safe config view. Flag OFF / context-less is
   * exactly today's leg — getConfig() masked in JS. Flag
   * ON reads presence-only SQL (secret never selected);
   * entitlement + incomplete-S3 throw mirror getConfig().
   */
  async getConfigPresence(): Promise<StorageConfigPresence> {
    const selected = selectStorageConfigPresence(
      this.flags,
      this.drizzlePresence,
    );
    if (selected) {
      const row = await selected.repository.configPresence(selected.tenantId);
      return this.presenceView(row);
    }
    // Packet60-G shadow (OFF): masked presence dual-read
    // compare (secret value never compared, only
    // r2SecretKeySet); config writes never dual-executed.
    const prismaLeg = async (): Promise<StorageConfigPresence> => {
      const cfg = await this.getConfig();
      return {
        ...cfg,
        r2SecretKey: undefined,
        r2SecretKeySet: Boolean(cfg.r2SecretKey),
      };
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzlePresence;
    return (
      (await shadowReadOrNull(
        this.shadow,
        'storage.config-presence',
        tenantId,
        prismaLeg,
        repo && tenantId
          ? async () => this.presenceView(await repo.configPresence(tenantId))
          : null,
      )) ?? (await prismaLeg())
    );
  }

  /** Presence row -> HTTP-safe view; entitlement + incomplete-S3
   *  throw mirror getConfig() exactly. */
  private presenceView(row: StorageConfigPresenceRow): StorageConfigPresence {
    const ownStorageEntitled =
      !this.featureFlags || this.featureFlags.canUse('s3_storage');
    const provider =
      ownStorageEntitled &&
      (row.providerRaw === 'r2' || row.providerRaw === 's3')
        ? row.providerRaw
        : 'local';
    if (
      provider !== 'local' &&
      (!row.r2Endpoint ||
        !row.r2AccessKey ||
        !row.r2SecretKeySet ||
        !row.r2Bucket)
    ) {
      throw new InternalServerErrorException(
        'S3-compatible storage provider selected but endpoint, credentials, or bucket is missing',
      );
    }
    return {
      provider,
      r2Endpoint: row.r2Endpoint,
      r2AccessKey: row.r2AccessKey,
      r2SecretKey: undefined,
      r2Bucket: row.r2Bucket,
      r2PublicUrl: row.r2PublicUrl,
      r2SecretKeySet: row.r2SecretKeySet,
    };
  }

  private getS3Client(config: StorageConfig): S3Client {
    if (
      !isS3Provider(config) ||
      !config.r2Endpoint ||
      !config.r2AccessKey ||
      !config.r2SecretKey
    ) {
      throw new InternalServerErrorException('S3-compatible storage not configured');
    }

    const key = `${config.r2Endpoint}|${config.r2AccessKey}|${config.r2SecretKey}`;
    if (!this.s3Client) {
      this.s3Client = this.buildS3Client(config);
      (this.s3Client as any).__configKey = key;
    } else if ((this.s3Client as any).__configKey !== key) {
      this.s3Client.destroy();
      this.s3Client = this.buildS3Client(config);
      (this.s3Client as any).__configKey = key;
    }
    return this.s3Client;
  }

  private buildS3Client(config: StorageConfig): S3Client {
    return new S3Client({
      region: 'auto',
      endpoint: config.r2Endpoint!,
      credentials: {
        accessKeyId: config.r2AccessKey!,
        secretAccessKey: config.r2SecretKey!,
      },
      forcePathStyle: true,
    });
  }

  private privateBackupR2Config(): PrivateBackupR2Config | null {
    const config = {
      endpoint: process.env.BACKUP_R2_ENDPOINT || '',
      accessKey: process.env.BACKUP_R2_ACCESS_KEY || '',
      secretKey: process.env.BACKUP_R2_SECRET_KEY || '',
      bucket: process.env.BACKUP_R2_BUCKET || '',
    };
    const configured = Object.values(config).some(Boolean);
    if (!configured) return null;
    if (Object.values(config).some((value) => !value)) {
      throw new InternalServerErrorException(
        'Dedicated backup R2 storage requires BACKUP_R2_ENDPOINT, BACKUP_R2_ACCESS_KEY, BACKUP_R2_SECRET_KEY, and BACKUP_R2_BUCKET',
      );
    }
    return config;
  }

  private getBackupS3Client(config: PrivateBackupR2Config): S3Client {
    const key = `${config.endpoint}|${config.accessKey}|${config.secretKey}`;
    if (!this.backupS3Client || this.backupS3ConfigKey !== key) {
      this.backupS3Client?.destroy();
      this.backupS3Client = new S3Client({
        region: 'auto',
        endpoint: config.endpoint,
        credentials: {
          accessKeyId: config.accessKey,
          secretAccessKey: config.secretKey,
        },
        forcePathStyle: true,
      });
      this.backupS3ConfigKey = key;
    }
    return this.backupS3Client;
  }

  private assertSafeStorageKey(key: string): void {
    if (
      !key ||
      key.includes('\0') ||
      key.includes('\\') ||
      isAbsolute(key) ||
      key.split('/').some((part) => !part || part === '.' || part === '..')
    ) {
      throw new InternalServerErrorException('Unsafe storage key');
    }
  }

  private privateBackupPath(key: string): string {
    this.assertSafeStorageKey(key);
    const root = resolve(
      process.env.BACKUP_STORAGE_DIR || join(process.cwd(), 'backup-storage'),
    );
    const target = resolve(root, key);
    const rel = relative(root, target);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new InternalServerErrorException('Unsafe backup storage key');
    }
    return target;
  }

  /**
   * Places a caller-supplied key in the new categorized hierarchy
   * (`tenants/<tenantId>/<category>/…`, `platform/<category>/…`).
   * Already-new keys, private namespaces and backup keys pass through;
   * legacy keys are rewritten (see storage-keys.ts). Idempotent.
   */
  private categorizeKey(
    key: string,
    opts?: StorageStoreOptions,
  ): string {
    return categorizeStorageKey(key, {
      tenantId: getTenantContext()?.tenantId,
      category: opts?.category,
      scope: opts?.scope,
    });
  }

  /** HMAC secret for local signed URLs (same chain as backup tickets). */
  private signingSecret(): string {
    return (
      process.env.STORAGE_SIGNING_SECRET ||
      process.env.BACKUP_DOWNLOAD_SECRET ||
      process.env.JWT_SECRET ||
      ''
    );
  }

  /**
   * Mint a signed URL for a storage key — the ONLY way this service
   * hands out a directly fetchable URL.
   *
   * - S3-compatible (R2/MinIO): SigV4 presigned GetObject URL against
   *   the PRIVATE bucket. The presigned URL's host is the S3 endpoint.
   * - local: HMAC-signed `/api/files?key=…&exp=…&sig=…` URL, verified
   *   by the files delivery endpoint. Fails closed without a secret.
   */
  async createSignedUrl(
    key: string,
    expiresInSeconds: number = SIGNED_URL_TTL_SECONDS,
  ): Promise<string> {
    this.assertSafeStorageKey(key);
    const config = await this.getConfig();
    if (isS3Provider(config)) {
      const client = this.getS3Client(config);
      return getSignedUrl(
        client,
        new GetObjectCommand({ Bucket: config.r2Bucket!, Key: key }),
        { expiresIn: expiresInSeconds },
      );
    }
    const secret = this.signingSecret();
    if (!secret) {
      throw new InternalServerErrorException(
        'Storage signing secret is not configured (STORAGE_SIGNING_SECRET, BACKUP_DOWNLOAD_SECRET or JWT_SECRET)',
      );
    }
    return signLocalMediaUrl(key, expiresInSeconds, secret);
  }

  /**
   * Mint a fresh signed URL for any persisted media URL (stable
   * `/api/files?key=…`, legacy `/uploads/…`, legacy R2 public URL,
   * presigned URL). Returns null for foreign URLs that were never
   * stored. Used by the Woo/Shopify push path and any future API-time
   * minting — callers must never persist the result long-term.
   */
  async signStoredUrl(
    url: string,
    expiresInSeconds: number = SIGNED_URL_TTL_SECONDS,
  ): Promise<string | null> {
    const config = await this.getConfig();
    const found = parseStorageKeyFromUrl(url, {
      r2PublicUrl: config.r2PublicUrl,
      r2Endpoint: config.r2Endpoint,
      r2Bucket: config.r2Bucket,
    });
    if (!found) return null;
    return this.createSignedUrl(found.key, expiresInSeconds);
  }

  /**
   * Batch form of signStoredUrl for push-media: one config read for
   * the whole set (instead of one per image — audit C3/D2), local
   * HMAC minting as a single batch call (Rust behind
   * MEDIA_COMPUTE_RUST=1, JS otherwise), S3 presigning in parallel.
   * Per-entry results preserve signStoredUrl semantics exactly:
   * `signed: null` with no error = foreign URL (never stored);
   * `error` set = minting failed for that entry only (the caller
   * drops it and keeps the rest, as the per-entry try/catch did).
   */
  async signStoredUrls(
    urls: string[],
    expiresInSeconds: number = SIGNED_URL_TTL_SECONDS,
  ): Promise<Array<{ signed: string | null; error?: string }>> {
    const config = await this.getConfig();
    const keys = urls.map(
      (url) =>
        parseStorageKeyFromUrl(url, {
          r2PublicUrl: config.r2PublicUrl,
          r2Endpoint: config.r2Endpoint,
          r2Bucket: config.r2Bucket,
        })?.key ?? null,
    );
    if (isS3Provider(config)) {
      const client = this.getS3Client(config);
      return Promise.all(
        keys.map(async (key) => {
          if (!key) return { signed: null };
          try {
            return {
              signed: await getSignedUrl(
                client,
                new GetObjectCommand({ Bucket: config.r2Bucket!, Key: key }),
                { expiresIn: expiresInSeconds },
              ),
            };
          } catch (err) {
            return {
              signed: null,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }),
      );
    }
    const secret = this.signingSecret();
    if (!secret) {
      const error =
        'Storage signing secret is not configured (STORAGE_SIGNING_SECRET, BACKUP_DOWNLOAD_SECRET or JWT_SECRET)';
      return keys.map((key) => (key ? { signed: null, error } : { signed: null }));
    }
    const present = keys.filter((key): key is string => key !== null);
    const minted = await signLocalMediaBatch(present, expiresInSeconds, secret);
    let cursor = 0;
    return keys.map((key) => {
      if (!key) return { signed: null };
      const entry = minted[cursor++];
      return entry.ok
        ? { signed: entry.url ?? null }
        : { signed: null, error: entry.error ?? 'signing failed' };
    });
  }

  /**
   * Delivery decision + bytes for GET /api/files. Enforces
   * canServeMediaFile(): a valid HMAC signature serves any key;
   * platform keys are public by design; tenant media is served by its
   * unguessable capability URL; sensitive categories (courier
   * settlement, CVs, backups) need a signature or authenticated staff
   * of the owning tenant; legacy keys need the migration window.
   * S3 objects are served as a 302 to a fresh presigned URL (the
   * endpoint host must be browser-reachable); local files stream
   * through the backend. Missing files are 404, denied files are 404
   * (no oracle for key enumeration).
   */
  async resolveFileDelivery(query: {
    key?: string;
    exp?: string;
    sig?: string;
  }): Promise<
    | { kind: 'stream'; stream: Readable; contentType: string; key: string }
    | { kind: 'redirect'; redirectUrl: string; key: string }
  > {
    const key = query.key;
    if (!key || typeof key !== 'string') {
      throw new BadRequestException('key is required');
    }
    this.assertSafeStorageKey(key);
    const signatureValid =
      !!query.exp &&
      !!query.sig &&
      verifyLocalMediaSignature(
        key,
        query.exp,
        query.sig,
        this.signingSecret(),
      );
    const requestTenantId = getTenantContext()?.tenantId ?? null;
    if (
      !canServeMediaFile({
        key,
        signatureValid,
        requestTenantId,
        legacyPublicUploadsEnabled: legacyPublicUploadsEnabled(),
      })
    ) {
      throw new NotFoundException('File not found');
    }
    // Anonymous provider fetches arrive on the central api host with
    // NO tenant context, but the key names its owning tenant. Run
    // delivery under that tenant so own-storage config (R2/S3
    // settings + entitlement) and RLS resolve exactly as they did
    // for the authenticated tenant-host fetch — otherwise getConfig
    // sees no settings and silently falls back to local disk.
    // Authorization already passed above; this only scopes config.
    const parsed = parseStorageKey(key);
    const deliver = async (): Promise<
      | { kind: 'stream'; stream: Readable; contentType: string; key: string }
      | { kind: 'redirect'; redirectUrl: string; key: string }
    > => {
      const config = await this.getConfig();
      if (isS3Provider(config)) {
        return {
          kind: 'redirect',
          redirectUrl: await this.createSignedUrl(key),
          key,
        };
      }
      let stream: Readable;
      try {
        stream = await this.readStream(key);
      } catch {
        throw new NotFoundException('File not found');
      }
      return { kind: 'stream', stream, contentType: mimeTypeForKey(key), key };
    };
    if (!requestTenantId && parsed?.kind === 'new' && parsed.tenantId) {
      return runWithTenant(
        { tenantId: parsed.tenantId, slug: '' },
        deliver,
      );
    }
    return deliver();
  }

  private localMediaPath(key: string): string {
    this.assertSafeStorageKey(key);
    const root = resolve(process.cwd(), 'uploads');
    const target = resolve(root, key);
    const rel = relative(root, target);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new InternalServerErrorException('Unsafe media storage key');
    }
    return target;
  }

  private async legacyR2Config(): Promise<StorageConfig | null> {
    const drizzleCfg = this.drizzleExternal();
    const rows = drizzleCfg
      ? await drizzleCfg.repository.configRows(drizzleCfg.tenantId, CONFIG_KEYS)
      : await this.prisma.systemSetting.findMany({
          where: { key: { in: [...CONFIG_KEYS] } },
        });
    const map = new Map(rows.map((row) => [row.key, row.value]));
    const endpoint = map.get('storage_r2_endpoint');
    const accessKey = map.get('storage_r2_access_key');
    const secretKey = map.get('storage_r2_secret_key');
    const bucket = map.get('storage_r2_bucket');
    if (!endpoint || !accessKey || !secretKey || !bucket) return null;
    return {
      provider: 'r2',
      r2Endpoint: endpoint,
      r2AccessKey: accessKey,
      r2SecretKey: secretKey,
      r2Bucket: bucket,
      r2PublicUrl: map.get('storage_r2_public_url'),
    };
  }

  async legacyBackupProviders(): Promise<LegacyBackupProvider[]> {
    const drizzle = this.drizzleExternal();
    let currentProvider: string | undefined;
    let hasR2: boolean;
    if (drizzle) {
      const inputs = await drizzle.repository.legacyBackupInputs(
        drizzle.tenantId,
        CONFIG_KEYS,
      );
      currentProvider = inputs.providerValue ?? undefined;
      const map = new Map(inputs.rows.map((r) => [r.key, r.value]));
      hasR2 = Boolean(
        map.get('storage_r2_endpoint') &&
          map.get('storage_r2_access_key') &&
          map.get('storage_r2_secret_key') &&
          map.get('storage_r2_bucket'),
      );
    } else {
      currentProvider = (
        await this.prisma.systemSetting.findFirst({
          where: { key: 'storage_provider' },
          select: { value: true },
        })
      )?.value;
      hasR2 = Boolean(await this.legacyR2Config());
    }
    return currentProvider === 'r2' && hasR2
      ? ['r2', 'local']
      : hasR2
        ? ['local', 'r2']
        : ['local'];
  }

  async readLegacyBackupStream(
    key: string,
    provider: LegacyBackupProvider,
    range?: StorageByteRange,
  ): Promise<Readable> {
    this.assertSafeStorageKey(key);
    if (provider === 'local') {
      const filepath = this.localMediaPath(key);
      if (!existsSync(filepath)) {
        throw new InternalServerErrorException(
          `Legacy local backup not found: ${key}`,
        );
      }
      return createReadStream(filepath, range);
    }

    const config = await this.legacyR2Config();
    if (!config) {
      throw new InternalServerErrorException(
        'Legacy R2 credentials are unavailable',
      );
    }
    const response = await this.getS3Client(config).send(
      new GetObjectCommand({
        Bucket: config.r2Bucket!,
        Key: key,
        ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
      }),
    );
    if (!response.Body) {
      throw new InternalServerErrorException('Empty legacy R2 backup object');
    }
    return response.Body as Readable;
  }

  async deleteLegacyBackup(
    key: string,
    provider: LegacyBackupProvider,
  ): Promise<void> {
    this.assertSafeStorageKey(key);
    if (provider === 'local') {
      try {
        await unlink(this.localMediaPath(key));
      } catch (error: any) {
        if (error?.code !== 'ENOENT') throw error;
      }
      return;
    }
    const config = await this.legacyR2Config();
    if (!config) {
      throw new InternalServerErrorException(
        'Legacy R2 credentials are unavailable',
      );
    }
    await this.getS3Client(config).send(
      new DeleteObjectCommand({ Bucket: config.r2Bucket!, Key: key }),
    );
  }

  createBackupKey(backupId: string, filename: string): string {
    this.assertSafeStorageKey(`${backupId}/${filename}`);
    const prefix = this.privateBackupR2Config()
      ? PRIVATE_R2_BACKUP_PREFIX
      : PRIVATE_LOCAL_BACKUP_PREFIX;
    return `${prefix}${backupId}/${filename}`;
  }

  private async multipartUpload(
    client: S3Client,
    bucket: string,
    key: string,
    stream: Readable,
    mimeType: string,
  ): Promise<void> {
    const upload = new Upload({
      client,
      params: {
        Bucket: bucket,
        Key: key,
        Body: stream,
        ContentType: mimeType,
      },
      partSize: R2_MULTIPART_PART_SIZE,
      queueSize: R2_MULTIPART_QUEUE_SIZE,
      leavePartsOnError: false,
    });
    try {
      await upload.done();
    } catch (err) {
      await upload.abort().catch(() => {});
      throw err;
    }
  }

  private async atomicLocalStream(
    filepath: string,
    stream: Readable,
  ): Promise<void> {
    const parentDir = dirname(filepath);
    if (!existsSync(parentDir)) {
      await mkdir(parentDir, { recursive: true });
    }
    const tmpPath = join(parentDir, `.${basename(filepath)}.${uuid()}.tmp`);
    try {
      const dest = createWriteStream(tmpPath, { flags: 'wx' });
      await pipeline(stream, dest);
      await rename(tmpPath, filepath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  /**
   * Unique display name for a storage key. The directory part of the
   * key (tenant prefix + folder, e.g. `t/<tenantId>/products/`) is
   * preserved untouched — only the basename is sanitised and, on
   * collision, suffixed (`photo-1.jpg`). Scoped to the current tenant
   * when one is present, so two tenants may hold the same file name.
   */
  async resolveFilename(desired: string): Promise<string> {
    const dir = desired.includes('/') ? desired.slice(0, desired.lastIndexOf('/') + 1) : '';
    const leaf = desired.slice(dir.length);
    const ext = extname(leaf);
    let base = leaf
      .replace(ext, '')
      .replace(/[^a-zA-Z0-9_. -]/g, '')
      .trim()
      .slice(0, 100)
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-');
    if (!base) base = 'file';
    const tenantId = getTenantContext()?.tenantId;
    let candidate = `${dir}${base}${ext}`;
    let counter = 1;
    const drizzleName = this.drizzleExternal();
    const filenameTaken = async (name: string): Promise<boolean> =>
      drizzleName
        ? drizzleName.repository.mediaFilenameExists(drizzleName.tenantId, name)
        : Boolean(
            await this.prisma.media.findFirst({
              where: {
                filename: name,
                ...(tenantId ? { tenantId } : {}),
              },
            }),
          );
    while (await filenameTaken(candidate)) {
      candidate = `${dir}${base}-${counter}${ext}`;
      counter++;
    }
    return candidate;
  }

  private async uploadToR2(
    name: string,
    body: Buffer,
    contentType: string,
    config: StorageConfig,
  ): Promise<string> {
    this.assertSafeStorageKey(name);
    const client = this.getS3Client(config);
    await client.send(
      new PutObjectCommand({
        Bucket: config.r2Bucket!,
        Key: name,
        Body: body,
        ContentType: contentType,
      }),
    );
    // Signed-only (Slice 2): the object lives in a PRIVATE bucket — the
    // caller gets the stable delivery URL, never a public R2 URL.
    return buildFileUrl(name);
  }

  private async uploadToLocal(name: string, body: Buffer): Promise<string> {
    this.assertSafeStorageKey(name);
    const uploadDir = join(process.cwd(), 'uploads');
    if (!existsSync(uploadDir)) {
      await mkdir(uploadDir, { recursive: true });
    }
    const filepath = this.localMediaPath(name);
    const parentDir = dirname(filepath);
    if (!existsSync(parentDir)) {
      await mkdir(parentDir, { recursive: true });
    }
    const tmpPath = join(parentDir, `.${basename(filepath)}.${uuid()}.tmp`);
    try {
      await writeFile(tmpPath, body, { flag: 'wx' });
      await rename(tmpPath, filepath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
    // Signed-only (Slice 2): local files are NOT served from /uploads/
    // for new keys — only the delivery endpoint serves them.
    return buildFileUrl(name);
  }

  async read(key: string): Promise<Buffer> {
    this.assertSafeStorageKey(key);
    const config = await this.getConfig();
    if (isS3Provider(config)) {
      const client = this.getS3Client(config);
      const resp = await client.send(
        new GetObjectCommand({ Bucket: config.r2Bucket!, Key: key }),
      );
      const body = await resp.Body?.transformToByteArray();
      return Buffer.from(body ?? new Uint8Array(0));
    }
    const filepath = this.localMediaPath(key);
    try {
      return await readFile(filepath);
    } catch (err) {
      this.logger.error(
        `Failed to read ${filepath}: ${(err as Error).message}`,
      );
      throw err;
    }
  }

  /**
   * Read the authoritative media object using its persisted URL, rather than
   * assuming the currently selected provider. Understands every URL form
   * this codebase has minted (stable `/api/files?key=…`, legacy
   * `/uploads/…`, legacy R2 public-base, R2/MinIO presigned/direct) and
   * reads the key from the provider that actually holds it — so legacy
   * local media stays processable after switching to R2 (and retained
   * R2 media after switching back to local).
   */
  async readMediaOriginal(filename: string, url: string): Promise<Buffer> {
    const config = await this.getConfig();
    const found = parseStorageKeyFromUrl(url, {
      r2PublicUrl: config.r2PublicUrl,
      r2Endpoint: config.r2Endpoint,
      r2Bucket: config.r2Bucket,
    });
    if (found) {
      if (found.provider === 'r2') {
        const r2cfg = (await this.legacyR2Config()) ?? config;
        if (r2cfg?.r2Bucket) {
          try {
            const response = await this.getS3Client({
              ...r2cfg,
              provider: 'r2',
            }).send(
              new GetObjectCommand({
                Bucket: r2cfg.r2Bucket,
                Key: found.key,
              }),
            );
            const body = await response.Body?.transformToByteArray();
            return Buffer.from(body ?? new Uint8Array(0));
          } catch {
            // Retained R2 read failed — fall through to local/filename.
          }
        }
      } else {
        // 'local' (legacy /uploads/) or 'unknown' (/api/files?key=… —
        // driver-agnostic, current config decides).
        try {
          if (found.provider === 'local') {
            return await readFile(this.localMediaPath(found.key));
          }
          return await this.read(found.key);
        } catch {
          // Unknown-provider key missed under the current provider —
          // try retained R2 before giving up.
          if (found.provider === 'unknown') {
            const r2cfg = await this.legacyR2Config();
            if (r2cfg?.r2Bucket) {
              try {
                const response = await this.getS3Client({
                  ...r2cfg,
                  provider: 'r2',
                }).send(
                  new GetObjectCommand({
                    Bucket: r2cfg.r2Bucket,
                    Key: found.key,
                  }),
                );
                const body = await response.Body?.transformToByteArray();
                return Buffer.from(body ?? new Uint8Array(0));
              } catch {
                /* fall through to the filename fallback below */
              }
            }
          }
        }
      }
    }

    return this.read(filename);
  }

  /**
   * Live-chat attachments arrive with folder `inbox` (inbox-channels
   * visitorUpload). Split them by kind at write time so the key
   * hierarchy is `inbox/images/…` (image/video) vs `inbox/voice/…`
   * (audio) — the Media.folder column still records `inbox`.
   */
  private refineInboxFolder(folder: string | undefined, mimetype: string): string | undefined {
    if (folder !== 'inbox') return folder;
    return mimetype.startsWith('audio/') ? 'inbox/voice' : 'inbox/images';
  }

  async upload(
    file: UploadFile,
    filename?: string,
    folder?: string,
    opts?: StorageStoreOptions,
  ): Promise<{ url: string; filename: string; size: number }> {
    const config = await this.getConfig();
    // SECURITY (2026-10-25): the stored extension ALWAYS comes from the
    // (server-validated) MIME type, never from the client-supplied
    // originalname — a file named "photo.html" with image content used to
    // be stored as .html. Unknown MIME → no extension (never a guess).
    const ext = MIME_EXT_MAP[file.mimetype] || '';
    const effectiveFolder = this.refineInboxFolder(folder, file.mimetype);
    const folderPrefix = effectiveFolder ? `${effectiveFolder}/` : '';
    // The folder param is the only directory input; a client-supplied
    // filename must stay a bare name (any directory part is dropped).
    const safeName = filename ? basename(filename) : undefined;
    const name = this.categorizeKey(
      safeName
        ? await this.resolveFilename(`${folderPrefix}${safeName}${ext}`)
        : `${folderPrefix}${uuid()}${ext}`,
      opts,
    );

    const url =
      isS3Provider(config)
        ? await this.uploadToR2(name, file.buffer, file.mimetype, config)
        : await this.uploadToLocal(name, file.buffer);

    return { url, filename: name, size: file.size };
  }

  async store(
    key: string,
    buffer: Buffer,
    mimeType: string,
    opts?: StorageStoreOptions,
  ): Promise<string> {
    const storageKey = this.categorizeKey(key, opts);
    this.assertSafeStorageKey(storageKey);
    const config = await this.getConfig();
    const url =
      isS3Provider(config)
        ? await this.uploadToR2(storageKey, buffer, mimeType, config)
        : await this.uploadToLocal(storageKey, buffer);
    return url;
  }

  /** Stream a file to storage without loading entire file into memory.
   *  For local: atomically publishes a streamed temp file.
   *  For R2: uses managed multipart upload for bounded memory and retries.
   *  Returns the stable delivery URL (never a public URL). */
  async storeStream(
    key: string,
    stream: Readable,
    mimeType: string,
    opts?: StorageStoreOptions,
  ): Promise<string> {
    const storageKey = this.categorizeKey(key, opts);
    this.assertSafeStorageKey(storageKey);
    const config = await this.getConfig();
    if (isS3Provider(config)) {
      const client = this.getS3Client(config);
      await this.multipartUpload(
        client,
        config.r2Bucket!,
        storageKey,
        stream,
        mimeType,
      );
      return buildFileUrl(storageKey);
    }
    // Local: write beside the destination, then atomically publish it.
    const filepath = this.localMediaPath(storageKey);
    await this.atomicLocalStream(filepath, stream);
    return buildFileUrl(storageKey);
  }

  /**
   * Backup artifacts use a non-public namespace. By default they are written
   * outside `/uploads`; deployments may instead provide a dedicated private R2
   * bucket through BACKUP_R2_* environment variables.
   */
  async storeBackupStream(
    key: string,
    stream: Readable,
    mimeType: string,
  ): Promise<void> {
    this.assertSafeStorageKey(key);
    if (key.startsWith(PRIVATE_R2_BACKUP_PREFIX)) {
      const config = this.privateBackupR2Config();
      if (!config) {
        throw new InternalServerErrorException(
          'Private R2 backup storage is not configured',
        );
      }
      await this.multipartUpload(
        this.getBackupS3Client(config),
        config.bucket,
        key,
        stream,
        mimeType,
      );
      return;
    }
    if (!key.startsWith(PRIVATE_LOCAL_BACKUP_PREFIX)) {
      throw new InternalServerErrorException('Invalid private backup key');
    }
    await this.atomicLocalStream(this.privateBackupPath(key), stream);
  }

  async readBackupStream(
    key: string,
    range?: StorageByteRange,
  ): Promise<Readable> {
    this.assertSafeStorageKey(key);
    if (key.startsWith(PRIVATE_R2_BACKUP_PREFIX)) {
      const config = this.privateBackupR2Config();
      if (!config) {
        throw new InternalServerErrorException(
          'Private R2 backup storage is not configured',
        );
      }
      const response = await this.getBackupS3Client(config).send(
        new GetObjectCommand({
          Bucket: config.bucket,
          Key: key,
          ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
        }),
      );
      if (!response.Body) {
        throw new InternalServerErrorException('Empty private backup object');
      }
      return response.Body as Readable;
    }
    if (key.startsWith(PRIVATE_LOCAL_BACKUP_PREFIX)) {
      const filepath = this.privateBackupPath(key);
      if (!existsSync(filepath)) {
        throw new InternalServerErrorException(
          `Private backup not found: ${key}`,
        );
      }
      return createReadStream(filepath, range);
    }

    // Backward compatibility for artifacts created before private storage.
    // Try both retained local storage and retained R2 credentials so changing
    // the active media provider does not strand historical backups.
    let lastError: unknown;
    for (const provider of await this.legacyBackupProviders()) {
      try {
        return await this.readLegacyBackupStream(key, provider, range);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new InternalServerErrorException('Legacy backup not found');
  }

  async deleteBackup(key: string): Promise<void> {
    this.assertSafeStorageKey(key);
    if (key.startsWith(PRIVATE_R2_BACKUP_PREFIX)) {
      const config = this.privateBackupR2Config();
      if (!config) {
        throw new InternalServerErrorException(
          'Private R2 backup storage is not configured',
        );
      }
      await this.getBackupS3Client(config).send(
        new DeleteObjectCommand({ Bucket: config.bucket, Key: key }),
      );
      return;
    }
    if (key.startsWith(PRIVATE_LOCAL_BACKUP_PREFIX)) {
      try {
        await unlink(this.privateBackupPath(key));
      } catch (error: any) {
        if (error?.code !== 'ENOENT') throw error;
      }
      return;
    }
    const results = await Promise.allSettled(
      (await this.legacyBackupProviders()).map((provider) =>
        this.deleteLegacyBackup(key, provider),
      ),
    );
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failure) throw failure.reason;
  }

  /** Stream file content from storage (no full Buffer load).
   *  For local: returns a ReadStream. For R2: returns the S3 response body stream. */
  async readStream(key: string, range?: StorageByteRange): Promise<Readable> {
    this.assertSafeStorageKey(key);
    const config = await this.getConfig();
    if (isS3Provider(config)) {
      const client = this.getS3Client(config);
      const resp = await client.send(
        new GetObjectCommand({
          Bucket: config.r2Bucket!,
          Key: key,
          ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
        }),
      );
      const body = resp.Body;
      if (!body)
        throw new InternalServerErrorException('Empty response from R2');
      // AWS S3 SDK returns a Readable for Node.js runtime
      return body as Readable;
    }
    const filepath = this.localMediaPath(key);
    if (!existsSync(filepath)) {
      throw new InternalServerErrorException(`File not found: ${key}`);
    }
    return createReadStream(filepath, range);
  }

  /**
   * Stream every object key under a prefix (tenant backup file scope).
   * S3: ListObjectsV2 pagination, one page in memory at a time. Local:
   * recursive directory walk via opendir, yielding as it goes — neither
   * path materialises the full key list. Private/backup namespaces are
   * refused: this enumerates tenant media, never backup artifacts.
   */
  async *listKeys(
    prefix: string,
  ): AsyncGenerator<{ key: string; size: number }> {
    const clean = prefix.replace(/\/+$/, '');
    this.assertSafeStorageKey(clean);
    if (
      clean.startsWith(PRIVATE_LOCAL_BACKUP_PREFIX.replace(/\/$/, '')) ||
      clean.startsWith(PRIVATE_R2_BACKUP_PREFIX.replace(/\/$/, '')) ||
      clean === 'backups' ||
      clean.startsWith('backups/')
    ) {
      throw new InternalServerErrorException(
        'listKeys must not enumerate private/backup namespaces',
      );
    }
    const config = await this.getConfig();
    if (isS3Provider(config)) {
      const client = this.getS3Client(config);
      let continuationToken: string | undefined;
      do {
        const listed = await client.send(
          new ListObjectsV2Command({
            Bucket: config.r2Bucket!,
            Prefix: `${clean}/`,
            ContinuationToken: continuationToken,
          }),
        );
        for (const object of listed.Contents ?? []) {
          if (object.Key && !object.Key.endsWith('/')) {
            yield { key: object.Key, size: object.Size ?? 0 };
          }
        }
        continuationToken = listed.IsTruncated
          ? listed.NextContinuationToken
          : undefined;
      } while (continuationToken);
      return;
    }
    const root = this.localMediaPath(clean);
    if (!existsSync(root)) return;
    const walk = async function* (
      dir: string,
      keyPrefix: string,
    ): AsyncGenerator<{ key: string; size: number }> {
      const handle = await opendir(dir);
      for await (const entry of handle) {
        const key = `${keyPrefix}/${entry.name}`;
        if (entry.isDirectory()) {
          yield* walk(join(dir, entry.name), key);
        } else if (entry.isFile()) {
          const info = await stat(join(dir, entry.name));
          yield { key, size: info.size };
        }
      }
    };
    yield* walk(root, clean);
  }

  /**
   * Stream to an EXACT storage key without categorizeKey rewriting
   * (tenant backup file restore must reproduce archived keys byte for
   * byte, including legacy `t/<tenantId>/…` keys storeStream would
   * re-home). Private/backup namespaces are refused, as in copyObject.
   */
  async storeRawStream(
    key: string,
    stream: Readable,
    mimeType: string,
  ): Promise<void> {
    this.assertSafeStorageKey(key);
    if (
      key.startsWith(PRIVATE_LOCAL_BACKUP_PREFIX) ||
      key.startsWith(PRIVATE_R2_BACKUP_PREFIX) ||
      key.startsWith('backups/')
    ) {
      throw new InternalServerErrorException(
        'Raw store must not touch private/backup namespaces',
      );
    }
    const config = await this.getConfig();
    if (isS3Provider(config)) {
      await this.multipartUpload(
        this.getS3Client(config),
        config.r2Bucket!,
        key,
        stream,
        mimeType,
      );
      return;
    }
    await this.atomicLocalStream(this.localMediaPath(key), stream);
  }

  async uploadFromBuffer(
    buffer: Buffer,
    originalname: string,
    mimeType: string,
    filename?: string,
    folder?: string,
    opts?: StorageStoreOptions,
  ): Promise<{ url: string; filename: string; size: number }> {
    const config = await this.getConfig();
    // SECURITY (2026-10-25): see upload() — extension from MIME only.
    const ext = MIME_EXT_MAP[mimeType] || '';
    const effectiveFolder = this.refineInboxFolder(folder, mimeType);
    const folderPrefix = effectiveFolder ? `${effectiveFolder}/` : '';
    const safeName = filename ? basename(filename) : undefined;
    const name = this.categorizeKey(
      safeName
        ? await this.resolveFilename(`${folderPrefix}${safeName}${ext}`)
        : `${folderPrefix}${uuid()}${ext}`,
      opts,
    );

    const url =
      isS3Provider(config)
        ? await this.uploadToR2(name, buffer, mimeType, config)
        : await this.uploadToLocal(name, buffer);

    return { url, filename: name, size: buffer.length };
  }

  async delete(filename: string): Promise<void> {
    this.assertSafeStorageKey(filename);
    const config = await this.getConfig();
    if (isS3Provider(config)) {
      const client = this.getS3Client(config);
      await client.send(
        new DeleteObjectCommand({ Bucket: config.r2Bucket!, Key: filename }),
      );
      return;
    }
    const filepath = this.localMediaPath(filename);
    try {
      await unlink(filepath);
    } catch (err: any) {
      if (err?.code === 'ENOENT') return;
      this.logger.warn(
        `Failed to delete ${filepath}: ${(err as Error).message}`,
      );
      throw err;
    }
  }

  /**
   * Rename a stored object within the same tenant scope (media-library
   * file rename). Both keys must share the same directory — which also
   * keeps the rename inside one tenant's prefix (`tenants/<tenantId>/…`
   * or legacy `t/<tenantId>/…`, or both legacy flat keys); a rename
   * across tenants — or out of the tenant prefix into a sensitive
   * prefix — is refused. Local is a filesystem rename; R2 has no
   * rename, so it is copy + delete.
   */
  async renameObject(oldKey: string, newKey: string): Promise<void> {
    this.assertSafeStorageKey(oldKey);
    this.assertSafeStorageKey(newKey);
    if (oldKey === newKey) return;
    // A rename never changes folder (folder changes are the logical
    // moveMedia): both keys must share the same directory, which also
    // keeps the rename inside one tenant's prefix — a rename across
    // tenants, or out of the tenant prefix, is refused.
    if (dirname(oldKey) !== dirname(newKey)) {
      throw new InternalServerErrorException(
        'Rename must stay in the same folder',
      );
    }
    const config = await this.getConfig();
    if (isS3Provider(config)) {
      const client = this.getS3Client(config);
      await client.send(
        new CopyObjectCommand({
          Bucket: config.r2Bucket!,
          CopySource: `${config.r2Bucket}/${encodeURIComponent(oldKey).replace(/%2F/g, '/')}`,
          Key: newKey,
        }),
      );
      await client.send(
        new DeleteObjectCommand({ Bucket: config.r2Bucket!, Key: oldKey }),
      );
      return;
    }
    const parentDir = dirname(this.localMediaPath(newKey));
    if (!existsSync(parentDir)) {
      await mkdir(parentDir, { recursive: true });
    }
    await rename(this.localMediaPath(oldKey), this.localMediaPath(newKey));
  }

  /**
   * Copy a stored object to a new key, possibly in a different
   * directory (legacy-media re-key: `t/<tenantId>/…` / flat keys ->
   * `tenants/<tenantId>/<category>/…`). Unlike renameObject the source
   * is NOT deleted — the legacy object stays until a separate,
   * proof-gated cleanup pass, so rollback is just pointing back at it.
   * Private/backup namespaces are refused on both sides: they are not
   * tenant media and must never be copied into (or out of) the media
   * tree through this path. Server-side callers only (backfill scripts);
   * key safety is enforced exactly as in renameObject/delete.
   */
  async copyObject(oldKey: string, newKey: string): Promise<void> {
    this.assertSafeStorageKey(oldKey);
    this.assertSafeStorageKey(newKey);
    if (oldKey === newKey) return;
    for (const key of [oldKey, newKey]) {
      if (
        key.startsWith(PRIVATE_LOCAL_BACKUP_PREFIX) ||
        key.startsWith(PRIVATE_R2_BACKUP_PREFIX) ||
        key.startsWith('backups/')
      ) {
        throw new InternalServerErrorException(
          'Copy must not touch private/backup namespaces',
        );
      }
    }
    const config = await this.getConfig();
    if (isS3Provider(config)) {
      const client = this.getS3Client(config);
      await client.send(
        new CopyObjectCommand({
          Bucket: config.r2Bucket!,
          CopySource: `${config.r2Bucket}/${encodeURIComponent(oldKey).replace(/%2F/g, '/')}`,
          Key: newKey,
        }),
      );
      return;
    }
    const parentDir = dirname(this.localMediaPath(newKey));
    if (!existsSync(parentDir)) {
      await mkdir(parentDir, { recursive: true });
    }
    await copyFile(this.localMediaPath(oldKey), this.localMediaPath(newKey));
  }

  /**
   * Size of a stored object, or null when it does not exist.
   * Server-side callers only (backfill verification): the legacy-media
   * re-key script stats source + destination so a copy is verified
   * byte-size-equal before the Media row is rewritten, a pre-existing
   * destination with a different size is never overwritten, and a
   * missing source fails the row instead of rewriting it to a 404.
   * Private/backup namespaces are refused, exactly as in copyObject.
   */
  async statObject(key: string): Promise<{ size: number } | null> {
    this.assertSafeStorageKey(key);
    if (
      key.startsWith(PRIVATE_LOCAL_BACKUP_PREFIX) ||
      key.startsWith(PRIVATE_R2_BACKUP_PREFIX) ||
      key.startsWith('backups/')
    ) {
      throw new InternalServerErrorException(
        'Stat must not touch private/backup namespaces',
      );
    }
    const config = await this.getConfig();
    if (isS3Provider(config)) {
      const client = this.getS3Client(config);
      try {
        const head = await client.send(
          new HeadObjectCommand({ Bucket: config.r2Bucket!, Key: key }),
        );
        return { size: head.ContentLength ?? 0 };
      } catch (err: any) {
        const status = err?.$metadata?.httpStatusCode;
        if (status === 404 || err?.name === 'NotFound') return null;
        throw err;
      }
    }
    try {
      const info = await stat(this.localMediaPath(key));
      return { size: info.size };
    } catch (err: any) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
  }

  /**
   * Deletes every stored file owned by one tenant. Two passes:
   *
   * 1. Legacy files: keys enumerated from the tenant's Media rows (url,
   *    blurUrl, derivativeManifest) and courier-settlement invoice files
   *    (fileStorageId). These predate the `t/<tenantId>/` scheme (or were
   *    written while the tenant had no ALS context) and cannot be found by
   *    prefix. Each URL is resolved to a key + provider from its shape, so
   *    a provider switch mid-life does not strand files.
   * 2. Prefix: everything under `tenants/<tenantId>/` AND legacy
   *    `t/<tenantId>/` — local directories removed in one call each,
   *    R2 objects listed + batch-deleted per prefix.
   *
   * Best-effort per file: a failure is recorded and the purge continues
   * (an orphaned file is recoverable; a blocked tenant purge is not).
   * Callers must run this BEFORE the tenant's database rows are deleted —
   * the enumeration reads them. Returns counts for the purge audit record.
   */
  async deleteTenantMedia(
    tenantId: string,
  ): Promise<{ deletedFiles: number; failedFiles: string[] }> {
    if (!UUID_PATTERN.test(tenantId)) {
      throw new InternalServerErrorException('Invalid tenant id for media purge');
    }
    const failedFiles: string[] = [];
    let deletedFiles = 0;

    const r2 = await this.legacyR2Config();
    const r2Keys = new Set<string>();
    const localKeys = new Set<string>();
    const classify = (url: string | null | undefined) => {
      if (!url) return;
      const found = this.storageKeyFromUrl(url, {
        r2PublicUrl: r2?.r2PublicUrl,
        r2Endpoint: r2?.r2Endpoint,
        r2Bucket: r2?.r2Bucket,
      });
      // Unresolvable URLs were never stored (inline `data:` blur
      // placeholders, foreign remote originals) — there is nothing to
      // delete, so they are not failures.
      if (!found) return;
      if (found.provider === 'unknown') {
        // /api/files?key=… is driver-agnostic: try both stores
        // (delete is idempotent on a missing object either way).
        localKeys.add(found.key);
        r2Keys.add(found.key);
        return;
      }
      (found.provider === 'r2' ? r2Keys : localKeys).add(found.key);
    };

    const drizzlePurge = this.drizzleExternal(tenantId);
    if (drizzlePurge) {
      // One read snapshot; file deletes below stay outside any tx.
      const enumeration = await drizzlePurge.repository.purgeEnumeration(
        drizzlePurge.tenantId,
        MEDIA_PURGE_PAGE_SIZE,
      );
      for (const row of enumeration.media) {
        classify(row.url);
        classify(row.blurUrl);
        const manifest = row.derivativeManifest as
          | Record<string, unknown>
          | null
          | undefined;
        if (manifest && typeof manifest === 'object') {
          for (const value of Object.values(manifest)) {
            if (typeof value === 'string') classify(value);
          }
        }
      }
      for (const fileStorageId of enumeration.invoiceFileIds) {
        classify(fileStorageId);
      }
    } else {
      // Media rows, paginated — a tenant can own thousands of files.
      let cursor: string | undefined;
      for (;;) {
        const page = await this.prisma.media.findMany({
          where: { tenantId },
          select: { id: true, url: true, blurUrl: true, derivativeManifest: true },
          orderBy: { id: 'asc' },
          take: MEDIA_PURGE_PAGE_SIZE,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        });
        for (const row of page) {
          classify(row.url);
          classify(row.blurUrl);
          const manifest = row.derivativeManifest as
            | Record<string, unknown>
            | null
            | undefined;
          if (manifest && typeof manifest === 'object') {
            for (const value of Object.values(manifest)) {
              if (typeof value === 'string') classify(value);
            }
          }
        }
        if (page.length < MEDIA_PURGE_PAGE_SIZE) break;
        cursor = page[page.length - 1].id;
      }

      // Courier-settlement source files (stored via StorageService.store).
      const invoices = await this.prisma.courierSettlementInvoice.findMany({
        where: { tenantId, fileStorageId: { not: null } },
        select: { fileStorageId: true },
      });
      for (const invoice of invoices) classify(invoice.fileStorageId);
    }

    // Local legacy files: unlink each (missing files are already gone).
    for (const key of localKeys) {
      try {
        await unlink(this.localMediaPath(key));
        deletedFiles += 1;
      } catch (err: any) {
        if (err?.code === 'ENOENT') continue;
        failedFiles.push(key);
        this.logger.warn(
          `Tenant media purge: failed to delete local ${key}: ${(err as Error).message}`,
        );
      }
    }

    // Local prefixes: one recursive remove per prefix (new
    // `tenants/<tenantId>/` + legacy `t/<tenantId>/`).
    // (No trailing slash: localMediaPath rejects empty path segments.)
    for (const prefix of tenantStoragePrefixes(tenantId)) {
      try {
        const dir = this.localMediaPath(prefix.replace(/\/$/, ''));
        await rm(dir, { recursive: true, force: true });
      } catch (err) {
        failedFiles.push(prefix);
        this.logger.warn(
          `Tenant media purge: failed to remove local prefix ${prefix} for ${tenantId}: ${(err as Error).message}`,
        );
      }
    }

    // R2: enumerate both prefixes, then batch-delete enumerated keys.
    if (r2) {
      try {
        const client = this.getS3Client({ ...r2, provider: 'r2' });
        for (const prefix of tenantStoragePrefixes(tenantId)) {
          let continuationToken: string | undefined;
          do {
            const listed = await client.send(
              new ListObjectsV2Command({
                Bucket: r2.r2Bucket!,
                Prefix: prefix,
                ContinuationToken: continuationToken,
              }),
            );
            for (const object of listed.Contents ?? []) {
              if (object.Key) r2Keys.add(object.Key);
            }
            continuationToken = listed.IsTruncated
              ? listed.NextContinuationToken
              : undefined;
          } while (continuationToken);
        }
        const keys = [...r2Keys];
        for (let i = 0; i < keys.length; i += R2_DELETE_BATCH_SIZE) {
          const batch = keys.slice(i, i + R2_DELETE_BATCH_SIZE);
          const result = await client.send(
            new DeleteObjectsCommand({
              Bucket: r2.r2Bucket!,
              Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
            }),
          );
          deletedFiles += batch.length - (result.Errors?.length ?? 0);
          for (const error of result.Errors ?? []) {
            if (error.Key) failedFiles.push(error.Key);
          }
        }
      } catch (err) {
        failedFiles.push(...tenantStoragePrefixes(tenantId));
        this.logger.warn(
          `Tenant media purge: R2 prefix delete failed for ${tenantId}: ${(err as Error).message}`,
        );
      }
    } else if (r2Keys.size > 0) {
      // R2 URLs exist but no R2 credentials are configured any more — the
      // files cannot be deleted from here; record them so ops can see it.
      for (const key of r2Keys) failedFiles.push(key);
      this.logger.warn(
        `Tenant media purge: ${r2Keys.size} R2 file(s) for ${tenantId} could not be deleted (R2 not configured)`,
      );
    }

    this.logger.log(
      `Tenant media purge for ${tenantId}: deleted ${deletedFiles} file(s), ${failedFiles.length} failure(s)`,
    );
    return { deletedFiles, failedFiles };
  }

  /**
   * Resolves a persisted media URL to its storage key + provider.
   * Delegates to the shared parser (storage-keys.ts): `/api/files?key=…`
   * (provider `unknown` — the current config decides), `/uploads/…`
   * (local), legacy R2 public-base / presigned endpoint URLs (r2).
   * Returns null for foreign URLs (remote originals that were never
   * stored, e.g. a sourceUrl copied into `url`).
   */
  private storageKeyFromUrl(
    url: string,
    opts: {
      r2PublicUrl?: string | null;
      r2Endpoint?: string | null;
      r2Bucket?: string | null;
    } = {},
  ): { key: string; provider: 'local' | 'r2' | 'unknown' } | null {
    return parseStorageKeyFromUrl(url, opts);
  }
}
