import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';

/**
 * SQL legs for the inbox operations that were still pinned to the
 * legacy ORM after the closure packets: secret-bearing connection
 * reads/writes (OAuth save/disconnect/token refresh, webhook-heal
 * and profile-picture ciphertext re-fetch), provider-context reads,
 * visitor/catalog message creation, catalog product resolution,
 * staff local reactions, auto-reply rule reads, collect-from-message
 * verify/write kinds, and the console operator profile mapping.
 *
 * Same contract as the other inbox repositories: parameterized pure
 * SQL ($1 placeholders) on the withTenant tx handle, explicit
 * tenant_id predicate on every query/join in addition to FORCE RLS,
 * TIMESTAMP(3) columns read as UTC wall time
 * (`AT TIME ZONE 'UTC'`) and bound instants pinned the same way,
 * Decimal columns selected ::text (exact string; callers Number()
 * them exactly as they did the Decimal), LIKE metacharacters
 * escaped so a search term can never widen a match, and constraint
 * errors mapped to the legacy shapes callers already handle
 * (23505 -> P2002, 23503 -> P2003, missing-row update -> P2025).
 * Secret columns (accessTokenEnc/refreshTokenEnc) are selected only
 * by the methods whose caller decrypts them in-process; they are
 * never returned from a view-shaped read.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === 'P2025') throw err;
  if (code === '23505') {
    throw codedError('P2002', 'Unique constraint failed (inbox pinned)', err);
  }
  if (code === '23503') {
    throw codedError('P2003', 'Foreign key constraint failed (inbox pinned)', err);
  }
  throw err;
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}
function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

type Row = Record<string, unknown>;

export interface PinnedConnectionRow {
  tenantId: string;
  id: string;
  channel: string;
  status: string;
  externalAccountId: string | null;
  displayName: string | null;
  salesChannelEntityId: string | null;
  credentialRef: string | null;
  accessTokenEnc: string | null;
  refreshTokenEnc: string | null;
  tokenExpiresAt: Date | null;
  scopes: string[];
  metadata: unknown;
  lastError: string | null;
  connectedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const CONNECTION_COLUMNS = [
  'conn.tenant_id AS "tenantId"',
  'conn.id',
  'conn.channel',
  'conn.status',
  'conn."externalAccountId"',
  'conn."displayName"',
  'conn."salesChannelEntityId"',
  'conn."credentialRef"',
  'conn."accessTokenEnc"',
  'conn."refreshTokenEnc"',
  `(conn."tokenExpiresAt" AT TIME ZONE 'UTC') AS "tokenExpiresAt"`,
  'conn.scopes',
  'conn.metadata',
  'conn."lastError"',
  `(conn."connectedAt" AT TIME ZONE 'UTC') AS "connectedAt"`,
  `(conn."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(conn."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function mapConnectionRow(row: Row): PinnedConnectionRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    channel: row.channel as string,
    status: row.status as string,
    externalAccountId: row.externalAccountId as string | null,
    displayName: row.displayName as string | null,
    salesChannelEntityId: row.salesChannelEntityId as string | null,
    credentialRef: row.credentialRef as string | null,
    accessTokenEnc: row.accessTokenEnc as string | null,
    refreshTokenEnc: row.refreshTokenEnc as string | null,
    tokenExpiresAt: toDateOrNull(row.tokenExpiresAt),
    scopes: (row.scopes as string[]) ?? [],
    metadata: row.metadata ?? null,
    lastError: row.lastError as string | null,
    connectedAt: toDateOrNull(row.connectedAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export interface PinnedConversationRow {
  tenantId: string;
  id: string;
  connectionId: string;
  channel: string;
  externalThreadId: string;
  customerId: string | null;
  customerName: string | null;
  customerPhone: string | null;
  status: string;
  assignedToUserId: string | null;
  unreadCount: number;
  lastMessageAt: Date | null;
  lastMessagePreview: string | null;
  firstResponseAt: Date | null;
  resolvedAt: Date | null;
  customerReadThroughAt: Date | null;
  staffReadThroughAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const CONVERSATION_COLUMNS = [
  'c.tenant_id AS "tenantId"',
  'c.id',
  'c."connectionId"',
  'c.channel',
  'c."externalThreadId"',
  'c."customerId"',
  'c."customerName"',
  'c."customerPhone"',
  'c.status',
  'c."assignedToUserId"',
  'c."unreadCount"',
  `(c."lastMessageAt" AT TIME ZONE 'UTC') AS "lastMessageAt"`,
  'c."lastMessagePreview"',
  `(c."firstResponseAt" AT TIME ZONE 'UTC') AS "firstResponseAt"`,
  `(c."resolvedAt" AT TIME ZONE 'UTC') AS "resolvedAt"`,
  `(c."customerReadThroughAt" AT TIME ZONE 'UTC') AS "customerReadThroughAt"`,
  `(c."staffReadThroughAt" AT TIME ZONE 'UTC') AS "staffReadThroughAt"`,
  `(c."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(c."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function mapConversationRow(row: Row): PinnedConversationRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    connectionId: row.connectionId as string,
    channel: row.channel as string,
    externalThreadId: row.externalThreadId as string,
    customerId: row.customerId as string | null,
    customerName: row.customerName as string | null,
    customerPhone: row.customerPhone as string | null,
    status: row.status as string,
    assignedToUserId: row.assignedToUserId as string | null,
    unreadCount: row.unreadCount as number,
    lastMessageAt: toDateOrNull(row.lastMessageAt),
    lastMessagePreview: row.lastMessagePreview as string | null,
    firstResponseAt: toDateOrNull(row.firstResponseAt),
    resolvedAt: toDateOrNull(row.resolvedAt),
    customerReadThroughAt: toDateOrNull(row.customerReadThroughAt),
    staffReadThroughAt: toDateOrNull(row.staffReadThroughAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export interface PinnedMessageRow {
  tenantId: string;
  id: string;
  conversationId: string;
  direction: string;
  body: string;
  senderUserId: string | null;
  replyToMessageId: string | null;
  quotedBody: string | null;
  quotedDirection: string | null;
  quotedSenderLabel: string | null;
  externalMessageId: string | null;
  status: string;
  attempts: number;
  lastError: string | null;
  metadata: unknown;
  mediaStatus: string;
  mediaExpiredAt: Date | null;
  editedAt: Date | null;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const MESSAGE_COLUMNS = [
  'm.tenant_id AS "tenantId"',
  'm.id',
  'm."conversationId"',
  'm.direction',
  'm.body',
  'm."senderUserId"',
  'm."replyToMessageId"',
  'm."quotedBody"',
  'm."quotedDirection"',
  'm."quotedSenderLabel"',
  'm."externalMessageId"',
  'm.status',
  'm.attempts',
  'm."lastError"',
  'm.metadata',
  'm."mediaStatus"',
  `(m."mediaExpiredAt" AT TIME ZONE 'UTC') AS "mediaExpiredAt"`,
  `(m."editedAt" AT TIME ZONE 'UTC') AS "editedAt"`,
  `(m."deletedAt" AT TIME ZONE 'UTC') AS "deletedAt"`,
  `(m."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(m."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function mapMessageRow(row: Row): PinnedMessageRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    conversationId: row.conversationId as string,
    direction: row.direction as string,
    body: row.body as string,
    senderUserId: row.senderUserId as string | null,
    replyToMessageId: row.replyToMessageId as string | null,
    quotedBody: row.quotedBody as string | null,
    quotedDirection: row.quotedDirection as string | null,
    quotedSenderLabel: row.quotedSenderLabel as string | null,
    externalMessageId: row.externalMessageId as string | null,
    status: row.status as string,
    attempts: row.attempts as number,
    lastError: row.lastError as string | null,
    metadata: row.metadata ?? null,
    mediaStatus: row.mediaStatus as string,
    mediaExpiredAt: toDateOrNull(row.mediaExpiredAt),
    editedAt: toDateOrNull(row.editedAt),
    deletedAt: toDateOrNull(row.deletedAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export class InboxPinnedDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private read<T>(
    tenantId: string,
    fn: (tx: { query: (sql: string, params?: unknown[]) => Promise<Row[]> }) => Promise<T>,
  ): Promise<T> {
    return this.database.withTenant(tenantId, fn as never, READ_OPTIONS);
  }

  private write<T>(
    tenantId: string,
    fn: (tx: { query: (sql: string, params?: unknown[]) => Promise<Row[]> }) => Promise<T>,
  ): Promise<T> {
    return this.database.withTenant(tenantId, fn as never, WRITE_OPTIONS);
  }

  /**
   * InboxService.listChannels / connectIntent fallback rows (no
   * channels service wired): connection rows in channel/createdAt
   * order, optionally one channel, optionally with the linked
   * entity projection the list view renders. No secret columns.
   */
  async listConnections(
    tenantId: string,
    options: { channel?: string; includeEntity: boolean },
  ) {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      let where = 'conn.tenant_id = $1';
      if (options.channel) {
        params.push(options.channel);
        where += ` AND conn.channel = $${params.length}`;
      }
      const entityCols = options.includeEntity
        ? ', ent.id AS "ent__id", ent.name AS "ent__name", ' +
          'ent.platform AS "ent__platform", ent.username AS "ent__username", ' +
          'ent.phone AS "ent__phone", ent.link AS "ent__link", ' +
          'ent."isActive" AS "ent__isActive"'
        : '';
      const entityJoin = options.includeEntity
        ? ' LEFT JOIN "SalesChannelEntity" ent ' +
          'ON ent.tenant_id = $1 AND ent.id = conn."salesChannelEntityId"'
        : '';
      const rows = await tx.query(
        `SELECT ${CONNECTION_COLUMNS}${entityCols} ` +
          `FROM "InboxChannelConnection" conn${entityJoin} ` +
          `WHERE ${where} ` +
          (options.channel
            ? 'ORDER BY conn."createdAt" ASC, conn.id ASC'
            : 'ORDER BY conn.channel ASC, conn."createdAt" ASC, conn.id ASC'),
        params,
      );
      return rows.map((row) => ({
        ...mapConnectionRow(row),
        salesChannelEntity:
          options.includeEntity && row.ent__id
            ? {
                id: row.ent__id as string,
                name: row.ent__name as string,
                platform: row.ent__platform as string | null,
                username: row.ent__username as string | null,
                phone: row.ent__phone as string | null,
                link: row.ent__link as string | null,
                isActive: row.ent__isActive as boolean,
              }
            : null,
      }));
    });
  }

  /**
   * Ciphertext re-fetch for the listChannels heal / picture-backfill
   * legs: only the presence-eligible ids, channel/createdAt order.
   * `purpose` picks the exact projection each caller consumes.
   */
  async secretConnectionsByIds(
    tenantId: string,
    ids: string[],
    purpose: 'heal' | 'picture',
  ) {
    if (!ids.length) return [];
    return this.read(tenantId, async (tx) => {
      const cols =
        purpose === 'heal'
          ? 'conn.id, conn.channel, conn.status, conn."externalAccountId", ' +
            'conn."accessTokenEnc", conn."lastError"'
          : 'conn.id, conn.channel, conn.status, conn."externalAccountId", ' +
            'conn."accessTokenEnc", conn."salesChannelEntityId", conn.metadata';
      const rows = await tx.query(
        `SELECT ${cols} FROM "InboxChannelConnection" conn ` +
          'WHERE conn.tenant_id = $1 AND conn.id = ANY($2::text[]) ' +
          'ORDER BY conn.channel ASC, conn."createdAt" ASC, conn.id ASC',
        [tenantId, ids],
      );
      return rows.map((row) => ({
        id: row.id as string,
        channel: row.channel as string,
        status: row.status as string,
        externalAccountId: row.externalAccountId as string | null,
        accessTokenEnc: row.accessTokenEnc as string | null,
        lastError: (row.lastError as string | null) ?? null,
        salesChannelEntityId:
          (row.salesChannelEntityId as string | null) ?? null,
        metadata: row.metadata ?? null,
      }));
    });
  }

  /** Profile-picture backfill source rows for one tenant. */
  async connectedSecretConnections(tenantId: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT conn.id, conn.channel, conn.status, ' +
          'conn."externalAccountId", conn."accessTokenEnc", ' +
          'conn."salesChannelEntityId", conn.metadata ' +
          'FROM "InboxChannelConnection" conn ' +
          "WHERE conn.tenant_id = $1 AND conn.status = 'CONNECTED' " +
          'ORDER BY conn.channel ASC, conn."createdAt" ASC, conn.id ASC',
        [tenantId],
      );
      return rows.map((row) => ({
        id: row.id as string,
        channel: row.channel as string,
        status: row.status as string,
        externalAccountId: row.externalAccountId as string | null,
        accessTokenEnc: row.accessTokenEnc as string | null,
        salesChannelEntityId: row.salesChannelEntityId as string | null,
        metadata: row.metadata ?? null,
      }));
    });
  }

  /** Full connection row (provider send / provider context legs). */
  async connectionFullById(
    tenantId: string,
    id: string,
  ): Promise<PinnedConnectionRow | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${CONNECTION_COLUMNS} FROM "InboxChannelConnection" conn ` +
          'WHERE conn.tenant_id = $1 AND conn.id = $2 LIMIT 1',
        [tenantId, id],
      );
      return rows.length ? mapConnectionRow(rows[0]) : null;
    });
  }

  /** Existing entity link for a reconnecting account, if any. */
  async connectionEntityIdForAccount(
    tenantId: string,
    channel: string,
    externalAccountId: string,
  ): Promise<string | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT conn."salesChannelEntityId" ' +
          'FROM "InboxChannelConnection" conn ' +
          'WHERE conn.tenant_id = $1 AND conn.channel = $2 ' +
          'AND conn."externalAccountId" = $3 ' +
          'ORDER BY conn."createdAt" ASC, conn.id ASC LIMIT 1',
        [tenantId, channel, externalAccountId],
      );
      return rows.length
        ? (rows[0].salesChannelEntityId as string | null)
        : null;
    });
  }

  /** Active listed messaging entities for one platform. */
  async messagingEntityCandidates(tenantId: string, platform: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT e.tenant_id AS "tenantId", e.id, e.channel, e.platform, ' +
          'e.name, e.username, e.link, e.phone, e.address, e.note, ' +
          'e."logoUrl", e.icon, e."isActive", e."sortOrder", ' +
          `(e."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
          `(e."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
          'FROM "SalesChannelEntity" e ' +
          "WHERE e.tenant_id = $1 AND e.channel = 'MESSAGING' " +
          'AND e.platform = $2 AND e."isActive" = true ' +
          'ORDER BY e."createdAt" ASC, e.id ASC',
        [tenantId, platform],
      );
      return rows.map((row) => ({
        tenantId: row.tenantId as string,
        id: row.id as string,
        channel: row.channel as string,
        platform: row.platform as string | null,
        name: row.name as string,
        username: row.username as string | null,
        link: row.link as string | null,
        phone: row.phone as string | null,
        address: row.address as string | null,
        note: row.note as string | null,
        logoUrl: row.logoUrl as string | null,
        icon: row.icon as string | null,
        isActive: row.isActive as boolean,
        sortOrder: row.sortOrder as number,
        createdAt: toDate(row.createdAt),
        updatedAt: toDate(row.updatedAt),
      }));
    });
  }

  /**
   * A CONNECTED connection already linked to this entity, other than
   * the account being resolved (entity auto-match clash guard).
   */
  async connectedEntityClash(
    tenantId: string,
    entityId: string,
    channel: string,
    externalAccountId: string,
  ): Promise<{ id: string } | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT conn.id FROM "InboxChannelConnection" conn ' +
          'WHERE conn.tenant_id = $1 AND conn."salesChannelEntityId" = $2 ' +
          "AND conn.status = 'CONNECTED' " +
          'AND NOT (conn.channel = $3 AND conn."externalAccountId" = $4) ' +
          'ORDER BY conn."createdAt" ASC, conn.id ASC LIMIT 1',
        [tenantId, entityId, channel, externalAccountId],
      );
      return rows.length ? { id: rows[0].id as string } : null;
    });
  }

  /** Create the listed entity for a freshly connected account. */
  async createMessagingEntity(
    tenantId: string,
    input: {
      platform: string;
      name: string;
      username: string | null;
      phone: string | null;
      logoUrl: string | null;
    },
  ): Promise<{ id: string }> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          'INSERT INTO "SalesChannelEntity" AS e ' +
            '(tenant_id, id, channel, platform, name, username, phone, ' +
            `"logoUrl", "isActive", "sortOrder", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, 'MESSAGING', $3, $4, $5, $6, $7, true, 0, ` +
            `${NOW_UTC}, ${NOW_UTC}) RETURNING e.id`,
          [
            tenantId,
            randomUUID(),
            input.platform,
            input.name,
            input.username,
            input.phone,
            input.logoUrl,
          ],
        );
        return { id: rows[0].id as string };
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /**
   * OAuth save: insert-or-update on the (tenant, channel,
   * externalAccountId) unique key. The update leg leaves
   * salesChannelEntityId untouched when the caller passes
   * undefined (no entity resolution ran), exactly as before.
   */
  async upsertChannelConnection(
    tenantId: string,
    input: {
      channel: string;
      externalAccountId: string;
      displayName: string | null;
      accessTokenEnc: string;
      refreshTokenEnc: string | null;
      tokenExpiresAt: Date | null;
      scopes: string[];
      metadata: Record<string, unknown>;
      salesChannelEntityId?: string | null;
    },
  ): Promise<{ id: string }> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          'INSERT INTO "InboxChannelConnection" AS conn ' +
            '(tenant_id, id, channel, status, "externalAccountId", ' +
            '"displayName", "salesChannelEntityId", "accessTokenEnc", ' +
            '"refreshTokenEnc", "tokenExpiresAt", scopes, metadata, ' +
            `"connectedAt", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, 'CONNECTED', $4, $5, $6, $7, $8, ` +
            `($9::timestamptz AT TIME ZONE 'UTC'), $10::text[], ` +
            `$11::jsonb, ${NOW_UTC}, ${NOW_UTC}, ${NOW_UTC}) ` +
            'ON CONFLICT (tenant_id, channel, "externalAccountId") ' +
            'DO UPDATE SET "displayName" = EXCLUDED."displayName", ' +
            "status = 'CONNECTED', " +
            '"accessTokenEnc" = EXCLUDED."accessTokenEnc", ' +
            '"refreshTokenEnc" = EXCLUDED."refreshTokenEnc", ' +
            '"tokenExpiresAt" = EXCLUDED."tokenExpiresAt", ' +
            'scopes = EXCLUDED.scopes, metadata = EXCLUDED.metadata, ' +
            '"salesChannelEntityId" = CASE WHEN $12::boolean ' +
            'THEN EXCLUDED."salesChannelEntityId" ' +
            'ELSE conn."salesChannelEntityId" END, ' +
            `"lastError" = NULL, "connectedAt" = ${NOW_UTC}, ` +
            `"updatedAt" = ${NOW_UTC} RETURNING conn.id`,
          [
            tenantId,
            randomUUID(),
            input.channel,
            input.externalAccountId,
            input.displayName,
            input.salesChannelEntityId ?? null,
            input.accessTokenEnc,
            input.refreshTokenEnc,
            input.tokenExpiresAt,
            input.scopes,
            JSON.stringify(input.metadata),
            input.salesChannelEntityId !== undefined,
          ],
        );
        return { id: rows[0].id as string };
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /**
   * Whitelisted connection field update (disconnect, binding-claim
   * failure, webhook-subscribe error stamp, TikTok token refresh).
   * Missing/cross-tenant row -> P2025, as the legacy update did.
   */
  async updateChannelConnection(
    tenantId: string,
    id: string,
    fields: {
      status?: string;
      lastError?: string | null;
      accessTokenEnc?: string | null;
      refreshTokenEnc?: string | null;
      tokenExpiresAt?: Date | null;
      connectedAt?: Date | null;
    },
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      const params: unknown[] = [tenantId, id];
      const sets: string[] = [];
      for (const field of [
        'status',
        'lastError',
        'accessTokenEnc',
        'refreshTokenEnc',
        'tokenExpiresAt',
        'connectedAt',
      ] as const) {
        if (fields[field] !== undefined) {
          params.push(fields[field]);
          sets.push(
            field === 'tokenExpiresAt' || field === 'connectedAt'
              ? `"${field}" = ($${params.length}::timestamptz AT TIME ZONE 'UTC')`
              : `"${field}" = $${params.length}`,
          );
        }
      }
      sets.push(`"updatedAt" = ${NOW_UTC}`);
      try {
        const rows = await tx.query(
          `UPDATE "InboxChannelConnection" AS conn SET ${sets.join(', ')} ` +
            'WHERE conn.tenant_id = $1 AND conn.id = $2 RETURNING conn.id',
          params,
        );
        if (!rows.length) {
          throw codedError(
            'P2025',
            'Record to update not found (InboxChannelConnection)',
          );
        }
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /**
   * Ingest sender-name prefetch context: the conversation's stored
   * customer name (skip the provider fetch when present) and the
   * connection ciphertext the fetch decrypts in-process.
   */
  async ingestNameContext(
    tenantId: string,
    connectionId: string,
    externalThreadId: string,
  ): Promise<{
    customerName: string | null;
    accessTokenEnc: string | null;
  }> {
    return this.read(tenantId, async (tx) => {
      const conv = await tx.query(
        'SELECT c."customerName" FROM "InboxConversation" c ' +
          'WHERE c.tenant_id = $1 AND c."connectionId" = $2 ' +
          'AND c."externalThreadId" = $3 ' +
          'ORDER BY c."createdAt" ASC, c.id ASC LIMIT 1',
        [tenantId, connectionId, externalThreadId],
      );
      const customerName =
        (conv[0]?.customerName as string | null | undefined) ?? null;
      if (customerName) return { customerName, accessTokenEnc: null };
      const conn = await tx.query(
        'SELECT conn."accessTokenEnc" FROM "InboxChannelConnection" conn ' +
          'WHERE conn.tenant_id = $1 AND conn.id = $2 LIMIT 1',
        [tenantId, connectionId],
      );
      return {
        customerName,
        accessTokenEnc:
          (conn[0]?.accessTokenEnc as string | null | undefined) ?? null,
      };
    });
  }

  /** Conversation by provider thread (provider-event recording). */
  async conversationByThread(
    tenantId: string,
    connectionId: string,
    externalThreadId: string,
  ): Promise<PinnedConversationRow | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${CONVERSATION_COLUMNS} FROM "InboxConversation" c ` +
          'WHERE c.tenant_id = $1 AND c."connectionId" = $2 ' +
          'AND c."externalThreadId" = $3 ' +
          'ORDER BY c."createdAt" ASC, c.id ASC LIMIT 1',
        [tenantId, connectionId, externalThreadId],
      );
      return rows.length ? mapConversationRow(rows[0]) : null;
    });
  }

  /** Full message row inside one conversation (reaction/catalog). */
  async messageInConversation(
    tenantId: string,
    conversationId: string,
    messageId: string,
  ): Promise<PinnedMessageRow | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${MESSAGE_COLUMNS} FROM "InboxMessage" m ` +
          'WHERE m.tenant_id = $1 AND m."conversationId" = $2 ' +
          'AND m.id = $3 LIMIT 1',
        [tenantId, conversationId, messageId],
      );
      return rows.length ? mapMessageRow(rows[0]) : null;
    });
  }

  /**
   * Visitor inbound message + conversation touch (status OPEN,
   * unread +1, preview) in one tx. The legacy leg issued the two
   * writes sequentially; folding them is a tightening — a failed
   * touch no longer leaves a stored message with a stale preview.
   */
  async createInboundMessageTouch(
    tenantId: string,
    input: {
      conversationId: string;
      body: string;
      quote: {
        replyToMessageId?: string;
        quotedBody?: string;
        quotedDirection?: string;
        quotedSenderLabel?: string | null;
      };
      metadata: Record<string, unknown> | null;
      preview: string;
    },
  ): Promise<PinnedMessageRow> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          'INSERT INTO "InboxMessage" AS m ' +
            '(tenant_id, id, "conversationId", direction, body, ' +
            '"replyToMessageId", "quotedBody", "quotedDirection", ' +
            '"quotedSenderLabel", status, metadata, "mediaStatus", ' +
            `"createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, 'INBOUND', $4, $5, $6, $7, $8, ` +
            `'RECEIVED', $9::jsonb, 'ACTIVE', ${NOW_UTC}, ${NOW_UTC}) ` +
            `RETURNING ${MESSAGE_COLUMNS}`,
          [
            tenantId,
            randomUUID(),
            input.conversationId,
            input.body,
            input.quote.replyToMessageId ?? null,
            input.quote.quotedBody ?? null,
            input.quote.quotedDirection ?? null,
            input.quote.quotedSenderLabel ?? null,
            input.metadata ? JSON.stringify(input.metadata) : null,
          ],
        );
        const message = mapMessageRow(rows[0]);
        const touched = await tx.query(
          'UPDATE "InboxConversation" AS c SET ' +
            `"status" = 'OPEN', "unreadCount" = c."unreadCount" + 1, ` +
            `"lastMessageAt" = ($3::timestamptz AT TIME ZONE 'UTC'), ` +
            `"lastMessagePreview" = $4, "updatedAt" = ${NOW_UTC} ` +
            'WHERE c.tenant_id = $1 AND c.id = $2 RETURNING c.id',
          [tenantId, input.conversationId, message.createdAt, input.preview],
        );
        if (!touched.length) {
          throw codedError(
            'P2025',
            'Record to update not found (InboxConversation)',
          );
        }
        return message;
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /** Catalog-order idempotency: prior order by clientOrderId marker. */
  async catalogOrderPrior(tenantId: string, clientOrderId: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT o.id, o."displayId", o.total::text AS total ' +
          'FROM "Order" o WHERE o.tenant_id = $1 ' +
          `AND o."officeNotes" LIKE $2 ESCAPE '\\' ` +
          'ORDER BY o."createdAt" ASC, o.id ASC LIMIT 1',
        [tenantId, `%${escapeLike(`catalog-order:${clientOrderId}`)}%`],
      );
      return rows.length
        ? {
            id: rows[0].id as string,
            displayId: rows[0].displayId as string,
            total: rows[0].total as string,
          }
        : null;
    });
  }

  /** Live catalog price rows for a visitor catalog order. */
  async liveCatalogProducts(tenantId: string, ids: string[]) {
    if (!ids.length) return [];
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT p.id, p."salePrice"::text AS "salePrice", ' +
          'p."basePrice"::text AS "basePrice", ' +
          'p."effectivePrice"::text AS "effectivePrice" ' +
          'FROM "Product" p WHERE p.tenant_id = $1 ' +
          'AND p.id = ANY($2::text[]) AND p."isActive" = true',
        [tenantId, ids],
      );
      return rows.map((row) => ({
        id: row.id as string,
        salePrice: row.salePrice as string | null,
        basePrice: row.basePrice as string,
        effectivePrice: row.effectivePrice as string,
      }));
    });
  }

  /** Live variant price row for a visitor catalog order. */
  async liveVariantPrice(
    tenantId: string,
    variantId: string,
    productId: string,
  ) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT v."salePrice"::text AS "salePrice", ' +
          'v.price::text AS price FROM "ProductVariant" v ' +
          'WHERE v.tenant_id = $1 AND v.id = $2 AND v."productId" = $3 ' +
          'AND v."isActive" = true LIMIT 1',
        [tenantId, variantId, productId],
      );
      return rows.length
        ? {
            salePrice: rows[0].salePrice as string | null,
            price: rows[0].price as string | null,
          }
        : null;
    });
  }

  /**
   * Staff local reaction (no provider seam / internal note): empty
   * emoji deletes the staff row, otherwise upsert on the
   * (tenant, message, actorKey) unique key.
   */
  async recordStaffReaction(
    tenantId: string,
    messageId: string,
    userId: string,
    emoji: string,
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        if (!emoji) {
          await tx.query(
            'DELETE FROM "InboxMessageReaction" AS r ' +
              'WHERE r.tenant_id = $1 AND r."messageId" = $2 ' +
              'AND r."actorKey" = $3 RETURNING r.id',
            [tenantId, messageId, userId],
          );
          return;
        }
        await tx.query(
          'INSERT INTO "InboxMessageReaction" AS r ' +
            '(tenant_id, id, "messageId", "actorType", "actorKey", ' +
            `"actorUserId", emoji, "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, 'STAFF', $4, $4, $5, ${NOW_UTC}, ${NOW_UTC}) ` +
            'ON CONFLICT (tenant_id, "messageId", "actorKey") DO UPDATE ' +
            `SET emoji = EXCLUDED.emoji, "actorType" = 'STAFF', ` +
            `"actorUserId" = EXCLUDED."actorUserId", "updatedAt" = ${NOW_UTC} ` +
            'RETURNING r.id',
          [tenantId, randomUUID(), messageId, userId, emoji],
        );
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /** Enabled auto-reply rules for a channel (null channel = all). */
  async enabledAutoReplyRules(tenantId: string, channel: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT a.id, a."triggerKeywords", a."replyBody" ' +
          'FROM "InboxAutoReplyRule" a WHERE a.tenant_id = $1 ' +
          'AND a."isEnabled" = true AND (a.channel IS NULL OR a.channel = $2) ' +
          'ORDER BY a."createdAt" ASC, a.id ASC',
        [tenantId, channel],
      );
      return rows.map((row) => ({
        id: row.id as string,
        triggerKeywords: (row.triggerKeywords as string[]) ?? [],
        replyBody: row.replyBody as string,
      }));
    });
  }

  /** Newest outbound rows for the auto-reply cooldown check. */
  async recentOutboundForAutoReply(tenantId: string, conversationId: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT (m."createdAt" AT TIME ZONE 'UTC') AS "createdAt", m.metadata ` +
          'FROM "InboxMessage" m WHERE m.tenant_id = $1 ' +
          'AND m."conversationId" = $2 AND m.direction = \'OUTBOUND\' ' +
          'ORDER BY m."createdAt" DESC, m.id DESC LIMIT 5',
        [tenantId, conversationId],
      );
      return rows.map((row) => ({
        createdAt: toDate(row.createdAt),
        metadata: row.metadata ?? null,
      }));
    });
  }

  /**
   * Catalog snapshot source: active products by id with their active
   * variants (parent-first + one bounded child query, variants in
   * sortOrder, capped at 20 per product as before).
   */
  async catalogProductsWithVariants(tenantId: string, ids: string[]) {
    if (!ids.length) return [];
    return this.read(tenantId, async (tx) => {
      const products = await tx.query(
        'SELECT p.id, p.name, p.slug, ' +
          'p."effectivePrice"::text AS "effectivePrice", ' +
          'p."salePrice"::text AS "salePrice", ' +
          'p."basePrice"::text AS "basePrice", p.images ' +
          'FROM "Product" p WHERE p.tenant_id = $1 ' +
          'AND p.id = ANY($2::text[]) AND p."isActive" = true',
        [tenantId, ids],
      );
      const productIds = products.map((row) => row.id as string);
      const variants = productIds.length
        ? await tx.query(
            'SELECT v.id, v."productId", v.price::text AS price, ' +
              'v."salePrice"::text AS "salePrice", v.image, v."sortOrder" ' +
              'FROM "ProductVariant" v WHERE v.tenant_id = $1 ' +
              'AND v."productId" = ANY($2::text[]) AND v."isActive" = true ' +
              'ORDER BY v."sortOrder" ASC, v.id ASC',
            [tenantId, productIds],
          )
        : [];
      const byProduct = new Map<string, typeof variants>();
      for (const variant of variants) {
        const key = variant.productId as string;
        const list = byProduct.get(key) ?? [];
        if (list.length < 20) list.push(variant);
        byProduct.set(key, list);
      }
      return products.map((row) => ({
        id: row.id as string,
        name: row.name as string,
        slug: row.slug as string,
        effectivePrice: row.effectivePrice as string,
        salePrice: row.salePrice as string | null,
        basePrice: row.basePrice as string,
        images: row.images ?? null,
        variants: (byProduct.get(row.id as string) ?? []).map((v) => ({
          id: v.id as string,
          price: v.price as string | null,
          salePrice: v.salePrice as string | null,
          image: v.image as string | null,
        })),
      }));
    });
  }

  /** Variant attribute values for human variant labels. */
  async variantAttributeValues(tenantId: string, variantIds: string[]) {
    if (!variantIds.length) return [];
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT pav."variantId", av.value AS value ' +
          'FROM "ProductVariantAttributeValue" pav ' +
          'LEFT JOIN "AttributeValue" av ON av.tenant_id = $1 ' +
          'AND av.id = pav."attributeValueId" ' +
          'WHERE pav.tenant_id = $1 AND pav."variantId" = ANY($2::text[]) ' +
          'ORDER BY pav.id ASC',
        [tenantId, variantIds],
      );
      return rows.map((row) => ({
        variantId: row.variantId as string,
        attributeValue:
          row.value === null || row.value === undefined
            ? null
            : { value: row.value as string },
      }));
    });
  }

  /** Collect-from-message conversation guard projection. */
  async collectConversation(tenantId: string, id: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT c.id, c.channel, c."customerId", c."customerPhone", ' +
          'c."customerName" FROM "InboxConversation" c ' +
          'WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1',
        [tenantId, id],
      );
      return rows.length
        ? {
            id: rows[0].id as string,
            channel: rows[0].channel as string,
            customerId: rows[0].customerId as string | null,
            customerPhone: rows[0].customerPhone as string | null,
            customerName: rows[0].customerName as string | null,
          }
        : null;
    });
  }

  /** Collect-from-message cited-message body. */
  async collectMessageBody(
    tenantId: string,
    conversationId: string,
    messageId: string,
  ) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT m.body FROM "InboxMessage" m WHERE m.tenant_id = $1 ' +
          'AND m."conversationId" = $2 AND m.id = $3 LIMIT 1',
        [tenantId, conversationId, messageId],
      );
      return rows.length ? { body: rows[0].body as string } : null;
    });
  }

  /** Collect verify: order by displayId / courier tracking code. */
  async verifyOrder(tenantId: string, value: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT o.id, o."displayId", o.total::text AS total, ' +
          'o."paymentStatus"::text AS "paymentStatus", ' +
          'st.name AS "statusName" FROM "Order" o ' +
          'LEFT JOIN "OrderStatus" st ON st.tenant_id = $1 ' +
          'AND st.id = o."statusId" WHERE o.tenant_id = $1 ' +
          'AND (o."displayId" = $2 OR o."courierTrackingCode" = $2) ' +
          'ORDER BY o."createdAt" ASC, o.id ASC LIMIT 1',
        [tenantId, value],
      );
      return rows.length
        ? {
            id: rows[0].id as string,
            displayId: rows[0].displayId as string,
            total: rows[0].total as string,
            paymentStatus: rows[0].paymentStatus as string,
            statusName: rows[0].statusName as string | null,
          }
        : null;
    });
  }

  /** Collect verify: payment by transaction id (+ order displayId). */
  async verifyPayment(tenantId: string, transactionId: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT pay.id, pay."orderId", pay.amount::text AS amount, ' +
          'pay."gatewayCode", pay.status::text AS status, ' +
          'o."displayId" AS "displayId" FROM "Payment" pay ' +
          'LEFT JOIN "Order" o ON o.tenant_id = $1 AND o.id = pay."orderId" ' +
          'WHERE pay.tenant_id = $1 AND pay."transactionId" = $2 ' +
          'ORDER BY pay."createdAt" ASC, pay.id ASC LIMIT 1',
        [tenantId, transactionId],
      );
      return rows.length
        ? {
            id: rows[0].id as string,
            orderId: rows[0].orderId as string,
            amount: rows[0].amount as string,
            gatewayCode: rows[0].gatewayCode as string,
            status: rows[0].status as string,
            displayId: rows[0].displayId as string | null,
          }
        : null;
    });
  }

  /** Collect verify: product by exact SKU, case-insensitive. */
  async verifyProductBySku(tenantId: string, sku: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT p.id, p.name, p.slug, ' +
          'p."salePrice"::text AS "salePrice", ' +
          'p."basePrice"::text AS "basePrice", ' +
          'p."effectivePrice"::text AS "effectivePrice", p.images ' +
          'FROM "Product" p WHERE p.tenant_id = $1 ' +
          `AND p.sku ILIKE $2 ESCAPE '\\' ` +
          'ORDER BY p."createdAt" ASC, p.id ASC LIMIT 1',
        [tenantId, escapeLike(sku)],
      );
      return rows.length
        ? {
            id: rows[0].id as string,
            name: rows[0].name as string,
            slug: rows[0].slug as string,
            salePrice: rows[0].salePrice as string | null,
            basePrice: rows[0].basePrice as string,
            effectivePrice: rows[0].effectivePrice as string,
            images: rows[0].images ?? null,
          }
        : null;
    });
  }

  /** Collect write: create the customer profile for a conversation. */
  async createCustomerProfile(tenantId: string, phone: string, name: string) {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          'INSERT INTO "CustomerProfile" AS cp ' +
            '(tenant_id, id, phone, name, "createdAt", "updatedAt") ' +
            `VALUES ($1, $2, $3, $4, ${NOW_UTC}, ${NOW_UTC}) ` +
            'RETURNING cp.id, cp.name, cp.phone, cp.email, ' +
            `(cp."dateOfBirth" AT TIME ZONE 'UTC') AS "dateOfBirth", cp.company`,
          [tenantId, randomUUID(), phone, name],
        );
        const row = rows[0];
        return {
          id: row.id as string,
          name: row.name as string,
          phone: row.phone as string,
          email: row.email as string | null,
          dateOfBirth: toDateOrNull(row.dateOfBirth),
          company: row.company as string | null,
        };
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /** Collect write: one whitelisted profile field. */
  async updateCustomerProfileField(
    tenantId: string,
    id: string,
    field: 'email' | 'dateOfBirth' | 'company',
    value: string | Date,
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        const set =
          field === 'dateOfBirth'
            ? `"dateOfBirth" = ($3::timestamptz AT TIME ZONE 'UTC')`
            : `"${field}" = $3`;
        const rows = await tx.query(
          `UPDATE "CustomerProfile" AS cp SET ${set}, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            'WHERE cp.tenant_id = $1 AND cp.id = $2 RETURNING cp.id',
          [tenantId, id, value],
        );
        if (!rows.length) {
          throw codedError('P2025', 'Record to update not found (CustomerProfile)');
        }
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /** Collect phone: which profile owns this number, if any. */
  async customerPhoneOwner(tenantId: string, phone: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT ph."customerProfileId" FROM "CustomerPhone" ph ' +
          'WHERE ph.tenant_id = $1 AND ph.phone = $2 LIMIT 1',
        [tenantId, phone],
      );
      return rows.length
        ? { customerProfileId: rows[0].customerProfileId as string }
        : null;
    });
  }

  /** Collect phone: link a secondary number to the profile. */
  async createCustomerPhone(
    tenantId: string,
    customerProfileId: string,
    phone: string,
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        await tx.query(
          'INSERT INTO "CustomerPhone" AS ph ' +
            '(tenant_id, id, "customerProfileId", phone, source, "createdAt") ' +
            `VALUES ($1, $2, $3, $4, 'secondary', ${NOW_UTC}) RETURNING ph.id`,
          [tenantId, randomUUID(), customerProfileId, phone],
        );
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /** Collect address: fingerprint duplicate + existing-default state. */
  async customerAddressState(
    tenantId: string,
    customerProfileId: string,
    normalizedHash: string,
  ): Promise<{ existingId: string | null; hasDefault: boolean }> {
    return this.read(tenantId, async (tx) => {
      const existing = await tx.query(
        'SELECT a.id FROM "CustomerAddress" a WHERE a.tenant_id = $1 ' +
          'AND a."customerProfileId" = $2 AND a.type::text = \'SHIPPING\' ' +
          'AND a."normalizedHash" = $3 LIMIT 1',
        [tenantId, customerProfileId, normalizedHash],
      );
      if (existing.length) {
        return { existingId: existing[0].id as string, hasDefault: false };
      }
      const def = await tx.query(
        'SELECT a.id FROM "CustomerAddress" a WHERE a.tenant_id = $1 ' +
          'AND a."customerProfileId" = $2 AND a.type::text = \'SHIPPING\' ' +
          'AND a."isDefault" = true LIMIT 1',
        [tenantId, customerProfileId],
      );
      return { existingId: null, hasDefault: def.length > 0 };
    });
  }

  /** Collect address: create the shipping address row. */
  async createCustomerAddress(
    tenantId: string,
    input: {
      customerProfileId: string;
      fullName: string;
      phone: string;
      addressLine: string;
      normalizedHash: string;
      isDefault: boolean;
    },
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        await tx.query(
          'INSERT INTO "CustomerAddress" AS a ' +
            '(tenant_id, id, "customerProfileId", type, "isDefault", ' +
            '"fullName", phone, "addressLine", country, "normalizedHash", ' +
            `"createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, 'SHIPPING', $4, $5, $6, $7, ` +
            `'Bangladesh', $8, ${NOW_UTC}, ${NOW_UTC}) RETURNING a.id`,
          [
            tenantId,
            randomUUID(),
            input.customerProfileId,
            input.isDefault,
            input.fullName,
            input.phone,
            input.addressLine,
            input.normalizedHash,
          ],
        );
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /** Console operator profile by central identity key. */
  async operatorProfile(tenantId: string, operatorId: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT u.id, u."firstName", u."lastName", u.status::text AS status ' +
          'FROM "User" u WHERE u.tenant_id = $1 ' +
          'AND u."betterAuthUserId" = $2 LIMIT 1',
        [tenantId, operatorId],
      );
      return rows.length
        ? {
            id: rows[0].id as string,
            firstName: rows[0].firstName as string,
            lastName: rows[0].lastName as string,
            status: rows[0].status as string,
          }
        : null;
    });
  }

  /** Heal an operator profile's name / active status. */
  async healOperatorProfile(
    tenantId: string,
    id: string,
    firstName: string,
    lastName: string,
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          'UPDATE "User" AS u SET "firstName" = $3, "lastName" = $4, ' +
            `status = 'active', "updatedAt" = ${NOW_UTC} ` +
            'WHERE u.tenant_id = $1 AND u.id = $2 RETURNING u.id',
          [tenantId, id, firstName, lastName],
        );
        if (!rows.length) {
          throw codedError('P2025', 'Record to update not found (UserProfile)');
        }
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /** Create the mapped console operator profile. */
  async createOperatorProfile(
    tenantId: string,
    input: {
      firstName: string;
      lastName: string;
      username: string;
      email: string;
      operatorId: string;
    },
  ): Promise<{ id: string }> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          'INSERT INTO "User" AS u ' +
            '(tenant_id, id, "firstName", "lastName", username, email, ' +
            '"phoneNumber", "emailVerified", "betterAuthUserId", status, ' +
            `"moduleAccess", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6, '', false, $7, 'active', ` +
            `'{}'::text[], ${NOW_UTC}, ${NOW_UTC}) RETURNING u.id`,
          [
            tenantId,
            randomUUID(),
            input.firstName,
            input.lastName,
            input.username,
            input.email,
            input.operatorId,
          ],
        );
        return { id: rows[0].id as string };
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /** Mapped operator profiles for the console staff list. */
  async operatorProfiles(tenantId: string, usernamePrefix: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT u.id, u."firstName", u."lastName", u.email, ' +
          'u."betterAuthUserId" FROM "User" u WHERE u.tenant_id = $1 ' +
          "AND u.status::text = 'active' " +
          `AND u.username LIKE $2 ESCAPE '\\' ` +
          'ORDER BY u."firstName" ASC, u.id ASC',
        [tenantId, `${escapeLike(usernamePrefix)}%`],
      );
      return rows.map((row) => ({
        id: row.id as string,
        firstName: row.firstName as string,
        lastName: row.lastName as string,
        email: row.email as string,
        betterAuthUserId: row.betterAuthUserId as string | null,
      }));
    });
  }

  /**
   * Operator start-conversation: find the WhatsApp thread, reopen
   * it when resolved/unassigned, else create it assigned to the
   * operator — one tx, same outcomes as the sequential leg.
   */
  async startOperatorConversation(
    tenantId: string,
    input: {
      connectionId: string;
      digits: string;
      e164: string;
      customerName: string | null;
      operatorProfileId: string;
    },
  ): Promise<{
    conversation: {
      id: string;
      status: string;
      assignedToUserId: string | null;
    };
    created: boolean;
  }> {
    return this.write(tenantId, async (tx) => {
      try {
        const existing = await tx.query(
          `SELECT ${CONVERSATION_COLUMNS} FROM "InboxConversation" c ` +
            'WHERE c.tenant_id = $1 AND c."connectionId" = $2 ' +
            'AND c."externalThreadId" = $3 ' +
            'ORDER BY c."createdAt" ASC, c.id ASC LIMIT 1',
          [tenantId, input.connectionId, input.digits],
        );
        if (existing.length) {
          const row = mapConversationRow(existing[0]);
          if (row.status === 'RESOLVED' || !row.assignedToUserId) {
            const reopened = await tx.query(
              'UPDATE "InboxConversation" AS c SET ' +
                `"status" = 'OPEN', "resolvedAt" = NULL, ` +
                '"assignedToUserId" = COALESCE(c."assignedToUserId", $3), ' +
                `"updatedAt" = ${NOW_UTC} ` +
                'WHERE c.tenant_id = $1 AND c.id = $2 ' +
                'RETURNING c.id, c.status, c."assignedToUserId"',
              [tenantId, row.id, input.operatorProfileId],
            );
            return {
              conversation: {
                id: reopened[0].id as string,
                status: reopened[0].status as string,
                assignedToUserId:
                  reopened[0].assignedToUserId as string | null,
              },
              created: false,
            };
          }
          return {
            conversation: {
              id: row.id,
              status: row.status,
              assignedToUserId: row.assignedToUserId,
            },
            created: false,
          };
        }
        const created = await tx.query(
          'INSERT INTO "InboxConversation" AS c ' +
            '(tenant_id, id, "connectionId", channel, "externalThreadId", ' +
            '"customerName", "customerPhone", status, "assignedToUserId", ' +
            `"unreadCount", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, 'WHATSAPP', $4, $5, $6, 'OPEN', $7, 0, ` +
            `${NOW_UTC}, ${NOW_UTC}) ` +
            'RETURNING c.id, c.status, c."assignedToUserId"',
          [
            tenantId,
            randomUUID(),
            input.connectionId,
            input.digits,
            input.customerName,
            input.e164,
            input.operatorProfileId,
          ],
        );
        return {
          conversation: {
            id: created[0].id as string,
            status: created[0].status as string,
            assignedToUserId: created[0].assignedToUserId as string | null,
          },
          created: true,
        };
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }
}
