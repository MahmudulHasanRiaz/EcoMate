/**
 * Marketing ad-account OAuth connect (Meta / Google Ads / TikTok).
 *
 * Flow: authorize (tenant-authenticated, returns provider URL) →
 * provider consent → callback (public, signed state carries tenant +
 * user) → connection row created with encrypted tokens, NO ad accounts
 * yet → admin lists available accounts (live from provider) and selects
 * one/multiple → AdAccount rows created from provider-verified data
 * only (client-supplied name/currency are never trusted).
 *
 * Tenant isolation: authorize runs in the request tenant context;
 * callback re-enters that tenant via runWithTenant(state.tenantId) so
 * RLS + the tenant_id column default scope every write. Selection and
 * listing run in the caller's tenant context and look the connection up
 * by id inside it — another tenant's connection id simply 404s.
 *
 * Each provider is independently config-gated from the console
 * (MarketingOAuthAppsClient): unconfigured/disabled → 400 on authorize
 * and hidden via availability(). Manual-token connect remains as the
 * advanced fallback (MarketingConnectionsService.create).
 */
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
} from '../../database/flags';
import {
  MarketingSecretDrizzleRepository,
  marketingDrizzleOAuthSecret,
} from '../marketing-secret-drizzle.repository';
import { PrismaService } from '../../prisma/prisma.service';
import { EncryptionService } from '../../common/utils/encryption';
import { getTenantContext, runWithTenant } from '../../tenancy/tenant-context';
import { TenantEntitlementsService } from '../../tenancy/tenant-entitlements.service';
import { assertAttributionFeature } from '../marketing-attribution-features';
import { MarketingPlatformsService } from '../marketing-platforms.service';
import { MarketingOAuthAppsClient } from './marketing-oauth-apps.client';
import {
  buildAuthorizeUrl,
  exchangeCode,
  listProviderAdAccounts,
  MarketingOAuthProviderError,
  type ProviderAdAccount,
} from './marketing-oauth.providers';
import {
  isMarketingOAuthProvider,
  isSafeMarketingOAuthReturnTo,
  signMarketingOAuthState,
  verifyMarketingOAuthState,
  type MarketingOAuthProvider,
} from './marketing-oauth-state';

/**
 * Console-displayed callback paths use meta/google/tiktok; internal
 * platform slugs are facebook/google_ads/tiktok. Both spellings are
 * accepted on every OAuth route (reconciled 2026-12-09).
 */
const PROVIDER_ALIASES: Record<string, MarketingOAuthProvider> = {
  meta: 'facebook',
  google: 'google_ads',
};
const CALLBACK_SEGMENT: Record<MarketingOAuthProvider, string> = {
  facebook: 'meta',
  google_ads: 'google',
  tiktok: 'tiktok',
};

export interface OAuthCallbackResult {
  provider: MarketingOAuthProvider;
  connectionId: string;
  availableAccounts: number;
  /** Signed-state admin return URL, when the full-page flow was used. */
  returnTo?: string;
}

@Injectable()
export class MarketingOAuthService {
  private readonly logger = new Logger(MarketingOAuthService.name);
  private readonly drizzleSecret?: MarketingSecretDrizzleRepository;

  constructor(
    private prisma: PrismaService,
    private encryption: EncryptionService,
    private platforms: MarketingPlatformsService,
    private appsClient: MarketingOAuthAppsClient,
    // Per-provider micro add-on gate (attribution_meta/google/tiktok).
    // Optional for unit harnesses; TenancyModule is global in the app.
    @Optional() private entitlements?: TenantEntitlementsService,
    // Packet38-C 'marketing.oauth-secret' dual-path (flag OFF,
    // fail-to-Prisma; registry/env coordinator-owned).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleSecret = database
      ? new MarketingSecretDrizzleRepository(database)
      : undefined;
  }

  private drizzle() {
    return marketingDrizzleOAuthSecret(this.flags, this.drizzleSecret);
  }

  /**
   * Redirect URI registered in each provider app (must match exactly).
   * This is the URI the console displays for registration
   * (Settings → Marketing attribution); the legacy
   * /api/marketing/oauth/<slug>/callback route remains as an alias.
   */
  redirectUri(provider: MarketingOAuthProvider): string {
    const base = (process.env.PUBLIC_API_BASE_URL || '').replace(/\/+$/, '');
    if (!/^https:\/\//i.test(base)) {
      throw new BadRequestException(
        'Marketing OAuth is not configured (PUBLIC_API_BASE_URL must be an https:// URL)',
      );
    }
    return `${base}/api/marketing-attribution/oauth/${CALLBACK_SEGMENT[provider]}/callback`;
  }

