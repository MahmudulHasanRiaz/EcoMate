/**
 * Legacy media re-key backfill.
 * Design source: docs/saas/storage-signed-urls-migration.md §3-§4.
 *
 * Goal: copy every legacy-keyed object (t/<tenantId>/…, flat, flat
 * derivatives/, courier-settlement/<sha>-…) to its categorized
 * tenants/<tenantId>/<category>/… key and rewrite Media.url to the
 * stable /api/files?key=… form, so STORAGE_LEGACY_PUBLIC_UPLOADS can be
 * turned OFF and /uploads serves nothing.
 *
 * Safety contract:
 *  - DRY-RUN is the default; --apply is required to copy or write.
 *  - Copy, never move: the legacy object is NOT deleted in this run
 *    (StorageService.copyObject). Deletion is a separate, later pass
 *    after flag-off proof + soak. Rollback = flag back ON.
 *  - Idempotent: a row whose url already resolves to a new key is
 *    skipped; re-running after a partial apply only does the rest.
 *    Rows are scanned with an id cursor, so --limit caps the number of
 *    re-key actions (not rows scanned) and a small-limit first pass
 *    never blocks later passes from reaching the remaining rows.
 *  - Per-row failure is recorded and the run continues; the summary
 *    must show failed=0 and exception=0 before the flag may go off.
 *  - Private/backup namespaces (private-local/, private-r2/, backups/)
 *    are never re-keyed.
 *  - A legacy key naming a DIFFERENT tenant than the Media row is an
 *    exception, never silently re-homed into the row's tenant.
 *  - Flat keys take the tenant from the Media row's tenantId; foreign
 *    URLs are exceptions, never guessed.
 *
 * Scope limit: only Media.url is rewritten. blurUrl /
 * derivativeManifest entries and denormalized copies of the old URL
 * (Product.images Json, variant/combo images, branding logoUrl fields,
 * CMS HTML) still point at the legacy form afterwards. They keep
 * working while the legacy flag is ON and via storageKeyFromUrl
 * parsing, but flag-off proof must include a sweep of those surfaces.
 *
 * RLS note: Media is tenant-scoped (FORCE RLS on the app role). Run
 * per tenant with app.tenant_id set, or with the owner DSN used by
 * the other prisma/scripts backfills. Verify scanned counts against a
 * per-tenant count before trusting a zero.
 *
 * Usage:
 *   cd apps/backend
 *   npx tsx prisma/scripts/rekey-legacy-media.ts [--apply] [--tenant=<uuid>] [--limit=500] [--out=<dir>]
 *   (--limit caps re-key actions per run; omit for no cap)
 */
import 'reflect-metadata';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/prisma/prisma.service';
import { StorageService } from '../../src/storage/storage.service';
import {
  buildFileUrl,
  categorizeStorageKey,
  isLegacyStorageKey,
  normalizeStorageFolder,
  parseStorageKey,
  STORAGE_CATEGORIES,
  storageKeyFromUrl,
  type StorageCategory,
} from '../../src/storage/storage-keys';

interface RowPlan {
  mediaId: string;
  tenantId: string;
  action: 'skip-new' | 'skip-private' | 'rekey' | 'exception';
  oldUrl: string;
  oldKey: string | null;
  newKey: string | null;
  newUrl: string | null;
  detail: string;
}

