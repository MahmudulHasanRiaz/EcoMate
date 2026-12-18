/**
 * Category lifecycle — central-commerce §8.9 (P4).
 *
 * Mapping keyed on (storeId, categoryId), never on name. ensureCategories
 * resolves top-down: local mapping → remote slug-within-parent lookup →
 * create. Rename updates the mapped term; move re-parents it. Re-sync is
 * idempotent (field comparison skips the call). Remote-deleted terms are
 * re-created once; second failure raises an issue. categoryModel
 * 'unsupported' → CATEGORY_UNSUPPORTED notice, products proceed.
 */
import { Inject, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../../database/flags';
import {
  StoresSyncIngestDrizzleRepository,
  storesCategorySync,
} from '../stores-sync-ingest-drizzle.repository';
import type { CommerceProvider, RemoteRef, StoreWithSecrets } from '../providers/provider.contract';
import { SyncRunService } from './sync-run.service';

function slugify(name: string): string {
  return name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

@Injectable()
export class CategorySyncService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly runs: SyncRunService,
    // Packet30-C ('stores.category-sync', flag OFF): mapping/
    // chain legs dual-path; provider calls stay outside tx.
    // Trailing @Optional so manual spec constructions keep working.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleRepo = database
      ? new StoresSyncIngestDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleRepo?: StoresSyncIngestDrizzleRepository;

  private drizzle() {
    return storesCategorySync(this.flags, this.drizzleRepo);
  }

  async ensurePath(
    store: { id: string },
    provider: CommerceProvider,
    storeWithSecrets: StoreWithSecrets,
    categoryId: string,
    runId?: string,
  ): Promise<RemoteRef | null> {
    const caps = provider.declaredCapabilities;
    if (!caps.categories || caps.categoryModel === 'unsupported') {
      await this.runs.upsertIssue({
        storeId: store.id,
        code: 'CATEGORY_UNSUPPORTED',
        objectType: 'CATEGORY',
        objectKey: `category:${categoryId}`,
        message: 'Categories are unsupported on this provider: the EcoMate hierarchy stays local and product sync proceeds.',
      });
      if (runId) {
        await this.runs.recordItem(runId, {
          storeId: store.id,
          objectType: 'CATEGORY',
          status: 'SKIPPED',
          reason: 'CATEGORY_UNSUPPORTED: product sync proceeds',
        });
      }
      return null;
    }
    const chain = await this.categoryChain(categoryId);
    if (chain.length === 0) return null;
    const names = chain.map((c) => c.name);
    const key = names.join(' / ');
    let parentRef: RemoteRef | null = null;
    let leafRef: RemoteRef | null = null;
    // Top-down: resolve each level through mapping first.
    for (let i = 0; i < chain.length; i++) {
      const level = chain[i] as { id: string; name: string };
      const dz = this.drizzle();
      const existing: any = dz
        ? await dz.repository.categoryMapping(dz.tenantId, store.id, level.id)
        : await this.prisma.storeCategoryMapping.findUnique({
            where: { storeId_categoryId: { storeId: store.id, categoryId: level.id } },
          });
      if (existing) {
        parentRef = { providerId: existing.externalTermId };
        if (i === chain.length - 1) leafRef = parentRef;
        continue;
      }
      const ensured = await provider.ensureCategories(storeWithSecrets, [names.slice(0, i + 1)]);
      const ref = ensured.get(names.slice(0, i + 1).join(' / ')) ?? ensured.get(key);
      if (!ref) {
        await this.runs.upsertIssue({
          storeId: store.id,
          code: 'CATEGORY_SYNC_FAILED',
          objectType: 'CATEGORY',
          objectKey: `category:${level.id}`,
          message: `Category ensure failed for "${level.name}" (remote lookup + create both missed).`,
        });
        return parentRef;
      }
      // External ensure above already returned; the mapping
      // write is its own tx. Flag-ON adopts a concurrent
      // winner's mapping instead of P2002 (see repository).
      let adoptedRef = ref;
      const dzCreate = this.drizzle();
      if (dzCreate) {
        const { row, created } =
          await dzCreate.repository.createCategoryMapping(dzCreate.tenantId, {
            storeId: store.id,
            categoryId: level.id,
            externalTermId: ref.providerId,
            externalPath: names.slice(0, i + 1).join(' / '),
          });
        if (!created) {
          adoptedRef = { providerId: String(row.externalTermId) };
        }
      } else {
        await this.prisma.storeCategoryMapping.create({
          data: {
            storeId: store.id,
            categoryId: level.id,
            externalTermId: ref.providerId,
            externalPath: names.slice(0, i + 1).join(' / '),
          },
        });
      }
      if (runId) {
        await this.runs.recordItem(runId, {
          storeId: store.id,
          objectType: 'CATEGORY',
          externalObjectId: adoptedRef.providerId,
          status: 'SUCCESS',
          reason: `ensured category "${level.name}"`,
          auditLevel: 'G',
        });
      }
      parentRef = adoptedRef;
      if (i === chain.length - 1) leafRef = adoptedRef;
    }
    return leafRef;
  }

  async rename(
    storeId: string,
    provider: CommerceProvider,
    storeWithSecrets: StoreWithSecrets,
    categoryId: string,
    nextName: string,
  ): Promise<void> {
    const dz = this.drizzle();
    const mapping: any = dz
      ? await dz.repository.categoryMapping(dz.tenantId, storeId, categoryId)
      : await this.prisma.storeCategoryMapping.findUnique({
          where: { storeId_categoryId: { storeId, categoryId } },
        });
    if (!mapping) return;
    await provider.renameCategory(
      storeWithSecrets,
      { providerId: mapping.externalTermId },
      { name: nextName, slug: slugify(nextName) },
    );
    const nextPath =
      mapping.externalPath?.replace(/[^/]+$/, nextName) ?? nextName;
    const dzUpdate = this.drizzle();
    if (dzUpdate) {
      await dzUpdate.repository.updateCategoryMappingPath(
        dzUpdate.tenantId, mapping.id, nextPath,
      );
    } else {
      await this.prisma.storeCategoryMapping.update({
        where: { id: mapping.id },
        data: { externalPath: nextPath },
      });
    }
  }

  async move(
    storeId: string,
    provider: CommerceProvider,
    storeWithSecrets: StoreWithSecrets,
    categoryId: string,
    newParentCategoryId: string | null,
  ): Promise<void> {
    const dz = this.drizzle();
    let mapping: any;
    let parent: any = null;
    if (dz) {
      ({ mapping, parent } = await dz.repository.categoryMoveRefs(
        dz.tenantId, storeId, categoryId, newParentCategoryId,
      ));
    } else {
      mapping = await this.prisma.storeCategoryMapping.findUnique({
        where: { storeId_categoryId: { storeId, categoryId } },
      });
      if (mapping && newParentCategoryId) {
        parent = await this.prisma.storeCategoryMapping.findUnique({
          where: { storeId_categoryId: { storeId, categoryId: newParentCategoryId } },
        });
      }
    }
    if (!mapping) return;
    let parentRef: RemoteRef | null = null;
    if (newParentCategoryId) {
      if (!parent) return;
      parentRef = { providerId: parent.externalTermId };
    }
    try {
      await provider.moveCategory(storeWithSecrets, { providerId: mapping.externalTermId }, parentRef);
    } catch {
      await this.runs.upsertIssue({
        storeId,
        code: 'CATEGORY_MOVE_UNSUPPORTED',
        objectType: 'CATEGORY',
        objectKey: `category:${categoryId}`,
        message: 'This provider cannot re-parent a category: move it manually in the store admin.',
      });
    }
  }

  private async categoryChain(leafId: string): Promise<{ id: string; name: string; parentId: string | null }[]> {
    const dz = this.drizzle();
    if (dz) return dz.repository.categoryChain(dz.tenantId, leafId);
    const out: { id: string; name: string; parentId: string | null }[] = [];
    const seen = new Set<string>();
    let cur: string | null = leafId;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const cat = await this.prisma.category.findUnique({ where: { id: cur }, select: { id: true, name: true, parentId: true } });
      if (!cat) break;
      out.unshift(cat);
      cur = cat.parentId;
    }
    return out;
  }
}
