/**
 * Shared database enum + JSON types — Prisma-removal STEP1.
 *
 * Source of truth for member names/order: apps/backend/prisma/schema.prisma.
 * Values are the Prisma *client* values (enum member names), NOT DB values:
 * where schema uses @map (e.g. TaskStatus.in_progress -> DB 'in progress'),
 * the client/API value stays the member name, exactly as @prisma/client
 * exposed it. Const-object + union type preserves both value uses
 * (PaymentStatus.PAID, Object.values, @IsEnum) and type uses.
 * Regenerate/extend by hand from schema.prisma when an enum changes;
 * do not import @prisma/client here (that would defeat the removal).
 *
 * STEP4 adds `Decimal` (bottom of file): the bignumber.js replacement
 * for Prisma.Decimal (DEC-13). It is the only runtime import here.
 */

import BigNumber from 'bignumber.js';

export type JsonValue =
  | string
  | number
  | boolean
  | { [key: string]: JsonValue }
  | JsonValue[]
  | null;

export type InputJsonValue =
  | string
  | number
  | boolean
  | InputJsonObject
  | InputJsonValue[];

export type InputJsonObject = {
  readonly [Key in string]?: InputJsonValue | null;
};

export const UserStatus = {
  active: 'active',
  inactive: 'inactive',
  invited: 'invited',
  suspended: 'suspended',
} as const;
export type UserStatus = (typeof UserStatus)[keyof typeof UserStatus];

export const UserRole = {
  superadmin: 'superadmin',
  admin: 'admin',
  cashier: 'cashier',
  packing_assistant: 'packing_assistant',
  customer: 'customer',
  employee: 'employee',
} as const;
export type UserRole = (typeof UserRole)[keyof typeof UserRole];

export const AvailabilityMode = {
  ALWAYS_IN_STOCK: 'ALWAYS_IN_STOCK',
  ALWAYS_OUT_OF_STOCK: 'ALWAYS_OUT_OF_STOCK',
  MANAGED_STOCK: 'MANAGED_STOCK',
  INVENTORY_CONTROLLED: 'INVENTORY_CONTROLLED',
} as const;
export type AvailabilityMode = (typeof AvailabilityMode)[keyof typeof AvailabilityMode];

export const TaskStatus = {
  backlog: 'backlog',
  todo: 'todo',
  in_progress: 'in_progress',
  done: 'done',
  canceled: 'canceled',
} as const;
export type TaskStatus = (typeof TaskStatus)[keyof typeof TaskStatus];

export const TaskLabel = {
  bug: 'bug',
  feature: 'feature',
  documentation: 'documentation',
} as const;
export type TaskLabel = (typeof TaskLabel)[keyof typeof TaskLabel];

export const TaskPriority = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  critical: 'critical',
} as const;
export type TaskPriority = (typeof TaskPriority)[keyof typeof TaskPriority];

export const TaskTimeEntryStatus = {
  active: 'active',
  paused: 'paused',
  completed: 'completed',
} as const;
export type TaskTimeEntryStatus = (typeof TaskTimeEntryStatus)[keyof typeof TaskTimeEntryStatus];

export const PaymentOptionType = {
  FULL_PAYMENT: 'FULL_PAYMENT',
  PARTIAL_PAYMENT: 'PARTIAL_PAYMENT',
  CASH_ON_DELIVERY: 'CASH_ON_DELIVERY',
} as const;
export type PaymentOptionType = (typeof PaymentOptionType)[keyof typeof PaymentOptionType];

export const PaymentStatus = {
  PAYMENT_PENDING: 'PAYMENT_PENDING',
  PENDING: 'PENDING',
  PAID: 'PAID',
  PARTIAL_PAID: 'PARTIAL_PAID',
  PARTIAL_REFUNDED: 'PARTIAL_REFUNDED',
  UNPAID: 'UNPAID',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  REFUNDED: 'REFUNDED',
  PAYMENT_VERIFYING: 'PAYMENT_VERIFYING',
  VOID: 'VOID',
} as const;
export type PaymentStatus = (typeof PaymentStatus)[keyof typeof PaymentStatus];

export const WarehouseType = {
  main: 'main',
  showroom: 'showroom',
  storage: 'storage',
} as const;
export type WarehouseType = (typeof WarehouseType)[keyof typeof WarehouseType];

export const CostingLotConsumptionType = {
  FULFILLMENT: 'FULFILLMENT',
  ADJUSTMENT: 'ADJUSTMENT',
  TRANSFER_OUT: 'TRANSFER_OUT',
} as const;
export type CostingLotConsumptionType = (typeof CostingLotConsumptionType)[keyof typeof CostingLotConsumptionType];

export const OrderSource = {
  POS: 'POS',
  ECOMMERCE: 'ECOMMERCE',
  MANUAL: 'MANUAL',
} as const;
export type OrderSource = (typeof OrderSource)[keyof typeof OrderSource];

export const OrderKind = {
  SALE: 'SALE',
  RETURN: 'RETURN',
  EXCHANGE: 'EXCHANGE',
} as const;
export type OrderKind = (typeof OrderKind)[keyof typeof OrderKind];

export const SalesChannel = {
  CALL: 'CALL',
  FACEBOOK: 'FACEBOOK',
  INSTAGRAM: 'INSTAGRAM',
  TIKTOK: 'TIKTOK',
  MESSENGER: 'MESSENGER',
  WHATSAPP: 'WHATSAPP',
  THREADS: 'THREADS',
  WALK_IN: 'WALK_IN',
  WEBSITE: 'WEBSITE',
  OFFLINE: 'OFFLINE',
  POS: 'POS',
  OTHER: 'OTHER',
} as const;
export type SalesChannel = (typeof SalesChannel)[keyof typeof SalesChannel];

export const SalesChannelV2 = {
  WEBSITE: 'WEBSITE',
  MESSAGING: 'MESSAGING',
  PHONE_CALL: 'PHONE_CALL',
  POS: 'POS',
} as const;
export type SalesChannelV2 = (typeof SalesChannelV2)[keyof typeof SalesChannelV2];

export const AcquisitionType = {
  PAID: 'PAID',
  ORGANIC: 'ORGANIC',
  UNKNOWN: 'UNKNOWN',
} as const;
export type AcquisitionType = (typeof AcquisitionType)[keyof typeof AcquisitionType];

export const CustomerAddressType = {
  SHIPPING: 'SHIPPING',
  BILLING: 'BILLING',
} as const;
export type CustomerAddressType = (typeof CustomerAddressType)[keyof typeof CustomerAddressType];

