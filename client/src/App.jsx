import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useGame } from './useGame.js';

const LETTERS = ['A', 'B', 'C', 'D'];
const AI_QUIZ = '__ai__';

export default function App() {
  const { state, connected, resuming, send, enter, leave } = useGame();
  const [error, setError] = useState('');

  // Runs an action and shows its error message, if any, in one consistent place.
  const run = async (action) => {
    setError('');
    try {
      await action();
    } catch (problem) {
      setError(problem.message);
    }
  };

  const alert = error && (
    <p className="alert" role="alert">
      {error}
    </p>
  );

  let screen;
  if (resuming) screen = <p className="waiting">Rejoining your game…</p>;
  else if (!state) screen = <Home enter={enter} run={run} alert={alert} />;
  else if (state.role === 'host') screen = <Host state={state} send={send} run={run} alert={alert} leave={leave} />;
  else screen = <Player state={state} send={send} run={run} alert={alert} leave={leave} />;

  return (
    <>
      {!connected && !resuming && (
        <p className="connection" role="status">
          Connecting to the game server…
        </p>
      )}
      {screen}
    </>
  );
}

function Home({ enter, run, alert }) {
  const [code, setCode] = useState(() => new URLSearchParams(location.search).get('code') ?? '');
  const [name, setName] = useState('');
  const [quizzes, setQuizzes] = useState([]);
  const [quizId, setQuizId] = useState('');
  const [aiEnabled, setAiEnabled] = useState(false);
  const [topic, setTopic] = useState('');
  const [creating, setCreating] = useState(false);
  const useAi = quizId === AI_QUIZ;

  useEffect(() => {
    fetch('/api/quizzes')
      .then((response) => response.json())
      .then((list) => {
        setQuizzes(list);
        setQuizId(list[0]?.id ?? '');
      })
      .catch(() => setQuizzes([]));
    fetch('/api/features')
      .then((response) => response.json())
      .then((features) => setAiEnabled(Boolean(features.aiQuizzes)))
      .catch(() => setAiEnabled(false));
  }, []);

  const createGame = () =>
    run(async () => {
      setCreating(true);
      try {
        // Writing a quiz with AI can take up to a minute, so wait longer for the reply.
        if (useAi) await enter('host:create', { topic }, 90000);
        else await enter('host:create', { quizId });
      } finally {
        setCreating(false);
      }
    });

  return (
    <main className="home">
      <header className="home-title">
        <h1>QuizArena</h1>
        <p>Live quizzes where every answer moves the leaderboard.</p>
      </header>

      {alert}

      <form
        className="panel join"
        onSubmit={(event) => {
          event.preventDefault();
          run(() => enter('player:join', { code, name }));
        }}
      >
        <h2>Join a game</h2>
        <label>
          Game code
          <input
            className="code-input"
            value={code}
            onChange={(event) => setCode(event.target.value.toUpperCase())}
            maxLength={6}
            autoComplete="off"
            required
          />
        </label>
        <label>
          Your name
          <input value={name} onChange={(event) => setName(event.target.value)} maxLength={20} required />
        </label>
        <button className="primary">Join game</button>
      </form>

      <form
        className="host-start"
        onSubmit={(event) => {
          event.preventDefault();
          createGame();
        }}
      >
        <h2>Host a game</h2>
        <label>
          Quiz
          <select value={quizId} onChange={(event) => setQuizId(event.target.value)} disabled={creating}>
            {quizzes.map((quiz) => (
              <option key={quiz.id} value={quiz.id}>
                {quiz.title} ({quiz.questionCount} questions)
              </option>
            ))}
            {aiEnabled && <option value={AI_QUIZ}>Any topic, written by AI</option>}
          </select>
        </label>
        {useAi && (
          <label>
            Topic
            <input
              value={topic}
              onChange={(event) => setTopic(event.target.value)}
              maxLength={80}
              placeholder="For example: the solar system"
              disabled={creating}
              required
            />
          </label>
        )}
        <button className="secondary" disabled={!quizId || creating}>
          {creating ? (useAi ? 'Writing your quiz…' : 'Creating…') : 'Create game'}
        </button>
      </form>
    </main>
  );
}

