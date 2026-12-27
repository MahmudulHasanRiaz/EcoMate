/**
 * Build identity (§39): the console must name the build it is running
 * and the environment it is serving, so a deploy can be verified from
 * the surface itself — staging was previously knowable only from the
 * hostname and no version/commit appeared anywhere in the UI.
 *
 * The SHA is baked at image build (Dockerfile ARG VITE_BUILD_SHA ← CI
 * github.sha); local dev has none and shows 'dev'. Environment derives
 * from the hostname the operator actually reached: a `staging` label
 * anywhere in the host means staging, loopback means local, anything
 * else is the production console host.
 */
export function buildStamp(sha: string | undefined | null): string {
  const trimmed = sha?.trim();
  return trimmed ? trimmed.slice(0, 7) : 'dev';
}

export type ConsoleEnvironment = 'Staging' | 'Production' | 'Local';

export function consoleEnvironment(
  hostname: string | undefined | null,
): ConsoleEnvironment {
  const host = (hostname ?? '').trim().toLowerCase();
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1') {
    return 'Local';
  }
  if (host.split('.').some((label) => label.includes('staging'))) {
    return 'Staging';
  }
  return 'Production';
}

/** Footer stamp, e.g. `Staging · 2fc5456` — label + value, text-less. */
export function buildIdentity(
  sha: string | undefined | null,
  hostname: string | undefined | null,
): string {
  return `${consoleEnvironment(hostname)} · ${buildStamp(sha)}`;
}
