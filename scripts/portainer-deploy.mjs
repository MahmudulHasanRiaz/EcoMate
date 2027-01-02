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
//     --services tenant-api,tenant-storefront
//   node scripts/portainer-deploy.mjs --set tenant-api=2774e17 \
//     --set tenant-storefront=39221f1 [--dry-run]
//   node scripts/portainer-deploy.mjs --tag 2774e17 \
//     --services tenant-api --pin tenant-api=sha256:<digest>
// Digest pinning (build-once promote): --pin (or --set svc=<tag>@sha256:…)
// stores `<tag>@sha256:<digest>` in the service's *_IMAGE_TAG var, so
// compose renders `image: repo:<tag>@sha256:<digest>` — Docker/Swarm
// pull by digest, the tag stays as the human-readable SHA. The digest
// comes from the release manifest (scripts/release-manifest.mjs), i.e.
// the exact image staging verified, not whatever the tag resolves to.
//
// Secrets come from the environment only — never argv, never the repo.
// PORTAINER_STACK_NAME (optional): refuse to deploy if the stack's name
// differs (guards against pointing at the wrong stack).
//
// PREREQUISITES — Deploy #55/#56 failed 3x with "fetch failed" at the
// very first GET, in ~12s, before any HTTP status existed. Leading
// cause, verified 2026-12-07: Portainer was installed normally with NO
// SSL certificate, so it serves a self-signed cert on :9443. The old
// webhook flow used `curl -k` (certificate check ignored) and worked;
// this script's Node `fetch` does a strict TLS check and rejects it.
// Set PORTAINER_TLS_INSECURE=1 only as a documented fallback (mirrors
// the old `curl -k` behaviour). NOTE: the hostname in PORTAINER_URL
// (srv1134375.hstgr.cloud) is the Portainer server's own hostname, NOT
// the staging VPS — it is correct as-is and must NOT be changed to the
// staging VPS IP (189.31.38.170), where Portainer does not listen at
// all. The preflight below only logs where the hostname resolves, so a
// genuine DNS/reachability failure is visible in the log.
import { pathToFileURL } from 'node:url';
import dns from 'node:dns/promises';
import { readFileSync } from 'node:fs';

// Compose service -> stack env var pinning its image tag. Every service
// has its OWN var: tenant-api (ecomate-tenant-api) and tenant-worker
// (ecomate-worker) are separate images with separate digests — sharing
// one var made the worker pin overwrite the api pin (Deploy #337).
export const SERVICE_TAG_VARS = {
  'tenant-api': 'BACKEND_IMAGE_TAG',
  'tenant-worker': 'WORKER_IMAGE_TAG',
  'tenant-storefront': 'STOREFRONT_IMAGE_TAG',
  'tenant-admin': 'ADMIN_IMAGE_TAG',
  'tenant-pos': 'POS_IMAGE_TAG',
  'saas-api': 'PLATFORM_API_IMAGE_TAG',
  'saas-console-admin': 'PLATFORM_ADMIN_IMAGE_TAG',
  'saas-landing': 'LANDING_IMAGE_TAG',
  caddy: 'CADDY_IMAGE_TAG',
  'auth': 'AUTH_SERVICE_IMAGE_TAG',
  'shopify-app': 'SHOPIFY_APP_IMAGE_TAG',
  'downloads-sync': 'DOWNLOADS_SYNC_IMAGE_TAG',
  'db-migrate': 'DB_MIGRATE_IMAGE_TAG',
};

// Rust backend images are published as `rust-<sha>` (rust-ci), while
// Deploy SaaS takes one plain short-SHA image_tag for every service.
// Map the plain tag to the rust- form for these services only, so
// `--tag 8a39284 --services tenant-api,saas-api` sets
// BACKEND_IMAGE_TAG/PLATFORM_API_IMAGE_TAG=rust-8a39284 (the tag that
// exists in GHCR), never the nonexistent plain :8a39284. tenant-worker
// auth is the same Rust image family.
export const RUST_TAG_SERVICES = new Set([
  'tenant-api',
  'tenant-worker',
  'saas-api',
  'auth',
  'downloads-sync',
  'db-migrate',
]);

// Backend services boot-gate on embedded migrations: deploying any of
// them without db-migrate crash-loops prod when a migration is pending
// (Deploy #353: tenant-api,tenant-worker only -> 0/1). Force-include.
export const BACKEND_SERVICES = new Set([
  'tenant-api', 'tenant-worker', 'saas-api', 'auth', 'downloads-sync',
]);
export const DEFAULT_ACME_EMAIL = 'commerciansbd@gmail.com';

export function normalizeServiceTag(service, tag) {
  if (!RUST_TAG_SERVICES.has(service)) return tag;
  if (tag === 'latest' || tag.startsWith('rust-')) return tag;
  return `rust-${tag}`;
}

const SHA_TAG = /^(rust-)?[0-9a-f]{7,40}(@sha256:[0-9a-f]{64})?$/;
export const DIGEST = /^sha256:[0-9a-f]{64}$/;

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
      `Invalid image tag "${tag}": expected a commit SHA tag (7-40 hex chars), optionally digest-pinned as <sha>@sha256:<64 hex>.`,
    );
  }
  return tag;
}

