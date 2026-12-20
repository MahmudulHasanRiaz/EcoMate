/**
 * Distribution service — central-commerce §8.2 + §8.2.1 + §10 (P3).
 *
 * Owns ProductStoreAssignment overrides, StoreAvailabilityRule category
 * rules, and the resolved per-store availability view. Additive only:
 * mutations touch ONLY the P3 tables — Product rows are never written, so
 * the storefront read path (isActive + status != draft) is untouched.
 *
 * BR-20: NATIVE store ids are rejected 400 on every write and excluded
 * from bulk actions (with excludedNativeCount in the response).
 */
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../../database/flags';
import {
  StoresDrizzleRepository,
  storesDrizzleRead,
} from '../stores-drizzle.repository';
import {
  StoresWritesDrizzleRepository,
  storesDrizzleWrite,
} from '../stores-writes-drizzle.repository';
import { StoreAvailabilityService } from './store-availability.service';
import {
  StoresBridgeDistributionDrizzleRepository,
  storesDistributionBulk,
} from '../stores-bridge-distribution-drizzle.repository';
import { getTenantContext } from '../../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../../database/shadow';

export const BULK_BG_THRESHOLD = 50;
export const DISABLE_ALL_CONFIRM = 'DISABLE';
/**
 * D-4 candidate window: rule matching scans at most this many globally
 * active products per sweep (ordered oldest-first). The sweep itself is
 * capped at 500 products, so a 1000-row window covers the common case;
 * full-scale pagination past the window is G-8 follow-up work.
 */
export const RULE_MATCH_CANDIDATE_TAKE = 1000;

export interface StoreAvailabilityRow {
  storeId: string;
  kind: string;
  name: string;
  overrideAvailable: boolean | null;
  ruleAvailable: boolean | null;
  effective: boolean;
}

export interface ProductAvailabilityView {
  productId: string;
  globalActive: boolean;
  stores: StoreAvailabilityRow[];
}

export interface BulkAvailabilityResult {
  enqueued: boolean;
  jobId?: string;
  updated: number;
  total: number;
  excludedNativeCount: number;
}

export interface BulkJobStatus {
  jobId: string;
  productId: string;
  action: 'all_on' | 'all_off';
  status: 'RUNNING' | 'DONE' | 'FAILED';
  total: number;
  done: number;
  failed: number;
  error?: string;
}

interface RuleRecord {
  categoryId: string;
  available: boolean;
  inheritFromParent: boolean;
}

@Injectable()
export class DistributionService {
  private readonly logger = new Logger(DistributionService.name);
  private readonly bulkJobs = new Map<string, BulkJobStatus>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly availability: StoreAvailabilityService,
    // Drizzle read path (packet13f, 'stores.reads'): getAvailability
    // + listRules only; every write/bulk/sweep stays Prisma.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new StoresDrizzleRepository(database)
      : undefined;
    this.drizzleWrites = database
      ? new StoresWritesDrizzleRepository(database)
      : undefined;
    this.drizzleBulk = database
      ? new StoresBridgeDistributionDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleBulk?: StoresBridgeDistributionDrizzleRepository;

  /** Packet31-E ('stores.distribution-bulk', flag OFF): bulk
   * pre-reads only; per-row writes stay under 'stores.writes'. */
  private drizzleBulkRead() {
    return storesDistributionBulk(this.flags, this.drizzleBulk);
  }

  private readonly drizzleReads?: StoresDrizzleRepository;
  private readonly drizzleWrites?: StoresWritesDrizzleRepository;

  private drizzleRead() {
    return storesDrizzleRead(this.flags, this.drizzleReads);
  }

  /** Packet19a ('stores.writes', flag OFF): availability
   * override/rule flag writes only — never stock/money. */
  private drizzleWrite() {
    return storesDrizzleWrite(this.flags, this.drizzleWrites);
  }

  // ── Resolved view ────────────────────────────────────────────────

