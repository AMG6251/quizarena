import { randomInt, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from 'socket.io';
import { LogUnavailableError } from './eventLog.js';
import { Game, GameError } from './game.js';
import { findQuiz, listQuizzes } from './quizzes.js';
import { RateLimiter, clientAddress, originAllowed, securityEvent, securityHeaders } from './security.js';

// Connects browsers to games. A server never changes a game directly. It writes
// each action to the event log, then applies events as it reads them back. Every
// server reads the same events in the same order, so they all reach the same state.

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // No look-alikes such as O/0 or I/1.
const COMMAND_TIMEOUT_MS = 5000;
const BROADCAST_INTERVAL_MS = 100;
const IDLE_ROOM_MS = 2 * 60 * 60 * 1000;
const CLOSE_JITTER_MS = 40;
const MAX_MESSAGE_BYTES = 16 * 1024; // The largest real message is a name or topic, well under 1 KB.
const MAX_FAILED_LOOKUPS = 10; // Wrong game codes allowed per connection before it's closed.

// Limits added in the Stage 3 audit. Each one is far above what a real player does.
const DEFAULT_SECURITY = {
  maxConnectionsPerIp: 20, // 0 turns it off. Behind the balancer every connection shares its address, so it limits instead.
  extraOrigins: [], // Other sites allowed to connect, for example a dev server on another port.
};

export function createApp({
  log,
  questionMs = 20000,
  serverId = randomUUID().slice(0, 8),
  quizGenerator = null,
  security: securityOptions = {},
}) {
  const security = { ...DEFAULT_SECURITY, ...securityOptions };
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeaders);
  const httpServer = createServer(app);
  const connectionsByIp = new Map();
  const newConnectionLimiter = new RateLimiter({ limit: 120, windowMs: 60000 }); // Per address.
  // Refused connections are reported at most once per address and problem every
  // 10 seconds, with a count, so a flood shows up in the log without flooding it.
  const reportLimiter = new RateLimiter({ limit: 1, windowMs: 10000 });
  const unreported = new Map();
  const reportRefusal = (type, ip) => {
    const slot = `${type}|${ip}`;
    unreported.set(slot, (unreported.get(slot) ?? 0) + 1);
    if (!reportLimiter.take(slot)) return;
    securityEvent(type, { serverId, ip, refused: unreported.get(slot) });
    unreported.delete(slot);
  };
  // Writes out refusals that were held back, so a short flood is still counted in full.
  const refusalFlush = setInterval(() => {
    for (const [slot, refused] of unreported) {
      const [type, ip] = slot.split('|');
      securityEvent(type, { serverId, ip, refused });
    }
    unreported.clear();
  }, 10000);
  refusalFlush.unref();
  const io = new Server(httpServer, {
    maxHttpBufferSize: MAX_MESSAGE_BYTES,
    allowRequest: (req, callback) => {
      const ip = clientAddress(req.socket);
      if (!originAllowed(req.headers.origin, req.headers.host, security.extraOrigins)) {
        securityEvent('origin_blocked', { serverId, ip, origin: String(req.headers.origin).slice(0, 200) });
        return callback('Origin not allowed', false);
      }
      if (security.maxConnectionsPerIp && (connectionsByIp.get(ip) ?? 0) >= security.maxConnectionsPerIp) {
        reportRefusal('too_many_connections', ip);
        return callback('Too many connections', false);
      }
      // Without this, closing a connection and opening a new one would reset every per-connection limit.
      if (security.maxConnectionsPerIp && !newConnectionLimiter.take(ip)) {
        reportRefusal('connecting_too_fast', ip);
        return callback('Connecting too fast', false);
      }
      callback(null, true);
    },
  });
  // Per connection: 20 actions at once, then 10 a second. Joining and hosting have
  // tighter limits of their own.
  const actionLimiter = new RateLimiter({ limit: 20, windowMs: 2000 });
  const joinLimiter = new RateLimiter({ limit: 5, windowMs: 60000 });
  const hostLimiter = new RateLimiter({ limit: 3, windowMs: 60000 });
  const limiterSweep = setInterval(
    () => [actionLimiter, joinLimiter, hostLimiter, newConnectionLimiter, reportLimiter].forEach((l) => l.sweep()),
    60000,
  );
  limiterSweep.unref();
  const rooms = new Map(); // code -> this server's copy of the game
  const loading = new Map(); // code -> a load in progress, so it only runs once
  const pending = new Map(); // command id -> a request waiting for its event to come back
  const stats = { events: 0, rejected: 0 };

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', serverId, rooms: rooms.size, connections: io.engine.clientsCount, ...stats });
  });
  app.get('/api/quizzes', (_req, res) => res.json(listQuizzes()));
  app.get('/api/features', (_req, res) => res.json({ aiQuizzes: Boolean(quizGenerator) }));

  const clientDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../client/dist');
  if (existsSync(clientDist)) app.use(express.static(clientDist));

  // Applying events: the only code that changes a game

  function applyEvent(room, { at, event }) {
    const { game } = room;
    switch (event.type) {
      case 'created':
        return undefined;
      case 'joined':
        game.addPlayer(event);
        return undefined;
      case 'started':
        game.start(at);
        return undefined;
      case 'answered':
        game.submitAnswer(event.playerId, event.choice, at);
        return undefined;
      case 'closed':
        game.closeQuestion(event.questionNumber);
        return undefined;
      case 'advanced':
        game.advance(event.fromQuestion, at);
        return undefined;
      default:
        throw new GameError('Unknown event.');
    }
  }

  function buildRoom(code, created) {
    // An AI quiz is saved inside the 'created' event, so any server can rebuild the game.
    const quiz = created.quiz ?? findQuiz(created.quizId);
    return {
      game: new Game({ code, quiz, questionMs: created.questionMs }),
      hostToken: created.hostToken,
      sockets: new Set(),
      timer: null,
      timerFor: null,
      flushTimer: null,
      lastPhase: null,
      lastActivity: Date.now(),
    };
  }

  function handleEntries(room, entries) {
    for (const entry of entries) {
      stats.events += 1;
      let error;
      try {
        applyEvent(room, entry);
      } catch (problem) {
        // A rejected event changes nothing, and every server rejects it the same way.
        if (!(problem instanceof GameError)) console.error('Failed to apply event:', problem);
        stats.rejected += 1;
        error = problem;
      }
      const waiting = entry.event.commandId && pending.get(entry.event.commandId);
      if (waiting) {
        pending.delete(entry.event.commandId);
        clearTimeout(waiting.timeout);
        waiting.settle(error);
        // Only the server that accepted the last answer closes the question early.
        // If it crashes straight after, the timer on any other server still closes it.
        if (!error && entry.event.type === 'answered' && room.game.phase === 'question' && room.game.everyoneAnswered()) {
          appendClose(room);
        }
      }
    }
    scheduleClose(room);
    scheduleBroadcast(room);
  }

  // Loads a game from the log the first time this server needs it. This is how
  // a server recovers a game after another server crashes.
  async function getRoom(rawCode) {
    const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
    if (!/^[A-Z0-9]{6}$/.test(code)) throw notFound();
    if (rooms.has(code)) return rooms.get(code);
    if (!loading.has(code)) {
      loading.set(
        code,
        (async () => {
          const entries = await log.load(code);
          if (entries.length === 0) throw notFound();
          // Without its first event a game can't be rebuilt. This happens if Redis
          // restarts without its saved data while a game is being played.
          if (entries[0].event.type !== 'created') throw new GameError('This game’s saved data was lost, so it can’t be rejoined.');
          const room = buildRoom(code, entries[0].event);
          handleReplay(room, entries);
          rooms.set(code, room);
          log.watch(code, entries.at(-1).id, (next) => handleEntries(room, next));
          return room;
        })().finally(() => loading.delete(code)),
      );
    }
    return loading.get(code);
  }

  function notFound(message = 'No game found with that code. Check it and try again.') {
    const error = new GameError(message);
    error.notFound = true; // Counts towards closing a connection that keeps guessing.
    return error;
  }

  function handleReplay(room, entries) {
    for (const entry of entries) {
      try {
        applyEvent(room, entry);
      } catch (problem) {
        if (!(problem instanceof GameError)) console.error('Failed to replay event:', problem);
      }
    }
    scheduleClose(room);
  }

  // Writes an event and waits until this server has read it back and applied it.
  function submit(room, event) {
    const commandId = randomUUID();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(commandId);
        reject(new GameError('The game server did not respond. Try again.'));
      }, COMMAND_TIMEOUT_MS);
      pending.set(commandId, { timeout, settle: (error) => (error ? reject(error) : resolve()) });
      log.append(room.game.code, { ...event, commandId }).catch((error) => {
        pending.delete(commandId);
        clearTimeout(timeout);
        reject(error);
      });
    });
  }

  // Closing questions: every server with this game sets its own timer, and the
  // game ignores repeats. So no single server has to survive for a question to close.

  function appendClose(room) {
    const { code, questionNumber } = room.game;
    log.append(code, { type: 'closed', questionNumber }).catch(() => {
      // The log is unavailable. Try again shortly so the question doesn't stay open forever.
      const retry = setTimeout(() => {
        if (room.game.phase === 'question' && room.game.questionNumber === questionNumber) appendClose(room);
      }, 500);
      retry.unref();
    });
  }

  function scheduleClose(room) {
    const { game } = room;
    if (game.phase !== 'question') {
      clearTimeout(room.timer);
      room.timerFor = null;
      return;
    }
    if (room.timerFor === game.questionNumber) return;
    room.timerFor = game.questionNumber;
    clearTimeout(room.timer);
    const wait = Math.max(0, game.closesAt - Date.now()) + Math.random() * CLOSE_JITTER_MS;
    room.timer = setTimeout(() => {
      if (room.game.phase === 'question') appendClose(room);
    }, wait);
    room.timer.unref();
  }

  // Sending state: a burst of answers becomes one update every 100ms rather than
  // one update per answer. Phase changes go out straight away.

  function scheduleBroadcast(room) {
    room.lastActivity = Date.now();
    if (room.game.phase !== room.lastPhase) {
      room.lastPhase = room.game.phase;
      clearTimeout(room.flushTimer);
      room.flushTimer = null;
      broadcast(room);
      return;
    }
    if (room.flushTimer) return;
    room.flushTimer = setTimeout(() => {
      room.flushTimer = null;
      broadcast(room);
    }, BROADCAST_INTERVAL_MS);
    room.flushTimer.unref();
  }

  // Each person gets their own view, so private details never reach anyone else.
  function broadcast(room) {
    const now = Date.now();
    const shared = room.game.sharedView(now);
    for (const socket of room.sockets) sendState(room, socket, now, shared);
  }

  function sendState(room, socket, now = Date.now(), shared = room.game.sharedView(now)) {
    socket.emit(
      'state',
      socket.data.role === 'host'
        ? room.game.hostView(now, shared)
        : room.game.playerView(socket.data.playerId, now, shared),
    );
  }

  // Connecting sockets to games

  async function newCode() {
    for (;;) {
      const code = Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
      if ((await log.load(code)).length === 0) return code;
    }
  }

  function attach(socket, room, role, playerId) {
    detach(socket);
    socket.data = { code: room.game.code, role, playerId };
    room.sockets.add(socket);
    sendState(room, socket);
  }

  function detach(socket) {
    rooms.get(socket.data.code)?.sockets.delete(socket);
    socket.data = {};
  }

  function currentRoom(socket) {
    const room = rooms.get(socket.data.code);
    if (!room) throw new GameError('Join a game first.');
    return room;
  }

  function requireHost(socket) {
    if (socket.data.role !== 'host') throw new GameError('Only the host can do that.');
    return currentRoom(socket);
  }

  // Every event replies { ok: true, ... } or { ok: false, error }. Only messages
  // written for users are sent back; unexpected errors stay in the server log.
  function on(socket, event, handler, extraLimiter) {
    socket.on(event, async (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      if (!actionLimiter.take(socket.id) || (extraLimiter && !extraLimiter.take(socket.id))) {
        // Counters live on the socket, not socket.data, which is replaced on joining a game.
        socket.refusals = (socket.refusals ?? 0) + 1;
        // Report the first refusal and then every 50th, so a flood can't flood the log too.
        if (socket.refusals % 50 === 1) {
          securityEvent('rate_limited', { serverId, ip: socket.clientIp, socketId: socket.id, event, refusals: socket.refusals });
        }
        return reply({ ok: false, error: 'Too many requests. Slow down and try again in a moment.' });
      }
      try {
        const input = payload && typeof payload === 'object' ? payload : {};
        reply({ ok: true, ...(await handler(input)) });
      } catch (error) {
        if (error instanceof GameError) {
          if (error.notFound) noteFailedLookup(socket);
          return reply({ ok: false, error: error.message });
        }
        if (error instanceof LogUnavailableError) {
          return reply({ ok: false, error: 'The game service is unavailable right now. Try again in a moment.' });
        }
        console.error(`Error handling ${event}:`, error);
        reply({ ok: false, error: 'The server hit a problem. Try again.' });
      }
    });
  }

  // Someone typing a code wrong a few times is normal. Many wrong codes from one
  // connection means guessing, so the connection is closed.
  function noteFailedLookup(socket) {
    socket.failedLookups = (socket.failedLookups ?? 0) + 1;
    if (socket.failedLookups === MAX_FAILED_LOOKUPS) {
      securityEvent('code_guessing', { serverId, ip: socket.clientIp, socketId: socket.id, failedLookups: MAX_FAILED_LOOKUPS });
      setTimeout(() => socket.disconnect(true), 0);
    }
  }

  // Every check below runs before anything is written to the event log. The game
  // applies the same rules again when the event comes back, but a request that is
  // obviously invalid never takes up space in the log that every server replays.
  io.on('connection', (socket) => {
    // The real client address, even behind the load balancer (see acceptProxyProtocol).
    const ip = clientAddress(socket.request.socket);
    socket.clientIp = ip;
    connectionsByIp.set(ip, (connectionsByIp.get(ip) ?? 0) + 1);
    // Checked again here, because many connections opened at the same moment can
    // all pass the check in allowRequest before any of them is counted.
    if (security.maxConnectionsPerIp && connectionsByIp.get(ip) > security.maxConnectionsPerIp) {
      reportRefusal('too_many_connections', ip);
      socket.disconnect(true);
    }
    socket.on('disconnect', () => {
      const left = (connectionsByIp.get(ip) ?? 1) - 1;
      if (left > 0) connectionsByIp.set(ip, left);
      else connectionsByIp.delete(ip);
      [actionLimiter, joinLimiter, hostLimiter].forEach((limiter) => limiter.forget(socket.id));
    });

    on(
      socket,
      'host:create',
      async ({ quizId, topic }) => {
        let quiz;
        if (topic !== undefined) {
          if (!quizGenerator) throw new GameError('AI quizzes are turned off on this server. Choose a saved quiz.');
          // Keyed by address, so reconnecting doesn't reset the AI cooldown.
          quiz = await quizGenerator.generate(topic, ip);
        } else {
          quiz = findQuiz(quizId);
          if (!quiz) throw new GameError('Choose a quiz to host.');
        }
        const code = await newCode();
        const hostToken = randomUUID();
        const created = { type: 'created', code, hostToken, questionMs };
        await log.append(code, quiz.generated ? { ...created, quiz } : { ...created, quizId: quiz.id });
        const room = await getRoom(code);
        attach(socket, room, 'host');
        return { code, token: hostToken, role: 'host' };
      },
      hostLimiter,
    );

    on(
      socket,
      'player:join',
      async ({ code, name }) => {
        const room = await getRoom(code);
        const cleanName = room.game.checkJoin(name);
        const id = randomUUID();
        const token = randomUUID();
        await submit(room, { type: 'joined', id, token, name: cleanName });
        attach(socket, room, 'player', id);
        return { code: room.game.code, token, role: 'player' };
      },
      joinLimiter,
    );

    // Puts a returning browser back in its game, on whichever server it reached.
    on(socket, 'session:resume', async ({ code, token }) => {
      const room = await getRoom(code);
      if (typeof token === 'string' && token === room.hostToken) {
        attach(socket, room, 'host');
      } else {
        const player = typeof token === 'string' ? room.game.findPlayerByToken(token) : undefined;
        if (!player) throw notFound('This session has ended.');
        attach(socket, room, 'player', player.id);
      }
      return { role: socket.data.role };
    });

    on(socket, 'host:start', async () => {
      const room = requireHost(socket);
      if (room.game.phase !== 'lobby') throw new GameError('This game has already started.');
      if (room.game.players.size === 0) throw new GameError('Wait for at least one player to join.');
      await submit(room, { type: 'started' });
      return {};
    });

    on(socket, 'host:next', async ({ fromQuestion }) => {
      const room = requireHost(socket);
      const from = fromQuestion ?? room.game.questionNumber;
      if (!Number.isInteger(from)) throw new GameError('This game has already moved on.');
      if (room.game.phase !== 'reveal') throw new GameError('Wait for this question to close first.');
      await submit(room, { type: 'advanced', fromQuestion: from });
      return {};
    });

    on(socket, 'player:answer', async ({ choice }) => {
      if (socket.data.role !== 'player') throw new GameError('Join the game to answer.');
      const room = currentRoom(socket);
      // Timing isn't checked here: the log's clock decides that when the answer comes back.
      room.game.checkAnswer(socket.data.playerId, choice, room.game.openedAt);
      await submit(room, { type: 'answered', playerId: socket.data.playerId, choice });
      return {};
    });

    socket.on('disconnect', () => detach(socket));
  });

  const cleanup = setInterval(() => {
    for (const [code, room] of rooms) {
      if (room.sockets.size === 0 && Date.now() - room.lastActivity > IDLE_ROOM_MS) {
        clearTimeout(room.timer);
        clearTimeout(room.flushTimer);
        log.unwatch(code);
        rooms.delete(code);
      }
    }
  }, 10 * 60 * 1000);
  cleanup.unref();

  return {
    httpServer,
    async close() {
      clearInterval(cleanup);
      clearInterval(limiterSweep);
      clearInterval(refusalFlush);
      for (const room of rooms.values()) {
        clearTimeout(room.timer);
        clearTimeout(room.flushTimer);
      }
      await io.close();
    },
  };
}