const PAGE_SIZE = 500;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function argValue(name: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const tenantId = argValue('tenant');
  if (tenantId && !UUID_RE.test(tenantId)) {
    throw new Error(`--tenant must be a uuid, got: ${tenantId}`);
  }
  const limitRaw = argValue('limit');
  const limit = limitRaw === undefined ? undefined : Number(limitRaw);
  if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
    throw new Error(`--limit must be a positive integer, got: ${limitRaw}`);
  }
  const outDir = argValue('out') ?? 'rekey-legacy-media-report';

  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  const plans: RowPlan[] = [];
  let scanned = 0;
  let rekeyActions = 0;
  let copied = 0;
  let failed = 0;
  try {
    const prisma = app.get(PrismaService);
    const storage = app.get(StorageService);

    let cursor: string | undefined;
    for (;;) {
      if (limit !== undefined && rekeyActions >= limit) break;
      const rows = await prisma.media.findMany({
        where: tenantId ? { tenantId } : undefined,
        orderBy: { id: 'asc' },
        take: PAGE_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: { id: true, tenantId: true, url: true, folder: true },
      });
      if (rows.length === 0) break;
      cursor = rows[rows.length - 1]!.id;

      for (const row of rows) {
        if (limit !== undefined && rekeyActions >= limit) break;
        scanned += 1;
        const found = storageKeyFromUrl(row.url);
        if (!found) {
          plans.push({
            mediaId: row.id,
            tenantId: row.tenantId,
            action: 'exception',
            oldUrl: row.url,
            oldKey: null,
            newKey: null,
            newUrl: null,
            detail:
              'url does not resolve to a storage key (foreign/data URL); human review',
          });
          continue;
        }
        const parsed = parseStorageKey(found.key);
        if (!parsed || !isLegacyStorageKey(found.key)) {
          plans.push({
            mediaId: row.id,
            tenantId: row.tenantId,
            action: 'skip-new',
            oldUrl: row.url,
            oldKey: found.key,
            newKey: found.key,
            newUrl: buildFileUrl(found.key),
            detail: 'already a new-scheme key',
          });
          continue;
        }
        if (
          parsed.kind === 'legacy' &&
          (parsed.legacyKind === 'private' || parsed.legacyKind === 'backup')
        ) {
          plans.push({
            mediaId: row.id,
            tenantId: row.tenantId,
            action: 'skip-private',
            oldUrl: row.url,
            oldKey: found.key,
            newKey: found.key,
            newUrl: null,
            detail: 'private/backup namespace; never re-keyed',
          });
          continue;
        }
        if (
          parsed.kind === 'legacy' &&
          parsed.tenantId &&
          parsed.tenantId !== row.tenantId
        ) {
          plans.push({
            mediaId: row.id,
            tenantId: row.tenantId,
            action: 'exception',
            oldUrl: row.url,
            oldKey: found.key,
            newKey: null,
            newUrl: null,
            detail: `legacy key names tenant ${parsed.tenantId} but Media row belongs to ${row.tenantId}; human review, never re-home across tenants`,
          });
          continue;
        }
        // Media.folder is authoritative for browsing but its head may be a
        // custom folder, not a storage category; only a known category may
        // be passed through, everything else lands in 'media'.
        const folderHead = normalizeStorageFolder(row.folder).split('/')[0] ?? '';
        const category: StorageCategory = (
          STORAGE_CATEGORIES as readonly string[]
        ).includes(folderHead)
          ? (folderHead as StorageCategory)
          : 'media';
        const newKey = categorizeStorageKey(found.key, {
          tenantId: row.tenantId,
          category,
        });
        if (newKey === found.key) {
          plans.push({
            mediaId: row.id,
            tenantId: row.tenantId,
            action: 'exception',
            oldUrl: row.url,
            oldKey: found.key,
            newKey,
            newUrl: null,
            detail:
              'categorizeStorageKey returned the legacy key unchanged (no tenant context?); human review',
          });
          continue;
        }
        rekeyActions += 1;
        const plan: RowPlan = {
          mediaId: row.id,
          tenantId: row.tenantId,
          action: 'rekey',
          oldUrl: row.url,
          oldKey: found.key,
          newKey,
          newUrl: buildFileUrl(newKey),
          detail: apply ? 'copy + rewrite' : 'would copy + rewrite',
        };
        plans.push(plan);
        if (!apply) continue;
        try {
          await storage.copyObject(found.key, newKey);
          await prisma.media.update({
            where: { id: row.id },
            data: { url: plan.newUrl! },
          });
          copied += 1;
        } catch (error) {
          failed += 1;
          plan.action = 'exception';
          plan.detail = `apply failed: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      if (rows.length < PAGE_SIZE) break;
    }
  } finally {
    await app.close();
  }

  const counts: Record<string, number> = {};
  for (const p of plans) counts[p.action] = (counts[p.action] ?? 0) + 1;
  await fs.mkdir(outDir, { recursive: true });
  const reportPath = path.join(
    outDir,
    `rekey.${tenantId ?? 'all-tenants'}.${apply ? 'apply' : 'dry-run'}.json`,
  );
  await fs.writeFile(
    reportPath,
    JSON.stringify(
      {
        mode: apply ? 'apply' : 'dry-run',
        tenantId: tenantId ?? null,
        limit: limit ?? null,
        scanned,
        counts,
        copied,
        failed,
        plans,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  console.log(
    `[rekey-legacy-media] mode=${apply ? 'APPLY' : 'DRY-RUN'} scanned=${scanned} counts=${JSON.stringify(counts)} copied=${copied} failed=${failed}`,
  );
  console.log(`  report: ${reportPath}`);
  if (failed > 0) process.exit(2);
}

main().catch((err) => {
  console.error('[rekey-legacy-media] failed:', err);
  process.exit(1);
});
