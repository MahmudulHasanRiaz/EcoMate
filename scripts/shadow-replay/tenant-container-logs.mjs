// Runner-side diag: tenant-api/worker containers (incl. exited) + logs via Portainer.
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
for (const svc of ['tenant-api', 'tenant-worker']) {
  try {
    const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.swarm.service.name=${stack}_${svc}`] }));
    const list = await (await get(`/api/endpoints/${endpoint}/docker/containers/json?all=1&filters=${filters}`)).json();
    console.log(`EVIDENCE ${svc} containers=${(list || []).length}`);
    for (const c of (list || []).slice(0, 4)) {
      console.log(`EVIDENCE ${svc} container ${String(c.Id).slice(0, 12)} state=${c.State} status=${c.Status} image=${c.Image}`);
      try {
        const insp = await (await get(`/api/endpoints/${endpoint}/docker/containers/${c.Id}/json`)).json();
        const st = insp.State || {};
        console.log(`EVIDENCE ${svc} inspect exit=${st.ExitCode} error=${st.Error || ''} health=${st.Health?.Status || 'none'} started=${st.StartedAt} finished=${st.FinishedAt} restartCount=${insp.RestartCount}`);
        const failing = (st.Health?.Log || []).slice(-2);
        for (const h of failing) console.log(`EVIDENCE ${svc} healthcheck exit=${h.ExitCode} out=${String(h.Output || '').slice(0, 400)}`);
      } catch (e) { console.log(`EVIDENCE ${svc} inspect FAIL ${e.message}`); }
      const res = await get(`/api/endpoints/${endpoint}/docker/containers/${c.Id}/logs?stdout=1&stderr=1&tail=400&timestamps=1`);
      const text = demux(Buffer.from(await res.arrayBuffer()));
      const lines = text.split('\n').filter(Boolean).slice(-120);
      for (const l of lines) console.log(`EVIDENCE ${svc}-log ` + l.slice(0, 700));
    }
  } catch (e) {
    console.log(`EVIDENCE ${svc}-logs FAIL ${e.message}`);
  }
}
// diag 1797739439

// diag d8a6e5f tenant-api stack