export function parseEnvPair(pair) {
  const eq = pair.indexOf('=');
  if (eq < 1) throw new Error(`--env expects NAME=VALUE, got "${pair}"`);
  const name = pair.slice(0, eq).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Invalid env name "${name}"`);
  return [name, pair.slice(eq + 1)];
}
export function parseEnvFile(text) {
  const out = new Map();
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const [k, v] = parseEnvPair(t);
    out.set(k, v);
  }
  return out;
}
export function parseArgs(argv) {
  const updates = new Map(); // service -> tag
  const envUpdates = new Map(); // NAME -> value (generic stack env)
  const pins = new Map(); // service -> sha256:<digest>
  let tag = null;
  let services = null;
  let dryRun = false;
  let allowLatest = false;
  let composeFile = null;
  let expectedSha = null;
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
    } else if (arg === '--pin') {
      const pair = next();
      const eq = pair.indexOf('=');
      if (eq < 1) throw new Error(`--pin expects service=sha256:<digest>, got "${pair}"`);
      const service = pair.slice(0, eq);
      const digest = pair.slice(eq + 1);
      if (!DIGEST.test(digest)) {
        throw new Error(`--pin ${service}: invalid digest "${digest}" (expected sha256:<64 hex>)`);
      }
      if (pins.has(service)) throw new Error(`--pin ${service} given twice`);
      pins.set(service, digest);
    } else if (arg === '--env') { const [k, v] = parseEnvPair(next()); envUpdates.set(k, v); }
    else if (arg === '--env-file') { for (const [k, v] of parseEnvFile(readFileSync(next(), 'utf8'))) envUpdates.set(k, v); }
    else if (arg === '--compose-file') composeFile = next();
    else if (arg === '--expected-sha') expectedSha = next();
    else if (arg === '--dry-run') dryRun = true;
    else if (arg === '--allow-latest') allowLatest = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (tag !== null || services !== null) {
    if (!tag || !services?.length) {
      throw new Error('--tag and --services must be given together');
    }
    for (const service of services) updates.set(service, tag);
  }
  // Force-include auth with saas-api/tenant-api: both call auth
  // internal routes (impersonation issue, membership, MFA), so a
  // backend deploy that leaves auth on the old image version-skews
  // the pair and new internal routes 404 live (2027-01-01: PR #67
  // wired /internal/impersonation/issue in auth, staging deploy
  // omitted `auth`, console Impersonate kept 404ing at 53803bc).
  if (!updates.has('auth') &&
      [...updates.keys()].some((svc) => svc === 'saas-api' || svc === 'tenant-api')) {
    let authTag = tag;
    if (!authTag) {
      const tags = new Set([...updates.entries()]
        .filter(([svc]) => svc === 'saas-api' || svc === 'tenant-api')
        .map(([, v]) => v.split('@')[0].replace(/^rust-/, '')));
      if (tags.size !== 1) {
        throw new Error(
          'saas-api/tenant-api deploy at differing tags without auth: ' +
          'include auth=<tag> explicitly so auth internal routes match.');
      }
      [authTag] = tags;
    }
    updates.set('auth', authTag);
  }
  // Force-include db-migrate with any backend deploy (Deploy #353).
  if (!updates.has('db-migrate') &&
      [...updates.keys()].some((svc) => BACKEND_SERVICES.has(svc))) {
    let migrateTag = tag;
    if (!migrateTag) {
      const tags = new Set([...updates.entries()]
        .filter(([svc]) => BACKEND_SERVICES.has(svc))
        .map(([, v]) => v.split('@')[0].replace(/^rust-/, '')));
      if (tags.size !== 1) {
        throw new Error(
          'Backend services deploy at differing tags without db-migrate: ' +
          'include db-migrate=<tag> explicitly so migrations run first.');
      }
      [migrateTag] = tags;
    }
    updates.set('db-migrate', migrateTag);
  }
  for (const [service, digest] of pins) {
    if (!updates.has(service)) {
      throw new Error(
        `--pin ${service}=… but ${service} is not being deployed (pass it via --services or --set)`,
      );
    }
    if (updates.get(service).includes('@')) {
      throw new Error(`--pin ${service}: tag already digest-pinned (${updates.get(service)})`);
    }
    updates.set(service, `${updates.get(service)}@${digest}`);
  }
  if (updates.size === 0 && envUpdates.size === 0) {
    throw new Error(
      'Nothing to deploy: pass --tag <sha> --services a,b, --set service=<sha>, or --env NAME=VALUE / --env-file <path>',
    );
  }
  for (const [service, value] of updates) {
    if (!(service in SERVICE_TAG_VARS)) {
      throw new Error(
        `Unknown service "${service}". Known: ${Object.keys(SERVICE_TAG_VARS).join(', ')}`,
      );
    }
    const normalized = normalizeServiceTag(service, value);
    validateTag(normalized, { allowLatest });
    updates.set(service, normalized);
  }
  return { updates, envUpdates, dryRun, allowLatest, composeFile, expectedSha };
}

// Merge tag updates into the stack's existing env, preserving every
// other variable untouched. Migration: stacks created before per-service
// tags may carry the legacy whole-stack IMAGE_TAG; seed any missing
// per-service var from it so switching compose files never silently
// moves a service back to :latest.
export function mergeStackEnv(existingEnv, updates, envUpdates = new Map()) {
  // Deploy #344: duplicate env names in the stored stack env can make
  // compose interpolation resolve the FIRST (stale) value while the
  // updated duplicate sits later — specs then never move even though
  // the stack env shows the new tag. Collapse duplicates, last wins
  // (the value Portainer's UI last saved), before applying updates.
  const deduped = new Map();
  for (const item of existingEnv ?? []) {
    const name = item.name ?? item.Name;
    if (name) deduped.set(name, { name, value: item.value ?? item.Value ?? '' });
  }
  const env = [...deduped.values()];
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

  // A digest belongs to ONE image; never seed it across every service.
  const legacyTag = byName.get('IMAGE_TAG')?.value?.split('@')[0];
  const seeded = [];
  if (legacyTag) {
    const rustVars = new Set(
      [...RUST_TAG_SERVICES].map((service) => SERVICE_TAG_VARS[service]),
    );
    for (const varName of Object.values(SERVICE_TAG_VARS)) {
      if (!byName.has(varName)) {
        setVar(
          varName,
          rustVars.has(varName) && legacyTag !== 'latest' && !legacyTag.startsWith('rust-')
            ? `rust-${legacyTag}`
            : legacyTag,
        );
        seeded.push(varName);
      }
    }
  }

  const changes = [];
  for (const [service, rawTag] of updates) {
    const tag = normalizeServiceTag(service, rawTag);
    const varName = SERVICE_TAG_VARS[service];
    const previous = byName.get(varName)?.value ?? null;
    setVar(varName, tag);
    changes.push({ service, varName, previous, next: tag });
  }
  const envChanges = [];
  for (const [name, value] of envUpdates) {
    const previous = byName.get(name)?.value ?? null;
    setVar(name, value);
    envChanges.push({ name, previous, next: value });
  }
  // Caddy crash-loops on empty email (prod incident 2026-12-28):
  // an empty ACME_EMAIL in stack env overrides every default, so heal
  // it to the ops default instead of redeploying a dead edge.
  const acme = byName.get('ACME_EMAIL');
  if (acme && !acme.value.trim()) {
    acme.value = DEFAULT_ACME_EMAIL;
    envChanges.push({ name: 'ACME_EMAIL', previous: '', next: DEFAULT_ACME_EMAIL });
  }
  return { env, changes, seeded, envChanges };
}

export const DEFAULT_GIT_REF = 'refs/heads/main';
// One-shot services exit after doing their job (db-migrate applies
// migrations then exits 0, restart_policy: none). Rollout proof for
// them is a COMPLETED task with exit code 0 on the new image, never a
// running task — requiring "running" made every db-migrate deploy
// time out even when the migration succeeded.
export const ONE_SHOT_SERVICES = new Set(['db-migrate']);

export function buildRedeployPayload(env, gitRef = DEFAULT_GIT_REF, gitConfig = null) {
  const auth = gitConfig?.Authentication;
  return {
    Env: env,
    RepositoryReferenceName: gitRef,
    // Deploy #342: the payload carried NO RepositoryAuthentication, so
    // Portainer cloned anonymously (empty username/password) instead of
    // with the stack's stored credentials, accepted the redeploy, and
    // the service specs never moved (db-migrate never created, specs
    // stayed rust-01efe6e while env vars updated). Send the stored
    // username with an empty password (= keep stored password, per
    // Portainer's stackGitRedeploy handler) whenever the stack has auth.
    RepositoryAuthentication: Boolean(auth?.Username),
    RepositoryUsername: auth?.Username ?? '',
    RepositoryPassword: '',
    Prune: false,
    // Belt and braces: the changed spec already forces the roll; this
    // also makes Portainer re-pull every referenced image.
    RepullImageAndRedeploy: true,
  };
}

// Direct stack-file update payload (PUT /api/stacks/{id}): applies the
// exact compose content from the CI checkout, bypassing Portainer's
// git clone/cache entirely. NOTE (Portainer API): this endpoint is
// documented "only for file based stacks" and its swarm payload is
// {StackFileContent, Env, Prune} — RepullImageAndRedeploy is a
// git-redeploy field, ignored here. Deploy #344 proved the PUT can
// return 200 on a Git stack yet leave every spec unchanged and never
// create db-migrate, so acceptance is never proof: deploy() re-reads
// the stored file/env after the PUT and escalates to the Docker API
// if specs still do not move. Prune is TRUE: the content sent is the
// FULL compose file from the checkout (the authoritative desired
// state), so services removed from compose (go-api, realtime-fanout)
// must actually be removed, not left running forever.
export function buildStackFilePayload(env, stackFileContent) {
  return {
    StackFileContent: stackFileContent,
    Env: env,
    Prune: true,
    RepullImageAndRedeploy: true,
  };
}

// Image repo (without tag/digest) from a spec image string.
export function imageRepo(image) {
  const ref = String(image ?? '').split('@')[0];
  const slash = ref.lastIndexOf('/');
  const colon = ref.lastIndexOf(':');
  return colon > slash ? ref.slice(0, colon) : ref;
}

// Resolve ${VAR} / ${VAR:-default} against the merged stack env.
export function resolveEnvTemplate(template, env) {
  const byName = new Map((env ?? []).map((i) => [i.name, i.value]));
  return String(template).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
    // ${VAR:-default}: empty counts as unset (compose semantics) —
    // empty ACME_EMAIL must fall back, never expand to ''.
    (_, name, dflt) => byName.get(name) || dflt || '');
}

// Minimal compose service block extraction for the Docker-API
// escalation create path (db-migrate missing entirely): image,
// command list and environment map of one service, templates intact.
export function composeServiceBlock(content, service) {
  if (!content) return null;
  const lines = String(content).split(/\r?\n/);
  const start = lines.findIndex((l) => l === `  ${service}:`);
  if (start < 0) return null;
  const block = { image: null, command: null, entrypoint: null, environment: {} };
  let section = null;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^  \S/.test(line) || /^\S/.test(line)) break;
    const key = line.match(/^    ([A-Za-z_]+):\s*(.*)$/);
    if (key) {
      section = key[1];
      if (section === 'image') block.image = key[2].trim();
      if ((section === 'command' || section === 'entrypoint') && key[2].trim().startsWith('[')) {
        block[section] = [...key[2].matchAll(/"([^"]*)"|'([^']*)'/g)]
          .map((m) => m[1] ?? m[2]);
      }
      continue;
    }
    if (section === 'environment') {
      const kv = line.match(/^      ([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
      if (kv) block.environment[kv[1]] = kv[2].trim().replace(/^(["'])(.*)\1$/, '$2');
    }
  }
  return block;
}

// Does compose content define `service:` at service level (2-space
// indent)? Used to prove Portainer's stored stack file is the new
// compose, not a cached old one (Deploy #341/#342: db-migrate absent).
export function composeDefinesService(content, service) {
  if (!content) return false;
  const esc = service.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^  ${esc}:\\s*$`, 'm').test(content);
}

