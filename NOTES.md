# Project notes

Read this first at the start of each session. Update it at the end.

## Goal

Finish working code for QuizArena and Security Sentinel in a GitHub repo.

Not part of this project: public deployment and recommender demos. Everything runs on one computer.

| Stage | What it adds | Status |
| --- | --- | --- |
| 1. Core game | Rooms, live scoring and a leaderboard on one server | Built and tested on Linux. Not yet run on a Windows computer. |
| 2. Scale and recovery | Docker Compose with several servers, an event log, load and crash tests | Not started |
| 3. Security audit | Attack the app, fix what's found, write a short report | Not started |
| 4. Detection rules | About five rules that catch those attacks in the logs | Not started |
| 5. AI alert explanations | Summary, severity and suggested fix for each alert | Not started |

## Decisions

- React and Node.js.
- Socket.IO for live connections.
- Games start from a saved question bank, so the core doesn't depend on a paid AI service.
- Stage 2 event log: Redis Streams rather than a custom-built log.
- The project lives on the F drive at `F:\QuizArena`.

## Known limits of stage 1

These are expected for now. Don't describe them as solved.

- All games live in one server's memory. A restart loses them.
- A second server couldn't see the first server's games.
- It has not been load tested or tested on Windows.
- There is no database, so nothing is saved after a game ends.
- It has not had a security audit. For example, nothing limits how often someone can try game codes.
