import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Pinned-legs conversion (final marketing Prisma removal): every
 * remaining Prisma delegate leg in the marketing module — sync,
 * funding/payment/consumption money closures, attribution
 * capture/resolution, connection disconnect/token-refresh secret
 * legs, entity connection load, snapshot/analysis rebuilds,
 * webhook replay probe and the module bootstrap setting — served
 * by parameterized pure SQL on DatabaseService.withTenant.
 *
 * Contract (same as marketing-drizzle.repository.ts):
 * - withTenant sets the tx-local app.tenant_id GUC (RLS FORCE)
 *   AND every tenant statement carries an explicit
 *   tenant_id = $1 predicate (defence in depth). The tenantId
 *   must come from requireTenantId() (validated context), never
 *   request input. MarketingPlatform is the global registry (no
 *   tenant_id); it is only reached by FK join from a tenant row.
 * - Money exact: DECIMAL columns are selected ::text and mapped
 *   through Prisma.Decimal (the identical class Prisma returns,
 *   built from the exact decimal string, never a float); writes
 *   bind the decimal as a string ::numeric. Service-side money
 *   math is unchanged.
 * - TIMESTAMP(3) columns read `AT TIME ZONE 'UTC'` and bind as
 *   naive-UTC (Prisma wall-time shape); @db.Date columns read
 *   ::text -> UTC-midnight Date and bind ::date; enum labels
 *   pinned ::text on read, cast to the enum type on write;
 *   JSON binds ::jsonb.
 * - Token ciphertext (accessTokenEnc/refreshTokenEnc) is only
 *   selected by the explicit internal connection loads whose
 *   sole consumer decrypts for a provider call (disconnect
 *   revoke, discover, entity/campaign send, token refresh) —
 *   exactly the rows the Prisma legs loaded. It is never
 *   returned to an API caller by this repository's other
 *   methods; sanitize() in the service still strips it.
 * - Error parity: pg 23505 -> P2002, 23503 -> P2003, missing-row
 *   update/delete -> P2025, where Prisma surfaced those codes.
 * - Atomicity: multi-leg closures that were Prisma
 *   $transaction (funding add, consumption draw, summary
 *   rebuild) run in ONE withTenant tx; the consumption ledger
 *   row is locked FOR UPDATE inside its tx so the stale-ledger
 *   check cannot race a concurrent draw (the Prisma leg read
 *   unlocked — intended behaviour, now actually guaranteed).
 *   Journal posting inside the consumption tx reuses the open
 *   tx via DatabaseService nesting (same tenant).
 * - No silent fallback: DatabaseService unwired or tenant
 *   context missing throws. The one context-less caller
 *   (module bootstrap sync-interval setting) uses
 *   marketingPinnedOptional and falls back to the default
 *   interval, matching the old bootstrap catch-and-default.
 */

// [field, column, kind, enumType?, literalDefault?]
type FieldSpec = readonly [string, string, string, (string | null)?, unknown?];

