import { BadRequestException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { GoogleProviderAdapter } from './google-provider.adapter';
import { TikTokProviderAdapter } from './tiktok-provider.adapter';
import {
  type AdProviderAdapter,
  AD_PROVIDER_ADAPTER,
} from './ad-provider.adapter';

/**
 * Resolves the correct AdProviderAdapter based on platform slug.
 * Currently only Meta is implemented, but the architecture supports
 * adding TikTok, Google, LinkedIn etc. by registering additional adapters.
 */
@Injectable()
export class ProviderAdapterFactory {
  private readonly logger = new Logger(ProviderAdapterFactory.name);
  private readonly adapters = new Map<string, AdProviderAdapter>();

  constructor(
    @Inject(AD_PROVIDER_ADAPTER) private defaultAdapter: AdProviderAdapter,
    @Optional() googleAdapter?: GoogleProviderAdapter,
    @Optional() tiktokAdapter?: TikTokProviderAdapter,
  ) {
    this.adapters.set(defaultAdapter.providerSlug, defaultAdapter);
    if (googleAdapter) this.adapters.set(googleAdapter.providerSlug, googleAdapter);
    if (tiktokAdapter) this.adapters.set(tiktokAdapter.providerSlug, tiktokAdapter);
  }

  /**
   * Get the adapter for a given platform slug.
   * NO silent fallback: syncing a Google/TikTok connection through the
   * Meta adapter would send its token to graph.facebook.com and fail
   * (or worse, misattribute). Unimplemented providers fail honestly
   * until their sync adapter lands; OAuth connect for them already
   * works via marketing/oauth/.
   */
  getAdapter(platformSlug: string): AdProviderAdapter {
    const adapter = this.adapters.get(platformSlug);
    if (adapter) return adapter;
    throw new BadRequestException(
      `No sync adapter registered for platform "${platformSlug}" yet. The account can be connected, but campaign sync for this platform is not available.`,
    );
  }

  hasAdapter(platformSlug: string): boolean {
    return this.adapters.has(platformSlug);
  }

  /**
   * Register an additional provider adapter (for future use).
   */
  registerAdapter(adapter: AdProviderAdapter) {
    this.adapters.set(adapter.providerSlug, adapter);
    this.logger.log(`Registered adapter for platform "${adapter.providerSlug}"`);
  }
}
