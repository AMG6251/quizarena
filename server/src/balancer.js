import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A small load balancer. It passes each new connection to the next healthy server
// in turn, and checks every server regularly so it can skip any that have crashed.
//
// Live connections to a crashed server still drop. Browsers then reconnect through
// the balancer, reach a healthy server, and rejoin their game from the event log.

export function createBalancer({ backends, checkEveryMs = 250, checkTimeoutMs = 200 }) {
  const servers = backends.map(({ host, port }) => ({ host, port, healthy: true }));
  let nextIndex = 0;
  const stats = { connections: 0, failedOver: 0, refused: 0 };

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
    const firstBytes = [];
    client.on('data', (chunk) => firstBytes.push(chunk));
    client.on('error', () => {});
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
  createBalancer({ backends }).tcp.listen(port, () => {
    console.log(`Load balancer on port ${port}, sharing traffic across ${backends.length} servers`);
  });
}
