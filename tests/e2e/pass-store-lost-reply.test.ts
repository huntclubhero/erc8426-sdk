// SPDX-License-Identifier: MIT
// A write that landed and whose reply was lost. The real @upstash/redis client
// (and ioredis, by default) sends the command again. A plain SET is the same
// the second time. SET NX and the compare-and-set script answer "not written".
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { memoryKv, type KeyValueStore } from "@erc8426/issuer";
import { issuerOver, lib, person, simulated, CONTRACT, is070 } from "./pass-store-world.js";

const example = (file: string): Promise<any> => import(/* @vite-ignore */ new URL(`../../examples/next-app/lib/${file}.ts`, import.meta.url).href);
const upstash = (): Promise<any> => import(/* @vite-ignore */ new URL("../../examples/next-app/node_modules/@upstash/redis/nodejs.mjs", import.meta.url).href);

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) (s.closeAllConnections(), s.close());
});

/// Upstash's REST interface over memory. `lose` says for which command the
///  connection is cut after the command has run.
async function rest(lose: (command: string[]) => boolean) {
  const kv = memoryKv();
  const log: string[] = [];
  const run = async (c: string[]): Promise<unknown> => {
    const [name, ...a] = c.map(String) as [string, ...string[]];
    switch (name.toLowerCase()) {
      case "get": return kv.get(a[0]!);
      case "getdel": return kv.getDel(a[0]!);
      case "del": return (await kv.del(a[0]!), 1);
      case "set": {
        const flags = a.slice(2).map((x) => x.toLowerCase());
        const ok = await kv.set(a[0]!, a[1]!, { ...(flags.includes("nx") ? { onlyIfAbsent: true } : {}), ...(flags.includes("ex") ? { ttlSeconds: Number(a[2 + flags.indexOf("ex") + 1]) } : {}) });
        return ok ? "OK" : null;
      }
      case "eval": return (await kv.compareAndSet!(a[2]!, a[3]!, a[4]!)) ? 1 : 0;
      case "sadd": return (await kv.setAdd!(a[0]!, a[1]!), 1);
      case "srem": return (await kv.setRemove!(a[0]!, a[1]!), 1);
      case "smembers": return kv.setMembers!(a[0]!);
      default: throw new Error(`not simulated: ${name}`);
    }
  };
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    // The client sends what is asked in one tick as a pipeline, also one command.
    const sent = JSON.parse(text) as string[] | string[][];
    const piped = Array.isArray(sent[0]);
    const commands = (piped ? sent : [sent]) as string[][];
    const encode = (v: unknown): unknown => (typeof v === "string" && v !== "OK" ? Buffer.from(v).toString("base64") : Array.isArray(v) ? v.map(encode) : v);
    const answers: unknown[] = [];
    let cut = false;
    for (const command of commands) {
      try {
        const result = await run(command);
        answers.push({ result: req.headers["upstash-encoding"] === "base64" ? encode(result) : result });
      } catch (e) {
        answers.push({ error: String(e) });
      }
      if (lose(command)) {
        log.push(`reply lost: ${command[0]}`);
        cut = true;
      }
    }
    if (cut) return void req.socket.destroy();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(piped ? answers : answers[0]));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  servers.push(server);
  const { Redis } = await upstash();
  const client = new Redis({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: "t", automaticDeserialization: false, enableTelemetry: false });
  const store = (await example("storeUpstash")).upstashStore(client);
  return { kv: fixed((await example("kv")).storeKv(store) as KeyValueStore), log };
}

/// The smallest fix, put in the shim to try it: a write that is answered "not
///  written" is looked at, and is ours where the row holds exactly what we sent
///  (a record carries a random serial and random seeds).
const FIXED = process.env.FIXED === "1";
const fixed = (kv: KeyValueStore): KeyValueStore =>
  !FIXED
    ? kv
    : {
        ...kv,
        set: async (k, v, o) => (await kv.set(k, v, o)) || (o?.onlyIfAbsent === true && (await kv.get(k)) === v),
        compareAndSet: async (k, was, v) => (await kv.compareAndSet!(k, was, v)) || (await kv.get(k)) === v,
      };

