import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first write path for platform jobs (jobs.writes
 * closure, P5-D; blog.writes pattern). Pure functions on a
 * PlatformTx minted via withPlatform under purpose 'jobs.write'
 * (system identity, no operator roles), operationClass 'write'.
 * Parameterized pure SQL only; verificationToken is never selected.
 *
 * SAFE subset only: the TLS health job's per-domain status apply.
 * PINNED on Prisma: every BillingJobsService write — subscription/
 * tenant lifecycle transitions, renewal/metered invoice creation,
 * invoiceReminder dedupe creates (exactly-once claim rows guarding
 * mail sends), grace/cancel sweeps and their audit rows are
 * money/exactly-once job claims; converting any one without the
 * whole job closure would split claim from effect. Delegated job
 * bodies (email/sms balance expiry+reconcile, quote expiry, media
 * retention, held-limit snapshots) write in their own modules.
 * JobFailureWatcherService and JobsController write no DB rows
 * (controller audit.record stays post-run, as today).
 *
 * Closure grain: probes are external calls and never run inside a
 * tx. TlsHealthService probes first (domain list read stays on
 * Prisma — it is a read, and the probe gap makes one tx for the
 * whole run impossible), collects the per-domain intents, then
 * applies them here in ONE tx with ONE audit descriptor (D1) —
 * per-domain audit rows would flood AuditLog hourly, the exact
 * outcome the jobs controller's audit comment avoids. A domain row
 * deleted between probe and apply is reported in `missing`, not
 * thrown, preserving the Prisma path's per-domain partial success;
 * only a DB-level failure rolls the batch back (Prisma would have
 * committed the domains before it — noted divergence, flag OFF).
 * Alerts fire after commit in TlsHealthService (Prisma: after each
 * domain's update, interleaved with probing).
 *
 * Parity: tlsStatus/lastCheckedAt values and the transition/touch
 * branch split match TlsHealthService.runProbe; updatedAt binds
 * the probe-completion wall time and bumps like Prisma @updatedAt.
 */

function wallTime(value: Date): string {
  return value.toISOString().replace(/Z$/, '');
}

export interface TlsProbeApplyInput {
  id: string;
  host: string;
  /** New tlsStatus on a transition; undefined = touch lastCheckedAt only. */
  tlsStatus?: string;
  checkedAt: Date;
}

export interface TlsProbeApplyResult {
  applied: Array<{ id: string; host: string }>;
  missing: Array<{ id: string; host: string }>;
}

export async function applyTlsProbeResults(
  tx: PlatformTx,
  updates: readonly TlsProbeApplyInput[],
): Promise<TlsProbeApplyResult> {
  const applied: TlsProbeApplyResult['applied'] = [];
  const missing: TlsProbeApplyResult['missing'] = [];
  for (const update of updates) {
    const checkedAt = wallTime(update.checkedAt);
    const rows =
      update.tlsStatus !== undefined
        ? await tx.query(
            'UPDATE "TenantDomain" SET "tlsStatus" = $2, ' +
              '"lastCheckedAt" = $3, "updatedAt" = $3 ' +
              'WHERE id = $1 RETURNING id',
            [update.id, update.tlsStatus, checkedAt],
          )
        : await tx.query(
            'UPDATE "TenantDomain" SET "lastCheckedAt" = $2, ' +
              '"updatedAt" = $2 WHERE id = $1 RETURNING id',
            [update.id, checkedAt],
          );
    if (rows.length === 0) {
      missing.push({ id: update.id, host: update.host });
    } else {
      applied.push({ id: update.id, host: update.host });
    }
  }
  return { applied, missing };
}
