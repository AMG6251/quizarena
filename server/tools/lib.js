import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { io } from 'socket.io-client';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Starts one real server process, so a test can crash it for real.
export async function startServer({ port, redisUrl, questionMs }) {
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: serverDir,
    // The load tools open thousands of connections from one address, so the
    // per-address limit is turned off for these test servers.
    env: { ...process.env, PORT: String(port), REDIS_URL: redisUrl, QUESTION_MS: String(questionMs), SERVER_ID: `s${port}`, MAX_CONNECTIONS_PER_IP: '0' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  // Never leave a server running if the experiment stops early.
  process.on('exit', () => child.kill('SIGKILL'));
  await waitForPort(port);
  return { port, child, url: `http://localhost:${port}` };
}

export async function waitForPort(port) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://localhost:${port}/health`);
      if (response.ok) return;
    } catch {
      // Not up yet.
    }
    await sleep(50);
  }
  throw new Error(`Nothing answered on port ${port}`);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function connect(url, options = {}) {
  const socket = io(url, {
    transports: ['websocket'],
    forceNew: true,
    reconnectionDelay: 200,
    reconnectionDelayMax: 1000,
    ...options,
  });
  socket.latest = null;
  socket.on('state', (state) => {
    socket.latest = state;
  });
  return socket;
}

export function connected(socket) {
  return socket.connected
    ? Promise.resolve()
    : new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('connect_error', reject);
      });
}

export function call(socket, event, payload, timeoutMs = 8000) {
  return socket.timeout(timeoutMs).emitWithAck(event, payload);
}

export async function until(socket, check, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (socket.latest && check(socket.latest)) return socket.latest;
    await sleep(10);
  }
  throw new Error(`Timed out waiting. Last state: ${JSON.stringify(socket.latest)?.slice(0, 300)}`);
}

export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

export function arg(name, fallback) {
  const found = process.argv.find((value) => value.startsWith(`--${name}=`));
  return found ? found.split('=')[1] : fallback;
}
