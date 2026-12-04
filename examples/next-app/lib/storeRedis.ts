import { createClient, ErrorReply } from "@redis/client";

import { StoreUnavailableError, type StoreClient, type StoreSetOptions, type StoreTransaction } from "./store";

/// The shared store on any Redis or Valkey, over the Redis protocol: for a
/// long-running host with a store beside it. On when REDIS_URL is set
/// (redis:// or rediss:// for TLS) and the Upstash REST names are not.
///
/// One client for the process, made for a process that lives:
///  - Nothing is opened until the first command, so a build that loads this
///    module never reaches for the store.
///  - A lost connection is opened again, with a longer wait each time (50 ms
///    doubling to 5 s, with jitter), for as long as the process lives.
///  - Nothing hangs. A command waits `timeoutMs` at most for a connection
///    that is missing and `timeoutMs` at most for its answer, and then
///    rejects with a StoreUnavailableError. Once the connection has been
///    missing for that long, commands are refused at once until it is back.
///  - An answer that does not come drops the connection, so the next command
///    starts on a new one and does not wait in line behind a dead one.
///
/// Each method sends the one Redis command its comment names. They need
/// Redis 6.2 or later, or any Valkey (GETDEL, LPOS, ZRANGE BYSCORE).
export interface RedisProtocolOptions {
  /// Milliseconds a command waits for the connection, and then for its
  ///  answer. Default REDIS_TIMEOUT_MS, or 5000.
  timeoutMs?: number;
  /// Where the one line per outage goes. Default console.warn.
  log?: (line: string) => void;
}

/// The part of the client this file uses.
interface Client {
  readonly isReady: boolean;
  on(event: "error", listener: (e: Error) => void): unknown;
  on(event: "connect" | "ready", listener: () => void): unknown;
  connect(): Promise<unknown>;
  sendCommand<T>(args: ReadonlyArray<string>): Promise<T>;
  multi(): { addCommand(args: string[]): unknown; exec(): Promise<unknown> };
  close(): Promise<void>;
  destroy(): void;
}

const DEFAULT_TIMEOUT_MS = 5_000;

function timeoutFromEnv(): number {
  const n = Number(process.env.REDIS_TIMEOUT_MS);
  return Number.isSafeInteger(n) && n >= 100 ? n : DEFAULT_TIMEOUT_MS;
}

