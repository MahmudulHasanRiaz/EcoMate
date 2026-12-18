import { Injectable, Logger, Optional } from '@nestjs/common';
import { DomainConfigService } from '../config/domain-config.service';

/**
 * Tenant warm-up / honest-ready probe (Boss rule: ready = instantly
 * enterable; the first-load cost is paid during provisioning, never by
 * the owner).
 *
 * The previous probe accepted ANY status < 500 from `/` and `/admin/`
 * without reading the body. That counted a registry-propagation 403,
 * a 404 shell and a payment-gate page as "ready", and — because the
 * body was never consumed — a streaming storefront SSR could be
 * cancelled before its config/product sections (and the tenant DB
 * pool / caches behind them) ever warmed.
 *
 * This probe only reports ready when ALL of these hold in one pass:
 *  1. `GET /api/tenants/resolve?host=<host>` is 200 and names THIS
 *     host (registry has propagated; kills the 403-counts-as-ready
 *     hole).
 *  2. `GET /` is 200 with a non-empty, fully-consumed body — or the
 *     explicit PAYMENT_PENDING gate body (a manual/cash buyer whose
 *     storefront is deliberately not public yet; any other 403 is
 *     NOT ready).
 *  3. `GET /admin/` is 200 with a consumed body, or a redirect whose
 *     target stays under `/admin` (login).
 *  4. Same-origin JS/CSS assets referenced by both shells answer 200
 *     (edge/static warm; a 404 bundle is a broken deploy, not ready).
 *  5. A second pass over `/` + `/admin/` succeeds, so the recorded
 *     timing shows the warm first-entry cost the owner will feel.
 *
 * Every outcome is logged as one structured line
 * (`tenant_warmup_complete` / `tenant_warmup_failed` /
 * `tenant_warmup_skipped`) with attempts, total duration and per-check
 * status/latency/bytes — the timing proof provisioning never had.
 * `PROVISIONING_READY_PROBE=off` remains an operator escape hatch but
 * is now loud, never silent.
 */

export interface TenantWarmupCheck {
  path: string;
  status: number;
  ms: number;
  bytes: number;
}

export interface TenantWarmupResult {
  host: string;
  ready: boolean;
  skipped: boolean;
  attempts: number;
  durationMs: number;
  checks: TenantWarmupCheck[];
  error?: string;
}

export interface TenantWarmupOptions {
  windowMs?: number;
  retryMs?: number;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export class TenantNotReadyError extends Error {
  readonly code = 'TENANT_NOT_READY';
  constructor(
    message: string,
    readonly result: TenantWarmupResult,
  ) {
    super(message);
    this.name = 'TenantNotReadyError';
  }
}

const DEFAULT_WINDOW_MS = 90_000;
const DEFAULT_RETRY_MS = 5_000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_ASSETS = 12;
/** Second-pass latency above this is logged as slow (not a failure). */
const SLOW_WARM_MS = 2_500;

@Injectable()
export class TenantWarmupService {
  private readonly logger = new Logger(TenantWarmupService.name);

  constructor(
    @Optional() private readonly domainConfig?: DomainConfigService,
  ) {}

  /** Warm by slug (payment-approval reactivation). Never throws. */
  async warmTenantBySlug(
    slug: string,
    options: TenantWarmupOptions = {},
  ): Promise<TenantWarmupResult> {
    const host = this.domainConfig
      ? this.domainConfig.canonicalHost(slug)
      : slug;
    try {
      return await this.probeTenantReady(host, options);
    } catch (err) {
      if (err instanceof TenantNotReadyError) return err.result;
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `tenant_warmup_failed ${JSON.stringify({ host, error: message })}`,
      );
      return {
        host,
        ready: false,
        skipped: false,
        attempts: 0,
        durationMs: 0,
        checks: [],
        error: message,
      };
    }
  }

  /**
   * Probe until the tenant is honestly enterable or the window ends.
   * Throws TenantNotReadyError (code TENANT_NOT_READY) on timeout so
   * provisioning fails retryably WITHOUT seed rollback.
   */
  async probeTenantReady(
    host: string,
    options: TenantWarmupOptions = {},
  ): Promise<TenantWarmupResult> {
    const started = Date.now();
    if (process.env.PROVISIONING_READY_PROBE === 'off') {
      this.logger.warn(
        `tenant_warmup_skipped ${JSON.stringify({
          host,
          reason: 'PROVISIONING_READY_PROBE=off',
        })}`,
      );
      return {
        host,
        ready: true,
        skipped: true,
        attempts: 0,
        durationMs: 0,
        checks: [],
      };
    }
    const fetchFn = options.fetchFn ?? fetch;
    const sleep =
      options.sleep ??
      ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
    const deadline = started + windowMs;
    let attempts = 0;
    let lastError = 'no attempt';
    let lastChecks: TenantWarmupCheck[] = [];

    while (Date.now() < deadline) {
      attempts += 1;
      try {
        const checks = await this.runPass(host, fetchFn, true);
        // Second pass: the warm hit the owner is about to make.
        const warmChecks = await this.runPass(host, fetchFn, false);
        const all = [...checks, ...warmChecks];
        const result: TenantWarmupResult = {
          host,
          ready: true,
          skipped: false,
          attempts,
          durationMs: Date.now() - started,
          checks: all,
        };
        const slowestWarm = Math.max(...warmChecks.map((c) => c.ms), 0);
        this.logger.log(
          `tenant_warmup_complete ${JSON.stringify({
            ...result,
            slowestWarmMs: slowestWarm,
          })}`,
        );
        if (slowestWarm > SLOW_WARM_MS) {
          this.logger.warn(
            `tenant_warmup_slow ${JSON.stringify({
              host,
              slowestWarmMs: slowestWarm,
              thresholdMs: SLOW_WARM_MS,
            })}`,
          );
        }
        return result;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        lastChecks =
          (err as { checks?: TenantWarmupCheck[] })?.checks ?? lastChecks;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await sleep(Math.min(retryMs, remaining));
      }
    }

    const result: TenantWarmupResult = {
      host,
      ready: false,
      skipped: false,
      attempts,
      durationMs: Date.now() - started,
      checks: lastChecks,
      error: lastError,
    };
    this.logger.warn(`tenant_warmup_failed ${JSON.stringify(result)}`);
    throw new TenantNotReadyError(
      `Tenant host ${host} not ready yet (${lastError})`,
      result,
    );
  }

