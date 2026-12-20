import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { TrackingSnapshotWhereInput } from '../database/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { TrackingSnapshotPayload } from './tracking-snapshot.types';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { TrackingDrizzleRepository } from './tracking-drizzle.repository';
import { selectTrackingWrites } from './tracking-drizzle-selection';

/** Rows touched per loop iteration — keeps each write short and lock-scalable. */
const BATCH_SIZE = 1000;

/** Outcome of an admin deletion request (`POST /tracking/admin/delete`). */
export interface DeletionResult {
  /** TrackingContext rows hard-deleted. */
  contextsDeleted: number;
  /** TrackingSnapshot payloads whose customer PII was nulled (rows kept for dedup). */
  snapshotsAnonymized: number;
}

/**
 * DeletionService (design §14, GDPR-style erasure) — the admin workflow that
 * removes a shopper's tracking footprint on request.
 *
 *  - `deleteByExternalId(externalId)`: hard-deletes every `TrackingContext`
 *    row for that externalId and nulls the customer PII inside the `payload`
 *    JSON of every `TrackingSnapshot` whose `ctxId` belonged to a deleted
 *    context. Snapshots are retained (with eventId/orderId/eventTime intact) so
 *    the 48h Pixel/CAPI dedup and the replay archive keep working — only the
 *    personal data is erased. Known limitation: snapshots whose `ctxId` is null
 *    carry no context link, and `TrackingContext` stores only cookie
 *    identifiers (no customer email/phone), so the externalId path cannot
 *    resolve the customer identity needed to anonymize them by payload match.
 *  - `deleteByCustomerId(customerId)`: resolves the customer's orders — those
 *    linked by `customerId` and, when the customer has a phone, guest orders
 *    (`customerId` null) linked by `guestPhone` — then discovers the
 *    customer-keyed `externalId` from the checkout session contexts and deletes
 *    EVERY context sharing it, so pre-order/abandoned journeys with no order
 *    yet are erased too. Snapshots for those orders (by `orderId`) and/or their
 *    sessions (by `ctxId`) are anonymized.
 *
 * Both paths are batched (1000 rows/loop) and short-circuit to zero work when
 * nothing resolves. Counts are returned to the admin caller.
 */
@Injectable()
export class DeletionService {
  private readonly logger = new Logger(DeletionService.name);

  private readonly drizzleWrites?: TrackingDrizzleRepository;
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {
    this.drizzleWrites = database ? new TrackingDrizzleRepository(database) : undefined;
  }
  private drizzleWrite() { return selectTrackingWrites(this.flags, this.drizzleWrites); }

  /** Delete contexts by externalId, then anonymize snapshots linked to them. */
  async deleteByExternalId(externalId: string): Promise<DeletionResult> {
    const { contextsDeleted, ctxIds } = await this.deleteContextsByExternalIds([
      externalId,
    ]);
    if (contextsDeleted === 0) {
      return { contextsDeleted: 0, snapshotsAnonymized: 0 };
    }

    const snapshotsAnonymized = await this.anonymizeSnapshots({
      ctxId: { in: ctxIds },
    });
    this.logger.log(
      `Deletion by externalId=${externalId}: ${contextsDeleted} contexts deleted, ${snapshotsAnonymized} snapshots anonymized`,
    );
    return { contextsDeleted, snapshotsAnonymized };
  }

