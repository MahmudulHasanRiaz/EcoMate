#!/usr/bin/env node
/**
 * scalability-load.mjs — Phase 8 load proof harness (no deps).
 *
 *   LOAD_TARGETS="primary=https://shop.staging.example/,custom=https://custom.example/" \
 *   LOAD_CONCURRENCY=20 LOAD_SECONDS=30 \
 *   node scripts/saas/scalability-load.mjs
 *
 * Measures per-target latency percentiles + error rate under fixed
 * concurrency. Targets are labelled so a secondary-down run can
 * prove isolation: label primary/custom/platform targets and the
 * secondary-subdomain target separately — the secondary set is
 * EXPECTED to fail when its DNS is down; every other set must stay
 * inside budget. Numbers are measured, never estimated: the JSON
 * report carries raw counts beside every percentile.
 *
 * Safety: refuses non-staging/non-local hosts unless
 * LOAD_ALLOW_PRODUCTION=1 is set explicitly (Boss staging-first;
 * production load needs its own approval). Budgets are env-tunable
 * and only fail the run when set (LOAD_P95_MS_MAX, LOAD_ERROR_PCT_MAX
 * apply to every target except labels starting with "secondary").
 */
import { fileURLToPath } from 'node:url';

export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

export function summarise(samples) {
  const ok = samples.filter((s) => s.ok);
  const lat = ok.map((s) => s.ms).sort((a, b) => a - b);
  return {
    requests: samples.length,
    ok: ok.length,
    errors: samples.length - ok.length,
    errorPct: samples.length
      ? Math.round(((samples.length - ok.length) / samples.length) * 10000) / 100
      : 0,
    p50Ms: percentile(lat, 50),
    p95Ms: percentile(lat, 95),
    p99Ms: percentile(lat, 99),
    maxMs: lat.length ? lat[lat.length - 1] : null,
    statuses: samples.reduce((acc, s) => {
      const k = s.status ?? 'network-error';
      acc[k] = (acc[k] ?? 0) + 1;
      return acc;
    }, {}),
  };
}

export function parseTargets(raw) {
  return (raw ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const eq = part.indexOf('=');
      if (eq < 0) throw new Error(`LOAD_TARGETS entry needs label=url: ${part}`);
      return { label: part.slice(0, eq).trim(), url: part.slice(eq + 1).trim() };
    });
}

export function assertTargetAllowed(url, allowProduction) {
  const host = new URL(url).hostname;
  const safe =
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host.endsWith('.localhost') ||
    host.includes('staging');
  if (!safe && !allowProduction) {
    throw new Error(
      `refusing to load-test non-staging host ${host} (set LOAD_ALLOW_PRODUCTION=1 only with explicit approval)`,
    );
  }
}

async function runTarget({ label, url }, { concurrency, seconds, timeoutMs }) {
  const samples = [];
  const deadline = Date.now() + seconds * 1000;
  async function worker() {
    while (Date.now() < deadline) {
      const started = performance.now();
      try {
        const res = await fetch(url, {
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
          headers: { 'user-agent': 'ecomate-scalability-load/1' },
        });
        await res.arrayBuffer();
        samples.push({
          ok: res.status < 500,
          status: res.status,
          ms: Math.round(performance.now() - started),
        });
      } catch {
        samples.push({ ok: false, status: null, ms: Math.round(performance.now() - started) });
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return { label, url, ...summarise(samples) };
}

async function main() {
  const targets = parseTargets(process.env.LOAD_TARGETS);
  if (targets.length === 0) {
    console.error('LOAD_TARGETS is required: label=url[,label=url...]');
    return 2;
  }
  const allowProduction = process.env.LOAD_ALLOW_PRODUCTION === '1';
  for (const t of targets) assertTargetAllowed(t.url, allowProduction);
  const concurrency = Math.max(1, Number(process.env.LOAD_CONCURRENCY || 10));
  const seconds = Math.max(1, Number(process.env.LOAD_SECONDS || 15));
  const timeoutMs = Math.max(100, Number(process.env.LOAD_TIMEOUT_MS || 10_000));
  const p95Max = Number(process.env.LOAD_P95_MS_MAX || 0);
  const errMax = Number(process.env.LOAD_ERROR_PCT_MAX || 0);

  const results = [];
  for (const target of targets) {
    results.push(await runTarget(target, { concurrency, seconds, timeoutMs }));
  }
  const report = {
    measuredAt: new Date().toISOString(),
    concurrency,
    seconds,
    results,
  };
  console.log(JSON.stringify(report, null, 2));
  let failed = false;
  for (const r of results) {
    // Secondary-subdomain set is expected-affected in a
    // secondary-down run; budgets bind every other label.
    if (r.label.startsWith('secondary')) continue;
    if (p95Max > 0 && (r.p95Ms === null || r.p95Ms > p95Max)) failed = true;
    if (errMax > 0 && r.errorPct > errMax) failed = true;
  }
  return failed ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`scalability-load: ${err.message}`);
      process.exit(2);
    },
  );
}