  async availability() {
    return this.appsClient.availability();
  }

  async authorizeUrl(
    providerParam: string,
    userId?: string,
    reconnectConnectionId?: string,
    returnTo?: string,
  ): Promise<{
    authorizeUrl: string;
    /** Alias of authorizeUrl — the admin start contract reads `url`. */
    url: string;
    provider: MarketingOAuthProvider;
  }> {
    const provider = this.requireProvider(providerParam);
    const tenantId = getTenantContext()?.tenantId;
    if (!tenantId || !userId) throw new UnauthorizedException('Unauthorized');
    assertAttributionFeature(this.entitlements, provider);
    if (returnTo !== undefined && !isSafeMarketingOAuthReturnTo(returnTo)) {
      throw new BadRequestException(
        'returnTo must be an absolute https URL',
      );
    }
    const apps = await this.appsClient.requireProvider(provider);
    const state = signMarketingOAuthState({
      provider,
      tenantId,
      userId,
      ...(reconnectConnectionId ? { reconnectConnectionId } : {}),
      ...(returnTo ? { returnTo } : {}),
    });
    const authorizeUrl = buildAuthorizeUrl(
      provider,
      apps,
      this.redirectUri(provider),
      state,
    );
    return { provider, authorizeUrl, url: authorizeUrl };
  }

  /**
   * Provider callback. Query shapes differ: Meta/Google send
   * code+state (error+error_description on decline); TikTok sends
   * auth_code+state. Any state failure is a generic 401.
   */
  async handleCallback(
    providerParam: string,
    query: Record<string, string | string[] | undefined>,
  ): Promise<OAuthCallbackResult> {
    const provider = this.requireProvider(providerParam);
    const first = (v: string | string[] | undefined): string =>
      Array.isArray(v) ? v[0] ?? '' : v ?? '';
    const state = verifyMarketingOAuthState(first(query['state']));
    if (!state || state.provider !== provider) {
      throw new UnauthorizedException('Unauthorized');
    }
    if (first(query['error'])) {
      throw new BadRequestException(
        'Authorization was declined at the provider. No account was connected.',
      );
    }
    const code = first(query['code']) || first(query['auth_code']);
    if (!code) throw new UnauthorizedException('Unauthorized');

    const apps = await this.appsClient.requireProvider(provider);
    let tokens;
    try {
      tokens = await exchangeCode(
        provider,
        apps,
        code,
        this.redirectUri(provider),
      );
    } catch (err) {
      if (err instanceof MarketingOAuthProviderError) {
        this.logger.warn(
          `Marketing OAuth exchange failed (${provider}): ${err.message}`,
        );
        throw new BadRequestException(
          `Could not complete ${provider} authorization: ${err.message}`,
        );
      }
      throw err;
    }

    return runWithTenant(
      { tenantId: state.tenantId, slug: 'oauth', status: 'ACTIVE' },
      async () => {
        // Re-check inside the tenant context: the micro may have been
        // removed between authorize and the provider callback.
        assertAttributionFeature(this.entitlements, provider);
        await this.platforms.ensureDefaults();
        // Encrypt before any repository/Prisma write: plaintext
        // never enters the dual-path repository, results or logs.
        const data = {
          providerUserId: tokens.providerUserId ?? null,
          providerBusinessId: tokens.providerBusinessId ?? null,
          accessTokenEnc: this.encryption.encrypt(tokens.accessToken),
          refreshTokenEnc: tokens.refreshToken
            ? this.encryption.encrypt(tokens.refreshToken)
            : null,
          tokenType: tokens.tokenType ?? null,
          tokenExpiry: tokens.expiresIn
            ? new Date(Date.now() + tokens.expiresIn * 1000)
            : null,
          status: 'connected' as const,
          lastError: null,
        };
        let connection: { id: string };
        const selected = this.drizzle();
        if (selected) {
          const written = await selected.repository.callbackWrite(
            selected.tenantId,
            {
              providerSlug: provider,
              reconnectConnectionId: state.reconnectConnectionId,
              data,
              actorId: state.userId,
            },
          );
          if (written.outcome === 'platform-missing') {
            throw new BadRequestException(
              `Unsupported provider "${provider}"`,
            );
          }
          if (written.outcome === 'reconnect-missing') {
            throw new BadRequestException(
              'The connection to reconnect was not found. Start a new connect instead.',
            );
          }
          connection = { id: written.connectionId };
        } else {
          const platform = await this.prisma.marketingPlatform.findFirst({
            where: { slug: provider as any },
          });
          if (!platform) {
            throw new BadRequestException(`Unsupported provider "${provider}"`);
          }
          // Multiple ad accounts unrestricted (Boss 2026-12-09): same
          // provider user / multiple Business Managers each get their
          // own connection. Tokens replace an existing row ONLY for an
          // explicit reconnect (state.reconnectConnectionId, verified
          // inside this tenant + platform).
          const existing = state.reconnectConnectionId
            ? await this.prisma.marketingConnection.findFirst({
                where: { id: state.reconnectConnectionId, platformId: platform.id },
              })
            : null;
          if (state.reconnectConnectionId && !existing) {
            throw new BadRequestException(
              'The connection to reconnect was not found. Start a new connect instead.',
            );
          }
          connection = existing
            ? await this.prisma.marketingConnection.update({
                where: { id: existing.id },
                data,
              })
            : await this.prisma.marketingConnection.create({
                data: { platformId: platform.id, ...data },
              });
          await this.prisma.marketingAuditLog.create({
            data: {
              action: existing ? 'connection.oauth_reconnect' : 'connection.oauth_create',
              entityType: 'connection',
              entityId: connection.id,
              actorId: state.userId,
              metadata: { provider },
            },
          });
        }

        // Count what the admin can pick from; a listing failure here
        // must not lose the just-approved connection — selection can
        // retry the live list.
        let availableAccounts = 0;
        try {
          const accounts = await listProviderAdAccounts(
            provider,
            apps,
            tokens.accessToken,
            { advertiserIds: tokens.advertiserIds },
          );
          availableAccounts = accounts.length;
        } catch (err) {
          this.logger.warn(
            `Marketing OAuth account listing failed (${provider}, connection ${connection.id}): ${err instanceof Error ? err.message : err}`,
          );
        }
        return {
          provider,
          connectionId: connection.id,
          availableAccounts,
          ...(state.returnTo ? { returnTo: state.returnTo } : {}),
        };
      },
    );
  }

