import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { io } from 'socket.io-client';
import { QuizGenerator, checkQuiz, validateTopic } from '../src/aiQuiz.js';
import { MemoryEventLog } from '../src/eventLog.js';
import { GameError } from '../src/game.js';
import { createApp } from '../src/server.js';

// These tests never call the real API. A fake client returns a prepared answer.

function goodOutput(count = 8) {
  return {
    title: 'Planets',
    questions: Array.from({ length: count }, (_, i) => ({
      text: `Question ${i + 1}?`,
      choices: [`Right ${i}`, `Wrong A ${i}`, `Wrong B ${i}`, `Wrong C ${i}`],
      correct_choice: 0,
    })),
  };
}

function fakeClient(response) {
  const calls = [];
  return {
    calls,
    messages: {
      parse: async (params, options) => {
        calls.push({ params, options });
        if (response instanceof Error) throw response;
        return response;
      },
    },
  };
}

test('shuffled choices still point at the correct answer', () => {
  const quiz = checkQuiz(goodOutput(), 'planets');
  assert.equal(quiz.questions.length, 8);
  for (const [i, question] of quiz.questions.entries()) {
    assert.equal(question.choices[question.correctIndex], `Right ${i}`);
  }
});

test('broken questions are dropped, and too few usable questions is an error', () => {
  const output = goodOutput(4);
  output.questions[0].choices = ['Only', 'three', 'choices'];
  output.questions[1].correct_choice = 7;
  output.questions[2].choices = ['Same', 'same', 'Other', 'Another'];
  // Only question 4 is usable. Adding a repeat of it plus two new questions gives 3.
  const extra = goodOutput(6).questions.slice(3); // "Question 4?" again, then 5 and 6.
  const quiz = checkQuiz({ ...output, questions: [...output.questions, ...extra] }, 'x');
  assert.deepEqual(quiz.questions.map((question) => question.text), ['Question 4?', 'Question 5?', 'Question 6?']);
  assert.throws(() => checkQuiz(output, 'x'), GameError);
});

test('topics must be a sensible length', () => {
  assert.throws(() => validateTopic(''), GameError);
  assert.throws(() => validateTopic('x'.repeat(81)), GameError);
  assert.equal(validateTopic('  the   solar <system> '), 'the solar system');
});

test('a refusal or API failure gives a clear message', async () => {
  const refused = new QuizGenerator({ client: fakeClient({ stop_reason: 'refusal', parsed_output: null }) });
  await assert.rejects(refused.generate('anything', 'a'), /different topic/);
  const failing = new QuizGenerator({ client: fakeClient(new Error('network down')) });
  await assert.rejects(failing.generate('anything', 'a'), /could not be created/);
});

test('each person must wait between quizzes, and there is a daily limit', async () => {
  const client = fakeClient({ stop_reason: 'end_turn', parsed_output: goodOutput() });
  const generator = new QuizGenerator({ client, dailyLimit: 2, cooldownMs: 60000 });
  await generator.generate('planets', 'a');
  await assert.rejects(generator.generate('planets', 'a'), /Wait a few seconds/);
  await generator.generate('planets', 'b');
  await assert.rejects(generator.generate('planets', 'c'), /limit for today/);
  assert.equal(client.calls.length, 2);
  assert.match(client.calls[0].params.messages[0].content, /<topic>planets<\/topic>/);
});

let app;
let log;
let url;
const sockets = [];

before(async () => {
  const generator = new QuizGenerator({
    client: fakeClient({ stop_reason: 'end_turn', parsed_output: goodOutput() }),
  });
  app = createApp({ log: (log = new MemoryEventLog()), questionMs: 400, quizGenerator: generator });
  await new Promise((resolve) => app.httpServer.listen(0, resolve));
  url = `http://localhost:${app.httpServer.address().port}`;
});

after(async () => {
  sockets.forEach((socket) => socket.disconnect());
  await app.close();
});

test('a host can start a game from an AI quiz, and the quiz is saved in the log', async () => {
  const host = io(url, { transports: ['websocket'], forceNew: true });
  sockets.push(host);
  const states = [];
  host.on('state', (state) => states.push(state));
  await new Promise((resolve) => host.on('connect', resolve));

  const reply = await host.timeout(2000).emitWithAck('host:create', { topic: 'planets' });
  assert.equal(reply.ok, true);
  const [first] = await log.load(reply.code);
  assert.equal(first.event.quiz.questions.length, 8);
  assert.equal(first.event.quizId, undefined);

  const features = await (await fetch(`${url}/api/features`)).json();
  assert.equal(features.aiQuizzes, true);
  while (!states.length) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(states.at(-1).quizTitle, 'Planets');
});

test('without a generator, AI quizzes are refused but saved quizzes still work', async () => {
  const plain = createApp({ log: new MemoryEventLog() });
  await new Promise((resolve) => plain.httpServer.listen(0, resolve));
  const host = io(`http://localhost:${plain.httpServer.address().port}`, { transports: ['websocket'], forceNew: true });
  await new Promise((resolve) => host.on('connect', resolve));
  const refused = await host.timeout(2000).emitWithAck('host:create', { topic: 'planets' });
  assert.match(refused.error, /turned off/);
  const saved = await host.timeout(2000).emitWithAck('host:create', { quizId: 'web-security' });
  assert.equal(saved.ok, true);
  host.disconnect();
  await plain.close();
});
