import { Injectable, Logger } from '@nestjs/common';
import { join, extname, resolve } from 'path';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  statSync,
} from 'fs';
import { createHash, randomUUID } from 'crypto';
import { SecureFetcher, validateImageBuffer } from './secure-fetcher';
import { defaultDns } from './ip-classifier';
import { defaultHttpTransport } from './secure-fetcher';
import {
  parseStorageKey,
  SENSITIVE_CATEGORIES,
} from '../storage/storage-keys';

const UNVERSIONED_CACHE_TTL_MS = 60 * 60 * 1000;

export class ExternalImageFetchError extends Error {
  constructor(cause: unknown) {
    super('External image source could not be fetched', { cause });
    this.name = ExternalImageFetchError.name;
  }
}

function extForMime(mime: string): string {
  const map: Record<string, string> = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/avif': '.avif',
  };
  return map[mime] || '.jpg';
}

@Injectable()
export class ImagesService {
  private readonly logger = new Logger(ImagesService.name);
  private readonly uploadRoot = join(process.cwd(), 'uploads');
  private readonly cacheRoot = join(process.cwd(), '.cache', 'images');
  private readonly fetcher = new SecureFetcher(
    defaultDns,
    defaultHttpTransport,
  );
  /** Memoized sharp instance — `null` means the binary is unavailable. */
  private sharpModule: any | null | undefined;

