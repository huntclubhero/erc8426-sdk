import { randomUUID } from "node:crypto";
import net from "node:net";

import { createClient } from "@redis/client";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { StoreUnavailableError, type StoreClient } from "../lib/store";
import { describeStore, redisProtocolStore } from "../lib/storeRedis";
import { storeContract } from "./storeContract";

/// The Redis protocol client against a real server: any Redis 6.2 or later,
/// or any Valkey. It needs one to talk to:
///
///   REDIS_TEST_URL=redis://127.0.0.1:6379 pnpm test
///
/// Without REDIS_TEST_URL every test here is skipped, and says so. The
/// tests write under a key prefix of their own and delete what they wrote;
/// they never flush the server.
const url = process.env.REDIS_TEST_URL;
const RUN = `erc8426-test:${randomUUID()}:`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!url)(`Redis protocol client${url ? "" : " (skipped: set REDIS_TEST_URL to a Redis or Valkey to run it)"}`, () => {
  let shared: StoreClient | undefined;
  const store = () => (shared ??= redisProtocolStore(url!, { log: () => undefined }));

  afterAll(async () => {
    await shared?.close();
    // Take away what this run wrote, and nothing else. One try: where the
    // server cannot be reached the tests above have said so already.
    const admin = createClient({ url: url!, RESP: 2, maintNotifications: "disabled", socket: { connectTimeout: 3_000, reconnectStrategy: false } });
    admin.on("error", () => undefined);
    try {
      await admin.connect();
      let cursor = "0";
      do {
        const reply = await admin.sendCommand<[string, string[]]>(["SCAN", cursor, "MATCH", `${RUN}*`, "COUNT", "500"]);
        cursor = reply[0];
        if (reply[1].length > 0) await admin.sendCommand(["DEL", ...reply[1]]);
      } while (cursor !== "0");
      await admin.close();
    } catch {
      admin.destroy();
    }
  });

  storeContract("Redis protocol client on a real server", store, RUN);

  describe("what only a connection can get wrong", () => {
    /// A TCP relay in front of the real server, so a test can take the
    /// connection away, refuse new ones, or swallow what is sent.
    async function relay() {
      const target = new URL(url!);
      const sockets = new Set<net.Socket>();
      let swallow = false;
      let accepted = 0;
      const onConnection = (client: net.Socket) => {
        accepted += 1;
        const upstream = net.connect({ host: target.hostname, port: Number(target.port || 6379) });
        sockets.add(client).add(upstream);
        client.on("data", (chunk) => {
          if (!swallow) upstream.write(chunk);
        });
        upstream.on("data", (chunk) => {
          if (!swallow) client.write(chunk);
        });
        for (const [a, b] of [
          [client, upstream],
          [upstream, client],
        ] as const) {
          a.on("error", () => undefined);
          a.on("close", () => {
            sockets.delete(a);
            b.destroy();
          });
        }
      };
      let server = net.createServer(onConnection);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as net.AddressInfo).port;
      const dropAll = () => {
        for (const s of sockets) s.destroy();
      };
      return {
        // The scheme, the user and the password of the real server, at the relay's port.
        url: `${target.protocol}//${target.username || target.password ? `${target.username}:${target.password}@` : ""}127.0.0.1:${port}${target.pathname}`,
        accepted: () => accepted,
        /// Cut every open connection; new ones are still accepted.
        dropAll,
        /// Stop listening and cut every connection: the store is down.
        async down() {
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
            dropAll();
          });
        },
        /// Listen again on the same port: the store is back.
        async up() {
          server = net.createServer(onConnection);
          await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
        },
        /// Accept and keep connections, and pass nothing on, either way.
        swallow(on: boolean) {
          swallow = on;
        },
        async close() {
          dropAll();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        },
      };
    }

    const open: Array<{ close(): Promise<void> }> = [];
    afterEach(async () => {
      for (const thing of open.splice(0).reverse()) await thing.close().catch(() => undefined);
    });
    async function setup(timeoutMs = 600) {
      const r = await relay();
      const lines: string[] = [];
      const s = redisProtocolStore(r.url, { timeoutMs, log: (line) => lines.push(line) });
      open.push(r, s);
      return { r, s, lines, key: `${RUN}${randomUUID()}` };
    }

    it("opens nothing until the first command", async () => {
      const { r, s } = await setup();
      await sleep(150);
      expect(r.accepted()).toBe(0);
      await s.ping();
      expect(r.accepted()).toBe(1);
    });

    it("uses one connection for every caller", async () => {
      const { r, s, key } = await setup();
      await Promise.all(Array.from({ length: 50 }, (_, i) => s.set(`${key}:${i}`, String(i))));
      expect(await Promise.all(Array.from({ length: 50 }, (_, i) => s.get(`${key}:${i}`)))).toEqual(Array.from({ length: 50 }, (_, i) => String(i)));
      expect(r.accepted()).toBe(1);
    });

    it("a dropped connection is opened again, and the command after it is answered", async () => {
      const { r, s, lines, key } = await setup(2_000);
      await s.set(key, "kept");
      r.dropAll();
      // Once the client has seen the cut (a turn of the event loop), a
      // command waits for the new connection and is answered.
      await sleep(25);
      expect(await s.get(key)).toBe("kept");
      expect(r.accepted()).toBe(2);
      // And again with commands in flight, and one sent in the instant
      // before the client has seen the cut: each is answered or fails by
      // name (it is not sent twice: the store may have run it), none hangs,
      // and the client carries on afterwards.
      const inFlight = Array.from({ length: 20 }, () => s.get(key).then((v) => v, (e: unknown) => e));
      r.dropAll();
      inFlight.push(s.get(key).then((v) => v, (e: unknown) => e));
      const settled = await Promise.all(inFlight);
      for (const outcome of settled) expect(outcome === "kept" || outcome instanceof StoreUnavailableError).toBe(true);
      expect(settled.some((outcome) => outcome instanceof StoreUnavailableError)).toBe(true);
      await sleep(25);
      expect(await s.get(key)).toBe("kept");
      // One line when the connection went, one when it came back, each time.
      expect(lines.filter((l) => l.includes("Trying again"))).toHaveLength(2);
      expect(lines.filter((l) => l.includes("connected again"))).toHaveLength(2);
    });

    it("a store that is down is an error by name within the timeout, then at once, never a hang", async () => {
      const { r, s, lines, key } = await setup(600);
      await s.set(key, "v");
      await r.down();
      await sleep(25);
      const t0 = Date.now();
      const first = await s.get(key).then(() => null, (e: unknown) => e);
      const waited = Date.now() - t0;
      expect(first).toBeInstanceOf(StoreUnavailableError);
      expect((first as Error).message).toContain("cannot be reached");
      expect(waited).toBeLessThan(1_500);
      // Past the timeout the answer is immediate: nothing waits in a queue.
      await sleep(700);
      const t1 = Date.now();
      await expect(s.get(key)).rejects.toBeInstanceOf(StoreUnavailableError);
      await expect(s.multi().set(key, "x").exec()).rejects.toBeInstanceOf(StoreUnavailableError);
      await expect(s.ping()).rejects.toBeInstanceOf(StoreUnavailableError);
      expect(Date.now() - t1).toBeLessThan(200);
      expect(lines.filter((l) => l.includes("Trying again"))).toHaveLength(1);
      // The store comes back: so does the client, by itself.
      await r.up();
      let back: string | null = null;
      for (let i = 0; i < 100 && back === null; i++) {
        back = await s.get(key).catch(() => null);
        if (back === null) await sleep(100);
      }
      expect(back).toBe("v");
      expect(lines.filter((l) => l.includes("connected again"))).toHaveLength(1);
    });

    it("a store that was never there: the first command fails by name, with no address secrets in the message", async () => {
      const lines: string[] = [];
      // A port nothing listens on.
      const probe = net.createServer();
      await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
      const port = (probe.address() as net.AddressInfo).port;
      await new Promise<void>((resolve) => probe.close(() => resolve()));
      const s = redisProtocolStore(`redis://example-user:not-a-real-password@127.0.0.1:${port}`, { timeoutMs: 500, log: (l) => lines.push(l) });
      open.push(s);
      const t0 = Date.now();
      const e = await s.ping().then(() => null, (err: unknown) => err);
      expect(e).toBeInstanceOf(StoreUnavailableError);
      expect(Date.now() - t0).toBeLessThan(1_500);
      const said = `${(e as Error).message}\n${lines.join("\n")}`;
      expect(said).toContain(`127.0.0.1:${port}`);
      expect(said).not.toContain("not-a-real-password");
      expect(said).not.toContain("example-user");
      expect(describeStore("rediss://user:pw@store.example/2")).toBe("store.example:6379");
    });

    it("an answer that does not come fails the command and the next one starts on a new connection", async () => {
      const { r, s, key } = await setup(500);
      await s.set(key, "v");
      r.swallow(true);
      const t0 = Date.now();
      const e = await s.get(key).then(() => null, (err: unknown) => err);
      expect(e).toBeInstanceOf(StoreUnavailableError);
      expect((e as Error).message).toContain("gave no answer within 500 ms");
      expect(Date.now() - t0).toBeLessThan(1_500);
      r.swallow(false);
      expect(await s.get(key)).toBe("v");
      expect(r.accepted()).toBe(2);
    });

    it("a refusal by the store itself comes through as it is", async () => {
      const { s, key } = await setup();
      await s.sadd(key, "member");
      const e = await s.get(key).then(() => null, (err: unknown) => err);
      expect(e).not.toBeInstanceOf(StoreUnavailableError);
      expect((e as Error).message).toContain("WRONGTYPE");
      const script = await s.eval("return redis.call('NOSUCHCOMMAND')", [], []).then(() => null, (err: unknown) => err);
      expect(script).not.toBeInstanceOf(StoreUnavailableError);
      // The connection is none the worse for it.
      expect(await s.smembers(key)).toEqual(["member"]);
    });

    it("the Lua scripts run on the server as written", async () => {
      const { s, key } = await setup();
      // Reply types as the app reads them: a status string, an integer, nil.
      expect(await s.eval("return redis.call('SET', KEYS[1], ARGV[1])", [key], ["x"])).toBe("OK");
      expect(await s.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", [key], ["not-x"])).toBe(0);
      expect(await s.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", [key], ["x"])).toBe(1);
      expect(await s.eval("return redis.call('GET', KEYS[1])", [key], [])).toBeNull();
    });

    it("close lets go of the connection and refuses what comes after", async () => {
      const { r, s, key } = await setup();
      await s.set(key, "v");
      await s.close();
      await expect(s.get(key)).rejects.toBeInstanceOf(StoreUnavailableError);
      await sleep(100);
      expect(r.accepted()).toBe(1);
    });
  });
});
