// Length-prefixed JSON client for the enclave (TCP; on EC2 a socat bridges ENCLAVE_ADDR to vsock CID 16 port 5005).
import net from "node:net";

export function enclaveCall(addr, method, params = {}, timeoutMs = 15000) {
  const [host, port] = addr.split(":");
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port: Number(port) });
    let buf = Buffer.alloc(0);
    const t = setTimeout(() => { s.destroy(); reject(new Error(`enclave timeout (${method})`)); }, timeoutMs);
    s.on("connect", () => {
      const body = Buffer.from(JSON.stringify({ id: 1, method, params }));
      const hdr = Buffer.alloc(4);
      hdr.writeUInt32BE(body.length);
      s.write(Buffer.concat([hdr, body]));
    });
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        clearTimeout(t);
        const msg = JSON.parse(buf.subarray(4, 4 + buf.readUInt32BE(0)).toString("utf8"));
        s.end();
        msg.error !== undefined ? reject(new Error(msg.error)) : resolve(msg.result);
      }
    });
    s.on("error", (e) => { clearTimeout(t); reject(e); });
  });
}
