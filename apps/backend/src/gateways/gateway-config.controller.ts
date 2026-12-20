import { tenantCompound } from '../tenancy/tenant-context';
import { encryptGatewayCredentials } from './gateway-credentials';
import {
  Controller,
  Get,
  Put,
  Post,
  Delete,
  Body,
  Param,
  Query,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  OnApplicationBootstrap,
  Inject,
  Optional,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { GatewaysDrizzleRepository } from './gateways-drizzle.repository';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { selectGatewayCredentialMerge } from './gateway-credential-merge-drizzle.repository';
import {
  GatewayPaymentFormPresenceDrizzleRepository,
  selectGatewayPaymentFormPresence,
  type PaymentFormGatewayRow,
} from './gateway-payment-form-presence-drizzle.repository';
import {
  GatewayBankGatewayPresenceDrizzleRepository,
  selectGatewayBankGatewayPresence,
} from './gateway-bank-gateway-presence-drizzle.repository';
import {
  GatewayPublicListPresenceDrizzleRepository,
  selectGatewayPublicListPresence,
} from './gateway-public-list-presence-drizzle.repository';
import { Prisma } from '@prisma/client';
import { PaymentOptionType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { Public } from '../common/decorators/public.decorator';
import { Permissions } from '../common/decorators/permissions.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { FeatureFlagsService, RequiresFeature } from '@ecomate/feature-flags';
import { normalizePhone } from '../common/utils/phone-utils';
import {
  ensureGatewaySettlementAccount,
  gatewaySettlementAccountSpec,
  normalizeAccountId,
} from '../payments/payment-account';
import {
  ensureGatewaySettlementAccountSql,
  findSettlementAccountProbeSql,
  selectPaymentsSettlementAccount,
} from '../payments/payment-account-drizzle';
import {
  gatewayFeatureFor,
  paymentOptionFeatureFor,
  isPipraPayConfigured,
} from './gateway-feature';
import {
  CreateBankAccountDto,
  UpdateBankAccountDto,
} from './dto/bank-account.dto';

/**
 * Public-safe shape of a BankAccount row. Every field is a customer-facing
 * NPSB payment instruction (same trust level as a manual gateway's
 * phoneNumber) — there is nothing secret to strip.
 */
const toPublicBankAccount = (a: any) => ({
  id: a.id,
  bankName: a.bankName,
  accountHolderName: a.accountHolderName,
  accountNumber: a.accountNumber,
  branchName: a.branchName,
  routingNumber: a.routingNumber,
  accountType: a.accountType,
  isActive: a.isActive,
  sortOrder: a.sortOrder,
});

@Controller('gateways')
export class GatewayConfigController implements OnApplicationBootstrap {
  private readonly drizzleReads?: GatewaysDrizzleRepository;
  private readonly drizzlePaymentForm?: GatewayPaymentFormPresenceDrizzleRepository;
  private readonly drizzleBankGatewayPresence?: GatewayBankGatewayPresenceDrizzleRepository;
  private readonly drizzlePublicListPresence?: GatewayPublicListPresenceDrizzleRepository;
  private readonly drizzleDatabase?: DatabaseService;

  constructor(
    private readonly prisma: PrismaService,
    // Packaging entitlement (gateway_manual / gateway_cod unlocks +
    // per-provider API keys). Global module in the app; optional so
    // unit constructions keep working — production always wires it,
    // and when present a missing feature fails closed below.
    @Optional() private readonly featureFlags?: FeatureFlagsService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new GatewaysDrizzleRepository(database)
      : undefined;
    this.drizzlePaymentForm = database
      ? new GatewayPaymentFormPresenceDrizzleRepository(database)
      : undefined;
    this.drizzleBankGatewayPresence = database
      ? new GatewayBankGatewayPresenceDrizzleRepository(database)
      : undefined;
    this.drizzlePublicListPresence = database
      ? new GatewayPublicListPresenceDrizzleRepository(database)
      : undefined;
    this.drizzleDatabase = database;
  }

  /**
   * Dual-path read selection (packet15-I): 'gateways.reads'
   * only, default off = fail-to-Prisma. Scope: admin config
   * reads (options/admin/overrides/bank-accounts/:code) where
   * credential VALUES are never selected (keys computed in
   * SQL). Public findAll stays on Prisma (checkout
   * visibility + public tenant-context proof owed);
   * payment-form flips only under the separate packet49-C
   * 'gateways.payment-form-presence' flag; writes
   * and provider credential reads stay on Prisma.
   */
  private drizzleRead() {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('gateways.reads', tenantId)) return null;
    if (!this.drizzleReads)
      throw new Error(
        'Closure "gateways.reads" is enabled but DatabaseService is not wired into GatewayModule; refusing to silently fall back to Prisma',
      );
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet20b): 'gateways.writes'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_GATEWAYS_WRITES
   * (+ optional _TENANTS cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Default off = Prisma; rollback
   * is flipping the flag off. ONLY safe config writes flip:
   * upsertOption, product/combo override upsert/delete,
   * bank-account create/update/delete — none reads or writes
   * credential values, moves money, or is exactly-once.
   * PINNED on Prisma even when enabled: createGateway/
   * upsertGateway (converted packet41-C under the separate
   * 'gateways.credential-merge' flag, merge in SQL so stored
   * secret values never leave PG), ensureStandardGateways
   * seed, BkashPgw/PipraPay payment writes. Registry entry +
   * env companions land in the parent integration packet
   * (not touched here; the ClosureKey cast goes away then).
   * Flags-unwired short-circuits before tenant context.
   */
  private drizzleWrite() {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags.isClosureEnabled('gateways.writes' as ClosureKey, tenantId))
      return null;
    if (!this.drizzleReads)
      throw new Error(
        'Closure "gateways.writes" is enabled but DatabaseService is not wired into GatewayModule; refusing to silently fall back to Prisma',
      );
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Packet41-C 'gateways.credential-merge' (flag OFF,
   * fail-to-Prisma): createGateway/upsertGateway whole-op —
   * account eligibility + PaymentOption ensure + blank=keep
   * credentials merge computed in SQL (stored values never
   * selected) + settlement ensure, ONE withTenant tx.
   * Context-less / flags-unwired stays Prisma; enabled-but-
   * unwired throws (selector). Public list,
   * provider credential reads and the bootstrap seed stay
   * PINNED on Prisma.
   */
  private drizzleCredentialMerge() {
    return selectGatewayCredentialMerge(this.flags, this.drizzleDatabase);
  }

  /**
   * Packet49-C 'gateways.payment-form-presence' (flag OFF,
   * fail-to-Prisma): staff payment-form list whole-op —
   * enabled gateways + mapped account + SQL-side
   * PipraPay-configured boolean, credential values never
   * selected. Context-less / flags-unwired stays Prisma;
   * enabled-but-unwired throws (selector). Public findAll
   * and provider credential reads stay PINNED on Prisma.
   */
  private drizzlePaymentFormPresence() {
    return selectGatewayPaymentFormPresence(
      this.drizzlePaymentForm,
      this.flags,
    );
  }

  /**
   * Packet57-C 'gateways.bank-gateway-presence' (flag OFF,
   * fail-to-Prisma): requireBankGateway existence probe
   * only — id/code + hasCredentials presence boolean in
   * SQL, stored credentials JSON never selected.
   * 'gateways.reads'/'gateways.writes' whole-op legs keep
   * precedence (they return before the probe); the Prisma
   * bankAccount legs below are unchanged. Context-less /
   * flags-unwired stays Prisma; enabled-but-unwired
   * throws (selector, after the entitlement assert).
   */
  private drizzleBankGatewayPresenceSelection() {
    return selectGatewayBankGatewayPresence(
      this.drizzleBankGatewayPresence,
      this.flags,
    );
  }

  /**
   * Packet64-C 'gateways.public-list-presence' (flag OFF,
   * fail-to-Prisma): public storefront/POS list whole-op —
   * enabled surface gateways + paymentOption name + active
   * bank accounts + SQL-side PipraPay-configured boolean,
   * credential values never selected. Context-less /
   * flags-unwired stays Prisma (public-route tenant proof
   * C-P2 still owed before enabling); enabled-but-unwired
   * throws (selector). Provider credential reads and
   * gateway writes stay PINNED on Prisma.
   */
  private drizzlePublicListPresenceSelection() {
    return selectGatewayPublicListPresence(
      this.drizzlePublicListPresence,
      this.flags,
    );
  }

  /**
   * Packet34-A 'payments.settlement-account' (flag OFF;
   * context-less boot seed stays Prisma).
   */
  private async ensureSettlementAccount(gateway: {
    id: string;
    code: string;
    name: string;
    accountId?: string | null;
  }) {
    const selected = selectPaymentsSettlementAccount(
      this.flags,
      this.drizzleDatabase,
    );
    if (selected) {
      return ensureGatewaySettlementAccountSql(
        selected.database,
        selected.tenantId,
        gateway,
      );
    }
    // Packet66-G shadow (OFF): existing-account probe
    // dual-read compare only (id/code/type/flags;
    // credentials never selected); ensure create +
    // gateway mapping below run exactly once on
    // Prisma and are never dual-executed. OFF = no
    // probe query. Context-less boot seed never
    // shadows (tenant requirement).
    const tenantId = getTenantContext()?.tenantId;
    const database = this.drizzleDatabase;
    const spec = gatewaySettlementAccountSpec(gateway);
    const prismaLeg = () =>
      this.prisma.account.findFirst({
        where: { code: spec.code },
        select: {
          id: true,
          code: true,
          type: true,
          isActive: true,
          isGroup: true,
          isSystem: true,
        },
      });
    await shadowReadOrNull(
      this.shadow,
      'payments.settlement-account',
      tenantId,
      prismaLeg,
      database && tenantId
        ? () => findSettlementAccountProbeSql(database, tenantId, gateway)
        : null,
    );
    return ensureGatewaySettlementAccount(this.prisma, gateway);
  }

  private gatewayEntitled(gateway: {
    code: string;
    type?: string | null;
    paymentOptionType?: string | null;
  }): boolean {
    if (!this.featureFlags) return true;
    return this.featureFlags.canUse(gatewayFeatureFor(gateway));
  }

  private assertFeatureEntitled(feature: string | null): void {
    if (feature && this.featureFlags && !this.featureFlags.canUse(feature)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'FEATURE_NOT_INCLUDED',
        feature,
        message: `Feature "${feature}" is not included in your plan`,
      });
    }
  }

  private assertGatewayEntitled(gateway: {
    code: string;
    type?: string | null;
    paymentOptionType?: string | null;
  }): void {
    this.assertFeatureEntitled(gatewayFeatureFor(gateway));
  }

  /** Entitled AND (for PipraPay) configured — customer/staff visibility. */
  private gatewayVisible(gateway: any): boolean {
    return (
      this.gatewayEntitled(gateway) &&
      (gateway.code !== 'piprapay' ||
        // Packet49-C Drizzle leg: configured boolean computed
        // in SQL, credential values never selected.
        (typeof gateway.pipraPayConfigured === 'boolean'
          ? gateway.pipraPayConfigured
          : isPipraPayConfigured(gateway.credentials)))
    );
  }

  /**
   * PaymentOption is tenant-scoped (2026-12-11): every tenant owns
   * its FULL/PARTIAL/COD rows, and the composite FKs require the
   * tenant's row to exist before a gateway/override can reference
   * the type. Idempotent create-only ensure (never overwrites a
   * tenant's enabled/name choices).
   */
  private async ensurePaymentOption(type: PaymentOptionType): Promise<void> {
    const defaults: Record<
      PaymentOptionType,
      { name: string; description: string; sortOrder: number }
    > = {
      [PaymentOptionType.FULL_PAYMENT]: {
        name: 'Full Payment',
        description: 'Pay the full order amount online',
        sortOrder: 1,
      },
      [PaymentOptionType.PARTIAL_PAYMENT]: {
        name: 'Partial Payment',
        description: 'Pay a partial amount online, rest on delivery',
        sortOrder: 2,
      },
      [PaymentOptionType.CASH_ON_DELIVERY]: {
        name: 'Cash on Delivery',
        description: 'Pay in cash when order is delivered',
        sortOrder: 3,
      },
    };
    const def = defaults[type];
    if (!def) return;
    await this.prisma.paymentOption.upsert({
      where: { tenantId_type: tenantCompound({ type }) },
      create: { type, enabled: true, ...def },
      update: {},
    });
  }

  private async ensureAllPaymentOptions(): Promise<void> {
    for (const type of Object.values(PaymentOptionType)) {
      await this.ensurePaymentOption(type);
    }
  }

  async onApplicationBootstrap() {
    try {
      await this.ensureStandardGateways();
    } catch (err) {
      console.error('Failed to auto-seed payment gateways:', err);
    }
  }

  async ensureStandardGateways() {
    // 1. Ensure payment options
    const paymentOptions = [
      {
        type: PaymentOptionType.FULL_PAYMENT,
        name: 'Full Payment',
        description: 'Pay the full order amount online',
        enabled: true,
        sortOrder: 1,
      },
      {
        type: PaymentOptionType.PARTIAL_PAYMENT,
        name: 'Partial Payment',
        description: 'Pay a partial amount online, rest on delivery',
        enabled: true,
        sortOrder: 2,
      },
      {
        type: PaymentOptionType.CASH_ON_DELIVERY,
        name: 'Cash on Delivery',
        description: 'Pay in cash when order is delivered',
        enabled: true,
        sortOrder: 3,
      },
    ];
    for (const opt of paymentOptions) {
      await this.prisma.paymentOption.upsert({
        where: { tenantId_type: tenantCompound({ type: opt.type }) },
        create: opt,
        update: {},
      });
    }

    // 2. Ensure gateways
    const gateways = [
      {
        code: 'cash',
        name: 'Cash',
        type: 'cash',
        paymentOptionType: PaymentOptionType.CASH_ON_DELIVERY,
        enabled: true,
        mode: 'personal',
        phoneNumber: null,
        credentials: {},
        sortOrder: 1,
      },
      {
        code: 'bkash',
        name: 'bKash (Manual)',
        type: 'manual',
        paymentOptionType: PaymentOptionType.FULL_PAYMENT,
        enabled: false,
        mode: 'personal',
        phoneNumber: '01700000000',
        credentials: {},
        sortOrder: 2,
      },
      {
        code: 'nagad',
        name: 'Nagad (Manual)',
        type: 'manual',
        paymentOptionType: PaymentOptionType.FULL_PAYMENT,
        enabled: false,
        mode: 'personal',
        phoneNumber: '01700000001',
        credentials: {},
        sortOrder: 3,
      },
      {
        code: 'rocket',
        name: 'Rocket (Manual)',
        type: 'manual',
        paymentOptionType: PaymentOptionType.FULL_PAYMENT,
        enabled: false,
        mode: 'personal',
        phoneNumber: '01700000002',
        credentials: {},
        sortOrder: 4,
      },
      {
        code: 'upay',
        name: 'Upay (Manual)',
        type: 'manual',
        paymentOptionType: PaymentOptionType.FULL_PAYMENT,
        enabled: false,
        mode: 'personal',
        phoneNumber: null,
        credentials: {},
        sortOrder: 5,
      },
      {
        code: 'cellfin',
        name: 'Cellfin (Manual)',
        type: 'manual',
        paymentOptionType: PaymentOptionType.FULL_PAYMENT,
        enabled: false,
        mode: 'personal',
        phoneNumber: null,
        credentials: {},
        sortOrder: 6,
      },
      {
        code: 'bkash_pgw',
        name: 'bKash PGW (API)',
        type: 'api',
        paymentOptionType: PaymentOptionType.FULL_PAYMENT,
        enabled: false,
        mode: 'sandbox',
        phoneNumber: null,
        credentials: { appKey: '', appSecret: '', username: '', password: '' },
        sortOrder: 7,
      },
      {
        // Bank (manual): same pattern as bKash/Nagad manual — FULL_PAYMENT,
        // disabled until the merchant configures bank accounts + enables it.
        // Receiving accounts live in BankAccount rows, not phoneNumber.
        code: 'bank',
        name: 'Bank (Manual)',
        type: 'manual',
        paymentOptionType: PaymentOptionType.FULL_PAYMENT,
        enabled: false,
        mode: 'personal',
        phoneNumber: null,
        credentials: {},
        sortOrder: 8,
      },
      {
        // PipraPay (API): config-gated — disabled + credential-less
        // until the merchant enters their instance baseUrl + apiKey;
        // hidden from customers while unconfigured (see findAll).
        code: 'piprapay',
        name: 'PipraPay (API)',
        type: 'api',
        paymentOptionType: PaymentOptionType.FULL_PAYMENT,
        enabled: false,
        mode: 'production',
        phoneNumber: null,
        credentials: { baseUrl: '', apiKey: '' },
        sortOrder: 9,
      },
    ];
    for (const g of gateways) {
      await this.prisma.paymentGateway.upsert({
        where: { tenantId_code: tenantCompound({ code: g.code }) },
        create: g,
        update: {},
      });
    }

    // 3. D6: every standard gateway gets its namesake settlement account
    // (created + mapped on first sight; existing accounts and mappings are
    // never overridden). Fail-soft per gateway: a bad row must not stop
    // the app from booting.
    for (const g of gateways) {
      try {
        const row = await this.prisma.paymentGateway.findFirst({
          where: { code: g.code },
          select: { id: true, code: true, name: true, accountId: true },
        });
        if (row) await this.ensureSettlementAccount(row);
      } catch (err) {
        console.error(
          `Failed to ensure settlement account for gateway ${g.code}:`,
          err,
        );
      }
    }
  }

  // ============ PUBLIC: Storefront / POS fetch enabled gateways ============
  // One public list, two surfaces (D6): the default view is the website's;
  // the POS app passes ?surface=pos and gets its own visibility set.
  @Public()
  @Get()
  async findAll(@Query('surface') surface?: string) {
    const isPos = surface === 'pos';
    const surfaceWhere = isPos
      ? { showOnPos: true }
      : { showOnStorefront: true };
    // Packet64-C probe leg (flag OFF = Prisma findMany).
    const presence = this.drizzlePublicListPresenceSelection();
    // Packet65-G shadow (OFF): public-list projection
    // dual-read compare only — Prisma rows are reduced
    // to the presence projection (pipraPayConfigured
    // boolean, credential values never compared/logged)
    // before compare; context-less stays Prisma-only
    // (no tenant, shadowReadOrNull null); gateway
    // writes/credential reads never dual-executed.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzlePublicListPresence;
    const prismaLeg = async (): Promise<any[]> => {
      const rows = await this.prisma.paymentGateway.findMany({
        where: {
          enabled: true,
          ...surfaceWhere,
          // D7 (owner-locked 2026-10-24): PaymentOption.enabled is a
          // STOREFRONT-ONLY flag — it narrows what website customers may
          // pick at checkout and must never hide gateways from the POS.
          ...(isPos ? {} : { paymentOption: { enabled: true } }),
        },
        orderBy: { sortOrder: 'asc' },
        include: {
          paymentOption: true,
          // Customers must see the bank accounts at checkout, like a manual
          // gateway's phoneNumber. Only active accounts are customer-facing.
          bankAccounts: {
            where: { isActive: true },
            orderBy: { sortOrder: 'asc' },
          },
        },
      });
      return rows.map((g: any) => ({
        id: g.id,
        code: g.code,
        name: g.name,
        type: g.type,
        paymentOptionType: g.paymentOptionType,
        paymentOptionName: g.paymentOption?.name ?? g.paymentOptionName,
        enabled: g.enabled,
        mode: g.mode,
        phoneNumber: g.phoneNumber ?? null,
        logoUrl: g.logoUrl ?? null,
        pipraPayConfigured:
          typeof g.pipraPayConfigured === 'boolean'
            ? g.pipraPayConfigured
            : isPipraPayConfigured(g.credentials),
        bankAccounts: (g.bankAccounts ?? []).map(toPublicBankAccount),
      }));
    };
    const gateways: any[] = presence
      ? await presence.repository.findAllPublic(presence.tenantId, isPos)
      : ((await shadowReadOrNull(
          this.shadow,
          'gateways.public-list-presence',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? () => repo.findAllPublic(tenantId, isPos)
            : null,
        )) ?? (await prismaLeg()));
    return gateways
      .filter((g) => this.gatewayVisible(g))
      .map((g) => ({
        id: g.id,
        code: g.code,
        name: g.name,
        type: g.type,
        paymentOptionType: g.paymentOptionType,
        paymentOptionName: g.paymentOption?.name ?? g.paymentOptionName,
        enabled: g.enabled,
        mode: g.mode,
        phoneNumber: g.phoneNumber,
        logoUrl: g.logoUrl,
        bankAccounts: ((g as any).bankAccounts ?? []).map(toPublicBankAccount),
      }));
  }

  // ============ ADMIN: Payment Options CRUD ============
  @Permissions('view_gateways')
  @RequiresFeature('admin_payments')
  @Get('options')
  async findAllOptions() {
    // Self-heal tenants provisioned before all three options were
    // seeded per tenant; RLS scopes the list to this tenant only.
    await this.ensureAllPaymentOptions();
    const drizzle = this.drizzleRead();
    const options: any[] = drizzle
      ? await drizzle.repository.findAllOptions(drizzle.tenantId)
      : await this.prisma.paymentOption.findMany({
          orderBy: { sortOrder: 'asc' },
          include: {
            gateways: {
              orderBy: { sortOrder: 'asc' },
              include: {
                account: {
                  select: { id: true, code: true, name: true, type: true },
                },
              },
            },
          },
        });
    // SECURITY (2026-10-27): the nested gateways include used to return raw
    // credential VALUES — Prisma include without select returns every scalar
    // field, including the credentials JSON. F8 (2026-10-25) masked the
    // gateway routes but missed this options endpoint, and the admin
    // gateway settings page builds its edit form from THIS response, so a
    // stored App Key rendered populated here even on the masked backend.
    // Same keys-only shape as findAllAdmin; blank=keep is preserved by the
    // upsert merge (blank/absent keys never wipe stored secrets).
    return options
      .filter((o) => {
        const feature = paymentOptionFeatureFor(o.type);
        return (
          !feature || !this.featureFlags || this.featureFlags.canUse(feature)
        );
      })
      .map((o) => ({
        ...o,
        gateways: o.gateways
          .filter((g: any) => this.gatewayEntitled(g))
          .map((g: any) => {
            const { credentials, credentialKeys: precomputedKeys, ...rest } = g;
            return {
              ...rest,
              // Drizzle path: keys precomputed in SQL, values never selected.
              credentialKeys:
                precomputedKeys ??
                (credentials && typeof credentials === 'object'
                  ? Object.entries(credentials as Record<string, unknown>)
                      .filter(
                        ([, v]) =>
                          (typeof v === 'string' && v.trim() !== '') ||
                          (typeof v !== 'string' &&
                            v !== null &&
                            v !== undefined),
                      )
                      .map(([k]) => k)
                  : []),
            };
          }),
      }));
  }

  @Permissions('edit_gateways')
  @RequiresFeature('admin_payments')
  @Put('options/:type')
  async upsertOption(@Param('type') type: PaymentOptionType, @Body() dto: any) {
    const validTypes = Object.values(PaymentOptionType);
    if (!validTypes.includes(type))
      throw new BadRequestException(`Invalid payment option type: "${type}"`);
    this.assertFeatureEntitled(paymentOptionFeatureFor(type));
    const displayNames: Record<string, string> = {
      FULL_PAYMENT: 'Full Payment',
      PARTIAL_PAYMENT: 'Partial Payment',
      CASH_ON_DELIVERY: 'Cash on Delivery',
    };
    // Allowlist writable fields: spreading the raw dto let a caller
    // mass-assign id/type/tenantId. The row is this tenant's only
    // (tenantCompound + RLS), so toggling `enabled` can no longer
    // change checkout for every tenant.
    const data: {
      name?: string;
      description?: string | null;
      enabled?: boolean;
      sortOrder?: number;
    } = {};
    if (typeof dto?.name === 'string') data.name = dto.name;
    if (dto?.description === null || typeof dto?.description === 'string')
      data.description = dto.description;
    if (typeof dto?.enabled === 'boolean') data.enabled = dto.enabled;
    if (typeof dto?.sortOrder === 'number') data.sortOrder = dto.sortOrder;
    const drizzle = this.drizzleWrite();
    if (drizzle)
      return drizzle.repository.upsertOption(
        drizzle.tenantId,
        type,
        data,
        displayNames[type] || type,
      );
    return this.prisma.paymentOption.upsert({
      where: { tenantId_type: tenantCompound({ type }) },
      create: { type, name: displayNames[type] || type, ...data },
      update: data,
    });
  }

  // ============ ADMIN: Payment Gateways CRUD ============
  @Permissions('view_gateways')
  @RequiresFeature('admin_payments')
  @Get('admin')
  async findAllAdmin(@Query('optionType') optionType?: string) {
    const where = optionType
      ? { paymentOptionType: optionType as PaymentOptionType }
      : {};
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return this.maskAdminGateways(
        await drizzle.repository.findAllAdmin(drizzle.tenantId, optionType),
      );
    }
    // Packet53-G shadow (OFF): masked admin shape only —
    // credential VALUES are stripped before compare, never
    // dual-read; writes/credential merge never dual-execute.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaRead = async () =>
      this.maskAdminGateways(
        await this.prisma.paymentGateway.findMany({
          where,
          orderBy: [{ paymentOptionType: 'asc' }, { sortOrder: 'asc' }],
          include: {
            paymentOption: true,
            account: {
              select: { id: true, code: true, name: true, type: true },
            },
            // Admin manages all accounts, including inactive ones.
            bankAccounts: { orderBy: { sortOrder: 'asc' } },
          },
        }),
      );
    return (
      (await shadowReadOrNull(
        this.shadow,
        'gateways.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () =>
              this.maskAdminGateways(
                await repo.findAllAdmin(tenantId, optionType),
              )
          : null,
      )) ?? prismaRead()
    );
  }

  /** Masked admin gateway shape (credentialKeys only, no values). */
  private maskAdminGateways(gateways: any[]) {
    return gateways
      .filter((g) => this.gatewayEntitled(g))
      .map((g) => ({
        id: g.id,
        code: g.code,
        name: g.name,
        type: g.type,
        paymentOptionType: g.paymentOptionType,
        paymentOptionName: g.paymentOption?.name,
        paymentOptionEnabled: g.paymentOption?.enabled,
        enabled: g.enabled,
        showOnStorefront: g.showOnStorefront,
        showOnAdmin: g.showOnAdmin,
        showOnPos: g.showOnPos,
        logoUrl: g.logoUrl,
        mode: g.mode,
        phoneNumber: g.phoneNumber,
        accountId: g.accountId,
        account: g.account,
        // SECURITY (2026-10-25): never return credential VALUES from a
        // list endpoint — only which keys are set. Editing is blank=keep
        // (see upsertGateway merge below); no endpoint reveals values.
        credentialKeys:
          g.credentialKeys ??
          (g.credentials && typeof g.credentials === 'object'
            ? Object.entries(g.credentials as Record<string, unknown>)
                .filter(
                  ([, v]) =>
                    (typeof v === 'string' && v.trim() !== '') ||
                    (typeof v !== 'string' && v !== null && v !== undefined),
                )
                .map(([k]) => k)
            : []),
        sortOrder: g.sortOrder,
        bankAccounts: ((g as any).bankAccounts ?? []).map(toPublicBankAccount),
        // D (owner-locked): tri-state overrides — null = use global default.
        staffAutoVerifiedOverride: g.staffAutoVerifiedOverride,
        editAllowedOverride: g.editAllowedOverride,
      }));
  }

  // ============ STAFF-SAFE: Payment-form gateway list (D17) ============
  // Every role that may record a payment (superadmin/admin/employee) needs
  // the selectable gateway set — but GET /gateways/admin is admin-only
  // (it exposes admin settings/overrides), so staff use this endpoint.
  // This endpoint returns ONLY the
  // fields a payment form selects on; it never returns credentials or
  // settings overrides. The client keeps the D6/D7 filtering (enabled +
  // showOnAdmin for new selections, enabled set for history), so the
  // server returns the whole enabled set with each gateway's mapped
  // settlement account embedded — the form no longer needs the
  // admin-only /accounts/tree call either.
  // Placed before @Get(':code') so 'payment-form' is never captured as a code.
  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_payments')
  @Get('payment-form')
  async findAllForPaymentForm() {
    // Packet49-C (flag OFF): flag ON reads presence-only SQL
    // so credential values are never selected; flag OFF is
    // the exact Prisma include leg below.
    const presence = this.drizzlePaymentFormPresence();
    // Packet56-G shadow (OFF): presence-only dual-read compare
    // (Prisma leg projected to the payment-form row shape with
    // pipraPayConfigured boolean; credential values never
    // compared); gateway writes never dual-executed.
    const prismaLeg = async (): Promise<PaymentFormGatewayRow[]> => {
      const rows = await this.prisma.paymentGateway.findMany({
        where: { enabled: true },
        orderBy: [{ paymentOptionType: 'asc' }, { sortOrder: 'asc' }],
        include: {
          account: {
            select: {
              id: true,
              code: true,
              name: true,
              type: true,
              isActive: true,
            },
          },
        },
      });
      return rows.map((g) => ({
        id: g.id,
        code: g.code,
        name: g.name,
        type: g.type,
        paymentOptionType: g.paymentOptionType,
        enabled: g.enabled,
        showOnAdmin: g.showOnAdmin,
        logoUrl: g.logoUrl,
        phoneNumber: g.phoneNumber,
        accountId: g.accountId,
        pipraPayConfigured: isPipraPayConfigured(g.credentials),
        account: g.account
          ? { ...g.account, type: g.account.type as string }
          : null,
      }));
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzlePaymentForm;
    const gateways: any[] = presence
      ? await presence.repository.findAllForPaymentForm(presence.tenantId)
      : ((await shadowReadOrNull(
          this.shadow,
          'gateways.payment-form-presence',
          tenantId,
          prismaLeg,
          repo && tenantId ? () => repo.findAllForPaymentForm(tenantId) : null,
        )) ?? (await prismaLeg()));
    return gateways
      .filter((g) => this.gatewayVisible(g))
      .map((g) => ({
        id: g.id,
        code: g.code,
        name: g.name,
        type: g.type,
        paymentOptionType: g.paymentOptionType,
        enabled: g.enabled,
        showOnAdmin: g.showOnAdmin,
        logoUrl: g.logoUrl,
        phoneNumber: g.phoneNumber,
        accountId: g.accountId,
        // A deactivated mapped account reads as unmapped here — the same
        // stale-mapping warning the form used to derive from the account
        // tree, without needing that admin-only call.
        account:
          g.account && g.account.isActive !== false
            ? {
                id: g.account.id,
                code: g.account.code,
                name: g.account.name,
                type: g.account.type,
              }
            : null,
      }));
  }

  @Permissions('create_gateways')
  @RequiresFeature('admin_payments')
  @Post()
  async createGateway(@Body() dto: any) {
    this.assertGatewayEntitled({
      code: String(dto.code ?? ''),
      type: dto.type,
      paymentOptionType: dto.paymentOptionType,
    });
    const phoneNumber = dto.phoneNumber
      ? normalizePhone(dto.phoneNumber)
      : null;
    const credentialMerge = this.drizzleCredentialMerge();
    if (credentialMerge) {
      return credentialMerge.repository.createGateway(
        credentialMerge.tenantId,
        dto.code,
        { ...dto, phoneNumber, credentials: encryptGatewayCredentials(dto.credentials) },
      );
    }
    const accountId = await normalizeAccountId(
      this.prisma,
      dto.accountId,
      'Settlement account',
    );
    await this.ensurePaymentOption(dto.paymentOptionType);
    const created = await this.prisma.paymentGateway.create({
      data: {
        code: dto.code,
        name: dto.name,
        type: dto.type,
        paymentOptionType: dto.paymentOptionType,
        enabled: dto.enabled ?? false,
        showOnStorefront: dto.showOnStorefront !== false,
        showOnAdmin: dto.showOnAdmin !== false,
        showOnPos: dto.showOnPos !== false,
        logoUrl: dto.logoUrl || null,
        mode: dto.mode || 'personal',
        phoneNumber,
        accountId: accountId ?? null,
        credentials: encryptGatewayCredentials(dto.credentials) as any,
        sortOrder: dto.sortOrder || 0,
      },
    });
    // D6: a gateway created without a chosen account gets its namesake
    // account auto-created + mapped (owner-locked, custom gateways too).
    // SECURITY (2026-10-25): create responses are masked like the list.
    const maskCreated = (row: any) => {
      const { credentials, ...rest } = row;
      return {
        ...rest,
        credentialKeys:
          credentials && typeof credentials === 'object'
            ? Object.keys(credentials as Record<string, unknown>)
            : [],
      };
    };
    if (!created.accountId) {
      const ensured = await this.ensureSettlementAccount(created);
      if (ensured.mapped)
        return maskCreated({ ...created, accountId: ensured.accountId });
    }
    return maskCreated(created);
  }

  @Permissions('edit_gateways')
  @RequiresFeature('admin_payments')
  @Put(':code')
  async upsertGateway(@Param('code') code: string, @Body() dto: any) {
    this.assertGatewayEntitled({
      code,
      type: dto.type,
      paymentOptionType: dto.paymentOptionType,
    });
    const phoneNumber = dto.phoneNumber
      ? normalizePhone(dto.phoneNumber)
      : null;
    const credentialMerge = this.drizzleCredentialMerge();
    if (credentialMerge) {
      return credentialMerge.repository.upsertGateway(
        credentialMerge.tenantId,
        code,
        { ...dto, phoneNumber, credentials: encryptGatewayCredentials(dto.credentials) },
      );
    }
    // Part 1: settlement account is optional. Present-and-null clears it;
    // absent leaves the existing mapping untouched. A supplied id must be an
    // active, non-group asset leaf.
    const accountId = await normalizeAccountId(
      this.prisma,
      dto.accountId,
      'Settlement account',
    );
    // D: tri-state overrides — only touched when the key is present, so
    // existing callers that never send them can't silently clear them.
    const overrideUpdate: Record<string, boolean | null> = {};
    if ('staffAutoVerifiedOverride' in dto) {
      overrideUpdate.staffAutoVerifiedOverride =
        dto.staffAutoVerifiedOverride === null
          ? null
          : dto.staffAutoVerifiedOverride === true;
    }
    if ('editAllowedOverride' in dto) {
      overrideUpdate.editAllowedOverride =
        dto.editAllowedOverride === null
          ? null
          : dto.editAllowedOverride === true;
    }
    // D6: surface flags + logo — same present-key discipline as the
    // overrides: an absent key leaves the stored value untouched.
    const surfaceUpdate: Record<string, boolean | string | null> = {};
    for (const key of [
      'showOnStorefront',
      'showOnAdmin',
      'showOnPos',
    ] as const) {
      if (key in dto) surfaceUpdate[key] = dto[key] === true;
    }
    if ('logoUrl' in dto) surfaceUpdate.logoUrl = dto.logoUrl || null;
    await this.ensurePaymentOption(dto.paymentOptionType);
    const existing = await this.prisma.paymentGateway.findFirst({
      where: { code },
      select: { id: true, credentials: true },
    });
    // SECURITY (2026-10-25): credentials merge, blank=keep. The list no
    // longer returns values, so the admin form sends blank for unchanged
    // secrets — and the enable-toggle save sends credentials: {} — and
    // neither may wipe stored secrets. Only non-empty supplied values
    // overwrite; absent/empty keys keep the stored value.
    const existingCreds =
      existing?.credentials && typeof existing.credentials === 'object'
        ? (existing.credentials as Record<string, unknown>)
        : {};
    const suppliedCreds =
      dto.credentials && typeof dto.credentials === 'object'
        ? (dto.credentials as Record<string, unknown>)
        : {};
    const mergedCreds = { ...existingCreds };
    for (const [k, v] of Object.entries(suppliedCreds)) {
      if (
        typeof v === 'string' ? v.trim() !== '' : v !== null && v !== undefined
      ) {
        mergedCreds[k] = v;
      }
    }
    const saved = await this.prisma.paymentGateway.upsert({
      where: { tenantId_code: tenantCompound({ code }) },
      create: {
        code,
        name: dto.name,
        type: dto.type,
        paymentOptionType: dto.paymentOptionType,
        enabled: dto.enabled ?? false,
        showOnStorefront: dto.showOnStorefront !== false,
        showOnAdmin: dto.showOnAdmin !== false,
        showOnPos: dto.showOnPos !== false,
        logoUrl: dto.logoUrl || null,
        mode: dto.mode || 'personal',
        phoneNumber,
        accountId: accountId ?? null,
        credentials: encryptGatewayCredentials(mergedCreds) as any,
        sortOrder: dto.sortOrder || 0,
        ...overrideUpdate,
      },
      update: {
        name: dto.name,
        type: dto.type,
        paymentOptionType: dto.paymentOptionType,
        enabled: dto.enabled,
        mode: dto.mode,
        phoneNumber,
        ...(accountId !== undefined ? { accountId } : {}),
        credentials: encryptGatewayCredentials(mergedCreds) as any,
        sortOrder: dto.sortOrder,
        ...overrideUpdate,
        ...surfaceUpdate,
      },
    });
    // D6: only a genuinely NEW gateway (this call created it) with no
    // chosen account gets the auto-created namesake account. Updates —
    // including a deliberate mapping clear — are never re-mapped.
    // SECURITY (2026-10-25): upsert responses are masked like the list.
    const maskSaved = (row: any) => {
      const { credentials, ...rest } = row;
      return {
        ...rest,
        credentialKeys:
          credentials && typeof credentials === 'object'
            ? Object.entries(credentials as Record<string, unknown>)
                .filter(
                  ([, v]) =>
                    (typeof v === 'string' && v.trim() !== '') ||
                    (typeof v !== 'string' && v !== null && v !== undefined),
                )
                .map(([k]) => k)
            : [],
      };
    };
    if (!existing && !saved.accountId) {
      const ensured = await this.ensureSettlementAccount(saved);
      if (ensured.mapped)
        return maskSaved({ ...saved, accountId: ensured.accountId });
    }
    return maskSaved(saved);
  }

  // ============ ADMIN: Product Payment Option Overrides ============
  @Permissions('view_gateways')
  @RequiresFeature('admin_payments')
  @Get('product-overrides/:productId')
  async findProductOverrides(@Param('productId') productId: string) {
    const drizzle = this.drizzleRead();
    if (drizzle)
      return drizzle.repository.findProductOverrides(
        drizzle.tenantId,
        productId,
      );
    // Packet53-G shadow (OFF): override reads only.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaRead = (): Promise<any[]> =>
      this.prisma.productPaymentOption.findMany({
        where: { productId },
        include: { paymentOption: true },
      });
    return (
      (await shadowReadOrNull(
        this.shadow,
        'gateways.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? () => repo.findProductOverrides(tenantId, productId)
          : null,
      )) ?? prismaRead()
    );
  }

  @Permissions('edit_gateways')
  @RequiresFeature('admin_payments')
  @Put('product-overrides/:productId/:type')
  async upsertProductOverride(
    @Param('productId') productId: string,
    @Param('type') type: PaymentOptionType,
    @Body()
    dto: {
      enabled: boolean;
      partialFixedAmount?: number;
      partialPercentage?: number;
    },
  ) {
    this.assertFeatureEntitled(paymentOptionFeatureFor(type));
    const drizzle = this.drizzleWrite();
    if (drizzle)
      return drizzle.repository.upsertOverride(
        drizzle.tenantId,
        'product',
        productId,
        type,
        dto,
      );
    await this.ensurePaymentOption(type);
    return this.prisma.productPaymentOption.upsert({
      where: {
        productId_comboId_paymentOptionType: {
          productId,
          comboId: null as any,
          paymentOptionType: type,
        },
      },
      create: {
        productId,
        comboId: null as any,
        paymentOptionType: type,
        ...dto,
      },
      update: dto,
    });
  }

  @Permissions('delete_gateways')
  @RequiresFeature('admin_payments')
  @Delete('product-overrides/:productId/:type')
  async deleteProductOverride(
    @Param('productId') productId: string,
    @Param('type') type: PaymentOptionType,
  ) {
    this.assertFeatureEntitled(paymentOptionFeatureFor(type));
    const drizzle = this.drizzleWrite();
    try {
      if (drizzle)
        return await drizzle.repository.deleteOverride(
          drizzle.tenantId,
          'product',
          productId,
          type,
        );
      return await this.prisma.productPaymentOption.delete({
        where: {
          productId_comboId_paymentOptionType: {
            productId,
            comboId: null as any,
            paymentOptionType: type,
          },
        },
      });
    } catch (err) {
      if (
        (err instanceof Prisma.PrismaClientKnownRequestError ||
          (err as { code?: string })?.code === 'P2025') &&
        (err as { code?: string }).code === 'P2025'
      )
        throw new NotFoundException(
          `Product override not found for product ${productId}, type ${type}`,
        );
      throw err;
    }
  }

  // ============ ADMIN: Combo Payment Option Overrides ============
  @Permissions('view_gateways')
  @RequiresFeature('admin_payments')
  @Get('combo-overrides/:comboId')
  async findComboOverrides(@Param('comboId') comboId: string) {
    const drizzle = this.drizzleRead();
    if (drizzle)
      return drizzle.repository.findComboOverrides(drizzle.tenantId, comboId);
    return this.prisma.productPaymentOption.findMany({
      where: { comboId },
      include: { paymentOption: true },
    });
  }

  @Permissions('edit_gateways')
  @RequiresFeature('admin_payments')
  @Put('combo-overrides/:comboId/:type')
  async upsertComboOverride(
    @Param('comboId') comboId: string,
    @Param('type') type: PaymentOptionType,
    @Body()
    dto: {
      enabled: boolean;
      partialFixedAmount?: number;
      partialPercentage?: number;
    },
  ) {
    this.assertFeatureEntitled(paymentOptionFeatureFor(type));
    const drizzle = this.drizzleWrite();
    if (drizzle)
      return drizzle.repository.upsertOverride(
        drizzle.tenantId,
        'combo',
        comboId,
        type,
        dto,
      );
    await this.ensurePaymentOption(type);
    return this.prisma.productPaymentOption.upsert({
      where: {
        productId_comboId_paymentOptionType: {
          productId: null as any,
          comboId,
          paymentOptionType: type,
        },
      },
      create: {
        productId: null as any,
        comboId,
        paymentOptionType: type,
        ...dto,
      },
      update: dto,
    });
  }

  @Permissions('delete_gateways')
  @RequiresFeature('admin_payments')
  @Delete('combo-overrides/:comboId/:type')
  async deleteComboOverride(
    @Param('comboId') comboId: string,
    @Param('type') type: PaymentOptionType,
  ) {
    this.assertFeatureEntitled(paymentOptionFeatureFor(type));
    const drizzle = this.drizzleWrite();
    try {
      if (drizzle)
        return await drizzle.repository.deleteOverride(
          drizzle.tenantId,
          'combo',
          comboId,
          type,
        );
      return await this.prisma.productPaymentOption.delete({
        where: {
          productId_comboId_paymentOptionType: {
            productId: null as any,
            comboId,
            paymentOptionType: type,
          },
        },
      });
    } catch (err) {
      if (
        (err instanceof Prisma.PrismaClientKnownRequestError ||
          (err as { code?: string })?.code === 'P2025') &&
        (err as { code?: string }).code === 'P2025'
      )
        throw new NotFoundException(
          `Combo override not found for combo ${comboId}, type ${type}`,
        );
      throw err;
    }
  }

  // ============ ADMIN: Bank (manual) gateway accounts ============
  // Placed before @Get(':code') so 'bank-accounts' is never captured as
  // a gateway code (same reason as the payment-form route above).
  // Bank accounts are NPSB payment instructions, not secrets: the GET
  // responses return every field, mirroring a manual gateway's
  // phoneNumber. Writes reuse the gateway settings permissions — no new
  // permission key: managing accounts is part of managing gateways.
  private async requireBankGateway(): Promise<{ id: string }> {
    this.assertGatewayEntitled({ code: 'bank', type: 'manual' });
    // Packet57-C probe leg (flag OFF = exact Prisma findFirst).
    const presence = this.drizzleBankGatewayPresenceSelection();
    // Packet58-G shadow (OFF): id/code/hasCredentials presence
    // dual-read compare (Prisma leg projected/redacted before
    // compare, stored credentials never compared);
    // bank-account/credential writes never dual-executed.
    const prismaLeg = async () => {
      const row = await this.prisma.paymentGateway.findFirst({
        where: { code: 'bank' },
      });
      if (!row) return null;
      const credentials =
        row.credentials && typeof row.credentials === 'object'
          ? (row.credentials as Record<string, unknown>)
          : {};
      return {
        id: row.id,
        code: row.code,
        hasCredentials: Object.values(credentials).some(
          (value) =>
            (typeof value === 'string' && value.trim() !== '') ||
            (value !== null && typeof value !== 'string'),
        ),
      };
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleBankGatewayPresence;
    const gateway = presence
      ? await presence.repository.findBankGatewayExistence(presence.tenantId)
      : ((await shadowReadOrNull(
          this.shadow,
          'gateways.bank-gateway-presence',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? () => repo.findBankGatewayExistence(tenantId)
            : null,
        )) ?? (await prismaLeg()));
    if (!gateway)
      throw new NotFoundException(
        'Bank gateway is not configured yet (run the gateway seed)',
      );
    return gateway;
  }

  @Permissions('view_gateways')
  @RequiresFeature('admin_payments')
  @Get('bank-accounts')
  async findAllBankAccounts() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      // Entitlement assert mirrors requireBankGateway; existence
      // check selects id only (never credentials).
      this.assertGatewayEntitled({ code: 'bank', type: 'manual' });
      const accounts = await drizzle.repository.findAllBankAccounts(
        drizzle.tenantId,
      );
      if (!accounts)
        throw new NotFoundException(
          'Bank gateway is not configured yet (run the gateway seed)',
        );
      return accounts.map(toPublicBankAccount);
    }
    const gateway = await this.requireBankGateway();
    const accounts = await this.prisma.bankAccount.findMany({
      where: { gatewayId: gateway.id },
      orderBy: { sortOrder: 'asc' },
    });
    return accounts.map(toPublicBankAccount);
  }

  @Permissions('edit_gateways')
  @RequiresFeature('admin_payments')
  @Post('bank-accounts')
  async createBankAccount(@Body() dto: CreateBankAccountDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      // Entitlement assert mirrors requireBankGateway; the
      // repository folds gateway existence (id only) + insert
      // into one tx, never selecting credentials.
      this.assertGatewayEntitled({ code: 'bank', type: 'manual' });
      const created = await drizzle.repository.createBankAccount(
        drizzle.tenantId,
        dto,
      );
      return toPublicBankAccount(created);
    }
    const gateway = await this.requireBankGateway();
    const created = await this.prisma.bankAccount.create({
      data: {
        gatewayId: gateway.id,
        bankName: dto.bankName,
        accountHolderName: dto.accountHolderName,
        accountNumber: dto.accountNumber,
        branchName: dto.branchName,
        routingNumber: dto.routingNumber,
        accountType: dto.accountType,
        isActive: dto.isActive ?? true,
        sortOrder: dto.sortOrder ?? 0,
      },
    });
    return toPublicBankAccount(created);
  }

  @Permissions('edit_gateways')
  @RequiresFeature('admin_payments')
  @Put('bank-accounts/:id')
  async updateBankAccount(
    @Param('id') id: string,
    @Body() dto: UpdateBankAccountDto,
  ) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      this.assertGatewayEntitled({ code: 'bank', type: 'manual' });
      const updated = await drizzle.repository.updateBankAccount(
        drizzle.tenantId,
        id,
        dto,
      );
      return toPublicBankAccount(updated);
    }
    const gateway = await this.requireBankGateway();
    // Prisma update/delete take a unique filter only, so scope the row to
    // this gateway with a lookup first (404 when it belongs elsewhere).
    const existing = await this.prisma.bankAccount.findFirst({
      where: { id, gatewayId: gateway.id },
    });
    if (!existing)
      throw new NotFoundException(`Bank account "${id}" not found`);
    try {
      const updated = await this.prisma.bankAccount.update({
        where: { id },
        data: {
          ...(dto.bankName !== undefined ? { bankName: dto.bankName } : {}),
          ...(dto.accountHolderName !== undefined
            ? { accountHolderName: dto.accountHolderName }
            : {}),
          ...(dto.accountNumber !== undefined
            ? { accountNumber: dto.accountNumber }
            : {}),
          ...(dto.branchName !== undefined
            ? { branchName: dto.branchName }
            : {}),
          ...(dto.routingNumber !== undefined
            ? { routingNumber: dto.routingNumber }
            : {}),
          ...(dto.accountType !== undefined
            ? { accountType: dto.accountType }
            : {}),
          ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
          ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        },
      });
      return toPublicBankAccount(updated);
    } catch (err) {
      if (
        (err instanceof Prisma.PrismaClientKnownRequestError ||
          (err as { code?: string })?.code === 'P2025') &&
        (err as { code?: string }).code === 'P2025'
      )
        throw new NotFoundException(`Bank account "${id}" not found`);
      throw err;
    }
  }

  @Permissions('edit_gateways')
  @RequiresFeature('admin_payments')
  @Delete('bank-accounts/:id')
  async deleteBankAccount(@Param('id') id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      this.assertGatewayEntitled({ code: 'bank', type: 'manual' });
      await drizzle.repository.deleteBankAccount(drizzle.tenantId, id);
      return { deleted: true };
    }
    const gateway = await this.requireBankGateway();
    const existing = await this.prisma.bankAccount.findFirst({
      where: { id, gatewayId: gateway.id },
    });
    if (!existing)
      throw new NotFoundException(`Bank account "${id}" not found`);
    await this.prisma.bankAccount.delete({ where: { id } });
    return { deleted: true };
  }

  @Permissions('view_gateways')
  @RequiresFeature('admin_payments')
  @Get(':code')
  async findOne(@Param('code') code: string) {
    const drizzle = this.drizzleRead();
    const gateway: any = drizzle
      ? await drizzle.repository.findOneByCode(drizzle.tenantId, code)
      : await this.prisma.paymentGateway.findFirst({
          where: { code },
          include: { bankAccounts: { orderBy: { sortOrder: 'asc' } } },
        });
    if (!gateway) throw new NotFoundException(`Gateway "${code}" not found`);
    this.assertGatewayEntitled(gateway);
    // SECURITY (2026-10-25): same masking as the list — no endpoint
    // returns credential values anymore (see findAllAdmin note).
    const {
      credentials,
      bankAccounts,
      credentialKeys: precomputedKeys,
      ...rest
    } = gateway as any;
    return {
      ...rest,
      bankAccounts: (bankAccounts ?? []).map(toPublicBankAccount),
      credentialKeys:
        precomputedKeys ??
        (credentials && typeof credentials === 'object'
          ? Object.entries(credentials as Record<string, unknown>)
              .filter(
                ([, v]) =>
                  (typeof v === 'string' && v.trim() !== '') ||
                  (typeof v !== 'string' && v !== null && v !== undefined),
              )
              .map(([k]) => k)
          : []),
    };
  }
}