export const PosSessionStatus = {
  open: 'open',
  closed: 'closed',
  cancelled: 'cancelled',
} as const;
export type PosSessionStatus = (typeof PosSessionStatus)[keyof typeof PosSessionStatus];

export const PackingEventType = {
  OPENED: 'OPENED',
  SCAN_VERIFIED: 'SCAN_VERIFIED',
  PACKED: 'PACKED',
  HELD: 'HELD',
  LOCK_RELEASED: 'LOCK_RELEASED',
} as const;
export type PackingEventType = (typeof PackingEventType)[keyof typeof PackingEventType];

export const CampaignStatus = {
  draft: 'draft',
  scheduled: 'scheduled',
  sending: 'sending',
  sent: 'sent',
  cancelled: 'cancelled',
} as const;
export type CampaignStatus = (typeof CampaignStatus)[keyof typeof CampaignStatus];

export const MediaProcessingStatus = {
  UPLOADED: 'UPLOADED',
  PROCESSING: 'PROCESSING',
  READY: 'READY',
  FAILED: 'FAILED',
} as const;
export type MediaProcessingStatus = (typeof MediaProcessingStatus)[keyof typeof MediaProcessingStatus];

export const CourierService = {
  steadfast: 'steadfast',
  pathao: 'pathao',
  redx: 'redx',
  carrybee: 'carrybee',
} as const;
export type CourierService = (typeof CourierService)[keyof typeof CourierService];

export const CourierCancelMode = {
  API: 'API',
  MANUAL: 'MANUAL',
} as const;
export type CourierCancelMode = (typeof CourierCancelMode)[keyof typeof CourierCancelMode];

export const DispatchStatus = {
  DISPATCHED: 'DISPATCHED',
  HANDED_OVER: 'HANDED_OVER',
  PICKED_UP: 'PICKED_UP',
  IN_TRANSIT: 'IN_TRANSIT',
  ASSIGNED_TO_RIDER: 'ASSIGNED_TO_RIDER',
  PICKUP_FAILED: 'PICKUP_FAILED',
  ASSIGNED_TO_HUB: 'ASSIGNED_TO_HUB',
  HOLD: 'HOLD',
  DELIVERED: 'DELIVERED',
  PARTIAL: 'PARTIAL',
  RETURN_PENDING: 'RETURN_PENDING',
  RETURNED: 'RETURNED',
  CANCELLED: 'CANCELLED',
} as const;
export type DispatchStatus = (typeof DispatchStatus)[keyof typeof DispatchStatus];

export const ReturnType = {
  FULL: 'FULL',
  PARTIAL: 'PARTIAL',
  EXCHANGE: 'EXCHANGE',
} as const;
export type ReturnType = (typeof ReturnType)[keyof typeof ReturnType];

export const ReturnStatus = {
  REQUESTED: 'REQUESTED',
  IN_TRANSIT: 'IN_TRANSIT',
  DELIVERED: 'DELIVERED',
  RECEIVED: 'RECEIVED',
  RESTOCKED: 'RESTOCKED',
  CLOSED: 'CLOSED',
} as const;
export type ReturnStatus = (typeof ReturnStatus)[keyof typeof ReturnStatus];

export const ReturnSource = {
  STAFF: 'STAFF',
  COURIER: 'COURIER',
  EXCHANGE: 'EXCHANGE',
} as const;
export type ReturnSource = (typeof ReturnSource)[keyof typeof ReturnSource];

export const WebhookAttemptOutcome = {
  SUCCESS: 'SUCCESS',
  AUTH_FAILED: 'AUTH_FAILED',
  AUTH_HEADER_MISSING: 'AUTH_HEADER_MISSING',
  AUTH_FORMAT_INVALID: 'AUTH_FORMAT_INVALID',
  RATE_LIMITED: 'RATE_LIMITED',
  PAYLOAD_INVALID: 'PAYLOAD_INVALID',
  ORDER_NOT_FOUND: 'ORDER_NOT_FOUND',
  PROCESSING_ERROR: 'PROCESSING_ERROR',
  SKIPPED: 'SKIPPED',
  UNKNOWN_ERROR: 'UNKNOWN_ERROR',
} as const;
export type WebhookAttemptOutcome = (typeof WebhookAttemptOutcome)[keyof typeof WebhookAttemptOutcome];

export const WebhookAttemptStage = {
  RATE_LIMIT: 'RATE_LIMIT',
  AUTH: 'AUTH',
  PAYLOAD: 'PAYLOAD',
  ORDER_RESOLUTION: 'ORDER_RESOLUTION',
  PROCESSING: 'PROCESSING',
  RESPONSE: 'RESPONSE',
} as const;
export type WebhookAttemptStage = (typeof WebhookAttemptStage)[keyof typeof WebhookAttemptStage];

export const ManagedStockMovementType = {
  INITIAL: 'INITIAL',
  ORDER_DEDUCTION: 'ORDER_DEDUCTION',
  MANUAL_ADD: 'MANUAL_ADD',
  MANUAL_REMOVE: 'MANUAL_REMOVE',
  ADJUSTMENT: 'ADJUSTMENT',
  RETURN: 'RETURN',
  CANCEL_RELEASE: 'CANCEL_RELEASE',
  RESERVE: 'RESERVE',
  RELEASE: 'RELEASE',
  RETURN_HOLD: 'RETURN_HOLD',
  PURCHASE_RECEIVE: 'PURCHASE_RECEIVE',
} as const;
export type ManagedStockMovementType = (typeof ManagedStockMovementType)[keyof typeof ManagedStockMovementType];

export const MovementDirection = {
  IN: 'IN',
  OUT: 'OUT',
} as const;
export type MovementDirection = (typeof MovementDirection)[keyof typeof MovementDirection];

export const ReferenceEntity = {
  ORDER: 'ORDER',
  ORDER_ITEM: 'ORDER_ITEM',
  RETURN: 'RETURN',
  MANUAL: 'MANUAL',
  ADJUSTMENT: 'ADJUSTMENT',
  IMPORT: 'IMPORT',
  PURCHASE: 'PURCHASE',
} as const;
export type ReferenceEntity = (typeof ReferenceEntity)[keyof typeof ReferenceEntity];

export const SecurityEventSeverity = {
  CRITICAL: 'CRITICAL',
  HIGH: 'HIGH',
  MEDIUM: 'MEDIUM',
  LOW: 'LOW',
  INFO: 'INFO',
} as const;
export type SecurityEventSeverity = (typeof SecurityEventSeverity)[keyof typeof SecurityEventSeverity];

