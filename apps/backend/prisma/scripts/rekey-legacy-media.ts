/**
 * Legacy media re-key backfill (per tenant).
 * Design source: docs/saas/storage-signed-urls-migration.md §3-§4.
 * Decision logic: src/storage/rekey-plan.ts (pure, unit-tested).
 *
 * Goal: copy every legacy-keyed object (t/<tenantId>/…, flat, flat
 * derivatives/, courier-settlement/<sha>-…) to its categorized
 * tenants/<tenantId>/<category>/… key and rewrite Media.url,
 * Media.blurUrl (when stored) and every derivativeManifest entry to
 * the stable /api/files?key=… form, so STORAGE_LEGACY_PUBLIC_UPLOADS
 * can be turned OFF and /uploads serves nothing.
 *
 * Safety contract:
 *  - DRY-RUN is the default; --apply is required to copy or write.
 *  - --tenant=<uuid> is REQUIRED and the whole run executes inside
 *    runWithTenant(). PrismaService resolves the tenant from ALS
 *    context or DEFAULT_TENANT_ID (compose default is the empty
 *    fallback UUID) and RLS scopes every query to it — without the
 *    context this script silently scans ZERO rows and fakes a clean
 *    inventory. There is deliberately no all-tenants mode: loop the
 *    tenant list in the runbook, one invocation per tenant.
 *  - The run refuses to trust its own scan: scanned rows are checked
 *    against prisma.media.count() inside the same tenant context, and
 *    a mismatch (or total=0 without --allow-empty) exits non-zero.
 *  - Copy, never move: legacy objects are NOT deleted (deletion is a
 *    separate, later, proof-gated pass). Rollback = legacy flag back
 *    ON, or --rollback=<apply-report.json> --apply to restore the
 *    exact old url/blurUrl/manifest values from the report.
 *  - Idempotent + resumable: already-new rows skip; a destination
 *    object that already exists with the source's exact size is
 *    treated as an already-completed copy (crash between copy and DB
 *    update); --after=<mediaId> resumes the id cursor; --limit caps
 *    re-key ACTIONS per run, never rows scanned.
 *  - Never overwrite: a destination that exists with a DIFFERENT size,
 *    or two different legacy objects planning onto one new key
 *    (findDestinationCollisions), is an exception — the row is left
 *    untouched for human review.
 *  - Verified copies: source must exist (statObject) before copying,
 *    destination size must equal source size after copying, and only
 *    then is the row updated — guarded by the old url
 *    (updateMany where id+tenantId+url) so a concurrent re-upload is
 *    never clobbered.
 *  - Legacy R2 public-base URLs resolve through the live storage
 *    config (storage_r2_public_url / endpoint / bucket); without that
 *    context they would be permanent exceptions.
 *  - Private/backup namespaces are never re-keyed; cross-tenant keys
 *    (legacy or new) are exceptions, never re-homed.
 *  - Exit codes: 0 clean; 2 = exceptions and/or failures present
 *    (dry-run included — the flag-off proof gate is a dry-run that
 *    exits 0 with rekey=0); 1 = the run itself broke.
 *
 * Scope limit: denormalized copies of old URLs outside Media
 * (Product.images Json, variant/combo images, branding logoUrl
 * fields, CMS HTML) are NOT rewritten here. They keep working while
 * the legacy flag is ON and via storageKeyFromUrl parsing, but
 * flag-off proof must include the sweep in the runbook.
 *
 * Usage (inside the tenant-api container / backend checkout):
 *   node node_modules/tsx/dist/cli.mjs prisma/scripts/rekey-legacy-media.ts --tenant=<uuid>
 *   node node_modules/tsx/dist/cli.mjs prisma/scripts/rekey-legacy-media.ts --tenant=<uuid> --apply --limit=50
 *   node node_modules/tsx/dist/cli.mjs prisma/scripts/rekey-legacy-media.ts --tenant=<uuid> --apply
 *   node node_modules/tsx/dist/cli.mjs prisma/scripts/rekey-legacy-media.ts --tenant=<uuid> --rollback=<report.json> --apply
 * (tsx CLI direct, not npx: no network fetch in the container. The
 * runner image ships prisma/ + dist/ but NOT src/ — see loadBackend.)
 * Options: --limit=<n> --after=<mediaId> --out=<dir> --allow-empty
 */
import 'reflect-metadata';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { NestFactory } from '@nestjs/core';
import type { PrismaService } from '../../src/prisma/prisma.service';
import type { RekeyRowPlan } from '../../src/storage/rekey-plan';

/**
 * Backend module loader. A repo checkout has src/*.ts (tsx transpiles
 * on demand); the tenant-api runner image ships prisma/ + dist/ and
 * deliberately NOT src/ (only src/orders/order-transitions.ts), so a
 * static `../../src/app.module` import dies with MODULE_NOT_FOUND in
 * the Portainer console — exactly where this script must run. Pick
 * ONE root for every module (class identity: the PrismaService /
 * StorageService tokens must be the same classes AppModule
 * registered) based on whether src/app.module.ts exists; otherwise
 * load the compiled dist/src/*.js the image actually runs.
 */
