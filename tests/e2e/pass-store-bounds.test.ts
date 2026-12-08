// SPDX-License-Identifier: MIT
// What one request costs where `replace` refuses every time (a store of one's
// own whose comparison never holds: a column that is rounded, a member that is
// left out), and where two writers keep meeting. Printed, and held to a bound.
import { expect, it } from "vitest";
import { memoryStores, type IssuerStores } from "@erc8426/issuer";
import { issuerOver, person, simulated } from "./pass-store-world.js";

const CASES = ["claim", "PassUpdate", "transfer log", "transfer log, still holds", "rotate"] as const;
for (const standard of ["erc721", "erc1155"] as const) {
  it(`${standard}: the calls of one request stay under a hundred`, async () => {
    const out: Record<string, { store: number; node: number; ms: number; end: string }> = {};
    for (const what of CASES) {
      const alice = person();
      const bob = person();
      const chain = simulated({ holder: alice.address, owners: [] });
      const base = memoryStores();
      const counts = { store: 0 };
      let refuse = false;
      const stores: IssuerStores = {
        ...base,
        passes: {
          ...base.passes,
          get: async (k) => (counts.store++, base.passes.get(k)),
          create: (r) => base.passes.create!(r),
          replace: async (r, read) => (counts.store++, refuse ? false : base.passes.replace!(r, read)),
        },
      };
      const w = issuerOver(stores, { ...chain.node(false).options, updateRate: {} as never }, standard);
      expect((await w.claim(alice.address, alice)).status).toBe(200);
      chain.mine(what === "claim" || what === "transfer log" ? { holder: bob.address } : {});
      await new Promise((r) => setTimeout(r, 1100));
      refuse = true;
      counts.store = chain.counts.node = 0;
      const t = Date.now();
      const run = {
        claim: () => w.claim(standard === "erc721" ? bob.address : alice.address, standard === "erc721" ? bob : alice).then((r) => String(r.status)),
        PassUpdate: () => w.issuer.onPassUpdate(1n),
        "transfer log": () => w.issuer.onTransfer(1n, alice.address, bob.address, chain.head()),
        "transfer log, still holds": () => w.issuer.onTransfer(1n, alice.address, bob.address),
        rotate: () => w.issuer.rotate(1n),
      }[what];
      const end = await (run() as Promise<unknown>).then((r) => JSON.stringify(r), (e: { code?: string }) => `threw ${e.code ?? e}`);
      out[what] = { store: counts.store, node: chain.counts.node, ms: Date.now() - t, end };
    }
    console.error(standard, JSON.stringify(out, null, 1));
    expect(Object.values(out).every((c) => c.store < 100 && c.node < 100)).toBe(true);
  }, 120_000);
}
