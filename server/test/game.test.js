import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Game } from '../src/game.js';

const quiz = {
  id: 'test',
  title: 'Test quiz',
  questions: [
    { text: 'Q1', choices: ['a', 'b', 'c', 'd'], correctIndex: 1 },
    { text: 'Q2', choices: ['a', 'b', 'c', 'd'], correctIndex: 2 },
  ],
};

function newGame() {
  const clock = { time: 1000 };
  const game = new Game({ code: 'ABC234', quiz, questionMs: 10000, now: () => clock.time });
  return { game, clock };
}

test('rejects empty, overlong and duplicate names', () => {
  const { game } = newGame();
  game.addPlayer('Asha');
  assert.throws(() => game.addPlayer('   '), /Enter a name/);
  assert.throws(() => game.addPlayer('x'.repeat(21)), /20 characters/);
  assert.throws(() => game.addPlayer('asha'), /taken/);
});

test('nobody can join after the game starts, and a game needs a player to start', () => {
  const { game } = newGame();
  assert.throws(() => game.start(), /at least one player/);
  game.addPlayer('Asha');
  game.start();
  assert.throws(() => game.addPlayer('Ben'), /already started/);
});

test('faster correct answers earn more points and wrong answers earn none', () => {
  const { game, clock } = newGame();
  const fast = game.addPlayer('Fast');
  const slow = game.addPlayer('Slow');
  const wrong = game.addPlayer('Wrong');
  game.start();
  game.submitAnswer(fast.id, 1);
  clock.time += 5000;
  game.submitAnswer(slow.id, 1);
  game.submitAnswer(wrong.id, 0);
  assert.equal(fast.score, 1000);
  assert.equal(slow.score, 750);
  assert.equal(wrong.score, 0);
});

test('a player can answer only once, and only with a listed choice', () => {
  const { game } = newGame();
  const player = game.addPlayer('Asha');
  game.start();
  assert.throws(() => game.submitAnswer(player.id, 9), /Choose one/);
  assert.throws(() => game.submitAnswer(player.id, '1'), /Choose one/);
  game.submitAnswer(player.id, 1);
  assert.throws(() => game.submitAnswer(player.id, 1), /already answered/);
  assert.equal(player.score, 1000);
});

test('answers are rejected once time is up, using the server clock', () => {
  const { game, clock } = newGame();
  const player = game.addPlayer('Asha');
  game.start();
  clock.time += 10001;
  assert.throws(() => game.submitAnswer(player.id, 1), /Time is up/);
  assert.equal(player.score, 0);
});

test('the correct answer stays hidden until the question closes', () => {
  const { game } = newGame();
  const player = game.addPlayer('Asha');
  game.start();
  for (const view of [game.hostView(), game.playerView(player.id)]) {
    assert.equal(view.correctIndex, undefined);
    assert.equal(JSON.stringify(view).includes('correctIndex'), false);
  }
  game.closeQuestion();
  assert.equal(game.playerView(player.id).correctIndex, 1);
});

test('views never contain another player’s secret token', () => {
  const { game } = newGame();
  const a = game.addPlayer('Asha');
  const b = game.addPlayer('Ben');
  game.start();
  game.closeQuestion();
  const view = JSON.stringify(game.playerView(a.id));
  assert.equal(view.includes(a.token), false);
  assert.equal(view.includes(b.token), false);
  assert.equal(JSON.stringify(game.hostView()).includes(b.token), false);
});

test('ties go to the faster player', () => {
  const { game, clock } = newGame();
  const slow = game.addPlayer('Aaa slow');
  const fast = game.addPlayer('Zzz fast');
  game.start();
  // The same speed bonus rounds to equal scores only with identical timing, so force a tie.
  game.submitAnswer(fast.id, 1);
  clock.time += 3000;
  game.submitAnswer(slow.id, 1);
  slow.score = fast.score;
  assert.deepEqual(game.leaderboard().map((row) => row.name), ['Zzz fast', 'Aaa slow']);
});

test('a game moves through every question to the finish', () => {
  const { game } = newGame();
  game.addPlayer('Asha');
  game.start();
  assert.throws(() => game.advance(), /close first/);
  game.closeQuestion();
  game.advance();
  assert.equal(game.questionIndex, 1);
  game.closeQuestion();
  game.advance();
  assert.equal(game.phase, 'finished');
});
