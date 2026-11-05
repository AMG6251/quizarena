// Stage 3 security audit: runs each attack against a fresh in-process server and
// reports what got through. Run it before and after fixes to compare.
// Usage: node tools/attacks.js            (prints a JSON report)
//        node tools/attacks.js --only=joinFlood
import { QuizGenerator } from '../src/aiQuiz.js';
import { MemoryEventLog } from '../src/eventLog.js';
import { createApp } from '../src/server.js';
import { arg, call, connect, sleep } from './lib.js';

const fakeAiClient = {
  calls: 0,
  messages: {
    parse: async () => {
      fakeAiClient.calls += 1;
      return {
        stop_reason: 'end_turn',
        parsed_output: {
          title: 'Fake',
          questions: Array.from({ length: 8 }, (_, i) => ({
            text: `Q${i}?`,
            choices: [`a${i}`, `b${i}`, `c${i}`, `d${i}`],
            correct_choice: 0,
          })),
        },
      };
    },
  },
};

async function withServer(run) {
  const log = new MemoryEventLog();
  const app = createApp({ log, questionMs: 60000, quizGenerator: new QuizGenerator({ client: fakeAiClient, mode: 'structured' }) });
  await new Promise((resolve) => app.httpServer.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${app.httpServer.address().port}`;
  const sockets = [];
  const open = (options) => {
    const socket = connect(url, { reconnection: false, ...options });
    sockets.push(socket);
    return socket;
  };
  try {
    return await run({ url, log, open });
  } finally {
    sockets.forEach((socket) => socket.disconnect());
    await app.close();
    app.httpServer.close();
  }
}

// Resolves to true if the socket connected, false if it was refused.
function opened(socket, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(true);
    });
    socket.once('connect_error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

// Sends a request and reports how it ended, without throwing.
async function attempt(socket, event, payload, timeoutMs = 3000) {
  if (!socket.connected) return { outcome: 'disconnected' };
  try {
    const reply = await call(socket, event, payload, timeoutMs);
    return reply.ok ? { outcome: 'ok', reply } : { outcome: 'error', error: reply.error };
  } catch {
    return { outcome: socket.connected ? 'no reply' : 'disconnected' };
  }
}

function tally(results) {
  const counts = {};
  for (const { outcome, error } of results) {
    const key = outcome === 'error' && /Too many requests/.test(error) ? 'rate limited' : outcome;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

async function hostedGame(open, { start = false } = {}) {
  const host = open();
  await opened(host);
  const { reply } = await attempt(host, 'host:create', { quizId: 'web-security' });
  return { host, code: reply.code };
}

const ATTACKS = {
  // Guess game codes as fast as possible from one connection.
  async codeGuessing({ open }) {
    const socket = open();
    await opened(socket);
    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    const guess = () => Array.from({ length: 6 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
    const started = Date.now();
    const results = [];
    for (let batch = 0; batch < 20; batch += 1) {
      results.push(...(await Promise.all(Array.from({ length: 50 }, () => attempt(socket, 'player:join', { code: guess(), name: 'x' })))));
    }
    const seconds = (Date.now() - started) / 1000;
    const checked = results.filter((r) => /No game found/.test(r.error ?? '')).length;
    return { guessesSent: 1000, codesActuallyChecked: checked, outcomes: tally(results), codesCheckedPerSecond: Math.round(checked / seconds) };
  },

  // Guess codes, and reconnect whenever the connection is closed or limited.
  async reconnectGuessing({ open }) {
    const started = Date.now();
    let checked = 0;
    let refusedConnections = 0;
    for (let i = 0; i < 200; i += 1) {
      const socket = open();
      if (!(await opened(socket, 1000))) {
        refusedConnections += 1;
        continue;
      }
      for (let g = 0; g < 12; g += 1) {
        const result = await attempt(socket, 'session:resume', { code: `QQQQ${String(g).padStart(2, '2')}`, token: 'x' }, 500);
        if (/ended|No game found/.test(result.error ?? '')) checked += 1;
        if (result.outcome === 'disconnected') break;
      }
      socket.disconnect();
    }
    return { connectionsTried: 200, refusedConnections, codesActuallyChecked: checked, seconds: Math.round((Date.now() - started) / 1000) };
  },

  // Fill a game with fake players from a single connection.
  async joinFlood({ open }) {
    const { code } = await hostedGame(open);
    const bot = open();
    await opened(bot);
    const results = [];
    for (let i = 0; i < 300; i += 1) results.push(await attempt(bot, 'player:join', { code, name: `bot${i}` }));
    return { joinAttempts: 300, playersCreated: tally(results).ok ?? 0, outcomes: tally(results) };
  },

  // Open many connections at once from one address.
  async connectionFlood({ open }) {
    const sockets = Array.from({ length: 150 }, () => open());
    await Promise.all(sockets.map((socket) => opened(socket)));
    await sleep(500); // The server may close extra connections just after accepting them.
    return { connectionsTried: 150, connectionsStillOpen: sockets.filter((socket) => socket.connected).length };
  },

  // Create many games from one connection.
  async roomFlood({ open }) {
    const socket = open();
    await opened(socket);
    const results = [];
    for (let i = 0; i < 200; i += 1) results.push(await attempt(socket, 'host:create', { quizId: 'web-security' }));
    return { createAttempts: 200, gamesCreated: tally(results).ok ?? 0, outcomes: tally(results) };
  },

  // Send repeated, oversized answers. Each one may be written to the event log
  // before the game rejects it, which grows the log every server must replay.
  async logFlood({ open, log }) {
    const { host, code } = await hostedGame(open);
    const player = open();
    await opened(player);
    await attempt(player, 'player:join', { code, name: 'flooder' });
    await attempt(host, 'host:start');
    const before = JSON.stringify(await log.load(code)).length;
    const junk = 'x'.repeat(50000);
    const results = [];
    for (let i = 0; i < 200; i += 1) results.push(await attempt(player, 'player:answer', { choice: junk }));
    const entries = await log.load(code);
    return {
      answersSent: 200,
      outcomes: tally(results),
      logEntries: entries.length,
      logGrowthKB: Math.round((JSON.stringify(entries).length - before) / 1024),
    };
  },

  // The same, with answers small enough to get past the message size limit.
  async logFloodSmall({ open, log }) {
    const { host, code } = await hostedGame(open);
    const player = open();
    await opened(player);
    await attempt(player, 'player:join', { code, name: 'flooder' });
    await attempt(host, 'host:start');
    const before = (await log.load(code)).length;
    const results = [];
    for (let i = 0; i < 200; i += 1) results.push(await attempt(player, 'player:answer', { choice: 'x'.repeat(1000) }));
    return { answersSent: 200, outcomes: tally(results), logEntriesAdded: (await log.load(code)).length - before };
  },

  // One message close to the transport's size limit.
  async oversizedMessage({ open }) {
    const socket = open();
    await opened(socket);
    const result = await attempt(socket, 'player:join', { code: 'ABCDEF', name: 'x'.repeat(900000) });
    return { messageKB: 879, outcome: result.outcome, error: result.error };
  },

  // A page on another website opening a game connection through a visitor's browser.
  async crossSiteConnection({ open }) {
    const socket = open({ extraHeaders: { Origin: 'https://evil.example' } });
    const accepted = await opened(socket);
    const created = accepted ? await attempt(socket, 'host:create', { quizId: 'web-security' }) : { outcome: 'refused' };
    return { connectionAccepted: accepted, couldCreateGame: created.outcome === 'ok' };
  },

  // Script tags in names. React escapes text, so this checks storage, not rendering.
  async htmlInName({ open }) {
    const { code } = await hostedGame(open);
    const player = open();
    await opened(player);
    const name = '<img src=x onerror=alert(1)>';
    const result = await attempt(player, 'player:join', { code, name: name.slice(0, 20) });
    return { nameAccepted: result.outcome === 'ok', error: result.error };
  },

  // Two names that look the same: one has an invisible zero-width space.
  async lookAlikeName({ open }) {
    const { code } = await hostedGame(open);
    const [a, b, c] = [open(), open(), open()];
    await Promise.all([opened(a), opened(b), opened(c)]);
    const first = await attempt(a, 'player:join', { code, name: 'Asha' });
    const second = await attempt(b, 'player:join', { code, name: 'Asha​' });
    const blank = await attempt(c, 'player:join', { code, name: '​​' });
    return { realName: first.outcome, lookAlike: second.outcome, invisibleOnly: blank.outcome };
  },

  // Generate AI quizzes by reconnecting to dodge the per-connection cooldown.
  async aiCooldownBypass({ open }) {
    const before = fakeAiClient.calls;
    for (let i = 0; i < 10; i += 1) {
      const socket = open();
      await opened(socket);
      await attempt(socket, 'host:create', { topic: 'planets' });
      socket.disconnect();
    }
    return { quizRequests: 10, paidAiCalls: fakeAiClient.calls - before };
  },

  // Security headers on the web page.
  async headers({ url }) {
    const response = await fetch(`${url}/api/quizzes`);
    const pick = (name) => response.headers.get(name);
    return {
      'x-powered-by': pick('x-powered-by'),
      'content-security-policy': pick('content-security-policy') ? 'set' : null,
      'x-content-type-options': pick('x-content-type-options'),
      'x-frame-options': pick('x-frame-options'),
      'referrer-policy': pick('referrer-policy'),
    };
  },
};

const only = arg('only');
const report = {};
for (const [name, run] of Object.entries(ATTACKS)) {
  if (only && only !== name) continue;
  report[name] = await withServer(run);
  await sleep(50);
}
console.log(JSON.stringify(report, null, 1));
process.exit(0);