const MODELS: Record<string, readonly FieldSpec[]> = {
  AdAccount: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['connectionId', 'connectionId', 'string'],
    ['businessId', 'businessId', 'string'],
    ['providerAccountId', 'providerAccountId', 'string'],
    ['name', 'name', 'string'],
    ['currency', 'currency', 'string', null, 'USD'],
    ['timezone', 'timezone', 'string'],
    ['status', 'status', 'string', null, 'ACTIVE'],
    ['isActive', 'isActive', 'bool', null, true],
    ['defaultPaymentAccountId', 'defaultPaymentAccountId', 'string'],
    ['lastSyncAt', 'lastSyncAt', 'date'],
    ['lastError', 'lastError', 'string'],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  MarketingConnection: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['platformId', 'platformId', 'string'],
    ['providerUserId', 'providerUserId', 'string'],
    ['providerBusinessId', 'providerBusinessId', 'string'],
    ['accessTokenEnc', 'accessTokenEnc', 'string'],
    ['refreshTokenEnc', 'refreshTokenEnc', 'string'],
    ['tokenType', 'tokenType', 'string'],
    ['tokenExpiry', 'tokenExpiry', 'date'],
    ['status', 'status', 'enum', 'MarketingConnectionStatus', 'connected'],
    ['lastSyncAt', 'lastSyncAt', 'date'],
    ['lastError', 'lastError', 'string'],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  MarketingPlatform: [
    ['id', 'id', 'string'],
    ['name', 'name', 'string'],
    ['slug', 'slug', 'enum', 'MarketingPlatformSlug'],
    ['status', 'status', 'string', null, 'active'],
    ['createdAt', 'createdAt', 'date'],
  ],
  MarketingCampaign: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['adAccountId', 'adAccountId', 'string'],
    ['providerCampaignId', 'providerCampaignId', 'string'],
    ['name', 'name', 'string'],
    ['objective', 'objective', 'string'],
    ['buyingType', 'buyingType', 'string'],
    ['status', 'status', 'string', null, 'ACTIVE'],
    ['effectiveStatus', 'effectiveStatus', 'string'],
    ['dailyBudget', 'dailyBudget', 'decimal'],
    ['lifetimeBudget', 'lifetimeBudget', 'decimal'],
    ['createdTime', 'createdTime', 'date'],
    ['updatedTime', 'updatedTime', 'date'],
    ['startTime', 'startTime', 'date'],
    ['stopTime', 'stopTime', 'date'],
    ['isArchived', 'isArchived', 'bool', null, false],
    ['deletedFromProvider', 'deletedFromProvider', 'bool', null, false],
    ['lastSyncedAt', 'lastSyncedAt', 'date'],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  MarketingAdSet: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['campaignId', 'campaignId', 'string'],
    ['providerAdSetId', 'providerAdSetId', 'string'],
    ['name', 'name', 'string'],
    ['status', 'status', 'string', null, 'ACTIVE'],
    ['optimizationGoal', 'optimizationGoal', 'string'],
    ['billingEvent', 'billingEvent', 'string'],
    ['bidStrategy', 'bidStrategy', 'string'],
    ['budget', 'budget', 'decimal'],
    ['startTime', 'startTime', 'date'],
    ['endTime', 'endTime', 'date'],
    ['isArchived', 'isArchived', 'bool', null, false],
    ['deletedFromProvider', 'deletedFromProvider', 'bool', null, false],
    ['lastSyncedAt', 'lastSyncedAt', 'date'],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  MarketingAd: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['adSetId', 'adSetId', 'string'],
    ['providerAdId', 'providerAdId', 'string'],
    ['name', 'name', 'string'],
    ['creativeId', 'creativeId', 'string'],
    ['creativeName', 'creativeName', 'string'],
    ['status', 'status', 'string', null, 'ACTIVE'],
    ['landingUrl', 'landingUrl', 'string'],
    ['previewUrl', 'previewUrl', 'string'],
    ['isArchived', 'isArchived', 'bool', null, false],
    ['deletedFromProvider', 'deletedFromProvider', 'bool', null, false],
    ['lastSyncedAt', 'lastSyncedAt', 'date'],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  MarketingSyncStatus: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['adAccountId', 'adAccountId', 'string'],
    ['provider', 'provider', 'string', null, ''],
    ['status', 'status', 'string', null, 'idle'],
    ['stage', 'stage', 'string'],
    ['progressPct', 'progressPct', 'int', null, 0],
    ['lastRunAt', 'lastRunAt', 'date'],
    ['lastSuccessAt', 'lastSuccessAt', 'date'],
    ['lastError', 'lastError', 'string'],
    ['recordsImported', 'recordsImported', 'int', null, 0],
    ['recordsUpdated', 'recordsUpdated', 'int', null, 0],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  MarketingAuditLog: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['action', 'action', 'string'],
    ['entityType', 'entityType', 'string'],
    ['entityId', 'entityId', 'string'],
    ['actorId', 'actorId', 'string'],
    ['actorEmail', 'actorEmail', 'string'],
    ['metadata', 'metadata', 'json', null, '{}'],
    ['createdAt', 'createdAt', 'date'],
  ],
  MarketingCampaignInsight: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['campaignId', 'campaignId', 'string'],
    ['date', 'date', 'dateOnly'],
    ['impressions', 'impressions', 'int', null, 0],
    ['reach', 'reach', 'int', null, 0],
    ['clicks', 'clicks', 'int', null, 0],
    ['cpc', 'cpc', 'decimal'],
    ['cpm', 'cpm', 'decimal'],
    ['ctr', 'ctr', 'decimal'],
    ['spend', 'spend', 'decimal'],
    ['purchases', 'purchases', 'int', null, 0],
    ['purchaseValue', 'purchaseValue', 'decimal'],
    ['roas', 'roas', 'decimal'],
    ['frequency', 'frequency', 'decimal'],
    ['syncedAt', 'syncedAt', 'date'],
  ],
  MarketingAdSetInsight: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['adSetId', 'adSetId', 'string'],
    ['date', 'date', 'dateOnly'],
    ['impressions', 'impressions', 'int', null, 0],
    ['reach', 'reach', 'int', null, 0],
    ['clicks', 'clicks', 'int', null, 0],
    ['cpc', 'cpc', 'decimal'],
    ['cpm', 'cpm', 'decimal'],
    ['ctr', 'ctr', 'decimal'],
    ['spend', 'spend', 'decimal'],
    ['purchases', 'purchases', 'int', null, 0],
    ['purchaseValue', 'purchaseValue', 'decimal'],
    ['roas', 'roas', 'decimal'],
    ['frequency', 'frequency', 'decimal'],
    ['syncedAt', 'syncedAt', 'date'],
  ],
  MarketingAdInsight: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['adId', 'adId', 'string'],
    ['date', 'date', 'dateOnly'],
    ['impressions', 'impressions', 'int', null, 0],
    ['reach', 'reach', 'int', null, 0],
    ['clicks', 'clicks', 'int', null, 0],
    ['cpc', 'cpc', 'decimal'],
    ['cpm', 'cpm', 'decimal'],
    ['ctr', 'ctr', 'decimal'],
    ['spend', 'spend', 'decimal'],
    ['purchases', 'purchases', 'int', null, 0],
    ['purchaseValue', 'purchaseValue', 'decimal'],
    ['roas', 'roas', 'decimal'],
    ['frequency', 'frequency', 'decimal'],
    ['syncedAt', 'syncedAt', 'date'],
  ],
  MarketingFundingEntry: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['platform', 'platform', 'string', null, ''],
    ['adAccountId', 'adAccountId', 'string'],
    ['paymentId', 'paymentId', 'string'],
    ['fundingType', 'fundingType', 'enum', 'MarketingFundingType', 'paid'],
    ['fundingSource', 'fundingSource', 'string'],
    ['fundingDate', 'fundingDate', 'date'],
    ['currency', 'currency', 'string', null, 'USD'],
    ['currencyAmount', 'currencyAmount', 'decimal'],
    ['baseCurrency', 'baseCurrency', 'string', null, 'BDT'],
    ['baseAmount', 'baseAmount', 'decimal'],
    ['effectiveRate', 'effectiveRate', 'decimal'],
    ['feeAmount', 'feeAmount', 'decimal'],
    ['taxAmount', 'taxAmount', 'decimal'],
    ['reference', 'reference', 'string'],
    ['remarks', 'remarks', 'string'],
    ['journalEntryId', 'journalEntryId', 'string'],
    ['status', 'status', 'enum', 'MarketingFundingStatus', 'draft'],
    ['createdBy', 'createdBy', 'string'],
    ['postedAt', 'postedAt', 'date'],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  MarketingFundingLedger: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['fundingEntryId', 'fundingEntryId', 'string'],
    ['adAccountId', 'adAccountId', 'string'],
    ['fundingType', 'fundingType', 'enum', 'MarketingFundingType', 'paid'],
    ['receivedAmount', 'receivedAmount', 'decimal'],
    ['remainingAmount', 'remainingAmount', 'decimal'],
    ['effectiveRate', 'effectiveRate', 'decimal'],
    ['consumedAmount', 'consumedAmount', 'decimal', null, 0],
    ['status', 'status', 'enum', 'MarketingFundingStatus', 'confirmed'],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  MarketingPayment: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['adAccountId', 'adAccountId', 'string'],
    ['providerPaymentId', 'providerPaymentId', 'string'],
    ['platformAmount', 'platformAmount', 'decimal'],
    ['platformCurrency', 'platformCurrency', 'string', null, 'USD'],
    ['actualCost', 'actualCost', 'decimal'],
    ['baseCurrency', 'baseCurrency', 'string', null, 'BDT'],
    ['effectiveRate', 'effectiveRate', 'decimal'],
    ['feeAmount', 'feeAmount', 'decimal'],
    ['taxAmount', 'taxAmount', 'decimal'],
    ['processingFee', 'processingFee', 'decimal'],
    ['sourceAccountId', 'sourceAccountId', 'string'],
    ['paymentDate', 'paymentDate', 'date'],
    ['status', 'status', 'enum', 'MarketingPaymentStatus', 'pending'],
    ['notes', 'notes', 'string'],
    ['journalEntryId', 'journalEntryId', 'string'],
    ['reconciledAt', 'reconciledAt', 'date'],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  MarketingConsumption: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['ledgerId', 'ledgerId', 'string'],
    ['campaignId', 'campaignId', 'string'],
    ['orderId', 'orderId', 'string'],
    ['consumedAmount', 'consumedAmount', 'decimal'],
    ['effectiveRate', 'effectiveRate', 'decimal'],
    ['calculatedCost', 'calculatedCost', 'decimal'],
    ['spendDate', 'spendDate', 'dateOnly'],
    ['source', 'source', 'string', null, 'spend_sync'],
    ['allocatedAt', 'allocatedAt', 'date'],
  ],
  MarketingSession: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['visitorId', 'visitorId', 'string'],
    ['sessionToken', 'sessionToken', 'string'],
    ['fbclid', 'fbclid', 'string'],
    ['clickId', 'clickId', 'string'],
    ['utmSource', 'utmSource', 'string'],
    ['utmMedium', 'utmMedium', 'string'],
    ['utmCampaign', 'utmCampaign', 'string'],
    ['utmContent', 'utmContent', 'string'],
    ['utmTerm', 'utmTerm', 'string'],
    ['referrer', 'referrer', 'string'],
    ['landingUrl', 'landingUrl', 'string'],
    ['campaignId', 'campaignId', 'string'],
    ['adSetId', 'adSetId', 'string'],
    ['adId', 'adId', 'string'],
    ['ip', 'ip', 'string'],
    ['userAgent', 'userAgent', 'string'],
    ['startedAt', 'startedAt', 'date'],
    ['endedAt', 'endedAt', 'date'],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  OrderAttribution: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['orderId', 'orderId', 'string'],
    ['sessionId', 'sessionId', 'string'],
    ['campaignId', 'campaignId', 'string'],
    ['adSetId', 'adSetId', 'string'],
    ['adId', 'adId', 'string'],
    ['confidence', 'confidence', 'int', null, 0],
    ['method', 'method', 'enum', 'OrderAttributionMethod'],
    ['explanation', 'explanation', 'string'],
    ['attributionVersion', 'attributionVersion', 'int', null, 1],
    ['attributedAt', 'attributedAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  Account: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['code', 'code', 'string'],
    ['name', 'name', 'string'],
    ['type', 'type', 'enum', 'AccountType'],
    ['parentId', 'parentId', 'string'],
    ['description', 'description', 'string'],
    ['isActive', 'isActive', 'bool', null, true],
    ['isGroup', 'isGroup', 'bool', null, false],
    ['isSystem', 'isSystem', 'bool', null, false],
    ['createdBy', 'createdBy', 'string'],
    ['updatedBy', 'updatedBy', 'string'],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  FinancialPeriod: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['name', 'name', 'string'],
    ['startDate', 'startDate', 'date'],
    ['endDate', 'endDate', 'date'],
    ['isClosed', 'isClosed', 'bool', null, false],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  MarketingDailyProductCost: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['productId', 'productId', 'string'],
    ['date', 'date', 'dateOnly'],
    ['spend', 'spend', 'decimal', null, 0],
    ['revenue', 'revenue', 'decimal'],
    ['cost', 'cost', 'decimal'],
    ['profit', 'profit', 'decimal'],
    ['orders', 'orders', 'int', null, 0],
    ['quantity', 'quantity', 'int', null, 0],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  MarketingDailySummary: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['adAccountId', 'adAccountId', 'string'],
    ['date', 'date', 'dateOnly'],
    ['spend', 'spend', 'decimal', null, 0],
    ['purchases', 'purchases', 'int', null, 0],
    ['purchaseValue', 'purchaseValue', 'decimal'],
    ['orders', 'orders', 'int', null, 0],
    ['revenue', 'revenue', 'decimal'],
    ['marketingCost', 'marketingCost', 'decimal'],
    ['profit', 'profit', 'decimal'],
    ['roas', 'roas', 'decimal'],
    ['calculatedAt', 'calculatedAt', 'date'],
  ],
  MarketingCostAllocation: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['orderId', 'orderId', 'string'],
    ['attributionId', 'attributionId', 'string'],
    ['campaignId', 'campaignId', 'string'],
    ['allocatedSpend', 'allocatedSpend', 'decimal'],
    ['allocatedCurrency', 'allocatedCurrency', 'string', null, ''],
    ['allocatedRate', 'allocatedRate', 'decimal'],
    ['allocatedCost', 'allocatedCost', 'decimal'],
    [
      'allocationMethod',
      'allocationMethod',
      'enum',
      'MarketingAllocationMethod',
    ],
    ['calculatedAt', 'calculatedAt', 'date'],
  ],
  ProductMarketingCost: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['orderItemId', 'orderItemId', 'string'],
    ['allocationId', 'allocationId', 'string'],
    ['marketingCost', 'marketingCost', 'decimal'],
    ['allocationRatio', 'allocationRatio', 'decimal'],
    ['calculatedAt', 'calculatedAt', 'date'],
  ],
  OrderItem: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['orderId', 'orderId', 'string'],
    ['productId', 'productId', 'string'],
    ['quantity', 'quantity', 'int', null, 1],
    ['price', 'price', 'decimal'],
  ],
  Order: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['kind', 'kind', 'enum', 'OrderKind', 'SALE'],
    ['total', 'total', 'decimal'],
    ['createdAt', 'createdAt', 'date'],
    ['sourcePlatform', 'sourcePlatform', 'string'],
    ['sourceType', 'sourceType', 'string'],
    ['sourceEntity', 'sourceEntity', 'string'],
    ['trackingSessionId', 'trackingSessionId', 'string'],
    ['attribution', 'attribution', 'json'],
  ],
  SystemSetting: [
    ['tenantId', 'tenant_id', 'string'],
    ['key', 'key', 'string'],
    ['value', 'value', 'string'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  MarketingRawPayload: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['provider', 'provider', 'string', null, ''],
    ['endpoint', 'endpoint', 'string'],
    ['objectType', 'objectType', 'string'],
    ['objectId', 'objectId', 'string'],
    ['payloadJson', 'payloadJson', 'json'],
    ['receivedAt', 'receivedAt', 'date'],
  ],
};