async function loadBackend() {
  const root = existsSync(
    path.join(__dirname, '../../src/app.module.ts'),
  )
    ? '../../src'
    : '../../dist/src';
  const { AppModule } = (await import(
    `${root}/app.module`
  )) as typeof import('../../src/app.module');
  const { PrismaService } = (await import(
    `${root}/prisma/prisma.service`
  )) as typeof import('../../src/prisma/prisma.service');
  const { StorageService } = (await import(
    `${root}/storage/storage.service`
  )) as typeof import('../../src/storage/storage.service');
  const { findDestinationCollisions, planRekeyRow } = (await import(
    `${root}/storage/rekey-plan`
  )) as typeof import('../../src/storage/rekey-plan');
  const { runWithTenant } = (await import(
    `${root}/tenancy/tenant-context`
  )) as typeof import('../../src/tenancy/tenant-context');
  return {
    AppModule,
    PrismaService,
    StorageService,
    findDestinationCollisions,
    planRekeyRow,
    runWithTenant,
  };
}

const PAGE_SIZE = 500;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function argValue(name: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
}

interface RunReport {
  mode: 'dry-run' | 'apply' | 'rollback-dry-run' | 'rollback-apply';
  tenantId: string;
  provider: string | null;
  limit: number | null;
  after: string | null;
  totalRows: number;
  scanned: number;
  counts: Record<string, number>;
  copied: number;
  alreadyCopied: number;
  verified: number;
  updated: number;
  failed: number;
  exceptions: number;
  plans: RekeyRowPlan[];
}

