import { Inject, Injectable, Optional } from '@nestjs/common';
import type {
  LaneDPinnedClient,
} from '../common/lane-d-pinned-drizzle.repository';
import { Prisma } from '@prisma/client';
import type { InputJsonValue } from '../database/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { SCHEMA_VERSION } from './tracking.constants';
import { LEGACY_DESTINATION_ID } from './destinations';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  TrackingPinnedDrizzleRepository,
  trackingPinned,
} from './tracking-pinned-drizzle.repository';
import { CLOSURE_FLAGS } from '../database/flags';
import type { ClosureFlagsService } from '../database/flags';
import {
  selectTrackingCapture,
  TrackingCaptureDrizzleRepository,
  type TrackingCaptureInput,
  type TrackingCaptureResult,
} from './tracking-capture-drizzle.repository';

/**
 * Input to TrackingCaptureService.capture.
 *
 * `payload` is the CANONICAL business data — raw, provider-agnostic, no hashed
 * values, no provider field names. Hashing happens later in the normalizer /
 * adapter send path, never at capture.
 *
 * Types live in tracking-capture-drizzle.repository.ts (packet25-C
 * SQL InTx leaf) and are re-exported here so existing imports are
 * unchanged.
 */
export type { TrackingCaptureInput, TrackingCaptureResult };

/** High-priority event types claim the outbox first (see TrackingOutbox.priority). */
const HIGH_PRIORITY_EVENT_TYPES = new Set(['Purchase', 'Refund']);
const HIGH_PRIORITY = 10;
const NORMAL_PRIORITY = 0;

@Injectable()
export class TrackingCaptureService {
  private readonly pinnedRepo?: TrackingPinnedDrizzleRepository;

  /** Pinned legs on parameterized SQL (wave-3 Prisma removal). */
  private pinnedDb(): any {
    return trackingPinned(this.pinnedRepo);
  }

  private readonly drizzleCapture?: TrackingCaptureDrizzleRepository;