  async getAvailability(productId: string): Promise<ProductAvailabilityView> {
    const drizzle = this.drizzleRead();
    // Packet54-G shadow (OFF): assembled availability inputs
    // dual-read compare, secret-free projections only (store
    // id/kind/name); connect/credentials/sync/stock never shadowed.
    const prismaInputs = async () => {
      const rawProduct: any = await this.requireProduct(productId);
      const rawStores = await this.prisma.store.findMany({
        orderBy: { createdAt: 'asc' },
      });
      const rawAssignments =
        await this.prisma.productStoreAssignment.findMany({
          where: { productId },
        });
      const rawRules = await this.prisma.storeAvailabilityRule.findMany({
        where: { storeId: { in: rawStores.map((s) => s.id) } },
      });
      const categories = await this.prisma.category.findMany({
        select: { id: true, parentId: true },
      });
      return {
        product: {
          id: rawProduct.id,
          status: rawProduct.status,
          isActive: rawProduct.isActive,
          categoryId: rawProduct.categoryId ?? null,
          productCategories: (rawProduct.productCategories ?? []).map(
            (pc: any) => ({ categoryId: pc.categoryId }),
          ),
        },
        stores: rawStores.map((s: any) => ({
          id: s.id,
          kind: s.kind,
          name: s.name,
        })),
        assignments: rawAssignments.map((a: any) => ({
          storeId: a.storeId,
          available: a.available,
        })),
        rules: rawRules.map((r: any) => ({
          tenantId: r.tenantId,
          id: r.id,
          storeId: r.storeId,
          categoryId: r.categoryId,
          available: r.available,
          inheritFromParent: r.inheritFromParent,
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
        })),
        categories: categories.map((c: any) => ({
          id: c.id,
          parentId: c.parentId ?? null,
        })),
      };
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const inputs = drizzle
      ? await drizzle.repository.availabilityInputs(
          drizzle.tenantId,
          productId,
        )
      : ((await shadowReadOrNull(
          this.shadow,
          'stores.reads',
          tenantId,
          prismaInputs,
          repo && tenantId
            ? () => repo.availabilityInputs(tenantId, productId)
            : null,
        )) ?? (await prismaInputs()));
    if (!inputs.product) throw new NotFoundException('Product not found');
    const product: any = inputs.product;
    const stores: any[] = inputs.stores;
    const assignments: any[] = inputs.assignments;
    const rules: any[] = inputs.rules;
    const parentOf = new Map<string, string | null>(
      inputs.categories.map((c: any): [string, string | null] => [
        c.id as string,
        (c.parentId ?? null) as string | null,
      ]),
    );
    const globalActive = product.status === 'active' && product.isActive === true;
    const overrideByStore = new Map(assignments.map((a) => [a.storeId, a.available]));
    const rulesByStore = new Map<string, RuleRecord[]>();
    for (const r of rules) {
      const list = rulesByStore.get(r.storeId) ?? [];
      list.push({
        categoryId: r.categoryId,
        available: r.available,
        inheritFromParent: r.inheritFromParent,
      });
      rulesByStore.set(r.storeId, list);
    }
    const directCategories = this.directCategories(product);

    const view: StoreAvailabilityRow[] = stores.map((store) => {
      const overrideAvailable = overrideByStore.get(store.id) ?? null;
      const ruleAvailable = this.resolveRuleForCategories(
        directCategories,
        rulesByStore.get(store.id) ?? [],
        parentOf,
      );
      return {
        storeId: store.id,
        kind: store.kind,
        name: store.name,
        overrideAvailable,
        ruleAvailable,
        effective: this.availability.resolve({
          globalActive,
          storeKind: store.kind,
          overrideAvailable,
          ruleAvailable,
        }),
      };
    });
    return { productId, globalActive, stores: view };
  }

  // ── Overrides ────────────────────────────────────────────────────

  /**
   * D-2 auto-assign on push: create the assignment row (MANUAL, available)
   * ONLY when none exists. An existing row — even available=false — is
   * left untouched: a push never flips an operator's explicit OFF (the
   * push still proceeds; syncPublication drafts the remote product).
   * Race-safe: a concurrent create surfaces P2002 and is treated as
   * already-exists. Missing product/store → 404, NATIVE store → 400.
   */
  async ensureAssignment(productId: string, storeId: string): Promise<{ created: boolean }> {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.ensureAssignment(
          drizzle.tenantId, productId, storeId,
        );
      } catch (err) {
        if ((err as any)?.code === 'P2002') return { created: false };
        throw err;
      }
    }
    await this.requireExternalStore(storeId);
    await this.requireProduct(productId);
    const existing = await this.prisma.productStoreAssignment.findUnique({
      where: { storeId_productId: { storeId, productId } },
    });
    if (existing) return { created: false };
    try {
      await this.prisma.productStoreAssignment.create({
        data: { storeId, productId, source: 'MANUAL', available: true },
      });
      return { created: true };
    } catch (err) {
      if ((err as any)?.code === 'P2002') return { created: false };
      throw err;
    }
  }

  /**
   * D-4: ids of globally active products whose effective availability for
   * this store is true VIA A RULE — no assignment row at all (an
   * override, even OFF, governs over the rule, so a rowed product is
   * never "via a rule") and the nearest category rule resolves ON.
   * Reuses the pure resolver (resolveRuleForCategories) — no second
   * resolution semantics. The sweep unions these with assignment-row
   * ids; nothing here materializes assignment rows.
   *
   * Fail-soft by design (this is a sweep helper, not a user-facing
   * read): a missing or NATIVE store, or a store with no rules, matches
   * nothing instead of throwing.
   */
  async ruleMatchedProductIds(storeId: string, limit: number): Promise<string[]> {
    if (limit <= 0) return [];
    // Packet15: the 4 input reads dual-path under 'stores.reads'
    // (pure read helper; the consuming sweep stays Prisma).
    const drizzle = this.drizzleRead();
    let rules: any[];
    let parentOf: Map<string, string | null>;
    let candidates: any[];
    if (drizzle) {
      const inputs = await drizzle.repository.ruleMatchedInputs(
        drizzle.tenantId, storeId, RULE_MATCH_CANDIDATE_TAKE,
      );
      if (!inputs.storeKind || inputs.storeKind === 'NATIVE') return [];
      if (inputs.rules.length === 0) return [];
      rules = inputs.rules;
      parentOf = new Map(
        inputs.categories.map((c) => [c.id as string, c.parentId as string | null]),
      );
      candidates = inputs.candidates;
    } else {
      const store = await this.prisma.store.findUnique({ where: { id: storeId } });
      if (!store || (store as any).kind === 'NATIVE') return [];
      rules = await this.prisma.storeAvailabilityRule.findMany({ where: { storeId } });
      if (rules.length === 0) return [];
      parentOf = await this.categoryParentMap();
      candidates = await this.prisma.product.findMany({
        where: {
          status: 'active',
          isActive: true,
          storeAssignments: { none: { storeId } },
        },
        select: {
          id: true,
          categoryId: true,
          productCategories: { select: { categoryId: true } },
        },
        orderBy: { createdAt: 'asc' },
        take: RULE_MATCH_CANDIDATE_TAKE,
      });
    }
    const ruleRecords: RuleRecord[] = (rules as any[]).map((r) => ({
      categoryId: r.categoryId,
      available: r.available,
      inheritFromParent: r.inheritFromParent,
    }));
    const out: string[] = [];
    for (const p of candidates as any[]) {
      if (this.resolveRuleForCategories(this.directCategories(p), ruleRecords, parentOf) === true) {
        out.push(p.id);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  async setOverride(productId: string, storeId: string, available: boolean | null) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      if (available === null) {
        await drizzle.repository.clearAssignment(
          drizzle.tenantId, productId, storeId,
        );
        return { cleared: true, productId, storeId };
      }
      return drizzle.repository.upsertAssignment(
        drizzle.tenantId, productId, storeId, available, { guard: true },
      );
    }
    const store = await this.requireExternalStore(storeId);
    await this.requireProduct(productId);
    if (available === null) {
      await this.prisma.productStoreAssignment.deleteMany({ where: { productId, storeId } });
      return { cleared: true, productId, storeId };
    }
    void store;
    return this.prisma.productStoreAssignment.upsert({
      where: { storeId_productId: { storeId, productId } },
      create: { storeId, productId, source: 'MANUAL', available },
      update: { source: 'MANUAL', available },
    });
  }

  // ── Bulk ─────────────────────────────────────────────────────────

  async bulkSet(
    productId: string,
    action: 'all_on' | 'all_off',
    confirm?: string,
  ): Promise<BulkAvailabilityResult> {
    const bulk = this.drizzleBulkRead();
    // Packet64-G shadow (OFF): bulkSet pre-read dual-read
    // compare only (product existence + store id/kind);
    // per-row assignment upserts below are never
    // dual-executed.
    const prismaLeg = async () => {
      await this.requireProduct(productId);
      const rows = await this.prisma.store.findMany({
        orderBy: { createdAt: 'asc' },
      });
      return {
        productExists: true,
        stores: rows.map((s: any) => ({ id: s.id, kind: s.kind })),
      };
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleBulk;
    const inputs = bulk
      ? await bulk.repository.distributionBulkInputs(
          bulk.tenantId, productId,
        )
      : ((await shadowReadOrNull(
          this.shadow,
          'stores.distribution-bulk',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? () => repo.distributionBulkInputs(tenantId, productId)
            : null,
        )) ?? (await prismaLeg()));
    if (!inputs.productExists) {
      throw new NotFoundException('Product not found');
    }
    const stores: { id: string; kind: string }[] = inputs.stores;
    if (action === 'all_off' && confirm !== DISABLE_ALL_CONFIRM) {
      throw new BadRequestException(
        `Disable-all requires typed confirmation: pass confirm: '${DISABLE_ALL_CONFIRM}'`,
      );
    }
    const external = stores.filter((s) => s.kind !== 'NATIVE');
    const excludedNativeCount = stores.length - external.length;
    const available = action === 'all_on';

    if (external.length > BULK_BG_THRESHOLD) {
      const jobId = randomUUID();
      this.bulkJobs.set(jobId, {
        jobId,
        productId,
        action,
        status: 'RUNNING',
        total: external.length,
        done: 0,
        failed: 0,
      });
      // Post-commit background work (queues land in P4): never throws into
      // the request. Correctness comes from the per-row upserts, retried by
      // re-issuing the bulk action — surfaced via the job status endpoint.
      setImmediate(() => void this.runBulkJob(jobId, productId, available));
      return { enqueued: true, jobId, updated: 0, total: external.length, excludedNativeCount };
    }

    const drizzle = this.drizzleWrite();
    let updated = 0;
    for (const store of external) {
      // Per-row tx on the Drizzle path: bulk partial-progress
      // semantics preserved exactly (no all-or-nothing change).
      if (drizzle) {
        await drizzle.repository.upsertAssignment(
          drizzle.tenantId, productId, store.id, available,
        );
      } else {
        await this.prisma.productStoreAssignment.upsert({
          where: { storeId_productId: { storeId: store.id, productId } },
          create: { storeId: store.id, productId, source: 'MANUAL', available },
          update: { source: 'MANUAL', available },
        });
      }
      updated += 1;
    }
    return { enqueued: false, updated, total: external.length, excludedNativeCount };
  }

  getBulkJob(jobId: string): BulkJobStatus {
    const job = this.bulkJobs.get(jobId);
    if (!job) throw new NotFoundException('Bulk job not found');
    return job;
  }

  /** Test seam: resolves when the background job reaches a terminal state. */
  async waitForBulkJob(jobId: string, timeoutMs = 10000): Promise<BulkJobStatus> {
    const started = Date.now();
    for (;;) {
      const job = this.bulkJobs.get(jobId);
      if (!job) throw new NotFoundException('Bulk job not found');
      if (job.status === 'DONE' || job.status === 'FAILED') return job;
      if (Date.now() - started > timeoutMs) throw new Error(`Bulk job ${jobId} timed out`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  private async runBulkJob(jobId: string, productId: string, available: boolean): Promise<void> {
    const job = this.bulkJobs.get(jobId);
    if (!job) return;
    try {
      const bulk = this.drizzleBulkRead();
      const stores = bulk
        ? await bulk.repository.distributionStoreList(bulk.tenantId)
        : await this.prisma.store.findMany({});
      const drizzle = this.drizzleWrite();
      for (const store of stores.filter((s) => s.kind !== 'NATIVE')) {
        try {
          if (drizzle) {
            await drizzle.repository.upsertAssignment(
              drizzle.tenantId, productId, store.id, available,
            );
          } else {
            await this.prisma.productStoreAssignment.upsert({
              where: { storeId_productId: { storeId: store.id, productId } },
              create: { storeId: store.id, productId, source: 'MANUAL', available },
              update: { source: 'MANUAL', available },
            });
          }
          job.done += 1;
        } catch (err) {
          job.failed += 1;
          this.logger.error(`Bulk job ${jobId}: store ${store.id} failed: ${err}`);
        }
      }
      job.status = 'DONE';
    } catch (err) {
      job.status = 'FAILED';
      job.error = err instanceof Error ? err.message : String(err);
    }
  }

  // ── Category rules ───────────────────────────────────────────────

  async listRules(storeId?: string) {
    const drizzle = this.drizzleRead();
    let rules: any[];
    let categories: any[];
    if (drizzle) {
      const inputs = await drizzle.repository.availabilityRulesInputs(
        drizzle.tenantId, storeId,
      );
      if (storeId && inputs.storeKind === null) {
        throw new NotFoundException('Store not found');
      }
      // Reads are truthful: NATIVE can hold no rules — return [] (writes 400).
      if (inputs.storeKind === 'NATIVE') return [];
      rules = inputs.rules;
      categories = inputs.categories;
    } else {
      let storeFilter: { storeId: string } | Record<string, never> = {};
      if (storeId) {
        const store = await this.requireStore(storeId);
        if (store.kind === 'NATIVE') return [];
        storeFilter = { storeId };
      }
      [rules, categories] = await Promise.all([
        this.prisma.storeAvailabilityRule.findMany({
          where: storeFilter,
          orderBy: { createdAt: 'asc' },
        }),
        this.prisma.category.findMany({ select: { id: true, name: true, slug: true, parentId: true } }),
      ]);
    }
    const byId = new Map(categories.map((c) => [c.id, c]));
    return rules.map((r) => ({
      storeId: r.storeId,
      categoryId: r.categoryId,
      categoryName: byId.get(r.categoryId)?.name ?? r.categoryId,
      categoryPath: this.categoryPath(r.categoryId, byId),
      available: r.available,
      inheritFromParent: r.inheritFromParent,
    }));
  }

  async upsertRule(
    storeId: string,
    categoryId: string,
    input: { available: boolean; inheritFromParent?: boolean },
  ) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.upsertAvailabilityRule(
        drizzle.tenantId, storeId, categoryId, input,
      );
    }
    await this.requireExternalStore(storeId);
    const category = await this.prisma.category.findUnique({ where: { id: categoryId } });
    if (!category) throw new NotFoundException('Category not found');
    // An explicit merchant toggle is an own-value rule (inherit=false) unless
    // the caller says otherwise; an update without the flag preserves it.
    const existing = await this.prisma.storeAvailabilityRule.findUnique({
      where: { storeId_categoryId: { storeId, categoryId } },
    });
    const inheritFromParent = input.inheritFromParent ?? existing?.inheritFromParent ?? false;
    return this.prisma.storeAvailabilityRule.upsert({
      where: { storeId_categoryId: { storeId, categoryId } },
      create: { storeId, categoryId, available: input.available, inheritFromParent },
      update: { available: input.available, inheritFromParent },
    });
  }

  // ── Rule resolution (pure over loaded rows) ──────────────────────
  //
  // A rule with inheritFromParent=false is an own-value rule: it governs its
  // own category and always beats inherited ancestors. A rule with
  // inheritFromParent=true defers upward (propagates down to descendants
  // that have no own-value rule). Nearest own-value-or-propagating hit wins;
  // across several direct categories the nearest hit wins and a tie resolves
  // fail-closed (OFF). No rule → null → external default OFF (§8.2).

  resolveRuleForCategories(
    directCategoryIds: string[],
    rules: RuleRecord[],
    parentOf: Map<string, string | null>,
  ): boolean | null {
    const rulesByCategory = new Map(rules.map((r) => [r.categoryId, r]));
    let best: { available: boolean; depth: number } | null = null;
    for (const direct of directCategoryIds) {
      let cur: string | null = direct;
      let depth = 0;
      while (cur) {
        const rule = rulesByCategory.get(cur);
        // Take the rule iff it speaks for this level: own category with an
        // own value, or an ancestor whose rule propagates downward.
        const takes =
          rule !== undefined &&
          (cur === direct ? !rule.inheritFromParent : rule.inheritFromParent);
        if (takes) {
          if (!best || depth < best.depth || (depth === best.depth && !rule.available)) {
            best = { available: (rule as RuleRecord).available, depth };
          }
          break;
        }
        cur = parentOf.get(cur) ?? null;
        depth += 1;
      }
    }
    return best?.available ?? null;
  }

  // ── Internals ────────────────────────────────────────────────────

  private async requireProduct(productId: string) {
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      include: { productCategories: { select: { categoryId: true } } },
    });
    if (!product) throw new NotFoundException('Product not found');
    return product;
  }

  private async requireStore(storeId: string) {
    const store = await this.prisma.store.findUnique({ where: { id: storeId } });
    if (!store) throw new NotFoundException('Store not found');
    return store;
  }

  /** Row-level storeId validation + BR-20 write rejection. */
  private async requireExternalStore(storeId: string) {
    const store = await this.requireStore(storeId);
    if (store.kind === 'NATIVE') {
      throw new BadRequestException('NATIVE store is never a distribution target (BR-20)');
    }
    return store;
  }

  private async categoryParentMap(): Promise<Map<string, string | null>> {
    const cats = await this.prisma.category.findMany({ select: { id: true, parentId: true } });
    return new Map(cats.map((c) => [c.id, c.parentId]));
  }

  private directCategories(product: {
    categoryId?: string | null;
    productCategories?: { categoryId: string }[];
  }): string[] {
    const ids = new Set<string>();
    if (product.categoryId) ids.add(product.categoryId);
    for (const pc of product.productCategories ?? []) ids.add(pc.categoryId);
    return [...ids];
  }

  private categoryPath(
    categoryId: string,
    byId: Map<string, { id: string; name: string; parentId?: string | null }>,
  ): string {
    const parts: string[] = [];
    let cur: string | null | undefined = categoryId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const cat = byId.get(cur);
      if (!cat) break;
      parts.unshift(cat.name);
      cur = cat.parentId;
    }
    return parts.join(' / ') || categoryId;
  }
}