export const SecurityEventCategory = {
  RATE_LIMIT: 'RATE_LIMIT',
  AUTH: 'AUTH',
  FRAUD: 'FRAUD',
  BLOCK: 'BLOCK',
  SYSTEM: 'SYSTEM',
  WAF: 'WAF',
  BOT: 'BOT',
  THREAT_INTEL: 'THREAT_INTEL',
} as const;
export type SecurityEventCategory = (typeof SecurityEventCategory)[keyof typeof SecurityEventCategory];

export const SecurityActorType = {
  IP: 'IP',
  USER: 'USER',
  SESSION: 'SESSION',
  BROWSER_TRUST: 'BROWSER_TRUST',
  SYSTEM: 'SYSTEM',
} as const;
export type SecurityActorType = (typeof SecurityActorType)[keyof typeof SecurityActorType];

export const PurchaseStatus = {
  draft: 'draft',
  ordered: 'ordered',
  partially_received: 'partially_received',
  received: 'received',
  cancelled: 'cancelled',
} as const;
export type PurchaseStatus = (typeof PurchaseStatus)[keyof typeof PurchaseStatus];

export const EmploymentType = {
  full_time: 'full_time',
  part_time: 'part_time',
  contract: 'contract',
  internship: 'internship',
} as const;
export type EmploymentType = (typeof EmploymentType)[keyof typeof EmploymentType];

export const EmployeeStatus = {
  active: 'active',
  inactive: 'inactive',
  terminated: 'terminated',
  resigned: 'resigned',
  on_leave: 'on_leave',
  suspended: 'suspended',
} as const;
export type EmployeeStatus = (typeof EmployeeStatus)[keyof typeof EmployeeStatus];

export const EmploymentHistoryField = {
  status: 'status',
  department: 'department',
  designation: 'designation',
  reporting_manager: 'reporting_manager',
  employment_type: 'employment_type',
  weekly_off: 'weekly_off',
  shift: 'shift',
  personalInformation: 'personalInformation',
  employmentInformation: 'employmentInformation',
  bankAccount: 'bankAccount',
} as const;
export type EmploymentHistoryField = (typeof EmploymentHistoryField)[keyof typeof EmploymentHistoryField];

export const PayslipStatus = {
  draft: 'draft',
  reviewed: 'reviewed',
  approved: 'approved',
  partially_paid: 'partially_paid',
  paid: 'paid',
  cancelled: 'cancelled',
} as const;
export type PayslipStatus = (typeof PayslipStatus)[keyof typeof PayslipStatus];

export const EarningType = {
  bonus: 'bonus',
  incentive: 'incentive',
  commission: 'commission',
  other: 'other',
} as const;
export type EarningType = (typeof EarningType)[keyof typeof EarningType];

export const DeductionType = {
  fine: 'fine',
  other: 'other',
} as const;
export type DeductionType = (typeof DeductionType)[keyof typeof DeductionType];

export const LedgerStatus = {
  draft: 'draft',
  approved: 'approved',
  paid: 'paid',
} as const;
export type LedgerStatus = (typeof LedgerStatus)[keyof typeof LedgerStatus];

export const CommissionAmountType = {
  fixed: 'fixed',
  percent: 'percent',
} as const;
export type CommissionAmountType = (typeof CommissionAmountType)[keyof typeof CommissionAmountType];

export const AccountType = {
  asset: 'asset',
  liability: 'liability',
  equity: 'equity',
  income: 'income',
  expense: 'expense',
} as const;
export type AccountType = (typeof AccountType)[keyof typeof AccountType];

export const MarketingPlatformSlug = {
  facebook: 'facebook',
  google_ads: 'google_ads',
  tiktok: 'tiktok',
  linkedin: 'linkedin',
} as const;
export type MarketingPlatformSlug = (typeof MarketingPlatformSlug)[keyof typeof MarketingPlatformSlug];

export const MarketingConnectionStatus = {
  connected: 'connected',
  disconnected: 'disconnected',
  expired: 'expired',
  error: 'error',
} as const;
export type MarketingConnectionStatus = (typeof MarketingConnectionStatus)[keyof typeof MarketingConnectionStatus];

export const MarketingFundingStatus = {
  draft: 'draft',
  confirmed: 'confirmed',
  posted: 'posted',
  partially_consumed: 'partially_consumed',
  fully_consumed: 'fully_consumed',
  archived: 'archived',
} as const;
export type MarketingFundingStatus = (typeof MarketingFundingStatus)[keyof typeof MarketingFundingStatus];

export const MarketingAllocationMethod = {
  equal: 'equal',
  product_value: 'product_value',
  quantity: 'quantity',
} as const;
export type MarketingAllocationMethod = (typeof MarketingAllocationMethod)[keyof typeof MarketingAllocationMethod];

export const MarketingPaymentStatus = {
  pending: 'pending',
  reconciled: 'reconciled',
  needs_review: 'needs_review',
  failed: 'failed',
} as const;
export type MarketingPaymentStatus = (typeof MarketingPaymentStatus)[keyof typeof MarketingPaymentStatus];

export const MarketingFundingType = {
  paid: 'paid',
  promotional: 'promotional',
} as const;
export type MarketingFundingType = (typeof MarketingFundingType)[keyof typeof MarketingFundingType];

export const OrderAttributionMethod = {
  fbclid: 'fbclid',
  click_id: 'click_id',
  conversion_api: 'conversion_api',
  pixel: 'pixel',
  session: 'session',
  utm: 'utm',
  manual: 'manual',
} as const;
export type OrderAttributionMethod = (typeof OrderAttributionMethod)[keyof typeof OrderAttributionMethod];

export const LeaveStatus = {
  pending: 'pending',
  approved: 'approved',
  rejected: 'rejected',
  cancelled: 'cancelled',
} as const;
export type LeaveStatus = (typeof LeaveStatus)[keyof typeof LeaveStatus];

export const AttendanceStatus = {
  PRESENT: 'PRESENT',
  ABSENT: 'ABSENT',
  LATE: 'LATE',
  HALF_DAY: 'HALF_DAY',
  ON_LEAVE: 'ON_LEAVE',
  WEEKLY_OFF: 'WEEKLY_OFF',
} as const;
export type AttendanceStatus = (typeof AttendanceStatus)[keyof typeof AttendanceStatus];

export const EmployeeGender = {
  MALE: 'MALE',
  FEMALE: 'FEMALE',
  OTHER: 'OTHER',
} as const;
export type EmployeeGender = (typeof EmployeeGender)[keyof typeof EmployeeGender];

export const AttendanceMethod = {
  APP: 'APP',
  MACHINE: 'MACHINE',
  NONE: 'NONE',
} as const;
export type AttendanceMethod = (typeof AttendanceMethod)[keyof typeof AttendanceMethod];

