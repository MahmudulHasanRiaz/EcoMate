import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { EncryptionService } from '../common/utils/encryption';
import { verifyRawHmacSha256Hex } from './webhook-verifier';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CourierManagerPinnedDrizzleRepository,
  courierManagerPinned,
} from './courier-manager-pinned-drizzle.repository';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  CourierSecretAccountsDrizzleRepository,
  selectCourierSecretAccounts,
  type SecretAccountPatch,
} from './courier-secret-accounts-drizzle.repository';

/**
 * Task 8 (owner-locked hybrid, Steadfast-only): MULTIPLE credential accounts.
 *
 * - Settings hold MANY sets (label + Api-Key/Secret-Key, one default).
 * - Keys are encrypted at rest via EncryptionService (like marketing OAuth
 *   tokens / attendance device credentials) — plaintext CourierCredentials
 *   stays as the legacy single-business fallback and is NEVER written here.
 * - Dispatch stores the booking set id (nullable, null = legacy default).
 * - Tracking/status/balance/returns/payments resolve the set from the
 *   booking record, never the current default.
 * - Webhooks accept ANY configured set (verify with the matching token;
 *   booking record's set tried first via consignment lookup).
 * - NEVER retry-loop 401 across profiles: callers resolve ONE set upfront
 *   and fail fast (the wrong-profile hint tells staff to pick a set).
 *
 * LIMITATION (settlement-blind): the courier-settlement matcher is
 * consignment-only and carries NO credential context — multi-business payout
 * files share one ledger. A payout row matches by consignment/tracking/
 * displayId only; it never records which Steadfast account was booked.
 * See reconciliation/matcher.ts header for the same note.
 */
export interface SteadfastSetMeta {
  id: string;
  label: string;
  isDefault: boolean;
  hasApiKey: boolean;
  hasSecret: boolean;
  hasWebhook: boolean;
  createdAt?: unknown;
}

export interface SteadfastResolvedAuth {
  apiKey: string;
  secretKey: string;
  /** Booking set id, or null when the legacy single row was used. */
  setId: string | null;
  label: string;
  isLegacy: boolean;
}

const STEADFAST = 'steadfast';

function toMeta(row: any): SteadfastSetMeta {
  return {
    id: row.id,
    label: row.label,
    isDefault: !!row.isDefault,
    hasApiKey: !!row.apiKeyEnc,
    hasSecret: !!row.secretKeyEnc,
    hasWebhook: !!row.webhookSecretEnc,
    createdAt: row.createdAt,
  };
}

@Injectable()
export class SteadfastCredentialSetsService {
  private readonly pinnedRepo?: CourierManagerPinnedDrizzleRepository;

  /** Pinned legs on parameterized SQL (wave-3 Prisma removal). */
  private pinnedDb(): any {
    return courierManagerPinned(this.pinnedRepo);
  }

  private readonly logger = new Logger(SteadfastCredentialSetsService.name);

  private readonly secretRepo?: CourierSecretAccountsDrizzleRepository;

