import type { Redis } from "@upstash/redis";

import { chooseStore } from "../lib/storeFromEnv";
import { upstashStore } from "../lib/storeUpstash";
import { describe, expect, it } from "vitest";

import { storeContract } from "./storeContract";

/// An in-memory stand-in for the Upstash client, covering exactly the commands
/// the app sends. Every command is synchronous under the hood and
/// multi().exec() runs its queue without yielding, so a transaction is atomic
/// against the other callers of a test, as MULTI/EXEC is on a server.
///
/// It stands where the REST service would be: the Upstash client of the app
/// (lib/storeUpstash.ts) is built on it, and the list of checks it is held
/// to (storeContract.ts) is the one the Redis protocol client passes on a
/// real server.
class FakeRedis {
  readonly strings = new Map<string, string>();
  readonly sets = new Map<string, Set<string>>();
  readonly lists = new Map<string, string[]>();
  readonly zsets = new Map<string, Map<string, number>>();
  /// When a string key expires, by this process's clock.
  readonly expires = new Map<string, number>();

  // Synchronous core.
  private sweep_(k: string): void {
    const at = this.expires.get(k);
    if (at !== undefined && Date.now() >= at) {
      this.expires.delete(k);
      this.strings.delete(k);
    }
  }
  private set_(k: string, v: unknown, opts?: { nx?: boolean; ex?: number }): "OK" | null {
    this.sweep_(k);
    if (opts?.nx && this.strings.has(k)) return null;
    this.strings.set(k, String(v));
    if (opts?.ex) this.expires.set(k, Date.now() + opts.ex * 1000);
    else this.expires.delete(k);
    return "OK";
  }
  private del_(...keys: string[]): number {
    let n = 0;
    for (const k of keys) {
      this.sweep_(k);
      this.expires.delete(k);
      for (const m of [this.strings, this.sets, this.lists, this.zsets]) if (m.delete(k)) n += 1;
    }
    return n;
  }
  private sadd_(k: string, ...members: string[]): number {
    const s = this.sets.get(k) ?? new Set<string>();
    const before = s.size;
    for (const m of members) s.add(String(m));
    this.sets.set(k, s);
    return s.size - before;
  }
  private srem_(k: string, ...members: string[]): number {
    const s = this.sets.get(k);
    if (!s) return 0;
    let n = 0;
    for (const m of members) if (s.delete(String(m))) n += 1;
    if (s.size === 0) this.sets.delete(k);
    return n;
  }
  private rpush_(k: string, ...values: string[]): number {
    const l = this.lists.get(k) ?? [];
    l.push(...values.map(String));
    this.lists.set(k, l);
    return l.length;
  }
  private lrem_(k: string, count: number, value: string): number {
    const l = this.lists.get(k);
    if (!l) return 0;
    let removed = 0;
    if (count === 0) {
      const kept = l.filter((v) => v !== value);
      removed = l.length - kept.length;
      this.lists.set(k, kept);
    } else if (count > 0) {
      for (let i = 0; i < l.length && removed < count; ) {
        if (l[i] === value) {
          l.splice(i, 1);
          removed += 1;
        } else i += 1;
      }
    } else {
      for (let i = l.length - 1; i >= 0 && removed < -count; i -= 1) {
        if (l[i] === value) {
          l.splice(i, 1);
          removed += 1;
        }
      }
    }
    if ((this.lists.get(k) ?? []).length === 0) this.lists.delete(k);
    return removed;
  }
  private zadd_(k: string, ...entries: Array<{ score: number; member: string }>): number {
    const z = this.zsets.get(k) ?? new Map<string, number>();
    let added = 0;
    for (const e of entries) {
      if (!z.has(e.member)) added += 1;
      z.set(e.member, e.score);
    }
    this.zsets.set(k, z);
    return added;
  }
  private zrem_(k: string, ...members: string[]): number {
    const z = this.zsets.get(k);
    if (!z) return 0;
    let n = 0;
    for (const m of members) if (z.delete(m)) n += 1;
    if (z.size === 0) this.zsets.delete(k);
    return n;
  }