export const AttendanceModeSetting = {
  APP: 'APP',
  MACHINE: 'MACHINE',
  BOTH: 'BOTH',
} as const;
export type AttendanceModeSetting = (typeof AttendanceModeSetting)[keyof typeof AttendanceModeSetting];

export const AttendanceSessionSource = {
  APP: 'APP',
  MACHINE: 'MACHINE',
  ADMIN: 'ADMIN',
} as const;
export type AttendanceSessionSource = (typeof AttendanceSessionSource)[keyof typeof AttendanceSessionSource];

export const BankAccountType = {
  SAVINGS: 'SAVINGS',
  CURRENT: 'CURRENT',
  OTHERS: 'OTHERS',
} as const;
export type BankAccountType = (typeof BankAccountType)[keyof typeof BankAccountType];

export const BankVerificationStatus = {
  PENDING: 'PENDING',
  VERIFIED: 'VERIFIED',
  REJECTED: 'REJECTED',
} as const;
export type BankVerificationStatus = (typeof BankVerificationStatus)[keyof typeof BankVerificationStatus];

export const AttendanceDeviceSyncStatus = {
  IDLE: 'IDLE',
  CONNECTED: 'CONNECTED',
  DISCONNECTED: 'DISCONNECTED',
  SYNCING: 'SYNCING',
  FAILED: 'FAILED',
} as const;
export type AttendanceDeviceSyncStatus = (typeof AttendanceDeviceSyncStatus)[keyof typeof AttendanceDeviceSyncStatus];

export const AttendanceEventType = {
  CHECK_IN: 'CHECK_IN',
  CHECK_OUT: 'CHECK_OUT',
  BREAK_START: 'BREAK_START',
  BREAK_END: 'BREAK_END',
  PUNCH: 'PUNCH',
} as const;
export type AttendanceEventType = (typeof AttendanceEventType)[keyof typeof AttendanceEventType];

export const AttendanceEventStatus = {
  PENDING: 'PENDING',
  UNMAPPED: 'UNMAPPED',
  PROCESSED: 'PROCESSED',
  FAILED: 'FAILED',
  SKIPPED: 'SKIPPED',
} as const;
export type AttendanceEventStatus = (typeof AttendanceEventStatus)[keyof typeof AttendanceEventStatus];

export const CourierSettlementInvoiceState = {
  UPLOADED: 'UPLOADED',
  ANALYZED: 'ANALYZED',
  MAPPING_REQUIRED: 'MAPPING_REQUIRED',
  IMPORTING: 'IMPORTING',
  READY_FOR_REVIEW: 'READY_FOR_REVIEW',
  REVIEW_REQUIRED: 'REVIEW_REQUIRED',
  ISSUE_FOUND: 'ISSUE_FOUND',
  FINALIZING: 'FINALIZING',
  FINALIZED_PENDING_ACCOUNTING: 'FINALIZED_PENDING_ACCOUNTING',
  ACCOUNTING_POSTED: 'ACCOUNTING_POSTED',
  ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED: 'ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED',
  ACCOUNTING_FAILED: 'ACCOUNTING_FAILED',
  ADJUSTED: 'ADJUSTED',
  RECONCILED: 'RECONCILED',
  DISCARDED: 'DISCARDED',
  SUPERSEDED_BY_REVISION: 'SUPERSEDED_BY_REVISION',
} as const;
export type CourierSettlementInvoiceState = (typeof CourierSettlementInvoiceState)[keyof typeof CourierSettlementInvoiceState];

export const CourierSettlementRowClass = {
  DATA: 'DATA',
  SUMMARY: 'SUMMARY',
  FOOTER: 'FOOTER',
  UNKNOWN: 'UNKNOWN',
} as const;
export type CourierSettlementRowClass = (typeof CourierSettlementRowClass)[keyof typeof CourierSettlementRowClass];

export const CourierSettlementRowKind = {
  DELIVERY: 'DELIVERY',
  RETURN: 'RETURN',
  FEE_ONLY: 'FEE_ONLY',
  BILLING_ONLY: 'BILLING_ONLY',
  ADJUSTMENT: 'ADJUSTMENT',
  SUMMARY: 'SUMMARY',
  FOOTER: 'FOOTER',
  UNKNOWN: 'UNKNOWN',
} as const;
export type CourierSettlementRowKind = (typeof CourierSettlementRowKind)[keyof typeof CourierSettlementRowKind];

export const CourierSettlementMatchMethod = {
  BY_CONSIGNMENT: 'BY_CONSIGNMENT',
  BY_TRACKING: 'BY_TRACKING',
  BY_ORDER_DISPLAYID: 'BY_ORDER_DISPLAYID',
  BY_ORDER_EXTERNALID: 'BY_ORDER_EXTERNALID',
  BY_ORDER_CUSTOMER: 'BY_ORDER_CUSTOMER',
  MANUAL: 'MANUAL',
  NONE: 'NONE',
} as const;
export type CourierSettlementMatchMethod = (typeof CourierSettlementMatchMethod)[keyof typeof CourierSettlementMatchMethod];

export const CourierSettlementAccountingStatus = {
  PENDING: 'PENDING',
  POSTED: 'POSTED',
  SKIPPED_ACCOUNTING_DISABLED: 'SKIPPED_ACCOUNTING_DISABLED',
  FAILED: 'FAILED',
} as const;
export type CourierSettlementAccountingStatus = (typeof CourierSettlementAccountingStatus)[keyof typeof CourierSettlementAccountingStatus];

export const CourierSettlementActivityAction = {
  IMPORTED: 'IMPORTED',
  MAPPED: 'MAPPED',
  MATCHED: 'MATCHED',
  FINALIZED: 'FINALIZED',
  SNAPSHOT_TAKEN: 'SNAPSHOT_TAKEN',
  POSTED_ACCOUNTING: 'POSTED_ACCOUNTING',
  ACCOUNTING_REPAIRED: 'ACCOUNTING_REPAIRED',
  ADJUSTED: 'ADJUSTED',
  REVISED: 'REVISED',
  REVISION_LINKED: 'REVISION_LINKED',
  SUPERSEDED_BY_REVISION: 'SUPERSEDED_BY_REVISION',
  EFFECTIVE_STATE_CHANGED: 'EFFECTIVE_STATE_CHANGED',
  ACKNOWLEDGED: 'ACKNOWLEDGED',
  DISCARDED: 'DISCARDED',
} as const;
export type CourierSettlementActivityAction = (typeof CourierSettlementActivityAction)[keyof typeof CourierSettlementActivityAction];

