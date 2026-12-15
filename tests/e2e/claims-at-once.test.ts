// SPDX-License-Identifier: MIT
// Part A states what the 0.8.0 changelog says 0.7.0 did wrong, as what SHOULD
// happen, on a simulated chain, so the same file runs against other sources of
// the issuer: ISSUER_SRC=<path to packages/issuer/src/index.ts>. Part B states
// sentences of the changelog as tests.
import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import type { CreateIssuerOptions, KeyValueStore, PassRecord } from "@erc8426/issuer";
import { issuerOver, lib, person, simulated, CONTRACT, SAFE, is070 } from "./pass-store-world.js";

const scope = { chainId: 31337, contract: CONTRACT };
type Sim = ReturnType<typeof simulated>;

/// SAFE stands for a token bound account here: whoever is first in `owners`
///  controls it, and the reader answers that address, as `erc6551Controller`
///  does. Both versions understand an address.
function bound(sim: Sim) {
  const n = sim.node(false);
  const here = () => n.node.at ?? sim.head();
  const options: Partial<CreateIssuerOptions> = {
    ...n.options,
    contractAccounts: {
      readController: async (account: Address, { blockNumber }: { blockNumber?: bigint }) => {
        const block = blockNumber ?? here();
        if (block > here()) throw new Error("block not reached");
        return account.toLowerCase() === SAFE.toLowerCase() ? sim.at(block).owners[0]!.address : null;
      },
    },
  };
  return { node: n.node, options };
}
/// One instance's view of the shared store: `before` runs before each write
///  of a pass record, with the record that is about to be written.
function view(kv: KeyValueStore, before: (record: PassRecord) => Promise<void>): KeyValueStore {
  return {
    ...kv,
    set: async (k, v, o) => (k.includes(":pass:") && (await before(JSON.parse(v) as PassRecord)), kv.set(k, v, o)),
    ...(kv.compareAndSet ? { compareAndSet: async (k: string, a: string, b: string) => (k.includes(":pass:") && (await before(JSON.parse(b) as PassRecord)), kv.compareAndSet!(k, a, b)) } : {}),
  };
}
/// As a version before 0.9.0 retired a pass: no block kept. With the block
///  kept, the seller's claim through a node behind is refused before it
///  writes (older-reads-kept.test.ts), and the write that A1 races is never
///  reached.
async function asBefore090(passes: { get(key: string): Promise<PassRecord | null>; put(record: PassRecord): Promise<void> }): Promise<void> {
  const { lost: _kept, ...record } = (await passes.get("1"))!;
  await passes.put(record);
}
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { open, opened };
}

