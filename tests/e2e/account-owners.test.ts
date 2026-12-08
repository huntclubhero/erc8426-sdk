// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { concat, createPublicClient, createWalletClient, custom, encodeAbiParameters, encodeFunctionData, getAddress, hashMessage, hashTypedData, http, keccak256, pad, parseAbi, toHex, zeroAddress, type Abi, type Address, type Hex, type PublicClient } from "viem";
import type { PassContext, PassFileProvider, SupersededReason } from "@erc8426/core";
import { createWalletPassClient, type WalletPassSigner } from "@erc8426/client";
import { contractAccountController, createIssuer, erc6551Controller, kvStores, memoryKv, memoryStores, publicClientChainReader, publicClientSignatureVerifier, type AccountControl, type ControllerReader, type CreateIssuerOptions, type Issuer, type IssuerStores, type PassRecord } from "@erc8426/issuer";

import { ROOT, deploy, newActor, send, startAnvil, startServer, type Actor, type Chain, type HttpServer } from "./harness.js";
import { SAFE_CODE } from "./safe.js";
import { testRedis } from "./redis.js";

/// `contractAccountController`: the issuer reads who the owners of a Safe are
///  (and who controls a token bound account) and ends a pass when somebody who
///  may have been served it could no longer claim it. Real HTTP, a real chain,
///  token bound accounts, and Safe 1.4.1 with the bytecode deployed on mainnet.

let chain: Chain;
let deployer: Actor;
const opened: HttpServer[] = [];

beforeAll(async () => {
  chain = await startAnvil();
  deployer = await newActor(chain);
  for (const c of Object.values(SAFE_CODE)) await chain.testClient.setCode({ address: c.address, bytecode: c.code });
}, 120_000);
afterEach(async () => {
  for (const s of opened.splice(0)) await s.close();
});
afterAll(async () => {
  await chain?.stop();
  await testRedis?.close();
});

const preview: PassFileProvider = { format: "preview", notifyUpdate: async () => {}, passFile: async (ctx: PassContext) => ({ body: JSON.stringify(ctx.content), contentType: "application/json" }) };

// ---- Safe 1.4.1 ----
const safeAbi = parseAbi([
  "function setup(address[] owners,uint256 threshold,address to,bytes data,address fallbackHandler,address paymentToken,uint256 payment,address paymentReceiver)",
  "function createProxyWithNonce(address singleton,bytes initializer,uint256 salt) returns (address)",
  "function addOwnerWithThreshold(address owner,uint256 threshold)",
  "function removeOwner(address prev,address owner,uint256 threshold)",
  "function enableModule(address module)",
  "function changeThreshold(uint256 threshold)",
  "function getOwners() view returns (address[])",
]);
const FIRST = "0x0000000000000000000000000000000000000001" as const;
let salt = 0n;
interface Safe {
  address: Address;
  remove(owner: Actor, threshold?: bigint): Promise<void>;
  add(owner: Actor): Promise<void>;
  enableModule(module: Address): Promise<void>;
  threshold(n: bigint): Promise<void>;
  /// What SignMessageLib writes for a message the Safe approves on chain.
  approve(message: string): Promise<void>;
  by(...owners: Actor[]): WalletPassSigner;
}
async function newSafe(owners: Actor[]): Promise<Safe> {
  const initializer = encodeFunctionData({ abi: safeAbi, functionName: "setup", args: [owners.map((o) => o.address), 1n, zeroAddress, "0x", SAFE_CODE.handler141.address, zeroAddress, 0n, zeroAddress] });
  const { result, request } = await chain.publicClient.simulateContract({ account: deployer.account, address: SAFE_CODE.factory141.address, abi: safeAbi, functionName: "createProxyWithNonce", args: [SAFE_CODE.safe141.address, initializer, ++salt] });
  await chain.publicClient.waitForTransactionReceipt({ hash: await deployer.wallet.writeContract(request as never) });
  const address = getAddress(result);
  await chain.testClient.setBalance({ address, value: 10n ** 20n });
  await chain.testClient.impersonateAccount({ address });
  // The Safe's own calls to itself, which is what its owners execute.
  const self = createWalletClient({ account: address, chain: chain.publicClient.chain!, transport: http(chain.rpcUrl) });
  const exec = async (functionName: string, args: unknown[]) => {
    const receipt = await chain.publicClient.waitForTransactionReceipt({ hash: await self.writeContract({ address, abi: safeAbi as Abi, functionName, args }) });
    if (receipt.status !== "success") throw new Error(`${functionName} reverted`);
  };
  const hashFor = (message: string) => ({ domain: { chainId: chain.publicClient.chain!.id, verifyingContract: address }, types: { SafeMessage: [{ name: "message", type: "bytes" }] }, primaryType: "SafeMessage", message: { message: hashMessage(message) } }) as const;
  return {
    address,
    async remove(owner, threshold = 1n) {
      const list = (await chain.publicClient.readContract({ address, abi: safeAbi, functionName: "getOwners" })) as readonly Address[];
      const i = list.findIndex((o) => o.toLowerCase() === owner.address.toLowerCase());
      await exec("removeOwner", [i === 0 ? FIRST : list[i - 1], owner.address, threshold]);
    },
    add: (owner) => exec("addOwnerWithThreshold", [owner.address, 1n]),
    enableModule: (module) => exec("enableModule", [module]),
    threshold: (n) => exec("changeThreshold", [n]),
    async approve(message) {
      const slot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [hashTypedData(hashFor(message)), 7n]));
      await chain.testClient.setStorageAt({ address, index: slot, value: pad(toHex(1n)) });
      await chain.testClient.mine({ blocks: 1 });
    },
    by: (...signers) => ({
      address,
      signMessage: async ({ message }) => concat(await Promise.all([...signers].sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1)).map((o) => o.account.signTypedData(hashFor(message))))),
    }),
  };
}

