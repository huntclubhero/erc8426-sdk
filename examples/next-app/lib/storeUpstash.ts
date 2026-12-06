import { Redis } from "@upstash/redis";

import type { Env, StoreClient, StoreSetOptions, StoreTransaction } from "./store";

/// The shared store on Upstash, over REST: one HTTPS request per command
/// and no connection to keep, which is what a host that stops a function
/// with its response needs.
///
/// On when UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (or the
/// KV_REST_API_* names the Vercel integration sets) are present.
export function upstashFromEnv(env: Env = process.env): StoreClient | null {
  const url = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN;
  if (!url || !token) return null;
  // automaticDeserialization off: the stores write JSON strings and parse
  // them themselves. With it on, Upstash parses a stored JSON string into an
  // object on read, and kvStores would then JSON.parse an object.
  return upstashStore(new Redis({ url, token, automaticDeserialization: false }));
}

/// Each method is the Upstash call the app made before the Redis protocol
/// client existed, one for one.
export function upstashStore(redis: Redis): StoreClient {
  return {
    kind: "upstash",
    get: (key) => redis.get<string>(key),
    async set(key, value, options: StoreSetOptions = {}) {
      const opts: { ex?: number; nx?: true } = {};
      if (options.ex) opts.ex = options.ex;
      if (options.nx) opts.nx = true;
      return (await redis.set(key, value, opts as never)) === "OK" ? "OK" : null;
    },
    getdel: (key) => redis.getdel<string>(key),
    del: (key) => redis.del(key),
    incr: (key) => redis.incr(key),
    expire: async (key, seconds) => void (await redis.expire(key, seconds)),
    sadd: (key, member) => redis.sadd(key, member),
    srem: (key, member) => redis.srem(key, member),
    smembers: async (key) => (await redis.smembers(key)).map(String),
    lpos: async (key, value) => (await redis.lpos(key, value)) as number | null,
    lrange: (key, start, stop) => redis.lrange<string>(key, start, stop),
    async zscore(key, member) {
      const score = await redis.zscore(key, member);
      return score === null || score === undefined ? null : Number(score);
    },
    zrangeByScore: (key, min, max) => redis.zrange<string[]>(key, min, max, { byScore: true }),
    eval: (script, keys, args) => redis.eval<string[], unknown>(script, keys, args),
    multi() {
      const tx = redis.multi();
      const queue: StoreTransaction = {
        set: (key, value) => (tx.set(key, value), queue),
        del: (key) => (tx.del(key), queue),
        sadd: (key, member) => (tx.sadd(key, member), queue),
        srem: (key, member) => (tx.srem(key, member), queue),
        lrem: (key, count, value) => (tx.lrem(key, count, value), queue),
        zadd(key, ...entries) {
          const [first, ...rest] = entries;
          if (first) tx.zadd(key, first, ...rest);
          return queue;
        },
        zrem: (key, member) => (tx.zrem(key, member), queue),
        exec: () => tx.exec(),
      };
      return queue;
    },
    ping: async () => void (await redis.ping()),
    // REST: there is no connection to close.
    close: async () => undefined,
  };
}