  // The async surface kv.ts calls.
  async get(k: string): Promise<string | null> {
    this.sweep_(k);
    return this.strings.get(k) ?? null;
  }
  async set(k: string, v: unknown, opts?: { nx?: boolean; ex?: number }): Promise<"OK" | null> {
    return this.set_(k, v, opts);
  }
  async getdel(k: string): Promise<string | null> {
    this.sweep_(k);
    const v = this.strings.get(k) ?? null;
    this.strings.delete(k);
    this.expires.delete(k);
    return v;
  }
  async incr(k: string): Promise<number> {
    this.sweep_(k);
    const n = Number(this.strings.get(k) ?? "0") + 1;
    this.strings.set(k, String(n));
    return n;
  }
  async expire(k: string, seconds: number): Promise<number> {
    this.sweep_(k);
    if (!this.strings.has(k)) return 0;
    this.expires.set(k, Date.now() + seconds * 1000);
    return 1;
  }
  async ping(): Promise<string> {
    return "PONG";
  }
  async del(...keys: string[]): Promise<number> {
    return this.del_(...keys);
  }
  async sadd(k: string, ...members: string[]): Promise<number> {
    return this.sadd_(k, ...members);
  }
  async srem(k: string, ...members: string[]): Promise<number> {
    return this.srem_(k, ...members);
  }
  async smembers(k: string): Promise<string[]> {
    return [...(this.sets.get(k) ?? [])];
  }
  async rpush(k: string, ...values: string[]): Promise<number> {
    return this.rpush_(k, ...values);
  }
  async lpos(k: string, value: string): Promise<number | null> {
    const i = (this.lists.get(k) ?? []).indexOf(value);
    return i < 0 ? null : i;
  }
  async llen(k: string): Promise<number> {
    return (this.lists.get(k) ?? []).length;
  }
  async lrange(k: string, start: number, stop: number): Promise<string[]> {
    const l = this.lists.get(k) ?? [];
    const end = stop < 0 ? l.length + stop + 1 : stop + 1;
    return l.slice(start, end);
  }
  async lrem(k: string, count: number, value: string): Promise<number> {
    return this.lrem_(k, count, value);
  }
  async zadd(k: string, ...entries: Array<{ score: number; member: string }>): Promise<number> {
    return this.zadd_(k, ...entries);
  }
  async zrem(k: string, ...members: string[]): Promise<number> {
    return this.zrem_(k, ...members);
  }
  async zscore(k: string, member: string): Promise<number | null> {
    return this.zsets.get(k)?.get(member) ?? null;
  }
  async zrange(k: string, min: number | string, max: number | string, opts?: { byScore?: boolean }): Promise<string[]> {
    const z = this.zsets.get(k) ?? new Map<string, number>();
    const entries = [...z.entries()].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
    if (!opts?.byScore) throw new Error("fake zrange supports byScore only");
    const bound = (v: number | string, fallback: number) => (v === "-inf" ? -Infinity : v === "+inf" ? Infinity : typeof v === "number" ? v : fallback);
    const lo = bound(min, -Infinity);
    const hi = bound(max, Infinity);
    return entries.filter(([, score]) => score >= lo && score <= hi).map(([m]) => m);
  }
  /// The two scripts the app runs, emulated here, atomically: CLAIM_SLOT
  /// (the Apple device slots) and the lock's release of its own lease.
  async eval(script: string, keys: string[], args: string[]): Promise<string | number> {
    if (script.includes("redis.call('get', KEYS[1]) == ARGV[1]")) {
      this.sweep_(keys[0]!);
      return this.strings.get(keys[0]!) === args[0] ? this.del_(keys[0]!) : 0;
    }
    if (!script.includes("RPUSH")) throw new Error("fake eval knows CLAIM_SLOT and the lock release only");
    const [live] = keys as [string];
    const [device, cap, needsSlot] = args as [string, string, string];
    const l = this.lists.get(live) ?? [];
    if (l.includes(device)) return "live";
    if (needsSlot === "1" && l.length >= Number(cap)) return "full";
    this.rpush_(live, device);
    return "added";
  }
  multi() {
    const queue: Array<() => unknown> = [];
    const tx = {
      set: (k: string, v: unknown, o?: { nx?: boolean }) => (queue.push(() => this.set_(k, v, o)), tx),
      del: (...keys: string[]) => (queue.push(() => this.del_(...keys)), tx),
      sadd: (k: string, ...m: string[]) => (queue.push(() => this.sadd_(k, ...m)), tx),
      srem: (k: string, ...m: string[]) => (queue.push(() => this.srem_(k, ...m)), tx),
      rpush: (k: string, ...v: string[]) => (queue.push(() => this.rpush_(k, ...v)), tx),
      lrem: (k: string, c: number, v: string) => (queue.push(() => this.lrem_(k, c, v)), tx),
      zadd: (k: string, ...e: Array<{ score: number; member: string }>) => (queue.push(() => this.zadd_(k, ...e)), tx),
      zrem: (k: string, ...m: string[]) => (queue.push(() => this.zrem_(k, ...m)), tx),
      exec: async (): Promise<unknown[]> => queue.map((q) => q()),
    };
    return tx;
  }
}