  /**
   * DatabaseService/ClosureFlagsService optional (appended last,
   * packet25-C) so existing manual constructions keep working on
   * the Prisma path (fail-to-Prisma). TrackingModule already
   * imports DatabaseModule + ClosureFlagsModule; construction
   * never connects (lazy pool), so flag-off boot is unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private readonly flags?: ClosureFlagsService,
  ) {
    this.pinnedRepo = database
      ? new TrackingPinnedDrizzleRepository(database)
      : undefined;
    this.drizzleCapture = database
      ? new TrackingCaptureDrizzleRepository(database)
      : undefined;
  }

  /**
   * Idempotently persist the canonical snapshot and enqueue its outbox row.
   *
   * eventId is unique on TrackingSnapshot, so a repeated capture is skipped via
   * `skipDuplicates` and returns `{ status: 'DEDUPED' }` — never throws.
   * Runs inside `this.pinnedDb().$transaction` unless the caller supplies their own
   * transaction client (e.g. when capture is one step of a business transaction).
   *
   * Packet25-C dual-path ('tracking.capture', flag OFF): standalone
   * capture (no caller tx) may run the SQL leaf in its own
   * withTenant tx. A caller-supplied Prisma tx is PINNED on Prisma
   * even when the flag is on — converting that leg alone would
   * split the caller's exactly-once tx across pools; it converts
   * only when the owning closure converts and calls
   * captureTrackingInTx on its SQL tx (orders.create prerequisite).
   */
  async capture(
    input: TrackingCaptureInput,
    tx?: LaneDPinnedClient,
  ): Promise<TrackingCaptureResult> {
    if (!tx) {
      const drizzle = selectTrackingCapture(this.flags, this.drizzleCapture);
      {
        return drizzle.repository.capture(drizzle.tenantId, input);
      }
    }
    const run = async (
      client: LaneDPinnedClient,
    ): Promise<TrackingCaptureResult> => {
      const { count } = await client.trackingSnapshot.createMany({
        data: [
          {
            eventId: input.eventId,
            eventType: input.eventType,
            orderId: input.orderId,
            ctxId: input.ctxId,
            eventTime: BigInt(input.eventTime),
            actionSource: input.actionSource,
            schemaVersion: SCHEMA_VERSION,
            payload: input.payload as unknown as InputJsonValue,
          },
        ],
        skipDuplicates: true,
      });

      // count 0 => the snapshot already exists for this eventId; nothing new to enqueue.
      if (count === 0) {
        // Wave-2.4 MON-3 fix: the dedupRate metric needs a durable signal for
        // CAPTURE-level duplicate attempts (dispatch rows literally never reach
        // DEDUPED — skipDuplicates is the dedup). Mark the duplicate with a
        // provider-null TrackingDispatchEvent so monitoring can count it
        // (message: 'capture dedup') and derive a truthful dedup rate. The
        // existing snapshot is looked up for the required snapshotId FK; a
        // failed lookup (row already purged) skips the marker silently.
        try {
          const existing = await client.trackingSnapshot.findFirst({
            where: { eventId: input.eventId },
            select: { id: true },
          });
          if (existing) {
            await client.trackingDispatchEvent.create({
              data: {
                snapshotId: existing.id,
                eventId: input.eventId,
                orderId: input.orderId,
                ctxId: input.ctxId,
                provider: null,
                toStatus: 'DEDUPED',
                message: 'capture dedup',
              },
            });
          }
        } catch {
          // best-effort marker — the return contract (DEDUPED) must never throw
        }
        return { status: 'DEDUPED' };
      }

      // createMany does not return row ids, so read the snapshot back to link the outbox.
      const snapshot = await client.trackingSnapshot.findFirst({
        where: { eventId: input.eventId },
      });
      if (!snapshot) {
        // Not a duplicate path — indicates a programming/DB error after a successful insert.
        throw new Error(
          `Captured snapshot for eventId ${input.eventId} not found immediately after insert`,
        );
      }

      const priority = HIGH_PRIORITY_EVENT_TYPES.has(input.eventType)
        ? HIGH_PRIORITY
        : NORMAL_PRIORITY;

      await client.trackingOutbox.createMany({
        data: [
          {
            snapshotId: snapshot.id,
            configSnapshot:
              (input.configSnapshot ?? {}) as unknown as InputJsonValue,
            status: 'PENDING',
            nextAttemptAt: new Date(),
            priority,
          },
        ],
        skipDuplicates: true,
      });

      return { status: 'CAPTURED', snapshotId: snapshot.id };
    };

    if (tx) {
      return run(tx);
    }
    return this.pinnedDb().$transaction(run);
  }

