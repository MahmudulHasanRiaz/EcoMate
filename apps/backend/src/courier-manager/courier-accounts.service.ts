import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  Inject,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { EncryptionService } from '../common/utils/encryption';
import { TenantEntitlementsService } from '../tenancy/tenant-entitlements.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  CourierManagerDrizzleRepository,
  selectCourierManagerDrizzle,
} from './courier-manager-drizzle.repository';
import {
  CourierSecretAccountsDrizzleRepository,
  selectCourierSecretAccounts,
  type SecretAccountPatch,
} from './courier-secret-accounts-drizzle.repository';

/**
 * Multiple Courier Accounts (Boss, 2026-12-09) — backend slice.
 *
 * Spec, as implemented here:
 * - Feature-gated add-on: WITHOUT the feature a tenant holds ONE account per
 *   courier and that account is the default. WITH it, several credential
 *   groups per courier, the default per courier is changeable, every account
 *   has a name (label), and the per-courier count cap is package-configurable.
 * - No manual override at send: dispatch resolves the account from the
 *   order's sales-channel assignment (see resolveForOrder precedence below);
 *   an unassigned channel uses the courier's default account. Booking-record
 *   resolution (Dispatch.credentialSetId) stays for tracking/status/webhooks.
 * - Channel assignment covers websites/stores, showrooms, call centers and
 *   messaging entities: one channel -> one account per courier. Assigning a
 *   channel may carry a separate Store/Shop ID; without one the account's
 *   default Store/Shop ID is used. Steadfast has no Store/Shop ID.
 * - The default account cannot be deleted or disabled while other accounts
 *   exist — make another account default first. (A sole account may be
 *   deleted/disabled: that simply un-configures the courier.)
 * - Settlement is per account: Dispatch.credentialSetId tags the booking
 *   account and Dispatch.courierStoreShopId the Store/Shop ID used.
 *
 * Feature / limit hook: the feature key and limit key below are read through
 * the existing entitlements mechanism (TenantEntitlementsService.canUse /
 * getLimits — the same registry snapshot @RequiresFeature and TenantLimits
 * use). Canonical keys (packaging slice, feature catalogue
 * packages/shared-types/src/feature-catalogue.ts + limits.ts):
 * 'multiple_courier_accounts' + 'courier_accounts_per_courier'. Callers/tests
 * may also pass explicit { featureEnabled, limit } overrides to
 * createAccount.
 *
 * Legacy fallback: while a courier has NO accounts, the single legacy
 * CourierCredentials row is the default conceptually (accountId null,
 * isLegacy true). Legacy plaintext is never copied into an encrypted column.
 */
export const MULTIPLE_COURIER_ACCOUNTS_FEATURE = 'multiple_courier_accounts';
export const COURIER_ACCOUNTS_LIMIT_KEY = 'courier_accounts_per_courier';

export const COURIER_ACCOUNT_COURIERS = [
  'steadfast',
  'pathao',
  'redx',
  'carrybee',
] as const;
export type CourierAccountCourier =
  (typeof COURIER_ACCOUNT_COURIERS)[number];

export const COURIER_CHANNEL_KINDS = [
  'website',
  'showroom',
  'call_center',
  'messaging',
] as const;
export type CourierChannelKind = (typeof COURIER_CHANNEL_KINDS)[number];

/** Credential fields an account may carry (all stored encrypted as one JSON). */
export const COURIER_CREDENTIAL_FIELDS = [
  'apiKey',
  'secretKey',
  'username',
  'password',
  'clientId',
  'clientSecret',
  'clientContext',
  'storeId',
  'shopId',
  'pickupStoreId',
  'webhookSecret',
  'pathaoIntegrationSecret',
] as const;