describe(`A. what the changelog says 0.7.0 did (${is070 ? "v0.7.0 sources" : "HEAD"})`, () => {
  it("A1: a token bound account was sold; the seller claims through a node behind the sale while the buyer claims: the seller is not served the buyer's links, and the buyer is not refused", async () => {
    const [alice, bob] = [person(), person()];
    const sim = simulated({ holder: SAFE, owners: [alice] });
    const kv = lib.memoryKv();
    const now = issuerOver(lib.kvStores(kv, scope), bound(sim).options);
    const first = await now.claim(SAFE, alice);
    expect(first.status).toBe(200);
    sim.mine({ owners: [bob] });
    // Somebody uses the old pass through a node at the head: it is retired.
    expect(await now.get(first.url!)).toBe(409);
    await asBefore090(lib.kvStores(kv, scope).passes);
    const behind = bound(sim);
    behind.node.at = 1n;
    let bobs: Awaited<ReturnType<typeof now.claim>> | undefined;
    // The seller's claim has passed every check and is about to be recorded:
    // the buyer's whole claim runs in that moment.
    const late = issuerOver(lib.kvStores(view(kv, async (r) => void (!bobs && r.lastIssuedTo !== null && (bobs = await now.claim(SAFE, bob)))), scope), behind.options);
    const alices = await late.claim(SAFE, alice);
    expect(bobs?.status).toBe(200);
    const buyersPass = await now.get(bobs!.url!);
    expect({ seller: alices.status, sellerHasBuyersLinks: alices.url !== undefined && alices.url === bobs!.url, buyersPass }).toEqual({ seller: 503, sellerHasBuyersLinks: false, buyersPass: 200 });
  });

  it("A2: the old link is used while the buyer claims: the buyer's new pass is not retired", async () => {
    const [alice, bob] = [person(), person()];
    const sim = simulated({ holder: SAFE, owners: [alice] });
    const kv = lib.memoryKv();
    const two = issuerOver(lib.kvStores(kv, scope), bound(sim).options);
    let armed = false;
    let bobs: Awaited<ReturnType<typeof two.claim>> | undefined;
    // The request on the old link found the change and is about to write the
    // retired record: the buyer's whole claim runs in that moment.
    const one = issuerOver(lib.kvStores(view(kv, async () => void (armed && !bobs && (bobs = await two.claim(SAFE, bob)))), scope), bound(sim).options);
    const old = await one.claim(SAFE, alice);
    expect(old.status).toBe(200);
    sim.mine({ owners: [bob] });
    armed = true;
    expect(await one.get(old.url!)).toBe(409);
    expect(bobs?.status).toBe(200);
    expect(await two.get(bobs!.url!)).toBe(200);
  });

  it("A3: a token is sold from one account to another while both claim: they are not served the same links", async () => {
    const [alice, bob] = [person(), person()];
    const sim = simulated({ holder: alice.address, owners: [] });
    const kv = lib.memoryKv();
    const [aliceAt, aliceGo, bobAt, bobGo] = [gate(), gate(), gate(), gate()];
    const one = issuerOver(lib.kvStores(view(kv, async (r) => void (r.lastIssuedTo !== null && (aliceAt.open(), await aliceGo.opened))), scope), sim.node(false).options);
    const two = issuerOver(lib.kvStores(view(kv, async (r) => void (r.lastIssuedTo !== null && (bobAt.open(), await bobGo.opened))), scope), sim.node(false).options);
    // Nobody lags. The seller's claim is admitted before the sale and is slow;
    // the buyer's is admitted after it and reads the record before hers is written.
    const alices = one.claim(alice.address, alice);
    await aliceAt.opened;
    sim.mine({ holder: bob.address });
    const bobs = two.claim(bob.address, bob);
    await bobAt.opened;
    aliceGo.open();
    const a = await alices;
    bobGo.open();
    const b = await bobs;
    const worksForSeller = a.status === 200 ? await one.get(a.url!) : 0;
    expect({ bothServedTheSameLinks: a.status === 200 && b.status === 200 && a.url === b.url, worksForSeller: worksForSeller === 200 }).toEqual({ bothServedTheSameLinks: false, worksForSeller: false });
    // And the buyer is not left with nothing: served now, or on the next try.
    const again = b.status === 200 ? b : await two.claim(bob.address, bob);
    expect(again.status).toBe(200);
    expect(await two.get(again.url!)).toBe(200);
  });
});

describe.each(["erc721", "erc1155"] as const)(`A. first claims at once, and a pass replaced under a claim, %s (${is070 ? "v0.7.0 sources" : "HEAD"})`, (standard) => {
  // "Claims that arrive together for a pass that does not exist yet are served
  // one pass. Through 0.7.0 one of them was served links that were dead on
  // arrival (ERC-721) or refused 403 (ERC-1155)."
  it("A4: five claims at once for a pass that does not exist yet, on two instances: nobody is refused 403 and no link is dead on arrival", async () => {
    const seen = { served: 0, dead: 0, refused403: 0, other: [] as string[] };
    for (let round = 0; round < 12; round++) {
      const alice = person();
      const sim = simulated({ holder: alice.address, owners: [] });
      const kv = lib.memoryKv();
      const slow = Object.fromEntries(
        Object.entries(kv).map(([n, fn]) => [n, typeof fn !== "function" ? fn : async (...args: never[]) => (await new Promise((done) => setTimeout(done, Math.random() * 8)), (fn as (...a: never[]) => Promise<unknown>).apply(kv, args))]),
      ) as unknown as KeyValueStore;
      const instances = [0, 1].map(() => issuerOver(lib.kvStores(slow, scope), sim.node(false).options, standard));
      const out = await Promise.all([0, 1, 2, 3, 4].map((i) => instances[i % 2]!.claim(alice.address, alice)));
      for (const o of out) {
        if (o.status === 403) seen.refused403++;
        else if (o.status === 200) {
          seen.served++;
          if ((await instances[0]!.get(o.url!)) !== 200) seen.dead++;
        } else if (o.status !== 503) seen.other.push(`${o.status} ${o.error}`);
      }
    }
    expect(seen.served).toBeGreaterThan(0);
    expect({ dead: seen.dead, refused403: seen.refused403, other: seen.other }).toEqual({ dead: 0, refused403: 0, other: [] });
  }, 60_000);

  // "A claim whose pass is replaced while it is being answered is 503
  // read_failed where the issuer sees it ... Through 0.7.0 it was served dead
  // links (ERC-721) or refused as not_owner (ERC-1155)."
  it("A5: the pass is replaced (a rotation on another instance) while a claim of it is being answered: 503, or links that work", async () => {
    const alice = person();
    const sim = simulated({ holder: alice.address, owners: [] });
    const kv = lib.memoryKv();
    const two = issuerOver(lib.kvStores(kv, scope), sim.node(false).options, standard);
    let armed = false;
    const one = issuerOver(
      lib.kvStores(kv, scope),
      {
        ...sim.node(false).options,
        render: async ({ serial, superseded }: { serial: string; superseded: boolean }) => {
          if (armed && !superseded) {
            armed = false;
            await two.issuer.rotate(1n, alice.address);
          }
          return { serial, organizationName: "O", description: "D", title: "T" };
        },
      } as never,
      standard,
    );
    expect((await one.claim(alice.address, alice)).status).toBe(200);
    armed = true;
    const again = await one.claim(alice.address, alice);
    const works = again.status === 200 ? await one.get(again.url!) : null;
    expect({ status: again.status, error: again.error, works }).toSatisfy((r: { status: number; works: number | null }) => r.status === 503 || (r.status === 200 && r.works === 200));
  });
});