const NOW_FIELDS = new Set([
  'createdAt',
  'updatedAt',
  'startedAt',
  'allocatedAt',
  'attributedAt',
  'receivedAt',
  'calculatedAt',
]);

export type Row = Record<string, any>;
export type Cond =
  readonly [string, string, unknown?] | { or: readonly Cond[] };

type Tx = Pick<TenantTx, 'query'>;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowPg(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505')
    throw codedError('P2002', 'Unique constraint failed', err);
  if (code === '23503')
    throw codedError('P2003', 'Foreign key constraint failed', err);
  throw err;
}

function fields(model: string): readonly FieldSpec[] {
  const f = MODELS[model];
  if (!f) throw new Error(`Unknown marketing pinned model ${model}`);
  return f;
}

function field(model: string, name: string): FieldSpec {
  const f = fields(model).find((x) => x[0] === name);
  if (!f) throw new Error(`Unknown field ${model}.${name}`);
  return f;
}

function hasTenant(model: string): boolean {
  return fields(model).some((f) => f[0] === 'tenantId');
}

function selectList(model: string, alias: string, only?: string[]): string {
  return fields(model)
    .filter((f) => !only || only.includes(f[0]))
    .map(([name, col, kind]) => {
      if (kind === 'decimal') return `${alias}."${col}"::text AS "${name}"`;
      if (kind === 'date')
        return `(${alias}."${col}" AT TIME ZONE 'UTC') AS "${name}"`;
      if (kind === 'dateOnly' || kind === 'enum')
        return `${alias}."${col}"::text AS "${name}"`;
      return `${alias}."${col}" AS "${name}"`;
    })
    .join(', ');
}

