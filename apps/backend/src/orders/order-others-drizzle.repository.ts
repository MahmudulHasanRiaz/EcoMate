import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet36-A 'orders.others-read' (flag OFF, coordinator registers
 * + env companions): OrderOthersService.getForOrder whole-op read
 * closure — order snapshot select, tracking snapshots (id order),
 * per-snapshot dispatch/transition/outbox-dead, customer profile
 * + address book + last order, resolved OrderAttribution with
 * campaign/adSet/ad names. ONE read-only withTenant snapshot
 * (Prisma issued the same reads untransacted, per-snapshot N+1;
 * here dispatches/transitions/outbox are batched = ANY(ids) —
 * same rows, same service shaping/sanitization/redaction).
 *
 * SQL-first parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 on every table/join. Exact select lists mirror
 * the Prisma selects (no credential column is ever selected;
 * payload/responseBody ride the service's existing sanitizer on
 * both paths). Enums ::text, TIMESTAMP(3) AT TIME ZONE 'UTC',
 * last-order total ::text -> Prisma.Decimal exact, JSONB parsed
 * as Prisma Json does. Id tiebreakers only inside previously
 * unspecified order (createdAt ties). Address type orders by
 * raw enum value (declaration order SHIPPING<BILLING, matching
 * Prisma's enum orderBy — measured golden; ORDER BY type would
 * bind to the type::text output alias and invert).
 */

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const date = (v: unknown): Date | null =>
  v === null || v === undefined
    ? null
    : v instanceof Date
      ? v
      : new Date(v as string);

export interface OrderOthersBundle {
  order: Record<string, any> | null;
  snapshotIds: string[];
  events: Map<
    string,
    {
      snapshot: Record<string, any> | null;
      dispatches: Record<string, any>[];
      transitions: Record<string, any>[];
      outboxDead: number;
    }
  >;
  profile: Record<string, any> | null;
  lastOrder: Record<string, any> | null;
  attribution: Record<string, any> | null;
}

