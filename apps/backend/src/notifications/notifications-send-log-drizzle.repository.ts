import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  LOG_COLUMNS,
  mapNotificationLogRow,
  type NotificationLogRow,
} from './notifications-drizzle.repository';

/**
 * Packet50-B backend residue — 'notifications.send-log'
 * (flag OFF, fail-to-Prisma): NotificationsService.
 * sendNotification, the leg excluded in
 * notifications-drizzle.repository.ts's header ("pinned
 * Prisma: sendNotification (dispatch + NotificationLog
 * create, incl. its setting lookup). Exactly-once dispatch
 * surface; never split across pools").
 *
 * Whole-op, never split: one flag selects BOTH DB legs
 * (setting lookup + the single NotificationLog create) or
 * neither; the external email-queue dispatch between them
 * is shared service logic on both paths and runs OUTSIDE
 * any transaction (no tx is held across dispatch, exactly
 * as the Prisma leg holds none). Statement order and every
 * branch (missing setting / disabled / non-email channel /
 * enqueue ok -> 'pending' / enqueue throws -> 'failed')
 * are unchanged; dispatch is never dual-executed and the
 * log row is written exactly once per call on either path.
 *
 * Narrowing (flag-ON only, stricter than Prisma): the
 * setting lookup selects only `enabled` — Prisma loads the
 * full row incl. `config` JSON, which sendNotification
 * never reads. (tenant_id, channel, type) is unique, so
 * the lookup is deterministic. Log insert returns the
 * exact Prisma NotificationLog shape/key order via the
 * shared LOG_COLUMNS/mapper; id app-generated uuid()
 * (Prisma client-side default), sentAt = now-UTC wall
 * time, undefined subject/content/error bind NULL (Prisma
 * omits undefined -> column null), metadata binds JSON
 * text ::jsonb. Recipient/subject/content are the PII the
 * existing API already returns in the log row — no column
 * widened, nothing logged here.
 *
 * Context-less / flags-unwired stays Prisma (selector
 * null); enabled-but-unwired throws before any dispatch
 * or log write. SQL-first: parameterized pure SQL,
 * explicit tenant_id = $1 (defence in depth over
 * withTenant RLS; Prisma relies on RLS alone). Registry
 * entry + DRIZZLE_CLOSURE_NOTIFICATIONS_SEND_LOG
 * (+_TENANTS) companions OFF on all four surfaces.
 * Default OFF.
 */

export const NOTIFICATIONS_SEND_LOG_CLOSURE = 'notifications.send-log';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

export interface NotificationLogCreateInput {
  channel: string;
  eventType: string;
  recipient: string;
  subject?: string;
  content?: string;
  status: string;
  error?: string;
  metadata: Prisma.InputJsonObject;
}

export function selectNotificationsSendLog(
  repository: NotificationsSendLogDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: NotificationsSendLogDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(NOTIFICATIONS_SEND_LOG_CLOSURE, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "notifications.send-log" is enabled but ' +
        'DatabaseService is not wired into NotificationsModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class NotificationsSendLogDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Setting presence + enabled only; config never selected. */
  async findSettingEnabled(
    tenantId: string,
    channel: string,
    type: string,
  ): Promise<{ enabled: boolean } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT enabled FROM "NotificationSetting" ` +
            `WHERE tenant_id = $1 AND channel = $2 AND type = $3 ` +
            `LIMIT 1`,
          [tenantId, channel, type],
        );
        return rows.length === 0 ? null : { enabled: rows[0].enabled === true };
      },
      READ_OPTIONS,
    );
  }

  /** The single NotificationLog create, Prisma-shaped row back. */
  async createLog(
    tenantId: string,
    input: NotificationLogCreateInput,
  ): Promise<NotificationLogRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `INSERT INTO "NotificationLog" ` +
            `(tenant_id, id, channel, "eventType", recipient, subject, ` +
            `content, status, error, metadata, "sentAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, ` +
            `${NOW_UTC}) RETURNING ${LOG_COLUMNS}`,
          [
            tenantId,
            randomUUID(),
            input.channel,
            input.eventType,
            input.recipient,
            input.subject ?? null,
            input.content ?? null,
            input.status,
            input.error ?? null,
            JSON.stringify(input.metadata),
          ],
        );
        return mapNotificationLogRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }
}
