import type { TenantJobData } from '../tenancy/tenant-job';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TrackingContext } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { trackingDrizzleDispatcher } from './tracking-dispatcher-drizzle.repository';
import {
  buildAdapterRegistry,
  DispatchResult,
  ProviderConfig,
  TrackingProviderAdapter,
} from './adapters';
import { TrackingContextService } from './tracking-context.service';
import { sanitizeDispatchPayload } from './sanitize-dispatch-payload';
import { IdentityResolutionService } from './identity-resolution.service';
import { getRetryBackoffMs } from './outbox-relay.service';
import { TrackingNormalizer } from './tracking.normalizer';
import { TrackingSettingsService, DEFAULT_SUCCESS_POLICY } from './tracking-settings.service';
import { DlqService } from './dlq.service';
import { ReplayService } from './replay.service';
import {
  TrackingContextView,
  TrackingSnapshotPayload,
} from './tracking-snapshot.types';
import {
  ORDER_LIFECYCLE_EVENT_TYPES,
  SCHEMA_VERSION,
} from './tracking.constants';
import {
  CapturedDestinationRef,
  LEGACY_DESTINATION_ID,
  TrackingDestination,
  findDestination,
  isDestinationDeliverable,
} from './destinations';

/** BullMQ `tracking` job payload produced by the outbox relay (Task 2). */
export interface DispatchJob extends TenantJobData {
  snapshotId: string;
  outboxId: string;
  attemptCount: number;
}

/** TrackingOutbox.configSnapshot shape the dispatcher consumes. */
interface ConfigSnapshot {
  enabledProviders?: string[];
  successPolicy?: string;
  purchaseModes?: { meta?: string; tiktok?: string };
  validatedStatuses?: { meta?: string; tiktok?: string };
  /**
   * Capture-time destination eligibility (Step 3). The dispatcher materializes
   * EXACTLY these destinations — a destination added after the event was captured
   * never receives it. Absent on legacy snapshots, which fall back to a single
   * legacy-identity target per provider.
   */
  destinations?: CapturedDestinationRef[];
  /** Capture-time GA4 server-events opt-in (settings toggle). */
  ga4ServerEvents?: boolean;
}

/**
 * One unit of delivery: a provider + a destination. A provider with destination
 * configuration (meta) fans out to one target per capture-time destination ref; a
 * provider without one (tiktok/ga4/google_ads) yields a single legacy-identity
 * target, preserving its pre-Step-3 behaviour exactly.
 */
interface DispatchTarget {
  provider: string;
  destinationId: string;
  /** Pinned dataset identity (meta). Undefined for providers with no destinations. */
  pixelId?: string;
  /** Purchase timing mode this target follows (recorded per ref at capture). */
  purchaseMode: string;
  /**
   * True when the target came from a capture-time destination ref and must be
   * resolved against the live destination list: a destination removed after
   * capture becomes an observable SKIPPED (`destination_removed`), never a silent
   * drop. A merely DISABLED destination still delivers — disabling is
   * forward-looking.
   */
  destinationBound: boolean;
}

/**
 * Outbox retry schedule (design §4.9/§7.2): 1m -> 10m -> 1h -> 6h -> 24h — see
 * getRetryBackoffMs (shared with the relay/reconciler). Past MAX_OUTBOX_ATTEMPTS
 * the outbox is DEAD (replay is the only way back to PENDING).
 */
const MAX_OUTBOX_ATTEMPTS = 5;

/** Meta hard-rejects a request whose web event_time is older than 7 days (Using the API). */
const WEB_EVENT_AGE_DAYS = 7;
/** Offline/physical_store events may be uploaded within 62 days. */
const OFFLINE_EVENT_AGE_DAYS = 62;

/** Dispatch rows in these statuses are eligible for (re)processing — never SENT/DEAD/SKIPPED/DEDUPED. */
const WORK_SET_STATUSES = new Set(['PENDING', 'SENDING', 'RETRY']);
/** Statuses that count as a provider successfully handled for the outbox terminal decision. */
const TERMINAL_SUCCESS_STATUSES = new Set(['SENT', 'SKIPPED', 'DEDUPED']);

/** Loose shape of the stored `TrackingContext.identifiers` Json blob. */
type StoredIdentifiers = Record<string, Record<string, { value?: string }>>;

/** Source fields carried onto every TrackingDispatchEvent. */
interface DispatchSource {
  snapshotId: string;
  eventId: string;
  orderId?: string | null;
  ctxId?: string | null;
}

/**
 * TrackingDispatcher — the outbox -> adapters -> dispatch-rows pipeline (design §4.7/4.9).
 *
 * For each enabled provider in the outbox configSnapshot whose adapter `supports()`
 * the event type, it find-or-creates a TrackingDispatch row under
 * `@@unique([snapshotId, provider])`, then builds + sends provider-independently
 * (Promise.allSettled — one provider's failure never blocks another). Each provider
 * advances its own dispatch row and appends a TrackingDispatchEvent; the outbox
 * reaches a terminal decision only after all sends settle:
 *
 *  - every eligible provider SENT/SKIPPED/DEDUPED  -> outbox SENT (dispatchedAt)
 *  - zero eligible providers                        -> outbox SENT (NOOP)
 *  - required provider permanently FAILED/DEAD under ALL_SENT -> outbox DEAD
 *  - retryable failures                              -> outbox PENDING (attemptCount++,
 *    nextAttemptAt = now + backoff, lockedAt/lockedBy cleared) or DEAD past MAX_OUTBOX_ATTEMPTS
 *
 * Work-set rule: a dispatch row in a terminal state (SENT/DEAD/SKIPPED/DEDUPED) is
 * never re-processed — only PENDING/SENDING/RETRY rows are.
 */
@Injectable()
export class TrackingDispatcherService {
  private readonly logger = new Logger(TrackingDispatcherService.name);
  private readonly normalizer = new TrackingNormalizer();