export class OrderOthersDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async loadOthers(
    tenantId: string,
    orderId: string,
    transitionLogAvailableFor: (createdAt: Date) => boolean,
  ): Promise<OrderOthersBundle> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const orderRows = await tx.query(
          `SELECT id, "displayId", ("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `"customerId", "guestName", "guestPhone", "customerEmail", ` +
            `"customerPhone", "customerFirstName", "customerLastName", ` +
            `"customerCity", "customerState", "customerZip", ` +
            `"customerCountry", "shippingAddress", "billingAddress", ` +
            `"ipAddress", "userAgent", "trackingSessionId", ` +
            `source::text AS source, "salesChannel"::text AS "salesChannel", ` +
            `channel::text AS channel, "channelEntity", "sourceSlug", ` +
            `"acquisitionType"::text AS "acquisitionType", ` +
            `"sourcePlatform", "sourceType", "sourceEntity", attribution ` +
            `FROM "Order" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, orderId],
        );
        if (!orderRows[0]) {
          return {
            order: null,
            snapshotIds: [],
            events: new Map(),
            profile: null,
            lastOrder: null,
            attribution: null,
          };
        }
        const order: Record<string, any> = {
          ...orderRows[0],
          createdAt: date(orderRows[0].createdAt),
        };

        const snapshotRows = await tx.query(
          `SELECT id, "eventId", "eventType", "eventTime", ` +
            `"actionSource", payload, ` +
            `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", "ctxId" ` +
            `FROM "TrackingSnapshot" ` +
            `WHERE tenant_id = $1 AND "orderId" = $2 ` +
            `ORDER BY "createdAt" ASC, id ASC`,
          [tenantId, order.displayId],
        );
        const snapshotIds = snapshotRows.map((r) => r.id as string);
        const events: OrderOthersBundle['events'] = new Map();
        for (const r of snapshotRows) {
          events.set(r.id as string, {
            snapshot: {
              id: r.id,
              eventId: r.eventId,
              eventType: r.eventType,
              // BigInt column: pg returns string; Prisma returns
              // BigInt. Service does Number(eventTime) either way;
              // restore BigInt for shape fidelity.
              eventTime:
                r.eventTime === null || r.eventTime === undefined
                  ? r.eventTime
                  : BigInt(r.eventTime as string),
              actionSource: r.actionSource,
              payload: r.payload,
              createdAt: date(r.createdAt),
              ctxId: r.ctxId,
            },
            dispatches: [],
            transitions: [],
            outboxDead: 0,
          });
        }

        if (snapshotIds.length > 0) {
          const dispatchRows = await tx.query(
            `SELECT id, "snapshotId", provider, "destinationId", ` +
              `"pixelId", status, "attemptCount", "httpStatus", ` +
              `"responseBody", "errorMsg", "providerEventId", ` +
              `"payloadSnapshot", ` +
              `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", ` +
              `("createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
              `FROM "TrackingDispatch" ` +
              `WHERE tenant_id = $1 AND "snapshotId" = ANY($2) ` +
              `ORDER BY "createdAt" ASC, id ASC`,
            [tenantId, snapshotIds],
          );
          for (const r of dispatchRows) {
            const ev = events.get(r.snapshotId as string);
            if (!ev) continue;
            const { snapshotId: _drop, ...rest } = r;
            ev.dispatches.push({
              ...rest,
              updatedAt: date(r.updatedAt),
              createdAt: date(r.createdAt),
            });
          }

          if (transitionLogAvailableFor(order.createdAt as Date)) {
            const transitionRows = await tx.query(
              `SELECT id, "snapshotId", provider, "fromStatus", ` +
                `"toStatus", attempt, message, ` +
                `("createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
                `FROM "TrackingDispatchEvent" ` +
                `WHERE tenant_id = $1 AND "snapshotId" = ANY($2) ` +
                `ORDER BY "createdAt" ASC, id ASC`,
              [tenantId, snapshotIds],
            );
            for (const r of transitionRows) {
              const ev = events.get(r.snapshotId as string);
              if (!ev) continue;
              const { snapshotId: _drop, ...rest } = r;
              ev.transitions.push({ ...rest, createdAt: date(r.createdAt) });
            }
          }

          const outboxRows = await tx.query(
            `SELECT "snapshotId", count(*)::text AS n ` +
              `FROM "TrackingOutbox" ` +
              `WHERE tenant_id = $1 AND "snapshotId" = ANY($2) ` +
              `AND status = 'DEAD' GROUP BY "snapshotId"`,
            [tenantId, snapshotIds],
          );
          for (const r of outboxRows) {
            const ev = events.get(r.snapshotId as string);
            if (ev) ev.outboxDead = Number(r.n);
          }
        }

        let profile: Record<string, any> | null = null;
        let lastOrder: Record<string, any> | null = null;
        if (order.customerId) {
          const profileRows = await tx.query(
            `SELECT id, name, phone, email, ` +
              `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
              `("lastOrderAt" AT TIME ZONE 'UTC') AS "lastOrderAt", ` +
              `"lastOrderIp" FROM "CustomerProfile" ` +
              `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
            [tenantId, order.customerId],
          );
          if (profileRows[0]) {
            const addressRows = await tx.query(
              `SELECT tenant_id AS "tenantId", id, "customerProfileId", ` +
                `type::text AS type, label, "isDefault", "fullName", ` +
                `phone, "addressLine", area, thana, district, division, ` +
                `"postalCode", country, "normalizedHash", "sourceOrderId", ` +
                `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
                `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
                `FROM "CustomerAddress" ` +
                `WHERE tenant_id = $1 AND "customerProfileId" = $2 ` +
                `ORDER BY "CustomerAddress".type ASC, "isDefault" DESC, ` +
                `"createdAt" ASC, id ASC`,
              [tenantId, order.customerId],
            );
            profile = {
              ...profileRows[0],
              createdAt: date(profileRows[0].createdAt),
              lastOrderAt: date(profileRows[0].lastOrderAt),
              customerAddresses: addressRows.map((r) => ({
                ...r,
                createdAt: date(r.createdAt),
                updatedAt: date(r.updatedAt),
              })),
            };
            const lastRows = await tx.query(
              `SELECT "displayId", ` +
                `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
                `total::text AS total FROM "Order" ` +
                `WHERE tenant_id = $1 AND "customerId" = $2 ` +
                `ORDER BY "createdAt" DESC, id DESC LIMIT 1`,
              [tenantId, profile.id],
            );
            lastOrder = lastRows[0]
              ? {
                  displayId: lastRows[0].displayId,
                  createdAt: date(lastRows[0].createdAt),
                  total: new Prisma.Decimal(lastRows[0].total as string),
                }
              : null;
          }
        }

        let attribution: Record<string, any> | null = null;
        if (order.customerId) {
          const attrRows = await tx.query(
            `SELECT a.method::text AS method, a.confidence, ` +
              `a.explanation, a."attributionVersion", ` +
              `(a."attributedAt" AT TIME ZONE 'UTC') AS "attributedAt", ` +
              `a."sessionId", a."campaignId", a."adSetId", a."adId", ` +
              `c.name AS "campaignName", s.name AS "adSetName", ` +
              `d.name AS "adName" ` +
              `FROM "OrderAttribution" a ` +
              `LEFT JOIN "MarketingCampaign" c ON c.id = a."campaignId" ` +
              `AND c.tenant_id = $1 ` +
              `LEFT JOIN "MarketingAdSet" s ON s.id = a."adSetId" ` +
              `AND s.tenant_id = $1 ` +
              `LEFT JOIN "MarketingAd" d ON d.id = a."adId" ` +
              `AND d.tenant_id = $1 ` +
              `WHERE a.tenant_id = $1 AND a."orderId" = $2 LIMIT 1`,
            [tenantId, order.displayId],
          );
          if (attrRows[0]) {
            const r = attrRows[0];
            attribution = {
              method: r.method,
              confidence: r.confidence,
              explanation: r.explanation,
              attributionVersion: r.attributionVersion,
              attributedAt: date(r.attributedAt),
              sessionId: r.sessionId,
              campaignId: r.campaignId,
              adSetId: r.adSetId,
              adId: r.adId,
              campaign:
                r.campaignName === null || r.campaignName === undefined
                  ? null
                  : { name: r.campaignName },
              adSet:
                r.adSetName === null || r.adSetName === undefined
                  ? null
                  : { name: r.adSetName },
              ad:
                r.adName === null || r.adName === undefined
                  ? null
                  : { name: r.adName },
            };
          }
        }

        return { order, snapshotIds, events, profile, lastOrder, attribution };
      },
      READ_OPTIONS,
    );
  }
}

/**
 * Packet36-A selection (proposed key, flag OFF until coordinator
 * registers it + env companions; ClosureKey cast goes away then).
 * Context-less callers stay Prisma; enabled-but-unwired throws.
 */
export function ordersDrizzleOthersRead(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: OrderOthersDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled('orders.others-read' as ClosureKey, tenantId)) {
    return null;
  }
  if (!database) {
    throw new Error(
      'Closure "orders.others-read" is enabled but DatabaseService is ' +
        'not wired into OrdersModule; refusing to silently fall back ' +
        'to Prisma',
    );
  }
  return { repository: new OrderOthersDrizzleRepository(database), tenantId };
}
