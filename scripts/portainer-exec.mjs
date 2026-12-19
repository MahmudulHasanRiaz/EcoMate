#!/usr/bin/env node
// Run a command inside a running Swarm service container via the
// Portainer Docker proxy — no manual Portainer console, no browser.
// Usage:
//   PORTAINER_URL=... PORTAINER_API_KEY=... PORTAINER_ENDPOINT_ID=6 \
//   node scripts/portainer-exec.mjs --stack ecomate-staging \
//     --service tenant-api --cmd-file /tmp/run.sh [--timeout-ms 600000]
// Exit code = remote command exit code.
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';

export function pickContainer(containers, stackName, service) {
  const want = `${stackName}_${service}`;
  const hit = (containers ?? []).find((c) => {
    const labels = c.Labels ?? {};
    return labels['com.docker.swarm.service.name'] === want && c.State === 'running';
  });
  if (!hit) throw new Error(`No running container for ${want}`);
  return hit.Id;
}

// Docker multiplexed stream: 8-byte header (stream type + uint32 BE len).
export function demux(buffer) {
  let out = '';
  let off = 0;
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off + 4);
    if (off + 8 + len > buf.length) break;
    out += buf.subarray(off + 8, off + 8 + len).toString('utf8');
    off += 8 + len;
  }
  return off === 0 ? buf.toString('utf8') : out;
}

export function parseExecArgs(argv) {
  const o = { stack: 'ecomate-staging', service: 'tenant-api', timeoutMs: 600000 };
  for (let i = 0; i < argv.length; i += 1) {
    const next = () => { i += 1; if (i >= argv.length) throw new Error(`Missing value for ${argv[i - 1]}`); return argv[i]; };
    const a = argv[i];
    if (a === '--stack') o.stack = next();
    else if (a === '--service') o.service = next();
    else if (a === '--cmd') o.cmd = next();
    else if (a === '--cmd-file') o.cmd = readFileSync(next(), 'utf8');
    else if (a === '--timeout-ms') o.timeoutMs = Number(next());
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!o.cmd) throw new Error('Pass --cmd or --cmd-file');
  return o;
}

async function api(fetchImpl, base, key, path, init = {}, retries = 3) {
  let last;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const res = await fetchImpl(`${base}${path}`, {
        ...init,
        headers: { 'X-API-Key': key, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
      });
      if (!res.ok) throw new Error(`Portainer ${init.method ?? 'GET'} ${path} HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}`);
      return res;
    } catch (e) {
      last = e;
      if (/HTTP \d/.test(e.message) || attempt === retries) throw e;
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  throw last;
}

export async function execInService({ baseUrl, apiKey, endpointId, stack, service, cmd, fetchImpl = fetch, log = console.log }) {
  const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.swarm.service.name=${stack}_${service}`] }));
  const list = await (await api(fetchImpl, baseUrl, apiKey,
    `/api/endpoints/${endpointId}/docker/containers/json?filters=${filters}`)).json();
  const containerId = pickContainer(list, stack, service);
  log(`exec target ${stack}_${service} container ${containerId.slice(0, 12)}`);
  const created = await (await api(fetchImpl, baseUrl, apiKey,
    `/api/endpoints/${endpointId}/docker/containers/${containerId}/exec`,
    { method: 'POST', body: JSON.stringify({ AttachStdout: true, AttachStderr: true, Tty: false, WorkingDir: '/app', Cmd: ['sh', '-c', cmd] }) })).json();
  // Start is not retried: a retry could run the command twice.
  const started = await api(fetchImpl, baseUrl, apiKey,
    `/api/endpoints/${endpointId}/docker/exec/${created.Id}/start`,
    { method: 'POST', body: JSON.stringify({ Detach: false, Tty: false }) }, 1);
  const output = demux(Buffer.from(await started.arrayBuffer()));
  process.stdout.write(output);
  const info = await (await api(fetchImpl, baseUrl, apiKey,
    `/api/endpoints/${endpointId}/docker/exec/${created.Id}/json`)).json();
  return { output, exitCode: info.ExitCode ?? 1 };
}

async function main() {
  const o = parseExecArgs(process.argv.slice(2));
  const required = ['PORTAINER_URL', 'PORTAINER_API_KEY', 'PORTAINER_ENDPOINT_ID'];
  const missing = required.filter((n) => !process.env[n]);
  if (missing.length) throw new Error(`Missing required env: ${missing.join(', ')}`);
  if (process.env.PORTAINER_TLS_INSECURE === '1') process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const { exitCode } = await execInService({
    baseUrl: process.env.PORTAINER_URL.replace(/\/$/, ''),
    apiKey: process.env.PORTAINER_API_KEY,
    endpointId: process.env.PORTAINER_ENDPOINT_ID,
    stack: o.stack, service: o.service, cmd: o.cmd,
  });
  process.exit(exitCode);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(`portainer-exec: ${e.message}`); process.exit(1); });
}