function mapRow(model: string, row: Row, only?: string[]): Row {
  const out: Row = {};
  for (const [name, , kind] of fields(model)) {
    if (only && !only.includes(name)) continue;
    const v = row[name];
    if (v === null || v === undefined) out[name] = null;
    else if (kind === 'decimal') out[name] = new Prisma.Decimal(String(v));
    else if (kind === 'date')
      out[name] = v instanceof Date ? v : new Date(v as string);
    else if (kind === 'dateOnly')
      out[name] =
        v instanceof Date
          ? v
          : new Date(`${String(v).slice(0, 10)}T00:00:00.000Z`);
    else out[name] = v;
  }
  return out;
}

/** Bind one value by field kind; returns the placeholder SQL. */
function bind(params: unknown[], spec: FieldSpec, value: unknown): string {
  const [, , kind, enumType] = spec;
  if (value === null || value === undefined) {
    params.push(null);
    const p = `$${params.length}`;
    if (kind === 'decimal') return `${p}::numeric`;
    if (kind === 'date') return `(${p}::timestamptz AT TIME ZONE 'UTC')`;
    if (kind === 'dateOnly') return `${p}::date`;
    if (kind === 'enum') return `${p}::"${enumType}"`;
    if (kind === 'json') return `${p}::jsonb`;
    return p;
  }
  if (kind === 'decimal') {
    params.push(String(value));
    return `$${params.length}::numeric`;
  }
  if (kind === 'date') {
    params.push(value instanceof Date ? value.toISOString() : String(value));
    return `($${params.length}::timestamptz AT TIME ZONE 'UTC')`;
  }
  if (kind === 'dateOnly') {
    params.push(
      value instanceof Date
        ? value.toISOString().slice(0, 10)
        : String(value).slice(0, 10),
    );
    return `$${params.length}::date`;
  }
  if (kind === 'enum') {
    params.push(String(value));
    return `$${params.length}::"${enumType}"`;
  }
  if (kind === 'json') {
    params.push(JSON.stringify(value));
    return `$${params.length}::jsonb`;
  }
  if (kind === 'bigint') {
    params.push(String(value));
    return `$${params.length}::bigint`;
  }
  params.push(value);
  return `$${params.length}`;
}

function condSql(
  model: string,
  alias: string,
  conds: readonly Cond[],
  params: unknown[],
): string[] {
  const parts: string[] = [];
  for (const cond of conds) {
    if (!Array.isArray(cond)) {
      const inner = condSql(
        model,
        alias,
        (cond as { or: readonly Cond[] }).or,
        params,
      );
      parts.push(`(${inner.join(' OR ')})`);
      continue;
    }
    const [name, op, value] = cond;
    const spec = field(model, name);
    const col = `${alias}."${spec[1]}"`;
    if (op === 'isNull') parts.push(`${col} IS NULL`);
    else if (op === 'notNull') parts.push(`${col} IS NOT NULL`);
    else if (op === 'in' || op === 'notIn') {
      const values = value as unknown[];
      if (spec[2] === 'enum') {
        params.push(values.map(String));
        parts.push(
          `${col}::text ${op === 'in' ? '=' : '<>'} ANY($${params.length}::text[])`,
        );
      } else {
        params.push(values);
        parts.push(
          `${col} ${op === 'in' ? '=' : '<>'} ANY($${params.length}::text[])`,
        );
      }
    } else if (op === 'ilikeEq') {
      params.push(String(value));
      parts.push(`lower(${col}::text) = lower($${params.length})`);
    } else {
      const sqlOp =
        op === 'eq'
          ? '='
          : op === 'ne'
            ? '<>'
            : op === 'gt'
              ? '>'
              : op === 'gte'
                ? '>='
                : op === 'lt'
                  ? '<'
                  : '<=';
      if (value === null && op === 'eq') parts.push(`${col} IS NULL`);
      else if (value === null && op === 'ne') parts.push(`${col} IS NOT NULL`);
      else parts.push(`${col} ${sqlOp} ${bind(params, spec, value)}`);
    }
  }
  return parts;
}