// Deploy #343: a configHash is proven ONLY when both hashes are known
// and one is a prefix of the other (Portainer may store the short
// hash). Unknown expected or missing pulled hash is NEVER proven —
// #343 had expected=unknown with a stale 598227b configHash, the old
// `!expectedSha || !pulledHash` clause called that proven, and the
// direct compose apply was bypassed.
export function configHashMatches(pulledHash, expectedSha) {
  if (!pulledHash || !expectedSha) return false;
  const pulled = String(pulledHash).trim().toLowerCase();
  const expected = String(expectedSha).trim().toLowerCase();
  if (pulled.length < 7 || expected.length < 7) return false;
  return pulled.startsWith(expected) || expected.startsWith(pulled);
}

// Node's fetch throws a bare `TypeError: fetch failed` and hides the
// real reason (DNS, ECONNREFUSED, TLS cert) in `error.cause`. Flatten
// the whole cause chain so the deploy log names the failure instead of
// just saying "fetch failed".
export function describeFetchError(error) {
  const parts = [];
  let current = error;
  while (current) {
    const code = current.code ? ` [${current.code}]` : '';
    parts.push(`${current.name ?? 'Error'}: ${current.message ?? current}${code}`);
    current = current.cause;
    if (parts.length > 5) break;
  }
  return parts.join(' <- caused by ');
}