async function rollback(
  prisma: PrismaService,
  tenantId: string,
  reportPath: string,
  apply: boolean,
): Promise<number> {
  const prior = JSON.parse(await fs.readFile(reportPath, 'utf8')) as RunReport;
  if (prior.tenantId !== tenantId) {
    throw new Error(
      `rollback report is for tenant ${prior.tenantId}, not ${tenantId}`,
    );
  }
  let restored = 0;
  let failed = 0;
  for (const plan of prior.plans) {
    if (plan.action !== 'rekey') continue;
    if (!apply) {
      restored += 1;
      continue;
    }
    // Guard on the NEW url: only restore rows still pointing where
    // the apply run left them. Legacy objects were never deleted,
    // so the old values serve again immediately (flag ON).
    const result = await prisma.media.updateMany({
      where: { id: plan.mediaId, tenantId, url: plan.newUrl },
      data: {
        url: plan.oldUrl,
        blurUrl: plan.oldBlurUrl,
        derivativeManifest: plan.oldManifest ?? undefined,
      },
    });
    if (result.count === 1) restored += 1;
    else failed += 1;
  }
  console.log(
    `[rekey-legacy-media] mode=${apply ? 'ROLLBACK-APPLY' : 'ROLLBACK-DRY-RUN'} tenant=${tenantId} restored=${restored} failed=${failed}`,
  );
  return failed > 0 ? 2 : 0;
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const tenantId = argValue('tenant');
  if (!tenantId || !UUID_RE.test(tenantId)) {
    throw new Error(
      '--tenant=<uuid> is required (no all-tenants mode: RLS scopes the scan to one tenant; loop tenants in the runbook)',
    );
  }
  const limitRaw = argValue('limit');
  const limit = limitRaw === undefined ? undefined : Number(limitRaw);
  if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
    throw new Error(`--limit must be a positive integer, got: ${limitRaw}`);
  }
  const after = argValue('after');
  const outDir = argValue('out') ?? 'rekey-legacy-media-report';
  const rollbackPath = argValue('rollback');

  const {
    AppModule,
    PrismaService,
    StorageService,
    findDestinationCollisions,
    planRekeyRow,
    runWithTenant,
  } = await loadBackend();
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  try {
    const prisma = app.get(PrismaService);
    const storage = app.get(StorageService);

    // Everything DB-touching runs inside the tenant ALS context so
    // PrismaService + RLS scope to THIS tenant, not DEFAULT_TENANT_ID.
    const exitCode = await runWithTenant(
      { tenantId, slug: 'rekey-legacy-media' },
      async () => {
        if (rollbackPath) {
          return rollback(prisma, tenantId, rollbackPath, apply);
        }

        const config = await storage.getConfig();
        const urlContext = {
          r2PublicUrl: config.r2PublicUrl,
          r2Endpoint: config.r2Endpoint,
          r2Bucket: config.r2Bucket,
        };

        const totalRows = await prisma.media.count();
        if (totalRows === 0 && !process.argv.includes('--allow-empty')) {
          throw new Error(
            `tenant ${tenantId} has 0 Media rows in scope — refusing to report a clean inventory (wrong tenant? RLS scope? pass --allow-empty only if truly empty)`,
          );
        }

        const plans: RekeyRowPlan[] = [];
        let scanned = 0;
        let rekeyActions = 0;
        let cursor: string | undefined = after;
        for (;;) {
          if (limit !== undefined && rekeyActions >= limit) break;
          const rows = await prisma.media.findMany({
            where: { tenantId },
            orderBy: { id: 'asc' },
            take: PAGE_SIZE,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            select: {
              id: true,
              tenantId: true,
              url: true,
              blurUrl: true,
              derivativeManifest: true,
              folder: true,
            },
          });
          if (rows.length === 0) break;
          cursor = rows[rows.length - 1]!.id;
          for (const row of rows) {
            if (limit !== undefined && rekeyActions >= limit) break;
            scanned += 1;
            const plan = planRekeyRow(row, urlContext);
            if (plan.action === 'rekey') rekeyActions += 1;
            plans.push(plan);
          }
          if (rows.length < PAGE_SIZE) break;
        }

        // Destination collisions are exceptions before anything copies.
        const collisions = findDestinationCollisions(plans);
        for (const plan of plans) {
          const hit = plan.fields.find(
            (f) => f.action === 'rekey' && f.newKey && collisions.has(f.newKey),
          );
          if (hit) {
            plan.action = 'exception';
            hit.detail = `destination collision: ${hit.newKey} is also the target of ${collisions.get(hit.newKey!)!.firstOldKey}; human review, never overwrite`;
          }
        }

        let copied = 0;
        let alreadyCopied = 0;
        let verified = 0;
        let updated = 0;
        let failed = 0;

        if (apply) {
          for (const plan of plans) {
            if (plan.action !== 'rekey') continue;
            try {
              for (const field of plan.fields) {
                if (field.action !== 'rekey') continue;
                const source = await storage.statObject(field.oldKey!);
                if (!source) {
                  throw new Error(
                    `source object missing: ${field.oldKey} (row left untouched)`,
                  );
                }
                const dest = await storage.statObject(field.newKey!);
                if (dest && dest.size === source.size) {
                  alreadyCopied += 1; // resume: copy landed, DB had not
                } else if (dest) {
                  throw new Error(
                    `destination exists with different size (${dest.size} != ${source.size}): ${field.newKey}; never overwrite`,
                  );
                } else {
                  await storage.copyObject(field.oldKey!, field.newKey!);
                  copied += 1;
                }
                const afterCopy = await storage.statObject(field.newKey!);
                if (!afterCopy || afterCopy.size !== source.size) {
                  throw new Error(
                    `copy verification failed for ${field.newKey}: size ${afterCopy?.size ?? 'missing'} != source ${source.size}`,
                  );
                }
                verified += 1;
              }
              const result = await prisma.media.updateMany({
                where: { id: plan.mediaId, tenantId, url: plan.oldUrl },
                data: {
                  url: plan.newUrl,
                  blurUrl: plan.newBlurUrl,
                  ...(plan.newManifest
                    ? { derivativeManifest: plan.newManifest }
                    : {}),
                },
              });
              if (result.count !== 1) {
                throw new Error(
                  'row url changed concurrently; copy is orphaned (harmless), row left as-is — re-run to re-plan',
                );
              }
              updated += 1;
            } catch (error) {
              failed += 1;
              plan.action = 'exception';
              plan.fields.push({
                field: '(apply)',
                action: 'exception',
                oldValue: plan.oldUrl,
                oldKey: null,
                newKey: null,
                newValue: null,
                detail: `apply failed: ${error instanceof Error ? error.message : String(error)}`,
              });
            }
          }
        }

        const counts: Record<string, number> = {};
        for (const p of plans) counts[p.action] = (counts[p.action] ?? 0) + 1;
        const exceptions = counts['exception'] ?? 0;

        // A full scan (no limit/after) must account for every row.
        const fullScan = limit === undefined && !after;
        if (fullScan && scanned !== totalRows) {
          throw new Error(
            `scan mismatch: scanned=${scanned} but count=${totalRows} in tenant scope — inventory is not trustworthy`,
          );
        }

        const report: RunReport = {
          mode: apply ? 'apply' : 'dry-run',
          tenantId,
          provider: config.provider,
          limit: limit ?? null,
          after: after ?? null,
          totalRows,
          scanned,
          counts,
          copied,
          alreadyCopied,
          verified,
          updated,
          failed,
          exceptions,
          plans,
        };
        await fs.mkdir(outDir, { recursive: true });
        const reportPath = path.join(
          outDir,
          `rekey.${tenantId}.${apply ? 'apply' : 'dry-run'}.json`,
        );
        await fs.writeFile(
          reportPath,
          JSON.stringify(report, null, 2) + '\n',
          'utf8',
        );
        console.log(
          `[rekey-legacy-media] mode=${apply ? 'APPLY' : 'DRY-RUN'} tenant=${tenantId} provider=${config.provider} total=${totalRows} scanned=${scanned} counts=${JSON.stringify(counts)} copied=${copied} alreadyCopied=${alreadyCopied} verified=${verified} updated=${updated} failed=${failed}`,
        );
        console.log(`  report: ${reportPath}`);
        return failed > 0 || exceptions > 0 ? 2 : 0;
      },
    );
    if (exitCode !== 0) process.exit(exitCode);
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  console.error('[rekey-legacy-media] failed:', err);
  process.exit(1);
});
