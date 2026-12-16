// SPDX-License-Identifier: MIT
// 0.9.0 on several instances over one key-value store, each with a node of
// its own: the block that retired a pass is kept in the record, so the
// instance behind the sale refuses the seller before it writes anything.
// The same world as claims-at-once.test.ts (a simulated chain), where A1
// races that write on a record that keeps no block.
import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import type { CreateIssuerOptions, KeyValueStore, PassRecord } from "@erc8426/issuer";
import { issuerOver, lib, person, simulated, CONTRACT, SAFE } from "./pass-store-world.js";

const scope = { chainId: 31337, contract: CONTRACT };
type Sim = ReturnType<typeof simulated>;
const passes = (kv: KeyValueStore) => lib.kvStores(kv, scope).passes;
const stored = async (kv: KeyValueStore): Promise<PassRecord> => (await passes(kv).get("1"))!;

/// An instance whose node is at `at` (null: at the head).
function instance(sim: Sim, kv: KeyValueStore, at: bigint | null, options: (n: ReturnType<Sim["node"]>) => Partial<CreateIssuerOptions> = (n) => n.options) {
  const n = sim.node(false);
  n.node.at = at;
  return { ...issuerOver(lib.kvStores(kv, scope), options(n)), node: n.node };
}
/// One instance's view of the store that counts the writes of a pass record
///  which `counted` accepts.
function counting(kv: KeyValueStore, counted: (record: PassRecord) => boolean) {
  const seen = { writes: 0 };
  const note = (key: string, value: string) => void (key.includes(":pass:") && counted(JSON.parse(value) as PassRecord) && seen.writes++);
  const view: KeyValueStore = {
    ...kv,
    set: async (k, v, o) => (note(k, v), kv.set(k, v, o)),
    compareAndSet: async (k: string, a: string, b: string) => (note(k, b), kv.compareAndSet!(k, a, b)),
  };
  return { view, seen };
}

describe("0.9.0, several instances: the seller on an instance behind the sale, after another instance's read retired its pass", () => {
  /// Alice claims at block 1 and sells to Bob at block 2. At block 3 her old
  ///  download is asked for through the instance at the head: refused, and
  ///  retired by that read.
  async function retired() {
    const [alice, bob] = [person(), person()];
    const sim = simulated({ holder: alice.address, owners: [] });
    const kv = lib.memoryKv();
    const now = instance(sim, kv, null);
    const first = await now.claim(alice.address, alice);
    expect(first.status).toBe(200);
    sim.mine({ holder: bob.address });
    sim.mine();
    expect(await now.get(first.url!)).toBe(403);
    const record = await stored(kv);
    expect(record.lastIssuedTo).toBeNull();
    return { alice, bob, sim, kv, now, record, first };
  }

  it("the block of that read and the buyer it found are in the record every instance reads", async () => {
    const { bob, record } = await retired();
    expect(record.lost).toEqual({ block: "3", found: bob.address, generation: record.generation });
  });

  it("the seller's claim through an instance at block 1 is 503 and writes nothing; the buyer's, through one a block under the read that retired, is served a pass dated with the block kept", async () => {
    const { alice, bob, sim, kv, record } = await retired();
    const sellers = counting(kv, (r) => r.lastIssuedTo === alice.address);
    const lateNode = sim.node(false);
    lateNode.node.at = 1n;
    const behind = issuerOver(lib.kvStores(sellers.view, scope), lateNode.options);
    const stale = await behind.claim(alice.address, alice);
    expect({ status: stale.status, error: stale.error, url: stale.url }).toEqual({ status: 503, error: "read_failed", url: undefined });
    expect(sellers.seen.writes).toBe(0);
    expect(await stored(kv)).toEqual(record);
    // The buyer's instance is at block 2: one under the block kept, and the
    // buyer owns there too.
    const mid = instance(sim, kv, 2n);
    const bobs = await mid.claim(bob.address, bob);
    expect(bobs.status).toBe(200);
    const issued = await stored(kv);
    expect(issued.lastIssuedTo).toBe(bob.address);
    expect(issued.issuedAtBlock).toBe("3");
    expect(issued.lost).toBeUndefined();
    expect(await mid.get(bobs.url!)).toBe(200);
    // The seller again, behind the buyer's pass now: still 503, still nothing
    // written. And the buyer's URL through that instance is a failed read,
    // not a verdict on the buyer, and takes nothing.
    expect((await behind.claim(alice.address, alice)).status).toBe(503);
    expect(sellers.seen.writes).toBe(0);
    const res = await behind.issuer.handler(new Request(bobs.url!));
    expect({ status: res.status, error: ((await res.json()) as { error: string }).error }).toEqual({ status: 503, error: "read_failed" });
    expect((await stored(kv)).serial).toBe(issued.serial);
  });

  it("both at once, in both orders: the seller behind is 503 and writes nothing, the buyer is served and its pass works", async () => {
    for (const first of ["seller", "buyer"] as const) {
      const { alice, bob, sim, kv } = await retired();
      const sellers = counting(kv, (r) => r.lastIssuedTo === alice.address);
      const lateNode = sim.node(false);
      lateNode.node.at = 1n;
      const behind = issuerOver(lib.kvStores(sellers.view, scope), lateNode.options);
      const now = instance(sim, kv, null);
      const [a, b] = first === "seller" ? await Promise.all([behind.claim(alice.address, alice), now.claim(bob.address, bob)]) : (await Promise.all([now.claim(bob.address, bob), behind.claim(alice.address, alice)])).reverse();
      expect({ seller: a!.status, buyer: b!.status }, first).toEqual({ seller: 503, buyer: 200 });
      expect(sellers.seen.writes, first).toBe(0);
      expect(await now.get(b!.url!), first).toBe(200);
      expect((await stored(kv)).lastIssuedTo).toBe(bob.address);
    }
  });
});

