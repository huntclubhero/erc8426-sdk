// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWalletPassClient } from "@erc8426/client";
import { createIssuer, kvStores, memoryKv, memoryStores, type IssuerStores, type KeyValueStore } from "@erc8426/issuer";

import { deploy, newActor, send, startAnvil, startServer, type Actor, type Chain } from "./harness.js";
import { testRedis } from "./redis.js";

/// Claims that arrive at the same moment for a pass that does not exist yet.
///  Each finds no record. Two that both made one left the later write in the
///  store and served the other claim links that were dead on arrival
///  (ERC-721), or refused it (ERC-1155).

let chain: Chain;
let deployer: Actor;
beforeAll(async () => {
  chain = await startAnvil();
  deployer = await newActor(chain);
}, 120_000);
afterAll(async () => {
  await chain?.stop();
  await testRedis?.close();
});
/// A real Redis or Valkey, where REDIS_TEST_URL names one (CI does). Keys
///  carry the collection's address, which is new in every round.
const redisStores = (c: string) => kvStores(testRedis!.kv, { chainId: chain.publicClient.chain!.id, contract: c, prefix: `first-claims-test:${Date.now()}:` });

const wait = () => new Promise((r) => setTimeout(r, 3 + Math.random() * 12));
function slowKv(): KeyValueStore {
  const kv = memoryKv();
  return Object.fromEntries(
    Object.entries(kv).map(([name, fn]) => [name, async (...args: never[]) => (await wait(), (fn as (...a: never[]) => unknown).apply(kv, args))]),
  ) as unknown as KeyValueStore;
}
/// A store of the integrator's own, with get and put and nothing optional.
function plainStores(): IssuerStores {
  const all = memoryStores();
  return {
    ...all,
    passes: {
      get: async (key) => (await wait(), all.passes.get(key)),
      put: async (record) => (await wait(), all.passes.put(record)),
      accounts: (id) => all.passes.accounts!(id),
    },
  };
}

describe.each(["erc721", "erc1155"] as const)("%s: five claims at once for a pass that does not exist yet", (standard) => {
  it.each([
    ["two instances over one key-value store", 2, () => (c: string) => kvStores(slowKv(), { chainId: chain.publicClient.chain!.id, contract: c })],
    ["one instance over a store with get and put only", 1, () => () => plainStores()],
    ...(testRedis ? ([["two instances over a real Redis", 2, () => redisStores]] as const) : []),
  ] as const)("%s", async (_name, instances, storesFor) => {
    for (let round = 0; round < 6; round++) {
      const holder = await newActor(chain);
      const server = await startServer();
      const id = standard === "erc721" ? 1n : 77n;
      const t =
        standard === "erc721"
          ? await deploy(chain, deployer, "PetPass", [`${server.baseUrl}/wallet-pass/`, deployer.address, 259_200n])
          : await deploy(chain, deployer, "SwapOnRedeemTicket", ["https://meta.example/{id}.json", `${server.baseUrl}/wallet-pass/`, deployer.address]);
      await send(chain, deployer, t.address, t.abi, "mint", standard === "erc721" ? [holder.address] : [holder.address, id, 1n]);
      const stores = storesFor()(t.address);
      const issuers = Array.from({ length: instances }, () =>
        createIssuer({
          domain: server.domain,
          baseUrl: server.baseUrl,
          chainId: chain.publicClient.chain!.id,
          contract: t.address,
          standard,
          mode: "gated",
          linkSecret: "first-claims-at-once-link-secret-0123456789",
          stores,
          publicClient: chain.publicClient,
          providers: [{ format: "preview", passFile: async () => ({ body: "pass", contentType: "text/plain" }) }],
          actions: {},
          updateRate: false,
          render: ({ serial }) => ({ serial, organizationName: "O", description: "D", title: "T" }),
        }),
      );
      let n = 0;
      server.setHandler((r) => issuers[n++ % instances]!.handler(r));
      const client = createWalletPassClient({ publicClient: chain.publicClient });
      const claims = await Promise.allSettled(Array.from({ length: 5 }, () => client.getManifest({ contract: t.address, tokenId: id }, { signer: holder.account })));
      const urls = claims.map((c) => (c.status === "fulfilled" ? c.value.manifest.formats.preview! : `refused: ${(c.reason as Error).message}`));
      expect(new Set(urls).size, urls.join("\n")).toBe(1);
      expect((await fetch(urls[0]!)).status).toBe(200);
      await server.close();
    }
  }, 120_000);
});