export interface PinnedOps {
  one(
    model: string,
    conds: readonly Cond[],
    opts?: {
      orderBy?: ReadonlyArray<readonly [string, 'asc' | 'desc']>;
      select?: string[];
      forUpdate?: boolean;
    },
  ): Promise<Row | null>;
  many(
    model: string,
    conds: readonly Cond[],
    opts?: {
      orderBy?: ReadonlyArray<readonly [string, 'asc' | 'desc']>;
      select?: string[];
      take?: number;
    },
  ): Promise<Row[]>;
  create(model: string, data: Row): Promise<Row>;
  createMany(model: string, rows: Row[]): Promise<number>;
  update(model: string, id: string, data: Row): Promise<Row>;
  updateMany(model: string, conds: readonly Cond[], data: Row): Promise<number>;
  delete(model: string, id: string): Promise<void>;
  deleteMany(model: string, conds: readonly Cond[]): Promise<number>;
  upsert(
    model: string,
    conflictFields: string[],
    create: Row,
    update: Row,
  ): Promise<Row>;
  aggregateSum(
    model: string,
    sumField: string,
    conds: readonly Cond[],
  ): Promise<Prisma.Decimal | null>;
  query(text: string, params?: unknown[]): Promise<Row[]>;
}

export class MarketingPinnedDrizzleRepository {
  constructor(private readonly database: DatabaseService) {}

  private ops(tx: Tx, tenantId: string): PinnedOps {
    const tenantCond = (model: string, alias: string, params: unknown[]) => {
      if (!hasTenant(model)) return null;
      params.push(tenantId);
      return `${alias}.tenant_id = $${params.length}`;
    };

    const prepareCreate = (model: string, data: Row): Row => {
      const out: Row = { ...data };
      for (const key of Object.keys(out)) field(model, key);
      for (const spec of fields(model)) {
        const [name, , kind, , literalDefault] = spec;
        if (out[name] !== undefined) continue;
        if (name === 'tenantId') out[name] = tenantId;
        else if (name === 'id') out[name] = randomUUID();
        else if (NOW_FIELDS.has(name)) out[name] = new Date();
        else if (literalDefault !== undefined) out[name] = literalDefault;
        void kind;
      }
      return out;
    };

    const insertSql = (
      model: string,
      rows: Row[],
      params: unknown[],
      conflict?: { fields: string[]; update: Row },
    ): string => {
      const prepared = rows.map((r) => prepareCreate(model, r));
      const cols = fields(model).filter((f) =>
        prepared.some((r) => r[f[0]] !== undefined),
      );
      const tuples = prepared.map(
        (r) =>
          `(${cols
            .map((spec) =>
              r[spec[0]] === undefined
                ? 'NULL'
                : bind(params, spec, r[spec[0]]),
            )
            .join(', ')})`,
      );
      let sql =
        `INSERT INTO "${model}" (${cols.map((f) => `"${f[1]}"`).join(', ')}) ` +
        `VALUES ${tuples.join(', ')}`;
      if (conflict) {
        const target = conflict.fields
          .map((name) => `"${field(model, name)[1]}"`)
          .join(', ');
        const update: Row = { ...conflict.update };
        for (const key of Object.keys(update)) field(model, key);
        if (
          fields(model).some((f) => f[0] === 'updatedAt') &&
          update.updatedAt === undefined
        )
          update.updatedAt = new Date();
        const sets = Object.entries(update).map(
          ([name, value]) =>
            `"${field(model, name)[1]}" = ${bind(params, field(model, name), value)}`,
        );
        sql += ` ON CONFLICT (${target}) DO UPDATE SET ${sets.join(', ')}`;
      }
      sql += ` RETURNING ${selectList(model, `"${model}"`)}`;
      return sql;
    };

    const run = async (sql: string, params: unknown[]): Promise<Row[]> => {
      try {
        return await tx.query(sql, params);
      } catch (err) {
        return rethrowPg(err);
      }
    };

    const select = async (
      model: string,
      conds: readonly Cond[],
      opts: {
        orderBy?: ReadonlyArray<readonly [string, 'asc' | 'desc']>;
        select?: string[];
        take?: number;
        forUpdate?: boolean;
      } = {},
    ): Promise<Row[]> => {
      const params: unknown[] = [];
      const where: string[] = [];
      const tc = tenantCond(model, 'a', params);
      if (tc) where.push(tc);
      where.push(...condSql(model, 'a', conds, params));
      let sql =
        `SELECT ${selectList(model, 'a', opts.select)} FROM "${model}" a` +
        (where.length ? ` WHERE ${where.join(' AND ')}` : '');
      if (opts.orderBy?.length) {
        sql +=
          ' ORDER BY ' +
          opts.orderBy
            .map(
              ([name, dir]) =>
                `a."${field(model, name)[1]}" ${dir.toUpperCase()}`,
            )
            .join(', ');
      }
      if (opts.take !== undefined) {
        params.push(opts.take);
        sql += ` LIMIT $${params.length}`;
      }
      if (opts.forUpdate) sql += ' FOR UPDATE';
      const rows = await run(sql, params);
      return rows.map((r) => mapRow(model, r, opts.select));
    };

    const updateWhere = async (
      model: string,
      conds: readonly Cond[],
      data: Row,
      requireOne: boolean,
    ): Promise<Row[]> => {
      const params: unknown[] = [];
      const update: Row = { ...data };
      for (const key of Object.keys(update)) field(model, key);
      if (
        fields(model).some((f) => f[0] === 'updatedAt') &&
        update.updatedAt === undefined
      )
        update.updatedAt = new Date();
      const sets = Object.entries(update)
        .filter(([, v]) => v !== undefined)
        .map(
          ([name, value]) =>
            `"${field(model, name)[1]}" = ${bind(params, field(model, name), value)}`,
        );
      const where: string[] = [];
      const tc = tenantCond(model, `"${model}"`, params);
      if (tc) where.push(tc);
      where.push(...condSql(model, `"${model}"`, conds, params));
      const sql =
        `UPDATE "${model}" SET ${sets.join(', ')} WHERE ${where.join(' AND ')} ` +
        `RETURNING ${selectList(model, `"${model}"`)}`;
      const rows = await run(sql, params);
      if (requireOne && rows.length === 0)
        throw codedError('P2025', 'Record to update not found');
      return rows.map((r) => mapRow(model, r));
    };

    return {
      one: async (model, conds, opts) =>
        (await select(model, conds, { ...opts, take: 1 }))[0] ?? null,
      many: (model, conds, opts) => select(model, conds, opts),
      create: async (model, data) => {
        const params: unknown[] = [];
        const rows = await run(insertSql(model, [data], params), params);
        return mapRow(model, rows[0]);
      },
      createMany: async (model, rows) => {
        let count = 0;
        for (let i = 0; i < rows.length; i += 500) {
          const params: unknown[] = [];
          const inserted = await run(
            insertSql(model, rows.slice(i, i + 500), params),
            params,
          );
          count += inserted.length;
        }
        return count;
      },
      update: async (model, id, data) =>
        (await updateWhere(model, [['id', 'eq', id]], data, true))[0],
      updateMany: async (model, conds, data) =>
        (await updateWhere(model, conds, data, false)).length,
      delete: async (model, id) => {
        const params: unknown[] = [];
        const where: string[] = [];
        const tc = tenantCond(model, `"${model}"`, params);
        if (tc) where.push(tc);
        where.push(...condSql(model, `"${model}"`, [['id', 'eq', id]], params));
        const rows = await run(
          `DELETE FROM "${model}" WHERE ${where.join(' AND ')} RETURNING id`,
          params,
        );
        if (rows.length === 0)
          throw codedError('P2025', 'Record to delete not found');
      },
      deleteMany: async (model, conds) => {
        const params: unknown[] = [];
        const where: string[] = [];
        const tc = tenantCond(model, `"${model}"`, params);
        if (tc) where.push(tc);
        where.push(...condSql(model, `"${model}"`, conds, params));
        const rows = await run(
          `DELETE FROM "${model}" WHERE ${where.join(' AND ')} RETURNING id`,
          params,
        );
        return rows.length;
      },
      upsert: async (model, conflictFields, create, update) => {
        const params: unknown[] = [];
        const rows = await run(
          insertSql(model, [create], params, {
            fields: conflictFields,
            update,
          }),
          params,
        );
        return mapRow(model, rows[0]);
      },
      aggregateSum: async (model, sumField, conds) => {
        const params: unknown[] = [];
        const where: string[] = [];
        const tc = tenantCond(model, 'a', params);
        if (tc) where.push(tc);
        where.push(...condSql(model, 'a', conds, params));
        const rows = await run(
          `SELECT sum(a."${field(model, sumField)[1]}")::text AS total ` +
            `FROM "${model}" a WHERE ${where.join(' AND ')}`,
          params,
        );
        const total = rows[0]?.total;
        return total === null || total === undefined
          ? null
          : new Prisma.Decimal(String(total));
      },
      query: (text, params) => run(text, params ?? []),
    };
  }

