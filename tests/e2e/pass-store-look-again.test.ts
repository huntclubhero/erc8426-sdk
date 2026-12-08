// SPDX-License-Identifier: MIT
// A transfer log, a rotate request and a holdings check that meet another
// request's write. And the order in which the
// ERC-1155 list of accounts is written.
import { describe, expect, it } from "vitest";
import { memoryKv, memoryStores, type IssuerStores, type KeyValueStore } from "@erc8426/issuer";
import { proofHeaders } from "@erc8426/core";
import { issuerOver, lib, person, simulated, CONTRACT } from "./pass-store-world.js";

function meeting(base: IssuerStores) {
  const meet = { once: null as null | (() => Promise<unknown>) };
  const stores: IssuerStores = {
    ...base,
    passes: {
      ...base.passes,
      create: (r) => base.passes.create!(r),
      replace: async (r, read) => {
        const other = meet.once;
        meet.once = null;
        if (other) await other();
        return base.passes.replace!(r, read);
      },
    },
  };
  return { meet, stores };
}
/// Another request's write that changes nobody's pass: the pass is dated.
const touch = (base: IssuerStores, key: string) => async () => {
  const r = (await base.passes.get(key))!;
  await base.passes.put({ ...r, updatedAt: r.updatedAt + 1 });
};

describe.each(["erc721", "erc1155"] as const)("%s", (standard) => {
  const setup = async () => {
    const [alice, bob] = [person(), person()];
    const chain = simulated({ holder: alice.address, owners: [] });
    const base = memoryStores();
    const { meet, stores } = meeting(base);
    const w = issuerOver(stores, chain.node(false).options, standard);
    const key = standard === "erc721" ? "1" : `1:${alice.address.toLowerCase()}`;
    const first = await w.claim(alice.address, alice);
    expect(first.status).toBe(200);
    return { alice, bob, chain, base, meet, w, key, first };
  };
  it("a transfer log that meets another write is acted on once", async () => {
    const t = await setup();
    t.chain.mine({ holder: t.bob.address });
    t.meet.once = touch(t.base, t.key);
    expect(await t.w.issuer.onTransfer(1n, t.alice.address, t.bob.address, t.chain.head())).toBe(true);
    expect({ issued: (await t.base.passes.get(t.key))!.lastIssuedTo, told: t.w.told, link: await t.w.get(t.first.url!) }).toEqual({ issued: null, told: ["transfer"], link: 404 });
  });
  it("a rotate request that meets another write rotates once", async () => {
    const t = await setup();
    const { message } = await t.w.issuer.issueChallenge({ tokenId: 1n, account: t.alice.address, action: "rotate" });
    const signature = await t.alice.signMessage({ message });
    t.meet.once = touch(t.base, t.key);
    const res = await t.w.issuer.handler(new Request(`${t.w.issuer.passUri(1n)}/rotate`, { method: "POST", headers: { ...proofHeaders({ message, signature }), "content-type": "application/json" }, body: "{}" }));
    expect({ status: res.status, told: t.w.told, link: await t.w.get(t.first.url!) }).toEqual({ status: 200, told: ["reset"], link: 404 });
  });
});

it("ERC-1155: a holdings check that meets another write acts once, and says so once", async () => {
  const [alice, bob] = [person(), person()];
  const chain = simulated({ holder: alice.address, owners: [] });
  const base = memoryStores();
  const { meet, stores } = meeting(base);
  const w = issuerOver(stores, chain.node(false).options, "erc1155");
  const key = `1:${alice.address.toLowerCase()}`;
  const first = await w.claim(alice.address, alice);
  // The unit went to Bob and came back: at that block Alice held nothing.
  chain.mine({ holder: bob.address });
  const away = chain.head();
  chain.mine({ holder: alice.address });
  meet.once = touch(base, key);
  const did = await w.issuer.checkHoldings(1n, { accounts: [alice.address], blockNumber: away });
  expect(meet.once).toBeNull();
  expect([did.checked, did.retired.length + did.urlsRetired.length]).toEqual([1, 1]);
  expect(await w.get(first.url!)).toBe(404);
});

it("ERC-1155: the account that claims again while its old pass is being retired stays on the list PassUpdate goes by", async () => {
  const alice = person();
  const bob = person();
  const chain = simulated({ holder: alice.address, owners: [] });
  const kv = memoryKv();
  const scope = { chainId: 31337, contract: CONTRACT };
  const two = issuerOver(lib.kvStores(kv, scope), chain.node(false).options, "erc1155");
  let back: Awaited<ReturnType<typeof two.claim>> | undefined;
  const slow: KeyValueStore = {
    ...kv,
    setRemove: async (k, m) => {
      if (!back && k.includes(":holders:")) {
        chain.mine({ holder: alice.address });
        back = await two.claim(alice.address, alice);
      }
      return kv.setRemove!(k, m);
    },
  };
  const one = issuerOver(lib.kvStores(slow, scope), chain.node(false).options, "erc1155");
  expect((await one.claim(alice.address, alice)).status).toBe(200);
  chain.mine({ holder: bob.address });
  await one.issuer.onTransfer(1n, alice.address, bob.address, chain.head());
  expect(back!.status).toBe(200);
  expect(await lib.kvStores(kv, scope).passes.accounts!("1")).toEqual([alice.address]);
});