  /** One full pass; throws with `.checks` attached on any not-ready. */
  private async runPass(
    host: string,
    fetchFn: typeof fetch,
    withAssets: boolean,
  ): Promise<TenantWarmupCheck[]> {
    const checks: TenantWarmupCheck[] = [];
    const fail = (message: string): never => {
      const err = new Error(message) as Error & {
        checks: TenantWarmupCheck[];
      };
      err.checks = checks;
      throw err;
    };

    // 1. Registry has propagated and names this host.
    const resolvePath = `/api/tenants/resolve?host=${encodeURIComponent(host)}`;
    const resolve = await this.get(host, resolvePath, fetchFn, checks);
    if (resolve.status !== 200) {
      fail(`${resolvePath} HTTP ${resolve.status}`);
    }
    let resolved: { slug?: string; canonicalHost?: string } = {};
    try {
      resolved = JSON.parse(resolve.body);
    } catch {
      fail(`${resolvePath} returned non-JSON`);
    }
    if (
      resolved.canonicalHost !== host &&
      resolved.slug !== host.split('.')[0]
    ) {
      fail(
        `${resolvePath} resolved to ${resolved.canonicalHost ?? resolved.slug ?? 'unknown'}, not ${host}`,
      );
    }

    // 2. Storefront: real 200, or the explicit payment-pending gate.
    const storefront = await this.get(host, '/', fetchFn, checks);
    const paymentGated =
      storefront.status === 403 &&
      /PAYMENT_PENDING|not public yet/i.test(storefront.body);
    if (!paymentGated && (storefront.status !== 200 || !storefront.body)) {
      fail(`/ HTTP ${storefront.status}`);
    }

    // 3. Admin shell, or a login redirect that stays under /admin.
    const admin = await this.get(host, '/admin/', fetchFn, checks);
    const adminRedirect =
      [301, 302, 303, 307, 308].includes(admin.status) &&
      (admin.location ?? '').startsWith('/admin');
    if (!adminRedirect && (admin.status !== 200 || !admin.body)) {
      fail(`/admin/ HTTP ${admin.status}`);
    }

    // 4. Same-origin JS/CSS the shells reference (edge/static warm).
    if (withAssets) {
      const assets = extractAssets(host, storefront.body, admin.body);
      for (const asset of assets) {
        const res = await this.get(host, asset, fetchFn, checks);
        if (res.status !== 200) fail(`${asset} HTTP ${res.status}`);
      }
    }
    return checks;
  }

  private async get(
    host: string,
    path: string,
    fetchFn: typeof fetch,
    checks: TenantWarmupCheck[],
  ): Promise<{ status: number; body: string; location: string | null }> {
    const t0 = Date.now();
    const res = await fetchFn(`https://${host}${path}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { 'user-agent': 'EcoMate-Provisioning-Probe' },
    });
    // Consume the FULL body: a streaming SSR is only warm once its
    // sections (config, products, tenant pool, caches) have run.
    const body = await res.text().catch(() => '');
    checks.push({
      path,
      status: res.status,
      ms: Date.now() - t0,
      bytes: body.length,
    });
    return {
      status: res.status,
      body,
      location: res.headers?.get?.('location') ?? null,
    };
  }
}

export function extractAssets(
  host: string,
  ...htmlBodies: string[]
): string[] {
  const found = new Set<string>();
  const re = /(?:src|href)="([^"]+\.(?:js|css)(?:\?[^"]*)?)"/gi;
  for (const html of htmlBodies) {
    for (const match of html.matchAll(re)) {
      const raw = match[1];
      let path: string | null = null;
      if (raw.startsWith('/')) path = raw;
      else if (raw.startsWith(`https://${host}/`)) {
        path = raw.slice(`https://${host}`.length);
      }
      if (path) found.add(path);
      if (found.size >= MAX_ASSETS) return [...found];
    }
  }
  return [...found];
}