export const CourierSettlementAliasOrigin = {
  SYSTEM: 'SYSTEM',
  LEARNED: 'LEARNED',
  MANUAL: 'MANUAL',
} as const;
export type CourierSettlementAliasOrigin = (typeof CourierSettlementAliasOrigin)[keyof typeof CourierSettlementAliasOrigin];

export const SmtpMode = {
  BYO: 'BYO',
  SAAS: 'SAAS',
} as const;
export type SmtpMode = (typeof SmtpMode)[keyof typeof SmtpMode];

export const SmtpEncryption = {
  NONE: 'NONE',
  STARTTLS: 'STARTTLS',
  SSL: 'SSL',
} as const;
export type SmtpEncryption = (typeof SmtpEncryption)[keyof typeof SmtpEncryption];

export const StoreKind = {
  NATIVE: 'NATIVE',
  WOOCOMMERCE: 'WOOCOMMERCE',
  SHOPIFY: 'SHOPIFY',
  CUSTOM: 'CUSTOM',
} as const;
export type StoreKind = (typeof StoreKind)[keyof typeof StoreKind];

export const StoreStatus = {
  PENDING: 'PENDING',
  CONNECTED: 'CONNECTED',
  DISCONNECTED: 'DISCONNECTED',
  AUTH_FAILED: 'AUTH_FAILED',
  ATTENTION_REQUIRED: 'ATTENTION_REQUIRED',
} as const;
export type StoreStatus = (typeof StoreStatus)[keyof typeof StoreStatus];

export const StoreHealthState = {
  HEALTHY: 'HEALTHY',
  ATTENTION_REQUIRED: 'ATTENTION_REQUIRED',
  ERROR: 'ERROR',
  DISCONNECTED: 'DISCONNECTED',
} as const;
export type StoreHealthState = (typeof StoreHealthState)[keyof typeof StoreHealthState];

export const StoreAssignmentSource = {
  MANUAL: 'MANUAL',
  RULE: 'RULE',
} as const;
export type StoreAssignmentSource = (typeof StoreAssignmentSource)[keyof typeof StoreAssignmentSource];

export const FieldOwnership = {
  ECOMATE: 'ECOMATE',
  EXTERNAL: 'EXTERNAL',
  CONFLICT: 'CONFLICT',
} as const;
export type FieldOwnership = (typeof FieldOwnership)[keyof typeof FieldOwnership];

export const OwnershipEvidence = {
  PLUGIN: 'PLUGIN',
  INFERRED: 'INFERRED',
} as const;
export type OwnershipEvidence = (typeof OwnershipEvidence)[keyof typeof OwnershipEvidence];

export const SyncRunScope = {
  PRODUCT: 'PRODUCT',
  STOCK: 'STOCK',
  ORDER_INGEST: 'ORDER_INGEST',
  ORDER_PUSH: 'ORDER_PUSH',
  RECONCILE: 'RECONCILE',
  MAINTENANCE: 'MAINTENANCE',
  PUBLISH: 'PUBLISH',
  PRODUCT_IMPORT: 'PRODUCT_IMPORT',
} as const;
export type SyncRunScope = (typeof SyncRunScope)[keyof typeof SyncRunScope];

export const MappingOrigin = {
  PUSH: 'PUSH',
  IMPORT_CREATE: 'IMPORT_CREATE',
  IMPORT_LINK: 'IMPORT_LINK',
} as const;
export type MappingOrigin = (typeof MappingOrigin)[keyof typeof MappingOrigin];

export const SyncRunStatus = {
  RUNNING: 'RUNNING',
  SUCCESS: 'SUCCESS',
  PARTIAL: 'PARTIAL',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
} as const;
export type SyncRunStatus = (typeof SyncRunStatus)[keyof typeof SyncRunStatus];

export const WebhookFailureStatus = {
  OPEN: 'OPEN',
  RESOLVED: 'RESOLVED',
  IGNORED: 'IGNORED',
} as const;
export type WebhookFailureStatus = (typeof WebhookFailureStatus)[keyof typeof WebhookFailureStatus];

export const SyncTriggerType = {
  MANUAL: 'MANUAL',
  SCHEDULED: 'SCHEDULED',
  WEBHOOK: 'WEBHOOK',
  RETRY: 'RETRY',
  SYSTEM: 'SYSTEM',
} as const;
export type SyncTriggerType = (typeof SyncTriggerType)[keyof typeof SyncTriggerType];

export const SyncItemStatus = {
  PENDING: 'PENDING',
  SUCCESS: 'SUCCESS',
  SKIPPED: 'SKIPPED',
  FAILED: 'FAILED',
  DEAD: 'DEAD',
} as const;
export type SyncItemStatus = (typeof SyncItemStatus)[keyof typeof SyncItemStatus];

export const SyncObjectType = {
  PRODUCT: 'PRODUCT',
  VARIANT: 'VARIANT',
  CATEGORY: 'CATEGORY',
  MEDIA: 'MEDIA',
  ORDER: 'ORDER',
  PUBLICATION: 'PUBLICATION',
  DELETION: 'DELETION',
} as const;
export type SyncObjectType = (typeof SyncObjectType)[keyof typeof SyncObjectType];

export const SyncIssueStatus = {
  OPEN: 'OPEN',
  RESOLVED: 'RESOLVED',
  IGNORED: 'IGNORED',
} as const;
export type SyncIssueStatus = (typeof SyncIssueStatus)[keyof typeof SyncIssueStatus];

export const SalesChannelType = {
  ONLINE: 'ONLINE',
  OFFLINE: 'OFFLINE',
} as const;
export type SalesChannelType = (typeof SalesChannelType)[keyof typeof SalesChannelType];

export const MarketingChannel = {
  FACEBOOK: 'FACEBOOK',
  MESSENGER: 'MESSENGER',
  INSTAGRAM: 'INSTAGRAM',
  INSTAGRAM_INBOX: 'INSTAGRAM_INBOX',
  TIKTOK: 'TIKTOK',
  TIKTOK_INBOX: 'TIKTOK_INBOX',
  WHATSAPP: 'WHATSAPP',
  THREADS: 'THREADS',
  OTHER: 'OTHER',
} as const;
export type MarketingChannel = (typeof MarketingChannel)[keyof typeof MarketingChannel];

