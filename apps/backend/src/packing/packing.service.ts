import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Inject,
  Optional,
  forwardRef,
  Logger,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import {
  PackingDrizzleRepository,
  selectPackingReads,
  selectPackingWrites,
} from './packing-drizzle.repository';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { OrdersService } from '../orders/orders.service';
import { orderRecipientPhone } from '../orders/order-recipient';
import { startOfDhakaDay } from '../common/utils/dhaka-time';
import { isOrderReference } from './packing-scan';
import type { VerificationMode } from './dto/packing.dto';
import { TenantEventsService } from '../realtime/tenant-events.service';
import { publishTenantTopics } from '../realtime/publish-tenant-topic';

export const PACKING_QUEUE_PAGE_SIZE = 100;

/**
 * Everything the packing workspace needs to render one order.
 *
 * `items.product` is the canonical catalog source: it carries the full
 * variant + attribute tree used for color-sibling image resolution.
 * `variant.product` is fetched as scalars only — including the whole tree
 * there repeated the same product/variants/attributes per line, doubling both
 * query cost and payload for no extra information.
 *
 * Shared by `getQueue` and `getOrderDetail` so a single order renders
 * identically to one inside the queue page.
 */
const QUEUE_ORDER_INCLUDE = {
  items: {
    include: {
      product: {
        include: {
          variants: {
            include: {
              attributeValues: {
                include: {
                  attributeValue: {
                    include: { attribute: { select: { name: true } } },
                  },
                },
              },
            },
          },
        },
      },
      variant: {
        include: {
          product: {
            select: { id: true, name: true, images: true },
          },
          attributeValues: {
            include: {
              attributeValue: {
                include: { attribute: { select: { name: true } } },
              },
            },
          },
        },
      },
    },
  },
  packingLock: {
    include: {
      packer: {
        select: { id: true, firstName: true, lastName: true },
      },
    },
  },
  status: { select: { id: true, name: true, color: true } },
} as const;

/** Resolve an image URL from either a plain string or an object form. */
function resolveImage(img: any): string | null {
  if (typeof img === 'string') return img.trim() || null;
  if (img && typeof img === 'object') {
    return (
      (typeof img.url === 'string' && img.url.trim()) ||
      (typeof img.path === 'string' && img.path.trim()) ||
      null
    );
  }
  return null;
}

/** First non-empty image in a list. */
function firstOf(list: any): string | null {
  if (!Array.isArray(list) || list.length === 0) return null;
  for (const entry of list) {
    const resolved = resolveImage(entry);
    if (resolved) return resolved;
  }
  return null;
}

function slimAttrs(avs: any[]) {
  return avs.map((av: any) => ({
    attributeValue: av?.attributeValue
      ? {
          value: av.attributeValue.value ?? null,
          hexCode: av.attributeValue.hexCode ?? null,
          attribute: { name: av.attributeValue.attribute?.name ?? null },
        }
      : null,
  }));
}

function slimVariant(v: any) {
  return {
    id: v?.id ?? null,
    image: typeof v?.image === 'string' ? v.image : null,
    images: v?.images ?? null,
    attributeValues: slimAttrs(v?.attributeValues ?? []),
  };
}

@Injectable()
export class PackingService {
  private readonly logger = new Logger(PackingService.name);
  private readonly LOCK_DURATION_MS = 30 * 60 * 1000;