  constructor(
    private readonly prisma: PrismaService,
    private readonly context: TrackingContextService,
    private readonly settings: TrackingSettingsService,
    private readonly config: ConfigService,
    private readonly dlq: DlqService,
    private readonly replay: ReplayService,
    private readonly identity: IdentityResolutionService,
    // Packet39-B 'tracking.dispatcher' dual-path (flag OFF).
    @Optional() @Inject(DATABASE_SERVICE) private readonly database?: DatabaseService,
    @Optional() private readonly flags?: ClosureFlagsService,
  ) {}

  private drizzle() {
    return trackingDrizzleDispatcher(this.database, this.flags);
  }

  /**
   * Entry point. Runs the dispatch pipeline and, on any unexpected throw, does a
   * best-effort release of a relay-claimed outbox (stuck CLAIMED -> PENDING with
   * attemptCount++ and a short backoff) before rethrowing — so both the outbox row
   * stays re-claimable and BullMQ retries the job.
   */
  async process(job: DispatchJob, queueJobId?: string): Promise<void> {
    try {
      await this.run(job, queueJobId);
    } catch (err) {
      await this.releaseStuckOutbox(job);
      throw err;
    }
  }

  /** The actual dispatch pipeline (see class docstring); process() wraps it with crash-safety. */
  private async run(job: DispatchJob, queueJobId?: string): Promise<void> {
    const d0 = this.drizzle();
    const snapshot = d0
      ? await d0.repository.snapshotById(d0.tenantId, job.snapshotId)
      : await this.prisma.trackingSnapshot.findFirst({
          where: { id: job.snapshotId },
        });

    // Resolve the canonical dispatch source: the live snapshot, or — after the
    // 90-day retention purge (Phase 7) — the PII-stripped replay archive, so a
    // replayed event stays dispatchable instead of failing on a missing snapshot.
    let eventId: string;
    let eventType: string;
    let eventTime: number | undefined;
    let orderId: string | undefined;
    let ctxId: string | undefined;
    let actionSource: string | undefined;
    let basePayload: TrackingSnapshotPayload;
    if (snapshot) {
      eventId = snapshot.eventId;
      eventType = snapshot.eventType;
      // BigInt → number: guard against corrupted/NaN values from legacy rows.
      // A valid eventTime must be a positive finite integer (unix seconds).
      const rawTime = snapshot.eventTime != null ? Number(snapshot.eventTime) : undefined;
      eventTime =
        rawTime != null && Number.isFinite(rawTime) && rawTime > 0
          ? Math.floor(rawTime)
          : undefined;
      orderId = snapshot.orderId ?? undefined;
      ctxId = snapshot.ctxId ?? undefined;
      actionSource = snapshot.actionSource ?? undefined;
      basePayload = (snapshot.payload ?? {}) as unknown as TrackingSnapshotPayload;
    } else {
      const archive = d0
        ? await d0.repository.archiveBySnapshotId(d0.tenantId, job.snapshotId)
        : await this.prisma.trackingReplayArchive.findFirst({
            where: { snapshotId: job.snapshotId },
          });
      if (!archive) {
        throw new Error(
          `Tracking snapshot ${job.snapshotId} not found (and no replay archive)`,
        );
      }
      this.logger.warn(
        `replay: snapshot ${job.snapshotId} purged; dispatching archived payload`,
      );
      eventId = archive.eventId;
      eventType = archive.eventType;
      const rawTime = archive.eventTime != null ? Number(archive.eventTime) : undefined;
      eventTime =
        rawTime != null && Number.isFinite(rawTime) && rawTime > 0
          ? Math.floor(rawTime)
          : undefined;
      basePayload = (archive.archivedPayload ?? {}) as unknown as TrackingSnapshotPayload;
    }

    const outbox = d0
      ? await d0.repository.outboxById(d0.tenantId, job.outboxId)
      : await this.prisma.trackingOutbox.findFirst({
          where: { id: job.outboxId },
        });
    if (!outbox) throw new Error(`Tracking outbox ${job.outboxId} not found`);

    // Terminal outbox rows are never re-dispatched (relay only claims PENDING anyway).
    if (outbox.status === 'SENT' || outbox.status === 'DEAD') return;

    const qj = queueJobId ?? job.outboxId;
    const source: DispatchSource = {
      snapshotId: job.snapshotId,
      eventId,
      orderId,
      ctxId,
    };

    // For Purchase events, prefer the frozen order-time tracking identity
    // (captured at Purchase creation) over the live TrackingContext row.
    // This ensures the dispatched payload carries the exact identity that
    // existed when the qualifying action occurred — not a mutated later state.
    // Order-lifecycle custom events carry the same frozen shape (frozen at
    // their transition moment), so they follow the identical rule.
    const frozenIdentity = basePayload.trackingIdentity;
    let contextView: TrackingContextView;
    if (
      frozenIdentity &&
      (eventType === 'Purchase' ||
        (ORDER_LIFECYCLE_EVENT_TYPES as readonly string[]).includes(eventType))
    ) {
      contextView = {
        externalId: frozenIdentity.externalId,
        ip: frozenIdentity.ip,
        userAgent: frozenIdentity.userAgent,
        url: frozenIdentity.url,
        referrer: frozenIdentity.referrer,
        fbp: frozenIdentity.fbp,
        fbc: frozenIdentity.fbc,
        gclid: frozenIdentity.gclid,
        ttclid: frozenIdentity.ttclid,
      };
    } else {
      const contextRow = ctxId ? await this.context.getByCtxId(ctxId) : null;
      contextView = this.buildContextView(contextRow);
    }

    // Enrich the canonical payload (live or archived) with the event type + dedup id.
    // The business event time is a BigInt column — it must reach adapters as a number
    // or they fall back to dispatch time (up to 24h wrong after backoff).
    const payload: TrackingSnapshotPayload = {
      ...basePayload,
      eventType,
      eventId,
      ...(eventTime != null ? { eventTime } : {}),
      ...(actionSource != null ? { actionSource } : {}),
    };

    // Wave-2.1 identity-binding at dispatch (Candidate B): for an order-bound
    // customer event, override the per-journey uuid with the stable customer
    // external_id (flag-gated, centralized IdentityResolutionService). Guests,
    // anonymous, and flag-off keep the journey uuid. No TrackingContext rows are
    // rewritten — the binding is resolved per order at dispatch time, so replays
    // reuse the same customer key (replay/dedup consistency preserved).
    const resolvedExternalId = await this.identity.resolveForOrder(
      payload.customerId,
      contextView.externalId,
    );
    if (resolvedExternalId !== undefined) {
      contextView.externalId = resolvedExternalId;
    }

    // Meta EMQ recommendation: resolve the shopper's Facebook user id
    // (fb_login_id) for order-bound events. When resolved, the authoritative
    // server-side account id overrides any mirror-captured value; when
    // unresolvable (no linked Facebook account / guest order) the payload stays
    // unchanged. Like external_id, this is per-order resolution at dispatch
    // time — replays reuse the same key.
    const fbLoginId = await this.identity.resolveFbLoginIdForCustomer(
      payload.customerId,
    );
    if (fbLoginId) {
      payload.customer = { ...payload.customer, fbLoginId };
    }

    const config = (outbox.configSnapshot ?? {}) as ConfigSnapshot;
    const enabledProviders = Array.isArray(config.enabledProviders)
      ? config.enabledProviders
      : [];
    const adapterByProvider = new Map(
      buildAdapterRegistry().map((a) => [a.provider, a]),
    );

    // GA4: validated/offline events have no browser-fired counterpart (design §4.6),
    // so server Measurement Protocol dispatch is allowed even in instant mode. The
    // offline signal is `actionSource = physical_store` at capture time.
    const serverOnly = actionSource === 'physical_store';
    // GA4 server-events toggle (capture-time): server Purchase/Refund may
    // dispatch alongside the browser gtag event — GA4 deduplicates
    // `purchase` on transaction_id, and the snapshot eventId UNIQUE +
    // dispatch-row unique key prevent EcoMate-side duplicates. Other
    // browser-fired funnel events stay browser-only (GA4 MP has no
    // event-level dedup, so a server copy would double-count).
    const ga4ServerOnly =
      serverOnly ||
      (!!config.ga4ServerEvents &&
        (eventType === 'Purchase' || eventType === 'Refund'));

    // Live destination list, read once per dispatch. Used ONLY to detect a
    // destination REMOVED after capture — never to add one (a destination added
    // today must not receive a historical event). Tokens are read separately in
    // buildCfg so rotation works.
    const liveDestinations = await this.settings.getMetaDestinations();

    const captureRefs = Array.isArray(config.destinations)
      ? config.destinations
      : [];
    const providerPurchaseMode = (provider: string): string =>
      provider === 'meta'
        ? config.purchaseModes?.meta || 'validated'
        : provider === 'tiktok'
          ? config.purchaseModes?.tiktok || 'validated'
          : 'instant';

    // Build the work set as (provider, destination) TARGETS. Provider isolation is
    // preserved: Meta=instant / TikTok=validated share one canonical snapshot +
    // eventId, but each target dispatches only on its own timing. A deferred target
    // is SKIPPED (revived later by ensureValidatedDispatch when its validated
    // transition lands) — never sent early, never duplicated.
    const targets: DispatchTarget[] = [];
    for (const provider of enabledProviders) {
      const refs = captureRefs.filter((r) => r?.provider === provider);
      if (refs.length) {
        for (const ref of refs) {
          targets.push({
            provider,
            destinationId: ref.destinationId || LEGACY_DESTINATION_ID,
            pixelId: ref.pixelId,
            purchaseMode: ref.purchaseMode || providerPurchaseMode(provider),
            destinationBound: true,
          });
        }
      } else {
        // Legacy snapshot (captured before destinations existed) or a provider
        // with no destination model: one legacy-identity target, behaviour
        // unchanged from pre-Step-3.
        targets.push({
          provider,
          destinationId: LEGACY_DESTINATION_ID,
          purchaseMode: providerPurchaseMode(provider),
          destinationBound: false,
        });
      }
    }

    const eligible: Array<{
      provider: string;
      destinationId: string;
      pixelId?: string;
      adapter: TrackingProviderAdapter;
    }> = [];
    for (const target of targets) {
      const adapter = adapterByProvider.get(target.provider);
      if (!adapter) {
        this.logger.warn(
          `No adapter registered for enabled provider '${target.provider}' (snapshot ${job.snapshotId})`,
        );
        continue;
      }

      // Removal check: a destinationBound target whose destination no longer
      // exists (or was soft-removed) becomes an OBSERVABLE SKIPPED with a stable
      // reason, replacing the pre-Step-3 silent `continue` that let the outbox
      // reach SENT through a NOOP. Historical dispatch identity is preserved —
      // the row keeps its destinationId; nothing is deleted.
      if (
        target.destinationBound &&
        !this.isDeliverable(liveDestinations, target.destinationId)
      ) {
        await this.recordSkipped(
          source,
          target.provider,
          target.destinationId,
          qj,
          'destination_removed',
        );
        continue;
      }

      if (
        !adapter.supports(eventType, {
          serverOnly: target.provider === 'ga4' ? ga4ServerOnly : serverOnly,
        })
      ) {
        await this.recordSkipped(source, target.provider, target.destinationId, qj);
        continue;
      }
      if (!this.isTargetPurchaseEligible(target, payload)) {
        await this.recordSkipped(
          source,
          target.provider,
          target.destinationId,
          qj,
          `deferred: destination purchase mode does not match snapshot triggerMode '${payload.triggerMode ?? 'unset'}'`,
        );
        continue;
      }
      eligible.push({
        provider: target.provider,
        destinationId: target.destinationId,
        pixelId: target.pixelId,
        adapter,
      });
    }

    // 7-day event-age guard (Decision B / R2): Meta's API rejects a whole
    // request whose web event_time is older than 7 days. DEAD such events here —
    // with the reason recorded — instead of sending a guaranteed-rejected
    // request. Offline (physical_store) events may be uploaded within 62 days.
    // Gated by tracking_event_age_guard (default ON; explicit 'false' disables).
    if (await this.ageGuardEnabled()) {
      const maxAgeDays =
        actionSource === 'physical_store'
          ? OFFLINE_EVENT_AGE_DAYS
          : WEB_EVENT_AGE_DAYS;
      if (eventTime != null) {
        const ageSec = Math.floor(Date.now() / 1000) - eventTime;
        if (ageSec > maxAgeDays * 86_400) {
          const msg = `event-time guard: event_time ${eventTime} is ${Math.max(0, Math.floor(ageSec / 86_400))}d old (> ${maxAgeDays}d)`;
          await this.terminalOutbox(
            source,
            outbox,
            'DEAD',
            qj,
            msg,
            msg,
            payload,
            eligible,
          );
          return;
        }
      }
    }

    // Provider/destination independence: one target's throw/refusal never blocks
    // the others (Step 3 requirement — Meta destination A succeeding must not be
    // held hostage by Meta destination B failing).
    const settled = await Promise.allSettled(
      eligible.map(({ provider, destinationId, pixelId, adapter }) =>
        this.dispatchProvider(
          provider,
          destinationId,
          pixelId,
          adapter,
          source,
          payload,
          contextView,
          qj,
        ),
      ),
    );

    // Keyed by (provider, destinationId) so two destinations of the same provider
    // can never collapse into one status — the outbox decision must see N rows.
    const statusByTarget = new Map<string, string>();
    let firstError: string | null = null;
    settled.forEach((result, i) => {
      const { provider, destinationId } = eligible[i];
      const key = `${provider}:${destinationId}`;
      if (result.status === 'fulfilled') {
        statusByTarget.set(key, result.value.status);
        if (result.value.errorMsg && !firstError) firstError = result.value.errorMsg;
      } else {
        statusByTarget.set(key, 'FAILED');
        if (!firstError) {
          firstError = (result.reason as Error)?.message ?? 'dispatch threw';
        }
      }
    });

    await this.advanceOutbox(
      source,
      outbox,
      config,
      statusByTarget,
      qj,
      firstError,
      payload,
      eligible,
    );
  }