/// "host:port" of a store URL, for messages. Never the user or the password.
export function describeStore(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port || "6379"}`;
  } catch {
    return "the store";
  }
}

class NoAnswer extends Error {}

/// Waits are measured on the monotonic clock: a wall clock that is being
/// corrected must not stretch or cut them.
const now = () => performance.now();

export function redisProtocolStore(url: string, options: RedisProtocolOptions = {}): StoreClient {
  const timeoutMs = options.timeoutMs ?? timeoutFromEnv();
  const log = options.log ?? ((line: string) => console.warn(line));
  const where = describeStore(url);

  let client: Client | null = null;
  let closed = false;
  /// When the connection was first found missing; 0 while it is up.
  let missingSince = 0;
  /// When the socket last opened without the client becoming ready since.
  let openedAt = 0;
  let lastError: Error | null = null;
  let everReady = false;
  let reportedDown = false;
  const waiters = new Set<() => void>();

  const unavailable = (what: string, cause?: unknown) =>
    new StoreUnavailableError(`The store at ${where} ${what}${lastError ? ` (${lastError.message})` : ""}`, cause === undefined ? undefined : { cause });

  const open = (): Client => {
    if (client) return client;
    const c: Client = createClient({
      url,
      // RESP2 and no extras: what every Redis compatible store speaks.
      RESP: 2,
      maintNotifications: "disabled",
      // A command sent while the connection is missing is refused, not kept
      // in a queue with no end: the wait is ours, and it is bounded.
      disableOfflineQueue: true,
      socket: {
        connectTimeout: timeoutMs,
        reconnectStrategy: (retries: number) => Math.min(50 * 2 ** Math.min(retries, 7), 5_000) + Math.floor(Math.random() * 250),
      },
    });
    c.on("error", (e: Error) => {
      if (client !== c) return;
      lastError = e;
      if (!missingSince) missingSince = now();
      if (!reportedDown) {
        reportedDown = true;
        log(`[store] ${where}: ${e.message}. Trying again, with a longer wait each time.`);
      }
    });
    c.on("connect", () => {
      if (client === c) openedAt = now();
    });
    c.on("ready", () => {
      if (client !== c) return;
      missingSince = 0;
      openedAt = 0;
      lastError = null;
      if (reportedDown || !everReady) log(`[store] ${where}: ${everReady ? "connected again" : "connected (Redis protocol)"}`);
      everReady = true;
      reportedDown = false;
      for (const wake of [...waiters]) wake();
    });
    client = c;
    // Kept from the client before this one, if that one was let go while
    // the store could not be reached: the wait is counted from the outage.
    if (!missingSince) missingSince = now();
    openedAt = 0;
    // connect() keeps trying under the reconnect strategy and settles only
    // when the client is ready or closed; its errors arrive as events.
    c.connect().catch(() => undefined);
    return c;
  };

  /// Let go of a client whose connection cannot be trusted any more. The
  /// next command opens a new one.
  const drop = (c: Client) => {
    if (client === c) client = null;
    try {
      c.destroy();
    } catch {
      // Already closed.
    }
  };

  const whenReady = async (c: Client): Promise<void> => {
    if (c.isReady) return;
    if (!missingSince) missingSince = now();
    const left = missingSince + timeoutMs - now();
    if (left > 0) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, left);
        waiters.add(wake);
      });
      if (c.isReady) return;
    }
    // A socket that opened and then said nothing for the whole wait (a
    // server that accepts and does not answer) is not worth keeping.
    if (openedAt && now() - openedAt >= timeoutMs) drop(c);
    throw unavailable(closed ? "is closed" : "cannot be reached");
  };

  const run = async <T>(send: (c: Client) => Promise<T>): Promise<T> => {
    if (closed) throw unavailable("is closed");
    const c = open();
    await whenReady(c);
    const sent = send(c);
    // If the timer wins, the command's own late outcome has nobody waiting.
    sent.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        sent,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new NoAnswer()), timeoutMs);
        }),
      ]);
    } catch (e) {
      if (e instanceof NoAnswer) {
        drop(c);
        throw unavailable(`gave no answer within ${timeoutMs} ms`);
      }
      // The store's own refusal (a wrong type, a script error) is the
      // caller's to see as it is. Anything else is the connection.
      if (e instanceof ErrorReply) throw e;
      throw unavailable("stopped answering", e);
    } finally {
      clearTimeout(timer);
    }
  };

  const command = <T>(args: string[]): Promise<T> => run((c) => c.sendCommand<T>(args));

  return {
    kind: "redis",
    get: (key) => command<string | null>(["GET", key]),
    async set(key, value, o: StoreSetOptions = {}) {
      const reply = await command<string | null>(["SET", key, value, ...(o.ex ? ["EX", String(o.ex)] : []), ...(o.nx ? ["NX"] : [])]);
      return reply === "OK" ? "OK" : null;
    },
    getdel: (key) => command<string | null>(["GETDEL", key]),
    del: (key) => command<number>(["DEL", key]),
    incr: (key) => command<number>(["INCR", key]),
    expire: async (key, seconds) => void (await command<number>(["EXPIRE", key, String(seconds)])),
    sadd: (key, member) => command<number>(["SADD", key, member]),
    srem: (key, member) => command<number>(["SREM", key, member]),
    smembers: (key) => command<string[]>(["SMEMBERS", key]),
    lpos: (key, value) => command<number | null>(["LPOS", key, value]),
    lrange: (key, start, stop) => command<string[]>(["LRANGE", key, String(start), String(stop)]),
    async zscore(key, member) {
      const score = await command<string | null>(["ZSCORE", key, member]);
      return score === null ? null : Number(score);
    },
    zrangeByScore: (key, min, max) => command<string[]>(["ZRANGE", key, String(min), String(max), "BYSCORE"]),
    eval: (script, keys, args) => command<unknown>(["EVAL", script, String(keys.length), ...keys, ...args]),
    multi() {
      const queued: string[][] = [];
      const tx: StoreTransaction = {
        set: (key, value) => (queued.push(["SET", key, value]), tx),
        del: (key) => (queued.push(["DEL", key]), tx),
        sadd: (key, member) => (queued.push(["SADD", key, member]), tx),
        srem: (key, member) => (queued.push(["SREM", key, member]), tx),
        lrem: (key, count, value) => (queued.push(["LREM", key, String(count), value]), tx),
        zadd(key, ...entries) {
          if (entries.length > 0) queued.push(["ZADD", key, ...entries.flatMap((e) => [String(e.score), e.member])]);
          return tx;
        },
        zrem: (key, member) => (queued.push(["ZREM", key, member]), tx),
        exec: () =>
          run(async (c) => {
            const multi = c.multi();
            for (const args of queued) multi.addCommand(args);
            return (await multi.exec()) as unknown[];
          }),
      };
      return tx;
    },
    ping: async () => void (await command<string>(["PING"])),
    async close() {
      closed = true;
      const c = client;
      client = null;
      for (const wake of [...waiters]) wake();
      if (!c) return;
      try {
        // Lets commands in flight finish, for a moment; then lets go.
        if (c.isReady) await Promise.race([c.close(), new Promise((r) => setTimeout(r, 1_000))]);
      } catch {
        // Closing a connection that is already gone.
      }
      try {
        c.destroy();
      } catch {
        // Already closed.
      }
    },
  };
}