it("a store that neither makes the record nor has one: 503 to be tried again, never links that do not work", async () => {
  const holder = await newActor(chain);
  const server = await startServer();
  const t = await deploy(chain, deployer, "PetPass", [`${server.baseUrl}/wallet-pass/`, deployer.address, 259_200n]);
  await send(chain, deployer, t.address, t.abi, "mint", [holder.address]);
  const stores = memoryStores();
  let left = 0;
  stores.links.put = ((put) => async (digest: string, binding: never) => (left++, put(digest, binding)))(stores.links.put.bind(stores.links)) as never;
  stores.links.delete = ((del) => async (digests: string[]) => ((left -= digests.length), del(digests)))(stores.links.delete.bind(stores.links));
  stores.passes.create = async () => false;
  const issuer = createIssuer({
    domain: server.domain,
    baseUrl: server.baseUrl,
    chainId: chain.publicClient.chain!.id,
    contract: t.address,
    mode: "gated",
    linkSecret: "first-claims-at-once-link-secret-0123456789",
    stores,
    publicClient: chain.publicClient,
    providers: [{ format: "preview", passFile: async () => ({ body: "pass", contentType: "text/plain" }) }],
    actions: {},
    render: ({ serial }) => ({ serial, organizationName: "O", description: "D", title: "T" }),
  });
  let answered: Response | undefined;
  server.setHandler(async (r) => {
    const res = await issuer.handler(r);
    if (!new URL(r.url).pathname.endsWith("/challenge")) answered = res.clone();
    return res;
  });
  const client = createWalletPassClient({ publicClient: chain.publicClient });
  await expect(client.getManifest({ contract: t.address, tokenId: 1n }, { signer: holder.account })).rejects.toMatchObject({ status: 503 });
  expect(answered!.headers.get("retry-after")).not.toBeNull();
  expect(left).toBe(0);
  await server.close();
}, 60_000);

describe.each(["erc721", "erc1155"] as const)("%s: the pass is replaced while a claim of it is being answered", (standard) => {
  it("the claimer is told to try again (503), not that they do not own the token, and is not handed dead links; the next claim works", async () => {
    const holder = await newActor(chain);
    const server = await startServer();
    const id = standard === "erc721" ? 1n : 77n;
    const t =
      standard === "erc721"
        ? await deploy(chain, deployer, "PetPass", [`${server.baseUrl}/wallet-pass/`, deployer.address, 259_200n])
        : await deploy(chain, deployer, "SwapOnRedeemTicket", ["https://meta.example/{id}.json", `${server.baseUrl}/wallet-pass/`, deployer.address]);
    await send(chain, deployer, t.address, t.abi, "mint", standard === "erc721" ? [holder.address] : [holder.address, id, 1n]);
    let replaceNow = false;
    const issuer = createIssuer({
      domain: server.domain,
      baseUrl: server.baseUrl,
      chainId: chain.publicClient.chain!.id,
      contract: t.address,
      standard,
      mode: "gated",
      linkSecret: "first-claims-at-once-link-secret-0123456789",
      stores: memoryStores(),
      publicClient: chain.publicClient,
      providers: [{ format: "preview", passFile: async () => ({ body: "pass", contentType: "text/plain" }) }],
      actions: {},
      // The claim is recorded, and its answer is being rendered.
      render: async ({ serial }) => {
        if (replaceNow) {
          replaceNow = false;
          await issuer.rotate(id, holder.address);
        }
        return { serial, organizationName: "O", description: "D", title: "T" };
      },
    });
    server.setHandler((r) => issuer.handler(r));
    const client = createWalletPassClient({ publicClient: chain.publicClient });
    const claim = () => client.getManifest({ contract: t.address, tokenId: id }, { signer: holder.account });
    await claim();
    replaceNow = true;
    const outcome = await claim().then(
      async (got) => `served links that answer ${(await fetch(got.manifest.formats.preview!)).status}`,
      (e: { status?: number }) => `refused ${e.status}`,
    );
    expect(outcome).toBe("refused 503");
    expect((await fetch((await claim()).manifest.formats.preview!)).status).toBe(200);
    await server.close();
  }, 60_000);
});
