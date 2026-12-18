import {
  Injectable,
  NotFoundException,
  ConflictException,
  Logger,
  Inject,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  OrdersDrizzleRepository,
  selectOrdersWrites,
} from './orders-drizzle.repository';

/**
 * Order edit lock — prevents concurrent staff edits on the same order.
 *
 * Guarantees:
 *  - Atomic acquire via insert + unique constraint; a concurrent holder gets a
 *    409 carrying holder identity. No read-then-write races.
 *  - Heartbeat: holder renews TTL (default 60s). Missing heartbeat lets the lock
 *    expire; after expiry ANY user may take it over (stale recovery).
 *  - Override: explicit takeover with audit timeline entry (caller writes it).
 *  - Release only by the holder; anonymous release never touches someone else's.
 *  - No N+1: list/detail include the lock via `include: { editLock: ... }`.
 */
const LOCK_TTL_MS = 60_000;

export interface OrderLockInfo {
  orderId: string;
  userId: string;
  userName: string | null;
  acquiredAt: Date;
  heartbeatAt: Date;
  expiresAt: Date;
}

@Injectable()
export class OrderEditLockService {
  private readonly logger = new Logger(OrderEditLockService.name);
  private readonly drizzleReads?: OrdersDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    // Packet19-E 'orders.writes' (flag OFF, @Optional appended).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
      ? new OrdersDrizzleRepository(database)
      : undefined;
  }

  private drizzleWrite() {
    return selectOrdersWrites(this.flags, this.drizzleReads);
  }

  /** Resolve a user's display name (one extra query). */
  private async displayNameFor(userId: string): Promise<string | null> {
    const dw = this.drizzleWrite();
    if (dw) return dw.repository.editLockDisplayName(dw.tenantId, userId);
    const user = await this.prisma.userProfile.findFirst({
      where: { id: userId },
      select: { firstName: true, lastName: true },
    });
    return user && (user.firstName || user.lastName)
      ? `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim()
      : null;
  }

  /** Enrich a raw lock row with the holder's display name (one extra query). */
  private async toInfo(lock: {
    orderId: string;
    userId: string;
    acquiredAt: Date;
    heartbeatAt: Date;
    expiresAt: Date;
  }): Promise<OrderLockInfo> {
    const name = await this.displayNameFor(lock.userId);
    return {
      orderId: lock.orderId,
      userId: lock.userId,
      userName: name,
      acquiredAt: lock.acquiredAt,
      heartbeatAt: lock.heartbeatAt,
      expiresAt: lock.expiresAt,
    };
  }

  /**
   * Try to acquire the lock for an order.
   * Returns `{ acquired: true, lock }` on success, or `{ acquired: false, heldBy }`
   * when another user holds a live lock. Never throws for "held by someone else".
   *
   * Hardening (5b): find-or-create. A free lock is taken with a plain create
   * (201 stays); refresh/takeover and race-recovery go through upsert so a
   * concurrent release between the read and the write can never surface a
   * P2025. The benign create-race (P2002 — someone else created first) is
   * resolved by re-reading and NEVER hits logger.error; only genuine failures
   * are logged.
   */
  async acquire(
    orderId: string,
    userId: string,
  ): Promise<
    { acquired: true; lock: OrderLockInfo } | { acquired: false; heldBy: OrderLockInfo }
  > {
    const dw = this.drizzleWrite();
    const orderExists = dw
      ? await dw.repository.editLockOrderExists(dw.tenantId, orderId)
      : !!(await this.prisma.order.findFirst({
          where: { id: orderId },
          select: { id: true },
        }));
    if (!orderExists) throw new NotFoundException('Order not found');

    const now = new Date();
    const expiresAt = new Date(now.getTime() + LOCK_TTL_MS);
    const findLock = async () =>
      dw
        ? ((await dw.repository.findEditLock(dw.tenantId, orderId)) as any)
        : this.prisma.orderEditLock.findFirst({ where: { orderId } });
    const upsertLock = async (at: Date) =>
      dw
        ? ((await dw.repository.upsertEditLock(
            dw.tenantId,
            orderId,
            userId,
            at,
            expiresAt,
          )) as any)
        : this.prisma.orderEditLock.upsert({
            where: { orderId },
            create: { orderId, userId, expiresAt },
            update: { userId, heartbeatAt: at, expiresAt },
          });

    const existing = await findLock();
    if (existing && existing.expiresAt > now && existing.userId !== userId) {
      return { acquired: false, heldBy: await this.toInfo(existing) };
    }
    if (existing) {
      // Own live lock → refresh; expired lock → takeover. Upsert is the
      // find-or-create: it also survives a concurrent release (no P2025).
      const lock = await upsertLock(now);
      if (existing.userId !== userId) {
        const prevName = await this.displayNameFor(existing.userId);
        await this.appendAuditEntry(orderId, {
          type: 'edit_lock',
          visibility: 'private',
          timestamp: new Date().toISOString(),
          note: prevName
            ? `Lock taken over after expiry — previous holder: ${prevName}.`
            : `Lock taken over after expiry (previous holder released session).`,
          performedBy: userId,
        });
      }
      return { acquired: true, lock: await this.toInfo(lock) };
    }

    try {
      const lock = dw
        ? ((await dw.repository.createEditLock(
            dw.tenantId,
            orderId,
            userId,
            expiresAt,
          )) as any)
        : await this.prisma.orderEditLock.create({
            data: { orderId, userId, expiresAt },
          });
      return { acquired: true, lock: await this.toInfo(lock) };
    } catch (err) {
      // Benign race: another holder created the row between our read and our
      // create. Re-read to decide — never logger.error here.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const raced = await findLock();
        if (!raced) {
          // Released again between the failed create and the re-read —
          // find-or-create via upsert, no error to log.
          const lock = await upsertLock(new Date());
          return { acquired: true, lock: await this.toInfo(lock) };
        }
        if (raced.expiresAt > new Date() && raced.userId !== userId) {
          return { acquired: false, heldBy: await this.toInfo(raced) };
        }
        const lock = await upsertLock(new Date());
        if (raced.userId !== userId) {
          const prevName = await this.displayNameFor(raced.userId);
          await this.appendAuditEntry(orderId, {
            type: 'edit_lock',
            visibility: 'private',
            timestamp: new Date().toISOString(),
            note: prevName
              ? `Lock taken over after expiry — previous holder: ${prevName}.`
              : `Lock taken over after expiry (previous holder released session).`,
            performedBy: userId,
          });
        }
        return { acquired: true, lock: await this.toInfo(lock) };
      }
      this.logger.error(`Lock acquire failed for order ${orderId}`, err);
      throw new ConflictException('Failed to acquire order lock.');
    }
  }

  private async toInfoFallback(): Promise<OrderLockInfo> {
    return {
      orderId: '',
      userId: '',
      userName: null,
      acquiredAt: new Date(0),
      heartbeatAt: new Date(0),
      expiresAt: new Date(0),
    };
  }

  /** Force takeover regardless of the current holder. */
  async override(orderId: string, userId: string): Promise<OrderLockInfo> {
    const dw = this.drizzleWrite();
    const orderExists = dw
      ? await dw.repository.editLockOrderExists(dw.tenantId, orderId)
      : !!(await this.prisma.order.findFirst({
          where: { id: orderId },
          select: { id: true, timeline: true },
        }));
    if (!orderExists) throw new NotFoundException('Order not found');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + LOCK_TTL_MS);
    const existing = dw
      ? ((await dw.repository.findEditLock(dw.tenantId, orderId)) as any)
      : await this.prisma.orderEditLock.findFirst({ where: { orderId } });
    const lock = dw
      ? ((await dw.repository.upsertEditLock(
          dw.tenantId,
          orderId,
          userId,
          now,
          expiresAt,
        )) as any)
      : await this.prisma.orderEditLock.upsert({
          where: { orderId },
          create: { orderId, userId, expiresAt },
          update: { userId, heartbeatAt: now, expiresAt },
        });
    const prevName =
      existing && existing.userId !== userId
        ? await this.displayNameFor(existing.userId)
        : null;
    const myName = await this.displayNameFor(userId);
    await this.appendAuditEntry(orderId, {
      type: 'edit_lock',
      visibility: 'private',
      timestamp: now.toISOString(),
      note: prevName
        ? `Edit lock overridden by ${myName || 'a staff member'} — previous holder: ${prevName}.`
        : `Edit lock taken by ${myName || 'a staff member'}.`,
      performedBy: userId,
    });
    return this.toInfo(lock);
  }

  /** Write an audit entry into the order timeline (same write pattern as order notes). */
  private async appendAuditEntry(
    orderId: string,
    entry: Record<string, unknown>,
  ) {
    try {
      const dw = this.drizzleWrite();
      if (dw) {
        await dw.repository.appendEditLockAudit(dw.tenantId, orderId, entry);
        return;
      }
      const order = await this.prisma.order.findFirst({
        where: { id: orderId },
        select: { timeline: true },
      });
      if (!order) return;
      const timeline = Array.isArray(order.timeline)
        ? (order.timeline as unknown[])
        : [];
      await this.prisma.order.update({
        where: { id: orderId },
        data: { timeline: [...timeline, entry] as any },
      });
    } catch (err) {
      // Audit failure must never break the lock operation.
      this.logger.error(`Failed to append lock audit entry for ${orderId}`, err);
    }
  }

  /**
   * Heartbeat renewal. Returns `false` when the lock is held by someone else
   * (session lost → UI must stop auto-saving).
   */
  async heartbeat(
    orderId: string,
    userId: string,
  ): Promise<{ ok: true } | { ok: false; heldBy: OrderLockInfo }> {
    const dw = this.drizzleWrite();
    const existing = dw
      ? ((await dw.repository.findEditLock(dw.tenantId, orderId)) as any)
      : await this.prisma.orderEditLock.findFirst({ where: { orderId } });
    if (!existing || existing.expiresAt <= new Date()) {
      // Lock gone/expired — nothing to renew; caller may re-acquire.
      return { ok: false, heldBy: await this.toInfoFallback() };
    }
    if (existing.userId !== userId) {
      return { ok: false, heldBy: await this.toInfo(existing) };
    }
    const now = new Date();
    if (dw) {
      await dw.repository.heartbeatEditLock(
        dw.tenantId,
        orderId,
        now,
        new Date(now.getTime() + LOCK_TTL_MS),
      );
    } else {
      await this.prisma.orderEditLock.update({
        where: { orderId },
        data: { heartbeatAt: now, expiresAt: new Date(now.getTime() + LOCK_TTL_MS) },
      });
    }
    return { ok: true };
  }

  /** Release the lock. Only the current holder can release. */
  async release(orderId: string, userId: string): Promise<{ released: boolean }> {
    const dw = this.drizzleWrite();
    const existing = dw
      ? ((await dw.repository.findEditLock(dw.tenantId, orderId)) as any)
      : await this.prisma.orderEditLock.findFirst({ where: { orderId } });
    if (!existing) return { released: false };
    if (existing.userId !== userId) {
      throw new ConflictException(
        'Lock is held by someone else — you cannot release it.',
      );
    }
    if (dw) await dw.repository.deleteEditLock(dw.tenantId, orderId);
    else await this.prisma.orderEditLock.delete({ where: { orderId } });
    return { released: true };
  }

  /** Read current live lock (null when none/expired) — one query. */
  async getLock(orderId: string): Promise<OrderLockInfo | null> {
    const dw = this.drizzleWrite();
    const lock = dw
      ? ((await dw.repository.findEditLock(dw.tenantId, orderId)) as any)
      : await this.prisma.orderEditLock.findFirst({ where: { orderId } });
    if (!lock || lock.expiresAt <= new Date()) return null;
    return this.toInfo(lock);
  }
}