import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { io } from 'socket.io-client';
import { createBalancer } from '../src/balancer.js';
import { MemoryEventLog } from '../src/eventLog.js';
import { cleanName } from '../src/game.js';
import { createServer } from 'node:http';
import { RateLimiter, acceptProxyProtocol, originAllowed, parseProxyLine } from '../src/security.js';
import { createApp } from '../src/server.js';

// Checks for the problems found in the Stage 3 audit (docs/security-audit.md).

let app;
let log;
let url;
const sockets = [];

before(async () => {
  app = createApp({ log: (log = new MemoryEventLog()), questionMs: 60000, security: { maxConnectionsPerIp: 8 } });
  await new Promise((resolve) => app.httpServer.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${app.httpServer.address().port}`;
});

after(async () => {
  sockets.forEach((socket) => socket.disconnect());
  await app.close();
});

function open(options = {}) {
  const socket = io(url, { transports: ['websocket'], forceNew: true, reconnection: false, ...options });
  sockets.push(socket);
  return socket;
}

function opened(socket) {
  return new Promise((resolve) => {
    socket.once('connect', () => resolve(true));
    socket.once('connect_error', () => resolve(false));
  });
}

const call = (socket, event, payload) => socket.timeout(2000).emitWithAck(event, payload).catch(() => ({ ok: false, error: 'no reply' }));

function closeAll() {
  sockets.splice(0).forEach((socket) => socket.disconnect());
}

test('rejected answers are never written to the event log', async () => {
  const host = open();
  const player = open();
  await Promise.all([opened(host), opened(player)]);
  const { code } = await call(host, 'host:create', { quizId: 'web-security' });
  await call(player, 'player:join', { code, name: 'Asha' });
  await call(host, 'host:start');
  const answersInLog = async () => (await log.load(code)).filter((entry) => entry.event.type === 'answered').length;
  for (const choice of ['x'.repeat(1000), 99, -1, 1.5, null]) {
    assert.equal((await call(player, 'player:answer', { choice })).ok, false);
  }
  assert.equal(await answersInLog(), 0);
  assert.equal((await call(player, 'player:answer', { choice: 0 })).ok, true);
  assert.equal((await call(player, 'player:answer', { choice: 1 })).ok, false); // A second answer is refused too.
  assert.equal(await answersInLog(), 1);
  closeAll();
});

test('one connection can join only a few times a minute', async () => {
  const host = open();
  const bot = open();
  await Promise.all([opened(host), opened(bot)]);
  const { code } = await call(host, 'host:create', { quizId: 'web-security' });
  const replies = [];
  for (let i = 0; i < 8; i += 1) replies.push(await call(bot, 'player:join', { code, name: `bot${i}` }));
  assert.equal(replies.filter((reply) => reply.ok).length, 5);
  assert.match(replies.at(-1).error, /Too many requests/);
  closeAll();
});

test('a connection that keeps guessing game codes is closed', async () => {
  const guesser = open();
  await opened(guesser);
  // session:resume isn't limited to 5 a minute like joining, so it reaches the guessing limit.
  for (let i = 0; i < 10; i += 1) await call(guesser, 'session:resume', { code: `ZZZZZ${i}`, token: 'x' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(guesser.connected, false);
  closeAll();
});

test('other websites cannot open a game connection', async () => {
  assert.equal(await opened(open({ extraHeaders: { Origin: 'https://evil.example' } })), false);
  const host = new URL(url).host;
  assert.equal(await opened(open({ extraHeaders: { Origin: `http://${host}` } })), true);
  assert.equal(originAllowed('http://localhost:5173', 'localhost:3000', ['http://localhost:5173']), true);
  assert.equal(originAllowed('not a url', 'localhost:3000'), false);
  closeAll();
});

test('one address can only hold a limited number of connections', async () => {
  const many = Array.from({ length: 12 }, () => open());
  await Promise.all(many.map(opened));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(many.filter((socket) => socket.connected).length, 8);
  closeAll();
});

test('messages larger than the limit close the connection', async () => {
  const socket = open();
  await opened(socket);
  await call(socket, 'player:join', { code: 'ABCDEF', name: 'x'.repeat(100000) });
  assert.equal(socket.connected, false);
  closeAll();
});

test('invisible characters are removed from names', () => {
  assert.equal(cleanName('Asha​'), 'Asha');
  assert.equal(cleanName('‮ahsA'), 'ahsA');
  assert.equal(cleanName('​​'), '');
  assert.equal(cleanName('Ａｓｈａ'), 'Asha'); // Full-width letters become normal ones.
});

test('pages are sent with security headers and no framework banner', async () => {
  const response = await fetch(`${url}/api/quizzes`);
  assert.equal(response.headers.get('x-powered-by'), null);
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
});

test('the rate limiter refills over time', () => {
  const limiter = new RateLimiter({ limit: 2, windowMs: 1000 });
  assert.equal(limiter.take('a', 0), true);
  assert.equal(limiter.take('a', 0), true);
  assert.equal(limiter.take('a', 0), false);
  assert.equal(limiter.take('a', 500), true);
  assert.equal(limiter.take('b', 0), true);
});

test('behind the balancer, the server sees the real client address', async () => {
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(line);
  const inner = createApp({ log: new MemoryEventLog(), security: { maxConnectionsPerIp: 0 } });
  const server = acceptProxyProtocol(inner.httpServer);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const balancer = createBalancer({ backends: [{ host: '127.0.0.1', port: server.address().port }], proxyProtocol: true });
  await new Promise((resolve) => balancer.tcp.listen(0, '127.0.0.1', resolve));
  try {
    // A web page fetched through the balancer still works.
    const response = await fetch(`http://127.0.0.1:${balancer.tcp.address().port}/api/quizzes`);
    assert.equal(response.status, 200);
    // A blocked connection is logged with the client's address, not the balancer's.
    const evil = io(`http://127.0.0.1:${balancer.tcp.address().port}`, {
      transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders: { Origin: 'https://evil.example' },
    });
    assert.equal(await opened(evil), false);
    const event = lines.map((line) => JSON.parse(line)).find((entry) => entry.type === 'origin_blocked');
    assert.equal(event.ip, '127.0.0.1');
  } finally {
    console.log = original;
    await balancer.close();
    await inner.close();
    server.close();
  }
  // A connection that doesn't start with a PROXY line is closed.
  const direct = acceptProxyProtocol(createServer());
  await new Promise((resolve) => direct.listen(0, '127.0.0.1', resolve));
  const status = await fetch(`http://127.0.0.1:${direct.address().port}/`).then((r) => r.status).catch(() => 'closed');
  assert.equal(status, 'closed');
  direct.close();
});

test('PROXY lines are read strictly', () => {
  assert.equal(parseProxyLine('PROXY TCP4 203.0.113.7 10.0.0.1 51234 3000'), '203.0.113.7');
  assert.equal(parseProxyLine('PROXY UNKNOWN'), null);
  assert.equal(parseProxyLine('GET / HTTP/1.1'), null);
});

test('the balancer limits open connections per address', async () => {
  const backend = net.createServer((socket) => socket.on('error', () => {}));
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const balancer = createBalancer({
    backends: [{ host: '127.0.0.1', port: backend.address().port }],
    maxConnectionsPerIp: 3,
  });
  await new Promise((resolve) => balancer.tcp.listen(0, '127.0.0.1', resolve));
  const port = balancer.tcp.address().port;
  const clients = Array.from({ length: 5 }, () => net.connect(port, '127.0.0.1').on('error', () => {}));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(clients.filter((client) => !client.destroyed).length, 3);
  assert.equal(balancer.stats.limited, 2);
  clients.forEach((client) => client.destroy());
  await balancer.close();
  backend.close();
});
