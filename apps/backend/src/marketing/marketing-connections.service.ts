import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  MarketingDrizzleRepository,
  marketingDrizzleRead,
  marketingDrizzleWrite,
} from './marketing-drizzle.repository';
import {
  MarketingSendDrizzleRepository,
  marketingDrizzleSend,
} from './marketing-send-drizzle.repository';
import {
  MARKETING_PLATFORM_SLUGS,
  MarketingConnectionSecretDrizzleRepository,
  marketingDrizzleConnectionSecret,
} from './marketing-connection-secret-drizzle.repository';
import { MarketingRemoveConnectionPresenceDrizzleRepository } from './marketing-remove-connection-presence-drizzle.repository';
import {
  MarketingDisconnectConnectionPresenceDrizzleRepository,
  selectMarketingDisconnectConnectionPresence,
} from './marketing-disconnect-connection-presence-drizzle.repository';
import { EncryptionService } from '../common/utils/encryption';
import {
  MarketingPinnedDrizzleRepository,
  marketingPinned,
} from './marketing-pinned-drizzle.repository';
import { MarketingPlatformsService } from './marketing-platforms.service';
import { ProviderAdapterFactory } from './provider-factory';
import {
  CreateConnectionDto,
  UpdateConnectionDto,
  AddAdAccountDto,
} from './dto/marketing.dto';
import { MARKETING_PLATFORMS } from './marketing.constants';
import {
  MarketingOAuthAppsClient,
  marketingProviderConfigured,
} from './oauth/marketing-oauth-apps.client';
import {
  refreshProviderToken,
  revokeProviderToken,
  MarketingOAuthProviderError,
} from './oauth/marketing-oauth.providers';
import { isMarketingOAuthProvider } from './oauth/marketing-oauth-state';
import { TenantEntitlementsService } from '../tenancy/tenant-entitlements.service';
import { assertAttributionFeature } from './marketing-attribution-features';

const APP_ID_SETTING = 'marketing_app_id';
const APP_SECRET_SETTING = 'marketing_app_secret';

@Injectable()
export class MarketingConnectionsService {
  private readonly logger = new Logger(MarketingConnectionsService.name);

  constructor(
    private prisma: PrismaService,
    private encryption: EncryptionService,
    private platforms: MarketingPlatformsService,
    private providerFactory: ProviderAdapterFactory,
    // Optional so unit tests / minimal harnesses without the OAuth
    // providers still construct; in the app module it is always present.
    @Optional() private oauthApps?: MarketingOAuthAppsClient,
    // Per-provider micro add-on gate; global TenancyModule in the app.
    @Optional() private entitlements?: TenantEntitlementsService,
    // Drizzle read path (packet13f, 'marketing.reads'): pure-read
    // cluster only; create/update/disconnect/token refresh and
    // every provider call stay Prisma. Token columns are never
    // selected on the Drizzle path.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new MarketingDrizzleRepository(database)
      : undefined;
    this.drizzleSend = database
      ? new MarketingSendDrizzleRepository(database)
      : undefined;
    this.drizzleConnectionSecretRepo = database
      ? new MarketingConnectionSecretDrizzleRepository(database)
      : undefined;
    this.drizzleRemoveConnectionPresence = database
      ? new MarketingRemoveConnectionPresenceDrizzleRepository(database)
      : undefined;
    this.drizzleDisconnectConnectionPresence = database
      ? new MarketingDisconnectConnectionPresenceDrizzleRepository(database)
      : undefined;
    this.pinnedRepo = database
      ? new MarketingPinnedDrizzleRepository(database)
      : undefined;
  }

  private readonly pinnedRepo?: MarketingPinnedDrizzleRepository;

  private pinned() {
    return marketingPinned(this.pinnedRepo);
  }

  private readonly drizzleReads?: MarketingDrizzleRepository;
  private readonly drizzleSend?: MarketingSendDrizzleRepository;
  private readonly drizzleConnectionSecretRepo?: MarketingConnectionSecretDrizzleRepository;
  private readonly drizzleRemoveConnectionPresence?: MarketingRemoveConnectionPresenceDrizzleRepository;
  private readonly drizzleDisconnectConnectionPresence?: MarketingDisconnectConnectionPresenceDrizzleRepository;

  private drizzleRead() {
    return marketingDrizzleRead(this.flags, this.drizzleReads);
  }

  /**
   * Packet19-B safe writes ('marketing.writes', flag OFF):
   * ad-account add/update/remove/disconnect + campaign
   * name/archive only. Connection create/update/disconnect/
   * remove and token refresh stay Prisma pinned
   * (secrets/tokens); discover + campaign pause/resume have
   * their own send-claim closure below.
   */
  private drizzleWrite() {
    return marketingDrizzleWrite(this.flags, this.drizzleReads);
  }

