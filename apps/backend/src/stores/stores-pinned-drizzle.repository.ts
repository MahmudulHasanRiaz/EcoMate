import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import { requireTenantId } from '../tenancy/tenant-context';
import {
  colsSql,
  mapSpecRow,
  type ColSpec,
} from '../orders/orders-drizzle.repository';

/**
 * Pinned-leg conversion (stores+orders lane): remaining
 * Prisma-only legs in stores services as parameterized pure
 * SQL on the withTenant tx (RLS GUC + explicit tenant_id = $1
 * everywhere). Enum ::text, TIMESTAMP(3) AT TIME ZONE 'UTC',
 * money ::text exact, counts ::int. Credential secret columns
 * are only selected where the Prisma leg selected them
 * (credential-secret legs), never widened.
 */
export type StoresPinnedTx = Pick<TenantTx, 'query'>;
type Row = Record<string, any>;

const READ_OPTIONS = { accessMode: 'read-only', operationClass: 'read' } as const;
const WRITE_OPTIONS = { accessMode: 'read-write', operationClass: 'write' } as const;

export class StoresPinnedDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}
  read<T>(tenantId: string, fn: (tx: StoresPinnedTx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, READ_OPTIONS);
  }
  write<T>(tenantId: string, fn: (tx: StoresPinnedTx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, WRITE_OPTIONS);
  }
}

export function selectStoresPinned(
  repository: StoresPinnedDrizzleRepository | undefined,
  explicitTenantId?: string,
): { repository: StoresPinnedDrizzleRepository; tenantId: string } {
  if (!repository) {
    throw new Error(
      'Stores pinned SQL leg: DatabaseService is not wired; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return {
    repository,
    tenantId: explicitTenantId ?? requireTenantId(),
  };
}

export const STORE_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['kind', 'kind', 'e'],
  ['name', 'name', 'v'],
  ['logoUrl', 'logoUrl', 'v'],
  ['domainNormalised', 'domainNormalised', 'v'],
  ['identityFingerprint', 'identityFingerprint', 'v'],
  ['providerStoreId', 'providerStoreId', 'v'],
  ['status', 'status', 'e'],
  ['healthState', 'healthState', 'e'],
  ['autoSyncEnabled', 'autoSyncEnabled', 'v'],
  ['settings', 'settings', 'j'],
  ['pluginVersion', 'pluginVersion', 'v'],
  ['capabilities', 'capabilities', 'j'],
  ['lastSyncAt', 'lastSyncAt', 'T'],
  ['lastHealthCheckAt', 'lastHealthCheckAt', 'T'],
  ['lastError', 'lastError', 'v'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
];

export const STORE_CREDENTIAL_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['storeId', 'storeId', 'v'],
  ['credentialsEnc', 'credentialsEnc', 'v'],
  ['keyFingerprint', 'keyFingerprint', 'v'],
  ['rotatedAt', 'rotatedAt', 't'],
  ['rotatedById', 'rotatedById', 'v'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
];

export const STORE_WEBHOOK_FAILURE_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['storeId', 'storeId', 'v'],
  ['deliveryKey', 'deliveryKey', 'v'],
  ['topic', 'topic', 'v'],
  ['reason', 'reason', 'v'],
  ['status', 'status', 'e'],
  ['payload', 'payload', 'j'],
  ['occurrences', 'occurrences', 'v'],
  ['firstSeenAt', 'firstSeenAt', 't'],
  ['lastSeenAt', 'lastSeenAt', 't'],
  ['resolvedAt', 'resolvedAt', 'T'],
];

