# QuizArena

A live quiz game. A host shows questions on a big screen, players answer on their phones, and the leaderboard updates after every question.

It runs on one server with no setup, or on several servers that share one event log, so a game survives a server crash. It has been attacked on purpose and hardened (see the [security audit](docs/security-audit.md)), and its security logs feed a separate detection tool, [Security Sentinel](https://github.com/AMG6251/security-sentinel).

**Contents:** [At a glance](#at-a-glance) · [How a game works](#how-a-game-works) · [How an answer travels](#how-an-answer-travels) · [Surviving a crash](#surviving-a-crash) · [Run it](#run-it) · [AI quizzes](#ai-quizzes-optional) · [Security](#security) · [How the code is organized](#how-the-code-is-organized) · [Design decisions](#design-decisions)

## At a glance

```mermaid
flowchart TB
    host["Host's screen<br/>(browser)"]
    players["Players' phones<br/>(browsers)"]
    lb["Load balancer<br/>skips crashed servers,<br/>limits connections per address"]
    subgraph servers["Game servers (3 in the Docker setup)"]
        direction LR
        s1["Server 1"]
        s2["Server 2"]
        s3["Server 3"]
    end
    redis[("Redis<br/>event log:<br/>one ordered list<br/>of events per game")]
    ai["AI service (optional)<br/>Anthropic or an AI router"]
    sentinel["Security Sentinel<br/>(separate project)"]

    host -- WebSocket --> lb
    players -- WebSocket --> lb
    lb -- "each connection to the next server,<br/>with the client's real address" --> servers
    servers -- "write events,<br/>read them back in order" --> redis
    servers -. "AI-written quizzes" .-> ai
    servers -. "security log lines" .-> sentinel
```

- **Browsers** connect over WebSockets (Socket.IO) to one address. The **load balancer** hands each new connection to the next healthy server.
- **No server owns a game.** Every action is written to the game's **event log** in Redis, and every server reads the same events back in the same order, so all servers agree on the game.
- With no Redis, one server keeps the log in memory. That's what plain `npm start` runs.

## How a game works

1. The host creates a game and gets a six-character code.
2. Players join with the code and a name.
3. The host starts the game. Each question stays open for 20 seconds, or until every player has answered.
4. A correct answer earns 500 points, plus up to 500 more for speed. A wrong answer earns nothing.
5. The correct answer and leaderboard appear, then the host moves on.

```mermaid
stateDiagram-v2
    [*] --> Lobby: host creates a game
    Lobby --> Question: host starts (at least one player)
    Question --> Reveal: 20 seconds pass, or everyone has answered
    Reveal --> Question: host moves on
    Reveal --> Finished: after the last question
    Finished --> [*]
```

Players can only join in the lobby. The correct answer is only sent to browsers in the reveal, so it can't be read from network traffic while the question is open.

## How an answer travels

```mermaid
sequenceDiagram
    autonumber
    participant P as Player's phone
    participant A as Server A<br/>(the player's)
    participant R as Redis event log
    participant B as Servers B and C

    P->>A: answer "B"
    A->>A: check it can count:<br/>in this game, question open,<br/>not answered yet, real choice
    A->>R: append event "answered B"
    R-->>A: event, stamped with the log's time
    R-->>B: the same event
    A->>A: apply it: score by the log's time
    B->>B: apply it the same way
    A-->>P: answer accepted
    A-->>P: new scores (sent to everyone, at most every 100 ms)
```

Two things make this safe:
- **Invalid requests never reach the log.** A second answer or a made-up choice is refused at step 2, so nobody can flood the log that every server replays. (Before the security audit, the check happened only after writing. 200 junk answers added 9.8 MB.)
- **Time comes from the log, not the browser.** Scores use the time the log accepted the event, so a player can't claim to have answered faster.

## Surviving a crash

```mermaid
sequenceDiagram
    participant P as Player's phone
    participant LB as Load balancer
    participant S1 as Server 1
    participant S3 as Server 3
    participant R as Redis event log

    P->>S1: playing the game
    Note over S1: Server 1 crashes
    S1--xP: connection drops
    P->>LB: reconnect (automatic)
    LB->>S3: next healthy server
    P->>S3: resume with my secret token
    S3->>R: load every event for this game
    R-->>S3: the full history
    S3->>S3: replay it: same scores, same question
    S3-->>P: you're back, nothing lost
```

In the crash tests, 21 of 60 players lost their connection and were back in about a quarter of a second, with every accepted answer kept. A browser game also survived `docker compose kill server1` mid-question. See [`docs/results.md`](docs/results.md).

## Run it

You need [Node.js](https://nodejs.org) version 20 or newer.

```
npm install
npm run build
npm start
```

Open http://localhost:3000 in one window and create a game. Open a private window, or another browser, and join with the game code.

To work on the code, run `npm run dev:server` and `npm run dev:client` in two terminals, then open http://localhost:5173. Run the tests with `npm test`.

### Run several servers

You need [Docker Desktop](https://www.docker.com/products/docker-desktop/).

```
docker compose up --build
```

This starts three game servers, Redis and the load balancer on http://localhost:3000. To crash a server during a game, run `docker compose kill server1` in another terminal.

### Run the experiments

Start Redis with `docker compose up -d redis`, then:

```
npm run test:crash
npm run test:load -- --players=500 --servers=2
node server/tools/attacks.js
```

[`docs/results.md`](docs/results.md) records the crash and load results and what they do and don't show. `attacks.js` runs the security audit's attacks.

## AI quizzes (optional)

If the `ANTHROPIC_API_KEY` environment variable is set, hosts can also choose "Any topic, written by AI", type a topic, and get an 8-question quiz. Without a key, that option is hidden and the saved quizzes work as normal.

```mermaid
flowchart TB
    topic["Host types a topic"] --> limits{"Within limits?<br/>15 s per host,<br/>50 a day"}
    limits -- no --> refuse["Refused with a<br/>clear message"]
    limits -- yes --> ask["Ask the AI for<br/>8 questions as JSON"]
    ask --> check{"Right shape?<br/>4 different choices,<br/>one valid answer"}
    check -- "no, first time" --> ask
    check -- "no, twice" --> refuse
    check -- yes --> shuffle["Drop bad questions,<br/>shuffle the choices"]
    shuffle --> save["Save the whole quiz in<br/>the game's first event"]
    save --> lobby["Lobby shows<br/>'Questions written by AI (model)'"]
```

It works two ways:

- **Straight to Anthropic** (the default): the model is Claude Opus 5.5, and each quiz costs a few cents.
- **Through an AI router**, such as OmniRoute or LiteLLM, which can be free: set `ANTHROPIC_BASE_URL` to the router (for example `http://localhost:4000`) and `AI_MODEL` to one of its models (for example `antigravity/claude-opus-4-6-thinking`). Routers don't always support structured output, so the server asks for JSON in words and checks it against the same rules.

Routers can hand a request to a different model than the one named, so every AI quiz records which model actually wrote it, and the lobby shows that to everyone, with a note that answers may occasionally be wrong. The server allows one quiz per host every 15 seconds and 50 a day (change it with `AI_DAILY_LIMIT`).

In a real test, Claude Opus 4.6 wrote an 8-question quiz on "the solar system" through a router in about 30 seconds. All 8 answers were checked by hand and were correct.

## Security

The game was attacked on purpose with 13 scripted attacks, and 12 problems were found and fixed. Each one was measured before and after. The full report is [`docs/security-audit.md`](docs/security-audit.md).

```mermaid
flowchart TB
    attacker["A browser or a script"] --> lb
    subgraph lb["Load balancer"]
        l1["50 open and 120 new<br/>connections a minute<br/>per address"]
    end
    lb --> srv
    subgraph srv["Game server"]
        direction TB
        s1["Only pages from this site,<br/>messages up to 16 KB"]
        s2["20 open and 120 new<br/>connections a minute per address"]
        s3["10 requests a second per connection,<br/>5 joins and 3 new games a minute"]
        s4["10 wrong game codes,<br/>then the connection is closed"]
        s5["Every request checked<br/>before it's written to the log"]
        s1 --> s2 --> s3 --> s4 --> s5
    end
    srv --> log[("Event log")]
    srv -. "each refusal writes a<br/>security log line" .-> out["Server output,<br/>read by Security Sentinel"]
```

| Before the audit | After |
| --- | --- |
| About 14,000 game-code guesses a second | About 1,400 a minute at most |
| 300 fake players from one connection | 5 a minute |
| 200 invalid answers added 9.8 MB to the log | Nothing added |
| Any website could open a game connection | Refused |

### Security settings

- Each server allows 20 open connections and 120 new connections a minute from one address. Raise the first with `MAX_CONNECTIONS_PER_IP` if many players share one network, or set it to `0` to turn both limits off.
- Browsers may only connect from a page on the same site. Add other sites with `ALLOWED_ORIGINS`, separated by commas (the development server on port 5173 is allowed by default).
- Behind the load balancer, servers learn each client's real address through the PROXY protocol. The Docker setup turns this on with `PROXY_PROTOCOL=1` on the balancer and `TRUST_PROXY_PROTOCOL=1` on the servers. Only set the second one on servers that the balancer alone can reach.
- When a protection is triggered, the server writes a line of JSON starting with `{"log":"security"` to its output.

## How the code is organized

**Server** (`server/src/`)

| File | What it does |
| --- | --- |
| `game.js` | The rules: joining, timing, scoring, ranking and what each person may see. It has no networking, so it's easy to test. |
| `server.js` | Connects browsers to games, checks each request, writes it to the log, and applies events as they come back. |
| `eventLog.js` | Stores each game as an ordered list of events, in Redis or in memory. |
| `balancer.js` | The load balancer: skips crashed servers, limits connections per address, and passes on real client addresses. |
| `security.js` | Rate limits, the allowed-origin check, the PROXY protocol, security headers and security log lines. |
| `aiQuiz.js` | Optional AI quizzes: asks for a quiz, checks every question, shuffles the choices and limits how often it's used. |
| `quizzes.js` | The saved questions. |
| `index.js` | Starts a server with settings from environment variables. |

**Browser** (`client/src/`)

| File | What it does |
| --- | --- |
| `App.jsx` | All the screens: home, host and player. |
| `useGame.js` | Holds the live connection and rejoins after a page refresh. |

**Tests** (`server/test/`, run with `npm test`)

| File | What it checks |
| --- | --- |
| `game.test.js` | The rules alone. |
| `live.test.js` | Real connections to a running server. |
| `security.test.js` | Every fix from the security audit. |
| `aiQuiz.test.js` | AI quizzes, with a fake AI client, so no key or money is needed. |
| `cluster.test.js` | Two servers sharing Redis. Skipped unless `REDIS_URL` is set. |

**Experiments** (`server/tools/`): `crash.js`, `load.js` and `redis-outage.js` produce the numbers in [`docs/results.md`](docs/results.md), and `attacks.js` runs the security audit's attacks.

## Design decisions

- **Servers share an ordered event log.** A server never changes a game directly. It writes each action to the log, and every server applies the same events in the same order, so they reach the same state.
- **A crash loses nothing that was accepted.** A server's game state can be rebuilt from the log, so players simply reconnect to another server.
- **The server decides everything.** The browser's clock and score are never trusted, so a player can't simply claim more time or points. All timing comes from the log's single clock.
- **The correct answer stays on the server until the question closes.** Players can't find it by reading network traffic. A test checks this.
- **Requests are checked before they reach the log.** The log is the source of truth, but a request that can never count is refused before it's written. The game still checks everything again when the event comes back.
- **Servers know who they're talking to, even behind the balancer.** The PROXY protocol passes each client's real address, so limits and security logs name the real client rather than the balancer.
- **AI output is treated as untrusted input.** Every AI-written question is checked, and the whole quiz is saved in the game's first event, so any server can rebuild the game after a crash.
- **Each person gets their own view of the game.** A player's secret reconnection token never reaches anyone else.

See [`NOTES.md`](NOTES.md) for progress and known limits.
