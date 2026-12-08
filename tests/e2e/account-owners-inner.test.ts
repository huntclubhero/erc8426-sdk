// SPDX-License-Identifier: MIT
// contractAccountController over a simulated chain: what stands behind an
// owner of the Safe changes, or an inner Safe is added or removed later.
import { describe, expect, it } from "vitest";
import { recoverMessageAddress, type Address } from "viem";
import { memoryStores } from "@erc8426/issuer";
import { issuerOver, lib, person, SAFE, type Person } from "./pass-store-world.js";

const INNER = "0x00000000000000000000000000000000000000A1" as Address;
const TBA = "0x00000000000000000000000000000000000000B2" as Address;
const PARENT = "0x00000000000000000000000000000000000000C3" as Address;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
interface State { outer: Address[]; inner: Person[]; parentOwner: Person }

function world(first: State, reader: "contractAccountController" | "erc6551Controller" = "contractAccountController") {
  const blocks = [first];
  const at = (b?: bigint) => {
    if (b !== undefined && b > BigInt(blocks.length)) throw new Error("block not reached");
    return blocks[Number(b ?? BigInt(blocks.length)) - 1]!;
  };
  const revert = () => Object.assign(new Error("execution reverted"), { name: "ContractFunctionZeroDataError" });
  const client = {
    chain: { id: 31337 },
    readContract: async ({ address, functionName, blockNumber }: any) => {
      const s = at(blockNumber);
      if (functionName === "token" && same(address, TBA)) return [31337n, PARENT, 7n];
      if (functionName === "ownerOf" && same(address, PARENT)) return s.parentOwner.address;
      if (functionName === "getOwners" && same(address, SAFE)) return s.outer;
      if (functionName === "getOwners" && same(address, INNER)) return s.inner.map((p) => p.address);
      if (functionName === "getThreshold" && (same(address, SAFE) || same(address, INNER))) return 1n;
      throw revert();
    },
  };
  const w = issuerOver(memoryStores(), {
    chain: { blockNumber: async () => BigInt(blocks.length), ownerOf: async () => SAFE, balanceOf: async () => 1n },
    verifier: {
      verify: async ({ message, signature, blockNumber }) => {
        const s = at(blockNumber);
        const who = await recoverMessageAddress({ message, signature });
        return s.outer.some((o) => same(o, who) || (same(o, INNER) && s.inner.some((p) => same(p.address, who))) || (same(o, TBA) && same(s.parentOwner.address, who)));
      },
    },
    contractAccounts: { readController: lib[reader](client as never) },
  });
  return { ...w, mine: (c: Partial<State>) => void blocks.push({ ...blocks.at(-1)!, ...c }) };
}

describe.each(["contractAccountController", "erc6551Controller"] as const)("%s", (reader) => {
  it("an owner of the Safe is a TOKEN BOUND account that is sold: the seller's links end when somebody claims", async () => {
    const [alice, bob, eve] = [person(), person(), person()];
    const w = world({ outer: [alice.address, TBA], inner: [], parentOwner: eve }, reader);
    const eves = await w.claim(SAFE, eve);
    expect([eves.status, await w.get(eves.url!)]).toEqual([200, 200]);
    w.mine({ parentOwner: bob });
    expect((await w.claim(SAFE, eve)).status).toBe(401);
    expect((await w.claim(SAFE, bob)).status).toBe(200);
    expect((await w.claim(SAFE, alice)).status).toBe(200);
    console.error(reader, "Eve's link after two claims by others:", await w.get(eves.url!));
    expect(await w.get(eves.url!)).not.toBe(200);
  });
});

it("inner Safe ADDED later: Eve claims through it, leaves it, Alice claims: Eve's links end", async () => {
  const [alice, bob, eve] = [person(), person(), person()];
  const w = world({ outer: [alice.address], inner: [bob, eve], parentOwner: bob });
  const a1 = await w.claim(SAFE, alice);
  w.mine({ outer: [INNER, alice.address] });
  expect(await w.get(a1.url!)).toBe(200);
  const e1 = await w.claim(SAFE, eve);
  expect([e1.status, await w.get(e1.url!)]).toEqual([200, 200]);
  w.mine({ inner: [bob] });
  expect((await w.claim(SAFE, alice)).status).toBe(200);
  expect(await w.get(e1.url!)).toBe(404);
});

it("inner Safe REMOVED later: Alice claims, its members' links end, and from then on her claims rotate nothing", async () => {
  const [alice, bob, eve] = [person(), person(), person()];
  const w = world({ outer: [alice.address, INNER], inner: [bob, eve], parentOwner: bob });
  const e1 = await w.claim(SAFE, eve);
  w.mine({ outer: [alice.address] });
  console.error("after the inner Safe left, before any claim, Eve's link:", await w.get(e1.url!));
  const a1 = await w.claim(SAFE, alice);
  const a2 = await w.claim(SAFE, alice);
  expect([await w.get(e1.url!), a1.url === a2.url, await w.get(a1.url!)]).toEqual([404, true, 200]);
});

it("a PLAIN owner leaves a Safe that also has an inner Safe: her link, before anybody claims", async () => {
  const [alice, bob, eve] = [person(), person(), person()];
  const w = world({ outer: [alice.address, eve.address, INNER], inner: [bob], parentOwner: bob });
  const e1 = await w.claim(SAFE, eve);
  w.mine({ outer: [alice.address, INNER] });
  console.error("Eve's link:", await w.get(e1.url!));
  expect(await w.get(e1.url!)).not.toBe(200);
});
