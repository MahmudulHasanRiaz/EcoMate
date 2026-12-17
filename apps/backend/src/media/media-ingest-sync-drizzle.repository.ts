import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';

/**
 * Packet29-E — media ingest/sync exactly-once owning closure
 * (proposed key 'media.ingest-sync', flag OFF; registry + env
 * companions coordinator-owned, NOT edited here).
 *
 * Converted legs (9 Prisma sites; external download/storage/queue
 * stay OUTSIDE any tx, exactly as today — precompute/outbox
 * pattern): ingestFromUrl known-by-sourceUrl read, existing-by-
 * hash + clone create, final create; ingestFromMulter existing-
 * by-hash read + final create; resolveOneUrl known lookup;
 * syncAttachments deleteMany + upsert loop (combos/products/
 * categories/settings media sync rides this).
 *
 * Exactly-once hardening (pinned divergences, flag-ON only):
 * Media has NO unique on (tenant,hash) or (tenant,sourceUrl), so
 * Prisma check-then-create races into duplicate rows. Here the
 * hash/sourceUrl legs serialise on pg_advisory_xact_lock keyed
 * by tenant+key (lock order: sourceUrl before hash, always) and
 * RE-CHECK inside the lock before insert: concurrent same-hash /
 * same-sourceUrl ingests return the one row instead of creating
 * a second (a storage object uploaded by the loser may orphan —
 * same orphan class as today's race, never a duplicate row).
 * syncAttachments becomes ONE tx (Prisma: delete + N upserts as
 * separate autocommits — a crash mid-loop left a torn set),
 * serialised per (tenant,entityType,entityId) by advisory lock,
 * tenant_id = $1 explicit on delete/insert (Prisma relied on RLS
 * alone; the MediaAttachment unique is GLOBAL, so a cross-tenant
 * attachment collision surfaces P2002 and a missing/other-tenant
 * media id surfaces P2003, never silently attaches).
 * Context-less callers stay Prisma (selector in service).
 *
 * SQL-first: parameterized pure SQL on tx.query, tenant_id = $1
 * on every statement + withTenant RLS GUC. No Decimal column on
 * Media/MediaAttachment (size/width/height INTEGER) — no money.
 * TIMESTAMP(3) AT TIME ZONE 'UTC'; JSONB binds ::jsonb (null =
 * SQL NULL = Prisma DbNull clone leg). Ids app-generated.
 */

const READ_OPTIONS = { accessMode: 'read-only', operationClass: 'read' } as const;
const WRITE_OPTIONS = { accessMode: 'read-write', operationClass: 'write' } as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
type Row = Record<string, unknown>;

export interface MediaSummary {
  id: string; url: string; filename: string; size: number; mimeType: string;
}
const SUMMARY_COLS = `id, url, filename, size, "mimeType"`;
function summary(row: Row): MediaSummary {
  return {
    id: row.id as string, url: row.url as string,
    filename: row.filename as string, size: row.size as number,
    mimeType: row.mimeType as string,
  };
}
function coded(code: string, message: string): Error {
  const e = new Error(message) as Error & { code: string }; e.code = code; return e;
}

export interface CreateIngestedInput {
  filename: string; url: string; mimeType: string; size: number;
  hash: string; alt?: string | null; sourceUrl?: string | null;
  uploadedBy?: string | null; folder: string;
}

