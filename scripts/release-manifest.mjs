#!/usr/bin/env node
// EcoMate build-once — release manifest (image digest record per SHA).
//
// Build Images (ci.yml) builds each service once and pushes
// ghcr.io/<owner>/ecomate-saas-<service>:<short-sha> (+ :latest).
// build-service-image.yml records one fragment per built service
// (service -> image + tag + digest from build-push-action outputs) as a
// workflow artifact; the ci.yml `release-manifest` job aggregates the
// fragments of that run into release-manifest-<short-sha>.json, also an
// artifact. Deploy SaaS can then pin the exact staging-verified digests
// (manifest_run_id input) instead of trusting a mutable tag lookup.
//
// CLI:
//   node scripts/release-manifest.mjs aggregate \
//     --fragments <dir> --out <file> --sha <full-sha> --ref <git-ref> \
//     --event <event-name> --run-id <id> --run-url <url>
//     (expected services derive from $RELEASE_INPUTS_JSON, the ci.yml
//      dispatch inputs; a push event expects every service)
//   node scripts/release-manifest.mjs pins \
//     --manifest <file> --tag <short-sha> --services tenant-api,caddy
//     (prints one `compose-service=sha256:<digest>` line per service)
import { pathToFileURL } from 'node:url';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Image suffixes built by ci.yml (build-<suffix> jobs). Keep in sync with
// the dispatch toggles there.
export const IMAGE_SERVICES = [
  'backend',
  'worker',
  'storefront',
  'admin',
  'pos',
  'platform-api',
  'platform-admin',
  'landing',
  'caddy',
  'auth-service',
  'migration-runner',
  'shopify-app',
  'downloads-sync',
  'db-migrate',
];

// Compose service (Deploy SaaS `services` input / portainer-deploy.mjs
// SERVICE_TAG_VARS keys) -> image suffix built by ci.yml. tenant-worker
// has its own worker image; migration-runner has no compose service and
// is intentionally absent (it is never digest-pinned via Deploy SaaS).
export const COMPOSE_TO_IMAGE_SUFFIX = {
  'tenant-api': 'backend',
  'tenant-worker': 'worker',
  'tenant-storefront': 'storefront',
  'tenant-admin': 'admin',
  'tenant-pos': 'pos',
  'saas-api': 'platform-api',
  'saas-console-admin': 'platform-admin',
  'saas-landing': 'landing',
  caddy: 'caddy',
  auth: 'auth-service',
  'shopify-app': 'shopify-app',
  'downloads-sync': 'downloads-sync',
  'db-migrate': 'db-migrate',
};

const DIGEST = /^sha256:[0-9a-f]{64}$/;

export function expectedServices(inputs, event) {
  if (event === 'push' || inputs?.all === true) return [...IMAGE_SERVICES];
  const expected = IMAGE_SERVICES.filter((service) => inputs?.[service] === true);
  // The backend toggle builds the Rust binaries: tenant-api (recorded
  // as `backend`), worker and the db-migrate one-shot.
  if (inputs?.backend === true && !expected.includes('worker')) expected.push('worker');
  if (inputs?.backend === true && !expected.includes('db-migrate')) expected.push('db-migrate');
  return expected;
}

// Rust images (feat/rust-backend) publish under their binary names with
// rust-<sha> tags; every other service keeps ecomate-saas-<service>:<sha>.
// Legacy Node image names stay accepted so old fragments still aggregate.
const RUST_IMAGES = {
  backend: 'ecomate-tenant-api',
  worker: 'ecomate-worker',
  'platform-api': 'ecomate-saas-api',
  'auth-service': 'ecomate-auth',
  'downloads-sync': 'ecomate-downloads-sync',
  'db-migrate': 'ecomate-db-migrate',
};