  /**
   * Resolve the customer's orders (by customerId and, when a phone is on file,
   * by guestPhone), discover the customer-keyed externalId from the checkout
   * session contexts, delete every context sharing it (so pre-order/abandoned
   * contexts with no order yet are erased too), then anonymize snapshots for
   * those orders and sessions.
   */
  async deleteByCustomerId(customerId: string): Promise<DeletionResult> {
    const dw = this.drizzleWrite();
    {
      const resolved = await dw.repository.resolveCustomerDeletion(dw.tenantId, customerId);
      if (!resolved) return { contextsDeleted: 0, snapshotsAnonymized: 0 };
      const { contextsDeleted, ctxIds } = await dw.repository.deleteContextsByExternalIds(dw.tenantId, resolved.externalIds);
      const allCtx = [...new Set([...resolved.orderCtxIds, ...ctxIds])];
      let snapshotsAnonymized = 0; let cursor: string | undefined;
      while (true) {
        const batch = await dw.repository.anonymizeSnapshotsBatch(
          dw.tenantId, resolved.orderIds, allCtx, cursor, BATCH_SIZE,
          (payload) => this.stripPayloadPii(payload as TrackingSnapshotPayload));
        snapshotsAnonymized += batch.count;
        if (batch.done) break;
        cursor = batch.nextCursor;
      }
      this.logger.log(`Deletion by customerId=${customerId}: ${contextsDeleted} contexts deleted, ${snapshotsAnonymized} snapshots anonymized`);
      return { contextsDeleted, snapshotsAnonymized };
    }
  }

  /**
   * Hard-delete every context sharing one of the given externalIds (batched),
   * returning how many were deleted plus every ctxId erased, so the caller can
   * anonymize the snapshots that referenced them. Short-circuits when there is
   * nothing to delete.
   */
  private async deleteContextsByExternalIds(
    externalIds: string[],
  ): Promise<{ contextsDeleted: number; ctxIds: string[] }> {
    const dw = this.drizzleWrite();
    return dw.repository.deleteContextsByExternalIds(dw.tenantId, externalIds);
  }

  /**
   * Snapshot selector for a customer: every row whose `orderId` is one of the
   * customer's orders and/or whose `ctxId` was one of their checkout sessions.
   * `null` when there is nothing to match (caller skips the anonymize pass).
   */
  

  /**
   * id-cursor batched anonymize pass: read snapshot payloads matching `where`,
   * null the customer PII inside each, and write back per row (payloads differ,
   * so updateMany cannot share one data object). Already-nulled rows (payload
   * JSON null) are skipped. Returns the number of payloads updated.
   */
  private async anonymizeSnapshots(
    where: TrackingSnapshotWhereInput,
  ): Promise<number> {
    const dw = this.drizzleWrite();
    {
      const w = where as { ctxId?: { in?: string[] }; orderId?: { in?: string[] }; OR?: Array<{ ctxId?: { in?: string[] }; orderId?: { in?: string[] } }> };
      const orderIds = w.orderId?.in ?? w.OR?.find((c) => c.orderId)?.orderId?.in ?? [];
      const ctxIds = w.ctxId?.in ?? w.OR?.find((c) => c.ctxId)?.ctxId?.in ?? [];
      let total = 0; let cursor: string | undefined;
      while (true) {
        const batch = await dw.repository.anonymizeSnapshotsBatch(
          dw.tenantId, orderIds, ctxIds, cursor, BATCH_SIZE,
          (payload) => this.stripPayloadPii(payload as TrackingSnapshotPayload));
        total += batch.count;
        if (batch.done) break;
        cursor = batch.nextCursor;
      }
      return total;
    }
  }

  /**
   * Null the customer PII inside a snapshot payload (privacy §14). The envelope
   * — eventType/eventId/orderId/eventTime/value/etc. — is preserved so dedup and
   * replay still function; only the personal fields are erased. Unlike the
   * retention/archive passes (which keep SHA-256 hashes for re-linking), a
   * GDPR deletion nulls rather than hashes so the value is not recoverable.
   */
  private stripPayloadPii(
    payload: TrackingSnapshotPayload,
  ): Record<string, unknown> {
    if (!payload.customer || typeof payload.customer !== 'object') {
      return { ...payload };
    }
    return {
      ...payload,
      customer: {
        email: null,
        phone: null,
        firstName: null,
        lastName: null,
        city: null,
        state: null,
        country: null,
        zip: null,
      },
    };
  }
}