  /** Packet30-D 'marketing.send-claim' selector (flag OFF). */
  private drizzleSendClaim() {
    return marketingDrizzleSend(this.flags, this.drizzleSend);
  }

  /**
   * Packet42-C 'marketing.connection-secret' selector (flag OFF):
   * create/update/remove only. Disconnect + token refresh stay
   * Prisma pinned (they decrypt the stored token for the provider
   * call); token columns are write-only on the SQL path, never
   * selected. Corners that must keep Prisma's validation error
   * (non-enum provider slug, dto.name) pass `eligible=false`.
   */
  private drizzleConnectionSecret(_eligible = true) {
    return marketingDrizzleConnectionSecret(
      this.flags,
      this.drizzleConnectionSecretRepo,
    );
  }

  /**
   * Packet58-C 'marketing.remove-connection-presence' (flag
   * OFF, fail-to-Prisma): remove() existence/activity probe
   * only — id + hasAccessToken/hasRefreshToken presence
   * booleans in SQL + ad-account count, token ciphertext
   * never selected. 'marketing.connection-secret' whole-op
   * remove keeps precedence (it returns before this
   * selector); the disconnect delegation and the Prisma
   * delete/audit legs are unchanged. Context-less /
   * flags-unwired stays Prisma; enabled-but-unwired throws
   * (selector, on the probe leg only).
   */

  /**
   * Packet63-C 'marketing.disconnect-connection-presence'
   * (flag OFF, fail-to-Prisma): disconnect() existence
   * probe only — id/status/platformSlug +
   * hasAccessToken/hasRefreshToken presence booleans in
   * SQL, token ciphertext never selected. Provider
   * revocation keeps an explicit Prisma secret select,
   * reached only when it will actually revoke; the
   * token-wipe update, ad-account deactivate and audit
   * legs are unchanged. Context-less / flags-unwired
   * stays Prisma; enabled-but-unwired throws (selector,
   * on the probe leg only). See
   * marketing-disconnect-connection-presence-drizzle.repository.ts.
   */
  private drizzleDisconnectConnectionPresenceSelection() {
    return selectMarketingDisconnectConnectionPresence(
      this.drizzleDisconnectConnectionPresence,
      this.flags,
    );
  }

  async create(dto: CreateConnectionDto, userId?: string) {
    await this.platforms.ensureDefaults();
    const secret = this.drizzleConnectionSecret(
      (MARKETING_PLATFORM_SLUGS as readonly string[]).includes(dto.provider),
    );
    // Packet61-G shadow (OFF): platform id/slug read leg
    // only; connection create/update/remove + token values
    // never shadowed/dual-executed.

    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleConnectionSecretRepo;
    const platform = await secret.repository.platformBySlug(
      secret.tenantId,
      dto.provider,
    );
    if (!platform) {
      const supported = MARKETING_PLATFORMS.map((p) => p.slug).join(', ');
      throw new BadRequestException(
        `Unsupported provider "${dto.provider}". Supported: ${supported}`,
      );
    }
    assertAttributionFeature(this.entitlements, platform.slug);

    // Manual-token connect is the advanced fallback; OAuth connect
    // (marketing/oauth/) is the primary path. The token is ALWAYS
    // validated with the provider — a client-supplied providerUserId
    // must never skip validation, and the adapter's {valid:false}
    // (it swallows provider errors) must not persist a dead token.
    if (!this.providerFactory.hasAdapter(platform.slug)) {
      throw new BadRequestException(
        `Manual token connect is not available for "${platform.slug}". Use one-click OAuth connect instead.`,
      );
    }
    const adapter = this.providerFactory.getAdapter(platform.slug);
    let providerUserId: string | undefined;
    try {
      const result = await adapter.validateConnection(dto.accessToken);
      if (!result.valid || !result.providerUserId) {
        throw new Error('provider rejected the token');
      }
      providerUserId = result.providerUserId;
    } catch (err) {
      throw new BadRequestException(
        `Token validation failed: ${err instanceof Error ? err.message : 'unknown error'}`,
      );
    }

    {
      // Ciphertext params only; token columns never selected back.
      return secret.repository.createConnection(secret.tenantId, {
        platformId: platform.id,
        providerSlug: platform.slug,
        providerUserId: providerUserId as string,
        accessTokenEnc: this.encryption.encrypt(dto.accessToken),
        refreshTokenEnc: dto.refreshToken
          ? this.encryption.encrypt(dto.refreshToken)
          : null,
        tokenExpiry: dto.tokenExpiry ? new Date(dto.tokenExpiry) : null,
        actorId: userId,
      });
    }
  }

