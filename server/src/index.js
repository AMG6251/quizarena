import { QuizGenerator } from './aiQuiz.js';
import { MemoryEventLog, RedisEventLog } from './eventLog.js';
import { acceptProxyProtocol } from './security.js';
import { createApp } from './server.js';

const port = Number(process.env.PORT) || 3000;
const questionMs = Number(process.env.QUESTION_MS) || 20000;
const redisUrl = process.env.REDIS_URL;

// With REDIS_URL set, several servers can share games. Without it, the game runs
// on this one server, and restarting it loses every game.
const log = redisUrl ? await new RedisEventLog(redisUrl).connect() : new MemoryEventLog();

// AI quizzes are optional. Without a key, hosts choose from the saved quizzes.
// With ANTHROPIC_BASE_URL set, requests go to that AI router (such as OmniRoute)
// and AI_MODEL picks the model there, for example antigravity/claude-opus-4-6-thinking.
const quizGenerator = process.env.ANTHROPIC_API_KEY
  ? new QuizGenerator({ dailyLimit: Number(process.env.AI_DAILY_LIMIT) || 50, model: process.env.AI_MODEL || undefined })
  : null;

const security = {
  maxConnectionsPerIp: process.env.MAX_CONNECTIONS_PER_IP === undefined ? 20 : Number(process.env.MAX_CONNECTIONS_PER_IP),
  extraOrigins: (process.env.ALLOWED_ORIGINS ?? 'http://localhost:5173').split(',').filter(Boolean),
};

// Only set TRUST_PROXY_PROTOCOL when the server can be reached through the load
// balancer alone. The balancer then tells it each client's real address.
const behindBalancer = process.env.TRUST_PROXY_PROTOCOL === '1';

const { httpServer } = createApp({ log, questionMs, serverId: process.env.SERVER_ID, quizGenerator, security });
const listener = behindBalancer ? acceptProxyProtocol(httpServer) : httpServer;
listener.listen(port, () => {
  const mode = redisUrl ? 'shared event log' : 'single server, games kept in memory';
  const via = process.env.ANTHROPIC_BASE_URL ? ` through ${process.env.ANTHROPIC_BASE_URL}` : '';
  const ai = quizGenerator ? `AI quizzes on with ${quizGenerator.model}${via}` : 'AI quizzes off (no ANTHROPIC_API_KEY)';
  const proxy = behindBalancer ? ', real client addresses from the balancer' : '';
  console.log(`QuizArena is running at http://localhost:${port} (${mode}, ${ai}${proxy})`);
});
