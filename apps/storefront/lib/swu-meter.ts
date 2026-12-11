/**
 * SWU render counter (pricing 2A) — the R in
 *   SWU = w_base×R + w_heavy×M_heavy + w_medium×M_medium + w_light×M_light
 *         + w_A×A + w_H×H
 *
 * The backend counts the miss/API/enumeration counters (a backend request
 * from serverFetch IS a Data-Cache miss — a hit never reaches the backend).
 * proxy counts R: one per page render, per tenant, per Dhaka day.
 * R is the only counter the backend cannot see — a fully-cached page
 * costs no backend work but still costs the edge render.
 *
 * Flow: proxy.ts calls `recordSwuRender(tenantId, pathname)` at both
 * `NextResponse.next()` return points (landing + default). Renders
 * accumulate in per-tenant-day buckets; at 10 pending renders a flush
 * is scheduled via Next's `after()` (runs after the response is sent —
 * supported in Proxy on the Node/Docker runtime per the Next 16 docs)
 * and POSTed to the backend `POST /internal/swu-ingest` with the
 * internal secret. A failed batch is re-queued for the next flush; a
 * lost batch is an undercount (the safe direction — never an overbill).
 *
 * Metering never breaks a response: every public function swallows its
 * own errors, and a flush with no secret configured sends nothing
 * (dev has no resolved tenants anyway).
 *
 * `after()` is loaded with a dynamic import so unit tests (jsdom) never
 * pull in the Next server bundle; any failure falls back to a floating
 * fetch, which is safe on the self-hosted long-lived Node server.
 */

const FLUSH_THRESHOLD = 10;
const MAX_PENDING_RENDERS = 100_000;
const INGEST_TIMEOUT_MS = 5_000;

const buckets = new Map<string, number>();
let pendingTotal = 0;
let flushScheduled = false;

export type SwuScheduler = (task: () => Promise<void>) => void;

function defaultScheduler(task: () => Promise<void>): void {
  void import('next/server')
    .then((mod) => mod.after(task))
    .catch(() => void task());
}

let scheduler: SwuScheduler = defaultScheduler;

/** Test hook — replace the flush scheduler (restored by `__resetSwuMeterForTests`). */
export function __setSwuSchedulerForTests(fn: SwuScheduler | null): void {
  scheduler = fn ?? defaultScheduler;
}

/** Test hook — clear buckets, pending count and the scheduler override. */
export function __resetSwuMeterForTests(): void {
  buckets.clear();
  pendingTotal = 0;
  flushScheduled = false;
  scheduler = defaultScheduler;
}

/** Dhaka calendar day (UTC+6, no DST — same shift as the backend). */
export function dhakaDateString(now: Date = new Date()): string {
  const dhaka = new Date(now.getTime() + 6 * 60 * 60 * 1000);
  return dhaka.toISOString().slice(0, 10);
}

/**
 * Is this pathname a page render (R)? Everything the proxy serves as a
 * page counts — including account/checkout pages, which are SSR renders
 * too. Excluded: API routes (counted by the backend, never R), Next
 * internals, uploaded/asset files, and well-known files + any path with
 * a file extension (static assets).
 */
export function isPageRenderPath(pathname: string): boolean {
  if (pathname === '/api' || pathname.startsWith('/api/')) return false;
  if (pathname === '/_next' || pathname.startsWith('/_next/')) return false;
  if (pathname === '/uploads' || pathname.startsWith('/uploads/')) return false;
  if (pathname === '/assets' || pathname.startsWith('/assets/')) return false;
  if (
    pathname === '/sitemap.xml' ||
    pathname === '/robots.txt' ||
    pathname === '/favicon.ico' ||
    pathname === '/manifest.webmanifest'
  ) {
    return false;
  }
  if (/\.[a-z0-9]+$/i.test(pathname)) return false;
  return true;
}

/** One render for a tenant. Never throws; unknown tenants never count. */
export function recordSwuRender(tenantId: string, pathname: string): void {
  try {
    if (!tenantId || !isPageRenderPath(pathname)) return;
    const key = `${tenantId}|${dhakaDateString()}`;
    buckets.set(key, (buckets.get(key) ?? 0) + 1);
    pendingTotal += 1;
    // Bound memory: drop the oldest buckets rather than grow without
    // limit (an undercount is the safe direction).
    while (pendingTotal > MAX_PENDING_RENDERS && buckets.size > 0) {
      const oldest = buckets.keys().next().value as string;
      pendingTotal -= buckets.get(oldest) ?? 0;
      buckets.delete(oldest);
    }
    if (pendingTotal >= FLUSH_THRESHOLD && !flushScheduled) {
      flushScheduled = true;
      scheduleFlush();
    }
  } catch {
    // Metering never breaks a response.
  }
}

/** Pending buckets (for tests / ops): one row per tenant per Dhaka day. */
export function pendingSwuRenders(): Array<{
  tenantId: string;
  date: string;
  renders: number;
}> {
  return [...buckets.entries()].map(([key, renders]) => {
    const [tenantId, date] = key.split('|');
    return { tenantId, date, renders };
  });
}

function scheduleFlush(): void {
  try {
    scheduler(() => flushSwuBuckets());
  } catch {
    // Last resort: floating flush. Never throws into the proxy.
    void flushSwuBuckets();
  }
}

/**
 * Flush every pending bucket to the backend ingest (one POST per
 * tenant-day). Drains the buckets first, so a concurrent flush can
 * never double-send; failed batches are re-queued for the next flush.
 */
export async function flushSwuBuckets(): Promise<void> {
  const entries = [...buckets.entries()];
  if (entries.length === 0) {
    flushScheduled = false;
    return;
  }
  buckets.clear();
  pendingTotal = 0;
  flushScheduled = false;
  const secret = process.env.INTERNAL_SHARED_SECRET;
  const api = (
    process.env.API_URL ||
    process.env.NEXT_PUBLIC_API_URL ||
    'http://localhost:4000/api'
  ).replace(/\/+$/, '');
  if (!secret) return;
  for (const [key, renders] of entries) {
    const [tenantId, date] = key.split('|');
    try {
      const res = await fetch(`${api}/internal/swu-ingest`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-secret': secret,
        },
        body: JSON.stringify({ tenantId, date, counters: { renders } }),
        signal: AbortSignal.timeout(INGEST_TIMEOUT_MS),
      });
      if (!res.ok) requeue(key, renders);
    } catch {
      requeue(key, renders);
    }
  }
}

function requeue(key: string, renders: number): void {
  if (pendingTotal + renders > MAX_PENDING_RENDERS) return;
  buckets.set(key, (buckets.get(key) ?? 0) + renders);
  pendingTotal += renders;
}