// ---- A token bound account ----
interface Bound {
  address: Address;
  sell(from: Actor, to: Actor): Promise<void>;
  by(who: Actor): WalletPassSigner;
}
const REFERENCE = JSON.parse(readFileSync(join(ROOT, "tests", "e2e", "erc6551-reference.built.json"), "utf8")) as Record<"account" | "registry", { abi: Abi; bytecode: Hex }>;
/// The ERC-6551 reference account, made by the reference registry, bound to a
///  token `owner` holds. `owner` may be a contract.
async function newReferenceBound(owner: Address): Promise<Address> {
  const put = async (a: { abi: Abi; bytecode: Hex }) => (await chain.publicClient.waitForTransactionReceipt({ hash: await deployer.wallet.deployContract({ ...a, args: [] }) })).contractAddress!;
  const [implementation, registry] = [await put(REFERENCE.account), await put(REFERENCE.registry)];
  const parent = await deploy(chain, deployer, "MockERC721", ["Parent", "PRNT"]);
  await send(chain, deployer, parent.address, parent.abi, "mint", [owner]);
  const args = [implementation, pad("0x0"), BigInt(chain.publicClient.chain!.id), parent.address, 1n];
  await send(chain, deployer, registry, REFERENCE.registry.abi, "createAccount", args);
  return getAddress((await chain.publicClient.readContract({ address: registry, abi: REFERENCE.registry.abi, functionName: "account", args })) as Address);
}
async function newBound(owner: Actor): Promise<Bound> {
  const parent = await deploy(chain, deployer, "MockERC721", ["Parent", "PRNT"]);
  await send(chain, deployer, parent.address, parent.abi, "mint", [owner.address]);
  const address = getAddress((await deploy(chain, deployer, "MockTokenBoundAccount", [parent.address, 1n])).address);
  return {
    address,
    sell: async (from, to) => void (await send(chain, from, parent.address, parent.abi, "transferFrom", [from.address, to.address, 1n])),
    by: (who) => ({ address, signMessage: async ({ message }) => who.account.signMessage({ message }) }),
  };
}