  /** Live provider account list for selection, annotated with local state. */
  async availableAdAccounts(connectionId: string) {
    const { connection, provider, apps, accessToken } =
      await this.loadConnection(connectionId);
    let accounts: ProviderAdAccount[];
    try {
      accounts = await listProviderAdAccounts(provider, apps, accessToken);
    } catch (err) {
      throw this.providerFailure(provider, err);
    }
    const selectedLocal = this.drizzle();
    const local: any[] = selectedLocal
      ? await selectedLocal.repository.localAdAccounts(
          selectedLocal.tenantId,
          accounts.map((a) => a.providerAccountId),
        )
      : await this.prisma.adAccount.findMany({
          where: {
            providerAccountId: { in: accounts.map((a) => a.providerAccountId) },
          },
          select: {
            providerAccountId: true,
            connectionId: true,
            isActive: true,
            status: true,
            connection: { select: { status: true } },
          },
        });
    const localById = new Map(local.map((a) => [a.providerAccountId, a]));
    return {
      connectionId: connection.id,
      provider,
      accounts: accounts.map((a) => {
        const existing = localById.get(a.providerAccountId);
        // Boss 2026-12-09 duplicate handling: an account that is
        // already connected is reported as existing (never
        // duplicated); one that exists but is disconnected can be
        // re-enabled onto this connection, history preserved.
        const existingState = !existing
          ? ('new' as const)
          : existing.isActive &&
              existing.status !== 'DISCONNECTED' &&
              existing.connection?.status === 'connected'
            ? ('connected' as const)
            : ('disconnected' as const);
        return {
          ...a,
          existingState,
          canReEnable: existingState === 'disconnected',
          connectedHere:
            existingState === 'connected' &&
            existing?.connectionId === connection.id,
          connectedElsewhere: Boolean(
            existingState === 'connected' &&
              existing &&
              existing.connectionId !== connection.id,
          ),
        };
      }),
    };
  }