// Best-effort preflight: log which IP the Portainer hostname resolves
// to, so a DNS-to-the-wrong-server failure is visible in the log before
// the fetch even runs. Never throws — the fetch itself is the authority.
export async function preflight(baseUrl, log = console.log) {
  try {
    const { hostname } = new URL(baseUrl);
    const { address } = await dns.lookup(hostname);
    log(`portainer host ${hostname} resolves to ${address}`);
    return address;
  } catch (error) {
    log(`portainer DNS preflight warning: ${describeFetchError(error)}`);
    return null;
  }
}

// Deploy #491 (2027-01-02): 20/20 UND_ERR_CONNECT_TIMEOUT to :9443 from
// one GitHub runner, next dispatch (fresh runner/IP) succeeded in 50s.
// TCP SYN drop is per-runner-IP (firewall/rate-limit), so retrying the
// SAME runner for ~8min cannot heal it. Fail fast (~2min); the workflow
// retry job re-runs on a FRESH runner. Env override for emergencies.
export function resolveFetchAttempts(env = process.env) {
  const n = Number(env.PORTAINER_FETCH_ATTEMPTS);
  return Number.isInteger(n) && n >= 1 && n <= 30 ? n : 8;
}
const FETCH_ATTEMPTS = resolveFetchAttempts();
const FETCH_TIMEOUT_MS = 30000; // per-attempt: a stalled response must fail+retry, never hang the job (run38)

async function portainerFetch(
  fetchImpl,
  baseUrl,
  apiKey,
  path,
  init = {},
  { log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {},
) {
  const url = `${baseUrl}${path}`;
  let lastError;
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt += 1) {
    let response;
    try {
      response = await fetchImpl(url, {
        ...init,
        signal: init.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          'X-API-Key': apiKey,
          'Content-Type': 'application/json',
          ...(init.headers ?? {}),
        },
      });
    } catch (error) {
      // Network-level failure (DNS / refused / TLS): retry, it may be
      // transient. HTTP errors are handled below and are never retried.
      lastError = error;
      log(
        `portainer ${init.method ?? 'GET'} ${path} attempt ${attempt}/${FETCH_ATTEMPTS} network failure: ${describeFetchError(error)}`,
      );
      if (attempt < FETCH_ATTEMPTS) await sleep(Math.min(2000 * attempt, 20000));
      continue;
    }
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(
        `Portainer ${init.method ?? 'GET'} ${path} failed: HTTP ${response.status} ${body.slice(0, 300)}`,
      );
    }
    return response;
  }
  throw lastError;
}


// Rollout verification (2026-12-14, Boss): a redeploy PUT being
// accepted does NOT mean the new image is serving — Swarm rolls the
// task asynchronously and the OLD task keeps answering meanwhile
// (proven live: central WhatsApp page served pre-fix code after a
// green deploy). Poll Portainer's Docker proxy until every changed
// service's spec image carries the new tag AND a running task runs
// that image; fail the deploy on timeout so green means live.
export function imageHasTag(image, tag) {
  if (!image) return false;
  // Digest-pinned deploy: the running image must carry that exact digest
  // (Swarm may render repo:tag@sha256:… or repo@sha256:…). A matching tag
  // with a different digest is a DIFFERENT image — fail, do not pass.
  if (tag.includes('@')) {
    const digest = tag.split('@')[1];
    return String(image).endsWith(`@${digest}`);
  }
  const ref = String(image).split('@')[0];
  return ref.endsWith(`:${tag}`);
}


// Swarm renders a digest-pinned spec image as repo@sha256:… or
// repo:tag@sha256:… — exact string equality with the desired
// repo:tag@sha256:… therefore never matches and the verifier
// timed out on a live rollout (digest bug, 2026-12-29).
// Equivalence: same repo, same digest when desired pins one,
// same tag when both carry one.
export function imageMatchesWant(image, want) {
  if (!image || !want) return false;
  const parse = (ref) => {
    const [nameTag, digest] = String(ref).split('@');
    const slash = nameTag.lastIndexOf('/');
    const colon = nameTag.lastIndexOf(':');
    return colon > slash
      ? { repo: nameTag.slice(0, colon), tag: nameTag.slice(colon + 1), digest }
      : { repo: nameTag, tag: null, digest };
  };
  const got = parse(image);
  const exp = parse(want);
  if (got.repo !== exp.repo) return false;
  if (exp.digest && got.digest !== exp.digest) return false;
  if (exp.tag && got.tag && got.tag !== exp.tag) return false;
  if (!exp.digest && exp.tag && got.tag !== exp.tag) return false;
  return true;
}

// Deploy #346: the compose block is the desired state, NOT the live
// spec. downloads-sync still ran python:3.12-alpine, so deriving the
// repo from the live spec produced the nonexistent python:rust-<sha>;
// db-migrate was created with compose `command: ["all"]` in Docker
// ContainerSpec.Command — that field is the ENTRYPOINT, so the task
// exec'd "all" and exited 127. Compose command -> Args, compose
// entrypoint -> Command, image repo from compose.
export function desiredImage(change, block, env, liveImage) {
  const composeImage = block?.image ? resolveEnvTemplate(block.image, env) : null;
  const repo = composeImage ? imageRepo(composeImage) : imageRepo(liveImage);
  return repo ? `${repo}:${change.next}` : null;
}
const sameList = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
export function specDrifted(containerSpec, change, block, env) {
  if (!containerSpec) return true;
  const want = desiredImage(change, block, env, containerSpec.Image);
  if (want && !imageMatchesWant(containerSpec.Image, want)) return true;
  if (!block) return false;
  if (!sameList(containerSpec.Command, block.entrypoint)) return true;
  if (!sameList(containerSpec.Args, block.command)) return true;
  const liveEnv = new Map((containerSpec.Env ?? []).map((e) => {
    const i = e.indexOf('='); return [e.slice(0, i), e.slice(i + 1)];
  }));
  return Object.entries(block.environment)
    .some(([k, v]) => liveEnv.get(k) !== resolveEnvTemplate(v, env));
}
export function applyComposeSpec(containerSpec, change, block, env) {
  containerSpec.Image = desiredImage(change, block, env, containerSpec.Image);
  if (block) {
    if (block.entrypoint) containerSpec.Command = block.entrypoint;
    else delete containerSpec.Command;
    if (block.command) containerSpec.Args = block.command;
    else delete containerSpec.Args;
    const merged = new Map((containerSpec.Env ?? []).map((e) => {
      const i = e.indexOf('='); return [e.slice(0, i), e];
    }));
    for (const [k, v] of Object.entries(block.environment)) {
      merged.set(k, `${k}=${resolveEnvTemplate(v, env)}`);
    }
    containerSpec.Env = [...merged.values()];
  }
  return containerSpec;
}