// ---- The issuer ----
type Standard = "erc721" | "erc1155";
interface World {
  issuer: Issuer;
  stores: IssuerStores;
  acted: Address[];
  errors: unknown[];
  redeploy(more: Partial<CreateIssuerOptions>): void;
  /// Serve the requests from two issuers in turn, over the one store.
  twoInstances(more: Partial<CreateIssuerOptions>): void;
  claim(signer: WalletPassSigner): Promise<{ link: string; download: string }>;
  tap(link: string): Promise<number>;
  record(): Promise<PassRecord>;
  /// The owners stored with the pass.
  stored(): Promise<string[]>;
  /// What the cards that were superseded were told, oldest first.
  told: SupersededReason[];
  update(): Promise<unknown>;
}
async function world(standard: Standard, holder: Address, extra: Partial<CreateIssuerOptions>, stores = memoryStores()): Promise<World> {
  const server = await startServer();
  opened.push(server);
  const id = standard === "erc721" ? 1n : 77n;
  const collection =
    standard === "erc721"
      ? await deploy(chain, deployer, "PetPass", [`${server.baseUrl}/wallet-pass/`, deployer.address, 259_200n])
      : await deploy(chain, deployer, "SwapOnRedeemTicket", ["https://meta.example/{id}.json", `${server.baseUrl}/wallet-pass/`, deployer.address]);
  await send(chain, deployer, collection.address, collection.abi, "mint", standard === "erc721" ? [holder] : [holder, id, 1n]);
  const acted: Address[] = [];
  const errors: unknown[] = [];
  const told: SupersededReason[] = [];
  const make = (more: Partial<CreateIssuerOptions>) =>
    createIssuer({
      domain: server.domain,
      baseUrl: server.baseUrl,
      chainId: chain.publicClient.chain!.id,
      contract: collection.address,
      standard,
      mode: "gated",
      repeat: false,
      capability: { enabled: true },
      linkSecret: "account-owners-e2e-link-secret-0123456789-0123456789",
      stores,
      publicClient: chain.publicClient,
      providers: [preview],
      actions: { stamp: { description: "Stamp", capability: true, bound: "Idempotent; moves no value", execute: ({ account }) => (acted.push(account), { ok: true }) } },
      render: ({ serial, links, supersededReason }) => (supersededReason && told.push(supersededReason), { serial, organizationName: "O", description: "D", title: "T", links: Object.entries(links).map(([key, url]) => ({ key, label: key, url })) }),
      onError: (e) => errors.push(e),
      ...more,
    });
  const client = createWalletPassClient({ publicClient: chain.publicClient });
  const key = standard === "erc721" ? "1" : `${id}:${holder.toLowerCase()}`;
  const w: World = {
    issuer: make(extra),
    stores,
    acted,
    errors,
    redeploy: (more) => void (w.issuer = make(more)),
    twoInstances(more) {
      const both = [make(more), make(more)];
      let n = 0;
      server.setHandler((request) => both[n++ % 2]!.handler(request));
    },
    async claim(signer) {
      const { manifest } = await client.getManifest({ contract: collection.address, tokenId: id }, { signer });
      return { link: (await w.issuer.capabilityLinksFor(id, holder)).stamp!, download: manifest.formats.preview! };
    },
    tap: async (link) => (await fetch(link, { method: "POST" })).status,
    record: async () => (await stores.passes.get(key))!,
    stored: async () => ((await w.record()).owners?.list ?? []).map((o) => o.toLowerCase()).sort(),
    told,
    update: () => w.issuer.onPassUpdate(id),
  };
  server.setHandler((r) => w.issuer.handler(r));
  return w;
}
const status = (p: Promise<unknown>) => p.then(() => 200, (e: { status?: number }) => e.status ?? String(e));
const actors = (n: number) => Promise.all(Array.from({ length: n }, () => newActor(chain)));
/// The option, made for each issuer: the chain is there only once a test runs.
const owners = (client: PublicClient = chain.publicClient) => ({ contractAccounts: { readController: contractAccountController(client) } });