  /**
   * Load sharp once; remember failures so a missing runtime binary never 500s.
   * When sharp is unavailable the resize pipeline degrades to serving the
   * original file (see resize()).
   */
  private getSharp(): any | null {
    if (this.sharpModule !== undefined) return this.sharpModule;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      this.sharpModule = require('sharp');
    } catch (err) {
      this.sharpModule = null;
      this.logger.error(
        `Sharp is unavailable — resize will serve original images instead of transcoded ones. ${(err as Error).message}`,
      );
    }
    return this.sharpModule;
  }

  async resize(params: {
    path: string;
    w?: number;
    h?: number;
    q?: number;
    fit?: 'cover' | 'contain' | 'fill' | 'inside' | 'outside';
    version?: string;
  }): Promise<{ buffer: Buffer; ext: string; mime: string }> {
    const sharp = this.getSharp();
    const isExternal =
      params.path.startsWith('http://') || params.path.startsWith('https://');

    if (!isExternal && params.path.includes('..')) {
      throw new Error('Invalid path');
    }

    if (!sharp) {
      // Sharp binary missing (e.g. wrong platform prebuilt in a container):
      // NEVER return a 500 — serve the source with its original encoding.
      if (isExternal) {
        const result = await this.downloadExternal(params.path, params.version);
        return {
          buffer: result.buffer,
          ext: extForMime(result.mimeType),
          mime: result.mimeType,
        };
      }
      return this.readLocalFile(params.path);
    }

    if (!params.w && !params.h) {
      // No resize — return as-is with MIME from detection
      if (isExternal) {
        const result = await this.downloadExternal(params.path, params.version);
        return {
          buffer: result.buffer,
          ext: extForMime(result.mimeType),
          mime: result.mimeType,
        };
      }
      const { buffer, ext, mime } = this.readLocalFile(params.path);
      return { buffer, ext, mime };
    }

    const cacheKey = createHash('md5')
      .update(
        `${params.path}:${params.w || ''}:${params.h || ''}:${params.q || 80}:${params.fit || 'cover'}${params.version ? `:${params.version}` : ''}`,
      )
      .digest('hex');
    const cacheExt = '.webp';
    const cachePath = join(this.cacheRoot, `${cacheKey}${cacheExt}`);

    if (existsSync(cachePath)) {
      try {
        if (
          !params.version &&
          Date.now() - statSync(cachePath).mtimeMs >= UNVERSIONED_CACHE_TTL_MS
        ) {
          throw new Error('Unversioned resized cache entry is stale');
        }
        const cached = readFileSync(cachePath);
        const validated = await validateImageBuffer(cached, 16_777_216);
        if (validated.mimeType !== 'image/webp') {
          throw new Error('Cached image is not WebP format');
        }
        const metadata = await sharp(cached).metadata();
        if (metadata.width === 1 && metadata.height === 1) {
          const pixel = await sharp(cached).ensureAlpha().raw().toBuffer();
          const matchesRetiredFallback =
            pixel[0] <= 16 &&
            pixel[1] >= 239 &&
            pixel[2] <= 16 &&
            pixel[3] >= 110 &&
            pixel[3] <= 145;
          if (matchesRetiredFallback) {
            throw new Error('Cached image matches the retired 1x1 fallback');
          }
        }
        return { buffer: validated.buffer, ext: cacheExt, mime: 'image/webp' };
      } catch {
        // Corrupt/wrong-format cache — delete and regenerate
        try {
          unlinkSync(cachePath);
        } catch {
          /* ignore */
        }
        this.logger.warn('Deleted corrupt resized cache entry, regenerating');
      }
    }

    let sourceBuffer: Buffer;
    let sourceMime: string | null = null;
    if (isExternal) {
      const result = await this.downloadExternal(params.path, params.version);
      sourceBuffer = result.buffer;
      sourceMime = result.mimeType;
    } else {
      const local = this.readLocalFile(params.path);
      sourceBuffer = local.buffer;
      sourceMime = local.mime;
    }

    try {
      const result = await sharp(sourceBuffer)
        .resize({
          width: params.w,
          height: params.h,
          fit: params.fit || 'cover',
          withoutEnlargement: true,
        })
        .webp({ quality: params.q ?? 80 })
        .toBuffer();

      try {
        mkdirSync(this.cacheRoot, { recursive: true });
        const tmpPath = cachePath + '.tmp.' + randomUUID();
        try {
          writeFileSync(tmpPath, result);
          renameSync(tmpPath, cachePath);
        } finally {
          // Best-effort cleanup of leftover temp file
          try {
            unlinkSync(tmpPath);
          } catch {
            /* temp already renamed or gone */
          }
        }
      } catch (e) {
        this.logger.warn('Failed to cache resized image', e);
      }

      return { buffer: result, ext: cacheExt, mime: 'image/webp' };
    } catch (err) {
      this.logger.warn(`Sharp processing failed: ${(err as Error).message}`);
      // Fallback: return source with its detected MIME
      const fext = extForMime(sourceMime || 'image/jpeg');
      return {
        buffer: sourceBuffer,
        ext: fext,
        mime: sourceMime || 'image/jpeg',
      };
    }
  }

  private async downloadExternal(
    url: string,
    version?: string,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    // Check disk cache first
    const cacheKey = createHash('md5')
      .update(`${url}${version ? `:${version}` : ''}`)
      .digest('hex');
    const originalCache = join(this.cacheRoot, `${cacheKey}_orig`);

    if (existsSync(originalCache)) {
      try {
        if (
          !version &&
          Date.now() - statSync(originalCache).mtimeMs >=
            UNVERSIONED_CACHE_TTL_MS
        ) {
          throw new Error('Unversioned original cache entry is stale');
        }
        const buf = readFileSync(originalCache);
        const validated = await validateImageBuffer(buf);
        return { buffer: validated.buffer, mimeType: validated.mimeType };
      } catch {
        // Corrupt cache — delete and refetch
        try {
          unlinkSync(originalCache);
        } catch {
          /* ignore */
        }
        this.logger.warn('Deleted corrupt cache entry, refetching');
      }
    }

    try {
      const result = await this.fetcher.fetch(url);

      // Cache the successful download — atomic temp+rename
      try {
        mkdirSync(this.cacheRoot, { recursive: true });
        const tmpPath = originalCache + '.tmp.' + randomUUID();
        try {
          writeFileSync(tmpPath, result.buffer);
          renameSync(tmpPath, originalCache);
        } finally {
          try {
            unlinkSync(tmpPath);
          } catch {
            /* temp already renamed or gone */
          }
        }
      } catch (e) {
        this.logger.warn('Failed to cache external image', e);
      }

      return { buffer: result.buffer, mimeType: result.mimeType };
    } catch (err) {
      try {
        this.logger.warn(
          `Image fetch failed: ${new URL(url).hostname} — ${(err as Error).message}`,
        );
      } catch {
        this.logger.warn(`Image fetch failed: invalid URL`);
      }
      throw new ExternalImageFetchError(err);
    }
  }

  private readLocalFile(path: string): {
    buffer: Buffer;
    ext: string;
    mime: string;
  } {
    const relativePath = path.replace(/^\/uploads\//, '');
    // SECURITY (2026-12-09 audit): this public endpoint must not become a
    // side door around the signed-only media rules (storage-keys.ts
    // canServeMediaFile). Sensitive tenant categories (CVs, courier
    // settlement, backups) and the private/backup legacy namespaces are
    // signature-or-staff only there; serving them here to anyone who
    // holds/guesses the key would void that. Public categories and
    // legacy flat uploads keep their existing behaviour.
    const parsedKey = parseStorageKey(relativePath);
    if (
      parsedKey &&
      ((parsedKey.kind === 'new' &&
        parsedKey.scope === 'tenant' &&
        SENSITIVE_CATEGORIES.has(parsedKey.category)) ||
        (parsedKey.kind === 'legacy' &&
          (parsedKey.legacyKind === 'private' ||
            parsedKey.legacyKind === 'backup' ||
            // Legacy sensitive prefixes: t/<tenant>/courier-settlement/…
            // and the unprefixed courier-settlement/… / cvs/… trees.
            SENSITIVE_CATEGORIES.has(
              parsedKey.rest.split('/')[0] ?? '',
            ))))
    ) {
      throw new Error('Invalid path');
    }
    const sourcePath = resolve(join(this.uploadRoot, relativePath));

    if (!sourcePath.startsWith(resolve(this.uploadRoot))) {
      throw new Error('Invalid path');
    }

    if (!existsSync(sourcePath)) {
      throw new Error(`Image not found: ${path}`);
    }

    const allowedExtensions = [
      '.jpg',
      '.jpeg',
      '.png',
      '.webp',
      '.gif',
      '.avif',
      '.svg',
    ];
    const ext = extname(relativePath).toLowerCase();
    if (!allowedExtensions.includes(ext)) {
      throw new Error('Invalid file type');
    }

    const mimeMap: Record<string, string> = {
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.avif': 'image/avif',
      '.svg': 'image/svg+xml',
    };

    return { buffer: readFileSync(sourcePath), ext, mime: mimeMap[ext] };
  }
}
