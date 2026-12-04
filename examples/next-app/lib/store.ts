/// The shared store, as the few Redis commands this app sends. Two clients
/// speak it: Upstash over REST (lib/storeUpstash.ts), for hosts where every
/// request may land on another instance and no connection outlives it, and
/// any Redis or Valkey over the Redis protocol (lib/storeRedis.ts), for a
/// long-running host with a store beside it. Everything the app keeps is
/// built on this one surface (lib/kv.ts), so the two cannot drift apart:
/// test/storeContract.ts holds both to one list of checks.
export interface StoreClient {
  /// Which client this is: "redis" speaks the Redis protocol (REDIS_URL),
  ///  "upstash" speaks REST.
  readonly kind: "redis" | "upstash";
  /// GET. Null when the key does not exist.
  get(key: string): Promise<string | null>;
  /// SET, with EX (`ex`, seconds) and NX (`nx`). "OK" when the value was
  ///  written, null when `nx` was set and the key existed.
  set(key: string, value: string, options?: StoreSetOptions): Promise<"OK" | null>;
  /// GETDEL: read and delete in one step on the server.
  getdel(key: string): Promise<string | null>;
  /// DEL. The number of keys removed.
  del(key: string): Promise<number>;
  /// INCR. The value after the increment.
  incr(key: string): Promise<number>;
  /// EXPIRE, in seconds.
  expire(key: string, seconds: number): Promise<void>;
  sadd(key: string, member: string): Promise<number>;
  srem(key: string, member: string): Promise<number>;
  smembers(key: string): Promise<string[]>;
  /// LPOS: the index of the first match, or null.
  lpos(key: string, value: string): Promise<number | null>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
  /// ZSCORE. Null when the member is not in the set.
  zscore(key: string, member: string): Promise<number | null>;
  /// ZRANGE BYSCORE: members with a score between the two, lowest first.
  zrangeByScore(key: string, min: number | "-inf", max: number | "+inf"): Promise<string[]>;
  /// EVAL: a Lua script, run atomically by the server.
  eval(script: string, keys: string[], args: string[]): Promise<unknown>;
  /// MULTI ... EXEC: the queued commands run together or not at all.
  multi(): StoreTransaction;
  /// PING. Rejects when the store does not answer.
  ping(): Promise<void>;
  /// Let go of the connection, if this client holds one.
  close(): Promise<void>;
}

export interface StoreSetOptions {
  /// Expire after this many seconds.
  ex?: number;
  /// Write only if the key does not exist.
  nx?: boolean;
}

export interface StoreTransaction {
  set(key: string, value: string): this;
  del(key: string): this;
  sadd(key: string, member: string): this;
  srem(key: string, member: string): this;
  lrem(key: string, count: number, value: string): this;
  zadd(key: string, ...entries: Array<{ score: number; member: string }>): this;
  zrem(key: string, member: string): this;
  exec(): Promise<unknown[]>;
}

/// The environment, as the settings are read from it. Looser than
/// NodeJS.ProcessEnv so a test can hand in just the names it means.
export type Env = Record<string, string | undefined>;

/// The store did not answer: it could not be reached, or it took longer
/// than the client waits. Never a refusal the store gave by itself (a wrong
/// type, a script error): those come through as they are.
export class StoreUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StoreUnavailableError";
  }
}