  /**
   * Validated-trigger requeue: the canonical Purchase snapshot already exists
   * (instant capture won the race, same deterministic eventId → DEDUPED), but a
   * validated-mode provider was deferred at dispatch time. Revive the outbox + the
   * deferred providers' SKIPPED dispatch rows so the relay re-dispatches the
   * SAME snapshot (same eventId) to them now. Providers already SENT are untouched.
   *
   * Step 3 — DESTINATION SCOPE. The caller keeps its provider-granular signature
   * (a provider's Purchase mode is provider-level today, so every eligible
   * destination of that provider follows it), but the revival itself is
   * destination-granular: the destinations are read from the CAPTURE-TIME refs
   * recorded on the outbox `configSnapshot`, and exactly one row is revived per
   * destination. That is what stops a validated transition for `meta` from
   * reviving an unrelated provider's destinations, and what makes a future
   * per-destination mode a settings-only change.
   *
   * Legacy snapshots (captured before destinations existed) carry no
   * `destinations` array and fall back to the single legacy destination id, which
   * is the identity their rows already hold.
   *
   * Packet25-C census: PINNED on Prisma, not part of the
   * 'tracking.capture' closure. This is an autocommit
   * multi-statement revival (snapshot/outbox reads, per-destination
   * dispatch read-then-write, outbox revive) with its own race
   * shape; it converts as its own granular closure, not folded
   * into the capture ledger leaf.
   */
  async ensureValidatedDispatch(
    eventId: string,
    providers: string[],
  ): Promise<{ requeued: boolean; providers: string[]; destinations: string[] }> {
    if (providers.length === 0)
      return { requeued: false, providers: [], destinations: [] };
    const snapshot = await this.pinnedDb().trackingSnapshot.findFirst({
      where: { eventId },
      select: { id: true },
    });
    if (!snapshot) return { requeued: false, providers: [], destinations: [] };
    const outbox = await this.pinnedDb().trackingOutbox.findFirst({
      where: { snapshotId: snapshot.id },
    });
    if (!outbox) return { requeued: false, providers: [], destinations: [] };

    const config = (outbox.configSnapshot ?? {}) as {
      destinations?: Array<{ provider?: string; destinationId?: string; pixelId?: string }>;
    };
    const capturedRefs = Array.isArray(config.destinations) ? config.destinations : [];

    const revivedProviders = new Set<string>();
    const revived: string[] = [];
    for (const provider of providers) {
      // Capture-time destination refs for this provider. Legacy snapshots have
      // none recorded, so fall back to the pre-Step-3 single identity.
      const refs = capturedRefs.filter((r) => r?.provider === provider);
      const targets = refs.length
        ? refs.map((r) => ({
            destinationId: r.destinationId || LEGACY_DESTINATION_ID,
            pixelId: r.pixelId,
          }))
        : [{ destinationId: LEGACY_DESTINATION_ID, pixelId: undefined }];

      for (const target of targets) {
        const row = await this.pinnedDb().trackingDispatch.findFirst({
          where: {
            snapshotId: snapshot.id,
            provider,
            destinationId: target.destinationId,
          },
        });
        // Only deferred (SKIPPED) rows are revived — SENT/RETRY/FAILED rows keep
        // their state so a validated transition never duplicates a delivery.
        if (row && row.status === 'SKIPPED') {
          await this.pinnedDb().trackingDispatch.update({
            where: { id: row.id },
            data: { status: 'PENDING', errorMsg: null },
          });
          await this.pinnedDb().trackingDispatchEvent.create({
            data: {
              snapshotId: snapshot.id,
              eventId,
              orderId: row.orderId ?? null,
              ctxId: row.ctxId ?? null,
              provider,
              toStatus: 'PENDING',
              message: 'validated requeue: deferred destination revived',
            },
          });
          revivedProviders.add(provider);
          revived.push(`${provider}:${target.destinationId}`);
        } else if (!row) {
          // Destination never dispatched (e.g. the outbox went SENT before it was
          // enabled): create a PENDING row so the next dispatch covers it.
          await this.pinnedDb().trackingDispatch.create({
            data: {
              snapshotId: snapshot.id,
              eventId,
              provider,
              destinationId: target.destinationId,
              pixelId: target.pixelId ?? null,
              status: 'PENDING',
              providerEventId: eventId,
            },
          });
          revivedProviders.add(provider);
          revived.push(`${provider}:${target.destinationId}`);
        }
      }
    }
    // `providers` keeps its original meaning (which providers were revived) so the
    // existing caller/contract is unchanged; `destinations` is the Step 3
    // destination-granular detail.
    if (revived.length === 0)
      return { requeued: false, providers: [], destinations: [] };
    if (outbox.status !== 'PENDING') {
      await this.pinnedDb().trackingOutbox.update({
        where: { id: outbox.id },
        data: {
          status: 'PENDING',
          nextAttemptAt: new Date(),
          lockedAt: null,
          lockedBy: null,
        },
      });
    }
    return {
      requeued: true,
      providers: [...revivedProviders],
      destinations: revived,
    };
  }
}