export const CHECKOUT_LEAD_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['displayId', 'displayId', 'v'],
  ['phone', 'phone', 'v'],
  ['name', 'name', 'v'],
  ['email', 'email', 'v'],
  ['address', 'address', 'j'],
  ['items', 'items', 'j'],
  ['payload', 'payload', 'j'],
  ['paymentMethod', 'paymentMethod', 'v'],
  ['status', 'status', 'v'],
  ['fingerprint', 'fingerprint', 'v'],
  ['ctxId', 'ctxId', 'v'],
  ['occurrences', 'occurrences', 'v'],
  ['firstSeenAt', 'firstSeenAt', 't'],
  ['lastSeenAt', 'lastSeenAt', 't'],
  ['assignedToId', 'assignedToId', 'v'],
  ['assignedById', 'assignedById', 'v'],
  ['assignedAt', 'assignedAt', 'T'],
  ['convertedAt', 'convertedAt', 'T'],
  ['convertedById', 'convertedById', 'v'],
  ['convertedOrderId', 'convertedOrderId', 'v'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
];

export const BLOCK_SETTINGS_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['data', 'data', 'j'],
];

export const REVIEW_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['productId', 'productId', 'v'],
  ['customerName', 'customerName', 'v'],
  ['rating', 'rating', 'v'],
  ['text', 'text', 'v'],
  ['mobile', 'mobile', 'v'],
  ['approved', 'approved', 'v'],
  ['createdAt', 'created_at', 't'],
];

export const STORE_ORDER_MAPPING_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['storeId', 'storeId', 'v'],
  ['externalOrderId', 'externalOrderId', 'v'],
  ['orderId', 'orderId', 'v'],
  ['lastExternalStatus', 'lastExternalStatus', 'v'],
  ['externalUpdatedAt', 'externalUpdatedAt', 'T'],
  ['lastPushedStatus', 'lastPushedStatus', 'v'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
];

export const SYNC_RUN_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['scope', 'scope', 'e'],
  ['status', 'status', 'e'],
  ['triggerType', 'triggerType', 'e'],
  ['storeId', 'storeId', 'v'],
  ['initiatedById', 'initiatedById', 'v'],
  ['windowDays', 'windowDays', 'v'],
  ['wideningReason', 'wideningReason', 'v'],
  ['createdCount', 'createdCount', 'v'],
  ['updatedCount', 'updatedCount', 'v'],
  ['skippedCount', 'skippedCount', 'v'],
  ['failedCount', 'failedCount', 'v'],
  ['totalCount', 'totalCount', 'v'],
  ['correlationId', 'correlationId', 'v'],
  ['errorCategory', 'errorCategory', 'v'],
  ['parentRunId', 'parentRunId', 'v'],
  ['metadata', 'metadata', 'j'],
  ['startedAt', 'startedAt', 't'],
  ['finishedAt', 'finishedAt', 'T'],
  ['createdAt', 'createdAt', 't'],
];

export const SYNC_RUN_ITEM_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['runId', 'runId', 'v'],
  ['storeId', 'storeId', 'v'],
  ['productId', 'productId', 'v'],
  ['objectType', 'objectType', 'e'],
  ['externalObjectId', 'externalObjectId', 'v'],
  ['status', 'status', 'e'],
  ['reason', 'reason', 'v'],
  ['field', 'field', 'v'],
  ['auditLevel', 'auditLevel', 'v'],
  ['durationMs', 'durationMs', 'v'],
  ['errorCategory', 'errorCategory', 'v'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
];

export const PRODUCT_STORE_FIELD_STATE_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['storeId', 'storeId', 'v'],
  ['productId', 'productId', 'v'],
  ['field', 'field', 'v'],
  ['ownership', 'ownership', 'e'],
  ['baselineHash', 'baselineHash', 'v'],
  ['externalHash', 'externalHash', 'v'],
  ['externalValue', 'externalValue', 'j'],
  ['ecoMateHashAtRebase', 'ecoMateHashAtRebase', 'v'],
  ['evidence', 'evidence', 'e'],
  ['lastPushedAt', 'lastPushedAt', 'T'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
];

export const STORE_MEDIA_MAPPING_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['storeId', 'storeId', 'v'],
  ['mediaKey', 'mediaKey', 'v'],
  ['externalId', 'externalId', 'v'],
  ['createdAt', 'createdAt', 't'],
];

export { colsSql, mapSpecRow };
export type { ColSpec, Row as StoresPinnedRow };