/// An issuer whose every read is taken in the state of an old block while
///  `node.behind` names one, as a node that has not caught up answers.
function lagging() {
  const node = { behind: null as bigint | null, down: false };
  const reader = publicClientChainReader(chain.publicClient);
  const verifier = publicClientSignatureVerifier(chain.publicClient, { counterfactual: false });
  const control = contractAccountController(chain.publicClient);
  const at = (block?: bigint) => (node.behind !== null && (block === undefined || block > node.behind) ? node.behind : block);
  const named = (block?: bigint) => (at(block) === undefined ? {} : { blockNumber: at(block)! });
  const readController: ControllerReader = async (account, { blockNumber }) => {
    if (node.down) throw new Error("no answer");
    return control(account, named(blockNumber));
  };
  const options: Partial<CreateIssuerOptions> = {
    chain: { ...reader, blockNumber: async () => node.behind ?? reader.blockNumber!(), ownerOf: (t, b) => reader.ownerOf(t, at(b)), balanceOf: (t, a, b) => reader.balanceOf!(t, a, at(b)) },
    verifier: { verify: (i) => verifier.verify({ ...i, ...named(i.blockNumber) }) },
    contractAccounts: { readController },
  };
  return { node, options };
}

describe.each(["erc721", "erc1155"] as const)("contractAccountController, %s", (standard) => {
  it("token bound account: a second phone resets nothing, a sale ends the old links, the buyer gets new ones", async () => {
    const [alice, bob] = await actors(2);
    const account = await newBound(alice!);
    const w = await world(standard, account.address, owners());
    const first = await w.claim(account.by(alice!));
    expect(await w.claim(account.by(alice!))).toEqual(first);
    expect(await w.tap(first.link)).toBe(200);

    await account.sell(alice!, bob!);
    const ran = w.acted.length;
    expect(await w.tap(first.link)).toBe(403);
    expect(await w.tap(first.link)).toBe(404);
    expect((await fetch(first.download)).status).toBe(404);
    expect(w.acted.length).toBe(ran);
    expect(w.told).toEqual(["transfer"]);

    const bobs = await w.claim(account.by(bob!));
    expect(bobs.link).not.toBe(first.link);
    expect(await w.tap(bobs.link)).toBe(200);
    expect(await w.tap(first.link)).toBe(404);
    expect(w.errors).toEqual([]);
  }, 60_000);

  it("Safe: with nothing set a removed owner's link goes on working; with the reader it ends, and the card says its links were reset", async () => {
    for (const read of [false, true]) {
      const [alice, bob] = await actors(2);
      const safe = await newSafe([alice!, bob!]);
      const w = await world(standard, safe.address, read ? owners() : {});
      const a = await w.claim(safe.by(alice!));
      expect(await w.claim(safe.by(bob!))).toEqual(a);
      await safe.remove(alice!);
      expect(await w.tap(a.link)).toBe(read ? 403 : 200);
      if (!read) continue;
      expect(w.told).toEqual(["reset"]); // The token did not move.
      const b = await w.claim(safe.by(bob!));
      expect(b.link).not.toBe(a.link);
      expect(await w.tap(b.link)).toBe(200);
      expect(await w.tap(a.link)).toBe(404);
    }
  }, 90_000);

  it("seen first on another owner's claim, on a download, or on a pass update: the old links end there too", async () => {
    for (const seen of ["claim", "download", "update"] as const) {
      const [alice, bob] = await actors(2);
      const safe = await newSafe([alice!, bob!]);
      const w = await world(standard, safe.address, owners());
      const old = await w.claim(safe.by(alice!));
      await safe.remove(alice!);
      if (seen === "claim") expect((await w.claim(safe.by(bob!))).link).not.toBe(old.link);
      if (seen === "download") expect((await fetch(old.download)).status).toBe(403);
      if (seen === "update") await w.update();
      expect(await w.tap(old.link), seen).toBe(404);
      expect(w.told, seen).toEqual(["reset"]);
    }
  }, 90_000);

  // The rule: a pass ends when somebody who may have been served it could no
  // longer claim it. Each case asks them to claim, and then looks at the link.
  it("an owner or a module added ends nothing: the holder could still claim the same pass", async () => {
    const [alice, eve] = await actors(2);
    const safe = await newSafe([alice!]);
    const w = await world(standard, safe.address, owners());
    const a = await w.claim(safe.by(alice!));
    await safe.add(eve!);
    await safe.enableModule(eve!.address);
    expect(await w.tap(a.link)).toBe(200);
    expect(await w.claim(safe.by(alice!))).toEqual(a);
    // The one who was added is followed from the next claim on.
    expect(await w.stored()).toEqual([alice!, eve!].map((o) => o.address.toLowerCase()).sort());
    await safe.remove(eve!);
    expect(await w.tap(a.link)).toBe(403);
  }, 60_000);

  it("the threshold raised ends it: one owner alone could no longer claim; lowered, it ends nothing", async () => {
    const [alice, bob] = await actors(2);
    const safe = await newSafe([alice!, bob!]);
    await safe.threshold(2n);
    const w = await world(standard, safe.address, owners());
    const both = await w.claim(safe.by(alice!, bob!));
    await safe.threshold(1n);
    expect(await w.tap(both.link)).toBe(200);
    // Served to one alone now, so one alone is what it is held to.
    expect(await w.claim(safe.by(alice!))).toEqual(both);
    await safe.threshold(2n);
    expect(await status(w.claim(safe.by(alice!)))).not.toBe(200);
    expect(await w.tap(both.link)).toBe(403);
  }, 60_000);

  it("a co-signer removed after the threshold was lowered ends it", async () => {
    const [x, y, z] = (await actors(3)).sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1)) as [Actor, Actor, Actor];
    const safe = await newSafe([x, y, z]);
    await safe.threshold(2n);
    const w = await world(standard, safe.address, owners());
    const a = await w.claim(safe.by(x, y));
    await safe.threshold(1n);
    expect(await w.tap(a.link)).toBe(200);
    await safe.remove(y);
    expect(await status(w.claim(safe.by(y)))).not.toBe(200);
    expect(await w.tap(a.link)).toBe(403);
  }, 60_000);

  it("an owner who was shown the card and never signed is removed: it ends", async () => {
    const [x, y, z] = await actors(3);
    const safe = await newSafe([x!, y!, z!]);
    const w = await world(standard, safe.address, owners());
    const a = await w.claim(safe.by(x!));
    await safe.remove(z!);
    expect(await w.tap(a.link)).toBe(403);
  }, 60_000);

  it("claimed with a message the Safe approved on chain, after another owner's claim: a removed owner ends it all the same", async () => {
    const [alice, mallory] = await actors(2);
    const safe = await newSafe([alice!, mallory!]);
    const w = await world(standard, safe.address, owners());
    const a = await w.claim(safe.by(alice!));
    const approved: WalletPassSigner = { address: safe.address, signMessage: async ({ message }) => (await safe.approve(message), "0x") };
    expect(await w.claim(approved)).toEqual(a);
    await safe.remove(mallory!);
    expect(await w.tap(a.link)).toBe(403);
  }, 60_000);

  // The reference account has no ERC-1155 receiver, so it cannot hold one.
  it.skipIf(standard === "erc1155")("a Safe that controls a token bound account: the same people reset nothing, and one who leaves ends it, a co-signer too", async () => {
    const [x, y, z] = (await actors(3)).sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1)) as [Actor, Actor, Actor];
    const safe = await newSafe([x, y, z]);
    await safe.threshold(2n);
    const bound = await newReferenceBound(safe.address);
    const w = await world(standard, bound, owners());
    const by = (...signers: Actor[]) => ({ address: bound, signMessage: safe.by(...signers).signMessage }) as WalletPassSigner;
    const a = await w.claim(by(x, y));
    for (let i = 0; i < 10; i++) expect(await w.claim(by(x, y))).toEqual(a);
    await safe.threshold(1n);
    expect(await w.tap(a.link)).toBe(200);
    await safe.remove(y);
    expect(await w.tap(a.link)).toBe(403);
    expect(w.told).toEqual(["reset"]);
  }, 60_000);

  it("the same people claim thirty times, on any number of phones: never a reset", async () => {
    const people = await actors(6);
    const safe = await newSafe(people);
    const w = await world(standard, safe.address, owners());
    const a = await w.claim(safe.by(people[0]!));
    for (let i = 1; i < 30; i++) expect(await w.claim(safe.by(people[i % 6]!))).toEqual(a);
    expect(await w.tap(a.link)).toBe(200);
    expect(w.told).toEqual([]);
  }, 120_000);

  it("a removed owner on a node behind the removal is not served the links, and cannot end the others' pass", async () => {
    const [alice, bob] = await actors(2);
    const safe = await newSafe([alice!, bob!]);
    const { node, options } = lagging();
    const w = await world(standard, safe.address, options);
    await w.claim(safe.by(alice!));
    const old = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    await safe.remove(alice!);
    const bobs = await w.claim(safe.by(bob!));
    const before = await w.record();

    node.behind = old;
    expect(await status(w.claim(safe.by(alice!)))).toBe(503);
    await w.tap(bobs.link);
    node.behind = null;
    expect(await w.record()).toMatchObject({ serial: before.serial, owners: before.owners });
    expect(await w.tap(bobs.link)).toBe(200);
  }, 60_000);

  it("a claim read a block behind the last one is read again at the head, not refused: the same links", async () => {
    const [alice, bob] = await actors(2);
    const safe = await newSafe([alice!, bob!]);
    const { node, options } = lagging();
    const w = await world(standard, safe.address, options);
    const behind = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    await chain.testClient.mine({ blocks: 1 });
    const a = await w.claim(safe.by(alice!));
    node.behind = behind;
    // The node catches up while the claim is being served.
    const bobs = w.claim(safe.by(bob!));
    setTimeout(() => (node.behind = null), 120);
    expect(await bobs).toEqual(a);
  }, 60_000);

  it("owners that cannot be read are 503 and take nothing", async () => {
    const [alice] = await actors(1);
    const safe = await newSafe([alice!]);
    const { node, options } = lagging();
    const w = await world(standard, safe.address, options);
    const a = await w.claim(safe.by(alice!));
    node.down = true;
    expect(await w.tap(a.link)).toBe(503);
    expect((await fetch(a.download)).status).toBe(503);
    expect(await status(w.claim(safe.by(alice!)))).toBe(503);
    node.down = false;
    expect(await w.tap(a.link)).toBe(200);
    expect(await w.claim(safe.by(alice!))).toEqual(a);
  }, 60_000);

  it.each(testRedis ? (["a slow key-value store", "a real Redis"] as const) : (["a slow key-value store"] as const))(
    "two instances over %s, claims, taps and updates at once, then one owner leaves: every link that was served is dead",
    async (kind) => {
      for (let round = 0; round < 3; round++) {
        const people = await actors(5);
        const safe = await newSafe(people);
        const kv = memoryKv();
        const slow = Object.fromEntries(
          Object.entries(kv).map(([name, fn]) => [
            name,
            typeof fn !== "function"
              ? fn
              : async (...args: never[]) => {
                  await new Promise((done) => setTimeout(done, Math.random() * 8));
                  return (fn as (...a: never[]) => Promise<unknown>).apply(kv, args);
                },
          ]),
        ) as unknown as typeof kv;
        const stores = kvStores(kind === "a real Redis" ? testRedis!.kv : slow, { chainId: chain.publicClient.chain!.id, contract: safe.address });
        const w = await world(standard, safe.address, owners(), stores);
        w.twoInstances(owners());
        const first = await w.claim(safe.by(people[0]!));
        const served = await Promise.all([
          ...people.map((o) => w.claim(safe.by(o))),
          ...people.map((o) => w.claim(safe.by(o))),
          ...[1, 2, 3].map(async () => (await w.tap(first.link), first)),
          ...[1, 2].map(async () => (await w.update(), first)),
        ]);
        // The same owners all along: one pass, and it works.
        expect(new Set(served.map((s) => s.download)).size).toBe(1);
        expect((await fetch(first.download)).status).toBe(200);
        await safe.remove(people[4]!);
        for (const s of served) expect((await fetch(s.download)).status).not.toBe(200);
      }
    },
    180_000,
  );

  it("turned on over a pass that was served without it: the next claim by the Safe resets it once, and then no more", async () => {
    for (const before of [{}, { contractAccounts: { readController: erc6551Controller(chain.publicClient) } }]) {
      const [alice, bob] = await actors(2);
      const safe = await newSafe([alice!, bob!]);
      const w = await world(standard, safe.address, before);
      const old = await w.claim(safe.by(alice!));
      w.redeploy(owners());
      expect(await w.tap(old.link)).toBe(200);
      const fresh = await w.claim(safe.by(alice!));
      expect(fresh.link).not.toBe(old.link);
      expect(await w.claim(safe.by(bob!))).toEqual(fresh);
      await safe.remove(alice!);
      expect(await w.tap(fresh.link)).toBe(403);
    }
  }, 60_000);

  it("an externally owned account has no owners and no controller, and its claims reset nothing", async () => {
    const [carol] = await actors(1);
    const w = await world(standard, carol!.address, owners());
    const c = await w.claim(carol!.account);
    expect(await w.claim(carol!.account)).toEqual(c);
    expect(await w.record()).toMatchObject({ controller: null });
    expect((await w.record()).owners).toBeUndefined();
    expect(await w.tap(c.link)).toBe(200);
  }, 60_000);

  it("the owners of a seller say nothing about the buyer's pass, also where an earlier version copied them over", async () => {
    const [alice, carol] = await actors(2);
    const safe = await newSafe([alice!]);
    const w = await world(standard, carol!.address, owners());
    const c = await w.claim(carol!.account);
    const record = await w.record();
    await w.stores.passes.put({ ...record, owners: { of: safe.address, list: [alice!.address], threshold: 1 } });
    expect(await w.tap(c.link)).toBe(200);
    expect(await w.claim(carol!.account)).toEqual(c);
  }, 60_000);
});