  /**
   * Crash-safety: if run() threw, the relay's CLAIM on the outbox would otherwise
   * leave the row permanently unclaimable (the relay claims only PENDING rows, and
   * the Phase 5 reconciler isn't wired yet). Best-effort reset a stuck CLAIMED row
   * to PENDING with attemptCount++ and the schedule's next backoff so the next
   * relay sweep can re-pick it. Already-advanced rows (PENDING from the retry
   * path, or terminal SENT/DEAD) are left untouched so attempts are not
   * double-counted and terminal decisions are never unwound. The caller rethrows
   * so BullMQ retries too.
   */
  private async releaseStuckOutbox(job: DispatchJob): Promise<void> {
    try {
      const d = this.drizzle();
      if (d) {
        await d.repository.releaseStuckOutbox(
          d.tenantId,
          job.outboxId,
          (next) => new Date(Date.now() + getRetryBackoffMs(next)),
        );
        return;
      }
      const outbox = await this.prisma.trackingOutbox.findFirst({
        where: { id: job.outboxId },
      });
      if (!outbox || outbox.status !== 'CLAIMED') return;
      await this.prisma.trackingOutbox.update({
        where: { id: outbox.id },
        data: {
          status: 'PENDING',
          attemptCount: outbox.attemptCount + 1,
          nextAttemptAt: new Date(Date.now() + getRetryBackoffMs(outbox.attemptCount + 1)),
          lockedAt: null,
          lockedBy: null,
        },
      });
    } catch {
      // DB itself may be down — the BullMQ job retry remains the backstop.
    }
  }