export interface CourierAccountMeta {
  id: string;
  courier: string;
  /** Account name (Boss: account name for all couriers). */
  label: string;
  enabled: boolean;
  mode: string;
  isDefault: boolean;
  /** Which credential fields are set — values NEVER leave the server here. */
  fieldsPresent: string[];
  hasStoreShopId: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface CourierChannelAssignmentView {
  id: string;
  courier: string;
  accountId: string;
  channelKind: string;
  channelRefId: string;
  channelName: string | null;
  separateStoreShopId: string | null;
  createdAt?: unknown;
  updatedAt?: unknown;
}

/**
 * One assignable sales channel for the settings picker
 * (GET /couriers/channel-options?courier=). `id` is exactly the
 * channelRefId an assignment must store so dispatch resolution matches:
 * Store.id for external websites, the 'native' sentinel for the native
 * storefront (orderChannelCandidates), Warehouse.id for showrooms, and
 * SalesChannelEntity.id for messaging / call-center entities.
 * assignedAccountId/Name are per-courier (null when no courier is given
 * or the channel is unassigned for that courier).
 */
export interface CourierChannelOptionView {
  id: string;
  kind: CourierChannelKind;
  name: string;
  assignedAccountId: string | null;
  assignedAccountName: string | null;
  assignmentId: string | null;
}

export interface ResolvedCourierAccount {
  courier: string;
  /** CourierCredentialSet id, or null for the legacy single row. */
  accountId: string | null;
  label: string;
  isDefault: boolean;
  isLegacy: boolean;
  enabled: boolean;
  mode: string;
  /** Decrypted credential fields (server-side only). */
  credentials: Record<string, string>;
  /**
   * Store/Shop ID to send: the assignment's separate ID when set, else the
   * account default (Pathao/Carrybee storeId, RedX shopId/pickupStoreId).
   * Null for Steadfast and when none is configured.
   */
  storeShopId: string | null;
  /** How the account was chosen: 'channel' | 'default' | 'legacy' | 'record'. */
  via: 'channel' | 'default' | 'legacy' | 'record';
  assignmentId: string | null;
  channelKind: string | null;
  channelRefId: string | null;
}

export interface OrderChannelCandidate {
  kind: CourierChannelKind;
  /** Assignment channelRefId values that match this candidate. */
  refs: string[];
  /** Assignment channelName values that match (orders carry entity names). */
  names: string[];
}

const MESSAGING_LEGACY_CHANNELS = new Set([
  'FACEBOOK',
  'INSTAGRAM',
  'TIKTOK',
  'MESSENGER',
  'WHATSAPP',
  'THREADS',
]);

function cleanString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * Order -> channel candidates, in resolution precedence (first assignment
 * match wins; no match -> the courier's default account):
 *
 * 1. showroom   — Order.showroomId (Warehouse type=showroom, POS sales);
 *                 a POS order without showroomId still matches by the
 *                 showroom NAME in channelEntity/sourceEntity.
 * 2. website    — Order.storeId (connected external store: Woo/Shopify/
 *                 custom website); the native storefront matches the
 *                 sentinel ref 'native' or its hostname (channelEntity is
 *                 the storefront hostname for WEBSITE orders).
 * 3. messaging / call_center — Order.channel MESSAGING / PHONE_CALL (legacy
 *                 salesChannel platform names / CALL likewise). Orders only
 *                 carry the entity NAME (channelEntity/sourceEntity), so an
 *                 assignment matches by channelName snapshot, by ref equal
 *                 to that name, or — resolved in the service — by
 *                 SalesChannelEntity id -> its current name.
 *
 * Showroom/store ids outrank entity names because they are exact FKs, while
 * entity names are free-text snapshots that can collide across kinds.
 */
export function orderChannelCandidates(
  order: Record<string, any> | null | undefined,
): OrderChannelCandidate[] {
  if (!order) return [];
  const out: OrderChannelCandidate[] = [];
  const channel = cleanString(order.channel).toUpperCase();
  const legacy = cleanString(order.salesChannel).toUpperCase();
  const entityName =
    cleanString(order.channelEntity) || cleanString(order.sourceEntity);

  if (order.showroomId) {
    out.push({
      kind: 'showroom',
      refs: [String(order.showroomId)],
      names: entityName ? [entityName] : [],
    });
  } else if (channel === 'POS' && entityName) {
    out.push({ kind: 'showroom', refs: [], names: [entityName] });
  }

  if (order.storeId) {
    out.push({
      kind: 'website',
      refs: [String(order.storeId)],
      names: entityName ? [entityName] : [],
    });
  } else if (
    channel === 'WEBSITE' ||
    legacy === 'WEBSITE' ||
    cleanString(order.source).toUpperCase() === 'ECOMMERCE'
  ) {
    out.push({
      kind: 'website',
      refs: ['native', ...(entityName ? [entityName] : [])],
      names: entityName ? [entityName] : [],
    });
  }

  const entityKind: CourierChannelKind | null =
    channel === 'MESSAGING' || MESSAGING_LEGACY_CHANNELS.has(legacy)
      ? 'messaging'
      : channel === 'PHONE_CALL' || legacy === 'CALL'
        ? 'call_center'
        : null;
  if (entityKind && entityName) {
    out.push({ kind: entityKind, refs: [entityName], names: [entityName] });
  }
  return out;
}

/** Default Store/Shop ID from a credential bag, per courier. */
export function defaultStoreShopId(
  courier: string,
  credentials: Record<string, string>,
): string | null {
  if (courier === 'steadfast') return null;
  const raw =
    courier === 'redx'
      ? credentials['shopId'] || credentials['pickupStoreId']
      : credentials['storeId'] || credentials['shopId'];
  const v = cleanString(raw);
  return v || null;
}

@Injectable()
export class CourierAccountsService {
  private readonly logger = new Logger(CourierAccountsService.name);

  private readonly drizzleRepo?: CourierManagerDrizzleRepository;
  private readonly secretRepo?: CourierSecretAccountsDrizzleRepository;

  /**
   * DatabaseService/ClosureFlagsService optional (appended),
   * fail-to-Prisma. 'courier-manager.reads' covers channel
   * assignments + listChannelOptions sources (account id/label
   * only) here; packet37-D 'courier-manager.secret-accounts'
   * covers masked account CRUD (meta only, ciphertext internal,
   * plaintext never logged/returned). Decrypt/resolve/reveal
   * legs stay Prisma. See the two drizzle repositories.
   */
  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    @Optional()
    private readonly entitlements?: TenantEntitlementsService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleRepo = database
      ? new CourierManagerDrizzleRepository(database)
      : undefined;
    this.secretRepo = database
      ? new CourierSecretAccountsDrizzleRepository(database)
      : undefined;
  }

  private drizzle() {
    return selectCourierManagerDrizzle(this.drizzleRepo, this.flags);
  }

  private drizzleSecret() {
    return selectCourierSecretAccounts(this.secretRepo, this.flags);
  }

  private get accounts(): any {
    return (this.prisma as any).courierCredentialSet;
  }
  private get assignments(): any {
    return (this.prisma as any).courierChannelAssignment;
  }

  private inTx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const p = this.prisma as any;
    if (typeof p.$transaction === 'function')
      return p.$transaction((tx: any) => fn(tx));
    return fn(p);
  }

  private assertCourier(courier: string): string {
    const c = cleanString(courier).toLowerCase();
    if (!(COURIER_ACCOUNT_COURIERS as readonly string[]).includes(c))
      throw new BadRequestException(`Unknown courier: ${courier}`);
    return c;
  }

  private assertKind(kind: string): CourierChannelKind {
    const k = cleanString(kind).toLowerCase();
    if (!(COURIER_CHANNEL_KINDS as readonly string[]).includes(k))
      throw new BadRequestException(
        `Unknown channel kind: ${kind} (website|showroom|call_center|messaging)`,
      );
    return k as CourierChannelKind;
  }

  // ── credential bag helpers ──────────────────────────────────────────────

  private cleanCredentials(
    input: Record<string, unknown> | undefined | null,
  ): Record<string, string> {
    const out: Record<string, string> = {};
    for (const f of COURIER_CREDENTIAL_FIELDS) {
      const v = input?.[f];
      if (typeof v === 'string' && v.trim() !== '') out[f] = v;
      else if (typeof v === 'number' && Number.isFinite(v)) out[f] = String(v);
    }
    return out;
  }

