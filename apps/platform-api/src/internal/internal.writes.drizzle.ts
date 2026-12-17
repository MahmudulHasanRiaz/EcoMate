import { randomUUID } from 'node:crypto';
import { ConflictException, NotFoundException } from '@nestjs/common';
import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first write path for the internal service surface
 * (internal.writes closure, P5-D; blog.writes pattern). Pure
 * functions on a PlatformTx minted via withPlatform under purpose
 * 'internal.write' (system identity 'internal-service', no operator
 * roles — InternalServiceGuard is the only caller), operationClass
 * 'write'. Parameterized pure SQL only; no secret column is ever
 * selected (settings-secret proxies stay pinned in SettingsService).
 *
 * SAFE subset only: inbox-binding claim/release (the two direct
 * Prisma writes in InternalController). PINNED: impersonations/
 * consumed (exactly-once audit dedupe — the audit row IS the
 * record; converting needs an idempotency-key design, not a path
 * swap) and every delegated write (coupon/proof = billing money,
 * saas-smtp/auth-mail/sms sends + topups = external send / balance
 * money in their own modules).
 *
 * Claim semantics match the Prisma path exactly: same-tenant
 * re-claim is idempotent and refreshes connectionId + reactivates;
 * another tenant's binding is a generic 409 with no owner data.
 * The SQL path is race-stronger: INSERT ... ON CONFLICT DO NOTHING
 * on the (channel, externalAccountId) unique, then a FOR UPDATE
 * re-read inside the same tx (Prisma: create, catch P2002, re-read,
 * update — outside any tx). Release stays owner-scoped: another
 * tenant's (or an unbound) account deletes nothing and 404s.
 *
 * Audit divergence (D1): the Prisma path writes no AuditLog row
 * for claim/release; the facade requires a descriptor for write
 * closures, so the SQL path gains one row per claim/release
 * (system actor). Flag OFF until Boss accepts the audit gain.
 *
 * Parity: id is randomUUID() inside the closure (Prisma client-side
 * uuid; whole-tx retry must not reuse a rolled-back id);
 * createdAt/updatedAt bind wall-time text; status defaults ACTIVE
 * on insert exactly as the Prisma create (schema default).
 */

function wallTime(value: Date): string {
  return value.toISOString().replace(/Z$/, '');
}

export interface InboxBindingView {
  channel: string;
  externalAccountId: string;
  tenantId: string;
  connectionId: string;
  status: string;
}

export interface ClaimInboxBindingResult {
  id: string;
  created: boolean;
  binding: InboxBindingView;
}

const BINDING_COLUMNS =
  'id, channel, "externalAccountId", "tenantId", "connectionId", status';

function mapBinding(row: Record<string, unknown>): InboxBindingView {
  return {
    channel: row.channel as string,
    externalAccountId: row.externalAccountId as string,
    tenantId: row.tenantId as string,
    connectionId: row.connectionId as string,
    status: row.status as string,
  };
}

export async function claimInboxBinding(
  tx: PlatformTx,
  input: {
    channel: string;
    externalAccountId: string;
    tenantId: string;
    connectionId: string;
  },
): Promise<ClaimInboxBindingResult> {
  // Bounded loop: the only retry is a concurrent release deleting
  // the row between our conflicted insert and the FOR UPDATE read.
  for (let attempt = 0; attempt < 3; attempt++) {
    const now = wallTime(new Date());
    const inserted = await tx.query(
      `INSERT INTO "InboxAccountBinding" ` +
        `(id, channel, "externalAccountId", "tenantId", "connectionId", ` +
        `status, "createdAt", "updatedAt") ` +
        `VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6, $6) ` +
        `ON CONFLICT (channel, "externalAccountId") DO NOTHING ` +
        `RETURNING ${BINDING_COLUMNS}`,
      [
        randomUUID(),
        input.channel,
        input.externalAccountId,
        input.tenantId,
        input.connectionId,
        now,
      ],
    );
    if (inserted.length > 0) {
      return {
        id: inserted[0].id as string,
        created: true,
        binding: mapBinding(inserted[0]),
      };
    }
    const existing = await tx.query(
      `SELECT ${BINDING_COLUMNS} FROM "InboxAccountBinding" ` +
        'WHERE channel = $1 AND "externalAccountId" = $2 FOR UPDATE',
      [input.channel, input.externalAccountId],
    );
    if (existing.length === 0) continue;
    if ((existing[0].tenantId as string) !== input.tenantId) {
      throw new ConflictException(
        'This account is already connected to another store',
      );
    }
    const updated = await tx.query(
      'UPDATE "InboxAccountBinding" SET "connectionId" = $2, ' +
        "status = 'ACTIVE', \"updatedAt\" = $3 WHERE id = $1 " +
        `RETURNING ${BINDING_COLUMNS}`,
      [existing[0].id as string, input.connectionId, wallTime(new Date())],
    );
    return {
      id: updated[0].id as string,
      created: false,
      binding: mapBinding(updated[0]),
    };
  }
  throw new ConflictException(
    'This account is already connected to another store',
  );
}

export interface ReleaseInboxBindingResult {
  id: string;
}

/** Owner-scoped delete; 0 rows (unbound/other tenant) 404s. */
export async function releaseInboxBinding(
  tx: PlatformTx,
  input: { channel: string; externalAccountId: string; tenantId: string },
): Promise<ReleaseInboxBindingResult> {
  const deleted = await tx.query(
    'DELETE FROM "InboxAccountBinding" WHERE channel = $1 ' +
      'AND "externalAccountId" = $2 AND "tenantId" = $3 RETURNING id',
    [input.channel, input.externalAccountId, input.tenantId],
  );
  if (deleted.length === 0) {
    throw new NotFoundException('Inbox binding not found');
  }
  return { id: deleted[0].id as string };
}