  /**
   * One provider's full dispatch lifecycle: find-or-create row -> SENDING -> build ->
   * send -> terminal row state. Always returns (never throws past the caller) so the
   * outbox terminal decision sees every provider outcome.
   */
  private async dispatchProvider(
    provider: string,
    destinationId: string,
    pixelId: string | undefined,
    adapter: TrackingProviderAdapter,
    source: DispatchSource,
    payload: TrackingSnapshotPayload,
    contextView: TrackingContextView,
    queueJobId: string,
  ): Promise<{ status: string; errorMsg?: string }> {
    try {
      const { row: dispatch, created } = await this.ensureDispatchRow(
        source,
        provider,
        destinationId,
        queueJobId,
        {
          status: 'PENDING',
          pixelId,
          adapterVersion: adapter.version,
          providerApiVersion: adapter.providerApiVersion,
          normalizerVersion: this.normalizer.version,
        },
      );
      if (created) {
        await this.appendDispatchEvent(
          source,
          provider,
          queueJobId,
          null,
          'PENDING',
          0,
          'dispatch row created',
        );
      }

      // Work-set: only PENDING/SENDING/RETRY rows are (re)processed.
      if (!WORK_SET_STATUSES.has(dispatch.status)) {
        return { status: dispatch.status };
      }

      await this.updateDispatch(dispatch.id, { status: 'SENDING' });
      await this.appendDispatchEvent(
        source,
        provider,
        queueJobId,
        dispatch.status,
        'SENDING',
        dispatch.attemptCount,
        null,
      );

      const built = adapter.build(payload, contextView, this.normalizer);
      if (!built) {
        await this.updateDispatch(dispatch.id, {
          status: 'SKIPPED',
          errorMsg: 'build refused',
        });
        await this.appendDispatchEvent(
          source,
          provider,
          queueJobId,
          'SENDING',
          'SKIPPED',
          dispatch.attemptCount,
          'adapter build() refused the payload',
        );
        return { status: 'SKIPPED' };
      }

      // skipReason (P1 fix): the provider guarantees rejection (e.g. Meta
      // 2804050 — empty user_data). Record a terminal SKIPPED row with the
      // reason — observable in monitoring, never a doomed POST.
      if (built.skipReason) {
        await this.updateDispatch(dispatch.id, {
          status: 'SKIPPED',
          errorMsg: built.skipReason,
        });
        await this.appendDispatchEvent(
          source,
          provider,
          queueJobId,
          'SENDING',
          'SKIPPED',
          dispatch.attemptCount,
          built.skipReason,
        );
        return { status: 'SKIPPED' };
      }

      const cfg = await this.buildCfg(
        provider,
        destinationId,
        pixelId ?? dispatch.pixelId ?? undefined,
      );
      const result = await adapter.send(built, cfg);
      const status = this.classify(result);
      const errorMsg = result.ok ? null : result.rawResponse ?? 'send failed';

      // Sanitized + bounded copy of what was actually sent, for debugging
      // "what did we really POST?". NOT the exact wire payload: secrets are
      // redacted and structure truncated, and the wrapper records `truncated`
      // and `redactedPaths` so the UI can disclose that it is incomplete.
      // Safe by construction: adapters hash customer PII before the wire body
      // and credentials travel in the URL/headers, never in the payload body.
      const sanitizedPayload = sanitizeDispatchPayload(built);

      await this.updateDispatch(dispatch.id, {
        status,
        attemptCount: dispatch.attemptCount + 1,
        providerEventId: result.providerEventId ?? dispatch.providerEventId,
        httpStatus: result.httpStatus ?? null,
        responseBody: result.rawResponse ?? null,
        payloadSnapshot: sanitizedPayload as any,
        errorMsg,
      });
      await this.appendDispatchEvent(
        source,
        provider,
        queueJobId,
        'SENDING',
        status,
        dispatch.attemptCount + 1,
        errorMsg,
      );

      // Informational EMQ quality flag (Decision C): the event was accepted, but
      // surfaced in the monitoring timeline so low-match-key events are visible.
      if (result.ok && built.qualityFlags?.length) {
        await this.appendDispatchEvent(
          source,
          provider,
          queueJobId,
          'SENDING',
          'SENT',
          dispatch.attemptCount + 1,
          `match-key quality: ${built.qualityFlags.join(', ')}`,
        );
      }

      return { status, errorMsg: errorMsg ?? undefined };
    } catch (err) {
      const message = (err as Error)?.message ?? 'dispatch error';
      this.logger.error(`Dispatch to ${provider} failed: ${message}`);
      // Best-effort: record the unexpected failure on the row so a retry/replay can see it.
      try {
        const d = this.drizzle();
        const row = d
          ? await d.repository.dispatchByTarget(
              d.tenantId,
              source.snapshotId,
              provider,
              destinationId,
            )
          : await this.prisma.trackingDispatch.findFirst({
              where: {
                snapshotId: source.snapshotId,
                provider,
                destinationId,
              },
            });
        if (row) {
          await this.updateDispatch(row.id, {
            status: 'FAILED',
            errorMsg: message,
          });
        }
      } catch {
        // DB itself may be down; the outbox retry path still records the failure.
      }
      return { status: 'FAILED', errorMsg: message };
    }
  }

