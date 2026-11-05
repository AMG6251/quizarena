// Plays one full game with many simulated players and measures how long answers take.
// Usage: REDIS_URL=redis://localhost:6379 node tools/load.js --players=500 --servers=2
import { createBalancer } from '../src/balancer.js';
import { arg, call, connect, connected, percentile, sleep, startServer, until } from './lib.js';

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const playerCount = Number(arg('players', 200));
const serverCount = Number(arg('servers', 2));
const questions = 5; // The full quiz.
const questionMs = Number(arg('question-ms', 10000));
const basePort = 4100;

const servers = [];
for (let i = 0; i < serverCount; i += 1) {
  servers.push(await startServer({ port: basePort + i, redisUrl, questionMs }));
}
const balancer = createBalancer({ backends: servers.map(({ port }) => ({ host: 'localhost', port })) });
await new Promise((resolve) => balancer.tcp.listen(basePort + 99, resolve));
const url = `http://localhost:${basePort + 99}`;

const results = { joinFailed: 0, answersOk: 0, answersRejected: 0, answersTimedOut: 0 };
const joinMs = [];
const answerMs = [];
const revealLagMs = [];

const host = connect(url);
await connected(host);
const { code } = await call(host, 'host:create', { quizId: 'web-security' });

const bots = [];
const started = Date.now();
for (let start = 0; start < playerCount; start += 50) {
  const batch = Array.from({ length: Math.min(50, playerCount - start) }, async (_, index) => {
    const socket = connect(url);
    await connected(socket);
    const before = performance.now();
    const reply = await call(socket, 'player:join', { code, name: `Bot ${start + index}` }, 30000).catch(() => ({ ok: false }));
    joinMs.push(performance.now() - before);
    if (reply.ok) bots.push(socket);
    else results.joinFailed += 1;
  });
  await Promise.all(batch);
}
const joinSeconds = (Date.now() - started) / 1000;
await until(host, (state) => state.playerCount === bots.length, 30000);

await call(host, 'host:start');
for (let number = 1; number <= questions; number += 1) {
  await until(host, (state) => state.phase === 'question' && state.questionNumber === number);
  // Everyone answers within two seconds, close to a real class reacting at once.
  let lastAnswerAt = 0;
  await Promise.all(
    bots.map(async (socket) => {
      await sleep(Math.random() * 2000);
      const before = performance.now();
      try {
        const reply = await call(socket, 'player:answer', { choice: Math.floor(Math.random() * 4) }, 15000);
        answerMs.push(performance.now() - before);
        if (reply.ok) results.answersOk += 1;
        else results.answersRejected += 1;
      } catch {
        results.answersTimedOut += 1;
      }
      lastAnswerAt = Date.now();
    }),
  );
  await until(host, (state) => state.phase === 'reveal' && state.questionNumber === number);
  revealLagMs.push(Date.now() - lastAnswerAt);
  await call(host, 'host:next', { fromQuestion: number });
}
const final = await until(host, (state) => state.phase === 'finished', 30000);
await sleep(500);
const finished = bots.filter((socket) => socket.latest?.phase === 'finished').length;

console.log(
  JSON.stringify({
    players: playerCount,
    servers: serverCount,
    joined: bots.length,
    joinSeconds: Number(joinSeconds.toFixed(1)),
    ...results,
    expectedAnswers: bots.length * questions,
    answerMs: {
      p50: Math.round(percentile(answerMs, 50)),
      p95: Math.round(percentile(answerMs, 95)),
      p99: Math.round(percentile(answerMs, 99)),
      max: Math.round(Math.max(...answerMs)),
    },
    botsSawFinish: finished,
    topScore: final.leaderboard[0]?.score,
  }),
);
[host, ...bots].forEach((socket) => socket.disconnect());
servers.forEach(({ child }) => child.kill('SIGKILL'));
await balancer.close().catch(() => {});
process.exit(0);