// Deploy #344 escalation: Portainer accepted BOTH the git redeploy and
// the direct stack-file PUT (200 in ~1.4s) yet every spec stayed on
// rust-01efe6e and db-migrate was never created for the full 300s
// rollout window. Stack-level acceptance is therefore not a deploy
// mechanism we can trust on this Portainer. After a short grace for
// Swarm to move specs itself, force the desired state through
// Portainer's Docker API proxy (same API key, same endpoint):
// existing services get a spec update with the new image (full spec
// preserved, ForceUpdate bumped); a missing service (db-migrate) is
// created from its compose block with stack env resolved. Rollout
// verification afterwards remains the proof.
export async function escalateSpecs({
  fetchImpl, baseUrl, apiKey, endpointId, stackName, changes,
  env = [], composeContent = null, log = () => {},
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  graceMs = 60000, intervalMs = 10000, now = Date.now,
}) {
  const listServices = async () => {
    const res = await portainerFetch(fetchImpl, baseUrl, apiKey,
      `/api/endpoints/${endpointId}/docker/services`, {}, { log, sleep });
    return (await res.json()) ?? [];
  };
  // Deploy #433: re-deploying the SAME db-migrate digest (#432 had
  // already applied it) leaves the spec byte-identical, so Swarm
  // creates NO new one-shot task and verifyRollout — which rightly
  // ignores the previous deploy's completed task (#346) — waits the
  // full 300s on "(no task)". An unchanged one-shot must therefore
  // be force-updated so a fresh task runs (migrations are
  // idempotent; env/compose changes at the same image also need the
  // re-run, e.g. a migrate-approval flag flip). It is pending from
  // the start and never waits out the spec grace: Swarm will not
  // move an identical spec on its own.
  const forceRerun = (change) => ONE_SHOT_SERVICES.has(change.service)
    && Boolean(change.previous) && change.previous === change.next;
  const pendingOf = (services) => changes.filter((change) => {
    const svc = services.find((x) => x?.Spec?.Name === `${stackName}_${change.service}`);
    if (!svc) return true;
    if (forceRerun(change)) return true;
    const block = composeServiceBlock(composeContent, change.service);
    return specDrifted(svc.Spec?.TaskTemplate?.ContainerSpec, change, block, env);
  });
  let services = await listServices();
  let pending = pendingOf(services);
  if (!pending.length) return { escalated: [] };
  const deadline = now() + graceMs;
  while (pending.some((c) => !forceRerun(c)) && now() < deadline) {
    log(`spec grace: waiting for Swarm to move ${pending.map((c) => c.service).join(',')} before Docker-API escalation`);
    await sleep(intervalMs);
    services = await listServices();
    pending = pendingOf(services);
  }
  if (!pending.length) return { escalated: [] };
  log(`escalating via Docker API proxy (${pending.map((c) => forceRerun(c)
    ? `${c.service}: unchanged one-shot, force re-run`
    : `${c.service}: spec not moved`).join('; ')})`);
  const escalated = [];
  for (const change of pending) {
    const name = `${stackName}_${change.service}`;
    const svc = services.find((x) => x?.Spec?.Name === name);
    if (svc) {
      const res = await portainerFetch(fetchImpl, baseUrl, apiKey,
        `/api/endpoints/${endpointId}/docker/services/${svc.ID}`, {}, { log, sleep });
      const current = await res.json();
      const spec = current.Spec;
      const block = composeServiceBlock(composeContent, change.service);
      applyComposeSpec(spec.TaskTemplate.ContainerSpec, change, block, env);
      const repo = imageRepo(spec.TaskTemplate.ContainerSpec.Image);
      spec.TaskTemplate.ForceUpdate = (spec.TaskTemplate.ForceUpdate ?? 0) + 1;
      await portainerFetch(fetchImpl, baseUrl, apiKey,
        `/api/endpoints/${endpointId}/docker/services/${svc.ID}/update?version=${current.Version.Index}`,
        { method: 'POST', body: JSON.stringify(spec) }, { log, sleep });
      log(`docker-api update: ${name} image -> ${repo}:${change.next}`);
      escalated.push(change.service);
      continue;
    }
    const block = composeServiceBlock(composeContent, change.service);
    if (!block?.image) {
      throw new Error(
        `${change.service}: service missing and no compose block to create it from — refusing to call this deployed.`);
    }
    const image = resolveEnvTemplate(block.image, env);
    let networks = [];
    try {
      const netRes = await portainerFetch(fetchImpl, baseUrl, apiKey,
        `/api/endpoints/${endpointId}/docker/networks`, {}, { log, sleep });
      const all = (await netRes.json()) ?? [];
      const net = all.find((n) => n.Name === `${stackName}_ecomate-network`)
        ?? all.find((n) => String(n.Name ?? '').endsWith('_ecomate-network'));
      if (net) networks = [{ Target: net.Id }];
    } catch (e) { log(`network lookup failed (${e.message}); creating without explicit network`); }
    const spec = {
      Name: name,
      Labels: { 'com.docker.stack.namespace': stackName },
      TaskTemplate: {
        ContainerSpec: {
          Image: image,
          ...(block.entrypoint ? { Command: block.entrypoint } : {}),
          ...(block.command ? { Args: block.command } : {}),
          Env: Object.entries(block.environment)
            .map(([k, v]) => `${k}=${resolveEnvTemplate(v, env)}`),
        },
        RestartPolicy: { Condition: ONE_SHOT_SERVICES.has(change.service) ? 'none' : 'any' },
        ...(networks.length ? { Networks: networks } : {}),
      },
      Mode: { Replicated: { Replicas: 1 } },
      ...(networks.length ? { Networks: networks } : {}),
    };
    await portainerFetch(fetchImpl, baseUrl, apiKey,
      `/api/endpoints/${endpointId}/docker/services/create`,
      { method: 'POST', body: JSON.stringify(spec) }, { log, sleep });
    log(`docker-api create: ${name} image ${image}`);
    escalated.push(change.service);
  }
  return { escalated };
}

