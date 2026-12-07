#!/usr/bin/env node
// EcoMate SaaS — immutable-tag Portainer deploy.
//
// WHY THIS EXISTS (root cause, proven live 2026-12-02 and again
// 2026-12-07 Build #189/Deploy #54): every app service ran
// `...:${IMAGE_TAG:-latest}` and Deploy SaaS only POSTed the Portainer
// stack webhook. A webhook redeploy whose service spec is unchanged
// (same `:latest` string) does NOT guarantee Swarm re-resolves the tag
// or restarts the task — the old image keeps serving while every
// dashboard says green.
//
// THE FIX: compose now pins each app service to its OWN tag variable
// (`BACKEND_IMAGE_TAG`, `STOREFRONT_IMAGE_TAG`, ...). CI already pushes
// an immutable short-SHA tag next to `latest` for every built service
// (build-service-image.yml, `type=sha`). Deploying = set the changed
// services' tag variables to that SHA in the stack env and git-redeploy
// with RepullImageAndRedeploy. The spec string changes, so Swarm MUST
// roll exactly those services and pull exactly those images. Unchanged
// services keep their previous SHA — partial builds stay partial, and
// no service ever needs a tag it was not built at.
//
// ROLLBACK: re-run with the previous SHA(s). This script prints the
// previous value of every variable it changes, so the rollback command
// is in the deploy log.
//
// Usage:
//   PORTAINER_URL=https://... PORTAINER_API_KEY=... \
//   PORTAINER_STACK_ID=51 PORTAINER_ENDPOINT_ID=6 \
//   node scripts/portainer-deploy.mjs --tag 2774e17 \
//     --services backend,storefront
//   node scripts/portainer-deploy.mjs --set backend=2774e17 \
//     --set storefront=39221f1 [--dry-run]
//
// Secrets come from the environment only — never argv, never the repo.
// PORTAINER_STACK_NAME (optional): refuse to deploy if the stack's name
// differs (guards against pointing at the wrong stack).
import { pathToFileURL } from 'node:url';

// Compose service -> stack env var pinning its image tag. `worker`
// shares the backend image, so it shares BACKEND_IMAGE_TAG.
export const SERVICE_TAG_VARS = {
  backend: 'BACKEND_IMAGE_TAG',
  storefront: 'STOREFRONT_IMAGE_TAG',
  admin: 'ADMIN_IMAGE_TAG',
  pos: 'POS_IMAGE_TAG',
  'platform-api': 'PLATFORM_API_IMAGE_TAG',
  'platform-admin': 'PLATFORM_ADMIN_IMAGE_TAG',
  landing: 'LANDING_IMAGE_TAG',
  caddy: 'CADDY_IMAGE_TAG',
  'auth-service': 'AUTH_SERVICE_IMAGE_TAG',
};

const SHA_TAG = /^[0-9a-f]{7,40}$/;

export function validateTag(tag, { allowLatest = false } = {}) {
  if (tag === 'latest') {
    if (!allowLatest) {
      throw new Error(
        'Refusing mutable tag "latest": deploy the immutable commit-SHA ' +
          'tag CI pushed (or pass --allow-latest for an emergency only).',
      );
    }
    return tag;
  }
  if (!SHA_TAG.test(tag)) {
    throw new Error(
      `Invalid image tag "${tag}": expected a commit SHA tag (7-40 hex chars).`,
    );
  }
  return tag;
}

export function parseArgs(argv) {
  const updates = new Map(); // service -> tag
  let tag = null;
  let services = null;
  let dryRun = false;
  let allowLatest = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[i];
    };
    if (arg === '--tag') tag = next();
    else if (arg === '--services') services = next().split(',').filter(Boolean);
    else if (arg === '--set') {
      const pair = next();
      const eq = pair.indexOf('=');
      if (eq < 1) throw new Error(`--set expects service=tag, got "${pair}"`);
      updates.set(pair.slice(0, eq), pair.slice(eq + 1));
    } else if (arg === '--dry-run') dryRun = true;
    else if (arg === '--allow-latest') allowLatest = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (tag !== null || services !== null) {
    if (!tag || !services?.length) {
      throw new Error('--tag and --services must be given together');
    }
    for (const service of services) updates.set(service, tag);
  }
  if (updates.size === 0) {
    throw new Error(
      'Nothing to deploy: pass --tag <sha> --services a,b or --set service=<sha>',
    );
  }
  for (const [service, value] of updates) {
    if (!(service in SERVICE_TAG_VARS)) {
      throw new Error(
        `Unknown service "${service}". Known: ${Object.keys(SERVICE_TAG_VARS).join(', ')}`,
      );
    }
    validateTag(value, { allowLatest });
  }
  return { updates, dryRun, allowLatest };
}

