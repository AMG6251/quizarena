import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { io } from 'socket.io-client';
import { MemoryEventLog } from '../src/eventLog.js';
import { createApp } from '../src/server.js';

let app;
let log;
let url;
const clients = [];

before(async () => {
  app = createApp({ log: (log = new MemoryEventLog()), questionMs: 400 });
  await new Promise((resolve) => app.httpServer.listen(0, resolve));
  url = `http://localhost:${app.httpServer.address().port}`;
});

after(async () => {
  clients.forEach((client) => client.disconnect());
  await app.close();
});

async function connect() {
  const client = io(url, { transports: ['websocket'], forceNew: true });
  clients.push(client);
  client.states = [];
  client.on('state', (state) => client.states.push(state));
  await new Promise((resolve) => client.on('connect', resolve));
  return client;
}

const call = (client, event, payload) => client.timeout(2000).emitWithAck(event, payload);

async function until(client, check) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const state = client.states.at(-1);
    if (state && check(state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out. Last state: ${JSON.stringify(client.states.at(-1))}`);
}

test('a host and two players complete a full game', async () => {
  const host = await connect();
  const created = await call(host, 'host:create', { quizId: 'web-security' });
  assert.equal(created.ok, true);

  const asha = await connect();
  const ben = await connect();
  assert.equal((await call(asha, 'player:join', { code: created.code, name: 'Asha' })).ok, true);
  assert.equal((await call(ben, 'player:join', { code: created.code.toLowerCase(), name: 'Ben' })).ok, true);
  await until(host, (state) => state.playerCount === 2);

  assert.equal((await call(host, 'host:start')).ok, true);
  for (let number = 1; number <= 5; number += 1) {
    const state = await until(asha, (s) => s.phase === 'question' && s.questionNumber === number);
    assert.equal(state.correctIndex, undefined);
    await call(asha, 'player:answer', { choice: 0 });
    await call(ben, 'player:answer', { choice: 3 });
    // Both answered, so the question closes early instead of waiting for the timer.
    await until(host, (s) => s.phase === 'reveal' && s.questionNumber === number);
    assert.equal((await call(host, 'host:next')).ok, true);
  }
  const final = await until(ben, (state) => state.phase === 'finished');
  assert.equal(final.leaderboard.length, 2);
  assert.equal(final.leaderboard[0].rank, 1);
});

test('a question closes by itself when the timer runs out', async () => {
  const host = await connect();
  const { code } = await call(host, 'host:create', { quizId: 'web-security' });
  const player = await connect();
  await call(player, 'player:join', { code, name: 'Asha' });
  await call(host, 'host:start');
  const state = await until(player, (s) => s.phase === 'reveal');
  assert.equal(state.me.answeredChoice, null);
  assert.equal(state.me.points, 0);
});

test('players cannot use host controls, and hosts cannot answer', async () => {
  const host = await connect();
  const { code } = await call(host, 'host:create', { quizId: 'web-security' });
  const player = await connect();
  await call(player, 'player:join', { code, name: 'Asha' });
  assert.equal((await call(player, 'host:start')).ok, false);
  await call(host, 'host:start');
  assert.equal((await call(host, 'player:answer', { choice: 0 })).ok, false);
});

test('a player who loses connection returns with the same score', async () => {
  const host = await connect();
  const { code } = await call(host, 'host:create', { quizId: 'web-security' });
  const first = await connect();
  const second = await connect();
  const { token } = await call(first, 'player:join', { code, name: 'Asha' });
  await call(second, 'player:join', { code, name: 'Ben' });
  await call(host, 'host:start');
  await until(first, (s) => s.phase === 'question');
  await call(first, 'player:answer', { choice: 0 });
  const before = (await until(first, (s) => s.me.answeredChoice === 0)).me.score;
  first.disconnect();

  const back = await connect();
  const resumed = await call(back, 'session:resume', { code, token });
  assert.equal(resumed.role, 'player');
  const state = await until(back, (s) => s.me?.name === 'Asha');
  assert.equal(state.me.score, before);
  assert.equal(state.me.answeredChoice ?? 0, 0);
});

test('bad input gets a clear error and does not crash the server', async () => {
  const client = await connect();
  assert.match((await call(client, 'player:join', { code: 'NOPE', name: 'A' })).error, /No game found/);
  assert.match((await call(client, 'host:create', { quizId: 'missing' })).error, /Choose a quiz/);
  assert.equal((await call(client, 'session:resume', null)).ok, false);
  assert.equal((await call(client, 'player:answer', 'junk')).ok, false);
  const health = await fetch(`${url}/health`);
  assert.equal(health.status, 200);
});

test('a game whose start was lost from the log gives a clear error', async () => {
  await log.append('LOST22', { type: 'closed', questionNumber: 2 });
  const client = await connect();
  const reply = await call(client, 'session:resume', { code: 'LOST22', token: 'anything' });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /saved data was lost/);
});