describe("0.9.0, several instances: a contract account that changed hands, and the previous controller on an instance behind the change", () => {
  /// SAFE stands for a token bound account: whoever is first in `owners`
  ///  controls it, as in claims-at-once.test.ts.
  const bound = (sim: Sim) => (n: ReturnType<Sim["node"]>): Partial<CreateIssuerOptions> => {
    const here = () => n.node.at ?? sim.head();
    return {
      ...n.options,
      contractAccounts: {
        readController: async (account: Address, { blockNumber }: { blockNumber?: bigint }) => {
          const block = blockNumber ?? here();
          if (block > here()) throw new Error("block not reached");
          return account.toLowerCase() === SAFE.toLowerCase() ? sim.at(block).owners[0]!.address : null;
        },
      },
    };
  };

  it("A1 with the block kept: the previous controller is refused before it writes, in the moment the new controller claims and after it", async () => {
    const [alice, bob] = [person(), person()];
    const sim = simulated({ holder: SAFE, owners: [alice] });
    const kv = lib.memoryKv();
    const now = instance(sim, kv, null, bound(sim));
    const first = await now.claim(SAFE, alice);
    expect(first.status).toBe(200);
    sim.mine({ owners: [bob] });
    // Somebody uses the old pass through a node at the head: it is retired,
    // and the request is told that control has changed (409).
    expect(await now.get(first.url!)).toBe(409);
    const record = await stored(kv);
    // The account still holds the token, so no account is kept with the block.
    expect(record.lost).toEqual({ block: "2", generation: record.generation });
    // The previous controller claims through an instance at block 1 while
    // the new controller claims at the head.
    const sellers = counting(kv, (r) => r.lastIssuedTo !== null && r.controller === alice.address);
    const lateNode = sim.node(false);
    lateNode.node.at = 1n;
    const behind = issuerOver(lib.kvStores(sellers.view, scope), bound(sim)(lateNode));
    const [alices, bobs] = await Promise.all([behind.claim(SAFE, alice), now.claim(SAFE, bob)]);
    expect({ seller: alices.status, buyer: bobs.status }).toEqual({ seller: 503, buyer: 200 });
    expect(sellers.seen.writes).toBe(0);
    expect(await now.get(bobs.url!)).toBe(200);
    // And after it: 503 again, and the new controller's pass stands.
    expect((await behind.claim(SAFE, alice)).status).toBe(503);
    expect(sellers.seen.writes).toBe(0);
    const after = await stored(kv);
    expect(after.controller).toBe(bob.address);
    expect(await now.get(bobs.url!)).toBe(200);
  });
});
