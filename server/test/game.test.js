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

let nextId = 0;
const OPENED_AT = 1000;

function newGame() {
  return new Game({ code: 'ABC234', quiz, questionMs: 10000 });
}

function add(game, name) {
  nextId += 1;
  return game.addPlayer({ id: `id-${nextId}`, token: `token-${nextId}`, name });
}

test('rejects empty, overlong and duplicate names', () => {
  const game = newGame();
  add(game, 'Asha');
  assert.throws(() => add(game, '   '), /Enter a name/);
  assert.throws(() => add(game, 'x'.repeat(21)), /20 characters/);
  assert.throws(() => add(game, 'asha'), /taken/);
});

test('nobody can join after the game starts, and a game needs a player to start', () => {
  const game = newGame();
  assert.throws(() => game.start(OPENED_AT), /at least one player/);
  add(game, 'Asha');
  game.start(OPENED_AT);
  assert.throws(() => add(game, 'Ben'), /already started/);
});

test('faster correct answers earn more points and wrong answers earn none', () => {
  const game = newGame();
  const fast = add(game, 'Fast');
  const slow = add(game, 'Slow');
  const wrong = add(game, 'Wrong');
  game.start(OPENED_AT);
  game.submitAnswer(fast.id, 1, OPENED_AT);
  game.submitAnswer(slow.id, 1, OPENED_AT + 5000);
  game.submitAnswer(wrong.id, 0, OPENED_AT + 5000);
  assert.equal(fast.score, 1000);
  assert.equal(slow.score, 750);
  assert.equal(wrong.score, 0);
});

test('a player can answer only once, and only with a listed choice', () => {
  const game = newGame();
  const player = add(game, 'Asha');
  game.start(OPENED_AT);
  assert.throws(() => game.submitAnswer(player.id, 9, OPENED_AT), /Choose one/);
  assert.throws(() => game.submitAnswer(player.id, '1', OPENED_AT), /Choose one/);
  game.submitAnswer(player.id, 1, OPENED_AT);
  assert.throws(() => game.submitAnswer(player.id, 1, OPENED_AT), /already answered/);
  assert.equal(player.score, 1000);
});

test('answers are rejected once time is up, using the event time', () => {
  const game = newGame();
  const player = add(game, 'Asha');
  game.start(OPENED_AT);
  assert.throws(() => game.submitAnswer(player.id, 1, OPENED_AT + 10001), /Time is up/);
  assert.equal(player.score, 0);
});

test('the correct answer stays hidden until the question closes', () => {
  const game = newGame();
  const player = add(game, 'Asha');
  game.start(OPENED_AT);
  for (const view of [game.hostView(OPENED_AT), game.playerView(player.id, OPENED_AT)]) {
    assert.equal(view.correctIndex, undefined);
    assert.equal(JSON.stringify(view).includes('correctIndex'), false);
  }
  game.closeQuestion(1);
  assert.equal(game.playerView(player.id, OPENED_AT).correctIndex, 1);
});

test('views never contain anyone’s secret token', () => {
  const game = newGame();
  const a = add(game, 'Asha');
  const b = add(game, 'Ben');
  game.start(OPENED_AT);
  game.closeQuestion(1);
  const view = JSON.stringify(game.playerView(a.id, OPENED_AT));
  assert.equal(view.includes(a.token), false);
  assert.equal(view.includes(b.token), false);
  assert.equal(JSON.stringify(game.hostView(OPENED_AT)).includes(b.token), false);
});

test('ties go to the faster player', () => {
  const game = newGame();
  const slow = add(game, 'Aaa slow');
  const fast = add(game, 'Zzz fast');
  game.start(OPENED_AT);
  game.submitAnswer(fast.id, 1, OPENED_AT);
  game.submitAnswer(slow.id, 1, OPENED_AT + 3000);
  // Identical scores need identical timing, so the tie is forced here.
  slow.score = fast.score;
  game.ranking = null;
  assert.deepEqual(game.leaderboard().map((row) => row.name), ['Zzz fast', 'Aaa slow']);
});

test('a game moves through every question to the finish', () => {
  const game = newGame();
  add(game, 'Asha');
  game.start(OPENED_AT);
  assert.throws(() => game.advance(1, OPENED_AT), /close first/);
  game.closeQuestion(1);
  game.advance(1, OPENED_AT);
  assert.equal(game.questionIndex, 1);
  game.closeQuestion(2);
  game.advance(2, OPENED_AT);
  assert.equal(game.phase, 'finished');
});

test('repeated close and next requests from several servers change nothing', () => {
  const game = newGame();
  add(game, 'Asha');
  game.start(OPENED_AT);
  assert.equal(game.closeQuestion(1), true);
  assert.equal(game.closeQuestion(1), false);
  game.advance(1, OPENED_AT);
  assert.equal(game.closeQuestion(1), false);
  assert.equal(game.phase, 'question');
  assert.throws(() => game.advance(1, OPENED_AT), /close first/);
  game.closeQuestion(2);
  assert.throws(() => game.advance(1, OPENED_AT), /moved on/);
  assert.equal(game.questionNumber, 2);
});