export function aggregateManifest({
  fragments,
  sha,
  ref = null,
  event = null,
  runId = null,
  runUrl = null,
  expected = [],
  createdAt = new Date().toISOString(),
}) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) {
    throw new Error(`aggregate: --sha must be a full commit SHA, got "${sha}"`);
  }
  const shortSha = sha.slice(0, 7);
  const services = {};
  for (const fragment of fragments) {
    const { service, image, tag, digest } = fragment ?? {};
    if (!IMAGE_SERVICES.includes(service)) {
      throw new Error(`fragment: unknown service "${service}"`);
    }
    const expectedTags =
      service in RUST_IMAGES ? [shortSha, `rust-${shortSha}`] : [shortSha];
    if (!expectedTags.includes(tag)) {
      throw new Error(
        `fragment ${service}: tag "${tag}" != short SHA "${shortSha}" of this run`,
      );
    }
    if (!DIGEST.test(digest ?? '')) {
      throw new Error(`fragment ${service}: invalid digest "${digest}"`);
    }
    const expectedImages = [
      `ecomate-saas-${service}`,
      ...(RUST_IMAGES[service] ? [RUST_IMAGES[service]] : []),
    ];
    if (!expectedImages.some((name) => String(image ?? '').endsWith(`/${name}`))) {
      throw new Error(`fragment ${service}: unexpected image "${image}"`);
    }
    const previous = services[service];
    if (previous && previous.digest !== digest) {
      throw new Error(
        `fragment ${service}: conflicting digests in one run (${previous.digest} vs ${digest})`,
      );
    }
    services[service] = {
      image,
      tag,
      digest,
      ref: `${image}:${tag}@${digest}`,
    };
  }
  if (Object.keys(services).length === 0) {
    throw new Error('aggregate: no image fragments found — nothing was built');
  }
  const missing = expected.filter((service) => !(service in services));
  return {
    schema: 1,
    sha,
    shortSha,
    ref,
    event,
    runId,
    runUrl,
    createdAt,
    expected,
    missing,
    // Partial manifests are still recorded (a failed sibling build must
    // not erase the digests that did publish), but `complete: false`
    // makes the gap explicit; Deploy SaaS refuses to pin a service the
    // manifest does not contain.
    complete: expected.length > 0 && missing.length === 0,
    services,
  };
}

// Resolve digest pins for compose services from a manifest. Fails closed:
// a service absent from the manifest, or a manifest for another SHA than
// the tag being deployed, is an error — never a silent tag-only deploy.
export function pinsForServices(manifest, services, tag) {
  if (manifest?.schema !== 1 || typeof manifest.services !== 'object') {
    throw new Error('pins: not a schema-1 release manifest');
  }
  if (manifest.shortSha !== tag) {
    throw new Error(
      `pins: manifest is for ${manifest.shortSha} (${manifest.sha}), ` +
        `but image_tag is ${tag} — refusing to pin digests from another build`,
    );
  }
  return services.map((service) => {
    const suffix = COMPOSE_TO_IMAGE_SUFFIX[service];
    if (!suffix) {
      throw new Error(
        `pins: unknown compose service "${service}". Known: ${Object.keys(COMPOSE_TO_IMAGE_SUFFIX).join(', ')}`,
      );
    }
    const entry = manifest.services[suffix];
    if (!entry) {
      throw new Error(
        `pins: manifest for ${tag} has no ${suffix} image (built: ${Object.keys(manifest.services).join(', ') || 'none'}; ` +
          `complete=${manifest.complete}) — build it first or deploy without manifest pinning`,
      );
    }
    if (!DIGEST.test(entry.digest ?? '')) {
      throw new Error(`pins: manifest digest for ${suffix} is invalid`);
    }
    return { service, suffix, digest: entry.digest };
  });
}

function parseCli(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    i += 1;
    if (i >= argv.length) throw new Error(`Missing value for ${arg}`);
    args[arg.slice(2)] = argv[i];
  }
  return args;
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseCli(rest);
  if (command === 'aggregate') {
    const fragments = readdirSync(args.fragments)
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => JSON.parse(readFileSync(join(args.fragments, name), 'utf8')));
    const inputs = process.env.RELEASE_INPUTS_JSON
      ? JSON.parse(process.env.RELEASE_INPUTS_JSON)
      : {};
    const manifest = aggregateManifest({
      fragments,
      sha: args.sha,
      ref: args.ref ?? null,
      event: args.event ?? null,
      runId: args['run-id'] ?? null,
      runUrl: args['run-url'] ?? null,
      expected: expectedServices(inputs, args.event),
    });
    writeFileSync(args.out, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(
      `release manifest ${manifest.shortSha}: ${Object.keys(manifest.services).join(', ')}` +
        (manifest.complete
          ? ' (complete)'
          : ` (PARTIAL — missing: ${manifest.missing.join(', ') || 'unknown expected set'})`),
    );
    for (const [service, entry] of Object.entries(manifest.services)) {
      console.log(`  ${service}: ${entry.ref}`);
    }
    return;
  }
  if (command === 'pins') {
    const manifest = JSON.parse(readFileSync(args.manifest, 'utf8'));
    const services = (args.services ?? '').split(',').filter(Boolean);
    if (services.length === 0) throw new Error('pins: --services is empty');
    for (const pin of pinsForServices(manifest, services, args.tag)) {
      console.log(`${pin.service}=${pin.digest}`);
    }
    return;
  }
  throw new Error(`Unknown command "${command}" (expected aggregate|pins)`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`release-manifest: ${error.message}`);
    process.exit(1);
  }
}