  /**
   * Connect the selected accounts. Every id is re-validated against the
   * live provider list; name/currency/timezone come from the provider,
   * never the client. Accounts already connected (here or elsewhere in
   * this tenant) are reported, not hijacked or duplicated.
   */
  async selectAdAccounts(
    connectionId: string,
    providerAccountIds: string[],
    userId?: string,
  ) {
    if (!Array.isArray(providerAccountIds) || providerAccountIds.length === 0) {
      throw new BadRequestException('Select at least one ad account');
    }
    const { connection, provider, apps, accessToken } =
      await this.loadConnection(connectionId);
    let accounts: ProviderAdAccount[];
    try {
      accounts = await listProviderAdAccounts(provider, apps, accessToken);
    } catch (err) {
      throw this.providerFailure(provider, err);
    }
    const byId = new Map(accounts.map((a) => [a.providerAccountId, a]));

    const selectedApply = this.drizzle();
    if (selectedApply) {
      const candidates: any[] = [];
      const skippedBefore: any[] = [];
      for (const id of [...new Set(providerAccountIds.map(String))]) {
        const acc = byId.get(id);
        if (!acc) {
          skippedBefore.push({ providerAccountId: id, reason: 'not accessible with this connection' });
          continue;
        }
        if (!acc.currency) {
          skippedBefore.push({ providerAccountId: id, reason: 'provider returned no currency' });
          continue;
        }
        candidates.push({
          providerAccountId: acc.providerAccountId,
          name: acc.name,
          currency: acc.currency,
          timezone: acc.timezone ?? null,
          status: acc.status,
        });
      }
      return selectedApply.repository.selectAdAccounts(
        selectedApply.tenantId,
        {
          connectionId: connection.id,
          provider,
          candidates,
          skippedBefore,
          actorId: userId,
        },
      ) as Promise<any>;
    }

    const connected: any[] = [];
    const reEnabled: any[] = [];
    const skipped: {
      providerAccountId: string;
      reason: string;
      existingState?: string;
    }[] = [];
    for (const id of [...new Set(providerAccountIds.map(String))]) {
      const acc = byId.get(id);
      if (!acc) {
        skipped.push({ providerAccountId: id, reason: 'not accessible with this connection' });
        continue;
      }
      if (!acc.currency) {
        // Without currency, financial records would be attributed to
        // the wrong currency — refuse rather than manufacture USD.
        skipped.push({ providerAccountId: id, reason: 'provider returned no currency' });
        continue;
      }
      const existing = await this.prisma.adAccount.findFirst({
        where: { providerAccountId: id },
        include: { connection: { select: { status: true } } },
      });
      if (existing) {
        const isDisconnected =
          !existing.isActive ||
          existing.status === 'DISCONNECTED' ||
          existing.connection?.status !== 'connected';
        if (isDisconnected) {
          // Re-enable the SAME row on this connection (Boss
          // 2026-12-09): campaigns/spend/P&L history stay attached,
          // nothing is duplicated. Currency is kept from the
          // existing row so historical records stay consistent.
          const row = await this.prisma.adAccount.update({
            where: { id: existing.id },
            data: {
              connectionId: connection.id,
              name: acc.name,
              status: acc.status,
              isActive: true,
            },
          });
          connected.push(row);
          reEnabled.push(row);
        } else if (existing.connectionId === connection.id) {
          connected.push(
            await this.prisma.adAccount.update({
              where: { id: existing.id },
              data: { name: acc.name, status: acc.status, isActive: true },
            }),
          );
        } else {
          skipped.push({
            providerAccountId: id,
            reason: 'already connected',
            existingState: 'connected',
          });
        }
        continue;
      }
      connected.push(
        await this.prisma.adAccount.create({
          data: {
            connectionId: connection.id,
            providerAccountId: acc.providerAccountId,
            name: acc.name,
            currency: acc.currency,
            timezone: acc.timezone,
            status: acc.status,
            isActive: true,
          },
        }),
      );
    }

    await this.prisma.marketingAuditLog.create({
      data: {
        action: 'ad_account.oauth_select',
        entityType: 'connection',
        entityId: connection.id,
        actorId: userId,
        metadata: {
          provider,
          connected: connected.length,
          reEnabled: reEnabled.length,
          skipped: skipped.length,
        },
      },
    });
    return { connected, reEnabled, skipped };
  }

