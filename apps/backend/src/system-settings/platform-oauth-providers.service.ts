import { Injectable, Logger } from '@nestjs/common';

/**
 * Platform OAuth providers for the tenant login (social row).
 *
 * Platform-level OAuth (EcoMate's own Google/GitHub/Facebook clients,
 * configured from the console) is DEFAULT for all tenants — no
 * per-tenant setup. The central auth service resolves those settings
 * from platform-api for the actual sign-in; this service answers the
 * other half of the question for the tenant login: WHICH providers
 * may the login offer? It reads the same public endpoint the console
 * login uses (`GET /public/oauth-providers` on platform-api — provider
 * ids + central host only, never client ids/secrets, no service token
 * needed) and reports exactly that list.
 *
 * The controller unions this with the backend's own env-based list
 * (`AUTH_*_ID/SECRET` — the single-tenant behaviour, still working):
 * a provider shows when platform-configured OR env-configured.
 *
 * Fail-closed, mirroring SmsAvailabilityService: any missing config,
 * any error, any non-200, any malformed body, any unknown provider id
 * answers `[]` — the login simply shows no social row, never a dead
 * button and never a login crash.
 *
 * The result is cached 60 s per process (the branding endpoint is hit
 * on every login render; the platform list changes only when an
 * operator saves the console OAuth settings, and a 60 s stale "off"
 * after enabling one is harmless — the next login minute picks it
 * up). The list is platform-level, not per-tenant, so no tenant key
 * is needed in the cache.
 */
export type PlatformOAuthProviderId = 'google' | 'github' | 'facebook';

const KNOWN_PROVIDERS: readonly PlatformOAuthProviderId[] = [
  'google',
  'github',
  'facebook',
];

@Injectable()
export class PlatformOAuthProvidersService {
  private readonly logger = new Logger(PlatformOAuthProvidersService.name);
  private static readonly TTL_MS = 60_000;

  private cached: { value: PlatformOAuthProviderId[]; at: number } | null =
    null;

  async getPlatformProviders(): Promise<PlatformOAuthProviderId[]> {
    const now = Date.now();
    if (
      this.cached &&
      now - this.cached.at < PlatformOAuthProvidersService.TTL_MS
    ) {
      return this.cached.value;
    }
    const value = await this.checkProviders();
    this.cached = { value, at: now };
    return value;
  }

  private async checkProviders(): Promise<PlatformOAuthProviderId[]> {
    const base = (process.env.PLATFORM_API_URL || '').replace(/\/+$/, '');
    if (!base) return [];
    try {
      const res = await fetch(`${base}/public/oauth-providers`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return [];
      const body: unknown = await res.json().catch(() => null);
      if (
        !body ||
        typeof body !== 'object' ||
        !Array.isArray(
          (body as Record<string, unknown>)['providers'],
        )
      ) {
        return [];
      }
      const out: PlatformOAuthProviderId[] = [];
      for (const provider of (body as Record<string, unknown>)[
        'providers'
      ] as unknown[]) {
        if (
          typeof provider === 'string' &&
          (KNOWN_PROVIDERS as readonly string[]).includes(provider) &&
          !out.includes(provider as PlatformOAuthProviderId)
        ) {
          out.push(provider as PlatformOAuthProviderId);
        }
      }
      return out;
    } catch (error) {
      this.logger.warn(
        `Platform OAuth providers check failed, social row falls back to env list: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }
}
