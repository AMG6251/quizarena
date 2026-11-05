# QuizArena

A live quiz game. A host shows questions on a big screen, players answer on their phones, and the leaderboard updates after every question.

This is stage 1: the complete game running on one server.

## Run it

You need [Node.js](https://nodejs.org) version 20 or newer.

```
npm install
npm run build
npm start
```

Open http://localhost:3000 in one window and create a game. Open a private window, or another browser, and join with the game code.

To work on the code, run `npm run dev:server` and `npm run dev:client` in two terminals, then open http://localhost:5173.

Run the tests with `npm test`.

## How a game works

1. The host creates a game and gets a six-character code.
2. Players join with the code and a name.
3. The host starts the game. Each question stays open for 20 seconds, or until everyone connected has answered.
4. A correct answer earns 500 points, plus up to 500 more for speed. A wrong answer earns nothing.
5. The correct answer and leaderboard appear, then the host moves on.

## How the code is organized

| File | What it does |
| --- | --- |
| `server/src/game.js` | The rules: joining, timing, scoring, ranking and what each person may see. It has no networking, so it's easy to test. |
| `server/src/server.js` | Connects browsers to games through Socket.IO, and keeps each game's timer. |
| `server/src/quizzes.js` | The saved questions. |
| `server/test/game.test.js` | Tests the rules alone, using a fake clock. |
| `server/test/live.test.js` | Tests real connections to a running server. |
| `client/src/useGame.js` | Holds the live connection and rejoins after a refresh. |
| `client/src/App.jsx` | All the screens. |

## Three design decisions to be able to explain

- **The server decides everything.** The browser's clock and score are never trusted, so a player can't simply claim more time or points.
- **The correct answer stays on the server until the question closes.** Players can't find it by reading network traffic. A test checks this.
- **Each person gets their own view of the game.** A player's secret reconnection token never reaches anyone else.

See `NOTES.md` for progress, known limits and next steps.
