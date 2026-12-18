/**
 * Product sync engine — central-commerce §8.3 + §8.8 + §8.11 (P4).
 *
 * Per (store, product, field): batched `readProductFields` (ONE call per
 * product per sync) → `FieldOwnershipService.evaluate` → push only
 * EcoMate-changed fields. NO push over drifted external (BR-02/BR-03);
 * PRESERVE cases surface ownership + externalHash and are resolvable ONLY
 * through the audited override workflow (BR-04/BR-26 — no implicit
 * resolution anywhere in this file).
 *
 * Read-only on Product rows: sync never writes Product/Variant/Category.
 */
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { ProviderRegistryService } from '../providers/provider-registry.service';
import { FieldOwnershipService } from '../distribution/field-ownership.service';
import { DistributionService } from '../distribution/distribution.service';
import { StoresService } from '../stores.service';
// Value import (runtime token for DI). Acyclic: stock-status imports
// registry/runs/queues/stores — never product-sync.
import { StockStatusSyncService } from './stock-status-sync.service';
import { hashFieldValue } from '../providers/field-snapshot';
import {
  FIELD_MATRIX,
  matrixRowFor,
  readEcoMateFields,
  assertSyncedFieldsSubset,
  variantPrimaryImage,
} from './field-matrix';
import {
  classifyProviderError,
  RETRY_BACKOFF_MS,
  MAX_SYNC_ATTEMPTS,
} from '../providers/retry-classifier';
import { SyncRunService, type SyncRunItemInput } from './sync-run.service';
import { CategorySyncService } from './category-sync.service';
import { PushMediaService } from './push-media.service';
import type { FieldSnapshot } from '../providers/provider.contract';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../../database/flags';
import {
  StoresProductSyncDrizzleRepository,
  storesProductSync,
} from '../stores-product-sync-drizzle.repository';

export const SYNC_FANOUT_CONCURRENCY_DEFAULT = 5;

