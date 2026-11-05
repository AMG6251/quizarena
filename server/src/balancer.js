import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RateLimiter, securityEvent } from './security.js';

// A small load balancer. It passes each new connection to the next healthy server
// in turn, and checks every server regularly so it can skip any that have crashed.
//
// Live connections to a crashed server still drop. Browsers then reconnect through
// the balancer, reach a healthy server, and rejoin their game from the event log.

const MAX_BUFFERED_BYTES = 64 * 1024; // Data held while choosing a server.

// Per-address limits are off unless given (0), because the load tools open
// thousands of connections from one address. Running this file turns them on.
export function createBalancer({
  backends,
  checkEveryMs = 250,
  checkTimeoutMs = 200,
  maxConnectionsPerIp = 0,
  newConnectionsPerMinute = 0,
}) {
  const servers = backends.map(({ host, port }) => ({ host, port, healthy: true }));
  let nextIndex = 0;
  const stats = { connections: 0, failedOver: 0, refused: 0, limited: 0 };
  const openByIp = new Map();
  const recent = newConnectionsPerMinute ? new RateLimiter({ limit: newConnectionsPerMinute, windowMs: 60000 }) : null;
  const sweep = setInterval(() => recent?.sweep(), 60000);
  sweep.unref();

  function overLimit(ip) {
    if (maxConnectionsPerIp && (openByIp.get(ip) ?? 0) >= maxConnectionsPerIp) return 'too_many_connections';
    if (recent && !recent.take(ip)) return 'connecting_too_fast';
    return null;
  }

  function nextServers() {
    const order = [];
    for (let offset = 0; offset < servers.length; offset += 1) {
      order.push(servers[(nextIndex + offset) % servers.length]);
    }
    nextIndex = (nextIndex + 1) % servers.length;
    return [...order.filter((server) => server.healthy), ...order.filter((server) => !server.healthy)];
  }

  // If a server refuses the connection, try the next one before giving up.
  function connect(client, candidates, firstBytes) {
    const server = candidates.shift();
    if (!server) {
      stats.refused += 1;
      client.destroy();
      return;
    }
    const upstream = net.connect(server.port, server.host);
    let established = false;
    upstream.once('connect', () => {
      established = true;
      server.healthy = true;
      for (const chunk of firstBytes.splice(0)) upstream.write(chunk);
      client.removeAllListeners('data');
      client.pipe(upstream);
      upstream.pipe(client);
      client.resume();
    });
    upstream.on('error', () => {
      if (established) {
        client.destroy();
        return;
      }
      server.healthy = false;
      stats.failedOver += 1;
      connect(client, candidates, firstBytes);
    });
    upstream.on('close', () => {
      if (established) client.destroy();
    });
    client.on('close', () => upstream.destroy());
  }

  const tcp = net.createServer((client) => {
    stats.connections += 1;
    client.on('error', () => {});
    const ip = client.remoteAddress;
    const problem = overLimit(ip);
    if (problem) {
      stats.limited += 1;
      // Only the first refusal in a burst is reported, so a flood can't flood the log.
      if (stats.limited % 100 === 1) securityEvent(problem, { serverId: 'balancer', ip, refusedSoFar: stats.limited });
      client.destroy();
      return;
    }
    openByIp.set(ip, (openByIp.get(ip) ?? 0) + 1);
    client.on('close', () => {
      const left = (openByIp.get(ip) ?? 1) - 1;
      if (left > 0) openByIp.set(ip, left);
      else openByIp.delete(ip);
    });
    const firstBytes = [];
    let buffered = 0;
    client.on('data', (chunk) => {
      buffered += chunk.length;
      if (buffered > MAX_BUFFERED_BYTES) return client.destroy();
      firstBytes.push(chunk);
    });
    connect(client, nextServers(), firstBytes);
  });

  function check(server) {
    const socket = net.connect(server.port, server.host);
    const finish = (healthy) => {
      server.healthy = healthy;
      socket.destroy();
    };
    socket.setTimeout(checkTimeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  }

  const checker = setInterval(() => servers.forEach(check), checkEveryMs);
  checker.unref();

  return {
    tcp,
    servers,
    stats,
    close() {
      clearInterval(checker);
      clearInterval(sweep);
      return new Promise((resolve) => tcp.close(resolve));
    },
  };
}

function parseBackends(text) {
  return text.split(',').map((entry) => {
    const [host, port] = entry.trim().split(':');
    return { host, port: Number(port) };
  });
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  const backends = parseBackends(process.env.BACKENDS ?? 'localhost:3001,localhost:3002');
  const maxConnectionsPerIp = Number(process.env.MAX_CONNECTIONS_PER_IP ?? 50);
  const newConnectionsPerMinute = Number(process.env.NEW_CONNECTIONS_PER_MINUTE ?? 120);
  createBalancer({ backends, maxConnectionsPerIp, newConnectionsPerMinute }).tcp.listen(port, () => {
    console.log(`Load balancer on port ${port}, sharing traffic across ${backends.length} servers`);
  });
}
