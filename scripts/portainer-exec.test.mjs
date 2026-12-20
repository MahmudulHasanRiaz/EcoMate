// Run: node --test scripts/portainer-exec.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { demux, parseExecArgs, pickContainer } from './portainer-exec.mjs';

test('pickContainer finds running swarm service container', () => {
  const list = [
    { Id: 'aaa', State: 'exited', Labels: { 'com.docker.swarm.service.name': 'ecomate-staging_tenant-api' } },
    { Id: 'bbb', State: 'running', Labels: { 'com.docker.swarm.service.name': 'ecomate-staging_tenant-api' } },
  ];
  assert.equal(pickContainer(list, 'ecomate-staging', 'tenant-api'), 'bbb');
  assert.throws(() => pickContainer([], 'ecomate-staging', 'tenant-api'), /No running container/);
});

test('demux strips docker multiplex headers, passes plain text through', () => {
  const frame = (s) => { const b = Buffer.from(s); const h = Buffer.alloc(8); h[0] = 1; h.writeUInt32BE(b.length, 4); return Buffer.concat([h, b]); };
  assert.equal(demux(Buffer.concat([frame('hello\n'), frame('world\n')])), 'hello\nworld\n');
  assert.equal(demux(Buffer.from('plain')), 'plain');
});

test('parseExecArgs defaults + cmd required', () => {
  const o = parseExecArgs(['--cmd', 'echo hi']);
  assert.equal(o.stack, 'ecomate-staging');
  assert.equal(o.service, 'tenant-api');
  assert.throws(() => parseExecArgs([]), /--cmd/);
});

import { FrameDemux, execInService } from './portainer-exec.mjs';

test('FrameDemux emits complete frames across chunk splits', () => {
  const frame = (s) => { const b = Buffer.from(s); const h = Buffer.alloc(8); h[0] = 1; h.writeUInt32BE(b.length, 4); return Buffer.concat([h, b]); };
  const d = new FrameDemux();
  const all = Buffer.concat([frame('hello\n'), frame('world\n')]);
  let out = '';
  for (const byte of all) out += d.push(Buffer.from([byte]));
  out += d.end();
  assert.equal(out, 'hello\nworld\n');
});

test('execInService streams output and enforces timeout', async () => {
  const frame = (s) => { const b = Buffer.from(s); const h = Buffer.alloc(8); h[0] = 1; h.writeUInt32BE(b.length, 4); return Buffer.concat([h, b]); };
  const json = (obj) => ({ ok: true, json: async () => obj });
  let written = '';
  const okFetch = async (url) => {
    if (url.includes('/containers/json')) return json([{ Id: 'abc123', State: 'running', Labels: { 'com.docker.swarm.service.name': 'ecomate-staging_tenant-api' } }]);
    if (url.endsWith('/exec')) return json({ Id: 'exec1' });
    if (url.endsWith('/start')) return { ok: true, body: new ReadableStream({ start(c) { c.enqueue(frame('EVIDENCE hi\n')); c.close(); } }) };
    if (url.endsWith('/json')) return json({ ExitCode: 0 });
    throw new Error('unexpected ' + url);
  };
  const r = await execInService({ baseUrl: 'https://x', apiKey: 'k', endpointId: 6, stack: 'ecomate-staging', service: 'tenant-api', cmd: 'echo hi', timeoutMs: 5000, fetchImpl: okFetch, log: () => {}, write: (s) => { written += s; } });
  assert.equal(r.exitCode, 0);
  assert.equal(written, 'EVIDENCE hi\n');

  const hangFetch = async (url, init) => {
    if (url.includes('/containers/json')) return json([{ Id: 'abc123', State: 'running', Labels: { 'com.docker.swarm.service.name': 'ecomate-staging_tenant-api' } }]);
    if (url.endsWith('/exec')) return json({ Id: 'exec1' });
    if (url.endsWith('/start')) return { ok: true, body: new ReadableStream({ start(c) { init.signal.addEventListener('abort', () => c.error(new Error('aborted'))); } }) };
    throw new Error('unexpected ' + url);
  };
  await assert.rejects(
    execInService({ baseUrl: 'https://x', apiKey: 'k', endpointId: 6, stack: 'ecomate-staging', service: 'tenant-api', cmd: 'sleep 999', timeoutMs: 100, fetchImpl: hangFetch, log: () => {}, write: () => {} }),
    (e) => e.code === 'EXEC_TIMEOUT' && /timed out after 100ms/.test(e.message),
  );
});

test('execInService retries once when stream dies before output (opt-in)', async () => {
  const frame = (s) => { const b = Buffer.from(s); const h = Buffer.alloc(8); h[0] = 1; h.writeUInt32BE(b.length, 4); return Buffer.concat([h, b]); };
  const json = (obj) => ({ ok: true, json: async () => obj });
  let starts = 0;
  const flaky = async (url) => {
    if (url.includes('/containers/json')) return json([{ Id: 'abc123', State: 'running', Labels: { 'com.docker.swarm.service.name': 'ecomate-staging_tenant-api' } }]);
    if (url.endsWith('/exec')) return json({ Id: 'exec1' });
    if (url.endsWith('/start')) { starts += 1; if (starts === 1) throw new Error('fetch failed'); return { ok: true, body: new ReadableStream({ start(c) { c.enqueue(frame('ok\n')); c.close(); } }) }; }
    if (url.endsWith('/json')) return json({ ExitCode: 0 });
    throw new Error('unexpected ' + url);
  };
  const r = await execInService({ baseUrl: 'https://x', apiKey: 'k', endpointId: 6, stack: 'ecomate-staging', service: 'tenant-api', cmd: 'echo ok', timeoutMs: 5000, retries: 1, fetchImpl: flaky, log: () => {}, write: () => {} });
  assert.equal(r.exitCode, 0);
  assert.equal(starts, 2);
});
