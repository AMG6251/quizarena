# Test results

Measured on November 5, 2026, on a 2-core Linux machine with 7 GB of memory. The servers, Redis, the load balancer and the simulated players all ran on that one machine, so there was no real network between them. These results show how the design behaves. They don't predict performance in production.

## Stage 1 on two servers: why the event log was needed

Each stage 1 server kept games in its own memory. With two servers behind the load balancer, 40 players tried to join one game.

| Join attempts | Joined | Failed |
| ---: | ---: | ---: |
| 40 | 20 | 20 |

The failed players saw "No game found", because the balancer had sent them to the server that didn't have the game.

## Crashing a server during a game

Three servers and 60 simulated players, with one server force-killed during question 2. Run three times with `npm run test:crash`.

| Run | Connections lost | Median time to reconnect | Slowest reconnect | Answers accepted | Players who finished | Servers agreed on scores |
| ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 21 | 181 ms | 297 ms | 300 of 300 | 60 of 60 | Yes |
| 2 | 21 | 178 ms | 261 ms | 300 of 300 | 60 of 60 | Yes |
| 3 | 21 | 157 ms | 301 ms | 300 of 300 | 60 of 60 | Yes |

Score agreement was checked on the two surviving servers and on a new server started after the game, which rebuilt it from the log alone.

The simulated players retry after 200 ms and have no network delay, so real browsers would take longer to reconnect.

## Load

One game of 5 questions, with every player answering within two seconds of each question opening. Run with `npm run test:load`.

| Players | Servers | Answers accepted | Median answer time | 95th percentile | 99th percentile | Slowest |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 2 | 500 of 500 | 1 ms | 3 ms | 6 ms | 13 ms |
| 500 | 2 | 2,500 of 2,500 | 1 ms | 17 ms | 27 ms | 56 ms |
| 1,000 | 2 | 5,000 of 5,000 | 2 ms | 42 ms | 56 ms | 92 ms |
| 2,000 | 2 | 10,000 of 10,000 | 11 ms | 80 ms | 99 ms | 141 ms |
| 1,000 | 1 | 5,000 of 5,000 | 1 ms | 43 ms | 53 ms | 71 ms |
| 1,000 | 3 | 5,000 of 5,000 | 3 ms | 46 ms | 57 ms | 102 ms |

**Limit found:** going from 1 server to 3 didn't make answers faster. Every server processes every event in a game, and all of them shared the same two cores here. More servers help the game survive a crash, but this test doesn't show that they add speed.

The test stops at 2,000 players because that's the game's player limit, so it didn't find the point where the system breaks.

## Stopping Redis during a game

Two servers and 30 simulated players, with a question time of 5 seconds. Half of the players answered before the outage, and half tried during it. Run with `node tools/redis-outage.js`, which needs `redis-server` installed locally.

| Outage | Redis saves to disk | Second-question answers accepted | Question closed after | Game rebuilt by a new server |
| --- | --- | ---: | ---: | --- |
| 3 seconds | Yes | 30 of 30 | 3.8 s | Yes, with matching scores |
| 12 seconds | Yes | 15 of 30 | 13.7 s | Yes, with matching scores |
| 3 seconds | No | 30 of 30 | 3.8 s | No |

**Limits found:**

- **Redis is a single point of failure.** While it's down, nobody can answer and no question can close, because every change goes through it.
- **A long outage takes time from players.** In the 12-second outage, the 15 players who tried to answer during it were never accepted, even though it wasn't their fault.
- **Without saved data, servers and the log disagree.** Running servers keep showing the game from memory, while a new server can't rebuild it. This test also exposed a bug: rejoining gave a vague error. It now gives a clear message. The Docker setup turns saving on.

## Rerun on Windows with Docker

Measured on November 5, 2026, on a Windows 10 computer (AMD Ryzen 5 5600X, 6 cores, 16 GB of memory) with Docker Desktop. Redis ran in Docker, and the test servers and simulated players ran directly on Windows.

### The Docker setup

`docker compose up --build` started three game servers, Redis and the load balancer. A real browser game was played through the balancer on http://localhost:3000. The host and the player were connected to server1 and server2. During question 1, server1 was killed with `docker compose kill server1`. The browser that was on server1 reconnected on its own to server3, which had never seen the game and rebuilt it from the log. The player then answered, scored, and the host saw the answer and the leaderboard.

### Crashing a server during a game

| Run | Connections lost | Median time to reconnect | Slowest reconnect | Answers accepted | Players who finished | Servers agreed on scores |
| ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 21 | 231 ms | 307 ms | 300 of 300 | 60 of 60 | Yes |
| 2 | 21 | 216 ms | 295 ms | 300 of 300 | 60 of 60 | Yes |
| 3 | 21 | 243 ms | 306 ms | 300 of 300 | 60 of 60 | Yes |

### Load

| Players | Servers | Answers accepted | Median answer time | 95th percentile | 99th percentile | Slowest |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 2 | 500 of 500 | 2 ms | 5 ms | 6 ms | 8 ms |
| 500 | 2 | 2,500 of 2,500 | 2 ms | 17 ms | 20 ms | 32 ms |
| 1,000 | 2 | 5,000 of 5,000 | 2 ms | 34 ms | 38 ms | 54 ms |
| 2,000 | 2 | 10,000 of 10,000 | 28 ms | 75 ms | 87 ms | 108 ms |
| 1,000 | 1 | 5,000 of 5,000 | 2 ms | 35 ms | 40 ms | 51 ms |
| 1,000 | 3 | 5,000 of 5,000 | 2 ms | 32 ms | 38 ms | 49 ms |

**Same limit as on Linux:** even with 6 cores instead of 2, going from 1 server to 3 didn't make answers faster. That supports the explanation that every server processes every event, rather than the Linux result being caused by a lack of cores.

The Redis outage test wasn't rerun, because it needs `redis-server` installed directly on the computer.

## Not tested

- A real network between machines, or several machines
- A power failure, which could lose up to the last second of Redis data
- The Redis outage test on Windows
- Deliberate attacks, which come in stage 3
