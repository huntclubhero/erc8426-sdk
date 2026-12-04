import type { Env, StoreClient } from "./store";
import { redisProtocolStore } from "./storeRedis";
import { upstashFromEnv } from "./storeUpstash";

/// Which store the environment asks for, and why. Kept apart from the
/// client so it can be checked without opening anything.
///
/// The Upstash REST names win when both kinds are set. A deployment that
/// worked before this choice existed keeps the store it had: the Vercel
/// integration for Upstash sets REDIS_URL next to the REST names, and
/// such a project must not move from REST to a socket per function by
/// itself. To use REDIS_URL, take the REST names out of the environment.
export type StoreChoice =
  | { kind: "memory" }
  | { kind: "upstash"; ignoredRedisUrl: boolean }
  | { kind: "redis"; url: string }
  | { kind: "invalid"; reason: string };

export function chooseStore(env: Env = process.env): StoreChoice {
  const rest = Boolean((env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL) && (env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN));
  const url = env.REDIS_URL?.trim();
  if (rest) return { kind: "upstash", ignoredRedisUrl: Boolean(url) };
  if (!url) return { kind: "memory" };
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    return { kind: "invalid", reason: "REDIS_URL is not a URL" };
  }
  if (protocol !== "redis:" && protocol !== "rediss:") return { kind: "invalid", reason: "REDIS_URL must start with redis:// or rediss://" };
  return { kind: "redis", url };
}

const g = globalThis as unknown as { __erc8426Store?: { key: string; store: StoreClient | null } };

/// The one store client of this process, or null when no store is
/// configured (a single process then keeps everything in memory). Kept on
/// globalThis like the runtimes, so every route bundle and the timer share
/// one connection. Creating it opens nothing: the Redis protocol client
/// connects on its first command, so a build never reaches for the store.
export function storeFromEnv(env: Env = process.env): StoreClient | null {
  const choice = chooseStore(env);
  if (choice.kind === "invalid") throw new Error(`${choice.reason}. Fix it or remove it; see .env.example.`);
  const key = choice.kind === "redis" ? `redis:${choice.url}` : choice.kind === "upstash" ? `upstash:${env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL}` : "memory";
  if (g.__erc8426Store?.key === key) return g.__erc8426Store.store;
  const previous = g.__erc8426Store?.store;
  if (previous) void previous.close().catch(() => undefined);
  let store: StoreClient | null = null;
  if (choice.kind === "upstash") {
    store = upstashFromEnv(env);
    if (choice.ignoredRedisUrl) {
      console.warn("[store] REDIS_URL is set and not used: the Upstash REST names are set too, and they win. Remove UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN, KV_REST_API_URL and KV_REST_API_TOKEN to use REDIS_URL.");
    }
  } else if (choice.kind === "redis") {
    store = redisProtocolStore(choice.url);
  }
  g.__erc8426Store = { key, store };
  return store;
}

/// Close the process's store client, if one was made. For shutdown.
export async function closeStore(): Promise<void> {
  const held = g.__erc8426Store;
  g.__erc8426Store = undefined;
  if (held?.store) await held.store.close().catch(() => undefined);
}
