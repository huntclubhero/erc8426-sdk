// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWalletPassClient } from "@erc8426/client";
import { createIssuer, kvStores, memoryKv, memoryStores, passRecordKey, type Issuer, type IssuerStores, type KeyValueStore, type LinkStore, type PassRecord, type PassStore } from "@erc8426/issuer";

import { deploy, newActor, send, startAnvil, startServer, type Actor, type Chain, type HttpServer } from "./harness.js";

/// A pass record is written only over the one it was read from
///  (`PassStore.replace`). What that has to get along with: stores of the
///  integrator's own, records and instances of 0.7.0, which know nothing of it,
///  and clients that parse what they read. From an audit of the change.

let chain: Chain;
let deployer: Actor;
const opened: HttpServer[] = [];
beforeAll(async () => {
  chain = await startAnvil();
  deployer = await newActor(chain);
}, 120_000);
afterAll(async () => {
  for (const s of opened) await s.close();
  await chain?.stop();
});

async function issuing(storesFor: (contract: string) => IssuerStores) {
  const holder = await newActor(chain);
  const server = await startServer();
  opened.push(server);
  const t = await deploy(chain, deployer, "PetPass", [`${server.baseUrl}/wallet-pass/`, deployer.address, 259_200n]);
  await send(chain, deployer, t.address, t.abi, "mint", [holder.address]);
  const stores = storesFor(t.address);
  const issuer: Issuer = createIssuer({
    domain: server.domain,
    baseUrl: server.baseUrl,
    chainId: chain.publicClient.chain!.id,
    contract: t.address,
    mode: "gated",
    linkSecret: "pass-store-writes-link-secret-0123456789",
    stores,
    publicClient: chain.publicClient,
    providers: [{ format: "preview", passFile: async () => ({ body: "pass", contentType: "text/plain" }) }],
    actions: {},
    updateRate: false,
    render: ({ serial }) => ({ serial, organizationName: "O", description: "D", title: "T" }),
  });
  server.setHandler((r) => issuer.handler(r));
  const client = createWalletPassClient({ publicClient: chain.publicClient });
  const claim = async () => {
    // Time passes between claims, so each has a date to write.
    await chain.testClient.mine({ blocks: 1 });
    return (await client.getManifest({ contract: t.address, tokenId: 1n }, { signer: holder.account })).manifest.formats.preview!;
  };
  return { issuer, stores, claim };
}
/// As 0.7.0 left it, or wrote it since: what it does not know it neither moves
///  nor takes away.
const of070 = ({ revision: _r, ...record }: PassRecord): PassRecord => record;

describe("a store of the integrator's own", () => {
  it("that wraps our `put` and nothing else is called for every write, as it was on 0.7.0", async () => {
    const inner = memoryStores();
    const seen: string[] = [];
    const { issuer, claim } = await issuing(() => ({
      ...inner,
      passes: {
        ...inner.passes,
        async put(record) {
          seen.push(record.serial);
          await inner.passes.put(record);
        },
      },
    }));
    const first = await claim();
    await issuer.rotate("1");
    expect((await fetch(first)).status).toBe(404);
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.at(-1)).toBe((await inner.passes.get("1"))!.serial);
  }, 60_000);

  it.each(["one jsonb column", "a revision column that is NULL in the rows of 0.7.0"] as const)("in SQL, with %s, as the comment on `replace` gives it", async (how) => {
    const rows = new Map<string, { record: string; revision: number | null }>();
    const row = (record: PassRecord) => ({ record: JSON.stringify(record), revision: record.revision ?? null });
    const passes: PassStore = {
      get: async (key) => (rows.has(key) ? (JSON.parse(rows.get(key)!.record) as PassRecord) : null),
      put: async (record) => void rows.set(passRecordKey(record), row(record)),
      create: async (record) => !rows.has(passRecordKey(record)) && Boolean(rows.set(passRecordKey(record), row(record))),
      async replace(record, read) {
        const stored = rows.get(passRecordKey(record));
        const same = how === "one jsonb column" ? stored?.record === JSON.stringify(read) : stored && (stored.revision ?? 0) === (read.revision ?? 0);
        if (same) rows.set(passRecordKey(record), row(record));
        return Boolean(same);
      },
    };
    const { claim } = await issuing(() => ({ ...memoryStores(), passes }));
    const first = await claim();
    await passes.put(of070((await passes.get("1"))!));
    expect(rows.get("1")!.revision).toBeNull();
    expect(await claim()).toBe(first);
    expect(rows.get("1")!.revision).toBe(1);
  }, 60_000);
});

it("an instance of 0.7.0 on the same store: its write between our read and ours is noticed, though it moves no revision", async () => {
  const stores = memoryStores();
  const { issuer, claim } = await issuing(() => stores);
  await claim();
  const replace = stores.passes.replace!.bind(stores.passes);
  let retired: PassRecord | undefined;
  stores.passes.replace = async (record, read) => {
    if (!retired) {
      // 0.7.0 saw a transfer and retired the pass, revision and all.
      retired = { ...(await stores.passes.get("1"))!, serial: "retired-by-0.7.0", lastIssuedTo: null, links: {}, downloads: {} };
      await stores.passes.put(retired);
      expect(retired.revision).toBe(read.revision);
    }
    return replace(record, read);
  };
  await issuer.onPassUpdate("1");
  await new Promise((r) => setTimeout(r, 1100));
  await issuer.onPassUpdate("1");
  expect(retired).toBeDefined();
  expect((await stores.passes.get("1"))!.serial).toBe("retired-by-0.7.0");
}, 60_000);

it("two rotations at once leave the links of one pass behind, not of both", async () => {
  const stores = memoryStores();
  const live = new Set<string>();
  const links: LinkStore = {
    get: (d) => stores.links.get(d),
    put: async (d, b) => (live.add(d), stores.links.put(d, b)),
    delete: async (ds) => (ds.forEach((d) => live.delete(d)), stores.links.delete(ds)),
  };
  const get = stores.passes.get.bind(stores.passes);
  const { issuer, claim } = await issuing(() => ({ ...stores, links }));
  await claim();
  stores.passes.get = async (key) => {
    const record = await get(key);
    await new Promise((r) => setTimeout(r, 10));
    return record;
  };
  await Promise.all([issuer.rotate("1"), issuer.rotate("1"), issuer.rotate("1")]);
  expect(live.size).toBe(1);
}, 60_000);

describe("a key-value client that parses JSON on read", () => {
  /// As @upstash/redis does by default.
  const parsing = (kv: KeyValueStore): KeyValueStore => ({
    ...kv,
    get: async (key) => {
      const text = await kv.get(key);
      try {
        return text === null ? null : (JSON.parse(text) as never);
      } catch {
        return text;
      }
    },
  });

  it.each([false, true])("claims and rotations work, also over a row that something else wrote in other bytes (%s)", async (pretty) => {
    const kv = memoryKv();
    const { issuer, stores, claim } = await issuing((contract) => kvStores(parsing(kv), { chainId: chain.publicClient.chain!.id, contract }));
    const first = await claim();
    if (pretty) {
      const key = `erc8426:${chain.publicClient.chain!.id}:${issuer.config.contract.toLowerCase()}:pass:1`;
      const text = (await kv.get(key))!;
      await kv.set(key, JSON.stringify(JSON.parse(text), null, 2));
    }
    expect(await claim()).toBe(first);
    await issuer.rotate("1");
    expect((await fetch(first)).status).toBe(404);
    expect((await fetch(await claim())).status).toBe(200);
    expect((await stores.passes.get("1"))!.revision).toBeGreaterThan(1);
  }, 60_000);
});