  /** Decrypted credential bag for an account row (Steadfast dual columns). */
  decryptCredentials(row: any): Record<string, string> {
    let bag: Record<string, string> = {};
    if (row?.credentialsEnc) {
      try {
        bag = this.cleanCredentials(
          JSON.parse(this.encryption.decrypt(row.credentialsEnc)),
        );
      } catch (err) {
        this.logger.warn(
          `courier account ${row?.id} credentials undecryptable: ${(err as Error).message}`,
        );
      }
    }
    // Pre-generalisation Steadfast sets only have the per-field columns.
    const dual: Record<string, string | null | undefined> = {
      apiKey: row?.apiKeyEnc,
      secretKey: row?.secretKeyEnc,
      webhookSecret: row?.webhookSecretEnc,
    };
    for (const [field, enc] of Object.entries(dual)) {
      if (!bag[field] && enc) {
        try {
          bag[field] = this.encryption.decrypt(enc);
        } catch {
          /* leave unset — dispatch fails fast naming the missing field */
        }
      }
    }
    return bag;
  }

  /**
   * Webhook-auth candidates for a courier (F-2 fix, 2026-12-10): every
   * account that carries a webhookSecret in its encrypted credential bag,
   * default account first, then oldest first. The webhook controller tries
   * each candidate (booking account re-ordered first when known) and falls
   * back to the legacy CourierCredentials row — the Steadfast multi-set
   * pattern generalised to Pathao/RedX/Carrybee, whose auth previously read
   * ONLY the legacy row (a secret living only on an account meant
   * UNCONFIGURED fail-closed rejection, and a second account's secret
   * never validated). Accounts whose bag fails to decrypt contribute no
   * candidate (decryptCredentials already logs + skips). Server-side only:
   * secrets in the return value must never be logged or serialised.
   */
  async webhookSecretCandidates(courierInput: string): Promise<
    Array<{
      accountId: string;
      isDefault: boolean;
      webhookSecret?: string;
      pathaoIntegrationSecret?: string;
    }>
  > {
    const courier = this.assertCourier(courierInput);
    if (typeof this.accounts?.findMany !== 'function') return [];
    const rows =
      (await this.accounts.findMany({
        where: { courier },
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
      })) ?? [];
    const out: Array<{
      accountId: string;
      isDefault: boolean;
      webhookSecret?: string;
      pathaoIntegrationSecret?: string;
    }> = [];
    for (const row of rows) {
      const bag = this.decryptCredentials(row);
      const webhookSecret = bag['webhookSecret']?.trim();
      const integration = bag['pathaoIntegrationSecret']?.trim();
      // Integration-only accounts still matter: Pathao's echo secret may
      // live on the account while the webhook secret is legacy (or unset).
      if (!webhookSecret && !integration) continue;
      out.push({
        accountId: row.id,
        isDefault: !!row.isDefault,
        ...(webhookSecret ? { webhookSecret } : {}),
        ...(integration ? { pathaoIntegrationSecret: integration } : {}),
      });
    }
    return out;
  }

  private encryptBag(courier: string, bag: Record<string, string>) {
    const data: Record<string, unknown> = {
      credentialsEnc: this.encryption.encrypt(JSON.stringify(bag)),
    };
    // Dual-write Steadfast columns so existing tracking/webhook/balance
    // resolution (SteadfastCredentialSetsService) keeps working unchanged.
    if (courier === 'steadfast') {
      data['apiKeyEnc'] = bag['apiKey']
        ? this.encryption.encrypt(bag['apiKey'])
        : null;
      data['secretKeyEnc'] = bag['secretKey']
        ? this.encryption.encrypt(bag['secretKey'])
        : null;
      data['webhookSecretEnc'] = bag['webhookSecret']
        ? this.encryption.encrypt(bag['webhookSecret'])
        : null;
    }
    return data;
  }

