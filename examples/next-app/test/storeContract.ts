import { randomUUID } from "node:crypto";

import { MAX_REGISTRATIONS_PER_PASS, MAX_PUSH_TOKENS_PER_PASS, SUPERSEDED_PUSH_WINDOW_MS, type ApplePassRecord, type DeviceRegistration } from "@erc8426/apple";
import { describe, expect, it } from "vitest";

import { redisApplePassStore, redisGoogleObjectStore, storeKv, underLimit, withLock } from "../lib/kv";
import type { StoreClient } from "../lib/store";

/// One list of checks for every store client. The Upstash client runs it on
/// an in-memory stand-in (kv.test.ts) and the Redis protocol client on a
/// real server (storeRedis.test.ts), so the two are held to one behaviour:
/// what the issuer's KeyValueStore promises, the Apple device slots and
/// their Lua script, the lock and the counters.
///
/// Nothing here reaches into a client. State is read back through the
/// StoreClient itself, and every test keeps to keys under a prefix of its
/// own, so the list is safe on a server other tests are using.

const PASS_TYPE = "pass.example.test";
const tok = (i: number) => i.toString(16).padStart(64, "0");
const reg = (device: string, pushToken: string, serial = "one"): DeviceRegistration => ({ deviceLibraryIdentifier: device, passTypeIdentifier: PASS_TYPE, serial, pushToken });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const many = <T>(n: number, fn: (i: number) => Promise<T>): Promise<T[]> => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));

async function atLaterTime<T>(offsetMs: number, fn: () => Promise<T>): Promise<T> {
  const realNow = Date.now;
  Date.now = () => realNow() + offsetMs;
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}