export class MediaIngestSyncDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** ingestFromUrl pre-download dedupe read (1 site). */
  async findBySourceUrl(tenantId: string, sourceUrl: string): Promise<MediaSummary | null> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${SUMMARY_COLS} FROM "Media" WHERE tenant_id = $1 AND "sourceUrl" = $2 ORDER BY "createdAt" DESC, id DESC LIMIT 1`,
        [tenantId, sourceUrl],
      );
      return rows.length ? summary(rows[0]) : null;
    }, READ_OPTIONS);
  }

  /** ingestFromMulter pre-upload dedupe read (1 site). */
  async findByHash(tenantId: string, hash: string): Promise<MediaSummary | null> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${SUMMARY_COLS} FROM "Media" WHERE tenant_id = $1 AND hash = $2 ORDER BY "createdAt" DESC, id DESC LIMIT 1`,
        [tenantId, hash],
      );
      return rows.length ? summary(rows[0]) : null;
    }, READ_OPTIONS);
  }

  /** resolveOneUrl known lookup (1 site): url/sourceUrl/filename OR. */
  async resolveKnown(
    tenantId: string, trimmed: string, fname: string,
  ): Promise<{ id: string; url: string } | null> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = fname
        ? await tx.query(
            `SELECT id, url FROM "Media" WHERE tenant_id = $1 AND (url = $2 OR "sourceUrl" = $2 OR filename = $3) ORDER BY "createdAt" DESC, id DESC LIMIT 1`,
            [tenantId, trimmed, fname],
          )
        : await tx.query(
            `SELECT id, url FROM "Media" WHERE tenant_id = $1 AND (url = $2 OR "sourceUrl" = $2) ORDER BY "createdAt" DESC, id DESC LIMIT 1`,
            [tenantId, trimmed],
          );
      return rows.length
        ? { id: rows[0].id as string, url: rows[0].url as string }
        : null;
    }, READ_OPTIONS);
  }

  /**
   * ingestFromUrl post-download leg (2 sites: existing-by-hash
   * read + clone create) as ONE locked tx. Returns the row to
   * reuse (known-by-sourceUrl recheck, same-sourceUrl hash hit,
   * or fresh clone inheriting processing state/manifest), or
   * null when the caller must upload + createIngested.
   */
  async reuseOrCloneByHash(
    tenantId: string, hash: string, rawUrl: string,
  ): Promise<MediaSummary | null> {
    return this.database.withTenant(tenantId, async (tx) => {
      await tx.query(
        `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
        [`media-src:${tenantId}`, rawUrl],
      );
      await tx.query(
        `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
        [`media-hash:${tenantId}`, hash],
      );
      const known = await tx.query(
        `SELECT ${SUMMARY_COLS} FROM "Media" WHERE tenant_id = $1 AND "sourceUrl" = $2 ORDER BY "createdAt" DESC, id DESC LIMIT 1`,
        [tenantId, rawUrl],
      );
      if (known.length) return summary(known[0]);
      const existing = await tx.query(
        `SELECT id, filename, url, "mimeType", size, "sourceUrl", folder, width, height,
                "processingStatus"::text AS "processingStatus", "derivativeManifest", "blurUrl"
         FROM "Media" WHERE tenant_id = $1 AND hash = $2
         ORDER BY "createdAt" DESC, id DESC LIMIT 1 FOR UPDATE`,
        [tenantId, hash],
      );
      if (!existing.length) return null;
      const e = existing[0];
      if (e.sourceUrl === rawUrl) return summary(e);
      const rows = await tx.query(
        `INSERT INTO "Media" (tenant_id, id, filename, url, "mimeType", size, hash,
           "sourceUrl", folder, width, height, "processingStatus", "derivativeManifest",
           "blurUrl", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
           $12::"MediaProcessingStatus", $13::jsonb, $14, ${NOW_UTC}, ${NOW_UTC})
         RETURNING ${SUMMARY_COLS}`,
        [
          tenantId, randomUUID(), e.filename, e.url, e.mimeType, e.size, hash,
          rawUrl, (e.folder as string) ?? '', e.width, e.height,
          e.processingStatus,
          e.derivativeManifest == null ? null : JSON.stringify(e.derivativeManifest),
          e.blurUrl,
        ],
      );
      return summary(rows[0]);
    }, WRITE_OPTIONS);
  }

  /**
   * Final create leg for ingestFromUrl + ingestFromMulter
   * (2 sites), locked + rechecked: a concurrent winner's row is
   * returned with created=false (caller skips queue scheduling).
   */
  async createIngested(
    tenantId: string, input: CreateIngestedInput,
  ): Promise<{ media: MediaSummary; created: boolean }> {
    return this.database.withTenant(tenantId, async (tx) => {
      if (input.sourceUrl) {
        await tx.query(
          `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
          [`media-src:${tenantId}`, input.sourceUrl],
        );
        const known = await tx.query(
          `SELECT ${SUMMARY_COLS} FROM "Media" WHERE tenant_id = $1 AND "sourceUrl" = $2 ORDER BY "createdAt" DESC, id DESC LIMIT 1`,
          [tenantId, input.sourceUrl],
        );
        if (known.length) return { media: summary(known[0]), created: false };
      }
      await tx.query(
        `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
        [`media-hash:${tenantId}`, input.hash],
      );
      const existing = await tx.query(
        `SELECT ${SUMMARY_COLS} FROM "Media" WHERE tenant_id = $1 AND hash = $2 ORDER BY "createdAt" DESC, id DESC LIMIT 1`,
        [tenantId, input.hash],
      );
      if (existing.length && !input.sourceUrl) {
        return { media: summary(existing[0]), created: false };
      }
      // URL ingest with a hash hit but new sourceUrl would have
      // cloned in reuseOrCloneByHash; reaching here means the hit
      // appeared after that leg — clone semantics = new row with
      // this sourceUrl, still exactly one per sourceUrl (lock).
      const rows = await tx.query(
        `INSERT INTO "Media" (tenant_id, id, filename, url, "mimeType", size, hash,
           alt, "sourceUrl", "uploadedBy", folder, "processingStatus", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'UPLOADED', ${NOW_UTC}, ${NOW_UTC})
         RETURNING ${SUMMARY_COLS}`,
        [
          tenantId, randomUUID(), input.filename, input.url, input.mimeType,
          input.size, input.hash, input.alt ?? null, input.sourceUrl ?? null,
          input.uploadedBy ?? null, input.folder,
        ],
      );
      return { media: summary(rows[0]), created: true };
    }, WRITE_OPTIONS);
  }

  /**
   * syncAttachments (2 sites: deleteMany + upsert loop) as ONE
   * locked tx: the attachment set is replaced atomically.
   */
  async syncAttachments(
    tenantId: string, entityType: string, entityId: string, mediaIds: string[],
  ): Promise<void> {
    const unique = Array.from(new Set(mediaIds.filter(Boolean)));
    await this.database.withTenant(tenantId, async (tx) => {
      await tx.query(
        `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
        [`media-sync:${tenantId}`, `${entityType}:${entityId}`],
      );
      if (unique.length) {
        const found = await tx.query(
          `SELECT count(*)::text AS n FROM "Media" WHERE tenant_id = $1 AND id = ANY($2::text[])`,
          [tenantId, unique],
        );
        if (Number(found[0].n) !== unique.length) {
          throw coded('P2003', 'Foreign key constraint failed (MediaAttachment.mediaId)');
        }
      }
      await tx.query(
        `DELETE FROM "MediaAttachment"
         WHERE tenant_id = $1 AND "entityType" = $2 AND "entityId" = $3
           AND NOT ("mediaId" = ANY($4::text[]))`,
        [tenantId, entityType, entityId, unique.length ? unique : ['__none__']],
      );
      for (const mediaId of unique) {
        await tx.query(
          `INSERT INTO "MediaAttachment" (tenant_id, id, "mediaId", "entityType", "entityId", "createdAt")
           VALUES ($1, $2, $3, $4, $5, ${NOW_UTC})
           ON CONFLICT ("mediaId", "entityType", "entityId") DO NOTHING`,
          [tenantId, randomUUID(), mediaId, entityType, entityId],
        );
      }
      const after = await tx.query(
        `SELECT count(*)::text AS n FROM "MediaAttachment"
         WHERE tenant_id = $1 AND "entityType" = $2 AND "entityId" = $3`,
        [tenantId, entityType, entityId],
      );
      if (Number(after[0].n) !== unique.length) {
        throw coded('P2002', 'Unique constraint failed (MediaAttachment)');
      }
    }, WRITE_OPTIONS);
  }
}