export async function verifyRollout({
  fetchImpl, baseUrl, apiKey, endpointId, stackName, changes,
  env = [], composeContent = null,
  log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  timeoutMs = 300000, intervalMs = 10000, now = Date.now,
}) {
  const deadline = now() + timeoutMs;
  // #346 follow-on: a one-shot service being re-deployed still has its
  // PREVIOUS failed task (same image tag) in the task list. Judging
  // that stale task throws before the new task is even created; an old
  // complete task would equally false-pass a spec-drift fix. Only
  // tasks created around/after this verify started count (60s clock
  // skew grace between runner and Portainer host).
  const taskFloor = new Date(now() - 60000).toISOString();
  let lastState = 'no poll yet';
  for (;;) {
    const servicesRes = await portainerFetch(fetchImpl, baseUrl, apiKey,
      `/api/endpoints/${endpointId}/docker/services`, {}, { log, sleep });
    const services = await servicesRes.json();
    const pending = [];
    for (const change of changes) {
      const svc = (services ?? []).find(
        (x) => x?.Spec?.Name === `${stackName}_${change.service}`);
      if (!svc) { pending.push(`${change.service}: service not found`); continue; }
      const specImage = svc.Spec?.TaskTemplate?.ContainerSpec?.Image;
      const wantImage = desiredImage(change,
        composeServiceBlock(composeContent, change.service), env, specImage);
      if (!imageHasTag(specImage, change.next)
        || (composeContent && wantImage
          && !imageMatchesWant(specImage, wantImage))) {
        pending.push(`${change.service}: spec image ${specImage ?? '?'} != :${change.next}`);
        continue;
      }
      const oneShot = ONE_SHOT_SERVICES.has(change.service);
      // One-shot tasks end desired-state=shutdown, so filtering
      // desired-state=running hides the completed proof task.
      const filters = oneShot
        ? { service: [svc.ID] }
        : { service: [svc.ID], 'desired-state': ['running'] };
      const tasksRes = await portainerFetch(fetchImpl, baseUrl, apiKey,
        `/api/endpoints/${endpointId}/docker/tasks?filters=${encodeURIComponent(JSON.stringify(filters))}`,
        {}, { log, sleep });
      const tasks = await tasksRes.json();
      if (oneShot) {
        const mine = (tasks ?? [])
          .filter((t) => imageHasTag(t?.Spec?.ContainerSpec?.Image, change.next)
            && String(t?.CreatedAt ?? '') >= taskFloor)
          .sort((a, b) => String(b?.CreatedAt ?? '').localeCompare(String(a?.CreatedAt ?? '')));
        const latest = mine[0];
        const state = latest?.Status?.State;
        const exitCode = latest?.Status?.ContainerStatus?.ExitCode;
        if (state === 'complete' && exitCode === 0) continue;
        if (['failed', 'rejected', 'shutdown'].includes(state) ||
            (state === 'complete' && exitCode !== 0)) {
          throw new Error(
            `${change.service} one-shot task ${state} with exit code ${exitCode ?? '?'} ` +
            `on :${change.next} — check its logs in Portainer; deploy NOT live.`);
        }
        pending.push(
          `${change.service}: one-shot :${change.next} not completed yet (${state ?? 'no task'})`);
        continue;
      }
      const runningNew = (tasks ?? []).some((t) =>
        t?.Status?.State === 'running' &&
        imageHasTag(t?.Spec?.ContainerSpec?.Image, change.next) &&
        !specDrifted(t?.Spec?.ContainerSpec, change,
          composeServiceBlock(composeContent, change.service), env));
      if (!runningNew) {
        const states = (tasks ?? []).map((t) =>
          `${t?.Status?.State ?? '?'}:${t?.Spec?.ContainerSpec?.Image ?? '?'}`).join(', ');
        pending.push(`${change.service}: no running :${change.next} task (${states || 'no tasks'})`);
      }
    }
    if (pending.length === 0) {
      log(`rollout verified: ${changes.map((c) => `${c.service}=${c.next}`).join(' ')} running`);
      return true;
    }
    lastState = pending.join('; ');
    if (now() >= deadline) {
      throw new Error(
        `Deploy accepted but rollout not live within ${Math.round(timeoutMs / 1000)}s — old code may still be serving. ${lastState}`);
    }
    log(`waiting for rollout: ${lastState}`);
    await sleep(intervalMs);
  }
}

// Deploy #345: the configured stack id cannot be trusted — it pointed
// at a stack with no GitConfig while the real ecomate-staging (id 51
// on the KVM4 endpoint) existed; same-named stacks can live on other
// endpoints. Resolve by EXACT name + endpoint from the stack list and
// fail closed when zero or more than one stack matches.
export function resolveStack(stacks, expectedName, endpointId) {
  const list = Array.isArray(stacks) ? stacks : [];
  const matches = list.filter((st) =>
    st?.Name === expectedName && Number(st?.EndpointId) === Number(endpointId));
  if (matches.length === 0) {
    const seen = list.map((st) => `${st?.Name}@endpoint${st?.EndpointId}#${st?.Id}`).join(', ');
    throw new Error(
      `no stack named "${expectedName}" on endpoint ${endpointId} ` +
      `(stacks seen: ${seen || 'none'}). Refusing to deploy.`);
  }
  if (matches.length > 1) {
    throw new Error(
      `ambiguous stack "${expectedName}" on endpoint ${endpointId}: ` +
      `ids ${matches.map((st) => st.Id).join(', ')} all match. Refusing to deploy.`);
  }
  return matches[0];
}

