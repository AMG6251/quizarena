import assert from 'node:assert/strict';
import { test } from 'node:test';
import { io } from 'socket.io-client';
import { RedisEventLog } from '../src/eventLog.js';
import { createApp } from '../src/server.js';

// These tests need Redis. Without REDIS_URL they're skipped.
// Run with: REDIS_URL=redis://localhost:6379 npm test
const redisUrl = process.env.REDIS_URL;

test('two servers sharing one event log', { skip: !redisUrl }, async (t) => {
  const logs = await Promise.all([new RedisEventLog(redisUrl).connect(), new RedisEventLog(redisUrl).connect()]);
  const apps = logs.map((log) => createApp({ log, questionMs: 500 }));
  await Promise.all(apps.map((app) => new Promise((resolve) => app.httpServer.listen(0, resolve))));
  const urls = apps.map((app) => `http://localhost:${app.httpServer.address().port}`);
  const clients = [];

  const connect = async (url) => {
    const client = io(url, { transports: ['websocket'], forceNew: true });
    clients.push(client);
    client.on('state', (state) => {
      client.latest = state;
    });
    await new Promise((resolve) => client.on('connect', resolve));
    return client;
  };
  const call = (client, event, payload) => client.timeout(3000).emitWithAck(event, payload);
  const until = async (client, check) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (client.latest && check(client.latest)) return client.latest;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Timed out. Last state: ${JSON.stringify(client.latest)}`);
  };

  t.after(async () => {
    clients.forEach((client) => client.disconnect());
    await Promise.all(apps.map((app) => app.close()));
    await Promise.all(logs.map((log) => log.close()));
  });

  const host = await connect(urls[0]);
  const { code } = await call(host, 'host:create', { quizId: 'web-security' });

  await t.test('a player on another server can join and appears for the host', async () => {
    const player = await connect(urls[1]);
    assert.equal((await call(player, 'player:join', { code, name: 'Asha' })).ok, true);
    await until(host, (state) => state.playerCount === 1);
  });

  await t.test('two servers cannot give the same name to two players', async () => {
    const [a, b] = await Promise.all([connect(urls[0]), connect(urls[1])]);
    const replies = await Promise.all([
      call(a, 'player:join', { code, name: 'Same' }),
      call(b, 'player:join', { code, name: 'same' }),
    ]);
    assert.equal(replies.filter((reply) => reply.ok).length, 1);
  });

  await t.test('a wrong host token is refused on any server', async () => {
    const other = await connect(urls[1]);
    assert.equal((await call(other, 'session:resume', { code, token: 'wrong' })).ok, false);
  });

  await t.test('a double-click on Next advances the game only once', async () => {
    await call(host, 'host:start');
    await until(host, (state) => state.phase === 'reveal');
    const replies = await Promise.all([
      call(host, 'host:next', { fromQuestion: 1 }),
      call(host, 'host:next', { fromQuestion: 1 }),
    ]);
    assert.equal(replies.filter((reply) => reply.ok).length, 1);
    const state = await until(host, (s) => s.questionNumber >= 2);
    assert.equal(state.questionNumber, 2);
  });
});
