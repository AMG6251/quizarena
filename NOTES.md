# Project notes

Read this first at the start of each session. Update it at the end.

## Goal

Finish working code for QuizArena and Security Sentinel in a GitHub repo.

Not part of this project: public deployment and recommender demos. Everything runs on one computer.

| Stage | What it adds | Status |
| --- | --- | --- |
| 1. Core game | Rooms, live scoring and a leaderboard | Done. Tests pass and a full game was played on a Windows computer (Nov 5, 2026). |
| 2. Scale and recovery | Several servers, an event log, a load balancer, load and crash tests | Done. Tested on Linux and on a Windows computer with Docker, including a real browser game surviving a server crash (Nov 5, 2026). Results in `docs/results.md`. |
| 3. Security audit | Attack the app, fix what's found, write a short report | Done (Nov 5, 2026). 10 problems found and fixed, each measured before and after. Report in `docs/security-audit.md`, attacks in `server/tools/attacks.js`. |
| 4. Detection rules | About five rules that catch those attacks in the logs | Done (Nov 5, 2026) in the separate `security-sentinel` repo: 6 rules, tested on real Docker logs. Building it found 2 more problems in QuizArena (findings 11 and 12 in `docs/security-audit.md`), both fixed here. |
| 5. AI alert explanations | Summary, severity and suggested fix for each alert | Done (Nov 5, 2026) in `security-sentinel` as `--explain`. A real run was reviewed and saved there as `samples/attack-run-report.md`. |

## Decisions

- React and Node.js.
- Socket.IO for live connections.
- Games start from a saved question bank, so the core doesn't depend on a paid AI service.
- AI quizzes (added Nov 5, 2026) are optional and only appear when `ANTHROPIC_API_KEY` is set. The generated quiz is stored in the `created` event so it survives a server crash. Uses Claude Opus 5.5 with structured output, and a fallback model if a safety check declines a topic. The AI quiz request has a per-host cooldown and a daily cap, because each call costs money. Look at this again in the Stage 3 audit.
- AI quizzes also run for free through an AI router (Nov 5, 2026): with `ANTHROPIC_BASE_URL` set, the server asks for JSON in words and checks it, and `AI_MODEL` picks the router's model. Every quiz shows which model wrote it.
- Stage 2 event log: Redis Streams rather than a custom-built log.
- Stage 3: requests are checked before they're written to the log, limits per address are set at the load balancer, and every protection writes a `{"log":"security"...}` JSON line that Stage 4 will read.
- Stage 4 and 5 (Security Sentinel) live in a separate repo, `security-sentinel` at `F:\SecuritySentinel`. Fixes to QuizArena that it uncovers are made here.
- Behind the balancer, servers learn real client addresses through the PROXY protocol (`TRUST_PROXY_PROTOCOL=1`), which is only safe because the servers' ports aren't published.
- The project lives on the F drive at `F:\QuizArena`.

## Known limits

These are real and not solved. See `docs/results.md` and `docs/security-audit.md` for the evidence.

- Redis is a single point of failure. While it's down, no game can move forward.
- Answers sent while Redis is down aren't queued, and a long outage can use up a question's time.
- Every server processes every event, so more servers didn't speed up answers in my tests on one machine, on 2 cores or on 6.
- It has only been tested on one computer, with no real network between the parts.
- The Redis outage test has only been run on Linux.
- Redis has no password. Anything on this computer can read every game, including answers and tokens.
- In the local Docker setup every player appears to come from one address, so the balancer's connection limit applies to all of them together.
- The AI quiz daily limit is counted per server, so three servers allow three times as many.