export async function deploy({
  baseUrl,
  apiKey,
  stackId,
  endpointId,
  expectedStackName = null,
  expectedGitRef = DEFAULT_GIT_REF,
  updates = new Map(),
  envUpdates = new Map(),
  composeContent = null,
  expectedSha = null,
  dryRun = false,
  fetchImpl = fetch,
  log = console.log,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  rolloutTimeoutMs = Number(process.env.PORTAINER_ROLLOUT_TIMEOUT_MS ?? 300000),
  specGraceMs = Number(process.env.PORTAINER_SPEC_GRACE_MS ?? 60000),
  rolloutIntervalMs = 10000,
}) {
  await preflight(baseUrl, log);
  if (expectedStackName) {
    const listRes = await portainerFetch(fetchImpl, baseUrl, apiKey,
      '/api/stacks', {}, { log, sleep });
    const resolved = resolveStack(await listRes.json(), expectedStackName, endpointId);
    if (String(resolved.Id) !== String(stackId)) {
      log(`stack resolution: configured id ${stackId} != "${expectedStackName}" ` +
        `on endpoint ${endpointId} id ${resolved.Id} — using resolved id`);
    } else {
      log(`stack resolution: "${expectedStackName}" on endpoint ${endpointId} = id ${resolved.Id}`);
    }
    stackId = resolved.Id;
  }
  const stackResponse = await portainerFetch(
    fetchImpl,
    baseUrl,
    apiKey,
    `/api/stacks/${stackId}`,
    {},
    { log, sleep },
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

  const { env, changes, seeded, envChanges } = mergeStackEnv(stack.Env, updates, envUpdates);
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
  for (const c of envChanges) {
    const show = c.name.startsWith('DRIZZLE_') ? c.next : '***';
    log(`env ${c.name}: ${c.previous === null ? '(unset)' : '(set)'} -> ${show}`);
  }

  // Stack git source is part of the deploy contract (Deploy #341):
  // the stack still pointed at the deleted feat/rust-backend branch,
  // so git/redeploy silently re-applied the CACHED old compose —
  // env vars accepted, spec unchanged, db-migrate never created,
  // downloads-sync stayed on python. Heal the reference to the
  // expected ref BEFORE redeploying, preserving env, auto-update
  // and stored git credentials (empty password = keep stored one;
  // RepositoryAuthentication=false would CLEAR them).
  const gitConfig = stack.GitConfig;
  // Deploy #345: #344's direct stack-file PUT converted the git stack
  // to a file stack (GitConfig gone on the SAME stack 51). With the
  // exact compose from the CI checkout in hand that is deployable:
  // direct PUT + Docker-API spec escalation + rollout proof. Without
  // compose content there is no authoritative source — refuse.
  if (!gitConfig && !composeContent) {
    throw new Error(
      `Stack ${stackId} ("${stack.Name}") has no GitConfig and no ` +
      '--compose-file was given — no authoritative compose source. ' +
      'Refusing to deploy.');
  }
  if (!gitConfig) {
    log(`stack ${stackId} ("${stack.Name}") has no GitConfig (file stack) — ` +
      'deploying exact checkout compose via direct stack-file PUT');
  } else {
    log(`stack git: ${gitConfig.URL ?? '?'} @ ${gitConfig.ReferenceName ?? '?'} ` +
      `(compose ${gitConfig.ConfigFilePath ?? 'docker-compose.yml'}, ` +
      `type ${stack.Type ?? '?'}, entrypoint ${stack.EntryPoint ?? '?'}, ` +
      `configHash ${gitConfig.ConfigHash ?? '(none)'}, ` +
      `gitAuth ${gitConfig.Authentication?.Username ? 'stored' : 'none'})`);
  }
  if (gitConfig && gitConfig.ReferenceName !== expectedGitRef && !dryRun) {
    log(`stack git ref ${gitConfig.ReferenceName ?? '(none)'} != ${expectedGitRef} — updating stack git config first`);
    const auth = gitConfig.Authentication;
    const payload = {
      RepositoryReferenceName: expectedGitRef,
      Env: env,
      AutoUpdate: stack.AutoUpdate ?? null,
      RepositoryAuthentication: Boolean(auth?.Username),
      RepositoryUsername: auth?.Username ?? '',
      RepositoryPassword: '',
    };
    try {
      await portainerFetch(fetchImpl, baseUrl, apiKey,
        `/api/stacks/${stackId}/git?endpointId=${endpointId}`,
        { method: 'POST', body: JSON.stringify(payload) }, { log, sleep });
    } catch (e) {
      if (!/HTTP (404|405)/.test(String(e.message))) throw e;
      await portainerFetch(fetchImpl, baseUrl, apiKey,
        `/api/stacks/${stackId}/git?endpointId=${endpointId}`,
        { method: 'PUT', body: JSON.stringify(payload) }, { log, sleep });
    }
    const checkRes = await portainerFetch(fetchImpl, baseUrl, apiKey,
      `/api/stacks/${stackId}`, {}, { log, sleep });
    const checked = await checkRes.json();
    if (checked.GitConfig?.ReferenceName !== expectedGitRef) {
      throw new Error(
        `Stack git ref still ${checked.GitConfig?.ReferenceName ?? '(none)'} after update, ` +
        `expected ${expectedGitRef}. Refusing to redeploy stale compose.`);
    }
    log(`stack git ref updated to ${expectedGitRef}`);
  }

  if (dryRun) {
    log('dry-run: no redeploy sent');
    return { changes, seeded, envChanges, dryRun: true };
  }

  for (let attempt = 1; gitConfig; attempt++) {
    try {
      await portainerFetch(
        fetchImpl,
        baseUrl,
        apiKey,
        `/api/stacks/${stackId}/git/redeploy?endpointId=${endpointId}`,
        { method: 'PUT', body: JSON.stringify(buildRedeployPayload(env, expectedGitRef, gitConfig)) },
        { log, sleep },
      );
      break;
    } catch (e) {
      if (!(String(e.message).includes('HTTP 409') || String(e.message).includes('Unable to clone git repository')) || attempt >= 20) throw e;
      log(`stack redeploy transient failure, retry ${attempt}/20 in 30s: ${e.message}`);
      await sleep(30000);
    }
  }
  // Deploy #342/#343 proof gap: git/redeploy returned 200, env vars updated,
  // but specs stayed on the old image and db-migrate was never created
  // — Portainer had not applied the new compose (anonymous clone /
  // cached stack file). Never trust "accepted": re-read the stack and
  // its stored file; if the pulled commit hash or the compose content
  // does not prove the new compose, apply the exact compose content
  // from the CI checkout directly (PUT /api/stacks/{id}), which does
  // not depend on Portainer's git clone at all.
  {
    let pulledHash = null;
    try {
      const afterRes = await portainerFetch(fetchImpl, baseUrl, apiKey,
        `/api/stacks/${stackId}`, {}, { log, sleep });
      const after = await afterRes.json().catch(() => ({}));
      pulledHash = after?.GitConfig?.ConfigHash ?? null;
    } catch (e) {
      log(`post-redeploy stack read failed (${e.message}); hash unproven`);
    }
    let fileContent = null;
    try {
      const fileRes = await portainerFetch(fetchImpl, baseUrl, apiKey,
        `/api/stacks/${stackId}/file`, {}, { log, sleep });
      fileContent = (await fileRes.json().catch(() => ({})))?.StackFileContent ?? null;
    } catch (e) {
      log(`stack file read failed (${e.message}); treating compose as unproven`);
    }
    // Unreadable stack file proves nothing: every requested service
    // counts as missing (composeDefinesService(null) is false), so the
    // direct apply below triggers instead of bypassing on unknown.
    const missing = changes.map((c) => c.service)
      .filter((svc) => !composeDefinesService(fileContent, svc));
    log(`post-redeploy stack: configHash ${pulledHash ?? '(none)'} ` +
      `(expected ${expectedSha ?? 'unknown'}), stack file ` +
      `${fileContent ? `${fileContent.length} bytes` : 'unreadable'}` +
      `${missing.length ? `, missing services: ${missing.join(',')}` : ''}`);
    const hashProven = configHashMatches(pulledHash, expectedSha);
    if (!hashProven || missing.length) {
      if (!composeContent) {
        throw new Error(
          `Git redeploy did not apply the new compose (configHash ` +
          `${pulledHash ?? '(none)'} vs expected ${expectedSha ?? '?'}` +
          `${missing.length ? `, stack file missing: ${missing.join(',')}` : ''}) ` +
          'and no --compose-file was given for the direct stack-file ' +
          'fallback. Refusing to call this deployed.');
      }
      log('git redeploy did not prove the new compose — applying compose ' +
        'content directly via stack file update (PUT /api/stacks/{id})');
      const putRes = await portainerFetch(fetchImpl, baseUrl, apiKey,
        `/api/stacks/${stackId}?endpointId=${endpointId}`,
        { method: 'PUT', body: JSON.stringify(buildStackFilePayload(env, composeContent)) },
        { log, sleep });
      const putStack = await putRes.json().catch(() => ({}));
      const putEnv = new Map((putStack?.Env ?? []).map((i) => [i.name ?? i.Name, i.value ?? i.Value]));
      log(`stack file update accepted: status ${putStack?.Status ?? '?'} ` +
        `updateDate ${putStack?.UpdateDate ?? '?'} env ` +
        `${changes.map((c) => `${c.varName}=${putEnv.get(c.varName) ?? '(absent)'}`).join(' ')}`);
      // #344: acceptance proved nothing. Re-read the stored file: if
      // Portainer did not even persist the sent compose, say so now
      // with evidence instead of timing out on stale specs.
      try {
        const verifyRes = await portainerFetch(fetchImpl, baseUrl, apiKey,
          `/api/stacks/${stackId}/file`, {}, { log, sleep });
        const stored = (await verifyRes.json().catch(() => ({})))?.StackFileContent ?? null;
        const storedMissing = changes.map((c) => c.service)
          .filter((svc) => !composeDefinesService(stored, svc));
        log(`post-PUT stored stack file: ${stored ? `${stored.length} bytes` : 'unreadable'}` +
          `${storedMissing.length ? `, missing services: ${storedMissing.join(',')}` : ', all requested services present'}`);
      } catch (e) {
        log(`post-PUT stack file re-read failed (${e.message})`);
      }
    }
  }
  if (changes.length === 0) {
    log('env-only redeploy accepted (compose proven/applied, no image change to verify)');
    return { changes, seeded, envChanges, dryRun: false };
  }
  log('redeploy accepted; verifying rollout (accepted is not live)…');
  await escalateSpecs({
    fetchImpl, baseUrl, apiKey, endpointId, stackName: stack.Name,
    changes, env, composeContent, log, sleep, graceMs: specGraceMs,
    intervalMs: rolloutIntervalMs,
  });
  await verifyRollout({
    fetchImpl, baseUrl, apiKey, endpointId,
    stackName: stack.Name, changes, env, composeContent, log, sleep,
    timeoutMs: rolloutTimeoutMs, intervalMs: rolloutIntervalMs,
  });
  return { changes, seeded, envChanges, dryRun: false };
}

async function main() {
  const { updates, envUpdates, dryRun, composeFile, expectedSha } = parseArgs(process.argv.slice(2));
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
  if (process.env.PORTAINER_TLS_INSECURE === '1') {
    // Fallback only: staging Portainer serves a self-signed cert (Chrome
    // showed Privacy errors for this host). Mirrors the old `curl -k`
    // webhook flow. Prefer a valid cert / correct DNS; do not set this
    // for a host you do not own.
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    console.log(
      'WARNING: PORTAINER_TLS_INSECURE=1 — TLS certificate verification disabled for the Portainer API call.',
    );
  }
  await deploy({
    baseUrl: process.env.PORTAINER_URL.replace(/\/$/, ''),
    apiKey: process.env.PORTAINER_API_KEY,
    stackId: process.env.PORTAINER_STACK_ID,
    endpointId: process.env.PORTAINER_ENDPOINT_ID,
    expectedStackName: process.env.PORTAINER_STACK_NAME || null,
    expectedGitRef: process.env.PORTAINER_GIT_REF || DEFAULT_GIT_REF,
    updates,
    envUpdates,
    composeContent: composeFile ? readFileSync(composeFile, 'utf8') : null,
    expectedSha,
    dryRun,
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`portainer-deploy: ${describeFetchError(error)}`);
    process.exit(1);
  });
}

