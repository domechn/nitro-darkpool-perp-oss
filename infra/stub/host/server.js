// Stub host: relays /api/attestation to the enclave over the CONTRACT framing.
const http = require('http');
const net = require('net');
const [eh, ep] = (process.env.ENCLAVE_ADDR || '127.0.0.1:5005').split(':');
let seq = 0;

function call(method, params = {}) {
  return new Promise((resolve, reject) => {
    const s = net.connect(Number(ep), eh);
    const id = ++seq;
    const body = Buffer.from(JSON.stringify({ id, method, params }));
    const hdr = Buffer.alloc(4);
    hdr.writeUInt32BE(body.length);
    let buf = Buffer.alloc(0);
    s.setTimeout(10000, () => { s.destroy(); reject(new Error('timeout')); });
    s.on('error', reject);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        s.end();
        const r = JSON.parse(buf.subarray(4, 4 + buf.readUInt32BE(0)).toString());
        r.error ? reject(new Error(r.error)) : resolve(r.result);
      }
    });
    s.write(Buffer.concat([hdr, body]));
  });
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  try {
    if (u.pathname === '/health') return send(200, { ok: true, enclave: await call('health') });
    if (u.pathname === '/api/attestation') {
      const nonce = u.searchParams.get('nonce') || '';
      if (!/^[0-9a-f]{2,128}$/i.test(nonce) || nonce.length % 2) return send(400, { error: 'nonce must be hex' });
      return send(200, await call('attestation', { nonce }));
    }
    if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<h1>stub host</h1>'); }
    send(404, { error: 'not found' });
  } catch (e) { send(502, { error: String(e.message) }); }
}).listen(Number(process.env.PORT || 8080));