/**
 * Decimal — Prisma-removal STEP4, DEC-13 (Boss approved bignumber.js
 * 2026-12-17). Drop-in replacement for `Prisma.Decimal`
 * (decimal.js) at every backend call site:
 *
 * - add/sub/mul are EXACT (bignumber.js); decimal.js silently
 *   rounded to 20 significant digits. That divergence is the
 *   DEC-13-approved one (see common/finance/money.ts golden spec):
 *   the exact result is the correct one.
 * - Division is pinned to 20 significant digits ROUND_HALF_UP,
 *   byte-identical to decimal.js division (precision=20), exactly
 *   as money.ts `divMoney` does. DECIMAL_PLACES=40 is only the
 *   internal division headroom before that pin.
 * - toString/toJSON/exponential thresholds match decimal.js
 *   defaults (EXPONENTIAL_AT [-7, 21] = toExpNeg/toExpPos), so
 *   JSON wire shape is unchanged: a JSON string, scale normalised.
 * - decimal.js alias surface is provided (add/sub/mul/div/equals/
 *   lessThan/toDecimalPlaces/ROUND_* with identical numeric
 *   values), and legacy Prisma.Decimal instances are accepted as
 *   constructor/operator input and by `Decimal.isDecimal`, so
 *   values still produced by a legacy Prisma leg interop until
 *   that leg converts. `instanceof Decimal` is true for every
 *   value this constructor and its operators return.
 * - NOT safe to hand to the Prisma client as a query input:
 *   Prisma validates inputs as decimal.js. Call sites that can
 *   still reach a Prisma delegate (pinned-client fallback when
 *   DatabaseService is unwired) must bind `String(value)` first;
 *   the pinned Drizzle clients already do.
 */

const DecimalBase = BigNumber.clone({
  DECIMAL_PLACES: 40,
  ROUNDING_MODE: BigNumber.ROUND_HALF_UP,
  EXPONENTIAL_AT: [-7, 21],
});

/** A legacy Prisma.Decimal (decimal.js) instance, structurally. */
export interface LegacyDecimalLike {
  toDecimalPlaces(
    decimalPlaces?: number,
    roundingMode?: number,
  ): LegacyDecimalLike;
  toString(): string;
}

export type DecimalInput =
  | string
  | number
  | bigint
  | Decimal
  | BigNumber
  | BigNumber.Instance
  | LegacyDecimalLike;

export interface Decimal extends InstanceType<typeof DecimalBase> {
  plus(value: DecimalInput): Decimal;
  add(value: DecimalInput): Decimal;
  minus(value: DecimalInput): Decimal;
  sub(value: DecimalInput): Decimal;
  times(value: DecimalInput): Decimal;
  mul(value: DecimalInput): Decimal;
  dividedBy(value: DecimalInput): Decimal;
  div(value: DecimalInput): Decimal;
  modulo(value: DecimalInput): Decimal;
  mod(value: DecimalInput): Decimal;
  absoluteValue(): Decimal;
  abs(): Decimal;
  negated(): Decimal;
  neg(): Decimal;
  decimalPlaces(): number;
  decimalPlaces(
    decimalPlaces: number,
    roundingMode?: BigNumber.RoundingMode,
  ): Decimal;
  toDecimalPlaces(
    decimalPlaces?: number,
    roundingMode?: BigNumber.RoundingMode,
  ): Decimal;
  precision(): number;
  precision(
    significantDigits: number,
    roundingMode?: BigNumber.RoundingMode,
  ): Decimal;
  floor(): Decimal;
  ceil(): Decimal;
  round(): Decimal;
  comparedTo(value: DecimalInput): 0 | 1 | -1 | null;
  equals(value: DecimalInput): boolean;
  lessThan(value: DecimalInput): boolean;
  lessThanOrEqualTo(value: DecimalInput): boolean;
  greaterThan(value: DecimalInput): boolean;
  greaterThanOrEqualTo(value: DecimalInput): boolean;
  isInteger(): boolean;
  sign(): number;
}

export interface DecimalConstructor {
  new (value: DecimalInput): Decimal;
  (value: DecimalInput): Decimal;
  /** True for Decimal and for legacy Prisma.Decimal (decimal.js). */
  isDecimal(value: unknown): value is Decimal;
  readonly ROUND_UP: 0;
  readonly ROUND_DOWN: 1;
  readonly ROUND_CEIL: 2;
  readonly ROUND_FLOOR: 3;
  readonly ROUND_HALF_UP: 4;
  readonly ROUND_HALF_DOWN: 5;
  readonly ROUND_HALF_EVEN: 6;
  readonly ROUND_HALF_CEIL: 7;
  readonly ROUND_HALF_FLOOR: 8;
  readonly prototype: Decimal;
}

function isLegacyDecimal(value: unknown): value is LegacyDecimalLike {
  if (value === null || typeof value !== 'object') return false;
  if (BigNumber.isBigNumber(value)) return false;
  const v = value as Record<string, unknown>;
  // decimal.js internals are s/e/d; bignumber.js uses s/e/c.
  return (
    typeof v.toDecimalPlaces === 'function' &&
    typeof v.plus === 'function' &&
    typeof v.dividedBy === 'function' &&
    's' in v &&
    'e' in v &&
    'd' in v
  );
}

function normalizeDecimalInput(
  value: DecimalInput,
): string | number | bigint | BigNumber | BigNumber.Instance {
  return isLegacyDecimal(value) ? value.toString() : value;
}

type DecimalProto = Record<string, (...args: never[]) => unknown>;
const decimalProto = DecimalBase.prototype as unknown as DecimalProto;

// Operator inputs may still be legacy Prisma.Decimal instances.
for (const method of [
  'plus',
  'minus',
  'times',
  'modulo',
  'comparedTo',
  'isEqualTo',
  'isLessThan',
  'isLessThanOrEqualTo',
  'isGreaterThan',
  'isGreaterThanOrEqualTo',
] as const) {
  const original = decimalProto[method];
  decimalProto[method] = function (
    this: unknown,
    value: DecimalInput,
    ...rest: never[]
  ) {
    return original.call(
      this,
      normalizeDecimalInput(value) as never,
      ...rest,
    );
  } as (...args: never[]) => unknown;
}

// Division pinned to 20 significant digits: decimal.js parity.
const originalDividedBy = decimalProto.dividedBy;
decimalProto.dividedBy = function (
  this: InstanceType<typeof DecimalBase>,
  value: DecimalInput,
) {
  const quotient = originalDividedBy.call(
    this,
    normalizeDecimalInput(value) as never,
  ) as InstanceType<typeof DecimalBase>;
  return quotient.precision(20, BigNumber.ROUND_HALF_UP);
} as (...args: never[]) => unknown;

