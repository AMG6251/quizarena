// The rules of one game. This file knows nothing about networking or storage.
// Every server replays the same events in the same order through these methods,
// so they must give the same result everywhere: no random values and no reading
// the local clock. Each time and ID comes in from the event being applied.

export class GameError extends Error {}

export const MAX_NAME_LENGTH = 20;
export const LEADERBOARD_SIZE = 10;
const LOBBY_NAMES_SHOWN = 60;
const BASE_POINTS = 500;
const SPEED_POINTS = 500;

// Removes invisible characters (zero-width spaces, direction marks, control
// characters), so two names can't look the same while counting as different.
export function cleanName(rawName) {
  if (typeof rawName !== 'string') return '';
  return rawName
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function validateName(rawName) {
  const name = cleanName(rawName);
  if (!name) throw new GameError('Enter a name to join.');
  if (name.length > MAX_NAME_LENGTH) {
    throw new GameError(`Use a name of ${MAX_NAME_LENGTH} characters or fewer.`);
  }
  return name;
}

export class Game {
  constructor({ code, quiz, questionMs = 20000, maxPlayers = 2000 }) {
    this.code = code;
    this.quiz = quiz;
    this.questionMs = questionMs;
    this.maxPlayers = maxPlayers;
    this.phase = 'lobby'; // lobby -> question <-> reveal -> finished
    this.questionIndex = -1;
    this.openedAt = null;
    this.closesAt = null;
    this.players = new Map();
    this.takenNames = new Set();
    this.answeredThisQuestion = 0;
    this.ranking = null; // Sorted players, kept until a score changes.
  }

  get questionNumber() {
    return this.questionIndex + 1;
  }

  get currentQuestion() {
    return this.quiz.questions[this.questionIndex] ?? null;
  }

  addPlayer({ id, token, name: rawName }) {
    if (this.phase !== 'lobby') throw new GameError('This game has already started.');
    if (this.players.size >= this.maxPlayers) throw new GameError('This game is full.');
    const name = validateName(rawName);
    const nameKey = name.toLowerCase();
    if (this.takenNames.has(nameKey)) throw new GameError('That name is taken in this game. Choose another.');

    const player = {
      id,
      token, // Secret that lets this player reconnect. Never sent to anyone else.
      name,
      score: 0,
      totalMs: 0,
      answers: new Map(), // questionIndex -> { choice, correct, points }
    };
    this.players.set(id, player);
    this.takenNames.add(nameKey);
    this.ranking = null;
    return player;
  }

  findPlayerByToken(token) {
    return [...this.players.values()].find((player) => player.token === token);
  }

  start(at) {
    if (this.phase !== 'lobby') throw new GameError('This game has already started.');
    if (this.players.size === 0) throw new GameError('Wait for at least one player to join.');
    this.openNextQuestion(at);
  }

  openNextQuestion(at) {
    this.questionIndex += 1;
    this.phase = 'question';
    this.openedAt = at;
    this.closesAt = at + this.questionMs;
    this.answeredThisQuestion = 0;
  }

  // Throws if an answer can't count. Servers call this before writing an answer
  // to the log, so rejected answers never take up space there.
  checkAnswer(playerId, choice, at) {
    const player = this.players.get(playerId);
    if (!player) throw new GameError('You are not part of this game.');
    if (this.phase !== 'question') throw new GameError('This question is closed.');
    const elapsed = Math.max(0, at - this.openedAt);
    if (elapsed > this.questionMs) throw new GameError('Time is up for this question.');
    if (player.answers.has(this.questionIndex)) throw new GameError('You already answered this question.');
    if (!Number.isInteger(choice) || choice < 0 || choice >= this.currentQuestion.choices.length) {
      throw new GameError('Choose one of the answers shown.');
    }
    return { player, elapsed };
  }

  // Throws if this name can't join now. Checked before writing to the log.
  checkJoin(rawName) {
    if (this.phase !== 'lobby') throw new GameError('This game has already started.');
    if (this.players.size >= this.maxPlayers) throw new GameError('This game is full.');
    const name = validateName(rawName);
    if (this.takenNames.has(name.toLowerCase())) throw new GameError('That name is taken in this game. Choose another.');
    return name;
  }

  submitAnswer(playerId, choice, at) {
    const { player, elapsed } = this.checkAnswer(playerId, choice, at);
    const { correctIndex } = this.currentQuestion;
    const correct = choice === correctIndex;
    const speed = 1 - elapsed / this.questionMs;
    const points = correct ? BASE_POINTS + Math.round(SPEED_POINTS * speed) : 0;
    player.answers.set(this.questionIndex, { choice, correct, points });
    player.score += points;
    if (correct) player.totalMs += elapsed;
    this.answeredThisQuestion += 1;
    this.ranking = null;
  }

  everyoneAnswered() {
    return this.players.size > 0 && this.answeredThisQuestion === this.players.size;
  }

  // Several servers may ask to close the same question. Only the first request
  // counts, because the later ones name a question that has already closed.
  closeQuestion(questionNumber) {
    if (this.phase !== 'question' || questionNumber !== this.questionNumber) return false;
    this.phase = 'reveal';
    return true;
  }

  // The number stops one double-click from skipping a question.
  advance(fromQuestion, at) {
    if (this.phase !== 'reveal') throw new GameError('Wait for this question to close first.');
    if (fromQuestion !== this.questionNumber) throw new GameError('This game has already moved on.');
    if (this.questionIndex + 1 >= this.quiz.questions.length) {
      this.phase = 'finished';
      this.closesAt = null;
      return;
    }
    this.openNextQuestion(at);
  }

  // Highest score first. Ties go to the faster player, then alphabetically,
  // so every viewer on every server sees the same order.
  rankedPlayers() {
    if (!this.ranking) {
      this.ranking = [...this.players.values()].sort(
        (a, b) => b.score - a.score || a.totalMs - b.totalMs || a.name.localeCompare(b.name),
      );
      this.ranking.forEach((player, index) => {
        player.rank = index + 1;
      });
    }
    return this.ranking;
  }

  leaderboard() {
    return this.rankedPlayers()
      .slice(0, LEADERBOARD_SIZE)
      .map(({ id, rank, name, score }) => ({ id, rank, name, score }));
  }

  // Everything both hosts and players may see. The correct answer is only
  // included after the question closes, so it can't be read from network traffic.
  sharedView(now) {
    const question = this.currentQuestion;
    const view = {
      code: this.code,
      quizTitle: this.quiz.title,
      quizWrittenBy: this.quiz.generated ? this.quiz.aiModel ?? 'AI' : null,
      phase: this.phase,
      questionNumber: this.questionNumber,
      totalQuestions: this.quiz.questions.length,
      playerCount: this.players.size,
      serverNow: now,
    };
    if (this.phase === 'lobby') {
      view.players = [...this.players.values()].slice(0, LOBBY_NAMES_SHOWN).map(({ id, name }) => ({ id, name }));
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

  hostView(now, shared = this.sharedView(now)) {
    const view = { ...shared, role: 'host' };
    if (this.phase === 'question' || this.phase === 'reveal') {
      view.answeredCount = this.answeredThisQuestion;
      if (this.phase === 'reveal') {
        const counts = this.currentQuestion.choices.map(() => 0);
        for (const player of this.players.values()) {
          const answer = player.answers.get(this.questionIndex);
          if (answer) counts[answer.choice] += 1;
        }
        view.choiceCounts = counts;
      }
    }
    return view;
  }

  playerView(playerId, now, shared = this.sharedView(now)) {
    const player = this.players.get(playerId);
    this.rankedPlayers();
    const answer = player.answers.get(this.questionIndex);
    const view = {
      ...shared,
      role: 'player',
      me: { id: player.id, name: player.name, score: player.score, rank: player.rank },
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