  /**
   * Main list hides disconnected connections by default (Boss
   * 2026-12-09: history stays, viewable on demand via
   * ?includeDisconnected=true).
   */
  async list(includeDisconnected = false) {
    const drizzle = this.drizzleRead();
    const connections: any[] = await drizzle.repository.connectionsList(
      drizzle.tenantId,
      includeDisconnected,
    );
    return connections.map((c) => {
      const { accessTokenEnc, refreshTokenEnc, ...rest } = c as any;
      // Admin remove semantics: canDelete mirrors remove() exactly —
      // full delete only with zero ad accounts (any account, synced
      // or not, means history may exist → disconnect-only).
      const hasActivity = (c._count?.adAccounts ?? 0) > 0;
      return { ...rest, hasActivity, canDelete: !hasActivity };
    });
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const connection = await drizzle.repository.connectionDetail(
      drizzle.tenantId,
      id,
    );
    if (!connection) throw new NotFoundException('Connection not found');
    return this.sanitize(connection as any);
  }

  async update(id: string, dto: UpdateConnectionDto, userId?: string) {
    // dto.name has no column: keep Prisma's validation error.
    const secret = this.drizzleConnectionSecret(dto.name === undefined);
    const probe = await secret.repository.probeConnection(secret.tenantId, id);
    const existing = probe;
    if (!existing) throw new NotFoundException('Connection not found');

    const data: any = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.providerUserId !== undefined) {
      data.providerUserId = dto.providerUserId;
    } else if (dto.accessToken) {
      // Resolve platform from connection → platform
      const connWithPlatform = { platform: { slug: probe?.platformSlug } };
      const adapter = this.providerFactory.getAdapter(
        connWithPlatform?.platform?.slug ?? 'facebook',
      );
      try {
        const result = await adapter.validateConnection(dto.accessToken);
        if (!result.valid || !result.providerUserId) {
          throw new Error('provider rejected the token');
        }
        data.providerUserId = result.providerUserId;
      } catch (err) {
        throw new BadRequestException(
          `Token validation failed: ${err instanceof Error ? err.message : 'unknown error'}`,
        );
      }
    }
    if (dto.accessToken)
      data.accessTokenEnc = this.encryption.encrypt(dto.accessToken);
    if (dto.refreshToken)
      data.refreshTokenEnc = this.encryption.encrypt(dto.refreshToken);
    if (dto.tokenExpiry) data.tokenExpiry = new Date(dto.tokenExpiry);