describe("contractAccountController, what it answers", () => {
  const read = (account: Address, at = {}): Promise<AccountControl> => contractAccountController(chain.publicClient)(account, at);

  it("a Safe, an account bound to a token of a person or of a Safe, a person, and a contract that is none of these", async () => {
    const [alice, bob] = await actors(2);
    const safe = await newSafe([alice!, bob!]);
    const list = [alice!, bob!].map((o) => o.address).sort();
    const sorted = (c: AccountControl) => ({ ...c, ...(c.owners ? { owners: { ...c.owners, list: [...c.owners.list].sort() } } : {}) });
    expect(sorted(await read(safe.address))).toEqual({ controller: null, owners: { list, threshold: 1 } });
    expect(sorted(await read(await newReferenceBound(safe.address)))).toEqual({ controller: safe.address, owners: { list, threshold: 1 } });
    expect(await read((await newBound(alice!)).address)).toEqual({ controller: alice!.address });
    expect(await read(alice!.address)).toEqual({ controller: null });
    expect(await read((await deploy(chain, deployer, "MockERC721", ["N", "N"])).address)).toEqual({ controller: null });
  }, 60_000);

  it("is read at the block it is given", async () => {
    const [alice, bob] = await actors(2);
    const safe = await newSafe([alice!, bob!]);
    const blockNumber = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    await safe.remove(bob!);
    expect((await read(safe.address, { blockNumber })).owners!.list).toHaveLength(2);
    expect((await read(safe.address)).owners!.list).toEqual([alice!.address]);
  }, 60_000);
});