  /** Read-only tenant tx with pinned ops. */
  async read<T>(
    tenantId: string,
    fn: (ops: PinnedOps) => Promise<T>,
  ): Promise<T> {
    return this.database.withTenant(
      tenantId,
      (tx) => fn(this.ops(tx, tenantId)),
      READ_OPTIONS,
    );
  }

  /** Read-write tenant tx with pinned ops (one atomic closure). */
  async write<T>(
    tenantId: string,
    fn: (ops: PinnedOps) => Promise<T>,
  ): Promise<T> {
    return this.database.withTenant(
      tenantId,
      (tx) => fn(this.ops(tx, tenantId)),
      WRITE_OPTIONS,
    );
  }

  one(
    tenantId: string,
    model: string,
    conds: readonly Cond[],
    opts?: Parameters<PinnedOps['one']>[2],
  ): Promise<Row | null> {
    return this.read(tenantId, (ops) => ops.one(model, conds, opts));
  }

  many(
    tenantId: string,
    model: string,
    conds: readonly Cond[],
    opts?: Parameters<PinnedOps['many']>[2],
  ): Promise<Row[]> {
    return this.read(tenantId, (ops) => ops.many(model, conds, opts));
  }

  create(tenantId: string, model: string, data: Row): Promise<Row> {
    return this.write(tenantId, (ops) => ops.create(model, data));
  }

  update(tenantId: string, model: string, id: string, data: Row): Promise<Row> {
    return this.write(tenantId, (ops) => ops.update(model, id, data));
  }

  updateMany(
    tenantId: string,
    model: string,
    conds: readonly Cond[],
    data: Row,
  ): Promise<number> {
    return this.write(tenantId, (ops) => ops.updateMany(model, conds, data));
  }

  deleteMany(
    tenantId: string,
    model: string,
    conds: readonly Cond[],
  ): Promise<number> {
    return this.write(tenantId, (ops) => ops.deleteMany(model, conds));
  }

  upsert(
    tenantId: string,
    model: string,
    conflictFields: string[],
    create: Row,
    update: Row,
  ): Promise<Row> {
    return this.write(tenantId, (ops) =>
      ops.upsert(model, conflictFields, create, update),
    );
  }

  aggregateSum(
    tenantId: string,
    model: string,
    sumField: string,
    conds: readonly Cond[],
  ): Promise<Prisma.Decimal | null> {
    return this.read(tenantId, (ops) =>
      ops.aggregateSum(model, sumField, conds),
    );
  }

  /** Audit log leg shared by funding/disconnect/refresh/sync. */
  audit(
    tenantId: string,
    data: {
      action: string;
      entityType: string;
      entityId: string;
      actorId?: string;
      metadata?: unknown;
    },
  ): Promise<Row> {
    return this.create(tenantId, 'MarketingAuditLog', {
      action: data.action,
      entityType: data.entityType,
      entityId: data.entityId,
      actorId: data.actorId ?? null,
      metadata: data.metadata ?? {},
    });
  }

  /** SystemSetting value (key-pinned by caller), tenant-scoped. */
  async systemSettingValue(
    tenantId: string,
    key: string,
  ): Promise<string | null> {
    const row = await this.one(tenantId, 'SystemSetting', [['key', 'eq', key]]);
    return (row?.value as string) ?? null;
  }