  /** map a DispatchResult onto a TrackingDispatch terminal status. */
  private classify(result: DispatchResult): string {
    if (result.ok) return 'SENT';
    return result.retryable ? 'RETRY' : 'FAILED';
  }

  /**
   * Find-or-create a TrackingDispatch row for one (snapshot, provider,
   * destination). The DB `@@unique([snapshotId, provider, destinationId])`
   * constraint makes concurrent creates safe: a P2002 loser re-reads the winner.
   */
  private async ensureDispatchRow(
    source: DispatchSource,
    provider: string,
    destinationId: string,
    queueJobId: string,
    opts: {
      status: 'PENDING' | 'SKIPPED';
      pixelId?: string | null;
      adapterVersion?: number | null;
      providerApiVersion?: string | null;
      payloadVersion?: number | null;
      normalizerVersion?: number | null;
    },
  ): Promise<{ row: any; created: boolean }> {
    const where = {
      snapshotId: source.snapshotId,
      provider,
      destinationId,
    };
    const d = this.drizzle();
    if (d) {
      return d.repository.ensureDispatchRow(d.tenantId, {
        snapshotId: source.snapshotId,
        eventId: source.eventId,
        orderId: source.orderId ?? null,
        ctxId: source.ctxId ?? null,
        queueJobId,
        provider,
        destinationId,
        pixelId: opts.pixelId ?? null,
        status: opts.status,
        adapterVersion:
          opts.status === 'PENDING' ? opts.adapterVersion ?? null : null,
        providerApiVersion:
          opts.status === 'PENDING' ? opts.providerApiVersion ?? null : null,
        payloadVersion:
          opts.status === 'PENDING'
            ? opts.payloadVersion ?? SCHEMA_VERSION
            : null,
        normalizerVersion:
          opts.status === 'PENDING' ? opts.normalizerVersion ?? null : null,
      });
    }
    const existing = await this.prisma.trackingDispatch.findFirst({ where });
    if (existing) return { row: existing, created: false };

    try {
      const row = await this.prisma.trackingDispatch.create({
        data: {
          snapshotId: source.snapshotId,
          eventId: source.eventId,
          orderId: source.orderId ?? null,
          ctxId: source.ctxId ?? null,
          queueJobId,
          provider,
          destinationId,
          // Pinned delivery identity. Deliberately NOT the access token — the
          // token is re-read per attempt so rotation works without rewriting
          // historical rows.
          pixelId: opts.pixelId ?? null,
          status: opts.status,
          providerEventId: source.eventId,
          attemptCount: 0,
          // Version columns are null for SKIPPED/DEDUPED (no send happened).
          adapterVersion: opts.status === 'PENDING' ? opts.adapterVersion ?? null : null,
          providerApiVersion:
            opts.status === 'PENDING' ? opts.providerApiVersion ?? null : null,
          payloadVersion:
            opts.status === 'PENDING' ? opts.payloadVersion ?? SCHEMA_VERSION : null,
          normalizerVersion:
            opts.status === 'PENDING' ? opts.normalizerVersion ?? null : null,
        },
      });
      return { row, created: true };
    } catch (err) {
      if ((err as { code?: string })?.code === 'P2002') {
        const winner = await this.prisma.trackingDispatch.findFirst({ where });
        if (winner) return { row: winner, created: false };
      }
      throw err;
    }
  }

