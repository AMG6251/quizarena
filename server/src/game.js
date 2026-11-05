import { randomUUID } from 'node:crypto';

// The rules of one game. This file knows nothing about networking, so it can be
// tested on its own. The server's clock decides timing and points, never the browser's.

export class GameError extends Error {}

export const MAX_NAME_LENGTH = 20;
const BASE_POINTS = 500;
const SPEED_POINTS = 500;

export class Game {
  constructor({ code, quiz, questionMs = 20000, maxPlayers = 200, now = Date.now }) {
    this.code = code;
    this.quiz = quiz;
    this.questionMs = questionMs;
    this.maxPlayers = maxPlayers;
    this.now = now;
    this.phase = 'lobby'; // lobby -> question <-> reveal -> finished
    this.questionIndex = -1;
    this.openedAt = null;
    this.closesAt = null;
    this.players = new Map();
  }

  get currentQuestion() {
    return this.quiz.questions[this.questionIndex] ?? null;
  }

  addPlayer(rawName) {
    if (this.phase !== 'lobby') throw new GameError('This game has already started.');
    if (this.players.size >= this.maxPlayers) throw new GameError('This game is full.');
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (!name) throw new GameError('Enter a name to join.');
    if (name.length > MAX_NAME_LENGTH) {
      throw new GameError(`Use a name of ${MAX_NAME_LENGTH} characters or fewer.`);
    }
    const taken = [...this.players.values()].some(
      (player) => player.name.toLowerCase() === name.toLowerCase(),
    );
    if (taken) throw new GameError('That name is taken in this game. Choose another.');

    const player = {
      id: randomUUID(),
      token: randomUUID(), // Secret that lets this player reconnect. Never sent to anyone else.
      name,
      score: 0,
      totalMs: 0,
      connections: 0,
      answers: new Map(), // questionIndex -> { choice, correct, points }
    };
    this.players.set(player.id, player);
    return player;
  }

  findPlayerByToken(token) {
    return [...this.players.values()].find((player) => player.token === token);
  }

  start() {
    if (this.phase !== 'lobby') throw new GameError('This game has already started.');
    if (this.players.size === 0) throw new GameError('Wait for at least one player to join.');
    this.openNextQuestion();
  }

  openNextQuestion() {
    this.questionIndex += 1;
    this.phase = 'question';
    this.openedAt = this.now();
    this.closesAt = this.openedAt + this.questionMs;
  }

  submitAnswer(playerId, choice) {
    const player = this.players.get(playerId);
    if (!player) throw new GameError('You are not part of this game.');
    if (this.phase !== 'question') throw new GameError('This question is closed.');
    const elapsed = this.now() - this.openedAt;
    if (elapsed > this.questionMs) throw new GameError('Time is up for this question.');
    if (player.answers.has(this.questionIndex)) throw new GameError('You already answered this question.');
    const { choices, correctIndex } = this.currentQuestion;
    if (!Number.isInteger(choice) || choice < 0 || choice >= choices.length) {
      throw new GameError('Choose one of the answers shown.');
    }

    const correct = choice === correctIndex;
    const speed = 1 - elapsed / this.questionMs;
    const points = correct ? BASE_POINTS + Math.round(SPEED_POINTS * speed) : 0;
    player.answers.set(this.questionIndex, { choice, correct, points });
    player.score += points;
    if (correct) player.totalMs += elapsed;
    return { accepted: true };
  }

  everyoneConnectedAnswered() {
    const connected = [...this.players.values()].filter((player) => player.connections > 0);
    return connected.length > 0 && connected.every((player) => player.answers.has(this.questionIndex));
  }

  closeQuestion() {
    if (this.phase !== 'question') return false;
    this.phase = 'reveal';
    return true;
  }

  advance() {
    if (this.phase !== 'reveal') throw new GameError('Wait for this question to close first.');
    if (this.questionIndex + 1 >= this.quiz.questions.length) {
      this.phase = 'finished';
      this.closesAt = null;
      return;
    }
    this.openNextQuestion();
  }

  // Highest score first. Ties go to the faster player, then alphabetically,
  // so every viewer always sees the same order.
  rankedPlayers() {
    return [...this.players.values()].sort(
      (a, b) => b.score - a.score || a.totalMs - b.totalMs || a.name.localeCompare(b.name),
    );
  }

  leaderboard() {
    return this.rankedPlayers().map((player, index) => ({
      id: player.id,
      rank: index + 1,
      name: player.name,
      score: player.score,
    }));
  }

  // Everything both hosts and players may see. The correct answer is only
  // included after the question closes, so it can't be read from network traffic.
  sharedView() {
    const question = this.currentQuestion;
    const view = {
      code: this.code,
      quizTitle: this.quiz.title,
      phase: this.phase,
      questionNumber: this.questionIndex + 1,
      totalQuestions: this.quiz.questions.length,
      playerCount: this.players.size,
      serverNow: this.now(),
    };
    if (this.phase === 'lobby') {
      view.players = [...this.players.values()].map(({ id, name }) => ({ id, name }));
    }
    if (this.phase === 'question' || this.phase === 'reveal') {
      view.question = { text: question.text, choices: question.choices };
    }
    if (this.phase === 'question') {
      view.closesAt = this.closesAt;
      view.durationMs = this.questionMs;
    }
    if (this.phase === 'reveal') view.correctIndex = question.correctIndex;
    if (this.phase === 'reveal' || this.phase === 'finished') view.leaderboard = this.leaderboard();
    return view;
  }

  hostView() {
    const view = { ...this.sharedView(), role: 'host' };
    if (this.phase === 'question' || this.phase === 'reveal') {
      const answers = [...this.players.values()]
        .map((player) => player.answers.get(this.questionIndex))
        .filter(Boolean);
      view.answeredCount = answers.length;
      if (this.phase === 'reveal') {
        view.choiceCounts = this.currentQuestion.choices.map(
          (_, index) => answers.filter((answer) => answer.choice === index).length,
        );
      }
    }
    return view;
  }

  playerView(playerId) {
    const player = this.players.get(playerId);
    const ranked = this.rankedPlayers();
    const answer = player.answers.get(this.questionIndex);
    const view = {
      ...this.sharedView(),
      role: 'player',
      me: {
        id: player.id,
        name: player.name,
        score: player.score,
        rank: ranked.findIndex((entry) => entry.id === player.id) + 1,
      },
    };
    if (this.phase === 'question') view.me.answeredChoice = answer?.choice ?? null;
    if (this.phase === 'reveal') {
      view.me.answeredChoice = answer?.choice ?? null;
      view.me.correct = answer?.correct ?? false;
      view.me.points = answer?.points ?? 0;
    }
    return view;
  }
}
