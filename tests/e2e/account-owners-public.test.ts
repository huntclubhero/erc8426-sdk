// SPDX-License-Identifier: MIT
// Public configuration: an owner LEFT (or the threshold was raised), the pass
// was reset once, and one visitor is answered by a node a block behind. The
// longer, older list is no loss, and must not be stored over the newer one.
import { expect, it } from "vitest";
import { memoryStores } from "@erc8426/issuer";
import { issuerOver, lib, person, simulated, SAFE } from "./pass-store-world.js";

it.each(["an owner left", "the threshold was raised"])("%s: the pass is reset once and not again by a node behind", async (what) => {
  const [a, b] = [person(), person()];
  const chain = simulated({ holder: SAFE, owners: [a, b], threshold: 1 });
  const base = (lib.memoryStores ?? memoryStores)();
  const now = issuerOver(base, { ...chain.node().options, mode: "public" });
  const behind = chain.node();
  const late = issuerOver(base, { ...behind.options, mode: "public" });
  expect((await now.visit()).status).toBe(200);
  chain.mine();
  behind.node.at = chain.head();
  chain.mine(what === "an owner left" ? { owners: [a] } : { threshold: 2 });
  const second = await now.visit();
  const resets = [now.told.length];
  // The card that was added after the one reset that had to be.
  expect(await now.get(second.url!)).toBe(200);
  await late.visit();
  const stored = (await base.passes.get("1"))!;
  const after = await now.get(second.url!);
  await now.visit();
  resets.push(now.told.length);
  expect({ resets, after }).toEqual({ resets: [1, 1], after: 200 });
});