// decimal.js aliases bignumber.js does not provide.
decimalProto.add = decimalProto.plus;
decimalProto.sub = decimalProto.minus;
decimalProto.mul = decimalProto.times;
decimalProto.div = decimalProto.dividedBy;
decimalProto.mod = decimalProto.modulo;
decimalProto.equals = decimalProto.isEqualTo;
decimalProto.lessThan = decimalProto.isLessThan;
decimalProto.lessThanOrEqualTo = decimalProto.isLessThanOrEqualTo;
decimalProto.greaterThan = decimalProto.isGreaterThan;
decimalProto.greaterThanOrEqualTo = decimalProto.isGreaterThanOrEqualTo;
decimalProto.neg = decimalProto.negated;
decimalProto.toDecimalPlaces = decimalProto.decimalPlaces;
decimalProto.floor = function (this: InstanceType<typeof DecimalBase>) {
  return this.integerValue(BigNumber.ROUND_FLOOR);
} as (...args: never[]) => unknown;
decimalProto.ceil = function (this: InstanceType<typeof DecimalBase>) {
  return this.integerValue(BigNumber.ROUND_CEIL);
} as (...args: never[]) => unknown;
decimalProto.round = function (this: InstanceType<typeof DecimalBase>) {
  return this.integerValue(BigNumber.ROUND_HALF_UP);
} as (...args: never[]) => unknown;
decimalProto.sign = function (this: InstanceType<typeof DecimalBase>) {
  const compared = this.comparedTo(0);
  return compared === null ? Number.NaN : compared;
} as (...args: never[]) => unknown;

function DecimalImpl(value: DecimalInput): Decimal {
  return new DecimalBase(normalizeDecimalInput(value)) as Decimal;
}
DecimalImpl.prototype = DecimalBase.prototype;

export const Decimal = Object.assign(DecimalImpl, {
  isDecimal(value: unknown): value is Decimal {
    return value instanceof DecimalBase || isLegacyDecimal(value);
  },
  ROUND_UP: BigNumber.ROUND_UP,
  ROUND_DOWN: BigNumber.ROUND_DOWN,
  ROUND_CEIL: BigNumber.ROUND_CEIL,
  ROUND_FLOOR: BigNumber.ROUND_FLOOR,
  ROUND_HALF_UP: BigNumber.ROUND_HALF_UP,
  ROUND_HALF_DOWN: BigNumber.ROUND_HALF_DOWN,
  ROUND_HALF_EVEN: BigNumber.ROUND_HALF_EVEN,
  ROUND_HALF_CEIL: BigNumber.ROUND_HALF_CEIL,
  ROUND_HALF_FLOOR: BigNumber.ROUND_HALF_FLOOR,
}) as unknown as DecimalConstructor;

/**
 * Prisma-removal STEP5 (chunk A): namespace replacements.
 *
 * Everything below replaces a `Prisma.*` / model-type use from
 * `@prisma/client` in apps/backend so those files no longer import
 * the package. Runtime behaviour is pinned to what the Drizzle
 * legs already do today:
 * - TransactionClient is the delegate-client shape the pinned
 *   repositories and Lane-D client already expose (index signature,
 *   delegates any-typed — the pinned surface is any by construction).
 * - KnownRequestError + isKnownRequestError duck-type on the
 *   P#### code: pinned legs throw plain coded Errors, so the old
 *   `instanceof Prisma.PrismaClientKnownRequestError` checks never
 *   matched them. Legacy Prisma errors match by code too.
 * - sql/join produce the { strings, values } fragment shape the
 *   pinned repositories' flattenSql already consumes.
 * - DbNull/JsonNull are sentinel singletons whose class names are
 *   exactly 'DbNull'/'JsonNull', so every pinned isDbNull/isJsonNull
 *   constructor-name check recognises them (and still recognises
 *   legacy Prisma sentinels flowing in from specs).
 * - Where/Select/Include/... query-shape types are index-signature
 *   bags: the values are only ever handed to any-typed pinned
 *   delegates, so field-level checking was already absent at the
 *   delegate boundary; the named aliases keep call-site intent.
 * - The four model row types are the schema.prisma scalar sets.
 */

// --- TransactionClient -------------------------------------------------

/**
 * Delegate-client shape passed around as `tx`: the pinned
 * repositories, the Lane-D client and $transaction callbacks all
 * produce it. Index signature (delegates are any-typed, exactly as
 * LaneDPinnedClient) — an explicit delegate list would reject the
 * Lane-D client, and a legacy PrismaService is only ever passed
 * where the parameter type already unions it in explicitly.
 */
export interface TransactionClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [delegate: string]: any;
  // Named delegates: index signature alone does not satisfy
  // LaneDPinnedClient's explicit members (TS2739 in stock legs).
  userProfile: any;
  userPermissionOverride: any;
  employee: any;
  // Raw escape hatches. Method syntax (bivariant) so pinned and
  // Lane-D clients satisfy this interface; tagged-template,
  // fragment and string forms all fit.
  $queryRaw<T = any>(sql: unknown, ...values: unknown[]): Promise<T>;
  $executeRaw(sql: unknown, ...values: unknown[]): Promise<number>;
  $queryRawUnsafe<T = any>(sql: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(sql: string, ...values: unknown[]): Promise<number>;
  $transaction<T>(
    fn: (tx: TransactionClient) => Promise<T>,
    options?: unknown,
  ): Promise<T>;
  $transaction<T>(operations: Promise<T>[]): Promise<T[]>;
}

// --- Known request errors (P2002/P2003/P2025/...) -----------------------

export interface KnownRequestErrorOptions {
  code: string;
  clientVersion?: string;
  meta?: Record<string, unknown>;
}

/** Replacement for `Prisma.PrismaClientKnownRequestError` construction. */
export class KnownRequestError extends Error {
  readonly code: string;
  readonly clientVersion?: string;
  readonly meta?: Record<string, unknown>;

  constructor(message: string, options: KnownRequestErrorOptions) {
    super(message);
    this.name = 'KnownRequestError';
    this.code = options.code;
    this.clientVersion = options.clientVersion;
    this.meta = options.meta;
  }
}

/** Structural view of any coded database error (ours, pinned, legacy). */
export interface CodedDbError extends Error {
  code: string;
  meta?: Record<string, unknown>;
  clientVersion?: string;
}

const DB_ERROR_CODE = /^P\d{4}$/;

/**
 * Duck-type replacement for
 * `err instanceof Prisma.PrismaClientKnownRequestError`: true for
 * KnownRequestError, for the plain coded Errors the pinned Drizzle
 * legs throw, and for legacy Prisma errors — all carry a P#### code.
 * pg SQLSTATEs (23505) and Node errno codes (ENOENT) never match.
 */
export function isKnownRequestError(
  err: unknown,
  code?: string,
): err is CodedDbError {
  if (err instanceof KnownRequestError) {
    return code === undefined || err.code === code;
  }
  if (!(err instanceof Error)) return false;
  const errCode = (err as { code?: unknown }).code;
  if (typeof errCode !== 'string' || !DB_ERROR_CODE.test(errCode)) {
    return false;
  }
  return code === undefined || errCode === code;
}

