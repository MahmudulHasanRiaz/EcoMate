import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Pinned-legs conversion (Prisma removal wave 3, dispatch): every
 * remaining Prisma delegate leg in this module, served by
 * parameterized pure SQL on DatabaseService.withTenant, following
 * the marketing/inbox pinned-repository pattern.
 *
 * The repository exposes a Prisma-shaped delegate facade
 * (`client().<model>.<op>(args)`) so the pinned call sites keep
 * their exact where/select/include/data shapes and service logic;
 * each leg is translated here to ONE tenant transaction:
 * - withTenant sets the tx-local app.tenant_id GUC (RLS FORCE)
 *   AND every tenant statement carries an explicit
 *   tenant_id = $n predicate (defence in depth). The tenantId
 *   comes from the validated tenant context (same resolution as
 *   the old PrismaService: context, else DEFAULT_TENANT_ID
 *   maintenance bridge, else test-only fallback; production
 *   fallback-UUID default fails closed), never request input.
 * - Money exact: DECIMAL columns are selected ::text and mapped
 *   through Prisma.Decimal (the identical class Prisma returns,
 *   built from the exact decimal string, never a float); writes
 *   bind the decimal as a string ::numeric. Aggregates sum in
 *   Postgres numeric and return Prisma.Decimal.
 * - TIMESTAMP(3) columns read `AT TIME ZONE 'UTC'` and bind as
 *   naive-UTC (Prisma wall-time shape); @db.Date columns read
 *   ::text -> UTC-midnight Date and bind ::date; enum labels
 *   pinned ::text on read, cast to the enum type on write;
 *   JSON binds ::jsonb; BigInt binds/reads exact.
 * - Error parity: pg 23505 -> P2002 (meta.target from the
 *   constraint), 23503 -> P2003, missing-row update/delete/
 *   findFirstOrThrow -> P2025, where Prisma surfaced those.
 * - Atomicity: $transaction runs every leg in ONE withTenant
 *   tx; nested relation writes (create/deleteMany/connect)
 *   run in the same tx as their parent write, as Prisma did.
 * - No silent fallback: DatabaseService unwired or tenant
 *   context missing throws.
 *
 * Model metadata below is generated from prisma/schema.prisma
 * for exactly the models this module's pinned legs touch
 * (plus their include/select relation targets).
 */

type Row = Record<string, any>;
// [field, column, kind, enumType|null, literalDefault?]
type FieldSpec = readonly [string, string, string, (string | null)?, unknown?];
interface RelSpec {
  n: string;
  t: string;
  l: boolean;
  /** Owning side: local FK fields -> referenced fields on target. */
  fk?: readonly [readonly string[], readonly string[]];
  /** Inverse side: FK fields on target -> referenced fields here. */
  inv?: readonly [readonly string[], readonly string[]];
}
interface ModelSpec {
  table: string;
  fields: readonly FieldSpec[];
  rels: readonly RelSpec[];
  uniques: readonly (readonly string[])[];
}