export function storeContract(name: string, getStore: () => StoreClient, runPrefix: string): void {
  const fresh = () => `${runPrefix}${randomUUID()}:`;

  describe(`KeyValueStore (${name})`, () => {
    const setup = () => {
      const p = fresh();
      return { kv: storeKv(getStore()), k: (key: string) => `${p}${key}` };
    };

    it("get, set and del", async () => {
      const { kv, k } = setup();
      expect(await kv.get(k("a"))).toBeNull();
      expect(await kv.set(k("a"), "1")).toBe(true);
      expect(await kv.get(k("a"))).toBe("1");
      expect(await kv.set(k("a"), "2")).toBe(true);
      expect(await kv.get(k("a"))).toBe("2");
      await kv.del(k("a"));
      expect(await kv.get(k("a"))).toBeNull();
      // Deleting what is not there is not an error.
      await kv.del(k("a"));
    });

    it("a value comes back as the string that was written", async () => {
      const { kv, k } = setup();
      for (const value of ['{"a":1,"b":[true,null]}', "12345678901234567890", "true", " padded ", "line\nbreak", String.fromCodePoint(0xe9, 0x4e2d, 0x1f600), ""]) {
        await kv.set(k("v"), value);
        expect(await kv.get(k("v"))).toBe(value);
      }
    });

    // The waits below are generous on purpose. A key's life is counted by
    // the store's wall clock, and a clock that is being corrected (a virtual
    // machine's can be set back most of a second, every half minute) makes
    // a key outlive its ttl by that much. So "gone" is asked well after the
    // ttl, and "still there" only of keys with a long one.
    it("set with ttlSeconds expires", async () => {
      const { kv, k } = setup();
      expect(await kv.set(k("long"), "v", { ttlSeconds: 60 })).toBe(true);
      expect(await kv.get(k("long"))).toBe("v");
      expect(await kv.set(k("short"), "v", { ttlSeconds: 1 })).toBe(true);
      await sleep(2_500);
      expect(await kv.get(k("short"))).toBeNull();
      expect(await kv.get(k("long"))).toBe("v");
    });

    it("onlyIfAbsent writes once and leaves the first value", async () => {
      const { kv, k } = setup();
      expect(await kv.set(k("n"), "first", { onlyIfAbsent: true })).toBe(true);
      expect(await kv.set(k("n"), "second", { onlyIfAbsent: true })).toBe(false);
      expect(await kv.get(k("n"))).toBe("first");
      // With a ttl as well (the lease the sync and the lock take): held
      // while it lasts, and free to take again once it has run out.
      expect(await kv.set(k("held"), "1", { onlyIfAbsent: true, ttlSeconds: 60 })).toBe(true);
      expect(await kv.set(k("held"), "2", { onlyIfAbsent: true, ttlSeconds: 60 })).toBe(false);
      expect(await kv.get(k("held"))).toBe("1");
      expect(await kv.set(k("lease"), "1", { onlyIfAbsent: true, ttlSeconds: 1 })).toBe(true);
      await sleep(2_500);
      expect(await kv.set(k("lease"), "2", { onlyIfAbsent: true, ttlSeconds: 60 })).toBe(true);
      expect(await kv.get(k("lease"))).toBe("2");
    });

    it("onlyIfAbsent has one winner among callers at once", async () => {
      const { kv, k } = setup();
      const results = await many(40, (i) => kv.set(k("race"), `caller-${i}`, { onlyIfAbsent: true }));
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await kv.get(k("race"))).toBe(`caller-${results.indexOf(true)}`);
    });

    it("getDel hands the value to one caller", async () => {
      const { kv, k } = setup();
      expect(await kv.getDel(k("nonce"))).toBeNull();
      await kv.set(k("nonce"), "once");
      const results = await many(40, () => kv.getDel(k("nonce")));
      expect(results.filter((r) => r === "once")).toHaveLength(1);
      expect(results.filter((r) => r === null)).toHaveLength(39);
      expect(await kv.get(k("nonce"))).toBeNull();
    });

    it("set operations", async () => {
      const { kv, k } = setup();
      expect(await kv.setMembers!(k("s"))).toEqual([]);
      await kv.setAdd!(k("s"), "a");
      await kv.setAdd!(k("s"), "a");
      await kv.setAdd!(k("s"), "b");
      expect((await kv.setMembers!(k("s"))).sort()).toEqual(["a", "b"]);
      await kv.setRemove!(k("s"), "a");
      await kv.setRemove!(k("s"), "never-there");
      expect(await kv.setMembers!(k("s"))).toEqual(["b"]);
      // Members that look like numbers or JSON stay the strings they were.
      await kv.setAdd!(k("s"), "42");
      await kv.setAdd!(k("s"), '{"x":1}');
      expect((await kv.setMembers!(k("s"))).sort()).toEqual(["42", "b", '{"x":1}'].sort());
      // Callers at once lose nothing.
      await many(40, (i) => kv.setAdd!(k("crowd"), `m${i}`));
      expect((await kv.setMembers!(k("crowd"))).sort()).toEqual(Array.from({ length: 40 }, (_, i) => `m${i}`).sort());
      await many(40, (i) => (i % 2 === 0 ? kv.setRemove!(k("crowd"), `m${i}`) : Promise.resolve()));
      expect(await kv.setMembers!(k("crowd"))).toHaveLength(20);
    });

    it("incr counts every caller, and its expiry is set when the counter is made", async () => {
      const { kv, k } = setup();
      const results = await many(40, () => kv.incr!(k("hits"), 60));
      expect([...results].sort((a, b) => a - b)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
      expect(await kv.incr!(k("hits"), 60)).toBe(41);
      // The window is the one the first hit opened: a later hit does not
      // push it back. The second hit asks for ten minutes; were its ttl
      // taken, the counter would still be there for the third.
      expect(await kv.incr!(k("window"), 1)).toBe(1);
      expect(await kv.incr!(k("window"), 600)).toBe(2);
      await sleep(2_500);
      expect(await kv.incr!(k("window"), 1)).toBe(1);
    });
  });

  describe(`redisApplePassStore (${name})`, () => {
    function setup() {
      const prefix = fresh();
      const redis = getStore();
      const store = redisApplePassStore(redis, prefix);
      const liveList = (serial = "one") => redis.lrange(`${prefix}apple:recent:${PASS_TYPE}:${serial}`, 0, -1);
      const perSerialTokens = (serial = "one") => redis.smembers(`${prefix}apple:serial:${PASS_TYPE}:${serial}`);
      const supersededScore = (device: string, serial = "one") => redis.zscore(`${prefix}apple:superseded:${PASS_TYPE}:${serial}`, device);
      /// Write a registration the way the 0.2.0 store did: the row, the per-device
      /// serial set, the per-serial token set and the per-token index. No live
      /// list, no superseded set.
      const seedLegacy = async (device: string, pushToken: string, serial = "one") => {
        const key = `${prefix}apple:reg:${device}:${PASS_TYPE}:${serial}`;
        await redis.set(key, JSON.stringify(reg(device, pushToken, serial)));
        await redis.sadd(`${prefix}apple:device:${device}:${PASS_TYPE}`, serial);
        await redis.sadd(`${prefix}apple:serial:${PASS_TYPE}:${serial}`, pushToken);
        await redis.sadd(`${prefix}apple:token:${pushToken}`, key);
      };
      const fill = async (n = MAX_REGISTRATIONS_PER_PASS, serial = "one") => {
        for (let i = 0; i < n; i++) expect(await store.register(reg(`dev${i}`, tok(i), serial))).toBe(true);
      };
      return { store, liveList, perSerialTokens, supersededScore, seedLegacy, fill };
    }

    it("a pass record keeps its dates and its bytes", async () => {
      const { store } = setup();
      expect(await store.getPass("none")).toBeNull();
      const record = {
        serial: "one",
        authenticationToken: "a".repeat(32),
        retiredAuthenticationTokens: ["b".repeat(32)],
        retiredAt: [1_700_000_000_000],
        updatedAt: new Date("2026-01-02T03:04:05.678Z"),
        images: { icon: new Uint8Array([0, 1, 2, 253, 254, 255]) },
      } as unknown as ApplePassRecord;
      await store.putPass(record);
      const back = (await store.getPass("one")) as unknown as typeof record & { images: { icon: Uint8Array } };
      expect(back.updatedAt).toBeInstanceOf(Date);
      expect(back.updatedAt.toISOString()).toBe("2026-01-02T03:04:05.678Z");
      expect(back.images.icon).toBeInstanceOf(Uint8Array);
      expect([...back.images.icon]).toEqual([0, 1, 2, 253, 254, 255]);
      expect(back.retiredAuthenticationTokens).toEqual(["b".repeat(32)]);
    });

    it("refuses a newcomer at the cap and evicts nobody", async () => {
      const { store, fill, liveList } = setup();
      await fill();
      expect(await store.register(reg("intruder", tok(100)))).toBe("full");
      expect(await liveList()).toHaveLength(MAX_REGISTRATIONS_PER_PASS);
      const pushed = await store.pushTokensForSerial(PASS_TYPE, "one");
      expect(pushed).toHaveLength(MAX_REGISTRATIONS_PER_PASS);
      expect(pushed).toContain(tok(0));
      expect(pushed).not.toContain(tok(100));
      // The refused device left nothing behind.
      expect(await store.serialsForDevice("intruder", PASS_TYPE)).toEqual([]);
      // Another serial is capped on its own.
      expect(await store.register(reg("b0", tok(500), "two"))).toBe(true);
      expect(await store.pushTokensForSerial(PASS_TYPE, "two")).toEqual([tok(500)]);
    });

    it("a live device re-registering at the cap keeps its slot and rotates its token", async () => {
      const { store, fill, liveList, perSerialTokens } = setup();
      await fill();
      expect(await store.register(reg("dev3", tok(900)))).toBe(false);
      expect(await liveList()).toHaveLength(MAX_REGISTRATIONS_PER_PASS);
      expect((await liveList()).filter((d) => d === "dev3")).toHaveLength(1);
      const pushed = await store.pushTokensForSerial(PASS_TYPE, "one");
      expect(pushed).toHaveLength(MAX_REGISTRATIONS_PER_PASS);
      expect(pushed).toContain(tok(900));
      expect(pushed).not.toContain(tok(3));
      // The per-serial token set follows the token (A6).
      expect(await perSerialTokens()).toContain(tok(900));
      expect(await perSerialTokens()).not.toContain(tok(3));
      await store.unregister("dev3", PASS_TYPE, "one");
      expect(await perSerialTokens()).not.toContain(tok(900));
      expect(await liveList()).toHaveLength(MAX_REGISTRATIONS_PER_PASS - 1);
    });

    it("supersede frees the slots; superseded devices stay listed and pushed within the window, not after", async () => {
      const { store, fill, liveList } = setup();
      await fill();
      expect(await store.register(reg("new0", tok(50)))).toBe("full");
      await store.supersede(PASS_TYPE, "one");
      expect(await liveList()).toEqual([]);
      expect(await store.register(reg("new0", tok(50)))).toBe(true);
      expect(await store.serialsForDevice("dev0", PASS_TYPE)).toEqual(["one"]);
      const pushed = await store.pushTokensForSerial(PASS_TYPE, "one");
      expect(pushed).toContain(tok(0));
      expect(pushed).toContain(tok(50));
      expect(pushed.at(-1)).toBe(tok(50));
      expect(pushed.length).toBeLessThanOrEqual(MAX_PUSH_TOKENS_PER_PASS);
      // A superseded device that adds the current pass rejoins the live set.
      expect(await store.register(reg("dev0", tok(60)))).toBe(false);
      expect(await liveList()).toEqual(["new0", "dev0"]);
      // Past the window the superseded rows stop receiving pushes but still answer the list call.
      await atLaterTime(SUPERSEDED_PUSH_WINDOW_MS + 1000, async () => {
        const later = await store.pushTokensForSerial(PASS_TYPE, "one");
        expect(later.sort()).toEqual([tok(50), tok(60)].sort());
        expect(await store.serialsForDevice("dev1", PASS_TYPE)).toEqual(["one"]);
      });
      // supersede on an empty live list is a no-op.
      await store.supersede(PASS_TYPE, "nothing");
    });

    it("a legacy (0.2.0-shaped) registration keeps receiving pushes and keeps its slot on re-register", async () => {
      const { store, seedLegacy, liveList, perSerialTokens } = setup();
      await seedLegacy("old0", tok(0));
      await seedLegacy("old1", tok(1));
      // No live list, no superseded set: the tokens still come from the per-serial set.
      expect(await liveList()).toEqual([]);
      expect((await store.pushTokensForSerial(PASS_TYPE, "one")).sort()).toEqual([tok(0), tok(1)].sort());
      expect(await store.serialsForDevice("old0", PASS_TYPE)).toEqual(["one"]);
      // Newcomers fill the cap next to the legacy rows.
      for (let i = 0; i < MAX_REGISTRATIONS_PER_PASS; i++) expect(await store.register(reg(`new${i}`, tok(100 + i)))).toBe(true);
      expect(await store.register(reg("intruder", tok(999)))).toBe("full");
      // A legacy device re-registering at the cap is not refused: it joins the live list.
      expect(await store.register(reg("old0", tok(10)))).toBe(false);
      expect(await liveList()).toContain("old0");
      expect(await liveList()).toHaveLength(MAX_REGISTRATIONS_PER_PASS + 1);
      // And it counts once, with its new token; the one still untouched keeps its old token.
      const pushed = await store.pushTokensForSerial(PASS_TYPE, "one");
      expect(pushed.filter((t) => t === tok(10))).toHaveLength(1);
      expect(pushed).not.toContain(tok(0));
      expect(pushed).toContain(tok(1));
      expect(pushed).toHaveLength(MAX_REGISTRATIONS_PER_PASS + 2);
      expect(await perSerialTokens()).not.toContain(tok(0));
      // Re-registering again is the ordinary live path.
      expect(await store.register(reg("old0", tok(11)))).toBe(false);
      expect((await liveList()).filter((d) => d === "old0")).toHaveLength(1);
      // An APNs 410 for a legacy token removes the legacy row like any other.
      await store.removePushToken(tok(1));
      expect(await store.pushTokensForSerial(PASS_TYPE, "one")).not.toContain(tok(1));
      expect(await store.serialsForDevice("old1", PASS_TYPE)).toEqual([]);
    });

    it("a superseded device past the push window is not revived through the legacy path", async () => {
      const { store, fill } = setup();
      await fill(2);
      await store.supersede(PASS_TYPE, "one");
      await atLaterTime(SUPERSEDED_PUSH_WINDOW_MS + 1000, async () => {
        expect(await store.pushTokensForSerial(PASS_TYPE, "one")).toEqual([]);
      });
    });

    it("a superseded device that loses the race for the last slot stays superseded, nothing deleted (A4)", async () => {
      const { store, fill, liveList, supersededScore, perSerialTokens } = setup();
      await fill(2);
      await atLaterTime(-60_000, () => store.supersede(PASS_TYPE, "one"));
      const oldScore = await supersededScore("dev1");
      expect(oldScore).not.toBeNull();
      // Nine newcomers, one slot left; the two superseded devices race for it.
      for (let i = 0; i < MAX_REGISTRATIONS_PER_PASS - 1; i++) expect(await store.register(reg(`new${i}`, tok(100 + i)))).toBe(true);
      const [a, b] = await Promise.all([store.register(reg("dev0", tok(70))), store.register(reg("dev1", tok(71)))]);
      expect([a, b].filter((x) => x === "full")).toHaveLength(1);
      expect([a, b].filter((x) => x === false)).toHaveLength(1);
      expect(await liveList()).toHaveLength(MAX_REGISTRATIONS_PER_PASS);
      const loser = a === "full" ? "dev0" : "dev1";
      const loserOld = loser === "dev0" ? tok(0) : tok(1);
      const loserNew = loser === "dev0" ? tok(70) : tok(71);
      // Untouched: still superseded with its old score and old token, still listed, still pushed.
      expect(await liveList()).not.toContain(loser);
      expect(await supersededScore(loser)).toBe(oldScore);
      expect(await store.serialsForDevice(loser, PASS_TYPE)).toEqual(["one"]);
      const pushed = await store.pushTokensForSerial(PASS_TYPE, "one");
      expect(pushed).toContain(loserOld);
      expect(pushed).not.toContain(loserNew);
      expect(await perSerialTokens()).toContain(loserOld);
      expect(await perSerialTokens()).not.toContain(loserNew);
      // It is still refused while the pass is full, and admitted once a slot frees.
      expect(await store.register(reg(loser, loserNew))).toBe("full");
      await store.unregister("new0", PASS_TYPE, "one");
      expect(await store.register(reg(loser, loserNew))).toBe(false);
      expect(await supersededScore(loser)).toBeNull();
    });

    it("a double-register of the same new device lands once in the live list (A5)", async () => {
      const { store, liveList } = setup();
      const results = await Promise.all([store.register(reg("twin", tok(1))), store.register(reg("twin", tok(1))), store.register(reg("twin", tok(1)))]);
      expect(results.filter((r) => r === true)).toHaveLength(1);
      expect(results.filter((r) => r === false)).toHaveLength(2);
      expect(await liveList()).toEqual(["twin"]);
      expect(await store.pushTokensForSerial(PASS_TYPE, "one")).toEqual([tok(1)]);
      // A twin at the cap: one is refused, the other is kept exactly once.
      for (let i = 0; i < MAX_REGISTRATIONS_PER_PASS - 2; i++) expect(await store.register(reg(`d${i}`, tok(10 + i)))).toBe(true);
      const race = await Promise.all([store.register(reg("last", tok(90))), store.register(reg("last", tok(90))), store.register(reg("other", tok(91)))]);
      expect(await liveList()).toHaveLength(MAX_REGISTRATIONS_PER_PASS);
      expect((await liveList()).filter((d) => d === "last")).toHaveLength(1);
      expect(race.filter((r) => r === "full")).toHaveLength(1);
      expect(await liveList()).not.toContain("other");
      expect(await store.serialsForDevice("other", PASS_TYPE)).toEqual([]);
    });

    it("concurrent newcomers never exceed the cap", async () => {
      const { store, liveList } = setup();
      const results = await Promise.all(Array.from({ length: MAX_REGISTRATIONS_PER_PASS + 5 }, (_, i) => store.register(reg(`c${i}`, tok(i)))));
      expect(results.filter((r) => r === "full")).toHaveLength(5);
      const live = await liveList();
      expect(live).toHaveLength(MAX_REGISTRATIONS_PER_PASS);
      expect(await store.pushTokensForSerial(PASS_TYPE, "one")).toHaveLength(MAX_REGISTRATIONS_PER_PASS);
      for (const d of live) expect(await store.serialsForDevice(d, PASS_TYPE)).toEqual(["one"]);
      const refused = Array.from({ length: MAX_REGISTRATIONS_PER_PASS + 5 }, (_, i) => `c${i}`).filter((d) => !live.includes(d));
      for (const d of refused) expect(await store.serialsForDevice(d, PASS_TYPE)).toEqual([]);
    });
  });

  describe(`the rest of lib/kv.ts (${name})`, () => {
    it("the Google object store reads back what it wrote", async () => {
      const store = redisGoogleObjectStore(getStore(), fresh());
      expect(await store.get("s1")).toBeNull();
      const record = { objectSuffix: "obj_1", vertical: "generic" as const, owner: "0xabc", hash: "h", superseded: false };
      await store.put("s1", record);
      expect(await store.get("s1")).toEqual(record);
      await store.delete("s1");
      expect(await store.get("s1")).toBeNull();
    });

    it("underLimit lets `limit` hits through per window, however they arrive", async () => {
      const redis = getStore();
      const key = `${fresh()}limit`;
      const results = await many(12, () => underLimit(redis, key, 5, 3600));
      expect(results.filter(Boolean)).toHaveLength(5);
      expect(await underLimit(redis, key, 5, 3600)).toBe(false);
      // Another key has a count of its own.
      expect(await underLimit(redis, `${key}:other`, 5, 3600)).toBe(true);
    });

    it("withLock lets one holder in at a time and frees only its own lease", async () => {
      const redis = getStore();
      const key = `${fresh()}lock`;
      let inside = 0;
      let most = 0;
      const order: number[] = [];
      await many(6, (i) =>
        withLock(redis, key, async () => {
          inside += 1;
          most = Math.max(most, inside);
          await sleep(30);
          order.push(i);
          inside -= 1;
        }),
      );
      expect(most).toBe(1);
      expect(order).toHaveLength(6);
      // Freed when the holder is done, also when it throws.
      await expect(withLock(redis, key, () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
      expect(await redis.get(key)).toBeNull();
      // A lease someone else holds is not taken, and not released by the one who gave up.
      await redis.set(key, "someone-else", { ex: 30 });
      await expect(withLock(redis, key, async () => "never", 60, 400)).rejects.toThrow("operator busy");
      expect(await redis.get(key)).toBe("someone-else");
      await redis.del(key);
    });

    it("multi runs its queue together and reports each result", async () => {
      const redis = getStore();
      const p = fresh();
      const results = await redis
        .multi()
        .set(`${p}a`, "1")
        .sadd(`${p}s`, "x")
        .sadd(`${p}s`, "x")
        .zadd(`${p}z`, { score: 5, member: "five" }, { score: 1, member: "one" }, { score: 3, member: "three" })
        .srem(`${p}s`, "nobody")
        .del(`${p}never`)
        .exec();
      expect(results).toHaveLength(6);
      expect(results.slice(1)).toEqual([1, 0, 3, 0, 0]);
      expect(await redis.get(`${p}a`)).toBe("1");
      expect(await redis.zrangeByScore(`${p}z`, "-inf", "+inf")).toEqual(["one", "three", "five"]);
      expect(await redis.zrangeByScore(`${p}z`, 2, 5)).toEqual(["three", "five"]);
      expect(await redis.zscore(`${p}z`, "three")).toBe(3);
      expect(await redis.zscore(`${p}z`, "nobody")).toBeNull();
      await redis.multi().zrem(`${p}z`, "one").lrem(`${p}l`, 0, "x").exec();
      expect(await redis.zrangeByScore(`${p}z`, "-inf", "+inf")).toEqual(["three", "five"]);
      expect(await redis.lpos(`${p}l`, "x")).toBeNull();
      expect(await redis.lrange(`${p}l`, 0, -1)).toEqual([]);
    });

    it("answers a ping", async () => {
      await expect(getStore().ping()).resolves.toBeUndefined();
    });
  });
}
