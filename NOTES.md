# Project notes

Read this first at the start of each session. Update it at the end.

## Goal

Finish working code for QuizArena and Security Sentinel in a GitHub repo.

Not part of this project: public deployment and recommender demos. Everything runs on one computer.

| Stage | What it adds | Status |
| --- | --- | --- |
| 1. Core game | Rooms, live scoring and a leaderboard | Built and tested on Linux. Not yet run on a Windows computer. |
| 2. Scale and recovery | Several servers, an event log, a load balancer, load and crash tests | Built and tested on Linux. Docker setup written but not yet run. Results in `docs/results.md`. |
| 3. Security audit | Attack the app, fix what's found, write a short report | Not started |
| 4. Detection rules | About five rules that catch those attacks in the logs | Not started |
| 5. AI alert explanations | Summary, severity and suggested fix for each alert | Not started |

## Decisions

- React and Node.js.
- Socket.IO for live connections.
- Games start from a saved question bank, so the core doesn't depend on a paid AI service.
- Stage 2 event log: Redis Streams rather than a custom-built log.
- The project lives on the F drive at `F:\QuizArena`.

## Known limits

These are real and not solved. See `docs/results.md` for the evidence.

- Redis is a single point of failure. While it's down, no game can move forward.
- Answers sent while Redis is down aren't queued, and a long outage can use up a question's time.
- Every server processes every event, so more servers didn't speed up answers in my tests on one machine.
- It has only been tested on one computer, with no real network between the parts.
- It has not been tested on Windows or with Docker.
- It has not had a security audit. For example, nothing limits how often someone can try game codes.
