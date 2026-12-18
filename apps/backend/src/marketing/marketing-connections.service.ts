import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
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
import {
  MarketingRemoveConnectionPresenceDrizzleRepository,
  selectMarketingRemoveConnectionPresence,
} from './marketing-remove-connection-presence-drizzle.repository';
import {
  MarketingDisconnectConnectionPresenceDrizzleRepository,
  selectMarketingDisconnectConnectionPresence,
} from './marketing-disconnect-connection-presence-drizzle.repository';
import { EncryptionService } from '../common/utils/encryption';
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
  private drizzleConnectionSecret(eligible = true) {
    if (!eligible) return null;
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
  private drizzleRemoveConnectionPresenceSelection() {
    return selectMarketingRemoveConnectionPresence(
      this.drizzleRemoveConnectionPresence,
      this.flags,
    );
  }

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
    const prismaLeg = async () => {
      const row = await this.prisma.marketingPlatform.findFirst({
        where: { slug: dto.provider as any },
      });
      return row ? { id: row.id, slug: row.slug as string } : null;
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleConnectionSecretRepo;
    const platform = secret
      ? await secret.repository.platformBySlug(secret.tenantId, dto.provider)
      : ((await shadowReadOrNull(
          this.shadow,
          'marketing.connection-secret',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? () => repo.platformBySlug(tenantId, dto.provider)
            : null,
        )) ?? (await prismaLeg()));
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

    if (secret) {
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
    const connection = await this.prisma.marketingConnection.create({
      data: {
        platformId: platform.id,
        providerUserId,
        accessTokenEnc: this.encryption.encrypt(dto.accessToken),
        refreshTokenEnc: dto.refreshToken
          ? this.encryption.encrypt(dto.refreshToken)
          : null,
        tokenExpiry: dto.tokenExpiry ? new Date(dto.tokenExpiry) : null,
        status: 'connected',
      },
      include: { platform: true, _count: { select: { adAccounts: true } } },
    });

    await this.prisma.marketingAuditLog.create({
      data: {
        action: 'connection.create',
        entityType: 'connection',
        entityId: connection.id,
        actorId: userId,
        metadata: { provider: platform.slug },
      },
    });

    return this.sanitize(connection);
  }

  /**
   * Main list hides disconnected connections by default (Boss
   * 2026-12-09: history stays, viewable on demand via
   * ?includeDisconnected=true).
   */
  async list(includeDisconnected = false) {
    const drizzle = this.drizzleRead();
    const connections: any[] = drizzle
      ? await drizzle.repository.connectionsList(
          drizzle.tenantId, includeDisconnected,
        )
      : await this.prisma.marketingConnection.findMany({
      where: includeDisconnected ? {} : { status: { not: 'disconnected' } },
      orderBy: { createdAt: 'desc' },
        include: {
          platform: true,
          _count: { select: { adAccounts: true } },
        },
      });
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
    const connection = drizzle
      ? await drizzle.repository.connectionDetail(drizzle.tenantId, id)
      : await this.prisma.marketingConnection.findFirst({
          where: { id },
          include: { platform: true, adAccounts: true },
        });
    if (!connection) throw new NotFoundException('Connection not found');
    return this.sanitize(connection as any);
  }

  async update(id: string, dto: UpdateConnectionDto, userId?: string) {
    // dto.name has no column: keep Prisma's validation error.
    const secret = this.drizzleConnectionSecret(dto.name === undefined);
    const probe = secret
      ? await secret.repository.probeConnection(secret.tenantId, id)
      : null;
    const existing = secret
      ? probe
      : await this.prisma.marketingConnection.findFirst({
          where: { id },
        });
    if (!existing) throw new NotFoundException('Connection not found');

    const data: any = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.providerUserId !== undefined) {
      data.providerUserId = dto.providerUserId;
    } else if (dto.accessToken) {
      // Resolve platform from connection → platform
      const connWithPlatform = secret
        ? { platform: { slug: probe?.platformSlug } }
        : await this.prisma.marketingConnection.findFirst({
            where: { id },
            include: { platform: true },
          });
      const adapter = this.providerFactory.getAdapter(connWithPlatform?.platform?.slug ?? 'facebook');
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
    if (dto.accessToken) data.accessTokenEnc = this.encryption.encrypt(dto.accessToken);
    if (dto.refreshToken) data.refreshTokenEnc = this.encryption.encrypt(dto.refreshToken);
    if (dto.tokenExpiry) data.tokenExpiry = new Date(dto.tokenExpiry);

    if (secret) {
      return secret.repository.updateConnection(
        secret.tenantId,
        id,
        data,
        userId,
      );
    }
    const connection = await this.prisma.marketingConnection.update({
      where: { id },
      data,
      include: { platform: true },
    });

    await this.prisma.marketingAuditLog.create({
      data: {
        action: 'connection.update',
        entityType: 'connection',
        entityId: id,
        actorId: userId,
      },
    });

    return this.sanitize(connection as any);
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
    const prismaLeg = async () => {
      const row = await this.prisma.marketingConnection.findFirst({
        where: { id },
        include: { platform: true },
      });
      return row
        ? {
            id: row.id,
            status: row.status as string,
            platformSlug:
              ((row as any).platform?.slug as string | undefined) ?? null,
            hasAccessToken: Boolean((row as any).accessTokenEnc),
            hasRefreshToken: Boolean((row as any).refreshTokenEnc),
          }
        : null;
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleDisconnectConnectionPresence;
    const probe = presence
      ? await presence.repository.findConnectionExistence(
          presence.tenantId,
          id,
        )
      : ((await shadowReadOrNull(
          this.shadow,
          'marketing.disconnect-connection-presence',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? () => repo.findConnectionExistence(tenantId, id)
            : null,
        )) ?? (await prismaLeg()));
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
          const secret = await this.prisma.marketingConnection.findFirst({
            where: { id },
            select: { accessTokenEnc: true, refreshTokenEnc: true },
          });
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
    const connection = await this.prisma.marketingConnection.update({
      where: { id },
      data: {
        status: 'disconnected',
        accessTokenEnc: '',
        refreshTokenEnc: null,
        tokenExpiry: null,
      },
    });
    await this.prisma.adAccount.updateMany({
      where: { connectionId: id },
      data: { isActive: false },
    });
    await this.prisma.marketingAuditLog.create({
      data: {
        action: 'connection.disconnect',
        entityType: 'connection',
        entityId: id,
        actorId: userId,
        metadata: { providerRevoked: revoked },
      },
    });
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
    if (secret) {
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
        return { success: true, deleted: false, disconnected: true, connection: disconnected };
      }
      return { success: true, deleted: true, disconnected: false };
    }
    const presence = this.drizzleRemoveConnectionPresenceSelection();
    const probe = presence
      ? await presence.repository.findConnectionExistence(
          presence.tenantId,
          id,
        )
      : null;
    // Packet59-G shadow (OFF): existence/token-presence
    // dual-read compare (Prisma leg projected/redacted
    // before compare, token ciphertext never compared);
    // disconnect/delete/audit never dual-executed.
    const prismaLeg = async () => {
      const row = await this.prisma.marketingConnection.findFirst({
        where: { id },
        include: { _count: { select: { adAccounts: true } } },
      });
      return row
        ? {
            id: row.id,
            hasAccessToken: Boolean(row.accessTokenEnc),
            hasRefreshToken: Boolean(row.refreshTokenEnc),
            adAccountCount: row._count.adAccounts,
          }
        : null;
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleRemoveConnectionPresence;
    const shadowProbe = presence
      ? probe
      : ((await shadowReadOrNull(
          this.shadow,
          'marketing.remove-connection-presence',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? () => repo.findConnectionExistence(tenantId, id)
            : null,
        )) ?? (await prismaLeg()));
    const existing = shadowProbe
      ? {
          id: shadowProbe.id,
          _count: { adAccounts: shadowProbe.adAccountCount },
        }
      : null;
    if (!existing) throw new NotFoundException('Connection not found');
    if (existing._count.adAccounts > 0) {
      const disconnected = await this.disconnect(id, userId);
      return { success: true, deleted: false, disconnected: true, connection: disconnected };
    }
    await this.prisma.marketingConnection.delete({ where: { id } });
    await this.prisma.marketingAuditLog.create({
      data: {
        action: 'connection.delete',
        entityType: 'connection',
        entityId: id,
        actorId: userId,
      },
    });
    return { success: true, deleted: true, disconnected: false };
  }

  async addAdAccount(dto: AddAdAccountDto, userId?: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.addAdAccountWrite(
        drizzle.tenantId,
        dto,
        userId,
        (slug) => assertAttributionFeature(this.entitlements, slug),
      );
    }
    const connection = await this.prisma.marketingConnection.findFirst({
      where: { id: dto.connectionId },
      include: { platform: true },
    });
    if (!connection) throw new NotFoundException('Connection not found');
    assertAttributionFeature(
      this.entitlements,
      (connection as any).platform?.slug,
    );

    const existing = await this.prisma.adAccount.findFirst({
      where: { providerAccountId: dto.providerAccountId },
      include: { connection: { select: { status: true } } },
    });
    if (existing) {
      const isDisconnected =
        !existing.isActive ||
        existing.status === 'DISCONNECTED' ||
        existing.connection?.status !== 'connected';
      if (!isDisconnected) {
        throw new ConflictException(
          'This ad account is already connected. It already exists in Marketing Attribution — no duplicate was created.',
        );
      }
      // Disconnected existing account: re-enable the same row on
      // this connection, history preserved (Boss 2026-12-09).
      const reEnabled = await this.prisma.adAccount.update({
        where: { id: existing.id },
        data: {
          connectionId: connection.id,
          name: dto.name,
          status: dto.status ?? 'ACTIVE',
          isActive: true,
        },
        include: { connection: { include: { platform: true } } },
      });
      await this.prisma.marketingAuditLog.create({
        data: {
          action: 'ad_account.re_enable',
          entityType: 'ad_account',
          entityId: reEnabled.id,
          actorId: userId,
          metadata: { providerAccountId: dto.providerAccountId },
        },
      });
      return reEnabled;
    }

    const adAccount = await this.prisma.adAccount.create({
      data: {
        connectionId: connection.id,
        providerAccountId: dto.providerAccountId,
        name: dto.name,
        currency: dto.currency ?? 'USD',
        timezone: dto.timezone,
        status: dto.status ?? 'ACTIVE',
      },
      include: { connection: { include: { platform: true } } },
    });

    await this.prisma.marketingAuditLog.create({
      data: {
        action: 'ad_account.add',
        entityType: 'ad_account',
        entityId: adAccount.id,
        actorId: userId,
        metadata: { providerAccountId: dto.providerAccountId },
      },
    });

    return adAccount;
  }

  async discoverAdAccounts(dto: { connectionId: string }, userId?: string) {
    const send = this.drizzleSendClaim();
    if (send) {
      // Secret-free connection read; token load/decrypt stays
      // on the Prisma secret leg, provider list outside any
      // tx, then one locked apply tx (exactly-once creates).
      const conn = await send.repository.discoverConnection(
        send.tenantId,
        dto.connectionId,
      );
      if (!conn) throw new NotFoundException('Connection not found');
      assertAttributionFeature(this.entitlements, conn.platformSlug);
      const secret = await this.prisma.marketingConnection.findFirst({
        where: { id: dto.connectionId },
      });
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
    const connection = await this.prisma.marketingConnection.findFirst({
      where: { id: dto.connectionId },
      include: { platform: true },
    });
    if (!connection) throw new NotFoundException('Connection not found');
    assertAttributionFeature(this.entitlements, connection.platform?.slug);

    const token = this.encryption.decrypt(connection.accessTokenEnc);
    const adapter = this.providerFactory.getAdapter(connection.platform?.slug ?? 'facebook');
    let accounts;
    try {
      accounts = await adapter.listAdAccounts(token);
    } catch (err) {
      throw new BadRequestException(
        `Failed to list ad accounts: ${err instanceof Error ? err.message : 'unknown error'}`,
      );
    }

    const results: any[] = [];
    for (const acc of accounts) {
      const existing = await this.prisma.adAccount.findFirst({
        where: { providerAccountId: acc.id },
        include: { connection: { select: { status: true } } },
      });
      if (existing) {
        const isDisconnected =
          !existing.isActive ||
          existing.status === 'DISCONNECTED' ||
          existing.connection?.status !== 'connected';
        if (existing.connectionId !== connection.id && !isDisconnected) {
          // Already connected under another connection in this tenant:
          // never silently re-point or mutate it from here.
          this.logger.warn(
            `Skipping ad account ${acc.id}: already connected under connection ${existing.connectionId}`,
          );
          continue;
        }
        // Same connection, or a disconnected existing account being
        // re-enabled onto this connection (history preserved).
        results.push(await this.prisma.adAccount.update({
          where: { id: existing.id },
          data: {
            connectionId: connection.id,
            name: acc.name,
            status: 'ACTIVE',
            isActive: true,
          },
        }));
        continue;
      }
      // Ad Account currency must be present — without it, financial records
      // (allocations, insights, consumptions) would be attributed to the wrong
      // currency.  Skip accounts missing currency rather than silently
      // manufacturing a potentially incorrect USD record.
      if (!acc.currency) {
        this.logger.warn(
          `Skipping ad account ${acc.id} (${acc.name}): provider returned no currency`,
        );
        continue;
      }
      results.push(
        await this.prisma.adAccount.create({
          data: {
            connectionId: connection.id,
            providerAccountId: acc.id,
            name: acc.name,
            currency: acc.currency,
            timezone: acc.timezone_name,
            status: acc.account_status === 1 ? 'ACTIVE' : String(acc.account_status),
          },
        }),
      );
    }

    await this.prisma.marketingAuditLog.create({
      data: {
        action: 'ad_account.discover',
        entityType: 'connection',
        entityId: connection.id,
        actorId: userId,
        metadata: { discovered: results.length },
      },
    });

    return { discovered: results.length, adAccounts: results };
  }

  async updateAdAccount(id: string, dto: any) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.updateAdAccountWrite(drizzle.tenantId, id, {
        name: dto.name,
        status: dto.status,
        isActive: dto.isActive,
      });
    }
    const existing = await this.prisma.adAccount.findFirst({ where: { id } });
    if (!existing) throw new NotFoundException('Ad account not found');
    return this.prisma.adAccount.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });
  }

  /**
   * Same remove semantics at ad-account level: full delete only when
   * brand-new (no campaigns, funding, payments, insights or product
   * assignments); otherwise deactivate + disconnect its connection
   * link stays for history, hidden from the main list by default.
   */
  async removeAdAccount(id: string, userId?: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.removeAdAccountWrite(
        drizzle.tenantId,
        id,
        userId,
      );
    }
    const existing = await this.prisma.adAccount.findFirst({
      where: { id },
      include: {
        _count: {
          select: { campaigns: true, fundingEntries: true, payments: true },
        },
      },
    });
    if (!existing) throw new NotFoundException('Ad account not found');
    const [insightCount, assignmentCount] = await Promise.all([
      this.prisma.marketingCampaignInsight.count({
        where: { campaign: { adAccountId: id } },
      }),
      (this.prisma as any).marketingProductAssignment?.count({
        where: {
          OR: [
            { campaign: { adAccountId: id } },
            { adSet: { campaign: { adAccountId: id } } },
            { ad: { adSet: { campaign: { adAccountId: id } } } },
          ],
        },
      })?.catch(() => 0) ?? Promise.resolve(0),
    ]);
    const hasActivity =
      existing._count.campaigns > 0 ||
      existing._count.fundingEntries > 0 ||
      existing._count.payments > 0 ||
      insightCount > 0 ||
      assignmentCount > 0;
    if (hasActivity) {
      return this.disconnectAdAccount(id, userId);
    }
    await this.prisma.adAccount.delete({ where: { id } });
    await this.prisma.marketingAuditLog.create({
      data: {
        action: 'ad_account.delete',
        entityType: 'ad_account',
        entityId: id,
        actorId: userId,
      },
    });
    return { success: true, deleted: true, disconnected: false };
  }

  /**
   * Disconnect-only removal (admin contract): stop sync, keep all
   * history, hide from the main list. Never deletes.
   */
  async disconnectAdAccount(id: string, userId?: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const updated = await drizzle.repository.disconnectAdAccountWrite(
        drizzle.tenantId,
        id,
        userId,
      );
      return { success: true, deleted: false, disconnected: true, adAccount: updated };
    }
    const existing = await this.prisma.adAccount.findFirst({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Ad account not found');
    const updated = await this.prisma.adAccount.update({
      where: { id },
      data: { isActive: false, status: 'DISCONNECTED' },
    });
    await this.prisma.marketingAuditLog.create({
      data: {
        action: 'ad_account.soft_disconnect',
        entityType: 'ad_account',
        entityId: id,
        actorId: userId,
      },
    });
    return { success: true, deleted: false, disconnected: true, adAccount: updated };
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
    const { data, total } = drizzle
      ? await drizzle.repository.adAccountsPage(
          drizzle.tenantId, page, perPage, connectionId, includeInactive,
        )
      : await (async () => {
          const [data, total] = await Promise.all([
      this.prisma.adAccount.findMany({
        where,
        include: {
          // Select, never include: the connection row carries
          // encrypted token fields that must not reach a tenant.
          connection: {
            select: {
              id: true,
              status: true,
              providerUserId: true,
              createdAt: true,
              platform: true,
            },
          },
          _count: {
            select: { campaigns: true, fundingEntries: true, payments: true },
          },
          syncStatus: true,
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * perPage,
        take: perPage,
      }),
            this.prisma.adAccount.count({ where }),
          ]);
          return { data, total };
        })();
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
    const adAccount = drizzle
      ? await drizzle.repository.adAccountDetail(drizzle.tenantId, id)
      : await this.prisma.adAccount.findFirst({
      where: { id },
      include: {
        connection: {
          select: {
            id: true,
            status: true,
            providerUserId: true,
            createdAt: true,
            platform: true,
          },
        },
        syncStatus: true,
        campaigns: { orderBy: { name: 'asc' } },
      },
    });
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
    const { data, total } = drizzle
      ? await drizzle.repository.campaignsPage(drizzle.tenantId, page, perPage, {
          adAccountId, status, search,
        })
      : await (async () => {
          const [data, total] = await Promise.all([
            this.prisma.marketingCampaign.findMany({
        where,
        include: {
          adAccount: { select: { id: true, name: true, providerAccountId: true } },
          _count: { select: { adSets: true, orderAttributions: true } },
        },
        orderBy: [{ updatedAt: 'desc' }],
        skip: (page - 1) * perPage,
        take: perPage,
      }),
            this.prisma.marketingCampaign.count({ where }),
          ]);
          return { data, total };
        })();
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
    const campaign: any = drizzle
      ? await drizzle.repository.campaignDetail(drizzle.tenantId, id)
      : await this.prisma.marketingCampaign.findFirst({
      where: { id },
      include: {
        adAccount: {
          include: {
            connection: {
              select: {
                id: true,
                status: true,
                providerUserId: true,
                createdAt: true,
                platform: true,
              },
            },
          },
        },
        adSets: { include: { ads: true } },
      },
    });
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
      level === 'campaign' ? 'campaignId' : level === 'adset' ? 'adSetId' : 'adId';

    const drizzle = this.drizzleRead();
    const [assignments, spendById] = await Promise.all([
      drizzle
        ? drizzle.repository.entityAssignments(drizzle.tenantId, level, ids)
        : this.prisma.marketingProductAssignment.findMany({
            where: { level, [fkKey]: { in: ids } },
            orderBy: { createdAt: 'asc' },
          }),
      fromDate || toDate
        ? this.spendAggregates(level, ids, fromDate, toDate)
        : Promise.resolve(new Map<string, any>()),
    ]);

    const productIds = [...new Set(assignments.map((a: any) => a.productId))];
    const products: any[] = productIds.length
      ? drizzle
        ? await drizzle.repository.productNamesByIds(drizzle.tenantId, productIds)
        : await this.prisma.product.findMany({
            where: { id: { in: productIds } },
            select: { id: true, name: true },
          })
      : [];
    const productById = new Map(products.map((x: any) => [x.id, x]));
    const assignmentsByEntity = new Map<string, any[]>();
    for (const a of assignments as any[]) {
      const key = a[fkKey];
      if (!assignmentsByEntity.has(key)) assignmentsByEntity.set(key, []);
      assignmentsByEntity.get(key)!.push(a);
    }

    const unassigned = entities.filter(
      (e) => !(assignmentsByEntity.get(e.id)?.length),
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
      level === 'campaign' ? 'campaignId' : level === 'adset' ? 'adSetId' : 'adId';
    const where: any = { [fkKey]: { in: ids } };
    where.date = {};
    if (fromDate) where.date.gte = new Date(`${fromDate}T00:00:00Z`);
    if (toDate) where.date.lte = new Date(`${toDate}T00:00:00Z`);
    const drizzle = this.drizzleRead();
    const grouped = drizzle
      ? (
          await drizzle.repository.entitySpendAggregates(
            drizzle.tenantId, level, ids, fromDate, toDate,
          )
        ).map((g) => ({ [fkKey]: g.entityId, _sum: g._sum }))
      : await (async () => {
          const model: any =
            level === 'campaign'
              ? this.prisma.marketingCampaignInsight
              : level === 'adset'
                ? this.prisma.marketingAdSetInsight
                : this.prisma.marketingAdInsight;
          return model.groupBy({
            by: [fkKey],
            where,
            _sum: { spend: true, impressions: true, clicks: true, purchases: true },
          });
        })();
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

  private async suggestForEntities(
    entities: any[],
  ): Promise<Map<string, any>> {
    const drizzle = this.drizzleRead();
    const products: any[] = drizzle
      ? await drizzle.repository.productSlugScan(drizzle.tenantId)
      : await this.prisma.product.findMany({
          select: { id: true, name: true, slug: true },
          take: 5000,
        });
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
    if (drizzle) {
      return drizzle.repository.updateCampaignWrite(drizzle.tenantId, id, {
        name: dto.name,
        isArchived: dto.isArchived,
      });
    }
    const existing = await this.prisma.marketingCampaign.findFirst({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Campaign not found');
    return this.prisma.marketingCampaign.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.isArchived !== undefined ? { isArchived: dto.isArchived } : {}),
      },
    });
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
    const { data, total } = drizzle
      ? await drizzle.repository.insightsPage(
          drizzle.tenantId,
          { campaignId, adAccountId, fromDate, toDate },
          page,
          perPage,
        )
      : await (async () => {
          const [data, total] = await Promise.all([
            this.prisma.marketingCampaignInsight.findMany({
        where,
        include: { campaign: { select: { id: true, name: true } } },
        orderBy: [{ date: 'desc' }],
        skip: (page - 1) * perPage,
        take: perPage,
      }),
            this.prisma.marketingCampaignInsight.count({ where }),
          ]);
          return { data, total };
        })();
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
    const { data, total } = drizzle
      ? await drizzle.repository.auditPage(drizzle.tenantId, page, perPage)
      : await (async () => {
          const [data, total] = await Promise.all([
            this.prisma.marketingAuditLog.findMany({
              orderBy: { createdAt: 'desc' },
              skip: (page - 1) * perPage,
              take: perPage,
            }),
            this.prisma.marketingAuditLog.count(),
          ]);
          return { data, total };
        })();
    return {
      data,
      total,
      page,
      perPage,
      totalPages: Math.ceil(total / perPage),
    };
  }

  getDecryptedToken(connection): { token: string; refreshToken: string | null } {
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
    const connection = await this.prisma.marketingConnection.findFirst({
      where: { id: connectionId },
      include: { platform: true },
    });
    if (!connection) {
      this.logger.warn(`Token refresh skipped: connection ${connectionId} not found`);
      return null;
    }
    if (!connection.accessTokenEnc) {
      this.logger.warn(`Token refresh skipped: connection ${connectionId} has no stored token`);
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
      if (apps && isMarketingOAuthProvider(slug) && marketingProviderConfigured(apps, slug)) {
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
        const [appIdSetting, appSecretSetting] = await Promise.all([
          this.prisma.systemSetting.findFirst({ where: { key: APP_ID_SETTING } }),
          this.prisma.systemSetting.findFirst({ where: { key: APP_SECRET_SETTING } }),
        ]);
        if (!appIdSetting?.value || !appSecretSetting?.value) {
          this.logger.warn(
            `Token refresh skipped: ${slug} app not configured in console and ${APP_ID_SETTING}/${APP_SECRET_SETTING} not set`,
          );
          return null;
        }
        const adapter = this.providerFactory.getAdapter(slug);
        const exchanged = await adapter.refreshToken(
          token,
          appIdSetting.value,
          appSecretSetting.value,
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

      const updated = await this.prisma.marketingConnection.update({
        where: { id: connectionId },
        data: {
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
        include: { platform: true },
      });
      await this.prisma.marketingAuditLog.create({
        data: {
          action: 'connection.token_refresh',
          entityType: 'connection',
          entityId: connectionId,
          metadata: { provider: slug || null },
        },
      });
      this.logger.log(`Token refreshed for connection ${connectionId} (${slug})`);
      return updated as any; // internal row — see note above
    } catch (err) {
      const reconnect =
        err instanceof MarketingOAuthProviderError && err.reconnectRequired;
      this.logger.warn(
        `Token refresh failed for connection ${connectionId}: ${err instanceof Error ? err.message : err}`,
      );
      if (reconnect) {
        await this.prisma.marketingConnection
          .update({
            where: { id: connectionId },
            data: {
              status: 'expired',
              lastError: 'Authorization expired or revoked. Reconnect the account.',
            },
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
    if (send) {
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
        const secret = await this.prisma.marketingConnection.findFirst({
          where: { id: claim.connectionId as string },
        });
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
    const campaign = await this.prisma.marketingCampaign.findFirst({
      where: { id: campaignId },
      include: { adAccount: { include: { connection: { include: { platform: true } } } } },
    });
    if (!campaign || !campaign.adAccount?.connection) {
      throw new BadRequestException('Campaign not found');
    }
    const { token } = this.getDecryptedToken(campaign.adAccount.connection);
    const adapter = this.providerFactory.getAdapter(campaign.adAccount.connection.platform?.slug ?? 'facebook');
    const verb = status === 'PAUSED' ? 'pause' : 'resume';
    try {
      if (adapter.setEntityStatus) {
        await adapter.setEntityStatus(
          token,
          'campaign',
          campaign.providerCampaignId,
          status,
          { providerAccountId: campaign.adAccount.providerAccountId },
        );
      } else if (status === 'PAUSED') {
        await adapter.pauseCampaign(token, campaign.providerCampaignId);
      } else {
        await adapter.resumeCampaign(token, campaign.providerCampaignId);
      }
    } catch (err) {
      throw new BadRequestException(
        `Failed to ${verb} campaign: ${err instanceof Error ? err.message : 'unknown error'}`,
      );
    }
    const updated = await this.prisma.marketingCampaign.update({
      where: { id: campaignId },
      data: { status, effectiveStatus: status, lastSyncedAt: new Date() },
    });
    await this.prisma.marketingAuditLog.create({
      data: {
        action: `campaign.${verb}`,
        entityType: 'campaign',
        entityId: campaignId,
        actorId: userId,
      },
    });
    return { ok: true, status: updated.status };
  }

  private sanitize(connection: any) {
    const { accessTokenEnc, refreshTokenEnc, ...rest } = connection;
    return rest;
  }
}