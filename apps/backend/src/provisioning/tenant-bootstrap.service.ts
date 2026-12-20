import { ConflictException, Inject, Injectable, Optional } from '@nestjs/common';
import { CmsPagesService } from '../cms-pages/cms-pages.service';
import { CentralAuthClient } from '../auth/central-auth.client';
import { EMPLOYEE_DEFAULT_PERMISSIONS } from '../common/permissions/effective-permissions';
import { MODULE_PERMISSION_KEYS } from '../common/permissions/module-access';
import { getAllPermissions } from '../common/permissions/registry';
import { PrismaService } from '../prisma/prisma.service';

import { ORDER_TRANSITIONS } from '../orders/order-transitions';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  ProvisioningBootstrapDrizzleRepository,
  provisioningTenantBootstrap,
  ROLLBACK_BLOCKED_CODE,
  type BootstrapEmailTemplateInput,
  type BootstrapPresetInput,
} from './provisioning-bootstrap-drizzle.repository';
import { ProvisionTenantDto } from './dto/provision-tenant.dto';
import { RollbackProvisioningDto } from './dto/rollback-provisioning.dto';

const ORDER_STATUSES = [
  { name: 'Pending', color: '#F59E0B', isInitial: true, isFinal: false, sortOrder: 0 },
  { name: 'Payment Pending', color: '#F59E0B', isInitial: false, isFinal: false, sortOrder: 1 },
  { name: 'Payment Verifying', color: '#8B5CF6', isInitial: false, isFinal: false, sortOrder: 2 },
  { name: 'Hold', color: '#D97706', isInitial: false, isFinal: false, sortOrder: 3 },
  { name: 'Recall', color: '#F97316', isInitial: false, isFinal: false, sortOrder: 4 },
  { name: 'No Response', color: '#64748B', isInitial: false, isFinal: false, sortOrder: 5 },
  { name: 'Confirmed', color: '#3B82F6', isInitial: false, isFinal: false, sortOrder: 6 },
  { name: 'Packed', color: '#059669', isInitial: false, isFinal: false, sortOrder: 7 },
  { name: 'Packing Hold', color: '#D97706', isInitial: false, isFinal: false, sortOrder: 8 },
  { name: 'Shipping', color: '#06B6D4', isInitial: false, isFinal: false, sortOrder: 9 },
  { name: 'Delivered', color: '#10B981', isInitial: false, isFinal: true, sortOrder: 10 },
  { name: 'Partial', color: '#F59E0B', isInitial: false, isFinal: false, sortOrder: 11 },
  { name: 'Return Pending', color: '#EC4899', isInitial: false, isFinal: false, sortOrder: 12 },
  { name: 'Returned', color: '#DC2626', isInitial: false, isFinal: true, sortOrder: 13 },
  { name: 'Damaged', color: '#991B1B', isInitial: false, isFinal: true, sortOrder: 14 },
  { name: 'Cancelled', color: '#EF4444', isInitial: false, isFinal: true, sortOrder: 15 },
];

// All three options are seeded per tenant: PaymentOption is
// tenant-scoped (2026-12-11) and the composite FKs on
// PaymentGateway/Order/ProductPaymentOption require the tenant's own
// row to exist before any of them can reference a type. Seeding only
// COD (the old list) relied on the former global FULL/PARTIAL rows.
const PAYMENT_OPTIONS = [
  {
    type: 'FULL_PAYMENT' as const,
    name: 'Full Payment',
    description: 'Pay the full order amount online',
    sortOrder: 1,
  },
  {
    type: 'PARTIAL_PAYMENT' as const,
    name: 'Partial Payment',
    description: 'Pay a partial amount online, rest on delivery',
    sortOrder: 2,
  },
  {
    type: 'CASH_ON_DELIVERY' as const,
    name: 'Cash on Delivery',
    description: 'Pay in cash when order is delivered',
    sortOrder: 3,
  },
];

const EMAIL_TEMPLATES: BootstrapEmailTemplateInput[] = [
  {
    name: 'Order Confirmation',
    subject: 'Your order {{orderNumber}} is confirmed',
    body:
      '<p>Hi {{customerName}},</p>' +
      '<p>We have received your order {{orderNumber}} for {{orderTotal}}.</p>' +
      '<p>We will let you know as soon as it ships.</p>',
    variables: ['customerName', 'orderNumber', 'orderTotal'],
  },
  {
    name: 'Welcome',
    subject: 'Welcome to {{storeName}}',
    body:
      '<p>Hi {{customerName}},</p>' +
      '<p>Thanks for joining {{storeName}}. Browse the store any time.</p>',
    variables: ['customerName', 'storeName'],
  },
];