function sha(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * Parent attribute definitions from `withVariantAttributeNames` output
 * (`{sku, attributes: {Size: 'S'}}` per variant): one entry per attribute
 * name, options = the distinct values across variants, in first-seen
 * order (the merchant's variant order — not sorted, so S stays before
 * M). Empty values are dropped — Woo rejects an empty option.
 * Exported for specs.
 */
export function variantAttributeDefsFromDecorated(
  decorated: Array<Record<string, unknown>>,
): Array<{ name: string; options: string[] }> {
  const byName = new Map<string, Set<string>>();
  for (const v of decorated ?? []) {
    const attrs = (v as any)?.attributes;
    if (!attrs || typeof attrs !== 'object') continue;
    for (const [name, value] of Object.entries(
      attrs as Record<string, unknown>,
    )) {
      if (
        !name ||
        value === undefined ||
        value === null ||
        String(value) === ''
      )
        continue;
      if (!byName.has(name)) byName.set(name, new Set<string>());
      byName.get(name)!.add(String(value));
    }
  }
  return [...byName.entries()].map(([name, values]) => ({
    name,
    options: [...values],
  }));
}

interface FieldStateData {
  ownership: string;
  baselineHash: string | null;
  externalHash: string | null;
  ecoMateHashAtRebase?: string | null;
  evidence?: string;
  lastPushedAt?: Date;
  externalValue?: unknown;
}

@Injectable()
export class ProductSyncService {
  private readonly logger = new Logger(ProductSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: ProviderRegistryService,
    private readonly ownership: FieldOwnershipService,
    private readonly distribution: DistributionService,
    private readonly runs: SyncRunService,
    private readonly categories: CategorySyncService,
    private readonly stores?: StoresService,
    // First-projection kick: a fresh mapping means the remote product never
    // received a stock projection — notify post-mapping so the stock engine
    // evaluates (debounced, non-propagating, R-2 safe). @Optional for
    // manual construction in specs.
    @Optional() private readonly stockStatus?: StockStatusSyncService,
    // P0 push media: absolutize + HEAD-verify images before the providers
    // see them. @Optional for manual construction in specs — when absent,
    // images flow as today (relative URLs, unverified).
    @Optional() private readonly pushMedia?: PushMediaService,
    // Packet31-A ('stores.product-sync', flag OFF): mapping/
    // field-state/variant/media/SKU legs dual-path; provider
    // calls stay outside tx. Trailing @Optional so manual
    // spec constructions keep working.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleRepo = database
      ? new StoresProductSyncDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleRepo?: StoresProductSyncDrizzleRepository;

  private drizzle() {
    return storesProductSync(this.flags, this.drizzleRepo);
  }

  private async mappingFor(storeId: string, productId: string): Promise<any> {
    const d = this.drizzle();
    if (d) return d.repository.productMapping(d.tenantId, storeId, productId);
    return this.prisma.storeProductMapping.findUnique({
      where: { storeId_productId: { storeId, productId } },
    });
  }

  // ── Single-product sync (the ownership engine) ──────────────────────

  async syncProduct(
    storeId: string,
    productId: string,
    runId: string,
  ): Promise<{ pushed: string[]; preserved: string[]; skipped: string[] }> {
    const started = Date.now();
    const store = await this.requireStore(storeId);
    if (store.kind === 'NATIVE')
      throw new BadRequestException('NATIVE is never a sync target (BR-20)');
    const provider = this.registry.providerFor(store);
    assertSyncedFieldsSubset(
      provider.slug,
      (provider as any).syncedFields ?? [],
    );
    const storeWithSecrets = await this.storeWithSecrets(store);
    const product = await this.loadProduct(productId);
    if (!product) throw new NotFoundException('Product not found');

    const pushed: string[] = [];
    const preserved: string[] = [];
    const skipped: string[] = [];

    // BR-22: combos skipped with explicit reason, never fabricated.
    if (product.type === 'combo') {
      await this.runs.recordItem(runId, {
        storeId,
        productId,
        objectType: 'PRODUCT',
        status: 'SKIPPED',
        reason:
          'COMBO_SKIPPED: combos are not representable by phase-1 providers (BR-22)',
        auditLevel: 'G',
        durationMs: Date.now() - started,
      });
      await this.runs.upsertIssue({
        storeId,
        code: 'COMBO_SKIPPED',
        objectType: 'PRODUCT',
        objectKey: `product:${productId}`,
        productId,
        message:
          'Combo skipped: not representable by this provider (BR-22). Publish its components instead.',
      });
      return { pushed, preserved, skipped: ['combo'] };
    }

    // SKU gate (Table B rows 4-6): no SKU → blocked + MISSING_SKU.
    if (!product.sku) {
      await this.runs.recordItem(runId, {
        storeId,
        productId,
        objectType: 'PRODUCT',
        status: 'SKIPPED',
        reason: 'MISSING_SKU: a product without an SKU cannot be distributed',
        auditLevel: 'F',
        durationMs: Date.now() - started,
      });
      await this.runs.upsertIssue({
        storeId,
        code: 'MISSING_SKU',
        objectType: 'PRODUCT',
        objectKey: `product:${productId}`,
        productId,
        message:
          'Missing SKU: assign an SKU before this product can be distributed.',
      });
      return { pushed, preserved, skipped: ['missing-sku'] };
    }
    // The gate passed: clear a stale MISSING_SKU left from before the
    // operator assigned an SKU (compact row kept, marked RESOLVED).
    await this.runs
      .resolveIssue(
        storeId,
        'MISSING_SKU',
        `product:${productId}`,
        'SKU assigned since — gate passes, auto-resolved by sync.',
      )
      .catch(() => undefined);

    // Mapping: reuse external id; first contact by SKU → adopt_existing (BR-05).
    let mapping = await this.mappingFor(storeId, productId);
    let mappingFresh = false;
    const caps = provider.declaredCapabilities;
    const ecoFields = readEcoMateFields(product);
    const fieldKeys = FIELD_MATRIX.filter((r) =>
      this.capabilityAllows(caps, r.capability, r.key),
    ).map((r) => r.key);

    // P0 push media: absolutize + HEAD-verify images BEFORE any field
    // evaluation — adopt baselines and the push payload are computed
    // from the TRANSFORMED (absolute) values, the honest "what was
    // actually pushed" semantic. Gated on the media capability (no
    // media fields → no HEAD calls) and on the product having images.
    let pushImages: string[] = Array.isArray(product.images)
      ? (product.images as string[])
      : [];
    if (this.pushMedia && caps.media === true && pushImages.length > 0) {
      const prepared = await this.pushMedia.preparePushImages({
        storeId,
        tenantId: store.tenantId ?? null,
        productId,
        images: pushImages,
        runId,
      });
      pushImages = prepared.images;
      ecoFields.primaryImage = pushImages[0] ?? null;
      ecoFields.galleryImages = pushImages.slice(1);
    }

    // Variant images (GAP 3, variable push 2026-11-25): the SAME
    // absolutize + HEAD-verify treatment as parent images, keyed by
    // variant SKU. A dropped image simply has no entry — syncVariants
    // pushes that variation without an image (never a dead src, never
    // a failed push). Runs only for variable products with a
    // media-capable provider and a PushMediaService wired; specs that
    // construct the service without it keep today's behaviour (no
    // variant image). Keyed (not positional) so a drop can never
    // mis-assign one variant's image to another.
    const variantImageBySku = new Map<string, string>();
    if (
      this.pushMedia &&
      caps.media === true &&
      product.type === 'variable' &&
      Array.isArray(product.variants) &&
      product.variants.length > 0
    ) {
      const entries = (product.variants as any[])
        .map((v: any) => ({
          sku: typeof v?.sku === 'string' ? v.sku : '',
          image: variantPrimaryImage(v),
        }))
        .filter((e) => e.sku.length > 0 && e.image !== null);
      if (entries.length > 0) {
        const prepared = await this.pushMedia.preparePushVariantImages({
          storeId,
          tenantId: store.tenantId ?? null,
          productId,
          entries: entries as Array<{ sku: string; image: unknown }>,
          runId,
        });
        for (const [sku, url] of prepared) variantImageBySku.set(sku, url);
      }
    }

    // Category first (§8.9): resolve the tenant categoryId to the MAPPED
    // remote term id BEFORE adopt + the field loop, so baselines and the
    // payload compare in the remote-id domain on both sides. The raw
    // tenant UUID must never reach a provider: Woo 400s on it
    // (`categories[0][id] is not of type integer`) and the bridge would
    // receive a meaningless id. Failure never blocks the product — an
    // unresolvable category pushes uncategorized.
    if (product.categoryId && fieldKeys.includes('category')) {
      ecoFields.category = await this.resolvePushCategoryId(
        store,
        provider,
        storeWithSecrets,
        product.categoryId as string,
        runId,
      );
    }

    if (!mapping) {
      const preexisting = await this.findPreexistingBySku(
        provider,
        storeWithSecrets,
        product.sku as string,
      ).catch(() => null);
      if (preexisting) {
        await this.adoptExisting(
          storeId,
          productId,
          provider,
          storeWithSecrets,
          preexisting,
          ecoFields,
          fieldKeys,
        );
        mapping = await this.mappingFor(storeId, productId);
        if (mapping) mappingFresh = true;
      }
    }

    // One batched external read per product per sync (§8.3).
    let external: Record<string, FieldSnapshot> = {};
    // Remote-deleted recovery: the mapping row survives (it is UPDATED
    // to the re-created remote id below — creating a second row would
    // hit the (storeId, productId) unique), the payload is the FULL
    // field set (the new remote product starts empty; baselines from
    // the dead remote must not shrink it to changed-fields-only), and
    // variant mappings are reset (they point at dead remote variants).
    let staleMapping: any = null;
    if (mapping) {
      try {
        external = await provider.readProductFields(
          storeWithSecrets,
          { providerId: mapping.externalId },
          fieldKeys,
        );
      } catch (err) {
        const decision = classifyProviderError(err);
        if (
          (err as any)?.category === 'REMOTE_NOT_FOUND' ||
          decision.reason === 'http-404'
        ) {
          this.logger.warn(
            `Remote product gone for ${productId} on ${storeId} — re-creating`,
          );
          staleMapping = mapping;
          mapping = null;
        } else {
          throw err;
        }
      }
    }

    // Media: ingest + hash/id reuse, never re-upload mapped (§8.11 rows 7-8).
    // Receives the PREPARED (absolute, HEAD-verified) images — raw
    // product.images never reaches the provider in the P0 path.
    await this.syncMedia(
      storeId,
      provider,
      storeWithSecrets,
      pushImages,
      runId,
      productId,
    );

    const dStates = this.drizzle();
    const states: any[] = dStates
      ? await dStates.repository.fieldStates(
          dStates.tenantId,
          storeId,
          productId,
        )
      : await this.prisma.productStoreFieldState.findMany({
          where: { storeId, productId },
        });
    const stateByField = new Map(states.map((s: any) => [s.field, s]));

    const pushPayload: Record<string, unknown> = {};
    const pushFields: string[] = [];
    // Round 3 batching: the field loop below is pure decision logic —
    // its field-state upserts and audit items are collected and flushed
    // in ONE batch each after the loop (still before any provider push,
    // exactly where the sequential writes landed relative to the push).
    // Decisions read only the pre-loop `stateByField` snapshot, never a
    // just-written row, so deferring the writes changes no outcome;
    // ownership values are written verbatim (BR-26 no-steal preserved).
    const pendingFieldStates: Array<{ field: string; data: FieldStateData }> =
      [];
    const pendingItems: SyncRunItemInput[] = [];

    for (const row of FIELD_MATRIX) {
      if (!fieldKeys.includes(row.key)) {
        skipped.push(row.key);
        continue;
      }
      // BR-23: cost never customer-facing where cost:false — informational row only.
      if (row.key === 'costPrice' && (caps as any).costPrice === false) {
        pendingItems.push({
          storeId,
          productId,
          objectType: 'PRODUCT',
          status: 'SKIPPED',
          field: row.key,
          reason:
            'CAPABILITY_UNSUPPORTED: cost price has no native field here (BR-23)',
          auditLevel: 'F',
        });
        skipped.push(row.key);
        continue;
      }
      const ecoHash = hashFieldValue((ecoFields as any)[row.key]);
      const extSnap = external[row.key];
      const st = stateByField.get(row.key) as any;
      if (staleMapping) {
        // Re-create: every field goes to the new remote product,
        // whatever the dead remote's baselines say.
        pushPayload[row.key] = (ecoFields as any)[row.key];
        pushFields.push(row.key);
        continue;
      }
      // No baseline yet (fresh product): create path pushes everything below.
      if (!st || !st.baselineHash) {
        if (mapping) {
          // Adopted or state-missing: treat external as baseline when equal,
          // else preserve (BR-02) — never overwrite blindly.
          const extHash = extSnap?.hash ?? ecoHash;
          const adopted =
            extHash === ecoHash
              ? { ownership: 'ECOMATE' as const, baseline: ecoHash }
              : { ownership: 'EXTERNAL' as const, baseline: extHash };
          pendingFieldStates.push({
            field: row.key,
            data: {
              ownership: adopted.ownership,
              baselineHash: adopted.baseline,
              externalHash: extHash,
              ecoMateHashAtRebase: ecoHash,
              externalValue:
                adopted.ownership === 'EXTERNAL' ? extSnap?.value : null,
              evidence:
                caps.externalEditsDetectable === 'plugin'
                  ? 'PLUGIN'
                  : 'INFERRED',
            },
          });
          if (adopted.ownership === 'EXTERNAL') {
            preserved.push(row.key);
            pendingItems.push({
              storeId,
              productId,
              objectType: 'PRODUCT',
              status: 'SKIPPED',
              field: row.key,
              reason:
                'PRESERVE_EXTERNAL: adopted store value as baseline (BR-05)',
              auditLevel: 'F',
            });
            continue;
          }
        }
      }
      const baseline = (st?.baselineHash as string | undefined) ?? ecoHash;
      if (!mapping && !st) {
        // Fresh create path: handled by upsert below — collect for payload.
        pushPayload[row.key] = (ecoFields as any)[row.key];
        pushFields.push(row.key);
        continue;
      }
      const extHash = extSnap?.hash ?? baseline;
      const decision = this.ownership.evaluate({
        baselineHash: baseline,
        ecoMateHash: ecoHash,
        externalHash: extHash,
        ecoMateHashAtRebase:
          (st?.ecoMateHashAtRebase as string | null | undefined) ?? undefined,
        currentOwnership: (st?.ownership as any) ?? 'ECOMATE',
      });
      if (decision.action === 'SKIP') {
        // Legacy drift rows recorded before externalValue capture have
        // a null store value and SKIP forever (adopted baseline ==
        // external), so the queue said "value not recorded" permanently.
        // Backfill from this sync's snapshot without changing ownership.
        if (
          st &&
          (st.ownership === 'EXTERNAL' || st.ownership === 'CONFLICT') &&
          (st as any).externalValue == null &&
          extSnap?.value !== undefined
        ) {
          pendingFieldStates.push({
            field: row.key,
            data: {
              ownership: st.ownership,
              baselineHash: baseline,
              externalHash: extHash,
              ecoMateHashAtRebase: (st as any).ecoMateHashAtRebase ?? undefined,
              externalValue: extSnap.value,
              evidence:
                caps.externalEditsDetectable === 'plugin'
                  ? 'PLUGIN'
                  : 'INFERRED',
            },
          });
        }
        skipped.push(row.key);
        continue;
      }
      if (decision.action === 'PUSH') {
        pushPayload[row.key] = (ecoFields as any)[row.key];
        pushFields.push(row.key);
        continue;
      }
      // PRESERVE_*: no push, ever. Update ownership + externalHash only
      // (BR-26: this path must never resolve — ownership stays drifted).
      preserved.push(row.key);
      pendingFieldStates.push({
        field: row.key,
        data: {
          ownership: decision.ownership,
          baselineHash: baseline,
          externalHash: extHash,
          externalValue: extSnap?.value,
          evidence:
            caps.externalEditsDetectable === 'plugin' ? 'PLUGIN' : 'INFERRED',
        },
      });
      pendingItems.push({
        storeId,
        productId,
        objectType: 'PRODUCT',
        status: decision.action === 'PRESERVE_CONFLICT' ? 'FAILED' : 'SKIPPED',
        field: row.key,
        reason:
          decision.action === 'PRESERVE_CONFLICT'
            ? `CONFLICT: both sides changed — explicit Force/Keep required (BR-03)`
            : `EXTERNAL: store-local edit preserved — explicit Force/Keep required (BR-02)`,
        auditLevel: row.audit,
      });
    }

    // Flush the field loop's writes in two batches (see pending* above).
    await this.upsertFieldStates(storeId, productId, pendingFieldStates);
    await this.runs.recordItems(runId, pendingItems);

    // Create vs update push.
    // Routing enrichment: variant attribute names ride along for adapters
    // whose option model needs them (Shopify). pushFields/ownership are
    // untouched — this only decorates the variants payload in transit.
    if (Array.isArray((pushPayload as any).variants)) {
      (pushPayload as any).variants = await this.withVariantAttributeNames(
        product,
        (pushPayload as any).variants,
      );
    }
    // GAP 1 (variable push, 2026-11-25): parent attribute DEFINITIONS
    // for Woo. The variants/variantAttributes matrix rows are inert for
    // Woo — no remote snapshot exists, so the field loop preserves them
    // on every update and pushPayload.variants is absent there — so the
    // definitions are derived here from the CURRENT variants and ride
    // the parent upsert on create AND update, before syncVariants POSTs
    // variations that reference them. Attribute data is EcoMate-
    // authoritative here, the same as the variants syncVariants pushes
    // unconditionally (a wp-admin attribute edit is overwritten the
    // same way a wp-admin variant price edit is — the field loop cannot
    // see either, since Woo returns no variant snapshots).
    if (
      product.type === 'variable' &&
      Array.isArray(product.variants) &&
      product.variants.length > 0
    ) {
      const decorated = Array.isArray((pushPayload as any).variants)
        ? ((pushPayload as any).variants as any[])
        : await this.withVariantAttributeNames(
            product,
            (product.variants as any[]).map((v: any) => ({ sku: v.sku })),
          );
      const defs = variantAttributeDefsFromDecorated(decorated);
      if (defs.length > 0) (pushPayload as any).__variantAttributeDefs = defs;
    }
    if (!mapping) {
      const ref = await provider.upsertProduct(
        storeWithSecrets,
        pushPayload as any,
        pushFields,
      );
      if (staleMapping) {
        try {
          const d = this.drizzle();
          if (d) {
            // Remap + variant reset in ONE tx (Prisma: two autocommits).
            mapping = await d.repository.remapStaleMapping(d.tenantId, {
              id: staleMapping.id,
              storeId,
              productId,
              externalId: ref.providerId,
              externalUrl: ref.url ?? null,
            });
          } else {
            mapping = await this.prisma.storeProductMapping.update({
              where: { id: staleMapping.id },
              data: {
                externalId: ref.providerId,
                externalUrl: ref.url ?? null,
              },
            });
            // Variant mappings point at variants of the DEAD remote
            // product — reset them so syncVariants creates fresh ones
            // under the new remote product instead of PUTting dead ids.
            await this.prisma.storeVariantMapping.deleteMany({
              where: { storeId, productId },
            });
          }
        } catch (err) {
          if ((err as any)?.code !== 'P2002') throw err;
          // A concurrent sync already re-mapped this product (its
          // externalId won the unique) — adopt that mapping; it owns
          // the variant-mapping reset for its own re-create.
          mapping = await this.mappingFor(storeId, productId);
          if (!mapping) throw err;
        }
      } else {
        try {
          const d = this.drizzle();
          mapping = d
            ? await d.repository.createProductMapping(d.tenantId, {
                storeId,
                productId,
                externalId: ref.providerId,
                externalUrl: ref.url ?? null,
              })
            : await this.prisma.storeProductMapping.create({
                data: {
                  storeId,
                  productId,
                  externalId: ref.providerId,
                  externalUrl: ref.url,
                },
              });
        } catch (err) {
          if ((err as any)?.code !== 'P2002') throw err;
          // Concurrent first sync created the mapping first — adopt it
          // instead of failing the push that already landed remotely.
          mapping = await this.mappingFor(storeId, productId);
          if (!mapping) throw err;
        }
      }
      // Fresh mapping — the stock kick lands after syncVariants below (variant
      // mappings must exist first, else variant evaluations exit NOT_MAPPED).
      mappingFresh = true;
      await this.upsertFieldStates(
        storeId,
        productId,
        pushFields.map((f) => {
          const ecoHash = hashFieldValue((ecoFields as any)[f]);
          return {
            field: f,
            data: {
              ownership: 'ECOMATE',
              baselineHash: ecoHash,
              externalHash: ecoHash,
              externalValue: null,
              evidence:
                caps.externalEditsDetectable === 'plugin'
                  ? 'PLUGIN'
                  : 'INFERRED',
              lastPushedAt: new Date(),
            },
          };
        }),
      );
      pushed.push(...pushFields);
      await this.runs.recordItem(runId, {
        storeId,
        productId,
        objectType: 'PRODUCT',
        externalObjectId: ref.providerId,
        status: 'SUCCESS',
        reason: staleMapping
          ? `remote-deleted recovery: re-created ${pushFields.length} fields, mapping updated`
          : `created ${pushFields.length} fields`,
        auditLevel: 'G',
        durationMs: Date.now() - started,
      });
    } else if (pushFields.length > 0) {
      const ref = await provider.upsertProduct(
        storeWithSecrets,
        // Routing sku is always present for idempotent adapters (Fake/Woo
        // match on it); `pushFields` alone decides what is evaluated +
        // audited, so a name-only push never touches the sku baseline.
        {
          sku: (product as any).sku ?? undefined,
          ...pushPayload,
          __externalId: mapping.externalId,
        } as any,
        pushFields,
      );
      await this.upsertFieldStates(
        storeId,
        productId,
        pushFields.map((f) => {
          const ecoHash = hashFieldValue((ecoFields as any)[f]);
          return {
            field: f,
            data: {
              ownership: 'ECOMATE',
              baselineHash: ecoHash,
              externalHash: ecoHash,
              externalValue: null,
              evidence:
                caps.externalEditsDetectable === 'plugin'
                  ? 'PLUGIN'
                  : 'INFERRED',
              lastPushedAt: new Date(),
            },
          };
        }),
      );
      pushed.push(...pushFields);
      await this.runs.recordItem(runId, {
        storeId,
        productId,
        objectType: 'PRODUCT',
        externalObjectId: ref.providerId,
        status: 'SUCCESS',
        reason: `pushed ${pushFields.length} fields: ${pushFields.join(',')}`,
        auditLevel: 'F',
        durationMs: Date.now() - started,
      });
    }

    // Variants: add/update; removal per variantDelete.
    await this.syncVariants(
      storeId,
      provider,
      storeWithSecrets,
      product,
      mapping,
      runId,
      variantImageBySku,
    );

    // Fresh mapping (created or adopted above) → the remote never received
    // a stock projection. Kick AFTER variant mappings exist, else variant
    // evaluations exit NOT_MAPPED and nothing re-triggers. Debounced job,
    // never inline, never throws (R-2).
    if (mappingFresh && mapping) {
      void this.stockStatus
        ?.notifyStockChanged(productId, null, 'mapping-created')
        .catch(() => undefined);
    }

    // Publication (§8.8): effective availability → published/draft.
    await this.syncPublication(
      storeId,
      provider,
      storeWithSecrets,
      product,
      mapping,
      runId,
    );

    // SKU secondary index.
    if (product.sku) {
      const d = this.drizzle();
      if (d) {
        await d.repository.upsertSkuMapping(d.tenantId, {
          storeId,
          sku: product.sku as string,
          productId,
        });
      } else {
        await this.prisma.storeSkuMapping.upsert({
          where: { storeId_sku: { storeId, sku: product.sku as string } },
          create: {
            storeId,
            sku: product.sku as string,
            productId,
            lastVerifiedAt: new Date(),
          },
          update: { productId, lastVerifiedAt: new Date() },
        });
      }
    }

    return { pushed, preserved, skipped };
  }

  // ── Overrides (BR-04): the ONLY resolution path ─────────────────────

  async forceEcoMateValue(
    storeId: string,
    productId: string,
    fields: string[],
    actorId?: string,
  ) {
    return this.applyOverride(storeId, productId, fields, 'reset', actorId);
  }

  async keepExternalValue(
    storeId: string,
    productId: string,
    fields: string[],
    actorId?: string,
  ) {
    return this.applyOverride(storeId, productId, fields, 'keep', actorId);
  }

  async resetAll(storeId: string, productId: string, actorId?: string) {
    const d = this.drizzle();
    const states = d
      ? await d.repository.fieldStates(d.tenantId, storeId, productId, {
          ownershipIn: ['EXTERNAL', 'CONFLICT'],
        })
      : await this.prisma.productStoreFieldState.findMany({
          where: {
            storeId,
            productId,
            ownership: { in: ['EXTERNAL', 'CONFLICT'] as any },
          },
        });
    return this.applyOverride(
      storeId,
      productId,
      (states as any[]).map((s) => s.field),
      'reset',
      actorId,
    );
  }

  private async applyOverride(
    storeId: string,
    productId: string,
    fields: string[],
    mode: 'reset' | 'keep',
    actorId?: string,
  ) {
    const store = await this.requireStore(storeId);
    const provider = this.registry.providerFor(store);
    const storeWithSecrets = await this.storeWithSecrets(store);
    const product = await this.loadProduct(productId);
    if (!product) throw new NotFoundException('Product not found');
    const mapping = await this.mappingFor(storeId, productId);
    if (!mapping)
      throw new NotFoundException('Product is not mapped to this store');
    const ecoFields = readEcoMateFields(product);
    // Force EcoMate Value on the category field must push the MAPPED
    // remote term id, never the tenant UUID (same rule as syncProduct —
    // a raw UUID 400s on Woo). 'keep' mode pushes nothing, so it never
    // resolves.
    if (
      mode === 'reset' &&
      fields.includes('category') &&
      product.categoryId &&
      this.capabilityAllows(
        provider.declaredCapabilities,
        'categories',
        'category',
      )
    ) {
      ecoFields.category = await this.resolvePushCategoryId(
        store,
        provider,
        storeWithSecrets,
        product.categoryId as string,
      );
    }
    // P0 push media: a Force EcoMate Value override on an image field
    // pushes the same prepared (absolute, HEAD-verified) values as a
    // normal sync — no runId here, so issues record without run items.
    // 'keep' mode pushes nothing, so it never prepares media.
    if (
      mode === 'reset' &&
      this.pushMedia &&
      provider.declaredCapabilities.media === true &&
      fields.some((f) => f === 'primaryImage' || f === 'galleryImages') &&
      Array.isArray(product.images) &&
      (product.images as unknown[]).length > 0
    ) {
      const prepared = await this.pushMedia.preparePushImages({
        storeId,
        tenantId: store.tenantId ?? null,
        productId,
        images: product.images as unknown[],
      });
      ecoFields.primaryImage = prepared.images[0] ?? null;
      ecoFields.galleryImages = prepared.images.slice(1);
    }
    const results: { field: string; ok: boolean; reason?: string }[] = [];
    // Batched external read for audit (prev external recorded per field).
    const external = await provider
      .readProductFields(
        storeWithSecrets,
        { providerId: mapping.externalId },
        fields,
      )
      .catch(() => ({}) as Record<string, FieldSnapshot>);
    // One batched state read for the whole override (was one findUnique
    // per field). The per-field provider pushes below stay sequential:
    // they write the same remote product, so ordering is preserved.
    const dOverride = this.drizzle();
    const overrideStates = dOverride
      ? await dOverride.repository.fieldStates(
          dOverride.tenantId,
          storeId,
          productId,
          { fields },
        )
      : await this.prisma.productStoreFieldState.findMany({
          where: { storeId, productId, field: { in: fields } },
        });
    const overrideStateByField = new Map(
      (overrideStates as any[]).map((r: any) => [r.field, r]),
    );
    for (const field of fields) {
      const st = overrideStateByField.get(field) ?? null;
      const prevBaseline = (st as any)?.baselineHash ?? null;
      const prevExternal =
        (external as any)[field]?.hash ?? (st as any)?.externalHash ?? null;
      if (mode === 'keep') {
        // Rebase: baseline = externalHash, anchor eco hash — later EcoMate
        // edits push normally (prevents a permanently frozen field).
        const ecoHash = hashFieldValue((ecoFields as any)[field]);
        const extHash = prevExternal ?? ecoHash;
        await this.upsertFieldState(storeId, productId, field, {
          ownership: 'EXTERNAL',
          baselineHash: extHash,
          externalHash: extHash,
          ecoMateHashAtRebase: ecoHash,
          externalValue: (external as any)[field]?.value,
          evidence:
            provider.declaredCapabilities.externalEditsDetectable === 'plugin'
              ? 'PLUGIN'
              : 'INFERRED',
        });
        await this.auditOverride(
          storeId,
          productId,
          field,
          'keep',
          actorId,
          prevExternal,
          prevBaseline,
        );
        results.push({ field, ok: true });
      } else {
        const row = matrixRowFor(field);
        const caps = provider.declaredCapabilities;
        if (row && !this.capabilityAllows(caps, row.capability, row.key)) {
          results.push({
            field,
            ok: false,
            reason: `CAPABILITY_UNSUPPORTED: ${row.capability}`,
          });
          continue;
        }
        // Force EcoMate Value on variantAttributes must also carry the
        // parent definitions (GAP 1) — without them the override pushes
        // the raw EcoMate value (attribute-value ids) which the Woo
        // mapper ignores, so the override would "succeed" while changing
        // nothing remotely.
        const overridePayload: Record<string, unknown> = {
          sku: (product as any).sku ?? undefined,
          [field]: (ecoFields as any)[field],
          __externalId: mapping.externalId,
        };
        if (field === 'variantAttributes' && product.type === 'variable') {
          const decorated = await this.withVariantAttributeNames(
            product,
            ((ecoFields as any).variants as any[]) ?? [],
          );
          const defs = variantAttributeDefsFromDecorated(decorated);
          if (defs.length > 0) overridePayload.__variantAttributeDefs = defs;
        }
        await provider.upsertProduct(storeWithSecrets, overridePayload as any, [
          field,
        ]);
        const ecoHash = hashFieldValue((ecoFields as any)[field]);
        await this.upsertFieldState(storeId, productId, field, {
          ownership: 'ECOMATE',
          baselineHash: ecoHash,
          externalHash: ecoHash,
          externalValue: null,
          evidence:
            caps.externalEditsDetectable === 'plugin' ? 'PLUGIN' : 'INFERRED',
          lastPushedAt: new Date(),
        });
        await this.auditOverride(
          storeId,
          productId,
          field,
          'reset',
          actorId,
          prevExternal,
          prevBaseline,
        );
        results.push({ field, ok: true });
      }
    }
    return { storeId, productId, mode, actor: actorId ?? null, results };
  }

  private async auditOverride(
    storeId: string,
    productId: string,
    field: string,
    action: string,
    actorId: string | undefined,
    prevExternal: string | null,
    prevBaseline: string | null,
  ) {
    // Awaited audit write (never swallowed — §4.2): SyncRunItem on an
    // ad-hoc run so every override is traceable.
    const reason = `override:${action} actor=${actorId ?? 'unknown'} prevExternal=${prevExternal ?? 'null'} prevBaseline=${prevBaseline ?? 'null'}`;
    const d = this.drizzle();
    if (d) {
      // Run + item in ONE tx (Prisma: two autocommits).
      await d.repository.auditOverride(d.tenantId, {
        storeId,
        productId,
        field,
        auditLevel: matrixRowFor(field)?.audit ?? 'F',
        reason,
        actorId,
      });
      return;
    }
    const run = await this.prisma.syncRun.create({
      data: {
        scope: 'PRODUCT' as any,
        triggerType: 'MANUAL' as any,
        storeId,
        initiatedById: actorId,
        status: 'SUCCESS' as any,
        finishedAt: new Date(),
      },
    });
    await this.prisma.syncRunItem.create({
      data: {
        runId: run.id,
        storeId,
        productId,
        objectType: 'PRODUCT' as any,
        status: 'SUCCESS' as any,
        field,
        auditLevel: matrixRowFor(field)?.audit ?? 'F',
        reason,
      },
    });
  }

  // ── Publication (§8.8) ─────────────────────────────────────────────

  async syncPublication(
    storeId: string,
    provider: any,
    storeWithSecrets: any,
    product: any,
    mapping: any,
    runId: string,
  ) {
    if (!mapping) return;
    const view = await this.distribution.getAvailability(product.id);
    const row = view.stores.find((s: any) => s.storeId === storeId);
    const state = row && row.effective ? 'published' : 'draft';
    // Assignment OFF / unpublish → draft, NEVER delete. Mapping retained.
    await provider.setPublication(
      storeWithSecrets,
      { providerId: mapping.externalId },
      state,
    );
    await this.upsertFieldState(storeId, product.id, 'publicationState', {
      ownership: 'ECOMATE',
      baselineHash: sha(state),
      externalHash: sha(state),
      externalValue: null,
      evidence: 'INFERRED',
      lastPushedAt: new Date(),
    });
    await this.runs.recordItem(runId, {
      storeId,
      productId: product.id,
      objectType: 'PUBLICATION',
      externalObjectId: mapping.externalId,
      status: 'SUCCESS',
      reason: `publication → ${state}`,
      auditLevel: 'G',
    });
  }

  /** Capability-gated deletion — reachable ONLY from the hard-delete path (BR-09). */
  async deleteRemote(
    storeId: string,
    productId: string,
  ): Promise<{ deleted: boolean; reason: string }> {
    const store = await this.requireStore(storeId);
    const provider = this.registry.providerFor(store);
    const mapping = await this.mappingFor(storeId, productId);
    if (!mapping) return { deleted: false, reason: 'not-mapped' };
    if ((provider.declaredCapabilities as any).delete !== true) {
      await this.runs.upsertIssue({
        storeId,
        code: 'MANUAL_ACTION_REQUIRED',
        objectType: 'DELETION',
        objectKey: `product:${productId}`,
        productId,
        message:
          'This provider cannot delete remotely: remove the product manually in the store admin.',
      });
      return {
        deleted: false,
        reason: 'delete:false → retained + MANUAL_ACTION_REQUIRED (BR-09)',
      };
    }
    const storeWithSecrets = await this.storeWithSecrets(store);
    const res = await provider.deleteProduct(storeWithSecrets, {
      providerId: mapping.externalId,
    });
    if (res.ok) {
      const d = this.drizzle();
      if (d) await d.repository.deleteProductMapping(d.tenantId, mapping.id);
      else
        await this.prisma.storeProductMapping.delete({
          where: { id: mapping.id },
        });
      return { deleted: true, reason: 'deleted' };
    }
    await this.runs.upsertIssue({
      storeId,
      code: 'EXTERNAL_DELETE_FAILED',
      objectType: 'DELETION',
      objectKey: `product:${productId}`,
      productId,
      message: `Remote delete failed: ${res.reason ?? 'unknown'}`,
    });
    return { deleted: false, reason: res.reason ?? 'failed' };
  }

  /**
   * P1 SKU probe (G-9 adopt warning): does the remote store already hold
   * a product with this SKU? Reuses the first-contact adopt probe
   * (findPreexistingBySku — store load + NATIVE reject + provider +
   * secrets), so the probe and the push agree on what "exists" means.
   * Never throws for a probe failure: a provider error (or a provider
   * without findBySku) reads as "not found" — the push itself still
   * adopts safely at sync time. Store validation still throws (404/400).
   */
  async findRemoteBySku(
    storeId: string,
    sku: string,
  ): Promise<{ exists: boolean; externalId?: string }> {
    const store = await this.requireStore(storeId);
    if (store.kind === 'NATIVE')
      throw new BadRequestException('NATIVE is never a sync target (BR-20)');
    const provider = this.registry.providerFor(store);
    const storeWithSecrets = await this.storeWithSecrets(store);
    let found: { providerId: string } | null = null;
    try {
      found = await this.findPreexistingBySku(provider, storeWithSecrets, sku);
    } catch (err) {
      // Defense in depth (findPreexistingBySku already swallows provider
      // errors): a probe failure must never fail the dialog.
      this.logger.warn(
        `SKU probe failed for store ${storeId} sku ${sku} — treating as not found: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { exists: false };
    }
    if (!found) return { exists: false };
    return { exists: true, externalId: found.providerId };
  }

  // ── Internals ─────────────────────────────────────────────────────

  private capabilityAllows(
    caps: any,
    capability: string,
    fieldKey: string,
  ): boolean {
    if (capability === 'products' || capability === 'variations') return true;
    if (capability === 'costPrice') return true; // gated per-row (BR-23 info row)
    if (typeof caps[capability] === 'boolean') return caps[capability] === true;
    return true;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async requireStore(storeId: string): Promise<any> {
    // Packet32-B ('stores.product-sync', flag OFF): non-secret
    // scalars + settings subkeys only; same 404 either path.
    const d = this.drizzle();
    const store = d
      ? await d.repository.requireStoreRow(d.tenantId, storeId)
      : await this.prisma.store.findUnique({ where: { id: storeId } });
    if (!store) throw new NotFoundException('Store not found');
    return store;
  }

  private async storeWithSecrets(store: any) {
    if (this.stores) {
      try {
        return await this.stores.storeWithSecrets(store.id);
      } catch {
        // fall through to settings-only shape (tests / missing credentials)
      }
    }
    // Packet32-B: flag-ON the dead credential read (result was
    // always voided) is skipped — secrets are never selected
    // on the Drizzle path; settings already carry only the
    // non-secret subkeys requireStoreRow reconstructed.
    if (!this.drizzle()) {
      const creds = await this.prisma.storeCredential.findMany({
        where: { storeId: store.id },
        orderBy: { createdAt: 'desc' },
      });
      void creds;
    }
    return {
      id: store.id,
      kind: store.kind,
      settings: (store.settings as any) ?? {},
      secrets: {},
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async loadProduct(productId: string): Promise<any> {
    // Packet32-B ('stores.product-sync', flag OFF): deep-include
    // twin in one tenant-predicated read tx (repo header).
    const d = this.drizzle();
    if (d) return d.repository.loadProductDeep(d.tenantId, productId);
    return this.prisma.product.findUnique({
      where: { id: productId },
      include: {
        variants: { include: { attributeValues: true } },
        brand: true,
        productTags: true,
        // Bridge extension §6: size chart resolution product → category →
        // multi-categories (custom_fields.size_chart on bridge pushes).
        sizeChart: true,
        category: { select: { sizeChart: true } },
        productCategories: {
          include: { category: { select: { sizeChart: true } } },
        },
      },
    });
  }

  private async withVariantAttributeNames(
    product: any,
    payload: any[],
  ): Promise<any[]> {
    const locals: any[] = product.variants ?? [];
    const ids = new Set<string>();
    for (const v of locals) {
      for (const av of v.attributeValues ?? []) {
        if (av?.attributeValueId) ids.add(av.attributeValueId);
      }
    }
    if (ids.size === 0 || payload.length === 0) return payload;
    const d = this.drizzle();
    const byId = d
      ? new Map(
          (await d.repository.attributeValueNames(d.tenantId, [...ids])).map(
            (r) => [
              r.id,
              { name: r.attributeName ?? undefined, value: r.value },
            ],
          ),
        )
      : new Map(
          (
            (await this.prisma.attributeValue.findMany({
              where: { id: { in: [...ids] } },
              include: { attribute: true },
            })) as any[]
          ).map((r: any) => [
            r.id,
            { name: r.attribute?.name, value: r.value },
          ]),
        );
    const attrsBySku = new Map<string, Record<string, string>>();
    for (const v of locals) {
      const obj: Record<string, string> = {};
      for (const av of v.attributeValues ?? []) {
        const m = byId.get(av.attributeValueId);
        if (m?.name) obj[m.name] = m.value ?? '';
      }
      if (v.sku) attrsBySku.set(v.sku, obj);
    }
    return payload.map((p: any) => ({
      ...p,
      attributes: attrsBySku.get(p.sku) ?? {},
    }));
  }

  private async findPreexistingBySku(
    provider: any,
    storeWithSecrets: any,
    sku: string,
  ): Promise<{ providerId: string } | null> {
    // Provider-agnostic first-contact probe: adapters expose lookup via
    // upsert idempotency, but an explicit read keeps adopt semantics loud.
    // WooCommerce implements `findBySku`; others return null → normal create.
    // Shape-validated: only `{ providerId: string }` counts (the Fake's
    // introspection helper shares the name with a different signature).
    if (typeof provider.findBySku !== 'function') return null;
    try {
      const found = await provider.findBySku(storeWithSecrets, sku);
      if (found && typeof found.providerId === 'string') return found;
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Resolve a tenant categoryId to the remote term id the provider
   * expects. Ensures the category path first (creating the
   * StoreCategoryMapping), then reads the mapping back — the returned
   * ref of ensurePath is not trusted here, because on a partial failure
   * it can carry a PARENT term id, which would mis-assign the product.
   * Returns the mapped externalTermId, or null when uncategorized /
   * unmapped / ensure failed. Never throws: an unresolvable category
   * pushes uncategorized instead of failing the whole product.
   */
  private async resolvePushCategoryId(
    store: { id: string },
    provider: any,
    storeWithSecrets: any,
    categoryId: string,
    runId?: string,
  ): Promise<string | null> {
    try {
      await this.categories.ensurePath(
        store,
        provider,
        storeWithSecrets,
        categoryId,
        runId,
      );
    } catch (err) {
      this.logger.warn(`Category ensure failed (non-blocking): ${err}`);
      return null;
    }
    const d = this.drizzle();
    if (d)
      return d.repository.categoryExternalTermId(
        d.tenantId,
        store.id,
        categoryId,
      );
    const mapping = await this.prisma.storeCategoryMapping.findUnique({
      where: { storeId_categoryId: { storeId: store.id, categoryId } },
    });
    return mapping?.externalTermId ?? null;
  }

  /** BR-05: adopt pre-existing external values as the baseline. */
  private async adoptExisting(
    storeId: string,
    productId: string,
    provider: any,
    storeWithSecrets: any,
    preexisting: { providerId: string },
    ecoFields: Record<string, unknown>,
    fieldKeys: string[],
  ) {
    const external = await provider
      .readProductFields(storeWithSecrets, preexisting, fieldKeys)
      .catch(() => ({}));
    const ecoHashes: Record<string, string> = {};
    for (const f of fieldKeys)
      ecoHashes[f] = hashFieldValue((ecoFields as any)[f]);
    const adoptWrites: Array<{ field: string; data: FieldStateData }> = [];
    for (const f of fieldKeys) {
      const extHash = (external as any)[f]?.hash as string | undefined;
      if (!extHash) continue;
      const decided = this.ownership.adoptExisting({
        ecoMateHash: ecoHashes[f],
        externalHash: extHash,
      });
      adoptWrites.push({
        field: f,
        data: {
          ownership: decided.ownership,
          baselineHash: decided.baselineHash,
          externalHash: decided.externalHash,
          ecoMateHashAtRebase: decided.ecoMateHashAtRebase,
          externalValue:
            decided.ownership === 'EXTERNAL'
              ? (external as any)[f]?.value
              : null,
          evidence:
            provider.declaredCapabilities.externalEditsDetectable === 'plugin'
              ? 'PLUGIN'
              : 'INFERRED',
        },
      });
    }
    await this.upsertFieldStates(storeId, productId, adoptWrites);
    const d = this.drizzle();
    if (d) {
      await d.repository.createProductMapping(d.tenantId, {
        storeId,
        productId,
        externalId: preexisting.providerId,
      });
    } else {
      await this.prisma.storeProductMapping.create({
        data: { storeId, productId, externalId: preexisting.providerId },
      });
    }
    // No kick here: syncProduct kicks once after syncVariants (variant
    // mappings must exist first) — see `mappingFresh` below.
  }

  private async syncMedia(
    storeId: string,
    provider: any,
    storeWithSecrets: any,
    images: string[],
    runId: string,
    productId: string,
  ) {
    if (provider.declaredCapabilities.media !== true) return;
    if (!Array.isArray(images) || images.length === 0) return;
    // One batched mapping read for all images (was one findUnique per
    // image). Duplicate srcs collapse to one unmapped entry — the
    // sequential form would have tried to create the same mapping
    // twice and thrown on the unique.
    const uniqueImages = [...new Set(images)];
    const dMedia = this.drizzle();
    const mediaDelegate = this.prisma.storeMediaMapping as any;
    const mappedRows = dMedia
      ? (
          await dMedia.repository.mediaMappedKeys(
            dMedia.tenantId,
            storeId,
            uniqueImages,
          )
        ).map((mediaKey) => ({ mediaKey }))
      : typeof mediaDelegate.findMany === 'function'
        ? await mediaDelegate.findMany({
            where: { storeId, mediaKey: { in: uniqueImages } },
            select: { mediaKey: true },
          })
        : null;
    const mappedKeys = mappedRows
      ? new Set((mappedRows as any[]).map((r: any) => r.mediaKey))
      : null;
    const unmapped: { src: string; hash: string }[] = [];
    for (const src of uniqueImages) {
      if (mappedKeys) {
        if (!mappedKeys.has(src)) unmapped.push({ src, hash: sha(src) });
      } else {
        // Delegate without findMany (unit-spec stubs): per-image read.
        const existing = await this.prisma.storeMediaMapping.findUnique({
          where: { storeId_mediaKey: { storeId, mediaKey: src } },
        });
        if (!existing) unmapped.push({ src, hash: sha(src) });
      }
    }
    // Never re-upload mapped media: only unmapped sources hit the provider.
    if (unmapped.length === 0) return;
    const refs = await provider.ensureMedia(storeWithSecrets, unmapped as any);
    const mediaItems: SyncRunItemInput[] = [];
    const mediaCreates: Array<{ mediaKey: string; externalId: string }> = [];
    for (const item of unmapped) {
      const ref = refs.get(item.src);
      if (!ref) continue;
      if (dMedia) {
        mediaCreates.push({ mediaKey: item.src, externalId: ref.providerId });
      } else {
        await this.prisma.storeMediaMapping.create({
          data: { storeId, mediaKey: item.src, externalId: ref.providerId },
        });
      }
      mediaItems.push({
        storeId,
        productId,
        objectType: 'MEDIA',
        externalObjectId: ref.providerId,
        status: 'SUCCESS',
        reason: `media ensured ${item.src}`,
        auditLevel: 'F',
      });
    }
    if (dMedia && mediaCreates.length > 0) {
      await dMedia.repository.createMediaMappings(
        dMedia.tenantId,
        storeId,
        mediaCreates,
      );
    }
    await this.runs.recordItems(runId, mediaItems);
  }

  private async syncVariants(
    storeId: string,
    provider: any,
    storeWithSecrets: any,
    product: any,
    mapping: any,
    runId: string,
    variantImageBySku?: Map<string, string>,
  ) {
    const variants = product.variants ?? [];
    if (product.type !== 'variable' || variants.length === 0 || !mapping)
      return;
    if (provider.declaredCapabilities.variations !== true) return;
    // V1 (Phase 1): re-attach the remote variation id for already-mapped
    // variants so the provider UPDATES (PUT) instead of POSTing a duplicate
    // variation on every push. Woo's upsertVariants has no SKU fallback —
    // without __externalVariantId each push creates a NEW remote variation
    // and the mapping upsert below overwrites the mapping with the
    // duplicate's id. Shopify/Custom prefer the id too (their SKU match is
    // the fallback). Only genuinely-unmapped variants are created.
    const dVariants = this.drizzle();
    const existing = dVariants
      ? await dVariants.repository.variantMappings(
          dVariants.tenantId,
          storeId,
          variants.map((v: any) => v.id),
        )
      : await this.prisma.storeVariantMapping.findMany({
          where: { storeId, variantId: { in: variants.map((v: any) => v.id) } },
        });
    const externalByVariantId = new Map(
      (existing as any[]).map((m: any) => [m.variantId, m.externalId]),
    );
    // Stored variant-image identity (Shopify): the remote image id +
    // source-src hash from the last attach. Providers whose CDN
    // rewrites srcs reuse the id while the hash matches instead of
    // uploading a duplicate image on every push.
    const imageIdentityByVariantId = new Map(
      (existing as any[])
        .filter((m: any) => m.externalImageId && m.imageSrcHash)
        .map((m: any) => [
          m.variantId,
          { externalImageId: m.externalImageId, imageSrcHash: m.imageSrcHash },
        ]),
    );
    const payload = await this.withVariantAttributeNames(
      product,
      variants.map((v: any) => ({
        sku: v.sku,
        price:
          v.price !== null && v.price !== undefined
            ? String(v.price)
            : undefined,
        salePrice:
          v.salePrice !== null && v.salePrice !== undefined
            ? String(v.salePrice)
            : undefined,
        isActive: v.isActive,
        // GAP 3: the PushMediaService-verified absolute image URL for
        // this variant (or nothing — a dropped/unset image means the
        // variation pushes without one). withVariantAttributeNames
        // spreads entries, so this survives decoration below.
        ...(variantImageBySku?.get(v.sku)
          ? { image: variantImageBySku.get(v.sku) }
          : {}),
        ...(externalByVariantId.get(v.id)
          ? { __externalVariantId: externalByVariantId.get(v.id) }
          : {}),
        ...(imageIdentityByVariantId.has(v.id)
          ? {
              __externalImageId: imageIdentityByVariantId.get(v.id)!
                .externalImageId,
              __imageSrcHash: imageIdentityByVariantId.get(v.id)!.imageSrcHash,
            }
          : {}),
      })),
    );
    const refs = await provider.upsertVariants(
      storeWithSecrets,
      { providerId: mapping.externalId },
      payload,
    );
    const variantMappingWrites: any[] = [];
    for (const v of variants) {
      const ref = refs.get(v.sku);
      if (!ref) continue;
      // Persist the variant-image identity the provider attached (if
      // any) so the next push can reuse it; absent = keep the stored
      // identity (a dropped image this run must not erase it).
      const imageIdentity =
        ref.externalImageId && ref.imageSrcHash
          ? {
              externalImageId: ref.externalImageId,
              imageSrcHash: ref.imageSrcHash,
            }
          : {};
      variantMappingWrites.push({
        where: { storeId_variantId: { storeId, variantId: v.id } },
        create: {
          storeId,
          productId: product.id,
          variantId: v.id,
          externalId: ref.providerId,
          ...imageIdentity,
        },
        update: { externalId: ref.providerId, ...imageIdentity },
      });
    }
    // One transaction for all variant mappings (was one round trip per
    // variant). Distinct (storeId, variantId) keys — no interdependence;
    // a failure rolls the batch back and the next sync re-upserts from
    // the provider refs, so no mapping is silently half-written.
    if (dVariants) {
      await dVariants.repository.upsertVariantMappings(
        dVariants.tenantId,
        variantMappingWrites.map((args: any) => ({
          storeId: args.create.storeId,
          productId: args.create.productId,
          variantId: args.create.variantId,
          externalId: args.create.externalId,
          externalImageId: args.create.externalImageId,
          imageSrcHash: args.create.imageSrcHash,
        })),
      );
    } else {
      await this.batchWrites(
        variantMappingWrites.map(
          (args) => () => this.prisma.storeVariantMapping.upsert(args),
        ),
      );
    }
    await this.runs.recordItem(runId, {
      storeId,
      productId: product.id,
      objectType: 'VARIANT',
      externalObjectId: mapping.externalId,
      status: 'SUCCESS',
      reason: `variants synced: ${variants.length}`,
      auditLevel: 'F',
    });
    // Removal per variantDelete: local variants missing remotely are out of
    // scope for P4's push direction; remote extras are never auto-deleted
    // unless the capability allows explicit removal (WC deletes).
    void provider.declaredCapabilities.variantDelete;
  }

  private async upsertFieldState(
    storeId: string,
    productId: string,
    field: string,
    data: FieldStateData,
  ) {
    const d = this.drizzle();
    if (d) {
      await d.repository.upsertFieldStates(d.tenantId, storeId, productId, [
        { field, ...data },
      ]);
      return;
    }
    await this.prisma.productStoreFieldState.upsert(
      this.fieldStateUpsertArgs(storeId, productId, field, data),
    );
  }

  /**
   * Batch form (Round 3): one $transaction for a whole product's
   * field-state upserts instead of ~24 sequential round trips. The
   * upsert args are byte-identical to the single form (same
   * externalValue undefined-keep / null-clear semantics, ownership
   * written verbatim — BR-26), so the no-steal rule cannot flip in
   * batching. Duplicate fields collapse last-wins, matching the
   * sequential form's final state. A raw INSERT … ON CONFLICT was
   * rejected: externalValue's undefined-keep vs DbNull-clear plus
   * Prisma-managed id/updatedAt make the SQL form easy to get subtly
   * wrong; the transaction batch is the audit's safe first step.
   */
  private async upsertFieldStates(
    storeId: string,
    productId: string,
    writes: Array<{ field: string; data: FieldStateData }>,
  ) {
    if (writes.length === 0) return;
    const d = this.drizzle();
    if (d) {
      await d.repository.upsertFieldStates(
        d.tenantId,
        storeId,
        productId,
        writes.map((w) => ({ field: w.field, ...w.data })),
      );
      return;
    }
    const byField = new Map<string, FieldStateData>();
    for (const w of writes) byField.set(w.field, w.data);
    await this.batchWrites(
      [...byField.entries()].map(
        ([field, data]) =>
          () =>
            this.prisma.productStoreFieldState.upsert(
              this.fieldStateUpsertArgs(storeId, productId, field, data),
            ),
      ),
    );
  }

  /**
   * Run independent Prisma writes as one batch transaction. Falls back
   * to sequential execution only when $transaction is absent
   * (unit-spec stubs; production Prisma always has it). Thunks, not
   * promises, so the fallback never pre-executes a write.
   */
  private async batchWrites(writes: Array<() => Promise<unknown>>) {
    if (writes.length === 0) return;
    const prisma = this.prisma as any;
    if (typeof prisma.$transaction === 'function') {
      await prisma.$transaction(writes.map((w) => w()));
    } else {
      for (const w of writes) await w();
    }
  }

  private fieldStateUpsertArgs(
    storeId: string,
    productId: string,
    field: string,
    data: FieldStateData,
  ) {
    // externalValue semantics: undefined = snapshot carried no value,
    // keep whatever was recorded; null = clear (EcoMate value pushed /
    // adopted equal); anything else = the drifted external value.
    const externalValue =
      data.externalValue === undefined
        ? undefined
        : data.externalValue === null
          ? Prisma.DbNull
          : (data.externalValue as any);
    return {
      where: { storeId_productId_field: { storeId, productId, field } },
      create: {
        storeId,
        productId,
        field,
        ownership: data.ownership as any,
        baselineHash: data.baselineHash,
        externalHash: data.externalHash,
        ...(externalValue !== undefined ? { externalValue } : {}),
        ecoMateHashAtRebase: data.ecoMateHashAtRebase,
        evidence: (data.evidence as any) ?? 'INFERRED',
        lastPushedAt: data.lastPushedAt,
      } as any,
      // BR-26: sync NEVER resolves — ownership from the decision is written
      // verbatim; no upsert here may flip EXTERNAL/CONFLICT back to ECOMATE
      // except via the PUSH path that just proved the remote write.
      update: {
        ownership: data.ownership as any,
        baselineHash: data.baselineHash,
        externalHash: data.externalHash,
        ...(externalValue !== undefined ? { externalValue } : {}),
        ecoMateHashAtRebase: data.ecoMateHashAtRebase,
        evidence: (data.evidence as any) ?? 'INFERRED',
        lastPushedAt: data.lastPushedAt,
      } as any,
    };
  }

  /** Retry helper: 30s→6h ladder, 5 attempts → DEAD + issue (§8.1). */
  nextRetry(attemptNo: number): Date | null {
    if (attemptNo >= MAX_SYNC_ATTEMPTS) return null;
    const delay =
      RETRY_BACKOFF_MS[Math.min(attemptNo - 1, RETRY_BACKOFF_MS.length - 1)];
    return new Date(Date.now() + (delay ?? 30_000));
  }

  classifyForIssue(err: unknown) {
    return classifyProviderError(err);
  }
}

// Re-export for specs.
export { MAX_SYNC_ATTEMPTS, RETRY_BACKOFF_MS };
export const __test__ = { sha };
