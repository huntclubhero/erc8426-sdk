// SPDX-License-Identifier: MIT
// An account can answer getOwners() with any number of addresses, and each one
// costs reads when it claims. Past MAX_OWNERS_FOLLOWED the list is not followed
// at all, and a visit of the public manifest never asks the owners one by one.
import { expect, it } from "vitest";
import { recoverMessageAddress, type Address } from "viem";
import { memoryStores } from "@erc8426/issuer";
import { issuerOver, lib, person, SAFE } from "./pass-store-world.js";

const N = 500;
const listed = Array.from({ length: N }, (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}` as Address);

function world(mode: "public" | "gated", list: readonly Address[] = listed) {
  const counts = { reader: 0 };
  const revert = () => Object.assign(new Error("execution reverted"), { name: "ContractFunctionZeroDataError" });
  const client = {
    chain: { id: 31337 },
    readContract: async ({ address, functionName }: any) => {
      counts.reader++;
      if (functionName === "getOwners" && address.toLowerCase() === SAFE.toLowerCase()) return list;
      if (functionName === "getThreshold" && address.toLowerCase() === SAFE.toLowerCase()) return 1n;
      throw revert();
    },
  };
  const stores = memoryStores();
  const w = issuerOver(stores, {
    mode,
    chain: { blockNumber: async () => 5n, ownerOf: async () => SAFE, balanceOf: async () => 1n },
    // The account is the holder's own contract: it validates whatever its controller signs.
    verifier: { verify: async ({ message, signature }) => (await recoverMessageAddress({ message, signature })) !== null },
    contractAccounts: { readController: lib.contractAccountController(client as never) },
  });
  return { ...w, counts, stores };
}

it(`public configuration: a visit by anybody costs a handful of reads, whatever the account lists (${N} here)`, async () => {
  const w = world("public");
  expect((await w.visit()).status).toBe(200);
  w.counts.reader = 0;
  expect((await w.visit()).status).toBe(200);
  expect(w.counts.reader).toBeLessThanOrEqual(6);
  expect((await w.stores.passes.get("1"))!.owners).toBeUndefined();
});

it(`gated configuration: a claim by an account that lists ${N} owners costs a handful of reads, and rotates its pass`, async () => {
  const w = world("gated");
  const eve = person();
  const first = await w.claim(SAFE, eve);
  expect(first.status).toBe(200);
  w.counts.reader = 0;
  const second = await w.claim(SAFE, eve);
  expect(second.status).toBe(200);
  expect(w.counts.reader).toBeLessThanOrEqual(6);
  expect(second.url).not.toBe(first.url);
});

it("no replace on the pass store: the issuer says so once at startup", () => {
  const base = memoryStores();
  const warnings: string[] = [];
  const chain = { blockNumber: async () => 5n, ownerOf: async () => SAFE, balanceOf: async () => 1n };
  issuerOver({ ...base, passes: { get: (k) => base.passes.get(k), put: (r) => base.passes.put(r) } }, { chain, onWarning: (m: string) => warnings.push(m) });
  expect(warnings.filter((m) => m.includes("has no replace"))).toHaveLength(1);
  issuerOver(memoryStores(), { chain, onWarning: (m: string) => warnings.push(m) });
  expect(warnings.filter((m) => m.includes("has no replace"))).toHaveLength(1);
});

it("public configuration, a short list: a visit does not ask the owners one by one, since nobody claims", async () => {
  const w = world("public", listed.slice(0, 5));
  expect((await w.visit()).status).toBe(200);
  w.counts.reader = 0;
  expect((await w.visit()).status).toBe(200);
  expect(w.counts.reader).toBeLessThanOrEqual(6);
  expect((await w.stores.passes.get("1"))!.owners!.list).toHaveLength(5);
});