function buildPresets(): BootstrapPresetInput[] {
  return [
    {
      name: 'Manager',
      description: 'Full store management access (built-in)',
      permissions: getAllPermissions(),
      isSystem: true,
    },
    {
      name: 'Staff',
      description: 'Everyday staff access (built-in)',
      permissions: [...EMPLOYEE_DEFAULT_PERMISSIONS],
      isSystem: true,
    },
    // Ready-made module presets for HR tenants (multi-app plan §4).
    // Seeded editable (not system) so the tenant can adjust them;
    // permissions mirror the module-toggle grants exactly.
    {
      name: 'Packer',
      description: 'Packing module access',
      permissions: [...MODULE_PERMISSION_KEYS.packing],
      isSystem: false,
    },
    {
      name: 'Cashier',
      description: 'POS module access',
      permissions: [...MODULE_PERMISSION_KEYS.pos],
      isSystem: false,
    },
    {
      name: 'Order Manager',
      description: 'Order management and courier booking access',
      permissions: [...MODULE_PERMISSION_KEYS.orders],
      isSystem: false,
    },
  ];
}

/** Non-secret seed settings only; never a credential key. */
function buildSettingsValues(dto: ProvisionTenantDto): Record<string, string> {
  const values: Record<string, string> = {
    store_name: dto.name,
    store_email: dto.ownerEmail,
    store_phone: dto.ownerPhone || '',
    currency: 'BDT',
    currency_symbol: '৳',
    delivery_charge: '60',
    free_delivery_min: '1000',
    search_engine_indexing: 'false',
    homepage_sections: '[]',
  };
  if (dto.canonicalDomain) {
    values.canonical_domain = dto.canonicalDomain;
    values.storefront_url = dto.canonicalDomain;
  }
  return values;
}

function ownerNameParts(dto: ProvisionTenantDto) {
  const [rawFirst, ...rest] = (dto.ownerName || dto.name || 'Store Owner')
    .trim()
    .split(/\s+/);
  return {
    firstName: rawFirst || 'Store',
    lastName: rest.join(' ') || 'Owner',
    baseUsername:
      (dto.ownerEmail.split('@')[0] || dto.slug)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 24) || 'owner',
  };
}

/**
 * Idempotent seed for a newly provisioned tenant.
 *
 * Runs inside the request's tenant context (`runWithTenant`), so every
 * tenant-scoped write is RLS-bound. Every step is create-only / find-first:
 * retrying a failed provisioning job must never duplicate rows or overwrite
 * settings the owner has already changed.
 */
@Injectable()
export class TenantBootstrapService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cmsPages: CmsPagesService,
    // Identity collapse (2026-12-07): the owner profile stores no
    // password and no role — the central user (created by the platform
    // signup) is linked by email below. @Optional so unit specs that
    // build the service by hand keep working.
    @Optional()
    private readonly centralAuth?: CentralAuthClient,
    // Packet28 ('provisioning.tenant-bootstrap', flag OFF):
    // whole-op exactly-once Drizzle path. Trailing @Optional
    // so manual spec constructions keep working.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleBootstrap = database
      ? new ProvisioningBootstrapDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleBootstrap?: ProvisioningBootstrapDrizzleRepository;

  private drizzle() {
    return provisioningTenantBootstrap(this.flags, this.drizzleBootstrap);
  }

  async bootstrap(dto: ProvisionTenantDto) {
    const drizzle = this.drizzle();
    {
      // Central-auth lookup precomputed BEFORE the tx (no
      // external call inside a tx); failure swallowed to null
      // exactly as the Prisma path. dto.passwordHash is a
      // secret and never enters the repository input.
      let centralUserId: string | null = null;
      try {
        const central = await this.centralAuth?.getCentralUserByEmail(
          dto.ownerEmail,
        );
        centralUserId = central?.id ?? null;
      } catch {
        centralUserId = null;
      }
      const seeded = await drizzle.repository.bootstrap(drizzle.tenantId, {
        ownerEmail: dto.ownerEmail,
        ownerPhone: dto.ownerPhone || '',
        ...ownerNameParts(dto),
        centralUserId,
        presets: buildPresets(),
        orderStatuses: ORDER_STATUSES,
        orderTransitions: ORDER_TRANSITIONS,
        settings: buildSettingsValues(dto),
        paymentOptions: PAYMENT_OPTIONS,
        emailTemplates: EMAIL_TEMPLATES,
      });
      // Pinned Prisma leg, last after commit, as today.
      const pagesCreated = await this.cmsPages.ensureTemplatePages();
      return {
        tenantId: dto.tenantId,
        slug: dto.slug,
        ...seeded,
        pagesCreated,
      };
    }
  }

  

  /**
   * Removes a partial bootstrap seed. Deliberately refuses once business data
   * exists; a workspace that ever had an order/product/employee is not a
   * failed seed and must never be erased by an automated retry.
   */
  async rollback(dto: RollbackProvisioningDto) {
    const drizzle = this.drizzle();
    {
      try {
        const deleted = await drizzle.repository.rollback(drizzle.tenantId);
        return { tenantId: dto.tenantId, slug: dto.slug, deleted };
      } catch (err) {
        if ((err as { code?: string })?.code === ROLLBACK_BLOCKED_CODE) {
          throw new ConflictException(
            'Tenant already contains business data; refusing to roll back the bootstrap seed',
          );
        }
        throw err;
      }
    }
  }

  

  

  

  

  

  

  
}
