// SPDX-License-Identifier: MIT
// The owners of a pass, and the block they were read at, are written apart:
// `setOwners` and `put`, then `heldAt`. Between the two (gated), and for good
// in the public configuration where `heldAt` does not move the date, the pass
// carries new owners under an old date, and a node behind passes the block test.
import { describe, expect, it } from "vitest";
import { memoryStores, type IssuerStores, type PassRecord } from "@erc8426/issuer";
import { issuerOver, person, simulated, SAFE } from "./pass-store-world.js";

/// This instance's view of the store: `after` runs once a write of it landed.
function hooked(base: IssuerStores, after: (record: PassRecord) => Promise<void>): IssuerStores {
  return {
    ...base,
    passes: {
      ...base.passes,
      create: (r) => base.passes.create!(r),
      replace: async (r, read) => {
        const ok = await base.passes.replace!(r, read);
        if (ok) await after(r);
        return ok;
      },
    },
  };
}

describe("public configuration: an owner is ADDED, and one visitor is answered by a node a block behind", () => {
  it("nobody's pass is reset", async () => {
    const [a, b, m] = [person(), person(), person()];
    const chain = simulated({ holder: SAFE, owners: [a, b] });
    const base = memoryStores();
    const now = issuerOver(base, { ...chain.node().options, mode: "public" });
    const behind = chain.node();
    const late = issuerOver(base, { ...behind.options, mode: "public" });
    const first = await now.visit();
    expect(first.status).toBe(200);
    chain.mine();
    behind.node.at = chain.head();
    chain.mine({ owners: [a, b, m] });
    const urls = [first.url];
    for (let i = 0; i < 3; i++) {
      urls.push((await now.visit()).url);
      urls.push((await late.visit()).url);
    }
    expect({ different: new Set(urls.filter(Boolean)).size, resets: [...now.told, ...late.told].length, firstStillWorks: await now.get(first.url!) }).toEqual({ different: 1, resets: 0, firstStillWorks: 200 });
  }, 30_000);

  it("a PassUpdate signal read by the node behind retires nothing", async () => {
    const [a, b, m] = [person(), person(), person()];
    const chain = simulated({ holder: SAFE, owners: [a, b] });
    const base = memoryStores();
    const now = issuerOver(base, { ...chain.node().options, mode: "public" });
    const behind = chain.node();
    const late = issuerOver(base, { ...behind.options, mode: "public" });
    const first = await now.visit();
    chain.mine();
    behind.node.at = chain.head();
    chain.mine({ owners: [a, b, m] });
    await now.visit();
    await late.issuer.onPassUpdate(1n);
    expect({ told: late.told, works: await now.get(first.url!) }).toEqual({ told: [], works: 200 });
  }, 30_000);
});

describe.each(["erc721", "erc1155"] as const)("gated, %s: a claim through a node behind, between the two writes", (standard) => {
  it("an owner was ADDED and claims: nobody's pass is reset", async () => {
    const [a, m] = [person(), person()];
    const chain = simulated({ holder: SAFE, owners: [a] });
    const base = memoryStores();
    const behind = chain.node();
    const late = issuerOver(base, behind.options, standard);
    let armed = false;
    let between: Awaited<ReturnType<typeof late.claim>> | undefined;
    const now = issuerOver(
      hooked(base, async (r) => {
        if (!armed || !r.owners || r.owners.list.length !== 2) return;
        armed = false;
        between = await late.claim(SAFE, a);
      }),
      chain.node().options,
      standard,
    );
    const first = await now.claim(SAFE, a);
    chain.mine();
    behind.node.at = chain.head();
    chain.mine({ owners: [a, m] });
    armed = true;
    const ms = await now.claim(SAFE, m);
    expect(between).toBeDefined();
    expect({ m: ms.status, told: [...now.told, ...late.told], firstWorks: await now.get(first.url!) }).toEqual({ m: 200, told: [], firstWorks: 200 });
  }, 30_000);

  it("turned on over a pass of 0.7.0: somebody who LEFT is not served the new links, and cannot end them", async () => {
    const [a, e] = [person(), person()];
    const chain = simulated({ holder: SAFE, owners: [a, e] });
    const base = memoryStores();
    // As 0.7.0 issued it: no owners are stored.
    const before = issuerOver(base, chain.node(false).options, standard);
    expect((await before.claim(SAFE, e)).status).toBe(200);
    chain.mine();
    const behind = chain.node();
    behind.node.at = chain.head();
    chain.mine({ owners: [a] });
    const late = issuerOver(base, behind.options, standard);
    let es: Awaited<ReturnType<typeof late.claim>> | undefined;
    const now = issuerOver(
      hooked(base, async (r) => {
        if (es || !r.owners) return;
        es = { status: 0, url: undefined, error: undefined };
        es = await late.claim(SAFE, e);
      }),
      chain.node().options,
      standard,
    );
    const as = await now.claim(SAFE, a);
    expect(as.status).toBe(200);
    expect(es!.status).not.toBe(0);
    expect({ left: es!.status, sameLinks: es!.url === as.url, asWorks: await now.get(as.url!) }).toEqual({ left: 503, sameLinks: false, asWorks: 200 });
  }, 30_000);
});
