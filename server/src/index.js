import { QuizGenerator } from './aiQuiz.js';
import { MemoryEventLog, RedisEventLog } from './eventLog.js';
import { createApp } from './server.js';

const port = Number(process.env.PORT) || 3000;
const questionMs = Number(process.env.QUESTION_MS) || 20000;
const redisUrl = process.env.REDIS_URL;

// With REDIS_URL set, several servers can share games. Without it, the game runs
// on this one server, and restarting it loses every game.
const log = redisUrl ? await new RedisEventLog(redisUrl).connect() : new MemoryEventLog();

// AI quizzes are optional. Without a key, hosts choose from the saved quizzes.
const quizGenerator = process.env.ANTHROPIC_API_KEY
  ? new QuizGenerator({ dailyLimit: Number(process.env.AI_DAILY_LIMIT) || 50 })
  : null;

createApp({ log, questionMs, serverId: process.env.SERVER_ID, quizGenerator }).httpServer.listen(port, () => {
  const mode = redisUrl ? 'shared event log' : 'single server, games kept in memory';
  const ai = quizGenerator ? 'AI quizzes on' : 'AI quizzes off (no ANTHROPIC_API_KEY)';
  console.log(`QuizArena is running at http://localhost:${port} (${mode}, ${ai})`);
});