// Merge tag updates into the stack's existing env, preserving every
// other variable untouched. Migration: stacks created before per-service
// tags may carry the legacy whole-stack IMAGE_TAG; seed any missing
// per-service var from it so switching compose files never silently
// moves a service back to :latest.
export function mergeStackEnv(existingEnv, updates) {
  const env = (existingEnv ?? []).map((item) => ({
    name: item.name ?? item.Name,
    value: item.value ?? item.Value ?? '',
  }));
  const byName = new Map(env.map((item) => [item.name, item]));
  const setVar = (name, value) => {
    const existing = byName.get(name);
    if (existing) existing.value = value;
    else {
      const item = { name, value };
      env.push(item);
      byName.set(name, item);
    }
  };

  const legacyTag = byName.get('IMAGE_TAG')?.value;
  const seeded = [];
  if (legacyTag) {
    for (const varName of Object.values(SERVICE_TAG_VARS)) {
      if (!byName.has(varName)) {
        setVar(varName, legacyTag);
        seeded.push(varName);
      }
    }
  }

  const changes = [];
  for (const [service, tag] of updates) {
    const varName = SERVICE_TAG_VARS[service];
    const previous = byName.get(varName)?.value ?? null;
    setVar(varName, tag);
    changes.push({ service, varName, previous, next: tag });
  }
  return { env, changes, seeded };
}

export function buildRedeployPayload(env) {
  return {
    Env: env,
    Prune: false,
    // Belt and braces: the changed spec already forces the roll; this
    // also makes Portainer re-pull every referenced image.
    RepullImageAndRedeploy: true,
  };
}

async function portainerFetch(fetchImpl, baseUrl, apiKey, path, init = {}) {
  const response = await fetchImpl(`${baseUrl}${path}`, {
    ...init,
    headers: {
      'X-API-Key': apiKey,
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `Portainer ${init.method ?? 'GET'} ${path} failed: HTTP ${response.status} ${body.slice(0, 300)}`,
    );
  }
  return response;
}

export async function deploy({
  baseUrl,
  apiKey,
  stackId,
  endpointId,
  expectedStackName = null,
  updates,
  dryRun = false,
  fetchImpl = fetch,
  log = console.log,
}) {
  const stackResponse = await portainerFetch(
    fetchImpl,
    baseUrl,
    apiKey,
    `/api/stacks/${stackId}`,
  );
  const stack = await stackResponse.json();
  if (expectedStackName && stack.Name !== expectedStackName) {
    throw new Error(
      `Stack ${stackId} is "${stack.Name}", expected "${expectedStackName}". Refusing to deploy.`,
    );
  }
  if (stack.EndpointId != null && Number(stack.EndpointId) !== Number(endpointId)) {
    throw new Error(
      `Stack ${stackId} is on endpoint ${stack.EndpointId}, not ${endpointId}. Refusing to deploy.`,
    );
  }

  const { env, changes, seeded } = mergeStackEnv(stack.Env, updates);
  for (const varName of seeded) {
    log(`seeded ${varName} from legacy IMAGE_TAG (migration, no image change)`);
  }
  for (const change of changes) {
    log(
      `${change.service}: ${change.varName} ${change.previous ?? '(unset, was :latest)'} -> ${change.next}`,
    );
  }
  const rollback = changes
    .filter((change) => change.previous)
    .map((change) => `--set ${change.service}=${change.previous}`)
    .join(' ');
  if (rollback) log(`rollback: node scripts/portainer-deploy.mjs ${rollback}`);

  if (dryRun) {
    log('dry-run: no redeploy sent');
    return { changes, seeded, dryRun: true };
  }

  await portainerFetch(
    fetchImpl,
    baseUrl,
    apiKey,
    `/api/stacks/${stackId}/git/redeploy?endpointId=${endpointId}`,
    { method: 'PUT', body: JSON.stringify(buildRedeployPayload(env)) },
  );
  log(
    'redeploy accepted. Verify task timestamps + the changed surface in Portainer — accepted is not live.',
  );
  return { changes, seeded, dryRun: false };
}

async function main() {
  const { updates, dryRun } = parseArgs(process.argv.slice(2));
  const required = [
    'PORTAINER_URL',
    'PORTAINER_API_KEY',
    'PORTAINER_STACK_ID',
    'PORTAINER_ENDPOINT_ID',
  ];
  const missing = required.filter((name) => !process.env[name]);
  if (missing.length) {
    throw new Error(`Missing required env: ${missing.join(', ')}`);
  }
  await deploy({
    baseUrl: process.env.PORTAINER_URL.replace(/\/$/, ''),
    apiKey: process.env.PORTAINER_API_KEY,
    stackId: process.env.PORTAINER_STACK_ID,
    endpointId: process.env.PORTAINER_ENDPOINT_ID,
    expectedStackName: process.env.PORTAINER_STACK_NAME || null,
    updates,
    dryRun,
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`portainer-deploy: ${error.message}`);
    process.exit(1);
  });
}
