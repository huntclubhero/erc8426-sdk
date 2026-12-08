// SPDX-License-Identifier: MIT
// Somebody on 0.7.0 who upgrades and changes nothing. Each test is also run on
// 0.7.0 (ISSUER_SRC) to see what was true there.
import { describe, expect, it } from "vitest";
import { memoryKv, memoryStores, passRecordKey, type IssuerStores, type KeyValueStore, type PassRecord, type PassStore } from "@erc8426/issuer";
import { issuerOver, lib, person, simulated, CONTRACT } from "./pass-store-world.js";

const alone = () => {
  const alice = person();
  return { alice, chain: simulated({ holder: alice.address, owners: [] }) };
};

describe("a store whose reads can be a moment old (the README allows pass records on Workers KV)", () => {
  /// A read answers what was stored `age` ms ago, also one's own writes.
  const aging = (age: number): KeyValueStore => {
    const kv = memoryKv();
    const history = new Map<string, { at: number; value: string | null }[]>();
    const note = (k: string, value: string | null) => void history.set(k, [...(history.get(k) ?? []), { at: Date.now(), value }]);
    return {
      get: async (k) => (k.includes(":pass:") ? ((history.get(k) ?? []).filter((h) => h.at <= Date.now() - age).at(-1)?.value ?? null) : kv.get(k)),
      // As a shim for a store with no NX is written: the nonces are elsewhere.
      set: async (k, v, o) => (k.includes(":pass:") ? (note(k, v), true) : kv.set(k, v, o)),
      getDel: (k) => kv.getDel(k),
      del: (k) => kv.del(k),
    };
  };
  it("the first claim, and the claim after a sale, are served", async () => {
    const { alice, chain } = alone();
    const bob = person();
    const w = issuerOver(lib.kvStores(aging(300), { chainId: 31337, contract: CONTRACT }), chain.node(false).options);
    const first = (await w.claim(alice.address, alice)).status;
    await new Promise((r) => setTimeout(r, 400));
    const settledClaim = (await w.claim(alice.address, alice)).status;
    await new Promise((r) => setTimeout(r, 400));
    chain.mine({ holder: bob.address });
    const bobs = (await w.claim(bob.address, bob)).status;
    expect({ first, settledClaim, bobs }).toEqual({ first: 200, settledClaim: 200, bobs: 200 });
  }, 30_000);
});

describe("a store that wraps ours in another way than by a spread", () => {
  const watched = (how: string) => {
    const stores = memoryStores();
    const seen: string[] = [];
    const put = stores.passes.put.bind(stores.passes);
    const mine = async (r: PassRecord) => (seen.push(r.serial), put(r));
    if (how === "put assigned over ours") stores.passes.put = mine;
    const passes: PassStore = how === "put assigned over ours" ? stores.passes : Object.assign(Object.create(stores.passes) as PassStore, { put: mine });
    return { stores: { ...stores, passes } as IssuerStores, seen };
  };
  it.each(["put assigned over ours", "Object.create(ours) with its own put"])("%s: called for every write", async (how) => {
    const { alice, chain } = alone();
    const { stores, seen } = watched(how);
    const w = issuerOver(stores, chain.node(false).options);
    expect((await w.claim(alice.address, alice)).status).toBe(200);
    await w.issuer.rotate(1n);
    expect(seen.at(-1)).toBe((await stores.passes.get("1"))!.serial);
  }, 30_000);
});

it("a store of one's own with `replace` and no `create` is refused at startup: its first write could undo a claim", () => {
  const { chain } = alone();
  const base = memoryStores();
  const passes: PassStore = { get: (k) => base.passes.get(k), put: (r) => base.passes.put(r), replace: async () => true };
  expect(() => issuerOver({ ...base, passes }, chain.node(false).options)).toThrow(/needs `create` too/);
});

it("a 0.2.x row read by two instances at once: the second one's copy does not undo the claim of the first", async () => {
  const { alice, chain } = alone();
  const kv = memoryKv();
  await kv.set("erc8426:pass:1", JSON.stringify({ tokenId: "1", serial: "old", generation: 0, lastIssuedTo: alice.address, links: {}, downloads: {}, updatedAt: 1, rotatedAt: 1 }));
  const scope = { chainId: 31337, contract: CONTRACT };
  const one = issuerOver(lib.kvStores(kv, scope), chain.node(false).options);
  let firsts: Awaited<ReturnType<typeof one.claim>> | undefined;
  const slow: KeyValueStore = {
    ...kv,
    set: async (k, v, o) => {
      if (!firsts && v.includes("migratedFrom")) {
        firsts = { status: 0, url: undefined, error: undefined };
        firsts = await one.claim(alice.address, alice);
      }
      return kv.set(k, v, o);
    },
  };
  await issuerOver(lib.kvStores(slow, scope), chain.node(false).options).claim(alice.address, alice);
  expect({ first: firsts!.status, works: await one.get(firsts!.url!) }).toEqual({ first: 200, works: 200 });
}, 30_000);
