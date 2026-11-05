// Crashes a server in the middle of a live game, then checks three things: every
// player finishes, no accepted answer is lost, and all servers agree on the scores.
// Usage: REDIS_URL=redis://localhost:6379 node tools/crash.js --players=60 --servers=3
import { createBalancer } from '../src/balancer.js';
import { findQuiz } from '../src/quizzes.js';
import { arg, call, connect, connected, percentile, sleep, startServer, until } from './lib.js';

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const playerCount = Number(arg('players', 60));
const serverCount = Number(arg('servers', 3));
const questionMs = Number(arg('question-ms', 4000));
const basePort = 4200;
const quiz = findQuiz('web-security');

const servers = [];
for (let i = 0; i < serverCount; i += 1) {
  servers.push(await startServer({ port: basePort + i, redisUrl, questionMs }));
}
const balancer = createBalancer({ backends: servers.map(({ port }) => ({ host: 'localhost', port })) });
await new Promise((resolve) => balancer.tcp.listen(basePort + 99, resolve));
const url = `http://localhost:${basePort + 99}`;

const session = (socket) => socket.session;
function resumeOnReconnect(socket) {
  socket.on('connect', async () => {
    if (!socket.session) return;
    const reconnectedAt = Date.now();
    try {
      const reply = await call(socket, 'session:resume', session(socket));
      if (reply.ok && socket.lostAt) {
        recoveryMs.push(reconnectedAt - socket.lostAt + 0);
        resumedAfterCrash.add(socket);
        socket.lostAt = null;
      }
    } catch {
      failedResumes += 1;
    }
  });
  socket.on('disconnect', () => {
    socket.lostAt = Date.now();
  });
}
const recoveryMs = [];
const resumedAfterCrash = new Set();
let failedResumes = 0;

const host = connect(url);
await connected(host);
const created = await call(host, 'host:create', { quizId: quiz.id });
host.session = { code: created.code, token: created.token };
resumeOnReconnect(host);

const bots = await Promise.all(
  Array.from({ length: playerCount }, async (_, index) => {
    const socket = connect(url);
    await connected(socket);
    const joined = await call(socket, 'player:join', { code: created.code, name: `Bot ${index}` });
    socket.session = { code: created.code, token: joined.token };
    socket.ackedCorrect = 0;
    socket.ackedAnswers = 0;
    socket.failedAnswers = 0;
    resumeOnReconnect(socket);
    return socket;
  }),
);

// Every bot keeps trying to answer each question until it's accepted or the question closes.
async function playQuestion(socket, number) {
  const correctIndex = quiz.questions[number - 1].correctIndex;
  await sleep(Math.random() * (questionMs * 0.5));
  const wantCorrect = Math.random() < 0.7;
  const choice = wantCorrect ? correctIndex : (correctIndex + 1) % 4;
  for (;;) {
    const state = socket.latest;
    if (state && (state.questionNumber !== number || state.phase !== 'question')) return;
    try {
      const reply = await call(socket, 'player:answer', { choice }, 3000);
      if (reply.ok) {
        socket.ackedAnswers += 1;
        if (wantCorrect) socket.ackedCorrect += 1;
        return;
      }
      if (/already answered|closed|Time is up/.test(reply.error)) return;
    } catch {
      socket.failedAnswers += 1;
    }
    await sleep(100);
  }
}

await call(host, 'host:start');
let crashedAt = null;
const questionTimes = [];
for (let number = 1; number <= quiz.questions.length; number += 1) {
  const opened = await until(host, (s) => s.phase === 'question' && s.questionNumber === number);
  const startedAt = Date.now();
  const playing = bots.map((socket) => playQuestion(socket, number));
  if (number === 2) {
    await sleep(questionMs * 0.25);
    crashedAt = Date.now();
    servers[0].child.kill('SIGKILL');
    servers[0].dead = true;
  }
  await Promise.all(playing);
  await until(host, (s) => s.phase === 'reveal' && s.questionNumber === number, 20000);
  questionTimes.push({ number, ms: Date.now() - startedAt, allowedMs: opened.durationMs });
  for (;;) {
    try {
      const reply = await call(host, 'host:next', { fromQuestion: number }, 3000);
      if (reply.ok || /moved on/.test(reply.error)) break;
    } catch {
      // Host's server may be the crashed one. Try again.
    }
    await sleep(100);
  }
}

await until(host, (s) => s.phase === 'finished', 20000);
await sleep(500);
const finishedBots = bots.filter((socket) => socket.latest?.phase === 'finished').length;

// Each score must fit the answers the server accepted: 500 to 1000 points per correct answer.
const scoreViolations = bots.filter((socket) => {
  const { score } = socket.latest.me;
  return score < socket.ackedCorrect * 500 || score > socket.ackedCorrect * 1000;
}).length;

// Ask every surviving server, plus one started only now, for every player's score.
const fresh = await startServer({ port: basePort + serverCount, redisUrl, questionMs });
const checkServers = [...servers.filter((server) => !server.dead), fresh];
const scoresByServer = [];
for (const server of checkServers) {
  const scores = {};
  for (const bot of bots) {
    const socket = connect(server.url, { reconnection: false });
    await connected(socket);
    await call(socket, 'session:resume', bot.session);
    const state = await until(socket, (s) => s.me);
    scores[state.me.name] = state.me.score;
    socket.disconnect();
  }
  scoresByServer.push(JSON.stringify(Object.entries(scores).sort()));
}
const allAgree = new Set(scoresByServer).size === 1;
const answersExpected = playerCount * quiz.questions.length;
const answersAccepted = bots.reduce((total, socket) => total + socket.ackedAnswers, 0);

console.log(
  JSON.stringify(
    {
      players: playerCount,
      servers: serverCount,
      crashedServer: servers[0].port,
      playersDisconnected: resumedAfterCrash.size,
      recoveryMs: { p50: percentile(recoveryMs, 50), p95: percentile(recoveryMs, 95), max: percentile(recoveryMs, 100) },
      failedResumes,
      botsFinished: finishedBots,
      answersAccepted,
      answersExpected,
      answerAttemptsThatFailed: bots.reduce((total, socket) => total + socket.failedAnswers, 0),
      scoreViolations,
      serversCompared: checkServers.length,
      includingFreshServerStartedAfterGame: true,
      allServersAgree: allAgree,
      questionTimes,
      crashSecondsAfterStart: crashedAt ? 'during question 2' : null,
    },
    null,
    1,
  ),
);
[host, ...bots].forEach((socket) => socket.disconnect());
[...servers, fresh].forEach(({ child }) => child.kill('SIGKILL'));
await balancer.close().catch(() => {});
process.exit(allAgree && finishedBots === playerCount && scoreViolations === 0 ? 0 : 1);
