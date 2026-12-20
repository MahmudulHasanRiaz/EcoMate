// Runner-side: print recent auth container error/boot lines via Portainer.
if (process.env.PORTAINER_TLS_INSECURE === '1') process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const base = (process.env.PORTAINER_URL || '').replace(/\/$/, '');
const key = process.env.PORTAINER_API_KEY || '';
const endpoint = process.env.PORTAINER_ENDPOINT_ID || '';
const stack = process.env.PORTAINER_STACK_NAME || 'ecomate-staging';
async function get(p) {
  const r = await fetch(`${base}${p}`, { headers: { 'X-API-Key': key }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`Portainer GET ${p.split('?')[0]} HTTP ${r.status}`);
  return r;
}
function demux(buf) {
  if (buf.length < 8 || buf[0] > 2) return buf.toString('utf8');
  let out = '', off = 0;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off + 4);
    if (buf[off] > 2 || off + 8 + len > buf.length) break;
    out += buf.subarray(off + 8, off + 8 + len).toString('utf8');
    off += 8 + len;
  }
  return off === 0 ? buf.toString('utf8') : out;
}
try {
  const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.swarm.service.name=${stack}_auth`] }));
  const list = await (await get(`/api/endpoints/${endpoint}/docker/containers/json?filters=${filters}`)).json();
  const hit = (list || []).find((c) => c.State === 'running');
  if (!hit) { console.log('EVIDENCE auth-logs no running auth container'); process.exit(0); }
  const res = await get(`/api/endpoints/${endpoint}/docker/containers/${hit.Id}/logs?stdout=1&stderr=1&tail=500&timestamps=0`);
  const text = demux(Buffer.from(await res.arrayBuffer()));
  const lines = text.split('\n').filter((l) => /handler_error|auth\.database\.adapter|drizzle_pool_error|level":"error/.test(l));
  for (const l of lines.slice(-15)) console.log('EVIDENCE auth-log ' + l.slice(0, 600));
  console.log(`EVIDENCE auth-logs done matched=${lines.length}`);
} catch (e) {
  console.log('EVIDENCE auth-logs FAIL ' + e.message);
}
