import { randomInt, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from 'socket.io';
import { LogUnavailableError } from './eventLog.js';
import { Game, GameError, validateName } from './game.js';
import { findQuiz, listQuizzes } from './quizzes.js';

// Connects browsers to games. A server never changes a game directly. It writes
// each action to the event log, then applies events as it reads them back. Every
// server reads the same events in the same order, so they all reach the same state.

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // No look-alikes such as O/0 or I/1.
const COMMAND_TIMEOUT_MS = 5000;
const BROADCAST_INTERVAL_MS = 100;
const IDLE_ROOM_MS = 2 * 60 * 60 * 1000;
const CLOSE_JITTER_MS = 40;

export function createApp({ log, questionMs = 20000, serverId = randomUUID().slice(0, 8), quizGenerator = null }) {
  const app = express();
  const httpServer = createServer(app);
  const io = new Server(httpServer);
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
    if (!code) throw new GameError('No game found with that code. Check it and try again.');
    if (rooms.has(code)) return rooms.get(code);
    if (!loading.has(code)) {
      loading.set(
        code,
        (async () => {
          const entries = await log.load(code);
          if (entries.length === 0) throw new GameError('No game found with that code. Check it and try again.');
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
  function on(socket, event, handler) {
    socket.on(event, async (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        const input = payload && typeof payload === 'object' ? payload : {};
        reply({ ok: true, ...(await handler(input)) });
      } catch (error) {
        if (error instanceof GameError) return reply({ ok: false, error: error.message });
        if (error instanceof LogUnavailableError) {
          return reply({ ok: false, error: 'The game service is unavailable right now. Try again in a moment.' });
        }
        console.error(`Error handling ${event}:`, error);
        reply({ ok: false, error: 'The server hit a problem. Try again.' });
      }
    });
  }

  io.on('connection', (socket) => {
    on(socket, 'host:create', async ({ quizId, topic }) => {
      let quiz;
      if (topic !== undefined) {
        if (!quizGenerator) throw new GameError('AI quizzes are turned off on this server. Choose a saved quiz.');
        quiz = await quizGenerator.generate(topic, socket.id);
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
    });

    on(socket, 'player:join', async ({ code, name }) => {
      const room = await getRoom(code);
      const cleanName = validateName(name);
      const id = randomUUID();
      const token = randomUUID();
      await submit(room, { type: 'joined', id, token, name: cleanName });
      attach(socket, room, 'player', id);
      return { code: room.game.code, token, role: 'player' };
    });

    // Puts a returning browser back in its game, on whichever server it reached.
    on(socket, 'session:resume', async ({ code, token }) => {
      const room = await getRoom(code);
      if (typeof token === 'string' && token === room.hostToken) {
        attach(socket, room, 'host');
      } else {
        const player = typeof token === 'string' ? room.game.findPlayerByToken(token) : undefined;
        if (!player) throw new GameError('This session has ended.');
        attach(socket, room, 'player', player.id);
      }
      return { role: socket.data.role };
    });

    on(socket, 'host:start', async () => {
      await submit(requireHost(socket), { type: 'started' });
      return {};
    });

    on(socket, 'host:next', async ({ fromQuestion }) => {
      const room = requireHost(socket);
      await submit(room, { type: 'advanced', fromQuestion: fromQuestion ?? room.game.questionNumber });
      return {};
    });

    on(socket, 'player:answer', async ({ choice }) => {
      if (socket.data.role !== 'player') throw new GameError('Join the game to answer.');
      await submit(currentRoom(socket), { type: 'answered', playerId: socket.data.playerId, choice });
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
      for (const room of rooms.values()) {
        clearTimeout(room.timer);
        clearTimeout(room.flushTimer);
      }
      await io.close();
    },
  };
}