it("what a tap costs, in calls to the node", async () => {
  const people = await actors(8);
  let calls = 0;
  const base = http(chain.rpcUrl)({ chain: chain.publicClient.chain! });
  const counting = createPublicClient({
    chain: chain.publicClient.chain!,
    cacheTime: 0,
    transport: custom({ request: async (r: { method: string; params?: unknown }) => (calls++, base.request(r as never)) }),
  }) as PublicClient;
  const cost = async (holder: Address, signer: WalletPassSigner, options: Partial<CreateIssuerOptions>) => {
    const w = await world("erc721", holder, { publicClient: counting, ...options });
    const { link } = await w.claim(signer);
    calls = 0;
    expect(await w.tap(link)).toBe(200);
    return calls;
  };
  const safe = await newSafe(people);
  const bound = await newBound(people[0]!);
  expect({
    "nothing set": await cost(safe.address, safe.by(people[0]!), {}),
    "a Safe of eight owners": await cost(safe.address, safe.by(people[0]!), owners(counting)),
    "a token bound account": await cost(bound.address, bound.by(people[0]!), owners(counting)),
    "a person": await cost(people[0]!.address, people[0]!.account, owners(counting)),
  }).toEqual({ "nothing set": 1, "a Safe of eight owners": 4, "a token bound account": 5, "a person": 3 });
}, 90_000);
