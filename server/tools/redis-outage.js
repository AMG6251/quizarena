// Stops Redis during a live game and restarts it, to measure what the event log's
// own failure does to a game. Needs redis-server installed on this computer.
// Usage: node tools/redis-outage.js --players=30 --outage-ms=3000 --persist=yes
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createBalancer } from '../src/balancer.js';
import { findQuiz } from '../src/quizzes.js';
import { arg, call, connect, connected, percentile, sleep, startServer, until } from './lib.js';

const playerCount = Number(arg('players', 30));
const outageMs = Number(arg('outage-ms', 3000));
const persist = arg('persist', 'yes') === 'yes';
const questionMs = 5000;
const redisPort = 6420;
const basePort = 4400;
const quiz = findQuiz('web-security');
const redisUrl = `redis://localhost:${redisPort}`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'quizarena-redis-'));

function startRedis() {
  const options = persist ? ['--appendonly', 'yes', '--appendfsync', 'everysec'] : ['--appendonly', 'no', '--save', ''];
  return spawn('redis-server', ['--port', String(redisPort), '--dir', dataDir, ...options], { stdio: 'ignore' });
}

let redis = startRedis();
await sleep(500);
const servers = [
  await startServer({ port: basePort, redisUrl, questionMs }),
  await startServer({ port: basePort + 1, redisUrl, questionMs }),
];
const balancer = createBalancer({ backends: servers.map(({ port }) => ({ host: 'localhost', port })) });
await new Promise((resolve) => balancer.tcp.listen(basePort + 99, resolve));
const url = `http://localhost:${basePort + 99}`;

const host = connect(url);
await connected(host);
const { code } = await call(host, 'host:create', { quizId: quiz.id });
const bots = await Promise.all(
  Array.from({ length: playerCount }, async (_, index) => {
    const socket = connect(url);
    await connected(socket);
    const joined = await call(socket, 'player:join', { code, name: `Bot ${index}` });
    socket.session = { code, token: joined.token };
    return socket;
  }),
);

const tally = { accepted: 0, unavailableErrors: 0, timedOut: 0, closedOrLate: 0, gaveUp: 0 };
const delays = [];

async function answer(socket, number, delayMs) {
  await sleep(delayMs);
  const firstTry = Date.now();
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const reply = await call(socket, 'player:answer', { choice: 0 }, 2000);
      if (reply.ok) {
        tally.accepted += 1;
        delays.push(Date.now() - firstTry);
        return;
      }
      if (/unavailable|did not respond/.test(reply.error)) tally.unavailableErrors += 1;
      else {
        tally.closedOrLate += 1;
        return;
      }
    } catch {
      tally.timedOut += 1;
    }
    if (socket.latest?.questionNumber !== number || socket.latest?.phase !== 'question') {
      tally.gaveUp += 1;
      return;
    }
    await sleep(200);
  }
}

await call(host, 'host:start');
await until(host, (state) => state.phase === 'question' && state.questionNumber === 1);
await Promise.all(bots.map((socket) => answer(socket, 1, Math.random() * 500)));
await until(host, (state) => state.phase === 'reveal');
const scoresBefore = host.latest.leaderboard.map(({ name, score }) => [name, score]);
await call(host, 'host:next', { fromQuestion: 1 });
await until(host, (state) => state.phase === 'question' && state.questionNumber === 2);

// Half the players answer before the outage, and the other half during it.
const early = bots.slice(0, playerCount / 2);
const late = bots.slice(playerCount / 2);
await Promise.all(early.map((socket) => answer(socket, 2, Math.random() * 300)));

const stoppedAt = Date.now();
redis.kill('SIGKILL');
const lateAnswers = late.map((socket) => answer(socket, 2, Math.random() * 500));
await sleep(outageMs);
redis = startRedis();
const restartedAt = Date.now();
await Promise.all(lateAnswers);

let gameSurvived = true;
let reason = '';
let closedLateMs = null;
try {
  await until(host, (state) => state.phase === 'reveal' && state.questionNumber === 2, 15000);
  closedLateMs = Date.now() - stoppedAt;
  const reply = await call(host, 'host:next', { fromQuestion: 2 });
  if (!reply.ok) throw new Error(reply.error);
} catch (error) {
  gameSurvived = false;
  reason = error.message.slice(0, 150);
}

// A brand-new server rebuilds the game purely from what Redis kept.
let replayedScoresMatch = null;
let gameFoundAfterRestart = false;
const fresh = await startServer({ port: basePort + 2, redisUrl, questionMs });
const checker = connect(fresh.url, { reconnection: false });
await connected(checker);
const replay = await call(checker, 'session:resume', { code, token: bots[0].session.token });
gameFoundAfterRestart = replay.ok === true;
if (gameFoundAfterRestart) {
  const state = await until(checker, (s) => s.me);
  const live = bots[0].latest?.me?.score;
  replayedScoresMatch = state.me.score === live;
}

console.log(
  JSON.stringify(
    {
      players: playerCount,
      outageMs,
      redisPersistence: persist ? 'append-only file, flushed each second' : 'none (memory only)',
      gameContinuedAfterRestart: gameSurvived,
      reason,
      gameFoundAfterRestart,
      replayedScoresMatch,
      question2ClosedMsAfterOutageBegan: closedLateMs,
      restartMs: restartedAt - stoppedAt,
      ...tally,
      slowestAcceptedAnswerMs: percentile(delays, 100),
      scoresBeforeOutageKnown: scoresBefore.length,
    },
    null,
    1,
  ),
);
[host, checker, ...bots].forEach((socket) => socket.disconnect());
[...servers, fresh].forEach(({ child }) => child.kill('SIGKILL'));
redis.kill('SIGKILL');
await sleep(200);
rmSync(dataDir, { recursive: true, force: true });
process.exit(0);