function Host({ state, send, run, alert, leave }) {
  if (state.phase === 'lobby') {
    const joinUrl = `${location.origin}/?code=${state.code}`;
    return (
      <main className="stage">
        <p className="quiz-title">{state.quizTitle}</p>
        <WrittenBy state={state} />
        <div className="lobby-code">
          <span>Game code</span>
          <strong>{state.code}</strong>
          <span className="join-url">Join at {joinUrl}</span>
        </div>
        {alert}
        <section aria-label="Players">
          <h2>{playerLabel(state.playerCount)} waiting</h2>
          {state.players.length === 0 ? (
            <p className="waiting">Share the code. Names appear here as people join.</p>
          ) : (
            <ul className="names">
              {state.players.map((player) => (
                <li key={player.id}>{player.name}</li>
              ))}
            </ul>
          )}
        </section>
        <button className="primary" disabled={state.playerCount === 0} onClick={() => run(() => send('host:start'))}>
          Start game
        </button>
      </main>
    );
  }

  if (state.phase === 'finished') {
    return (
      <main className="stage">
        <h1 className="result-title">Final leaderboard</h1>
        <Leaderboard rows={state.leaderboard} />
        <button className="secondary" onClick={leave}>
          End game
        </button>
      </main>
    );
  }

  const isLast = state.questionNumber === state.totalQuestions;
  return (
    <main className="stage">
      <TimerBand state={state} />
      <Progress state={state} />
      <h1 className="question-text">{state.question.text}</h1>
      <Choices state={state} counts={state.choiceCounts} />
      {alert}
      {state.phase === 'question' ? (
        <p className="waiting" aria-live="polite">
          {state.answeredCount} of {playerLabel(state.playerCount)} answered
        </p>
      ) : (
        <>
          <Leaderboard rows={state.leaderboard.slice(0, 5)} />
          <button className="primary" onClick={() => run(() => send('host:next', { fromQuestion: state.questionNumber }))}>
            {isLast ? 'Show final leaderboard' : 'Next question'}
          </button>
        </>
      )}
    </main>
  );
}

function Player({ state, send, run, alert, leave }) {
  const { me } = state;

  if (state.phase === 'lobby') {
    return (
      <main className="player-wait">
        <p className="quiz-title">{state.quizTitle}</p>
        <WrittenBy state={state} />
        <h1>You’re in, {me.name}</h1>
        <p className="waiting">The host will start the game soon.</p>
      </main>
    );
  }

  if (state.phase === 'finished') {
    return (
      <main className="stage">
        <h1 className="result-title">
          You finished {ordinal(me.rank)} with {me.score.toLocaleString()} points
        </h1>
        <Leaderboard rows={state.leaderboard} highlightId={me.id} />
        <button className="secondary" onClick={leave}>
          Leave game
        </button>
      </main>
    );
  }

  const answered = me.answeredChoice !== null && me.answeredChoice !== undefined;
  return (
    <main className="stage">
      <TimerBand state={state} />
      <Progress state={state} score={me.score} />
      <h1 className="question-text small">{state.question.text}</h1>
      {alert}
      <Choices
        state={state}
        picked={me.answeredChoice}
        onPick={
          state.phase === 'question' && !answered
            ? (choice) => run(() => send('player:answer', { choice }))
            : undefined
        }
      />
      {state.phase === 'question' ? (
        answered && (
          <p className="waiting" aria-live="polite">
            Answer locked in. Waiting for the others.
          </p>
        )
      ) : (
        <>
          <p className={`verdict ${me.correct ? 'right' : 'wrong'}`} aria-live="polite">
            {!answered
              ? 'Time ran out. No points this round.'
              : me.correct
                ? `Correct. You earned ${me.points} points.`
                : 'Not this time. No points this round.'}
          </p>
          <Leaderboard rows={state.leaderboard.slice(0, 5)} highlightId={me.id} />
          <p className="waiting">You’re {ordinal(me.rank)}. The host will move to the next question.</p>
        </>
      )}
    </main>
  );
}

