// Protections added in the Stage 3 security audit. See docs/security-audit.md.
import net from 'node:net';

// Counts actions per key and refuses them once a limit is reached. Each key may
// do `limit` actions per `windowMs`, refilling steadily rather than all at once.
export class RateLimiter {
  constructor({ limit, windowMs }) {
    this.limit = limit;
    this.refillPerMs = limit / windowMs;
    this.buckets = new Map(); // key -> { tokens, at }
  }

  take(key, now = Date.now()) {
    const bucket = this.buckets.get(key) ?? { tokens: this.limit, at: now };
    bucket.tokens = Math.min(this.limit, bucket.tokens + (now - bucket.at) * this.refillPerMs);
    bucket.at = now;
    this.buckets.set(key, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  forget(key) {
    this.buckets.delete(key);
  }

  // Drops keys that have refilled completely, so the map can't grow forever.
  sweep(now = Date.now()) {
    for (const [key, bucket] of this.buckets) {
      if (bucket.tokens + (now - bucket.at) * this.refillPerMs >= this.limit) this.buckets.delete(key);
    }
  }
}

// One line of JSON per security event, written to the server's output. Stage 4's
// detection rules read these lines.
export function securityEvent(type, details = {}) {
  console.log(JSON.stringify({ log: 'security', time: new Date().toISOString(), type, ...details }));
}

// A browser always sends Origin. Only pages served by this site may connect, so
// another website can't use its visitors' browsers to play or create games.
// Clients that aren't browsers (tests, the load tools) send no Origin.
export function originAllowed(origin, host, extraOrigins = []) {
  if (!origin) return true;
  if (extraOrigins.includes(origin)) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

// PROXY protocol (version 1). The load balancer only passes bytes along, so behind
// it every connection seems to come from the balancer's own address. The balancer
// therefore starts each connection with one line naming the real client:
//   PROXY TCP4 203.0.113.7 172.18.0.5 51234 3000\r\n
// A server only reads that line when told it sits behind the balancer, because
// anyone else could send a fake one.
const MAX_PROXY_LINE = 108; // The longest line the protocol allows.

export function proxyLine(client) {
  const family = client.remoteFamily === 'IPv6' ? 'TCP6' : 'TCP4';
  return `PROXY ${family} ${client.remoteAddress} ${client.localAddress} ${client.remotePort} ${client.localPort}\r\n`;
}

export function parseProxyLine(line) {
  const parts = line.split(' ');
  if (parts[0] !== 'PROXY' || !['TCP4', 'TCP6'].includes(parts[1]) || parts.length !== 6) return null;
  return parts[2];
}

// Returns a TCP server that reads the PROXY line from each connection, records
// the real address on the socket as `clientAddress`, and hands the rest of the
// connection to the HTTP server. Connections without a valid line are closed.
export function acceptProxyProtocol(httpServer, { timeoutMs = 5000 } = {}) {
  return net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.setTimeout(timeoutMs, () => socket.destroy());
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n');
      if (end === -1) {
        if (buffer.length > MAX_PROXY_LINE) socket.destroy();
        return;
      }
      socket.off('data', onData);
      socket.setTimeout(0);
      const address = parseProxyLine(buffer.subarray(0, end).toString('latin1'));
      if (!address) return socket.destroy();
      socket.clientAddress = address;
      socket.pause();
      const rest = buffer.subarray(end + 2);
      if (rest.length) socket.unshift(rest);
      httpServer.emit('connection', socket);
      socket.resume();
    };
    socket.on('data', onData);
  });
}

// The real client address: from the PROXY line when there was one.
export function clientAddress(rawSocket) {
  return rawSocket?.clientAddress ?? rawSocket?.remoteAddress ?? 'unknown';
}

// Security headers for every HTTP response.
export function securityHeaders(_req, res, next) {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' https://fonts.googleapis.com",
      'font-src https://fonts.gstatic.com',
      "img-src 'self' data:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
}
