// SPDX-License-Identifier: MIT
// A client that parses JSON on read (@upstash/redis and Vercel KV by default;
// the README says either works) whose compare and set landed and was answered
// "not written".
import { expect, it } from "vitest";
import { memoryKv, type KeyValueStore } from "@erc8426/issuer";
import { issuerOver, lib, person, simulated, CONTRACT } from "./pass-store-world.js";

it.each([false, true])("parses on read: %s. ERC-1155: the account is on the list PassUpdate goes by", async (parses) => {
  const alice = person();
  const kv = memoryKv();
  let lose = true;
  let lost = 0;
  const client: KeyValueStore = {
    ...kv,
    get: async (k) => {
      const raw = await kv.get(k);
      return (parses && raw !== null ? JSON.parse(raw) : raw) as string | null;
    },
    compareAndSet: async (k, was, v) => {
      const done = await kv.compareAndSet!(k, was, v);
      if (!done || !lose) return done;
      lose = false;
      lost++;
      return false;
    },
  };
  const stores = lib.kvStores(client, { chainId: 31337, contract: CONTRACT });
  const w = issuerOver(stores, simulated({ holder: alice.address, owners: [] }).node(false).options, "erc1155");
  const got = await w.claim(alice.address, alice);
  const summary = await w.issuer.onPassUpdate(1n) as unknown as { updated: number };
  expect({ lost, status: got.status, list: (await stores.passes.accounts!("1")).map((a) => a.toLowerCase()), updated: summary.updated }).toEqual({ lost: 1, status: 200, list: [alice.address.toLowerCase()], updated: 1 });
});
