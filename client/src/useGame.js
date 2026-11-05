import { useCallback, useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';

const SESSION_KEY = 'quizarena-session';

function loadSession() {
  try {
    return JSON.parse(sessionStorage.getItem(SESSION_KEY));
  } catch {
    return null;
  }
}

function saveSession(session) {
  try {
    if (session) sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    else sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // Without storage the game still works, but a page refresh can't rejoin it.
  }
}

// Holds the live connection. The server sends the full state after every change,
// so the page only has to display the latest state it received.
export function useGame() {
  const socketRef = useRef(null);
  const [state, setState] = useState(null);
  const [connected, setConnected] = useState(false);
  const [resuming, setResuming] = useState(() => Boolean(loadSession()));

  useEffect(() => {
    // WebSocket only: each connection stays on one server, so the load balancer
    // can send a player to any server without extra session tracking.
    const socket = io({ transports: ['websocket'] });
    socketRef.current = socket;

    socket.on('connect', () => {
      setConnected(true);
      const session = loadSession();
      if (!session) {
        setResuming(false);
        return;
      }
      socket.emit('session:resume', session, (reply) => {
        if (!reply?.ok) {
          saveSession(null);
          setState(null);
        }
        setResuming(false);
      });
    });
    socket.on('disconnect', () => setConnected(false));
    socket.on('state', (next) => setState({ ...next, clockOffset: next.serverNow - Date.now() }));

    return () => socket.disconnect();
  }, []);

  const send = useCallback(async (event, payload, timeoutMs = 8000) => {
    let reply;
    try {
      reply = await socketRef.current.timeout(timeoutMs).emitWithAck(event, payload);
    } catch {
      throw new Error('The server did not respond. Check your connection and try again.');
    }
    if (!reply.ok) throw new Error(reply.error);
    return reply;
  }, []);

  const enter = useCallback(
    async (event, payload, timeoutMs) => {
      const { code, token } = await send(event, payload, timeoutMs);
      saveSession({ code, token });
    },
    [send],
  );

  const leave = useCallback(() => {
    saveSession(null);
    setState(null);
    socketRef.current.disconnect();
    socketRef.current.connect();
  }, []);

  return { state, connected, resuming, send, enter, leave };
}