describe(`the reply to a write is lost and the client sends it again (${is070 ? "0.7.0" : "HEAD"})`, () => {
  it("CONTROL: no reply is lost, the buyer's links work", async () => {
    const [alice, bob] = [person(), person()];
    const chain = simulated({ holder: alice.address, owners: [] });
    const { kv } = await rest(() => false);
    const a = issuerOver(lib.kvStores(kv, { chainId: 31337, contract: CONTRACT }), chain.node(false).options);
    expect((await a.claim(alice.address, alice)).status).toBe(200);
    chain.mine({ holder: bob.address });
    const bobs = await a.claim(bob.address, bob);
    expect({ claim: bobs.status, download: await a.get(bobs.url!) }).toEqual({ claim: 200, download: 200 });
  }, 60_000);

  it("the first claim of a pass (SET NX): the links that are served work", async () => {
    const alice = person();
    const chain = simulated({ holder: alice.address, owners: [] });
    let lost = false;
    const { kv, log } = await rest((c) => {
      // The write that makes the record, on either version.
      if (lost || String(c[0]).toLowerCase() !== "set" || !String(c[1]).includes(":pass:")) return false;
      return (lost = true);
    });
    const a = issuerOver(lib.kvStores(kv, { chainId: 31337, contract: CONTRACT }), chain.node(false).options);
    const first = await a.claim(alice.address, alice);
    const again = await a.claim(alice.address, alice);
    expect(log).toHaveLength(1);
    expect({ first: first.status, download: first.url && (await a.get(first.url)), again: again.status, downloadAgain: again.url && (await a.get(again.url)) }).toEqual({ first: 200, download: 200, again: 200, downloadAgain: 200 });
  }, 60_000);

  it("a buyer's claim, which rotates (compare and set): the links that are served work", async () => {
    const [alice, bob] = [person(), person()];
    const chain = simulated({ holder: alice.address, owners: [] });
    let lost = false;
    const { kv, log } = await rest((c) => {
      if (lost || !["eval", "set"].includes(String(c[0]).toLowerCase())) return false;
      const value = String(c[0]).toLowerCase() === "eval" ? String(c[5]) : String(c[2]);
      if (!value.includes(`"lastIssuedTo":"${bob.address}"`)) return false;
      return (lost = true);
    });
    const a = issuerOver(lib.kvStores(kv, { chainId: 31337, contract: CONTRACT }), chain.node(false).options);
    expect((await a.claim(alice.address, alice)).status).toBe(200);
    chain.mine({ holder: bob.address });
    const bobs = await a.claim(bob.address, bob);
    const again = await a.claim(bob.address, bob);
    expect(log).toHaveLength(1);
    expect({ claim: bobs.status, download: bobs.url && (await a.get(bobs.url)), again: again.status, downloadAgain: again.url && (await a.get(again.url)) }).toEqual({ claim: 200, download: 200, again: 200, downloadAgain: 200 });
  }, 60_000);
});

describe("a compare and set that landed and was answered \"not written\"", () => {
  /// `then` runs after the write and before the answer.
  function losing(then?: (kv: KeyValueStore, key: string) => Promise<void>) {
    const kv = memoryKv();
    const state = { lose: false, lost: 0 };
    const client: KeyValueStore = {
      ...kv,
      compareAndSet: async (key, expected, value) => {
        const done = await kv.compareAndSet!(key, expected, value);
        if (!done || !state.lose) return done;
        state.lose = false;
        state.lost++;
        await then?.(kv, key);
        return false;
      },
    };
    return { state, stores: lib.kvStores(client, { chainId: 31337, contract: CONTRACT }) };
  }

  it("ERC-1155: the account is on the list PassUpdate goes by", async () => {
    const alice = person();
    const { state, stores } = losing();
    const w = issuerOver(stores, simulated({ holder: alice.address, owners: [] }).node(false).options, "erc1155");
    state.lose = true;
    expect((await w.claim(alice.address, alice)).status).toBe(200);
    expect(state.lost).toBe(1);
    expect((await stores.passes.accounts!("1")).map((a) => a.toLowerCase())).toEqual([alice.address.toLowerCase()]);
  });

  it("and was written over since: the links of the new pass still work", async () => {
    const alice = person();
    const { state, stores } = losing(async (kv, key) => {
      // Another instance read the new record and moved its date.
      const record = JSON.parse((await kv.get(key))!) as { updatedAt: number };
      await kv.set(key, JSON.stringify({ ...record, updatedAt: record.updatedAt + 1 }));
    });
    const w = issuerOver(stores, simulated({ holder: alice.address, owners: [] }).node(false).options, "erc721");
    const first = await w.claim(alice.address, alice);
    const { generation } = (await stores.passes.get("1"))!;
    state.lose = true;
    await w.issuer.rotate(1n);
    expect(state.lost).toBe(1);
    // Once: a second rotation would tell a card nobody has, and not hers.
    expect((await stores.passes.get("1"))!.generation).toBe(generation + 1);
    expect(w.told).toEqual(["reset"]);
    const next = await w.claim(alice.address, alice);
    expect([next.status, next.url !== first.url, await w.get(next.url!), await w.get(first.url!)]).toEqual([200, true, 200, 404]);
  });

  it("for the first record of a pass (SET NX): the links work", async () => {
    const alice = person();
    const kv = memoryKv();
    let lost = 0;
    const client: KeyValueStore = { ...kv, set: async (k, v, o) => ((await kv.set(k, v, o)) && !(o?.onlyIfAbsent && k.includes(":pass:") && ++lost === 1)) };
    const w = issuerOver(lib.kvStores(client, { chainId: 31337, contract: CONTRACT }), simulated({ holder: alice.address, owners: [] }).node(false).options, "erc721");
    const got = await w.claim(alice.address, alice);
    expect([lost, got.status, await w.get(got.url!)]).toEqual([1, 200, 200]);
  });
});