    {
      return secret.repository.updateConnection(
        secret.tenantId,
        id,
        data,
        userId,
      );
    }
  }

  async disconnect(id: string, userId?: string) {
    // Packet63-C probe leg (flag OFF = Prisma findFirst,
    // projected to the probe shape before compare).
    const presence = this.drizzleDisconnectConnectionPresenceSelection();
    // Packet64-G shadow (OFF): disconnect existence-probe
    // dual-read compare only (token ciphertext projected to
    // presence booleans, never compared); provider
    // revocation, token wipe, deactivate and audit are
    // never dual-executed.

    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleDisconnectConnectionPresence;
    const probe = await presence.repository.findConnectionExistence(
      presence.tenantId,
      id,
    );
    if (!probe) throw new NotFoundException('Connection not found');
    // Best-effort provider-side revocation, then wipe stored tokens:
    // a disconnected connection must not retain usable credentials.
    // History (ad accounts, campaigns, funding) is preserved.
    let revoked = false;
    const slug = probe.platformSlug ?? '';
    const hasStoredToken = probe.hasAccessToken === true;
    if (this.oauthApps && isMarketingOAuthProvider(slug) && hasStoredToken) {
      try {
        const apps = await this.oauthApps.getApps();
        if (marketingProviderConfigured(apps, slug)) {
          // Ciphertext loads only here, on the explicit
          // Prisma secret leg that actually revokes
          // (probe/secret race pinned in the repository doc).
          const pinned = this.pinned();
          const secret = await pinned.repository.one(
            pinned.tenantId,
            'MarketingConnection',
            [['id', 'eq', id]],
            { select: ['accessTokenEnc', 'refreshTokenEnc'] },
          );
          if (secret?.accessTokenEnc) {
            revoked = await revokeProviderToken(slug, apps, {
              accessToken: this.encryption.decrypt(secret.accessTokenEnc),
              refreshToken: secret.refreshTokenEnc
                ? this.encryption.decrypt(secret.refreshTokenEnc)
                : null,
            });
          }
        }
      } catch (err) {
        this.logger.warn(
          `Provider token revocation failed for connection ${id}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    const pinned = this.pinned();
    const connection = await pinned.repository.write(
      pinned.tenantId,
      async (tx) => {
        const updated = await tx.update('MarketingConnection', id, {
          status: 'disconnected',
          accessTokenEnc: '',
          refreshTokenEnc: null,
          tokenExpiry: null,
        });
        await tx.updateMany('AdAccount', [['connectionId', 'eq', id]], {
          isActive: false,
        });
        await tx.create('MarketingAuditLog', {
          action: 'connection.disconnect',
          entityType: 'connection',
          entityId: id,
          actorId: userId ?? null,
          metadata: { providerRevoked: revoked },
        });
        return updated;
      },
    );
    return this.sanitize(connection as any);
  }

  /**
   * Remove semantics (Boss 2026-12-09): only a brand-new connection
   * with NO EcoMate activity can be fully deleted. Anything with ad
   * accounts / campaigns / funding / spend history is soft-disconnected
   * instead — history stays, hidden from the main list by default.
   */
  async remove(id: string, userId?: string) {
    const secret = this.drizzleConnectionSecret();
    {
      const result = await secret.repository.removeConnection(
        secret.tenantId,
        id,
        userId,
      );
      if (result.outcome === 'missing')
        throw new NotFoundException('Connection not found');
      if (result.outcome === 'has-activity') {
        // Disconnect (provider revoke decrypt) stays Prisma pinned.
        const disconnected = await this.disconnect(id, userId);
        return {
          success: true,
          deleted: false,
          disconnected: true,
          connection: disconnected,
        };
      }
      return { success: true, deleted: true, disconnected: false };
    }
  }

  async addAdAccount(dto: AddAdAccountDto, userId?: string) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.addAdAccountWrite(
        drizzle.tenantId,
        dto,
        userId,
        (slug) => assertAttributionFeature(this.entitlements, slug),
      );
    }
  }

  async discoverAdAccounts(dto: { connectionId: string }, userId?: string) {
    const send = this.drizzleSendClaim();
    {
      // Secret-free connection read; token load/decrypt stays
      // on the Prisma secret leg, provider list outside any
      // tx, then one locked apply tx (exactly-once creates).
      const conn = await send.repository.discoverConnection(
        send.tenantId,
        dto.connectionId,
      );
      if (!conn) throw new NotFoundException('Connection not found');
      assertAttributionFeature(this.entitlements, conn.platformSlug);
      const pinned = this.pinned();
      const secret = await pinned.repository.one(
        pinned.tenantId,
        'MarketingConnection',
        [['id', 'eq', dto.connectionId]],
      );
      if (!secret) throw new NotFoundException('Connection not found');
      const token = this.encryption.decrypt(secret.accessTokenEnc);
      const adapter = this.providerFactory.getAdapter(
        conn.platformSlug ?? 'facebook',
      );
      let accounts;
      try {
        accounts = await adapter.listAdAccounts(token);
      } catch (err) {
        throw new BadRequestException(
          `Failed to list ad accounts: ${err instanceof Error ? err.message : 'unknown error'}`,
        );
      }
      const applied = await send.repository.applyDiscoveredAccounts(
        send.tenantId,
        dto.connectionId,
        accounts,
        userId,
      );
      for (const skip of applied.skippedOtherConnection) {
        this.logger.warn(
          `Skipping ad account ${skip.providerAccountId}: already connected under connection ${skip.existingConnectionId}`,
        );
      }
      for (const providerAccountId of applied.skippedNoCurrency) {
        this.logger.warn(
          `Skipping ad account ${providerAccountId} (${accounts.find((a) => a.id === providerAccountId)?.name}): provider returned no currency`,
        );
      }
      return {
        discovered: applied.results.length,
        adAccounts: applied.results,
      };
    }
  }

  async updateAdAccount(id: string, dto: any) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.updateAdAccountWrite(drizzle.tenantId, id, {
        name: dto.name,
        status: dto.status,
        isActive: dto.isActive,
      });
    }
  }

  /**
   * Same remove semantics at ad-account level: full delete only when
   * brand-new (no campaigns, funding, payments, insights or product
   * assignments); otherwise deactivate + disconnect its connection
   * link stays for history, hidden from the main list by default.
   */
  async removeAdAccount(id: string, userId?: string) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.removeAdAccountWrite(
        drizzle.tenantId,
        id,
        userId,
      );
    }
  }

  /**
   * Disconnect-only removal (admin contract): stop sync, keep all
   * history, hide from the main list. Never deletes.
   */
  async disconnectAdAccount(id: string, userId?: string) {
    const drizzle = this.drizzleWrite();
    {
      const updated = await drizzle.repository.disconnectAdAccountWrite(
        drizzle.tenantId,
        id,
        userId,
      );
      return {
        success: true,
        deleted: false,
        disconnected: true,
        adAccount: updated,
      };
    }
  }

  async listAdAccountsPaginated(
    page = 1,
    perPage = 20,
    connectionId?: string,
    includeInactive = false,
  ) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 20));
    const where: any = includeInactive ? {} : { isActive: true };
    if (connectionId) where.connectionId = connectionId;
    const drizzle = this.drizzleRead();
    const { data, total } = await drizzle.repository.adAccountsPage(
      drizzle.tenantId,
      page,
      perPage,
      connectionId,
      includeInactive,
    );
    return {
      // hasActivity/canDelete mirror removeAdAccount(): insights and
      // assignments imply a campaign row, so campaign/funding/payment
      // counts are the complete activity signal.
      data: data.map((a: any) => {
        const hasActivity =
          (a._count?.campaigns ?? 0) > 0 ||
          (a._count?.fundingEntries ?? 0) > 0 ||
          (a._count?.payments ?? 0) > 0;
        return { ...a, hasActivity, canDelete: !hasActivity };
      }),
      total,
      page,
      perPage,
      totalPages: Math.ceil(total / perPage),
    };
  }

  async getAdAccount(id: string) {
    const drizzle = this.drizzleRead();
    const adAccount = await drizzle.repository.adAccountDetail(
      drizzle.tenantId,
      id,
    );
    if (!adAccount) throw new NotFoundException('Ad account not found');
    return adAccount;
  }

  async listCampaigns(
    page = 1,
    perPage = 20,
    adAccountId?: string,
    status?: string,
    search?: string,
    fromDate?: string,
    toDate?: string,
  ) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 20));
    const where: any = {};
    if (adAccountId) where.adAccountId = adAccountId;
    if (status === 'ARCHIVED') {
      // Archived/old is a local flag as well as a provider status.
      where.OR = [{ status: 'ARCHIVED' }, { isArchived: true }];
    } else if (status === 'DELETED') {
      where.OR = [{ status: 'DELETED' }, { deletedFromProvider: true }];
    } else if (status) {
      where.status = status;
    }
    if (search) {
      const searchOr = [{ name: { contains: search, mode: 'insensitive' } }];
      if (where.OR) {
        where.AND = [{ OR: where.OR }, { OR: searchOr }];
        delete where.OR;
      } else {
        where.OR = searchOr;
      }
    }
    const drizzle = this.drizzleRead();
    const { data, total } = await drizzle.repository.campaignsPage(
      drizzle.tenantId,
      page,
      perPage,
      {
        adAccountId,
        status,
        search,
      },
    );
    // Admin contract: with a date range, each campaign carries spend
    // aggregates + product assignment/suggestion for that range.
    // Without a range the payload is exactly as before.
    const enriched =
      fromDate || toDate
        ? await this.enrichEntities('campaign', data as any[], fromDate, toDate)
        : data;
    return {
      data: enriched,
      total,
      page,
      perPage,
      totalPages: Math.ceil(total / perPage),
    };
  }

  async getCampaign(id: string, fromDate?: string, toDate?: string) {
    const drizzle = this.drizzleRead();
    const campaign: any = await drizzle.repository.campaignDetail(
      drizzle.tenantId,
      id,
    );
    if (!campaign) throw new NotFoundException('Campaign not found');
    const [enrichedCampaign] = await this.enrichEntities(
      'campaign',
      [campaign as any],
      fromDate,
      toDate,
    );
    const adSets = await this.enrichEntities(
      'adset',
      (campaign.adSets ?? []) as any[],
      fromDate,
      toDate,
    );
    for (const adSet of adSets) {
      adSet.ads = await this.enrichEntities(
        'ad',
        (adSet.ads ?? []) as any[],
        fromDate,
        toDate,
      );
    }
    return { ...enrichedCampaign, adSets };
  }

  /**
   * Additive admin fields per entity: spend/impressions/clicks/
   * purchases aggregated over [fromDate, toDate] (only when a range
   * is given), assignedProduct (manual wins over auto) +
   * assignedProducts (full multi list) + assignmentSource, and a
   * suggestedProduct for unassigned entities (landing-URL slug 0.95,
   * name/slug match 0.8 — same signals as the entities service;
   * attributed-order mix stays on the suggestions endpoint).
   */
  private async enrichEntities(
    level: 'campaign' | 'adset' | 'ad',
    entities: any[],
    fromDate?: string,
    toDate?: string,
  ): Promise<any[]> {
    if (entities.length === 0) return entities;
    const ids = entities.map((e) => e.id);
    const fkKey =
      level === 'campaign'
        ? 'campaignId'
        : level === 'adset'
          ? 'adSetId'
          : 'adId';

    const drizzle = this.drizzleRead();
    const [assignments, spendById] = await Promise.all([
      drizzle.repository.entityAssignments(drizzle.tenantId, level, ids),
      fromDate || toDate
        ? this.spendAggregates(level, ids, fromDate, toDate)
        : Promise.resolve(new Map<string, any>()),
    ]);

    const productIds = [...new Set(assignments.map((a: any) => a.productId))];
    const products: any[] = productIds.length
      ? await drizzle.repository.productNamesByIds(drizzle.tenantId, productIds)
      : [];
    const productById = new Map(products.map((x: any) => [x.id, x]));
    const assignmentsByEntity = new Map<string, any[]>();
    for (const a of assignments as any[]) {
      const key = a[fkKey];
      if (!assignmentsByEntity.has(key)) assignmentsByEntity.set(key, []);
      assignmentsByEntity.get(key)!.push(a);
    }

    const unassigned = entities.filter(
      (e) => !assignmentsByEntity.get(e.id)?.length,
    );
    const suggestions = unassigned.length
      ? await this.suggestForEntities(unassigned)
      : new Map<string, any>();

    return entities.map((e) => {
      const rows = assignmentsByEntity.get(e.id) ?? [];
      const primary =
        rows.find((r: any) => r.source === 'manual') ?? rows[0] ?? null;
      const spend = spendById.get(e.id);
      return {
        ...e,
        ...(fromDate || toDate
          ? {
              spend: spend?.spend ?? 0,
              impressions: spend?.impressions ?? 0,
              clicks: spend?.clicks ?? 0,
              purchases: spend?.purchases ?? 0,
            }
          : {}),
        assignedProduct: primary
          ? {
              id: primary.productId,
              name: productById.get(primary.productId)?.name ?? null,
            }
          : null,
        assignedProducts: rows.map((r: any) => ({
          id: r.productId,
          name: productById.get(r.productId)?.name ?? null,
          source: r.source,
        })),
        assignmentSource: primary?.source ?? null,
        suggestedProduct: primary ? null : (suggestions.get(e.id) ?? null),
      };
    });
  }

  private async spendAggregates(
    level: 'campaign' | 'adset' | 'ad',
    ids: string[],
    fromDate?: string,
    toDate?: string,
  ): Promise<Map<string, any>> {
    const fkKey =
      level === 'campaign'
        ? 'campaignId'
        : level === 'adset'
          ? 'adSetId'
          : 'adId';
    const where: any = { [fkKey]: { in: ids } };
    where.date = {};
    if (fromDate) where.date.gte = new Date(`${fromDate}T00:00:00Z`);
    if (toDate) where.date.lte = new Date(`${toDate}T00:00:00Z`);
    const drizzle = this.drizzleRead();
    const grouped = (
      await drizzle.repository.entitySpendAggregates(
        drizzle.tenantId,
        level,
        ids,
        fromDate,
        toDate,
      )
    ).map((g) => ({ [fkKey]: g.entityId, _sum: g._sum }));
    return new Map(
      grouped.map((g: any) => [
        g[fkKey],
        {
          spend: Number(g._sum.spend ?? 0),
          impressions: g._sum.impressions ?? 0,
          clicks: g._sum.clicks ?? 0,
          purchases: g._sum.purchases ?? 0,
        },
      ]),
    );
  }

  private async suggestForEntities(entities: any[]): Promise<Map<string, any>> {
    const drizzle = this.drizzleRead();
    const products: any[] = await drizzle.repository.productSlugScan(
      drizzle.tenantId,
    );
    const norm = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const out = new Map<string, any>();
    for (const e of entities) {
      const landing = (e.landingUrl ?? '').toLowerCase();
      const nameNorm = norm(e.name ?? '');
      let best: any = null;
      for (const product of products as any[]) {
        if (!product.slug) continue;
        let confidence = 0;
        let reason = '';
        if (landing && landing.includes(product.slug.toLowerCase())) {
          confidence = 0.95;
          reason = 'landing_url';
        } else if (
          nameNorm.includes(norm(product.slug)) ||
          (product.name.length >= 4 && nameNorm.includes(norm(product.name)))
        ) {
          confidence = 0.8;
          reason = 'entity_name';
        }
        if (confidence > (best?.confidence ?? 0)) {
          best = { id: product.id, name: product.name, confidence, reason };
        }
      }
      if (best) out.set(e.id, best);
    }
    return out;
  }

  async updateCampaign(id: string, dto: any) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.updateCampaignWrite(drizzle.tenantId, id, {
        name: dto.name,
        isArchived: dto.isArchived,
      });
    }
  }

  async listInsights(
    campaignId?: string,
    adAccountId?: string,
    fromDate?: string,
    toDate?: string,
    page = 1,
    perPage = 20,
  ) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 20));
    const where: any = {};
    if (campaignId) where.campaignId = campaignId;
    if (adAccountId) where.campaign = { adAccountId };
    if (fromDate || toDate) {
      where.date = {};
      if (fromDate) where.date.gte = new Date(`${fromDate}T00:00:00Z`);
      if (toDate) where.date.lte = new Date(`${toDate}T23:59:59Z`);
    }
    const drizzle = this.drizzleRead();
    const { data, total } = await drizzle.repository.insightsPage(
      drizzle.tenantId,
      { campaignId, adAccountId, fromDate, toDate },
      page,
      perPage,
    );
    return {
      data,
      total,
      page,
      perPage,
      totalPages: Math.ceil(total / perPage),
    };
  }

  async listAudit(page = 1, perPage = 20) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 20));
    const drizzle = this.drizzleRead();
    const { data, total } = await drizzle.repository.auditPage(
      drizzle.tenantId,
      page,
      perPage,
    );
    return {
      data,
      total,
      page,
      perPage,
      totalPages: Math.ceil(total / perPage),
    };
  }

  getDecryptedToken(connection): {
    token: string;
    refreshToken: string | null;
  } {
    return {
      token: this.encryption.decrypt(connection.accessTokenEnc),
      refreshToken: connection.refreshTokenEnc
        ? this.encryption.decrypt(connection.refreshTokenEnc)
        : null,
    };
  }

  /**
   * Refresh a connection's access token, dispatched per provider:
   * - Meta: fb_exchange_token → new long-lived token (~60 d)
   * - Google Ads: refresh_token grant → new access token (~1 h)
   * - TikTok: refresh_token grant (short-term tokens only; long-term
   *   tokens do not expire and refresh is a no-op returning current)
   * App credentials come from the console/platform config
   * (MarketingOAuthAppsClient). The legacy per-tenant SystemSetting
   * pair (marketing_app_id/secret) is honoured ONLY as a Meta fallback
   * while the console row is unconfigured, so existing manual Meta
   * connections keep refreshing during migration.
   * Returns the sanitized connection, or null when refresh is not
   * possible/configured. invalid_grant-style failures mark the
   * connection `expired` so the UI can prompt reconnect.
   */
  async refreshLongLivedToken(connectionId: string) {
    const pinned = this.pinned();
    const connection = await pinned.repository.connectionWithPlatform(
      pinned.tenantId,
      connectionId,
    );
    if (!connection) {
      this.logger.warn(
        `Token refresh skipped: connection ${connectionId} not found`,
      );
      return null;
    }
    if (!connection.accessTokenEnc) {
      this.logger.warn(
        `Token refresh skipped: connection ${connectionId} has no stored token`,
      );
      return null;
    }
    const slug = connection.platform?.slug ?? '';
    const { token, refreshToken } = this.getDecryptedToken(connection);

    try {
      let result: {
        accessToken: string;
        refreshToken: string | null;
        expiresIn: number | null;
      } | null = null;

      const apps = this.oauthApps ? await this.oauthApps.getApps() : null;
      if (
        apps &&
        isMarketingOAuthProvider(slug) &&
        marketingProviderConfigured(apps, slug)
      ) {
        result = await refreshProviderToken(slug, apps, {
          accessToken: token,
          refreshToken,
        });
        if (!result) {
          // Non-expiring token (TikTok long-term): nothing to do.
          // NOTE: refresh returns the INTERNAL row (encrypted token
          // fields present) because withTokenRefresh decrypts from it;
          // HTTP callers must sanitize before responding.
          return connection as any;
        }
      } else if (slug === 'facebook') {
        const [appIdValue, appSecretValue] = await Promise.all([
          pinned.repository.systemSettingValue(pinned.tenantId, APP_ID_SETTING),
          pinned.repository.systemSettingValue(
            pinned.tenantId,
            APP_SECRET_SETTING,
          ),
        ]);
        if (!appIdValue || !appSecretValue) {
          this.logger.warn(
            `Token refresh skipped: ${slug} app not configured in console and ${APP_ID_SETTING}/${APP_SECRET_SETTING} not set`,
          );
          return null;
        }
        const adapter = this.providerFactory.getAdapter(slug);
        const exchanged = await adapter.refreshToken(
          token,
          appIdValue,
          appSecretValue,
        );
        result = {
          accessToken: exchanged.accessToken,
          refreshToken,
          expiresIn: exchanged.expiresIn ?? null,
        };
      } else {
        this.logger.warn(
          `Token refresh skipped: ${slug} app not configured in console (Settings \u2192 Marketing OAuth)`,
        );
        return null;
      }

      if (!result?.accessToken) {
        this.logger.warn(
          `Token refresh failed for connection ${connectionId}: no access_token returned`,
        );
        return null;
      }

      const updated = await pinned.repository.updateConnectionWithPlatform(
        pinned.tenantId,
        connectionId,
        {
          accessTokenEnc: this.encryption.encrypt(result.accessToken),
          refreshTokenEnc: result.refreshToken
            ? this.encryption.encrypt(result.refreshToken)
            : connection.refreshTokenEnc,
          tokenExpiry: result.expiresIn
            ? new Date(Date.now() + Number(result.expiresIn) * 1000)
            : null,
          status: 'connected',
          lastError: null,
        },
      );
      await pinned.repository.audit(pinned.tenantId, {
        action: 'connection.token_refresh',
        entityType: 'connection',
        entityId: connectionId,
        metadata: { provider: slug || null },
      });
      this.logger.log(
        `Token refreshed for connection ${connectionId} (${slug})`,
      );
      return updated as any; // internal row — see note above
    } catch (err) {
      const reconnect =
        err instanceof MarketingOAuthProviderError && err.reconnectRequired;
      this.logger.warn(
        `Token refresh failed for connection ${connectionId}: ${err instanceof Error ? err.message : err}`,
      );
      if (reconnect) {
        await pinned.repository
          .update(pinned.tenantId, 'MarketingConnection', connectionId, {
            status: 'expired',
            lastError:
              'Authorization expired or revoked. Reconnect the account.',
          })
          .catch(() => undefined);
      }
      return null;
    }
  }

  async pauseCampaign(campaignId: string, userId?: string) {
    return this.setCampaignStatus(campaignId, 'PAUSED', userId);
  }

  async resumeCampaign(campaignId: string, userId?: string) {
    return this.setCampaignStatus(campaignId, 'ACTIVE', userId);
  }

  private async setCampaignStatus(
    campaignId: string,
    status: 'PAUSED' | 'ACTIVE',
    userId?: string,
  ) {
    const send = this.drizzleSendClaim();
    {
      // Claim tx (conditional flip, exactly one sender);
      // provider send + Prisma secret leg outside the tx.
      const verb = status === 'PAUSED' ? 'pause' : 'resume';
      const claim = await send.repository.claimEntityStatus(
        send.tenantId,
        'campaign',
        campaignId,
        status,
        { clearArchived: false },
        (c) => {
          if (!c.connectionId) {
            throw new BadRequestException('Campaign not found');
          }
        },
      );
      if (!claim) throw new BadRequestException('Campaign not found');
      if (!claim.claimed) return { ok: true, status };
      try {
        const pinned = this.pinned();
        const secret = await pinned.repository.one(
          pinned.tenantId,
          'MarketingConnection',
          [['id', 'eq', claim.connectionId as string]],
        );
        if (!secret) throw new Error('connection not found');
        const { token } = this.getDecryptedToken(secret);
        const adapter = this.providerFactory.getAdapter(
          claim.platformSlug ?? 'facebook',
        );
        if (adapter.setEntityStatus) {
          await adapter.setEntityStatus(
            token,
            'campaign',
            claim.providerEntityId,
            status,
            { providerAccountId: claim.providerAccountId },
          );
        } else if (status === 'PAUSED') {
          await adapter.pauseCampaign(token, claim.providerEntityId);
        } else {
          await adapter.resumeCampaign(token, claim.providerEntityId);
        }
      } catch (err) {
        await send.repository
          .revertEntityStatus(send.tenantId, claim, status)
          .catch(() => undefined);
        throw new BadRequestException(
          `Failed to ${verb} campaign: ${err instanceof Error ? err.message : 'unknown error'}`,
        );
      }
      await send.repository.finalizeEntityStatus(
        send.tenantId,
        'campaign',
        campaignId,
        status,
        {
          clearArchived: false,
          audit: {
            action: `campaign.${verb}`,
            entityType: 'campaign',
            actorId: userId,
          },
        },
      );
      return { ok: true, status };
    }
  }

  private sanitize(connection: any) {
    const { accessTokenEnc, refreshTokenEnc, ...rest } = connection;
    return rest;
  }
}
