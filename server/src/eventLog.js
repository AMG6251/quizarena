import { createClient } from 'redis';

// The event log is the single source of truth. Each game is an ordered list of
// events. Servers hold no state of their own that matters: any server can rebuild
// a game by reading its events from the beginning.
//
// Each entry looks like { id, at, event }, where `at` is the log's own timestamp.
// All servers use that one clock, so they always agree on when an answer arrived.

const GAME_TTL_SECONDS = 2 * 60 * 60;

export class LogUnavailableError extends Error {}

// Runs in one process with no setup. It's what plain `npm start` uses, and it only
// supports a single server because other processes can't see this memory.
export class MemoryEventLog {
  constructor() {
    this.games = new Map();
    this.watchers = new Map();
    this.sequence = 0;
  }

  async append(code, event) {
    const entry = { id: String((this.sequence += 1)), at: Date.now(), event };
    if (!this.games.has(code)) this.games.set(code, []);
    this.games.get(code).push(entry);
    const handler = this.watchers.get(code);
    if (handler) queueMicrotask(() => handler([entry]));
    return entry.id;
  }

  async load(code) {
    return [...(this.games.get(code) ?? [])];
  }

  watch(code, _afterId, handler) {
    this.watchers.set(code, handler);
  }

  unwatch(code) {
    this.watchers.delete(code);
  }

  async close() {}
}

// Stores each game in a Redis Stream. Redis gives every entry a position, so all
// servers read the same events in exactly the same order.
export class RedisEventLog {
  constructor(url) {
    const options = {
      url,
      disableOfflineQueue: true, // Fail straight away if Redis is down instead of queueing silently.
      socket: { reconnectStrategy: (retries) => Math.min(100 * (retries + 1), 2000) },
    };
    this.client = createClient(options);
    this.reader = createClient(options); // A blocking read would hold up other commands on a shared connection.
    this.client.on('error', () => {});
    this.reader.on('error', () => {});
    this.watches = new Map(); // code -> { lastId, handler }
    this.running = false;
  }

  async connect() {
    await Promise.all([this.client.connect(), this.reader.connect()]);
    this.running = true;
    this.readLoop = this.pollForever();
    return this;
  }

  key(code) {
    return `game:${code}`;
  }

  async append(code, event) {
    try {
      const key = this.key(code);
      const id = await this.client.xAdd(key, '*', { event: JSON.stringify(event) });
      await this.client.expire(key, GAME_TTL_SECONDS);
      return id;
    } catch (error) {
      throw new LogUnavailableError(error.message);
    }
  }

  async load(code) {
    try {
      const messages = await this.client.xRange(this.key(code), '-', '+');
      return messages.map(toEntry);
    } catch (error) {
      throw new LogUnavailableError(error.message);
    }
  }

  watch(code, afterId, handler) {
    this.watches.set(code, { lastId: afterId, handler });
  }

  unwatch(code) {
    this.watches.delete(code);
  }

  async pollForever() {
    while (this.running) {
      if (this.watches.size === 0) {
        await sleep(50);
        continue;
      }
      try {
        const streams = [...this.watches].map(([code, { lastId }]) => ({ key: this.key(code), id: lastId }));
        const results = await this.reader.xRead(streams, { BLOCK: 200, COUNT: 500 });
        for (const { name, messages } of results ?? []) {
          const code = name.slice('game:'.length);
          const watch = this.watches.get(code);
          if (!watch) continue;
          const entries = messages.map(toEntry);
          watch.lastId = entries.at(-1).id;
          watch.handler(entries);
        }
      } catch (error) {
        if (this.running) await sleep(250); // Redis is unavailable. Keep trying until it returns.
      }
    }
  }

  async close() {
    this.running = false;
    await Promise.allSettled([this.client.destroy(), this.reader.destroy()]);
  }
}

function toEntry({ id, message }) {
  return { id, at: Number(id.split('-')[0]), event: JSON.parse(message.event) };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
