import { randomInt, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from 'socket.io';
import { Game, GameError } from './game.js';
import { findQuiz, listQuizzes } from './quizzes.js';

// Networking layer: connects browsers to games.
// KNOWN LIMIT (stage 1): all games live in this one process's memory. A restart
// loses every game, and a second server couldn't see them. Stage 2 fixes this.

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // No look-alikes such as O/0 or I/1.
const IDLE_ROOM_MS = 2 * 60 * 60 * 1000;

export function createApp({ questionMs = 20000 } = {}) {
  const app = express();
  const httpServer = createServer(app);
  const io = new Server(httpServer);
  const rooms = new Map(); // code -> { game, hostToken, sockets, timer, lastActivity }

  app.get('/health', (_req, res) => res.json({ status: 'ok', rooms: rooms.size }));
  app.get('/api/quizzes', (_req, res) => res.json(listQuizzes()));

  const clientDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../client/dist');
  if (existsSync(clientDist)) app.use(express.static(clientDist));

  function newCode() {
    for (;;) {
      const code = Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
      if (!rooms.has(code)) return code;
    }
  }

  function getRoom(code) {
    const room = typeof code === 'string' ? rooms.get(code.trim().toUpperCase()) : undefined;
    if (!room) throw new GameError('No game found with that code. Check it and try again.');
    return room;
  }

  // Each person gets their own view, so private details never reach anyone else.
  function broadcast(room) {
    room.lastActivity = Date.now();
    for (const socket of room.sockets) {
      socket.emit(
        'state',
        socket.data.role === 'host' ? room.game.hostView() : room.game.playerView(socket.data.playerId),
      );
    }
  }

  function closeQuestion(room) {
    clearTimeout(room.timer);
    if (room.game.closeQuestion()) broadcast(room);
  }

  function scheduleClose(room) {
    clearTimeout(room.timer);
    room.timer = setTimeout(() => closeQuestion(room), room.game.questionMs);
  }

  function closeIfEveryoneAnswered(room) {
    if (room.game.phase === 'question' && room.game.everyoneConnectedAnswered()) closeQuestion(room);
  }

  function attach(socket, room, role, playerId) {
    detach(socket);
    socket.data = { code: room.game.code, role, playerId };
    room.sockets.add(socket);
    if (role === 'player') room.game.players.get(playerId).connections += 1;
  }

  function detach(socket) {
    const room = rooms.get(socket.data.code);
    if (!room) return;
    room.sockets.delete(socket);
    if (socket.data.role === 'player') {
      const player = room.game.players.get(socket.data.playerId);
      if (player) player.connections -= 1;
      closeIfEveryoneAnswered(room);
      broadcast(room);
    }
    socket.data = {};
  }

  function requireHost(socket) {
    if (socket.data.role !== 'host') throw new GameError('Only the host can do that.');
    return rooms.get(socket.data.code);
  }

  // Every event replies { ok: true, ... } or { ok: false, error }. Only messages
  // written for users are sent back; unexpected errors stay in the server log.
  function on(socket, event, handler) {
    socket.on(event, (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        const input = payload && typeof payload === 'object' ? payload : {};
        reply({ ok: true, ...handler(input) });
      } catch (error) {
        if (error instanceof GameError) return reply({ ok: false, error: error.message });
        console.error(`Error handling ${event}:`, error);
        reply({ ok: false, error: 'The server hit a problem. Try again.' });
      }
    });
  }

  io.on('connection', (socket) => {
    on(socket, 'host:create', ({ quizId }) => {
      const quiz = findQuiz(quizId);
      if (!quiz) throw new GameError('Choose a quiz to host.');
      const code = newCode();
      const hostToken = randomUUID();
      const room = {
        game: new Game({ code, quiz, questionMs }),
        hostToken,
        sockets: new Set(),
        timer: null,
        lastActivity: Date.now(),
      };
      rooms.set(code, room);
      attach(socket, room, 'host');
      broadcast(room);
      return { code, token: hostToken, role: 'host' };
    });

    on(socket, 'player:join', ({ code, name }) => {
      const room = getRoom(code);
      const player = room.game.addPlayer(name);
      attach(socket, room, 'player', player.id);
      broadcast(room);
      return { code: room.game.code, token: player.token, role: 'player' };
    });

    // Puts a returning browser back in its game after a refresh or lost connection.
    on(socket, 'session:resume', ({ code, token }) => {
      const room = getRoom(code);
      if (token === room.hostToken) {
        attach(socket, room, 'host');
      } else {
        const player = typeof token === 'string' ? room.game.findPlayerByToken(token) : undefined;
        if (!player) throw new GameError('This session has ended.');
        attach(socket, room, 'player', player.id);
      }
      broadcast(room);
      return { role: socket.data.role };
    });

    on(socket, 'host:start', () => {
      const room = requireHost(socket);
      room.game.start();
      scheduleClose(room);
      broadcast(room);
      return {};
    });

    on(socket, 'host:next', () => {
      const room = requireHost(socket);
      room.game.advance();
      if (room.game.phase === 'question') scheduleClose(room);
      broadcast(room);
      return {};
    });

    on(socket, 'player:answer', ({ choice }) => {
      if (socket.data.role !== 'player') throw new GameError('Join the game to answer.');
      const room = rooms.get(socket.data.code);
      room.game.submitAnswer(socket.data.playerId, choice);
      broadcast(room);
      closeIfEveryoneAnswered(room);
      return {};
    });

    socket.on('disconnect', () => detach(socket));
  });

  const cleanup = setInterval(() => {
    for (const [code, room] of rooms) {
      if (Date.now() - room.lastActivity > IDLE_ROOM_MS) {
        clearTimeout(room.timer);
        rooms.delete(code);
      }
    }
  }, 10 * 60 * 1000);
  cleanup.unref();

  return {
    httpServer,
    async close() {
      clearInterval(cleanup);
      for (const room of rooms.values()) clearTimeout(room.timer);
      await io.close();
    },
  };
}