  /**
   * Per-TARGET Purchase timing gate. Non-Purchase events, offline triggers
   * (POS / lead-recovery, no browser counterpart), and legacy snapshots without a
   * triggerMode always pass. Otherwise a target dispatches only when ITS recorded
   * purchase mode matches the snapshot trigger.
   *
   * The mode is read from the target (capture-time ref) rather than re-derived
   * from a provider-level setting here. Today every destination of a provider
   * carries the same provider-level mode, so behaviour is identical to
   * pre-Step-3; when a per-destination mode is introduced, only the ref builder
   * changes — this gate, the schema, and the outbox model stay as they are.
   *
   * **offline (POS):** bypasses the gate entirely — POS orders have no browser
   * pixel counterpart, so server-side dispatch is the only channel and all
   * enabled destinations must receive the event immediately.
   *
   * **legacy (triggerMode absent):** also bypasses the gate — snapshots created
   * before the triggerMode feature was introduced predate per-provider timing
   * configuration and must not be silently dropped.
   */
  private isTargetPurchaseEligible(
    target: DispatchTarget,
    payload: TrackingSnapshotPayload,
  ): boolean {
    if (payload.eventType !== 'Purchase') return true;
    const trigger = payload.triggerMode;
    if (!trigger || trigger === 'offline') return true;
    const mode = target.purchaseMode || 'validated';
    if (mode === 'validated') return trigger === 'validated';
    return trigger === 'instant' || trigger === 'browser';
  }

  /**
   * Whether a capture-time destination is still deliverable. Only REMOVAL (soft
   * delete) blocks delivery; a destination that is merely `enabled: false` still
   * receives events captured while it was enabled — disabling is forward-looking
   * and must never retroactively drop an already-captured event.
   */
  private isDeliverable(
    liveDestinations: TrackingDestination[],
    destinationId: string,
  ): boolean {
    return isDestinationDeliverable(liveDestinations, destinationId);
  }

  /** Record an enabled-but-unsupported/deferred/removed target as a terminal SKIPPED dispatch row. */
  private async recordSkipped(
    source: DispatchSource,
    provider: string,
    destinationId: string,
    queueJobId: string,
    reason = 'provider does not support this event type in this mode',
  ): Promise<void> {
    const { row, created } = await this.ensureDispatchRow(
      source,
      provider,
      destinationId,
      queueJobId,
      { status: 'SKIPPED' },
    );
    if (created) {
      await this.appendDispatchEvent(
        source,
        provider,
        queueJobId,
        null,
        'SKIPPED',
        0,
        reason,
      );
    } else if (row.status !== 'SKIPPED' && row.status !== 'SENT') {
      // A non-terminal row that is now ineligible is parked as SKIPPED (audit only).
      await this.updateDispatch(row.id, { status: 'SKIPPED', errorMsg: reason });
      await this.appendDispatchEvent(
        source,
        provider,
        queueJobId,
        row.status,
        'SKIPPED',
        row.attemptCount,
        reason,
      );
    }
  }

  /**
   * Outbox terminal decision — SENT, DEAD, or PENDING-with-backoff (lock released).
   *
   * Step 3 — DESTINATION-AWARE COMPLETION. `statusByTarget` holds one entry per
   * (provider, destination) target, including targets already terminal from an
   * earlier attempt (an already-SENT target re-reports SENT from the work-set
   * short-circuit), so the decision sees the whole fan-out.
   *
   * The policy itself is unchanged (`ALL_SENT` by default, now actually recorded
   * on the snapshot rather than re-defaulted). What changed is the ORDER of
   * evaluation: a permanently-failed destination no longer DEADs the outbox while
   * a sibling destination is still RETRY-able. Previously a single dead
   * destination aborted the outbox and stopped retrying a sibling that had merely
   * hit a transient error — one destination's permanent failure must not deny
   * another destination its delivery.
   */
  private async advanceOutbox(
    source: DispatchSource,
    outbox: any,
    config: ConfigSnapshot,
    statusByTarget: Map<string, string>,
    queueJobId: string,
    firstError: string | null,
    payload?: TrackingSnapshotPayload,
    eligible?: Array<{ provider: string; destinationId: string; adapter: TrackingProviderAdapter }>,
  ): Promise<void> {
    const statuses = [...statusByTarget.values()];
    const successPolicy = config.successPolicy ?? DEFAULT_SUCCESS_POLICY;

    // Zero eligible targets: nothing to send — terminal success by NOOP.
    if (statuses.length === 0) {
      await this.terminalOutbox(
        source,
        outbox,
        'SENT',
        queueJobId,
        null,
        'no eligible providers (NOOP)',
      );
      return;
    }

    if (statuses.every((s) => TERMINAL_SUCCESS_STATUSES.has(s))) {
      await this.terminalOutbox(
        source,
        outbox,
        'SENT',
        queueJobId,
        null,
        'all destinations dispatched',
      );
      return;
    }

    // A target still in flight is the ONLY reason to keep retrying. Checked
    // BEFORE the permanent-failure branch so a dead destination cannot cut short
    // a sibling's retry cycle.
    const hasRetryable = statuses.some(
      (s) => !TERMINAL_SUCCESS_STATUSES.has(s) && s !== 'FAILED' && s !== 'DEAD',
    );
    if (hasRetryable) {
      const nextAttempt = outbox.attemptCount + 1;
      if (nextAttempt > MAX_OUTBOX_ATTEMPTS) {
        await this.terminalOutbox(
          source,
          outbox,
          'DEAD',
          queueJobId,
          firstError,
          `max attempts (${MAX_OUTBOX_ATTEMPTS}) exceeded: ${firstError ?? ''}`,
          payload,
          eligible,
        );
        return;
      }
      await this.updateOutbox(outbox.id, {
        status: 'PENDING',
        attemptCount: nextAttempt,
        nextAttemptAt: new Date(Date.now() + getRetryBackoffMs(nextAttempt)),
        clearLock: true,
        lastError: firstError,
      });
      await this.appendDispatchEvent(
        source,
        null,
        queueJobId,
        outbox.status,
        'PENDING',
        nextAttempt,
        firstError,
      );
      return;
    }

    // Nothing retryable is left. Under ALL_SENT an unmet destination is terminal
    // failure for the outbox; under ANY_SENT/N_SENT the branch below can still
    // resolve it as delivered once at least one destination succeeded. The
    // evaluator is policy-aware so implementing those policies later is a settings
    // change, not a redesign of this method.
    const hasPermanentFailure = statuses.some(
      (s) => s === 'FAILED' || s === 'DEAD',
    );
    if (successPolicy === 'ALL_SENT' && hasPermanentFailure) {
      await this.terminalOutbox(
        source,
        outbox,
        'DEAD',
        queueJobId,
        firstError,
        `ALL_SENT policy unmet: ${firstError ?? 'destination permanently failed'}`,
        payload,
        eligible,
      );
      return;
    }
    if (hasPermanentFailure) {
      await this.terminalOutbox(
        source,
        outbox,
        'DEAD',
        queueJobId,
        firstError,
        `${successPolicy} policy unmet: ${firstError ?? 'destination permanently failed'}`,
        payload,
        eligible,
      );
      return;
    }

    // Defensive: no retryable and no permanent failure can only mean an
    // unrecognised status. Terminalise rather than leaving the row unclaimable.
    await this.terminalOutbox(
      source,
      outbox,
      'SENT',
      queueJobId,
      null,
      'no further work (terminal)',
    );
  }