/** True when `err` is a coded database error with one of `codes`. */
export function hasDbErrorCode(err: unknown, ...codes: string[]): boolean {
  return codes.some((code) => isKnownRequestError(err, code));
}

// --- Parameterized SQL fragments (Prisma.sql / Prisma.join) -------------

/**
 * Fragment shape consumed by every pinned repository's flattenSql:
 * interleaved literal strings and bound values. `text`/`parameters`
 * mirror sql-template-tag for any other consumer.
 */
export class SqlFragment {
  readonly strings: readonly string[];
  readonly values: readonly unknown[];

  constructor(strings: readonly string[], values: readonly unknown[]) {
    this.strings = strings;
    this.values = values;
  }

  get text(): string {
    let out = '';
    this.strings.forEach((s, i) => {
      out += i === 0 ? s : `$${i}${s}`;
    });
    return out;
  }

  get parameters(): readonly unknown[] {
    return this.values;
  }
}

/** Replacement for the `Prisma.sql` tagged template. */
export function sql(
  strings: TemplateStringsArray,
  ...values: unknown[]
): SqlFragment {
  return new SqlFragment([...strings], values);
}

/** Replacement for `Prisma.join(values, separator)`. */
export function join(
  values: readonly unknown[],
  separator: string | SqlFragment = ', ',
): SqlFragment {
  const strings: string[] = [''];
  const bound: unknown[] = [];
  values.forEach((value, i) => {
    if (i > 0) {
      if (typeof separator === 'string') {
        strings[strings.length - 1] += separator;
      } else {
        // Splice the separator fragment in as a nested value; the
        // pinned flatteners recurse into nested fragments.
        bound.push(separator);
        strings.push('');
      }
    }
    bound.push(value);
    strings.push('');
  });
  return new SqlFragment(strings, bound);
}

// --- JSON null sentinels (Prisma.DbNull / Prisma.JsonNull) ---------------

/** SQL NULL for a Json column. Class name is load-bearing (see header). */
export class DbNull {
  private static readonly instance = new DbNull();
  static get value(): DbNull {
    return DbNull.instance;
  }
}

/** JSON 'null' for a Json column. Class name is load-bearing. */
export class JsonNull {
  private static readonly instance = new JsonNull();
  static get value(): JsonNull {
    return JsonNull.instance;
  }
}

/** Sentinel singletons, drop-in for `Prisma.DbNull` / `Prisma.JsonNull`. */
export const dbNull: DbNull = DbNull.value;
export const jsonNull: JsonNull = JsonNull.value;

/**
 * Recognises our sentinel and a legacy Prisma.DbNull (constructor
 * name), for pinned-repository write/where handling.
 */
export function isDbNullValue(value: unknown): boolean {
  return (
    value === dbNull ||
    (value !== null &&
      typeof value === 'object' &&
      (value as { constructor?: { name?: string } }).constructor?.name ===
        'DbNull')
  );
}

export function isJsonNullValue(value: unknown): boolean {
  return (
    value === jsonNull ||
    (value !== null &&
      typeof value === 'object' &&
      (value as { constructor?: { name?: string } }).constructor?.name ===
        'JsonNull')
  );
}

// --- Query-shape types (Prisma.*WhereInput / Select / Include / ...) -----

/** Delegate argument bag; see header for why this is an index signature. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type WhereInput = { [key: string]: any };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SelectInput = { [key: string]: any };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type IncludeInput = { [key: string]: any };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type CreateInput = { [key: string]: any };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type UpdateInput = { [key: string]: any };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type FindManyArgs = { [key: string]: any };

export type AttendanceDeviceWhereUniqueInput = WhereInput;
export type AttendanceDeviceCreateInput = CreateInput;
export type PaymentWhereInput = WhereInput;
export type OrderWhereInput = WhereInput;
export type OrderItemWhereInput = WhereInput;
export type OrderItemListRelationFilter = WhereInput;
export type OrderSelect = SelectInput;
export type CommissionLedgerV2WhereInput = WhereInput;
export type CourierSettlementInvoiceWhereInput = WhereInput;
export type DispatchWhereInput = WhereInput;
export type EmployeeInclude = IncludeInput;
export type AttendanceDayInclude = IncludeInput;
export type AttendanceDayUpdateInput = UpdateInput;
export type ProductSelect = SelectInput;
export type ManagedStockLedgerWhereInput = WhereInput;
export type SystemSettingFindManyArgs = FindManyArgs;
export type RefundWhereInput = WhereInput;
export type OrderItemSelect = SelectInput;
export type ProductVariantSelect = SelectInput;
export type OrderItemInclude = IncludeInput;
export type ShipmentWhereInput = WhereInput;
export type TrackingSnapshotWhereInput = WhereInput;

// --- Model row types (schema.prisma scalar sets) --------------------------

export interface CourierSettlementInvoice {
  tenantId: string;
  id: string;
  displayId: string;
  courier: string;
  provider: string | null;
  credentialSetId: string | null;
  invoiceNo: string | null;
  invoiceDate: Date;
  rowCount: number;
  fileStorageId: string | null;
  fileOriginalName: string | null;
  fileSha256: string | null;
  fileMime: string | null;
  fileSize: number | null;
  rawTotals: JsonValue | null;
  sourceHeaders: JsonValue | null;
  effectiveTotals: JsonValue | null;
  isRevision: boolean;
  revisionOfId: string | null;
  supersedesInvoiceId: string | null;
  state: CourierSettlementInvoiceState;
  importProgress: number;
  importStage: string | null;
  finalizingToken: string | null;
  finalizingStartedAt: Date | null;
  finalizedAt: Date | null;
  finalizedBy: string | null;
  journalEntryId: string | null;
  accountingStatus: CourierSettlementAccountingStatus;
  accountingError: string | null;
  accountingAttemptedAt: Date | null;
  accountingAttemptedBy: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface UserPermissionOverride {
  tenantId: string;
  id: string;
  betterAuthUserId: string;
  overridePermissions: string[];
  deniedPermissions: string[];
  createdAt: Date;
  updatedAt: Date;
}

export interface FinancialPeriod {
  tenantId: string;
  id: string;
  name: string;
  startDate: Date;
  endDate: Date;
  isClosed: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface TrackingContext {
  tenantId: string;
  id: string;
  ctxId: string;
  externalId: string;
  ip: string | null;
  userAgent: string | null;
  url: string | null;
  referrer: string | null;
  identifiers: JsonValue;
  firstSeenAt: Date;
  lastSeenAt: Date;
  createdAt: Date;
  updatedAt: Date;
}
