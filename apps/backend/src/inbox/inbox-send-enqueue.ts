/**
 * Outbound-send enqueue target choice (Round 2 Stage 4 prerequisite).
 *
 * Exactly ONE enqueue target per tenant, never both (SENDS.md rule 1):
 * tenants listed in `INBOX_GO_SEND_TENANT_IDS` enqueue to the Go
 * sender's Redis list; everyone else keeps the BullMQ `inbox-send`
 * queue. Default (unset/empty) = BullMQ for all — deploying this code
 * changes nothing until the canary list is set. `*` means every tenant
 * (final flip). The list is read per send so a config change needs
 * only a tenant-api restart, and a tenant is never in both queues for
 * the same message: the choice is made once, here, before any enqueue.
 *
 * No fallback on Go-enqueue failure: if Redis errors after the RPUSH
 * may have landed, falling back to BullMQ could double-send (Node's
 * attemptSend does not claim atomically). The error propagates, the
 * row stays QUEUED, and it can be re-enqueued under the same
 * idempotency key (SENDS.md rule 2).
 */
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type Redis from 'ioredis';
import { createInboxRedis } from './inbox-events.service';

export const GO_SEND_QUEUE_KEY = 'inbox:send:queue';
export const GO_SEND_DEDUPE_PREFIX = 'inbox:send:enqueued:';
/** 24h, BullMQ jobId parity (SENDS.md). */
export const GO_SEND_DEDUPE_TTL_SECONDS = 24 * 60 * 60;

/** Go domain actor kinds (SENDS.md §2.5 seam). */
export type GoSendActorKind = 'staff' | 'ai' | 'system' | 'customer';

export interface GoSendJob {
  tenantId: string;
  messageId: string;
  actor: { kind: GoSendActorKind; userId: string };
  approvalState: 'approved';
  idempotencyKey: string;
  attempt: 1;
  enqueuedAt: string;
}

/** Parse `INBOX_GO_SEND_TENANT_IDS` (comma-separated tenant UUIDs, or `*`). */
export function parseGoSendTenantIds(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean),
  );
}

export function isGoSendTenant(
  tenantId: string,
  raw: string | undefined = process.env.INBOX_GO_SEND_TENANT_IDS,
): boolean {
  const ids = parseGoSendTenantIds(raw);
  return ids.has('*') || ids.has(tenantId);
}

export function buildGoSendJob(input: {
  tenantId: string;
  messageId: string;
  userId?: string;
  /**
   * Packet45-D sweep parity (Go Packet44-D): original stamp
   * actor for a swept row. Omitted = create-path staff send.
   * approvalState stays 'approved' — the sweep holds
   * pending/rejected rows and never enqueues them, so an
   * enqueued job is approved or never-stamped (staff
   * default), exactly like Go sendqueue.NewJob.
   */
  actor?: { kind: GoSendActorKind; userId?: string | null };
  now?: Date;
}): GoSendJob {
  return {
    tenantId: input.tenantId,
    messageId: input.messageId,
    actor: input.actor
      ? { kind: input.actor.kind, userId: input.actor.userId ?? '' }
      : { kind: 'staff', userId: input.userId ?? '' },
    approvalState: 'approved',
    idempotencyKey: `inbox-send-${input.messageId}`,
    attempt: 1,
    enqueuedAt: (input.now ?? new Date()).toISOString(),
  };
}

/**
 * Atomic dedupe + enqueue: SET NX the dedupe key and RPUSH the job in
 * one Lua step, so two concurrent enqueues of the same message produce
 * exactly one job, and a crash cannot leave the dedupe key set with no
 * job behind it. Returns 1 when enqueued, 0 when already enqueued.
 */
export const GO_SEND_ENQUEUE_LUA = `
if redis.call('SET', KEYS[1], '1', 'NX', 'EX', ARGV[2]) then
  redis.call('RPUSH', KEYS[2], ARGV[1])
  return 1
end
return 0
`;

/**
 * Packet37-B D4 sweep re-enqueue: replace the dedupe key and
 * RPUSH in one Lua step. The plain dedupe above cannot heal
 * a lost Go job — the 24h dedupe key outlives the job, so a
 * stuck QUEUED row would no-op for a day. Sweep-only (row
 * stuck >5m, no live claim, claim closure ON): if the
 * original job is in fact still queued, the duplicate is
 * fenced by the Go/Node claim + QUEUED check, exactly one
 * worker sends. Never used on the create path.
 */
export const GO_SEND_REENQUEUE_LUA = `
redis.call('SET', KEYS[1], '1', 'EX', ARGV[2])
redis.call('RPUSH', KEYS[2], ARGV[1])
return 1
`;

@Injectable()
export class InboxSendEnqueueService {
  private readonly logger = new Logger(InboxSendEnqueueService.name);
  private redis: Redis | null = null;

  constructor(
    // Test seam only; production uses the shared inbox Redis config.
    @Optional()
    @Inject('INBOX_SEND_REDIS_FACTORY')
    private readonly redisFactory: () => Redis | null = createInboxRedis,
  ) {}

  /** True when this tenant's sends go to the Go sender queue. */
  usesGoSender(tenantId: string): boolean {
    return isGoSendTenant(tenantId);
  }

  /**
   * Enqueue one staff send for the Go sender. Idempotent per message
   * (dedupe key). Throws on Redis failure — never falls back to
   * BullMQ (double-send risk); the QUEUED row is the source of truth.
   */
  async enqueueGoSend(input: {
    tenantId: string;
    messageId: string;
    userId?: string;
  }): Promise<{ enqueued: boolean }> {
    const redis = this.ensureRedis();
    if (!redis) {
      throw new Error(
        'Go send enqueue unavailable: Redis is not configured (REDIS_URL/REDIS_HOST); message stays QUEUED',
      );
    }
    const job = buildGoSendJob(input);
    const result = (await redis.eval(
      GO_SEND_ENQUEUE_LUA,
      2,
      `${GO_SEND_DEDUPE_PREFIX}${input.messageId}`,
      GO_SEND_QUEUE_KEY,
      JSON.stringify(job),
      String(GO_SEND_DEDUPE_TTL_SECONDS),
    )) as number;
    if (result === 0) {
      this.logger.debug(
        `Go send already enqueued for message ${input.messageId}; dedupe no-op`,
      );
    }
    return { enqueued: result === 1 };
  }

  /**
   * Sweep-only force re-enqueue for a stuck QUEUED row (see
   * GO_SEND_REENQUEUE_LUA). Throws on Redis failure — never
   * falls back to BullMQ (exactly-one-target rule).
   */
  async reenqueueGoSend(input: {
    tenantId: string;
    messageId: string;
    userId?: string;
    actor?: { kind: GoSendActorKind; userId?: string | null };
  }): Promise<{ enqueued: boolean }> {
    const redis = this.ensureRedis();
    if (!redis) {
      throw new Error(
        'Go send re-enqueue unavailable: Redis is not configured (REDIS_URL/REDIS_HOST); message stays QUEUED',
      );
    }
    const job = buildGoSendJob(input);
    const result = (await redis.eval(
      GO_SEND_REENQUEUE_LUA,
      2,
      `${GO_SEND_DEDUPE_PREFIX}${input.messageId}`,
      GO_SEND_QUEUE_KEY,
      JSON.stringify(job),
      String(GO_SEND_DEDUPE_TTL_SECONDS),
    )) as number;
    return { enqueued: result === 1 };
  }

  private ensureRedis(): Redis | null {
    if (!this.redis) {
      this.redis = this.redisFactory();
      this.redis?.on('error', () => undefined);
    }
    return this.redis;
  }
}