  /** Write a terminal outbox status (SENT or DEAD) + its transition event. */
  private async terminalOutbox(
    source: DispatchSource,
    outbox: any,
    status: 'SENT' | 'DEAD',
    queueJobId: string,
    lastError: string | null,
    message: string,
    payload?: TrackingSnapshotPayload,
    eligible?: Array<{
      provider: string;
      destinationId: string;
      adapter: TrackingProviderAdapter;
    }>,
  ): Promise<void> {
    await this.updateOutbox(outbox.id, {
      status,
      ...(status === 'SENT' ? { dispatchedAt: new Date() } : {}),
      ...(lastError ? { lastError } : {}),
    });
    await this.appendDispatchEvent(
      source,
      null,
      queueJobId,
      outbox.status,
      status,
      outbox.attemptCount,
      message,
    );
    if (status === 'DEAD') {
      await this.mirrorDeadOutbox(source, outbox, message);
      if (payload && eligible) {
        await this.archiveDeadOutbox(source, outbox, payload, eligible);
      }
    }
  }

  /**
   * Best-effort PII-stripped replay archive write for a DEAD outbox (design
   * §4.10). `ReplayService.archive` does the hashing + upsert; a write failure
   * is swallowed — the DB DEAD row is the durable record and replay still works
   * off the live snapshot until retention purges it.
   */
  private async archiveDeadOutbox(
    source: DispatchSource,
    outbox: any,
    payload: TrackingSnapshotPayload,
    eligible: Array<{
      provider: string;
      destinationId: string;
      adapter: TrackingProviderAdapter;
    }>,
  ): Promise<void> {
    try {
      await this.replay.archive({
        snapshotId: source.snapshotId,
        eventId: source.eventId,
        eventType: (payload.eventType as string) ?? '',
        eventTime: BigInt(payload.eventTime as number),
        payload,
        configSnapshot: (outbox.configSnapshot ?? {}) as Record<string, unknown>,
        versions: this.buildVersions(eligible),
      });
    } catch (err) {
      this.logger.warn(
        `Replay archive write failed for outbox ${outbox.id}: ${err}`,
      );
    }
  }

  /**
   * Pinned versions recorded at DEAD time (replay's version-pinning substrate,
   * design §4.10). Flat fields carry the schema/payload/normalizer versions and
   * the first eligible adapter as the representative; `providers` records every
   * dispatched provider's adapter + provider-API version so replay can resolve
   * each provider against the version it actually ran under.
   */
  private buildVersions(
    eligible: Array<{
      provider: string;
      destinationId: string;
      adapter: TrackingProviderAdapter;
    }>,
  ): Record<string, unknown> {
    const providers: Record<string, { adapterVersion: number; providerApiVersion: string }> =
      {};
    // Per-destination pinning (Step 3): the provider-level map is retained for
    // backward compatibility with existing replay version resolution, and a
    // destination-scoped map is added so a future per-destination adapter version
    // can be resolved without re-archiving.
    const destinations: Record<
      string,
      { provider: string; destinationId: string; adapterVersion: number; providerApiVersion: string }
    > = {};
    for (const { provider, destinationId, adapter } of eligible) {
      providers[provider] = {
        adapterVersion: adapter.version,
        providerApiVersion: adapter.providerApiVersion,
      };
      destinations[`${provider}:${destinationId}`] = {
        provider,
        destinationId,
        adapterVersion: adapter.version,
        providerApiVersion: adapter.providerApiVersion,
      };
    }
    const adapter = eligible[0]?.adapter;
    return {
      schemaVersion: SCHEMA_VERSION,
      payloadVersion: SCHEMA_VERSION,
      normalizerVersion: this.normalizer.version,
      adapterVersion: adapter?.version ?? null,
      providerApiVersion: adapter?.providerApiVersion ?? null,
      providers,
      destinations,
    };
  }

  /**
   * Best-effort mirror of a DEAD outbox onto the `tracking-dlq` queue (design
   * §7.3) for ops visibility. The DB DEAD row is the durable record, so a
   * mirror failure is swallowed and must never affect the dispatch result —
   * which has already been committed by the time the mirror runs.
   */
  private async mirrorDeadOutbox(
    source: DispatchSource,
    outbox: any,
    message: string,
  ): Promise<void> {
    try {
      await this.dlq.mirror(
        outbox.id,
        source.snapshotId,
        null,
        message ?? null,
        outbox.attemptCount,
      );
    } catch (err) {
      this.logger.warn(`DLQ mirror failed for outbox ${outbox.id}: ${err}`);
    }
  }