  /** Ad account + connection (incl. token ciphertext, internal) + platform. */
  async adAccountWithConnection(
    tenantId: string,
    adAccountId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (ops) => {
      const account = await ops.one('AdAccount', [['id', 'eq', adAccountId]]);
      if (!account) return null;
      const connection = await ops.one('MarketingConnection', [
        ['id', 'eq', account.connectionId],
      ]);
      const platform = connection
        ? await ops.one('MarketingPlatform', [
            ['id', 'eq', connection.platformId],
          ])
        : null;
      return {
        ...account,
        connection: connection ? { ...connection, platform } : null,
      };
    });
  }

  /** Connection + platform (token ciphertext internal, refresh leg). */
  async connectionWithPlatform(
    tenantId: string,
    connectionId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (ops) => {
      const connection = await ops.one('MarketingConnection', [
        ['id', 'eq', connectionId],
      ]);
      if (!connection) return null;
      const platform = await ops.one('MarketingPlatform', [
        ['id', 'eq', connection.platformId],
      ]);
      return { ...connection, platform };
    });
  }

  /** Update connection, returning row + platform (refresh leg). */
  async updateConnectionWithPlatform(
    tenantId: string,
    connectionId: string,
    data: Row,
  ): Promise<Row> {
    return this.write(tenantId, async (ops) => {
      const connection = await ops.update(
        'MarketingConnection',
        connectionId,
        data,
      );
      const platform = await ops.one('MarketingPlatform', [
        ['id', 'eq', connection.platformId],
      ]);
      return { ...connection, platform };
    });
  }

  /** Funding entry + ad account (post leg). */
  async fundingEntryWithAdAccount(
    tenantId: string,
    id: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (ops) => {
      const entry = await ops.one('MarketingFundingEntry', [['id', 'eq', id]]);
      if (!entry) return null;
      const adAccount = await ops.one('AdAccount', [
        ['id', 'eq', entry.adAccountId],
      ]);
      return { ...entry, adAccount };
    });
  }

  /** Funding entry + ledger rows (archive leg). */
  async fundingEntryWithLedger(
    tenantId: string,
    id: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (ops) => {
      const entry = await ops.one('MarketingFundingEntry', [['id', 'eq', id]]);
      if (!entry) return null;
      const ledger = await ops.many('MarketingFundingLedger', [
        ['fundingEntryId', 'eq', id],
      ]);
      return { ...entry, ledger };
    });
  }

  /** Create payment returning row + ad account (Prisma include parity). */
  async createPayment(tenantId: string, data: Row): Promise<Row> {
    return this.write(tenantId, async (ops) => {
      const payment = await ops.create('MarketingPayment', data);
      const adAccount = await ops.one('AdAccount', [
        ['id', 'eq', payment.adAccountId],
      ]);
      return { ...payment, adAccount };
    });
  }

  /** Update payment returning row + ad account (Prisma include parity). */
  async updatePayment(tenantId: string, id: string, data: Row): Promise<Row> {
    return this.write(tenantId, async (ops) => {
      const payment = await ops.update('MarketingPayment', id, data);
      const adAccount = await ops.one('AdAccount', [
        ['id', 'eq', payment.adAccountId],
      ]);
      return { ...payment, adAccount };
    });
  }

  /**
   * Snapshot rebuild inputs: allocations in [day, dayEnd) with
   * productCosts + orderItem (productId/orderId/price/quantity).
   * Parent-first bounded child queries, tenant-scoped on every
   * table; Decimal price/cost/ratio exact via mapRow.
   */
  async snapshotAllocations(
    tenantId: string,
    day: Date,
    dayEnd: Date,
  ): Promise<Row[]> {
    return this.read(tenantId, async (ops) => {
      const allocations = await ops.many('MarketingCostAllocation', [
        ['calculatedAt', 'gte', day],
        ['calculatedAt', 'lt', dayEnd],
      ]);
      if (!allocations.length) return allocations;
      const costs = await ops.many('ProductMarketingCost', [
        ['allocationId', 'in', allocations.map((a) => a.id)],
      ]);
      const itemIds = [...new Set(costs.map((c) => c.orderItemId))];
      const items = itemIds.length
        ? await ops.many('OrderItem', [['id', 'in', itemIds]], {
            select: ['id', 'productId', 'orderId', 'price', 'quantity'],
          })
        : [];
      const itemById = new Map(items.map((i) => [i.id, i]));
      const costsByAlloc = new Map<string, Row[]>();
      for (const cost of costs) {
        const list = costsByAlloc.get(cost.allocationId) ?? [];
        list.push({
          ...cost,
          orderItem: itemById.get(cost.orderItemId) ?? null,
        });
        costsByAlloc.set(cost.allocationId, list);
      }
      return allocations.map((a) => ({
        ...a,
        productCosts: costsByAlloc.get(a.id) ?? [],
      }));
    });
  }

  /**
   * Summary-rebuild inputs (analysis recalculateSummaries):
   * campaigns (id/adAccountId), campaign-insight groupBy
   * (campaignId,date) sums, attributions with order total/date,
   * allocations (campaignId/allocatedCost/calculatedAt).
   */
  async recalcInputs(
    tenantId: string,
    start: Date,
    end: Date,
    endExclusive: Date,
  ): Promise<{
    campaigns: Row[];
    insightRows: Row[];
    attributionRows: Row[];
    allocationRows: Row[];
  }> {
    return this.read(tenantId, async (ops) => {
      const campaigns = await ops.many('MarketingCampaign', [], {
        select: ['id', 'adAccountId'],
      });
      const params: unknown[] = [tenantId];
      const startBind = bind(
        params,
        field('MarketingCampaignInsight', 'date'),
        start,
      );
      const endBind = bind(
        params,
        field('MarketingCampaignInsight', 'date'),
        end,
      );
      const groupRows = await ops.query(
        'SELECT i."campaignId" AS "campaignId", i.date::text AS date, ' +
          'sum(i.spend)::text AS spend, sum(i.purchases)::text AS purchases, ' +
          'sum(i."purchaseValue")::text AS "purchaseValue" ' +
          'FROM "MarketingCampaignInsight" i ' +
          `WHERE i.tenant_id = $1 AND i.date >= ${startBind} AND i.date <= ${endBind} ` +
          'GROUP BY i."campaignId", i.date',
        params,
      );
      const insightRows = groupRows.map((r) => ({
        campaignId: r.campaignId,
        date: new Date(`${String(r.date).slice(0, 10)}T00:00:00.000Z`),
        _sum: {
          spend: r.spend === null ? null : new Prisma.Decimal(String(r.spend)),
          purchases: r.purchases === null ? null : Number(r.purchases),
          purchaseValue:
            r.purchaseValue === null
              ? null
              : new Prisma.Decimal(String(r.purchaseValue)),
        },
      }));
      const attributions = await ops.many('OrderAttribution', [
        ['campaignId', 'notNull'],
      ]);
      const orderIds = [...new Set(attributions.map((a) => a.orderId))];
      const orders = orderIds.length
        ? await ops.many('Order', [
            ['id', 'in', orderIds],
            ['createdAt', 'gte', start],
            ['createdAt', 'lt', endExclusive],
          ])
        : [];
      const orderById = new Map(orders.map((o) => [o.id, o]));
      const attributionRows = attributions
        .filter((a) => orderById.has(a.orderId))
        .map((a) => ({ order: orderById.get(a.orderId) }));
      const allocationRows = await ops.many(
        'MarketingCostAllocation',
        [
          ['calculatedAt', 'gte', start],
          ['calculatedAt', 'lt', endExclusive],
        ],
        { select: ['campaignId', 'allocatedCost', 'calculatedAt'] },
      );
      return { campaigns, insightRows, attributionRows, allocationRows };
    });
  }

  /** Delete + recreate daily summaries in one tx (rebuild leg). */
  async replaceDailySummaries(
    tenantId: string,
    start: Date,
    end: Date,
    rows: Row[],
  ): Promise<void> {
    await this.write(tenantId, async (ops) => {
      await ops.deleteMany('MarketingDailySummary', [
        ['date', 'gte', start],
        ['date', 'lte', end],
      ]);
      if (rows.length) await ops.createMany('MarketingDailySummary', rows);
    });
  }

  /** Ad by provider id + adSet/campaign ids and campaign name. */
  async adByProviderId(
    tenantId: string,
    providerAdId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (ops) => {
      const ad = await ops.one(
        'MarketingAd',
        [['providerAdId', 'eq', providerAdId]],
        { select: ['id', 'adSetId'] },
      );
      if (!ad) return null;
      const adSet = await ops.one(
        'MarketingAdSet',
        [['id', 'eq', ad.adSetId]],
        { select: ['id', 'campaignId'] },
      );
      const campaign = adSet
        ? await ops.one('MarketingCampaign', [['id', 'eq', adSet.campaignId]], {
            select: ['id', 'name'],
          })
        : null;
      return {
        ...ad,
        adSet: adSet
          ? { campaignId: adSet.campaignId, campaign }
          : { campaignId: null, campaign: null },
      };
    });
  }

  /** Ad set by provider id + campaign id/name. */
  async adSetByProviderId(
    tenantId: string,
    providerAdSetId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (ops) => {
      const adSet = await ops.one(
        'MarketingAdSet',
        [['providerAdSetId', 'eq', providerAdSetId]],
        { select: ['id', 'campaignId'] },
      );
      if (!adSet) return null;
      const campaign = await ops.one(
        'MarketingCampaign',
        [['id', 'eq', adSet.campaignId]],
        { select: ['id', 'name'] },
      );
      return { ...adSet, campaign };
    });
  }

  /**
   * Orders with no attribution (rebuildMissing): kind SALE,
   * optional createdAt window, oldest first, cap 500, exact
   * Prisma select shape. NOT EXISTS anti-join, tenant-scoped
   * on both tables.
   */
  async ordersMissingAttribution(
    tenantId: string,
    from?: Date,
    to?: Date,
  ): Promise<Row[]> {
    return this.read(tenantId, async (ops) => {
      const params: unknown[] = [tenantId];
      const where = [
        'o.tenant_id = $1',
        `o.kind = ${bind(params, field('Order', 'kind'), 'SALE')}`,
        'NOT EXISTS (SELECT 1 FROM "OrderAttribution" oa ' +
          'WHERE oa.tenant_id = $1 AND oa."orderId" = o.id)',
      ];
      if (from)
        where.push(
          `o."createdAt" >= ${bind(params, field('Order', 'createdAt'), from)}`,
        );
      if (to)
        where.push(
          `o."createdAt" <= ${bind(params, field('Order', 'createdAt'), to)}`,
        );
      const rows = await ops.query(
        `SELECT ${selectList('Order', 'o', [
          'id',
          'sourcePlatform',
          'sourceType',
          'sourceEntity',
          'trackingSessionId',
          'attribution',
        ])} FROM "Order" o WHERE ${where.join(' AND ')} ` +
          'ORDER BY o."createdAt" ASC LIMIT 500',
        params,
      );
      return rows.map((r) =>
        mapRow('Order', r, [
          'id',
          'sourcePlatform',
          'sourceType',
          'sourceEntity',
          'trackingSessionId',
          'attribution',
        ]),
      );
    });
  }

  /** Webhook replay probe: recent raw payloads for one object. */
  async recentRawPayloads(
    tenantId: string,
    objectId: string | null,
    since: Date,
  ): Promise<Row[]> {
    return this.many(
      tenantId,
      'MarketingRawPayload',
      [
        ['provider', 'eq', 'facebook'],
        ['endpoint', 'eq', 'webhook'],
        ['objectId', 'eq', objectId],
        ['receivedAt', 'gte', since],
      ],
      { orderBy: [['receivedAt', 'desc']], take: 20, select: ['payloadJson'] },
    );
  }
}

/**
 * Selection for pinned legs: DatabaseService must be wired and a
 * tenant context present; anything else throws (no Prisma
 * fallback exists anymore).
 */
export function marketingPinned(
  repository: MarketingPinnedDrizzleRepository | undefined,
): { repository: MarketingPinnedDrizzleRepository; tenantId: string } {
  if (!repository) {
    throw new Error(
      'Marketing pinned Drizzle repository is not wired into ' +
        'MarketingModule (DatabaseService missing); refusing to ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

/**
 * Context-less variant for module bootstrap: returns null when
 * there is no tenant context (bootstrap runs before any tenant
 * resolution; the caller then uses its default, as the old
 * Prisma bootstrap catch did).
 */
export function marketingPinnedOptional(
  repository: MarketingPinnedDrizzleRepository | undefined,
): { repository: MarketingPinnedDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!repository || !tenantId) return null;
  return { repository, tenantId };
}