  private readonly drizzleReads?: PackingDrizzleRepository;
  /** WS-first (ADR-010): packing invalidation after a committed write;
   * dashboard co-publish only when order status (pipeline KPI) moved. */
  private publishPacking(action: string, orderId: string, dashboard = false): void {
    publishTenantTopics(
      this.tenantEvents,
      dashboard ? ['packing', 'dashboard'] : ['packing'],
      { action, orderId },
    );
  }

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => OrdersService))
    private readonly ordersService: OrdersService,
    // Drizzle read path (packet12-C, 'packing.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
    // WS-first topic publisher (ADR-010). Optional so unit constructions
    // without RealtimeModule keep working; publish is fail-closed.
    @Optional() private readonly tenantEvents?: TenantEventsService,
  ) {
    this.drizzleReads = database
      ? new PackingDrizzleRepository(database)
      : undefined;
  }
  private drizzleRead() {
    return selectPackingReads(this.flags, this.drizzleReads);
  }
  /** Packet18-E 'packing.writes' (flag OFF; markDone/markHold pinned Prisma). */
  private drizzleWrite() {
    return selectPackingWrites(this.flags, this.drizzleReads);
  }

  /**
   * Deletes locks whose lease has elapsed. Only `openOrder` ever overwrote a
   * lock row, so an order that was locked and then abandoned stayed flagged as
   * "being packed" in the queue forever, with no way for anyone to clear it.
   * Best-effort: a failure here must never break the queue.
   */
  private async pruneExpiredLocks() {
    try {
      const dw = this.drizzleWrite();
      if (dw) {
        await dw.repository.pruneExpiredLocks(dw.tenantId, new Date());
        return;
      }
      await this.prisma.packingLock.deleteMany({
        where: { expiresAt: { not: null, lt: new Date() } },
      });
    } catch (err) {
      this.logger.warn(`Failed to prune expired packing locks: ${err}`);
    }
  }

  async getQueue(search?: string) {
    await this.pruneExpiredLocks();
    const dQueue = this.drizzleRead();
    if (dQueue) {
      const result = await dQueue.repository.queue(
        dQueue.tenantId,
        search,
        PACKING_QUEUE_PAGE_SIZE,
      );
      if (!result) throw new NotFoundException('Required statuses not found');
      return this.buildQueueResult(result.orders, result.total);
    }
    // Packet49-G shadow dual-read (packing.reads), OFF default;
    // lock/scan/mark writes never shadowed. Null = missing
    // statuses sentinel compared both sides, throw after.
    const prismaRead = async () => {
      const confirmedStatus = await this.prisma.orderStatus.findFirst({
        where: { name: 'Confirmed' },
      });
      const holdStatus = await this.prisma.orderStatus.findFirst({
        where: { name: 'Packing Hold' },
      });
      if (!confirmedStatus || !holdStatus) return null;

      const where: any = {
        trashedAt: null,
        statusId: { in: [confirmedStatus.id, holdStatus.id] },
      };
      if (search) {
        where.OR = [
          { displayId: { contains: search, mode: 'insensitive' } },
          { guestName: { contains: search, mode: 'insensitive' } },
          { guestPhone: { contains: search, mode: 'insensitive' } },
        ];
      }

      // The queue is capped so a single 15s poll can never ship the whole
      // Confirmed+Packing-Hold backlog to every packer kiosk. The cap is NOT a
      // filter: `total` counts everything matching `where`, so the client can tell
      // the packer that more orders exist than are loaded instead of silently
      // stranding the ones past the limit.
      const [orders, total] = await Promise.all([
        this.prisma.order.findMany({
          where,
          include: QUEUE_ORDER_INCLUDE,
          // Oldest-first: packing works the front of the backlog.
          orderBy: { createdAt: 'asc' },
          take: PACKING_QUEUE_PAGE_SIZE,
        }),
        this.prisma.order.count({ where }),
      ]);

      return this.buildQueueResult(orders, total);
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const result = await (shadowReadOrNull(
      this.shadow,
      'packing.reads',
      tenantId,
      prismaRead,
      repo && tenantId
        ? async () => {
            const r = await repo.queue(
              tenantId,
              search,
              PACKING_QUEUE_PAGE_SIZE,
            );
            return r ? this.buildQueueResult(r.orders, r.total) : null;
          }
        : null,
    ) ?? prismaRead());
    if (!result) throw new NotFoundException('Required statuses not found');
    return result;
  }

  private buildQueueResult(orders: any[], total: number) {
    // Canonical photo catalog: compact per-product variant/attribute data used
    // by the shared admin image resolver (lib/product-image.ts) to apply the
    // variant -> color-sibling -> product hierarchy client-side. Deduplicated
    // across the whole queue to keep the payload slim.
    const photoCatalog: Record<
      string,
      {
        images: unknown;
        variants: {
          id: string | null;
          image: string | null;
          images: unknown;
          attributeValues: {
            attributeValue: {
              value: string | null;
              hexCode: string | null;
              attribute: { name: string | null };
            } | null;
          }[];
        }[];
      }
    > = {};

    // The catalog is accumulated across every order in the page, but it is a
    // shared, de-duplicated structure — it is returned ONCE at the top level
    // instead of being attached by reference to each order (which serialized
    // the whole catalog once per order, i.e. O(orders x catalogSize)).
    const mappedOrders = orders.map((o) => {
      for (const i of o.items) {
        this.buildCatalogEntry(
          photoCatalog,
          i.product ?? i.variant?.product ?? null,
          i.variant ?? null,
        );
      }
      return this.mapQueueOrder(o);
    });

    return { orders: mappedOrders, photoCatalog, total };
  }

  /**
   * Adds one product to the shared photo catalog, deduplicated by product id.
   */
  private buildCatalogEntry(
    photoCatalog: Record<string, any>,
    product: any,
    variant: any,
  ) {
    if (!product?.id || photoCatalog[product.id]) return;
    // `product.variants` is only populated on the canonical `item.product`
    // branch; `item.variant.product` is a scalar select. When only the variant
    // itself is available, seed the entry with it so the line can still resolve
    // its own image.
    photoCatalog[product.id] = {
      images: product.images ?? null,
      variants: (product.variants ?? []).map(slimVariant),
    };
    if (!photoCatalog[product.id].variants.length && variant?.id) {
      photoCatalog[product.id].variants.push(slimVariant(variant));
    }
  }

  /** Maps a Prisma order row (see QUEUE_ORDER_INCLUDE) to the queue shape. */
  private mapQueueOrder(o: any) {
    // D-A: queue customer comes from the order snapshot, never the profile.
    // Null when the order carries no identity at all (matches legacy shape).
    const queueName =
      [o.customerFirstName, o.customerLastName]
        .filter(Boolean)
        .join(' ')
        .trim() ||
      o.guestName ||
      null;
    const queuePhone = orderRecipientPhone(o) || null;
    return {
      id: o.id,
      displayId: o.displayId,
      customer:
        !queueName && !queuePhone
          ? null
          : {
              ...(o.customerId ? { id: o.customerId } : {}),
              ...(queueName ? { name: queueName } : {}),
              ...(queuePhone ? { phone: queuePhone } : {}),
            },
      items: (o.items ?? []).map((i: any) => {
        const product = i.product ?? i.variant?.product ?? null;
        const variant = i.variant ?? null;
        const variantAttrs = variant?.attributeValues
          ? variant.attributeValues
              .map((av: any) => av.attributeValue?.value)
              .filter(Boolean)
              .join(' / ')
          : '';
        const variantImage =
          resolveImage(variant?.image) || firstOf(variant?.images);
        // Parent product image — used when the variant has no image of its own
        // (e.g. size-only variations) or the variant image is broken.
        const productImage = firstOf(product?.images);
        return {
          id: i.id,
          productId: i.productId ?? product?.id ?? null,
          variantId: i.variantId ?? null,
          // Manual lines (Workstream C) have no product — fall back to the
          // line's name snapshot instead of "Unknown".
          productName:
            product?.name ??
            ((i as any).isManual ? (i as any).manualName : null) ??
            'Unknown',
          isManual: !!(i as any).isManual,
          manualName: (i as any).manualName ?? null,
          variantName: variantAttrs || '',
          sku: variant?.sku ?? '',
          quantity: i.quantity,
          image: variantImage || productImage,
          fallbackImage: productImage,
        };
      }),
      totalItems: (o.items ?? []).reduce(
        (sum: number, i: any) => sum + i.quantity,
        0,
      ),
      packingLock: o.packingLock
        ? {
            packerId: o.packingLock.packerId,
            packerName: `${o.packingLock.packer.firstName} ${o.packingLock.packer.lastName}`,
            startedAt: o.packingLock.startedAt,
            expiresAt: o.packingLock.expiresAt,
          }
        : null,
      statusName: o.status.name,
      statusColor: o.status.color,
      createdAt: o.createdAt,
    };
  }

  /**
   * Full detail for a single order, in exactly the same shape `getQueue`
   * returns. Used when a packer opens an order by scanning/typing that is
   * legitimately beyond the capped queue page — without it they would get an
   * empty item list.
   */
  async getOrderDetail(orderId: string) {
    const dDetail = this.drizzleRead();
    if (dDetail) {
      const { statusesFound, order } = await dDetail.repository.orderDetail(
        dDetail.tenantId,
        orderId,
      );
      if (!statusesFound)
        throw new NotFoundException('Required statuses not found');
      if (!order) return null;
      const photoCatalog: Record<string, any> = {};
      for (const i of order.items) {
        this.buildCatalogEntry(
          photoCatalog,
          i.product ?? i.variant?.product ?? null,
          i.variant ?? null,
        );
      }
      return { orders: [this.mapQueueOrder(order)], photoCatalog };
    }
    const assembleDetail = (order: any) => {
      if (!order) return null;
      const photoCatalog: Record<string, any> = {};
      for (const i of order.items) {
        this.buildCatalogEntry(
          photoCatalog,
          i.product ?? i.variant?.product ?? null,
          i.variant ?? null,
        );
      }
      return { orders: [this.mapQueueOrder(order)], photoCatalog };
    };
    const prismaRead = async () => {
      const [confirmedStatus, holdStatus] = await Promise.all([
        this.prisma.orderStatus.findFirst({ where: { name: 'Confirmed' } }),
        this.prisma.orderStatus.findFirst({ where: { name: 'Packing Hold' } }),
      ]);
      if (!confirmedStatus || !holdStatus)
        throw new NotFoundException('Required statuses not found');

      const o = await this.prisma.order.findFirst({
        where: {
          id: orderId,
          trashedAt: null,
          statusId: { in: [confirmedStatus.id, holdStatus.id] },
        },
        include: QUEUE_ORDER_INCLUDE,
      });
      return assembleDetail(o);
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'packing.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () => {
              const { statusesFound, order } = await repo.orderDetail(
                tenantId,
                orderId,
              );
              if (!statusesFound)
                throw new NotFoundException('Required statuses not found');
              return assembleDetail(order);
            }
          : null,
      ) ?? prismaRead()
    );
  }

  async openOrder(orderId: string, packerId: string) {
    const dw = this.drizzleWrite();
    if (dw) {
      const lock = await dw.repository.openOrder(
        dw.tenantId,
        orderId,
        packerId,
        new Date(Date.now() + this.LOCK_DURATION_MS),
      );
      await this.recordEventBestEffort({ orderId, packerId, type: 'OPENED' });
      this.publishPacking('lock_acquired', orderId);
      return lock;
    }
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, trashedAt: null },
      include: { packingLock: true, status: { select: { name: true } } },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (
      order.status.name !== 'Confirmed' &&
      order.status.name !== 'Packing Hold'
    ) {
      throw new BadRequestException(
        'Order is not in Confirmed or Packing Hold status',
      );
    }

    const existingLock = order.packingLock;
    if (existingLock && existingLock.packerId !== packerId) {
      const isExpired =
        existingLock.expiresAt && new Date() > existingLock.expiresAt;
      if (!isExpired) {
        throw new ConflictException('Order is being packed by another user');
      }
    }

    const expiresAt = new Date(Date.now() + this.LOCK_DURATION_MS);
    const lock = await this.prisma.packingLock.upsert({
      where: { orderId },
      update: { packerId, startedAt: new Date(), expiresAt },
      create: { orderId, packerId, expiresAt },
    });

    // Best-effort audit: a failed event write must never break the lock.
    await this.recordEventBestEffort({
      orderId,
      packerId,
      type: 'OPENED',
    });
    this.publishPacking('lock_acquired', orderId);
    return lock;
  }

  /**
   * Best-effort PackingEvent write (OPENED / LOCK_RELEASED). These events
   * are audit only — the lock operation they annotate must succeed even
   * when the event table is unavailable, mirroring pruneExpiredLocks.
   */
  private async recordEventBestEffort(data: {
    orderId: string;
    packerId: string;
    type: 'OPENED' | 'LOCK_RELEASED';
  }) {
    try {
      const dw = this.drizzleWrite();
      if (dw) {
        await dw.repository.recordEvent(dw.tenantId, data);
        return;
      }
      await this.prisma.packingEvent.create({ data });
    } catch (err) {
      this.logger.warn(
        `Failed to record packing ${data.type} event for order ${data.orderId}: ${err}`,
      );
    }
  }

  /**
   * Server-side scan state for one order: per-item verified quantities
   * counted from SCAN_VERIFIED events, and whether every line is fully
   * verified. `hasEvents` distinguishes "the app scanned nothing yet"
   * from "the app scanned and verified everything" — markDone only
   * enforces when events exist, so the admin legacy flow (client-side
   * verification, never calls /scan) proceeds exactly as today.
   */
  private async getScanVerification(orderId: string) {
    const [order, events] = await Promise.all([
      this.prisma.order.findFirst({
        where: { id: orderId },
        select: { items: { select: { id: true, quantity: true } } },
      }),
      this.prisma.packingEvent.findMany({
        where: { orderId, type: 'SCAN_VERIFIED' },
        select: { itemId: true },
      }),
    ]);
    const verifiedByItem = new Map<string, number>();
    for (const e of events ?? []) {
      if (!e.itemId) continue;
      verifiedByItem.set(e.itemId, (verifiedByItem.get(e.itemId) ?? 0) + 1);
    }
    const items = order?.items ?? [];
    const allVerified =
      items.length > 0 &&
      items.every((i) => (verifiedByItem.get(i.id) ?? 0) >= i.quantity);
    return {
      hasEvents: (events ?? []).length > 0,
      allVerified,
      verifiedByItem,
    };
  }

  /**
   * Server-side scan verify (mirrors the admin's client-side
   * `handleProductScan`, but enforced here). The order must be open under
   * the caller's own lock and still Confirmed/Packing Hold, else the same
   * 400/409 strings as the other packing actions.
   *
   * Order references (ORD-/RTN- ids, storefront order URLs) are ignored
   * silently — a camera leak from the order step, never a wrong-SKU
   * error. A non-matching product code is a 200 `{ matched: false }`,
   * not an error; only successful verifications write SCAN_VERIFIED
   * events (mismatches are not recorded).
   */
  async scanOrder(orderId: string, packerId: string, code: string) {
    const dw = this.drizzleWrite();
    if (dw) {
      // Lock/order/status checks + leak guard run inside the repo
      // tx in Prisma error order.
      const result = await dw.repository.scanOrder(
        dw.tenantId,
        orderId,
        packerId,
        code ?? '',
      );
      if ((result as { matched?: boolean })?.matched) {
        this.publishPacking('scan_verified', orderId);
      }
      return result;
    }
    const lock = await this.prisma.packingLock.findFirst({
      where: { orderId },
    });
    if (!lock) throw new BadRequestException('Order is not opened for packing');
    if (lock.packerId !== packerId)
      throw new ConflictException('Order is locked by another packer');

    const order = await this.prisma.order.findFirst({
      where: { id: orderId, trashedAt: null },
      include: {
        status: { select: { name: true } },
        items: {
          include: {
            product: { select: { name: true } },
            variant: {
              select: {
                sku: true,
                product: { select: { name: true } },
              },
            },
          },
        },
      },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (
      order.status.name !== 'Confirmed' &&
      order.status.name !== 'Packing Hold'
    ) {
      throw new BadRequestException(
        'Order is not in Confirmed or Packing Hold status',
      );
    }

    const trimmed = (code ?? '').trim();
    // Leak guard: an order reference reaching the item step is ignored
    // silently (see packing-scan.ts) — never a wrong-SKU error.
    if (!trimmed || isOrderReference(trimmed)) {
      return { matched: false, code };
    }

    // There is no barcode column anywhere in the schema — the variant SKU
    // is the only matchable code. Case-insensitive, like the admin.
    const normalized = trimmed.toLowerCase();
    const item = (order.items ?? []).find(
      (i: any) => i.variant?.sku?.toLowerCase() === normalized,
    );
    if (!item) {
      return { matched: false, code };
    }

    const productName =
      item.product?.name ??
      item.variant?.product?.name ??
      ((item as any).isManual ? (item as any).manualName : null) ??
      'Unknown';
    const requiredQty = item.quantity;
    const { verifiedByItem } = await this.getScanVerification(orderId);
    const verifiedQty = verifiedByItem.get(item.id) ?? 0;
    if (verifiedQty >= requiredQty) {
      return {
        matched: true,
        alreadyComplete: true,
        itemId: item.id,
        verifiedQty,
        requiredQty,
      };
    }

    await this.prisma.packingEvent.create({
      data: {
        orderId,
        packerId,
        type: 'SCAN_VERIFIED',
        itemId: item.id,
        sku: code,
      },
    });
    this.publishPacking('scan_verified', orderId);
    const nextVerified = verifiedQty + 1;
    verifiedByItem.set(item.id, nextVerified);
    const allVerified = (order.items ?? []).every(
      (i: any) => (verifiedByItem.get(i.id) ?? 0) >= i.quantity,
    );
    return {
      matched: true,
      itemId: item.id,
      productName,
      verifiedQty: nextVerified,
      requiredQty,
      allVerified,
    };
  }

  /**
   * Resolves the status ids that packing is allowed to act from. Used both to
   * validate up front and to build the compare-and-set filter.
   */
  private async getPackableStatusIds() {
    const [confirmed, hold] = await Promise.all([
      this.prisma.orderStatus.findFirst({ where: { name: 'Confirmed' } }),
      this.prisma.orderStatus.findFirst({ where: { name: 'Packing Hold' } }),
    ]);
    if (!confirmed || !hold) {
      throw new NotFoundException('Required statuses not found');
    }
    return { confirmed, hold };
  }

  /**
   * Fail-fast pre-check so the caller gets a clean 400 before a transaction is
   * opened. The authoritative, race-free check is `lockAndAssertPackable`,
   * which runs inside the transaction.
   */
  private async assertStillPackable(
    orderId: string,
    allowedStatusIds: string[],
  ) {
    const current = await this.prisma.order.findFirst({
      where: { id: orderId, trashedAt: null },
      select: { statusId: true },
    });
    if (!current) throw new NotFoundException('Order not found');
    if (!allowedStatusIds.includes(current.statusId)) {
      throw new BadRequestException(
        'Order status changed since queue fetch. Please refresh and try again.',
      );
    }
    return current.statusId;
  }

  /**
   * Takes a row-level lock on the order (`SELECT … FOR UPDATE`) and verifies its
   * status is still one packing is allowed to act from.
   *
   * This runs INSIDE the transaction that performs the status change, so the
   * check and the write are one unit of work: a concurrent status change has to
   * wait for this transaction, and any writer that committed first is already
   * visible to us. A plain read-then-write check (which is what this replaced)
   * left a window for a racing admin/packer to change the status in between.
   */
  private async lockAndAssertPackable(
    tx: Prisma.TransactionClient,
    orderId: string,
    allowedStatusIds: string[],
  ) {
    const rows = await tx.$queryRaw<
      { id: string; statusId: string }[]
    >`SELECT id, "statusId" FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
    const row = rows[0];
    if (!row) throw new NotFoundException('Order not found');
    if (!allowedStatusIds.includes(row.statusId)) {
      throw new BadRequestException(
        'Order status changed since queue fetch. Please refresh and try again.',
      );
    }
    return row.statusId;
  }

  async markDone(
    orderId: string,
    packerId: string,
    verificationMode: VerificationMode,
  ) {
    const lock = await this.prisma.packingLock.findFirst({
      where: { orderId },
    });
    if (!lock) throw new BadRequestException('Order is not opened for packing');
    if (lock.packerId !== packerId)
      throw new ConflictException('Order is locked by another packer');

    const packedStatus = await this.prisma.orderStatus.findFirst({
      where: { name: 'Packed' },
    });
    if (!packedStatus) throw new NotFoundException('Packed status not found');

    const { confirmed, hold } = await this.getPackableStatusIds();
    const allowedStatusIds = [confirmed.id, hold.id];

    const packer = await this.prisma.userProfile.findFirst({
      where: { id: packerId },
      select: { firstName: true, lastName: true },
    });
    const packerName = packer
      ? `${packer.firstName} ${packer.lastName}`
      : 'System Packer';

    // Fail fast (and with a useful message) before opening a transaction.
    await this.assertStillPackable(orderId, allowedStatusIds);

    // Server-side scan enforcement: if ANY SCAN_VERIFIED events exist for
    // this order, the app has been verifying server-side and the pack is
    // only allowed once every line is fully verified. If NO scan events
    // exist (the admin legacy flow, which verifies client-side and never
    // calls /scan), the call proceeds exactly as today.
    const scan = await this.getScanVerification(orderId);
    if (scan.hasEvents && !scan.allVerified) {
      throw new BadRequestException('Not all items scanned');
    }

    // The status change and the lock release must be one unit of work: a crash
    // between them used to leave an already-Packed order holding a lock that
    // blocked every other packer for 30 minutes.
    const note = `Order packed successfully. Verification mode: ${verificationMode}.`;
    await this.prisma.$transaction(async (tx) => {
      await this.lockAndAssertPackable(tx, orderId, allowedStatusIds);
      await this.ordersService.updateStatus(
        orderId,
        { statusId: packedStatus.id, note },
        packerId,
        packerName,
        tx,
      );
      await tx.packingEvent.create({
        data: {
          orderId,
          packerId,
          type: 'PACKED',
          verificationMode,
        },
      });
      await tx.packingLock.deleteMany({ where: { orderId } });
    });

    this.publishPacking('packed', orderId, true);
    return { success: true, orderId };
  }

  async markHold(
    orderId: string,
    packerId: string,
    reason: string,
    notes?: string,
  ) {
    const lock = await this.prisma.packingLock.findFirst({
      where: { orderId },
    });
    if (!lock) throw new BadRequestException('Order is not opened for packing');
    if (lock.packerId !== packerId)
      throw new ConflictException('Order is locked by another packer');

    const holdStatus = await this.prisma.orderStatus.findFirst({
      where: { name: 'Packing Hold' },
    });
    if (!holdStatus)
      throw new NotFoundException('Packing Hold status not found');

    const { confirmed, hold } = await this.getPackableStatusIds();
    const allowedStatusIds = [confirmed.id, hold.id];

    const packer = await this.prisma.userProfile.findFirst({
      where: { id: packerId },
      select: { firstName: true, lastName: true },
    });
    const packerName = packer
      ? `${packer.firstName} ${packer.lastName}`
      : 'System Packer';

    // Symmetric with markDone: without this guard a stale lock could drag an
    // already-Packed order backwards through the flow (Packed → Packing Hold is
    // a legal transition in ORDER_TRANSITIONS).
    await this.assertStillPackable(orderId, allowedStatusIds);

    const note = `Order placed on packing hold. Reason: ${reason}. Notes: ${notes ?? 'N/A'}`;

    // Status change, office notes and lock release are one unit of work — they
    // were previously three independent writes.
    await this.prisma.$transaction(async (tx) => {
      await this.lockAndAssertPackable(tx, orderId, allowedStatusIds);
      await this.ordersService.updateStatus(
        orderId,
        { statusId: holdStatus.id, note },
        packerId,
        packerName,
        tx,
      );
      // The holder is now a fact, not an inference: getHistory's "My Hold"
      // rule reads the latest HELD event (markHold never sets assignedToId
      // and must not start — assignment is a separate feature).
      await tx.packingEvent.create({
        data: {
          orderId,
          packerId,
          type: 'HELD',
          reason,
          notes,
        },
      });
      if (notes) {
        await tx.order.update({
          where: { id: orderId },
          data: { officeNotes: notes },
        });
      }
      await tx.packingLock.deleteMany({ where: { orderId } });
    });

    this.publishPacking('held', orderId, true);
    return { success: true, orderId, reason, notes };
  }

  async releaseLock(orderId: string, packerId: string) {
    const dw = this.drizzleWrite();
    if (dw) {
      const released = await dw.repository.releaseLock(
        dw.tenantId,
        orderId,
        packerId,
      );
      if (released) {
        this.publishPacking('lock_released', orderId);
        await this.recordEventBestEffort({
          orderId,
          packerId,
          type: 'LOCK_RELEASED',
        });
      }
      return { success: true };
    }
    const lock = await this.prisma.packingLock.findFirst({
      where: { orderId },
    });
    if (!lock) return { success: true };
    if (lock.packerId !== packerId) {
      throw new ConflictException('Cannot release lock held by another packer');
    }
    await this.prisma.packingLock.delete({ where: { orderId } });
    this.publishPacking('lock_released', orderId);
    // Best-effort audit: a failed event write must never break the release.
    await this.recordEventBestEffort({
      orderId,
      packerId,
      type: 'LOCK_RELEASED',
    });
    return { success: true };
  }

  async getActiveLocks() {
    const dLocks = this.drizzleRead();
    const now = new Date();
    const assemble = (locks: any[]) =>
      locks.map((l: any) => ({
        id: l.id,
        orderId: l.orderId,
        displayId: l.order.displayId,
        packerName: `${l.packer.firstName} ${l.packer.lastName}`,
        startedAt: l.startedAt,
        expiresAt: l.expiresAt,
        isExpired: l.expiresAt ? now > l.expiresAt : false,
      }));
    if (dLocks) {
      return assemble(await dLocks.repository.activeLocks(dLocks.tenantId));
    }
    const prismaRead = async () =>
      assemble(
        await this.prisma.packingLock.findMany({
          include: {
            order: { select: { id: true, displayId: true } },
            packer: { select: { id: true, firstName: true, lastName: true } },
          },
        }),
      );
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'packing.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () => assemble(await repo.activeLocks(tenantId))
          : null,
      ) ?? prismaRead()
    );
  }

  async getStats(packerId?: string) {
    const dStats = this.drizzleRead();
    if (dStats) {
      const counts = await dStats.repository.stats(
        dStats.tenantId,
        packerId,
        startOfDhakaDay(),
      );
      if (!counts)
        throw new NotFoundException('Required order status not found');
      return counts;
    }
    const packedStatus = await this.prisma.orderStatus.findFirst({
      where: { name: 'Packed' },
    });
    const holdStatus = await this.prisma.orderStatus.findFirst({
      where: { name: 'Packing Hold' },
    });
    const confirmedStatus = await this.prisma.orderStatus.findFirst({
      where: { name: 'Confirmed' },
    });
    if (!packedStatus || !holdStatus || !confirmedStatus) {
      throw new NotFoundException('Required order status not found');
    }

    const where = packerId ? { assignedToId: packerId } : {};

    const today = startOfDhakaDay();

    const [packedCount, holdCount, pendingCount] = await Promise.all([
      this.prisma.order.count({
        where: {
          ...where,
          trashedAt: null,
          statusId: packedStatus.id,
          updatedAt: { gte: today },
        },
      }),
      this.prisma.order.count({
        where: {
          ...where,
          trashedAt: null,
          statusId: holdStatus.id,
          updatedAt: { gte: today },
        },
      }),
      // P1-7: `pending` was missing `...where`, so a packer's "my packing" stats
      // showed the company-wide Confirmed backlog.
      this.prisma.order.count({
        where: { ...where, statusId: confirmedStatus.id, trashedAt: null },
      }),
    ]);

    return { packed: packedCount, held: holdCount, pending: pendingCount };
  }

  /**
   * My Hold rule (Packing v1): a `Packing Hold` order belongs to a packer
   * iff the LATEST HELD/PACKED PackingEvent for it has packerId = that
   * packer — `markHold` never sets `assignedToId`, so assignment alone
   * cannot identify the holder, and a later PACKED event by another packer
   * (re-pack from hold) moves the order to them. `Packed` entries match
   * the same rule, with `assignedToId` kept as a fallback for orders
   * packed through the admin legacy flow (no events).
   *
   * Pragmatic implementation: fetch the 50 most recent Packed/Packing
   * Hold orders, then filter in code. The admin view (no packerId) is
   * unchanged — all 50, unfiltered.
   */
  async getHistory(packerId?: string) {
    const dHistory = this.drizzleRead();
    if (dHistory) {
      const result = await dHistory.repository.history(
        dHistory.tenantId,
        packerId,
      );
      if (!result)
        throw new NotFoundException('Required order status not found');
      return this.mapHistory(result.orders, result.events, packerId);
    }
    const packedStatus = await this.prisma.orderStatus.findFirst({
      where: { name: 'Packed' },
    });
    const holdStatus = await this.prisma.orderStatus.findFirst({
      where: { name: 'Packing Hold' },
    });
    if (!packedStatus || !holdStatus) {
      throw new NotFoundException('Required order status not found');
    }

    const orders = await this.prisma.order.findMany({
      where: {
        trashedAt: null,
        statusId: { in: [packedStatus.id, holdStatus.id] },
      },
      include: {
        status: true,
        assignee: { select: { firstName: true, lastName: true } },
      },
      orderBy: { updatedAt: 'desc' },
      take: 50,
    });

    const events =
      packerId && orders.length
        ? await this.prisma.packingEvent.findMany({
            where: {
              orderId: { in: orders.map((o) => o.id) },
              type: { in: ['HELD', 'PACKED'] },
            },
            orderBy: { createdAt: 'desc' },
          })
        : [];
    return this.mapHistory(orders, events, packerId);
  }

  private mapHistory(orders: any[], events: any[], packerId?: string) {
    let visible = orders;
    if (packerId) {
      const latestByOrder = new Map<string, any>();
      for (const e of events ?? []) {
        if (!latestByOrder.has(e.orderId)) latestByOrder.set(e.orderId, e);
      }
      visible = orders.filter(
        (o) =>
          o.assignedToId === packerId ||
          latestByOrder.get(o.id)?.packerId === packerId,
      );
    }
    return visible.map((o) => ({
      id: o.id,
      displayId: o.displayId,
      statusName: o.status.name,
      statusColor: o.status.color,
      packerName: o.assignee
        ? `${o.assignee.firstName} ${o.assignee.lastName}`
        : 'N/A',
      updatedAt: o.updatedAt,
    }));
  }

  async checkOrderStatus(code: string) {
    const dCheck = this.drizzleRead();
    const assemble = (order: any) =>
      !order
        ? { exists: false as const }
        : {
            exists: true as const,
            id: order.id,
            displayId: order.displayId,
            status: order.status.name,
          };
    if (dCheck) {
      return assemble(
        await dCheck.repository.checkOrderStatus(dCheck.tenantId, code),
      );
    }
    const prismaRead = async () =>
      assemble(
        await this.prisma.order.findFirst({
          where: {
            trashedAt: null,
            OR: [
              { id: code },
              { displayId: { equals: code, mode: 'insensitive' } },
            ],
          },
          include: {
            status: { select: { name: true } },
          },
        }),
      );
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'packing.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () => assemble(await repo.checkOrderStatus(tenantId, code))
          : null,
      ) ?? prismaRead()
    );
  }
}
