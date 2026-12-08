// SPDX-License-Identifier: MIT
// lookAgain gives up on one pass of many: the others are still done.
import { expect, it } from "vitest";
import { memoryStores, type IssuerStores } from "@erc8426/issuer";
import { issuerOver, lib, person, simulated } from "./pass-store-world.js";

const refusing = (base: IssuerStores, bad: () => string | null): IssuerStores => ({
  ...base,
  passes: { ...base.passes, create: (r) => base.passes.create!(r), replace: async (r, read) => (bad() && JSON.stringify(r).toLowerCase().includes(bad()!.toLowerCase()) ? false : base.passes.replace!(r, read)) },
});

it("BatchPassUpdate(1, 2), ERC-721: token 1 keeps being refused, token 2 is updated all the same", async () => {
  const alice = person();
  const chain = simulated({ holder: alice.address, owners: [] });
  const base = memoryStores();
  let bad: string | null = null;
  let t = Date.now();
  const w = issuerOver(refusing(base, () => bad), { ...chain.node(false).options, now: () => t });
  for (const tokenId of ["1", "2"]) await base.passes.put({ tokenId, serial: `s${tokenId}`, generation: 0, lastIssuedTo: alice.address, links: {}, downloads: {}, updatedAt: 1, rotatedAt: 1, issuedAtBlock: "1", datedByRead: true });
  bad = '"tokenId":"1"';
  t += 5000;
  const end = await w.issuer.onPassUpdate(1n, 2n).then(() => "ok", (e) => `${e.code}: ${e.message}`);
  const two = (await base.passes.get("2"))!.updatedAt;
  expect(two).toBeGreaterThan(1);
});

it("checkHoldings(1), ERC-1155: one account keeps being refused, the next one's loss is found all the same", async () => {
  const [alice, carol, bob] = [person(), person(), person()];
  const chain = simulated({ holder: alice.address, owners: [] });
  const base = memoryStores();
  let bad: string | null = null;
  const node = chain.node(false);
  const w = issuerOver(refusing(base, () => bad), node.options, "erc1155");
  expect((await w.claim(alice.address, alice)).status).toBe(200);
  chain.mine({ holder: carol.address });
  expect((await w.claim(carol.address, carol)).status).toBe(200);
  chain.mine({ holder: bob.address });
  bad = `"account":"${alice.address}"`;
  const end = await w.issuer.checkHoldings(1n).then(() => "ok", (e) => `${e.code}: ${e.message}`);
  const carols = (await base.passes.get(`1:${carol.address.toLowerCase()}`))!.lastIssuedTo;
  expect(carols).toBeNull();
});