  private toMeta(row: any): CourierAccountMeta {
    const bag = this.decryptCredentials(row);
    return {
      id: row.id,
      courier: row.courier,
      label: row.label,
      enabled: row.enabled !== false,
      mode: row.mode || 'production',
      isDefault: !!row.isDefault,
      fieldsPresent: COURIER_CREDENTIAL_FIELDS.filter((f) => !!bag[f]),
      hasStoreShopId: defaultStoreShopId(row.courier, bag) !== null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  // ── feature / limit hook ────────────────────────────────────────────────

  featureEnabled(override?: boolean): boolean {
    if (override !== undefined) return override;
    return this.entitlements
      ? this.entitlements.canUse(MULTIPLE_COURIER_ACCOUNTS_FEATURE)
      : false;
  }

  /** Package cap per courier; null = no configured cap. Minimum effective 1. */
  accountLimit(override?: number | null): number | null {
    if (override !== undefined) return override;
    const raw = this.entitlements?.getLimits()?.[COURIER_ACCOUNTS_LIMIT_KEY];
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
      ? Math.max(1, Math.floor(raw))
      : null;
  }

  private assertCanAddAccount(
    courier: string,
    existingCount: number,
    opts?: { featureEnabled?: boolean; limit?: number | null },
  ): void {
    if (existingCount < 1) return; // first account = the default, always
    if (!this.featureEnabled(opts?.featureEnabled))
      throw new ForbiddenException(
        `Multiple ${courier} accounts need the Multiple Courier Accounts add-on — without it one account per courier is the default.`,
      );
    const limit = this.accountLimit(opts?.limit);
    if (limit !== null && existingCount >= limit)
      throw new ForbiddenException(
        `Your package allows ${limit} ${courier} account(s); the limit is reached.`,
      );
  }

  // ── account CRUD ────────────────────────────────────────────────────────

  async listAccounts(courier?: string): Promise<CourierAccountMeta[]> {
    // Selector before try: enabled-but-unwired must throw, not degrade.
    const drizzle = this.drizzleSecret();
    try {
      if (drizzle) {
        const rows = await drizzle.repository.listAccounts(
          drizzle.tenantId,
          courier ? this.assertCourier(courier) : undefined,
        );
        return rows.map((r) => this.toMeta(r));
      }
      if (typeof this.accounts?.findMany !== 'function') return [];
      const rows =
        (await this.accounts.findMany({
          where: courier ? { courier: this.assertCourier(courier) } : {},
          orderBy: [
            { courier: 'asc' },
            { isDefault: 'desc' },
            { createdAt: 'asc' },
          ],
        })) ?? [];
      return rows.map((r: any) => this.toMeta(r));
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      this.logger.warn(
        `courier accounts list degraded to []: ${(err as Error)?.message}`,
      );
      return [];
    }
  }

  async createAccount(
    courierInput: string,
    input: {
      label?: string;
      name?: string;
      credentials?: Record<string, unknown>;
      mode?: string;
      enabled?: boolean;
      isDefault?: boolean;
    },
    opts?: { featureEnabled?: boolean; limit?: number | null },
  ): Promise<CourierAccountMeta> {
    const courier = this.assertCourier(courierInput);
    const label = cleanString(input.label ?? input.name);
    if (!label) throw new BadRequestException('Account name is required');
    const bag = this.cleanCredentials(input.credentials);
    const drizzle = this.drizzleSecret();
    if (drizzle) {
      const enc = this.encryptBag(courier, bag);
      const row = await drizzle.repository.createAccount(
        drizzle.tenantId,
        {
          courier,
          label,
          enabled: input.enabled !== false,
          mode: cleanString(input.mode) || 'production',
          isDefaultRequested: input.isDefault === true,
          credentialsEnc: (enc['credentialsEnc'] as string) ?? null,
          apiKeyEnc: (enc['apiKeyEnc'] as string | null) ?? null,
          secretKeyEnc: (enc['secretKeyEnc'] as string | null) ?? null,
          webhookSecretEnc:
            (enc['webhookSecretEnc'] as string | null) ?? null,
        },
        (existingCount) =>
          this.assertCanAddAccount(courier, existingCount, opts),
      );
      return this.toMeta(row);
    }
    return this.inTx(async (tx) => {
      const accounts = tx.courierCredentialSet ?? this.accounts;
      const existing =
        (await accounts.findMany({ where: { courier } })) ?? [];
      this.assertCanAddAccount(courier, existing.length, opts);
      const makeDefault = input.isDefault === true || existing.length === 0;
      const row = await accounts.create({
        data: {
          courier,
          label,
          enabled: input.enabled !== false,
          mode: cleanString(input.mode) || 'production',
          isDefault: makeDefault,
          ...this.encryptBag(courier, bag),
        },
      });
      if (makeDefault) await this.clearOtherDefaults(accounts, courier, row.id);
      return this.toMeta(row);
    });
  }

  async updateAccount(
    id: string,
    input: {
      label?: string;
      name?: string;
      credentials?: Record<string, unknown>;
      mode?: string;
      enabled?: boolean;
    },
  ): Promise<CourierAccountMeta> {
    const drizzle = this.drizzleSecret();
    if (drizzle) {
      const updated = await drizzle.repository.updateAccount(
        drizzle.tenantId,
        id,
        'Courier account not found',
        (row, courierCount) => {
          if (
            input.enabled === false &&
            row.enabled !== false &&
            row.isDefault &&
            courierCount > 1
          )
            throw new BadRequestException(
              `Cannot disable the default ${row.courier} account '${row.label}' — make another account default first.`,
            );
          const patch: SecretAccountPatch = {};
          const label = input.label ?? input.name;
          if (label !== undefined) {
            if (!cleanString(label))
              throw new BadRequestException('Account name is required');
            patch.label = cleanString(label);
          }
          if (input.mode !== undefined)
            patch.mode =
              cleanString(input.mode) || row.mode || 'production';
          if (input.enabled !== undefined) patch.enabled = input.enabled;
          if (input.credentials !== undefined) {
            const bag = this.decryptCredentials(row);
            for (const f of COURIER_CREDENTIAL_FIELDS) {
              if (!(f in input.credentials)) continue;
              const v = input.credentials[f];
              if (v === null) delete bag[f];
              else if (typeof v === 'string' && v.trim() !== '') bag[f] = v;
              else if (typeof v === 'number' && Number.isFinite(v))
                bag[f] = String(v);
            }
            const enc = this.encryptBag(row.courier, bag);
            patch.credentialsEnc = enc['credentialsEnc'] as string;
            if (row.courier === 'steadfast') {
              patch.apiKeyEnc = (enc['apiKeyEnc'] as string | null) ?? null;
              patch.secretKeyEnc =
                (enc['secretKeyEnc'] as string | null) ?? null;
              patch.webhookSecretEnc =
                (enc['webhookSecretEnc'] as string | null) ?? null;
            }
          }
          return patch;
        },
      );
      return this.toMeta(updated);
    }
    return this.inTx(async (tx) => {
      const accounts = tx.courierCredentialSet ?? this.accounts;
      const row = await accounts.findFirst({ where: { id } });
      if (!row) throw new NotFoundException('Courier account not found');
      if (input.enabled === false && row.enabled !== false)
        await this.assertCanDisableOrDelete(accounts, row, 'disable');
      const data: Record<string, unknown> = {};
      const label = input.label ?? input.name;
      if (label !== undefined) {
        if (!cleanString(label))
          throw new BadRequestException('Account name is required');
        data['label'] = cleanString(label);
      }
      if (input.mode !== undefined)
        data['mode'] = cleanString(input.mode) || row.mode || 'production';
      if (input.enabled !== undefined) data['enabled'] = input.enabled;
      if (input.credentials !== undefined) {
        // Partial merge: blank = keep stored value, explicit null clears.
        const bag = this.decryptCredentials(row);
        for (const f of COURIER_CREDENTIAL_FIELDS) {
          if (!(f in input.credentials)) continue;
          const v = input.credentials[f];
          if (v === null) delete bag[f];
          else if (typeof v === 'string' && v.trim() !== '') bag[f] = v;
          else if (typeof v === 'number' && Number.isFinite(v))
            bag[f] = String(v);
        }
        Object.assign(data, this.encryptBag(row.courier, bag));
      }
      const updated = await accounts.update({ where: { id }, data });
      return this.toMeta(updated);
    });
  }

  async setDefault(id: string): Promise<CourierAccountMeta> {
    const drizzle = this.drizzleSecret();
    if (drizzle) {
      const updated = await drizzle.repository.setDefault(
        drizzle.tenantId,
        id,
        'Courier account not found',
        (row) => {
          if (row.enabled === false)
            throw new BadRequestException(
              `Enable '${row.label}' before making it the default ${row.courier} account.`,
            );
        },
      );
      return this.toMeta(updated);
    }
    return this.inTx(async (tx) => {
      const accounts = tx.courierCredentialSet ?? this.accounts;
      const row = await accounts.findFirst({ where: { id } });
      if (!row) throw new NotFoundException('Courier account not found');
      if (row.enabled === false)
        throw new BadRequestException(
          `Enable '${row.label}' before making it the default ${row.courier} account.`,
        );
      await this.clearOtherDefaults(accounts, row.courier, id);
      const updated = await accounts.update({
        where: { id },
        data: { isDefault: true },
      });
      return this.toMeta(updated);
    });
  }

  async deleteAccount(id: string): Promise<{ deleted: boolean }> {
    const drizzle = this.drizzleSecret();
    if (drizzle) {
      return drizzle.repository.deleteAccount(
        drizzle.tenantId,
        id,
        'Courier account not found',
        (row, counts) => {
          if (row.isDefault && counts.courierCount > 1)
            throw new BadRequestException(
              `Cannot delete the default ${row.courier} account '${row.label}' — make another account default first.`,
            );
          if (counts.dispatchCount > 0)
            throw new BadRequestException(
              `Cannot delete this account: ${counts.dispatchCount} dispatch(es) were booked with it. Disable it instead.`,
            );
          if (counts.assignmentCount > 0)
            throw new BadRequestException(
              `Cannot delete this account: ${counts.assignmentCount} channel assignment(s) point to it. Reassign those channels first.`,
            );
        },
      );
    }
    return this.inTx(async (tx) => {
      const accounts = tx.courierCredentialSet ?? this.accounts;
      const row = await accounts.findFirst({ where: { id } });
      if (!row) throw new NotFoundException('Courier account not found');
      await this.assertCanDisableOrDelete(accounts, row, 'delete');
      // Never orphan booking history (settlement attributes by account).
      const dispatch = tx.dispatch ?? (this.prisma as any).dispatch;
      const refCount =
        typeof dispatch?.count === 'function'
          ? ((await dispatch.count({ where: { credentialSetId: id } })) ?? 0)
          : 0;
      if (refCount > 0)
        throw new BadRequestException(
          `Cannot delete this account: ${refCount} dispatch(es) were booked with it. Disable it instead.`,
        );
      const assignmentCount =
        typeof (tx.courierChannelAssignment ?? this.assignments)?.count ===
        'function'
          ? ((await (tx.courierChannelAssignment ?? this.assignments).count({
              where: { accountId: id },
            })) ?? 0)
          : 0;
      if (assignmentCount > 0)
        throw new BadRequestException(
          `Cannot delete this account: ${assignmentCount} channel assignment(s) point to it. Reassign those channels first.`,
        );
      await accounts.delete({ where: { id } });
      return { deleted: true };
    });
  }

  /**
   * Default guard (Boss): while other accounts exist the default can be
   * neither deleted nor disabled — another account must become default
   * first. A sole account may be deleted/disabled (courier un-configures).
   */
  private async assertCanDisableOrDelete(
    accounts: any,
    row: any,
    verb: 'delete' | 'disable',
  ): Promise<void> {
    if (!row.isDefault) return;
    const all =
      (await accounts.findMany({ where: { courier: row.courier } })) ?? [];
    if (all.length > 1)
      throw new BadRequestException(
        `Cannot ${verb} the default ${row.courier} account '${row.label}' — make another account default first.`,
      );
  }

  private async clearOtherDefaults(
    accounts: any,
    courier: string,
    keepId: string,
  ): Promise<void> {
    if (typeof accounts.updateMany === 'function') {
      await accounts.updateMany({
        where: { courier, isDefault: true, id: { not: keepId } },
        data: { isDefault: false },
      });
      return;
    }
    const all = (await accounts.findMany({ where: { courier } })) ?? [];
    for (const row of all)
      if (row.id !== keepId && row.isDefault)
        await accounts.update({
          where: { id: row.id },
          data: { isDefault: false },
        });
  }

  // ── channel assignments ─────────────────────────────────────────────────

  private toAssignment(row: any): CourierChannelAssignmentView {
    return {
      id: row.id,
      courier: row.courier,
      accountId: row.accountId,
      channelKind: row.channelKind,
      channelRefId: row.channelRefId,
      channelName: row.channelName ?? null,
      separateStoreShopId: row.separateStoreShopId ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async listAssignments(
    courier?: string,
  ): Promise<CourierChannelAssignmentView[]> {
    const drizzle = this.drizzle();
    if (drizzle) {
      const rows = await drizzle.repository.listAssignments(
        drizzle.tenantId,
        courier ? this.assertCourier(courier) : undefined,
      );
      return rows.map((r) => this.toAssignment(r));
    }
    if (typeof this.assignments?.findMany !== 'function') return [];
    const rows =
      (await this.assignments.findMany({
        where: courier ? { courier: this.assertCourier(courier) } : {},
        orderBy: [{ courier: 'asc' }, { channelKind: 'asc' }, { createdAt: 'asc' }],
      })) ?? [];
    return rows.map((r: any) => this.toAssignment(r));
  }

  private cleanSeparateId(
    courier: string,
    value: unknown,
  ): string | null {
    const v = cleanString(value as string);
    if (!v) return null;
    if (courier === 'steadfast')
      throw new BadRequestException(
        'Steadfast has no Store/Shop ID — a separate ID cannot be set for it.',
      );
    return v;
  }

  private async assertAssignableAccount(
    courier: string,
    accountId: string,
  ): Promise<any> {
    const row = await this.accounts.findFirst({ where: { id: accountId } });
    if (!row) throw new NotFoundException('Courier account not found');
    if (row.courier !== courier)
      throw new BadRequestException(
        `Account '${row.label}' belongs to ${row.courier}, not ${courier}.`,
      );
    if (row.enabled === false)
      throw new BadRequestException(
        `Account '${row.label}' is disabled — enable it before assigning channels to it.`,
      );
    return row;
  }

  /**
   * Assign one channel to one account for a courier. A channel already
   * assigned (to any account) is a conflict unless replace=true — silently
   * stealing a channel would re-route its orders without a trace.
   */
  async createAssignment(
    input: {
      courier: string;
      accountId: string;
      channelKind: string;
      channelRefId: string;
      channelName?: string | null;
      separateStoreShopId?: string | null;
    },
    opts?: { replace?: boolean },
  ): Promise<CourierChannelAssignmentView> {
    const courier = this.assertCourier(input.courier);
    const channelKind = this.assertKind(input.channelKind);
    const channelRefId = cleanString(input.channelRefId);
    if (!channelRefId)
      throw new BadRequestException('channelRefId is required');
    const drizzle = this.drizzle();
    if (drizzle) {
      // Validation/error order identical to Prisma below: the
      // separate-ID clean is lazy, run by the repo after its
      // in-tx account assert.
      const row = await drizzle.repository.createAssignment(
        drizzle.tenantId,
        {
          courier,
          accountId: input.accountId,
          channelKind,
          channelRefId,
          channelName: cleanString(input.channelName) || null,
          separateStoreShopId: () =>
            this.cleanSeparateId(courier, input.separateStoreShopId),
        },
        opts?.replace === true,
      );
      return this.toAssignment(row);
    }
    await this.assertAssignableAccount(courier, input.accountId);
    const separateStoreShopId = this.cleanSeparateId(
      courier,
      input.separateStoreShopId,
    );
    const existing = await this.assignments.findFirst({
      where: { courier, channelKind, channelRefId },
    });
    const data = {
      courier,
      accountId: input.accountId,
      channelKind,
      channelRefId,
      channelName: cleanString(input.channelName) || null,
      separateStoreShopId,
    };
    if (existing) {
      if (!opts?.replace)
        throw new ConflictException(
          `This ${channelKind} channel is already assigned for ${courier} (assignment ${existing.id}). Reassign it explicitly instead.`,
        );
      const updated = await this.assignments.update({
        where: { id: existing.id },
        data,
      });
      return this.toAssignment(updated);
    }
    const row = await this.assignments.create({ data });
    return this.toAssignment(row);
  }

  async updateAssignment(
    id: string,
    input: {
      accountId?: string;
      channelName?: string | null;
      separateStoreShopId?: string | null;
    },
  ): Promise<CourierChannelAssignmentView> {
    const drizzle = this.drizzle();
    if (drizzle) {
      const row = await drizzle.repository.updateAssignment(
        drizzle.tenantId,
        id,
        (existing) => ({
          ...(input.accountId !== undefined
            ? { accountId: input.accountId }
            : {}),
          ...(input.channelName !== undefined
            ? { channelName: cleanString(input.channelName) || null }
            : {}),
          ...(input.separateStoreShopId !== undefined
            ? {
                separateStoreShopId: () =>
                  this.cleanSeparateId(
                    existing.courier,
                    input.separateStoreShopId,
                  ),
              }
            : {}),
        }),
      );
      return this.toAssignment(row);
    }
    const row = await this.assignments.findFirst({ where: { id } });
    if (!row) throw new NotFoundException('Channel assignment not found');
    const data: Record<string, unknown> = {};
    if (input.accountId !== undefined) {
      await this.assertAssignableAccount(row.courier, input.accountId);
      data['accountId'] = input.accountId;
    }
    if (input.channelName !== undefined)
      data['channelName'] = cleanString(input.channelName) || null;
    if (input.separateStoreShopId !== undefined)
      data['separateStoreShopId'] = this.cleanSeparateId(
        row.courier,
        input.separateStoreShopId,
      );
    const updated = await this.assignments.update({ where: { id }, data });
    return this.toAssignment(updated);
  }

  async deleteAssignment(id: string): Promise<{ deleted: boolean }> {
    const drizzle = this.drizzle();
    if (drizzle) {
      return drizzle.repository.deleteAssignment(drizzle.tenantId, id);
    }
    const row = await this.assignments.findFirst({ where: { id } });
    if (!row) throw new NotFoundException('Channel assignment not found');
    await this.assignments.delete({ where: { id } });
    return { deleted: true };
  }

  /**
   * Assignable channels for the settings picker, grouped by kind in
   * display order (website, showroom, messaging, call_center):
   * - website: Store rows. External stores (Woo/Shopify/custom) use their
   *   Store.id (Order.storeId). The native storefront is the 'native'
   *   sentinel — a NATIVE Store row's uuid would never match a native
   *   order (orderChannelCandidates), and the row is only lazily created
   *   by the stores list, so the option is emitted even without the row.
   * - showroom: active Warehouse rows of type 'showroom' (Order.showroomId).
   * - messaging / call_center: active SalesChannelEntity rows with
   *   channel MESSAGING / PHONE_CALL (the only ENTITY_CHANNELS values).
   * With ?courier=, each option carries that courier's current assignment
   * (matched by kind+channelRefId, falling back to the channelName
   * snapshot for entity rows assigned by name). A source whose delegate
   * is unavailable degrades to no options of that kind, never a 500.
   */
  async listChannelOptions(
    courierInput?: string,
  ): Promise<CourierChannelOptionView[]> {
    const courier = courierInput ? this.assertCourier(courierInput) : null;
    const p = this.prisma as any;
    const safeFindMany = async (
      delegate: any,
      args: Record<string, unknown>,
    ): Promise<any[]> => {
      if (typeof delegate?.findMany !== 'function') return [];
      try {
        return (await delegate.findMany(args)) ?? [];
      } catch (err) {
        this.logger.warn(
          `channel-options source degraded to []: ${(err as Error)?.message}`,
        );
        return [];
      }
    };

    // Packet11-C dual-path: same five sources via pure SQL; each
    // source still degrades to [] independently, as safeFindMany.
    const drizzle = this.drizzle();
    const safeDrizzle = async (
      fn: () => Promise<any[]>,
    ): Promise<any[]> => {
      try {
        return (await fn()) ?? [];
      } catch (err) {
        this.logger.warn(
          `channel-options source degraded to []: ${(err as Error)?.message}`,
        );
        return [];
      }
    };
    const [stores, warehouses, entities, assignmentRows, accountRows] =
      drizzle
        ? await Promise.all([
            safeDrizzle(() =>
              drizzle.repository.channelStores(drizzle.tenantId),
            ),
            safeDrizzle(() =>
              drizzle.repository.channelShowrooms(drizzle.tenantId),
            ),
            safeDrizzle(() =>
              drizzle.repository.channelEntities(drizzle.tenantId),
            ),
            courier
              ? safeDrizzle(() =>
                  drizzle.repository.listAssignments(
                    drizzle.tenantId,
                    courier,
                  ),
                )
              : Promise.resolve([] as any[]),
            courier
              ? safeDrizzle(() =>
                  drizzle.repository.accountLabels(drizzle.tenantId, courier),
                )
              : Promise.resolve([] as any[]),
          ])
        : await Promise.all([
            safeFindMany(p.store, {
              orderBy: { createdAt: 'asc' },
              select: { id: true, kind: true, name: true, domainNormalised: true },
            }),
            safeFindMany(p.warehouse, {
              where: { type: 'showroom' },
              orderBy: { name: 'asc' },
              select: { id: true, name: true, isActive: true },
            }),
            safeFindMany(p.salesChannelEntity, {
              where: { channel: { in: ['MESSAGING', 'PHONE_CALL'] } },
              orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
              select: {
                id: true,
                channel: true,
                name: true,
                isActive: true,
                sortOrder: true,
              },
            }),
            courier
              ? safeFindMany(this.assignments, { where: { courier } })
              : Promise.resolve([] as any[]),
            courier
              ? safeFindMany(this.accounts, { where: { courier } })
              : Promise.resolve([] as any[]),
          ]);

    const labelByAccountId = new Map<string, string>(
      accountRows.map((a: any) => [a.id, a.label]),
    );
    const assignmentFor = (
      kind: CourierChannelKind,
      refId: string,
      name: string,
    ): any | null => {
      if (!courier) return null;
      return (
        assignmentRows.find(
          (r: any) => r.channelKind === kind && r.channelRefId === refId,
        ) ??
        assignmentRows.find(
          (r: any) =>
            r.channelKind === kind &&
            r.channelName &&
            cleanString(r.channelName).toLowerCase() ===
              name.trim().toLowerCase(),
        ) ??
        null
      );
    };
    const option = (
      kind: CourierChannelKind,
      id: string,
      name: string,
    ): CourierChannelOptionView => {
      const assignment = assignmentFor(kind, id, name);
      return {
        id,
        kind,
        name,
        assignedAccountId: assignment?.accountId ?? null,
        assignedAccountName: assignment
          ? (labelByAccountId.get(assignment.accountId) ?? null)
          : null,
        assignmentId: assignment?.id ?? null,
      };
    };

    const byName = (a: { name: string }, b: { name: string }) =>
      a.name.localeCompare(b.name);

    const nativeRow = stores.find((s: any) => s.kind === 'NATIVE');
    const websites: CourierChannelOptionView[] = [
      option(
        'website',
        'native',
        cleanString(nativeRow?.name) || 'Native Website',
      ),
      ...stores
        .filter((s: any) => s.kind !== 'NATIVE')
        .map((s: any) => ({
          id: String(s.id),
          name:
            cleanString(s.name) ||
            cleanString(s.domainNormalised) ||
            'Website',
        }))
        .sort(byName)
        .map((s) => option('website', s.id, s.name)),
    ];

    const showrooms = warehouses
      .filter((w: any) => w.isActive !== false)
      .map((w: any) => ({ id: String(w.id), name: cleanString(w.name) || 'Showroom' }))
      .sort(byName)
      .map((w) => option('showroom', w.id, w.name));

    const entityOptions = (channel: string, kind: CourierChannelKind) =>
      entities
        .filter((e: any) => e.channel === channel && e.isActive !== false)
        .map((e: any) =>
          option(kind, String(e.id), cleanString(e.name) || 'Channel'),
        );

    return [
      ...websites,
      ...showrooms,
      ...entityOptions('MESSAGING', 'messaging'),
      ...entityOptions('PHONE_CALL', 'call_center'),
    ];
  }

  // ── resolution ──────────────────────────────────────────────────────────

  private resolvedFromRow(
    row: any,
    via: ResolvedCourierAccount['via'],
    assignment?: any | null,
  ): ResolvedCourierAccount {
    const credentials = this.decryptCredentials(row);
    const separate = cleanString(assignment?.separateStoreShopId);
    return {
      courier: row.courier,
      accountId: row.id,
      label: row.label,
      isDefault: !!row.isDefault,
      isLegacy: false,
      enabled: row.enabled !== false,
      mode: row.mode || 'production',
      credentials,
      storeShopId:
        row.courier === 'steadfast'
          ? null
          : separate || defaultStoreShopId(row.courier, credentials),
      via,
      assignmentId: assignment?.id ?? null,
      channelKind: assignment?.channelKind ?? null,
      channelRefId: assignment?.channelRefId ?? null,
    };
  }

  private async legacyResolved(
    courier: string,
  ): Promise<ResolvedCourierAccount> {
    const creds = await (this.prisma as any).courierCredentials.findFirst({
      where: { courier },
    });
    if (!creds || !creds.enabled)
      throw new BadRequestException(`${courier} is not configured or disabled`);
    const json =
      creds.credentials && typeof creds.credentials === 'object'
        ? creds.credentials
        : {};
    const bag: Record<string, string> = {};
    for (const f of COURIER_CREDENTIAL_FIELDS) {
      const v = creds[f] ?? json[f];
      if (typeof v === 'string' && v.trim() !== '') bag[f] = v;
      else if (typeof v === 'number') bag[f] = String(v);
    }
    // RedX pickup store lives only in the legacy JSON under either spelling.
    if (!bag['pickupStoreId'] && json['pickup_store_id'])
      bag['pickupStoreId'] = String(json['pickup_store_id']);
    return {
      courier,
      accountId: null,
      label: 'Default',
      isDefault: true,
      isLegacy: true,
      enabled: true,
      mode: creds.mode || 'production',
      credentials: bag,
      storeShopId: defaultStoreShopId(courier, bag),
      via: 'legacy',
      assignmentId: null,
      channelKind: null,
      channelRefId: null,
    };
  }

  /**
   * Dispatch resolution: channel assignment (precedence in
   * orderChannelCandidates) -> courier default -> legacy single row.
   * An assignment pointing at a disabled account fails fast — silently
   * booking under the default merchant would mis-attribute settlement.
   */
  async resolveForOrder(
    courierInput: string,
    order: Record<string, any> | null | undefined,
  ): Promise<ResolvedCourierAccount> {
    const courier = this.assertCourier(courierInput);
    const accounts =
      typeof this.accounts?.findMany === 'function'
        ? ((await this.accounts.findMany({ where: { courier } })) ?? [])
        : [];
    if (accounts.length === 0) return this.legacyResolved(courier);

    const candidates = orderChannelCandidates(order);
    if (candidates.length > 0 && typeof this.assignments?.findMany === 'function') {
      const rows =
        (await this.assignments.findMany({ where: { courier } })) ?? [];
      const assignment = await this.matchAssignment(rows, candidates);
      if (assignment) {
        const account = accounts.find((a: any) => a.id === assignment.accountId);
        if (!account)
          throw new BadRequestException(
            `Channel assignment for ${courier} points to a missing account — fix the assignment in courier settings.`,
          );
        if (account.enabled === false)
          throw new BadRequestException(
            `The ${courier} account '${account.label}' assigned to this order's channel is disabled — enable it or reassign the channel.`,
          );
        return this.resolvedFromRow(account, 'channel', assignment);
      }
    }

    const def = accounts.find((a: any) => a.isDefault);
    if (!def)
      throw new BadRequestException(
        `No default ${courier} account is set — choose one in courier settings.`,
      );
    if (def.enabled === false)
      throw new BadRequestException(
        `The default ${courier} account '${def.label}' is disabled.`,
      );
    return this.resolvedFromRow(def, 'default');
  }

  private async matchAssignment(
    rows: any[],
    candidates: OrderChannelCandidate[],
  ): Promise<any | null> {
    // Entity assignments store SalesChannelEntity.id as ref while orders
    // carry the entity name — resolve those ids to names once, only when a
    // name-carrying candidate could match them.
    let entityNameById: Map<string, string> | null = null;
    const entityIds = rows
      .filter(
        (r) => r.channelKind === 'messaging' || r.channelKind === 'call_center',
      )
      .map((r) => r.channelRefId);
    if (
      entityIds.length > 0 &&
      candidates.some((c) => c.names.length > 0) &&
      typeof (this.prisma as any).salesChannelEntity?.findMany === 'function'
    ) {
      try {
        const entities =
          (await (this.prisma as any).salesChannelEntity.findMany({
            where: { id: { in: entityIds } },
            select: { id: true, name: true },
          })) ?? [];
        entityNameById = new Map(
          entities.map((e: any) => [e.id, cleanString(e.name).toLowerCase()]),
        );
      } catch {
        entityNameById = null; // name snapshot matching still applies
      }
    }

    for (const candidate of candidates) {
      const refs = new Set(candidate.refs);
      const names = new Set(candidate.names.map((n) => n.toLowerCase()));
      const hit = rows.find((r) => {
        if (r.channelKind !== candidate.kind) return false;
        if (refs.has(r.channelRefId)) return true;
        if (r.channelName && names.has(cleanString(r.channelName).toLowerCase()))
          return true;
        const entityName = entityNameById?.get(r.channelRefId);
        return !!entityName && names.has(entityName);
      });
      if (hit) return hit;
    }
    return null;
  }

  /** Default account (or legacy) — for account-level reads, not dispatch. */
  async resolveDefault(
    courierInput: string,
  ): Promise<ResolvedCourierAccount> {
    return this.resolveForOrder(courierInput, null);
  }

  /**
   * Booking-record resolution (tracking/status/cancel): the account the
   * dispatch was booked with, even if since disabled or no longer default.
   * Null accountId = legacy single row.
   */
  async resolveForDispatchRecord(
    courierInput: string,
    accountId: string | null | undefined,
    storeShopId?: string | null,
  ): Promise<ResolvedCourierAccount> {
    const courier = this.assertCourier(courierInput);
    if (!accountId) {
      const legacy = await this.legacyResolved(courier);
      return { ...legacy, via: 'record', storeShopId: storeShopId ?? legacy.storeShopId };
    }
    const row = await this.accounts.findFirst({ where: { id: accountId } });
    if (!row)
      throw new BadRequestException(
        `The ${courier} account this dispatch was booked with no longer exists.`,
      );
    const resolved = this.resolvedFromRow(row, 'record');
    return { ...resolved, storeShopId: storeShopId ?? resolved.storeShopId };
  }
}
