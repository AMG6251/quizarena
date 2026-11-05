import { MemoryEventLog, RedisEventLog } from './eventLog.js';
import { createApp } from './server.js';

const port = Number(process.env.PORT) || 3000;
const questionMs = Number(process.env.QUESTION_MS) || 20000;
const redisUrl = process.env.REDIS_URL;

// With REDIS_URL set, several servers can share games. Without it, the game runs
// on this one server, and restarting it loses every game.
const log = redisUrl ? await new RedisEventLog(redisUrl).connect() : new MemoryEventLog();

createApp({ log, questionMs, serverId: process.env.SERVER_ID }).httpServer.listen(port, () => {
  const mode = redisUrl ? 'shared event log' : 'single server, games kept in memory';
  console.log(`QuizArena is running at http://localhost:${port} (${mode})`);
});
