// SPDX-License-Identifier: MIT
// `settled` where the stored record has a lower generation because another
// instance wrote the old one back (a store with no `replace`), and not because
// the store answered from a moment ago.
import { expect, it } from "vitest";
import { memoryKv, type KeyValueStore } from "@erc8426/issuer";
import { issuerOver, lib, person, simulated, CONTRACT } from "./pass-store-world.js";

it.each([false, true])("with compareAndSet: %s. A PassUpdate on another instance writes the seller's record back over the buyer's claim", async (cas) => {
  const [alice, bob] = [person(), person()];
  const chain = simulated({ holder: alice.address, owners: [] });
  const { compareAndSet, ...plain } = memoryKv();
  const kv: KeyValueStore = cas ? { ...plain, compareAndSet: compareAndSet! } : plain;
  const scope = { chainId: 31337, contract: CONTRACT };
  let t = Date.now();
  const now = () => t;
  const one = issuerOver(lib.kvStores(kv, scope), { ...chain.node(false).options, now });
  expect((await one.claim(alice.address, alice)).status).toBe(200);
  t += 5000;
  chain.mine({ holder: bob.address });
  let bobs: Awaited<ReturnType<typeof one.claim>> | undefined;
  let update: Promise<unknown> | undefined;
  // Instance two has read the record and is about to write `updatedAt`.
  let release!: () => void;
  const written = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const atWrite = new Promise<void>((r) => (reached = r));
  let held = false;
  const gate = async () => {
    if (held) return;
    held = true;
    reached();
    await written;
  };
  const slow: KeyValueStore = {
    ...kv,
    set: async (k, v, o) => (k.includes(":pass:") && (await gate()), kv.set(k, v, o)),
    ...(cas ? { compareAndSet: async (k: string, a: string, b: string) => (await gate(), kv.compareAndSet!(k, a, b)) } : {}),
  };
  // A node takes a moment to answer (here 50 ms).
  const far = chain.node(false).options;
  const ownerOf = far.chain!.ownerOf;
  const two = issuerOver(lib.kvStores(slow, scope), { ...far, chain: { ...far.chain!, ownerOf: async (a, b) => (await new Promise((r) => setTimeout(r, 50)), ownerOf(a, b)) }, now });
  update = two.issuer.onPassUpdate(1n).catch((e) => String(e));
  await atWrite;
  // Bob's claim; instance two's write lands while his manifest is rendered.
  let opened = false;
  const opts = chain.node(false).options;
  const three = issuerOver(lib.kvStores(kv, scope), {
    ...opts,
    now,
    render: async ({ serial, superseded }: any) => {
      if (!superseded && !opened) {
        opened = true;
        release();
        await new Promise((r) => setTimeout(r, 5));
      }
      return { serial, organizationName: "O", description: "D", title: "T" };
    },
  });
  bobs = await three.claim(bob.address, bob);
  const works = bobs.url ? await three.get(bobs.url) : null;
  await update;
  // With it: links that work, or 503 to try again. Without it the later write
  // wins, as on 0.7.0, and Bob is served links that are dead. That is the
  // reason to give the store `compareAndSet`, and what the changelog says.
  if (cas) expect(bobs.status === 503 || works === 200).toBe(true);
  else expect([bobs.status, works]).toEqual([200, 404]);
});