  /**
   * Resolve the per-target cfg the adapter's send() reads, incl. test codes.
   *
   * CREDENTIAL IMMUTABILITY (Step 3): the ACCESS TOKEN is read live on every
   * attempt so a rotated/expired credential can succeed on retry instead of
   * failing identically five times and DEADing a recoverable event. The PIXEL ID
   * is taken from the dispatch row's pinned value when present, so editing a
   * destination's pixel id cannot silently re-target historical events at a
   * different dataset — a pixel change is a NEW destination.
   */
  private async buildCfg(
    provider: string,
    destinationId: string,
    pinnedPixelId?: string,
  ): Promise<ProviderConfig> {
    switch (provider) {
      case 'meta': {
        const destinations = await this.settings.getMetaDestinations();
        const dest = findDestination(destinations, destinationId);
        const currentPixelId = dest?.pixelId;
        if (pinnedPixelId && currentPixelId && pinnedPixelId !== currentPixelId) {
          this.logger.warn(
            `Destination '${destinationId}' pixel id changed (pinned ${pinnedPixelId}, current ${currentPixelId}); delivering with the pinned identity`,
          );
        }
        // Test code is honoured only when THIS destination's own test-mode flag is
        // on, so a leftover code can never leak into production traffic.
        const testEventCode =
          dest && dest.testMode && dest.testEventCode
            ? dest.testEventCode
            : undefined;
        return {
          pixelId:
            pinnedPixelId ||
            currentPixelId ||
            (await this.settings.get('tracking_meta_pixel_id', 'META_PIXEL_ID')) ||
            undefined,
          accessToken: dest?.accessToken || undefined,
          testEventCode,
        };
      }
      case 'tiktok':
        return {
          pixelCode:
            (await this.settings.get('tracking_tiktok_pixel_code', 'TIKTOK_PIXEL_CODE')) ??
            undefined,
          accessToken:
            (await this.settings.get('tracking_tiktok_access_token', 'TIKTOK_ACCESS_TOKEN')) ??
            undefined,
          testEventCode:
            (await this.settings.getTestEventCode('tiktok')) ?? undefined,
        };
      case 'ga4': {
        // Tenant settings first, legacy env fallback (resolved in one place
        // so browser + server can never point at different GA4 properties).
        const ga4 = await this.settings.getGa4ServerConfig();
        return {
          measurementId: ga4.measurementId,
          apiSecret: ga4.apiSecret,
        };
      }
      case 'google_ads':
        return {
          conversionId: this.config.get('GA_ADS_CONVERSION_ID') || undefined,
          conversionLabel: this.config.get('GA_ADS_CONVERSION_LABEL') || undefined,
        };
      default:
        return {};
    }
  }

  /** Map the stored TrackingContext row onto the adapter-facing context view. */
  private buildContextView(context: TrackingContext | null): TrackingContextView {
    if (!context) return {};
    const identifiers = (context.identifiers ?? {}) as StoredIdentifiers;
    return {
      externalId: context.externalId,
      ip: context.ip ?? undefined,
      userAgent: context.userAgent ?? undefined,
      url: context.url ?? undefined,
      referrer: context.referrer ?? undefined,
      fbp: identifiers.meta?.fbp?.value,
      fbc: identifiers.meta?.fbc?.value,
      gaClientId: identifiers.google?.gaClientId?.value,
      gaSessionId: identifiers.google?.gaSessionId?.value,
      gclid: identifiers.google?.gclid?.value,
      ttclid: identifiers.tiktok?.ttclid?.value,
    };
  }

  /** tracking_event_age_guard — default ON (safety guard); explicit 'false' disables per server. */
  private async ageGuardEnabled(): Promise<boolean> {
    return this.settings.isEnabledOrDefault(
      'tracking_event_age_guard',
      true,
      'TRACKING_EVENT_AGE_GUARD',
    );
  }

  /** Packet39-B dual-path dispatch update (flag OFF = Prisma). */
  private async updateDispatch(
    id: string,
    data: {
      status: string;
      errorMsg?: string | null;
      attemptCount?: number;
      providerEventId?: string | null;
      httpStatus?: number | null;
      responseBody?: string | null;
      payloadSnapshot?: unknown;
    },
  ): Promise<void> {
    const d = this.drizzle();
    if (d) return d.repository.updateDispatch(d.tenantId, id, data);
    await this.prisma.trackingDispatch.update({
      where: { id },
      data: data as any,
    });
  }

  /** Packet39-B dual-path outbox update (flag OFF = Prisma). */
  private async updateOutbox(
    id: string,
    data: {
      status: string;
      attemptCount?: number;
      nextAttemptAt?: Date;
      dispatchedAt?: Date;
      lastError?: string | null;
      clearLock?: boolean;
    },
  ): Promise<void> {
    const d = this.drizzle();
    if (d) return d.repository.updateOutbox(d.tenantId, id, data);
    const { clearLock, ...rest } = data;
    await this.prisma.trackingOutbox.update({
      where: { id },
      data: {
        ...rest,
        ...(clearLock ? { lockedAt: null, lockedBy: null } : {}),
      } as any,
    });
  }

  private async appendDispatchEvent(
    source: DispatchSource,
    provider: string | null,
    queueJobId: string,
    fromStatus: string | null,
    toStatus: string,
    attempt?: number,
    message?: string | null,
  ): Promise<void> {
    const input = {
      snapshotId: source.snapshotId,
      eventId: source.eventId,
      orderId: source.orderId ?? null,
      ctxId: source.ctxId ?? null,
      provider,
      queueJobId,
      fromStatus,
      toStatus,
      attempt,
      message: message ?? null,
    };
    const d = this.drizzle();
    if (d) return d.repository.appendDispatchEvent(d.tenantId, input);
    await this.prisma.trackingDispatchEvent.create({ data: input });
  }
}