// AI-written quizzes say so, and name the model, because an answer key written by
// AI can occasionally be wrong.
function WrittenBy({ state }) {
  if (!state.quizWrittenBy) return null;
  return <p className="written-by">Questions written by AI ({state.quizWrittenBy}). Answers may occasionally be wrong.</p>;
}

function Progress({ state, score }) {
  return (
    <p className="progress">
      <span>
        Question {state.questionNumber} of {state.totalQuestions}
      </span>
      {score !== undefined && <span>{score.toLocaleString()} points</span>}
    </p>
  );
}

function Choices({ state, picked, counts, onPick }) {
  const revealed = state.phase === 'reveal';
  return (
    <div className="choices">
      {state.question.choices.map((choice, index) => {
        const classes = ['choice'];
        if (revealed && index === state.correctIndex) classes.push('correct');
        if (revealed && index !== state.correctIndex) classes.push('dimmed');
        if (picked === index) classes.push('picked');
        return (
          <button
            key={choice}
            className={classes.join(' ')}
            disabled={!onPick}
            aria-pressed={picked === index}
            onClick={onPick ? () => onPick(index) : undefined}
          >
            <span className="letter" aria-hidden="true">
              {LETTERS[index]}
            </span>
            <span className="choice-text">{choice}</span>
            {counts && <span className="count">{counts[index]}</span>}
          </button>
        );
      })}
    </div>
  );
}

// The band shrinks towards the server's closing time. The server decides when the
// question really closes, so a browser with a wrong clock can't gain extra time.
function TimerBand({ state }) {
  const band = useRef(null);
  const [seconds, setSeconds] = useState(null);

  useEffect(() => {
    if (state.phase !== 'question') {
      setSeconds(null);
      return undefined;
    }
    let frame;
    const tick = () => {
      const left = Math.max(0, state.closesAt - (Date.now() + state.clockOffset));
      if (band.current) band.current.style.transform = `scaleX(${left / state.durationMs})`;
      setSeconds(Math.ceil(left / 1000));
      if (left > 0) frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  }, [state.phase, state.closesAt, state.durationMs, state.clockOffset]);

  if (state.phase !== 'question') return <div className="timer closed" aria-hidden="true" />;
  return (
    <div className="timer" role="timer" aria-label={`${seconds ?? ''} seconds left`}>
      <div className="timer-fill" ref={band} />
      <span className="timer-seconds" aria-hidden="true">
        {seconds}
      </span>
    </div>
  );
}

// When ranks change, each row slides from its old position to its new one.
function Leaderboard({ rows, highlightId }) {
  const list = useRef(null);
  const previous = useRef(new Map());

  useLayoutEffect(() => {
    const items = list.current.querySelectorAll('[data-id]');
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const positions = new Map();
    items.forEach((item) => {
      const top = item.getBoundingClientRect().top;
      positions.set(item.dataset.id, top);
      const old = previous.current.get(item.dataset.id);
      if (!reduced && old !== undefined && old !== top) {
        item.animate(
          [{ transform: `translateY(${old - top}px)` }, { transform: 'translateY(0)' }],
          { duration: 700, easing: 'cubic-bezier(0.2, 0.9, 0.25, 1.1)' },
        );
      }
    });
    previous.current = positions;
  }, [rows]);

  return (
    <ol className="leaderboard" ref={list} aria-label="Leaderboard">
      {rows.map((row) => (
        <li key={row.id} data-id={row.id} className={row.id === highlightId ? 'me' : undefined}>
          <span className="rank">{row.rank}</span>
          <span className="name">{row.name}</span>
          <span className="score">{row.score.toLocaleString()}</span>
        </li>
      ))}
    </ol>
  );
}

function playerLabel(count) {
  return `${count} ${count === 1 ? 'player' : 'players'}`;
}

function ordinal(number) {
  const tens = number % 100;
  const suffix = tens >= 11 && tens <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][number % 10] ?? 'th';
  return `${number}${suffix}`;
}