  /**
   * Packet37-D: masked set CRUD dual-paths under
   * 'courier-manager.secret-accounts' (flag OFF = Prisma below;
   * meta/presence only, ciphertext internal, plaintext never
   * logged/returned). Reveal/resolve/verify stay Prisma.
   */
  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.pinnedRepo = database
      ? new CourierManagerPinnedDrizzleRepository(database)
      : undefined;
    this.secretRepo = database
      ? new CourierSecretAccountsDrizzleRepository(database)
      : undefined;
  }

  private drizzleSecret() {
    return selectCourierSecretAccounts(this.secretRepo, this.flags);
  }

  private get sets(): any {
    return this.pinnedDb().courierCredentialSet;
  }

  /**
   * Run fn inside a $transaction when available (tests may stub a prisma
   * without $transaction — fall back to the plain client). All
   * single-default read-then-write sequences MUST go through here so the
   * check and the writes share one transaction scope.
   */
  

  

  /**
   * Single-default enforcement inside the tx: clear every OTHER default.
   * updateMany is preferred (one round-trip); older stubs without
   * updateMany fall back to per-row updates.
   */
  

  /** Count dispatches booked with a set (tx-scoped; stub-tolerant). */
  

  /** Labels + flags only — keys NEVER leave the server. */
  async listSets(): Promise<SteadfastSetMeta[]> {
    // Selector before try: enabled-but-unwired must throw, not degrade.
    const drizzle = this.drizzleSecret();
    {
      try {
        return await drizzle.repository.listSteadfastSets(drizzle.tenantId);
      } catch (err) {
        this.logger.warn(
          `credential-sets list degraded to []: ${(err as Error)?.message}`,
        );
        return [];
      }
    }
  }

  /**
   * Owner-requested reveal (2026-10-31): decrypt one set's stored keys for
   * the settings eye toggle. The list endpoint stays labels/flags-only;
   * values leave the server only through this explicit per-set request,
   * behind the controller's settings @Roles gate.
   */
  async revealSet(
    id: string,
  ): Promise<{ apiKey: string; secretKey: string; webhookSecret: string }> {
    const delegate = this.pinnedDb().courierCredentialSet;
    const row =
      typeof delegate?.findUnique === 'function'
        ? await delegate.findFirst({ where: { id } })
        : null;
    if (!row) throw new NotFoundException(`Credential set ${id} not found`);
    return {
      apiKey: row.apiKeyEnc ? this.encryption.decrypt(row.apiKeyEnc) : '',
      secretKey: row.secretKeyEnc ? this.encryption.decrypt(row.secretKeyEnc) : '',
      webhookSecret: row.webhookSecretEnc
        ? this.encryption.decrypt(row.webhookSecretEnc)
        : '',
    };
  }

  async createSet(input: {
    label: string;
    apiKey: string;
    secretKey: string;
    webhookSecret?: string;
    isDefault?: boolean;
  }): Promise<SteadfastSetMeta> {
    const label = String(input.label ?? '').trim();
    if (!label) throw new BadRequestException('Set label is required');
    if (!input.apiKey || !input.secretKey)
      throw new BadRequestException('Api-Key and Secret-Key are required');
    const drizzle = this.drizzleSecret();
    {
      const row = await drizzle.repository.createAccount(
        drizzle.tenantId,
        {
          courier: STEADFAST,
          label,
          enabled: true,
          mode: 'production',
          isDefaultRequested: input.isDefault === true,
          credentialsEnc: null,
          apiKeyEnc: this.encryption.encrypt(input.apiKey),
          secretKeyEnc: this.encryption.encrypt(input.secretKey),
          webhookSecretEnc: input.webhookSecret
            ? this.encryption.encrypt(input.webhookSecret)
            : null,
        },
        () => undefined,
      );
      return toMeta(row);
    }
  }

  async updateSet(
    id: string,
    input: {
      label?: string;
      apiKey?: string | null;
      secretKey?: string | null;
      webhookSecret?: string | null;
    },
  ): Promise<SteadfastSetMeta> {
    const drizzle = this.drizzleSecret();
    {
      const updated = await drizzle.repository.updateAccount(
        drizzle.tenantId,
        id,
        'Credential set not found',
        () => {
          const patch: SecretAccountPatch = {};
          if (input.label !== undefined) {
            const label = String(input.label).trim();
            if (!label) throw new BadRequestException('Set label is required');
            patch.label = label;
          }
          if (input.apiKey !== undefined && input.apiKey !== '')
            patch.apiKeyEnc = input.apiKey
              ? this.encryption.encrypt(input.apiKey)
              : null;
          if (input.secretKey !== undefined && input.secretKey !== '')
            patch.secretKeyEnc = input.secretKey
              ? this.encryption.encrypt(input.secretKey)
              : null;
          if (input.webhookSecret !== undefined && input.webhookSecret !== '')
            patch.webhookSecretEnc = input.webhookSecret
              ? this.encryption.encrypt(input.webhookSecret)
              : null;
          return patch;
        },
      );
      return toMeta(updated);
    }
  }

  async deleteSet(id: string): Promise<{ deleted: boolean }> {
    const drizzle = this.drizzleSecret();
    {
      return drizzle.repository.deleteAccount(
        drizzle.tenantId,
        id,
        'Credential set not found',
        (row, counts) => {
          if (counts.dispatchCount > 0)
            throw new BadRequestException(
              `Cannot delete this account: ${counts.dispatchCount} dispatch(es) were booked with it.`,
            );
          if (row.isDefault && counts.courierCount > 1)
            throw new BadRequestException(
              `Cannot delete the default Steadfast account '${row.label}' — make another account default first.`,
            );
        },
      );
    }
  }

  async setDefault(id: string): Promise<SteadfastSetMeta> {
    const drizzle = this.drizzleSecret();
    {
      const updated = await drizzle.repository.setDefault(
        drizzle.tenantId,
        id,
        'Credential set not found',
        () => undefined,
      );
      return toMeta(updated);
    }
  }

  /**
   * Set-resolution helper (owner-locked order):
   * explicit record set → consignment record set → default set → legacy
   * single row. (No manual override at dispatch send — CourierAccountsService
   * resolves by channel assignment; overrideSetId remains for booking-record
   * / account-level reads like balance.) Resolves EXACTLY ONE profile; callers must not
   * fall through to the next profile on 401 (fail fast instead).
   */
  async resolveAuth(opts?: {
    overrideSetId?: string | null;
    dispatchSetId?: string | null;
    consignmentId?: string | null;
  }): Promise<SteadfastResolvedAuth> {
    const singleId = opts?.overrideSetId || opts?.dispatchSetId;
    if (singleId) return this.resolveOne(singleId, 'override');
    if (opts?.consignmentId) {
      const setId = await this.findSetForConsignment(opts.consignmentId);
      if (setId) return this.resolveOne(setId, 'booking');
    }
    const all = (await this.sets.findMany({ where: { courier: STEADFAST } })) ?? [];
    const def =
      all.find((r: any) => r.isDefault && r.enabled !== false) ?? null;
    if (all.length > 0 && !def)
      throw new BadRequestException(
        'No enabled default Steadfast account — enable the default or make another account default.',
      );
    if (def) {
      return {
        apiKey: this.encryption.decrypt(def.apiKeyEnc),
        secretKey: this.encryption.decrypt(def.secretKeyEnc),
        setId: def.id,
        label: def.label,
        isLegacy: false,
      };
    }
    // Zero friction for single-business: no sets → legacy single row.
    const creds = await this.pinnedDb().courierCredentials.findFirst({
      where: { courier: STEADFAST },
    });
    if (!creds?.enabled)
      throw new BadRequestException('Steadfast is not configured or disabled');
    const apiKey = creds.apiKey || (creds.credentials as any)?.['apiKey'];
    const secretKey = creds.secretKey || (creds.credentials as any)?.['secretKey'];
    if (!apiKey || !secretKey)
      throw new BadRequestException('Steadfast API key/secret not configured');
    return { apiKey, secretKey, setId: null, label: 'Default', isLegacy: true };
  }

  private async resolveOne(setId: string, kind: string): Promise<SteadfastResolvedAuth> {
    const row = await this.sets.findFirst({ where: { id: setId } });
    if (!row)
      throw new BadRequestException(
        `Steadfast credential set not found (${kind}) — wrong profile? Pick the set from settings.`,
      );
    if (!row.apiKeyEnc || !row.secretKeyEnc)
      throw new BadRequestException(
        `Steadfast set '${row.label}' has no keys configured — wrong profile?`,
      );
    return {
      apiKey: this.encryption.decrypt(row.apiKeyEnc),
      secretKey: this.encryption.decrypt(row.secretKeyEnc),
      setId: row.id,
      label: row.label,
      isLegacy: false,
    };
  }

  /** Booking record's set id for a consignment (null = legacy/default). */
  async findSetForConsignment(consignmentId: string): Promise<string | null> {
    if (!consignmentId) return null;
    const dispatch = await this.pinnedDb().dispatch?.findFirst?.({
      where: { consignmentId },
      select: { credentialSetId: true },
    });
    const setId = (dispatch as any)?.credentialSetId;
    return typeof setId === 'string' && setId ? setId : null;
  }

  /** True when the order picker must show (>1 configured). */
  async isMultiSet(): Promise<boolean> {
    const drizzle = this.drizzleSecret();
    return (
        (await drizzle.repository.countSteadfastSets(drizzle.tenantId)) > 1
      );
  }

  /** 401 hint: with several profiles a 401 usually means the wrong set. */
  async wrongProfileHint(): Promise<string> {
    return (await this.isMultiSet())
      ? ' (multiple Steadfast profiles configured — wrong profile? Pick the matching account.)'
      : '';
  }

  /**
   * Webhook multi-set verify: the booking record's set is tried first
   * (consignment lookup or explicit preferred id), then every other
   * configured set, then legacy. Constant-time compare per candidate;
   * tokens never logged.
   */
  async verifyWebhook(
    rawBody: string,
    signature: unknown,
    preferredSetId?: string | null,
  ): Promise<{ matched: boolean; setId: string | null }> {
    const candidates: { setId: string | null; secret: string }[] = [];
    const all = (await this.sets.findMany({ where: { courier: STEADFAST } })) ?? [];
    const ordered = [...all].sort((a: any, b: any) =>
      a.id === preferredSetId ? -1 : b.id === preferredSetId ? 1 : 0,
    );
    for (const row of ordered) {
      if (!row.webhookSecretEnc) continue;
      try {
        candidates.push({ setId: row.id, secret: this.encryption.decrypt(row.webhookSecretEnc) });
      } catch {
        continue;
      }
    }
    const legacy = await this.pinnedDb().courierCredentials
      .findFirst({ where: { courier: STEADFAST } })
      .catch(() => null);
    const legacySecret = (legacy as any)?.webhookSecret?.trim?.();
    if (legacySecret) candidates.push({ setId: null, secret: legacySecret });
    for (const c of candidates) {
      try {
        verifyRawHmacSha256Hex(rawBody, signature, c.secret);
        return { matched: true, setId: c.setId };
      } catch {
        continue;
      }
    }
    return { matched: false, setId: null };
  }
}