const RUN = "t:";
const fake = new FakeRedis();
const store = upstashStore(fake as unknown as Redis);

storeContract("Upstash client on the in-memory stand in", () => store, RUN);

describe("which store the environment asks for", () => {
  const rest = { UPSTASH_REDIS_REST_URL: "https://example.upstash.io", UPSTASH_REDIS_REST_TOKEN: "t" };
  it("none configured: memory", () => {
    expect(chooseStore({})).toEqual({ kind: "memory" });
    expect(chooseStore({ REDIS_URL: "  " })).toEqual({ kind: "memory" });
    // Half of a pair is not a store.
    expect(chooseStore({ UPSTASH_REDIS_REST_URL: "https://example.upstash.io" })).toEqual({ kind: "memory" });
  });
  it("the Upstash REST names, either pair", () => {
    expect(chooseStore(rest)).toEqual({ kind: "upstash", ignoredRedisUrl: false });
    expect(chooseStore({ KV_REST_API_URL: "https://example.upstash.io", KV_REST_API_TOKEN: "t" })).toEqual({ kind: "upstash", ignoredRedisUrl: false });
  });
  it("REDIS_URL alone: the Redis protocol, with or without TLS", () => {
    expect(chooseStore({ REDIS_URL: "redis://127.0.0.1:6379" })).toEqual({ kind: "redis", url: "redis://127.0.0.1:6379" });
    expect(chooseStore({ REDIS_URL: "rediss://default:secret@store.example:6380/0" })).toEqual({ kind: "redis", url: "rediss://default:secret@store.example:6380/0" });
  });
  it("both: the REST names win, and it says REDIS_URL was passed over", () => {
    expect(chooseStore({ ...rest, REDIS_URL: "redis://127.0.0.1:6379" })).toEqual({ kind: "upstash", ignoredRedisUrl: true });
    expect(chooseStore({ KV_REST_API_URL: "https://example.upstash.io", KV_REST_API_TOKEN: "t", REDIS_URL: "rediss://x.example:6379" })).toEqual({ kind: "upstash", ignoredRedisUrl: true });
  });
  it("a REDIS_URL that is not a Redis URL is refused, not guessed at", () => {
    expect(chooseStore({ REDIS_URL: "https://example.upstash.io" }).kind).toBe("invalid");
    expect(chooseStore({ REDIS_URL: "127.0.0.1:6379" }).kind).toBe("invalid");
    expect(chooseStore({ REDIS_URL: "not a url" }).kind).toBe("invalid");
  });
});