  /**
   * Admin picker contract (reconciled 2026-12-09): the callback
   * redirects to the admin with ?pendingId=<connectionId> — the
   * connection already exists (tokens stored, no ad accounts yet),
   * so "pending" is that connection awaiting account selection.
   */
  async pendingAdAccounts(pendingId: string) {
    const { connectionId, provider, accounts } =
      await this.availableAdAccounts(pendingId);
    return {
      pendingId: connectionId,
      connectionId,
      platform: provider,
      provider,
      expiresAt: null,
      accounts: accounts.map((a) => ({
        ...a,
        // Only a live connection blocks selection; a disconnected
        // existing account stays selectable for re-enable.
        alreadyConnected: a.existingState === 'connected',
      })),
    };
  }

  /** Admin picker completion: select accounts on the pending connection. */
  async completePendingAdAccounts(
    pendingId: string,
    accountIds: string[],
    userId?: string,
  ) {
    const result = await this.selectAdAccounts(pendingId, accountIds, userId);
    if (result.connected.length === 0 && result.skipped.length > 0) {
      throw new BadRequestException(
        `No ad accounts could be connected: ${result.skipped
          .map((x) => `${x.providerAccountId} (${x.reason})`)
          .join('; ')}`,
      );
    }
    return { connectionId: pendingId, ...result };
  }

  private requireProvider(param: string): MarketingOAuthProvider {
    const aliased = PROVIDER_ALIASES[param] ?? param;
    if (!isMarketingOAuthProvider(aliased)) {
      throw new BadRequestException(
        `Unsupported provider "${param}". Supported: facebook, google_ads, tiktok`,
      );
    }
    return aliased;
  }

  private async loadConnection(connectionId: string) {
    const selected = this.drizzle();
    const connection: any = selected
      ? await (async () => {
          const row = await selected.repository.loadConnectionSecret(
            selected.tenantId,
            connectionId,
          );
          return row
            ? {
                id: row.id,
                status: row.status,
                accessTokenEnc: row.accessTokenEnc,
                platform: { slug: row.platformSlug },
              }
            : null;
        })()
      : await this.prisma.marketingConnection.findFirst({
          where: { id: connectionId },
          include: { platform: true },
        });
    if (!connection) throw new NotFoundException('Connection not found');
    const slug = connection.platform?.slug ?? '';
    // Account listing/selection is connect/use of this provider.
    assertAttributionFeature(this.entitlements, slug);
    if (!isMarketingOAuthProvider(slug)) {
      throw new BadRequestException(
        `OAuth account selection is not available for "${slug}" connections`,
      );
    }
    if (connection.status !== 'connected' || !connection.accessTokenEnc) {
      throw new BadRequestException(
        'Connection is not active. Reconnect the account first.',
      );
    }
    const apps = await this.appsClient.requireProvider(slug);
    return {
      connection,
      provider: slug,
      apps,
      accessToken: this.encryption.decrypt(connection.accessTokenEnc),
    };
  }

  private providerFailure(
    provider: MarketingOAuthProvider,
    err: unknown,
  ): BadRequestException {
    if (err instanceof MarketingOAuthProviderError) {
      return new BadRequestException(
        err.reconnectRequired
          ? `The ${provider} authorization has expired or was revoked. Reconnect the account.`
          : `Failed to list ${provider} ad accounts: ${err.message}`,
      );
    }
    return new BadRequestException(
      `Failed to list ${provider} ad accounts: ${err instanceof Error ? err.message : 'unknown error'}`,
    );
  }
}

/** Minimal confirmation page for the provider redirect (popup flow). */
export function marketingOAuthSuccessHtml(
  provider: string,
  connectionId: string,
  availableAccounts: number,
): string {
  const payload = JSON.stringify({
    type: 'ecomate-marketing-oauth',
    provider,
    connectionId,
    availableAccounts,
  });
  return `<!doctype html><html><head><meta charset="utf-8"><title>Connected</title></head><body style="font-family:system-ui;padding:2rem;text-align:center"><h1>Account connected</h1><p>${availableAccounts} ad account(s) available to select. You can close this window and return to EcoMate.</p><script>try{window.opener&&window.opener.postMessage(${payload},'*')}catch(e){}</script></body></html>`;
}

export function marketingOAuthDeclinedHtml(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Not connected</title></head><body style="font-family:system-ui;padding:2rem;text-align:center"><h1>Connection not completed</h1><p>No account was connected. You can close this window and try again from EcoMate.</p></body></html>`;
}