const MODELS: Record<string, ModelSpec> = {
 "Order": {
  "table": "Order",
  "fields": [
   [
    "tenantId",
    "tenant_id",
    "string",
    null
   ],
   [
    "id",
    "id",
    "string",
    null,
    "__UUID__"
   ],
   [
    "displayId",
    "displayId",
    "string",
    null
   ],
   [
    "kind",
    "kind",
    "enum",
    "OrderKind",
    "SALE"
   ],
   [
    "returnOfOrderId",
    "returnOfOrderId",
    "string",
    null
   ],
   [
    "exchangeOfOrderId",
    "exchangeOfOrderId",
    "string",
    null
   ],
   [
    "exchangeScope",
    "exchangeScope",
    "string",
    null
   ],
   [
    "returnedAt",
    "returnedAt",
    "date",
    null
   ],
   [
    "firstDeliveredAt",
    "firstDeliveredAt",
    "date",
    null
   ],
   [
    "revenueDate",
    "revenueDate",
    "date",
    null
   ],
   [
    "revenueDateSource",
    "revenueDateSource",
    "string",
    null
   ],
   [
    "stockRestored",
    "stockRestored",
    "bool",
    null,
    false
   ],
   [
    "customerId",
    "customerId",
    "string",
    null
   ],
   [
    "statusId",
    "statusId",
    "string",
    null
   ],
   [
    "subtotal",
    "subtotal",
    "decimal",
    null
   ],
   [
    "shippingCharge",
    "shippingCharge",
    "decimal",
    null,
    0
   ],
   [
    "discount",
    "discount",
    "decimal",
    null,
    0
   ],
   [
    "discountType",
    "discountType",
    "string",
    null,
    "flat"
   ],
   [
    "autoDiscount",
    "autoDiscount",
    "decimal",
    null,
    0
   ],
   [
    "autoDiscountBreakdown",
    "autoDiscountBreakdown",
    "json",
    null
   ],
   [
    "total",
    "total",
    "decimal",
    null
   ],
   [
    "shippingAddress",
    "shippingAddress",
    "json",
    null,
    {}
   ],
   [
    "billingAddress",
    "billingAddress",
    "json",
    null,
    {}
   ],
   [
    "customerNotes",
    "customerNotes",
    "string",
    null
   ],
   [
    "officeNotes",
    "officeNotes",
    "string",
    null
   ],
   [
    "courierService",
    "courierService",
    "enum",
    "CourierService"
   ],
   [
    "courierConsignmentId",
    "courierConsignmentId",
    "string",
    null
   ],
   [
    "courierTrackingCode",
    "courierTrackingCode",
    "string",
    null
   ],
   [
    "courierStatus",
    "courierStatus",
    "string",
    null
   ],
   [
    "assignedToId",
    "assignedToId",
    "string",
    null
   ],
   [
    "assignedAt",
    "assignedAt",
    "date",
    null
   ],
   [
    "timeline",
    "timeline",
    "json",
    null,
    []
   ],
   [
    "createdAt",
    "createdAt",
    "date",
    null,
    "__NOW__"
   ],
   [
    "updatedAt",
    "updatedAt",
    "date",
    null,
    "__NOW__"
   ],
   [
    "guestName",
    "guestName",
    "string",
    null
   ],
   [
    "guestPhone",
    "guestPhone",
    "string",
    null
   ],
   [
    "secondaryPhone",
    "secondaryPhone",
    "string",
    null
   ],
   [
    "customerEmail",
    "customerEmail",
    "string",
    null
   ],
   [
    "customerPhone",
    "customerPhone",
    "string",
    null
   ],
   [
    "customerFirstName",
    "customerFirstName",
    "string",
    null
   ],
   [
    "customerLastName",
    "customerLastName",
    "string",
    null
   ],
   [
    "customerCity",
    "customerCity",
    "string",
    null
   ],
   [
    "customerState",
    "customerState",
    "string",
    null
   ],
   [
    "customerZip",
    "customerZip",
    "string",
    null
   ],
   [
    "customerCountry",
    "customerCountry",
    "string",
    null,
    "BD"
   ],
   [
    "paymentOptionType",
    "paymentOptionType",
    "enum",
    "PaymentOptionType"
   ],
   [
    "source",
    "source",
    "enum",
    "OrderSource",
    "ECOMMERCE"
   ],
   [
    "salesChannel",
    "salesChannel",
    "enum",
    "SalesChannel"
   ],
   [
    "sourcePlatform",
    "sourcePlatform",
    "string",
    null
   ],
   [
    "sourceType",
    "sourceType",
    "string",
    null
   ],
   [
    "sourceEntity",
    "sourceEntity",
    "string",
    null
   ],
   [
    "channel",
    "channel",
    "enum",
    "SalesChannelV2"
   ],
   [
    "channelEntity",
    "channelEntity",
    "string",
    null
   ],
   [
    "sourceSlug",
    "sourceSlug",
    "string",
    null
   ],
   [
    "acquisitionType",
    "acquisitionType",
    "enum",
    "AcquisitionType"
   ],
   [
    "channelMappedAt",
    "channelMappedAt",
    "date",
    null
   ],
   [
    "posSessionId",
    "posSessionId",
    "string",
    null
   ],
   [
    "idempotencyKey",
    "idempotencyKey",
    "string",
    null
   ],
   [
    "paymentStatus",
    "paymentStatus",
    "enum",
    "PaymentStatus",
    "PAYMENT_PENDING"
   ],
   [
    "paymentProof",
    "paymentProof",
    "json",
    null,
    {}
   ],
   [
    "partialAmount",
    "partialAmount",
    "decimal",
    null
   ],
   [
    "viewToken",
    "viewToken",
    "string",
    null
   ],
   [
    "trackingSessionId",
    "trackingSessionId",
    "string",
    null
   ],
   [
    "selectedShippingOptionId",
    "selectedShippingOptionId",
    "string",
    null
   ],
   [
    "shippingChargeOverridden",
    "shippingChargeOverridden",
    "bool",
    null,
    false
   ],
   [
    "shippingCost",
    "shippingCost",
    "decimal",
    null
   ],
   [
    "shippingCostSource",
    "shippingCostSource",
    "string",
    null
   ],
   [
    "trashedAt",
    "trashedAt",
    "date",
    null
   ],
   [
    "exchangedCreditAmount",
    "exchangedCreditAmount",
    "decimal",
    null
   ],
   [
    "settlementStatus",
    "settlementStatus",
    "string",
    null
   ],
   [
    "settlementDelta",
    "settlementDelta",
    "decimal",
    null
   ],
   [
    "settlementSettledAt",
    "settlementSettledAt",
    "date",
    null
   ],
   [
    "ipAddress",
    "ipAddress",
    "string",
    null
   ],
   [
    "userAgent",
    "userAgent",
    "string",
    null
   ],
   [
    "attribution",
    "attribution",
    "json",
    null
   ],
   [
    "salesChannelType",
    "salesChannelType",
    "enum",
    "SalesChannelType"
   ],
   [
    "showroomId",
    "showroomId",
    "string",
    null
   ],
   [
    "marketingChannel",
    "marketingChannel",
    "enum",
    "MarketingChannel"
   ],
   [
    "storeId",
    "storeId",
    "string",
    null
   ],
   [
    "externalOrderId",
    "externalOrderId",
    "string",
    null
   ],
   [
    "ingestFlags",
    "ingestFlags",
    "stringList",
    null,
    []
   ],
   [
    "storeMetadata",
    "storeMetadata",
    "json",
    null
   ]
  ],
  "rels": [
   {
    "n": "customer",
    "t": "CustomerProfile",
    "l": false,
    "fk": [
     [
      "customerId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "returnOfOrder",
    "t": "Order",
    "l": false,
    "fk": [
     [
      "returnOfOrderId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "exchangeOfOrder",
    "t": "Order",
    "l": false,
    "fk": [
     [
      "exchangeOfOrderId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "returnOrders",
    "t": "Order",
    "l": true,
    "inv": [
     [
      "returnOfOrderId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "exchanges",
    "t": "Order",
    "l": true,
    "inv": [
     [
      "exchangeOfOrderId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "status",
    "t": "OrderStatus",
    "l": false,
    "fk": [
     [
      "statusId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "items",
    "t": "OrderItem",
    "l": true,
    "inv": [
     [
      "orderId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "payments",
    "t": "Payment",
    "l": true,
    "inv": [
     [
      "orderId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "dispatchLogs",
    "t": "CourierDispatchLog",
    "l": true,
    "inv": [
     [
      "orderId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "dispatches",
    "t": "Dispatch",
    "l": true,
    "inv": [
     [
      "orderId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "refunds",
    "t": "Refund",
    "l": true,
    "inv": [
     [
      "orderId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "returns",
    "t": "Return",
    "l": true,
    "inv": [
     [
      "orderId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "exchangeRefunds",
    "t": "Refund",
    "l": true,
    "inv": [
     [
      "exchangeOrderId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "sourcePayments",
    "t": "Payment",
    "l": true,
    "inv": [
     [
      "sourceOrderId"
     ],
     [
      "id"
     ]
    ]
   }
  ],
  "uniques": [
   [
    "id"
   ],
   [
    "viewToken"
   ],
   [
    "tenantId",
    "displayId"
   ],
   [
    "tenantId",
    "idempotencyKey"
   ]
  ]
 },
 "Dispatch": {
  "table": "Dispatch",
  "fields": [
   [
    "tenantId",
    "tenant_id",
    "string",
    null
   ],
   [
    "id",
    "id",
    "string",
    null,
    "__UUID__"
   ],
   [
    "orderId",
    "orderId",
    "string",
    null
   ],
   [
    "courier",
    "courier",
    "enum",
    "CourierService"
   ],
   [
    "courierInvoiceRef",
    "courierInvoiceRef",
    "string",
    null
   ],
   [
    "consignmentId",
    "consignmentId",
    "string",
    null
   ],
   [
    "trackingCode",
    "trackingCode",
    "string",
    null
   ],
   [
    "trackingUrl",
    "trackingUrl",
    "string",
    null
   ],
   [
    "status",
    "status",
    "enum",
    "DispatchStatus",
    "DISPATCHED"
   ],
   [
    "courierStatus",
    "courierStatus",
    "string",
    null
   ],
   [
    "courierStatusAt",
    "courierStatusAt",
    "date",
    null
   ],
   [
    "courierAmount",
    "courierAmount",
    "decimal",
    null
   ],
   [
    "courierCancelRef",
    "courierCancelRef",
    "string",
    null
   ],
   [
    "courierCancelAt",
    "courierCancelAt",
    "date",
    null
   ],
   [
    "courierCancelResponse",
    "courierCancelResponse",
    "json",
    null
   ],
   [
    "courierCancelMode",
    "courierCancelMode",
    "enum",
    "CourierCancelMode"
   ],
   [
    "panelCancelConfirmedAt",
    "panelCancelConfirmedAt",
    "date",
    null
   ],
   [
    "panelCancelConfirmedBy",
    "panelCancelConfirmedBy",
    "string",
    null
   ],
   [
    "credentialSetId",
    "credentialSetId",
    "string",
    null
   ],
   [
    "courierStoreShopId",
    "courierStoreShopId",
    "string",
    null
   ],
   [
    "lastSyncedAt",
    "lastSyncedAt",
    "date",
    null
   ],
   [
    "handedOverAt",
    "handedOverAt",
    "date",
    null
   ],
   [
    "pickedUpAt",
    "pickedUpAt",
    "date",
    null
   ],
   [
    "deliveredAt",
    "deliveredAt",
    "date",
    null
   ],
   [
    "productMapping",
    "productMapping",
    "json",
    null,
    []
   ],
   [
    "notes",
    "notes",
    "string",
    null
   ],
   [
    "flaggedAt",
    "flaggedAt",
    "date",
    null
   ],
   [
    "createdAt",
    "createdAt",
    "date",
    null,
    "__NOW__"
   ],
   [
    "updatedAt",
    "updatedAt",
    "date",
    null,
    "__NOW__"
   ]
  ],
  "rels": [
   {
    "n": "order",
    "t": "Order",
    "l": false,
    "fk": [
     [
      "orderId"
     ],
     [
      "id"
     ]
    ]
   }
  ],
  "uniques": [
   [
    "id"
   ],
   [
    "tenantId",
    "courier",
    "consignmentId"
   ]
  ]
 },
 "OrderStatus": {
  "table": "OrderStatus",
  "fields": [
   [
    "tenantId",
    "tenant_id",
    "string",
    null
   ],
   [
    "id",
    "id",
    "string",
    null,
    "__UUID__"
   ],
   [
    "name",
    "name",
    "string",
    null
   ],
   [
    "color",
    "color",
    "string",
    null,
    "#6B7280"
   ],
   [
    "nextStatuses",
    "nextStatuses",
    "json",
    null,
    []
   ],
   [
    "isInitial",
    "isInitial",
    "bool",
    null,
    false
   ],
   [
    "isFinal",
    "isFinal",
    "bool",
    null,
    false
   ],
   [
    "sortOrder",
    "sortOrder",
    "int",
    null,
    0
   ],
   [
    "createdAt",
    "createdAt",
    "date",
    null,
    "__NOW__"
   ]
  ],
  "rels": [
   {
    "n": "orders",
    "t": "Order",
    "l": true,
    "inv": [
     [
      "statusId"
     ],
     [
      "id"
     ]
    ]
   }
  ],
  "uniques": [
   [
    "id"
   ],
   [
    "tenantId",
    "name"
   ]
  ]
 },
 "Payment": {
  "table": "Payment",
  "fields": [
   [
    "tenantId",
    "tenant_id",
    "string",
    null
   ],
   [
    "id",
    "id",
    "string",
    null,
    "__UUID__"
   ],
   [
    "orderId",
    "orderId",
    "string",
    null
   ],
   [
    "gatewayCode",
    "gatewayCode",
    "string",
    null
   ],
   [
    "accountId",
    "accountId",
    "string",
    null
   ],
   [
    "amount",
    "amount",
    "decimal",
    null
   ],
   [
    "transactionId",
    "transactionId",
    "string",
    null
   ],
   [
    "providerPaymentId",
    "providerPaymentId",
    "string",
    null
   ],
   [
    "screenshot",
    "screenshot",
    "string",
    null
   ],
   [
    "account",
    "account",
    "string",
    null
   ],
   [
    "recordedBy",
    "recordedBy",
    "string",
    null
   ],
   [
    "submittedBy",
    "submittedBy",
    "string",
    null
   ],
   [
    "recordedAt",
    "recordedAt",
    "date",
    null,
    "__NOW__"
   ],
   [
    "status",
    "status",
    "enum",
    "PaymentStatus",
    "PENDING"
   ],
   [
    "verifiedBy",
    "verifiedBy",
    "string",
    null
   ],
   [
    "verifiedAt",
    "verifiedAt",
    "date",
    null
   ],
   [
    "verificationSource",
    "verificationSource",
    "string",
    null
   ],
   [
    "notes",
    "notes",
    "string",
    null
   ],
   [
    "feeAmount",
    "feeAmount",
    "decimal",
    null
   ],
   [
    "sourceOrderId",
    "sourceOrderId",
    "string",
    null
   ],
   [
    "appliedCreditAmount",
    "appliedCreditAmount",
    "decimal",
    null
   ],
   [
    "sourcePaymentId",
    "sourcePaymentId",
    "string",
    null
   ],
   [
    "journalEntryId",
    "journalEntryId",
    "string",
    null
   ],
   [
    "reversalJournalEntryId",
    "reversalJournalEntryId",
    "string",
    null
   ],
   [
    "createdAt",
    "createdAt",
    "date",
    null,
    "__NOW__"
   ]
  ],
  "rels": [
   {
    "n": "order",
    "t": "Order",
    "l": false,
    "fk": [
     [
      "orderId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "sourceOrder",
    "t": "Order",
    "l": false,
    "fk": [
     [
      "sourceOrderId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "sourceRefunds",
    "t": "Refund",
    "l": true,
    "inv": [
     [
      "sourcePaymentId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "sourcePayment",
    "t": "Payment",
    "l": false,
    "fk": [
     [
      "sourcePaymentId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "sourceTransfers",
    "t": "Payment",
    "l": true,
    "inv": [
     [
      "sourcePaymentId"
     ],
     [
      "id"
     ]
    ]
   }
  ],
  "uniques": [
   [
    "id"
   ],
   [
    "journalEntryId"
   ],
   [
    "reversalJournalEntryId"
   ],
   [
    "tenantId",
    "transactionId",
    "gatewayCode"
   ],
   [
    "tenantId",
    "providerPaymentId"
   ]
  ]
 },
 "Refund": {
  "table": "Refund",
  "fields": [
   [
    "tenantId",
    "tenant_id",
    "string",
    null
   ],
   [
    "id",
    "id",
    "string",
    null,
    "__UUID__"
   ],
   [
    "orderId",
    "orderId",
    "string",
    null
   ],
   [
    "amount",
    "amount",
    "decimal",
    null
   ],
   [
    "reason",
    "reason",
    "string",
    null
   ],
   [
    "status",
    "status",
    "string",
    null,
    "pending"
   ],
   [
    "processedBy",
    "processedBy",
    "string",
    null
   ],
   [
    "processedAt",
    "processedAt",
    "date",
    null
   ],
   [
    "notes",
    "notes",
    "string",
    null
   ],
   [
    "method",
    "method",
    "string",
    null
   ],
   [
    "exchangeOrderId",
    "exchangeOrderId",
    "string",
    null
   ],
   [
    "sourcePaymentId",
    "sourcePaymentId",
    "string",
    null
   ],
   [
    "createdAt",
    "createdAt",
    "date",
    null,
    "__NOW__"
   ],
   [
    "updatedAt",
    "updatedAt",
    "date",
    null,
    "__NOW__"
   ]
  ],
  "rels": [
   {
    "n": "order",
    "t": "Order",
    "l": false,
    "fk": [
     [
      "orderId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "exchangeOrder",
    "t": "Order",
    "l": false,
    "fk": [
     [
      "exchangeOrderId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "sourcePayment",
    "t": "Payment",
    "l": false,
    "fk": [
     [
      "sourcePaymentId"
     ],
     [
      "id"
     ]
    ]
   }
  ],
  "uniques": [
   [
    "id"
   ]
  ]
 },
 "CourierDispatchLog": {
  "table": "CourierDispatchLog",
  "fields": [
   [
    "tenantId",
    "tenant_id",
    "string",
    null
   ],
   [
    "id",
    "id",
    "string",
    null,
    "__UUID__"
   ],
   [
    "orderId",
    "orderId",
    "string",
    null
   ],
   [
    "courier",
    "courier",
    "string",
    null
   ],
   [
    "status",
    "status",
    "string",
    null
   ],
   [
    "message",
    "message",
    "string",
    null
   ],
   [
    "requestPayload",
    "requestPayload",
    "json",
    null
   ],
   [
    "responsePayload",
    "responsePayload",
    "json",
    null
   ],
   [
    "consignmentId",
    "consignmentId",
    "string",
    null
   ],
   [
    "trackingCode",
    "trackingCode",
    "string",
    null
   ],
   [
    "createdAt",
    "createdAt",
    "date",
    null,
    "__NOW__"
   ]
  ],
  "rels": [
   {
    "n": "order",
    "t": "Order",
    "l": false,
    "fk": [
     [
      "orderId"
     ],
     [
      "id"
     ]
    ]
   }
  ],
  "uniques": [
   [
    "id"
   ]
  ]
 },
 "Return": {
  "table": "Return",
  "fields": [
   [
    "tenantId",
    "tenant_id",
    "string",
    null
   ],
   [
    "id",
    "id",
    "string",
    null,
    "__UUID__"
   ],
   [
    "orderId",
    "orderId",
    "string",
    null
   ],
   [
    "displayId",
    "displayId",
    "string",
    null
   ],
   [
    "type",
    "type",
    "enum",
    "ReturnType"
   ],
   [
    "status",
    "status",
    "enum",
    "ReturnStatus",
    "REQUESTED"
   ],
   [
    "items",
    "items",
    "json",
    null,
    []
   ],
   [
    "reason",
    "reason",
    "string",
    null
   ],
   [
    "source",
    "source",
    "enum",
    "ReturnSource"
   ],
   [
    "courier",
    "courier",
    "string",
    null
   ],
   [
    "createdBy",
    "createdBy",
    "string",
    null
   ],
   [
    "courierReturnId",
    "courierReturnId",
    "string",
    null
   ],
   [
    "courierStatus",
    "courierStatus",
    "string",
    null
   ],
   [
    "stockReconciled",
    "stockReconciled",
    "bool",
    null,
    false
   ],
   [
    "stockReconciledAt",
    "stockReconciledAt",
    "date",
    null
   ],
   [
    "receivedAt",
    "receivedAt",
    "date",
    null
   ],
   [
    "receivedById",
    "receivedById",
    "string",
    null
   ],
   [
    "refundId",
    "refundId",
    "string",
    null
   ],
   [
    "exchangeOrderId",
    "exchangeOrderId",
    "string",
    null
   ],
   [
    "createdAt",
    "createdAt",
    "date",
    null,
    "__NOW__"
   ],
   [
    "updatedAt",
    "updatedAt",
    "date",
    null,
    "__NOW__"
   ]
  ],
  "rels": [
   {
    "n": "order",
    "t": "Order",
    "l": false,
    "fk": [
     [
      "orderId"
     ],
     [
      "id"
     ]
    ]
   }
  ],
  "uniques": [
   [
    "id"
   ],
   [
    "tenantId",
    "displayId"
   ]
  ]
 },
 "OrderItem": {
  "table": "OrderItem",
  "fields": [
   [
    "tenantId",
    "tenant_id",
    "string",
    null
   ],
   [
    "id",
    "id",
    "string",
    null,
    "__UUID__"
   ],
   [
    "orderId",
    "orderId",
    "string",
    null
   ],
   [
    "productId",
    "productId",
    "string",
    null
   ],
   [
    "variantId",
    "variantId",
    "string",
    null
   ],
   [
    "comboId",
    "comboId",
    "string",
    null
   ],
   [
    "comboSelection",
    "comboSelection",
    "json",
    null
   ],
   [
    "customization",
    "customization",
    "json",
    null
   ],
   [
    "addonAmount",
    "addonAmount",
    "decimal",
    null
   ],
   [
    "addonCostAmount",
    "addonCostAmount",
    "decimal",
    null
   ],
   [
    "quantity",
    "quantity",
    "int",
    null,
    1
   ],
   [
    "price",
    "price",
    "decimal",
    null
   ],
   [
    "costSnapshot",
    "costSnapshot",
    "decimal",
    null
   ],
   [
    "costType",
    "costType",
    "string",
    null
   ],
   [
    "isManual",
    "isManual",
    "bool",
    null,
    false
   ],
   [
    "manualName",
    "manualName",
    "string",
    null
   ],
   [
    "skuSnapshot",
    "skuSnapshot",
    "string",
    null
   ],
   [
    "managedStockReserved",
    "managedStockReserved",
    "bool",
    null,
    false
   ],
   [
    "managedStockDeducted",
    "managedStockDeducted",
    "bool",
    null,
    false
   ],
   [
    "sourceWarehouseId",
    "sourceWarehouseId",
    "string",
    null
   ],
   [
    "sourceOrderItemId",
    "sourceOrderItemId",
    "string",
    null
   ],
   [
    "createdAt",
    "createdAt",
    "date",
    null,
    "__NOW__"
   ]
  ],
  "rels": [
   {
    "n": "order",
    "t": "Order",
    "l": false,
    "fk": [
     [
      "orderId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "product",
    "t": "Product",
    "l": false,
    "fk": [
     [
      "productId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "variant",
    "t": "ProductVariant",
    "l": false,
    "fk": [
     [
      "variantId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "combo",
    "t": "Combo",
    "l": false,
    "fk": [
     [
      "comboId"
     ],
     [
      "id"
     ]
    ]
   }
  ],
  "uniques": [
   [
    "id"
   ]
  ]
 },
 "Product": {
  "table": "Product",
  "fields": [
   [
    "tenantId",
    "tenant_id",
    "string",
    null
   ],
   [
    "id",
    "id",
    "string",
    null,
    "__UUID__"
   ],
   [
    "name",
    "name",
    "string",
    null
   ],
   [
    "slug",
    "slug",
    "string",
    null
   ],
   [
    "type",
    "type",
    "string",
    null,
    "simple"
   ],
   [
    "description",
    "description",
    "string",
    null
   ],
   [
    "shortDesc",
    "shortDesc",
    "string",
    null
   ],
   [
    "basePrice",
    "basePrice",
    "decimal",
    null
   ],
   [
    "salePrice",
    "salePrice",
    "decimal",
    null
   ],
   [
    "effectivePrice",
    "effectivePrice",
    "decimal",
    null,
    0
   ],
   [
    "sku",
    "sku",
    "string",
    null
   ],
   [
    "managedStockQuantity",
    "stock",
    "int",
    null,
    0
   ],
   [
    "lowStockQty",
    "lowStockQty",
    "int",
    null
   ],
   [
    "weightGram",
    "weightGram",
    "int",
    null
   ],
   [
    "customizations",
    "customizations",
    "json",
    null
   ],
   [
    "availabilityMode",
    "availabilityMode",
    "enum",
    "AvailabilityMode",
    "MANAGED_STOCK"
   ],
   [
    "standardCost",
    "standardCost",
    "decimal",
    null
   ],
   [
    "categoryId",
    "categoryId",
    "string",
    null
   ],
   [
    "tags",
    "tags",
    "json",
    null,
    []
   ],
   [
    "images",
    "images",
    "json",
    null,
    []
   ],
   [
    "seoMeta",
    "seoMeta",
    "json",
    null,
    {}
   ],
   [
    "isFeatured",
    "isFeatured",
    "bool",
    null,
    false
   ],
   [
    "isActive",
    "isActive",
    "bool",
    null,
    true
   ],
   [
    "status",
    "status",
    "string",
    null,
    "active"
   ],
   [
    "manageStock",
    "manageStock",
    "bool",
    null,
    false
   ],
   [
    "syncManagedStock",
    "syncManagedStock",
    "bool",
    null,
    false
   ],
   [
    "createdAt",
    "createdAt",
    "date",
    null,
    "__NOW__"
   ],
   [
    "updatedAt",
    "updatedAt",
    "date",
    null,
    "__NOW__"
   ],
   [
    "brandId",
    "brandId",
    "string",
    null
   ],
   [
    "reservedStock",
    "reservedStock",
    "int",
    null,
    0
   ],
   [
    "warehouseId",
    "warehouseId",
    "string",
    null
   ],
   [
    "defaultBinLocationId",
    "defaultBinLocationId",
    "string",
    null
   ],
   [
    "sizeChartId",
    "sizeChartId",
    "string",
    null
   ],
   [
    "videoUrl",
    "videoUrl",
    "string",
    null
   ],
   [
    "detailRows",
    "detailRows",
    "json",
    null
   ],
   [
    "descriptionSections",
    "descriptionSections",
    "json",
    null
   ]
  ],
  "rels": [
   {
    "n": "category",
    "t": "Category",
    "l": false,
    "fk": [
     [
      "categoryId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "variants",
    "t": "ProductVariant",
    "l": true,
    "inv": [
     [
      "productId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "orderItems",
    "t": "OrderItem",
    "l": true,
    "inv": [
     [
      "productId"
     ],
     [
      "id"
     ]
    ]
   }
  ],
  "uniques": [
   [
    "id"
   ],
   [
    "tenantId",
    "slug"
   ]
  ]
 },
 "Combo": {
  "table": "Combo",
  "fields": [
   [
    "tenantId",
    "tenant_id",
    "string",
    null
   ],
   [
    "id",
    "id",
    "string",
    null,
    "__UUID__"
   ],
   [
    "name",
    "name",
    "string",
    null
   ],
   [
    "slug",
    "slug",
    "string",
    null
   ],
   [
    "description",
    "description",
    "string",
    null
   ],
   [
    "shortDesc",
    "shortDesc",
    "string",
    null
   ],
   [
    "basePrice",
    "basePrice",
    "decimal",
    null
   ],
   [
    "salePrice",
    "salePrice",
    "decimal",
    null
   ],
   [
    "image",
    "image",
    "string",
    null
   ],
   [
    "images",
    "images",
    "json",
    null,
    []
   ],
   [
    "categoryId",
    "categoryId",
    "string",
    null
   ],
   [
    "tags",
    "tags",
    "json",
    null,
    []
   ],
   [
    "seoMeta",
    "seoMeta",
    "json",
    null,
    {}
   ],
   [
    "isFeatured",
    "isFeatured",
    "bool",
    null,
    false
   ],
   [
    "isActive",
    "isActive",
    "bool",
    null,
    true
   ],
   [
    "manageStock",
    "manageStock",
    "bool",
    null,
    false
   ],
   [
    "stock",
    "stock",
    "int",
    null,
    0
   ],
   [
    "startDate",
    "startDate",
    "date",
    null
   ],
   [
    "endDate",
    "endDate",
    "date",
    null
   ],
   [
    "createdAt",
    "createdAt",
    "date",
    null,
    "__NOW__"
   ],
   [
    "updatedAt",
    "updatedAt",
    "date",
    null,
    "__NOW__"
   ],
   [
    "reservedStock",
    "reservedStock",
    "int",
    null,
    0
   ],
   [
    "warehouseId",
    "warehouseId",
    "string",
    null
   ]
  ],
  "rels": [
   {
    "n": "category",
    "t": "Category",
    "l": false,
    "fk": [
     [
      "categoryId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "orderItems",
    "t": "OrderItem",
    "l": true,
    "inv": [
     [
      "comboId"
     ],
     [
      "id"
     ]
    ]
   }
  ],
  "uniques": [
   [
    "id"
   ],
   [
    "tenantId",
    "slug"
   ]
  ]
 },
 "ProductVariant": {
  "table": "ProductVariant",
  "fields": [
   [
    "tenantId",
    "tenant_id",
    "string",
    null
   ],
   [
    "id",
    "id",
    "string",
    null,
    "__UUID__"
   ],
   [
    "productId",
    "productId",
    "string",
    null
   ],
   [
    "sku",
    "sku",
    "string",
    null
   ],
   [
    "sortOrder",
    "sortOrder",
    "int",
    null,
    0
   ],
   [
    "price",
    "price",
    "decimal",
    null
   ],
   [
    "salePrice",
    "salePrice",
    "decimal",
    null
   ],
   [
    "managedStockQuantity",
    "stock",
    "int",
    null,
    0
   ],
   [
    "standardCost",
    "standardCost",
    "decimal",
    null
   ],
   [
    "image",
    "image",
    "string",
    null
   ],
   [
    "images",
    "images",
    "json",
    null
   ],
   [
    "isActive",
    "isActive",
    "bool",
    null,
    true
   ],
   [
    "createdAt",
    "createdAt",
    "date",
    null,
    "__NOW__"
   ],
   [
    "updatedAt",
    "updatedAt",
    "date",
    null,
    "__NOW__"
   ],
   [
    "reservedStock",
    "reservedStock",
    "int",
    null,
    0
   ],
   [
    "warehouseId",
    "warehouseId",
    "string",
    null
   ],
   [
    "binLocationId",
    "binLocationId",
    "string",
    null
   ]
  ],
  "rels": [
   {
    "n": "product",
    "t": "Product",
    "l": false,
    "fk": [
     [
      "productId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "orderItems",
    "t": "OrderItem",
    "l": true,
    "inv": [
     [
      "variantId"
     ],
     [
      "id"
     ]
    ]
   }
  ],
  "uniques": [
   [
    "id"
   ],
   [
    "tenantId",
    "sku"
   ]
  ]
 },
 "CustomerProfile": {
  "table": "CustomerProfile",
  "fields": [
   [
    "tenantId",
    "tenant_id",
    "string",
    null
   ],
   [
    "id",
    "id",
    "string",
    null,
    "__UUID__"
   ],
   [
    "betterAuthUserId",
    "betterAuthUserId",
    "string",
    null
   ],
   [
    "externalId",
    "externalId",
    "string",
    null
   ],
   [
    "phone",
    "phone",
    "string",
    null
   ],
   [
    "email",
    "email",
    "string",
    null
   ],
   [
    "name",
    "name",
    "string",
    null
   ],
   [
    "dateOfBirth",
    "dateOfBirth",
    "date",
    null
   ],
   [
    "company",
    "company",
    "string",
    null
   ],
   [
    "createdAt",
    "createdAt",
    "date",
    null,
    "__NOW__"
   ],
   [
    "updatedAt",
    "updatedAt",
    "date",
    null,
    "__NOW__"
   ],
   [
    "lastOrderIp",
    "lastOrderIp",
    "string",
    null
   ],
   [
    "lastOrderAt",
    "lastOrderAt",
    "date",
    null
   ]
  ],
  "rels": [
   {
    "n": "orders",
    "t": "Order",
    "l": true,
    "inv": [
     [
      "customerId"
     ],
     [
      "id"
     ]
    ]
   }
  ],
  "uniques": [
   [
    "id"
   ],
   [
    "tenantId",
    "externalId"
   ],
   [
    "tenantId",
    "phone"
   ],
   [
    "tenantId",
    "betterAuthUserId"
   ]
  ]
 },
 "Category": {
  "table": "Category",
  "fields": [
   [
    "tenantId",
    "tenant_id",
    "string",
    null
   ],
   [
    "id",
    "id",
    "string",
    null,
    "__UUID__"
   ],
   [
    "name",
    "name",
    "string",
    null
   ],
   [
    "slug",
    "slug",
    "string",
    null
   ],
   [
    "parentId",
    "parentId",
    "string",
    null
   ],
   [
    "image",
    "image",
    "string",
    null
   ],
   [
    "sortOrder",
    "sortOrder",
    "int",
    null,
    0
   ],
   [
    "showInMenu",
    "showInMenu",
    "bool",
    null,
    true
   ],
   [
    "menuSortOrder",
    "menuSortOrder",
    "int",
    null,
    0
   ],
   [
    "isActive",
    "isActive",
    "bool",
    null,
    true
   ],
   [
    "createdAt",
    "createdAt",
    "date",
    null,
    "__NOW__"
   ],
   [
    "updatedAt",
    "updatedAt",
    "date",
    null,
    "__NOW__"
   ],
   [
    "sizeChartId",
    "sizeChartId",
    "string",
    null
   ]
  ],
  "rels": [
   {
    "n": "parent",
    "t": "Category",
    "l": false,
    "fk": [
     [
      "parentId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "children",
    "t": "Category",
    "l": true,
    "inv": [
     [
      "parentId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "products",
    "t": "Product",
    "l": true,
    "inv": [
     [
      "categoryId"
     ],
     [
      "id"
     ]
    ]
   },
   {
    "n": "combos",
    "t": "Combo",
    "l": true,
    "inv": [
     [
      "categoryId"
     ],
     [
      "id"
     ]
    ]
   }
  ],
  "uniques": [
   [
    "id"
   ],
   [
    "tenantId",
    "slug"
   ]
  ]
 }
};

const DELEGATES: Record<string, string> = {
 "order": "Order",
 "dispatch": "Dispatch",
 "orderStatus": "OrderStatus",
 "payment": "Payment",
 "refund": "Refund",
 "courierDispatchLog": "CourierDispatchLog",
 "return": "Return",
 "orderItem": "OrderItem",
 "product": "Product",
 "combo": "Combo",
 "productVariant": "ProductVariant",
 "customerProfile": "CustomerProfile",
 "category": "Category"
};

const FALLBACK_TENANT_ID = '00000000-0000-4000-8000-000000000000';
const READ_OPTIONS = { accessMode: 'read-only', operationClass: 'read' } as const;
const WRITE_OPTIONS = { accessMode: 'read-write', operationClass: 'write' } as const;

function resolveTenantId(): string {
  const configured = process.env.DEFAULT_TENANT_ID;
  const tenantId =
    getTenantContext()?.tenantId ||
    (process.env.NODE_ENV === 'production' &&
    configured === FALLBACK_TENANT_ID
      ? undefined
      : configured) ||
    (process.env.NODE_ENV === 'test' ? FALLBACK_TENANT_ID : undefined);
  if (!tenantId) {
    throw new Error(
      'Tenant context is required (no tenant in context and no ' +
        'DEFAULT_TENANT_ID configured); refusing pinned SQL leg',
    );
  }
  return tenantId;
}

function codedError(
  code: string,
  message: string,
  cause?: unknown,
  meta?: Row,
): Error {
  const err = new Error(message) as Error & {
    code: string;
    cause?: unknown;
    meta?: Row;
  };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  if (meta !== undefined) err.meta = meta;
  return err;
}

function rethrowPg(err: unknown): never {
  const e = err as { code?: string; constraint?: string; detail?: string };
  if (e?.code === '23505') {
    const target = e.constraint ?? e.detail ?? '';
    throw codedError('P2002', 'Unique constraint failed', err, { target });
  }
  if (e?.code === '23503')
    throw codedError('P2003', 'Foreign key constraint failed', err);
  throw err;
}

function spec(model: string): ModelSpec {
  const m = MODELS[model];
  if (!m) throw new Error(`Unknown pinned model ${model}`);
  return m;
}
function field(model: string, name: string): FieldSpec {
  const f = spec(model).fields.find((x) => x[0] === name);
  if (!f) throw new Error(`Unknown field ${model}.${name}`);
  return f;
}
function hasField(model: string, name: string): boolean {
  return spec(model).fields.some((f) => f[0] === name);
}
function rel(model: string, name: string): RelSpec | undefined {
  return spec(model).rels.find((r) => r.n === name);
}
function hasTenant(model: string): boolean {
  return hasField(model, 'tenantId');
}
const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;

function selectExpr(model: string, alias: string, f: FieldSpec): string {
  const col = `${alias}.${q(f[1])}`;
  if (f[2] === 'decimal' || f[2] === 'bigint' || f[2] === 'enum' || f[2] === 'dateOnly')
    return `${col}::text AS ${q(f[0])}`;
  if (f[2] === 'date') return `(${col} AT TIME ZONE 'UTC') AS ${q(f[0])}`;
  if (f[2] === 'enumList') return `${col}::text[] AS ${q(f[0])}`;
  return `${col} AS ${q(f[0])}`;
}
function selectList(model: string, alias: string, only?: string[]): string {
  return spec(model)
    .fields.filter((f) => !only || only.includes(f[0]))
    .map((f) => selectExpr(model, alias, f))
    .join(', ');
}
function mapValue(f: FieldSpec, v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (f[2] === 'decimal') return new Prisma.Decimal(String(v));
  if (f[2] === 'bigint') return BigInt(String(v));
  if (f[2] === 'date') return v instanceof Date ? v : new Date(v as string);
  if (f[2] === 'dateOnly')
    return v instanceof Date
      ? v
      : new Date(`${String(v).slice(0, 10)}T00:00:00.000Z`);
  return v;
}
function mapRow(model: string, row: Row, only?: string[]): Row {
  const out: Row = {};
  for (const f of spec(model).fields) {
    if (only && !only.includes(f[0])) continue;
    out[f[0]] = mapValue(f, row[f[0]]);
  }
  return out;
}

/** Bind one value by field kind; returns the placeholder SQL. */
function bind(params: unknown[], f: FieldSpec, value: unknown): string {
  const kind = f[2];
  const enumType = f[3];
  if (value === null || value === undefined) {
    params.push(null);
    const p = `$${params.length}`;
    if (kind === 'decimal') return `${p}::numeric`;
    if (kind === 'date') return `(${p}::timestamptz AT TIME ZONE 'UTC')`;
    if (kind === 'dateOnly') return `${p}::date`;
    if (kind === 'enum') return `${p}::${q(String(enumType))}`;
    if (kind === 'json') return `${p}::jsonb`;
    if (kind === 'bigint') return `${p}::bigint`;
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
    return `$${params.length}::${q(String(enumType))}`;
  }
  if (kind === 'json') {
    params.push(JSON.stringify(value));
    return `$${params.length}::jsonb`;
  }
  if (kind === 'bigint') {
    params.push(String(value));
    return `$${params.length}::bigint`;
  }
  if (kind === 'enumList') {
    params.push((value as unknown[]).map(String));
    return `$${params.length}::${q(String(enumType))}[]`;
  }
  if (kind.endsWith('List')) {
    params.push(value);
    return `$${params.length}`;
  }
  params.push(value);
  return `$${params.length}`;
}

type Tx = Pick<TenantTx, 'query'>;

class Ops {
  constructor(
    private readonly tx: Tx,
    private readonly tenantId: string,
  ) {}

  private async run(sql: string, params: unknown[]): Promise<Row[]> {
    try {
      return await this.tx.query(sql, params);
    } catch (err) {
      return rethrowPg(err);
    }
  }

  private tenantCond(model: string, alias: string, params: unknown[]): string | null {
    if (!hasTenant(model)) return null;
    params.push(this.tenantId);
    return `${alias}.tenant_id = $${params.length}::uuid`;
  }

  /** Prisma where object -> SQL conditions (AND-joined). */
  private whereSql(
    model: string,
    alias: string,
    where: Row | undefined,
    params: unknown[],
  ): string[] {
    const parts: string[] = [];
    if (!where) return parts;
    for (const [key, value] of Object.entries(where)) {
      if (value === undefined) continue;
      if (key === 'AND' || key === 'OR') {
        const list = (Array.isArray(value) ? value : [value]) as Row[];
        const inner = list.map((w) => {
          const sub = this.whereSql(model, alias, w, params);
          return sub.length ? `(${sub.join(' AND ')})` : 'TRUE';
        });
        if (inner.length) parts.push(`(${inner.join(` ${key} `)})`);
        continue;
      }
      if (key === 'NOT') {
        const list = (Array.isArray(value) ? value : [value]) as Row[];
        for (const w of list) {
          const sub = this.whereSql(model, alias, w, params);
          if (sub.length) parts.push(`NOT (${sub.join(' AND ')})`);
        }
        continue;
      }
      const r = rel(model, key);
      if (r) {
        parts.push(this.relWhereSql(model, alias, r, value, params));
        continue;
      }
      if (!hasField(model, key)) {
        // Composite-unique where: { tenantId_courier: { tenantId, courier } }
        const unique = spec(model).uniques.find(
          (u) => u.join('_') === key,
        );
        if (unique && value && typeof value === 'object') {
          parts.push(
            ...this.whereSql(model, alias, value as Row, params),
          );
          continue;
        }
        throw new Error(`Unknown where field ${model}.${key}`);
      }
      const f = field(model, key);
      const col = `${alias}.${q(f[1])}`;
      parts.push(...this.scalarCond(model, f, col, value, params));
    }
    return parts;
  }

  private scalarCond(
    model: string,
    f: FieldSpec,
    col: string,
    value: unknown,
    params: unknown[],
  ): string[] {
    if (value === null) return [`${col} IS NULL`];
    if (
      typeof value !== 'object' ||
      value instanceof Date ||
      value instanceof Prisma.Decimal ||
      typeof value === 'bigint' ||
      Array.isArray(value)
    ) {
      return [`${col} = ${bind(params, f, value)}`];
    }
    const ops = value as Row;
    const parts: string[] = [];
    const insensitive = ops.mode === 'insensitive';
    for (const [op, v] of Object.entries(ops)) {
      if (v === undefined || op === 'mode') continue;
      switch (op) {
        case 'equals':
          parts.push(
            v === null
              ? `${col} IS NULL`
              : insensitive
                ? `lower(${col}::text) = lower(${bind(params, f, v)})`
                : `${col} = ${bind(params, f, v)}`,
          );
          break;
        case 'not':
          if (v === null) parts.push(`${col} IS NOT NULL`);
          else if (typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v))
            parts.push(
              `NOT (${this.scalarCond(model, f, col, v, params).join(' AND ')})`,
            );
          else parts.push(`${col} <> ${bind(params, f, v)}`);
          break;
        case 'in':
        case 'notIn': {
          const values = (v as unknown[]).filter((x) => x !== undefined);
          if (values.length === 0) {
            parts.push(op === 'in' ? 'FALSE' : 'TRUE');
            break;
          }
          const placeholders = values
            .map((x) => bind(params, f, x))
            .join(', ');
          parts.push(
            `${col} ${op === 'in' ? 'IN' : 'NOT IN'} (${placeholders})`,
          );
          break;
        }
        case 'lt':
        case 'lte':
        case 'gt':
        case 'gte': {
          const sqlOp = { lt: '<', lte: '<=', gt: '>', gte: '>=' }[op];
          parts.push(`${col} ${sqlOp} ${bind(params, f, v)}`);
          break;
        }
        case 'contains':
        case 'startsWith':
        case 'endsWith': {
          const raw = String(v).replace(/[%_\\]/g, (c) => `\\${c}`);
          const pattern =
            op === 'contains'
              ? `%${raw}%`
              : op === 'startsWith'
                ? `${raw}%`
                : `%${raw}`;
          params.push(pattern);
          parts.push(
            `${col}::text ${insensitive ? 'ILIKE' : 'LIKE'} $${params.length} ESCAPE '\\'`,
          );
          break;
        }
        case 'has':
          params.push([v]);
          parts.push(`${col} @> $${params.length}`);
          break;
        case 'hasEvery':
        case 'hasSome':
          params.push(v);
          parts.push(
            `${col} ${op === 'hasEvery' ? '@>' : '&&'} $${params.length}`,
          );
          break;
        case 'isEmpty':
          parts.push(v ? `cardinality(${col}) = 0` : `cardinality(${col}) > 0`);
          break;
        default:
          throw new Error(`Unsupported where operator ${model}.${f[0]}.${op}`);
      }
    }
    return parts;
  }

  private relWhereSql(
    model: string,
    alias: string,
    r: RelSpec,
    value: unknown,
    params: unknown[],
  ): string {
    if (value === null) {
      if (!r.fk) throw new Error(`Unsupported null relation filter ${model}.${r.n}`);
      return r.fk[0]
        .map((fk) => `${alias}.${q(field(model, fk)[1])} IS NULL`)
        .join(' AND ');
    }
    const v = value as Row;
    // { is: {...} } / { isNot: {...} } / { some|every|none: {...} } / plain where
    let mode = r.l ? 'some' : 'is';
    let inner: Row = v;
    for (const m of ['is', 'isNot', 'some', 'every', 'none'] as const) {
      if (m in v) {
        mode = m;
        inner = (v[m] ?? {}) as Row;
        break;
      }
    }
    const target = r.t;
    const subAlias = `r_${r.n}`;
    const conds: string[] = [];
    const tc = this.tenantCond(target, subAlias, params);
    if (tc) conds.push(tc);
    if (r.fk) {
      r.fk[0].forEach((fk, i) => {
        conds.push(
          `${subAlias}.${q(field(target, r.fk![1][i])[1])} = ${alias}.${q(field(model, fk)[1])}`,
        );
      });
    } else if (r.inv) {
      r.inv[0].forEach((fk, i) => {
        conds.push(
          `${subAlias}.${q(field(target, fk)[1])} = ${alias}.${q(field(model, r.inv![1][i])[1])}`,
        );
      });
    }
    conds.push(...this.whereSql(target, subAlias, inner, params));
    const exists =
      `EXISTS (SELECT 1 FROM ${q(spec(target).table)} ${subAlias} ` +
      `WHERE ${conds.join(' AND ')})`;
    if (mode === 'isNot' || mode === 'none') return `NOT ${exists}`;
    if (mode === 'every') {
      // every = no related row violating the filter
      const negConds = conds.slice(0, conds.length);
      void negConds;
      throw new Error(`Unsupported every relation filter ${model}.${r.n}`);
    }
    return exists;
  }

  private orderSql(model: string, alias: string, orderBy: unknown): string {
    if (!orderBy) return '';
    const list = (Array.isArray(orderBy) ? orderBy : [orderBy]) as Row[];
    const parts: string[] = [];
    for (const item of list) {
      for (const [key, dir] of Object.entries(item)) {
        if (dir === undefined) continue;
        const direction =
          typeof dir === 'string'
            ? dir
            : ((dir as Row).sort as string) ?? 'asc';
        const nulls =
          typeof dir === 'object' && (dir as Row).nulls
            ? ` NULLS ${String((dir as Row).nulls).toUpperCase()}`
            : '';
        if (key.startsWith('_')) continue;
        parts.push(
          `${alias}.${q(field(model, key)[1])} ${direction.toUpperCase()}${nulls}`,
        );
      }
    }
    return parts.length ? ` ORDER BY ${parts.join(', ')}` : '';
  }

  /** Fields needed from a row to satisfy select/include + FK joins. */
  private neededFields(model: string, args: Row): string[] | undefined {
    const select = args.select as Row | undefined;
    if (!select) return undefined;
    const only: string[] = [];
    for (const [key, v] of Object.entries(select)) {
      if (v === false || v === undefined) continue;
      if (key === '_count') continue;
      const r = rel(model, key);
      if (r) {
        if (r.fk) only.push(...r.fk[0]);
        else if (r.inv) only.push(...r.inv[1]);
      } else only.push(key);
    }
    return [...new Set(only)];
  }

  private async attachRelations(
    model: string,
    rows: Row[],
    args: Row,
  ): Promise<Row[]> {
    const include = (args.include ?? {}) as Row;
    const select = (args.select ?? {}) as Row;
    const relKeys: Array<[string, Row | true]> = [];
    for (const [k, v] of Object.entries(include))
      if (v && k !== '_count') relKeys.push([k, v as Row | true]);
    for (const [k, v] of Object.entries(select)) {
      if (v && rel(model, k)) relKeys.push([k, v as Row | true]);
    }
    for (const [key, rawSub] of relKeys) {
      const r = rel(model, key);
      if (!r) throw new Error(`Unknown relation ${model}.${key}`);
      const sub: Row = rawSub === true ? {} : (rawSub as Row);
      const subArgs: Row = {
        select: sub.select,
        include: sub.include,
        where: sub.where,
        orderBy: sub.orderBy,
        take: sub.take,
        skip: sub.skip,
      };
      if (r.fk) {
        // to-one (or to-many owning FK is not a Prisma shape)
        const fkFields = r.fk[0];
        const refFields = r.fk[1];
        const keys = [
          ...new Set(
            rows
              .map((row) => fkFields.map((f) => row[f]).join('\u0001'))
              .filter((k) => !k.split('\u0001').every((x) => x === 'null' || x === 'undefined')),
          ),
        ];
        const byKey = new Map<string, Row>();
        if (keys.length) {
          const where: Row = { ...(subArgs.where ?? {}) };
          if (refFields.length === 1) {
            where[refFields[0]] = {
              in: [
                ...new Set(
                  rows.map((row) => row[fkFields[0]]).filter((x) => x != null),
                ),
              ],
            };
          }
          const childArgs: Row = { ...subArgs, where };
          if (childArgs.select) {
            childArgs.select = { ...childArgs.select };
            for (const rf of refFields) childArgs.select[rf] = true;
          }
          const fetched = await this.selectRows(r.t, childArgs);
          for (const fr of fetched)
            byKey.set(refFields.map((f) => fr[f]).join('\u0001'), fr);
          if (subArgs.select)
            for (const fr of fetched)
              for (const rf of refFields)
                if (!(subArgs.select as Row)[rf]) delete fr[rf];
        }
        for (const row of rows) {
          const k = fkFields.map((f) => row[f]).join('\u0001');
          row[key] =
            fkFields.every((f) => row[f] != null) ? (byKey.get(k) ?? null) : null;
        }
      } else if (r.inv) {
        const fkFields = r.inv[0];
        const refFields = r.inv[1];
        const where: Row = { ...(subArgs.where ?? {}) };
        if (fkFields.length === 1) {
          where[fkFields[0]] = {
            in: [
              ...new Set(
                rows.map((row) => row[refFields[0]]).filter((x) => x != null),
              ),
            ],
          };
        }
        // FK fields must be fetched to group children.
        const childArgs: Row = { ...subArgs, where };
        if (childArgs.select) {
          childArgs.select = { ...childArgs.select };
          for (const fk of fkFields) childArgs.select[fk] = true;
        }
        const fetched = rows.length
          ? await this.selectRows(r.t, childArgs)
          : [];
        const grouped = new Map<string, Row[]>();
        for (const fr of fetched) {
          const k = fkFields.map((f) => fr[f]).join('\u0001');
          if (!grouped.has(k)) grouped.set(k, []);
          grouped.get(k)!.push(fr);
        }
        for (const row of rows) {
          const k = refFields.map((f) => row[f]).join('\u0001');
          const children = grouped.get(k) ?? [];
          row[key] = r.l ? children : (children[0] ?? null);
        }
        // Strip helper FK fields the caller did not select.
        if (subArgs.select) {
          for (const fr of fetched)
            for (const fk of fkFields)
              if (!(subArgs.select as Row)[fk]) delete fr[fk];
        }
      }
    }
    // _count select
    const countSelect = ((select._count as Row | undefined)?.select ??
      (include._count as Row | undefined)?.select) as Row | undefined;
    if (countSelect) {
      for (const row of rows) row._count = {};
      for (const key of Object.keys(countSelect)) {
        const r = rel(model, key);
        if (!r?.inv) throw new Error(`Unsupported _count ${model}.${key}`);
        const fk = r.inv[0][0];
        const ref = r.inv[1][0];
        const params: unknown[] = [];
        const tc = this.tenantCond(r.t, 'c', params);
        const ids = [...new Set(rows.map((row) => row[ref]).filter((x) => x != null))];
        const counts = new Map<string, number>();
        if (ids.length) {
          const placeholders = ids
            .map((id) => bind(params, field(r.t, fk), id))
            .join(', ');
          const sql =
            `SELECT c.${q(field(r.t, fk)[1])} AS k, count(*)::int AS n ` +
            `FROM ${q(spec(r.t).table)} c WHERE ` +
            `${tc ? `${tc} AND ` : ''}c.${q(field(r.t, fk)[1])} IN (${placeholders}) ` +
            `GROUP BY c.${q(field(r.t, fk)[1])}`;
          for (const cr of await this.run(sql, params))
            counts.set(String(cr.k), Number(cr.n));
        }
        for (const row of rows)
          row._count[key] = counts.get(String(row[ref])) ?? 0;
      }
    }
    // Drop helper FK fields fetched only for relation joins when a
    // select was given and did not ask for them.
    if (args.select) {
      const wanted = new Set(
        Object.entries(args.select as Row)
          .filter(([, v]) => v)
          .map(([k]) => k),
      );
      for (const row of rows)
        for (const k of Object.keys(row))
          if (!wanted.has(k)) delete row[k];
    }
    return rows;
  }

  private async selectRows(model: string, args: Row = {}): Promise<Row[]> {
    const params: unknown[] = [];
    const where: string[] = [];
    const tc = this.tenantCond(model, 'a', params);
    if (tc) where.push(tc);
    where.push(...this.whereSql(model, 'a', args.where, params));
    if (args.cursor && typeof args.cursor === 'object') {
      // Cursor pagination on the ordered key (id in pinned legs):
      // rows strictly after the cursor in orderBy direction.
      const cursor = args.cursor as Row;
      const order = args.orderBy
        ? ((Array.isArray(args.orderBy) ? args.orderBy[0] : args.orderBy) as Row)
        : { id: 'asc' };
      for (const [key, value] of Object.entries(cursor)) {
        const dir = String(order[key] ?? 'asc').toLowerCase();
        const f = field(model, key);
        where.push(
          `a.${q(f[1])} ${dir === 'desc' ? '<=' : '>='} ${bind(params, f, value)}`,
        );
      }
    }
    const only = this.neededFields(model, args);
    let sql =
      `SELECT ${selectList(model, 'a', only)} FROM ${q(spec(model).table)} a` +
      (where.length ? ` WHERE ${where.join(' AND ')}` : '');
    sql += this.orderSql(model, 'a', args.orderBy);
    if (args.take !== undefined) {
      params.push(Math.abs(Number(args.take)));
      sql += ` LIMIT $${params.length}`;
    }
    if (args.skip !== undefined) {
      params.push(Number(args.skip));
      sql += ` OFFSET $${params.length}`;
    }
    const rows = (await this.run(sql, params)).map((r) =>
      mapRow(model, r, only),
    );
    return this.attachRelations(model, rows, args);
  }

  private prepareCreate(model: string, data: Row): Row {
    const out: Row = {};
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      if (rel(model, key)) continue; // nested write, handled by caller
      field(model, key);
      out[key] = value;
    }
    for (const f of spec(model).fields) {
      if (out[f[0]] !== undefined) continue;
      if (f[0] === 'tenantId') out[f[0]] = this.tenantId;
      else if (f[4] === '__NOW__') out[f[0]] = new Date();
      else if (f[4] === '__UUID__') out[f[0]] = randomUUID();
      else if (f[4] !== undefined)
        out[f[0]] = Array.isArray(f[4]) ? [...f[4]] : f[4];
      else if (f[0] === 'id') out[f[0]] = randomUUID();
    }
    return out;
  }

  private insertSql(
    model: string,
    rows: Row[],
    params: unknown[],
    opts: {
      conflict?: { fields: string[]; update: Row };
      skipDuplicates?: boolean;
    } = {},
  ): string {
    const prepared = rows.map((r) => this.prepareCreate(model, r));
    const cols = spec(model).fields.filter((f) =>
      prepared.some((r) => r[f[0]] !== undefined),
    );
    const tuples = prepared.map(
      (r) =>
        `(${cols
          .map((f) =>
            r[f[0]] === undefined ? 'NULL' : bind(params, f, r[f[0]]),
          )
          .join(', ')})`,
    );
    let sql =
      `INSERT INTO ${q(spec(model).table)} (${cols.map((f) => q(f[1])).join(', ')}) ` +
      `VALUES ${tuples.join(', ')}`;
    if (opts.skipDuplicates) sql += ' ON CONFLICT DO NOTHING';
    if (opts.conflict) {
      const target = opts.conflict.fields
        .map((name) => q(field(model, name)[1]))
        .join(', ');
      const sets = this.updateSets(model, opts.conflict.update, params);
      sql += sets.length
        ? ` ON CONFLICT (${target}) DO UPDATE SET ${sets.join(', ')}`
        : ` ON CONFLICT (${target}) DO NOTHING`;
    }
    sql += ` RETURNING ${selectList(model, q(spec(model).table))}`;
    return sql;
  }

  private updateSets(model: string, data: Row, params: unknown[]): string[] {
    const sets: string[] = [];
    const update: Row = { ...data };
    if (hasField(model, 'updatedAt') && update.updatedAt === undefined)
      update.updatedAt = new Date();
    for (const [key, value] of Object.entries(update)) {
      if (value === undefined || rel(model, key)) continue;
      const f = field(model, key);
      const col = q(f[1]);
      if (
        value &&
        typeof value === 'object' &&
        !(value instanceof Date) &&
        !(value instanceof Prisma.Decimal) &&
        !Array.isArray(value) &&
        ('increment' in value ||
          'decrement' in value ||
          'multiply' in value ||
          'divide' in value ||
          'set' in value)
      ) {
        const v = value as Row;
        if ('set' in v) sets.push(`${col} = ${bind(params, f, v.set)}`);
        else if ('increment' in v)
          sets.push(`${col} = ${col} + ${bind(params, f, v.increment)}`);
        else if ('decrement' in v)
          sets.push(`${col} = ${col} - ${bind(params, f, v.decrement)}`);
        else if ('multiply' in v)
          sets.push(`${col} = ${col} * ${bind(params, f, v.multiply)}`);
        else if ('divide' in v)
          sets.push(`${col} = ${col} / ${bind(params, f, v.divide)}`);
        continue;
      }
      sets.push(`${col} = ${bind(params, f, value)}`);
    }
    return sets;
  }

  /** Nested relation writes for create/update/upsert data. */
  private async nestedWrites(
    model: string,
    row: Row,
    data: Row,
  ): Promise<void> {
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      const r = rel(model, key);
      if (!r) continue;
      const v = value as Row;
      if (r.fk) {
        // to-one connect/disconnect/create/update on owning side:
        // FK already applied via scalar prep when connect id given
        // (handled in applyConnect before insert/update).
        continue;
      }
      if (!r.inv) continue;
      const fkFields = r.inv[0];
      const refFields = r.inv[1];
      const parentWhere: Row = {};
      fkFields.forEach((fk, i) => (parentWhere[fk] = row[refFields[i]]));
      if (v.deleteMany !== undefined) {
        const where: Row = {
          ...parentWhere,
          ...(typeof v.deleteMany === 'object' ? v.deleteMany : {}),
        };
        await this.deleteMany(r.t, { where });
      }
      if (v.delete !== undefined) {
        const list = Array.isArray(v.delete) ? v.delete : [v.delete];
        for (const item of list)
          await this.deleteMany(r.t, { where: { ...parentWhere, ...item } });
      }
      if (v.create !== undefined) {
        const list = (Array.isArray(v.create) ? v.create : [v.create]) as Row[];
        for (const item of list)
          await this.create(r.t, { data: { ...item, ...parentWhere } });
      }
      if (v.createMany !== undefined) {
        const list = ((v.createMany as Row).data ?? []) as Row[];
        for (const item of list)
          await this.create(r.t, { data: { ...item, ...parentWhere } });
      }
      if (v.connect !== undefined) {
        const list = (Array.isArray(v.connect) ? v.connect : [v.connect]) as Row[];
        for (const item of list)
          await this.updateMany(r.t, { where: item, data: parentWhere });
      }
      if (v.disconnect !== undefined) {
        const list = (Array.isArray(v.disconnect)
          ? v.disconnect
          : [v.disconnect]) as Row[];
        const nulls: Row = {};
        fkFields.forEach((fk) => (nulls[fk] = null));
        for (const item of list)
          await this.updateMany(r.t, {
            where: { ...parentWhere, ...item },
            data: nulls,
          });
      }
      if (v.set !== undefined) {
        const list = (v.set as Row[]) ?? [];
        const nulls: Row = {};
        fkFields.forEach((fk) => (nulls[fk] = null));
        await this.updateMany(r.t, { where: parentWhere, data: nulls });
        for (const item of list)
          await this.updateMany(r.t, { where: item, data: parentWhere });
      }
      if (v.updateMany !== undefined) {
        const list = (Array.isArray(v.updateMany)
          ? v.updateMany
          : [v.updateMany]) as Row[];
        for (const item of list)
          await this.updateMany(r.t, {
            where: { ...parentWhere, ...(item.where ?? {}) },
            data: item.data,
          });
      }
      if (v.upsert !== undefined) {
        const list = (Array.isArray(v.upsert) ? v.upsert : [v.upsert]) as Row[];
        for (const item of list) {
          const existing = await this.findFirst(r.t, {
            where: { ...parentWhere, ...(item.where ?? {}) },
          });
          if (existing)
            await this.update(r.t, {
              where: { id: existing.id },
              data: item.update,
            });
          else
            await this.create(r.t, {
              data: { ...item.create, ...parentWhere },
            });
        }
      }
    }
  }

  /** Fold to-one connect/disconnect into scalar FK data. */
  private applyConnect(model: string, data: Row): Row {
    const out: Row = { ...data };
    for (const [key, value] of Object.entries(data)) {
      const r = rel(model, key);
      if (!r?.fk || value === undefined) continue;
      const v = value as Row;
      if (v.connect) {
        r.fk[0].forEach((fk, i) => {
          out[fk] = (v.connect as Row)[r.fk![1][i]];
        });
      } else if (v.disconnect) {
        r.fk[0].forEach((fk) => (out[fk] = null));
      }
      delete out[key];
    }
    return out;
  }

  async findMany(model: string, args: Row = {}): Promise<Row[]> {
    return this.selectRows(model, args);
  }
  async findFirst(model: string, args: Row = {}): Promise<Row | null> {
    const rows = await this.selectRows(model, { ...args, take: 1 });
    return rows[0] ?? null;
  }
  async findUnique(model: string, args: Row = {}): Promise<Row | null> {
    return this.findFirst(model, args);
  }
  async findFirstOrThrow(model: string, args: Row = {}): Promise<Row> {
    const row = await this.findFirst(model, args);
    if (!row) throw codedError('P2025', 'Record not found');
    return row;
  }
  async findUniqueOrThrow(model: string, args: Row = {}): Promise<Row> {
    return this.findFirstOrThrow(model, args);
  }

  async count(model: string, args: Row = {}): Promise<number | Row> {
    const params: unknown[] = [];
    const where: string[] = [];
    const tc = this.tenantCond(model, 'a', params);
    if (tc) where.push(tc);
    where.push(...this.whereSql(model, 'a', args.where, params));
    const select = args.select as Row | undefined;
    if (!select) {
      const rows = await this.run(
        `SELECT count(*)::int AS n FROM ${q(spec(model).table)} a` +
          (where.length ? ` WHERE ${where.join(' AND ')}` : ''),
        params,
      );
      return Number(rows[0]?.n ?? 0);
    }
    const out: Row = {};
    for (const key of Object.keys(select)) {
      if (key === '_all') {
        out._all = await this.count(model, { where: args.where });
      } else {
        const p2: unknown[] = [];
        const w2: string[] = [];
        const tc2 = this.tenantCond(model, 'a', p2);
        if (tc2) w2.push(tc2);
        w2.push(...this.whereSql(model, 'a', args.where, p2));
        w2.push(`a.${q(field(model, key)[1])} IS NOT NULL`);
        const rows = await this.run(
          `SELECT count(*)::int AS n FROM ${q(spec(model).table)} a WHERE ${w2.join(' AND ')}`,
          p2,
        );
        out[key] = Number(rows[0]?.n ?? 0);
      }
    }
    return out;
  }

  private aggExpr(model: string, kind: string, name: string): string {
    const f = field(model, name);
    const col = `a.${q(f[1])}`;
    if (kind === '_count') return `count(${col})::int`;
    if (kind === '_sum' || kind === '_avg')
      return `${kind === '_sum' ? 'sum' : 'avg'}(${col})::text`;
    if (kind === '_min' || kind === '_max') {
      const fn = kind === '_min' ? 'min' : 'max';
      if (f[2] === 'date') return `(${fn}(${col}) AT TIME ZONE 'UTC')`;
      return `${fn}(${col})::text`;
    }
    throw new Error(`Unsupported aggregate ${kind}`);
  }
  private aggValue(model: string, kind: string, name: string, v: unknown): unknown {
    if (v === null || v === undefined) return null;
    if (kind === '_count') return Number(v);
    const f = field(model, name);
    if (f[2] === 'decimal') return new Prisma.Decimal(String(v));
    if (f[2] === 'date') return v instanceof Date ? v : new Date(v as string);
    if (f[2] === 'int' || f[2] === 'float' || f[2] === 'bigint')
      return kind === '_sum' || kind === '_avg' ? Number(v) : mapValue(f, v);
    return v;
  }

  async aggregate(model: string, args: Row = {}): Promise<Row> {
    const params: unknown[] = [];
    const where: string[] = [];
    const tc = this.tenantCond(model, 'a', params);
    if (tc) where.push(tc);
    where.push(...this.whereSql(model, 'a', args.where, params));
    const selects: string[] = [];
    const shape: Array<[string, string]> = [];
    for (const kind of ['_count', '_sum', '_avg', '_min', '_max']) {
      const sel = args[kind] as Row | boolean | undefined;
      if (!sel) continue;
      if (sel === true) {
        selects.push(`count(*)::int AS ${q(kind)}`);
        shape.push([kind, '_all']);
        continue;
      }
      for (const name of Object.keys(sel)) {
        if (!(sel as Row)[name]) continue;
        if (name === '_all') {
          selects.push(`count(*)::int AS ${q(`${kind}._all`)}`);
          shape.push([kind, '_all']);
        } else {
          selects.push(
            `${this.aggExpr(model, kind, name)} AS ${q(`${kind}.${name}`)}`,
          );
          shape.push([kind, name]);
        }
      }
    }
    const rows = await this.run(
      `SELECT ${selects.join(', ')} FROM ${q(spec(model).table)} a` +
        (where.length ? ` WHERE ${where.join(' AND ')}` : ''),
      params,
    );
    const out: Row = {};
    for (const [kind, name] of shape) {
      if (name === '_all' && args[kind] === true) {
        out[kind] = Number(rows[0]?.[kind] ?? 0);
      } else {
        out[kind] = out[kind] ?? {};
        out[kind][name] =
          name === '_all'
            ? Number(rows[0]?.[`${kind}._all`] ?? 0)
            : this.aggValue(model, kind, name, rows[0]?.[`${kind}.${name}`]);
      }
    }
    return out;
  }

  async groupBy(model: string, args: Row = {}): Promise<Row[]> {
    const by = (Array.isArray(args.by) ? args.by : [args.by]) as string[];
    const params: unknown[] = [];
    const where: string[] = [];
    const tc = this.tenantCond(model, 'a', params);
    if (tc) where.push(tc);
    where.push(...this.whereSql(model, 'a', args.where, params));
    const selects: string[] = by.map((name) =>
      selectExpr(model, 'a', field(model, name)),
    );
    const shape: Array<[string, string]> = [];
    for (const kind of ['_count', '_sum', '_avg', '_min', '_max']) {
      const sel = args[kind] as Row | boolean | undefined;
      if (!sel) continue;
      if (sel === true) {
        selects.push(`count(*)::int AS ${q(kind)}`);
        shape.push([kind, '_all']);
        continue;
      }
      for (const name of Object.keys(sel)) {
        if (!(sel as Row)[name]) continue;
        selects.push(
          name === '_all'
            ? `count(*)::int AS ${q(`${kind}._all`)}`
            : `${this.aggExpr(model, kind, name)} AS ${q(`${kind}.${name}`)}`,
        );
        shape.push([kind, name]);
      }
    }
    let sql =
      `SELECT ${selects.join(', ')} FROM ${q(spec(model).table)} a` +
      (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
      ` GROUP BY ${by.map((name) => `a.${q(field(model, name)[1])}`).join(', ')}`;
    sql += this.orderSql(model, 'a', args.orderBy);
    if (args.take !== undefined) {
      params.push(Number(args.take));
      sql += ` LIMIT $${params.length}`;
    }
    if (args.skip !== undefined) {
      params.push(Number(args.skip));
      sql += ` OFFSET $${params.length}`;
    }
    const rows = await this.run(sql, params);
    return rows.map((r) => {
      const out: Row = {};
      for (const name of by) out[name] = mapValue(field(model, name), r[name]);
      for (const [kind, name] of shape) {
        if (name === '_all' && args[kind] === true)
          out[kind] = Number(r[kind] ?? 0);
        else {
          out[kind] = out[kind] ?? {};
          out[kind][name] =
            name === '_all'
              ? Number(r[`${kind}._all`] ?? 0)
              : this.aggValue(model, kind, name, r[`${kind}.${name}`]);
        }
      }
      return out;
    });
  }

  async create(model: string, args: Row = {}): Promise<Row> {
    const data = this.applyConnect(model, args.data ?? {});
    const params: unknown[] = [];
    const rows = await this.run(this.insertSql(model, [data], params), params);
    const row = mapRow(model, rows[0]);
    await this.nestedWrites(model, row, args.data ?? {});
    if (args.select || args.include) {
      const refetchWhere: Row = {};
      const idField = hasField(model, 'id') ? 'id' : null;
      if (idField) refetchWhere.id = row.id;
      else
        for (const u of spec(model).uniques[0] ?? [])
          refetchWhere[u] = row[u];
      const fresh = await this.findFirst(model, {
        where: refetchWhere,
        select: args.select,
        include: args.include,
      });
      if (fresh) return fresh;
    }
    return row;
  }

  async createMany(model: string, args: Row = {}): Promise<{ count: number }> {
    const list = (Array.isArray(args.data) ? args.data : [args.data]) as Row[];
    let count = 0;
    for (let i = 0; i < list.length; i += 500) {
      const params: unknown[] = [];
      const rows = await this.run(
        this.insertSql(model, list.slice(i, i + 500), params, {
          skipDuplicates: !!args.skipDuplicates,
        }),
        params,
      );
      count += rows.length;
    }
    return { count };
  }

  async update(model: string, args: Row = {}): Promise<Row> {
    const data = this.applyConnect(model, args.data ?? {});
    const params: unknown[] = [];
    const sets = this.updateSets(model, data, params);
    const where: string[] = [];
    const tc = this.tenantCond(model, q(spec(model).table), params);
    if (tc) where.push(tc);
    where.push(
      ...this.whereSql(model, q(spec(model).table), args.where, params),
    );
    let row: Row;
    if (sets.length) {
      const rows = await this.run(
        `UPDATE ${q(spec(model).table)} SET ${sets.join(', ')} ` +
          `WHERE ${where.join(' AND ')} RETURNING ${selectList(model, q(spec(model).table))}`,
        params,
      );
      if (!rows.length) throw codedError('P2025', 'Record to update not found');
      row = mapRow(model, rows[0]);
    } else {
      const existing = await this.findFirst(model, { where: args.where });
      if (!existing) throw codedError('P2025', 'Record to update not found');
      row = existing;
    }
    await this.nestedWrites(model, row, args.data ?? {});
    if (args.select || args.include) {
      const fresh = await this.findFirst(model, {
        where: hasField(model, 'id') ? { id: row.id } : args.where,
        select: args.select,
        include: args.include,
      });
      if (fresh) return fresh;
    }
    return row;
  }

  async updateMany(model: string, args: Row = {}): Promise<{ count: number }> {
    const data = this.applyConnect(model, args.data ?? {});
    const params: unknown[] = [];
    const sets = this.updateSets(model, data, params);
    if (!sets.length) return { count: 0 };
    const where: string[] = [];
    const tc = this.tenantCond(model, q(spec(model).table), params);
    if (tc) where.push(tc);
    where.push(
      ...this.whereSql(model, q(spec(model).table), args.where, params),
    );
    const rows = await this.run(
      `UPDATE ${q(spec(model).table)} SET ${sets.join(', ')} ` +
        `WHERE ${where.join(' AND ')} RETURNING ${q(spec(model).fields[0][1])} AS k`,
      params,
    );
    return { count: rows.length };
  }

  async upsert(model: string, args: Row = {}): Promise<Row> {
    const where = (args.where ?? {}) as Row;
    // Resolve the conflict target from the where shape: composite
    // unique key, or the unique whose fields are all present.
    let conflictFields: string[] | undefined;
    for (const key of Object.keys(where)) {
      const unique = spec(model).uniques.find((u) => u.join('_') === key);
      if (unique) conflictFields = [...unique];
    }
    if (!conflictFields) {
      const keys = Object.keys(where).filter((k) => hasField(model, k));
      conflictFields = spec(model).uniques.find((u) =>
        u.every((f) => keys.includes(f) || f === 'tenantId'),
      ) as string[] | undefined;
      if (conflictFields && !keys.includes('tenantId'))
        conflictFields = conflictFields.filter((f) => f !== 'tenantId');
    }
    const createData = this.applyConnect(model, {
      ...(args.create ?? {}),
    });
    // Seed create with where scalars (Prisma requires them in create
    // for unique fields, but pinned legs sometimes rely on it).
    for (const [k, v] of Object.entries(where)) {
      if (hasField(model, k) && createData[k] === undefined && typeof v !== 'object')
        createData[k] = v;
      const unique = spec(model).uniques.find((u) => u.join('_') === k);
      if (unique && v && typeof v === 'object')
        for (const [uk, uv] of Object.entries(v as Row))
          if (createData[uk] === undefined) createData[uk] = uv;
    }
    const updateData = this.applyConnect(model, args.update ?? {});
    let row: Row;
    if (conflictFields?.length) {
      const params: unknown[] = [];
      const rows = await this.run(
        this.insertSql(model, [createData], params, {
          conflict: { fields: conflictFields, update: updateData },
        }),
        params,
      );
      row = mapRow(model, rows[0]);
    } else {
      const existing = await this.findFirst(model, { where });
      row = existing
        ? await this.update(model, {
            where: hasField(model, 'id') ? { id: existing.id } : where,
            data: args.update,
          })
        : await this.create(model, { data: args.create });
      return this.finishWrite(model, row, args);
    }
    await this.nestedWrites(model, row, args.create ?? {});
    return this.finishWrite(model, row, args);
  }

  private async finishWrite(model: string, row: Row, args: Row): Promise<Row> {
    if (args.select || args.include) {
      const fresh = await this.findFirst(model, {
        where: hasField(model, 'id') ? { id: row.id } : args.where,
        select: args.select,
        include: args.include,
      });
      if (fresh) return fresh;
    }
    return row;
  }

  async delete(model: string, args: Row = {}): Promise<Row> {
    const params: unknown[] = [];
    const where: string[] = [];
    const tc = this.tenantCond(model, q(spec(model).table), params);
    if (tc) where.push(tc);
    where.push(
      ...this.whereSql(model, q(spec(model).table), args.where, params),
    );
    const rows = await this.run(
      `DELETE FROM ${q(spec(model).table)} WHERE ${where.join(' AND ')} ` +
        `RETURNING ${selectList(model, q(spec(model).table))}`,
      params,
    );
    if (!rows.length) throw codedError('P2025', 'Record to delete not found');
    return mapRow(model, rows[0]);
  }

  async deleteMany(model: string, args: Row = {}): Promise<{ count: number }> {
    const params: unknown[] = [];
    const where: string[] = [];
    const tc = this.tenantCond(model, q(spec(model).table), params);
    if (tc) where.push(tc);
    where.push(
      ...this.whereSql(model, q(spec(model).table), args.where, params),
    );
    const rows = await this.run(
      `DELETE FROM ${q(spec(model).table)} WHERE ${where.join(' AND ')} ` +
        `RETURNING ${q(spec(model).fields[0][1])} AS k`,
      params,
    );
    return { count: rows.length };
  }

  async queryRaw(sqlObj: unknown, ...rest: unknown[]): Promise<Row[]> {
    // Tagged template: tx.$queryRaw`... ${value} ...`
    if (Array.isArray(sqlObj)) {
      let text = '';
      const params: unknown[] = [];
      (sqlObj as string[]).forEach((part, i) => {
        text += part;
        if (i < rest.length) {
          params.push(rest[i]);
          text += `$${params.length}`;
        }
      });
      return this.run(text, params);
    }
    // Prisma.sql template: { strings, values } (Sql object).
    const s = sqlObj as { strings?: string[]; values?: unknown[]; text?: string; sql?: string };
    if (Array.isArray(s?.strings)) {
      let text = '';
      const params: unknown[] = [];
      s.strings.forEach((part, i) => {
        text += part;
        if (i < (s.values?.length ?? 0)) {
          params.push(s.values![i]);
          text += `$${params.length}`;
        }
      });
      return this.run(text, params);
    }
    if (typeof sqlObj === 'string') return this.run(sqlObj, rest);
    throw new Error('Unsupported $queryRaw argument shape');
  }
}

const READ_OPS = new Set([
  'findFirst',
  'findUnique',
  'findFirstOrThrow',
  'findUniqueOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
]);

export class DispatchPinnedDrizzleRepository {
  constructor(private readonly database: DatabaseService) {}

  /** Delegate facade bound to one tenant transaction per leg. */
  client(): any {
    return this.facade(null);
  }

  private facade(tx: Tx | null): any {
    const runOp = async (model: string, op: string, args: Row) => {
      const tenantId = resolveTenantId();
      if (tx) return (new Ops(tx, tenantId) as any)[op](model, args);
      return this.database.withTenant(
        tenantId,
        (t) => (new Ops(t, tenantId) as any)[op](model, args),
        READ_OPS.has(op) ? READ_OPTIONS : WRITE_OPTIONS,
      );
    };
    const delegate = (model: string) =>
      new Proxy(
        {},
        {
          get: (_t, prop) => {
            if (typeof prop !== 'string') return undefined;
            return (args: Row = {}) => runOp(model, prop, args);
          },
        },
      );
    return new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === '$transaction') {
            return async (fn: unknown) => {
              const tenantId = resolveTenantId();
              if (tx) {
                return typeof fn === 'function'
                  ? (fn as (c: any) => Promise<unknown>)(this.facade(tx))
                  : Promise.all(fn as Promise<unknown>[]);
              }
              return this.database.withTenant(
                tenantId,
                async (t) => {
                  if (typeof fn === 'function')
                    return (fn as (c: any) => Promise<unknown>)(
                      this.facade(t),
                    );
                  const results: unknown[] = [];
                  for (const p of fn as Promise<unknown>[])
                    results.push(await p);
                  return results;
                },
                WRITE_OPTIONS,
              );
            };
          }
          if (
            prop === '$queryRaw' ||
            prop === '$queryRawUnsafe' ||
            prop === '$executeRaw' ||
            prop === '$executeRawUnsafe'
          ) {
            const isWrite = prop.startsWith('$execute');
            return async (sqlObj: unknown, ...rest: unknown[]) => {
              const tenantId = resolveTenantId();
              const exec = async (t: Tx) => {
                const rows = await new Ops(t, tenantId).queryRaw(
                  sqlObj,
                  ...rest,
                );
                return isWrite ? rows.length : rows;
              };
              if (tx) return exec(tx);
              return this.database.withTenant(
                tenantId,
                exec,
                isWrite ? WRITE_OPTIONS : READ_OPTIONS,
              );
            };
          }
          if (prop === 'isRestoreWriteBlocked') {
            // STEP2: real restore probe on the shared pool
            // (fail-closed, 5s memo). Was a stub returning false.
            return () => this.database.isRestoreWriteBlocked();
          }
          if (typeof prop === 'string' && DELEGATES[prop])
            return delegate(DELEGATES[prop]);
          return undefined;
        },
      },
    );
  }
}

/**
 * Selection for pinned legs: DatabaseService must be wired;
 * anything else throws (no Prisma fallback exists anymore).
 */
export function dispatchPinned(
  repository: DispatchPinnedDrizzleRepository | undefined,
): any {
  if (!repository) {
    throw new Error(
      'dispatch pinned Drizzle repository is not wired ' +
        '(DatabaseService missing); refusing to fall back to Prisma',
    );
  }
  return repository.client();
}