describe.skipIf(is070)("B. sentences of the 0.8.0 changelog", () => {
  // 503 read_failed is for a state older than the pass that shows other CONTROL.
  // A node behind the transfer that brought the token answered 403 through
  // 0.8.1, as it always had. From 0.9.0 the issuer says what it can tell:
  // the read is from before the block the pass is dated with.
  it("a download answered by a node behind the SALE that brought the token to the account is 503 read_failed, and the pass is not taken", async () => {
    const [seller, alice] = [person(), person()];
    const sim = simulated({ holder: seller.address, owners: [alice] });
    const kv = lib.memoryKv();
    sim.mine({ holder: SAFE }); // Block 2: the Safe buys the token.
    const now = issuerOver(lib.kvStores(kv, scope), sim.node().options);
    const a = await now.claim(SAFE, alice);
    expect(a.status).toBe(200);
    const record = (await lib.kvStores(kv, scope).passes.get("1"))!;
    expect(record.issuedAtBlock).toBe("2");
    const behind = sim.node();
    behind.node.at = 1n; // Has not reached the sale.
    const late = issuerOver(lib.kvStores(kv, scope), behind.options);
    const res = await late.issuer.handler(new Request(a.url!));
    // The pass is not taken, which is right.
    expect((await lib.kvStores(kv, scope).passes.get("1"))!.serial).toBe(record.serial);
    expect({ status: res.status, error: ((await res.json()) as { error: string }).error }).toEqual({ status: 503, error: "read_failed" });
  });

  // The same sentence where what the node behind sees is other OWNERS: this
  // one is as the changelog says (control).
  it("a download answered by a node behind the claim that stored an added owner is 503", async () => {
    const [alice, eve] = [person(), person()];
    const sim = simulated({ holder: SAFE, owners: [alice] });
    const kv = lib.memoryKv();
    sim.mine({ owners: [alice, eve] });
    const now = issuerOver(lib.kvStores(kv, scope), sim.node().options);
    const a = await now.claim(SAFE, eve);
    expect(a.status).toBe(200);
    const behind = sim.node();
    behind.node.at = 1n;
    const late = issuerOver(lib.kvStores(kv, scope), behind.options);
    expect(await late.get(a.url!)).toBe(503);
  });

  // "A claim whose pass is replaced while it is being answered is 503
  // read_failed where the issuer sees it": the public manifest does not look.
  it("public configuration: the pass is replaced (the token is sold, the log arrives) while the manifest is being built: 503, or links that work", async () => {
    const [alice, bob] = [person(), person()];
    const sim = simulated({ holder: alice.address, owners: [] });
    const kv = lib.memoryKv();
    const publicOptions = { ...sim.node(false).options, mode: "public" as const };
    const two = issuerOver(lib.kvStores(kv, scope), publicOptions);
    let armed = false;
    const one = issuerOver(lib.kvStores(kv, scope), {
      ...publicOptions,
      render: async ({ serial, superseded }: { serial: string; superseded: boolean }) => {
        if (armed && !superseded) {
          armed = false;
          sim.mine({ holder: bob.address });
          await two.issuer.onTransfer(1n, alice.address, bob.address, sim.head());
        }
        return { serial, organizationName: "O", description: "D", title: "T" };
      },
    } as never);
    expect((await one.visit()).status).toBe(200);
    armed = true;
    const visit = await one.visit();
    const works = visit.status === 200 ? await one.get(visit.url!) : null;
    expect({ status: visit.status, works }).toSatisfy((r: { status: number; works: number | null }) => r.status === 503 || (r.status === 200 && r.works === 200));
  });
});
