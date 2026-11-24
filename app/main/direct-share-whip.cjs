const { createServer } = require('node:http');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');

const SDP_LIMIT = 65536;

// An isolated, one-use receiver for the local direct-share probe. Room
// authorization and remote binding belong to the peer negotiation layer.
async function createDirectWhipEndpoint({ answer, release }) {
  const path = '/' + randomBytes(24).toString('hex');
  const resource = path + '/session';
  const lifetime = new AbortController();
  let claimed = false;
  let closing;

  function endSession() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    release();
  }

  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    const send = (code, headers, body) => res.writeHead(code, headers).end(body);
    if (req.url === resource && req.method === 'DELETE' && claimed) {
      endSession();
      return send(204);
    }
    if (req.url !== path || req.method !== 'POST') return send(404);
    if (lifetime.signal.aborted) return send(410);
    if (claimed) return send(409);
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/sdp') return send(415);
    if (Number(req.headers['content-length']) > SDP_LIMIT) return send(413, { Connection: 'close' });
    claimed = true;
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > SDP_LIMIT) {
          claimed = false;
          return send(413, { Connection: 'close' });
        }
        chunks.push(chunk);
      }
      const offer = Buffer.concat(chunks).toString('utf8');
      if (!offer.startsWith('v=0\r\n')) { claimed = false; return send(400); }
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(8000)]);
      const sdp = await Promise.race([
        Promise.resolve(answer(offer, signal)),
        once(signal, 'abort').then(() => { throw signal.reason; }),
      ]);
      if (res.destroyed) { endSession(); return; }
      return send(201, { 'Content-Type': 'application/sdp', Location: resource }, sdp);
    } catch {
      endSession();
      if (!res.destroyed) return send(503);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}${path}`,
    close() {
      if (closing) return closing;
      endSession();
      closing = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      return closing;
    },
  };
}

module.exports = { createDirectWhipEndpoint };
