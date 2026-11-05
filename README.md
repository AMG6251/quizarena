# QuizArena

A live quiz game. A host shows questions on a big screen, players answer on their phones, and the leaderboard updates after every question.

It runs either on one server with no setup, or on several servers that share one event log, so a game survives a server crash.

## Run it

You need [Node.js](https://nodejs.org) version 20 or newer.

```
npm install
npm run build
npm start
```

Open http://localhost:3000 in one window and create a game. Open a private window, or another browser, and join with the game code.

### AI quizzes (optional)

If the `ANTHROPIC_API_KEY` environment variable is set, hosts can also choose "Any topic, written by AI", type a topic, and Claude writes an 8-question quiz. Without a key, that option is hidden and the saved quizzes work as normal. The server allows one per host every 15 seconds and 50 a day (change it with `AI_DAILY_LIMIT`).

It works two ways:

- **Straight to Anthropic** (the default): the model is Claude Opus 5.5, and each quiz costs a few cents.
- **Through an AI router**, such as OmniRoute or LiteLLM, which can be free: set `ANTHROPIC_BASE_URL` to the router (for example `http://localhost:4000`) and `AI_MODEL` to one of its models (for example `antigravity/claude-opus-4-6-thinking`). Routers don't always support structured output, so the server asks for the quiz as JSON in words, checks it against the same shape and question checks, and asks once more if it doesn't fit.

Routers can hand a request to a different model than the one named, so every AI quiz records which model actually wrote it. The lobby shows "Questions written by AI (model name). Answers may occasionally be wrong." to the host and every player.

On November 5, 2026, an 8-question quiz on "the solar system" was written for free through OmniRoute by Claude Opus 4.6 in about 30 seconds. All 8 answers were checked by hand and were correct, and the correct answers were spread across positions A to D.

### Security settings

Each server allows 20 open connections and 120 new connections a minute from one address. Raise the first with `MAX_CONNECTIONS_PER_IP` if many players share one network, or set it to `0` to turn both limits off. Browsers may only connect from a page on the same site. Add other sites with `ALLOWED_ORIGINS`, separated by commas (the development server on port 5173 is allowed by default). When a protection is triggered, the server writes a line of JSON starting with `{"log":"security"` to its output. The separate [Security Sentinel](https://github.com/AMG6251/security-sentinel) project reads these lines and raises alerts.

Behind the load balancer, the servers learn each client's real address from the balancer through the PROXY protocol. The Docker setup turns this on with `PROXY_PROTOCOL=1` on the balancer and `TRUST_PROXY_PROTOCOL=1` on the servers. Only set the second one on servers that the balancer alone can reach.

To work on the code, run `npm run dev:server` and `npm run dev:client` in two terminals, then open http://localhost:5173.

Run the tests with `npm test`.

### Run several servers

You need [Docker Desktop](https://www.docker.com/products/docker-desktop/).

```
docker compose up --build
```

This starts three game servers, Redis and a load balancer on http://localhost:3000. To crash a server during a game, run `docker compose kill server1` in another terminal.

### Run the experiments

Start Redis with `docker compose up -d redis`, then:

```
npm run test:crash
npm run test:load -- --players=500 --servers=2
```

`docs/results.md` records the measured results and what they do and don't show.

## How a game works

1. The host creates a game and gets a six-character code.
2. Players join with the code and a name.
3. The host starts the game. Each question stays open for 20 seconds, or until every player has answered.
4. A correct answer earns 500 points, plus up to 500 more for speed. A wrong answer earns nothing.
5. The correct answer and leaderboard appear, then the host moves on.

## How the code is organized

| File | What it does |
| --- | --- |
| `server/src/game.js` | The rules: joining, timing, scoring, ranking and what each person may see. It has no networking, so it's easy to test. |
| `server/src/eventLog.js` | Stores each game as an ordered list of events, in Redis or in memory. |
| `server/src/server.js` | Connects browsers to games, writes their actions to the log, and applies events as they come back. |
| `server/src/balancer.js` | A small load balancer that skips servers that have crashed. |
| `server/tools/` | The load, crash and Redis failure experiments. |
| `server/src/quizzes.js` | The saved questions. |
| `server/src/aiQuiz.js` | Optional AI quizzes: asks Claude for a quiz, checks every question, shuffles the choices and limits how often it's used. |
| `server/test/aiQuiz.test.js` | Tests AI quizzes with a fake AI client, so no key or money is needed. |
| `server/src/security.js` | Rate limits, the allowed-origin check, security headers and security event logging. |
| `server/tools/attacks.js` | The Stage 3 attacks. Run `node server/tools/attacks.js` to see what each one achieves. |
| `server/test/security.test.js` | Checks every fix from the security audit. |
| `docs/security-audit.md` | The security audit: what was attacked, what got through, and how it was fixed. |
| `server/test/game.test.js` | Tests the rules alone. |
| `server/test/live.test.js` | Tests real connections to a running server. |
| `server/test/cluster.test.js` | Tests two servers sharing Redis. Skipped unless `REDIS_URL` is set. |
| `client/src/useGame.js` | Holds the live connection and rejoins after a refresh. |
| `client/src/App.jsx` | All the screens. |

## Design decisions to be able to explain

- **Servers share an ordered event log.** A server never changes a game directly. It writes each action to the log, and every server applies the same events in the same order, so they reach the same state.
- **A crash loses nothing that was accepted.** A server's game state can be rebuilt from the log, so players simply reconnect to another server.
- **The server decides everything.** The browser's clock and score are never trusted, so a player can't simply claim more time or points. All timing comes from the log's single clock.
- **The correct answer stays on the server until the question closes.** Players can't find it by reading network traffic. A test checks this.
- **AI output is treated as untrusted input.** Claude must return a fixed JSON shape, and the server still checks every question (4 different choices, one valid answer, length limits) and drops bad ones. The whole quiz is saved in the game's first event, so any server can rebuild the game after a crash.
- **Requests are checked before they reach the log.** The log is the source of truth, but a request that can never count, such as a second answer, is refused before it's written, so nobody can fill the log every server has to replay. The game still checks everything again when the event comes back. See `docs/security-audit.md`.
- **Servers know who they're talking to, even behind the balancer.** The balancer passes each client's real address to the servers with the PROXY protocol, so limits per address and security logs name the real client rather than the balancer.
- **Each person gets their own view of the game.** A player's secret reconnection token never reaches anyone else.

See `NOTES.md` for progress, known limits and next steps.
