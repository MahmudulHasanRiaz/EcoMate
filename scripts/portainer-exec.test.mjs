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
